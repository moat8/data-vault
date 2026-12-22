import { Logger } from "@nestjs/common";
import { PROVIDER_CONCURRENCY } from "./bounded-concurrency.js";
import {
  BudgetNotDeclared,
  BudgetWaitAborted,
  PROJECT_BUDGET_ACCOUNT,
  projectDeclarationOf,
  type BudgetKey,
  type BudgetIdentity,
  budgetSubjectOf,
  type RequestBudget,
  type RequestBudgetDeclaration,
  type RequestBudgetDeclarations,
  type RequestDestination,
  budgetForRequest,
  budgetKeyOf,
  destinationLabel,
  destinationOfUrl,
  maxInFlightOf,
} from "./request-budget.js";
import type { SqlText } from "./sql-text.js";
import {
  type CopyStream,
  HttpResponseError,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
  type SqlRow,
  type SqlTarget,
  type SqlTransport,
} from "./transport.js";

/**
 * **The budget is spent inside the client, because that is the only place it can be**.
 *
 * A decorator over a transport rather than a check the runtime performs before calling an Extractor:
 * an Extractor makes an unknown number of requests over an unknown number of pages, so "spend once
 * per read" would be a budget that measures reads and a quota that measures requests. Wrapping the
 * transport is what makes the two the same unit, and it is why the transport seam and the budget are
 * one design rather than two.
 *
 * It changes nothing else about a transport — same interface in, same interface out — so an
 * Extractor cannot tell whether it is talking to a budgeted transport, and therefore cannot be
 * written to avoid one.
 *
 * ## Which bucket, decided per request rather than per read
 *
 * The plugin declares one budget **per lane** — a host, or a host and a path prefix — and this is
 * where the choice between them is made: the destination is read off the request, its declaration
 * looked up by `budgetForRequest`, and the spend lands in that declaration's `quota` bucket. Per
 * request and not per read, because the Drive Source calls Drive and Sheets in one enumeration and
 * their ceilings differ by 5 400× — a per-read choice would have to pick one of them and be wrong
 * about the other — and because Slack meters `conversations.replies` and `conversations.history`
 * separately on one hostname, which is a distinction only the URL of the call in hand can make.
 *
 * **The URL names the lane and a call site names nothing.** A `budgetLane?: string` on `HttpRequest`
 * was refused: optional means *forgot* and *decided not to* are the same diff, it is a second fact
 * that can disagree with the URL, and it is the plugin deciding its own pacing.
 *
 * ## It is also where the read's cancellation reaches the wire
 *
 * This decorator already holds the read's `AbortSignal` — it is what stops a budget wait outliving
 * the read — and it is the only layer between an Extractor and `fetch` that holds it, because
 * `SourceRuntime` builds the inner `FetchHttpTransport` from a host list and an authorizer and
 * tells it nothing about lifetimes. So `send` puts the signal on the request and the adapter
 * composes it with its own timeout [`transport.ts`, `HttpRequest.signal`]. Until it did, aborting a
 * read bounded the *waiting* and never the *calling*.
 *
 * ⚠ **"A budget wait" is three waits, and the signal has to reach all three**. Since the bucket became shared, a spend is a *sleep between attempts*, a *round trip
 * to Redis* and — here — a *queue for a semaphore slot*. The sleep and the slot were cancellable
 * from the first line they were written; the round trip was not, and an ioredis client built for a
 * queue never rejects a command issued to a Redis that is down, so an abort arrived at nothing and
 * the read hung with the pulse saying *reading*. `RedisRequestBudget` now races the command
 * against this same signal and against a deadline, which is where that is fixed and why the
 * sentence above is true of the whole spend rather than only of its sleep.
 *
 * ## ⚠ Two counters, one key, and neither subsumes the other
 *
 * The budget bounds an **average**; the semaphore below bounds **simultaneity**; Gmail meters both,
 * and answers them with different status codes.
 *
 * - `RequestBudget.spend` waits until `costPerCall` units are available, debits them and returns. It
 *   tracks nothing that is *in flight*, so a full bucket lets `capacity / costPerCall` callers
 *   depart in the same instant — which is exactly the state a freshly refilled bucket creates. Over
 *   a minute the rate is honoured; over the first 200 ms of that minute it is not.
 * - Gmail's documented 429 family includes *"a per-user **concurrent** request limit (in addition to
 *   the per-user rate limit)"* whose number is **published nowhere**
 *  . A units-per-minute bucket cannot express that meter in
 *   principle — no value of `capacity` is a statement about how many calls are outstanding.
 *
 * So a counting semaphore sits here, on the **same `(quota, account)` key as the bucket**, acquired
 * *after* the spend (before it, for a lane that declares fewer slots — see `send`) and released in a
 * `finally` around the inner send. Two counters answering two questions, one key, one object —
 * which is the only arrangement in which neither can be forgotten and neither can be tuned without
 * meeting the other.
 *
 * **Here, and not in an Extractor**, for the reason the budget is here: an Extractor cannot tell it
 * is talking to a budgeted transport and therefore cannot be written to avoid one. `readObjects`
 * already bounds its batch with `mapWithBoundedConcurrency`, but that reaches one method; the
 * *enumeration* path was unbounded and safe only because Drive's extractor happens to be serial.
 * Every path passes through `send`, so a bound here reaches all of them **by construction** rather
 * than by every caller remembering — and the enumeration path stays serial regardless.
 *
 * **In-heap, deliberately — and what it bounds now is this process's memory and sockets, not
 * cluster-wide simultaneity**. The old justification —
 * that a `vault-refresh` job's id was the bare Vault id and BullMQ refused a duplicate, so at most
 * one enumeration of a Vault existed in the whole cluster — is retired: the unit is the Connection
 * now, and the stalled path had already broken the premise before that. Cluster-wide
 * pacing is, and always was, the shared Redis bucket's job; the two counters answer different
 * questions and only one of them needs to be shared.
 *
 * **Worst case against one account in one process is `PROVIDER_CONCURRENCY` = 4 outstanding
 * requests**. The counter is **module-level and keyed
 * `(quota, account)`**, so four preparation jobs reading one mailbox share one counter rather than
 * holding four; the 16 would be the bound if the semaphore were per session, which is precisely the
 * defect the map below exists to avoid (see `providerSlots`). Two processes reading one account
 * make it 8 in the cluster, and the rate is paced by the shared bucket in either case. A lane that
 * declares `maxInFlight: 1` makes those numbers one and two; its bound is per process for the same
 * reason, and the shared bucket still paces it across processes.
 *
 * Which the shared
 * bucket has since become, so the argument would now refuse the budget too. What survives is the
 * difference between a **round trip** and a **holding**: a budget command either lands or is
 * abandoned, and abandoning it under-spends a quota, which is safe and bounded by a deadline
 * [`redis-request-budget.ts`, `BUDGET_COMMAND_TIMEOUT_MS`]. A lease is state held *for the duration
 * of somebody else's call*, so it needs an expiry, a renewal for calls that outlive it and a reaper
 * for holders that die — three mechanisms whose own failure mode is every other process blocked on
 * a slot nobody holds. It buys a tighter bound on a number nobody publishes, and the number it
 * tightens is already bounded above by the coalescing.
 */
