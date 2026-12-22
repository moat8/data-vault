import { ContractViolation, isApiFailure, isNetworkFailure } from "../api/api-failure.js";
import { copy } from "../copy.js";

/**
 * **What a person is told when a request fails, decided in one pure function**.
 *
 * Two fields come out of it and there is no third: **one sentence, and at most one action**. An error state carries zero or one thing to do, and *retry* is
 * offered only where retrying differs from repeating.
 *
 * **What never comes out of it**: the HTTP status, the `error` string, any id, raw
 * `details`, `message`, a stack trace. `message` is not even reachable — `ApiFailure` has no such
 * field, by design, so the server's sentence stops at the development console and this
 * function maps the closed union to copy this product wrote.
 *
 * **Two cases never arrive here.** `401` is the session layer's (drop the cache, go to `/sign-in`)
 * and `step_up_required` is the step-up flow's (warn, redirect, resume). Both are handled before a
 * caller reaches for this, and a build that routes them into it has a bug. They are
 * still given sentences in `copy.ts`, as a floor rather than as a plan.
 */
export interface FailurePresentation {
  readonly sentence: string;
  /**
   * Whether to offer *Try again*. **`5xx` and offline only, never `4xx`**. repeating a
   * call the server has already refused is theatre. Where this is `false` the sentence says what to
   * do instead, or says nothing and lets the person leave the screen. There is no *contact support*:
   * there is no channel, and a dead end dressed as a door is worse than a dead end.
   */
  readonly canRetry: boolean;
}

export function presentFailure(error: unknown): FailurePresentation {
  // The request never reached a server that could answer. The one case where the person genuinely
  // holds the fix, and the one where retrying is most likely to differ from repeating.
  if (isNetworkFailure(error)) return { sentence: copy.failure.offline, canRetry: true };

  if (error instanceof ContractViolation) {
    // A `2xx` whose body its own contract schema rejects. Both halves ship from one commit, so in
    // practice this is a deploy mid-flight and the next request may reach a different build —
    // which is why *this* retry is offered even though `query-client.ts` refuses to retry it
    // automatically. Three immediate attempts against the same build cannot differ; a person
    // pressing a button ten seconds later can.
    return { sentence: copy.failure.mismatch, canRetry: true };
  }

  if (isApiFailure(error)) {
    // Retry by **status class**, not by code. And a per-code
    // retry table would be the same line drawn again in a place it can drift from.
    const canRetry = error.status >= 500;
    return { sentence: copy.failure.sentence(error.error), canRetry };
  }

  // Not a failure this app's wire edge produced: a bug in a component, a thrown string, an
  // `undefined` somewhere. Say the small true thing and offer nothing,
  // because retrying a programming error repeats it exactly.
  return { sentence: copy.failure.unknownClient, canRetry: false };
}
