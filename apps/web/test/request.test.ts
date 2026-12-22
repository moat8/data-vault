// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AUTH_BASE_PATH, DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { ApiFailure, ContractViolation, NetworkFailure, isApiFailure } from "../src/api/api-failure.js";
import { CSRF_HEADER, readCsrfToken } from "../src/api/csrf.js";
import { get, mutate } from "../src/api/request.js";
import { onSessionEnded } from "../src/api/session-ended.js";

/**
 * **The wire edge**.
 *
 * Four claims, and they are the four this layer exists to make:
 *
 * 1. Every state-changing call carries the CSRF echo. Every response is *parsed*, so a server that changes shape fails at the boundary.
 * 3. `message` never leaves this layer.
 * 4. A `401` becomes one app-level event, exactly once, and the mutation that caused it is not
 *    replayed.
 */

const schema = z.object({ ok: z.literal(true) });

function respond(body: unknown, init: { status?: number } = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json" },
  });
}

/** The last `fetch` call, as `[url, init]`. */
function lastCall(): [string, RequestInit] {
  const mock = vi.mocked(globalThis.fetch);
  const call = mock.mock.calls[mock.mock.calls.length - 1];
  if (!call) throw new Error("fetch was not called");
  return [String(call[0]), (call[1] ?? {}) as RequestInit];
}

function headerOf(init: RequestInit, name: string): string | undefined {
  const headers = (init.headers ?? {}) as Record<string, string>;
  return headers[name];
}

