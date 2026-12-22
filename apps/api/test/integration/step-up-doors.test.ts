import { sessionVaultOf } from "../support/sign-in.js";
import { errorEnvelopeSchema, stepUpRequiredDetailsSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { EmailSignInRateLimit } from "../../src/modules/identity/email-sign-in-rate-limit.js";
import { mintEmailSignInToken } from "../../src/modules/identity/email-sign-in-token.js";
import { mintStepUpEmailToken } from "../../src/modules/identity/step-up-email-token.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, type FakeGoogleIdentity, startFakeGoogle } from "../support/fake-google.js";
import {
  type BrowserCredentials,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  TEST_PUBLIC_ORIGIN,
  type TestApi,
  bootApi,
  cookieNames,
  postAsBrowser,
  signInThroughGoogle,
} from "../support/sign-in.js";

/**
 * **Confirming it is you without leaving the page**, on real routes.
 *
 * Two doors beside the full-page step-up (`step-up.test.ts`), and each case below is one of the
 * properties the amendment argues for:
 *
 * - **by email**: the link goes to the Account's own address, confirms only the session **and the
 *   browser** that asked — not the owner's browser under a stolen session — is spent once, runs out, and is not interchangeable with a sign-in link;
 * - **in a window**: Google's flow with `max_age=0` that lands on the SPA's done page, confirms the
 *   Account that opened it and nobody else, and never issues a session or creates an Account.
 *
 * The link is read where a development boot with no relay puts it — one line on stdout
 * [`email-sign-in.mailer.ts`] — which is how the flow is tested by hand too.
 */

const SECRET = "test-session-secret-that-is-long-enough";
const LINK_PREFIX = "email-step-up link: ";

describeIntegration("step-up without leaving the page", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let printed: string[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const write = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === "string" && chunk.startsWith(LINK_PREFIX)) {
        printed.push(chunk.slice(LINK_PREFIX.length).trim());
        return true;
      }
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    api.resetRegistrationLimit();
    // The per-IP window is one for the whole file (every case comes from 127.0.0.1): a case that asks
    // for links must not spend the next case's allowance.
    api.app.get(EmailSignInRateLimit).clear();
    printed = [];
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await api.close();
    await google.close();
  });

  let people = 0;
  /** A fresh person per case: the per-address mail limit is in memory and outlives a case. */
  function someone(): FakeGoogleIdentity {
    people += 1;
    return { sub: `google-sub-doors-${people}`, email: `person${people}@example.com` };
  }

  async function signIn(identity: FakeGoogleIdentity): Promise<BrowserCredentials> {
    const { sessionCookie, csrfCookie } = await signInThroughGoogle({ api, google, identity });
    if (!sessionCookie) throw new Error("expected a session cookie");
    return { session: sessionCookie, csrf: csrfCookie, vault: await sessionVaultOf(api, sessionCookie) };
  }

  function mintSetupCode(credentials: BrowserCredentials): Promise<Response> {
    return postAsBrowser(api, "/api/dashboard/setup-codes", credentials, { device_name: "Test device", sources: "all" });
  }

  async function staleEverySession(): Promise<void> {
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");
  }

  async function authenticatedAt(credentials: BrowserCredentials): Promise<Date> {
    const session = await readSession(credentials);
    const rows = await schema.query<{ authenticated_at: Date }>(
      "select authenticated_at from sessions where account_id = $1 order by created_at",
      [session.account_id],
    );
    const row = rows.rows[0];
    if (!row) throw new Error("expected a session row");
    return row.authenticated_at;
  }

  async function readSession(credentials: BrowserCredentials): Promise<{
    account_id: string;
    vault_id: string;
    expires_at: string;
    reauthenticated_until?: string;
    sign_in_method?: string | null;
    google_linked?: boolean;
  }> {
    const response = await fetch(`${api.baseUrl}/api/auth/session`, {
      headers: { cookie: `${cookieNames(api).session}=${credentials.session}` },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as { account_id: string; vault_id: string; expires_at: string };
  }

  function stepUpCookieName(): string {
    return api.app.get(ConfigService).config.stepUpCookie.name;
  }

  /**
   * Asks for a link and answers the browser that asked: the same credentials plus the step-up
   * cookie the answer set, as a browser would carry it from then on.
   */
  async function requestLink(
    credentials: BrowserCredentials,
  ): Promise<{ response: Response; token: string | null; asking: BrowserCredentials }> {
    const response = await postAsBrowser(api, "/api/auth/step-up/email/request", credentials);
    const url = printed.at(-1);
    const pair = response.headers
      .getSetCookie()
      .map((line) => line.split(";")[0] ?? "")
      .find((one) => one.startsWith(`${stepUpCookieName()}=`));
    return {
      response,
      token: url === undefined ? null : new URL(url).searchParams.get("token"),
      asking: { ...credentials, more: pair ?? credentials.more },
    };
  }

  function confirmLink(credentials: BrowserCredentials, token: string): Promise<Response> {
    return postAsBrowser(api, "/api/auth/step-up/email/confirm", credentials, { token });
  }

  describe("the door follows how the session signed in", () => {
    async function signInByEmail(email: string): Promise<BrowserCredentials> {
      const minted = mintEmailSignInToken(email, SECRET);
      const response = await fetch(`${api.baseUrl}/api/auth/email/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: TEST_PUBLIC_ORIGIN },
        body: JSON.stringify({ token: minted.token }),
      });
      expect(response.status).toBe(200);
      const pairs = response.headers.getSetCookie().map((line) => line.split(";")[0] ?? "");
      const names = cookieNames(api);
      const value = (name: string) => pairs.find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1);
      return { session: value(names.session), csrf: value(names.csrf), vault: await sessionVaultOf(api, value(names.session)!) };
    }

    async function methods(): Promise<(string | null)[]> {
      const rows = await schema.query<{ sign_in_method: string | null }>("select sign_in_method from sessions order by created_at");
      return rows.rows.map((row) => row.sign_in_method);
    }

    it("stores google for a Google sign-in and email for a link, and says both on the session read", async () => {
      const google = await signIn(someone());
      people += 1;
      const byEmail = await signInByEmail(`link${people}@example.com`);

      expect(await methods()).toEqual(["google", "email"]);
      expect(await readSession(google)).toMatchObject({ sign_in_method: "google", google_linked: true });
      expect(await readSession(byEmail)).toMatchObject({ sign_in_method: "email", google_linked: false });
    });

    it("names the email session's door in the refusal, and says Google is not a door", async () => {
      people += 1;
      const credentials = await signInByEmail(`link${people}@example.com`);
      await staleEverySession();

      const refused = await mintSetupCode(credentials);

      const details = stepUpRequiredDetailsSchema.parse(errorEnvelopeSchema.parse(await refused.json()).details);
      expect(details).toMatchObject({ sign_in_method: "email", google_linked: false });
    });

    it("keeps the method through a step-up — confirming is not signing in again", async () => {
      people += 1;
      const credentials = await signInByEmail(`link${people}@example.com`);
      await staleEverySession();
      const { token, asking } = await requestLink(credentials);
      if (token === null) throw new Error("expected a link");

      expect((await confirmLink(asking, token)).status).toBe(200);

      expect(await methods()).toEqual(["email"]);
      expect(await readSession(credentials)).toMatchObject({ sign_in_method: "email" });
    });
  });

  describe("by email", () => {
    it("names both doors in the refusal, and orders them for an Account with Google", async () => {
      const credentials = await signIn(someone());
      await staleEverySession();

      const refused = await mintSetupCode(credentials);

      expect(refused.status).toBe(403);
      const details = stepUpRequiredDetailsSchema.parse(errorEnvelopeSchema.parse(await refused.json()).details);
      expect(details).toMatchObject({
        step_up_path: "/api/auth/google/step-up",
        window_path: "/api/auth/google/step-up/window",
        email_path: "/api/auth/step-up/email/request",
        google_linked: true,
        sign_in_method: "google",
      });
    });

    it("mails the Account's own address, and answers it shortened", async () => {
      const identity = someone();
      const credentials = await signIn(identity);

      const { response, token } = await requestLink(credentials);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sent: true, to: `p…@example.com` });
      expect(token).not.toBeNull();
      expect(printed.at(-1)?.startsWith(`${TEST_PUBLIC_ORIGIN}/app/confirm/email?token=`)).toBe(true);
    });

    it("confirms the session that asked — same row, clock moved, ceiling not — and the refused write goes through", async () => {
      const credentials = await signIn(someone());
      await staleEverySession();
      const before = await authenticatedAt(credentials);
      const expiresBefore = (await readSession(credentials)).expires_at;
      expect((await mintSetupCode(credentials)).status).toBe(403);

      const { token, asking } = await requestLink(credentials);
      if (token === null) throw new Error("expected a link");
      const confirmed = await confirmLink(asking, token);

      expect(confirmed.status).toBe(200);
      expect(await confirmed.json()).toEqual({ confirmed: true });
      // A spent link has nothing left to bind: the cookie goes with it.
      expect(confirmed.headers.getSetCookie().some((line) => line.startsWith(`${stepUpCookieName()}=;`))).toBe(true);
      expect((await authenticatedAt(credentials)).getTime()).toBeGreaterThan(before.getTime());
      expect((await readSession(credentials)).expires_at).toBe(expiresBefore);
      expect((await mintSetupCode(credentials)).status).toBe(201);
    });

    it("says until when the session is recent, so the page can tell it is done", async () => {
      const credentials = await signIn(someone());
      const session = await readSession(credentials);
      const at = await authenticatedAt(credentials);

      expect(Date.parse(session.reauthenticated_until ?? "")).toBe(at.getTime() + 60 * 60 * 1000);
    });

    it("spends a link once", async () => {
      const credentials = await signIn(someone());
      const { token, asking } = await requestLink(credentials);
      if (token === null) throw new Error("expected a link");

      expect((await confirmLink(asking, token)).status).toBe(200);
      const again = await confirmLink(asking, token);

      expect(again.status).toBe(409);
      expect(((await again.json()) as { error: string }).error).toBe("link_used");
    });

    it("refuses a link opened in another browser, and leaves it unspent for the right one", async () => {
      const identity = someone();
      const asked = await signIn(identity);
      const elsewhere = await signIn(identity);
      const { token, asking } = await requestLink(asked);
      if (token === null) throw new Error("expected a link");

      const refused = await confirmLink({ ...elsewhere, more: asking.more }, token);

      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toBe("step_up_other_session");
      expect((await confirmLink(asking, token)).status).toBe(200);
    });

    it("refuses the owner's browser under a stolen session — same session, no step-up cookie — and spends nothing", async () => {
      // The thief and the owner hold one session cookie. The thief asks; the owner opens the mail.
      const owner = await signIn(someone());
      await staleEverySession();
      const thief = { ...owner };
      const { token, asking } = await requestLink(thief);
      if (token === null) throw new Error("expected a link");

      const refused = await confirmLink(owner, token);

      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toBe("step_up_other_session");
      expect((await mintSetupCode(owner)).status).toBe(403);
      // Not spent: the asking browser still can.
      expect((await confirmLink(asking, token)).status).toBe(200);
    });

    it("sets the step-up cookie HttpOnly for the link's lifetime, and keeps it for another link", async () => {
      const credentials = await signIn(someone());
      const first = await requestLink(credentials);
      const line = first.response.headers.getSetCookie().find((one) => one.startsWith(`${stepUpCookieName()}=`));
      expect(line).toContain("HttpOnly");
      expect(line).toContain("SameSite=Lax");
      expect(line).toContain("Path=/");
      expect(line).toContain("Max-Age=900");

      const second = await requestLink(first.asking);
      expect(second.asking.more).toBe(first.asking.more);
      if (first.token === null) throw new Error("expected a link");
      expect((await confirmLink(second.asking, first.token)).status).toBe(200);
    });

    it("refuses a link that has run out", async () => {
      const credentials = await signIn(someone());
      const session = await readSession(credentials);
      const row = await schema.query<{ id: string }>("select id from sessions where account_id = $1", [session.account_id]);
      const sessionId = row.rows[0]?.id;
      if (!sessionId) throw new Error("expected a session row");
      const old = mintStepUpEmailToken(
        { sessionId, accountId: session.account_id, browser: "any" },
        SECRET,
        new Date(Date.now() - 16 * 60 * 1000),
      );

      const refused = await confirmLink(credentials, old.token);

      expect(refused.status).toBe(410);
      expect(((await refused.json()) as { error: string }).error).toBe("link_expired");
    });

    it("keeps the two kinds of link apart, in both directions", async () => {
      const identity = someone();
      const credentials = await signIn(identity);
      const signInLink = mintEmailSignInToken(identity.email, SECRET);

      const asStepUp = await confirmLink(credentials, signInLink.token);
      expect(asStepUp.status).toBe(400);
      expect(((await asStepUp.json()) as { error: string }).error).toBe("invalid_token");

      const { token } = await requestLink(credentials);
      if (token === null) throw new Error("expected a link");
      const asSignIn = await fetch(`${api.baseUrl}/api/auth/email/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: TEST_PUBLIC_ORIGIN },
        body: JSON.stringify({ token }),
      });
      expect(asSignIn.status).toBe(400);
    });

    it("limits links per address, and says how long to wait", async () => {
      const credentials = await signIn(someone());
      for (let i = 0; i < 5; i += 1) {
        expect((await requestLink(credentials)).response.status).toBe(200);
      }

      const limited = await requestLink(credentials);

      expect(limited.response.status).toBe(429);
      expect(limited.response.headers.get("retry-after")).toBe("60");
    });

    it("needs a session and the double-submit token, like every other write", async () => {
      const credentials = await signIn(someone());

      expect((await postAsBrowser(api, "/api/auth/step-up/email/request", {})).status).toBe(401);
      const noCsrf = await postAsBrowser(api, "/api/auth/step-up/email/request", { session: credentials.session });
      expect(noCsrf.status).toBe(403);
      expect(printed).toHaveLength(0);
    });
  });

  describe("in a window of its own", () => {
    async function startWindow(credentials: BrowserCredentials): Promise<{ signInCookie: string; authorizeUrl: string }> {
      const names = cookieNames(api);
      const started = await fetch(`${api.baseUrl}/api/auth/google/step-up/window`, {
        redirect: "manual",
        headers: { cookie: `${names.session}=${credentials.session}` },
      });
      expect(started.status).toBe(302);
      const signInCookie = started.headers
        .getSetCookie()
        .map((line) => line.split(";")[0] ?? "")
        .find((pair) => pair.startsWith(`${names.signIn}=`))
        ?.slice(names.signIn.length + 1);
      const authorizeUrl = started.headers.get("location");
      if (!signInCookie || !authorizeUrl) throw new Error("the window did not start a flow");
      return { signInCookie, authorizeUrl };
    }

    async function finish(
      credentials: BrowserCredentials,
      started: { signInCookie: string; authorizeUrl: string },
      as: FakeGoogleIdentity,
      query: Record<string, string> = {},
    ): Promise<Response> {
      const names = cookieNames(api);
      google.next(as);
      const authorized = await fetch(started.authorizeUrl, { redirect: "manual" });
      const redirected = new URL(authorized.headers.get("location") ?? "");
      const callback = new URL(`${api.baseUrl}/api/auth/google/callback`);
      const params = { code: redirected.searchParams.get("code") ?? "", state: redirected.searchParams.get("state") ?? "", ...query };
      for (const [key, value] of Object.entries(params)) callback.searchParams.set(key, value);
      return fetch(callback, {
        redirect: "manual",
        headers: { cookie: `${names.signIn}=${started.signInCookie}; ${names.session}=${credentials.session}` },
      });
    }

    it("confirms the session that opened it and lands on the done page, with no new session", async () => {
      const identity = someone();
      const credentials = await signIn(identity);
      await staleEverySession();
      const before = await authenticatedAt(credentials);

      const started = await startWindow(credentials);
      expect(new URL(started.authorizeUrl).searchParams.get("max_age")).toBe("0");
      const landed = await finish(credentials, started, identity);

      expect(landed.status).toBe(302);
      expect(landed.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/confirm/done`);
      expect(landed.headers.getSetCookie().some((line) => line.startsWith(`${cookieNames(api).session}=`))).toBe(false);
      expect((await authenticatedAt(credentials)).getTime()).toBeGreaterThan(before.getTime());
      expect((await mintSetupCode(credentials)).status).toBe(201);
    });

    it("changes nothing for a different Google account — no session, no Account, no clock", async () => {
      const credentials = await signIn(someone());
      await staleEverySession();
      const before = await authenticatedAt(credentials);
      const accountsBefore = (await schema.query("select id from accounts")).rows.length;

      const landed = await finish(credentials, await startWindow(credentials), someone());

      expect(landed.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/confirm/done?reason=other_account`);
      expect(landed.headers.getSetCookie().some((line) => line.startsWith(`${cookieNames(api).session}=`))).toBe(false);
      expect((await schema.query("select id from accounts")).rows.length).toBe(accountsBefore);
      expect((await authenticatedAt(credentials)).getTime()).toBe(before.getTime());
    });

    it("lands with a reason when the person cancels at Google", async () => {
      const identity = someone();
      const credentials = await signIn(identity);

      const landed = await finish(credentials, await startWindow(credentials), identity, { error: "access_denied" });

      expect(landed.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/confirm/done?reason=google_cancelled`);
    });

    it("lands signed_out when the browser no longer holds the session it was opened for", async () => {
      const identity = someone();
      const credentials = await signIn(identity);
      const started = await startWindow(credentials);
      await postAsBrowser(api, "/api/auth/logout", credentials);

      const landed = await finish(credentials, started, identity);

      expect(landed.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/confirm/done?reason=signed_out`);
      expect(landed.headers.getSetCookie().some((line) => line.startsWith(`${cookieNames(api).session}=`))).toBe(false);
    });
  });
});
