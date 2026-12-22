import net from "node:net";
import { afterAll, expect, it, beforeEach } from "vitest";
import { Redis } from "ioredis";
import { RedisRequestBudget } from "../../src/modules/ingestion/redis-request-budget.js";
import {
  BudgetBackendUnreachable,
  BudgetEmpty,
  BudgetUnsatisfiable,
  BudgetWaitAborted,
  InMemoryRequestBudget,
  type RequestBudget,
  type RequestBudgetDeclaration,
} from "../../src/modules/ingestion/request-budget.js";
import { describeIntegration } from "../support/describe-integration.js";
import { testRedisUrl } from "../support/queue.js";

/**
 * **The shared request budget, against the real Redis**.
 *
 * There is no fake here for the same reason `support/queue.ts` refuses one: the properties under
 * test are the atomicity of a Lua script and the survival of a hash across a process, and a fake
 * that agreed with whatever the class did would prove the suite ran rather than that two processes
 * cannot spend one account's quota twice.
 *
 * ⚠ **The atomicity claim is now made by a test that is actually concurrent**. This header used to call atomicity *"the property under test"* while every test
 * below was strictly sequential — a sequential spend proves the arithmetic and says nothing about
 * two processes racing, which is the whole reason the bucket left the heap. A read-refill-debit
 * written in TypeScript would pass every sequential test in this file and hand a full bucket to
 * twelve simultaneous callers.
 *
 * **What is asserted, and what deliberately is not.** Not the numbers — those are a plugin's
 * declaration and a live provider's to correct. Seven properties:
 *
 * 1. Two instances over one Redis are **one bucket** (the `api`/`worker` split that was already
 *    shipped. **Twelve simultaneous callers over one bucket of four spend four**, which is the atomicity.
 * 3. A **restart does not re-seed a full burst** — the defect `InMemoryRequestBudget` has by
 *    construction and which every deploy, crash-loop and OOM would otherwise trigger [correction 3].
 *    The in-heap bucket is instantiated beside it in the same test, so the contrast is executable
 *    rather than a claim in a comment.
 * 4. A key outlives **a full refill of its own declaration**, not merely the one-minute floor —
 *    which is what makes an expired key and a surviving one describe the same bucket.
 * 5. A pause is **never shortened**, is visible to the other process, and holds the key alive for
 *    its own duration.
 * 6. ⚠ **A spend answers the read's abort and a dead Redis, rather than wedging the worker** — the
 *    regression test for the defect that made `maxRetriesPerRequest: null` plus ioredis's offline
 *    queue into a job that never returns [`redis-request-budget.ts` header].
 * 7. A spend that **may not wait** (the Telegram webhook's owner-gate check) is refused at once while
 *    the bucket is empty or paused, and debits nothing.
 *
 * A declaration with no refill is covered too: `BudgetUnsatisfiable` is the script's `-1`, and it
 * had no Redis-side test at all while the in-heap bucket had one.
 */

/** Slow enough that one unit is a whole second, so a wait is a number and not a race. */
const DECLARATION = { quota: "test-budget", capacity: 4, refillPerMinute: 60, costPerCall: 1 };

/**
 * The burst declaration, at one unit per ten seconds: slow enough that no plausible scheduling of
 * twelve concurrent spends can refill a fifth token underneath the assertion, so *exactly four* is
 * an exact number rather than a tolerance.
 */
const BURST = { quota: "test-budget-burst", capacity: 4, refillPerMinute: 6, costPerCall: 1 };

/** A plugin bug: the call costs the whole bucket and nothing ever comes back. The script's `-1`. */
const UNSATISFIABLE = { quota: "test-budget-unsatisfiable", capacity: 5, refillPerMinute: 0, costPerCall: 5 };

/** Ten minutes to refill from empty — deliberately longer than the one-minute TTL floor. */
const SLOW = { quota: "test-budget-slow", capacity: 10, refillPerMinute: 1, costPerCall: 1 };

/** One unit at 60 a minute. */
const ONE_UNIT_MS = 1_000;

/** How long a bucket of this shape takes to refill from empty — the floor under the key's TTL. */
const TTL_FLOOR_MS = 60_000;

class StoppedWaiting extends Error {}

