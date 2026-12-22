import { Injectable } from "@nestjs/common";
import { ApiError } from "../../platform/http/api-error.js";

/**
 * **The two limits on asking for a sign-in link**.
 *
 * `POST /api/auth/email/request` is unauthenticated, writes nothing, and will happily send mail to
 * an address a stranger typed. That makes it two different problems at once, and they get two
 * different answers:
 *
 * - **Per IP, 10 a minute → `429 rate_limited`.** This is the ordinary abuse bound, and refusing out
 *   loud is correct: the caller is the one being limited and there is nothing to conceal from them.
 * - **Per address, 5 a minute → `200`, and no message leaves.** Refusing out loud here would answer
 *   *"has anybody been asking about this address?"*, which is a question about somebody else's
 *   mailbox. So the response is the same `200 {sent: true}` every other call gets, and the only
 *   observable difference is in a mailbox we are deliberately not filling.
 *
 * "Per IP" is the caller's address: `main.api.ts` trusts the private hops in front of the process. A deployment whose router is not one of them — or whose router
 * drops `X-Forwarded-For` — turns this back into one deploy-wide counter, and a `429` on the sign-in
 * screen with nobody having done anything is what that looks like.
 *
 * Both counters live **in this process's memory and a restart empties them**, exactly as
 * [`registration-rate-limit.ts`](./registration-rate-limit.ts) states for its own — two API
 * processes count separately, so the effective ceiling is `instances × limit`. Acceptable for
 * controls whose job is to make bulk mailing expensive rather than impossible, and moving them to
 * Redis is a change to this file alone.
 *
 * **They are not in `platform/http/rate-limit.operations.ts`**, and that file explains the shape:
 * these limit a *branch* — one of them does not even refuse — where the interceptor's list limits a
 * *route*. Its entry for this route says `"none"` and points here, the same way `complete-sign-in`
 * points at the registration limit.
 */

/** One minute, fixed window. Both limits are per minute [D3]. */
const WINDOW_MS = 60 * 1000;

/** [D3] Per calling address. The loud one. */
export const MAX_REQUESTS_PER_IP_PER_MINUTE = 10;

/**
 * [D3] Per email address, and lower than the IP ceiling on purpose: one person clicking *send me a
 * link* repeatedly is the case this protects, and five is already more mail than that produces.
 */
export const MAX_REQUESTS_PER_ADDRESS_PER_MINUTE = 5;

/** Above this many tracked keys, expired windows are swept — a bound on an in-memory map. */
const SWEEP_THRESHOLD = 10_000;

interface Window {
  startedAtMs: number;
  count: number;
}

@Injectable()
export class EmailSignInRateLimit {
  readonly #byIp = new Map<string, Window>();
  readonly #byAddress = new Map<string, Window>();

  /**
   * Counts one request from `ip`, throwing `429` when the window is full.
   *
   * `null` — no client address at all — counts under one shared key rather than being waved through,
   * following `RegistrationRateLimit`. Nothing branches on the address for authorization; it is only
   * a counter key.
   */
  consumeIp(ip: string | null): void {
    const remainingMs = consume(this.#byIp, ip ?? "unknown-ip", MAX_REQUESTS_PER_IP_PER_MINUTE);
    if (remainingMs === undefined) return;
    throw new ApiError(429, "rate_limited", "Too many sign-in links have been requested. Try again shortly.", {
      // The same declared key and the same unit both other limiters use
      // [`packages/contract`'s `rateLimitedDetailsSchema`].
      retry_after_seconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    });
  }

  /**
   * Counts one request for `email`, answering **whether a message may be sent**.
   *
   * Returns `false` rather than throwing, and the caller answers `200` anyway [D3]. That is the
   * whole point: the difference between "we sent it" and "we did not" must not be visible from
   * outside, or this endpoint becomes the existence oracle the flow is shaped to avoid.
   */
  mayMail(email: string): boolean {
    return consume(this.#byAddress, email, MAX_REQUESTS_PER_ADDRESS_PER_MINUTE) === undefined;
  }

  /** Drops every counter. What a restart does anyway — exposed so a test can isolate its cases. */
  clear(): void {
    this.#byIp.clear();
    this.#byAddress.clear();
  }
}

/** `undefined` when the request fits in the window; otherwise the milliseconds left in it. */
function consume(windows: Map<string, Window>, key: string, limit: number): number | undefined {
  const now = Date.now();
  if (windows.size > SWEEP_THRESHOLD) sweep(windows, now);

  const window = windows.get(key);
  if (!window || now - window.startedAtMs >= WINDOW_MS) {
    windows.set(key, { startedAtMs: now, count: 1 });
    return undefined;
  }
  if (window.count >= limit) return WINDOW_MS - (now - window.startedAtMs);

  window.count += 1;
  return undefined;
}

function sweep(windows: Map<string, Window>, now: number): void {
  for (const [key, window] of windows) {
    if (now - window.startedAtMs >= WINDOW_MS) windows.delete(key);
  }
}
