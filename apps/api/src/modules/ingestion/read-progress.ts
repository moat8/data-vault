import type { Redis } from "ioredis";

/**
 * **What the read now covering a Connection has got through — and nothing it cannot prove**.
 *
 * ## The gap
 *
 * The runtime already counts everything a person would want and none of it reaches one. A Connection
 * carries one boolean, `reading`, which is Vault-grained by construction — a refresh job's id is the
 * bare Vault id — so during a multi-hour first read every card in the Vault says the same thing, and
 * a card that is being read is indistinguishable from one waiting its turn behind it. **A long read
 * is not distinguishable from a stuck one**, which is the whole subject.
 *
 * ## One object, four numbers, and nothing durable
 *
 * A **phase**, a **count of what this read has got through**, a **denominator that is `null` unless
 * we counted one**, a **request counter**, and **when any of them last moved**. There is no
 * percentage, no ETA, no *"pass 3 of an estimated 9"*, and no estimate of any kind: the only
 * denominator that ever appears is a number the runtime counted one line above, in this process,
 * during this read.
 *
 * ⚠ **Zero Postgres changes, no migration, no column** — and that is a decision rather than a
 * convenience. A column on `connections` would be a new MVCC tuple per tick on the row `reconcile`
 * locks `for update`, ~10 000 over a first sync, on the one lock that must not be slowed. Worse, it
 * would be **durable**: the prototype's `status = 'syncing'` left nine Connections claiming to be
 * in flight for between 11 hours and 6 days, dropped them out of every refresh path, and lost 3 305
 * live artifacts to the retention sweep. A durable progress row
 * is that column wearing a different hat.
 *
 * ## The two gates, and why neither can produce a durable lie
 *
 * A number reaches a person only if **both** hold:
 *
 * 1. a refresh job exists for the Vault — the bit `reading` already is, read off the queue;
 * 2. the field's **own** `movedAt` is inside {@link freshnessWindowMs}.
 *
 * Either fails and the record is `null`. ⚠ **A heartbeat is refused**: a writer that refreshed the
 * field while nothing progressed would keep the key alive through exactly the failure gate 2 exists
 * to expose. Because a write happens only when something moved, **the field's presence is itself the
 * evidence of movement** — which is what makes the second gate mean anything.
 *
 * ## Vault-keyed, one field per Connection
 *
 * `RefreshService` reads a Vault's Connections **sequentially**, so at most one field is live at a
 * time; the Vault id is known to the dashboard *before* any row is read, so the whole map comes back
 * in one `HGETALL` inside the `Promise.all` the screen already runs — the same moment as `reading`,
 * from one round trip, and the two facts cannot disagree. Per-Connection keys would have turned a
 * parallel screen into a waterfall on a timer.
 *
 * The one-hour TTL is **garbage collection and never a correctness mechanism**: staleness is judged
 * from each field's own `movedAt`, which is per-field by construction and has seconds of resolution,
 * where a TTL on a Vault-keyed hash would let one ticking Connection keep another's stale field
 * alive.
 */

/** The two **product** words. The runtime's four internal phases collapse to these before they leave. */
export type ReadProgressPhase = "listing" | "fetching";

/**
 * One Connection's progress, as stored and as read back.
 *
 * `done` and `of` are `null` together for the whole of a listing pass whose plugin yields nothing
 * until it is finished — see {@link ReadProgressReporter.request}. `skipped` is stored and is
 * **not on the wire**.
 */
export interface ReadProgressRecord {
  readonly phase: ReadProgressPhase;
  /** Source **objects** this read has got through, never files. `null` until something has counted one. */
  readonly done: number | null;
  /** The corpus this read *counted*, when it counted one. Never an estimate, never a total across reads. */
  readonly of: number | null;
  /** Provider responses this read's transport has completed. The listing phase's only liveness. */
  readonly requests: number;
  /** `journal.skipped.length`. Stored for the operator log; deliberately absent from the wire. */
  readonly skipped: number;
  /** Epoch milliseconds: when any of the numbers above last moved. Never a heartbeat. */
  readonly movedAt: number;
}

