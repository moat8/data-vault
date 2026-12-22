import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { googleCalendarSource } from "../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { ObjectReadFailure, SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import type { AddressableExtractor, ExtractorContext } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import {
  GOOGLE_CALENDAR_SOURCE_TYPE,
  type CalendarConfig,
  calendarConfigSchema,
} from "../src/modules/ingestion/sources/google-calendar/config.js";
import {
  CalendarApi,
  CalendarEventsUnbounded,
  CalendarListingTooLarge,
  everyCalendarListEntry,
  primaryCalendarIdOf,
} from "../src/modules/ingestion/sources/google-calendar/calendar-api.js";
import {
  CalendarEventUndated,
  classifyCalendarError,
} from "../src/modules/ingestion/sources/google-calendar/errors.js";
import {
  CalendarAccountUnknown,
  CalendarAddressUnreadable,
  calendarExtractor,
} from "../src/modules/ingestion/sources/google-calendar/extractor.js";
import {
  CALENDAR_EVENT_SERIES_KIND,
  type CalendarSeriesRaw,
} from "../src/modules/ingestion/sources/google-calendar/raw.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import {
  CALENDAR_CANCELLED_EXCEPTION_MINIMAL,
  CALENDAR_CANCELLED_EXCEPTION_OBSERVED,
  CALENDAR_HIDDEN_EVENT,
  CALENDAR_ORDINARY_EVENT,
  CALENDAR_OWNER_PRIVATE_EVENT,
  CALENDAR_QUOTA_403_BODY,
  CALENDAR_SERIES_MASTER,
  type FakeCalendar,
  startFakeGoogleCalendar,
} from "./support/fake-google-calendar.js";

/**
 * **The Calendar read path — the walk and the addressed read — driven against a fake calendar**.
 *
 * The Extractor is constructed **directly** rather than through `SourceRuntime`, exactly as
 * `gmail-read.test.ts` builds Gmail's: this file owns the questions that are the *Extractor's* and
 * would be answered only indirectly through a read — which calls the walk makes and with which
 * parameters, what a page boundary does to a composed series, what an orphan fragment costs, and
 * what one series' `Entity` holds field by field. The runtime's own halves (coverage, the deletion
 * permit, the addressed batch) are proved against the registered plugin in wave 6.
 *
 * What is real here is everything below the port: the real `FetchHttpTransport` with its host
 * allowlist and its 32 MiB streaming ceiling, the real classifier, the real `CalendarApi`, the real
 * `corpus.ts`, and a fake that refuses any parameter this Source does not send.
 *
 * ⚠ **Read `support/fake-google-calendar.ts`'s header for what a fake calendar can and cannot
 * prove.** The three properties this file leans on hardest are its deliberate cruelties: a
 * `calendarList` entry and a calendar's events are **two separate stores**, so an Extractor that
 * read the intersection would come back short here too; `pageSize` is **2**, so a master and its
 * exception are routinely on different pages; and `singleEvents=true` is **refused** rather than
 * expanded, because Google tolerates that flip in total silence while re-identifying the corpus.
 */

const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000cafe";
const ACCOUNT = "work@example.test";
const TEAM = "team@example.test";
/** ⚠ Google's own holiday calendars carry a `#` **and** an `@`. */
const HOLIDAYS = "en.uk#holiday@group.v.calendar.google.com";
const SHARED_FREE_BUSY = "busy@example.test";

let calendar: FakeCalendar;
let extractor: AddressableExtractor<CalendarConfig, CalendarSeriesRaw>;
let selection: string[];

beforeEach(async () => {
  calendar = await startFakeGoogleCalendar();
  extractor = calendarExtractor(calendar.endpoints);
  selection = [];
  seedCalendars();
});

afterEach(async () => {
  await calendar?.close();
});

/**
 * The account every test starts from: the person's own calendar carrying a series and a single
 * event, a shared one, a hidden holiday calendar whose id needs escaping, and a `freeBusyReader`
 * share that must never be read.
 */
function seedCalendars(): void {
  calendar.addCalendar({ id: ACCOUNT, summary: ACCOUNT, primary: true, accessRole: "owner" });
  calendar.addCalendar({ id: TEAM, summary: "Team standups", accessRole: "reader" });
  calendar.addCalendar({ id: HOLIDAYS, summary: "Holidays in the UK", accessRole: "reader", hidden: true });
  calendar.addCalendar({ id: SHARED_FREE_BUSY, summary: "Someone else", accessRole: "freeBusyReader" });

  // A series: a master, one moved occurrence and one cancelled one. At `pageSize: 2` the three do
  // not fit on one page, which is the point [24 item 5].
  calendar.schedule(ACCOUNT, {
    id: "standup",
    summary: "Standup",
    start: { dateTime: "2026-03-02T09:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-03-02T09:15:00+00:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=6;BYDAY=MO"],
  });
  calendar.schedule(ACCOUNT, {
    id: "standup_20260309T090000Z",
    summary: "Standup (moved)",
    recurringEventId: "standup",
    originalStartTime: { dateTime: "2026-03-09T09:00:00+00:00", timeZone: "Europe/London" },
    start: { dateTime: "2026-03-09T11:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-03-09T11:15:00+00:00", timeZone: "Europe/London" },
  });
  calendar.schedule(ACCOUNT, {
    id: "standup_20260316T090000Z",
    status: "cancelled",
    recurringEventId: "standup",
    originalStartTime: { dateTime: "2026-03-16T09:00:00+00:00", timeZone: "Europe/London" },
  });
  // A series of one — the same type with an empty `recurrence`, never a second shape.
  calendar.schedule(ACCOUNT, {
    id: "one-off",
    summary: "Coffee with Dana",
    start: { dateTime: "2026-04-01T14:00:00+02:00", timeZone: "Europe/Berlin" },
    end: { dateTime: "2026-04-01T15:00:00+02:00", timeZone: "Europe/Berlin" },
  });

  // ⚠ The **same event id on two calendars** — one invitation landing on two lists, which is why
  // identity is compound.
  calendar.schedule(TEAM, { id: "one-off", summary: "Coffee with Dana", start: { dateTime: "2026-04-01T14:00:00+02:00" } });

  calendar.schedule(HOLIDAYS, { id: "may-day", summary: "Early May bank holiday", start: { date: "2026-05-04" }, end: { date: "2026-05-05" } });

  // Never read, and the assertion is over `requests` rather than over the corpus [ruling 2 amended].
  calendar.schedule(SHARED_FREE_BUSY, { id: "not-ours", summary: "Busy", start: { dateTime: "2026-03-02T10:00:00Z" } });
}

function session(options: { readonly signal?: AbortSignal } = {}): RuntimeSourceSession {
  return new RuntimeSourceSession({
    sourceType: GOOGLE_CALENDAR_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: options.signal ?? new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [calendar.host], authorize: tokenAuthorizer(googleCalendarSource.authKind, "an-access-token") }),
  });
}

