import { describe, expect, it } from "vitest";
import { ObjectReadFailure, type SourceOutcome, isSkipping } from "../src/modules/ingestion/source-outcome.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { CalendarListingTooLarge } from "../src/modules/ingestion/sources/google-calendar/calendar-api.js";
import {
  CalendarEventUndated,
  CalendarNotListed,
  CalendarSeriesGone,
  calendarRequestScope,
  classifyCalendarError,
} from "../src/modules/ingestion/sources/google-calendar/errors.js";
import { HttpResponseError, MAX_RESPONSE_BYTES, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";
import {
  CALENDAR_CURSOR_LADDER,
  CALENDAR_QUOTA_403_BODY,
  CALENDAR_QUOTA_403_MESSAGE,
} from "./support/fake-google-calendar.js";
import { aTestPlugin } from "./support/source-plugin.js";

/**
 * **The Calendar classifier, row by row**.
 *
 * Four things are asserted here and each fails differently in production:
 *
 * 1. **Every row of the table.** The one classification that is right on a throttle costs a 60-second
 *    bucket pause; the wrong ones are catastrophic in their own directions — `fatal` on a throttle is
 *    a Connection that dies on every pulse, `itemGone` on a listing is the sole `PERMISSIVE_SKIP`
 *    letting a complete-looking read **delete a whole calendar** from every Device.
 * 2. **The branch order**, because the order *is* the classifier. a throttle excluded *after* position
 *    is a throttle that becomes whatever the call site happened to be.
 * 3. ⚠⚠ **The four rungs of the cursor-failure ladder, two of them `400`s**. "PERMISSION_DENIED"` (always a lie here) and `details[]`'s SCREAMING_SNAKE second
 *    spelling of the same reason. A test is how *deliberately ignored* is told apart from *not yet
 *    noticed*.
 *
 * The shallow shape the capture file records and the wrapped `{"error". {…}}`
 * shape Google's reference documents. `errors.ts` reads both on purpose; these are the assertions
 * that say so. ✅ The bodies now live in `test/support/fake-google-calendar.ts` and this file
 * imports them, exactly as `gmail-classifier.test.ts` imports `GMAIL_QUOTA_403_MESSAGE` — so the
 * same capture that is asserted here is the one the read test is *served*, through the real
 * transport.
 */

const BASE = "https://www.googleapis.com/calendar/v3";

/**
 * ⚠ **Every one of these takes a URL, and that is load-bearing rather than decorative.** A `403`, a
 * `404` and a `410 deleted` mean different things at different places, so a classifier test that did
 * not say *where* would be asserting about a rule that does not exist. The default is a **listing**,
 * which is the loud end.
 */
const CALENDAR_LIST_URL = `${BASE}/users/me/calendarList?showHidden=true&showDeleted=false&maxResults=250`;
const CALENDAR_LIST_GET_URL = `${BASE}/users/me/calendarList/alice%40example.com`;
const CALENDARS_GET_URL = `${BASE}/calendars/alice%40example.com`;
const EVENTS_LIST_URL = `${BASE}/calendars/alice%40example.com/events?singleEvents=false&showDeleted=false&maxResults=250`;
/** A holiday calendar's id, `encodeURIComponent`-ed — `#` and `@` and all. */
const HOLIDAY_EVENTS_URL = `${BASE}/calendars/en.uk%23holiday%40group.v.calendar.google.com/events?maxResults=250`;
/** ⚠ Two calls this build never makes, placed anyway — see `calendarRequestScope`'s own note. */
const EVENT_GET_URL = `${BASE}/calendars/alice%40example.com/events/5t6u7v8w9x0y1z2a3b4c5d6e7f`;
const EVENT_INSTANCES_URL = `${BASE}/calendars/alice%40example.com/events/5t6u7v8w9x0y1z2a3b4c5d6e7f/instances`;

const EVERY_LISTING = [CALENDAR_LIST_URL, CALENDAR_LIST_GET_URL, CALENDARS_GET_URL, EVENTS_LIST_URL, HOLIDAY_EVENTS_URL];
const EVERY_OBJECT = [EVENT_GET_URL, EVENT_INSTANCES_URL];

/** Google's legacy envelope as its reference documents it: `{error:{errors:[{reason}],code,message}}`. */
const wrapped = (status: number, reason: string, url = EVENTS_LIST_URL, message = reason, domain = "calendar"): HttpResponseError =>
  bodyError(status, { error: { errors: [{ domain, reason, message }], code: status, message } }, url);

/** The error object, one level shallower. */
const shallow = (status: number, reason: string, url = EVENTS_LIST_URL, message = reason, domain = "calendar"): HttpResponseError =>
  bodyError(status, { errors: [{ domain, reason, message }], code: status, message }, url);

/** Both envelopes, so no row can pass in one shape and fail in the other. */
const bothEnvelopes = (
  status: number,
  reason: string,
  url = EVENTS_LIST_URL,
  message = reason,
  domain = "calendar",
): HttpResponseError[] => [wrapped(status, reason, url, message, domain), shallow(status, reason, url, message, domain)];

/** A body with no `errors[]` and no reason at all — the shape row 8 is written against. */
const reasonless = (status: number, message: string, url = EVENTS_LIST_URL, headers: Record<string, string> = {}): HttpResponseError =>
  bodyError(status, { code: status, message }, url, headers);

const bodyError = (status: number, body: unknown, url = EVENTS_LIST_URL, headers: Record<string, string> = {}): HttpResponseError =>
  new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(status, { "content-type": "application/json", ...headers }, Buffer.from(JSON.stringify(body))),
  );