export class BudgetedHttpTransport implements HttpTransport {
  readonly #admit: (() => Promise<void>) | undefined;
  readonly #inner: HttpTransport;
  readonly #budget: RequestBudget;
  readonly #budgetIdentity: BudgetIdentity;
  readonly #declarations: RequestBudgetDeclarations;
  readonly #signal: AbortSignal;
  readonly #onProviderResponse: (() => void) | undefined;
  readonly #waitForBudget: boolean;
  readonly #budgetWaitMs: number | undefined;
  readonly #attributionUrl: string | undefined;

  constructor(options: {
    readonly admit?: () => Promise<void>;
    readonly inner: HttpTransport;
    readonly budget: RequestBudget;
    /**
     * Verified provider account/principal, or an explicit discovery session. Each lane resolves
     * its own subject for both spending and concurrency, never using the Vault as quota owner.
     */
    readonly budgetIdentity: BudgetIdentity;
    readonly declarations: RequestBudgetDeclarations;
    readonly signal: AbortSignal;
    /**
     * ⚠ **The listing phase's liveness, and it is here because it can be nowhere else**. A census that sorts across the whole Connection before
     * it yields hands the runtime's loop nothing for ~20 minutes, so the only evidence the read is
     * alive is the requests it is making — and this decorator is the one layer every one of them
     * passes through. Optional, because the two sessions opened outside a read publish nothing.
     *
     * It is a callback and not the reporter itself: this class knows a request completed, and
     * nothing about what a phase, a denominator or a Connection is.
     */
    readonly onProviderResponse?: () => void;
    /**
     * **`false`: never wait for a token** — a call the bucket cannot pay now fails with `BudgetEmpty`
     * instead. Only a receiving path's owner-gate pair asks it, because the provider is waiting for its
     * webhook's reply. Absent is `true`: every read waits.
     */
    readonly waitForBudget?: boolean;
    readonly budgetWaitMs?: number;
    /** Runtime-only content operations charge unsigned hops to their immutable API recipe. */
    readonly attributionUrl?: string;
  }) {
    this.#admit = options.admit;
    this.#inner = options.inner;
    this.#budget = options.budget;
    this.#budgetIdentity = options.budgetIdentity;
    this.#declarations = options.declarations;
    this.#signal = options.signal;
    this.#onProviderResponse = options.onProviderResponse;
    this.#waitForBudget = options.waitForBudget ?? true;
    this.#budgetWaitMs = options.budgetWaitMs;
    this.#attributionUrl = options.attributionUrl;
  }

