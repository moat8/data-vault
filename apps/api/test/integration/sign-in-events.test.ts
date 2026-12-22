import { type MockInstance, afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { EmailSignInMailer } from "../../src/modules/identity/email-sign-in.mailer.js";
import { mintEmailSignInToken } from "../../src/modules/identity/email-sign-in-token.js";
import { LoopsService } from "../../src/modules/identity/loops.service.js";
import { SessionService } from "../../src/modules/identity/session.service.js";
import { type SignInOutcome, SignInService } from "../../src/modules/identity/sign-in.service.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser, signInThroughGoogle } from "../support/sign-in.js";

/**
 * **`account_created` and `signed_in`**  — sent by
 * the real `AuthController` on both doors, and only once a session exists. `LoopsService.signedUp`
 * (the contact upsert, then the Welcome notice) goes with `account_created` alone but does not wait
 * for the session: it is called the moment the Account exists, so a first sign-in that then fails to
 * issue its session still gets its welcome mail.
 *
 * The sign-in screen's *Don't send me tips and offers* rides along on both doors  — as
 * `?tips=off` on Google's start, as `tips_opt_out` in the email request and then inside the link — and
 * lands on the Account as `tips_opted_out_at`, only when that sign-in is the one that creates it. A
 * path that never shows the box (a full-page step-up) creates its Account opted out.
 */
describeIntegration("sign-in events", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let capture: MockInstance<AnalyticsService["capture"]>;
  let signedUp: MockInstance<LoopsService["signedUp"]>;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    capture = vi.spyOn(api.app.get(AnalyticsService), "capture").mockImplementation(() => undefined);
    signedUp = vi.spyOn(api.app.get(LoopsService), "signedUp").mockResolvedValue(undefined);
  }, 60_000);

  afterEach(() => {
    capture.mockClear();
    signedUp.mockReset().mockResolvedValue(undefined);
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await api.close();
    await google.close();
  });

  const newIdentity = () => {
    const nonce = newUuidV7();
    return { sub: nonce, email: `${nonce}@example.com` };
  };

  const accountIdOf = async (email: string): Promise<string> => {
    const { rows } = await schema.query<{ id: string }>("select id from accounts where email = $1", [email]);
    if (!rows[0]) throw new Error(`no Account for ${email}`);
    return rows[0].id;
  };

  const confirmByEmail = (email: string) => {
    const { token } = mintEmailSignInToken(email, api.app.get(ConfigService).config.sessionSecret);
    return postAsBrowser(api, "/api/auth/email/confirm", {}, { token });
  };

  const sessionIssueThrows = () =>
    vi.spyOn(api.app.get(SessionService), "issue").mockRejectedValueOnce(new Error("the database went away"));

  it("a first Google sign-in sends account_created and signed_in for the new Account", async () => {
    const identity = newIdentity();
    const { response } = await signInThroughGoogle({ api, google, identity });
    expect(response.status).toBe(302);

    const subject = { accountId: await accountIdOf(identity.email) };
    expect(capture.mock.calls).toEqual([
      ["account_created", subject, { method: "google" }],
      ["signed_in", subject, { method: "google", is_new: true }],
    ]);
    expect(signedUp.mock.calls).toEqual([[{ accountId: subject.accountId, email: identity.email, tipsOptedOut: false }]]);
  });

  it("a repeat Google sign-in sends only signed_in, not new", async () => {
    const identity = newIdentity();
    await signInThroughGoogle({ api, google, identity });
    capture.mockClear();
    signedUp.mockClear();

    await signInThroughGoogle({ api, google, identity });

    expect(capture.mock.calls).toEqual([
      ["signed_in", { accountId: await accountIdOf(identity.email) }, { method: "google", is_new: false }],
    ]);
    expect(signedUp).not.toHaveBeenCalled();
  });

  it("a Google step-up of the session in hand sends nothing", async () => {
    const identity = newIdentity();
    const { sessionCookie } = await signInThroughGoogle({ api, google, identity });
    capture.mockClear();

    const stepUp = await signInThroughGoogle({
      api,
      google,
      identity,
      startPath: "/api/auth/google/step-up",
      sessionCookie,
    });

    expect(stepUp.response.status).toBe(302);
    expect(capture).not.toHaveBeenCalled();
  });

  it("a Google sign-in whose session fails to issue sends no analytics, but still the signup", async () => {
    sessionIssueThrows();
    const identity = newIdentity();

    const { response } = await signInThroughGoogle({ api, google, identity });

    expect(response.status).toBe(500);
    expect(capture).not.toHaveBeenCalled();
    expect(signedUp.mock.calls).toEqual([[{ accountId: await accountIdOf(identity.email), email: identity.email, tipsOptedOut: false }]]);
  });

  it("a first email sign-in sends account_created and signed_in; a repeat only signed_in", async () => {
    const { email } = newIdentity();

    expect((await confirmByEmail(email)).status).toBe(200);
    const subject = { accountId: await accountIdOf(email) };
    expect(capture.mock.calls).toEqual([
      ["account_created", subject, { method: "email" }],
      ["signed_in", subject, { method: "email", is_new: true }],
    ]);
    expect(signedUp.mock.calls).toEqual([[{ accountId: subject.accountId, email, tipsOptedOut: false }]]);

    capture.mockClear();
    signedUp.mockClear();
    expect((await confirmByEmail(email)).status).toBe(200);
    expect(capture.mock.calls).toEqual([["signed_in", subject, { method: "email", is_new: false }]]);
    expect(signedUp).not.toHaveBeenCalled();
  });

  it("an email sign-in whose session fails to issue sends no analytics, but still the signup", async () => {
    sessionIssueThrows();
    const { email } = newIdentity();

    const response = await confirmByEmail(email);

    expect(response.status).toBe(500);
    expect(capture).not.toHaveBeenCalled();
    expect(signedUp.mock.calls).toEqual([[{ accountId: await accountIdOf(email), email, tipsOptedOut: false }]]);
  });

  it("a Loops that never answers does not hold up a first sign-in on either door", async () => {
    signedUp.mockReturnValue(new Promise<void>(() => undefined));

    const viaGoogle = await signInThroughGoogle({ api, google, identity: newIdentity() });
    expect(viaGoogle.response.status).toBe(302);
    expect(viaGoogle.sessionCookie).toBeDefined();

    expect((await confirmByEmail(newIdentity().email)).status).toBe(200);
    expect(signedUp).toHaveBeenCalledTimes(2);
  });

  it("a refused sign-in sends nothing", async () => {
    const response = await postAsBrowser(api, "/api/auth/email/confirm", {}, { token: "not-a-token" });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(capture).not.toHaveBeenCalled();
  });

  /* ── The tips opt-out  ────────────────────────────────────────────────────────────── */

  const tipsOptedOutAtOf = async (email: string): Promise<Date | null> => {
    const { rows } = await schema.query<{ tips_opted_out_at: Date | null }>(
      "select tips_opted_out_at from accounts where email = $1",
      [email],
    );
    if (!rows[0]) throw new Error(`no Account for ${email}`);
    return rows[0].tips_opted_out_at;
  };

  /** What `SignInService.resolve` handed the controller — the outcome `#announceSignup` reads. */
  const watchOutcomes = () => vi.spyOn(api.app.get(SignInService), "resolve");
  const outcomeOf = async (spy: MockInstance<SignInService["resolve"]>): Promise<SignInOutcome> => {
    const last = spy.mock.results.at(-1);
    if (last?.type !== "return") throw new Error("SignInService.resolve was not called, or threw");
    return last.value;
  };

  it("google sign-in with tips=off creates an opted-out account", async () => {
    const outcomes = watchOutcomes();
    const identity = newIdentity();

    const { response } = await signInThroughGoogle({ api, google, identity, startPath: "/api/auth/google/start?tips=off" });

    expect(response.status).toBe(302);
    expect(await tipsOptedOutAtOf(identity.email)).toBeInstanceOf(Date);
    expect(await outcomeOf(outcomes)).toMatchObject({ created: true, tipsOptedOut: true });
    // …and Loops is told, so the contact is created unsubscribed from tips and offers.
    expect(signedUp.mock.calls).toEqual([
      [{ accountId: await accountIdOf(identity.email), email: identity.email, tipsOptedOut: true }],
    ]);
    outcomes.mockRestore();
  });

  it("google sign-in without the flag creates a subscribed account", async () => {
    const outcomes = watchOutcomes();
    const identity = newIdentity();

    const { response } = await signInThroughGoogle({ api, google, identity });

    expect(response.status).toBe(302);
    expect(await tipsOptedOutAtOf(identity.email)).toBeNull();
    expect(await outcomeOf(outcomes)).toMatchObject({ created: true, tipsOptedOut: false });
    outcomes.mockRestore();
  });

  it("existing account signing in with tips=off keeps its preference", async () => {
    const outcomes = watchOutcomes();

    // Subscribed at sign-up: a later `?tips=off` is a sign-in, not a sign-up, and changes nothing.
    const subscribed = newIdentity();
    await signInThroughGoogle({ api, google, identity: subscribed });
    await signInThroughGoogle({ api, google, identity: subscribed, startPath: "/api/auth/google/start?tips=off" });
    expect(await tipsOptedOutAtOf(subscribed.email)).toBeNull();
    expect(await outcomeOf(outcomes)).toMatchObject({ created: false, tipsOptedOut: false });

    // Opted out at sign-up: signing in again without the flag does not opt back in, and the outcome
    // reports the stored choice rather than the absent flag.
    const optedOut = newIdentity();
    await signInThroughGoogle({ api, google, identity: optedOut, startPath: "/api/auth/google/start?tips=off" });
    const stamped = await tipsOptedOutAtOf(optedOut.email);
    expect(stamped).toBeInstanceOf(Date);
    await signInThroughGoogle({ api, google, identity: optedOut });
    expect(await tipsOptedOutAtOf(optedOut.email)).toEqual(stamped);
    expect(await outcomeOf(outcomes)).toMatchObject({ created: false, tipsOptedOut: true });
    outcomes.mockRestore();
  });

  it("email sign-in carries tipsOptOut through the token", async () => {
    const links: string[] = [];
    const send = vi.spyOn(api.app.get(EmailSignInMailer), "send").mockImplementation(async ({ url }) => {
      links.push(url);
    });
    const signInByLink = async (body: Record<string, unknown>) => {
      expect((await postAsBrowser(api, "/api/auth/email/request", {}, body)).status).toBe(200);
      const token = new URL(links.at(-1) ?? "").searchParams.get("token");
      return postAsBrowser(api, "/api/auth/email/confirm", {}, { token });
    };

    // In the wire's `snake_case`, as `emailSignInRequestSchema` spells it and the SPA sends it.
    const flagged = newIdentity().email;
    expect((await signInByLink({ email: flagged, tips_opt_out: true })).status).toBe(200);
    expect(await tipsOptedOutAtOf(flagged)).toBeInstanceOf(Date);

    const unflagged = newIdentity().email;
    expect((await signInByLink({ email: unflagged })).status).toBe(200);
    expect(await tipsOptedOutAtOf(unflagged)).toBeNull();

    expect(signedUp.mock.calls).toEqual([
      [{ accountId: await accountIdOf(flagged), email: flagged, tipsOptedOut: true }],
      [{ accountId: await accountIdOf(unflagged), email: unflagged, tipsOptedOut: false }],
    ]);
    send.mockRestore();
  });

  it("step-up with a new Google identity creates an opted-out account", async () => {
    const outcomes = watchOutcomes();
    const { sessionCookie } = await signInThroughGoogle({ api, google, identity: newIdentity() });
    signedUp.mockClear();

    // A full-page step-up that comes back as somebody else is an ordinary sign-in, and creates that
    // Account — on a path that never showed the box, so it starts opted out. The `?tips=`
    // here is ignored: step-up takes nothing from its request.
    const stranger = newIdentity();
    const { response } = await signInThroughGoogle({
      api,
      google,
      identity: stranger,
      startPath: "/api/auth/google/step-up?tips=on",
      sessionCookie,
    });

    expect(response.status).toBe(302);
    expect(await tipsOptedOutAtOf(stranger.email)).toBeInstanceOf(Date);
    expect(await outcomeOf(outcomes)).toMatchObject({ created: true, tipsOptedOut: true });
    expect(signedUp.mock.calls).toEqual([
      [{ accountId: await accountIdOf(stranger.email), email: stranger.email, tipsOptedOut: true }],
    ]);
    outcomes.mockRestore();
  });

  it("tips=anything-else is ignored", async () => {
    // Only the exact `off` the sign-in screen writes: a near miss, an empty value, or the parameter
    // twice (an array to Express) opts nobody out.
    for (const query of ["tips=on", "tips=OFF", "tips=true", "tips=", "tips=off&tips=off", "tip=off"]) {
      const identity = newIdentity();
      const { response } = await signInThroughGoogle({ api, google, identity, startPath: `/api/auth/google/start?${query}` });
      expect(response.status, query).toBe(302);
      expect(await tipsOptedOutAtOf(identity.email), query).toBeNull();
    }
  });
});
