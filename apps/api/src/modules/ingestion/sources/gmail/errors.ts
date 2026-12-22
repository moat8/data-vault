import { ConverterRefused, ConverterUnavailable } from "../../../../platform/converter/index.js";
import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";

/**
 * **Gmail's errors, mapped into the runtime's closed vocabulary**.
 *
 * ## The row this file exists for
 *
 * Gmail returns per-minute quota exhaustion as a `403` carrying **no `errors[]` array and no `reason`
 * field at all** — only `error.message`. Observed in production on 2026-07-31, verbatim:
 *
 * ```json
 * {"error": {"code": 403, "message": "Quota exceeded for quota metric 'Queries' and limit
 *  'Previous quota: Units per minute per user' of service 'gmail.googleapis.com' for consumer
 *  'project_number:707598577964'"}}
 * ```
 *
 * Not rare: in the one window where logs survived, **242 threads were lost and 226 of them went to
 * quota 403s**. Drive's throttle exclusion is keyed on `error.errors[0].reason`, so for Gmail it
 * falls through — and then position decides, which is a catastrophe in all three directions. On a
 * `threads.get` the refusal becomes `unretrievable`: *mail we merely went too fast to fetch, recorded
 * as mail that can never be fetched.* On a listing it becomes `fatal`, on every pulse, for as long as
 * the mailbox is bigger than a minute's quota. And classified charitably as `itemGone` it lands in
 * `PERMISSIVE_SKIPS`, does not downgrade coverage, and **the next full read deletes the mail** —
 * which is the prototype's 780 destroyed artifacts arriving through a different door.
 *
 * The one classification that is right costs a 60-second bucket pause and one of five attempts.
 *
 * ## Branch on the access first, then on the place — never on a `404`'s reason
 *
 * Is it a refusal of the account's *rate*; is it a refusal of the *application* by the account's
 * domain; and only then, place it. Excluded *before* position, never *by* position, because position
 * is a property of the request **we** made and not of the answer we got — which is word for word
 * `source-outcome.ts`'s `READ_WIDE_OUTCOMES` reasoning, one layer earlier.
 *
 * ⚠ **The tooth on step 1, and it is what stops the fix-per-reason treadmill**: the set of `403`s
 * excluded before position may only ever grow with conditions about the **access** — a rate, a domain
 * policy — and **never** with one about an **object**.
 *
 * And Gmail partially inverts Drive's maxim *"branch on `reason`, never on status"*: Gmail's
 * Resolve-errors page prints verbatim bodies for 400, 401, 403 and 500, and for **404** prints one
 * summary-table row and nothing else. So for a `404` this classifier branches on **call site alone**
 * — see the `404` arm.
 *
 * ## The prototype's warning, and the test that answers it
 *
 * Its Gmail retry passed a bare callable as tenacity's `retry=` condition, which tenacity invoked
 * with a `RetryCallState` instead of the exception — *"so it always returned `False` and nothing ever
 * retried"*. **A retry policy that is never exercised looks exactly like one that works**, and it
 * survived two years and a code review.
 *
 * `test/gmail-classifier.test.ts` holds every row below, which is the **vocabulary**. The
 * **reaction** is held next door and by name, because the reaction is precisely the half a dead
 * predicate passes: `test/gmail-read.test.ts`'s *"reaches throttled for the production quota 403,
 * which carries no errors[] at all"* proves a refusal raised inside the census walk arrives at this
 * function, and `test/gmail-source.test.ts`'s *"pauses the quota bucket on the 403 that carries no
 * `errors[]`"* proves the runtime then pauses the bucket for the whole 60 seconds and completes the
 * read.
 *
 * ## ⚠⚠ This function may not throw, and the two guards below are what makes that true
 *
 * It is called **inside** the runtime's `catch` (`source-runtime.ts`), so a throw here does not fail
 * one read — it escapes `read()` entirely, `RefreshService` files it as an infrastructure failure and
 * rethrows after the loop, and **the whole Vault refresh job dies without stamping
 * `last_read_failed_at`**: every pulse, forever, with the dashboard still ranking the Connection
 * healthy. Two written contracts say so in as many words (`source-outcome.ts`'s `ErrorClassifier`,
 * `source-runtime.ts`'s classifier note), and the way to keep them is stated once here and obeyed at
 * every field read below: **the body is attacker-shaped JSON and nothing in it may be assumed to have
 * the type this file's interface declares.** `{"error":{"code":403,"message":42}}` is a legal JSON
 * body and was a `TypeError` on `detail.includes(…)` until 2026-08-07.
 */

