import type { z } from "zod";
import { VAULT_HEADER } from "@moat8/contract";
import { ApiFailure, ContractViolation, NetworkFailure, failureFrom } from "./api-failure.js";
import { CSRF_HEADER, readCsrfToken } from "./csrf.js";
import { publishSessionEnded } from "./session-ended.js";
import { publishVaultSwitched, shownVault, vaultGeneration } from "./vault-context.js";

/**
 * **The wire edge, and the whole of it**.
 *
 * This module exports `get()` and `mutate()` **and nothing else**. There is no `request()`, no
 * `post()`, no escape hatch that takes a `RequestInit`. That is the point rather than an aesthetic:
 * `mutate()` reads the CSRF cookie and sets the header *always*, so a state-changing call that
 * skips it is not a mistake a reviewer has to catch — it is a call that cannot be written. Same
 * shape as the server's `VaultScope`: not *checked*, **inexpressible**.
 *
 * Three properties hold because there is one door:
 *
 * - **Every response is parsed** by a `packages/contract` schema. No `as`, no `any`.
 * - **No component calls `fetch`** — `test/web-invariants.test.ts` greps for it.
 * - **No cookie-authenticated `GET` changes state**. `get()` sends `GET`; `mutate()`
 *   cannot be given one, because its method type has three members and none of them is safe.
 *
 * Paths are same-origin and relative on purpose.
 */

/**
 * The methods the Dashboard API actually uses.
 *
 * **`PUT` joined them for `PUT /api/dashboard/connections/:id/config`**, and the verb
 * is the decision rather than a detail: a selection is written as a **whole document**, never merged,
 * because a partial merge into a `jsonb` bag whose shape the server does not know is an ambiguity
 * nobody can resolve later. The client sends the entire config and the plugin's `configSchema`
 * accepts or refuses it.
 */
export type MutationMethod = "POST" | "PUT" | "PATCH" | "DELETE";

export interface GetRequest<Out> {
  /** Same-origin absolute path, e.g. `/api/dashboard/connections`. */
  readonly path: string;
  /** The `packages/contract` schema this response is parsed by. */
  readonly schema: z.ZodType<Out>;
  readonly signal?: AbortSignal | undefined;
}

export interface MutateRequest<Out> {
  readonly method: MutationMethod;
  readonly path: string;
  readonly schema: z.ZodType<Out>;
  /**
   * Sent as JSON when present. Omitted entirely when absent — `POST
   * /api/dashboard/connections/:id/disconnect` takes no body, and `z.strictObject({})` on the server
   * would reject an invented one.
   */
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  /** The Vault header when it is not the shown Vault's: a delete of a Vault the Session opened but the tab did not. */
  readonly vault?: string;
}

/** A read. Never changes state, so it carries no CSRF header and needs none. */
export async function get<Out>(request: GetRequest<Out>): Promise<Out> {
  return send({
    path: request.path,
    schema: request.schema,
    signal: request.signal,
    init: { method: "GET" },
  });
}

/**
 * A write. Always echoes the double-submit token.
 *
 * **A missing CSRF cookie is treated as a missing session, not as a header to omit.** The token is
 * minted with the session, carries the session's expiry and is expired with it, so its absence
 * means the session is gone. The session-ended path is the
 * honest answer and it is the same one a `401` takes.
 */
export async function mutate<Out>(request: MutateRequest<Out>): Promise<Out> {
  const token = readCsrfToken();
  if (token === null) {
    publishSessionEnded();
    throw new ApiFailure({ status: 401, error: "unauthorized" });
  }

  const headers: Record<string, string> = { [CSRF_HEADER]: token };
  let body: string | undefined;
  if (request.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(request.body);
  }

  return send({
    path: request.path,
    schema: request.schema,
    signal: request.signal,
    vault: request.vault,
    init: { method: request.method, headers, body },
  });
}

async function send<Out>(call: {
  path: string;
  schema: z.ZodType<Out>;
  signal: AbortSignal | undefined;
  vault?: string | undefined;
  init: { method: string; headers?: Record<string, string>; body?: string | undefined };
}): Promise<Out> {
  const carried = call.vault ?? shownVault();
  const generation = vaultGeneration();
  const assertCurrent = () => {
    if (carried !== undefined && vaultGeneration() !== generation) throw new ApiFailure({ status: 409, error: "vault_switched" });
  };
  let response: Response;
  try {
    response = await fetch(call.path, {
      method: call.init.method,
      headers: { accept: "application/json", ...call.init.headers, ...(carried === undefined ? {} : { [VAULT_HEADER]: carried }) },
      ...(call.init.body === undefined ? {} : { body: call.init.body }),
      // Explicit, though it is also the default: the session cookie is the credential and the
      // request is same-origin. `include` would be a lie about the topology.
      credentials: "same-origin",
      // No caching layer of any kind on the API. And a `304` served from a disk cache would make the poll a no-op.
      cache: "no-store",
      redirect: "error",
      ...(call.signal ? { signal: call.signal } : {}),
    });
  } catch (cause) {
    // An aborted request is the caller's own doing. a tab left, a query superseded.
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new NetworkFailure(cause);
  }

  if (!response.ok) {
    const failure = await failureFrom(response);
    if (failure.status !== 401) assertCurrent();
    if (failure.status === 409 && failure.error === "vault_switched") publishVaultSwitched();
    // **The one `401` handler**. Published before the throw, so the app drops its cache
    // and navigates while the caller's own `catch` decides what was lost. The mutation itself is
    // **discarded, never replayed** after signing back in: re-running a write whose
    // context the person can no longer see is how one click becomes two disconnects.
    if (failure.status === 401) publishSessionEnded();
    throw failure;
  }

  let payload: unknown;
  try {
    payload = response.status === 204 ? undefined : await readJson(response, call.path);
  } finally {
    assertCurrent();
  }

  const parsed = call.schema.safeParse(payload);
  if (!parsed.success) throw new ContractViolation(call.path, parsed.error);
  return parsed.data;
}

async function readJson(response: Response, path: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (cause) {
    // An `index.html` served with a `200` in place of a missing endpoint. Naming it here
    // means it surfaces as a contract violation rather than as a parse error in a stack trace.
    throw new ContractViolation(path, cause);
  }
}
