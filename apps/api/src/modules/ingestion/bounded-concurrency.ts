/**
 * **Bounded concurrency with per-item error isolation**  — *a real interface with a
 * narrow implementation*.
 *
 * Two properties, and the second is the one that matters:
 *
 * - **Bounded.** A Connection with 1 800 objects must not open 1 800 sockets. The bound is a number
 *   the caller supplies, because the right number is a fact about a provider.
 * - **Per-item error isolation.** One item failing does not abandon the batch; it is *recorded* and
 *   the rest continue. This is what makes `itemGone` and `forbidden` skipping outcomes rather than
 *   read-ending ones — an item the user cannot see must not cost them the other 1 799.
 *
 * `Promise.allSettled` gives the isolation and not the bound; a `p-limit` dependency would give both
 * and cost a dependency for eleven lines. This is those eleven lines.
 *
 * **Narrow**: the bound is per call, not global. Two reads running at once each get their own, so
 * this bounds one batch's sockets and nothing wider.
 *
 * ⚠ **What used to stand here — *"the real limit on a provider is the request budget rather than
 * this"* — is true of an average and false of simultaneity, and providers meter both**. `RequestBudget.spend` is a token
 * bucket: it waits until `costPerCall` units are available, debits them and returns, and it tracks
 * nothing that is *in flight*. So a full bucket lets `capacity / costPerCall` callers depart in the
 * same instant, and N concurrent reads on one account are N times this bound with no rate exceeded
 * at all. Gmail is the provider that makes the difference visible: it answers a per-minute quota
 * overrun with a `403` and *concurrent-request* pressure with a separate `429`, and a bucket sized
 * for the first has nothing to say about the second — which is how the prototype reached ~40
 * threads/s against a documented 2.5, in bursts, without ever being over on the average.
 *
 * **The division is still correct and the fix is not here.** A concurrency cap on `map` is about
 * one batch; a *provider* simultaneity bound has to sit where every path already passes, which is
 * `BudgetedHttpTransport.send` — a semaphore keyed the same `(quota, account)` as the bucket,
 * acquired after `spend`, released around the inner send. **That is now built**, so the enumeration
 * path is covered by construction rather than by every caller remembering, and the number below is
 * the one both of them use. What `limit` bounds here is still one batch, and the honest claim about
 * this function is no larger than that.
 */

/**
 * **How many requests one provider account may have in flight at once**. One constant, two readers: the semaphore in `BudgetedHttpTransport.send`, and the limit
 * `SourceRuntime` gives `mapWithBoundedConcurrency` for addressed reads and a census's body pass.
 *
 * It was `ADDRESSED_READ_CONCURRENCY` in `source-runtime.ts` and it has not moved a digit; the
 * rename is the whole change, because two constants at 4 would have been two places to raise one
 * number. Why 4:
 *
 * - Gmail publishes no concurrency number, so the only honest posture is conservative.
 * - At Gmail's paced 2.5 calls a second and a ~300 ms round trip, four in flight permits ~13 calls a
 *   second — five times more than the bucket will ever release. **For Gmail the semaphore never
 *   binds**: it exists to bound the burst window and the socket count, which is the correct division
 *   of labour between it and the budget rather than a redundancy.
 * - For Drive it is a 4× *increase* on a serial enumeration, not a regression, and it is the bound
 *   `readObjects` has run at since it was written.
 * - The negative evidence is the prototype: three nested pools of 30 at ~80 requests a second
 *  . Four is three orders of magnitude from the shape that
 *   produced the incident.
 *
 * It stays a runtime constant rather than a fourteenth plugin slot or a field on
 * `RequestBudgetDeclaration`: the number is a policy about how we read, not a fact a provider
 * publishes, and a plugin that could raise it would be a plugin that can unpace itself.
 *
 * ⚠ **A lane may *lower* it, and only lower it**: a declaration's
 * optional `maxInFlight` (`1..PROVIDER_CONCURRENCY`) sizes the semaphore for that lane's quota. The
 * objection above is about raising; a lane meant to go one at a time cannot unpace anything. The
 * body pass still runs this many workers — the lane's calls simply queue at its semaphore.
 */
export const PROVIDER_CONCURRENCY = 4;

export interface SettledItem<T, R> {
  readonly item: T;
  readonly value: R | undefined;
  readonly error: unknown;
}

/**
 * Runs `work` over `items` with at most `limit` in flight, in input order, and never rejects.
 *
 * Order is preserved in the *result*, not in execution: `results[i]` describes `items[i]` whichever
 * finished first, so a caller can zip the two without bookkeeping.
 *
 * **A sliding window, not batches**: a worker takes the next item the moment its last one is done,
 * so one slow item holds one slot and not the other three. `stop`, when given, is asked before a
 * worker takes each item; once it answers `true` nothing new starts, what is in flight finishes, and
 * the result holds only the items taken — the first `n`, since items are taken in order.
 */
export async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
  stop?: () => boolean,
): Promise<SettledItem<T, R>[]> {
  if (limit < 1) throw new RangeError(`bounded concurrency needs a limit of at least 1 (got ${limit})`);

  const results: SettledItem<T, R>[] = new Array(items.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (next >= items.length || stop?.()) return;
      const index = next++;
      // `noUncheckedIndexedAccess` widens the read to `T | undefined`; the bound above is what
      // makes it a `T`, and an `undefined` *element* is a legitimate value rather than an absence.
      const item = items[index] as T;
      try {
        results[index] = { item, value: await work(item, index), error: undefined };
      } catch (error) {
        results[index] = { item, value: undefined, error };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results.slice(0, next);
}
