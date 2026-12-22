import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { type CalendarEvent, CalendarListingTooLarge, calendarEventShape } from "./calendar-api.js";

/**
 * **Calendar's errors, mapped into the runtime's closed vocabulary**.
 *
 * ## The row this file exists for
 *
 * ⚠⚠ **A `404` on a listing is `fatal`, and it is the only outcome in this classifier whose
 * misclassification can delete a person's files**. A selected calendar that is
 * un-shared or deleted at Google answers `404 notFound` on `events.list` — *not* `200` with zero
 * events — so the read ends, `#coverage` never reaches `full-connection`, no deletion permit is
 * earned and reconciliation removes nothing. `fatal ∈ READ_WIDE_OUTCOMES`, so even an Extractor that
 * wrongly wrapped the listing cannot isolate it. *a pre-check is a call somebody can forget, reorder or cache.*.
 *
 * ⚠⚠ **The precondition, and it lives in `corpus.ts` rather than here.** The Extractor must call
 * `events.list` on **every selected calendar id**, never on the intersection of `selection` with
 * `calendarList.list` — an intersection turns an absent entry into *no call, no error, and an empty
 * corpus for that calendar*, and this row never fires. `corpus.ts` carries the rule, the reason and
 * the test; without it everything below still looks correct in review and is inert.
 *
 * ## Branch on the access first, then on the place
 *
 * Is it a refusal of the account's *rate*; is
 * it a refusal of the *application* by the account's domain; and only then, place it. Excluded
 * *before* position, never *by* position, because position is a property of the request **we** made
 * and not of the answer we got.
 *
 * ⚠ **The tooth on step 1**: the set of `403`s excluded before position may only ever grow with
 * conditions about the **access** — a rate, a domain policy — and never with one about an **object**.
 * Calendar is the first live test of that prohibition and the answer is no: `forbiddenForNonOrganizer`
 * (*"Shared properties can only be changed by the organizer"*) is a `403` about **one event's shared
 * properties**, so however tempting its status looks, it may not join the set.
 *
 * ## ⚠⚠ Two adjacent statuses take opposite discriminators, and a reader must not unify them
 *
 * `410` branches on **`reason`** and never on call site; `404` branches on **call site** and never on
 * `reason`. That is not an inconsistency: Calendar's `410` carries three dedicated reason strings and
 * its `404` carries one documented row covering two causes with **no body discriminator**. The rule
 * underneath both is the same one — *use the discriminator that exists* — and the two arms sit next
 * to each other precisely where a reader compares them.
 *
 * ## ⚠⚠ This function may not throw, and the guards below are what makes that true
 *
 * It is called **inside** the runtime's `catch` (`source-runtime.ts`), so a throw here does not fail
 * one read: it escapes `read()`, `RefreshService` files it as an infrastructure failure and rethrows
 * after the loop, and **the whole Vault refresh job dies without stamping `last_read_failed_at`** —
 * every pulse, for ever, with the dashboard still ranking the Connection healthy. So: **the body is
 * attacker-shaped JSON and nothing in it may be assumed to have the type the interface below
 * declares.** `{"error":{"code":403,"message":42}}` is a legal body and must reach the last row
 * rather than a `TypeError`.
 *
 * ## What the live captures changed, and they are the authority where they and a ticket disagree
 *
 *  Three named
 * places, and nowhere else:
 *
 * 1. **The cursor-failure ladder has four rungs, two of them `400`s** — see the commented absence at
 *    the foot of this file. No grilling ticket knew about the two `400`s.
 * 2. **Calendar's `403` *does* carry `errors[]`**, on every one of 580 measured throttles, with
 *    `domain: "usageLimits"` and `reason: "rateLimitExceeded"` — the **opposite** of Gmail, whose
 *    quota `403` carries no reason at all. So the pre-position exclusion keys on `errors[0].reason`
 *    and **deliberately ignores two other fields in the same body**: see {@link reasonOf}.
 * 3. **There is no `429` and no `Retry-After` on this path**, measured across 580 throttles — see
 *    {@link retryAfterMsOf} and the `429` arm.
 *
 * ⚠ And one thing the captures raise that no ticket had a line for: **every captured body is one
 * level shallower than the envelope Drive and Gmail read**. See {@link errorObjectOf}, which reads
 * both and says why taking a side would be the expensive kind of wrong.
 */

/**
 * The legacy envelope, as much of it as a classifier may rely on.
 *
 * ⚠⚠ **Two fields of the real body are deliberately absent from this interface, and their absence is
 * the decision**. The measured quota `403` also carries a top-level
 * `"status": "PERMISSION_DENIED"` and a `details[]` array whose `google.rpc.ErrorInfo` names the same
 * condition a second time as `"RATE_LIMIT_EXCEEDED"`. Neither is modelled, so neither can be read by
 * accident. {@link reasonOf} says why each one is refused.
 */
interface GoogleErrorObject {
  readonly code?: number;
  readonly message?: string;
  readonly errors?: readonly { readonly domain?: string; readonly reason?: string; readonly message?: string }[];
}

interface GoogleErrorBody {
  readonly error?: GoogleErrorObject;
  /** `{"error":"invalid_grant","error_description":"…"}` — OAuth's flat form, not Calendar's. */
  readonly error_description?: string;
}

