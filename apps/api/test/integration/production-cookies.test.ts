import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
  postAsBrowser,
  signInThroughGoogle,
} from "../support/sign-in.js";

/**
 * **The compensating control for a dev loop that cannot catch a cookie mistake**.
 *
 * `platform/config` **deliberately weakens the cookies in development**: the name resolves to
 * `session` rather than `__Host-session`, and the `Secure` + `__Host-` invariant that refuses the
 * boot is skipped when `isDevelopment`. So the dev loop, however faithful its origin, exercises a
 * *different cookie* from production by construction, and no amount of contorting the dev server
 * changes that. **the control is a test, not a more
 * faithful dev server**. and this file is it.
 *
 * `cookies.test.ts` asserts that `serializeCookie` honours what it is *given*; `config.test.ts`
 * asserts what a production environment *resolves to*. Neither of them would notice a writer that
 * stopped passing `httpOnly`, or one that started passing a `Domain`. What is asserted here is the
 * **header the running server actually put on the wire**, for every cookie it writes.
 *
 * ## Why two boots, and what each one is for
 *
 * A single `NODE_ENV=production` boot cannot complete a sign-in: `GOOGLE_OIDC_ISSUER_URL` is
 * refused outside development, on purpose — *who signs our `id_token`s* is not a question an
 * environment variable may answer in a deployment [`config.schema.ts`]. Weakening that to test a
 * cookie would trade one boot invariant for another, so the flow is split instead:
 *
 * 1. **Production's resolved cookie config, under a development `NODE_ENV`** — the two documented
 *    overrides set to exactly what `parseConfig` resolves outside development. A real Google
 *    sign-in runs, so the *freshly issued session cookie* and the double-submit cookie beside it are
 *    real headers off a real callback.
 * 2. **A genuine `NODE_ENV=production` boot**, with no overrides at all, against the same schema —
 *    carrying phase 1's session token in by hand, which a browser could not do and `fetch` can.
 *    It re-asserts the sign-in cookie, which is what proves phase 1's overrides were not a lie: the
 *    same three `__Host-` names come out of a config nobody nudged.
 *
 * Between them every cookie writer in this codebase is covered by a real response header:
 * `AuthController.#signInCookieHeader` and `#expiredSignInCookieHeader`,
 * `SessionService.sessionCookieHeader` and `expiredSessionCookieHeader`, `csrfCookieHeader`
 * from both the callback and the guard's reissue, and `AuthController.#stepUpCookieHeader` and
 * `#expiredStepUpCookieHeader`.
 */

const PRODUCTION_SESSION_COOKIE = "__Host-session";
const PRODUCTION_SIGN_IN_COOKIE = "__Host-session_signin";
const PRODUCTION_CSRF_COOKIE = "__Host-session_csrf";
const PRODUCTION_STEP_UP_COOKIE = "__Host-session_stepup";
const STEP_UP_LINK_PREFIX = "email-step-up link: ";

/** The two escape hatches, set to the values a production boot resolves on its own. */
const PRODUCTION_COOKIE_OVERRIDES = {
  SESSION_COOKIE_NAME: PRODUCTION_SESSION_COOKIE,
  SESSION_COOKIE_SECURE: "true",
} as const;

interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  /** Lower-cased attribute name → value, or `""` for a valueless flag like `HttpOnly`. */
  readonly attributes: ReadonlyMap<string, string>;
}

function parseSetCookie(header: string): ParsedCookie {
  const [pair, ...rest] = header.split(";");
  const separator = pair?.indexOf("=") ?? -1;
  const attributes = new Map<string, string>();
  for (const attribute of rest) {
    const index = attribute.indexOf("=");
    if (index === -1) attributes.set(attribute.trim().toLowerCase(), "");
    else attributes.set(attribute.slice(0, index).trim().toLowerCase(), attribute.slice(index + 1).trim());
  }
  return { name: pair?.slice(0, separator).trim() ?? "", value: pair?.slice(separator + 1).trim() ?? "", attributes };
}

function setCookie(response: Response, name: string): ParsedCookie {
  const header = response.headers.getSetCookie().find((candidate) => candidate.startsWith(`${name}=`));
  if (header === undefined) {
    throw new Error(`no Set-Cookie for ${name}; got ${JSON.stringify(response.headers.getSetCookie())}`);
  }
  return parseSetCookie(header);
}

