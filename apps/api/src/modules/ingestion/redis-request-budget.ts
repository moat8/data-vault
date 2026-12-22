import type { Redis } from "ioredis";
import {
  BudgetBackendUnreachable,
  BudgetEmpty,
  type BudgetKey,
  BudgetUnsatisfiable,
  BudgetWaitAborted,
  type RequestBudget,
  type RequestBudgetDeclaration,
  type SpendOptions,
  budgetKeyOf,
  budgetSleep,
} from "./request-budget.js";

/**
 * **The request budget, shared by every process of a deploy**.
 *
 * ## Why it is not the in-heap one
 *
 * Not "a second `worker` replica" — that framing is what let a shipped defect read as a latent one.
 * `SourceRuntime.openSession` has two callers outside a read, `providerAccount` at the OAuth
 * callback and `browse`, and both run in the **api** process while every enumeration runs in the
 * **worker**. Even with one API process and one worker, two heaps
 * therefore held two buckets over one Google account, before any scaling. Drive's 325 000 units a
 * minute absorbed the doubling; Gmail's 6 000 does not.
 *
 * It is a **rebind of `REQUEST_BUDGET` and not a new dependency**: `REDIS_URL` is already in
 * `REQUIRED_OUTSIDE_DEVELOPMENT` (`platform/config/config.schema.ts`), and the queues, the
 * coalescing keys and the preparation ledger are all already Redis's.
 *
 * ## The algorithm, and the one property the in-heap bucket got wrong
 *
 * A token bucket in a Redis hash — `tokens`, `at` (when they were last recomputed) and `paused`
 * (a wall-clock instant the whole bucket is held until) — advanced by one of two Lua scripts, so
 * read-refill-debit is **one atomic step**. Two processes racing on one account cannot both see the
 * same tokens and both spend them, which is the whole point of moving it here.
 *
 * `spend` does not block inside Redis. The script returns either *spent* or **how many milliseconds
 * short the bucket is**, and the caller sleeps that long and asks again — the loop
 * `InMemoryRequestBudget` already ran, fed by a number computed centrally instead of locally. Waiting
 * rather than refusing is unchanged and load-bearing: *"a budget that refused would push the decision
 * back into every Extractor, which is where the vendor's Gmail 429 storm came from"*.
 *
 * ⚠ **A restart must not re-seed a full burst, and this is where that is true.** The in-heap bucket
 * creates a missing bucket at `declaration.capacity` (`request-budget.ts`, `#refill`), so every
 * deploy, crash-loop and OOM hands the next read a whole minute's allowance instantly — the
 * prototype's opening burst on a schedule. Here the state outlives the
 * process, so a rolling restart hands the new process the account's *actual* remaining allowance.
 *
 * The one way a shared bucket could still re-seed itself is **key expiry**, so the TTL is chosen to
 * make expiry indistinguishable from survival: a key lives at least as long as it would take the
 * bucket to refill from empty to `capacity`, plus any outstanding pause. After that much silence a
 * surviving bucket *is* full, so recreating it full grants nothing it did not already have. The
 * floor of one minute covers the second script, which pauses a bucket without being told a
 * declaration — safe because `SourceRegistry` refuses `capacity * 4 > refillPerMinute` at boot, which caps a full refill at fifteen seconds for every plugin that can register.
 *
 * ## ⚠ Every command is raced against the read's signal and a deadline, because ioredis will wait
 * forever and a wedged read is worse than a failed one
 *
 * The connection this bucket is handed is the queue's, and it is built `maxRetriesPerRequest: null`
 * because BullMQ refuses a worker whose connection would give up on a blocking `BZPOPMIN`
 * (`platform/queue/queue.module.ts`). Combined with ioredis's **offline queue**, which is on by
 * default, that means a command issued while Redis is unreachable is neither sent nor rejected: it
 * is held until the client reconnects, for as long as that takes. Verified against a live container
 * — two `eval`s issued at a downed Redis were still pending eight seconds later.
 *
 * So the loop below checking `signal.aborted` **between** attempts was a cancellation that could
 * never arrive: the abort lands while the `eval` is in flight, nothing is racing it, and `spend`
 * never returns. The consequence is not a slow read, it is a **stuck** one — the job holds one of
 * the worker's read slots [`refresh.consumer.ts`], SIGTERM aborts the read that nobody is listening for,
 * `worker.close()` waits for the job in hand, the 30-second `stop_grace_period` becomes a SIGKILL,
 * and the retry wedges the same way. A Vault whose pulse says *reading*, forever.
 *
 * **What the race gives up is waiting, not failover.** `maxRetriesPerRequest: null` stays and still
 * does its job: ioredis keeps reconnecting and the command is still queued, so an ordinary blip —
 * a failover, a restart, a few hundred milliseconds of nothing — is ridden out exactly as before,
 * because the deadline is far longer than reconnection takes. What is given up is the *promise that
 * we will wait however long it takes*, which was never a promise anyone could keep inside a read
 * that a person, a deploy and a queue can all cancel.
 *
 * Two consequences, stated rather than discovered:
 *
 * - **An abandoned command may still execute.** Redis may run the `eval` after we have stopped
 *   listening, debiting tokens for a call that was never made. That is the *safe* direction —
 *   under-spending an account's quota — and it is the same direction as `costPerCall`'s pessimism.
 *   A pause that lands late is still a pause, since the script takes a `MAX`.
 * - **The rejection is still handled.** The abandoned promise is settled with handlers already
 *   attached, so ioredis flushing its offline queue on shutdown (`Connection is closed.`) is
 *   swallowed rather than becoming an unhandled rejection that takes the process down.
 *
 * ## One clock, and it is Redis's
 *
 * Every instant stored here comes from `redis.call("TIME")` rather than from a caller's `Date.now()`.
 * Two containers' clocks disagree by however much NTP is behind, and a bucket whose `at` was written
 * by a fast process and read by a slow one credits or destroys tokens for no reason. So `pause` is
 * handed a *duration* — the caller's absolute instant minus the caller's own now — and the script
 * turns it back into an instant in the only clock the bucket ever sees.
 */
