import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { addVault } from "../support/account-fixture.js";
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
 * A refused callback is a landing on the sign-in screen with a closed-set `reason` — never a JSON
 * body in a browser tab, and never anything of Google's own [`auth.controller.ts`, `callback`].
 */
function expectRefusedTo(response: Response, reason: "google_cancelled" | "google_failed" | "rate_limited"): void {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  expect(`${location.pathname}${location.search}`).toBe(`/app/sign-in?reason=${reason}`);
}

/**
 * The sign-in path, end to end, against real Postgres and the real api entrypoint.
 *
 * **What is faked and what that costs is written down in `../support/fake-google.ts`** — read it
 * before reading a green run as "Google sign-in works". In one line: the issuer is local, so the
 * signature verification, PKCE and client authentication are exercised for real, and Google's own
 * behaviour is not exercised at all.
 */

describeIntegration("google sign-in", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });

  // Every case here signs in from 127.0.0.1, and several create an Account. The per-IP registration
  // limit  counts those and does not care that `afterEach` truncated the tables — so
  // the counters are dropped between cases, exactly as a restart drops them.
  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const identity = { sub: "google-sub-1", email: "person@example.com" };

  it("starts the flow with PKCE S256 and a sealed sign-in cookie", async () => {
    const response = await fetch(`${api.baseUrl}/api/auth/google/start`, { redirect: "manual" });

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("client_id")).toBe(TEST_CLIENT_ID);

    // redirect_uri is built from our own configuration and never from request input.
    expect(location.searchParams.get("redirect_uri")).toBe(`${TEST_PUBLIC_ORIGIN}/api/auth/google/callback`);

    const setCookie = response.headers.getSetCookie().join("\n");
    expect(setCookie).toContain("session_signin=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    // The cookie is sealed, not signed: the PKCE verifier must not be readable from it.
    expect(setCookie).toMatch(/session_signin=v1\./);
  });

  it("creates an Account and its Vault in one transaction, and a session row", async () => {
    const { response, sessionCookie } = await signInThroughGoogle({ api, google, identity });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/`);
    expect(sessionCookie).toBeDefined();

    const accounts = await schema.query<{ id: string; google_sub: string; email: string }>("select * from accounts");
    expect(accounts.rows).toHaveLength(1);
    expect(accounts.rows[0]?.google_sub).toBe(identity.sub);
    expect(accounts.rows[0]?.email).toBe(identity.email);

    const vaults = await schema.query<{ account_id: string }>("select * from vaults");
    expect(vaults.rows).toHaveLength(1);
    expect(vaults.rows[0]?.account_id).toBe(accounts.rows[0]?.id);

    // Only the SHA-256 is stored  — the cookie's own bytes are nowhere in the row.
    const sessions = await schema.query<{ token_sha256: string; authenticated_at: Date; expires_at: Date }>(
      "select * from sessions",
    );
    expect(sessions.rows).toHaveLength(1);
    expect(sessions.rows[0]?.token_sha256).toBe(createHash("sha256").update(sessionCookie ?? "").digest("hex"));
    expect(sessions.rows[0]?.token_sha256).not.toBe(sessionCookie);

    // 14 days absolute, and `authenticated_at` is stamped at sign-in.
    const lifetimeMs = (sessions.rows[0]?.expires_at.getTime() ?? 0) - Date.now();
    expect(lifetimeMs).toBeGreaterThan(13.9 * 24 * 60 * 60 * 1000);
    expect(lifetimeMs).toBeLessThan(14.1 * 24 * 60 * 60 * 1000);
    expect(sessions.rows[0]?.authenticated_at).toBeInstanceOf(Date);
  });

  it("creates neither row on a second sign-in by the same google_sub, and resolves the same Account", async () => {
    const first = await signInThroughGoogle({ api, google, identity });
    const second = await signInThroughGoogle({ api, google, identity });

    expect(first.response.status).toBe(302);
    expect(second.response.status).toBe(302);

    const accounts = await schema.query<{ id: string }>("select * from accounts");
    const vaults = await schema.query<{ id: string }>("select * from vaults");
    expect(accounts.rows).toHaveLength(1);
    expect(vaults.rows).toHaveLength(1);

    // Same Account, and the two sessions are distinct rows on it — one per sign-in.
    const firstSession = await sessionOf(first.sessionCookie);
    const secondSession = await sessionOf(second.sessionCookie);
    expect(firstSession.account_id).toBe(secondSession.account_id);
    expect(firstSession.account_id).toBe(accounts.rows[0]?.id);
    expect(firstSession.id).not.toBe(secondSession.id);
  });

  it("refreshes the email from Google on a later sign-in, without creating a second Account", async () => {
    await signInThroughGoogle({ api, google, identity });
    await signInThroughGoogle({ api, google, identity: { ...identity, email: "renamed@example.com" } });

    const accounts = await schema.query<{ email: string }>("select * from accounts");
    expect(accounts.rows).toHaveLength(1);
    expect(accounts.rows[0]?.email).toBe("renamed@example.com");
  });

  it("leaves neither row behind when the Vault insert fails mid-transaction", async () => {
    // Proving the transaction rather than asserting it: a real database constraint breaks the
    // *second* insert, with no stub anywhere in the path. If the two writes were not in one
    // transaction, the Account would survive its Vault's failure — which is a principal that
    // resolves to no tenant, and no later code path would repair it.
    await schema.query("alter table vaults add constraint vaults_refuse_inserts check (false) not valid");
    try {
      const { response } = await signInThroughGoogle({
        api,
        google,
        identity: { sub: "google-sub-rollback", email: "rollback@example.com" },
      });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal_error", message: "Internal server error" });
    } finally {
      await schema.query("alter table vaults drop constraint vaults_refuse_inserts");
    }

    expect((await schema.query("select * from accounts")).rows).toHaveLength(0);
    expect((await schema.query("select * from vaults")).rows).toHaveLength(0);
    expect((await schema.query("select * from sessions")).rows).toHaveLength(0);
  });

  it("rejects an id_token signed with a key that is not in the JWKS", async () => {
    // The rogue key is published under the *same* `kid`, so `jose` finds a key and the signature
    // check is what fails — not the key lookup.
    const { response, sessionCookie } = await signInThroughGoogle({
      api,
      google,
      identity: { sub: "google-sub-forged", email: "forged@example.com", signWithRogueKey: true },
    });

    expectRefusedTo(response, "google_failed");
    expect(sessionCookie).toBeUndefined();
    expect((await schema.query("select * from accounts")).rows).toHaveLength(0);
    expect((await schema.query("select * from sessions")).rows).toHaveLength(0);
  });

  it("rejects an id_token whose email is not verified", async () => {
    const { response } = await signInThroughGoogle({
      api,
      google,
      identity: { sub: "google-sub-unverified", email: "unverified@example.com", emailVerified: false },
    });

    expectRefusedTo(response, "google_failed");
    expect((await schema.query("select * from accounts")).rows).toHaveLength(0);
  });

  it("rejects a state that does not match the sealed cookie, and a callback with no cookie at all", async () => {
    const tampered = await signInThroughGoogle({ api, google, identity, overrides: { state: "not-the-state" } });
    expectRefusedTo(tampered.response, "google_failed");

    const cookieless = await signInThroughGoogle({ api, google, identity, overrides: { signInCookie: null } });
    expectRefusedTo(cookieless.response, "google_failed");

    expect((await schema.query("select * from accounts")).rows).toHaveLength(0);
  });

  it("consumes the sign-in cookie once — replaying the same callback fails", async () => {
    const first = await signInThroughGoogle({ api, google, identity });
    expect(first.response.status).toBe(302);

    // The same code and state, presented again with the same cookie. The fake issuer has already
    // spent the code, exactly as Google would have.
    const replay = await fetch(
      `${api.baseUrl}/api/auth/google/callback?code=${encodeURIComponent(first.code)}&state=${encodeURIComponent(first.state)}`,
      { redirect: "manual", headers: { cookie: `session_signin=${first.signInCookie}` } },
    );

    expectRefusedTo(replay, "google_failed");
    expect((await schema.query("select * from accounts")).rows).toHaveLength(1);
  });

  /**
   * *Cancel* at Google's consent screen is the most ordinary ending this route has, and it used to be
   * a `401` envelope — raw JSON in a browser tab and no way back.
   */
  it("sends a person who cancelled at Google back to the sign-in screen, saying so and repeating nothing of Google's", async () => {
    const response = await fetch(`${api.baseUrl}/api/auth/google/callback?error=access_denied&state=anything`, { redirect: "manual" });
    expectRefusedTo(response, "google_cancelled");

    const other = await fetch(`${api.baseUrl}/api/auth/google/callback?error=consent_required`, { redirect: "manual" });
    expectRefusedTo(other, "google_failed");
    expect(other.headers.get("location")).not.toContain("consent_required");
  });

  it("sends someone who already holds a session back into the app, not to a sign-in screen, when a step-up is refused", async () => {
    const { sessionCookie } = await signInThroughGoogle({ api, google, identity });
    const response = await fetch(`${api.baseUrl}/api/auth/google/callback?error=access_denied`, {
      redirect: "manual",
      headers: { cookie: `session=${sessionCookie}` },
    });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location") ?? "").pathname).toBe("/app/");
  });

  it("round-trips the session cookie, and denies the next request the moment the row is deleted", async () => {
    const { sessionCookie } = await signInThroughGoogle({ api, google, identity });
    const withCookie = { headers: { cookie: `session=${sessionCookie}` } };

    const before = await fetch(`${api.baseUrl}/api/auth/session`, withCookie);
    expect(before.status).toBe(200);
    const body = (await before.json()) as { account_id: string; vault_id: string };
    const accounts = await schema.query<{ id: string }>("select * from accounts");
    const vaults = await schema.query<{ id: string }>("select * from vaults");
    expect(body.account_id).toBe(accounts.rows[0]?.id);
    expect(body.vault_id).toBe(vaults.rows[0]?.id);

    await schema.query("delete from sessions");

    const after = await fetch(`${api.baseUrl}/api/auth/session`, withCookie);
    expect(after.status).toBe(401);
    expect(await after.json()).toEqual({ error: "unauthorized", message: "Authentication required" });
  });

  it("denies a request with no session cookie and one with a fabricated token", async () => {
    await signInThroughGoogle({ api, google, identity });

    expect((await fetch(`${api.baseUrl}/api/auth/session`)).status).toBe(401);
    const fabricated = await fetch(`${api.baseUrl}/api/auth/session`, { headers: { cookie: "session=not-a-real-token" } });
    expect(fabricated.status).toBe(401);
  });

  it("denies an expired session without deleting the row — the ceiling is absolute", async () => {
    const { sessionCookie } = await signInThroughGoogle({ api, google, identity });
    await schema.query("update sessions set expires_at = now() - interval '1 second'");

    const response = await fetch(`${api.baseUrl}/api/auth/session`, { headers: { cookie: `session=${sessionCookie}` } });

    expect(response.status).toBe(401);
    expect((await schema.query("select * from sessions")).rows).toHaveLength(1);
  });

  it("sends the sign-in client's own credentials and a PKCE verifier to the token endpoint", async () => {
    google.tokenRequests.length = 0;
    await signInThroughGoogle({ api, google, identity });

    expect(google.tokenRequests).toHaveLength(1);
    const form = google.tokenRequests[0] ?? {};
    expect(form.grant_type).toBe("authorization_code");
    expect(form.client_id).toBe(TEST_CLIENT_ID);
    expect(form.client_secret).toBe(TEST_CLIENT_SECRET);
    expect(form.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(form.redirect_uri).toBe(`${TEST_PUBLIC_ORIGIN}/api/auth/google/callback`);
  });

  it("an account can own a second vault, and it has exactly one owner", async () => {
    await signInThroughGoogle({ api, google, identity });
    const accounts = await schema.query<{ id: string }>("select * from accounts");
    const accountId = accounts.rows[0]!.id;

    await addVault(schema, accountId, "Home");

    const vaults = await schema.query<{ account_id: string; name: string }>("select account_id, name from vaults order by created_at, id");
    expect(vaults.rows).toEqual([
      { account_id: accountId, name: "Main" },
      { account_id: accountId, name: "Home" },
    ]);
  });

  async function sessionOf(cookie: string | undefined) {
    const hash = createHash("sha256")
      .update(cookie ?? "")
      .digest("hex");
    const rows = await schema.query<{ id: string; account_id: string }>(
      "select * from sessions where token_sha256 = $1",
      [hash],
    );
    const row = rows.rows[0];
    if (!row) throw new Error("no session row for the presented cookie");
    return row;
  }
});
