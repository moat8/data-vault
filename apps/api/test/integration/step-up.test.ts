import { sessionVaultOf } from "../support/sign-in.js";
import { apiErrorCodeSchema, errorEnvelopeSchema, stepUpRequiredDetailsSchema } from "@moat8/contract";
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
  postAsBrowser,
  signInThroughGoogle,
} from "../support/sign-in.js";

/**
 * **The recent-authentication window**, proved on a real HTTP route.
 *
 * The gated operation is `POST /api/dashboard/setup-codes` — the real one,. That file is
 * deleted and the entry in `step-up.operations.ts` did not move. which is the outcome it was written
 * for.
 *
 * What each case is worth:
 *
 * - the guard reads the list, not the endpoint: `DashboardDevicesController` declares nothing about its own
 *   sensitivity, carries no marker, and is gated anyway;
 * - re-authentication is **Google's**. The only thing this server does about it is `max_age=0` on
 *   the authorization URL, asserted below;
 * - the flow back stamps `authenticated_at` forward on the same session row: the session continues,
 *   and the 14-day ceiling does not move.
 */

describeIntegration("step-up", () => {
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

  const identity = { sub: "google-sub-step-up", email: "person@example.com" };

  function mintSetupCode(credentials: BrowserCredentials = {}): Promise<Response> {
    return postAsBrowser(api, "/api/dashboard/setup-codes", credentials, { device_name: "Test device", sources: "all" });
  }

  function readSession(credentials: BrowserCredentials): Promise<Response> {
    return fetch(`${api.baseUrl}/api/auth/session`, { headers: { cookie: `session=${credentials.session}` } });
  }

  async function signIn(): Promise<BrowserCredentials> {
    const { sessionCookie, csrfCookie } = await signInThroughGoogle({ api, google, identity });
    if (!sessionCookie) throw new Error("expected a session cookie");
    return { session: sessionCookie, csrf: csrfCookie, vault: await sessionVaultOf(api, sessionCookie) };
  }

  async function sessionRows(): Promise<{ id: string; authenticated_at: Date; expires_at: Date }[]> {
    const rows = await schema.query<{ id: string; authenticated_at: Date; expires_at: Date }>(
      "select id, authenticated_at, expires_at from sessions",
    );
    return rows.rows;
  }

  it("allows a gated operation inside the window", async () => {
    const credentials = await signIn();

    const response = await mintSetupCode(credentials);

    expect(response.status).toBe(201);
    // The shape is `devices.test.ts`'s business; what this file asserts is that the operation
    // *happened* — a code came back, so the guard let the real handler run.
    expect((await response.json()) as { code: string }).toMatchObject({ code: expect.any(String) });
  });

  it("refuses a gated operation with a stale authenticated_at, and says where to step up", async () => {
    const credentials = await signIn();
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");

    const response = await mintSetupCode(credentials);

    expect(response.status).toBe(403);
    const body = await response.json();
    // `step_up_required`, not `forbidden`: the code is what a client branches
    // on to tell "confirm it is you" from "you may not". Asserted through the shared union rather
    // than as a bare string, so this stops compiling if the member is ever removed from the wire.
    expect(body).toEqual({
      error: apiErrorCodeSchema.enum.step_up_required,
      message: "Recent authentication is required for this operation",
      details: {
        step_up_path: "/api/auth/google/step-up",
        reauthenticated_within_ms: 60 * 60 * 1000,
        // The two doors that do not leave the page, and whether this
        // Account has a Google identity to order them by. `step-up-doors.test.ts` drives both.
        window_path: "/api/auth/google/step-up/window",
        email_path: "/api/auth/step-up/email/request",
        google_linked: true,
        sign_in_method: "google",
      },
    });
    // And the envelope is one the SPA can act on without reading `message`: the
    // details it navigates from are declared, not sniffed for.
    expect(stepUpRequiredDetailsSchema.parse(errorEnvelopeSchema.parse(body).details).step_up_path).toBe(
      "/api/auth/google/step-up",
    );
    // The session itself is untouched: this is "confirm it is you", not "you are signed out".
    expect((await readSession(credentials)).status).toBe(200);
  });

  it("holds the default window at one hour", async () => {
    const credentials = await signIn();

    await schema.query("update sessions set authenticated_at = now() - interval '59 minutes'");
    expect((await mintSetupCode(credentials)).status).toBe(201);

    await schema.query("update sessions set authenticated_at = now() - interval '61 minutes'");
    expect((await mintSetupCode(credentials)).status).toBe(403);
  });

  it("succeeds after a fresh Google flow, on the same session row", async () => {
    const credentials = await signIn();
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");
    const [stale] = await sessionRows();
    if (!stale) throw new Error("expected one session row");

    expect((await mintSetupCode(credentials)).status).toBe(403);

    // The step-up: the same OIDC flow, with `max_age=0`, carrying the session the browser holds.
    const stepUp = await signInThroughGoogle({
      api,
      google,
      identity,
      startPath: "/api/auth/google/step-up",
      sessionCookie: credentials.session,
    });

    expect(stepUp.response.status).toBe(302);
    // Google performs the re-authentication. This parameter is the entire mechanism.
    expect(stepUp.authorizeUrl.searchParams.get("max_age")).toBe("0");
    // No second session row, and no new session cookie: the session continued.
    expect(stepUp.sessionCookie).toBeUndefined();

    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(stale.id);
    expect(rows[0]?.authenticated_at.getTime()).toBeGreaterThan(stale.authenticated_at.getTime());
    // 14 days absolute, no sliding renewal: stepping up confirms, it does not extend.
    expect(rows[0]?.expires_at.getTime()).toBe(stale.expires_at.getTime());

    const minted = await mintSetupCode(credentials);
    expect(minted.status).toBe(201);
  });

  it("sends no max_age on an ordinary sign-in", async () => {
    const ordinary = await signInThroughGoogle({ api, google, identity });

    expect(ordinary.authorizeUrl.searchParams.get("max_age")).toBeNull();
  });

  it("fails closed: a gated operation with no session is denied, not merely ungated", async () => {
    expect((await mintSetupCode()).status).toBe(401);
    expect((await mintSetupCode({ session: "not-a-real-token" })).status).toBe(401);
  });

  it("signs a different Account in normally, rather than stepping up the session in hand", async () => {
    const credentials = await signIn();

    const someoneElse = await signInThroughGoogle({
      api,
      google,
      identity: { sub: "google-sub-someone-else", email: "else@example.com" },
      startPath: "/api/auth/google/step-up",
      sessionCookie: credentials.session,
    });

    expect(someoneElse.response.status).toBe(302);
    expect(someoneElse.sessionCookie).toBeDefined();
    expect(someoneElse.sessionCookie).not.toBe(credentials.session);
    expect(await sessionRows()).toHaveLength(2);
  });
});