function context(overrides: Partial<ExtractorContext<CalendarConfig>> = {}): ExtractorContext<CalendarConfig> {
  return {
    config: calendarConfigSchema.parse({ selection }),
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: null,
    mode: "full",
    providerAccountId: ACCOUNT,
    ...overrides,
  };
}

/** Drains one walk. There is no decline arm: an `alwaysFull` Source reads the corpus every time. */
async function walk(
  overrides: Partial<ExtractorContext<CalendarConfig>> = {},
  options: { readonly signal?: AbortSignal } = {},
): Promise<{ readonly entities: Entity<CalendarSeriesRaw>[]; readonly session: RuntimeSourceSession }> {
  const opened = session(options);
  const entities: Entity<CalendarSeriesRaw>[] = [];
  for await (const entity of extractor.enumerate(opened, context(overrides))) entities.push(entity);
  return { entities, session: opened };
}

const addressed = (entities: readonly Entity<CalendarSeriesRaw>[]): string[] => entities.map((entity) => String(entity.stableId)).sort();

const seriesIn = (entities: readonly Entity<CalendarSeriesRaw>[], sourceObjectId: string): Entity<CalendarSeriesRaw> => {
  const found = entities.find((entity) => String(entity.stableId) === sourceObjectId);
  if (found === undefined) throw new Error(`no series ${sourceObjectId} in [${addressed(entities).join(", ")}]`);
  return found;
};

const eventsListingsIn = (requests: readonly string[]): string[] => requests.filter((request) => request.includes("/events?"));

describe("the walk — 1 + one listing per calendar, and every parameter written out [28 §1.6]", () => {
  it("lists `calendarList` once and every readable calendar once, in the corpus's order", async () => {
    const { entities } = await walk();

    // **1 + one page per selected calendar**. `calendarList.list` runs on every read whether or not a
    // selection exists, because three things need it and none of them is optional.
    expect(calendar.requests.filter((request) => request.includes("/calendarList"))).toHaveLength(1);
    // The account's calendar holds four resources at `pageSize: 2`, so it is two pages; the
    // `freeBusyReader` share is not called at all.
    expect(eventsListingsIn(calendar.requests).map((request) => request.split("/events?")[0])).toEqual([
      `/calendar/v3/calendars/${encodeURIComponent(ACCOUNT)}`,
      `/calendar/v3/calendars/${encodeURIComponent(ACCOUNT)}`,
      `/calendar/v3/calendars/${encodeURIComponent(TEAM)}`,
      `/calendar/v3/calendars/${encodeURIComponent(HOLIDAYS)}`,
    ]);
    expect(addressed(entities)).toEqual([`${HOLIDAYS}~may-day`, `${TEAM}~one-off`, `${ACCOUNT}~one-off`, `${ACCOUNT}~standup`]);
  });

  it("⚠⚠ sends `singleEvents=false`, `showDeleted=false` and `maxResults=250` on every listing", async () => {
    await walk();

    // The assertion is over what was **sent**, not over what came back: the fake's own defaults
    // match Google's, so a plugin that stopped writing them out would still get the right answer
    // [`fake-gmail.ts`'s `includeSpamTrash` note, transposed].
    for (const request of eventsListingsIn(calendar.requests)) {
      expect(request, request).toContain("singleEvents=false");
      expect(request, request).toContain("showDeleted=false");
      expect(request, request).toContain("maxResults=250");
    }
    // ⚠ Never 2 500: at whole `Event` resources a 2 500-event page can reach the transport's 32 MiB
    // ceiling, and `maxResults: 250` **is** the bounded listing `source-registry.ts` asks for.
    expect(calendar.requests.some((request) => request.includes("maxResults=2500"))).toBe(false);
  });

  it("sends `showHidden=true` and `showDeleted=false` on `calendarList.list`, and reads the hidden calendar", async () => {
    const { entities } = await walk();

    const listing = calendar.requests.find((request) => request.includes("/calendarList")) ?? "";
    expect(listing).toContain("showHidden=true");
    expect(listing).toContain("showDeleted=false");
    expect(listing).toContain("maxResults=250");
    // ⚠ A tidied sidebar is not a corpus change: `hidden` is display state, and inheriting
    // `showHidden`'s `false` default would delete this calendar's files at the next pulse.
    expect(addressed(entities)).toContain(`${HOLIDAYS}~may-day`);
  });

  it("⚠⚠ calls a selected id that `calendarList` does not hold — absence never suppresses a call [27 A4]", async () => {
    // De-listing is not un-sharing. The events are still there and Google still answers `200`.
    calendar.delist(TEAM);
    selection = [ACCOUNT, TEAM];

    const { entities } = await walk();

    expect(eventsListingsIn(calendar.requests).some((request) => request.includes(encodeURIComponent(TEAM)))).toBe(true);
    expect(addressed(entities)).toContain(`${TEAM}~one-off`);
    // ⚠ And with no entry to read, the calendar's name and role are **dropped rather than fetched**: no `calendars.get` anywhere, and the file omits `moat8_calendar`.
    const series = seriesIn(entities, `${TEAM}~one-off`);
    expect(series.raw.calendar).toBeUndefined();
    expect(series.raw.calendarAccessRole).toBeUndefined();
    expect(calendar.requests.some((request) => request.endsWith(`/calendars/${encodeURIComponent(TEAM)}`))).toBe(false);
  });

  it("⚠⚠ never calls a present entry saying `freeBusyReader`, even when it is explicitly selected", async () => {
    selection = [ACCOUNT, SHARED_FREE_BUSY];

    const { entities } = await walk();

    // A positive observation in a documented closed enum, not an inference from silence — and the
    // accepted cost is that the calendar's files leave every Device at the next pulse.
    expect(eventsListingsIn(calendar.requests).some((request) => request.includes(encodeURIComponent(SHARED_FREE_BUSY)))).toBe(false);
    expect(addressed(entities).some((id) => id.startsWith(SHARED_FREE_BUSY))).toBe(false);
    // …and the calendar is not merely unread: it is not in the corpus, so nothing about it reaches
    // the skip list either. There is no true `SourceOutcome` for *"this container has nothing
    // readable in it"*, and a false one would cost the read its deletion permit every pulse.
  });

  it("⚠⚠ says the read was incomplete when the corpus law leaves **no** calendar to read [31 F1]", async () => {
    // **A Vault-emptying defect, and it needs no failure to reach.** `calendarsToRead` legitimately
    // answers `[]` — every selected calendar downgraded to `freeBusyReader` by their owners, or an
    // account whose `calendarList` is empty — and the loop body then never runs, so the generator
    // ends *on its own terms*: `#coverage` answers `full-connection` over an empty kept set and
    // `deleteAbsentFromConnection` removes **every Manifest row of the Connection**. One request,
    // nothing seen, no failure recorded anywhere, and a person's whole calendar folder gone from
    // every Device. `source-runtime.ts`'s census arm has carried exactly this guard, in its own
    // nouns,; `alwaysFull` had none and Calendar is its first real producer.
    selection = [SHARED_FREE_BUSY];

    const { entities, session: opened } = await walk();

    expect(entities).toEqual([]);
    expect(opened.incompleteReasons).toHaveLength(1);
    expect(opened.incompleteReasons[0]).toContain("no calendar of this Connection was read");
    // And it is `markIncomplete` rather than a throw, because nothing failed: the account has nothing
    // this Connection may read *today*, which is true and may be temporary.
    expect(eventsListingsIn(calendar.requests)).toEqual([]);
  });

  it("⚠⚠ but a calendar that legitimately holds **no events** is a complete read of an empty container", async () => {
    // ⚠ **The guard above is on zero *containers read*, never on zero *objects seen*** — the boundary
    // this test is the whole of. A calendar whose last event was cancelled must still earn the
    // deletion permit, or the file that event left behind stays on every Device for ever, and the
    // Connection's deletions are suspended permanently by a routine condition.
    calendar.emptyCalendar(TEAM);
    selection = [TEAM];

    const { entities, session: opened } = await walk();

    expect(entities).toEqual([]);
    // The container **was** read — `200` with no items, which `emptyCalendar` is the fixture for and
    // which is a different answer from `deleteCalendar`'s `404` [31 F9].
    expect(eventsListingsIn(calendar.requests).some((request) => request.includes(encodeURIComponent(TEAM)))).toBe(true);
    expect(opened.incompleteReasons).toEqual([]);
  });

  it("⚠ reads a calendar whose entry carries no `accessRole` at all [31 F9]", async () => {
    // `corpus.ts`'s deliberate branch: the field is documented as always present, so its absence is
    // an unfamiliar response rather than a statement about access — and the conservative answer for
    // *"a calendar Google told us about and said nothing about"* is to call it. Until this fake could
    // omit the key, that branch had no reachable fixture and refusing on a missing field would have
    // hidden a person's calendar from them with every test still green.
    calendar.addCalendar({ id: TEAM, summary: "Team standups", accessRole: null });
    selection = [TEAM];

    const { entities } = await walk();

    expect(addressed(entities)).toContain(`${TEAM}~one-off`);
    expect(seriesIn(entities, `${TEAM}~one-off`).raw.calendarAccessRole).toBeUndefined();
  });

  it("records no cursor — `alwaysFull` means `connections.cursor` stays NULL", async () => {
    const { session: opened } = await walk();

    // The fake serves a `nextSyncToken` on the last page of every listing, exactly as Google does.
    // Reading it is what a later reader would do first, and it is the one thing that would make the
    // `singleEvents` hazard reachable.
    expect(opened.recordedCursor).toEqual({ recorded: false, cursor: undefined });
    expect(calendar.requests.some((request) => request.includes("syncToken"))).toBe(false);
  });
});