const retryAfterOf = (outcome: SourceOutcome): number | undefined =>
  outcome.kind === "throttled" || outcome.kind === "retry" ? outcome.retryAfterMs : undefined;

// ── The captures — now in the fake provider, where a test can *reproduce* them ────────────────────
//
// These bodies were private constants here and are
// now `test/support/fake-google-calendar.ts`'s exports, served by that fake through the real
// transport as well as asserted here. *A capture nothing reproduces is on its way to being no
// capture* — and the aliases below are local names for the same objects, so every assertion in this
// file is still an assertion about the **observed** body rather than a constructed one.

const QUOTA_403_MESSAGE = CALENDAR_QUOTA_403_MESSAGE;
const QUOTA_403_BODY = CALENDAR_QUOTA_403_BODY;
const CURSOR_LADDER = CALENDAR_CURSOR_LADDER;

describe("calendarRequestScope — two values, and the absence of a third is doubly argued [27 §1]", () => {
  it("places one object's content, and only ever by its URL", () => {
    // ⚠ Neither call has a caller in this build — the listing *is* the read — and both are placed
    // anyway. A scope function that answered `connection` for `events.get` would make a later
    // reader's first per-object call silently Connection-fatal.
    for (const url of EVERY_OBJECT) expect(calendarRequestScope(url), url).toBe("object-content");
  });

  it("⚠ tests `…/instances` before `…/events/{id}`, or the longer path falls to `connection`", () => {
    // Gmail's attachment ordering, with Calendar's nouns: the shorter pattern does not match the
    // longer path at all, so an untested ordering is a silent misplacement rather than a compile
    // error.
    expect(calendarRequestScope(EVENT_INSTANCES_URL)).toBe("object-content");
  });

  it("places every listing on the Connection, including the calls this plugin does not make", () => {
    for (const url of EVERY_LISTING) expect(calendarRequestScope(url), url).toBe("connection");
  });

  it("⚠⚠ answers `connection` for an unencoded `#`, which is the safe direction", () => {
    // Google's own holiday calendars are `en.uk#holiday@group.v.calendar.google.com`. Unencoded, `#`
    // starts a URL *fragment*: `url.pathname` truncates to `/calendar/v3/calendars/en.uk`, which
    // matches nothing. A `404` there becomes `fatal` rather than `itemGone` — and the request would
    // have been wrong anyway, so the failure is loud at both ends. The plugin still owes every id an
    // `encodeURIComponent`; this function is not what is relied on for it.
    const unencoded = `${BASE}/calendars/en.uk#holiday@group.v.calendar.google.com/events/abc`;
    expect(calendarRequestScope(unencoded)).toBe("connection");
  });

  it("answers `connection` for anything it cannot parse or does not recognise, which is the loud end", () => {
    for (const url of ["not a url", `${BASE}/users/me/calendarList`, "https://example.test/"]) {
      expect(calendarRequestScope(url), url).toBe("connection");
    }
  });
});