/** The legacy envelope, as much of it as a classifier may rely on. Gmail's is Drive's. */
interface GoogleErrorBody {
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
    readonly errors?: readonly { readonly domain?: string; readonly reason?: string; readonly message?: string }[];
  };
  /** `{"error":"invalid_grant","error_description":"…"}` — OAuth's flat form, not Gmail's. */
  readonly error_description?: string;
}

/**
 * The documented throttling reasons.
 *
 * ⚠ **`dailyLimitExceeded` is `throttled` here and was `fatal` in the prototype, and the divergence
 * is deliberate**. The prototype refused day-scoped wording outright because
 * *"a daily limit is not cleared by waiting 60 seconds"* — and that reason does not transfer, because
 * **its reaction was an unbounded tenacity retry that would have burned the rest of the day and ours
 * is not**. `throttled` here means: pause the bucket 60 s, consume one of five attempts. A daily
 * exhaustion therefore costs ~4 further requests and ~4 minutes before the read fails cleanly,
 * deletes nothing, and leaves the Connection `active` for the next pulse — while `fatal` would fail
 * the read *and* throw away the bucket pause that keeps a sibling read on the same quota from
 * spending into an exhausted day.
 */
const THROTTLED = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);

/**
 * ⚠⚠ **The concession to string matching, made plainly, and what makes it acceptable anyway**.
 *
 * §4.1.1 exists to refuse completing a taxonomy by reading error strings. This is not a different
 * *kind of string*, it is a different *kind of list*. A reason name is a member of an **open set** —
 * one name invented per condition, every new member costing a release, which is the failure that
 * section is named after. This is the prefix of **one machine-generated sentence** emitted by shared
 * Google infrastructure with slots for metric, limit, service and consumer. Matching it is
 * recognising a *format*, not enumerating a *set*, and a format cannot grow a member.
 *
 * The failure directions are opposite too: a missed reason name costs a user their whole Vault until
 * a release ships; a false quota match costs a 60-second pause and four wasted requests — the
 * cheapest wrong answer anywhere in this file.
 *
 * ⚠ **The preamble and only the preamble.** The prototype's `_is_google_quota_403` is the precedent,
 * and it also required a short-window limit; that half is deliberately **not** copied. A day-scoped
 * quota `403` failing this matcher would fall through to position and become `unretrievable` on a
 * `threads.get` — the exact catastrophe the matcher exists to prevent, arriving through the matcher.
 * Matching more of the sentence (metric, limit, service, consumer) is the open set again: those are
 * precisely the parts that vary.
 */
const QUOTA_PREAMBLE = "Quota exceeded for quota metric";

