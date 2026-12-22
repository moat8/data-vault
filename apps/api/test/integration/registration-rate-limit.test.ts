import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { MAX_ACCOUNTS_PER_IP_PER_WINDOW } from "../../src/modules/identity/registration-rate-limit.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, signInThroughGoogle } from "../support/sign-in.js";

/** Where a refused sign-in sent the browser: path and query of its `Location`. */
function signInLanding(response: Response): string {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  return `${location.pathname}${location.search}`;
}

/**
 * **The per-IP limit on Account creation**.
 *
 * Registration is open by decision, and with no password there is no login attempt left to
 * throttle — so the unauthenticated path that *writes rows* is the live half of §1.1.1. This file
 * asserts the three properties that make it a control rather than a speed bump: it stops at a
 * ceiling, it stops **only** the creating branch, and its refusal cannot be mistaken for a sign-in
 * failure.
 */

describeIntegration("account-creation rate limit", () => {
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

  /** A different person each time — every one of these creates an Account. */
  function stranger(index: number) {
    return { sub: `google-sub-stranger-${index}`, email: `stranger-${index}@example.com` };
  }

  async function fillTheWindow(): Promise<void> {
    for (let index = 0; index < MAX_ACCOUNTS_PER_IP_PER_WINDOW; index += 1) {
      const { response } = await signInThroughGoogle({ api, google, identity: stranger(index) });
      expect(response.status).toBe(302);
    }
  }

  it("refuses at the ceiling, and the refused sign-in creates nothing", async () => {
    await fillTheWindow();
    expect((await schema.query("select * from accounts")).rows).toHaveLength(MAX_ACCOUNTS_PER_IP_PER_WINDOW);

    const refused = await signInThroughGoogle({ api, google, identity: stranger(MAX_ACCOUNTS_PER_IP_PER_WINDOW) });

    expect(signInLanding(refused.response)).toBe("/app/sign-in?reason=rate_limited");
    expect(refused.sessionCookie).toBeUndefined();
    expect((await schema.query("select * from accounts")).rows).toHaveLength(MAX_ACCOUNTS_PER_IP_PER_WINDOW);
    expect((await schema.query("select * from vaults")).rows).toHaveLength(MAX_ACCOUNTS_PER_IP_PER_WINDOW);
    expect((await schema.query("select * from sessions")).rows).toHaveLength(MAX_ACCOUNTS_PER_IP_PER_WINDOW);
  });

  it("refuses in a way that is not confusable with a sign-in failure", async () => {
    await fillTheWindow();

    const limited = await signInThroughGoogle({ api, google, identity: stranger(99) });
    const failed = await signInThroughGoogle({
      api,
      google,
      // A forged id_token: the sign-in failure this refusal must not look like.
      identity: { sub: "google-sub-forged", email: "forged@example.com", signWithRogueKey: true },
    });

    // Two landings, two reasons. The callback is a top-level
    // navigation, so a refusal is a redirect to the sign-in screen rather than a body nobody can read
    // — and `rate_limited` stays its own word there, not folded into a failure. The
    // envelope's `retry_after_seconds` had no reader on a browser tab; the screen says "later".
    expect(signInLanding(limited.response)).toBe("/app/sign-in?reason=rate_limited");
    expect(signInLanding(failed.response)).toBe("/app/sign-in?reason=google_failed");
  });

  it("does not throttle a returning Account — the limit is on the branch that writes rows", async () => {
    await fillTheWindow();
    expect((await signInThroughGoogle({ api, google, identity: stranger(0) })).response.status).toBe(302);
    expect((await signInThroughGoogle({ api, google, identity: stranger(1) })).response.status).toBe(302);
    // Still no new Accounts: those two were sign-ins, not registrations.
    expect((await schema.query("select * from accounts")).rows).toHaveLength(MAX_ACCOUNTS_PER_IP_PER_WINDOW);
  });

  it("counts in memory, so clearing the counters — what a restart does — reopens the door", async () => {
    await fillTheWindow();
    expect(signInLanding((await signInThroughGoogle({ api, google, identity: stranger(50) })).response)).toBe(
      "/app/sign-in?reason=rate_limited",
    );

    // The honest half of an in-process counter, asserted rather than left implicit: a deploy resets
    // every window, and two API processes count separately [registration-rate-limit.ts].
    api.resetRegistrationLimit();

    expect((await signInThroughGoogle({ api, google, identity: stranger(51) })).response.status).toBe(302);
  });
});