  async send(request: HttpRequest, hooks?: import("./transport.js").HttpExchangeHooks): Promise<HttpResponse> {
    await this.#admit?.();
    const attributionUrl = this.#attributionUrl ?? request.url;
    const destination = destinationOfUrl(attributionUrl);
    const declaration = budgetForRequest(this.#declarations, attributionUrl);
    // Unreachable through a registered plugin — `SourceRegistry` refuses a budget map that does not
    // cover every host the `AuthKind` declares with a bare-host key, and the inner transport refuses
    // every host it does not. It is here because both of those checks are in other files: an
    // unbudgeted call must fail rather than be waved through, and a spend the runtime cannot place
    // is not a spend.
    if (!declaration) throw new BudgetNotDeclared(destinationLabel(destination), Object.keys(this.#declarations));
    const key: BudgetKey = { quota: declaration.quota, providerAccountId: budgetSubjectOf(declaration, this.#budgetIdentity) };
    const id = budgetKeyOf(key);
    // The slot count is the lane's `maxInFlight` — `PROVIDER_CONCURRENCY` unless it declares fewer. `SourceRegistry` refuses two lanes on one quota that disagree, so
    // every caller on this key asks for the same size.
    const size = maxInFlightOf(declaration);

    let slot: () => void;
    if (size < PROVIDER_CONCURRENCY) {
      // ⚠ **A lane with fewer slots than the body pass has callers takes its slot *first***. The body pass runs `PROVIDER_CONCURRENCY` callers, so a lane of one always has three in
      // line. Spent first, they would pay for tokens, wait behind a slow call and then land bunched:
      // a provider window could see more than `capacity + refillPerMinute` calls, which is the whole
      // of such a lane's arithmetic (Fathom's heavy lane, 9 of 10). Holding the slot while waiting
      // on the bucket costs such a lane nothing — it was declared to go that few at a time — and a
      // call then lands the moment its token is spent.
      slot = await acquireProviderSlot(id, size, this.#signal);
      try {
        await this.#spend(key, declaration);
      } catch (thrown) {
        slot();
        throw thrown;
      }
    } else {
      await this.#spend(key, declaration);
      // **After the spend, never before.** Holding a slot while waiting on the bucket would make the
      // semaphore a queue for the budget rather than a bound on requests in flight: at Gmail's paced
      // 2.5 calls a second, four callers asleep on `spend` would occupy every slot and the meter the
      // semaphore exists for would never be observed at all.
      slot = await acquireProviderSlot(id, size, this.#signal);
    }
    try {
      // ⚠ **Overwritten, not merged.** A request arriving here with a signal of its own would be a
      // plugin deciding how long the read it is inside may run, which is not the plugin's to decide —
      // see `HttpRequest.signal`. Nothing sets one today, and combining the two would be a branch that
      // has never executed dressed as generosity.
      await this.#admit?.();
      const response = await this.#inner.send({ ...request, signal: this.#signal }, hooks);
      this.#onProviderResponse?.();
      return response;
    } catch (thrown) {
      // **A refusal is a response.** `HttpResponseError` is what the provider *answered*, so it is
      // evidence the read is alive in exactly the way a `200` is; a socket that never answered is
      // not, and falls through this arm untouched. Counting a throttle as liveness is deliberate —
      // a throttled read is paced, not wedged, and the freshness window is sized to clear a paused
      // budget and the retry ladder's longest backoff for that reason.
      if (thrown instanceof HttpResponseError) {
        this.#onProviderResponse?.();
        if (thrown.response.status === 429) countLaneThrottle(declaration, destination);
      }
      throw thrown;
    } finally {
      // A `finally` and not a trailing call: a thrown request that kept its slot would retire the
      // bound one call at a time until a read that is already failing could make no calls at all.
      slot();
    }
  }

  /** The account's bucket, then the project's when the lane declares one — see `RequestBudgetDeclaration.project`. */
  async #spend(key: BudgetKey, declaration: RequestBudgetDeclaration): Promise<void> {
    const signal = this.#budgetWaitMs === undefined ? this.#signal : AbortSignal.any([this.#signal, AbortSignal.timeout(this.#budgetWaitMs)]);
    await this.#budget.spend(key, declaration, signal, { wait: this.#waitForBudget });
    const project = projectDeclarationOf(declaration);
    if (project === undefined) return;
    await this.#budget.spend({ quota: key.quota, providerAccountId: PROJECT_BUDGET_ACCOUNT }, project, signal, {
      wait: this.#waitForBudget,
    });
  }
}

const logger = new Logger("BudgetedTransport");

/**
 * **How many times each lane has been refused, in this process, since it started**.
 *
 * A lane's `refillPerMinute` is a *model* of a provider's meter, and four of Slack's eight lanes are
 * sized at a documented tier rather than at a measured rate — nobody has driven `users.list` or
 * `conversations.info` hard enough to learn theirs. A model that is too generous shows
 * up as throttles, and without a count per lane it shows up as *some* throttles somewhere on one
 * hostname, which is a mystery rather than a rate: the operator cannot tell the lane whose number is
 * wrong from the seven that are right.
 *
 * Keyed by the **quota**, because that is what a lane *is* — one declaration, one bucket, one
 * number to correct — and not by the account, because a rate is a fact about the provider and
 * merging two accounts' evidence about it is the useful direction.
 *
 * In-heap and per process, exactly like the semaphore below and for the same reason: this is
 * evidence for whoever is reading the log, not state anything decides on. The log line is the reader
 * for now.
 */
const laneThrottles = new Map<string, number>();

function countLaneThrottle(declaration: RequestBudgetDeclaration, destination: RequestDestination): void {
  const count = (laneThrottles.get(declaration.quota) ?? 0) + 1;
  laneThrottles.set(declaration.quota, count);
  logger.warn(
    `${destination.host} answered 429: lane ${declaration.quota} is declared at ` +
      `${declaration.refillPerMinute}/minute and has now been refused ${count} time(s) in this process`,
  );
}

/** A snapshot of the counts above — for a test, and for whatever reads them after the log line does. */
export function laneThrottleCounts(): ReadonlyMap<string, number> {
  return new Map(laneThrottles);
}

/** Test-only: the counts are module-level, so one test's throttles are otherwise the next one's. */
export function resetLaneThrottleCounts(): void {
  laneThrottles.clear();
}

/**
 * The same decorator over SQL, and it is not symmetry for its own sake: a `directConn` Source reads
 * somebody's production database, where the budget that matters is *their* connection count rather
 * than a vendor's quota. The runtime's policies are about policy, not protocol.
 *
 * It takes **one** declaration where the HTTP transport takes a map, because a `directConn` Source
 * reaches a database rather than a URL and has no host to key on: `SourceRegistry` requires exactly
 * one entry from such a plugin, and `SourceRuntime` hands it over.
 */
/**
 * **How many requests one `(quota, account)` may have outstanding in this process at once.**
 *
 * One counter per key, module-level rather than per transport, because every session builds its own
 * `BudgetedHttpTransport`: a per-instance semaphore would bound one session and let four sessions on
 * one account be four times the bound, which is the defect one level down from the one the shared
 * bucket fixes.
 *
 * An entry is deleted the moment it is idle, so the map holds one entry per account **currently
 * reading** rather than one per account ever read.
 *
 * ⚠⚠ **Splitting a host's budget into lanes raises this bound, and the repair is out of scope**. The counter is keyed `(quota, account)` and a lane *is* a quota, so
 * N lanes on one host permit **N × `PROVIDER_CONCURRENCY`** requests in flight against that host
 * where one quota permitted one times it: Slack's eight declarations make the bound 32 against
 * `slack.com` rather than 4. That is a real widening and it is stated rather than discovered.
 *
 * It is unreachable in practice — the body pass batches at `PROVIDER_CONCURRENCY` across both kinds
 * of object and the head-of-pass sweeps are sequential, so no more than one lane is ever busy at a
 * time — which is why this is a note and not a defect. **The correct repair is a bucket keyed on
 * `(quota, account)` and a semaphore keyed on `(host, account)`**: the two counters answer two
 * questions and only the rate one is per-method, so only the rate one should have followed the lane.
 * Making the two keys differ touches every caller of `budgetKeyOf` and every test that reads a
 * bucket id, which is more than a metering change should carry — **named as out of scope, not as
 * done**.
 *
 * **A key's slot count is its lane's `maxInFlight`**: a declaration
 * may lower it below `PROVIDER_CONCURRENCY` and never raise it, and `SourceRegistry` refuses two
 * lanes on one quota that disagree, so one key always has one size. Fathom's heavy endpoints — ten a
 * minute per token — are the lane it was built for, at one.
 *
 * ⚠⚠ **If the split above is ever built, a lane's `maxInFlight` must still bound that lane's own
 * calls.** A semaphore keyed `(host, account)` alone would size itself for the whole host and let a
 * lane declared at one run four; the lane's bound is a promise about *its* calls, made because the
 * provider meters that lane, and it has to survive the move — a second, per-quota counter beside the
 * per-host one is the obvious shape.
 */
interface ProviderSlots {
  held: number;
  readonly waiters: { grant(): void }[];
}

const providerSlots = new Map<string, ProviderSlots>();

/**
 * Waits for one of `size` slots on `id` and answers the release. The wait is cancellable by the
 * read's own signal for the same reason a budget wait is: an abandoned read must not hold a slot its
 * siblings need, and `BudgetWaitAborted` is the same failure — a read cancelled while waiting to be
 * paced.
 */
function acquireProviderSlot(id: string, size: number, signal: AbortSignal): Promise<() => void> {
  const existing = providerSlots.get(id);
  const slots: ProviderSlots = existing ?? { held: 0, waiters: [] };
  if (!existing) providerSlots.set(id, slots);

  if (slots.held < size) {
    slots.held += 1;
    return Promise.resolve(() => releaseProviderSlot(id));
  }

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new BudgetWaitAborted(id));
      return;
    }
    const onAbort = (): void => {
      const at = slots.waiters.indexOf(waiter);
      if (at >= 0) slots.waiters.splice(at, 1);
      pruneProviderSlots(id);
      reject(new BudgetWaitAborted(id));
    };
    const waiter = {
      grant: (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve(() => releaseProviderSlot(id));
      },
    };
    signal.addEventListener("abort", onAbort, { once: true });
    slots.waiters.push(waiter);
  });
}

