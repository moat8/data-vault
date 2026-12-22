import { describe, expect, it } from "vitest";
import { BudgetedHttpTransport } from "../src/modules/ingestion/budgeted-transport.js";
import { selectReadProgress } from "../src/modules/ingestion/ingestion.module.js";
import {
  InMemoryReadProgress,
  READ_PROGRESS_FRESHNESS_FLOOR_MS,
  type ReadProgressRecord,
  ReadProgressReporter,
  type ReadProgressStore,
  freshnessWindowMs,
  progressForCard,
} from "../src/modules/ingestion/read-progress.js";
import { toHttpResponse } from "../src/modules/ingestion/transport.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import type { QueueService } from "../src/platform/queue/queue.module.js";

/**
 * **The progress contract's own machinery**.
 *
 * The runtime's six tick points are tested through the runtime in `source-runtime.test.ts`, where
 * they belong — the claim is that *no plugin participates*, so the tests hang off the runtime. What
 * is here is the part with no runtime in it: when the reporter writes and when it refuses to, what
 * the transport contributes during a listing pass, and the gate that decides whether a stored record
 * reaches a person at all.
 */

/**
 * Lets every microtask the write chain schedules run. The write is fire-and-forget and races its own
 * deadline, so *"has the store been called"* is several ticks away from the call that caused it —
 * which is the point of the design and therefore the shape of its test.
 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const VAULT = "018f5b3c-0000-7000-8000-000000000001";
const CONNECTION = "018f5b3c-0000-7000-8000-000000000002";

/** A store that records rather than stores, plus a clock the test drives. */
function recording(): {
  readonly store: ReadProgressStore;
  readonly published: ReadProgressRecord[];
  readonly cleared: number;
  release(): void;
  hold(): void;
} {
  const published: ReadProgressRecord[] = [];
  const state = { cleared: 0, held: undefined as (() => void) | undefined, holding: false };
  return {
    published,
    get cleared() {
      return state.cleared;
    },
    hold: () => {
      state.holding = true;
    },
    release: () => {
      state.holding = false;
      state.held?.();
      state.held = undefined;
    },
    store: {
      publish: async (_vaultId, _connectionId, record) => {
        published.push(record);
        if (!state.holding) return;
        await new Promise<void>((resolve) => {
          state.held = resolve;
        });
      },
      clear: async () => {
        state.cleared += 1;
      },
      read: async () => new Map(),
      describe: () => "recording",
    },
  };
}

function reporterOn(store: ReadProgressStore, now: () => number, skipped = () => 0): ReadProgressReporter {
  return new ReadProgressReporter({ store, vaultId: VAULT, connectionId: CONNECTION, skipped, now });
}