describe("the account, out of the listing the read already makes [28 §1.11]", () => {
  it("answers the `primary` entry's id, trimmed and lowercased", async () => {
    calendar.addCalendar({ id: "  WORK@Example.TEST  ", summary: "Mixed case", primary: true });

    const entries = await everyCalendarListEntry(new CalendarApi(session(), calendar.endpoints));

    // Google's primary calendar id **is** the account address, so this slot and the read share an
    // endpoint and a price. Lowercased because the value is two things at once: half of
    // `(vault_id, source_type, provider_account_id)` and a **path segment** in every file — a case
    // difference in either is a second Connection to one account, or a second folder for one.
    expect(primaryCalendarIdOf(entries)).toBe("work@example.test");
  });

  it("answers `undefined` when nothing says `primary`, so the caller can refuse rather than invent", async () => {
    calendar.deleteCalendar(ACCOUNT);
    calendar.addCalendar({ id: TEAM, summary: "Team standups", accessRole: "reader" });

    const entries = await everyCalendarListEntry(new CalendarApi(session(), calendar.endpoints));

    // An empty identity would make the same-account check match every other broken Calendar
    // Connection **and** put two accounts' files at one prefix [`gmail.ts`, verbatim].
    expect(primaryCalendarIdOf(entries)).toBeUndefined();
  });

  it("drains every page, because a `primary` on page two is still the account", async () => {
    calendar.calendarPageSize = 1;

    const entries = await everyCalendarListEntry(new CalendarApi(session(), calendar.endpoints));

    expect(entries.map((entry) => entry.id)).toEqual([ACCOUNT, TEAM, HOLIDAYS, SHARED_FREE_BUSY]);
  });
});

