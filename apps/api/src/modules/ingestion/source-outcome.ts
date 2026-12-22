/**
 * **The outcome vocabulary — complete, and closed**.
 *
 * The runtime does not classify errors: it defines this set, the plugin **recognises**, the runtime
 * **reacts**. That division is the whole reason a closed vocabulary is worth its weight — a plugin
 * knows that Calendar's `410 fullSyncRequired` means an expired sync token and its `410 deleted`
 * means a deleted item; the runtime knows what to *do* about either, and neither has to learn the
 * other's job.
 *
 * It is built **whole** while the policy behind it is narrow, and that asymmetry is deliberate: this vocabulary is what every future Extractor is written *against*, and changing it
 * later rewrites every integration. The retry backoff and the budget numbers are guesses that a live
 * provider corrects; the set of things that can happen is not.
 *
 * ## `CursorInvalid` is why this list exists
 *
 * It is exactly what the ingestion vendor we are leaving got wrong **twice**: its Gmail connector
 * never catches the `404` an expired `startHistoryId` returns, so the sync fails where Google's
 * documentation mandates a full resync; and its Calendar connector has no cursor at all. With the
 * outcome in the vocabulary, **re-invoking the Extractor is not the Extractor's job** and therefore
 * cannot be forgotten. Without it, every Extractor author has to remember. They did not.
 *
 * ⚠⚠ **There is no live exemplar. `cursorInvalid` is provider-reachable and plugin-unreachable
 * across the whole built catalogue**. This
 * header named Calendar as the exemplar for four days and the Calendar plugin that shipped stores
 * **no cursor at all**. a
 * full pass and an incremental pass cost the same five requests. so it sends no `syncToken` and
 * there is no position a provider can refuse. Beside it, Gmail **never calls `history.list`** (its
 * stored `historyId` is a quiescence token compared for equality against `users.getProfile`, never
 * replayed as a `startHistoryId`), Drive lost its change feed and its cursor with `changes.list`,
 * and the Fixture declares `alwaysFull`. Four Sources, no cursor sent, no `cursorInvalid` possible.
 *
 * **The two halves are both true and neither may be deleted.** Calendar *can* emit it — `410` with
 * `reason: "fullSyncRequired"` and `410 deleted` exist verbatim with dedicated reason strings, both
 * captured off the live wire on 2026-08-11, which makes
 * Calendar the only provider in this build whose cursor failure names itself — and this build cannot
 * reach the one because it never sends the other. So the outcome, its runtime reaction and the
 * branch-on-`reason` rule are all kept and all correct, and the day any Source stores a real
 * position the mechanism is already written and tested rather than re-derived. What is refused is
 * pointing at a plugin as *the* emitter when no plugin emits it: **dead vocabulary read as
 * documentation is exactly what a closed set must not teach** — a plugin author who copies a
 * `history.list` branch out of this header writes a branch that can never fire, and a branch that
 * never fires looks identical to one that works. The arm is exercised where it is honest to exercise
 * it: `test/integration/incremental-reads.test.ts`'s own `CursorRejected`, which its comment already
 * calls the only live instance of the shape in the repository.
 *
 * ⚠ **Telegram now emits it, from our own store**. Its
 * stored cursor is a transaction id, and one ahead of the store's horizon — which in a healthy cluster
 * only a logical restore into a new cluster produces — is `StoreCursorAhead` → `cursorInvalid`
 * (`sources/telegram/errors.ts`). The reaction is the runtime's, unchanged, and
 * `test/integration/telegram-read-passes.test.ts` holds it end to end. The paragraphs above stay true of
 * the provider-reached half.
 *
 * ## The nine, and the runtime's reaction to each
 *
 * | Outcome | The runtime's reaction |
 * |---|---|
 * | `retry` | Retry with backoff, honouring `retryAfterMs` when the classifier extracted one |
 * | `throttled` | Pause the **whole provider bucket**, not just this call |
 * | `credentialStale` | Renew via the AuthKind and retry; every occurrence re-reads the stored credential, and only a token this read just minted being refused → `needsReconnect`  |
 * | `needsReconnect` | Move the Connection, abort the read |
 * | `cursorInvalid` | **Discard the cursor and re-invoke the Extractor in full mode** |
 * | `itemGone` | Skip the item, continue; feeds deletions into the Manifest — also a named loss of access  |
 * | `forbidden` | Could not read this item, and not a loss of access — skip and record |
 * | `unretrievable` | **Keep the object, drop the body** — listed in the Manifest, undeliverable |
 * | `fatal` | Abort, surface |
 *
 * **The set was a guess until it met reality**, and reality answered on the first
 * live Drive. Eight outcomes were drawn from Google, Atlassian, Notion and PostgreSQL; the ninth
 * arrived as a `403 exportSizeLimitExceeded` on one Google Doc, which under the eight had nowhere
 * to land but `forbidden` — and `forbidden` downgrades a full read's coverage, so one permanently
 * oversized document suspended deletion for its whole Connection, forever. Adding
 * one was additive, exactly as §6 said it would be.
 *
 * ## ⚠ `unretrievable` is the one outcome the runtime cannot honour on its own
 *
 * The other eight are reactions to a *read*: retry it, pause it, renew it, abandon it. This one is
 * a statement about **one object** — *it exists, we enumerated it, and the provider will not hand
 * over its content* — and the honest reaction is to keep the object and drop the body, so the
 * Manifest still lists a file the person can see and reconciliation does not mistake it for a
 * deletion. That reaction needs the object's identity, its kind and its path, and **only the
 * Extractor knows those**. So the plugin's part is twofold: its classifier *names* the outcome
 * (`exportSizeLimitExceeded` means this, and knowing that is Drive's job alone), and its Extractor,
 * on seeing the name, yields the object it was fetching **without a body** rather than failing it.
 *
 * A classifier that answers `unretrievable` about something the Extractor did not list — a
 * whole-enumeration failure, or an addressed fetch — has said an object is undeliverable without
 * saying which one. The runtime then falls back to `forbidden`'s reaction: skip, record, and refuse
 * the deletion permit. **An object it cannot name is an object it cannot keep**, and treating an
 * unnamed one as harmless is exactly how the vendor we are leaving turned an oversized document
 * into a deletion — its full-sync cleanup called everything the run did not mention an orphan.
 */