/**
 * ⚠⚠ **The error object, in *whichever of the two envelopes* arrived — and this arm is the one place
 * this file does not take a side.**
 *
 * Google's JSON API documents `{"error". **The observed wire bodies are one level shallower** — `{"errors":[…],"code":410,…}` and
 * `{"code":403,…,"status":"PERMISSION_DENIED","details":[…]}` — captured through the OAuth
 * Playground, which may or may not have unwrapped them; the file states the bodies are byte-faithful
 * and cannot settle whether the envelope was part of what it received.
 *
 * **So both are read, and the asymmetry of the two failures is the whole argument.** If the wire is
 * wrapped and we read only the shallow shape, or the wire is shallow and we read only the wrapped
 * one, then `reasonOf` answers `undefined` for **every** Calendar error: rows 5–7 stop firing, a
 * throttle on `events.list` becomes `fatal`, and the Connection dies on every pulse for as long as
 * the account is over quota — Gmail's 226 lost threads, arriving in a third plugin through a
 * different door. Reading both costs one branch and cannot mis-fire: the wrapped form is preferred
 * where it exists, and the shallow form is consulted only when there is no `error` object to read.
 *
 * ⚠ It is not a licence to invent envelopes. Two shapes are read because two shapes are attested —
 * one by Google's reference, one by a capture off the wire — and a third would need a third
 * attestation.
 */
function errorObjectOf(body: unknown): GoogleErrorObject | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const wrapper = (body as GoogleErrorBody).error;
  if (wrapper !== null && typeof wrapper === "object") return wrapper;
  // The captured shape: the error object itself, with nothing around it. A body that is neither —
  // an array, a number's worth of nonsense, the OAuth flat form — reads as an object with no fields,
  // which is exactly the `undefined` every caller below already handles.
  return body as GoogleErrorObject;
}

/**
 * The documented throttling reasons [21.9], one of which is now measured.
 *
 * ⚠ **`quotaExceeded` is the Workspace *administrator* limit, not the Cloud project quota**, so a
 * bucket pause does not relieve it. `throttled` is still right, and the argument is Gmail's
 * `dailyLimitExceeded` verbatim: our reaction is a 60 s pause plus one of five attempts, so the read
 * fails cleanly, deletes nothing and leaves the Connection `active` — while `fatal` would fail it
 * *and* throw away the pause that stops a sibling read spending into an exhausted limit.
 *
 * ⚠ **`rateLimitExceeded` is documented under both `403` and `429` with the identical message.** The
 * status is not a discriminator and neither is the reason; they are one condition Google documents as
 * arriving twice — which is why this set is consulted before any status is looked at.
 */
const THROTTLED = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"]);

/**
 * ⚠ **The concession to string matching, and for Calendar it is a *defence in depth* rather than the
 * load-bearing row it is for Gmail**.
 *
 * This is not a different *kind of string* from a reason name, it is a different *kind of list*: a
 * reason is a member of an **open set**, one name invented per condition; this is the prefix of **one
 * machine-generated sentence** emitted by shared Google infrastructure with slots for metric, limit,
 * service and consumer. Matching it recognises a *format*, and a format cannot grow a member. Only
 * the preamble is matched — the slots are precisely the parts that vary.
 *
 * ⚠ **The row is now measured *not* to fire. on the argument that it costs nothing if Calendar's `403` names itself
 * and saves the Vault if it does not. The captures show Calendar's does name itself, 580 times out of
 * 580 — so this arm is unreachable **for the condition it was written against**. It is kept because
 * the same sentence is what a Calendar `403` would carry if Google's shared quota layer ever answered
 * the way Gmail's did on the same infrastructure, and because deleting a defence on the strength of
 * one capture window is how Gmail lost 226 threads: *"unreachable" is a claim about what a provider
 * documents, not about what its infrastructure does.*
 */
const QUOTA_PREAMBLE = "Quota exceeded for quota metric";

/**
 * ⚠⚠ **Where a Calendar request sits — two values, and the absence of a third is doubly argued**.
 *
 * Every read call is `https://www.googleapis.com/calendar/v3/…`.
 *
 * | `connection`, which is the loud end |.
 *
 * ⚠⚠ **The two object rows have no caller in this build, and the comment saying so is load-bearing.**
 * The listing *is* the read: `fetchObject` re-lists the one calendar named in the address with the
 * identical call and the identical composition, so nothing here issues an `events.get` or
 * an `events.instances`. They are placed anyway, on Gmail's own rule for `messages.get` — *"a scope
 * function that answered `connection` for it would make a later reader's first per-object call
 * silently Connection-fatal"*. **A later reader must not delete the `object-content` half as dead
 * code**: it is what row 17 rests on, because the moment `events.list` is placed at `object-content`
 * a full-read listing `404` classifies `itemGone`, which is the single change to this plugin that can
 * empty a person's Vault.
 *
 * ## There is no `object-metadata` place, and unlike Gmail the reason is doubled
 *
 * Gmail's argument was that `format=metadata` is the same method at the same URL at the same price.
 * Calendar's is stronger: `events.get`'s **entire** query-parameter set is `alwaysIncludeEmail`,
 * `maxAttendees` and `timeZone` — a strict subset of `events.list`'s, with no `format` enum and no
 * field mask. *The listing is the content*, so there is no request whose refusal is about an event's
 * *record* rather than its content. And even if there were, **no `403` could reach it**: Calendar
 * documents no permission `403` at all. Two independent reasons, either sufficient — see the dead
 * vocabulary declaration at the foot of this file.
 *
 * ## Two ordering traps in the matcher, both live
 *
 * - `…/events/{eventId}/instances` is tested **before** `…/events/{eventId}$`, or it falls to
 *   `connection` (Gmail's attachment ordering).
 * - ⚠ **A calendar id can contain `#`** — Google's own holiday calendars are
 *   `en.uk#holiday@group.v.calendar.google.com`. Unencoded, `#` starts a URL *fragment* and
 *   `url.pathname` truncates at it (`/calendars/en.uk`), which matches nothing and answers
 *   `connection`. That is the safe direction, and the request would be wrong anyway, so the failure
 *   is loud at both ends. The plugin must still `encodeURIComponent` every calendar id; **this
 *   function is not the place that is relied on for it.**
 *
 * ## Three copies of this rule.
 *
 * `gmail/errors.ts` set it: *"Calendar is the third `requestScopeOf`; if it is also URL-shaped,
 * extract then."* It is URL-shaped, and it is still three copies [27 L4]. What repeats is five lines
 * — `new URL()` in a `try`, defaulting to `connection` — and *that default* is the runtime policy
 * worth sharing, already shared in prose. Everything that differs is a regex. so a shared helper would have to be generic over the scope *set* and would move the
 * provider half across the boundary while leaving the policy half in prose — the worse split. **The
 * tooth fired and is closed**, so a fourth Source does not re-open it by silence.
 */