/**
 * ⚠⚠ **Where a Gmail request sits — two values, and the absence of a third is a finding**.
 *
 * Every read call is `https://gmail.googleapis.com/gmail/v1/users/{userId}/…`.
 *
 * | Call | Path shape | Scope |
 * |---|---|---|
 * | `users.getProfile` | `/users/{id}/profile` | `connection` |
 * | `users.labels.list` | `/users/{id}/labels` | `connection` |
 * | `users.messages.list` | `/users/{id}/messages` | `connection` |
 * | `users.drafts.list` | `/users/{id}/drafts` | `connection` |
 * | `users.threads.get` | `/users/{id}/threads/{threadId}` | `object-content` |
 * | `users.messages.get` | `/users/{id}/messages/{msgId}` | `object-content` |
 * | `users.messages.attachments.get` | `/users/{id}/messages/{msgId}/attachments/{attId}` | `object-content` |
 * | anything unparseable or unrecognised | — | `connection`, which is the loud end |
 *
 * ⚠ **`users.threads.get` is this Source's only per-object call** [`gmail-api.ts`, `extractor.ts`] —
 * a thread is the object, and one call returns the whole conversation at a flat 40 units. The **two**
 * object rows below it, `messages.get` and `messages.attachments.get`, are calls this Source does not
 * make (`gmail-api.ts` says why for each), and they are placed anyway: a scope function that answered
 * `connection` for `messages.get` would make a later reader's first per-message call silently
 * Connection-fatal. So it is
 * `connection` by the same rule and by the default.
 *
 * ## Gmail has no `object-metadata` place, and the reason is not an omission
 *
 * Drive's split exists because `files.get` and `files.get?alt=media` are two different requests to
 * two different URLs for the same object — one for its record, one for its bytes. Gmail's
 * `format=metadata` is *the same method at the same URL* with a query parameter, and Google prices it
 * identically: `threads.get` costs 40 units whatever the `format`. **A provider that
 * charges one price for one call is telling us it is one operation.** Modelling it as two places
 * would be our fiction, and a consequential one — it is exactly the place where a `403` costs the
 * read its deletion permit.
 *
 * ⚠ **Consequence, and it is a finding rather than a detail: `forbidden` is dead vocabulary for
 * Gmail.** Drive needed `object-metadata` for exactly one caller — `DriveAncestry.#folder` stepping
 * over an unreadable folder without failing the crawl. Gmail has no ancestry, no folders and no
 * per-object ACL: *"A mailbox has one owner and no ACL … there is no un-share"*. There
 * is no Gmail request that can be refused for one object while the mailbox remains readable, so no
 * arm below can return `forbidden` and none should be added. See the commented absence at the foot of
 * this file.
 *
 * ## Two copies of this rule, and the second one is the argument that a third should not be
 *
 * `driveRequestScope` encodes a Sheets-versus-Drive host distinction, an `alt=media` query check and
 * an ordering argument about `spreadsheets.get` with no Gmail analogue, and it returns **three**
 * values where this returns two. A shared `requestScopeOf(url, rules)` would have to be generic over
 * the scope *set*, at which point it is the function each plugin already writes plus a framework to
 * carry it — and the thing genuinely shared is the **rule**, not the matcher: which URL is one
 * object's bytes is provider knowledge, while *what a refusal
 * there means* is runtime policy and lives in the ADR and in `source-outcome.ts`'s header. **The
 * tooth**: Calendar is the third `requestScopeOf`; if it is also URL-shaped, extract then, with three
 * instances to generalise from.
 *
 * ⚠ **The tooth fired, and the answer is *no* — written here rather than left to silence**. `calendarRequestScope` is the third, it **is**
 * URL-shaped, and it is still three copies. With three instances to generalise from, what actually
 * repeats is five lines — `new URL()` in a `try`, defaulting to `connection` — and *that default* is
 * the runtime policy worth sharing, which is already shared, in prose,.1 and in
 * `source-outcome.ts`'s header. Everything that differs is a regex. Drive returns **three** scope
 * values, Gmail and Calendar two, so a shared `requestScopeOf(url, rules)` would have to be generic
 * over the scope *set*. **A fourth Source does not re-open this by silence**: it re-opens it only if it
 * brings something the three do not have — a scope set identical to one of these *and* a matcher
 * that is not a regex over `url.pathname`.
 */
export type GmailRequestScope = "object-content" | "connection";

export function gmailRequestScope(rawUrl: string): GmailRequestScope {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "connection";
  }
  const path = url.pathname;

  // `…/messages/{msgId}/attachments/{attId}` — one attachment's bytes. Tested first because the
  // shorter pattern below would otherwise not match it at all and it would fall to `connection`.
  if (/\/users\/[^/]+\/messages\/[^/]+\/attachments\/[^/]+$/.test(path)) return "object-content";
  // `…/threads/{id}` and `…/messages/{id}` — one object. `encodeURIComponent` leaves no raw `/` in an
  // id, so a trailing segment is always exactly one id, and the listings (`…/threads`, `…/messages`)
  // do not match.
  if (/\/users\/[^/]+\/(?:messages|threads)\/[^/]+$/.test(path)) return "object-content";

  return "connection";
}

/**
 * ⚠⚠ **The cast to {@link GoogleErrorBody} is a *hope*, and this function is what makes it safe.**
 *
 * `error.response.json()` answers `unknown` and the interface above describes what Google's own pages
 * print — not what arrived. Every field read below therefore passes through here, because a body is
 * the one input to this file that a **stranger** can shape: it is whatever bytes came back from a
 * host, parsed. `{"error":{"code":403,"message":42}}` costs nothing to send and used to reach
 * `detail.includes(QUOTA_PREAMBLE)` as a number, which is a `TypeError` thrown from inside the
 * runtime's `catch` — see this file's header for what that costs a Vault.
 *
 * Non-string ⇒ `undefined` ⇒ the caller's fallback, which is always a string this process produced.
 * The refusal is silent on purpose: a body we cannot read is exactly the case where the classifier
 * must still answer, and `fatal` is the honest answer it falls through to.
 */