describe("the composition — a series is composed whole, or not at all [25 §2]", () => {
  it("⚠⚠ groups a master on page 1 with its exception on page 2 — the group closes per calendar", async () => {
    // The rule wave 4 exists to prove: *a group is closed only when the calendar's last page has
    // been drained* [24 item 5]. At `pageSize: 2` the account's four resources are three pages.
    const { entities } = await walk();

    const standup = seriesIn(entities, `${ACCOUNT}~standup`);
    expect(standup.raw.exceptions.map((exception) => exception.eventId)).toEqual([
      "standup_20260309T090000Z",
      "standup_20260316T090000Z",
    ]);
    // A fragment is never an object: two exceptions, and neither is addressed.
    expect(addressed(entities)).not.toContain(`${ACCOUNT}~standup_20260309T090000Z`);
  });

  it("⚠⚠ emits nothing for a calendar whose second page fails, and the generator is finished", async () => {
    // Buffer-then-emit, proved rather than asserted: page 1's two resources were already in the map
    // when page 2 failed, and **no entity was consumed**. On a walking pass that is
    // `answeredSinceThrowing: false` → `truncated` → `#coverage` answers `incremental` → nothing is
    // deleted. A half-composed series never existed as a value.
    calendar.failNext({ status: 500, reason: "backendError", whenPathContains: encodeURIComponent(ACCOUNT), whenQueryContains: "pageToken=" });

    const iterator = extractor.enumerate(session(), context())[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow();
    // ⚠ And it stays finished: `enumerate` is `resumable()` over a generator that yields **no
    // skips**, so a throw ends the walk instead of resuming it over a corpus with a hole in it.
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("sorts the exceptions by the occurrence they replace, tie-broken on the id", async () => {
    // Seeded in the wrong order on purpose: the order must be a function of the set rather than of
    // the order the pages arrived in, because under `alwaysFull` nothing downstream can catch a
    // renderer whose bytes depend on arrival order.
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, { id: "series", summary: "S", start: { dateTime: "2026-01-05T09:00:00Z" }, recurrence: ["RRULE:FREQ=WEEKLY"] });
    calendar.schedule(TEAM, { id: "c", status: "cancelled", recurringEventId: "series", originalStartTime: { dateTime: "2026-03-02T09:00:00Z" } });
    calendar.schedule(TEAM, { id: "a", status: "cancelled", recurringEventId: "series", originalStartTime: { dateTime: "2026-01-19T09:00:00Z" } });
    // ⚠ The same instant written two ways — `+03:00` and `Z` — so a sort on the provider's string
    // would order these two by their spelling.
    calendar.schedule(TEAM, { id: "b", status: "cancelled", recurringEventId: "series", originalStartTime: { dateTime: "2026-02-02T12:00:00+03:00" } });
    calendar.schedule(TEAM, { id: "aa", status: "cancelled", recurringEventId: "series", originalStartTime: { dateTime: "2026-01-19T09:00:00Z" } });
    selection = [TEAM];

    const { entities } = await walk();

    expect(seriesIn(entities, `${TEAM}~series`).raw.exceptions.map((exception) => exception.eventId)).toEqual([
      "a",
      "aa",
      "b",
      "c",
    ]);
  });

  it("⚠⚠ drops an orphan fragment — no object, no skip, and no `markIncomplete` [25 §3]", async () => {
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, { id: "kept", summary: "Kept", start: { dateTime: "2026-01-05T09:00:00Z" } });
    calendar.schedule(TEAM, {
      id: "gone_20260119T090000Z",
      status: "cancelled",
      recurringEventId: "gone",
      originalStartTime: { dateTime: "2026-01-19T09:00:00Z" },
    });
    selection = [TEAM];

    const warned: string[] = [];
    const logged = vi.spyOn(Logger.prototype, "warn").mockImplementation((message: unknown) => {
      warned.push(String(message));
    });

    const { entities, session: opened } = await walk().finally(() => logged.mockRestore());

    expect(addressed(entities)).toEqual([`${TEAM}~kept`]);
    // Not `skipped` — there is no true `SourceOutcome` for a fragment, and a false one costs the
    // deletion permit for a routine event. Not `markIncomplete` — an orphan of a deleted master is a
    // **permanent** condition, and permanent incompleteness suspends deletion for the whole
    // Connection for ever, which is `exportSizeLimitExceeded` exactly.
    expect(opened.incompleteReasons).toEqual([]);

    // ⚠ **So the log line is the entire report, and it owes a count and a consequence** [31 F11]. The
    // drop is correct, but *this walk does not name that series* — and a completed walk's silence is
    // what `deleteAbsentFromConnection` reads as a deletion, so whoever finds this line is looking at
    // the pulse that took the file.
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("gone_20260119T090000Z");
  });

  it("composes a cancelled exception in **both** of its shapes, from the captured bodies", async () => {
    // The observed 18-field form and the documented three-field minimum, side by side — a fixture
    // built to either alone tests a shape the other source of truth does not promise.
    calendar.deleteCalendar(TEAM);
    calendar.putResource(TEAM, CALENDAR_SERIES_MASTER);
    calendar.putResource(TEAM, CALENDAR_CANCELLED_EXCEPTION_OBSERVED);
    calendar.putResource(TEAM, CALENDAR_CANCELLED_EXCEPTION_MINIMAL);
    selection = [TEAM];

    const { entities } = await walk();

    const series = seriesIn(entities, `${TEAM}~${CALENDAR_SERIES_MASTER.id}`);
    expect(series.raw.exceptions).toEqual([
      { kind: "cancelled", eventId: CALENDAR_CANCELLED_EXCEPTION_OBSERVED.id, originalStartAt: { kind: "timed", dateTime: "2026-08-26T11:15:00+03:00", timeZone: "Europe/Moscow" } },
      { kind: "cancelled", eventId: CALENDAR_CANCELLED_EXCEPTION_MINIMAL.id, originalStartAt: { kind: "timed", dateTime: "2026-09-02T11:15:00+03:00", timeZone: "Europe/Moscow" } },
    ]);
    // ⚠ A cancelled fragment renders from three fields **and nothing else**, whatever the wire
    // carried: the observed body has a `summary`, and reaching for it here is how the prototype
    // materialised a deleted occurrence as a file named after its own id.
    expect(series.raw.exceptions.every((exception) => !("event" in exception))).toBe(true);
    expect(series.raw.master.recurrence).toEqual(["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=4;BYDAY=WE"]);
  });

  it("carries a modified exception's own resource in full, minus `recurrence`", async () => {
    const { entities } = await walk();

    const [moved] = seriesIn(entities, `${ACCOUNT}~standup`).raw.exceptions;
    expect(moved?.kind).toBe("modified");
    if (moved?.kind !== "modified") throw new Error("the moved occurrence is a modified exception");
    // Not a diff against the master: a diff needs an equality over arrays whose order is the
    // provider's, and an order-sensitive comparison makes the file depend on arrival order.
    expect(moved.event.summary).toBe("Standup (moved)");
    expect(moved.event.recurrence).toEqual([]);
  });

  it("makes a series of one the same shape with an empty `recurrence` — never a second shape", async () => {
    const { entities } = await walk();

    const oneOff = seriesIn(entities, `${ACCOUNT}~one-off`);
    expect(oneOff.raw.master.recurrence).toEqual([]);
    expect(oneOff.raw.exceptions).toEqual([]);
    expect(oneOff.kind).toBe(CALENDAR_EVENT_SERIES_KIND);
  });
});

/**
 * And the third occurrence of one shape.**.
 *
 * A live account served this plugin a resource with no `start`; `requireWhen` threw
 * `CalendarEventUndated`; no row in `errors.ts` named it, so it fell to `fatal`, which is read-wide;
 * and **one event ended every read of the whole Connection on every pulse, permanently**. The Vault
 * never filled. `exportSizeLimitExceeded` (stage 1) and Gmail's label check (stage 2) are the same
 * story in the two plugins before this one.
 *
 * These tests are about the **reaction** and not about the classifier — which is exactly what the
 * adversarial read of this stage missed, because a classifier can be right in a file nothing calls.
 * Two reactions, and the split is the decision:
 *
 * - a resource Google **documents** as startless is **not enumerated at all** — it is an absence, and
 *   absence is how this Source deletes;
 * - anything else undated is one **skipped** object and the walk carries on.
 */
describe("a resource with no start — not enumerated, or skipped, and never read-wide", () => {
  /** Every `warn` this walk emitted, with the spy always restored. */
  async function walkWatchingTheLog(): Promise<{ readonly entities: Entity<CalendarSeriesRaw>[]; readonly warned: string[] }> {
    const warned: string[] = [];
    const logged = vi.spyOn(Logger.prototype, "warn").mockImplementation((message: unknown) => {
      warned.push(String(message));
    });
    const { entities } = await walk().finally(() => logged.mockRestore());
    return { entities, warned };
  }

  it("⚠⚠ does not enumerate a one-field cancelled tombstone, and reads the rest of the calendar", async () => {
    // The shape Google documents and this fake serves under `showDeleted=false` because a live
    // account did: *"Deleted events are only guaranteed to have the `id` field populated"*.
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, { id: "42nkelu3kmjje7fprmpk5ahqjq", shape: "deleted-minimal" });
    calendar.schedule(TEAM, { id: "kept", summary: "Kept", start: { dateTime: "2026-01-06T09:00:00Z" } });
    selection = [TEAM];

    const { entities } = await walkWatchingTheLog();

    expect(addressed(entities)).toEqual([`${TEAM}~kept`]);
  });

  it("⚠ logs no attendee, summary or organiser — a log is not a Vault", async () => {
    calendar.deleteCalendar(TEAM);
    // The tombstone arrives stripped, but a `putResource` one can carry anything, and the diagnostic
    // must read the six fields and **only** the six.
    calendar.putResource(TEAM, {
      kind: "calendar#event",
      id: "leaky",
      status: "cancelled",
      summary: "Divorce lawyer",
      location: "12 Harley Street",
      attendees: [{ email: "lawyer@example.test", displayName: "M. Sharp" }],
      organizer: { email: "alice@example.test" },
    });
    selection = [TEAM];

    const { warned } = await walkWatchingTheLog();

    expect(warned[0]).toContain("leaky (no usable start;");
    for (const secret of ["Divorce lawyer", "Harley Street", "lawyer@example.test", "M. Sharp", "alice@example.test"]) {
      expect(warned[0]).not.toContain(secret);
    }
  });

  it("⚠ caps an attacker-shaped `start`, so one resource cannot own the log", async () => {
    calendar.deleteCalendar(TEAM);
    calendar.putResource(TEAM, {
      kind: "calendar#event",
      id: "long",
      status: "cancelled",
      start: { dateTime: "x".repeat(4096) },
    });
    selection = [TEAM];

    const { warned } = await walkWatchingTheLog();

    expect(warned[0]).toContain("…");
    expect(warned[0]?.length).toBeLessThan(1024);
  });

  it("⚠⚠ a startless **master** takes its fragments with it, and they are not reported as orphans", async () => {
    // The master's grave is not *a master this read did not see*: telling an operator to hunt for a
    // page that never existed is a worse line than saying the series is gone.
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, { id: "standup", shape: "deleted-minimal", recurrence: ["RRULE:FREQ=WEEKLY"] });
    calendar.schedule(TEAM, {
      id: "standup_20260316T090000Z",
      status: "cancelled",
      recurringEventId: "standup",
      originalStartTime: { dateTime: "2026-03-16T09:00:00Z" },
    });
    calendar.schedule(TEAM, { id: "kept", summary: "Kept", start: { dateTime: "2026-01-06T09:00:00Z" } });
    selection = [TEAM];

    const { entities, warned } = await walkWatchingTheLog();

    expect(addressed(entities)).toEqual([`${TEAM}~kept`]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).not.toContain("a recurring event this read did not see");
  });

  it("⚠ drops a cancelled exception stripped **below** its documented minimum, and keeps its series", async () => {
    // Google guarantees a cancelled exception `id`, `recurringEventId` and `originalStartTime`. One
    // that arrives without the third is undocumented — but it is still a *cancelled* resource, so it
    // is a hole we cannot place rather than an object, and its master is untouched.
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, {
      id: "standup",
      summary: "Standup",
      start: { dateTime: "2026-03-02T09:00:00Z" },
      recurrence: ["RRULE:FREQ=WEEKLY"],
    });
    calendar.schedule(TEAM, { id: "standup_20260316T090000Z", shape: "cancelled-minimal", recurringEventId: "standup" });
    selection = [TEAM];

    const { entities, warned } = await walkWatchingTheLog();

    expect(addressed(entities)).toEqual([`${TEAM}~standup`]);
    expect(seriesIn(entities, `${TEAM}~standup`).raw.exceptions).toEqual([]);
    expect(warned[0]).toContain("standup_20260316T090000Z");
  });

  it("⚠⚠ a **confirmed** resource with no start is one skip, and the walk carries on past it", async () => {
    // The residue Google documents nothing about. It may **not** be dropped: dropping a resource that
    // is an object takes a person's file off every Device because a string would not parse. Wrapped, thrown on this read's behalf, and the enumeration is asked
    // again.
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, { id: "undated", summary: "No start at all", shape: "details-hidden" });
    calendar.schedule(TEAM, { id: "kept", summary: "Kept", start: { dateTime: "2026-01-06T09:00:00Z" } });
    selection = [TEAM];

    const opened = session();
    const entities: Entity<CalendarSeriesRaw>[] = [];
    const thrown: unknown[] = [];
    const iterator = extractor.enumerate(opened, context())[Symbol.asyncIterator]();
    // The runtime's own loop, by hand: a throw is classified and the iterator asked for the *next*
    // value [`source-runtime.ts` `#enumerateOnce`].
    for (;;) {
      let step: IteratorResult<Entity<CalendarSeriesRaw>>;
      try {
        step = await iterator.next();
      } catch (error) {
        thrown.push(error);
        continue;
      }
      if (step.done === true) break;
      entities.push(step.value);
    }

    // ⚠ The walk did **not** end at the undated resource: the calendar's other series still arrived.
    expect(addressed(entities)).toEqual([`${TEAM}~kept`]);
    expect(thrown).toHaveLength(1);
    // Wrapped, because this one genuinely is about one object and the skip list wants its address.
    expect(thrown[0]).toBeInstanceOf(ObjectReadFailure);
    const failure = thrown[0] as ObjectReadFailure;
    expect(failure.subject).toBe(`the Calendar series ${TEAM}~undated`);
    expect(failure.failure).toBeInstanceOf(CalendarEventUndated);
    // ⚠⚠ And it is **not** read-wide, which is the entire defect: `unretrievable` skips one object.
    expect(classifyCalendarError(failure)).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
  });

  it("⚠⚠ answers `itemGone` for an address whose master is a tombstone, and composes nothing", async () => {
    // The addressed read groups through the same filter, so the master is held out, `CalendarSeriesGone`
    // fires on its own, and a Device is told *gone for that file* — which deletes nothing, because an
    // addressed read carries `addressed-object` coverage.
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, { id: "buried", shape: "deleted-minimal" });
    selection = [TEAM];

    const failed = await extractor
      .fetchObject(session(), context(), { sourceObjectId: `${TEAM}~buried`, kind: CALENDAR_EVENT_SERIES_KIND })
      .catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(ObjectReadFailure);
    expect(classifyCalendarError(failed)).toMatchObject({ kind: "itemGone" });
  });
});

