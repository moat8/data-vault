/**
 * **Retry, honouring `Retry-After` when the classifier extracted one**  — *a real
 * interface with a narrow implementation*.
 *
 * The interface is what matters and is built whole: the runtime asks "should attempt *n* be
 * retried, and after how long?", and the answer is one place rather than a `for` loop written into
 * every read path. The numbers behind it are a guess — exponential from 250 ms, five attempts,
 * full jitter — and they are the guess a live provider corrects. What a live provider will actually
 * change: whether `retryAfterMs` may exceed the whole read's budget (Google can answer with minutes),
 * whether attempts should be counted per read or per Connection per hour, and whether a `throttled`
 * should count against the attempt budget at all.
 *
 * **Jitter is not decoration.** Without it, a pulse that fans out over a Vault's Connections retries
 * them in lockstep, which is how one provider hiccup becomes a self-inflicted thundering herd — the
 * shape of the vendor's Gmail 429 storm.
 */

export interface RetryDecision {
  readonly retry: boolean;
  readonly delayMs: number;
}

export interface RetryPolicy {
  /**
   * @param attempt 1 for the first failure, 2 for the second, and so on.
   * @param retryAfterMs What the classifier read off the provider's answer, if anything.
   */
  next(attempt: number, retryAfterMs: number | undefined): RetryDecision;
}

export const RETRY_POLICY = Symbol.for("moat8:RetryPolicy");

export interface ExponentialBackoffOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Injected so a test asserts on a distribution rather than on luck. */
  readonly random?: () => number;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 30_000;

export class ExponentialBackoffRetryPolicy implements RetryPolicy {
  readonly #maxAttempts: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #random: () => number;

  constructor(options: ExponentialBackoffOptions = {}) {
    this.#maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.#baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.#maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.#random = options.random ?? Math.random;
  }

  next(attempt: number, retryAfterMs: number | undefined): RetryDecision {
    if (attempt >= this.#maxAttempts) return { retry: false, delayMs: 0 };
    // The provider's own number wins outright when it gave one — jittering a `Retry-After` is
    // arguing with the only party that knows.
    if (retryAfterMs !== undefined && retryAfterMs >= 0) {
      return { retry: true, delayMs: Math.min(retryAfterMs, this.#maxDelayMs) };
    }
    const ceiling = Math.min(this.#maxDelayMs, this.#baseDelayMs * 2 ** (attempt - 1));
    return { retry: true, delayMs: Math.floor(ceiling * this.#random()) };
  }
}