/**
 * The whole invariant, in one place, applied to every cookie this server writes.
 *
 * `httpOnly` is a parameter rather than a constant for exactly one cookie: the double-submit token
 * is written **without** it, deliberately, because the SPA has to read the value it echoes back. Passing `false` there is the assertion that the exception is still exactly
 * one cookie wide.
 */
function expectProductionAttributes(cookie: ParsedCookie, options: { readonly httpOnly: boolean }): void {
  expect(cookie.name.startsWith("__Host-"), `${cookie.name} must carry the __Host- prefix`).toBe(true);
  expect(cookie.attributes.has("secure"), `${cookie.name} must be Secure`).toBe(true);
  expect(cookie.attributes.has("httponly"), `${cookie.name} HttpOnly`).toBe(options.httpOnly);
  expect(cookie.attributes.get("samesite"), `${cookie.name} must be SameSite=Lax`).toBe("Lax");
  expect(cookie.attributes.get("path"), `${cookie.name} must be Path=/`).toBe("/");
  // The `__Host-` prefix *forbids* a Domain, and that is half of what the prefix buys: no subdomain
  // can widen or overwrite the cookie. A browser silently rejects the whole cookie if one appears,
  // so this is the assertion that would otherwise fail as "sign-in stopped working in production".
  expect(cookie.attributes.has("domain"), `${cookie.name} must carry no Domain`).toBe(false);
}