describe("when the reporter writes, and when it refuses to", () => {
  it("publishes nothing until the first tick, so a Connection waiting its turn says nothing", async () => {
    // Rule 4. This is what makes a declined read, an empty walk and a Connection waiting its turn
    // all publish the same thing — and it is why none of them needs a special case anywhere.
    const sink = recording();
    const reporter = reporterOn(sink.store, () => 1_000_000);

    reporter.enterListing();
    await flush();

    expect(sink.published).toEqual([]);
  });

  it("throttles ordinary ticks to one write every two seconds", async () => {
    // Rule 3, in the reporter and never at a call site — a ten-minute body pass therefore costs at
    // most 300 writes against the thousands of provider calls it is already making.
    let now = 1_000_000;
    const sink = recording();
    const reporter = reporterOn(sink.store, () => now);

    reporter.enterListing();
    reporter.tick(1);
    await flush();
    for (let i = 2; i <= 50; i += 1) {
      now += 10;
      reporter.tick(i);
      await flush();
    }

    expect(sink.published.length).toBe(1);

    now += 2_000;
    reporter.tick(51);
    await flush();
    expect(sink.published.length).toBe(2);
    expect(sink.published.at(-1)?.done).toBe(51);
  });

  it("⚠ lets a change of phase and a change of the denominator through the throttle", async () => {
    // Both change what the card *says*, and swallowing them for two seconds would show a
    // determinate number under a listing sentence.
    const now = 1_000_000;
    const sink = recording();
    const reporter = reporterOn(sink.store, () => now);

    reporter.enterListing();
    reporter.tick(7);
    await flush();
    // Not two seconds later, and not a tick: the body pass has begun.
    reporter.enterFetching({ of: 900, done: 400 });
    await flush();

    expect(sink.published.map((record) => record.phase)).toEqual(["listing", "fetching"]);
    expect(sink.published.at(-1)).toMatchObject({ of: 900, done: 400 });
  });

  it("drops a tick that arrives while a write is outstanding rather than queueing it", async () => {
    // Rule 2. A queue of pending promises against an unreachable Redis is the same unbounded wait
    // in a different shape.
    let now = 1_000_000;
    const sink = recording();
    const reporter = reporterOn(sink.store, () => now);

    sink.hold();
    reporter.enterListing();
    reporter.tick(1);
    await flush();
    expect(sink.published.length).toBe(1);

    // Well past the throttle, and still nothing: the first write has not come back.
    for (let i = 2; i <= 5; i += 1) {
      now += 5_000;
      reporter.tick(i);
      await flush();
    }
    expect(sink.published.length).toBe(1);

    sink.release();
    await flush();
    await flush();
    now += 5_000;
    reporter.tick(6);
    await flush();
    // The dropped ticks are gone rather than replayed: what lands is the state *now*, not a backlog.
    expect(sink.published.length).toBe(2);
    expect(sink.published.at(-1)?.done).toBe(6);
  });

  it("re-issues a phase change that arrived while a write was outstanding, once", async () => {
    // ⚠ The one exception to the drop rule, and it is not the queue rule 2 refuses: the record is
    // current state rather than a delta, so a dropped `fetching` write would leave the card saying
    // `listing` with a determinate number under it — and on a Connection whose body pass is one
    // object, until the read ended.
    const now = 1_000_000;
    const sink = recording();
    const reporter = reporterOn(sink.store, () => now);

    sink.hold();
    reporter.enterListing();
    reporter.tick(1);
    await flush();
    reporter.enterFetching({ of: 10, done: 4 });
    await flush();
    expect(sink.published.length).toBe(1);

    sink.release();
    await flush();
    await flush();
    await flush();

    expect(sink.published.at(-1)).toMatchObject({ phase: "fetching", of: 10, done: 4 });
  });

  it("clears nothing when it published nothing, and clears once when it did", async () => {
    const sink = recording();
    const silent = reporterOn(sink.store, () => 1_000_000);

    silent.enterListing();
    silent.clear();
    await flush();
    expect(sink.cleared).toBe(0);

    const spoke = reporterOn(sink.store, () => 1_000_000);
    spoke.enterListing();
    spoke.tick(1);
    await flush();
    spoke.clear();
    await flush();
    expect(sink.cleared).toBe(1);
  });

  it("carries the skipped count, which the wire never sees", async () => {
    const sink = recording();
    const reporter = reporterOn(sink.store, () => 1_000_000, () => 3);

    reporter.enterListing();
    reporter.tick(1);
    await flush();

    expect(sink.published[0]?.skipped).toBe(3);
  });
});

