import { sessionVaultOf } from "../support/sign-in.js";
import { createHash } from "node:crypto";
import {
  ACCOUNT_ID_HEADER,
  authSessionResponseSchema,
  dashboardSessionsResponseSchema,
  revokeSessionResponseSchema,
  terminateAllSessionsResponseSchema,
} from "@moat8/contract";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  type BrowserCredentials,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  getAsBrowser,
  postAsBrowser,
  signInThroughGoogle,
} from "../support/sign-in.js";

/**
 * Against real Postgres and
 * the real api entrypoint.
 *
 * The three things this file is here to hold still:
 *
 * - logout deletes **one** row: this session, not the Account's other sessions, and not a Device;
 * - terminating every session is a **separate control**, because signing out of a borrowed browser
 *   should not sign you out of your own;
 * - both of them, and reading one's own session, **keep working with a stale `authenticated_at`**.
 *   That is §6's right-hand column, and it is a decision: a defensive action that stops working in
 *   the moment it is needed is not a control.
 *
 * Since these three routes gained schemas in `@moat8/contract` (`auth-session.ts`), a fourth: **the
 * bodies are what the contract says they are**, asserted the only honest way — see the last test.
 */

describeIntegration("session controls", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const person = { sub: "google-sub-controls", email: "person@example.com" };
  const other = { sub: "google-sub-other", email: "other@example.com" };

  /** Every write below is made the way the dashboard makes one — see `postAsBrowser`. */
  function write(path: string, credentials: BrowserCredentials = {}): Promise<Response> {
    return postAsBrowser(api, path, credentials);
  }

  /**
   * Row counts for **every** table in the schema, so "and nothing else" is asserted rather than
   * asserted-about-the-tables-we-remembered. When `devices` lands, this snapshot covers it with no
   * edit.
   */
  async function rowCounts(): Promise<Record<string, number>> {
    const tables = await schema.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE'",
      [schema.name],
    );
    const counts: Record<string, number> = {};
    for (const { table_name } of tables.rows) {
      const result = await schema.query<{ count: string }>(`select count(*)::text as count from "${table_name}"`);
      counts[table_name] = Number(result.rows[0]?.count ?? "0");
    }
    return counts;
  }

  async function sessionIdOf(cookie: string | undefined): Promise<string> {
    const hash = createHash("sha256")
      .update(cookie ?? "")
      .digest("hex");
    const rows = await schema.query<{ id: string }>("select id from sessions where token_sha256 = $1", [hash]);
    const id = rows.rows[0]?.id;
    if (!id) throw new Error("no session row for the presented cookie");
    return id;
  }

  /** Two browsers, one Account — the shape every claim below is about. */
  async function twoSessions(): Promise<{ first: BrowserCredentials; second: BrowserCredentials }> {
    const first = await signInThroughGoogle({ api, google, identity: person });
    const second = await signInThroughGoogle({ api, google, identity: person });
    if (!first.sessionCookie || !second.sessionCookie) throw new Error("expected two session cookies");
    return {
      first: { session: first.sessionCookie, csrf: first.csrfCookie, vault: await sessionVaultOf(api, first.sessionCookie!) },
      second: { session: second.sessionCookie, csrf: second.csrfCookie, vault: await sessionVaultOf(api, second.sessionCookie!) },
    };
  }

  function read(credentials: BrowserCredentials): Promise<Response> {
    return fetch(`${api.baseUrl}/api/auth/session`, { headers: { cookie: `session=${credentials.session}` } });
  }

  it("logs out with a POST, deleting exactly one row and nothing else", async () => {
    const { first, second } = await twoSessions();
    await signInThroughGoogle({ api, google, identity: other });
    const before = await rowCounts();
    const firstId = await sessionIdOf(first.session);

    const response = await write("/api/auth/logout", first);

    expect(response.status).toBe(204);
    // The cookie is cleared with the same attributes it was set with, or a browser keeps it.
    expect(response.headers.getSetCookie().join("\n")).toMatch(/^session=;.*HttpOnly/m);

    const after = await rowCounts();
    expect(after.sessions).toBe((before.sessions ?? 0) - 1);
    expect({ ...after, sessions: before.sessions }).toEqual(before);

    const remaining = await schema.query<{ id: string }>("select id from sessions");
    expect(remaining.rows.map((row) => row.id)).not.toContain(firstId);

    // The Account's *other* browser is untouched, and so is the other Account's.
    expect((await read(second)).status).toBe(200);
    expect((await read(first)).status).toBe(401);
  });

  it("is not reachable as a GET — a third-party page cannot log anyone out with an image tag", async () => {
    const { first } = await twoSessions();

    const response = await fetch(`${api.baseUrl}/api/auth/logout`, {
      redirect: "manual",
      headers: { cookie: `session=${first.session}` },
    });

    // 404, because no `GET /api/auth/logout` is registered at all — the strongest form of the
    // invariant, since there is nothing to protect.
    expect(response.status).toBe(404);
    expect((await schema.query("select * from sessions")).rows).toHaveLength(2);
  });

  it("deletes no row when the presented session resolves to nothing", async () => {
    await twoSessions();

    const fabricated = await write("/api/auth/logout", { session: "not-a-real-token" });
    const cookieless = await write("/api/auth/logout");

    // The refusal is the global guard's, not this handler's: default deny means an unauthenticated
    // request never reaches a handler. The handler is idempotent underneath it, which
    // is what keeps a *valid but already-deleted* session from being an error path.
    expect(fabricated.status).toBe(401);
    expect(cookieless.status).toBe(401);
    expect((await schema.query("select * from sessions")).rows).toHaveLength(2);
  });

  it("terminates every session of the Account with a separate control, and no one else's", async () => {
    const { first, second } = await twoSessions();
    const outsider = await signInThroughGoogle({ api, google, identity: other });
    const before = await rowCounts();

    const response = await write("/api/auth/sessions/terminate-all", first);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ terminated_sessions: 2 });

    const after = await rowCounts();
    expect(after.sessions).toBe(1);
    expect({ ...after, sessions: before.sessions }).toEqual(before);

    // Both of this Account's browsers are denied — including the one that asked.
    for (const credentials of [first, second]) {
      expect((await read(credentials)).status).toBe(401);
    }
    // The other Account is still signed in. "Every session" means every session *of the Account*.
    expect((await read({ session: outsider.sessionCookie })).status).toBe(200);
  });

  it("refuses terminate-all without a session, rather than terminating nothing quietly", async () => {
    await twoSessions();

    const response = await write("/api/auth/sessions/terminate-all");

    expect(response.status).toBe(401);
    expect((await schema.query("select * from sessions")).rows).toHaveLength(2);
  });

  /**
   * §6's right-hand column, one operation per assertion. Everything below runs with an
   * `authenticated_at` ten days old — far outside any window the config can be bounded to — and
   * every one of them must still work.
   */
  it("keeps every never-gated operation working with a stale authenticated_at", async () => {
    const { first, second } = await twoSessions();
    await schema.query("update sessions set authenticated_at = now() - interval '10 days'");

    // "Reading one's own files ... ordinary use, not an account modification."
    expect((await read(first)).status).toBe(200);

    // "Logging out. Defensive."
    const loggedOut = await write("/api/auth/logout", first);
    expect(loggedOut.status).toBe(204);

    // "Terminating all sessions. Defensive, same reason." — with a clock just as stale.
    const terminated = await write("/api/auth/sessions/terminate-all", second);
    expect(terminated.status).toBe(200);
    expect(await terminated.json()).toEqual({ terminated_sessions: 1 });
    expect((await schema.query("select * from sessions")).rows).toHaveLength(0);
  });

  /**
   * **The handlers and `@moat8/contract`'s `auth-session.ts` agree**.
   *
   * `apps/web` parses every `/api/auth/*` response with those schemas and runs no camelCase adapter, so the schema *is* its type. The handlers return camelCase — `{ accountId,
   * vaultId, expiresAt }`, `{ terminatedSessions }` — and `CamelCaseToSnakeCaseInterceptor` produces
   * the `snake_case` wire, which is why a handler is never *typed* as one of these and why the only
   * honest place to assert the agreement is a parse of a real HTTP body. That is what this does,
   * the same way `dashboard-reads.test.ts` does it for the Dashboard API's four reads.
   *
   * It exists because a schema only one side knows about is how the Device half of this contract
   * drifted from the server without anyone noticing.
   */
  it("answers every /api/auth/* route in the shape @moat8/contract declares", async () => {
    const { first, second } = await twoSessions();
    const owner = await schema.query<{ account_id: string; vault_id: string }>(
      "select s.account_id, v.id as vault_id from sessions s join vaults v on v.account_id = s.account_id where s.id = $1",
      [await sessionIdOf(first.session)],
    );

    // ── GET /api/auth/session ────────────────────────────────────────────────────────────────────────
    const read1 = await read(first);
    expect(read1.status).toBe(200);
    const body = (await read1.json()) as Record<string, unknown>;
    const session = authSessionResponseSchema.parse(body);

    // The ids are this session's own, not merely uuid-shaped: the parse proves the *shape*, and
    // these prove the interceptor renamed the right fields rather than two that happen to match.
    expect(session.account_id).toBe(owner.rows[0]?.account_id);
    expect(session.vault_id).toBe(owner.rows[0]?.vault_id);
    expect(new Date(session.expires_at).getTime()).toBeGreaterThan(Date.now());
    // Zod strips what it does not declare, so the parse alone would not notice a stray field reaching
    // the browser. The token hash lives on the same row. `reauthenticated_until` is on purpose: the step-up dialog polls it, and it is `authenticated_at` plus
    // the window — the session owner's own clock, told to the session owner. `sign_in_method` and
    // `google_linked` choose the doors it offers: which one first, and whether Google is one at all.
    expect(Object.keys(body).sort()).toEqual([
      "account_id",
      "assistant_enabled",
      "billing_enabled",
      "desktop_downloads_enabled",
      "expires_at",
      "google_linked",
      "reauthenticated_until",
      "sign_in_method",
      "source_code_url",
      "vault_id",
    ]);
    // The web router's `forward_auth` for `/assistant` cannot read a body, only headers — so the
    // Account rides in one too, and the router copies it to the assistant.
    expect(read1.headers.get(ACCOUNT_ID_HEADER)).toBe(owner.rows[0]?.account_id);

    // ── POST /api/auth/logout ────────────────────────────────────────────────────────────────────────
    // `logoutResponseSchema` is `z.undefined()`, and this is the fact it encodes: 204, nothing at
    // all. `apps/web`'s `mutate` parses `undefined` here, so a server that started answering
    // `200 {...}` would fail at the SPA's edge — and here first.
    const loggedOut = await write("/api/auth/logout", first);
    expect(loggedOut.status).toBe(204);
    expect(await loggedOut.text()).toBe("");

    // ── POST /api/auth/sessions/terminate-all ────────────────────────────────────────────────────────
    const terminated = await write("/api/auth/sessions/terminate-all", second);
    expect(terminated.status).toBe(200);
    const terminatedBody = (await terminated.json()) as Record<string, unknown>;
    // `terminated_sessions`, from a handler that returns `terminatedSessions` — the whole of the
    // case edge, on a real body.
    expect(terminateAllSessionsResponseSchema.parse(terminatedBody).terminated_sessions).toBe(1);
    expect(Object.keys(terminatedBody)).toEqual(["terminated_sessions"]);
  });
  // ── The Settings screen's list, and signing one browser out ─────────────────────────────────────

  it("lists this Account's live sessions, newest first, marking the caller's own", async () => {
    const { first, second } = await twoSessions();
    await signInThroughGoogle({ api, google, identity: other });
    const expired = await signInThroughGoogle({ api, google, identity: person });
    await schema.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [
      await sessionIdOf(expired.sessionCookie),
    ]);

    const response = await getAsBrowser(api, "/api/dashboard/sessions", first);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessions: Record<string, unknown>[] };
    const listed = dashboardSessionsResponseSchema.parse(body).sessions;

    // Not the other Account's, and not the expired one.
    expect(listed.map((row) => row.id)).toEqual([await sessionIdOf(second.session), await sessionIdOf(first.session)]);
    expect(listed.map((row) => row.current)).toEqual([false, true]);
    // Zod strips what it does not declare; the token hash lives on the same row.
    expect(Object.keys(body.sessions[0] ?? {}).sort()).toEqual(["created_at", "current", "id", "ip", "user_agent"]);
  });

  it("signs one other browser out, and leaves the caller and the Account's devices alone", async () => {
    const { first, second } = await twoSessions();
    await schema.query("update sessions set authenticated_at = now() - interval '10 days'");
    const before = await rowCounts();

    const response = await write(`/api/dashboard/sessions/${await sessionIdOf(second.session)}/revoke`, first);

    expect(response.status).toBe(200);
    expect(revokeSessionResponseSchema.parse(await response.json())).toEqual({ revoked: true });
    expect(response.headers.getSetCookie().join("\n")).not.toMatch(/^session=;/m);
    expect((await read(second)).status).toBe(401);
    expect((await read(first)).status).toBe(200);
    const after = await rowCounts();
    expect({ ...after, sessions: before.sessions }).toEqual(before);
  });

  it("signs the caller out when it revokes its own session, clearing the cookie", async () => {
    const { first, second } = await twoSessions();

    const response = await write(`/api/dashboard/sessions/${await sessionIdOf(first.session)}/revoke`, first);

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().join("\n")).toMatch(/^session=;.*HttpOnly/m);
    expect((await read(first)).status).toBe(401);
    expect((await read(second)).status).toBe(200);
  });

  it("answers 404 for another Account's session and for an id that is no session", async () => {
    const { first } = await twoSessions();
    const outsider = await signInThroughGoogle({ api, google, identity: other });

    for (const id of [await sessionIdOf(outsider.sessionCookie), "019fcd00-0000-7000-8000-00000000dead", "not-a-uuid"]) {
      expect((await write(`/api/dashboard/sessions/${id}/revoke`, first)).status).toBe(404);
    }
    expect((await read({ session: outsider.sessionCookie })).status).toBe(200);
  });
});