/**
 * **The store.** Three operations, all of them about one Vault's hash — and none of them decides
 * *whether* to write, which is {@link ReadProgressReporter}'s.
 */
export interface ReadProgressStore {
  /** Overwrites one Connection's field and resets the key's TTL. */
  publish(vaultId: string, connectionId: string, record: ReadProgressRecord): Promise<void>;
  /** Removes one Connection's field. Called from the `finally` around the runtime's attempt loop. */
  clear(vaultId: string, connectionId: string): Promise<void>;
  /** Every Connection of one Vault with a live field, in one round trip. */
  read(vaultId: string): Promise<ReadonlyMap<string, ReadProgressRecord>>;
  /** What the boot line says, so an operator reads the shape rather than deducing it. */
  describe(): string;
}

/** The DI token, so the Redis implementation is a binding change rather than an import change. */
export const READ_PROGRESS = Symbol.for("moat8:ReadProgress");

/**
 * **How recent a field's own `movedAt` has to be for the number to reach a person.**
 *
 * The floor is derived rather than chosen: the two legitimate silences inside a *healthy* read are a
 * paused request budget (up to a minute — `DEFAULT_THROTTLE_PAUSE_MS`) and the retry ladder's
 * backoff (`DEFAULT_MAX_DELAY_MS = 30 000`), and 90 seconds clears both. The `2 ×` keeps the window
 * above the dashboard's own poll interval, so a fresh number is never discarded between two polls.
 *
 * A silence longer than this drops the card back to `reading` alone — *we have nothing current to
 * say* — which is honest, and self-heals the moment the count moves again.
 */
export const READ_PROGRESS_FRESHNESS_FLOOR_MS = 90_000;

export function freshnessWindowMs(pulseIntervalSeconds: number): number {
  return Math.max(READ_PROGRESS_FRESHNESS_FLOOR_MS, 2 * pulseIntervalSeconds * 1_000);
}

/** What a card carries: the stored record minus `skipped`, with the instant as an ISO string. */
export interface ReadProgressForCard {
  readonly phase: ReadProgressPhase;
  readonly done: number | null;
  readonly of: number | null;
  readonly requests: number;
  readonly movedAt: string;
}

/**
 * **Gate 2, and the shaping that goes with it** — the field's own moved-at has to be inside the
 * window, or there is nothing current to say and the answer is `null`.
 *
 * It is a function here rather than a method on the dashboard's service because it is the half of
 * the contract that has to be *the same* wherever a record is read, and because a gate that is only
 * reachable through a class with a database behind it is a gate nobody writes a test for.
 *
 * ⚠ **`skipped` is dropped here and nowhere else.** It rides in the stored record for the operator
 * log and is deliberately absent from the wire: the card's vocabulary is a short closed list and
 * growing it needs its own ruling. This is the one place the two shapes meet, so it is the one place
 * that can be checked.
 */
export function progressForCard(
  record: ReadProgressRecord | undefined,
  now: Date,
  pulseIntervalSeconds: number,
): ReadProgressForCard | null {
  if (!record) return null;
  if (now.getTime() - record.movedAt > freshnessWindowMs(pulseIntervalSeconds)) return null;
  return {
    phase: record.phase,
    done: record.done,
    of: record.of,
    requests: record.requests,
    movedAt: new Date(record.movedAt).toISOString(),
  };
}

/** One hour. Garbage collection only — see the header. */
const KEY_TTL_SECONDS = 3_600;

/**
 * ⚠ **In-process only, and it announces what that costs**. `api` and `worker` are
 * separate processes, so with this binding the dashboard sees **no progress at all** unless the two
 * happen to be one process — which is a laptop with no `REDIS_URL` and nothing else, since
 * `platform/config` requires one outside development. That is the same honest degradation
 * `InMemoryRequestBudget` already announces at boot, and it is why `describe()` says it rather than
 * a comment nobody reads.
 */
export class InMemoryReadProgress implements ReadProgressStore {
  readonly #vaults = new Map<string, Map<string, ReadProgressRecord>>();

