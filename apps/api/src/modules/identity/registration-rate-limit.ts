import { Injectable } from "@nestjs/common";
import { ApiError } from "../../platform/http/api-error.js";

/**
 * **The account-creation limit**.
 *
 * Registration is open by decision, and an open door carries an obligation: with no password there
 * is no login attempt left to throttle, so the unauthenticated path that *writes rows* is the live
 * half of §1.1.1. This limiter is keyed per IP and sits on the account-creating branch only — a
 * returning user's sign-in is not throttled at all, because it creates nothing.
 *
 * **It is not the prototype's 600/h general limiter** (`server/security.js:36-61`). A general request limiter
 * answers a different question and, at 600/h, answers it too late to matter here.
 *
 * ## Where the counter lives, and what a restart does to it
 *
 * **In this process's memory, and a restart empties it.** That is stated rather than hidden: a
 * deploy resets every window, and two API processes count separately, so the effective ceiling is
 * `instances × MAX_ACCOUNTS_PER_IP_PER_WINDOW` per window. That is acceptable for a control whose
 * job is to make bulk account creation expensive rather than to make it impossible — and moving the
 * counter to Postgres or Redis is a change to this file alone. It is written here because the day
 * someone asks "why did the limit reset", the answer should be in the code they are reading.
 */

/** One hour, fixed window (not sliding — a sliding window is a second data structure for no gain here). */
export const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;

/**
 * A low fixed ceiling, per IP, per hour. Ten rather than three because one office behind one NAT
 * signing up on its first day is a real thing; ten rather than the prototype's 600 because this is
 * an authentication control and not a politeness measure.
 */
export const MAX_ACCOUNTS_PER_IP_PER_WINDOW = 10;

/** Above this many tracked keys, expired windows are swept — a bound on an in-memory map. */
const SWEEP_THRESHOLD = 1_000;

interface Window {
  startedAtMs: number;
  count: number;
}

@Injectable()
export class RegistrationRateLimit {
  readonly #windows = new Map<string, Window>();

  /**
   * Counts one account creation for `ip` and throws when the window is full.
   *
   * Called **before** the insert and counted even if the insert then fails: an attempt that reaches
   * the writing branch is what the limit is about, and a limiter that only counted successes could
   * be spun forever by attempts that fail for some other reason.
   *
   * `null` — no client address at all — counts under one shared key rather than being waved
   * through. Nothing here branches on the address for authorization; it is only a counter key.
   */
  consume(ip: string | null): void {
    const key = ip ?? "unknown-ip";
    const now = Date.now();
    if (this.#windows.size > SWEEP_THRESHOLD) this.#sweep(now);

    const window = this.#windows.get(key);
    if (!window || now - window.startedAtMs >= REGISTRATION_WINDOW_MS) {
      this.#windows.set(key, { startedAtMs: now, count: 1 });
      return;
    }

    if (window.count >= MAX_ACCOUNTS_PER_IP_PER_WINDOW) {
      // **Not confusable with a sign-in failure**, and that is a requirement rather than a nicety:
      // sign-in failures are `401 unauthorized` / "The sign-in could not be verified" and mean
      // "try again or try another account"; this means "the account was not created, wait".
      //
      // The union had no such member, and adding one is a wire change that "wants a reader
      // first". The reader exists now — enrollment's own limit sends it, and `client-core`'s
      // `enroll` turns it into a sentence that does *not* tell somebody their credential is bad. A caller that learns what `rate_limited` means learns it
      // once. Nothing branches on it here — this refusal lands in a browser navigation — but a
      // second spelling for one fact is how a vocabulary rots.
      throw new ApiError(
        429,
        "rate_limited",
        "Too many accounts have been created from this network recently. Try again later.",
        {
          // The remainder of this IP's window, in the same declared key and the same unit the other
          // limiter uses [`packages/contract`'s `rateLimitedDetailsSchema`].
          retry_after_seconds: Math.max(
            1,
            Math.ceil((REGISTRATION_WINDOW_MS - (now - window.startedAtMs)) / 1000),
          ),
        },
      );
    }

    window.count += 1;
  }

  /**
   * Drops every counter. What a process restart does anyway — exposed so an integration test that
   * signs a dozen people in from `127.0.0.1` can isolate its cases without a production knob for
   * the ceiling, which would be a knob someone eventually sets to a million.
   */
  clear(): void {
    this.#windows.clear();
  }

  #sweep(now: number): void {
    for (const [key, window] of this.#windows) {
      if (now - window.startedAtMs >= REGISTRATION_WINDOW_MS) this.#windows.delete(key);
    }
  }
}
