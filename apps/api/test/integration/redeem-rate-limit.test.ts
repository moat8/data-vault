import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestAccount } from "../support/account-fixture.js";
import type { TestAccountFixture } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

/**
 * **What bounds guesses at a Setup code**, against the real api, the real
 * Redis counter and codes minted the way a person mints them.
 *
 * The criterion is arithmetic: a secret under 64 bits is acceptable *if the number of attempts is
 * limited*, and ours is ~58.9. **guessing stops at the
 * ceiling**, and **the ceiling is not reachable by ordinary use**, because it counts refusals and a
 * successful enrollment is not one.
 *
 * The ceilings are lowered through the environment rather than reached: three is a number a test can
 * spend, six hundred is not, and the mechanism is identical at either.
 */

/** Small enough to reach, and the only thing about this file that is not production's shape. */
const FAILURE_CEILING = 3;

describeIntegration("the redeem rate limit", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { REDEEM_FAILURES_PER_MINUTE: String(FAILURE_CEILING) },
    });
  });

  afterEach(async () => {
    api.resetRegistrationLimit();
    // The counter is a Redis key with a minute's life, so isolation between cases is explicit
    // rather than a wait [`test/support/queue.ts`].
    await dropRateLimitKeys(api.queuePrefix);
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let nextIdentity = 0;
  function enrol(): Promise<TestAccountFixture> {
    nextIdentity += 1;
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `google-sub-redeem-limit-${nextIdentity}`, email: `person${nextIdentity}@example.com` },
    });
  }

  function redeem(code: string): Promise<Response> {
    return fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "a laptop" }),
    });
  }

  async function mintedCode(fixture: TestAccountFixture): Promise<string> {
    const response = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    expect(response.status).toBe(201);
    return ((await response.json()) as { code: string }).code;
  }

  /** A code of the right shape that was never minted. Twelve characters of the real alphabet. */
  function wrongCode(seed: number): string {
    return `M8-2345-6789-ABC${String.fromCharCode(68 + (seed % 8))}`;
  }

  async function spendTheCeiling(): Promise<void> {
    for (let attempt = 0; attempt < FAILURE_CEILING; attempt += 1) {
      expect((await redeem(wrongCode(attempt))).status).toBe(401);
    }
  }

  it("answers 429 once the ceiling of refused attempts is spent, and says how long for", async () => {
    await spendTheCeiling();

    const refused = await redeem(wrongCode(99));
    expect(refused.status).toBe(429);
    // The header a transport honours by itself, and the declared key a sentence can read
    // [`packages/contract`'s `rateLimitedDetailsSchema`]. Both, and they agree.
    const header = Number(refused.headers.get("retry-after"));
    expect(header).toBeGreaterThan(0);
    expect(header).toBeLessThanOrEqual(60);
    const body = (await refused.json()) as {
      error: string;
      message: string;
      details: { retry_after_seconds: number };
    };
    expect(body.error).toBe("rate_limited");
    expect(body.details.retry_after_seconds).toBe(header);
    // The envelope carries no internals — not the ceiling, not the count, not the key.
    expect(body.message).toBe("Too many attempts. Try again shortly.");
  });

  it("tells a code that exists from one that does not in no way at all", async () => {
    const fixture = await enrol();
    const real = await mintedCode(fixture);
    await spendTheCeiling();

    const [onReal, onInvented] = await Promise.all([redeem(real), redeem(wrongCode(42))]);
    expect(onReal.status).toBe(429);
    expect(onInvented.status).toBe(429);
    const [realBody, inventedBody] = await Promise.all([onReal.json(), onInvented.json()]);
    expect(realBody).toEqual(inventedBody);
  });

  it("refuses a good code while the ceiling is spent, and does not consume it", async () => {
    const fixture = await enrol();
    const code = await mintedCode(fixture);

    await spendTheCeiling();
    expect((await redeem(code)).status).toBe(429);

    // The cost this control has is a *delay*, not a destroyed credential: the refusal happens before
    // the handler, so the code was never read, never spent, and still works when the window ends.
    await dropRateLimitKeys(api.queuePrefix);
    const accepted = await redeem(code);
    expect(accepted.status).toBe(200);
    expect((await accepted.json()) as Record<string, unknown>).toHaveProperty("access_token");
  });

  it("costs an enrollment that succeeds nothing — the ceiling counts refusals, not attempts", async () => {
    const fixture = await enrol();
    // More successful redemptions than the ceiling. A limiter fed by every attempt would refuse the
    // last of these, which is the whole argument for feeding it refusals instead: a busy afternoon
    // is not an attack, and a gate shut by ordinary use is a gate somebody turns off.
    for (let index = 0; index < FAILURE_CEILING + 2; index += 1) {
      const code = await mintedCode(fixture);
      expect((await redeem(code)).status).toBe(200);
    }

    // And the failures budget is still whole: the next wrong code is refused as a wrong code.
    expect((await redeem(wrongCode(7))).status).toBe(401);
  });
});

/**
 * **The per-caller window, which every deployment has switched off**.
 *
 * It is exercised here rather than left as an unrun branch, because "off by default" is a
 * configuration decision and not a reason for a control to be untested — the day the ingress hop is
 * trusted, this is the limit that does the work, and it will not be written that day.
 *
 * Its own boot, because the two ceilings answer different questions and a single boot low enough to
 * reach one would keep tripping the other.
 */
describeIntegration("the per-caller redeem window, when a deployment turns it on", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      // High enough that the deploy-wide ceiling cannot be what refuses anything below.
      env: { REDEEM_PER_CALLER_PER_MINUTE: "2", REDEEM_FAILURES_PER_MINUTE: "10000" },
    });
  });

  afterEach(async () => {
    api.resetRegistrationLimit();
    await dropRateLimitKeys(api.queuePrefix);
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  function redeem(code: string): Promise<Response> {
    return fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "a laptop" }),
    });
  }

  it("counts every attempt from one address, and a good code is an attempt", async () => {
    // The fixture enrols a Device of its own, which is itself a redemption — so the account and its
    // second code are made *before* the window is spent, and the counter is cleared behind them.
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: "google-sub-per-caller", email: "per-caller@example.com" },
    });
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    expect(minted.status).toBe(201);
    const code = ((await minted.json()) as { code: string }).code;
    await dropRateLimitKeys(api.queuePrefix);

    expect((await redeem("M8-2345-6789-ABCD")).status).toBe(401);
    expect((await redeem("M8-2345-6789-ABCE")).status).toBe(401);

    // Two attempts is this window's whole allowance, so the third is refused whatever it carries —
    // which is the difference from the deploy-wide bucket above, and it is deliberate: this one
    // bounds *a caller*, and a caller who has just spent their allowance on wrong codes has spent it.
    const refused = await redeem(code);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: string }).error).toBe("rate_limited");
  });
});