  async publish(vaultId: string, connectionId: string, record: ReadProgressRecord): Promise<void> {
    const fields = this.#vaults.get(vaultId) ?? new Map<string, ReadProgressRecord>();
    this.#vaults.set(vaultId, fields);
    fields.set(connectionId, record);
  }

  async clear(vaultId: string, connectionId: string): Promise<void> {
    const fields = this.#vaults.get(vaultId);
    if (!fields) return;
    fields.delete(connectionId);
    // An empty Vault holds nothing, so the map is one entry per Vault *currently reading* rather
    // than one per Vault ever read — the same rule the provider semaphore's map keeps.
    if (fields.size === 0) this.#vaults.delete(vaultId);
  }

  async read(vaultId: string): Promise<ReadonlyMap<string, ReadProgressRecord>> {
    return new Map(this.#vaults.get(vaultId) ?? []);
  }

  describe(): string {
    return (
      "InMemoryReadProgress — this process's heap only. The dashboard sees a read's progress only if " +
      "the api and the worker are one process, which they are not in any deployment. Set REDIS_URL"
    );
  }
}

/** The shared one: a hash per Vault, a field per Connection, JSON in the field. */
export class RedisReadProgress implements ReadProgressStore {
  readonly #redis: () => Redis;
  readonly #prefix: string;

  constructor(options: {
    /**
     * The connection, **asked for on first write and not at construction** — `QueueModule` opens
     * lazily so that a boot answers `GET /health` and touches no infrastructure, and a store that
     * connected in a DI factory would be the layer that broke it.
     */
    readonly redis: () => Redis;
    /** Namespaces this deploy's keys, exactly as `QUEUE_PREFIX` namespaces its queues. */
    readonly prefix: string;
  }) {
    this.#redis = options.redis;
    this.#prefix = options.prefix;
  }

  async publish(vaultId: string, connectionId: string, record: ReadProgressRecord): Promise<void> {
    const key = this.#key(vaultId);
    // Pipelined rather than a script: the two commands need no atomicity between them — a field
    // written without its TTL reset is a field that expires an hour after the *last* reset, which is
    // garbage collection running slightly early on a key nothing reads any more.
    await this.#redis().multi().hset(key, connectionId, JSON.stringify(record)).expire(key, KEY_TTL_SECONDS).exec();
  }

  async clear(vaultId: string, connectionId: string): Promise<void> {
    await this.#redis().hdel(this.#key(vaultId), connectionId);
  }

  async read(vaultId: string): Promise<ReadonlyMap<string, ReadProgressRecord>> {
    const fields = await this.#redis().hgetall(this.#key(vaultId));
    const records = new Map<string, ReadProgressRecord>();
    for (const [connectionId, raw] of Object.entries(fields)) {
      const record = parseRecord(raw);
      // A field we cannot parse is dropped rather than failing the screen: it can only have been
      // written by a build with a different shape, and one unreadable line must not cost the page.
      if (record) records.set(connectionId, record);
    }
    return records;
  }

  describe(): string {
    return `RedisReadProgress (shared across processes), keys "${this.#prefix}<vault>" with one field per connection`;
  }

  #key(vaultId: string): string {
    return `${this.#prefix}${vaultId}`;
  }
}

function parseRecord(raw: string): ReadProgressRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<ReadProgressRecord>;
    if (parsed.phase !== "listing" && parsed.phase !== "fetching") return undefined;
    if (typeof parsed.movedAt !== "number") return undefined;
    return {
      phase: parsed.phase,
      done: typeof parsed.done === "number" ? parsed.done : null,
      of: typeof parsed.of === "number" ? parsed.of : null,
      requests: typeof parsed.requests === "number" ? parsed.requests : 0,
      skipped: typeof parsed.skipped === "number" ? parsed.skipped : 0,
      movedAt: parsed.movedAt,
    };
  } catch {
    return undefined;
  }
}

/**
 * **At least this long between two writes**, in the reporter and never at a call site, so the tick
 * points stay one line each. A ten-minute body pass therefore costs ≤ 300 writes
 * against the thousands of provider calls it is already making, and a fast in-memory corpus costs
 * the same as a slow one.
 */