describeIntegration("the shared request budget", () => {
  const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
  const prefix = `moat8-test:budget-${process.pid}-${Date.now()}:`;
  const key = { quota: DECLARATION.quota, providerAccountId: "someone@example.test" };
  const closers: (() => Promise<void>)[] = [];

  /**
   * A bucket sharing the Redis but **not the heap** — which is the whole point: every instance here
   * stands in for a separate process, and nothing but the prefix connects them.
   *
   * `sleep` records the wait and stops rather than performing it. A test that actually slept would
   * be asserting on the wall clock; what matters is the number the bucket computed, which is the
   * number a real caller would sleep for.
   */
  function bucket(waits: number[]): RedisRequestBudget {
    return new RedisRequestBudget({
      redis: () => redis,
      prefix,
      sleep: async (ms) => {
        waits.push(ms);
        throw new StoppedWaiting();
      },
    });
  }

  /** The first wait a spend demanded, or `null` when it went straight through. */
  async function spend(
    budget: RequestBudget,
    waits: number[],
    declaration: RequestBudgetDeclaration = DECLARATION,
    spendKey: { quota: string; providerAccountId: string } = key,
  ): Promise<number | null> {
    const before = waits.length;
    try {
      await budget.spend(spendKey, declaration, new AbortController().signal);
      return null;
    } catch (error) {
      if (!(error instanceof StoppedWaiting)) throw error;
      return waits[before] ?? null;
    }
  }

  /**
   * ⚠ **A Redis that accepts the connection and then says nothing** — which is what an unreachable
   * one looks like from ioredis's side, and the condition the whole race exists for. With
   * `maxRetriesPerRequest: null` and the offline queue (both of them the queue's settings, which
   * this connection inherits) a command issued at it is neither sent nor rejected: it waits for a
   * client that will never be ready. A stopped container behaves the same way and cannot be done to
   * the suite's own Redis without taking every other integration file down with it.
   */
  async function unreachableRedis(): Promise<Redis> {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as net.AddressInfo;
    const client = new Redis({
      host: "127.0.0.1",
      port: address.port,
      maxRetriesPerRequest: null,
      lazyConnect: true,
    });
    // ioredis emits `error` on its own instance; an EventEmitter with no listener for `error`
    // throws, which would fail the run for the condition the test is creating on purpose.
    client.on("error", () => undefined);
    closers.push(async () => {
      client.disconnect();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return client;
  }

  beforeEach(async () => {
    const held = await redis.keys(`${prefix}*`);
    if (held.length > 0) await redis.del(...held);
  });

  afterAll(async () => {
    const held = await redis.keys(`${prefix}*`);
    if (held.length > 0) await redis.del(...held);
    for (const close of closers) await close();
    redis.disconnect();
  });

  it("is one bucket across two processes, which is the api/worker split that was already shipped", async () => {
    // ⚠ Not a hypothetical second `worker` replica. `openSession` has two callers outside a read —
    // `providerAccount` at the OAuth callback and `browse` — and both run in `api` while every
    // enumeration runs in `worker`. With a per-heap bucket that is 2× one Google account's real
    // allowance at the documented topology.
    const apiWaits: number[] = [];
    const workerWaits: number[] = [];
    const api = bucket(apiWaits);
    const worker = bucket(workerWaits);

    for (let call = 0; call < DECLARATION.capacity; call += 1) {
      expect(await spend(api, apiWaits)).toBeNull();
    }

    // The other process sees an empty bucket, not a full one.
    const waited = await spend(worker, workerWaits);
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(ONE_UNIT_MS);
  });

  it("lets exactly capacity through when twelve callers race for four tokens, which is the atomicity", async () => {
    // ⚠ **The property the file is named for, and the one every other test here is blind to.**
    // Read-refill-debit is one Lua script precisely so two processes racing on one account cannot
    // both see the same tokens and both spend them; a bucket implemented as a `HGET`, some
    // arithmetic and an `HSET` would pass every sequential assertion in this file and hand all
    // twelve of these callers a full bucket.
    //
    // Twelve *instances*, one per caller, because an instance is what stands in for a process here
    // — nothing but the key connects them — and all twelve spends are in flight before any of them
    // is awaited.
    const burstKey = { quota: BURST.quota, providerAccountId: key.providerAccountId };
    const callers = Array.from({ length: BURST.capacity * 3 }, () => {
      const waits: number[] = [];
      return { budget: bucket(waits), waits };
    });

    const outcomes = await Promise.all(callers.map((caller) => spend(caller.budget, caller.waits, BURST, burstKey)));

    expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(BURST.capacity);
    // And the ones that did not spend were told to wait rather than being refused: a budget that
    // refused would push the decision back into every Extractor [`request-budget.ts`].
    for (const outcome of outcomes.filter((one) => one !== null)) {
      expect(outcome).toBeGreaterThan(0);
    }
  });

  it("does not re-seed a full burst on a restart, which the in-heap bucket does by construction", async () => {
    // `InMemoryRequestBudget.#refill` creates a missing bucket at
    // `declaration.capacity`, so every deploy hands the next read a whole burst instantly — the
    // prototype's opening shape, on a schedule. The state has to outlive the process for that to
    // stop being true, and this is where it is checked rather than asserted in prose.
    const waits: number[] = [];
    const before = bucket(waits);
    for (let call = 0; call < DECLARATION.capacity; call += 1) {
      expect(await spend(before, waits)).toBeNull();
    }

    const restarted = bucket(waits);
    expect(await spend(restarted, waits)).toBeGreaterThan(0);

    // The contrast, executable: a fresh heap is a fresh burst, four calls deep, every time.
    const freshHeap = new InMemoryRequestBudget({ sleep: async () => undefined });
    const heapWaits: number[] = [];
    expect(await spend(freshHeap, heapWaits)).toBeNull();
  });

  it("keeps a key alive for a full refill of its own declaration, so expiry cannot grant a burst", async () => {
    // The one remaining way a shared bucket could re-seed itself. A key that outlives a full refill
    // is a key whose recreation-at-`capacity` grants nothing the surviving bucket would not have had
    // anyway, which is what makes expiry indistinguishable from survival.
    //
    // ⚠ Both arms, because the interesting one is not the floor. `DECLARATION` refills in four
    // seconds, so its TTL *is* `TTL_FLOOR_MS` and asserting on it says nothing about the refill
    // arithmetic — which is the arm every real declaration takes: Gmail's 400 units at 6 000/minute
    // is four seconds, but a slow quota (Sheets at 60 requests a minute) is minutes.
    const fastWaits: number[] = [];
    await spend(bucket(fastWaits), fastWaits);
    const fastTtl = await redis.pttl(`${prefix}${key.quota}:${key.providerAccountId}`);
    expect(fastTtl).toBeGreaterThan(TTL_FLOOR_MS - 5_000);
    expect(fastTtl).toBeLessThanOrEqual(TTL_FLOOR_MS);

    const slowWaits: number[] = [];
    const slowKey = { quota: SLOW.quota, providerAccountId: key.providerAccountId };
    await spend(bucket(slowWaits), slowWaits, SLOW, slowKey);
    const slowTtl = await redis.pttl(`${prefix}${slowKey.quota}:${slowKey.providerAccountId}`);
    // Ten capacity at one a minute: ten minutes, and emphatically not the floor.
    const fullRefillMs = (SLOW.capacity * 60_000) / SLOW.refillPerMinute;
    expect(fullRefillMs).toBeGreaterThan(TTL_FLOOR_MS);
    expect(slowTtl).toBeGreaterThan(fullRefillMs - 5_000);
    expect(slowTtl).toBeLessThanOrEqual(fullRefillMs);
  });

  it("pauses the whole bucket for the other process, and two throttles never shorten one another", async () => {
    // A provider that says the *account* is over its limit has said something every process under
    // that account needs to hear; and two concurrent throttles must not talk each other out of a
    // pause, which is why the script takes a `MAX` rather than a write.
    const apiWaits: number[] = [];
    const workerWaits: number[] = [];

    await bucket(apiWaits).pause(key, Date.now() + 60_000);
    await bucket(workerWaits).pause(key, Date.now() + 5_000);

    const waited = await spend(bucket(workerWaits), workerWaits);
    expect(waited).toBeGreaterThan(50_000);

    // And the key outlives the pause it is holding: a pause that expired with the key would be a
    // bucket recreated *full* in the middle of the minute the provider is complaining about.
    const ttl = await redis.pttl(`${prefix}${key.quota}:${key.providerAccountId}`);
    expect(ttl).toBeGreaterThan(TTL_FLOOR_MS + 50_000);
  });

  it("⚠ refuses at once, never waiting, a spend that may not wait — empty or paused — and debits nothing", async () => {
    // The webhook's owner-gate check never waits for a token:
    // Telegram is waiting for the webhook's answer.
    const waits: number[] = [];
    const budget = bucket(waits);
    const signal = new AbortController().signal;

    for (let call = 0; call < DECLARATION.capacity; call += 1) {
      await expect(budget.spend(key, DECLARATION, signal, { wait: false })).resolves.toBeUndefined();
    }
    await expect(budget.spend(key, DECLARATION, signal, { wait: false })).rejects.toThrow(BudgetEmpty);

    const pausedKey = { quota: SLOW.quota, providerAccountId: key.providerAccountId };
    await budget.pause(pausedKey, Date.now() + 60_000);
    await expect(budget.spend(pausedKey, SLOW, signal, { wait: false })).rejects.toThrow(BudgetEmpty);
    expect(waits).toHaveLength(0);
  });

  it("refuses a declaration whose call could never be afforded, which is the script's -1", async () => {
    // The Redis half of the in-heap bucket's own guard [`runtime-policies.test.ts`], which had no
    // test on this side at all. `SourceRegistry` refuses `costPerCall > capacity` at boot, so the
    // shape that reaches here is a declaration with no refill: the first call spends the whole
    // bucket, and the second can never be afforded. A process that waited on it would wait forever,
    // so the script says `-1` and the plugin bug surfaces as an error.
    const waits: number[] = [];
    const budget = bucket(waits);
    const unsatisfiableKey = { quota: UNSATISFIABLE.quota, providerAccountId: key.providerAccountId };

    await expect(budget.spend(unsatisfiableKey, UNSATISFIABLE, new AbortController().signal)).resolves.toBeUndefined();
    await expect(budget.spend(unsatisfiableKey, UNSATISFIABLE, new AbortController().signal)).rejects.toThrow(
      BudgetUnsatisfiable,
    );
    expect(waits).toHaveLength(0);
  });

  it("answers the read's abort while the command is in flight, rather than wedging the worker", async () => {
    // ⚠ **The regression test for the defect this bucket shipped with**. The
    // loop checked `signal.aborted` *between* attempts and nothing raced the `eval` itself; with
    // `maxRetriesPerRequest: null` and ioredis's offline queue the command against a downed Redis is
    // never rejected, so a worker in the middle of a read when Redis restarts never returned from
    // `spend`. SIGTERM aborts the read, nobody hears it, `worker.close()` waits, the 30-second
    // `stop_grace_period` becomes a SIGKILL, the job is retried and wedges again — a Vault whose
    // pulse says *reading*, forever.
    const dead = await unreachableRedis();

    // The premise, made executable rather than asserted: the raw command does not settle. If ioredis
    // ever starts rejecting these on its own, this expectation fails and the race below stops being
    // load-bearing — which is a thing to be told about.
    const raw = dead.eval("return 1", 0);
    raw.catch(() => undefined);
    const settledOnItsOwn = await Promise.race([
      raw.then(() => "settled" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 500)),
    ]);
    expect(settledOnItsOwn).toBe("pending");

    const budget = new RedisRequestBudget({
      redis: () => dead,
      prefix,
      // Far longer than this test takes, so only the abort can be what ends the spend.
      commandTimeoutMs: 60_000,
    });
    const controller = new AbortController();
    const spending = budget.spend(key, DECLARATION, controller.signal);
    setTimeout(() => controller.abort(), 50);

    await expect(spending).rejects.toThrow(BudgetWaitAborted);
  });

  it("gives up on a bucket that never answers, so a read fails instead of holding a worker slot", async () => {
    // The second bound, for the caller that has no abort to be rescued by: `pause` is handed no
    // signal, and `#providerAccount` at the OAuth callback opens a session whose signal only aborts
    // in a `finally`. `BUDGET_COMMAND_TIMEOUT_MS` is what stops those from hanging on a Redis that
    // is down; it is injected here so the assertion is a number rather than a ten-second wait.
    const dead = await unreachableRedis();
    const budget = new RedisRequestBudget({ redis: () => dead, prefix, commandTimeoutMs: 250 });

    await expect(budget.spend(key, DECLARATION, new AbortController().signal)).rejects.toThrow(
      BudgetBackendUnreachable,
    );
    // ⚠ `pause` too, and it is the one with no other way out: the runtime awaits it inside the
    // `throttled` arm, one line before the retry sleep.
    await expect(budget.pause(key, Date.now() + 60_000)).rejects.toThrow(BudgetBackendUnreachable);
  });
});