describe("the table, row by row [27 §3, 28 §1.9]", () => {
  it("row 0 — an ObjectReadFailure is classified by what is inside it, idempotently", () => {
    const inner = wrapped(500, "backendError", EVENT_GET_URL);
    expect(classifyCalendarError(new ObjectReadFailure(inner, "the series c~1")).kind).toBe("retry");
    expect(classifyCalendarError(new ObjectReadFailure(new ObjectReadFailure(inner, "inner"), "outer")).kind).toBe("retry");
    // And a read-wide outcome inside a wrapper is still read-wide — the Extractor gets no vote.
    const listing404 = wrapped(404, "notFound", EVENTS_LIST_URL);
    expect(classifyCalendarError(new ObjectReadFailure(listing404, "calendar alice@example.com")).kind).toBe("fatal");
  });

  it("⚠⚠ the two plugin-raised `gone` rows, which may only be raised from a call that SUCCEEDED", () => {
    // `CalendarNotListed` is the browse route's — `GmailLabelGone` exactly, after a successful
    // `calendarList.list`. `CalendarSeriesGone` is `fetchObject`'s, after a successful `events.list`
    // on one calendar; it is the twenty-third row, named by no ticket.
    //
    // ⚠ 27 forbids by name a `CalendarGone` class raised from a *failed* listing on the enumerate
    // path, because `itemGone` is the sole `PERMISSIVE_SKIP`: it would skip the calendar, complete
    // the read, keep the deletion permit and remove every event of that calendar from every Device.
    // The rule these two obey is the reconciliation — success is positive evidence of absence, and
    // neither caller can reach `enumerate`.
    expect(classifyCalendarError(new CalendarNotListed("alice@example.com"))).toMatchObject({ kind: "itemGone" });
    expect(classifyCalendarError(new CalendarSeriesGone("alice@example.com~5t6u"))).toMatchObject({ kind: "itemGone" });
    // Wrapped by an Extractor, they are still one object's fact.
    expect(classifyCalendarError(new ObjectReadFailure(new CalendarSeriesGone("c~1"), "the series c~1")).kind).toBe("itemGone");
  });

  it("⚠⚠ row 0c — an undated resource is `unretrievable`, and the row exists because its absence shipped", () => {
    // **The live defect**: `CalendarEventUndated` had no row, fell through to row 2's
    // `fatal`, and `fatal ∈ READ_WIDE_OUTCOMES` — so one event on one calendar ended every read of the
    // whole Connection, on every pulse, permanently. The Vault never filled. Third of its shape on
    // this map, after `403 exportSizeLimitExceeded` and Gmail's label check.
    const undated = new CalendarEventUndated({ id: "42nkelu3kmjje7fprmpk5ahqjq", status: "confirmed" }, "start");
    const outcome = classifyCalendarError(undated);

    expect(outcome).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
    expect(isSkipping(outcome)).toBe(true);
    // ⚠⚠ **And never `itemGone`**, which is the one wrong answer that empties rather than annoys: it is
    // the sole `PERMISSIVE_SKIP`, so a walk that skipped an undated resource with it would complete,
    // claim `full-connection` coverage over a corpus with a hole, and delete the file of an object we
    // merely could not read.
    expect(outcome.kind).not.toBe("itemGone");
    // Wrapped by the Extractor — which is how it actually arrives from `#compose` — it is the same.
    const wrappedUndated = new ObjectReadFailure(undated, "the Calendar series c~42nk");
    expect(classifyCalendarError(wrappedUndated)).toMatchObject({ kind: "unretrievable" });

    // ⚠ The reason carries the resource's **whole shape**, because the shipped message named the id
    // and the field and nothing an owner could act on. This string reaches
    // `connections.last_read_error`, the dashboard card and the skip list.
    expect(outcome.reason).toContain("42nkelu3kmjje7fprmpk5ahqjq");
    expect(outcome.reason).toContain('status "confirmed"');
    expect(outcome.reason).toContain("no recurringEventId");
    expect(outcome.reason).toContain("start (absent)");
    expect(outcome.reason).toContain("originalStartTime (absent)");
    expect(outcome.reason).toContain("[unretrievable — Google documents no startless resource of this shape]");
  });

  it("⚠ row 0c prints an unparseable `start` **as received**, because absent and unreadable are different defects", () => {
    // `requireWhen` deliberately treats them identically — a string we cannot parse is exactly as
    // unable to place a file as no string at all — so the raw value is the only thing that tells an
    // owner which of the two they are looking at.
    const outcome = classifyCalendarError(
      new CalendarEventUndated({ id: "e1", status: "tentative", start: { dateTime: "sometime next week" } }, "start"),
    );

    expect(outcome.reason).toContain('dateTime="sometime next week"');
  });

  it("⚠⚠ row 1a — a *listing* over the 32 MiB ceiling is read-wide, because `unretrievable` would skip it", () => {
    // The read reported `completed`,
    // every calendar after the oversized one was never listed, and it repeated on every pulse for
    // ever. A listing's refusal is not a fact about any object — the same rule rows 17 and 19 apply
    // to the `404` and the `403` — and `ResponseTooLarge` carries no URL for `calendarRequestScope`
    // to place, so `calendar-api.ts` wraps it in the class this arm reads.
    const listing = new CalendarListingTooLarge("the events of the calendar alice@example.com", new ResponseTooLarge(MAX_RESPONSE_BYTES));
    expect(classifyCalendarError(listing).kind).toBe("fatal");
    // ⚠ And it names the calendar, for the same reason row 17 does [31 F5].
    expect(classifyCalendarError(listing).reason).toContain("alice@example.com");
    // Wrapped by `fetchObject`, it is still read-wide: an Extractor gets no vote on this.
    expect(classifyCalendarError(new ObjectReadFailure(listing, "the series alice@example.com~5t6u")).kind).toBe("fatal");
  });

  it("row 1b — the bare transport error stays unretrievable, because the registry's boot probe is that tooth", () => {
    // ⚠⚠ Calendar is the **first** Source whose trigger is a *listing*: `events.list` returns whole
    // `Event` resources, so Drive's and Gmail's *"a listing cannot approach 32 MiB"* is false here.
    // `source-registry.ts`'s own hand-written objection has its first live instance, and the bounded
    // listing that answers it is `maxResults: 250`. The bare arm is what the boot probe asks for and
    // what the day this Source grows a per-object content call will need; today every call
    // `calendar-api.ts` makes is a listing, so nothing in the read can reach it unwrapped.
    expect(classifyCalendarError(new ResponseTooLarge(MAX_RESPONSE_BYTES))).toMatchObject({
      kind: "unretrievable",
      code: "too_large",
    });

    // …and the registry's boot probe, run rather than described. The plugin is spread rather than
    // built by `aTestPlugin`, because that helper composes a too-large arm over whatever classifier
    // it is handed — which is exactly what must not happen when the tooth itself is under test.
    const calendarShaped = { ...aTestPlugin(), errorClassifier: classifyCalendarError };
    expect(() => new SourceRegistry().register(calendarShaped)).not.toThrow();

    const withoutTheArm = { ...aTestPlugin(), errorClassifier: (): SourceOutcome => ({ kind: "fatal", reason: "no arm" }) };
    expect(() => new SourceRegistry().register(withoutTheArm)).toThrow(/ResponseTooLarge/);
  });

  it("row 2 — anything that is not an HttpResponseError is fatal", () => {
    expect(classifyCalendarError(new Error("a socket died")).kind).toBe("fatal");
    expect(classifyCalendarError("a string nobody wrapped").kind).toBe("fatal");
  });

  it("row 3 — the token endpoint's flat envelope, which is not Calendar's", () => {
    const invalidGrant = new HttpResponseError(
      { method: "POST", url: "https://oauth2.googleapis.com/token" },
      toHttpResponse(400, {}, Buffer.from(JSON.stringify({ error: "invalid_grant", error_description: "Token revoked" }))),
    );
    expect(classifyCalendarError(invalidGrant).kind).toBe("needsReconnect");
  });

  it("row 4 — 401 authError is credentialStale wherever it lands", () => {
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      for (const error of bothEnvelopes(401, "authError", url, "Invalid Credentials")) {
        expect(classifyCalendarError(error).kind, url).toBe("credentialStale");
      }
    }
  });

  it("rows 5–7 — the three documented 403 throttles, excluded before position", () => {
    for (const reason of ["userRateLimitExceeded", "rateLimitExceeded", "quotaExceeded"]) {
      for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
        for (const error of bothEnvelopes(403, reason, url, "Rate Limit Exceeded", "usageLimits")) {
          expect(classifyCalendarError(error).kind, `${reason} @ ${url}`).toBe("throttled");
        }
      }
    }
  });

  it("⚠ row 7 — quotaExceeded is the Workspace admin limit and is still throttled, deliberately", () => {
    // A bucket pause does not relieve an administrator's limit, and `throttled` is still right on
    // Gmail's `dailyLimitExceeded` argument verbatim: a 60 s pause plus one of five attempts costs
    // ~4 requests and then fails cleanly, deletes nothing and leaves the Connection `active` — while
    // `fatal` would fail the read *and* throw away the pause that stops a sibling read spending into
    // an exhausted limit.
    expect(classifyCalendarError(wrapped(403, "quotaExceeded", EVENT_GET_URL, "Calendar usage limits exceeded.")).kind).toBe("throttled");
  });

  it("⚠⚠ the measured quota 403, whole, is throttled at every call site — 580 of 580 carried this body", () => {
    // The **opposite** of Gmail, whose quota `403` carries no `errors[]` at all on the same
    // infrastructure. Calendar's names itself, so rows 5–7 are the live arm here rather than the
    // theoretical one — and the one place getting it wrong writes *this calendar can never be read*
    // into a person's Connection on every pulse.
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      for (const body of [QUOTA_403_BODY, { error: QUOTA_403_BODY }]) {
        const outcome = classifyCalendarError(bodyError(403, body, url));
        expect(outcome.kind, url).toBe("throttled");
        // The provider's own sentence survives into what an operator reads.
        expect(outcome.reason).toContain("Quota exceeded for quota metric");
      }
    }
  });

  it('⚠⚠ ignores the top-level "status": "PERMISSION_DENIED", which is always lying here', () => {
    // A classifier keying on `status` rather than on `errors[0].reason` files **every** throttle as a
    // permanent access failure and refuses the Connection for ever. And the string cannot ever be
    // telling the truth on this path: Calendar documents no permission `403` at all, so there is no
    // condition it could name.
    const outcome = classifyCalendarError(bodyError(403, QUOTA_403_BODY, EVENTS_LIST_URL));
    expect(outcome.kind).toBe("throttled");

    // The same string on a `403` that is *not* a throttle changes nothing either — it is not read in
    // either direction, so the answer is the positional one and no more.
    const denied = { code: 403, message: "Something undocumented", status: "PERMISSION_DENIED" };
    expect(classifyCalendarError(bodyError(403, denied, EVENTS_LIST_URL)).kind).toBe("fatal");
    expect(classifyCalendarError(bodyError(403, denied, EVENT_GET_URL)).kind).toBe("unretrievable");
  });

  it("⚠⚠ ignores details[]'s differently-spelled second reason — one spelling, matched deliberately", () => {
    // `RATE_LIMIT_EXCEEDED` under `google.rpc.ErrorInfo`, SCREAMING_SNAKE against `errors[0].reason`'s
    // camelCase. Two reason fields, two spellings, one meaning: reading both would mean maintaining
    // two spellings of every future condition, and reading only the second would key the whole
    // exclusion step on a field Google's reference never documents.
    //
    // So a body carrying **only** the `details[]` spelling and no `errors[]` is not throttled by the
    // reason step. It falls to the message matcher if it carries the quota preamble, and is placed
    // otherwise — which is the right answer for a body whose documented discriminator is absent.
    const detailsOnly = {
      code: 403,
      message: "Something undocumented",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", domain: "googleapis.com" }],
    };
    expect(classifyCalendarError(bodyError(403, detailsOnly, EVENTS_LIST_URL)).kind).toBe("fatal");
    expect(classifyCalendarError(bodyError(403, detailsOnly, EVENT_GET_URL)).kind).toBe("unretrievable");

    // …and with the quota sentence, the *message* matcher catches it — row 8, not the reason step.
    const detailsAndPreamble = { ...detailsOnly, message: QUOTA_403_MESSAGE };
    expect(classifyCalendarError(bodyError(403, detailsAndPreamble, EVENTS_LIST_URL)).kind).toBe("throttled");
  });

  it("row 8 — a 403 with no reason at all whose message is the quota sentence is throttled", () => {
    // Measured **not** to fire for Calendar and kept anyway: the arm costs nothing when the
    // documentation is right, and Gmail's identical row is what stood between a throttle and 226 lost
    // threads when it was wrong. Deleting a defence on the strength of one capture window is how that
    // happened.
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      expect(classifyCalendarError(reasonless(403, QUOTA_403_MESSAGE, url)).kind, url).toBe("throttled");
    }
  });

  it("⚠ a reasonless 403 whose message is not the quota sentence is placed, not throttled", () => {
    expect(classifyCalendarError(reasonless(403, "Something else entirely", EVENT_GET_URL)).kind).toBe("unretrievable");
    expect(classifyCalendarError(reasonless(403, "Something else entirely", EVENTS_LIST_URL)).kind).toBe("fatal");
  });

  it("row 9 — 403 domainPolicy is fatal wherever it lands, because it is about the access", () => {
    // Undocumented for Calendar and decided in anyway: it can only fire on Google sending the literal
    // string, in which case `fatal` is right by construction, so the arm has no false-positive mode.
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      for (const error of bothEnvelopes(403, "domainPolicy", url, "The domain administrators have disabled this application.")) {
        expect(classifyCalendarError(error).kind, url).toBe("fatal");
      }
    }
  });

  it("⚠ row 10 — the 429 is documented and has never been observed, and the arm stays", () => {
    // 1 500 requests at concurrency 60 produced exactly two status codes: 920 × `200` and 580 × `403`.
    // Throttling here is a `403`, always. The arm stays because Google documents `rateLimitExceeded`
    // under both statuses with the identical message, and a documented status one capture window did
    // not produce is not a status that cannot arrive.
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      expect(classifyCalendarError(wrapped(429, "rateLimitExceeded", url, "Rate Limit Exceeded", "usageLimits")).kind, url).toBe("throttled");
      expect(classifyCalendarError(reasonless(429, "Too many requests", url)).kind, url).toBe("throttled");
    }
  });

  it("⚠⚠ `retryAfterMs` is unreachable by *measurement*, and the extraction is wired on both throttle families", () => {
    // The response headers of all 580 throttles were `HTTP/2 403` and `content-type` — nothing else.
    // No `Retry-After`, not empty but **absent**, and no `X-RateLimit-*` of any kind. So the captured
    // body yields no hint and falls to `DEFAULT_THROTTLE_PAUSE_MS = 60_000`, which is the safer
    // number and the one the prototype arrived at.
    expect(retryAfterOf(classifyCalendarError(bodyError(403, QUOTA_403_BODY, EVENTS_LIST_URL)))).toBeUndefined();

    // ⚠ And it is extracted if it ever arrives — on the `403` throttles **as well as** the `429`,
    // unlike Gmail. Gmail's two are different families; Calendar's are documented as one condition
    // with one reason and one message, so an asymmetry here would be ours rather than Google's.
    const on403 = classifyCalendarError(bodyError(403, QUOTA_403_BODY, EVENTS_LIST_URL, { "retry-after": "30" }));
    expect(on403.kind).toBe("throttled");
    expect(retryAfterOf(on403)).toBe(30_000);
    expect(retryAfterOf(classifyCalendarError(reasonless(429, "Too many requests", EVENTS_LIST_URL, { "retry-after": "45" })))).toBe(45_000);
  });

  it("⚠⚠ admits only a *positive* Retry-After, because `Number(\"\") === 0` and 0 is a hot retry", () => {
    // The one extracted value worse than extracting nothing: `#pauseThrottled` would pause the bucket
    // until *now*, and `retry-policy.ts` prefers the provider's own number outright and waits `0`.
    // Absent and malformed are the same answer.
    for (const header of ["0", "0.0", "", "   ", "-5", "not a number", "NaN", "Infinity"]) {
      const outcome = classifyCalendarError(bodyError(403, QUOTA_403_BODY, EVENTS_LIST_URL, { "retry-after": header }));
      expect(outcome.kind, header).toBe("throttled");
      expect(retryAfterOf(outcome), header).toBeUndefined();
    }
    expect(retryAfterOf(classifyCalendarError(reasonless(429, "…", EVENTS_LIST_URL, { "retry-after": "0.5" })))).toBe(500);
  });

  it("⚠⚠ rows 11–15 — every rung of the cursor-failure ladder is fatal in this build, two of them 400s", () => {
    // The captures measured four, and **a classifier that watches
    // only `410` misfiles both `400`s**. Rung 1 has no arm at all (see the commented absence in `errors.ts`), rung 2 falls through the
    // `410` block's default, and rungs 3 and 4 are row 20.
    for (const { rung, status, body } of CURSOR_LADDER) {
      for (const envelope of [body, { error: body }]) {
        for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
          const outcome = classifyCalendarError(bodyError(status, envelope, url));
          expect(outcome.kind, `${rung} @ ${url}`).toBe("fatal");
        }
      }
    }
  });

  it("row 12 — a 410 deleted at an object is itemGone, and it has no caller in this build", () => {
    // Written for the same reason the scope table places `events.get` at all. ⚠ And note this is the
    // **rare** deletion path in any case: an ordinary deleted event arrives as `status: "cancelled"`
    // in a **200** and never reaches a classifier.
    for (const url of EVERY_OBJECT) {
      for (const error of bothEnvelopes(410, "deleted", url, "Resource has been deleted")) {
        expect(classifyCalendarError(error).kind, url).toBe("itemGone");
      }
    }
  });

  it("⚠⚠ row 13 — a 410 deleted on a listing is fatal, and that gate is what keeps the permissive skip off a container", () => {
    // `itemGone` is the sole member of `PERMISSIVE_SKIPS`, so a `410 deleted` swallowed on
    // `events.list` would be a complete read over a corpus we never saw. Branching on `reason` and
    // gating on **place** are not alternatives: the reason decides *what happened*, the place decides
    // *what it was about*.
    for (const url of EVERY_LISTING) {
      for (const error of bothEnvelopes(410, "deleted", url, "Resource has been deleted")) {
        expect(classifyCalendarError(error).kind, url).toBe("fatal");
      }
    }
    expect(classifyCalendarError(wrapped(410, "deleted", "not a url at all")).kind).toBe("fatal");
  });

  it("row 15 — an unrecognised 410 is fatal, never itemGone and never cursorInvalid", () => {
    // A default of `cursorInvalid` would turn an unknown condition into a resync per pulse; a default
    // of `itemGone` would turn it into a deletion.
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      expect(classifyCalendarError(wrapped(410, "somethingGoogleInventedLastTuesday", url)).kind, url).toBe("fatal");
      expect(classifyCalendarError(reasonless(410, "Gone", url)).kind, url).toBe("fatal");
    }
  });

  it("row 16 — a 404 at an object is itemGone, and the branch is on call site alone", () => {
    // ⚠ **Do not "improve" this into a reason check.** Calendar documents one `404` row covering
    // *"has never existed"* and *"accessing a calendar that the user can not access"*, with no body
    // discriminator. A reason check would never fire, would fall to the same answer, and would look
    // correct in review.
    for (const url of EVERY_OBJECT) {
      expect(classifyCalendarError(reasonless(404, "Not Found", url)).kind, url).toBe("itemGone");
      expect(classifyCalendarError(wrapped(404, "notFound", url, "Not Found")).kind, url).toBe("itemGone");
      expect(classifyCalendarError(wrapped(404, "somethingGoogleInventedLastTuesday", url)).kind, url).toBe("itemGone");
    }
  });

  it("⚠⚠ row 17 — a 404 on any listing, or on a URL that cannot be placed, is fatal", () => {
    // No deletion permit is earned. It holds
    // wrapped and unwrapped, because `fatal ∈ READ_WIDE_OUTCOMES`.
    //
    // ⚠ Its precondition is not in this file: the Extractor must call `events.list` on **every**
    // selected id rather than on the intersection with `calendarList` — see
    // `google-calendar-corpus.test.ts`, which is where that guard lives.
    for (const url of EVERY_LISTING) {
      expect(classifyCalendarError(reasonless(404, "Not Found", url)).kind, url).toBe("fatal");
      expect(classifyCalendarError(wrapped(404, "notFound", url, "Not Found")).kind, url).toBe("fatal");
    }
    expect(classifyCalendarError(reasonless(404, "Not Found", "not a url at all")).kind).toBe("fatal");
  });

  it("⚠⚠ row 17's reason names the calendar, because it is the only thing its owner is ever told [31 F5]", () => {
    // *"Calendar answered 404 (no reason) — Not Found [fatal]"* is what a Connection with five
    // selected calendars used to be told when one of them was un-shared: the read correctly stops,
    // the Vault is correctly untouched, and there is **no way to know which calendar** to re-share or
    // de-select. This row's whole job is *stop and tell somebody*, and the reason is the entire
    // repair instruction they get.
    const unshared = classifyCalendarError(reasonless(404, "Not Found", EVENTS_LIST_URL));
    expect(unshared.reason).toContain("while listing the events of the calendar alice@example.com");
    // ⚠ Decoded, so the person reads the id they picked rather than the URL we sent — Google's own
    // holiday calendars carry a `#` and an `@`, and both are `encodeURIComponent`-ed on the wire.
    expect(classifyCalendarError(reasonless(404, "Not Found", HOLIDAY_EVENTS_URL)).reason).toContain(
      "en.uk#holiday@group.v.calendar.google.com",
    );
    // The other two shapes name what they are about too, and a URL nothing can place says nothing
    // rather than guessing.
    expect(classifyCalendarError(reasonless(403, "no", CALENDAR_LIST_URL)).reason).toContain("while listing this account's calendars");
    expect(classifyCalendarError(reasonless(404, "Not Found", EVENT_GET_URL)).reason).toContain(
      "on the event 5t6u7v8w9x0y1z2a3b4c5d6e7f of the calendar alice@example.com",
    );
    expect(classifyCalendarError(reasonless(404, "Not Found", "not a url at all")).reason).toBe(
      "Calendar answered 404 (no reason) — Not Found [fatal]",
    );
  });

  it("rows 18 and 19 — a surviving 403 is placed: unretrievable on content, fatal on a listing", () => {
    // Row 18 has no known Calendar trigger and Calendar's domain is empty by Google's own statement
    // rather than by silence. It earns its place by what it does to the *next* undocumented `403` at
    // an object: one object's body instead of every read of the Connection.
    for (const url of EVERY_OBJECT) {
      expect(classifyCalendarError(wrapped(403, "somethingGoogleInventedLastTuesday", url)), url).toMatchObject({
        kind: "unretrievable",
        code: "refused_by_source",
      });
    }
    for (const url of EVERY_LISTING) {
      expect(classifyCalendarError(wrapped(403, "somethingGoogleInventedLastTuesday", url)).kind, url).toBe("fatal");
    }
  });

  it("⚠ `forbiddenForNonOrganizer` falls to 18/19 and may never join the pre-position exclusions", () => {
    // The first live test.1's tooth, and the answer is no: it is a statement about
    // **one event's shared properties** — an object — and the exclusion list may only ever grow with
    // conditions about the **access**. (It is write-path only, so a read-only Connection cannot reach
    // it at all; the assertion pins where it would land if it did.)
    const message = "Shared properties can only be changed by the organizer";
    expect(classifyCalendarError(wrapped(403, "forbiddenForNonOrganizer", EVENT_GET_URL, message)).kind).toBe("unretrievable");
    expect(classifyCalendarError(wrapped(403, "forbiddenForNonOrganizer", EVENTS_LIST_URL, message)).kind).toBe("fatal");
  });

  it("row 20 — a 400 is fatal always", () => {
    for (const url of [...EVERY_LISTING, ...EVERY_OBJECT]) {
      expect(classifyCalendarError(wrapped(400, "badRequest", url)).kind, url).toBe("fatal");
      expect(classifyCalendarError(wrapped(400, "invalid", url, "The specified time range is empty", "global")).kind, url).toBe("fatal");
    }
  });

  it("row 21 — 5xx is retry", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyCalendarError(wrapped(status, "backendError", EVENTS_LIST_URL, "Backend Error")).kind, String(status)).toBe("retry");
    }
  });

  it("row 22 — anything else is fatal, including the write-path rows a read-only Connection cannot reach", () => {
    for (const [status, reason] of [
      [409, "duplicate"],
      [409, "conflict"],
      [412, "conditionNotMet"],
      [418, "iAmATeapot"],
    ] as const) {
      expect(classifyCalendarError(wrapped(status, reason)).kind, `${status} ${reason}`).toBe("fatal");
    }
  });

  it("⚠⚠ never throws, whatever the body's fields turn out to be typed as [27 §10]", () => {
    // The classifier is called **inside** the runtime's `catch`, so a throw here does not fail one
    // read: it escapes `read()`, `RefreshService` files it as an infrastructure failure and rethrows
    // after the loop, and the whole Vault refresh job dies **without stamping `last_read_failed_at`**
    // — every pulse, for ever, with the dashboard still ranking the Connection healthy.
    const misshapen: readonly unknown[] = [
      { error: { code: 403, message: 42 } },
      { code: 403, message: 42 },
      { error: { code: 403, message: { text: "quota" } } },
      { error: { code: 403, message: null } },
      { error: { code: 403, errors: "quota", message: "no" } },
      { errors: "quota", code: 403, message: "no" },
      { error: { code: 403, errors: [{ reason: 7 }], message: "no" } },
      { error: { code: 403, errors: [null], message: "no" } },
      { error: { code: 410, errors: {}, message: "no" } },
      // The two captured traps, wrongly typed.
      { code: 403, status: 42, details: "not an array", message: "no" },
      { code: 403, details: [{ reason: null }], errors: null, message: "no" },
      // The flat OAuth envelope, wrongly typed in both halves.
      { error: 404, error_description: 7 },
      { error: "invalid_grant", error_description: { why: "revoked" } },
      // And the shapes that are not an envelope at all.
      [], 42, "a string body", null,
    ];

    for (const body of misshapen) {
      for (const url of [EVENT_GET_URL, EVENTS_LIST_URL]) {
        const where = `${JSON.stringify(body)} @ ${url}`;
        const outcome = classifyCalendarError(bodyError(403, body, url));
        expect(typeof outcome.kind, where).toBe("string");
        expect(outcome.reason, where).toEqual(expect.any(String));
      }
    }

    // And the one that was live for Gmail, placed rather than throttled: an unreadable message cannot
    // carry the quota preamble, so it falls through to position.
    expect(classifyCalendarError(bodyError(403, { error: { code: 403, message: 42 } }, EVENT_GET_URL)).kind).toBe("unretrievable");
    expect(classifyCalendarError(bodyError(403, { code: 403, message: 42 }, EVENTS_LIST_URL)).kind).toBe("fatal");
  });
});

