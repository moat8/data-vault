import { createServer } from "node:http";
import type { CalendarEndpoints } from "../../src/modules/ingestion/sources/google-calendar/calendar-api.js";
import { MAX_RESPONSE_BYTES } from "../../src/modules/ingestion/transport.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A Google Calendar, in memory** — what the Calendar plugin's read path is actually driven
 * through, in the shape `fake-gmail.ts` and `fake-drive.ts` establish.
 *
 * ⚠ **Read this before trusting a green run.** This is not Google, and nothing here proves that
 * `www.googleapis.com` behaves the way it does. What it *is* proof of, because the plugin under test
 * does the real work against it:
 *
 * - **a calendar's `calendarList` entry and its events are two different things** — the fact
 *   `corpus.ts`'s no-intersection rule rests on. {@link FakeCalendar.delist} removes the entry and
 *   leaves the events answering `200`, and {@link FakeCalendar.deleteCalendar} removes the events and
 *   leaves `events.list` answering `404`. A calendar that
 *   is accessible and holds nothing answers `200 {items. so every row-17 test was written against a fixture
 *   that also stood for a healthy empty calendar, and *stop the read* and *this container is empty*
 *   had one spelling between them.
 * - **a series arrives as resources, and its fragments are not contiguous with it**. the master on
 *   one page and its exception on the next, which is the only proof that grouping closes per
 *   *calendar* rather than per page [24 item 5]. `pageSize` is 2 by default so this is the ordinary
 *   case rather than a special one.
 * - **cancelled instances arrive under `showDeleted=false`, and top-level cancelled events do not**
 *   — Google's own words, and the whole of the hole model. A fake that filtered both would
 *   make the file's *Occurrences that differ* section untestable; one that filtered neither would
 *   excuse an Extractor that re-implemented the corpus law a second time.
 *
 *   ⚠⚠ **And one shape breaks that rule on purpose, because a live account broke it**.
 *   `shape: "deleted-minimal"` is served under `showDeleted=false` — the one-field cancelled tombstone
 *   whose `start` Google guarantees nothing about. Without it the defect that ended every read of a
 *   Connection for ten minutes has no fixture at all, and the rule *"top-level cancelled events do not
 *   arrive"* is a fake asserting a documented promise the provider does not keep.
 * - **the parameters are checked rather than ignored.** Every request is refused if it carries a
 *   parameter this Source does not send, and `singleEvents` must be `false`: Google tolerates
 *   `singleEvents=true` **in total silence** while returning the same events under different `id`s, so a fake that quietly expanded occurrences would let the one
 *   parameter that can re-identify a whole Vault flip with every test still green.
 * - **the errors are the captured bodies**, not constructed ones — see the constants at the foot of
 *   this file, which are what `google-calendar-classifier.test.ts` asserts against.
 *
 * **a
 * capture nothing reproduces is on its way to being no capture.** Each one is byte-faithful bar the
 * redactions the research file lists, and each is exported because the classifier test, the read test
 * and any later renderer test must all assert against the *observed* body rather than a constructed
 * one. the entire Gmail defect was a matcher keyed on a field the real body does not have, and a
 * test that built its own sentence would have agreed with the bug.
 *
 * ## ⚠ There is no `syncToken` route here, and there must not be one
 *
 * This Source declares `alwaysFull` and sends no `syncToken` anywhere. A `syncToken` that
 * reaches this fake is answered with the **captured** `400 syncTokenWithRequestRestrictions` — which
 * is what Google answers a token sent beside `showDeleted`, and this plugin always sends
 * `showDeleted` — rather than with a working incremental listing. A fake that served one would be an
 * invitation to write a Source against a cursor whose four documented failure rungs this build has
 * no arms for.
 *
 * What remains unproven: Google's real pagination edges, whether `events.list` succeeds on a
 * de-listed-but-accessible calendar (undocumented, and the reason the rule is *never intersect*
 * rather than *intersect except when*), what a `freeBusyReader` calendar answers (nothing was
 * observed at that role — it is out of the corpus by ruling, so the gap is by design), and a
 * naturally-expired `syncToken`'s body and lifetime.
 */

/** All-day or timed, and never both — Google's own two shapes [`raw.ts`, `CalendarWhen`]. */
export type FakeWhen = { readonly date: string } | { readonly dateTime: string; readonly timeZone?: string };

export interface FakeCalendarAttendee {
  readonly email?: string;
  readonly displayName?: string;
  readonly responseStatus?: string;
  readonly organizer?: boolean;
  readonly optional?: boolean;
  readonly resource?: boolean;
}

export interface FakeCalendarAttachment {
  readonly title: string;
  readonly fileUrl: string;
  readonly mimeType: string;
  readonly fileId?: string;
}

export interface FakeConferenceEntryPoint {
  readonly entryPointType: string;
  readonly uri: string;
  readonly label?: string;
  readonly meetingCode?: string;
  /**
   * ⚠ **The four credential fields, served together or not at all**.
   *
   * They accompany *phone* entry points in practice, and a Meet conference carries none at all
   * — which is why a fixture must be able
   * to produce **both**: `secretsOmitted` is the one bit the file's *"we did not copy this"* notice
   * fires on, and a fake that always sent secrets would make a notice on every file look correct.
   */
  readonly withSecrets?: boolean;
}

export interface FakeConference {
  readonly conferenceId?: string;
  readonly solutionName?: string;
  readonly notes?: string;
  readonly entryPoints: readonly FakeConferenceEntryPoint[];
  /** A server-generated integrity token the file must not carry. */
  readonly signature?: string;
  /** A display asset the file must not carry, on the solution and on the entry points. */
  readonly iconUri?: string;
}

/**
 * One event, as a test describes it. {@link FakeCalendarEvent.shape} is the switch that turns it
 * into one of the **four live resource shapes**, which is the whole reason this type is not just a
 * partial `Event`.
 */
export interface FakeCalendarEvent {
  readonly id: string;
  readonly summary?: string;
  readonly description?: string;
  readonly location?: string;
  /** `confirmed`, `tentative`, `cancelled`. Absent means `confirmed`, as Google's default is. */
  readonly status?: string;
  /** Present **only when it is not the default** on the wire, so a test must not set `"default"`. */
  readonly visibility?: string;
  readonly transparency?: string;
  readonly eventType?: string;
  readonly created?: string;
  readonly updated?: string;
  readonly start?: FakeWhen;
  readonly end?: FakeWhen;
  readonly endTimeUnspecified?: boolean;
  /** Raw RFC 5545 lines. A master has them; an exception and a series of one do not. */
  readonly recurrence?: readonly string[];
  /** Present ⇒ this resource is a **fragment** of the series that id names. */
  readonly recurringEventId?: string;
  readonly originalStartTime?: FakeWhen;
  readonly attendees?: readonly FakeCalendarAttendee[];
  readonly attendeesOmitted?: boolean;
  readonly guestsCanSeeOtherGuests?: boolean;
  readonly hangoutLink?: string;
  readonly conference?: FakeConference;
  readonly attachments?: readonly FakeCalendarAttachment[];
  /**
   * Which of the three observed resource shapes this event is served as.
   *
   * - `full` — everything above, plus the fields Google always adds.
   * - ⚠ `details-hidden` — the **ten-field** shape of a private event on a calendar shared to us at
   *   `reader`: `kind`, `etag`, `id`, `status`, `htmlLink`, `updated`, `start`, `end`, `visibility`,
   *   `iCalUID`, and **nothing else**. Google strips by omission,
   *   not by substitution — no `"Busy"`, no empty string, no `null`.
   * - ⚠ `cancelled-minimal` — the **three-field** cancelled exception Google *documents*
   *   (`id`, `recurringEventId`, `originalStartTime`), which is not what the live API currently
   *   sends. Both shapes exist here on purpose: a minimum honoured generously today is still a
   *   minimum, and a fixture built to the observed 18-field form alone would test a shape the
   *   documentation does not promise.
   *
   *   ⚠ Omitting `originalStartTime` on this shape is the *below*-the-minimum fixture. a cancelled
   *   exception stripped past even its three guaranteed fields, which nothing documents and which the
   *   plugin must survive rather than compose.
   * - ⚠⚠ `deleted-minimal`. It
   *   is `id` plus `status: "cancelled"` and nothing else, which is Google's *entire* guarantee for a
   *   cancelled resource that is not an exception: *"Deleted events are only guaranteed to have the
   *   `id` field populated"*, and *"if an event changes its organizer … it will leave behind a
   *   cancelled event where only the `id` field is guaranteed to be populated"* [the `Event`
   *   reference's `status` field].
   *
   *   ⚠⚠ **And this fake serves it under `showDeleted=false`, which the documentation says it will
   *   not.** That is not the fake being generous — it is the fake being *faithful*: the reference's
   *   `showDeleted` text excludes *"the underlying recurring event"* while the v3 discovery document
   *   says only that deleted events arrive when they *"affect the synchronization of the repeating
   *   event or its instances"*, and a live account served this plugin exactly such a resource on a
   *   listing that sent `showDeleted=false`. The filter below therefore exempts this shape and only
   *   this one, so *the documented rule* and *what a live account did* are two fixtures rather than
   *   one assumption.
   *
   *   `recurrence` is honoured on it, because a cancelled **master** may still carry its rule and it
   *   is the only field that tells one apart from a deleted single event.
   */
  readonly shape?: "full" | "details-hidden" | "cancelled-minimal" | "deleted-minimal";
}

export interface FakeCalendarListEntry {
  readonly id: string;
  readonly summary?: string;
  readonly summaryOverride?: string;
  readonly primary?: boolean;
  /**
   * `owner`, `writer`, `reader`, `freeBusyReader`. Absent means `owner`.
   *
   * ⚠ **`null` omits the key from the body altogether**, which is the only fixture for `corpus.ts`'s
   * deliberate *"an entry with no `accessRole` is readable"* branch. The field is documented as always
   * present, so its absence is an unfamiliar response rather than a statement about access.
   */
  readonly accessRole?: string | null;
  /** Returned only under `showHidden=true`, which is why the plugin sends it. */
  readonly hidden?: boolean;
  /** Display state. Returned always; consulting it is what `corpus.ts` forbids. */
  readonly selected?: boolean;
  /** Returned only under `showDeleted=true`, which this Source never sends. */
  readonly deleted?: boolean;
}

/**
 * One queued refusal, served once and then forgotten — enough to prove a retry actually retries.
 *
 * ⚠ **`body` serves a captured body verbatim**, which is how the quota `403`, the four cursor rungs
 * and the malformed `{"error":{"code":403,"message":42}}` reach the plugin *through the real
 * transport* rather than through a hand-built `HttpResponseError`. `reason` is the convenience form
 * for the ordinary rows.
 */
export interface FakeCalendarFailure {
  readonly status: number;
  readonly reason?: string;
  readonly domain?: string;
  readonly message?: string;
  /** Served verbatim when present; `reason`, `domain` and `message` are then ignored. */
  readonly body?: unknown;
  /** Only refuse requests whose path contains this. Absent means the next request of any kind. */
  readonly whenPathContains?: string;
  /**
   * ⚠ Only refuse requests whose **query** contains this — `pageToken=` is the one that matters, and
   * without it the buffer-then-emit rule is untestable: a failure on a calendar's *first* page
   * proves nothing, because there was nothing buffered to lose. A failure on its **second** page is
   * what shows that the first page's events never became an emitted object.
   */
  readonly whenQueryContains?: string;
  /**
   * ⚠ **Serves a `Retry-After`, which Calendar has never been observed to send** — 580 throttles,
   * response headers `HTTP/2 403` and `content-type` and nothing else. It exists so the extraction `errors.ts` wires anyway can be executed at all.
   */
  readonly retryAfterSeconds?: number;
}

export interface FakeCalendar {
  readonly endpoints: CalendarEndpoints;
  readonly host: string;
  /**
   * Every request path **and query** the fake answered, so a test can assert on what was sent rather
   * than on what came back: that `singleEvents=false`, `showDeleted=false` and `maxResults=250` were
   * written out rather than inherited, that `showHidden=true` was sent, that every calendar id was
   * `encodeURIComponent`-ed, and that a `freeBusyReader` calendar was never called at all.
   */
  readonly requests: string[];

  /** How many events one `events.list` page carries, whatever `maxResults` asked for. */
  pageSize: number;
  /** The same for `calendarList.list`, so the drain's paging is executed rather than assumed. */
  calendarPageSize: number;
  /** How large an oversized listing's response is. Over the transport's ceiling by default. */
  oversizeBytes: number;
  /**
   * ⚠⚠ **Serves every `nextPageToken` as the token the page was fetched with** — a listing that
   * offers a next page for ever without ever advancing.
   *
   * It is the one hazard a page-size fixture cannot express, and the only one that costs a Vault
   * *silently*: at 600 requests a minute against a project-wide daily ceiling that **cannot be
   * raised**, an unguarded loop spends the account's whole Calendar budget, every response a `200`,
   * every classifier arm quiet, and no read ever completing. A client with no guard does not fail
   * here — it hangs, which is exactly what the guard's absence looks like in production.
   */
  stuckPageToken: boolean;
  /**
   * ⚠ Which envelope errors are served in. The captures are all **shallow**
   * (`{"errors":[…],"code":410}`) and Google's reference documents the **wrapped**
   * `{"error":{…}}`; `errors.ts` reads both on purpose, because reading only the wrong one makes
   * `reasonOf` answer `undefined` for **every** Calendar error and a throttle becomes `fatal`. Flip
   * this to drive the other arm through the real transport.
   */
  errorEnvelope: "shallow" | "wrapped";

  /** Adds a `calendarList` entry. The calendar's events are a separate store — see the header. */
  addCalendar(entry: FakeCalendarListEntry): void;
  /**
   * ⚠ **Appends a *second* `calendarList` entry with an id the listing already holds**. `addCalendar` replaces by id; this one does not, because the hazard is a listing that names
   * one calendar twice with different fields — under which the walk and the addressed read used to
   * resolve *different* entries (a `Map`, last wins, against a `.find`, first wins) and compose a
   * different calendar name and a different disclosure banner for the same file.
   *
   * Google is not documented to do this and has never been observed doing it. The fixture exists
   * because a rule two code paths held differently is a rule neither of them stated.
   */
  duplicateCalendarEntry(entry: FakeCalendarListEntry): void;
  /** Removes the **entry** and leaves the events answering `200` — the no-intersection fixture. */
  delist(calendarId: string): void;
  /** Removes the **events** and leaves `events.list` answering `404 notFound` — row 17's fixture. */
  deleteCalendar(calendarId: string): void;
  /**
   * ⚠⚠ **An accessible calendar that holds nothing: `200 {items: []}`** — and it is a *different*
   * fixture from {@link FakeCalendar.deleteCalendar}, which answers `404`.
   *
   * Until it existed, `deleteCalendar` stood for both, so every test proving row 17 fires proved it
   * against a fixture that also had to stand for a healthy empty calendar — and the two must never be
   * confused, because one of them is *stop the read and delete nothing* and the other is *a completed
   * read that legitimately names no object on this calendar*. It is also the only way to reach the
   * `alwaysFull` guard's boundary: a walk that read one container and saw no events **must still earn
   * the deletion permit** [`extractor.ts`'s `enumerate`].
   */
  emptyCalendar(calendarId: string): void;

  /** Puts one event on one calendar. The calendar need not be in `calendarList`. */
  schedule(calendarId: string, event: FakeCalendarEvent): void;
  /**
   * **Re-serves an event that is already there, keeping its place in the listing order** — how a
   * fixture *edits* an event rather than adding one.
   *
   * A series that **stops recurring** (`recurrence. []`, its fragments
   * outliving the rule that named them) and a ***this-and-all-following* split** (the original's
   * `RRULE` gains an `UNTIL` while a new master takes the remainder). `schedule` would have worked
   * too, but it moves the event to the end of the calendar's order, which would make a re-render
   * *look* like a change for a reason that is the fake's rather than the plugin's — and the assertion
   * both cases turn on is precisely *"the row was updated in place and nothing was deleted"*.
   */
  reschedule(calendarId: string, event: FakeCalendarEvent): void;
  /**
   * Puts a **verbatim wire resource** on one calendar — how the captured bodies are served
   * unaltered, so a renderer's *hidden from us* branch is driven by the real 10-field shape rather
   * than by an invented one.
   *
   * ⚠ Served **as sent**, including a cancelled resource `showDeleted=false` is documented to
   * withhold: the contract here is *this body came off the wire*.
   */
  putResource(calendarId: string, resource: Readonly<Record<string, unknown>>): void;
  /** Removes one event, so a later read composes the series without it. */
  cancelEvent(calendarId: string, eventId: string): void;

  /** Makes this calendar's `events.list` answer exceed the transport's 32 MiB ceiling. */
  oversizeCalendar(calendarId: string): void;

  failNext(failure: FakeCalendarFailure): void;
  close(): Promise<void>;
}

/** `events.list`'s documented maximum. The plugin sends 250 and must never send this. */
const EVENTS_MAX_RESULTS_CEILING = 2500;
/** `calendarList.list`'s own maximum, which is different and smaller. */
const CALENDAR_LIST_MAX_RESULTS_CEILING = 250;

/** Every parameter this Source sends on `events.list`. Anything else is a refusal — see the header. */
const EVENTS_PARAMS = new Set(["singleEvents", "showDeleted", "maxResults", "pageToken"]);
/** Every parameter this Source sends on `calendarList.list`. */
const CALENDAR_LIST_PARAMS = new Set(["showHidden", "showDeleted", "maxResults", "pageToken"]);

/** The two shapes that *are* a cancellation whatever `status` the fixture wrote. */
const cancelledShape = (event: FakeCalendarEvent): boolean =>
  event.shape === "cancelled-minimal" || event.shape === "deleted-minimal";

interface StoredEvent {
  readonly id: string;
  readonly recurringEventId: string | undefined;
  readonly status: string;
  /** The wire body, built once at `schedule`/`putResource` time and served verbatim thereafter. */
  readonly resource: Record<string, unknown>;
  /** ⚠ Served even under `showDeleted=false` — the one exemption, and only `deleted-minimal` earns it. */
  readonly servedWhenDeletedHidden: boolean;
  /** Insertion order, which is the only order this fake has; it is what makes paging reproducible. */
  readonly seq: number;
}

export async function startFakeGoogleCalendar(): Promise<FakeCalendar> {
  // ⚠ An **array** and not a `Map`, so that `calendarList.list` can be made to return the same id
  // twice — see {@link FakeCalendar.duplicateCalendarEntry}. `addCalendar` still replaces by id, so
  // nothing else changes.
  const entries: FakeCalendarListEntry[] = [];
  const events = new Map<string, Map<string, StoredEvent>>();
  const oversized = new Set<string>();
  const failures: FakeCalendarFailure[] = [];
  const requests: string[] = [];

  const state = {
    pageSize: 2,
    calendarPageSize: 0,
    oversizeBytes: MAX_RESPONSE_BYTES + 4096,
    stuckPageToken: false,
    errorEnvelope: "shallow" as "shallow" | "wrapped",
    seq: 0,
  };

  // ── The wire ───────────────────────────────────────────────────────────────────────────────────

  /**
   * ⚠ **The captured shape is the shallow one**, and it is the default for the reason the header
   * gives. `errors.ts` reads both, so the toggle exists to execute the other branch rather than to
   * express a doubt about which arrives.
   */
  const googleError = (status: number, reason: string, message: string, domain = "calendar"): unknown => {
    const object = { errors: [{ domain, reason, message }], code: status, message };
    return state.errorEnvelope === "wrapped" ? { error: object } : object;
  };

  const whenOf = (when: FakeWhen): Record<string, unknown> =>
    "date" in when ? { date: when.date } : { dateTime: when.dateTime, ...(when.timeZone === undefined ? {} : { timeZone: when.timeZone }) };

  const conferenceOf = (conference: FakeConference): Record<string, unknown> => ({
    ...(conference.conferenceId === undefined ? {} : { conferenceId: conference.conferenceId }),
    conferenceSolution: {
      key: { type: "hangoutsMeet" },
      name: conference.solutionName ?? "Google Meet",
      ...(conference.iconUri === undefined ? {} : { iconUri: conference.iconUri }),
    },
    entryPoints: conference.entryPoints.map((entryPoint) => ({
      entryPointType: entryPoint.entryPointType,
      uri: entryPoint.uri,
      ...(entryPoint.label === undefined ? {} : { label: entryPoint.label }),
      ...(entryPoint.meetingCode === undefined ? {} : { meetingCode: entryPoint.meetingCode }),
      // The four the file may never carry, served together because that is how a phone entry point
      // carries them.
      ...(entryPoint.withSecrets === true
        ? { pin: "4417", accessCode: "6621", passcode: "8829", password: "hunter2" }
        : {}),
    })),
    ...(conference.notes === undefined ? {} : { notes: conference.notes }),
    ...(conference.signature === undefined ? {} : { signature: conference.signature }),
  });

  /** One `Event` resource in whichever of the three observed shapes the fixture asked for. */
  const resourceOf = (event: FakeCalendarEvent): Record<string, unknown> => {
    const etag = `"${3572942589007198n + BigInt(state.seq)}"`;
    const htmlLink = "https://www.google.com/calendar/event?eid=REDACTED";
    const status = event.status ?? "confirmed";

    if (event.shape === "deleted-minimal") {
      // ⚠ Google's whole guarantee, and the fixture is the absence rather than the presence: no
      // `start`, no `end`, no `summary`, no `etag`, no `htmlLink`, no `updated`. `eventType` and
      // `recurrence` are served only if the fixture asked for them, because a live tombstone may
      // carry either and the diagnostic under test reads both.
      return {
        kind: "calendar#event",
        id: event.id,
        status: "cancelled",
        ...(event.recurrence === undefined ? {} : { recurrence: [...event.recurrence] }),
        ...(event.eventType === undefined ? {} : { eventType: event.eventType }),
      };
    }

    if (event.shape === "cancelled-minimal") {
      // ⚠ The **documented** minimum, and Google guarantees nothing else here: no `summary`, no
      // `start`, no `updated`, possibly no `etag` [`calendar-api-facts.md` §4].
      return {
        kind: "calendar#event",
        id: event.id,
        status: "cancelled",
        ...(event.recurringEventId === undefined ? {} : { recurringEventId: event.recurringEventId }),
        ...(event.originalStartTime === undefined ? {} : { originalStartTime: whenOf(event.originalStartTime) }),
      };
    }

    if (event.shape === "details-hidden") {
      // ⚠ The ten fields of the live capture, in its order. Adding one here would make the
      // renderer's *hidden from us* branch pass against a shape Google does not send.
      return {
        kind: "calendar#event",
        etag,
        id: event.id,
        status,
        htmlLink,
        updated: event.updated ?? "2026-08-11T18:01:34.503Z",
        ...(event.start === undefined ? {} : { start: whenOf(event.start) }),
        ...(event.end === undefined ? {} : { end: whenOf(event.end) }),
        visibility: event.visibility ?? "private",
        iCalUID: `${event.id}@google.com`,
      };
    }

    return {
      kind: "calendar#event",
      etag,
      id: event.id,
      status,
      htmlLink,
      ...(event.created === undefined ? {} : { created: event.created }),
      updated: event.updated ?? "2026-08-11T18:17:01.945Z",
      ...(event.summary === undefined ? {} : { summary: event.summary }),
      ...(event.description === undefined ? {} : { description: event.description }),
      ...(event.location === undefined ? {} : { location: event.location }),
      ...(event.visibility === undefined ? {} : { visibility: event.visibility }),
      ...(event.transparency === undefined ? {} : { transparency: event.transparency }),
      creator: { email: "sharer@example.test" },
      organizer: { email: "owner@example.test", displayName: "capture-test", self: true },
      ...(event.start === undefined ? {} : { start: whenOf(event.start) }),
      ...(event.end === undefined ? {} : { end: whenOf(event.end) }),
      ...(event.endTimeUnspecified === true ? { endTimeUnspecified: true } : {}),
      ...(event.recurrence === undefined ? {} : { recurrence: [...event.recurrence] }),
      ...(event.recurringEventId === undefined ? {} : { recurringEventId: event.recurringEventId }),
      ...(event.originalStartTime === undefined ? {} : { originalStartTime: whenOf(event.originalStartTime) }),
      iCalUID: `${event.recurringEventId ?? event.id}@google.com`,
      sequence: 0,
      ...(event.attendees === undefined ? {} : { attendees: event.attendees.map((attendee) => ({ ...attendee })) }),
      ...(event.attendeesOmitted === true ? { attendeesOmitted: true } : {}),
      ...(event.guestsCanSeeOtherGuests === undefined ? {} : { guestsCanSeeOtherGuests: event.guestsCanSeeOtherGuests }),
      ...(event.hangoutLink === undefined ? {} : { hangoutLink: event.hangoutLink }),
      ...(event.conference === undefined ? {} : { conferenceData: conferenceOf(event.conference) }),
      ...(event.attachments === undefined
        ? {}
        : {
            attachments: event.attachments.map((attachment) => ({
              fileId: attachment.fileId ?? "1AbCdEfGhIjKlMnOpQrStUvWxYz",
              fileUrl: attachment.fileUrl,
              title: attachment.title,
              mimeType: attachment.mimeType,
              iconLink: "https://drive-thirdparty.googleusercontent.com/16/type/application/pdf",
            })),
          }),
      // Per-viewer notification settings, and one of the fields `raw.ts` refuses by name — served
      // because Google serves it, so a Normalizer that read it would have something to read.
      reminders: { useDefault: true },
      ...(event.eventType === undefined ? {} : { eventType: event.eventType }),
    };
  };

  const entryOf = (entry: FakeCalendarListEntry): Record<string, unknown> => ({
    kind: "calendar#calendarListEntry",
    etag: '"1786471357872207"',
    id: entry.id,
    ...(entry.summary === undefined ? {} : { summary: entry.summary }),
    ...(entry.summaryOverride === undefined ? {} : { summaryOverride: entry.summaryOverride }),
    timeZone: "Europe/Moscow",
    colorId: "18",
    backgroundColor: "#b99aff",
    foregroundColor: "#000000",
    ...(entry.primary === true ? { primary: true } : {}),
    ...(entry.hidden === true ? { hidden: true } : {}),
    ...(entry.deleted === true ? { deleted: true } : {}),
    selected: entry.selected ?? true,
    // ⚠ `null` means *omit the key*, not *send null* — see {@link FakeCalendarListEntry.accessRole}.
    ...(entry.accessRole === null ? {} : { accessRole: entry.accessRole ?? "owner" }),
    defaultReminders: [],
    conferenceProperties: { allowedConferenceSolutionTypes: ["hangoutsMeet"] },
  });

  const pageOf = <T>(
    all: readonly T[],
    params: URLSearchParams,
    size: number,
    ceiling: number,
  ): { slice: readonly T[]; nextPageToken?: string } => {
    const asked = Number(params.get("maxResults") ?? "0");
    if (asked > ceiling) throw new UnsupportedRequest(`maxResults ${asked} is over the documented maximum of ${ceiling}`);
    const capped = size <= 0 ? all.length : Math.min(asked > 0 ? asked : all.length, size);
    const from = Number(params.get("pageToken") ?? "0");
    const slice = all.slice(from, from + capped);
    const next = from + slice.length;
    if (next >= all.length) return { slice };
    // ⚠ `state.stuckPageToken` hands back the token this page was fetched with — see the property's
    // own note for why a fake needs to be able to do that at all.
    return { slice, nextPageToken: String(state.stuckPageToken ? from : next) };
  };

  const only = (params: URLSearchParams, allowed: ReadonlySet<string>, what: string): void => {
    for (const key of params.keys()) {
      if (!allowed.has(key)) throw new UnsupportedRequest(`this Source sends no \`${key}\` on ${what}`);
    }
  };

  const handle = (url: URL): { status: number; body?: unknown; text?: string } => {
    const params = url.searchParams;
    const path = url.pathname;

    if (path === "/calendar/v3/users/me/calendarList") {
      // ⚠ A `syncToken` here would be the same mistake as below, and this listing never carries one
      // either.
      only(params, CALENDAR_LIST_PARAMS, "calendarList.list");
      const showHidden = params.get("showHidden") === "true";
      const showDeleted = params.get("showDeleted") === "true";
      const all = entries
        .filter((entry) => showHidden || entry.hidden !== true)
        .filter((entry) => showDeleted || entry.deleted !== true)
        .map(entryOf);
      const { slice, nextPageToken } = pageOf(all, params, state.calendarPageSize, CALENDAR_LIST_MAX_RESULTS_CEILING);
      return {
        status: 200,
        body: {
          kind: "calendar#calendarList",
          items: slice,
          // ⚠ Present on the last page only, exactly as the live API sends it — 18 pages, the token
          // on page 18 and on no earlier one. The plugin must read it nowhere.
          ...(nextPageToken === undefined ? { nextSyncToken: "CAL-SYNC-TOKEN" } : { nextPageToken }),
        },
      };
    }

    const listing = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(path);
    if (listing) {
      const calendarId = decodeURIComponent(listing[1] as string);

      // ⚠⚠ Answered with the **captured** body rather than with a generic refusal: this is what
      // Google returns for a token sent beside a request restriction, and this plugin always sends
      // `showDeleted`.
      if (params.has("syncToken")) {
        return { status: 400, body: CALENDAR_CURSOR_LADDER[3].body };
      }
      only(params, EVENTS_PARAMS, "events.list");
      // ⚠⚠ Refused rather than served, because Google **tolerates it in silence** and answers with
      // the same events under different `id`s — the one flip that re-identifies a whole corpus.
      if (params.get("singleEvents") !== "false") {
        throw new UnsupportedRequest("this Source reads series, so `singleEvents` must be sent and must be `false`");
      }

      const held = events.get(calendarId);
      // ⚠ Row 17's fixture: a calendar that is un-shared or deleted answers `404 notFound` — **not**
      // `200` with zero events. That is the whole reason a pre-check was not built.
      if (held === undefined) {
        return { status: 404, body: googleError(404, "notFound", "Not Found") };
      }

      const showDeleted = params.get("showDeleted") === "true";
      const all = [...held.values()]
        // ⚠ *"Cancelled instances arrive anyway"* — Google's own words. A cancelled **exception** is
        // returned under `showDeleted=false`; a cancelled **top-level** event is not  —
        // ⚠⚠ **except that a live account sent one anyway**, which is what `deleted-minimal` stands
        // for and the only shape exempted here.
        .filter(
          (event) =>
            showDeleted ||
            event.status !== "cancelled" ||
            event.recurringEventId !== undefined ||
            event.servedWhenDeletedHidden,
        )
        .sort((left, right) => left.seq - right.seq)
        .map((event) => event.resource);
      const { slice, nextPageToken } = pageOf(all, params, state.pageSize, EVENTS_MAX_RESULTS_CEILING);

      const body = {
        kind: "calendar#events",
        summary: entries.find((entry) => entry.id === calendarId)?.summary ?? calendarId,
        items: slice,
        ...(nextPageToken === undefined ? { nextSyncToken: "EVT-SYNC-TOKEN" } : { nextPageToken }),
      };
      if (!oversized.has(calendarId)) return { status: 200, body };

      // ⚠ **A real oversized listing, not a faked error.** The padding goes into the first item's
      // `description` — which is what a 32 MiB page of whole `Event` resources actually is — so the
      // ceiling that fires is the **transport's**, streaming, and `ResponseTooLarge` reaches the
      // classifier the way it would from Google. Calendar is the first Source whose trigger is a
      // *listing*.
      const serialised = JSON.stringify(body);
      const pad = "A".repeat(Math.max(0, state.oversizeBytes - serialised.length + 1));
      const padded = {
        ...body,
        items: slice.map((item, index) => (index === 0 ? { ...item, description: pad } : item)),
      };
      return { status: 200, text: JSON.stringify(padded) };
    }

    return { status: 404, body: googleError(404, "notFound", `no fake-google-calendar route for ${path}`) };
  };

  const respond = (
    url: URL,
    authorization: string | undefined,
  ): { status: number; body?: unknown; text?: string; headers?: Record<string, string> } => {
    requests.push(`${url.pathname}${url.search}`);

    if (!/^Bearer\s+.+$/i.test(authorization ?? "")) {
      return { status: 401, body: googleError(401, "authError", "Invalid Credentials") };
    }

    const queued = failures.findIndex(
      (failure) =>
        (failure.whenPathContains === undefined || url.pathname.includes(failure.whenPathContains)) &&
        (failure.whenQueryContains === undefined || url.search.includes(failure.whenQueryContains)),
    );
    if (queued >= 0) {
      const failure = failures.splice(queued, 1)[0] as FakeCalendarFailure;
      const message = failure.message ?? failure.reason ?? "refused";
      return {
        status: failure.status,
        body:
          failure.body !== undefined
            ? failure.body
            : failure.reason === undefined
              ? { code: failure.status, message }
              : googleError(failure.status, failure.reason, message, failure.domain),
        ...(failure.retryAfterSeconds === undefined ? {} : { headers: { "retry-after": String(failure.retryAfterSeconds) } }),
      };
    }

    try {
      return handle(url);
    } catch (error) {
      if (error instanceof UnsupportedRequest) {
        // Calendar's own `400 global/invalid`, which is what an unrecognised parameter earns —
        // and which `errors.ts` answers `fatal`, loudly, as row 20.
        return { status: 400, body: googleError(400, "invalid", error.message, "global") };
      }
      throw error;
    }
  };

  const store = (calendarId: string, event: StoredEvent): void => {
    const held = events.get(calendarId) ?? new Map<string, StoredEvent>();
    held.set(event.id, event);
    events.set(calendarId, held);
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const answer = respond(url, request.headers.authorization);
    const payload = answer.text ?? JSON.stringify(answer.body);
    response.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) }).end(payload);
  });
  const listener = await listenOnEphemeralPort(server, "the fake Google Calendar API");

  return {
    endpoints: { calendarApiBaseUrl: `${listener.url}/calendar/v3` },
    host: `127.0.0.1:${listener.port}`,
    requests,

    get pageSize() {
      return state.pageSize;
    },
    set pageSize(value: number) {
      state.pageSize = value;
    },
    get calendarPageSize() {
      return state.calendarPageSize;
    },
    set calendarPageSize(value: number) {
      state.calendarPageSize = value;
    },
    get oversizeBytes() {
      return state.oversizeBytes;
    },
    set oversizeBytes(value: number) {
      state.oversizeBytes = value;
    },
    get stuckPageToken() {
      return state.stuckPageToken;
    },
    set stuckPageToken(value: boolean) {
      state.stuckPageToken = value;
    },
    get errorEnvelope() {
      return state.errorEnvelope;
    },
    set errorEnvelope(value: "shallow" | "wrapped") {
      state.errorEnvelope = value;
    },

    addCalendar(entry: FakeCalendarListEntry): void {
      const at = entries.findIndex((held) => held.id === entry.id);
      if (at >= 0) entries[at] = entry;
      else entries.push(entry);
    },
    duplicateCalendarEntry(entry: FakeCalendarListEntry): void {
      entries.push(entry);
    },
    delist(calendarId: string): void {
      for (let at = entries.length - 1; at >= 0; at -= 1) if (entries[at]?.id === calendarId) entries.splice(at, 1);
    },
    deleteCalendar(calendarId: string): void {
      for (let at = entries.length - 1; at >= 0; at -= 1) if (entries[at]?.id === calendarId) entries.splice(at, 1);
      events.delete(calendarId);
    },
    emptyCalendar(calendarId: string): void {
      // The store **exists and is empty**, which is what makes this a `200` with no items rather than
      // the `404` above.
      events.set(calendarId, new Map<string, StoredEvent>());
    },

    schedule(calendarId: string, event: FakeCalendarEvent): void {
      state.seq += 1;
      store(calendarId, {
        id: event.id,
        recurringEventId: event.recurringEventId,
        status: cancelledShape(event) ? "cancelled" : (event.status ?? "confirmed"),
        resource: resourceOf(event),
        servedWhenDeletedHidden: event.shape === "deleted-minimal",
        seq: state.seq,
      });
    },
    reschedule(calendarId: string, event: FakeCalendarEvent): void {
      const held = events.get(calendarId)?.get(event.id);
      if (held === undefined) throw new Error(`fake-google-calendar: no event ${event.id} on ${calendarId} to reschedule`);
      store(calendarId, {
        id: event.id,
        recurringEventId: event.recurringEventId,
        status: cancelledShape(event) ? "cancelled" : (event.status ?? "confirmed"),
        resource: resourceOf(event),
        servedWhenDeletedHidden: event.shape === "deleted-minimal",
        // Its own place in the listing, so an edit is an edit rather than a reordering.
        seq: held.seq,
      });
    },
    putResource(calendarId: string, resource: Readonly<Record<string, unknown>>): void {
      state.seq += 1;
      const id = String(resource.id);
      store(calendarId, {
        id,
        recurringEventId: typeof resource.recurringEventId === "string" ? resource.recurringEventId : undefined,
        status: typeof resource.status === "string" ? resource.status : "confirmed",
        resource: { ...resource },
        // ⚠ A verbatim resource is served **as sent**, including a cancelled one that
        // `showDeleted=false` is documented to withhold. This method's whole contract is
        // *this body came off the wire*, so re-deciding whether Google would have sent it would make
        // the fixture argue with its own capture.
        servedWhenDeletedHidden: true,
        seq: state.seq,
      });
    },
    cancelEvent(calendarId: string, eventId: string): void {
      events.get(calendarId)?.delete(eventId);
    },

    oversizeCalendar(calendarId: string): void {
      oversized.add(calendarId);
    },

    failNext(failure: FakeCalendarFailure): void {
      failures.push(failure);
    },
    close: (): Promise<void> =>
      new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/** What this fake answers a request it does not implement — Calendar's own `400`, served loudly. */
class UnsupportedRequest extends Error {
  constructor(message: string) {
    super(`fake-google-calendar: ${message}`);
    this.name = "UnsupportedRequest";
  }
}

// Redacted wire fixtures
//
// ⚠ These are **wire bodies**, redacted and otherwise byte-faithful: the shared calendar id →
// `CAL0000…`, both addresses → `sharer@example.com` / `owner@example.com`, `htmlLink` →
// `eid=REDACTED`, the Meet id → `abc-defg-hij`, the Cloud project number → zeroes. Nothing else was
// altered. The wire shape and field ordering are preserved.

/** The fixture calendar identifier. */
export const CAPTURED_CALENDAR_ID =
  "CAL0000000000000000000000000000000000000000000000000000000000000@group.calendar.google.com";

/**
 * ⚠⚠ **The measured quota `403`'s message, verbatim** — one body, identical across all **580**
 * throttles provoked by 1 500 requests at concurrency 60.
 */
export const CALENDAR_QUOTA_403_MESSAGE =
  "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user' of service " +
  "'calendar-json.googleapis.com' for consumer 'project_number:000000000000'.";

/**
 * ⚠⚠ **The quota `403` in full, with both of its traps intact** — a trimmed fixture would delete
 * exactly the two things the capture was worth taking for.
 *
 * 1. **`"status": "PERMISSION_DENIED"`** — a throttle announcing itself with the string an access
 *    refusal would use. A classifier keying on it would file **every** throttle as a permanent
 *    access failure and refuse the Connection for ever; and the string is *always* lying here,
 *    because Calendar documents no permission `403` at all.
 * 2. **`details[]`'s second, differently-spelled reason** — `"RATE_LIMIT_EXCEEDED"` in
 *    SCREAMING_SNAKE under `google.rpc.ErrorInfo`, against `errors[0].reason`'s camelCase
 *    `"rateLimitExceeded"`. Two reason fields, two spellings, one meaning; `errors.ts` matches one
 *    of them deliberately and says which.
 *
 * ⚠ It also carries the free confirmation. which is what the plugin's `refillPerMinute` is declared against.
 */
export const CALENDAR_QUOTA_403_BODY = {
  code: 403,
  message: CALENDAR_QUOTA_403_MESSAGE,
  errors: [{ message: CALENDAR_QUOTA_403_MESSAGE, domain: "usageLimits", reason: "rateLimitExceeded" }],
  status: "PERMISSION_DENIED",
  details: [
    {
      "@type": "type.googleapis.com/google.rpc.ErrorInfo",
      reason: "RATE_LIMIT_EXCEEDED",
      domain: "googleapis.com",
      metadata: {
        quota_location: "global",
        service: "calendar-json.googleapis.com",
        quota_unit: "1/min/{project}/{user}",
        consumer: "projects/000000000000",
        quota_metric: "calendar-json.googleapis.com/default",
        quota_limit: "defaultPerMinutePerUser",
        quota_limit_value: "600",
      },
    },
    {
      "@type": "type.googleapis.com/google.rpc.Help",
      links: [{ description: "Request a higher quota limit.", url: "https://cloud.google.com/docs/quotas/help/request_increase" }],
    },
  ],
};

/**
 * ⚠⚠ **The cursor-failure ladder — four rungs, two of them `400`s, every body captured off the
 * wire**.
 *
 *  **A classifier that watches only `410` misfiles both `400`s**,
 * and the two `400`s are the free guardrail in the set: Google diagnoses our own
 * request-construction bug explicitly instead of tolerating it. That is the sharp contrast with the
 * parameter that is *not* on the restricted list — `singleEvents`, which Google tolerates in total
 * silence while the two arms return the same events under different `id`s.
 *
 * All four land on `fatal` in this build: the first has no arm (no cursor is stored), the second
 * falls through the `410` block's default, and the two `400`s are row 20.
 */
export const CALENDAR_CURSOR_LADDER = [
  {
    rung: "410 calendar/fullSyncRequired — a truncated syncToken",
    status: 410,
    body: {
      errors: [
        {
          domain: "calendar",
          reason: "fullSyncRequired",
          message: "Sync token is no longer valid, a full sync is required.",
          locationType: "parameter",
          location: "syncToken",
        },
      ],
      code: 410,
      message: "Sync token is no longer valid, a full sync is required.",
    },
  },
  {
    rung: "410 calendar/updatedMinTooLongAgo — a parameter we never send",
    status: 410,
    body: {
      errors: [
        {
          domain: "calendar",
          reason: "updatedMinTooLongAgo",
          message: "The requested minimum modification time lies too far in the past.",
          locationType: "parameter",
          location: "updatedMin",
        },
      ],
      code: 410,
      message: "The requested minimum modification time lies too far in the past.",
    },
  },
  {
    rung: "400 global/invalid — a cursor that is not a token at all",
    status: 400,
    body: {
      errors: [{ domain: "global", reason: "invalid", message: "Invalid sync token value." }],
      code: 400,
      message: "Invalid sync token value.",
    },
  },
  {
    rung: "400 calendar/syncTokenWithRequestRestrictions — a cursor beside a restricted parameter",
    status: 400,
    body: {
      errors: [
        {
          domain: "calendar",
          reason: "syncTokenWithRequestRestrictions",
          message: "Sync token cannot be used with other request restrictions.",
        },
      ],
      code: 400,
      message: "Sync token cannot be used with other request restrictions.",
    },
  },
] as const;

/**
 * ⚠⚠ **A details-hidden event, whole: ten fields** — a private event on a calendar shared to us at
 * `reader`.
 *
 * **Google strips by omission, not by substitution.** Gone: `summary`, `description`, `location`,
 * `creator`, `organizer`, `created`, `sequence`, `reminders`, `eventType`, `conferenceData`,
 * `hangoutLink`. There is no `"Busy"` placeholder, no empty string and no `null` — so a hidden event
 * discloses **that it exists and when it occupies**, and nothing else.
 */
export const CALENDAR_HIDDEN_EVENT = {
  kind: "calendar#event",
  etag: '"3572942589007198"',
  id: "59s69c2cs5ho9c3qd0hrf54fr4",
  status: "confirmed",
  htmlLink: "https://www.google.com/calendar/event?eid=REDACTED",
  updated: "2026-08-11T18:01:34.503Z",
  start: { dateTime: "2026-08-12T22:00:00+03:00", timeZone: "Europe/Moscow" },
  end: { dateTime: "2026-08-12T23:00:00+03:00", timeZone: "Europe/Moscow" },
  visibility: "private",
  iCalUID: "59s69c2cs5ho9c3qd0hrf54fr4@google.com",
};

/**
 * **Its ordinary twin on the same calendar, in the same response: twenty fields.**
 *
 * Both were fetched by one `events.list`, so the difference between them is attributable to
 * visibility alone. ⚠ Note `visibility` is **present on the hidden one and absent here**: default
 * visibility is expressed by the key not being there at all.
 */
export const CALENDAR_ORDINARY_EVENT = {
  kind: "calendar#event",
  etag: '"3572942525231646"',
  id: "4klvcmvh6n9d0vimqmleg4skn3",
  status: "confirmed",
  htmlLink: "https://www.google.com/calendar/event?eid=REDACTED",
  created: "2026-08-11T18:01:01.000Z",
  updated: "2026-08-11T18:01:02.615Z",
  summary: "Default visibility event",
  description: "Description",
  location: "Moscow, Russia",
  creator: { email: "sharer@example.com" },
  organizer: { email: CAPTURED_CALENDAR_ID, displayName: "capture-test", self: true },
  start: { dateTime: "2026-08-11T21:30:00+03:00", timeZone: "Europe/Moscow" },
  end: { dateTime: "2026-08-11T22:30:00+03:00", timeZone: "Europe/Moscow" },
  iCalUID: "4klvcmvh6n9d0vimqmleg4skn3@google.com",
  sequence: 0,
  hangoutLink: "https://meet.google.com/abc-defg-hij",
  conferenceData: {
    entryPoints: [
      { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij", label: "meet.google.com/abc-defg-hij" },
    ],
    conferenceSolution: {
      key: { type: "hangoutsMeet" },
      name: "Google Meet",
      iconUri:
        "https://fonts.gstatic.com/s/i/productlogos/meet_2020q4/v6/web-512dp/logo_meet_2020q4_color_2x_web_512dp.png",
    },
    conferenceId: "abc-defg-hij",
  },
  reminders: { useDefault: true },
  eventType: "default",
};

/**
 * ⚠⚠ **The owner-side control, and the fixture without which the wrong test passes.**
 *
 * An event marked Private on the work account's **own** calendar comes back **complete** — 17
 * fields, `summary` present — carrying the same `"visibility":"private"`. Owner-side privacy is
 * metadata; reader-side privacy is redaction; **the wire says the same word for both.** So the test
 * a renderer can actually use is the **conjunction** `visibility === "private"` *and* `summary`
 * absent — and absence of `summary` alone is not enough either, because an untitled event has none.
 *
 * ⚠ **Constructed from the capture file's description rather than copied from a body**: §1 records
 * the field count and the two facts above but does not reproduce this response. It is the ordinary
 * capture plus the one word, under its own id because it was a **different event on a different
 * calendar** — which is exactly what the description says it is, and it is marked so that nobody
 * later reads it as byte-faithful.
 */
export const CALENDAR_OWNER_PRIVATE_EVENT = {
  ...CALENDAR_ORDINARY_EVENT,
  id: "7hq2m0d8lk4p1vn6saeu3rt9bc",
  iCalUID: "7hq2m0d8lk4p1vn6saeu3rt9bc@google.com",
  summary: "Private on my own calendar",
  visibility: "private",
};

/** **A recurring series' master** (`singleEvents=false`), captured [research file, *incidental*]. */
export const CALENDAR_SERIES_MASTER = {
  kind: "calendar#event",
  etag: '"3572944443890078"',
  id: "057khs72ivdjqk9pa7a9clafvi",
  status: "confirmed",
  htmlLink: "https://www.google.com/calendar/event?eid=REDACTED",
  created: "2026-08-11T18:16:10.000Z",
  updated: "2026-08-11T18:17:01.945Z",
  summary: "series-test",
  creator: { email: "sharer@example.com" },
  organizer: { email: CAPTURED_CALENDAR_ID, displayName: "capture-test", self: true },
  start: { dateTime: "2026-08-12T11:15:00+03:00", timeZone: "Europe/Moscow" },
  end: { dateTime: "2026-08-12T12:15:00+03:00", timeZone: "Europe/Moscow" },
  // ⚠ An array of raw RFC 5545 strings, and Google supplied `WKST=MO` **unasked** — an `RRULE` we
  // store is Google's spelling, not the user's.
  recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=4;BYDAY=WE"],
  iCalUID: "057khs72ivdjqk9pa7a9clafvi@google.com",
  sequence: 0,
  reminders: { useDefault: true },
  eventType: "default",
};

/**
 * ⚠⚠ **A cancelled exception as the live API sends it: eighteen fields, `summary`, `start`, `end`,
 * `creator` and `organizer` all present** — the finding that corrects an expectation.
 *
 * **Observed, it arrives complete — and that does not overturn the guarantee**: Google documents a
 * *minimum*, and a minimum honoured generously today is still a minimum. Hence both shapes live
 * here, and {@link CALENDAR_CANCELLED_EXCEPTION_MINIMAL} is the other one.
 *
 * ⚠ Note its `id`: `<masterId>_<basicTimeUTC>`. **Google hands us fragment ids**, and a walk that
 * named those against a Manifest of series ids would name nothing the Manifest holds — which is the
 * hazard `seriesIdOf` exists to close and the reason this fixture must never be addressed directly.
 */
export const CALENDAR_CANCELLED_EXCEPTION_OBSERVED = {
  kind: "calendar#event",
  etag: '"3572944443890078"',
  id: "057khs72ivdjqk9pa7a9clafvi_20260826T081500Z",
  status: "cancelled",
  htmlLink: "https://www.google.com/calendar/event?eid=REDACTED",
  created: "2026-08-11T18:16:10.000Z",
  updated: "2026-08-11T18:17:01.945Z",
  summary: "series-test",
  creator: { email: "sharer@example.com" },
  organizer: { email: CAPTURED_CALENDAR_ID, displayName: "capture-test", self: true },
  start: { dateTime: "2026-08-26T11:15:00+03:00", timeZone: "Europe/Moscow" },
  end: { dateTime: "2026-08-26T12:15:00+03:00", timeZone: "Europe/Moscow" },
  recurringEventId: "057khs72ivdjqk9pa7a9clafvi",
  originalStartTime: { dateTime: "2026-08-26T11:15:00+03:00", timeZone: "Europe/Moscow" },
  iCalUID: "057khs72ivdjqk9pa7a9clafvi@google.com",
  sequence: 1,
  reminders: { useDefault: true },
  eventType: "default",
};

/**
 * ⚠⚠ **The same object at Google's documented minimum: three fields and nothing else**
 * [`calendar-api-facts.md` §4].
 *
 * This is the **routine** object — every declined or deleted occurrence of a weekly standup is one —
 * and any renderer that reaches for `summary` or `updated` here crashes or lies. The prototype's
 * version of that failure put a deleted occurrence on somebody's disk as a file named after its own
 * id.
 *
 * ⚠ **Documented rather than observed**, which is the opposite provenance from every other constant
 * in this file and is why it is labelled: a fixture built to the observed shape alone would test a
 * shape the documentation does not promise, and one built to this alone would test a shape the live
 * API does not currently send.
 */
export const CALENDAR_CANCELLED_EXCEPTION_MINIMAL = {
  kind: "calendar#event",
  id: "057khs72ivdjqk9pa7a9clafvi_20260902T081500Z",
  status: "cancelled",
  recurringEventId: "057khs72ivdjqk9pa7a9clafvi",
  originalStartTime: { dateTime: "2026-09-02T11:15:00+03:00", timeZone: "Europe/Moscow" },
};

/**
 * **The shared calendar's `calendarList` entry**, captured — evidence for ruling Q5's selection
 * screen [research file, *incidental*].
 *
 * A human's shared calendar and a machine-generated
 * one are **both** `accessRole. "reader"` with no type discriminator. The only observable difference
 * in that account was the id suffix — `@group.calendar.google.com` against
 * `@group.v.calendar.google.com` — and that distinction is **documented nowhere**, so it may not be
 * relied on.
 */
export const CALENDAR_LIST_ENTRY_CAPTURE = {
  kind: "calendar#calendarListEntry",
  etag: '"1786471357872207"',
  id: CAPTURED_CALENDAR_ID,
  summary: "capture-test",
  timeZone: "Europe/Moscow",
  colorId: "18",
  backgroundColor: "#b99aff",
  foregroundColor: "#000000",
  selected: true,
  accessRole: "reader",
  defaultReminders: [],
  conferenceProperties: { allowedConferenceSolutionTypes: ["hangoutsMeet"] },
};