export class RedisRequestBudget implements RequestBudget {
  readonly #redis: () => Redis;
  readonly #prefix: string;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  readonly #commandTimeoutMs: number;

  constructor(options: {
    /**
     * The connection, **asked for on first spend and not at construction**. `QueueModule` opens
     * lazily on purpose — L0a's criterion is that a boot answers `GET /health` and touches no
     * infrastructure — and a budget that connected in a DI factory would be the layer that broke it.
     */
    readonly redis: () => Redis;
    /** Namespaces this deploy's buckets, exactly as `QUEUE_PREFIX` namespaces its queues. */
    readonly prefix: string;
    readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    readonly now?: () => number;
    /** Injected by the test that asserts the deadline, so it is a number and not a wall clock. */
    readonly commandTimeoutMs?: number;
  }) {
    this.#redis = options.redis;
    this.#prefix = options.prefix;
    this.#sleep = options.sleep ?? budgetSleep;
    this.#now = options.now ?? Date.now;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? BUDGET_COMMAND_TIMEOUT_MS;
  }

  /** What the boot line says, so an operator reads the key shape rather than deducing it. */
  describe(): string {
    return `RedisRequestBudget (shared across processes), keys "${this.#prefix}<quota>:<provider account>"`;
  }

  async spend(
    key: BudgetKey,
    declaration: RequestBudgetDeclaration,
    signal: AbortSignal,
    options: SpendOptions = {},
  ): Promise<void> {
    const id = budgetKeyOf(key);
    for (;;) {
      if (signal.aborted) throw new BudgetWaitAborted(id);
      // ⚠ The signal goes **into** the attempt and is not only checked before it. See the header:
      // the check alone is a cancellation that arrives while the `eval` is in flight and is heard
      // by nobody, which is how an unreachable Redis wedged a read that was already running.
      const [outcome, waitMs] = await this.#trySpend(id, declaration, signal);
      // `-1` is the script's only refusal, and it means what the in-heap bucket's `BudgetUnsatisfiable`
      // means: a declaration with no refill can never afford a call it cannot afford now, and a
      // process that waited on it would wait forever. It is a plugin bug and it surfaces here.
      if (outcome === UNSATISFIABLE) throw new BudgetUnsatisfiable(id, declaration);
      if (outcome === SPENT) return;
      // Short, or paused: the script debited nothing, so a spend that may not wait just says so.
      if (options.wait === false) throw new BudgetEmpty(id);
      await this.#sleep(waitMs, signal);
    }
  }

