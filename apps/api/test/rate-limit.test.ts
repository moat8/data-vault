import { describe, expect, it } from "vitest";
import {
  InMemoryRateLimiter,
  RATE_LIMIT_COMMAND_TIMEOUT_MS,
  RateLimiterUnreachable,
  RedisRateLimiter,
} from "../src/platform/http/rate-limit.js";
import { rateLimitFor } from "../src/platform/http/rate-limit.operations.js";

/**
 * The counter's own behaviour. `integration/redeem-rate-limit.test.ts` asserts the
 * control end to end against the real Redis; this file asserts the two properties that are cheaper
 * to state here than to provoke there — what a window does at its edge, and what happens when the
 * backend does not answer at all.
 */

const WINDOW = { limit: 2, windowMs: 1_000 };

describe("the in-memory rate limiter", () => {
  function limiterAt(clock: { now: number }): InMemoryRateLimiter {
    return new InMemoryRateLimiter(() => clock.now);
  }

  it("allows exactly the window's limit and refuses the next", async () => {
    const clock = { now: 0 };
    const limiter = limiterAt(clock);

    expect((await limiter.take("k", WINDOW)).allowed).toBe(true);
    expect((await limiter.take("k", WINDOW)).allowed).toBe(true);
    const refused = await limiter.take("k", WINDOW);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterMs).toBe(1_000);
  });

  it("does not extend the window when a refused caller keeps knocking", async () => {
    const clock = { now: 0 };
    const limiter = limiterAt(clock);
    await limiter.take("k", WINDOW);
    await limiter.take("k", WINDOW);

    clock.now = 600;
    // Refused, and the wait shortens with the clock rather than resetting to a full window. A limit
    // that slid forward on every attempt would be a punishment for knocking, not a ceiling.
    expect(await limiter.take("k", WINDOW)).toEqual({ allowed: false, retryAfterMs: 400 });

    clock.now = 1_001;
    expect((await limiter.take("k", WINDOW)).allowed).toBe(true);
  });

  it("keys are independent, so one caller's window is not another's", async () => {
    const limiter = limiterAt({ now: 0 });
    await limiter.take("left", WINDOW);
    await limiter.take("left", WINDOW);
    expect((await limiter.take("left", WINDOW)).allowed).toBe(false);
    expect((await limiter.take("right", WINDOW)).allowed).toBe(true);
  });

  it("checks without debiting — which is what lets one bucket be spent by outcomes", async () => {
    const limiter = limiterAt({ now: 0 });
    for (let index = 0; index < 10; index += 1) {
      expect((await limiter.check("k", WINDOW)).allowed).toBe(true);
    }
    await limiter.take("k", WINDOW);
    await limiter.take("k", WINDOW);
    expect((await limiter.check("k", WINDOW)).allowed).toBe(false);
  });
});

describe("the Redis rate limiter", () => {
  it("gives up on a command that never answers, rather than holding the request open", async () => {
    // The shape that made this necessary: ioredis with `maxRetriesPerRequest: null` and its offline
    // queue never rejects a command issued at a Redis that is down — it holds it until the client
    // reconnects [`platform/queue/queue.module.ts`]. A promise that never settles is that, exactly.
    const wedged = { eval: () => new Promise(() => undefined) } as unknown as never;
    const limiter = new RedisRateLimiter({ redis: () => wedged, prefix: "t:", commandTimeoutMs: 10 });

    await expect(limiter.take("k", WINDOW)).rejects.toBeInstanceOf(RateLimiterUnreachable);
  });

  it("bounds the wait far below the request budget's, because a person is holding this one open", () => {
    expect(RATE_LIMIT_COMMAND_TIMEOUT_MS).toBeLessThan(10_000);
  });
});

describe("the rate-limit list", () => {
  it("claims the redeem route and nothing that merely looks like it", () => {
    expect(rateLimitFor("POST", "/api/device/redeem")).toBe("device-redeem");
    expect(rateLimitFor("GET", "/api/device/redeem")).toBeUndefined();
    expect(rateLimitFor("POST", "/api/device/redeem/again")).toBeUndefined();
    expect(rateLimitFor("POST", "/api/device/pulse")).toBeUndefined();
  });

  it("separates a route that is declared unlimited from one nobody has considered", () => {
    // The distinction the route invariant rests on: `"none"` is an answer, `undefined` is a gap.
    expect(rateLimitFor("GET", "/health")).toBe("none");
    expect(rateLimitFor("POST", "/api/dashboard/setup-codes")).toBeUndefined();
  });
});
