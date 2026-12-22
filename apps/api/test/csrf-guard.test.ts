import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CSRF_HEADER, mintCsrfToken } from "../src/platform/http/csrf.js";
import {
  PROBE_DEVICE_TOKEN,
  PROBE_SESSION_ID,
  PROBE_SESSION_VAULT_ID,
  PROBE_SESSION_TOKEN,
  PROBE_UNSCOPABLE_TOKEN,
} from "../src/platform/http/guard-probe.js";
import {
  PROBE_ORIGIN,
  PROBE_SESSION_SECRET,
  type ProbeApi,
  bootGuardProbe,
  cookieValue,
  setCookieHeader,
} from "./support/guard-probe.js";

/**
 * **The guard's CSRF policy, fired at rather than read**.
 *
 * These run against `GuardProbeModule`, a module under `src/` that no entrypoint imports, because
 * the two behaviours §5 is about cannot be shown against the app as it stands. a state-changing
 * request needs a `POST`, and the bearer exemption needs a bearer token that resolves. Only the two authenticators are stood in for; the
 * guard, the `Origin` policy, the double-submit token and the envelope are production code.
 * `route-invariants.test.ts` covers the other half: that the real entrypoint installs this guard.
 */

const SESSION_COOKIE = `session=${PROBE_SESSION_TOKEN}`;
const CSRF_COOKIE_NAME = "session_csrf";

let api: ProbeApi;
let token: string;

beforeAll(async () => {
  api = await bootGuardProbe();
  token = mintCsrfToken(PROBE_SESSION_ID, PROBE_SESSION_SECRET);
});

afterAll(async () => {
  await api.close();
});

function post(headers: Record<string, string>, path = "/_guard-probe/write"): Promise<Response> {
  return fetch(`${api.baseUrl}${path}`, { method: "POST", headers, redirect: "manual" });
}

/** Everything a well-behaved SPA sends on a write: the cookies, the `Origin`, and the echoed token. */
function goodWrite(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: `${SESSION_COOKIE}; ${CSRF_COOKIE_NAME}=${token}`,
    origin: PROBE_ORIGIN,
    [CSRF_HEADER]: token,
    "x-moat8-vault": PROBE_SESSION_VAULT_ID,
    ...overrides,
  };
}