import type { UnretrievableReasonWire } from "@moat8/contract";

export const SOURCE_OUTCOME_KINDS = [
  "retry",
  "throttled",
  "credentialStale",
  "needsReconnect",
  "cursorInvalid",
  "itemGone",
  "forbidden",
  "unretrievable",
  "fatal",
] as const;

export type SourceOutcomeKind = (typeof SOURCE_OUTCOME_KINDS)[number];

/**
 * One classified provider failure.
 *
 * `reason` is not decoration: it is what the log line and the `EnumerationResult.reason` carry, and
 * a classifier that returns `fatal` with no reason has told an operator that something went wrong
 * and nothing else. `retryAfterMs` is present on the two outcomes that can carry one, and absent
 * from the six that cannot, so "we ignored `Retry-After`" is not expressible.
 */
export type SourceOutcome =
  | { readonly kind: "retry"; readonly reason: string; readonly retryAfterMs?: number }
  | { readonly kind: "throttled"; readonly reason: string; readonly retryAfterMs?: number }
  | { readonly kind: "credentialStale"; readonly reason: string }
  | { readonly kind: "needsReconnect"; readonly reason: string }
  | { readonly kind: "cursorInvalid"; readonly reason: string }
  | { readonly kind: "itemGone"; readonly reason: string }
  | { readonly kind: "forbidden"; readonly reason: string }
  /**
   * `code` is the one field any outcome carries that a **Device** eventually sees, and it is why it
   * is on the outcome rather than derived later: the classifier is the only thing that knows
   * whether a refusal was about size or about permission, and a `string` reason cannot be
   * pattern-matched back into a verdict without re-implementing the classifier in a second place.
   */
  | { readonly kind: "unretrievable"; readonly reason: string; readonly code: UnretrievableReasonWire }
  | { readonly kind: "fatal"; readonly reason: string };

/**
 * **The classifier inlet** — the plugin slot that maps a provider's wire errors inward.
 *
 * It takes `unknown` because that is what a `catch` binds, and because the thing thrown may be an
 * `HttpResponseError` from our own transport, a `pg` error with a SQLSTATE, or whatever a provider
 * SDK invented. It returns an outcome and never throws: a classifier that cannot recognise
 * something returns `fatal`, which is the honest answer and the one the runtime can act on.
 *
 * Classifiers keep **all** the provider knowledge. Calendar maps `410` + `reason: fullSyncRequired`
 * to `cursorInvalid` and `410` + `deleted` to `itemGone` — branching on `reason`, **never on
 * status**, because Google returns `403 rateLimitExceeded` and `429` interchangeably; PostgreSQL
 * maps SQLSTATE `28P01` to `credentialStale`, `57P01` to `retry`, `42P01` to `itemGone`. Gmail was
 * the example here and is not one: it never calls `history.list`, so it can never answer
 * `cursorInvalid` — see the section above.
 */
export type ErrorClassifier = (error: unknown) => SourceOutcome;

/** Thrown by the runtime when a read ends on an outcome that aborts. Carries the outcome verbatim. */
export class SourceReadAborted extends Error {
  readonly outcome: SourceOutcome;