describeIntegration("the cookies a production-shaped server actually emits", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;

  /** Phase 1: production's resolved cookie config, with a fake issuer so the flow can complete. */
  let signInStart: Response;
  let callback: Response;
  let sessionToken: string;
  let stepUpRequest: Response;
  let stepUpConfirm: Response;

  /** Phase 2: a genuine `NODE_ENV=production` boot against the same schema. */
  let productionStart: Response;
  let productionSession: Response;
  let productionLogout: Response;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);

    const withProductionCookies = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: PRODUCTION_COOKIE_OVERRIDES,
    });
    try {
      signInStart = await fetch(`${withProductionCookies.baseUrl}/api/auth/google/start`, { redirect: "manual" });
      const signedIn = await signInThroughGoogle({
        api: withProductionCookies,
        google,
        identity: { sub: "google-sub-production-cookies", email: "cookies@example.com" },
      });
      callback = signedIn.response;
      if (signedIn.sessionCookie === undefined) throw new Error("the sign-in issued no session cookie");
      sessionToken = signedIn.sessionCookie;
      const sessionResponse = await fetch(`${withProductionCookies.baseUrl}/api/auth/session`, { headers: { cookie: `${PRODUCTION_SESSION_COOKIE}=${sessionToken}` } });
      const vault = ((await sessionResponse.json()) as { vault_id: string }).vault_id;
      // No SMTP here, so the mailer prints the link [email-sign-in.mailer.ts]; catch it to confirm.
      let link: string | undefined;
      const printed = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
        if (typeof chunk === "string" && chunk.startsWith(STEP_UP_LINK_PREFIX)) {
          link = chunk.slice(STEP_UP_LINK_PREFIX.length).trim();
        }
        return true;
      }) as typeof process.stdout.write);
      try {
        stepUpRequest = await postAsBrowser(withProductionCookies, "/api/auth/step-up/email/request", {
          session: signedIn.sessionCookie,
          csrf: signedIn.csrfCookie,
          vault,
        });
      } finally {
        printed.mockRestore();
      }
      const token = link === undefined ? null : new URL(link).searchParams.get("token");
      if (token === null) throw new Error("the step-up request printed no link");
      stepUpConfirm = await postAsBrowser(
        withProductionCookies,
        "/api/auth/step-up/email/confirm",
        {
          session: signedIn.sessionCookie,
          csrf: signedIn.csrfCookie,
          vault,
          more: `${PRODUCTION_STEP_UP_COOKIE}=${setCookie(stepUpRequest, PRODUCTION_STEP_UP_COOKIE).value}`,
        },
        { token },
      );
    } finally {
      await withProductionCookies.close();
    }

    // `parseConfig` refuses a Source client equal to the
    // sign-in client, so these are deliberately a different pair [config.schema.ts].
    const production = await bootApi({
      schema: schema.name,
      env: {
        NODE_ENV: "production",
        GOOGLE_SOURCE_CLIENT_ID: "test-source-client",
        GOOGLE_SOURCE_CLIENT_SECRET: "test-source-secret",
      },
    });
    try {
      productionStart = await fetch(`${production.baseUrl}/api/auth/google/start`, { redirect: "manual" });

      // The guard reissues the double-submit cookie to a browser that has the session and not the
      // token, which is the only way to see a *production* CSRF cookie without a callback.
      const cookie = `${PRODUCTION_SESSION_COOKIE}=${sessionToken}`;
      productionSession = await fetch(`${production.baseUrl}/api/auth/session`, { headers: { cookie } });
      const csrf = setCookie(productionSession, PRODUCTION_CSRF_COOKIE).value;

      productionLogout = await fetch(`${production.baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: {
          cookie: `${cookie}; ${PRODUCTION_CSRF_COOKIE}=${csrf}`,
          origin: TEST_PUBLIC_ORIGIN,
          [CSRF_HEADER]: csrf,
        },
      });
    } finally {
      await production.close();
    }
  });

  afterAll(async () => {
    await google.close();
  });

  describe("phase 1 — the cookies only a completed sign-in can produce", () => {
    it("issues the session cookie with the required security attributes", () => {
      expect(callback.status).toBe(302);

      expectProductionAttributes(setCookie(callback, PRODUCTION_SESSION_COOKIE), { httpOnly: true });
    });

    it("issues the double-submit cookie beside it — the same, minus HttpOnly and only that", () => {
      expectProductionAttributes(setCookie(callback, PRODUCTION_CSRF_COOKIE), { httpOnly: false });
    });

    it("expires the sign-in cookie on the way through the callback, with matching attributes", () => {
      // A browser matches an expiry on name, path and Secure; an expiry written with different
      // attributes silently leaves the cookie in place, which here would leave a used `state` alive.
      const expired = setCookie(callback, PRODUCTION_SIGN_IN_COOKIE);

      expectProductionAttributes(expired, { httpOnly: true });
      expect(expired.value).toBe("");
      expect(expired.attributes.get("max-age")).toBe("0");
    });

    it("binds a step-up link to the asking browser with a cookie under the same attributes", () => {
      expect(stepUpRequest.status).toBe(200);

      const cookie = setCookie(stepUpRequest, PRODUCTION_STEP_UP_COOKIE);
      expectProductionAttributes(cookie, { httpOnly: true });
      expect(cookie.attributes.get("max-age")).toBe("900");
    });

    it("expires the step-up cookie once its link is spent, with matching attributes", () => {
      expect(stepUpConfirm.status).toBe(200);

      const expired = setCookie(stepUpConfirm, PRODUCTION_STEP_UP_COOKIE);
      expectProductionAttributes(expired, { httpOnly: true });
      expect(expired.value).toBe("");
      expect(expired.attributes.get("max-age")).toBe("0");
    });

    it("seals the sign-in cookie on the way out, under the same attributes", () => {
      expect(signInStart.status).toBe(302);

      expectProductionAttributes(setCookie(signInStart, PRODUCTION_SIGN_IN_COOKIE), { httpOnly: true });
    });
  });

  describe("phase 2 — a genuine NODE_ENV=production boot", () => {
    it("resolves the same three cookie names with no override in sight", () => {
      // This is what makes phase 1 evidence rather than a rehearsal: production reaches the `__Host-`
      // names by itself, so the overrides above described it rather than substituting for it.
      expect(productionStart.status).toBe(302);
      expect(productionStart.headers.getSetCookie()).toHaveLength(1);
      expectProductionAttributes(setCookie(productionStart, PRODUCTION_SIGN_IN_COOKIE), { httpOnly: true });
    });

    it("reissues the double-submit cookie from the guard, not only from the callback", () => {
      expect(productionSession.status).toBe(200);

      expectProductionAttributes(setCookie(productionSession, PRODUCTION_CSRF_COOKIE), { httpOnly: false });
    });

    it("expires the session cookie on logout with the attributes a browser matches on", () => {
      expect(productionLogout.status).toBe(204);
      const expired = setCookie(productionLogout, PRODUCTION_SESSION_COOKIE);

      expectProductionAttributes(expired, { httpOnly: true });
      expect(expired.value).toBe("");
      expect(expired.attributes.get("max-age")).toBe("0");
      expect(expired.attributes.get("expires")).toContain("01 Jan 1970");
    });
  });
});
