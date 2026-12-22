import { afterAll, beforeAll, expect, it } from "vitest";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  TEST_PUBLIC_ORIGIN,
  type TestApi,
  bootApi,
  signInThroughGoogle,
} from "../support/sign-in.js";

/**
 * The CSRF layers against the **real** app: a real Google sign-in, a real session row, a real
 * session id inside the HMAC.
 *
 * `csrf-guard.test.ts` proves the policy against a probe module, where the session is stood in for.
 * This proves the two things that only the real path can: that the double-submit cookie is
 * *reissued on sign-in* beside the session cookie it is bound to, and that a state-changing request
 * carrying a genuine session cookie is still refused without an `Origin` and a matching token.
 */

const CSRF_COOKIE_NAME = "session_csrf";

function setCookie(headers: Headers, name: string): string | undefined {
  return headers.getSetCookie().find((header) => header.startsWith(`${name}=`));
}

function cookieValue(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [pair] = header.split(";");
  const value = pair?.slice((pair?.indexOf("=") ?? -1) + 1).trim();
  return value === "" ? undefined : value;
}

describeIntegration("CSRF on a real sign-in", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const identity = { sub: "google-sub-csrf", email: "csrf@example.com" };

  it("refuses a state-changing request from a real session with no Origin, and accepts it with both halves", async () => {
    const { sessionCookie, response } = await signInThroughGoogle({ api, google, identity });
    const csrf = cookieValue(setCookie(response.headers, CSRF_COOKIE_NAME));
    expect(csrf).toBeDefined();

    // The one state-changing route the app registers today. Which route it is does not matter to
    // this assertion — the inventory in `route-invariants.test.ts` is what keeps the list honest;
    // what matters is that the guard, not the handler, is what refuses it.
    const path = "/api/auth/logout";
    const cookie = `session=${sessionCookie}; ${CSRF_COOKIE_NAME}=${csrf}`;

    const withoutOrigin = await fetch(`${api.baseUrl}${path}`, {
      method: "POST",
      headers: { cookie, [CSRF_HEADER]: csrf ?? "" },
    });
    expect(withoutOrigin.status).toBe(403);
    expect(await withoutOrigin.json()).toEqual({ error: "forbidden", message: "The request origin was not accepted" });

    const withoutToken = await fetch(`${api.baseUrl}${path}`, {
      method: "POST",
      headers: { cookie, origin: TEST_PUBLIC_ORIGIN },
    });
    expect(withoutToken.status).toBe(403);

    // Both halves, and the session row is what the token is bound to — a token minted for another
    // session would not verify against this one.
    const accepted = await fetch(`${api.baseUrl}${path}`, {
      method: "POST",
      headers: { cookie, origin: TEST_PUBLIC_ORIGIN, [CSRF_HEADER]: csrf ?? "" },
    });
    expect(accepted.status).not.toBe(403);
    expect(accepted.status).toBeLessThan(400);
  });

  it("issues a token on a safe request when the browser has none, so a write is recoverable", async () => {
    const { sessionCookie } = await signInThroughGoogle({ api, google, identity });

    // The session cookie alone — the CSRF cookie dropped, cleared or outlived. A mechanism that
    // could only mint at sign-in would leave this browser unable to write ever again.
    const read = await fetch(`${api.baseUrl}/api/auth/session`, { headers: { cookie: `session=${sessionCookie}` } });
    expect(read.status).toBe(200);

    const reissued = cookieValue(setCookie(read.headers, CSRF_COOKIE_NAME));
    expect(reissued).toBeDefined();

    const write = await fetch(`${api.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        cookie: `session=${sessionCookie}; ${CSRF_COOKIE_NAME}=${reissued}`,
        origin: TEST_PUBLIC_ORIGIN,
        [CSRF_HEADER]: reissued ?? "",
      },
    });
    expect(write.status).toBeLessThan(400);
  });
});