const WRITE_THROTTLE_MS = 2_000;

/**
 * **A write may not outlive its own usefulness.** The write is fire-and-forget, and at most one is
 * in flight per Connection — so a command issued to an unreachable Redis would hold the in-flight
 * flag for as long as ioredis's offline queue holds the command, which is *forever*
 * [`redis-request-budget.ts`, the header]. The deadline is what turns that into a dropped write
 * instead of a Connection that publishes nothing for the rest of the read.
 */
const WRITE_DEADLINE_MS = 2_000;

/**
 * **The one thing the runtime holds, and the only thing that decides whether to write.**
 *
 * Four rules, each answering a scar:
 *
 * 1. **Never awaited on the read's critical path.** `RedisRequestBudget`'s header prices the
 *    alternative exactly — ioredis's offline queue plus `maxRetriesPerRequest: null` wedged a read
 *    through SIGTERM, the grace period, the SIGKILL and the retry, *"a Vault whose pulse says
 *    reading, forever"*. A budget spend must be waited for; a progress write must not. Every failure
 *    is swallowed, and **a read must complete with Redis entirely gone**.
 * 2. **At most one write in flight per Connection.** A tick arriving while one is outstanding is
 *    **dropped, not queued** — a queue of pending promises against an unreachable Redis is the same
 *    unbounded wait in a different shape.
 * 3. **Throttled to ≥ 2 s.** ⚠ **Two writes bypass the throttle**: a change of phase and a change of
 *    the denominator. Both change what the card *says*, and swallowing them for two seconds would
 *    show a determinate number under a listing sentence.
 * 4. **Lazy: nothing is published until the first tick.** This is what makes a declined read honest
 *    — a census whose quiescence token has not moved does one call and zero writes, and a progress
 *    line over that would be a claim of work where there was none. It is also what stops a
 *    Connection *waiting its turn* from flashing `listing / 0`. A declined read, an empty walk and a
 *    Connection waiting its turn all publish the same thing: **nothing**.
 */
export class ReadProgressReporter {
  readonly #store: ReadProgressStore;
  readonly #vaultId: string;
  readonly #connectionId: string;
  readonly #skipped: () => number;
  readonly #now: () => number;

  /** Remembered when a phase is entered and published on the first tick — rule 4. */
  #phase: ReadProgressPhase | undefined;
  #done: number | null = null;
  #of: number | null = null;
  #requests = 0;
  #lastWriteAt = 0;
  #writing = false;
  /**
   * ⚠ **A phase or denominator change that arrived while a write was outstanding, re-issued once
   * when that write finishes.**
   *
   * Rule 2 drops a tick that arrives during a write, and rule 3's two exemptions cannot be dropped
   * the same way: the record is *current state* rather than a delta, so a dropped `fetching` write
   * leaves the card saying `listing` with a determinate number underneath it until the next ordinary
   * tick two seconds later — the exact shape §6's exemption exists to prevent, and on a Connection
   * whose body pass is one object it never arrives at all.
   *
   * This is **not** the queue rule 2 refuses. A queue of pending promises against an unreachable
   * Redis grows without bound; this is one boolean, and what it re-issues is whatever the state is
   * at that moment rather than what it was when the change happened. At most one extra write
   * follows any write, and the deadline on the write in flight bounds how long it waits.
   */
  #urgentPending = false;
  /** True once anything has been published, so `clear` can skip the round trip when nothing exists. */
  #published = false;

