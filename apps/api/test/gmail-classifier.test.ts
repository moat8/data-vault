import { describe, expect, it } from "vitest";
import { ObjectReadFailure, type SourceOutcome } from "../src/modules/ingestion/source-outcome.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { classifyGmailError, gmailRequestScope } from "../src/modules/ingestion/sources/gmail/errors.js";
import { HttpResponseError, MAX_RESPONSE_BYTES, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { GMAIL_QUOTA_403_MESSAGE } from "./support/fake-gmail.js";
import { aTestPlugin } from "./support/source-plugin.js";

/**
 * **The Gmail classifier, row by row**.
 *
 * Three things are asserted here and each fails differently in production:
 *
 * 1. **Every row of the eighteen-row table.** The one classification that is right costs a 60-second
 *    bucket pause; every wrong one is catastrophic in its own way — `unretrievable` is permanently
 *    undeliverable mail, `fatal` is a dead Connection on every pulse, `itemGone` is a permissive skip
 *    that lets the next full read **delete** the mail.
 * 2. **The branch order**, because the order *is* the classifier: a throttle excluded *after* position
 *    is a throttle that becomes whatever the call site happened to be.
 * 3. **The three absences, pinned as deliberate.** `forbidden`, `cursorInvalid` and Drive's defensive
 *    `400 badRequest`-on-the-cursor-call row are all missing on purpose, and *"absence and oversight
 *    are indistinguishable unless somebody writes down which one it is"*  — a test is the form
 *    of writing it down that a later edit cannot quietly disagree with.
 *
 * The read-path half — that a quota `403` is *retried* and that the bucket actually *pauses* — is
 * `gmail-read.test.ts`'s, and it is the half the prototype's dead retry predicate proves is needed:
 * **a retry policy that is never exercised looks exactly like one that works.**
 */

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

/**
 * ⚠ **Every one of these takes a URL, and that is load-bearing rather than decorative.** A `403` and
 * a `404` mean different things at different places, so a classifier test that did not say *where*
 * would be asserting about a rule that does not exist. The default is a **listing**, the loud end.
 */
const PROFILE_URL = `${BASE}/profile`;
const LABELS_URL = `${BASE}/labels`;
const LIST_URL = `${BASE}/messages?maxResults=500&includeSpamTrash=false`;
const LABEL_LIST_URL = `${BASE}/messages?maxResults=500&includeSpamTrash=false&labelIds=Label_12`;
const DRAFTS_URL = `${BASE}/drafts?maxResults=500`;
const THREAD_URL = `${BASE}/threads/thread-42?format=full`;
const THREAD_METADATA_URL = `${BASE}/threads/thread-42?format=metadata`;
const MESSAGE_URL = `${BASE}/messages/msg-7`;
const ATTACHMENT_URL = `${BASE}/messages/msg-7/attachments/att-1`;
/** ⚠ A URL this plugin never builds — see the `cursorInvalid` absence below. */
const HISTORY_URL = `${BASE}/history?startHistoryId=1000`;

const EVERY_LISTING = [PROFILE_URL, LABELS_URL, LIST_URL, LABEL_LIST_URL, DRAFTS_URL, HISTORY_URL];
const EVERY_OBJECT = [THREAD_URL, THREAD_METADATA_URL, MESSAGE_URL, ATTACHMENT_URL];

/** Gmail's legacy envelope, which is Drive's: `{error:{errors:[{reason}],code,message}}`. */
const gmailError = (status: number, reason: string, url = LIST_URL, message = reason): HttpResponseError =>
  new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(
      status,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ error: { errors: [{ domain: "global", reason, message }], code: status, message } })),
    ),
  );

/**
 * ⚠⚠ **The envelope with no `errors[]` and no `reason` — the body this whole file turns on.**
 *
 * Built the way production sent it and never with a constructed reason, because the entire defect was
 * a matcher keyed on a field this body does not have. A test that invented its own shape would have
 * agreed with the bug.
 */