describe("the branch order, which is the classifier [27 §2]", () => {
  it("⚠⚠ excludes a throttle *before* position, not *by* it", () => {
    // Position is a property of the request **we** made, not of the answer we got, so a statement
    // about the access arrives at whatever call site the next request happened to be made from. Both
    // throttle forms, at the one place where getting it wrong writes *this event can never be
    // fetched* into a person's Manifest.
    expect(classifyCalendarError(bodyError(403, QUOTA_403_BODY, EVENT_GET_URL)).kind).toBe("throttled");
    expect(classifyCalendarError(wrapped(403, "userRateLimitExceeded", EVENT_GET_URL)).kind).toBe("throttled");
    expect(classifyCalendarError(reasonless(403, QUOTA_403_MESSAGE, EVENT_INSTANCES_URL)).kind).toBe("throttled");
  });

  it("⚠ does not second-guess a named reason with the message matcher", () => {
    // Reason first, message second, and the message is consulted **only** when there is no reason.
    // Google has already said what this is; a matcher that overrode a named reason is one that can
    // promote a permission refusal into a retry.
    const both = wrapped(403, "domainPolicy", EVENT_GET_URL, `${QUOTA_403_MESSAGE} — and the domain has disabled this app`);
    expect(classifyCalendarError(both).kind).toBe("fatal");
  });

  it("puts the credential arms ahead of every status branch", () => {
    expect(classifyCalendarError(wrapped(401, "authError", EVENT_GET_URL)).kind).toBe("credentialStale");
    expect(classifyCalendarError(wrapped(400, "invalid_grant", EVENTS_LIST_URL)).kind).toBe("needsReconnect");
  });

  it("⚠⚠ places a 410 by reason and a 404 by call site — two adjacent statuses, opposite discriminators", () => {
    // Not an inconsistency and a reader must not unify it: Calendar's `410` carries three dedicated
    // reason strings and its `404` carries one row covering two causes with no body discriminator.
    // One rule underneath both — *use the discriminator that exists*.
    expect(classifyCalendarError(wrapped(410, "deleted", EVENT_GET_URL)).kind).toBe("itemGone");
    expect(classifyCalendarError(wrapped(410, "fullSyncRequired", EVENT_GET_URL)).kind).toBe("fatal");
    expect(classifyCalendarError(wrapped(404, "notFound", EVENT_GET_URL)).kind).toBe("itemGone");
    expect(classifyCalendarError(wrapped(404, "fullSyncRequired", EVENT_GET_URL)).kind).toBe("itemGone");
  });
});

