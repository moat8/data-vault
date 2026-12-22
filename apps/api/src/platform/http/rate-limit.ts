import { Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { ConfigService } from "../config/config.service.js";
import type { QueueService } from "../queue/queue.module.js";

/**
 * **The counter behind the rate-limit list**.
 *
 * ## A fixed window, and the property it gives up
 *
 * One counter per key per window, incremented and compared in one step. It is not a token bucket —
 * `modules/ingestion/request-budget.ts` is one, and its job is the opposite of this one's: it
 * **waits** so a provider's quota is spent smoothly, where this one **refuses** so a stranger's
 * guesses are bounded. Waiting is unavailable here (there is a person holding a terminal open) and
 * smoothness is not the property being bought.
 *
 * What a fixed window gives up is stated rather than hidden: a caller who spends a window's whole
 * allowance in its last instant and the next window's in its first has made `2 × limit` attempts in
 * a moment. For a control whose purpose is to bound *guesses at a 58.9-bit secret over hours*, one
 * doubling at a boundary changes the arithmetic by a bit and the conclusion by nothing, and the
 * evidence document says so in the same words rather than quoting a number that assumes otherwise.
 *
 * ## Two operations, because the accounting is not symmetric
 *
 * `take` decides **and** debits: it is what an attempt costs. `check` decides without debiting, for
 * the bucket that is spent by *failures* — the decision has to be made before the handler runs and
 * the debit after it, and a `take` in front of a handler that then succeeded would charge a
 * legitimate enrollment for an attacker's flood. `rate-limit.interceptor.ts` is where the two halves
 * meet and where the reasoning for the split lives.
 */

export interface RateLimitWindow {
  /** Attempts permitted per window. */
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateLimitVerdict {
  readonly allowed: boolean;
  /** How long until the window this key is in ends. `0` when the key holds nothing. */
  readonly retryAfterMs: number;
}

export interface RateLimiter {
  /** Debit one attempt against `key`, and say whether it was within the window's allowance. */
  take(key: string, window: RateLimitWindow): Promise<RateLimitVerdict>;
  /** Whether `key` has allowance left, debiting nothing. */
  check(key: string, window: RateLimitWindow): Promise<RateLimitVerdict>;
  /** What the boot line says, so an operator reads the key shape rather than deducing it. */
  describe(): string;
}

/** The DI token. Bound in `app.module.ts`, which is also where the two implementations are chosen. */
export const RATE_LIMITER = Symbol("RATE_LIMITER");

/**
 * The limiter could not answer. **Never** confusable with "you have exceeded the limit": the
 * interceptor turns this into a `503` and the other into a `429`, because telling a caller they
 * have made too many attempts when in fact our Redis is down is a lie that sends them away for a
 * minute and teaches them nothing.
 */
export class RateLimiterUnreachable extends Error {
  override readonly name = "RateLimiterUnreachable";

  constructor(key: string, timeoutMs: number) {
    super(`the rate limiter did not answer for "${key}" within ${timeoutMs} ms`);
  }
}

/**
 * **How long one limiter command may take before the request stops waiting for Redis.**
 *
 * Two orders of magnitude below `BUDGET_COMMAND_TIMEOUT_MS`, and the difference is the caller:
 * that one bounds a background read that may legitimately pause for a minute, this one sits in
 * front of an HTTP handler with a person waiting on the other end. It is long enough to ride out
 * ioredis's first couple of reconnect attempts (50 ms, then 100 ms) and short enough that a Redis
 * that is genuinely gone answers the caller rather than holding the socket.
 *
 * As with the budget's, it is deliberately **not** a config knob: a number an operator can raise is
 * a number that gets raised to make an incident quieter.
 */
export const RATE_LIMIT_COMMAND_TIMEOUT_MS = 2_000;

/**
 * ARGV: limit, windowMs. Returns `{allowed, retryAfterMs}`.
 *
 * `INCR` creates the key at `1` with **no** expiry, so a `PTTL` of `-1` is the first attempt of a
 * window rather than an error — which is what makes one script handle both cases. The expiry is
 * never extended by a later attempt: a window that slid forward every time somebody knocked would
 * hold a blocked caller blocked for as long as they kept knocking, which is a punishment rather
 * than a limit.
 */
const TAKE_SCRIPT = `
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])

local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], window)
  ttl = window
end

if count > limit then return {0, ttl} end
return {1, ttl}
`;

/**
 * ARGV: limit. Returns `{allowed, retryAfterMs}` and writes nothing at all — a missing key is an
 * unspent window, which is why it is `GET` and not `INCR`.
 */
const CHECK_SCRIPT = `
local limit = tonumber(ARGV[1])

local count = tonumber(redis.call('GET', KEYS[1])) or 0
if count < limit then return {1, 0} end

local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then ttl = 0 end
return {0, ttl}
`;

/**
 * The limiter every deployment runs, because the counters have to be **one deploy's** and not one
 * heap's.
 *
 * This is the prototype's recorded defect, fixed rather than inherited: its `redeemLimiter` held a
 * `Map` in process memory and its own comment says what that costs — *"the effective limit silently
 * doubles the day a second replica appears"* (`server/app.js:4958`). A limit that is a function of
 * how many containers happen to be running is not a limit anybody can put in an evidence document.
 */
export class RedisRateLimiter implements RateLimiter {
  readonly #redis: () => Redis;
  readonly #prefix: string;
  readonly #commandTimeoutMs: number;

  constructor(options: {
    /**
     * The connection, **asked for on first use and not at construction** — L0a's criterion is that a
     * boot answers `GET /health` and touches no infrastructure, and a limiter that connected in a DI
     * factory would be the layer that broke it [`platform/queue/queue.module.ts`].
     */
    readonly redis: () => Redis;
    /** Namespaces this deploy's counters, exactly as `QUEUE_PREFIX` namespaces its queues. */
    readonly prefix: string;
    /** Injected by the test that asserts the deadline, so it is a number and not a wall clock. */
    readonly commandTimeoutMs?: number;
  }) {
    this.#redis = options.redis;
    this.#prefix = options.prefix;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? RATE_LIMIT_COMMAND_TIMEOUT_MS;
  }

  describe(): string {
    return `RedisRateLimiter (shared across processes), keys "${this.#prefix}<policy>:<scope>"`;
  }

  async take(key: string, window: RateLimitWindow): Promise<RateLimitVerdict> {
    return await this.#eval(TAKE_SCRIPT, key, [String(window.limit), String(window.windowMs)]);
  }

  async check(key: string, window: RateLimitWindow): Promise<RateLimitVerdict> {
    return await this.#eval(CHECK_SCRIPT, key, [String(window.limit)]);
  }

  async #eval(script: string, key: string, args: readonly string[]): Promise<RateLimitVerdict> {
    // ⚠ Raced against a deadline rather than awaited, for the reason `RedisRequestBudget` races
    // its own commands: the shared connection is BullMQ's and carries
    // `maxRetriesPerRequest: null`, so with ioredis's offline queue a command issued at a Redis
    // that is down is neither sent nor rejected — it is held until the client reconnects, however
    // long that takes. Awaiting it would hang the HTTP request rather than refuse it.
    const answer = (await withDeadline(
      this.#redis().eval(script, 1, `${this.#prefix}${key}`, ...args),
      key,
      this.#commandTimeoutMs,
    )) as [number, number];
    return { allowed: answer[0] === 1, retryAfterMs: answer[1] };
  }
}

/**
 * The limiter a laptop with no `REDIS_URL` gets, and nothing else — `app.module.ts` says so at boot,
 * once, loudly.
 *
 * It is honest about being per-heap and it is not a fallback: outside development `REDIS_URL` is in
 * `REQUIRED_OUTSIDE_DEVELOPMENT`, so a deployment cannot reach this class by losing a variable.
 */
export class InMemoryRateLimiter implements RateLimiter {
  readonly #windows = new Map<string, { count: number; expiresAt: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  describe(): string {
    return "InMemoryRateLimiter (this process's heap only)";
  }

  take(key: string, window: RateLimitWindow): Promise<RateLimitVerdict> {
    const now = this.#now();
    const current = this.#live(key, now) ?? { count: 0, expiresAt: now + window.windowMs };
    current.count += 1;
    this.#windows.set(key, current);
    this.#sweep(now);
    const retryAfterMs = current.expiresAt - now;
    return Promise.resolve({ allowed: current.count <= window.limit, retryAfterMs });
  }

  check(key: string, window: RateLimitWindow): Promise<RateLimitVerdict> {
    const now = this.#now();
    const current = this.#live(key, now);
    if (!current || current.count < window.limit) return Promise.resolve({ allowed: true, retryAfterMs: 0 });
    return Promise.resolve({ allowed: false, retryAfterMs: Math.max(0, current.expiresAt - now) });
  }

  #live(key: string, now: number): { count: number; expiresAt: number } | undefined {
    const existing = this.#windows.get(key);
    if (!existing) return undefined;
    if (existing.expiresAt <= now) {
      this.#windows.delete(key);
      return undefined;
    }
    return existing;
  }

  /**
   * Expired keys are dropped when they are read, so the only thing that accumulates is keys nobody
   * comes back to — one per address that knocked once. The sweep bounds that without a timer: an
   * `unref`'d interval in a request-path object is a handle somebody has to remember to clear, and
   * this map is a development convenience.
   */
  #sweep(now: number): void {
    if (this.#windows.size <= 4096) return;
    for (const [key, window] of this.#windows) {
      if (window.expiresAt <= now) this.#windows.delete(key);
    }
  }
}

