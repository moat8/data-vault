import { Inject, Injectable, Logger } from "@nestjs/common";
import type { CallHandler, ExecutionContext, NestInterceptor } from "@nestjs/common";
import type { Observable } from "rxjs";
import { catchError, throwError } from "rxjs";
import { ConfigService } from "../config/config.service.js";
import { ApiError } from "./api-error.js";
import { RATE_LIMITER, type RateLimitVerdict, type RateLimitWindow, type RateLimiter } from "./rate-limit.js";
import { type RateLimitPolicyId, rateLimitFor } from "./rate-limit.operations.js";
import { pathnameOf } from "./route-pattern.js";
import { safeErrorForLog } from "./safe-error.js";

/**
 * **The rate limit, applied**. `rate-limit.operations.ts` is the list of
 * what is limited; `rate-limit.ts` is the counter; this is the one place a request meets both.
 *
 * ## Why an interceptor and not a guard
 *
 * Every other cross-cutting refusal in this server is a guard, and this one is not, for a reason
 * that is the whole design rather than a detail: **one of the two buckets is spent by failures, and
 * a guard cannot see an outcome.** Splitting the decision (before the handler) from the accounting
 * (after it) across a guard and an interceptor would put half of one control in a class that has no
 * idea the other half exists. An interceptor holds both ends of the same request.
 *
 * ## The two buckets, and why the deploy-wide one counts only failures
 *
 * - **Deploy-wide, failures only.** This is the control a secret under 64 bits needs, and it is the
 *   one that cannot be evaded: it has no key an attacker chooses. It counts refused attempts and
 *   not attempts, so an enrollment that succeeds costs nothing — which matters because the bucket
 *   is a gate, and a gate fed by *all* traffic would be shut by ordinary use on a busy afternoon
 *   rather than by an attack.
 * - **Per caller, every attempt, and off unless configured.** Keyed by the caller's address, which
 *   `main.api.ts` resolves through the private hops in front of it. `REDEEM_PER_CALLER_PER_MINUTE` turns it on.
 *
 * ## The cost this control has, stated rather than discovered
 *
 * ⚠ **A spent deploy-wide bucket refuses everybody, including a correct code.** That is not an
 * oversight, it is what rate limiting *is*: the decision has to be made before the attempt is
 * evaluated, or it has bounded nothing. The mitigation is the ceiling — 600 refused redemptions in
 * one minute is an attack and not an afternoon — and the blast radius, which is at most the
 * remainder of one window and a client that retries.
 *
 * ⚠ **The ceiling is approximate under concurrency.** A failure is recorded after the handler
 * answers, so attempts already in flight when the bucket fills are not counted against it. The
 * overshoot is bounded by how many requests this deployment runs at once.
 */

/** One minute, and one place. Both windows are minute windows; the criterion is written per hour. */
const WINDOW_MS = 60_000;

/** What the interceptor treats as *a guess that was refused*. See the class doc. */
const REFUSED_STATUS = 401;

interface HttpRequest {
  readonly method: string;
  readonly url: string;
  readonly ip?: string;
  readonly socket?: { readonly remoteAddress?: string };
}

interface HeaderWritableResponse {
  setHeader(name: string, value: string): unknown;
}

@Injectable()
export class RateLimitInterceptor implements NestInterceptor {
  readonly #config: ConfigService;
  readonly #limiter: RateLimiter;
  readonly #logger = new Logger(RateLimitInterceptor.name);

  constructor(config: ConfigService, @Inject(RATE_LIMITER) limiter: RateLimiter) {
    this.#config = config;
    this.#limiter = limiter;
  }

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== "http") return next.handle();

    const request = context.switchToHttp().getRequest<HttpRequest>();
    const policy = rateLimitFor(request.method, pathnameOf(request.url));
    if (policy === undefined || policy === "none") return next.handle();

    const response = context.switchToHttp().getResponse<HeaderWritableResponse>();
    const failures = this.#failureWindow(policy);
    const perCaller = this.#perCallerWindow(policy);

    // The deploy-wide bucket first, and by `check` rather than `take`: it is spent below, by the
    // outcome, and debiting it here would charge every caller for every other caller's mistakes.
    await this.#decide(response, this.#limiter.check(`${policy}:failures`, failures));

    if (perCaller) {
      await this.#decide(response, this.#limiter.take(`${policy}:caller:${callerOf(request)}`, perCaller));
    }

    return next.handle().pipe(
      catchError((error: unknown) => {
        if (statusOf(error) === REFUSED_STATUS) {
          // Deliberately not awaited and deliberately never able to fail the request: the answer to
          // this caller is already decided, and a Redis that has just gone away must not turn a
          // `401` into a `500`. A failure that goes uncounted is one guess this window's ceiling
          // did not see, which is the safe direction to be wrong in.
          void this.#limiter
            .take(`${policy}:failures`, failures)
            .catch((cause: unknown) => this.#logger.warn({ operation: "record_rate_limit_refusal", policy, ...safeErrorForLog(cause) }));
        }
        return throwError(() => error);
      }),
    );
  }

  /**
   * One verdict, turned into the two answers it can have — and they are different answers on
   * purpose. `429` says *you have made too many attempts*; a limiter that could not reach Redis has
   * not established that and says `503` instead, which is also the status a client already treats as
   * transient [`client-core/src/backend/http.ts`].
   */
  async #decide(response: HeaderWritableResponse, verdict: Promise<RateLimitVerdict>): Promise<void> {
    let answer: RateLimitVerdict;
    try {
      answer = await verdict;
    } catch (cause) {
      // Fail closed. On an unauthenticated endpoint whose whole protection is a bound on guesses,
      // an outage that removed the bound would be the one moment worth attacking; enrollment is a
      // rare, human-initiated act that survives being asked again.
      response.setHeader("retry-after", "5");
      throw new ApiError(503, "request_failed", "The service cannot accept this right now. Try again shortly.", {
        retry_after_seconds: 5,
      }, { cause });
    }
    if (answer.allowed) return;

    const seconds = Math.max(1, Math.ceil(answer.retryAfterMs / 1000));
    response.setHeader("retry-after", String(seconds));
    throw new ApiError(429, "rate_limited", "Too many attempts. Try again shortly.", {
      // `snake_case` by hand, as `client-version.guard.ts` writes its own: an `ApiError` envelope is
      // passed through by `WireExceptionFilter` untouched and the outbound wire-case interceptor
      // does not run on the exception path.
      retry_after_seconds: seconds,
    });
  }

  #failureWindow(policy: RateLimitPolicyId): RateLimitWindow {
    switch (policy) {
      case "device-redeem":
        return { limit: this.#config.config.redeemRateLimit.failuresPerMinute, windowMs: WINDOW_MS };
    }
  }

  #perCallerWindow(policy: RateLimitPolicyId): RateLimitWindow | undefined {
    switch (policy) {
      case "device-redeem": {
        const limit = this.#config.config.redeemRateLimit.perCallerPerMinute;
        return limit === undefined ? undefined : { limit, windowMs: WINDOW_MS };
      }
    }
  }
}

/**
 * The caller's address. `req.ip` resolves `X-Forwarded-For` through the private hops only
 * [`main.api.ts`]; the raw header is **not** read here, because a caller writes it, and keying on it
 * would hand every attacker as many buckets as they cared to invent.
 */
function callerOf(request: HttpRequest): string {
  return request.ip ?? request.socket?.remoteAddress ?? "unknown";
}

function statusOf(error: unknown): number | undefined {
  const candidate = error as { getStatus?: () => number } | null;
  return typeof candidate?.getStatus === "function" ? candidate.getStatus() : undefined;
}