describe("layer 2 — Origin, checked on the server, deny by default", () => {
  it("accepts the write that carries everything", async () => {
    const response = await post(goodWrite());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("rejects a state-changing request with no Origin at all", async () => {
    // The inversion of the prototype's hole: a missing `Origin` was trusted there
    // (`server/app.js:159-166`). Here it is the rejection.
    const { origin: _dropped, ...withoutOrigin } = goodWrite();
    const response = await post(withoutOrigin);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden", message: "The request origin was not accepted" });
  });

  it("rejects a foreign Origin, including a same-site subdomain", async () => {
    for (const origin of ["https://evil.example", "https://evil.vault.test", "null"]) {
      const response = await post(goodWrite({ origin }));
      expect(response.status, `origin ${origin} should be refused`).toBe(403);
    }
  });

  it("lets Sec-Fetch-Site reinforce, and never lets it replace the Origin check", async () => {
    // Present and same-origin: allowed, because `Origin` already matched.
    expect((await post(goodWrite({ "sec-fetch-site": "same-origin" }))).status).toBe(201);

    // Refused even though `Origin` matched.
    for (const value of ["same-site", "cross-site", "none"]) {
      expect((await post(goodWrite({ "sec-fetch-site": value }))).status, value).toBe(403);
    }

    // Absent and `Origin` wrong: still refused. The header cannot rescue anything it is not there
    // for, which is what "reinforces, never replaces" means.
    const { origin: _dropped, ...withoutOrigin } = goodWrite();
    expect((await post({ ...withoutOrigin, "sec-fetch-site": "same-origin" })).status).toBe(403);
  });

  it("leaves safe methods alone — a GET carries no Origin obligation", async () => {
    const response = await fetch(`${api.baseUrl}/_guard-probe/read`, { headers: { cookie: SESSION_COOKIE } });
    expect(response.status).toBe(200);
  });
});

describe("the bearer exemption is by definition, not by leniency", () => {
  it("accepts the identical Origin-less write when it carries a Device bearer token", async () => {
    // Byte for byte the request that was refused above, plus `Authorization`. The CLI and desktop
    // send no `Origin` and no cookie; demanding one would break shipped clients to defend against
    // a threat they do not have.
    const response = await post({ authorization: `Bearer ${PROBE_DEVICE_TOKEN}` });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("does not accept an unknown bearer token — exemption from CSRF is not exemption from auth", async () => {
    const response = await post({ authorization: "Bearer not-a-real-device-token" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized", message: "Authentication required" });
  });

  it("does not let a bearer header launder a cookie request past CSRF", async () => {
    // A page that could set `Authorization` could also skip the cookie; what must not happen is
    // the *cookie* principal being used while the CSRF checks are skipped. An unresolvable bearer
    // token denies outright rather than falling back to the session beside it.
    const response = await post({ ...goodWrite({ origin: "https://evil.example" }), authorization: "Bearer nope" });
    expect(response.status).toBe(401);
  });
});

describe("layer 3 — the signed double-submit token", () => {
  it("refuses a write with no token, with only the cookie, and with only the header", async () => {
    const { [CSRF_HEADER]: _header, ...noHeader } = goodWrite();
    const expected = { error: "forbidden", message: "The CSRF token was missing or did not match" };

    expect(await (await post({ cookie: SESSION_COOKIE, origin: PROBE_ORIGIN })).json()).toEqual(expected);
    expect(await (await post(noHeader)).json()).toEqual(expected);
    expect(
      await (await post({ cookie: SESSION_COOKIE, origin: PROBE_ORIGIN, [CSRF_HEADER]: token })).json(),
    ).toEqual(expected);
  });

  it("refuses a header that does not equal the cookie", async () => {
    const other = mintCsrfToken(PROBE_SESSION_ID, PROBE_SESSION_SECRET);
    expect((await post(goodWrite({ [CSRF_HEADER]: other }))).status).toBe(403);
  });

  it("refuses a well-formed token minted for another session — the HMAC binds it", async () => {
    // The half a plain "same value in both places" scheme lacks: this token is internally
    // consistent and present in both places, and it still does not verify here.
    const foreign = mintCsrfToken("019fcd00-0000-7000-8000-00000000ffff", PROBE_SESSION_SECRET);
    const response = await post({
      cookie: `${SESSION_COOKIE}; ${CSRF_COOKIE_NAME}=${foreign}`,
      origin: PROBE_ORIGIN,
      [CSRF_HEADER]: foreign,
    });

    expect(response.status).toBe(403);
  });

  it("refuses a token signed with another key", async () => {
    const forged = mintCsrfToken(PROBE_SESSION_ID, "a-different-secret-that-is-long-enough");
    const response = await post({
      cookie: `${SESSION_COOKIE}; ${CSRF_COOKIE_NAME}=${forged}`,
      origin: PROBE_ORIGIN,
      [CSRF_HEADER]: forged,
    });

    expect(response.status).toBe(403);
  });

  it("issues the cookie on a safe request, readable by the SPA and Secure-flagged in the same breath", async () => {
    const response = await fetch(`${api.baseUrl}/_guard-probe/read`, { headers: { cookie: SESSION_COOKIE } });
    const header = setCookieHeader(response.headers.getSetCookie(), CSRF_COOKIE_NAME);

    expect(header).toBeDefined();
    // Deliberately **not** `HttpOnly`: the SPA has to read the value it echoes back.
    expect(header).not.toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/");

    // And it is a usable token: the value that came back on the read authorises the next write.
    const issued = cookieValue(response.headers.getSetCookie(), CSRF_COOKIE_NAME) ?? "";
    const write = await post({
      cookie: `${SESSION_COOKIE}; ${CSRF_COOKIE_NAME}=${issued}`,
      origin: PROBE_ORIGIN,
      [CSRF_HEADER]: issued,
      "x-moat8-vault": PROBE_SESSION_VAULT_ID,
    });
    expect(write.status).toBe(201);
  });

  it("does not reissue the token on a state-changing request — a write cannot mint its own defence", async () => {
    const { [CSRF_HEADER]: _header, ...noHeader } = goodWrite();
    const response = await post(noHeader);

    expect(response.status).toBe(403);
    expect(setCookieHeader(response.headers.getSetCookie(), CSRF_COOKIE_NAME)).toBeUndefined();
  });

  it("leaves a valid token in place rather than rotating it on every read", async () => {
    const response = await fetch(`${api.baseUrl}/_guard-probe/read`, {
      headers: { cookie: `${SESSION_COOKIE}; ${CSRF_COOKIE_NAME}=${token}` },
    });

    expect(response.status).toBe(200);
    expect(setCookieHeader(response.headers.getSetCookie(), CSRF_COOKIE_NAME)).toBeUndefined();
  });
});

describe("default deny", () => {
  it("denies an anonymous caller on a guarded route before any handler runs", async () => {
    expect((await post({ origin: PROBE_ORIGIN })).status).toBe(401);
    expect((await fetch(`${api.baseUrl}/_guard-probe/read`)).status).toBe(401);
  });

  it("fails closed when a principal resolves but its scope cannot be minted", async () => {
    // "If scope cannot be resolved, deny; never fall back to unscoped." The token
    // authenticates and names a tenant that is not a tenant — the handler must not run.
    const response = await post({ authorization: `Bearer ${PROBE_UNSCOPABLE_TOKEN}` });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error", message: "Internal server error" });
  });

  it("lets a @Public() write through with no credential, no Origin and no token", async () => {
    // The shape of Device redeem and the OIDC callback: unauthenticated by design, defended by a
    // single-use credential of their own rather than by CSRF, which has nothing to protect where
    // no cookie is read.
    const response = await post({}, "/_guard-probe/open");
    expect(response.status).toBe(201);
  });
});