/**
 * The command against a deadline, whichever arrives first. The abandoned command is **not**
 * cancelled — there is no such thing on a Redis connection — so its handlers stay attached and its
 * eventual settlement is swallowed. Both directions are safe: a late `take` debits an attempt that
 * was refused anyway, and a rejection nobody listens to is what turns a Redis restart into a dead
 * process.
 */
function withDeadline<T>(command: Promise<T>, key: string, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (act: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      act();
    };
    const timer = setTimeout(() => settle(() => reject(new RateLimiterUnreachable(key, timeoutMs))), timeoutMs);
    command.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

/**
 * **Which limiter this process got, decided once and said out loud** — the shape
 * `selectRequestBudget` established for the same reason: the defect
 * it fixes was a per-heap counter that looked identical to a shared one from the outside, and a
 * comment nobody reads is what let that stand. One unconditional log line, in every process, naming
 * the implementation and its key shape.
 *
 * There is no boot refusal beside it and that is deliberate: `REDIS_URL` is already in
 * `REQUIRED_OUTSIDE_DEVELOPMENT`, so a deployment cannot arrive here without one.
 */
export function selectRateLimiter(config: ConfigService, queues: QueueService): RateLimiter {
  const logger = new Logger("RateLimiter");

  if (!queues.isConfigured) {
    logger.warn(
      "rate limiter: InMemoryRateLimiter — this process's heap only. A second process counts a second " +
        "time, so the effective ceiling is multiplied by however many are running. Set REDIS_URL for the " +
        "shared counter; platform/config already requires it outside development.",
    );
    return new InMemoryRateLimiter();
  }

  // Namespaced by the same prefix that namespaces this deploy's queues and its request budget, so
  // one Redis can hold two deploys — and so the integration harness, which points `QUEUE_PREFIX` at
  // the test file's own schema name, isolates counters per test file with no second variable.
  const limiter = new RedisRateLimiter({
    redis: () => queues.client,
    prefix: `${config.config.queuePrefix}:ratelimit:`,
  });
  logger.log(`rate limiter: ${limiter.describe()}`);
  return limiter;
}