export type CalendarRequestScope = "object-content" | "connection";

export function calendarRequestScope(rawUrl: string): CalendarRequestScope {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "connection";
  }
  const path = url.pathname;

  // `…/events/{eventId}/instances` — one series' occurrences. Under ruling 3 the series *is* the
  // object, so its occurrences are its content and not a corpus. Tested first because the shorter
  // pattern below would otherwise not match it at all.
  if (/\/calendars\/[^/]+\/events\/[^/]+\/instances$/.test(path)) return "object-content";
  // `…/events/{eventId}` — one object. `encodeURIComponent` leaves no raw `/` in an id, so a trailing
  // segment is always exactly one id, and the listing (`…/events`) does not match.
  if (/\/calendars\/[^/]+\/events\/[^/]+$/.test(path)) return "object-content";

  return "connection";
}

/**
 * ⚠⚠ **What the refused request was about, in a person's words — because row 17 is the load-bearing
 * safety row and its message named nothing**.
 *
 * *"Calendar answered 404 (no reason) — Not Found [fatal]"* is what a Connection with five selected
 * calendars used to be told when one of them was un-shared: the read correctly stops, the Vault is
 * correctly untouched, and the owner has **no way to know which calendar to re-share or de-select**.
 * The failure reason is the only surface that reaches them — `connections.last_read_error` and the
 * dashboard card — so a row whose whole job is *stop and tell somebody* owes them the name.
 *
 * ⚠ **Taken from the request's own URL rather than carried in a wrapper**, and that is the decision
 * rather than the lazy route. Wrapping every failure of `CalendarApi.listEvents` in a class holding
 * the id would hide the `HttpResponseError` from the runtime: `#pauseThrottled` reads
 * `error.request.url` to find the host whose bucket to pause, and this very file places the `404` and
 * the `403` by that same URL. The URL already carries the id, `encodeURIComponent`-ed by the one call
 * site that is relied on for it, so decoding it here costs nothing and takes nothing away.
 * `CalendarListingTooLarge` is wrapped precisely because its error carries **no** URL to read.
 *
 * `undefined` for a URL this function cannot place — including the `#`-truncated pathname
 * {@link calendarRequestScope} describes — because a clause we cannot fill honestly is one to omit
 * rather than to fill with a guess.
 */
export function calendarRequestSubject(rawUrl: string): string | undefined {
  let path: string;
  try {
    path = new URL(rawUrl).pathname;
  } catch {
    return undefined;
  }

  const event = /\/calendars\/([^/]+)\/events\/([^/]+?)(?:\/instances)?$/.exec(path);
  if (event) return `on the event ${decoded(event[2])} of the calendar ${decoded(event[1])}`;
  const events = /\/calendars\/([^/]+)\/events$/.exec(path);
  if (events) return `while listing the events of the calendar ${decoded(events[1])}`;
  const calendar = /\/calendars\/([^/]+)$/.exec(path);
  if (calendar) return `about the calendar ${decoded(calendar[1])}`;
  if (path.endsWith("/users/me/calendarList")) return "while listing this account's calendars";

  return undefined;
}