const reasonlessError = (
  status: number,
  message: string,
  url = LIST_URL,
  headers: Record<string, string> = {},
): HttpResponseError =>
  new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(
      status,
      { "content-type": "application/json", ...headers },
      Buffer.from(JSON.stringify({ error: { code: status, message } })),
    ),
  );

const retryAfterOf = (outcome: SourceOutcome): number | undefined =>
  outcome.kind === "throttled" || outcome.kind === "retry" ? outcome.retryAfterMs : undefined;

/**
 * ⚠ **A body of *any* shape, because the two helpers above can only build well-formed ones.**
 *
 * Everything above sends a body whose `message` is a string and whose `errors` is an array, which is
 * what Google's pages print — and that is exactly the assumption the classifier used to make and a
 * stranger's response need not honour.
 */
const bodyError = (status: number, body: unknown, url = LIST_URL, headers: Record<string, string> = {}): HttpResponseError =>
  new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(status, { "content-type": "application/json", ...headers }, Buffer.from(JSON.stringify(body))),
  );

describe("gmailRequestScope — two values, and the absence of a third is the finding [18 §2a]", () => {
  it("places one object's content, and only ever by its URL", () => {
    // `threads.get` at **either** format, because Gmail's `format` is one method at one URL at one
    // price — which is why there is no `object-metadata` place to put the second one in.
    for (const url of EVERY_OBJECT) expect(gmailRequestScope(url), url).toBe("object-content");
  });

  it("places every listing on the Connection, including the calls this plugin does not make", () => {
    for (const url of EVERY_LISTING) expect(gmailRequestScope(url), url).toBe("connection");
  });

  it("answers `connection` for anything it cannot parse or does not recognise, which is the loud end", () => {
    for (const url of ["not a url", "https://gmail.googleapis.com/gmail/v1/users/me", "https://example.test/"]) {
      expect(gmailRequestScope(url), url).toBe("connection");
    }
  });
});