  constructor(outcome: SourceOutcome) {
    super(`source read aborted (${outcome.kind}): ${outcome.reason}`);
    this.name = "SourceReadAborted";
    this.outcome = outcome;
  }
}

/**
 * The outcomes that skip an item and let the read continue, as data rather than as a `switch` in
 * two places.
 *
 * `unretrievable` is here for the case the header calls the fallback: one that reached the runtime
 * as a *throw* rather than as a listed object. It costs its own item and no more — but see
 * `PERMISSIVE_SKIPS` for what it costs the read's deletion permit, which is the same as `forbidden`
 * and for a sharper reason.
 */
export const SKIPPING_OUTCOMES: readonly SourceOutcomeKind[] = ["itemGone", "forbidden", "unretrievable"];

export function isSkipping(outcome: SourceOutcome): boolean {
  return SKIPPING_OUTCOMES.includes(outcome.kind);
}

/**
 * **The only skip that does *not* cost a read its deletion permit**.
 *
 * Stated as the exception rather than as a list of the rule, because the rule is the safe direction
 * and a list of it is a list somebody has to remember to extend. `itemGone` is the exception: the
 * object is gone, and feeding that into the Manifest is exactly what the outcome is for. **Every
 * other skip means there is an object here we did not render** — we could not see it, we could not
 * fetch it, the provider was briefly unwell — so this read's absences are not evidence, and only
 * the absence of an object from a `full-connection` read deletes a row.
 */
export const PERMISSIVE_SKIPS: readonly SourceOutcomeKind[] = ["itemGone"];

export function skipCostsDeletionPermit(kind: SourceOutcomeKind): boolean {
  return !PERMISSIVE_SKIPS.includes(kind);
}

/**
 * ⚠⚠ **The outcomes that are never about one object, however the failure reached the runtime**.
 *
 * `ObjectReadFailure` below lets an Extractor say *"this failure was about the object I was
 * fetching"*, and the runtime's answer is to skip that object and carry on. This list is the part
 * of that answer the Extractor does not get a vote in: a dead credential, a provider telling us to
 * stop, a Connection that needs the user, or a cursor that is no longer a position **are statements
 * about the read**, and they arrive at a per-object call site only because that is where the next
 * request happened to be made.
 *
 * Skipping one of these would be the expensive kind of wrong: an expired token would cost a full
 * crawl of five thousand skipped objects instead of one renewal, and a `throttled` would answer a
 * provider's *stop* by making four thousand more requests.
 *
 * `retry` is deliberately **not** here — see `SourceRuntime.#enumerateOnce`, where a per-object
 * `retry` becomes a skip and the next pulse is the retry. Neither is `fatal`: *we do not understand
 * this* is the one answer that must stay loud, and it is what keeps a project-wide refusal (an API
 * disabled in the Cloud project, a grant withdrawn) from being filed as five thousand per-file
 * problems.
 */
export const READ_WIDE_OUTCOMES: readonly SourceOutcomeKind[] = [
  "throttled",
  "credentialStale",
  "needsReconnect",
  "cursorInvalid",
  "fatal",
];

/**
 * ⚠⚠ **"This failure was about the object I was fetching"**.
 *
 * ## Why the Extractor has to be the one to say it
 *
 * The runtime cannot tell from an outcome alone. A `500` thrown while exporting one document and a
 * `500` thrown while listing a folder classify identically — and they want opposite reactions:
 * skip the document and read the other 4 999, versus retry the read, because a listing we did not
 * get is a corpus we cannot claim to have seen. Only the Extractor knows which call it was inside.
 *
 * ## What it does *not* decide
 *
 * This class carries no
 * outcome and no reaction. The runtime classifies the wrapped error with the plugin's own
 * classifier, refuses to isolate anything in `READ_WIDE_OUTCOMES`, and decides what an isolated
 * skip costs the read's coverage. A plugin cannot use this to escape a renewal or a throttle.
 *
 * `subject` is for a person: *"the Drive object 1a2b3c (Q3 plan)"*. The skip log says which file it
 * stepped over, which is the difference between a warning somebody can act on and one they cannot.
 */
export class ObjectReadFailure extends Error {
  /** The provider's error, verbatim, for the plugin's own classifier. Never inspected here. */
  readonly failure: unknown;
  /** How to name the object in a log line, in a person's words. */
  readonly subject: string;

  constructor(failure: unknown, subject: string) {
    super(`reading ${subject} failed: ${failure instanceof Error ? failure.message : String(failure)}`);
    this.name = "ObjectReadFailure";
    this.failure = failure;
    this.subject = subject;
  }
}