beforeEach(() => {
  document.cookie = "session_csrf=nonce.mac";
  vi.stubGlobal("fetch", vi.fn());
  // `api-failure.ts` logs the server's `message` here in development, which vitest also is.
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("mutate() always echoes the CSRF cookie", () => {
  it("sends the header on every state-changing method", async () => {
    // `PUT` joined the three with `PUT /api/dashboard/connections/:id/config` — a whole-document
    // replace, never a merge. It is on this list rather than beside it precisely
    // so it cannot become a second door: `mutate()` is what echoes the CSRF header, always.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(respond({ ok: true }));
      await mutate({ method, path: `${DASHBOARD_API_BASE_PATH}/thing`, schema });

      const [, init] = lastCall();
      expect(init.method).toBe(method);
      expect(headerOf(init, CSRF_HEADER)).toBe("nonce.mac");
    }
  });

  it("reads the production cookie name in preference to the development one", () => {
    // Against a jar string rather than `document.cookie`: a `__Host-` cookie requires `Secure`, so
    // jsdom on `http://localhost` refuses to hold one — which is the same reason `platform/config`
    // weakens the name in development, and exactly why the SPA has to know both.
    expect(readCsrfToken("session_csrf=development.token; __Host-session_csrf=production.token")).toBe(
      "production.token",
    );
    expect(readCsrfToken("session_csrf=development.token")).toBe("development.token");
  });

  it("treats a cookie the browser is in the middle of expiring as absent", () => {
    expect(readCsrfToken("session_csrf=")).toBeNull();
  });

  it("does not send the request at all when the cookie is missing", async () => {
    // The CSRF cookie is minted with the session and expires with it, so its absence means the
    // session is gone. Sending anyway would spend a round trip to be told so by a 403.
    document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
    const signedOut = vi.fn();
    const unsubscribe = onSessionEnded(signedOut);

    await expect(mutate({ method: "POST", path: `${DASHBOARD_API_BASE_PATH}/thing`, schema })).rejects.toBeInstanceOf(ApiFailure);

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(signedOut).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("omits a body — and its content-type — when there is none", async () => {
    // `POST /api/dashboard/connections/:id/disconnect` takes none, and the server's schema is strict
    // about it.
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(respond({ ok: true }));
    await mutate({ method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/x/disconnect`, schema });

    const [, init] = lastCall();
    expect(init.body).toBeUndefined();
    expect(headerOf(init, "content-type")).toBeUndefined();
  });
});

describe("get() is a read", () => {
  it("sends GET and no CSRF header", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(respond({ ok: true }));
    await get({ path: `${DASHBOARD_API_BASE_PATH}/connections`, schema });

    const [, init] = lastCall();
    expect(init.method).toBe("GET");
    expect(headerOf(init, CSRF_HEADER)).toBeUndefined();
  });

  it("never caches, so the poll is a poll", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(respond({ ok: true }));
    await get({ path: `${DASHBOARD_API_BASE_PATH}/connections`, schema });

    expect(lastCall()[1].cache).toBe("no-store");
  });
});

describe("every response is parsed", () => {
  it("returns the schema's output, not the raw body", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(respond({ ok: true, extra: "dropped" }));

    await expect(get({ path: "/x", schema })).resolves.toEqual({ ok: true });
  });

  it("fails at the boundary when the shape changed", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(respond({ ok: "yes" }));

    await expect(get({ path: "/x", schema })).rejects.toBeInstanceOf(ContractViolation);
  });

  it("fails at the boundary when a 200 is not JSON at all", async () => {
    // An index.html served
    // with a 200 in place of a missing endpoint.
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }),
    );

    await expect(get({ path: `${DASHBOARD_API_BASE_PATH}/nope`, schema })).rejects.toBeInstanceOf(ContractViolation);
  });
});

describe("a failure carries a code, never a sentence", () => {
  it("keeps `message` off the failure the app sees", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      respond({ error: "not_found", message: "Connection 8f2a… does not exist", details: {} }, { status: 404 }),
    );

    const failure = await get({ path: "/x", schema }).catch((error: unknown) => error);

    expect(isApiFailure(failure)).toBe(true);
    const seen = failure as ApiFailure;
    expect(seen.error).toBe("not_found");
    expect(JSON.stringify(seen)).not.toContain("does not exist");
  });

  it("turns a body that is not an envelope into a status-only code", async () => {
    // A gateway's HTML error page.
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("<html>502</html>", { status: 502 }));

    const failure = (await get({ path: "/x", schema }).catch((error: unknown) => error)) as ApiFailure;
    expect(failure.error).toBe("internal_error");
  });

  it("turns an unreachable server into a NetworkFailure", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await expect(get({ path: "/x", schema })).rejects.toBeInstanceOf(NetworkFailure);
  });

  it("lets an abort through as an abort", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new DOMException("aborted", "AbortError"));

    await expect(get({ path: "/x", schema })).rejects.toBeInstanceOf(DOMException);
  });
});

describe("step_up_required is branched on, never sniffed", () => {
  it("exposes the declared step_up_path only for that code", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      respond(
        {
          error: "step_up_required",
          message: "Confirm it is you",
          details: { step_up_path: `${AUTH_BASE_PATH}/google/step-up`, reauthenticated_within_ms: 300000 },
        },
        { status: 403 },
      ),
    );

    const failure = (await mutate({ method: "POST", path: `${DASHBOARD_API_BASE_PATH}/setup-codes`, schema }).catch(
      (error: unknown) => error,
    )) as ApiFailure;

    expect(failure.error).toBe("step_up_required");
    expect(failure.stepUpDetails()?.step_up_path).toBe(`${AUTH_BASE_PATH}/google/step-up`);
  });

  it("gives nothing to a plain 403 that happens to carry the same details", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      respond({ error: "forbidden", message: "No", details: { step_up_path: `${AUTH_BASE_PATH}/google/step-up` } }, { status: 403 }),
    );

    const failure = (await mutate({ method: "POST", path: "/x", schema }).catch((error: unknown) => error)) as ApiFailure;

    expect(failure.stepUpDetails()).toBeNull();
  });
});

describe("a 401 becomes one app-level event", () => {
  it("publishes once, and the caller still sees the failure", async () => {
    const signedOut = vi.fn();
    const unsubscribe = onSessionEnded(signedOut);
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      respond({ error: "unauthorized", message: "Authentication required" }, { status: 401 }),
    );

    await expect(get({ path: `${DASHBOARD_API_BASE_PATH}/connections`, schema })).rejects.toBeInstanceOf(ApiFailure);

    expect(signedOut).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("does not retry or replay the mutation that caused it", async () => {
    const unsubscribe = onSessionEnded(() => {});
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      respond({ error: "unauthorized", message: "Authentication required" }, { status: 401 }),
    );

    await mutate({ method: "POST", path: `${DASHBOARD_API_BASE_PATH}/setup-codes`, schema }).catch(() => {});

    // One request. Re-running a write whose context the person can no longer see is how one click
    // becomes two disconnects.
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("keeps exactly one listener, so one 401 is one navigation", async () => {
    const first = vi.fn();
    const second = vi.fn();
    onSessionEnded(first);
    const unsubscribe = onSessionEnded(second);
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      respond({ error: "unauthorized", message: "no" }, { status: 401 }),
    );

    await get({ path: "/x", schema }).catch(() => {});

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