/**
 * Hands the slot to the next waiter **without passing through zero**: decrementing and letting the
 * waiter race for it would let a fifth caller that has just finished `spend` overtake a queue that
 * has been waiting, which is how a bounded pool starves its own oldest work.
 */
function releaseProviderSlot(id: string): void {
  const slots = providerSlots.get(id);
  if (!slots) return;
  const next = slots.waiters.shift();
  if (next) {
    next.grant();
    return;
  }
  slots.held -= 1;
  pruneProviderSlots(id);
}

function pruneProviderSlots(id: string): void {
  const slots = providerSlots.get(id);
  if (slots && slots.held === 0 && slots.waiters.length === 0) providerSlots.delete(id);
}

export class BudgetedSqlTransport implements SqlTransport {
  readonly #admit: (() => Promise<void>) | undefined;
  readonly #inner: SqlTransport;
  readonly #budget: RequestBudget;
  readonly #key: BudgetKey;
  readonly #declaration: RequestBudgetDeclaration;
  readonly #signal: AbortSignal;

  constructor(options: {
    readonly admit?: () => Promise<void>;
    readonly inner: SqlTransport;
    readonly budget: RequestBudget;
    readonly key: BudgetKey;
    readonly declaration: RequestBudgetDeclaration;
    readonly signal: AbortSignal;
  }) {
    this.#admit = options.admit;
    this.#inner = options.inner;
    this.#budget = options.budget;
    this.#key = options.key;
    this.#declaration = options.declaration;
    this.#signal = options.signal;
  }

  /** One token per statement; the adapter's `BEGIN`/`SET LOCAL`/`COMMIT` and a reopen are not metered. */
  async query(statement: SqlText, options?: { readonly rowCeiling?: number }): Promise<readonly SqlRow[]> {
    await this.#admit?.();
    await this.#budget.spend(this.#key, this.#declaration, this.#signal);
    await this.#admit?.();
    return this.#inner.query(statement, options);
  }

  /** One token per COPY, spent when the stream is first read — nothing runs before that either. */
  copyOut(statement: SqlText): CopyStream {
    const inner = this.#inner.copyOut(statement);
    const spend = async (): Promise<void> => {
      await this.#admit?.();
      await this.#budget.spend(this.#key, this.#declaration, this.#signal);
      await this.#admit?.();
    };
    let spent: Promise<void> | undefined;
    return {
      get truncated() {
        return inner.truncated;
      },
      rowCount: () => inner.rowCount(),
      async *[Symbol.asyncIterator]() {
        spent ??= spend();
        await spent;
        yield* inner;
      },
    };
  }

  target(): SqlTarget {
    return this.#inner.target();
  }
}