describe("the Entity, field by field [28 §1.7, 26 §5]", () => {
  it("addresses the series `<calendarId>~<masterEventId>` and stamps `event_series`", async () => {
    const { entities } = await walk();

    const standup = seriesIn(entities, `${ACCOUNT}~standup`);
    expect(standup.kind).toBe(CALENDAR_EVENT_SERIES_KIND);
    expect(standup.sourceType).toBe(GOOGLE_CALENDAR_SOURCE_TYPE);
    expect(standup.raw.seriesId).toBe("standup");
    expect(standup.raw.account).toBe(ACCOUNT);
    // `breadcrumbs` is `[]` and `body` is `undefined`: a series is a composition rather than prose,
    // and its container is a path segment computed from `raw.calendarId` rather than a chain.
    expect(standup.breadcrumbs).toEqual([]);
    expect(standup.body).toBeUndefined();
  });

  it("dates the series from the **master's own start**, in UTC, with no wall clock anywhere", async () => {
    const { entities } = await walk();

    // The first occurrence, which is Google's own definition and the only aggregate that survives an
    // edit to a later occurrence — the moved exception at 11:00 must not move the file.
    expect(seriesIn(entities, `${ACCOUNT}~standup`).contentAt).toEqual(new Date("2026-03-02T09:00:00Z"));
    expect(seriesIn(entities, `${ACCOUNT}~standup`).raw.startsAt).toEqual(new Date("2026-03-02T09:00:00Z"));
  });

  it("⚠ reads a timed start through its offset, not its spelling — one offset from a month boundary", async () => {
    calendar.deleteCalendar(TEAM);
    // 2026-04-01T00:30:00+02:00 is 2026-03-31T22:30:00Z — the **previous month** in UTC, which is
    // the `<yyyy>/<mm>` bucket this value decides.
    calendar.schedule(TEAM, { id: "late", summary: "Late", start: { dateTime: "2026-04-01T00:30:00+02:00", timeZone: "Europe/Berlin" } });
    selection = [TEAM];

    const { entities } = await walk();

    expect(seriesIn(entities, `${TEAM}~late`).raw.startsAt.toISOString()).toBe("2026-03-31T22:30:00.000Z");
  });

  it("⚠ anchors an all-day date at UTC midnight and keeps the provider's own two shapes apart", async () => {
    const { entities } = await walk();

    const holiday = seriesIn(entities, `${HOLIDAYS}~may-day`);
    expect(holiday.raw.startsAt.toISOString()).toBe("2026-05-04T00:00:00.000Z");
    expect(holiday.raw.master.start).toEqual({ kind: "all_day", date: "2026-05-04" });
    // ⚠ **Exclusive** on the end, and the union is what stops a Normalizer inventing a timezone for
    // a bare date.
    expect(holiday.raw.master.end).toEqual({ kind: "all_day", date: "2026-05-05" });
  });

  it("carries `endTimeUnspecified` rather than dropping the end", async () => {
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, {
      id: "open",
      summary: "Open-ended",
      start: { dateTime: "2026-05-05T09:00:00Z" },
      end: { dateTime: "2026-05-05T09:00:00Z" },
      endTimeUnspecified: true,
    });
    selection = [TEAM];

    const { entities } = await walk();

    // `true` means `end` is present **and meaningless**, so the Normalizer omits `moat8_ends_at` and
    // says so in words. A raw pocket that dropped the end would make the two indistinguishable.
    const open = seriesIn(entities, `${TEAM}~open`).raw.master;
    expect(open.endTimeUnspecified).toBe(true);
    expect(open.end).toBeDefined();
  });

  it("names the calendar from `summaryOverride ?? summary`, and carries `accessRole` for the banner", async () => {
    calendar.addCalendar({ id: TEAM, summary: "Team standups", summaryOverride: "The team", accessRole: "reader" });

    const { entities } = await walk();

    const series = seriesIn(entities, `${TEAM}~one-off`);
    expect(series.raw.calendar).toBe("The team");
    // ⚠ An input to the disclosure banner and to nothing else: rendering the role as a *fact* would
    // make a file rewrite itself because somebody else changed a sharing setting.
    expect(series.raw.calendarAccessRole).toBe("reader");
  });

  it("takes `sourceUrl` from Google's own `htmlLink`, verbatim and never constructed", async () => {
    const { entities } = await walk();

    expect(seriesIn(entities, `${ACCOUNT}~standup`).sourceUrl).toBe("https://www.google.com/calendar/event?eid=REDACTED");
  });

  it("⚠⚠ renders a details-hidden event from the real ten-field capture, and its owner-side twin proves the conjunction", async () => {
    calendar.deleteCalendar(TEAM);
    calendar.putResource(TEAM, CALENDAR_HIDDEN_EVENT);
    calendar.putResource(TEAM, CALENDAR_ORDINARY_EVENT);
    calendar.putResource(TEAM, CALENDAR_OWNER_PRIVATE_EVENT);
    selection = [TEAM];

    const { entities } = await walk();

    const hidden = seriesIn(entities, `${TEAM}~${CALENDAR_HIDDEN_EVENT.id}`).raw.master;
    // Google strips by omission, not by substitution: no `"Busy"`, no empty string, no `null`.
    expect(hidden.summary).toBeUndefined();
    expect(hidden.description).toBeUndefined();
    expect(hidden.creator).toBeUndefined();
    expect(hidden.organizer).toBeUndefined();
    expect(hidden.created).toBeUndefined();
    expect(hidden.visibility).toBe("private");
    // …and what it *does* disclose: that it exists, and when it occupies.
    expect(hidden.start).toEqual({ kind: "timed", dateTime: "2026-08-12T22:00:00+03:00", timeZone: "Europe/Moscow" });

    // ⚠⚠ The control that makes the renderer's test a **conjunction**: an event marked Private on
    // the person's own calendar arrives **complete** carrying the same word, so `visibility` alone
    // detects nothing and `summary`'s absence alone detects an untitled event.
    const ordinary = seriesIn(entities, `${TEAM}~${CALENDAR_ORDINARY_EVENT.id}`).raw.master;
    expect(ordinary.visibility).toBeUndefined();
    expect(ordinary.summary).toBe("Default visibility event");

    const ownerPrivate = seriesIn(entities, `${TEAM}~${CALENDAR_OWNER_PRIVATE_EVENT.id}`).raw.master;
    expect(ownerPrivate.visibility).toBe("private");
    expect(ownerPrivate.summary).toBe("Private on my own calendar");
  });

  it("keeps the join link and the meeting code, and flags an omission only when there was one", async () => {
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, {
      id: "meet",
      summary: "Meet",
      start: { dateTime: "2026-06-01T09:00:00Z" },
      conference: {
        conferenceId: "abc-defg-hij",
        solutionName: "Google Meet",
        signature: "AbCd",
        iconUri: "https://fonts.gstatic.com/logo.png",
        entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij", label: "meet.google.com/abc-defg-hij", meetingCode: "abc-defg-hij" }],
      },
    });
    calendar.schedule(TEAM, {
      id: "phone",
      summary: "Phone",
      start: { dateTime: "2026-06-02T09:00:00Z" },
      conference: {
        entryPoints: [{ entryPointType: "phone", uri: "tel:+44-20-0000-0000", withSecrets: true }],
      },
    });
    selection = [TEAM];

    const { entities } = await walk();

    const meet = seriesIn(entities, `${TEAM}~meet`).raw.master.conferencing;
    // ⚠ The common case has nothing to omit, so the file's *"we did not copy this"* notice must not
    // fire — a notice on every file makes *withheld* and *there was none* indistinguishable.
    expect(meet?.secretsOmitted).toBe(false);
    expect(meet?.entryPoints[0]?.meetingCode).toBe("abc-defg-hij");
    expect(meet?.entryPoints[0]?.uri).toBe("https://meet.google.com/abc-defg-hij");
    // The integrity token and the display asset are not carried at all.
    expect(JSON.stringify(meet)).not.toContain("AbCd");
    expect(JSON.stringify(meet)).not.toContain("logo.png");

    const phone = seriesIn(entities, `${TEAM}~phone`).raw.master.conferencing;
    expect(phone?.secretsOmitted).toBe(true);
    // ⚠⚠ And the four values are **never read off the wire into the pocket at all** — the omission
    // is structural rather than a redaction [ruling 5's amendment].
    expect(JSON.stringify(phone)).not.toContain("4417");
    expect(JSON.stringify(phone)).not.toContain("hunter2");
  });

  it("carries attendees verbatim with the two truth-flags, and attachments named but not fetched", async () => {
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, {
      id: "review",
      summary: "Review",
      start: { dateTime: "2026-06-03T09:00:00Z" },
      attendees: [
        { email: "ann@example.test", displayName: "Ann", responseStatus: "accepted", organizer: true },
        { email: "room-3@example.test", responseStatus: "accepted", resource: true, optional: true },
      ],
      attendeesOmitted: true,
      guestsCanSeeOtherGuests: false,
      attachments: [{ title: "Deck.pdf", fileUrl: "https://drive.google.com/file/d/1AbC/view", mimeType: "application/pdf" }],
    });
    selection = [TEAM];

    const { entities } = await walk();

    const review = seriesIn(entities, `${TEAM}~review`).raw.master;
    expect(review.attendees).toEqual([
      { email: "ann@example.test", displayName: "Ann", responseStatus: "accepted", organizer: true, optional: false, resource: false },
      { email: "room-3@example.test", displayName: undefined, responseStatus: "accepted", organizer: false, optional: true, resource: true },
    ]);
    // ⚠ A truth-flag on the rendering itself: a file rendered from this *is an incomplete rendering
    // that looks complete* unless it says so.
    expect(review.attendeesOmitted).toBe(true);
    expect(review.guestsCanSeeOtherGuests).toBe(false);
    expect(review.attachments).toEqual([
      { title: "Deck.pdf", fileUrl: "https://drive.google.com/file/d/1AbC/view", mimeType: "application/pdf" },
    ]);
  });
});