function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Reads the reason out of whichever of the two envelopes arrived, or `undefined`. */
function reasonOf(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const shaped = body as GoogleErrorBody & { readonly error?: unknown };
  // The token endpoint's flat form: `error` is a *string*, not an object.
  if (typeof shaped.error === "string") return shaped.error;
  // ⚠ `Array.isArray` and not `errors?.[0]`: a JSON `"errors": "quota"` indexes to the *character*
  // `"q"`, and a reason nobody sent would then be compared against `THROTTLED`. Wrong rather than
  // merely unlucky, and free to refuse here.
  const errors = (shaped as GoogleErrorBody).error?.errors;
  return Array.isArray(errors) ? stringOf(errors[0]?.reason) : undefined;
}

function messageOf(body: unknown, fallback: string): string {
  if (body === null || typeof body !== "object") return fallback;
  const shaped = body as GoogleErrorBody;
  return stringOf(shaped.error?.message) ?? stringOf(shaped.error_description) ?? fallback;
}

/**
 * ⚠⚠ **`Retry-After` is admitted only as a *positive, finite* number of seconds**.
 *
 * It read `seconds >= 0`, and **`Number("") === 0`** — so an empty, whitespace-only or literally
 * zero header produced `retryAfterMs: 0`, which is the one value that turns the provider's *stop*
 * into a **hot retry**: `#pauseThrottled` pauses the bucket until `now`, which is not a pause, and
 * `retry-policy.ts` prefers the provider's own number outright and answers `delayMs: 0`, which is not
 * a wait. Gmail is the Source that actually sends this header, and a provider that says *stop* being
 * answered with an immediate re-request is the prototype's 429 storm written into our own code.
 *
 * A malformed header is therefore treated exactly as an **absent** one — `undefined`, so the
 * outcome carries no `retryAfterMs` at all and the runtime's `DEFAULT_THROTTLE_PAUSE_MS = 60_000`
 * takes it. That default is the prototype's hard-won number and is strictly the safer of the two
 * answers, which is why guessing is not needed here.
 */