describe("⚠ liveness during a listing pass comes from the transport [contradiction C5]", () => {
  it("counts every provider response and moves the record while the plugin yields nothing", async () => {
    // A census that sorts across the whole Connection before it yields anything hands the runtime's
    // loop nothing for ~20 minutes. Without this, `done` never moves, the lazy publish never fires,
    // and the card claims the Connection is waiting its turn — which is false. `done` and `of` stay
    // absent because until the walk ends nobody honestly knows the denominator.
    let now = 1_000_000;
    const sink = recording();
    const reporter = reporterOn(sink.store, () => now);
    reporter.enterListing();

    const transport = new BudgetedHttpTransport({
      inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
      budget: { spend: async () => undefined, pause: () => undefined },
      budgetIdentity: { kind: "identified", providerAccount: "me@example.com", credentialOwner: null },
      declarations: { "chat.test": { quota: "chat", capacity: 5, refillPerMinute: 20, costPerCall: 1 } },
      signal: new AbortController().signal,
      onProviderResponse: () => reporter.request(),
    });

    for (let i = 0; i < 3; i += 1) {
      await transport.send({ method: "GET", url: "https://chat.test/api/conversations.list" });
      now += 3_000;
    }
    await flush();

    expect(sink.published.length).toBeGreaterThan(1);
    const last = sink.published.at(-1);
    expect(last?.phase).toBe("listing");
    expect(last?.requests).toBeGreaterThan(1);
    // ⚠ Absent, not zero: a denominator nobody has must not be invented, and a count of objects the
    // plugin has not yielded is not a count of anything.
    expect(last?.done).toBeNull();
    expect(last?.of).toBeNull();
  });

  it("publishes nothing at all when no phase has been entered — a session outside a read", async () => {
    // `browse` and the session whose job is to discover a provider account go through the same
    // transport and must publish nothing. They pass no callback at all; this is the belt beside it.
    const sink = recording();
    const reporter = reporterOn(sink.store, () => 1_000_000);

    reporter.request();
    reporter.request();
    await flush();

    expect(sink.published).toEqual([]);
  });
});

describe("the two gates, and neither can produce a durable lie", () => {
  const record = (movedAt: number): ReadProgressRecord => ({
    phase: "fetching",
    done: 101_080,
    of: 104_220,
    requests: 4_012,
    skipped: 2,
    movedAt,
  });

  it("hands over a record whose own moved-at is recent", () => {
    const now = new Date(2_000_000_000_000);
    expect(progressForCard(record(now.getTime() - 10_000), now, 30)).toMatchObject({
      phase: "fetching",
      done: 101_080,
      of: 104_220,
      requests: 4_012,
    });
  });

  it("answers null for a record whose count has stopped moving", () => {
    // A wedged read, a very long throttle, or a field belonging to a Connection that already
    // finished — all three look the same from here, and all three are *nothing current to say*.
    const now = new Date(2_000_000_000_000);
    expect(progressForCard(record(now.getTime() - 10 * 60_000), now, 30)).toBeNull();
  });

  it("answers null for a Connection with no field at all", () => {
    expect(progressForCard(undefined, new Date(), 30)).toBeNull();
  });

  it("drops the skipped count on the way to the card", () => {
    const now = new Date(2_000_000_000_000);
    expect(progressForCard(record(now.getTime()), now, 30)).not.toHaveProperty("skipped");
  });

  it("floors the window at ninety seconds and widens it with the pulse interval", () => {
    // The floor is derived: a paused budget (up to a minute) and the retry ladder's 30-second
    // backoff are the two legitimate silences inside a healthy read, and 90 s clears both. The 2×
    // keeps the window above the dashboard's own poll interval, so a fresh number is never
    // discarded between two polls.
    expect(freshnessWindowMs(30)).toBe(READ_PROGRESS_FRESHNESS_FLOOR_MS);
    expect(freshnessWindowMs(60)).toBe(120_000);
    expect(freshnessWindowMs(300)).toBe(600_000);
  });
});

describe("which store the module binds", () => {
  const queueStub = (configured: boolean): QueueService =>
    ({
      isConfigured: configured,
      get client() {
        throw new Error("the store must not open a connection at construction");
      },
    }) as unknown as QueueService;
  const configStub = { config: { queuePrefix: "moat8:test" } } as unknown as ConfigService;

  it("takes the shared store whenever a queue is configured, and never connects to choose", () => {
    const store = selectReadProgress(configStub, queueStub(true));
    expect(store.describe()).toContain("shared across processes");
    expect(store.describe()).toContain("moat8:test:read-progress:");
  });

  it("falls back to the heap and announces what that costs", () => {
    // The in-heap one must say it, because `api` and `worker` are separate processes: with it the
    // dashboard sees no progress at all, which is the same honest degradation the in-heap budget
    // already announces.
    const store = selectReadProgress(configStub, queueStub(false));
    expect(store).toBeInstanceOf(InMemoryReadProgress);
    expect(store.describe()).toMatch(/heap only/);
    expect(store.describe()).toMatch(/REDIS_URL/);
  });
});