  constructor(options: {
    readonly store: ReadProgressStore;
    readonly vaultId: string;
    readonly connectionId: string;
    /** `() => journal.skipped.length`, read at write time so the reporter owns no second copy of it. */
    readonly skipped: () => number;
    readonly now?: () => number;
  }) {
    this.#store = options.store;
    this.#vaultId = options.vaultId;
    this.#connectionId = options.connectionId;
    this.#skipped = options.skipped;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Enumerate, census and diff are all **listing** — remembered, never published. Nothing is known
   * yet that a card could say, and publishing here is what would make a Connection waiting its turn
   * flash `listing / 0`.
   */
  enterListing(): void {
    if (this.#phase === "listing") return;
    this.#phase = "listing";
    // A retry re-enters listing from zero, and so does the count. That is survivable exactly here:
    // while listing, `of` is null and the client's indicator is indeterminate, so a bare count that
    // restarts reads as *starting over*, which is what happened.
    this.#done = null;
    this.#of = null;
  }

  /**
   * The body pass begins, and it is the one moment a denominator exists: `of` is what the census
   * walked and `done` is what the version diff says is already held. **Bypasses the throttle** — it
   * changes both the phase and the denominator, and either alone is a change of what the card says.
   */
  enterFetching(input: { readonly of: number; readonly done: number }): void {
    this.#phase = "fetching";
    this.#of = input.of;
    this.#done = input.done;
    this.#write(true);
  }

  /** One more Source object got through. Lazy, throttled, and the unit is never a file. */
  tick(done: number): void {
    if (this.#phase === undefined) return;
    this.#done = done;
    this.#write(false);
  }

  /**
   * ⚠ **The listing phase's liveness, and it comes from the transport rather than from the plugin**.
   *
   * This is required, not decoration. A census that sorts across the whole Connection before it
   * yields anything hands the runtime's `for await` **nothing** for the length of the walk — ~20
   * minutes on a large Slack workspace — so `done` never moves, the lazy publish never fires, and the
   * card claims the Connection is waiting its turn, which is false. Every provider response the
   * transport completes bumps this counter and the moved-at instant, so the card can say *"listing —
   * N requests so far"* while `done` and `of` stay absent, **because until the walk ends nobody
   * honestly knows the denominator**.
   *
   * It keeps *no plugin participates* intact — the transport is runtime code every Source already
   * goes through — and it fixes the same silence for any future Source whose listing is slow.
   */
  request(): void {
    this.#requests += 1;
    if (this.#phase === undefined) return;
    this.#write(false);
  }

  /**
   * **One exit for every way out**, called from the `finally` around the runtime's attempt loop and
   * not from the completed and failed arms separately — including the ways that throw past both.
   * Awaited by nobody, like every other write here.
   */
  clear(): void {
    if (!this.#published) return;
    this.#published = false;
    void this.#store.clear(this.#vaultId, this.#connectionId).catch(() => undefined);
  }

  /** What was last published, for the read's own log line. `undefined` while nothing has been. */
  snapshot(): ReadProgressRecord | undefined {
    if (this.#phase === undefined) return undefined;
    return {
      phase: this.#phase,
      done: this.#done,
      of: this.#of,
      requests: this.#requests,
      skipped: this.#skipped(),
      movedAt: this.#now(),
    };
  }

  #write(urgent: boolean): void {
    const now = this.#now();
    const phase = this.#phase;
    if (phase === undefined) return;
    if (this.#writing) {
      if (urgent) this.#urgentPending = true;
      return;
    }
    if (!urgent && now - this.#lastWriteAt < WRITE_THROTTLE_MS) return;

    this.#lastWriteAt = now;
    this.#writing = true;
    this.#published = true;
    const record: ReadProgressRecord = {
      phase,
      done: this.#done,
      of: this.#of,
      requests: this.#requests,
      skipped: this.#skipped(),
      movedAt: now,
    };
    // `void` and a swallowed rejection: this is rule 1, and it is the line that makes *a read must
    // complete with Redis entirely gone* true rather than hoped for.
    void withDeadline(this.#store.publish(this.#vaultId, this.#connectionId, record))
      .catch(() => undefined)
      .finally(() => {
        this.#writing = false;
        if (!this.#urgentPending) return;
        this.#urgentPending = false;
        this.#write(true);
      });
  }
}

/** Settles either way within the deadline, so the in-flight flag is never held by a command nobody will answer. */
function withDeadline(work: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, WRITE_DEADLINE_MS);
    // `unref` so a pending write cannot hold the process open at shutdown — the read is over and the
    // number was never worth a second of anybody's grace period.
    timer.unref?.();
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