function retryAfterMsOf(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/**
 * The eighteen rows, in that ticket's own branch order. **The order is the
 * classifier**: every step below is load-bearing against a specific way a later reader would get it
 * wrong, and each carries its argument where the branch is rather than in a note somewhere.
 */
export function classifyGmailError(error: unknown): SourceOutcome {
  // ⚠ **An `ObjectReadFailure` is classified by what is inside it**.
  //
  // It is transcribed from `classifyDriveError`, where it is what lets
  // an Extractor wrap a per-object failure so a skip can name the thread it stepped over. The two
  // runtimes that call `fetchObject` disagree about the wrapper: the census path unwraps before
  // classifying, and `#fetchObjects` — the addressed read a Device's Buffer miss reaches — hands the
  // wrapper straight to this function. Without this line that second path answers `fatal` for every
  // wrapped error, so one deleted thread would fail a whole addressed read instead of skipping one
  // object. Idempotent, so unwrapping twice is a no-op rather than a second meaning.
  if (error instanceof ObjectReadFailure) return classifyGmailError(error.failure);

  // ⚠ **The browse tree's *gone*, and it is a class rather than a `404` for a reason the table above
  // states**.
  //
  // Those describe answers Gmail gives, and this describes an answer
  // it cannot give. And the census, before it walks membership. learns that a
  // label is gone by not finding it in
  // `labels.list`, which is a **200**, and the only per-label endpoint that could 404 is
  // `/users/{id}/labels/{labelId}`. Nothing
  // in the placement rule is bent to accommodate that: a labels call **is** a listing, and the class is
  // how a plugin says *this one id is gone* without pretending an object call was made. Drive's
  // {@link DriveObjectTooLarge} is the same shape — a plugin-raised fact its own classifier answers
  // for [`google-drive/errors.ts`].
  if (error instanceof GmailAttachmentHtmlResponse) return { kind: "unretrievable", code: "refused_by_source", reason: error.message };
  if (error instanceof GmailAttachmentInvalid) return { kind: "retry", reason: error.message };
  if (error instanceof GmailAttachmentTooLarge) return { kind: "unretrievable", code: "too_large", reason: error.message };
  if (error instanceof ConverterRefused) return { kind: "unretrievable", code: "refused_by_source", reason: error.message };
  if (error instanceof ConverterUnavailable) return { kind: "retry", reason: error.message };

  if (error instanceof GmailLabelGone) return { kind: "itemGone", reason: error.message };

  // ⚠⚠ **Row 1, and it is `unretrievable`'s one *live* Gmail trigger**.
  //
  // Ours before Google's: the transport's own 32 MiB ceiling (`transport.ts`), thrown while streaming
  // and carrying no URL, so it cannot be placed the way a `403` is placed below. It does not need to
  // be — a Gmail *listing* returns ids and stubs at `maxResults=500` and cannot approach 32 MiB, so a
  // response that does is a **content** response by construction (Drive's argument, with Gmail's
  // numbers).
  //
  // ⚠ **Drive's defence does not port, and that is what makes this arm load-bearing rather than a
  // formality.** Drive pre-checks `DriveFile.size` before fetching, because `files.list` carries the
  // size. **Gmail's listings carry ids and nothing else** — *"each thread resource does not contain a
  // list of messages"* — and `sizeEstimate` lives on a `Message` inside the very response we are
  // trying to bound. **Gmail cannot pre-check.** `ResponseTooLarge` after the fact is the only
  // defence, and the Extractor's answer to it is a second request at `format=metadata`, which is what
  // lets an oversized thread be *named* and therefore written down once instead of re-fetched on
  // every pulse forever.
  //
  // `SourceRegistry` refuses at boot any classifier that does not answer `unretrievable` here, so
  // this arm is not merely tested — a plugin without it does not register.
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
  const said = (outcome: string): string => `Gmail answered ${status} ${reason ?? "(no reason)"} — ${detail} [${outcome}]`;

  // Row 3. **`invalid_grant`, from `oauth2.googleapis.com` and not from Gmail.** The runtime
  // classifies renewal failures itself, so this is reached only if a token-endpoint body arrives
  // through a transport call; transcribed anyway, for the reason Drive transcribes it. ⚠ Gmail's own
  // clause on it: **a password change kills a refresh token carrying Gmail scopes**, so
  // for this Source it is a routine event rather than an exotic one.
  if (reason === "invalid_grant") return { kind: "needsReconnect", reason: said("needsReconnect") };

  // Row 4. `401 authError` covers *"expired or invalid"* **and** *"missing authorization for the
  // requested scopes"* — one status for two conditions, byte-identical to Drive's. `credentialStale`
  // is right for both: the runtime renews once and escalates a second occurrence to
  // `needsReconnect`, which is what a scope problem needs, since no refresh cures it.
  if (reason === "authError") return { kind: "credentialStale", reason: said("credentialStale") };

  // ── Step 4: the read-wide `403`s, excluded **before** position ────────────────────────────────
  //
  //  Position is a property of the request we made, not
  // of the answer we got: a statement about the *access* arrives at whatever call site the next
  // request happened to be made from.

  // Rows 5–7. Documented bodies. See {@link THROTTLED} for why `dailyLimitExceeded` is here and was
  // `fatal` in the prototype.
  if (reason !== undefined && THROTTLED.has(reason)) return { kind: "throttled", reason: said("throttled") };

  // ⚠⚠ **Row 8 — the row this file exists for.**
  //
  // A `403` with **no `reason` at all** whose message carries Google's quota preamble. Not documented
  // on any Google page: the *body* is empirical (production, 2026-07-31), the *condition* is Google's
  // own quota system. See {@link QUOTA_PREAMBLE} for the concession this makes to string matching and
  // for what bounds it.
  //
  // ⚠ **Reason first, message second, and the message is consulted only when there is no reason.**
  // A reason that is present and is not one of the three above **ends the test** — Google has already
  // said what this is, and a message matcher that second-guesses a named reason is a matcher that can
  // promote a permission refusal into a retry. That ordering is what the branch above being first
  // buys, and `test/gmail-classifier.test.ts`'s *"a 403 that names a reason is not second-guessed"*
  // is what holds it.
  if (reason === undefined && status === 403 && detail.includes(QUOTA_PREAMBLE)) {
    return { kind: "throttled", reason: said("throttled — Gmail's per-minute quota, which carries no reason") };
  }

  // Row 9. *"The domain administrators have disabled Gmail apps"* is a statement about the
  // Connection whatever call catches it — the resolution is a conversation with an admin, which no
  // retry, no renewal and no per-object skip reaches. Filing it as 100 000 per-message skips is what
  // `READ_WIDE_OUTCOMES`' header warns against. It was in Drive's `FORBIDDEN` set until 2026-08-07
  // and being there was a live defect. this Source is written after the amendment and never had it.
  if (reason === "domainPolicy") {
    return { kind: "fatal", reason: said("fatal — the account's domain has disabled Gmail apps") };
  }

  // Row 10. A `429` is a **different family** from the `403`s and Google's own page says so: daily
  // per-user limits, **bandwidth**, or a **per-user concurrent request limit**.
  if (status === 429) {
    // ⚠ **`retryAfterMs` is reachable for Gmail, and this is the one arm that may populate it**.
    //
    // Drive's identical extraction is labelled *"in case Google ever starts sending one"*, because
    // `Retry-After` is verified absent from both its pages. Gmail is materially different twice:
    // its own prose promises *"a time to retry"* **twice** without naming a header, and it was
    // **[OBSERVED]** — six threads in the 2026-07-31 window carried an explicit `Retry after 30.0s`
    // that the prototype parsed from Google's own header and then discarded. One incident, no Google
    // page, so: observed rather than documented, and the code depends on neither.
    //
    // ⚠ **And it belongs here and not on the quota `403` above, which carries no such hint.** The
    // numbers work out on their own and the comment exists so nobody "fixes" one of them: a `429`
    // carrying 30 s pauses 30 s, which is right because that window is bandwidth or concurrency; the
    // quota `403` carries nothing and falls to `DEFAULT_THROTTLE_PAUSE_MS = 60_000`, which is the
    // prototype's hard-won number, arrived at because *"a 30-second wait can land back inside the
    // same minute"*. Two windows, two waits, already built.
    //
    // ⚠ **A zero or malformed header is an absent one** — see {@link retryAfterMsOf}, which is where
    // the arithmetic and the reason for refusing `0` live.
    const retryAfterMs = retryAfterMsOf(error.response.headers["retry-after"]);
    return {
      kind: "throttled",
      reason: said("throttled"),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }

  // ⚠⚠ **Rows 11–13: a `404` is placed by call site alone, and by nothing else.**
  //
  // **Do not "improve" this into a reason check.** The field a later reader will reach for is
  // `error.errors[0].reason` and the value they will guess is **`"notFound"`** — Drive's, documented,
  // real, and one line away in a sibling plugin. For Gmail it would never fire: the Resolve-errors
  // page prints verbatim bodies for 400, 401, 403 and 500 and for **404** prints one summary-table
  // row, so a reason check here is a check against a field no Google page has ever shown to exist for
  // this status. The branch would fall through to `fatal`, every pulse would die, **and it would look
  // correct in review** — which is the prototype's dead retry predicate, the thing that survived two
  // years and a code review.
  //
  // The deeper reason it is call site and not a body field: **a `404` is a statement about a name, and
  // which namespace the name was in is a property of the request.** A history call's 404 is about a
  // *position*; an object call's 404 is about an *object*. Nothing in a response can separate them,
  // because the response is answering *"I could not find what you named"* and only the caller knows
  // what kind of thing it named.
  //
  // ⚠ **`cursorInvalid` has no Gmail caller, and its absence is a commented one rather than a silent
  // one**. The rule that produced it is right and is written above:
  // a `404` from `history.list` means a `startHistoryId` outside the retention window and the client
  // must perform a full sync. **This plugin never calls `history.list`** — the stored `historyId` is a
  // quiescence token compared for equality against `getProfile` [`gmail-api.ts`] — so no request it
  // makes can produce that outcome, and a branch for it would be a branch that can never fire. A
  // history path therefore lands on the `connection` arm below and answers `fatal`, which is the loud
  // end. A later reader who reintroduces `history.list` — Calendar's author copying this file, a
  // Gmail change — must find the reasoning here rather than re-derive it, and must add the arm rather
  // than assume it exists.
  //
  // **Both misreads, priced, because the asymmetry is what decides the default.** A `cursorInvalid`
  // misread as `itemGone` skips, continues, records no cursor — and the dead position stays in the
  // column **forever**, so every later read chooses `incremental`, 404s, skips, and reports success
  // while the mailbox silently stops updating. An `itemGone` misread as `cursorInvalid` discards the
  // position and re-invokes the Extractor in full mode *inside the same read*: ~2.0 M quota units and
  // ~5.6 hours for a 100 000-message mailbox, once. Silent-and-permanent is the permissive direction;
  // expensive-and-loud is the strict one. So an unplaceable URL answers `connection` and a `404`
  // there is `fatal` — louder than either misread.
  //
  // The 404 body is [UNCONFIRMED] and one live capture is owed before ship**. if the body carries a discriminating reason, the call-site branch **stays** and the reason
  // becomes a cross-check that *logs a disagreement*, never a replacement. A reason that exists today
  // can be removed tomorrow; the call site cannot.
  if (status === 404) {
    if (gmailRequestScope(error.request.url) === "object-content") {
      // Row 12. Gmail distinguishes permanent deletion from trashing by construction,
      // so unlike Drive this is not ambiguous. only the
      // absence of an object from a `full-connection` read removes a Manifest row.
      return { kind: "itemGone", reason: said("itemGone") };
    }
    // Row 13. A refusal on a listing is not a fact about an object, and this is also the safe landing
    // for a URL the scope function cannot place.
    return { kind: "fatal", reason: said("fatal") };
  }

  // ── Step 7: the positional `403`, which is §4.1.1's rule with an empty domain ─────────────────
  if (status === 403) {
    if (gmailRequestScope(error.request.url) === "object-content") {
      // ⚠⚠ **Row 14 — no *known* Gmail trigger, and that is not the same thing as dead.**
      //
      // Nothing is wired to a speculative condition here: this is §4.1.1's general rule, and the rule
      // simply has no documented Gmail instance. It earns its place by what it does to the *next*
      // undocumented Gmail `403` on a `threads.get` — it costs one thread's body instead of ending
      // every read of the Connection, which is precisely what the positional rule bought for Drive
      // when `cannotExportFile` arrived on the second live object nobody had ever seen.
      //
      // **Distinguish this from Drive's `cursorInvalid` row, which *is* a guess.** That one is wired
      // to a condition Drive states does not exist. This one is wired to no condition at all: it is
      // the fall-through of a rule, and its emptiness is a fact about Gmail's documentation rather
      // than a defensive bet.
      //
      // `refused_by_source` and never `too_large`: `too_large` tells a person to go and split
      // something, and the only Gmail refusal that is genuinely about size is row 1, which is our own
      // transport's and is classified above.
      return { kind: "unretrievable", reason: said("unretrievable"), code: "refused_by_source" };
    }
    // Row 15.
    return { kind: "fatal", reason: said("fatal") };
  }

  // ⚠⚠ **Row 16 — `400` is `fatal`, always, and Drive's defensive `badRequest`-on-the-cursor-call row
  // is deliberately absent**. Recorded rather than silently omitted, because a silent omission
  // is unreviewable: a reviewer diffing the two classifiers sees a missing branch and cannot tell
  // *considered* from *forgotten*, which is the same defect class as the prototype's dead predicate.
  //
  // **The difference, not the divergence.** Drive maps a `400 badRequest` on `changes.list` to
  // `cursorInvalid` as a **guess wired to a condition Drive states does not exist** (*"the page token
  // doesn't expire"*). **Gmail's condition exists and has a different status**: an out-of-range
  // `startHistoryId` is a documented `404`. Importing the guess would give Gmail an undocumented `400`
  // handler beside its documented `404` one, and the `400` one fires on genuine client bugs — a
  // malformed `startHistoryId`, a bad `historyTypes`, a `maxResults` over 500 — turning each into a
  // full re-read of a mailbox that takes hours.
  //
  // A plugin may document **why it differs from a sibling plugin**. What it may not do is
  // document the general rule — *"branch on call site first"* is runtime policy and lives in the ADR
  // and in `source-outcome.ts`'s header.
  //
  // ⚠ **[UNCONFIRMED], and it is the one thing a live capture could change about this file**: Gmail
  // documents **no** distinct insufficient-scope error. `format=full` and `q` are
  // documented as unusable under `gmail.metadata` *behaviourally*, and nothing says what the wire
  // answers — `400 badRequest` and `403` are both plausible. So it has no row. if a capture shows a `403` on `threads.get`. this file needs a **fourth** pre-position exclusion and nothing else.

  // Row 17.
  if (status >= 500 && status <= 599) return { kind: "retry", reason: said("retry") };

  // Rows 16 and 18: everything unrecognised, loudly.
  return { kind: "fatal", reason: said("fatal") };
}

/**
 * **A label the mailbox no longer has**, answered `itemGone` above.
 *
 * ⚠ **Two raisers, and the second is a wrong-deletion guard rather than a browse answer.** The
 * selection tree raises it for a node a client asked about; the **census** raises it for a selected
 * label that has left `labels.list`, before it walks membership — because a membership listing
 * filtered by a deleted label may answer `200` with nothing, which would be a *complete* census over
 * an empty corpus and would take the whole Connection off every Device
 * [`extractor.ts`, `#requireEverySelectedLabel`]. In the census's mouth `itemGone` is not a skip that
 * continues: it escapes the whole walk, so `#censusOnce` constructs no census, `read()` files the
 * label in `skipped` and fails the read, and nothing is deleted.
 *
 * A class rather than a synthesised `HttpResponseError`, and that is the whole point: fabricating a
 * `404` against a URL we never requested would make this file's *placed by call site alone* rule read
 * as satisfied by a request that does not exist, and the next reader would believe Gmail 404s on a
 * label. It does — on `users.labels.get`, which this Source does not call, and which the scope table
 * places at `connection` anyway. The honest statement is *the listing did not contain this id*, which
 * is what this class carries.
 *
 * `itemGone` and not `forbidden`: the two skipping outcomes both reach `unresolvable` at the browse
 * route, and `forbidden` is dead vocabulary for Gmail for the reason declared below.
 */
export class GmailLabelGone extends Error {
  constructor(labelId: string) {
    super(`the mailbox has no label ${labelId}`);
    this.name = "GmailLabelGone";
  }
}

/**
 * ⚠⚠ **`forbidden` is dead vocabulary for Gmail, and this comment is the declaration**.
 *
 * No arm above returns it and none may be added. The outcome means *the object exists, we could not
 * see it this time, and something might change that* — a per-item refusal that costs the read its
 * deletion permit and lets the crawl continue. Two things have to be true for it to be reachable and
 * neither is:
 *
 * - **There is no `object-metadata` place.** `format=metadata` is the same method at the same URL at
 *   the same price [`gmailRequestScope`], so there is no request whose refusal is about one object's
 *   *record* rather than its content.
 * - **There is no per-object ACL.** *"A mailbox has one owner and no ACL … there is no un-share"*. There is no Gmail request that can be refused for one object while the mailbox
 *   stays readable — a refusal that reaches one message reaches all of them, which is a statement
 *   about the Connection and is answered `fatal` above.
 *
 * Written down rather than left absent because **absence and oversight are indistinguishable unless
 * somebody says which one it is**. `test/gmail-classifier.test.ts` pins it as deliberate rather than merely untested.
 *
 * ⚠ **The two Drive asymmetries this inverts, so the pair is legible from either side**. `cursorInvalid` is Drive's dead entry and was to be Gmail's live one.
 * And `unretrievable` is **not** dead here, however much the research's *"looks like dead vocabulary
 * for Gmail"* suggests it: it has a live transport trigger and a positional arm, and both are above.
 */

export class GmailAttachmentInvalid extends Error {
  constructor() { super("Gmail attachment payload is malformed or inconsistent"); }
}
export class GmailAttachmentTooLarge extends Error {
  constructor() { super("Gmail attachment exceeds the 23 MiB decoded bound"); }
}


/** An HTML login/error page is a content refusal, never original-file exclusion evidence. */
export class GmailAttachmentHtmlResponse extends Error {
  constructor() { super("Gmail attachment HTTP response is HTML"); }
}