describe("the eighteen rows [18 §2c]", () => {
  it("row 1 — the transport's own 32 MiB ceiling is unretrievable, and the registry refuses a plugin that says otherwise", () => {
    // ⚠ `unretrievable`'s one **live** Gmail trigger. A listing at `maxResults=500` returns ids and
    // stubs and cannot approach 32 MiB, so a response that does is a content response by
    // construction — which is what lets this arm answer without a URL to place.
    //
    // ⚠ **And Drive's defence does not port**: `files.list` carries `size`, Gmail's listings carry
    // ids only, and `sizeEstimate` lives inside the very response we are bounding. Gmail cannot
    // pre-check, so this is the *only* defence.
    const outcome = classifyGmailError(new ResponseTooLarge(MAX_RESPONSE_BYTES));
    expect(outcome).toMatchObject({ kind: "unretrievable", code: "too_large" });

    // …**and the registry's boot probe, run rather than described.** This half of the title asserted
    // nothing until 2026-08-07, which is the same defect class as the arm it guards: a claim that
    // reads as covered. `#assertClassifierAnswers` hands a classifier the transport's own
    // `ResponseTooLarge` and refuses any answer that is not `unretrievable`, because `fatal` there
    // ends **every** read of the Connection over one object, permanently.
    // The plugin is spread rather than built by `aTestPlugin`, because that helper composes a
    // too-large arm over whatever classifier it is handed — which is exactly what must not happen
    // when the tooth itself is under test.
    const gmailShaped = { ...aTestPlugin(), errorClassifier: classifyGmailError };
    expect(() => new SourceRegistry().register(gmailShaped)).not.toThrow();

    const withoutTheArm = { ...aTestPlugin(), errorClassifier: (): SourceOutcome => ({ kind: "fatal", reason: "no arm" }) };
    expect(() => new SourceRegistry().register(withoutTheArm)).toThrow(/ResponseTooLarge/);
  });

  it("row 2 — anything that is not an HttpResponseError is fatal", () => {
    expect(classifyGmailError(new Error("a socket died")).kind).toBe("fatal");
    expect(classifyGmailError("a string nobody wrapped").kind).toBe("fatal");
  });

  it("row 3 — the token endpoint's flat envelope, which is not Gmail's", () => {
    // ⚠ Gmail-specific and worse for us than for Drive: **a password change kills a refresh token
    // carrying Gmail scopes**, so this is a routine event rather than an exotic one.
    const invalidGrant = new HttpResponseError(
      { method: "POST", url: "https://oauth2.googleapis.com/token" },
      toHttpResponse(400, {}, Buffer.from(JSON.stringify({ error: "invalid_grant", error_description: "Token revoked" }))),
    );
    expect(classifyGmailError(invalidGrant).kind).toBe("needsReconnect");
  });

  it("row 4 — 401 authError is credentialStale, which covers a missing scope too", () => {
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      expect(classifyGmailError(gmailError(401, "authError", url, "Invalid Credentials")).kind, url).toBe("credentialStale");
    }
  });

  it("rows 5–7 — the documented 403 throttles, excluded before position", () => {
    for (const reason of ["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]) {
      for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
        expect(classifyGmailError(gmailError(403, reason, url)).kind, `${reason} @ ${url}`).toBe("throttled");
      }
    }
  });

  it("⚠ row 7 — dailyLimitExceeded is throttled here and was fatal in the prototype, deliberately", () => {
    // The prototype refused day-scoped wording because *"a daily limit is not cleared by waiting 60
    // seconds"* — and **its reaction was an unbounded tenacity retry**. Ours is a 60 s pause plus one
    // of five attempts, so a daily exhaustion costs ~4 requests and ~4 minutes, then fails cleanly and
    // deletes nothing; `fatal` would fail the read too *and* throw away the pause that keeps a sibling
    // read on the same quota from spending into an exhausted day.
    expect(classifyGmailError(gmailError(403, "dailyLimitExceeded", THREAD_URL, "Daily Limit Exceeded")).kind).toBe("throttled");
  });

  it("⚠⚠ row 8 — the quota 403 that carries no reason at all, which is the row this classifier exists for", () => {
    // Observed in production 2026-07-31; **226 of 242 losses came through it**. Under the positional
    // rule alone it becomes `unretrievable` on a `threads.get` — mail we merely went too fast to
    // fetch, recorded as mail that can never be fetched — or `fatal` on a listing, on every pulse.
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      const outcome = classifyGmailError(reasonlessError(403, GMAIL_QUOTA_403_MESSAGE, url));
      expect(outcome.kind, url).toBe("throttled");
      // The refusal's own sentence survives into what an operator reads.
      expect(outcome.reason).toContain("Quota exceeded for quota metric");
    }
  });

  it("⚠ row 8 matches the preamble and not the whole sentence, and requires no short-window limit", () => {
    // The slots — metric, limit, service, consumer — are exactly the parts that vary, so matching
    // them would be the open set §4.1.1 exists to refuse. And the prototype's *extra* requirement, a
    // short-window limit, is deliberately not copied: a day-scoped quota `403` failing this matcher
    // falls through to position and becomes `unretrievable` on a `threads.get`, which is the exact
    // catastrophe the matcher exists to prevent, arriving through the matcher.
    const daily =
      "Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service " +
      "'gmail.googleapis.com' for consumer 'project_number:1'";
    expect(classifyGmailError(reasonlessError(403, daily, THREAD_URL)).kind).toBe("throttled");
    // Note the observed limit name in `GMAIL_QUOTA_403_MESSAGE` contains the literal
    // `"Previous quota:"` — a quota that had been administratively changed. The matcher must not care.
    expect(GMAIL_QUOTA_403_MESSAGE).toContain("Previous quota:");
  });

  it("⚠ a reasonless 403 whose message is *not* the quota sentence is placed, not throttled", () => {
    // The matcher recognises one generated format. Anything else is an ordinary `403` and goes back to
    // rows 14 and 15, which is the boundary that keeps the exclusion list from becoming a treadmill.
    expect(classifyGmailError(reasonlessError(403, "Something else entirely", THREAD_URL)).kind).toBe("unretrievable");
    expect(classifyGmailError(reasonlessError(403, "Something else entirely", LIST_URL)).kind).toBe("fatal");
  });

  it("row 9 — 403 domainPolicy is fatal wherever it lands, because it is about the access", () => {
    // *"The domain administrators have disabled Gmail apps"* — the resolution is a conversation with
    // an admin, which no retry, no renewal and no per-object skip reaches. Filing it as 100 000
    // per-message skips is what `READ_WIDE_OUTCOMES`' header warns against.
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      const outcome = classifyGmailError(gmailError(403, "domainPolicy", url, "The domain administrators have disabled Gmail apps."));
      expect(outcome.kind, url).toBe("fatal");
    }
  });

  it("⚠⚠ never throws, whatever the body's fields turn out to be typed as", () => {
    // **The classifier is called from inside the runtime's `catch`** (`source-runtime.ts`), so a
    // throw here does not fail one read: it escapes `read()`, `RefreshService` files it as an
    // infrastructure failure and rethrows after the loop, and the whole Vault refresh job dies
    // **without stamping `last_read_failed_at`** — every pulse, for ever, with the dashboard still
    // ranking the Connection healthy. Two written contracts say a classifier returns an outcome and
    // never throws (`source-outcome.ts`, `source-runtime.ts`), and until 2026-08-07 a body of
    // `{"error":{"code":403,"message":42}}` — which costs a stranger nothing to send — made
    // `detail.includes(…)` a `TypeError`.
    const misshapen: readonly unknown[] = [
      // The live one: a numeric `message`, reached by the quota matcher.
      { error: { code: 403, message: 42 } },
      { error: { code: 403, message: { text: "quota" } } },
      { error: { code: 403, message: null } },
      // `errors` that is not an array: `"quota"[0]` is the *character* `"q"`, which used to become a
      // reason nobody sent and be compared against the throttle set.
      { error: { code: 403, errors: "quota", message: "no" } },
      { error: { code: 403, errors: [{ reason: 7 }], message: "no" } },
      { error: { code: 403, errors: [null], message: "no" } },
      { error: { code: 429, errors: {}, message: "no" } },
      // The flat OAuth envelope, wrongly typed in both halves.
      { error: 404, error_description: 7 },
      { error: "invalid_grant", error_description: { why: "revoked" } },
      // And the shapes that are not the envelope at all.
      [], 42, "a string body", null,
    ];

    for (const body of misshapen) {
      for (const url of [THREAD_URL, LIST_URL]) {
        const where = `${JSON.stringify(body)} @ ${url}`;
        // The assertion is *an outcome came back*, not which one: what must never happen is a throw,
        // and `fatal` is the honest answer for a body this file cannot read.
        const outcome = classifyGmailError(bodyError(403, body, url));
        expect(typeof outcome.kind, where).toBe("string");
        expect(outcome.reason, where).toEqual(expect.any(String));
      }
    }

    // And the one that was live, placed rather than throttled: an unreadable message cannot carry the
    // quota preamble, so it falls through to position exactly as an unrecognised sentence does.
    expect(classifyGmailError(bodyError(403, { error: { code: 403, message: 42 } }, THREAD_URL)).kind).toBe("unretrievable");
    expect(classifyGmailError(bodyError(403, { error: { code: 403, message: 42 } }, LIST_URL)).kind).toBe("fatal");
  });

  it("row 10 — a 429 is throttled, and reads Retry-After opportunistically", () => {
    // ⚠ **[OBSERVED, not documented]**: six threads in the 2026-07-31 window carried an explicit
    // `Retry after 30.0s` that the prototype parsed from Google's own header and then discarded.
    // Gmail's prose promises *"a time to retry"* twice and names no header, so the code depends on
    // neither — it reads one if it arrives.
    const withHeader = classifyGmailError(reasonlessError(429, "Too many concurrent requests for user", LIST_URL, { "retry-after": "30" }));
    expect(withHeader.kind).toBe("throttled");
    expect(retryAfterOf(withHeader)).toBe(30_000);

    const without = classifyGmailError(reasonlessError(429, "Too many concurrent requests for user", THREAD_URL));
    expect(without.kind).toBe("throttled");
    expect(retryAfterOf(without)).toBeUndefined();
  });

  it("⚠⚠ row 10 — admits only a *positive* Retry-After, because `Number(\"\") === 0` and 0 is a hot retry", () => {
    // **The one extracted value that is worse than extracting nothing.** `retryAfterMs: 0` means the
    // runtime pauses the bucket until *now* — which is not a pause — and `retry-policy.ts` prefers
    // the provider's own number outright and answers `delayMs: 0` — which is not a wait. So a header
    // that is empty, blank, zero or negative would answer a provider saying **stop** with an
    // immediate re-request, which is the prototype's 429 storm written into our own code. The arm
    // admitted `seconds >= 0` until 2026-08-07, and `Number("")` is `0`.
    for (const header of ["0", "0.0", "", "   ", "-5", "not a number", "NaN", "Infinity"]) {
      const outcome = classifyGmailError(reasonlessError(429, "Too many requests", LIST_URL, { "retry-after": header }));
      expect(outcome.kind, header).toBe("throttled");
      // `undefined` and never `0`: absent and malformed are the same answer, so the runtime's
      // `DEFAULT_THROTTLE_PAUSE_MS` of 60 s takes it — the safer of the two by construction.
      expect(retryAfterOf(outcome), header).toBeUndefined();
    }

    // A real one still lands, including a sub-second one, because *positive* is the whole test.
    expect(retryAfterOf(classifyGmailError(reasonlessError(429, "…", LIST_URL, { "retry-after": "0.5" })))).toBe(500);
    expect(retryAfterOf(classifyGmailError(reasonlessError(429, "…", LIST_URL, { "retry-after": "30" })))).toBe(30_000);
  });

  it("⚠ the quota 403 never carries a retryAfterMs, so it falls to the 60 s default, deliberately", () => {
    // The two numbers are the two the prototype argued about, correctly assigned: a `429`'s window is
    // bandwidth or concurrency, so its 30 s is right; the per-minute quota's is a minute, so 60 s is
    // right — and *"a 30-second wait can land back inside the same minute"* is why. Nothing needs
    // changing; this assertion is what stops somebody "fixing" one of the two by reading the header
    // on the wrong arm.
    const quota = classifyGmailError(reasonlessError(403, GMAIL_QUOTA_403_MESSAGE, THREAD_URL, { "retry-after": "30" }));
    expect(quota.kind).toBe("throttled");
    expect(retryAfterOf(quota)).toBeUndefined();
  });

  it("row 12 — a 404 on one object is itemGone, and the branch is on call site alone", () => {
    // ⚠ **Do not "improve" this into a reason check.** The value a later reader will guess is
    // `"notFound"` — Drive's, documented, one line away in a sibling plugin — and for Gmail it would
    // never fire, because the Resolve-errors page prints a body for 400, 401, 403 and 500 and for 404
    // prints one table row. The branch would fall to `fatal`, every pulse would die, and it would look
    // correct in review. So: no reason at all, and it is still `itemGone`.
    for (const url of EVERY_OBJECT) {
      expect(classifyGmailError(reasonlessError(404, "Requested entity was not found.", url)).kind, url).toBe("itemGone");
      // …and a reason, whatever it says, changes nothing.
      expect(classifyGmailError(gmailError(404, "notFound", url)).kind, url).toBe("itemGone");
      expect(classifyGmailError(gmailError(404, "somethingGoogleInventedLastTuesday", url)).kind, url).toBe("itemGone");
    }
  });

  it("row 13 — a 404 on a listing, or on a URL that cannot be placed, is fatal", () => {
    // A refusal on a listing is not a fact about an object. `fatal` is louder than either 404 misread,
    // which is what decides the default: the silent, permanent, invisible failure is the permissive
    // direction and the expensive, loud, self-correcting one is the strict direction.
    for (const url of EVERY_LISTING) {
      expect(classifyGmailError(reasonlessError(404, "Not Found", url)).kind, url).toBe("fatal");
    }
    expect(classifyGmailError(reasonlessError(404, "Not Found", "not a url at all")).kind).toBe("fatal");
  });

  it("rows 14 and 15 — a surviving 403 is placed: unretrievable on content, fatal on a listing", () => {
    // ⚠ Row 14 has **no known Gmail trigger**, and that is not the same as dead: it is §4.1.1's rule
    // with an empty domain, and what it does is stop the *next* undocumented Gmail `403` on a
    // `threads.get` from ending every read of the Connection. `refused_by_source` and never
    // `too_large`, because `too_large` tells a person to go and split something.
    for (const url of EVERY_OBJECT) {
      expect(classifyGmailError(gmailError(403, "somethingGoogleInventedLastTuesday", url)), url).toMatchObject({
        kind: "unretrievable",
        code: "refused_by_source",
      });
    }
    for (const url of EVERY_LISTING) {
      expect(classifyGmailError(gmailError(403, "somethingGoogleInventedLastTuesday", url)).kind, url).toBe("fatal");
    }
  });

  it("row 16 — a 400 is fatal always, the history call included", () => {
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      expect(classifyGmailError(gmailError(400, "badRequest", url)).kind, url).toBe("fatal");
      expect(classifyGmailError(gmailError(400, "invalidArgument", url)).kind, url).toBe("fatal");
    }
  });

  it("row 17 — 5xx is retry", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyGmailError(gmailError(status, "backendError")).kind, String(status)).toBe("retry");
    }
  });

  it("row 18 — anything else is fatal, which is the one answer that must stay loud", () => {
    expect(classifyGmailError(gmailError(418, "iAmATeapot")).kind).toBe("fatal");
    expect(classifyGmailError(gmailError(451, "unavailableForLegalReasons", THREAD_URL)).kind).toBe("fatal");
  });
});