describe("failures — every one of them refuses to delete rather than deleting wrongly", () => {
  it("⚠⚠ refuses to read at all when the Connection has no account, before a single call", async () => {
    const opened = session();
    const iterator = extractor.enumerate(opened, context({ providerAccountId: undefined }))[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toBeInstanceOf(CalendarAccountUnknown);
    // A refused read costs a pulse; a made-up path segment costs a person's folder layout for good —
    // so nothing is spent before the check.
    expect(calendar.requests).toEqual([]);
    expect(classifyCalendarError(new CalendarAccountUnknown(CONNECTION_ID)).kind).toBe("fatal");
  });

  it("⚠⚠ a `404` on a selected calendar's listing is `fatal`, and it is row 17 firing for real", async () => {
    // The precondition and the row, together: `corpus.ts` makes the call, `errors.ts` places it.
    // Delete the calendar's events but keep it selected — un-shared or deleted at Google answers
    // `404 notFound`, *not* `200` with zero events.
    calendar.deleteCalendar(TEAM);
    selection = [ACCOUNT, TEAM];

    await expect(walk()).rejects.toSatisfy((error: unknown) => classifyCalendarError(error).kind === "fatal");
  });

  it("classifies the captured quota `403` as `throttled` through the real transport", async () => {
    calendar.failNext({ status: 403, body: CALENDAR_QUOTA_403_BODY, whenPathContains: "/events" });

    await expect(walk()).rejects.toSatisfy((error: unknown) => {
      const outcome = classifyCalendarError(error);
      // ⚠ `PERMISSION_DENIED` at the top level and `RATE_LIMIT_EXCEEDED` in `details[]` are both in
      // this body and neither is read: a classifier keying on either files every throttle as a
      // permanent access failure and refuses the Connection for ever.
      return outcome.kind === "throttled" && outcome.retryAfterMs === undefined;
    });
  });

  it("⚠ reads the reason out of the **wrapped** envelope too, which is the arm that costs nothing and saves a Vault", async () => {
    // Every capture is one level shallower than the envelope Google's reference documents, and
    // `errors.ts` reads both because reading only the wrong one makes `reasonOf` answer `undefined`
    // for **every** Calendar error: rows 5–7 stop firing and a throttle becomes `fatal`, which is a
    // Connection that dies on every pulse for as long as the account is over quota.
    calendar.errorEnvelope = "wrapped";
    calendar.failNext({ status: 403, reason: "rateLimitExceeded", domain: "usageLimits", whenPathContains: "/events" });

    await expect(walk()).rejects.toSatisfy((error: unknown) => classifyCalendarError(error).kind === "throttled");
  });

  it("⚠⚠ a listing over the transport's 32 MiB ceiling is read-wide, and Calendar is the first Source whose trigger is a listing", async () => {
    calendar.oversizeCalendar(ACCOUNT);

    // ⚠⚠ **`fatal` and not `unretrievable`**. `unretrievable` is a *skipping* outcome
    // and the runtime needs no wrapper to make one per-object, so this used to file an oversized
    // `events.list` page as a single skipped object — a `completed` read, a healthy dashboard, every
    // calendar after this one never listed, and the same thing again on every pulse for ever. The
    // trigger really is a listing, so the answer has to be one a listing may give.
    await expect(walk()).rejects.toBeInstanceOf(CalendarListingTooLarge);
    await expect(walk()).rejects.toSatisfy((error: unknown) => classifyCalendarError(error).kind === "fatal");
    // And it says which calendar, because a permanent failure whose repair is *lower the page size*
    // is useless without the name of the calendar that needs it [31 F5].
    await expect(walk()).rejects.toSatisfy((error: unknown) => classifyCalendarError(error).reason.includes(ACCOUNT));
  });

  it("⚠⚠ refuses a listing whose page token never advances, rather than paging it for ever [31 F3]", async () => {
    // **The hazard `calendarList.list`'s own guard was written against, on the loop that actually
    // spends the budget.** Both `events.list` loops had none: a `nextPageToken` that keeps arriving
    // and never moves is 600 requests a minute against a project-wide daily ceiling that cannot be
    // raised, every response a `200`, and a Vault that silently never updates. Without the guard this
    // test does not fail — it **hangs**, which is what the absence looks like in production too.
    calendar.stuckPageToken = true;
    selection = [ACCOUNT];

    await expect(walk()).rejects.toBeInstanceOf(CalendarEventsUnbounded);
    // The addressed read pages the same way and is guarded by the same rule, because it is the same
    // function: a `prepare` batch is a person waiting on a file, and a loop here answers nothing.
    await expect(
      extractor.fetchObject(session(), context(), { sourceObjectId: `${ACCOUNT}~standup`, kind: CALENDAR_EVENT_SERIES_KIND }),
    ).rejects.toSatisfy((error: unknown) => classifyCalendarError(error).kind === "fatal");
  }, 20_000);

  it("⚠⚠ a cancelled walk throws and never returns short", async () => {
    const controller = new AbortController();
    controller.abort();

    // A `return` here would end the enumeration **on its own terms** over a prefix of the corpus:
    // `#coverage` answers `full-connection`, the permit is earned, and reconciliation removes every
    // event the walk had not reached. Drive's crawl may return; a walk that has already emitted
    // cannot.
    await expect(walk({}, { signal: controller.signal })).rejects.toBeInstanceOf(SourceReadAborted);
  });
});

describe("`fetchObject` — the same call, the same parameters, the same composition [28 §2.C2]", () => {
  const refOf = (sourceObjectId: string) => ({ sourceObjectId, kind: CALENDAR_EVENT_SERIES_KIND });

  it("⚠⚠ composes byte-for-byte what the walk composed, which is why it re-lists rather than fetching one event", async () => {
    const { entities } = await walk();
    const walked = seriesIn(entities, `${ACCOUNT}~standup`);

    const fetched = await extractor.fetchObject(session(), context(), refOf(`${ACCOUNT}~standup`));

    // Written the other way — `events.get` + `events.instances` — the addressed render composes from
    // a **different resource set**, and under `alwaysFull` the compared column is `content_hash`, so
    // the file would flap on every alternation between a prepare and a pulse, for ever.
    expect(fetched.raw).toEqual(walked.raw);
    expect(String(fetched.stableId)).toBe(String(walked.stableId));
  });

  it("⚠⚠ resolves a duplicated `calendarList` id the same way the walk does, or the file flaps [31 F7]", async () => {
    // Two entries, one id, different names and different roles. The walk indexed the listing with a
    // `Map` (**last** wins) and this method resolved it with `.find` (**first** wins), so the two
    // composed a different `moat8_calendar` and a different disclosure banner for the same series —
    // and under `alwaysFull` the compared column is `content_hash`, so the file would rewrite itself
    // on every alternation between a pulse and a prepare, for ever, with no version able to notice.
    calendar.addCalendar({ id: TEAM, summary: "The first entry", accessRole: "reader" });
    calendar.duplicateCalendarEntry({ id: TEAM, summary: "The second entry", accessRole: "owner" });
    selection = [TEAM];

    const { entities } = await walk();
    const fetched = await extractor.fetchObject(session(), context(), refOf(`${TEAM}~one-off`));

    expect(fetched.raw).toEqual(seriesIn(entities, `${TEAM}~one-off`).raw);
    // Which of the two wins is decided once and stated: the **first**, because `corpus.ts` dedupes a
    // repeated id the same way. That the two agree matters more than which answer they agree on.
    expect(fetched.raw.calendar).toBe("The first entry");
  });

  it("⚠⚠ memoizes the listing per session, or fifty missed files on one calendar are fifty listings", async () => {
    const opened = session();
    const shared = context();

    await extractor.fetchObject(opened, shared, refOf(`${ACCOUNT}~standup`));
    const afterFirst = calendar.requests.length;
    await extractor.fetchObject(opened, shared, refOf(`${ACCOUNT}~one-off`));
    // ⚠ Concurrently, too: the memo stores the **promise**, set synchronously before the first
    // await, or four refs arriving at once start four listings.
    await Promise.all([
      extractor.fetchObject(opened, shared, refOf(`${ACCOUNT}~standup`)),
      extractor.fetchObject(opened, shared, refOf(`${ACCOUNT}~one-off`)),
    ]);

    expect(calendar.requests).toHaveLength(afterFirst);

    // …and a **different** session is a cold read, because the memo is the state of one read.
    await extractor.fetchObject(session(), shared, refOf(`${ACCOUNT}~standup`));
    expect(calendar.requests.length).toBeGreaterThan(afterFirst);
  });

  it("answers `itemGone` for a series a successful listing does not hold — and only then", async () => {
    const failure = await extractor
      .fetchObject(session(), context(), refOf(`${ACCOUNT}~deleted-since`))
      .catch((error: unknown) => error);

    // ⚠ Safe because the evidence is a `200` and the caller is the addressed read, which carries
    // `addressed-object` coverage and may never delete: the Device is told *gone for that file*, no
    // Manifest row is removed, and the next full read removes it through the one door that may.
    expect(failure).toBeInstanceOf(ObjectReadFailure);
    expect(classifyCalendarError(failure).kind).toBe("itemGone");
  });

  it("answers `itemGone` for a series that is nothing but orphan fragments", async () => {
    calendar.deleteCalendar(TEAM);
    calendar.schedule(TEAM, {
      id: "gone_20260119T090000Z",
      status: "cancelled",
      recurringEventId: "gone",
      originalStartTime: { dateTime: "2026-01-19T09:00:00Z" },
    });

    const failure = await extractor.fetchObject(session(), context(), refOf(`${TEAM}~gone`)).catch((error: unknown) => error);

    expect(classifyCalendarError(failure).kind).toBe("itemGone");
  });

  it("⚠ refuses an address it cannot read rather than guessing a calendar", async () => {
    const failure = await extractor.fetchObject(session(), context(), refOf("no-separator-here")).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ObjectReadFailure);
    expect((failure as ObjectReadFailure).failure).toBeInstanceOf(CalendarAddressUnreadable);
    // `fatal`, and louder than `itemGone` on purpose: an address this plugin cannot read is not
    // evidence that anything is gone.
    expect(classifyCalendarError(failure).kind).toBe("fatal");
  });

  it("⚠ splits the address from the **last** `~`, because a calendar id is an email address", async () => {
    const fetched = await extractor.fetchObject(session(), context(), refOf(`${HOLIDAYS}~may-day`));

    expect(fetched.raw.calendarId).toBe(HOLIDAYS);
    expect(fetched.raw.seriesId).toBe("may-day");
  });

  it("⚠ a `404` on the addressed listing is still `fatal`, and that residue is the price of not isolating a listing", async () => {
    calendar.deleteCalendar(TEAM);

    const failure = await extractor.fetchObject(session(), context(), refOf(`${TEAM}~one-off`)).catch((error: unknown) => error);

    // The calendar is gone; the next full read fails at the same call; it deletes nothing. Row 0
    // unwraps the `ObjectReadFailure` and row 17 answers, which is what keeps a listing's `404` from
    // ever becoming a per-object skip.
    expect(classifyCalendarError(failure).kind).toBe("fatal");
  });
});