/** A path segment as the person would recognise it, or the raw segment if it will not decode. */
function decoded(segment: string | undefined): string {
  if (segment === undefined) return "(unnamed)";
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * ⚠⚠ **The cast to {@link GoogleErrorBody} is a *hope*, and this function is what makes it safe.**
 *
 * `error.response.json()` answers `unknown`, and the interface above describes what Google's own
 * pages print — not what arrived. Non-string ⇒ `undefined` ⇒ the caller's fallback, which is always a
 * string this process produced. The refusal is silent on purpose: a body we cannot read is exactly
 * the case where the classifier must still answer, and `fatal` is the honest answer it falls through
 * to.
 */
function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Reads the reason out of whichever of the two envelopes arrived, or `undefined`.
 *
 * ⚠⚠ **Two fields of the measured body are deliberately not read here, and both are traps**
 *:
 *
 * 1. **The top-level `"status": "PERMISSION_DENIED"`.** A Calendar throttle announces itself with the
 *    same string an access refusal would use. A classifier keying on it would file **every** throttle
 *    as a permanent access failure and refuse the Connection for ever. And the string is not merely
 *    ambiguous — it is *always* lying about what happened here, because **Calendar documents no
 *    permission `403` at all**, so there is no condition it could truthfully name.
 * 2. **`details[]`'s second, differently-spelled reason.** The same body carries
 *    `"RATE_LIMIT_EXCEEDED"` under `google.rpc.ErrorInfo` — SCREAMING_SNAKE against `errors[0]`'s
 *    camelCase `"rateLimitExceeded"`. Two reason fields, two spellings, one meaning. **Match on one
 *    deliberately**: reading both would mean maintaining two spellings of every future condition, and
 *    reading only the second would key this file's whole exclusion step on a field Google's own
 *    reference page never documents.
 *
 * The consequence is worth stating because it looks like a gap: a `403` carrying **only** the
 * `details[]` spelling and no `errors[]` is not throttled by the reason step. It is caught by the
 * message matcher if it carries the quota preamble, and placed otherwise — which is the correct
 * answer for a body whose documented discriminator is absent.
 */
function reasonOf(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  // The token endpoint's flat form: `error` is a *string*, not an object.
  const flat = (body as { readonly error?: unknown }).error;
  if (typeof flat === "string") return flat;
  // ⚠ `Array.isArray` and not `errors?.[0]`: a JSON `"errors": "quota"` indexes to the *character*
  // `"q"`, and a reason nobody sent would then be compared against `THROTTLED`.
  const errors = errorObjectOf(body)?.errors;
  return Array.isArray(errors) ? stringOf(errors[0]?.reason) : undefined;
}

function messageOf(body: unknown, fallback: string): string {
  if (body === null || typeof body !== "object") return fallback;
  const shaped = body as GoogleErrorBody;
  return stringOf(errorObjectOf(body)?.message) ?? stringOf(shaped.error_description) ?? fallback;
}

/**
 * ⚠⚠ **`Retry-After` is unreachable for Calendar *by measurement*, and the extraction is wired
 * anyway**.
 *
 * The distinction from Gmail matters and is the reason this arm exists at all. Gmail's header was
 * declared unreachable by its ticket, its research **and** its own summary table — and production had
 * been sending one. So "unreachable" is normally a claim about what a provider *documents*. For
 * Calendar it is not a claim: 1 500 requests produced exactly two status codes, and the response
 * headers of all 580 throttles were `HTTP/2 403` and `content-type` — **nothing else**. No
 * `Retry-After`, not empty but *absent*, and no `X-RateLimit-*` of any kind. So this function is
 * measured-unreachable rather than inferred-unreachable, and it is kept for the one thing a
 * measurement cannot cover: a header Google starts sending tomorrow.
 *
 * **Admitted only as a positive, finite number of seconds.** `Number("") === 0`, and `0` is the one
 * extracted value worse than extracting nothing: `#pauseThrottled` would pause the bucket until
 * `now`, which is not a pause, and `retry-policy.ts` prefers the provider's own number outright and
 * waits `0`, which is not a wait. Absent and malformed are therefore the same answer, `undefined`,
 * which hands the throttle to `DEFAULT_THROTTLE_PAUSE_MS = 60_000`.
 */
function retryAfterMsOf(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/**
 * Every step below is load-bearing
 * against a specific way a later reader would get it wrong, and each carries its argument where the
 * branch is rather than in a note somewhere else.
 */
export function classifyCalendarError(error: unknown): SourceOutcome {
  // ⚠ **Row 0 — an `ObjectReadFailure` is classified by what is inside it**.
  //
  // The two runtimes that call `fetchObject` disagree about the wrapper: the census path unwraps
  // before classifying, and `#fetchObjects` — the addressed read a Device's Buffer miss reaches —
  // hands the wrapper straight to this function. Without this line that second path answers `fatal`
  // for every wrapped error. Idempotent, so unwrapping twice is a no-op rather than a second meaning.
  if (error instanceof ObjectReadFailure) return classifyCalendarError(error.failure);

  // ⚠⚠ **The two plugin-raised *gone* rows.
  //
  // 27's rejected alternatives include *"a `CalendarGone` class copied from `GmailLabelGone`"* — the
  // single change to this file that can empty a Vault. 23 item 4 **requires** exactly that shape for
  // the browse route. They are about different call sites, and the rule both classes obey is the
  // reconciliation:
  //
  // > **An `itemGone` may be raised only from a call that SUCCEEDED, whose success is positive
  // > evidence of absence, on a code path that CANNOT REACH `enumerate`.**
  //
  // 27's forbidden class raises it from a *failed* listing on the enumerate path — and `itemGone` is
  // the sole `PERMISSIVE_SKIP` (`source-outcome.ts`), the one skip that does **not** cost a read its
  // deletion permit, so it would skip the calendar, let the read complete, keep the permit, and
  // remove every event of that calendar from every Device. Both classes below are safe because their
  // evidence is a `200` and their callers are the browse route and the addressed read, neither of
  // which can delete anything. **Do not "align" the two arms with a `404` on `events.list`.**
  if (error instanceof CalendarNotListed) return { kind: "itemGone", reason: error.message };
  if (error instanceof CalendarSeriesGone) return { kind: "itemGone", reason: error.message };

  // ⚠⚠ **Row 0c — a resource this plugin could not date, and it is one object's failure and never the
  // Connection's**. **This row is a repair of a shipped defect**, and the
  // defect is worth stating because it is the third of its shape on this effort's map.
  //
  // `CalendarEventUndated` had no row. It fell through to row 2's `fatal`, `fatal ∈
  // READ_WIDE_OUTCOMES`, and one event on one calendar therefore **ended every read of the whole
  // Connection, on every pulse, permanently** — a Vault that never fills, a dashboard that shows an
  // error nobody can act on, and `extractor.ts`'s own doc comment claiming the throw was *"unreachable
  // by construction"*. A live account falsified that in one day. That is `exportSizeLimitExceeded`
  // (stage 1) and Gmail's label check (stage 2) arriving in a third plugin through a third door, and
  // the lesson each time is the same one: **an undocumented per-object condition must not be able to
  // reach a read-wide default.**
  //
  // ⚠⚠ **It is `unretrievable` and not `itemGone`, and that is the whole safety of this row.**
  // `itemGone` is the sole `PERMISSIVE_SKIP` — the one skip that *keeps* the deletion permit — so a
  // Calendar walk that skipped an undated resource as `itemGone` would complete, claim
  // `full-connection` coverage over a corpus with a hole in it, and let
  // `deleteAbsentFromConnection` remove the file of an object we merely could not read. `unretrievable`
  // costs the permit, which is the honest price: *there was an object here and we did not render it*,
  // so this read's absences are not evidence.
  //
  // ⚠ **`refused_by_source` and never `too_large`**, on row 18's argument verbatim: `too_large` tells a
  // person to split something, and nothing here is about size.
  //
  // ⚠⚠ **This row is the *net*, not the fix, and a reader must not mistake one for the other.** The
  // startless shapes Google **documents** — a cancelled exception, a deleted event, a move tombstone —
  // are **not enumerated at all** by `extractor.ts` and never reach this function, because they are
  // absences rather than objects and a per-object skip on a *permanent* absence would suspend the
  // Connection's deletion for ever, which is `exportSizeLimitExceeded` wearing the other coat. What reaches here is the **residue**: a resource that is *not*
  // cancelled and still carries no readable `start`, or a `when` whose string will not parse. Google
  // documents no such resource, so it is an object we merely cannot place — which is exactly the case
  // §4.2 wrote the wrapper for. The reason names the whole shape; see {@link CalendarEventUndated}.
  if (error instanceof CalendarEventUndated) {
    return {
      kind: "unretrievable",
      reason: `${error.message} [unretrievable — Google documents no startless resource of this shape]`,
      code: "refused_by_source",
    };
  }

  // ⚠⚠ **Row 1a — the transport's own 32 MiB ceiling *on a listing*, which is read-wide**.
  //
  // Calendar is the first Source whose `ResponseTooLarge` trigger is a *listing*. Drive's and Gmail's
  // arms rest on *"a listing cannot approach 32 MiB, so a response that does is a content response by
  // construction"*; **for Calendar that argument is false**, because `events.list` returns whole
  // `Event` resources and a 2 500-event page needs only ~13 KiB an event to reach the ceiling.
  // `source-registry.ts`'s own hand-written objection (*"a Source whose listing can approach 32 MiB
  // genuinely cannot place this error … the fix there is a bounded listing"*) has its first live
  // instance here, and **the bounded listing is `maxResults: 250`** — which is why that parameter is
  // written out explicitly and must never be raised to 2 500 to save requests.
  //
  // So this arm used to file an oversized
  // page as a single skipped object. the read reported `completed`, `failedReads` stayed `0`, every
  // calendar after the oversized one was never listed, and the whole thing repeated identically on
  // every pulse for ever. A listing's refusal is not a fact about any object; it is the same rule
  // rows 17 and 19 already apply to the `404` and the `403`. `ResponseTooLarge` carries no URL, so
  // `calendarRequestScope` cannot place it — `calendar-api.ts` raises `CalendarListingTooLarge`
  // around it instead, which is *placed by call site* spelled the only way that error allows.
  //
  // ⚠ The residual nobody can classify away: at 250 a page can still exceed 32 MiB if events average
  // over ~130 KiB — one event with thousands of attendees. The read then fails permanently, and now
  // it really does fail, loudly and on every pulse, because the page is the same size on every pulse.
  // **The repair is a smaller `maxResults`, not a change to this arm**.
  if (error instanceof CalendarListingTooLarge) return { kind: "fatal", reason: error.message };

  // ⚠⚠ **Row 1b — the bare transport error, `unretrievable`, and it must stay whatever row 1a says.**
  //
  // Two reasons, and the second is the load-bearing one. `source-registry.ts`'s
  // `#assertClassifierAnswers` hands every plugin a synthetic `ResponseTooLarge` at boot and refuses
  // any answer but `unretrievable` — a tooth this file keeps rather than files down. And that tooth
  // is about the day this Source grows a **per-object content call**: today every call
  // `calendar-api.ts` makes is a listing, so an unwrapped one here can only be a transport error
  // nobody attributed, and `unretrievable` is the right answer for *one object's content will never
  // fit* on the day there is an object whose content is fetched. **A later author who adds
  // `events.get` inherits this arm already correct**; one who deletes it fails the boot.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };

  // Row 2.
  // A request that got no answer — a timeout, a reset — is asked again, not the end of the read.
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: error.message };
  if (!(error instanceof HttpResponseError)) {
    return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
  }

  const { status } = error.response;
  let body: unknown;
  try {
    body = error.response.json();
  } catch {
    body = undefined;
  }
  const reason = reasonOf(body);
  const detail = messageOf(body, error.message);
  // Every one of them can be the only thing a person is ever told, and *which calendar*
  // is the fact none of them carried. See {@link calendarRequestSubject}.
  const about = calendarRequestSubject(error.request.url);
  const said = (outcome: string): string =>
    `Calendar answered ${status} ${reason ?? "(no reason)"}${about === undefined ? "" : ` ${about}`} — ${detail} ` +
    `[${outcome}]`;

  // Row 3. **`invalid_grant`, from `oauth2.googleapis.com` and not from Calendar.** The runtime
  // classifies renewal failures itself, so this is reached only if a token-endpoint body arrives
  // through a transport call; transcribed anyway, for the reason Drive and Gmail transcribe it.
  if (reason === "invalid_grant") return { kind: "needsReconnect", reason: said("needsReconnect") };

  // Row 4. `401 authError` — *"Invalid Credentials"*, byte-identical to Drive's and Gmail's. The
  // runtime renews once and escalates a second occurrence to `needsReconnect`, which is what a scope
  // problem needs, since no refresh cures it. ⚠ Calendar's own clause: an insufficient-**scope**
  // failure is **undocumented** and may not arrive here at all — see the commented absence at the
  // foot of this file.
  if (reason === "authError") return { kind: "credentialStale", reason: said("credentialStale") };

  // ── Step 1–2: the read-wide `403`s, excluded **before** position ───────────────────────────────
  //
  //  Position is a property of the request we made, not of the answer we
  // got: a statement about the *access* arrives at whatever call site the next request happened to be
  // made from.

  // ⚠⚠ **Rows 5–7 — and for Calendar this is the live arm rather than the theoretical one.**
  //
  // Measured: 580 of 580 throttles carried `errors[0].reason = "rateLimitExceeded"` with
  // `domain: "usageLimits"`. That is the **opposite** of Gmail,
  // whose documented-with-a-reason quota `403` arrived with no `errors[]` at all on the same
  // infrastructure. Calendar's
  // `403`s name themselves; its `404`s still do not, which is why the positional rule below stays.
  //
  // ⚠ **The `Retry-After` extraction sits on these arms as well as on the `429`, and the divergence
  // from Gmail is deliberate.** Gmail keeps it off its quota `403` because that `403` is a *different
  // family* from its `429` and carries no hint. Calendar's two are documented as the **same condition
  // with the same reason and the same message**, so treating them differently would be inventing a
  // distinction Google explicitly does not make. Nobody should "align" the two files.
  if (reason !== undefined && THROTTLED.has(reason)) return throttled(error, said("throttled"));

  // Row 8 — a `403` with **no reason at all** whose message carries Google's quota preamble. See
  // {@link QUOTA_PREAMBLE}: measured not to fire for Calendar, kept for what it costs to be wrong.
  //
  // ⚠ **Reason first, message second, and the message is consulted only when there is no reason.** A
  // reason that is present and is not one of the three above **ends the test** — Google has already
  // said what this is, and a matcher that second-guesses a named reason is one that can promote a
  // permission refusal into a retry.
  if (reason === undefined && status === 403 && detail.includes(QUOTA_PREAMBLE)) {
    return throttled(error, said("throttled — a quota 403 carrying no reason, which Calendar's own has never sent"));
  }

  // Row 9. `domainPolicy` — a statement about the Connection whatever call catches it; the resolution
  // is a conversation with an admin, which no retry, no renewal and no per-object skip reaches.
  //
  // ⚠ **Undocumented for Calendar, and decided in anyway** [27 row 9]. Unlike Drive's `cursorInvalid`
  // guess — wired to a condition Drive **states does not exist** — this is wired to a condition
  // Calendar is merely **silent** about, on the same Workspace admin console that produces it for
  // Drive and Gmail, and it can only fire on Google sending the literal string, in which case `fatal`
  // is right by construction. It has no false-positive mode. Omitting it would re-introduce, in a
  // third plugin, the hole the amendment closed: on the addressed path a domain-disabled Connection
  // would write Manifest rows saying a person's own calendar is permanently undeliverable.
  if (reason === "domainPolicy") {
    return { kind: "fatal", reason: said("fatal — the account's domain has disabled this application") };
  }

  // Row 10. ⚠ **The `429` is documented and has never been observed**. 1 500 requests at concurrency 60 produced exactly two status
  // codes — 920 × `200` and 580 × `403` — so **throttling here is a `403`, always**. The arm stays
  // because Google documents `rateLimitExceeded` under both statuses with the identical message, and
  // a documented status that one capture window did not produce is not a status that cannot arrive.
  if (status === 429) return throttled(error, said("throttled"));

  // The `410` block branches on `reason` and never on call site.
  //
  // **The branch structure stays even though only the default fires**, and that is the half neither
  // ticket followed through. Removing row 11's *arm* is right. removing the branch-on-
  // reason *structure* would be wrong. and because the next reader must be able to see that two of the three documented reasons are
  // unreachable **in this build** rather than conclude the block is dead and delete the gate as they
  // simplify it.
  if (status === 410) {
    // Row 12 — `deleted` — *"Resource has been deleted"* — **at an object's call site and nowhere
    // else**. ⚠ It has no caller in this build: nothing issues an `events.get` or an
    // `events.instances`, so this arm is unreachable today and is written for the same
    // reason the scope table places those two calls at all.
    //
    // ⚠ Note this is the **rare** deletion path in any case: an ordinary deleted event arrives as
    // `status: "cancelled"` in a **200** and never reaches a classifier. A reader must not conclude
    // from this arm's narrowness that deletions are unhandled.
    if (reason === "deleted" && calendarRequestScope(error.request.url) === "object-content") {
      return { kind: "itemGone", reason: said("itemGone") };
    }
    // ⚠⚠ Row 13 — **the one arm that can produce `itemGone` must never be reachable from a listing.**
    // A `410 deleted` swallowed on `events.list` would be a complete read over a corpus we never saw.
    //
    // Rows 14 and 15 land here too, and the fall-through is deliberate rather than accidental:
    // `updatedMinTooLongAgo` is our own bug (we never send `updatedMin`), and **an unrecognised `410`
    // defaults to `fatal`, never to `itemGone` and never to `cursorInvalid`** — a default of
    // `cursorInvalid` would turn an unknown condition into a resync per pulse, and a default of
    // `itemGone` would turn it into a deletion. Both `410` reasons are now empirically fatal rather
    // than defensively so.
    return { kind: "fatal", reason: said("fatal") };
  }

  // ⚠⚠ **Rows 16–17: a `404` is placed by call site alone, and by nothing else.**
  //
  // **Do not "improve" this into a reason check.** Calendar documents **one** `404` row —
  // `notFound`, *"Not Found"* — covering *"has never existed"* **and** *"accessing a calendar that
  // the user can not access"*, with **no body discriminator**. A reason check here would be a check
  // against a discriminator that does not exist: it would never fire, it would fall to the same
  // answer, **and it would look correct in review**.
  //
  // The deeper reason it is call site and not a body field: **a `404` is a statement about a name,
  // and which namespace the name was in is a property of the request.** A listing's `404` is about a
  // *container*; an object call's `404` is about an *object*. Nothing in a response can separate
  // them, because the response is answering *"I could not find what you named"* and only the caller
  // knows what kind of thing it named.
  //
  // ⚠ **Google's own documented remedy is wrong for us.** *"Use exponential backoff"* is prescribed
  // for the `404` as well as for the throttles; a read that backs off and retries a permanently gone
  // calendar burns its budget on a certainty. Our answer is classify and move on.
  if (status === 404) {
    if (calendarRequestScope(error.request.url) === "object-content") {
      // ⚠ Row 16 — no caller in this build, and the ambiguity it cannot resolve is bounded by the
      // ordering of the two paths rather than by the classification being right. If a full
      // read ever fetches per-object **after** a listing that succeeded, an inaccessible calendar met
      // mid-pass becomes N × `itemGone`, coverage stands, and the calendar is deleted.
      return { kind: "itemGone", reason: said("itemGone") };
    }
    // And this is also the safe landing for a URL the scope function cannot place.
    // See this file's header for the precondition in `corpus.ts` without which it never fires.
    //
    // ⚠ **And it names the calendar**. This is the one row whose correct behaviour is
    // *stop, permanently, and delete nothing*, so the reason is the entire repair instruction its
    // owner gets: five selected calendars and one un-shared, against a message that named neither the
    // calendar nor the URL, is a Connection nobody can fix. {@link calendarRequestSubject} fills it.
    return { kind: "fatal", reason: said("fatal") };
  }

  // ── Step 3: the positional `403`, which is §4.1.1's rule with an empty domain ──────────────────
  if (status === 403) {
    if (calendarRequestScope(error.request.url) === "object-content") {
      // ⚠ **Row 18 — no known Calendar trigger, which is not the same as dead**, and Calendar's
      // domain is empty by Google's own statement rather than by silence: *"Calendar documents no
      // permission `403` whatsoever"*. It earns its place by what it does to the
      // **next** undocumented Calendar `403` at an object: it costs one object's body instead of
      // ending every read of the Connection, which is precisely what the positional rule bought Drive
      // when `cannotExportFile` arrived on the second live object nobody had ever seen.
      //
      // `refused_by_source` and never `too_large`: `too_large` tells a person to split something, and
      // the only size refusal here is row 1, which is ours.
      return { kind: "unretrievable", reason: said("unretrievable"), code: "refused_by_source" };
    }
    // Row 19. A refusal on a listing is not a fact about any object, and it stays fatal.
    return { kind: "fatal", reason: said("fatal") };
  }

  // ⚠⚠ **Row 20 — a `400` is `fatal`, always, and Drive's defensive `badRequest`-on-the-cursor-call
  // row is deliberately absent** [27 row 20]. Recorded rather than silently omitted, because a silent
  // omission is unreviewable: a reviewer diffing the three classifiers sees a missing branch and
  // cannot tell *considered* from *forgotten*.
  //
  // **The case against importing it is stronger here than it was for Gmail.** Gmail's cursor
  // condition is documented with a different status; Calendar's is documented with a different status
  // **and** a dedicated reason string. Worse, Calendar has *named* client bugs that would collide
  // with the guess — and the captures turned that from an argument into a measurement: sending a
  // `syncToken` beside `timeMin` (or `showDeleted`) answers `400 syncTokenWithRequestRestrictions`,
  // and a garbage token answers `400 global/invalid`. Importing Drive's row would turn each of those
  // into a resync loop against our own malformed request. See the ladder at the foot of this file.

  // Row 21. `500 backendError`, `502`, `503`, `504`.
  if (status >= 500 && status <= 599) return { kind: "retry", reason: said("retry") };

  // Rows 20 and 22: the `400`s and everything unrecognised, loudly. Row 22 also catches the three
  // documented write-path rows a read-only Connection cannot reach — `409 duplicate`,
  // `409 conflict`, `412 conditionNotMet`. They get no arm; falling here is correct and loud.
  return { kind: "fatal", reason: said("fatal") };
}

/**
 * `throttled`, with the provider's own retry hint if one ever arrives.
 *
 * One helper over four call sites rather than four copies, because the deliberate part is that the
 * `403` throttles and the `429` are treated **identically** — Google documents them as one condition
 * arriving twice, so a difference between these arms would be ours rather than Google's. See
 * {@link retryAfterMsOf} for why the hint is measured-absent and wired anyway.
 */
function throttled(error: HttpResponseError, reason: string): SourceOutcome {
  const retryAfterMs = retryAfterMsOf(error.response.headers["retry-after"]);
  return { kind: "throttled", reason, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}

/**
 * **A calendar the person's `calendarList` no longer holds**, answered `itemGone` above.
 *
 * Raised **only** by `selection.ts`'s membership check, after a **successful** `calendarList.list`,
 * for the **browse** route — `GmailLabelGone` exactly. The route turns a skipping outcome into
 * `{nodes: [], unresolvable: [nodeId]}`, so a person whose selection names a calendar they since
 * removed sees it flagged instead of watching their Vault quietly change shape.
 *
 * A class rather than a synthesised `HttpResponseError`, and that is the whole point: fabricating a
 * `404` against a URL we never requested would make this file's *placed by call site alone* rule read
 * as satisfied by a request that does not exist. The honest statement is *the listing did not contain
 * this id*, which is what this class carries.
 *
 * ⚠⚠ **It is not `CalendarGone`, and it may never be raised from a read.** A read that meets a
 * missing calendar makes a call and gets a `404`, which is row 17's `fatal`. This class exists for
 * the one path where nothing failed — see the shared rule over both arms in
 * {@link classifyCalendarError}.
 */
export class CalendarNotListed extends Error {
  constructor(calendarId: string) {
    super(`this account's calendar list has no calendar ${calendarId}`);
    this.name = "CalendarNotListed";
  }
}

/**
 * **A series that a successful listing did not contain**, answered `itemGone` above.
 *
 * Raised **only** by `extractor.ts`'s `fetchObject`, after a **successful** `events.list` on the one
 * calendar named in `<calendarId>~<masterEventId>`. A Device asking for a file whose event was
 * deleted between reads gets *gone for that file* instead of a failed batch.
 *
 * ⚠ **Safe because the addressed read carries `addressed-object` coverage, which may never delete.**
 * `#fetchObjects` skips the object, `POST /api/device/prepare` answers gone for that file, and **no Manifest
 * row is removed** — only absence from a `full-connection` read does that. The full read
 * that follows sees the same absence and removes the row through the one door that is allowed to.
 *
 * ⚠ The residue, stated rather than hidden: a **`404`** on that same listing is still row 17's
 * `fatal` and still fails the whole prepare batch. That is honest — the calendar is gone, and the
 * next full read fails at the same call — it deletes nothing, and it is the price of not giving a
 * listing an isolatable arm.
 */
export class CalendarSeriesGone extends Error {
  constructor(sourceObjectId: string) {
    super(`this calendar's listing no longer contains the series ${sourceObjectId}`);
    this.name = "CalendarSeriesGone";
  }
}

/**
 * **A resource carrying no `when` this plugin can place it by**, answered `unretrievable` above.
 *
 * Raised **only** by `extractor.ts`'s `requireWhen`, and only for the residue its own filter leaves:
 * a resource Google does **not** document as startless. The documented ones never get here — see row
 * 0c for why they are not enumerated at all instead.
 *
 * ⚠ **It lives here rather than in `extractor.ts` for the reason `CalendarSeriesGone` does**: a class
 * the classifier gives a dedicated row to belongs beside the row, so the next reader diffing the three
 * plugins' tables sees all twenty-six answers in one file. `CalendarAccountUnknown` and
 * `CalendarAddressUnreadable` stay in `extractor.ts` precisely because they have **no** row: they fall
 * to `fatal` on purpose and are read-wide by design.
 *
 * ⚠⚠ **The message carries the resource's whole shape, and that is the repair rather than decoration**
 * [{@link calendarEventShape}]. The shipped message named the id and the field — *"the Calendar event
 * 42nkelu3kmjje7fprmpk5ahqjq carries no usable start"* — and an owner reading it on every pulse for
 * ten minutes could not tell whether they were looking at a cancelled exception, a deleted event, a
 * move tombstone or an `eventType` nobody has met. This reason reaches `connections.last_read_error`,
 * the dashboard card and the skip list, so it is the surface where the question gets answered or does
 * not get answered at all.
 */
export class CalendarEventUndated extends Error {
  constructor(event: CalendarEvent, field: string) {
    super(
      `the Calendar event ${event.id} carries no usable ${field}, so its series cannot be dated or placed ` +
        `— ${calendarEventShape(event)}`,
    );
    this.name = "CalendarEventUndated";
  }
}

/**
 * ⚠⚠ **`cursorInvalid` is dead vocabulary for Calendar, and the absence is commented rather than
 * silent** .
 *
 * `410 fullSyncRequired` — *"Sync token is no longer valid, a full sync is required."* — is the arm
 * this Source was expected to give a home to, and it is the only cursor failure in the whole catalog
 * that names itself. **It has no arm here because this plugin stores no cursor**: it uses
 * `alwaysFull`, `connections.cursor` stays `NULL`, and no request this plugin makes can carry a
 * `syncToken`. So the condition is **provider-reachable and plugin-unreachable**, and a branch for it
 * would be one that can never fire.
 *
 * ⚠ **The consequence, recorded because it is a fact about the whole build rather than about this
 * file**: `cursorInvalid` is now dead for every Source shipped by then — Drive by design, Gmail by
 * places, owes a third. A later reader who introduces a `syncToken` must find this paragraph rather
 * than re-derive it, and must **add the arm** rather than assume it exists.
 *
 * ## ⚠⚠ The cursor-failure ladder has four rungs, and two of them are `400`s
 *
 * Four forms have been observed:
 *
 * | Condition | Status | `domain` | `reason` | What it would mean for us |
 * |---|---|---|---|---|
 * | cursor expired or mangled | `410` | `calendar` | `fullSyncRequired` | `cursorInvalid` — recover with a full read |
 * | `updatedMin` too old | `410` | `calendar` | `updatedMinTooLongAgo` | we never send `updatedMin` → our bug → `fatal` |
 * | cursor is not a token at all | `400` | **`global`** | `invalid` | a corrupt stored cursor → our bug → `fatal` |
 * | cursor beside a restricted parameter | `400` | `calendar` | `syncTokenWithRequestRestrictions` | we built the request wrong → `fatal` |
 *
 * **A classifier that watches only `410` misfiles both `400`s**, and the two `400`s are the free
 * guardrail in the set: Google diagnoses our own request-construction bug explicitly instead of
 * tolerating it. That is the sharp contrast with the parameter that is *not* on the restricted list —
 * `singleEvents`, which Google tolerates in **total silence** while the two arms return the same
 * events under different `id`s. **A change to `singleEvents` must therefore invalidate the cursor**
 * when widening the range. The reason is our own object identity rather than Google's
 * behaviour. Under `alwaysFull` there is no cursor to invalidate today, which is exactly why the
 * sentence is written here for whoever adds one.
 *
 * All four rungs land on `fatal` in this build: the first has no arm, the second falls through the
 * `410` block's default, and the two `400`s are row 20.
 */

/**
 * ⚠⚠ **`forbidden` is dead vocabulary for Calendar, for the second Source running and for two
 * independent reasons** [27 §7].
 *
 * No arm above returns it and none may be added. It means *the object exists, we could not see it
 * this time, and something might change that* — a per-item refusal costing the read its deletion
 * permit while the crawl continues. Both preconditions fail:
 *
 * - **There is no `object-metadata` place.** `events.get` is a strict parameter subset of
 *   `events.list` and returns the same resource, so there is no request whose refusal is about an
 *   event's *record* rather than its content [{@link calendarRequestScope}].
 * - **There is no permission `403` to refuse with.** *"None of them. Calendar documents no permission
 *   `403` whatsoever."* Drive's one surviving `forbidden` caller is `DriveAncestry.#folder` stepping
 *   over an unreadable folder; Calendar has no ancestry, and a calendar it cannot read answers
 *   **`404`**, which is row 17.
 *
 * ⚠ Recorded because it is now a pattern rather than an accident: two of three providers cannot reach
 * the eighth outcome, and its only live instance in the built catalog is one Drive call site.
 *
 * ⚠ **`unretrievable` is *not* one of the absences**, however much it reads like one for a Source
 * with no per-object content call: row 1 is a live transport trigger whose trigger is a **listing**,
 * and row 18 is the positional rule with an empty domain.
 *
 * ⚠ **Insufficient **scope** has no row either.** A Connection holding only `calendar.events.readonly`
 * cannot list calendars at all, and what the wire answers is [UNCONFIRMED] — the captures were taken
 * under `calendar.readonly` and could not settle it. The pre-attach granted-scope check is the
 * sole defence, because the error will not be self-describing. If a capture ever shows a `403`, this
 * file needs a **fourth** pre-position exclusion and nothing else.
 */