  async pause(key: BudgetKey, untilMs: number): Promise<void> {
    // Converted to a duration on the way in: see the header — the instant is re-formed in Redis's
    // clock, because the bucket is read by processes whose clocks are not this one's.
    const id = budgetKeyOf(key);
    const forMs = Math.max(0, untilMs - this.#now());
    // Bounded by the deadline alone: `pause` is handed no signal (the interface's own note says
    // why), and the runtime awaits it from inside the `throttled` arm — so an unreachable Redis
    // would wedge a read here just as surely as at a spend, one line before the retry sleep.
    await this.#bounded(
      this.#redis().eval(PAUSE_SCRIPT, 1, this.#keyFor(id), String(Math.ceil(forMs)), String(TTL_FLOOR_MS)),
      id,
    );
  }

  async #trySpend(
    id: string,
    declaration: RequestBudgetDeclaration,
    signal: AbortSignal,
  ): Promise<readonly [number, number]> {
    const answer = (await this.#bounded(
      this.#redis().eval(
        SPEND_SCRIPT,
        1,
        this.#keyFor(id),
        String(declaration.capacity),
        String(declaration.refillPerMinute),
        String(declaration.costPerCall),
        String(ttlMsFor(declaration)),
      ),
      id,
      signal,
    )) as [number, number];
    return [answer[0], answer[1]];
  }

  #bounded<T>(command: Promise<T>, id: string, signal?: AbortSignal): Promise<T> {
    return raceCommand(command, id, this.#commandTimeoutMs, signal);
  }

  #keyFor(id: string): string {
    return `${this.#prefix}${id}`;
  }
}

/**
 * **How long one budget command may take before the read stops waiting for Redis and fails.**
 *
 * Three anchors, none of them round for its own sake:
 *
 * - **From below, by what the command actually costs.** It is one `EVAL` of a script that touches
 *   one hash and returns two numbers — sub-millisecond in Redis, so the whole of the real cost is
 *   one round trip on a network that is up.
 * - **From below, by what a blip costs.** ioredis's default retry strategy reconnects at
 *   `min(attempts × 50, 2000)` ms and replays the offline queue, so a failover or a container
 *   restart is answered in a second or two. Ten seconds clears several of those attempts, which is
 *   what makes this a bound on *waiting* rather than a surrender of failover.
 * - **From above, by the two deadlines that already exist around it.** `BROWSE_DEADLINE_MS` is
 *   30 000 (`connections/connect.service.ts`), so a browse whose Redis is down is told *the budget
 *   is unreachable* rather than being opaquely cut off at its own deadline; and
 *   with a shutdown grace period of at least 30 s, the `pause` path resolves within the grace
 *   period even though it has no abort signal.
 *
 * It is deliberately **not** a config knob. A number an operator can raise is a number that gets
 * raised to make an incident quieter, and the incident this bounds is a worker wedged for good.
 */
export const BUDGET_COMMAND_TIMEOUT_MS = 10_000;

/**
 * The race itself: the command against the read's cancellation and against a deadline, whichever
 * arrives first. Written once because `spend` and `pause` both need it and a second copy of an
 * abort-listener dance is a second place to leak one — the same argument `budgetSleep` is written
 * out under.
 *
 * The abandoned command is **not** cancelled — there is no such thing on a Redis connection — so
 * its handlers stay attached and its eventual settlement is swallowed. See the header for why that
 * is safe in both directions: a late spend under-spends, a late pause is still a pause, and a
 * rejection nobody listens to is what turns a Redis restart into a dead process.
 */