describe("the branch order, which is the classifier [18 §2b]", () => {
  it("⚠⚠ excludes a throttle *before* position, not *by* it", () => {
    // The amendment's whole content. Position is a property of the request **we** made, not of the
    // answer we got, so a statement about the access arrives at whatever call site the next request
    // happened to be made from. Both throttle forms, at the one place where getting it wrong writes
    // *this mail can never be fetched* into a person's Manifest.
    expect(classifyGmailError(gmailError(403, "userRateLimitExceeded", THREAD_URL)).kind).toBe("throttled");
    expect(classifyGmailError(reasonlessError(403, GMAIL_QUOTA_403_MESSAGE, THREAD_URL)).kind).toBe("throttled");
    expect(classifyGmailError(gmailError(429, "rateLimitExceeded", ATTACHMENT_URL)).kind).toBe("throttled");
  });

  it("⚠ does not second-guess a named reason with the message matcher", () => {
    // Reason first, message second, and the message is consulted **only** when there is no reason.
    // Google has already said what this is; a matcher that overrode a named reason is one that can
    // promote a permission refusal into a retry. A `403 domainPolicy` whose message also happens to
    // carry the quota preamble must still be `fatal`.
    const both = gmailError(403, "domainPolicy", THREAD_URL, `${GMAIL_QUOTA_403_MESSAGE} — and Gmail apps are disabled`);
    expect(classifyGmailError(both).kind).toBe("fatal");
    // The same in the other direction: a named throttle is not re-placed by the message.
    expect(classifyGmailError(gmailError(403, "rateLimitExceeded", THREAD_URL, "Rate Limit Exceeded")).kind).toBe("throttled");
  });

  it("puts the credential arms ahead of every status branch", () => {
    // A `401 authError` is `credentialStale` wherever it lands, and an `invalid_grant` arriving with a
    // `400` is `needsReconnect` rather than row 16's `fatal` — which is only true because both are
    // read from `reason` before any status is looked at.
    expect(classifyGmailError(gmailError(401, "authError", THREAD_URL)).kind).toBe("credentialStale");
    expect(classifyGmailError(gmailError(400, "invalid_grant", LIST_URL)).kind).toBe("needsReconnect");
  });

  it("classifies an ObjectReadFailure by what is inside it, idempotently", () => {
    // What lets an Extractor wrap a per-object failure so a skip can name the thread it stepped over.
    // The addressed read a Device's Buffer miss reaches hands the wrapper straight to this function;
    // without the unwrap it would answer `fatal` for every wrapped error, so one deleted thread would
    // fail a whole addressed read instead of skipping one object.
    const inner = reasonlessError(404, "Requested entity was not found.", THREAD_URL);
    expect(classifyGmailError(new ObjectReadFailure(inner, "the Gmail thread thread-42")).kind).toBe("itemGone");
    expect(classifyGmailError(new ObjectReadFailure(new ObjectReadFailure(inner, "inner"), "outer")).kind).toBe("itemGone");
    // And a read-wide outcome inside a wrapper is still read-wide — the Extractor gets no vote.
    const throttle = reasonlessError(403, GMAIL_QUOTA_403_MESSAGE, THREAD_URL);
    expect(classifyGmailError(new ObjectReadFailure(throttle, "the Gmail thread thread-42")).kind).toBe("throttled");
  });
});

