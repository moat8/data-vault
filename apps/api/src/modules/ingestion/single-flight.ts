/**
 * **Single-flight, per key, inside one process**.
 *
 * One in-flight operation per key: every other caller awaits the same promise, and a failure is
 * shared by everyone waiting rather than retried N times.
 *
 * ## What it is for now, and what it is not
 *
 * It sits **in front of** credential renewal, so the callers in one process that meet a dead token
 * together share one renewal — and one pooled database connection — instead of queueing N of them.
 *
 * It does **not** serialise renewal across processes, and nothing is waiting to make it: the Redis
 * lease this header once promised (`SET key NX PX`, the holder refreshes, the others poll) is
 * **superseded**. A lease expires by the clock in the middle of a
 * token POST and fences nothing. Renewal is serialised by a Postgres advisory transaction lock per
 * Connection, with the stored credential re-read under it — `credential-renewal.ts` and
 * `CredentialStore.withRenewalLock`. This map is only the in-process half.
 */
export class SingleFlight<T> {
  readonly #inFlight = new Map<string, Promise<T>>();

  /**
   * Runs `operation` for `key`, or joins the run already happening.
   *
   * The `finally` removes the entry **after** settling, not before, so a second caller arriving
   * during the removal joins the next run rather than a promise nobody will settle.
   */
  async run(key: string, operation: () => Promise<T>): Promise<T> {
    const existing = this.#inFlight.get(key);
    if (existing) return existing;

    const started = operation().finally(() => {
      this.#inFlight.delete(key);
    });
    this.#inFlight.set(key, started);
    return started;
  }

  /** How many operations are in flight. For a test and for a health line; never for a decision. */
  get size(): number {
    return this.#inFlight.size;
  }
}