/**
 * **The absences, pinned as deliberate rather than merely untested**.
 *
 * *"Absence and oversight are indistinguishable unless somebody writes down which one it is."* Each
 * one below is missing for a different reason, and each reason is a fact about Calendar rather than a
 * preference.
 */
describe("what this classifier deliberately never answers", () => {
  const EVERY_STATUS = [400, 401, 403, 404, 409, 410, 418, 429, 500, 503];
  const EVERY_REASON = [
    "authError", "domainPolicy", "rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded",
    "notFound", "deleted", "fullSyncRequired", "updatedMinTooLongAgo", "syncTokenWithRequestRestrictions",
    "invalid", "badRequest", "backendError", "forbiddenForNonOrganizer", "required", "conditionNotMet",
    "insufficientFilePermissions", "somethingGoogleInventedLastTuesday",
  ];
  const EVERY_URL = [...EVERY_LISTING, ...EVERY_OBJECT, "not a url"];

  const everyOutcome = (): { outcome: SourceOutcome; where: string }[] => {
    const seen: { outcome: SourceOutcome; where: string }[] = [];
    for (const status of EVERY_STATUS) {
      for (const url of EVERY_URL) {
        seen.push({ outcome: classifyCalendarError(reasonless(status, "no reason here", url)), where: `${status} (none) @ ${url}` });
        seen.push({ outcome: classifyCalendarError(reasonless(status, QUOTA_403_MESSAGE, url)), where: `${status} quota @ ${url}` });
        seen.push({ outcome: classifyCalendarError(bodyError(status, QUOTA_403_BODY, url)), where: `${status} captured @ ${url}` });
        for (const reason of EVERY_REASON) {
          for (const error of bothEnvelopes(status, reason, url)) {
            seen.push({ outcome: classifyCalendarError(error), where: `${status} ${reason} @ ${url}` });
          }
        }
      }
    }
    return seen;
  };

  it("⚠⚠ never answers `cursorInvalid` — this plugin stores no cursor, so no request it makes can earn one", () => {
    // 27's assumption A1 was *"24 stores a replayable `syncToken`"*, and its condition fired. So `cursorInvalid` is now dead across every
    // Source shipped by then.
    for (const { outcome, where } of everyOutcome()) expect(outcome.kind, where).not.toBe("cursorInvalid");
    // Named explicitly, because this is the body a reader would expect to produce it.
    for (const { body, status } of CURSOR_LADDER) {
      expect(classifyCalendarError(bodyError(status, body, EVENTS_LIST_URL)).kind).not.toBe("cursorInvalid");
    }
  });

  it("⚠⚠ never answers `forbidden` — dead for the second Source running, for two independent reasons", () => {
    // There is no `object-metadata` place (`events.get` is a strict parameter subset of `events.list`
    // returning the same resource), and there is no permission `403` to refuse with — *"Calendar
    // documents no permission 403 whatsoever"*. A calendar it cannot read answers **404**, row 17.
    for (const { outcome, where } of everyOutcome()) expect(outcome.kind, where).not.toBe("forbidden");
  });

  it("⚠⚠ never answers a **skipping** outcome from a listing — the property row 17's safety rests on", () => {
    // The single change to this file that can empty a person's Vault is an `itemGone` reachable from
    // `events.list`: it is the sole `PERMISSIVE_SKIP`, so it would skip the calendar, complete the
    // read, keep the deletion permit and take every event of that calendar off every Device. Swept
    // across every status, reason and envelope rather than asserted at the two obvious rows.
    //
    // `unretrievable` is skipping too, and `source-runtime.ts` isolates on
    // `isSkipping(outcome)` **before** it ever looks for a wrapper. so row 1's oversized *listing*
    // became one skipped object and a corpus that went silently short on every pulse. The narrow
    // assertion could not have caught it, and this file's own claim (*"everything a listing can
    // answer is already read-wide"*) read as if it had.
    const listing = (error: unknown, where: string): void => {
      expect(isSkipping(classifyCalendarError(error)), where).toBe(false);
    };

    for (const status of EVERY_STATUS) {
      for (const url of EVERY_LISTING) {
        listing(reasonless(status, "no reason here", url), `${status} @ ${url}`);
        for (const reason of EVERY_REASON) {
          for (const error of bothEnvelopes(status, reason, url)) listing(error, `${status} ${reason} @ ${url}`);
        }
      }
    }

    // And the one a status sweep cannot reach, because it never had a status: the transport's own
    // ceiling, raised by the only calls this plugin makes — all of which are listings.
    listing(new CalendarListingTooLarge("this account's calendar list", new ResponseTooLarge(MAX_RESPONSE_BYTES)), "too large");
  });

  it("⚠⚠ never imports Drive's defensive `400 badRequest`-on-the-cursor-call row [27 row 20]", () => {
    // The case against it is stronger here than it was for Gmail, and the captures turned it from an
    // argument into a measurement: Calendar's cursor invalidation is documented with a different
    // status **and** a dedicated reason, while its own `400`s are *client bugs Google diagnoses for
    // us*. Importing the guess would turn each of those into a resync loop against our own malformed
    // request.
    for (const { rung, status, body } of CURSOR_LADDER) {
      expect(classifyCalendarError(bodyError(status, body, EVENTS_LIST_URL)).kind, rung).toBe("fatal");
    }
  });

  it("⚠ `unretrievable` is **not** one of the absences, however much a listing-only Source suggests it", () => {
    // Two doors, and the first is the one no predecessor has: row 1's trigger is a **listing**,
    // because `events.list` returns whole `Event` resources. Row 18 is the positional rule with an
    // empty domain.
    expect(classifyCalendarError(new ResponseTooLarge(MAX_RESPONSE_BYTES)).kind).toBe("unretrievable");
    expect(classifyCalendarError(wrapped(403, "whoKnows", EVENT_GET_URL)).kind).toBe("unretrievable");
  });
});