/**
 * **The three absences, pinned as deliberate rather than merely untested**.
 *
 * *"Absence and oversight are indistinguishable unless somebody writes down which one it is."* Each
 * of the three is missing for a different reason, and each reason is a fact about Gmail rather than a
 * preference.
 */
describe("what this classifier deliberately never answers", () => {
  const EVERY_STATUS = [400, 401, 403, 404, 409, 418, 429, 500, 503];
  const EVERY_REASON = [
    "authError", "domainPolicy", "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded",
    "notFound", "badRequest", "invalidParameter", "backendError", "insufficientFilePermissions",
    "appNotAuthorizedToFile", "fileNotExportable", "somethingGoogleInventedLastTuesday",
  ];
  const EVERY_URL = [...EVERY_LISTING, ...EVERY_OBJECT, "not a url"];

  const everyOutcome = (): { outcome: SourceOutcome; where: string }[] => {
    const seen: { outcome: SourceOutcome; where: string }[] = [];
    for (const status of EVERY_STATUS) {
      for (const url of EVERY_URL) {
        seen.push({ outcome: classifyGmailError(reasonlessError(status, "no reason here", url)), where: `${status} (none) @ ${url}` });
        seen.push({
          outcome: classifyGmailError(reasonlessError(status, GMAIL_QUOTA_403_MESSAGE, url)),
          where: `${status} quota @ ${url}`,
        });
        for (const reason of EVERY_REASON) {
          seen.push({ outcome: classifyGmailError(gmailError(status, reason, url)), where: `${status} ${reason} @ ${url}` });
        }
      }
    }
    return seen;
  };

  it("⚠⚠ never answers `forbidden` — Gmail's dead entry, and the one nobody had named [18 correction 5]", () => {
    // Two things would have to be true and neither is: there is no `object-metadata` place
    // (`format=metadata` is the same method at the same URL at the same price), and there is no
    // per-object ACL — *"a mailbox has one owner and no ACL … there is no un-share"*. There is no
    // Gmail request that can be refused for one object while the mailbox stays readable.
    //
    // Drive's own `FORBIDDEN` reasons are in the sweep above precisely because they are the names a
    // later reader would copy across.
    for (const { outcome, where } of everyOutcome()) expect(outcome.kind, where).not.toBe("forbidden");
  });

  it("⚠⚠ never answers `cursorInvalid` — the plugin never calls history.list", () => {
    // The rule that produced the row is right and is written down in `errors.ts`: a `404` from
    // `history.list` means a `startHistoryId` outside the retention window. But the stored `historyId`
    // is a **quiescence token** compared for equality against `getProfile`, never replayed — so no
    // request this plugin makes can produce the outcome, and a branch for it would be one that can
    // never fire. A history URL therefore lands on the `connection` arm and answers `fatal`, loudly.
    for (const { outcome, where } of everyOutcome()) expect(outcome.kind, where).not.toBe("cursorInvalid");
    expect(classifyGmailError(reasonlessError(404, "Not Found", HISTORY_URL)).kind).toBe("fatal");
  });

  it("⚠⚠ never imports Drive's defensive `400 badRequest`-on-the-cursor-call row [18 §4]", () => {
    // **The difference, not the divergence.** Drive's row is a guess wired to a condition Drive states
    // does not exist (*"the page token doesn't expire"*); Gmail's condition exists and has a different
    // status (`404`). Importing the guess would give Gmail an undocumented `400` handler beside its
    // documented `404` one, and the `400` one fires on genuine client bugs — a malformed
    // `startHistoryId`, a bad `historyTypes`, a `maxResults` over 500 — turning each into a full
    // re-read of a mailbox that takes hours.
    for (const url of [HISTORY_URL, LIST_URL, THREAD_URL]) {
      expect(classifyGmailError(gmailError(400, "badRequest", url)).kind, url).toBe("fatal");
    }
  });

  it("⚠ `unretrievable` is **not** one of the absences, however much the research suggests it", () => {
    // The research's *"looks like dead vocabulary for Gmail"* is corrected: two things
    // reach it. Row 1 is a live transport trigger, and row 14 is the positional rule with an empty
    // domain. Both are asserted above; this pins that the pair is deliberate, so nobody deletes either
    // as dead code.
    expect(classifyGmailError(new ResponseTooLarge(MAX_RESPONSE_BYTES)).kind).toBe("unretrievable");
    expect(classifyGmailError(gmailError(403, "whoKnows", THREAD_URL)).kind).toBe("unretrievable");
  });

  it("⚠ `retryAfterMs` is **not** unreachable either — it is reachable on the 429 and only there", () => {
    // Which both state it unreachable for
    // both providers [18 correction 3].
    expect(retryAfterOf(classifyGmailError(reasonlessError(429, "Too many requests", LIST_URL, { "retry-after": "30" })))).toBe(30_000);
    // A header that is not a number is ignored rather than turned into a `NaN` wait.
    expect(retryAfterOf(classifyGmailError(reasonlessError(429, "Too many requests", LIST_URL, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" })))).toBeUndefined();
  });
});

it("keeps malformed attachment success retryable and maps existing Converter facts [attachments04]", async () => {
  const { GmailAttachmentInvalid, GmailAttachmentTooLarge } = await import("../src/modules/ingestion/sources/gmail/errors.js");
  const { ConverterRefused, ConverterUnavailable } = await import("../src/platform/converter/index.js");
  expect(classifyGmailError(new GmailAttachmentInvalid())).toMatchObject({ kind: "retry" });
  expect(classifyGmailError(new GmailAttachmentTooLarge())).toMatchObject({ kind: "unretrievable", code: "too_large" });
  expect(classifyGmailError(new ConverterRefused("encrypted"))).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
  expect(classifyGmailError(new ConverterUnavailable("deadline"))).toMatchObject({ kind: "retry" });
});