function raceCommand<T>(command: Promise<T>, id: string, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BudgetWaitAborted(id));
      return;
    }
    let settled = false;
    const settle = (act: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      act();
    };
    const onAbort = (): void => settle(() => reject(new BudgetWaitAborted(id)));
    const timer = setTimeout(() => settle(() => reject(new BudgetBackendUnreachable(id, timeoutMs))), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    command.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

/** The three answers the spend script gives. `0` carries a wait in milliseconds beside it. */
const SPENT = 1;
const UNSATISFIABLE = -1;

/**
 * A key never lives for less than this, which matters only for `PAUSE_SCRIPT` — it is handed no
 * declaration and so cannot compute a refill time. One minute clears a full refill for any plugin
 * that can register at all, since `SourceRegistry` refuses `capacity * 4 > refillPerMinute`.
 */
const TTL_FLOOR_MS = 60_000;

/** Long enough that an expired key and a survived one describe the same bucket. See the header. */
function ttlMsFor(declaration: RequestBudgetDeclaration): number {
  if (declaration.refillPerMinute <= 0) return TTL_FLOOR_MS;
  const fullRefillMs = Math.ceil((declaration.capacity * 60_000) / declaration.refillPerMinute);
  return Math.max(TTL_FLOOR_MS, fullRefillMs);
}

/**
 * ARGV: capacity, refillPerMinute, costPerCall, ttlMs. Returns `{outcome, waitMs}` where the outcome
 * is `1` spent, `0` short by `waitMs`, `-1` unsatisfiable.
 *
 * `math.ceil` before every return because Redis converts a Lua number to an integer by *truncation*,
 * and a wait rounded down is a caller that comes back a millisecond early, forever.
 */
const SPEND_SCRIPT = `
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])

local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)

local state = redis.call('HMGET', KEYS[1], 'tokens', 'at', 'paused')
local tokens = tonumber(state[1])
local at = tonumber(state[2])
local paused = tonumber(state[3]) or 0

if tokens == nil or at == nil then
  tokens = capacity
  at = now
end

local elapsed = now - at
if elapsed < 0 then elapsed = 0 end
tokens = math.min(capacity, tokens + elapsed * refill / 60000)
-- The refill clock never moves **backwards**: PAUSE_SCRIPT parks 'at' at the far end of a hold, and a
-- plain 'at = now' here would drag it back on the first spend attempt inside that hold, reinstating
-- the refill the pause exists to withhold. See RequestBudget.pause.
if now > at then at = now end

local hold = 0
if paused > now then
  hold = paused - now
elseif tokens >= cost then
  tokens = tokens - cost
elseif refill <= 0 then
  return {-1, 0}
else
  hold = math.ceil((cost - tokens) * 60000 / refill)
end

redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', tostring(at), 'paused', tostring(paused))
redis.call('PEXPIRE', KEYS[1], ttl + math.ceil(hold))

if hold > 0 then return {0, math.ceil(hold)} end
return {1, 0}
`;

/**
 * ARGV: forMs, ttlMs. Returns the instant the bucket is now held until, in Redis's clock.
 *
 * **Never shortens a pause**: two concurrent throttles must not talk each other out of one. A bucket
 * that does not exist yet is created **empty** rather than full — the provider has just said the
 * account is over its limit, and inventing a burst at that exact moment is the one thing a pause is
 * for.
 *
 * ⚠⚠ **And the hold credits nothing**: `at` is parked at the far end of it, so the bucket comes out of
 * a pause at the level it went in at and then resumes at its declared rate. See `RequestBudget.pause`
 * for the measurement that forces it — a provider whose `Retry-After` is a 30-second constant while
 * the method answers again in under a second would otherwise be answered with a full burst the instant
 * the hold lifted. The few milliseconds of refill between the last spend and the pause are given up
 * rather than computed, because this script is handed no declaration and cannot compute a refill; that
 * rounding is in the *slow* direction, which is the safe one.
 */
const PAUSE_SCRIPT = `
local forMs = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)

local until_ms = now + forMs
local existing = tonumber(redis.call('HGET', KEYS[1], 'paused')) or 0
if existing > until_ms then until_ms = existing end

if redis.call('HEXISTS', KEYS[1], 'tokens') == 0 then
  redis.call('HSET', KEYS[1], 'tokens', '0')
end
local at = tonumber(redis.call('HGET', KEYS[1], 'at')) or 0
if until_ms > at then at = until_ms end
redis.call('HSET', KEYS[1], 'paused', tostring(until_ms), 'at', tostring(at))

local remaining = until_ms - now
if remaining < 0 then remaining = 0 end
redis.call('PEXPIRE', KEYS[1], ttl + math.ceil(remaining))

return math.ceil(until_ms)
`;
