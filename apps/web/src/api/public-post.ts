import type { z } from "zod";
import { ContractViolation, NetworkFailure, failureFrom } from "./api-failure.js";

/**
 * **The second door, and it is only open to the two sign-in-by-email POSTs**.
 *
 * `request.ts` exports `get()` and `mutate()` and nothing else, and `mutate()` reads the CSRF cookie
 * and treats its absence as a dead session — which is exactly right for every call in this app made
 * *by somebody who is signed in*, and exactly wrong for the two that happen before there is a session
 * at all. A person asking for a sign-in link has no session cookie, so no CSRF cookie was ever
 * minted; sending `POST /api/auth/email/request` through `mutate()` would publish *your session has
 * ended* to somebody who never had one.
 *
 * **What protects these two instead**: the server's `Origin` check
 * (`apps/api/src/platform/http/csrf.ts`, `assertRequestOrigin`), which already applies to every
 * state-changing request and does not need a token the browser was never given. That is D3's
 * decision, taken with the alternative — a second, binding cookie minted at `request` — refused: it
 * would put a cookie on a stranger's browser for a message they may never open, and it would break
 * the flow's one real requirement, that the link work in a *different* browser from the one that
 * asked for it.
 *
 * **Why this is a file rather than a third export of `request.ts`**: that module's shape is an
 * invariant, not a convenience  — a `post()` beside
 * `mutate()` is the CSRF discipline becoming a thing a reviewer has to check. A separate door that
 * can only be given a body and a path keeps *"a state-changing call without the CSRF echo"* a
 * deliberate act on a public route, which is what it is here.
 *
 * Everything else is `send()`'s behaviour, deliberately duplicated rather than shared: same-origin,
 * no caching, no redirect-following, a `packages/contract` schema parsing every `2xx`, and the same
 * three failure classes so `errors/failure.ts` maps these refusals with no new machinery. It does
 * **not** publish the session-ended signal — there is no session to end.
 */
export interface PublicPostRequest<Out> {
  /** Same-origin absolute path. Only `EMAIL_SIGN_IN_REQUEST_PATH` and `EMAIL_SIGN_IN_CONFIRM_PATH`. */
  readonly path: string;
  /** The `packages/contract` schema this response is parsed by. */
  readonly schema: z.ZodType<Out>;
  /** Sent as JSON. Both public routes take a body, so unlike `mutate()` this one is required. */
  readonly body: unknown;
}

export async function publicPost<Out>(request: PublicPostRequest<Out>): Promise<Out> {
  let response: Response;
  try {
    response = await fetch(request.path, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(request.body),
      // The session cookie is what `confirm` *sets*, so the request must be credentialed for the
      // browser to keep it.
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
  } catch (cause) {
    throw new NetworkFailure(cause);
  }

  // `401` is not published as a session ending here: neither route can answer one, and a person on
  // the sign-in screen has nothing to be signed out of.
  if (!response.ok) throw await failureFrom(response);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new ContractViolation(request.path, cause);
  }

  const parsed = request.schema.safeParse(payload);
  if (!parsed.success) throw new ContractViolation(request.path, parsed.error);
  return parsed.data;
}
