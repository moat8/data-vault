import type { FakeGraph, FakeGraphAnswer, FakeGraphRequest } from "./fake-graph.js";
import { prefers, select } from "./fake-graph-mail.js";

/**
 * **Outlook calendars on the fake Graph**. Mounted on the core with `graph.use`.
 *
 * `GET /me/calendars` names every calendar but an `unlisted` one, which still answers by id (a share the listing does
 * not show). `GET /me/calendars/{id}/events` names the calendar's events but an `unlisted` one; `…/events/{id}` answers
 * one. A `refused` calendar answers `403` to both (a share that needs `Calendars.Read.Shared`, §11). Every mailbox starts
 * with no calendar: a test adds the ones it needs.
 *
 * ## Provenance and limits
 *
 * - **It answers only what was asked.** An event carries the properties its `$select` names and every `@odata.*`
 *   annotation. A master's `exceptionOccurrences` come only when named in `$select` **and** in `$expand` (a `$select`
 *   nested inside `$expand` is not the documented form and gets none); its `cancelledOccurrences` only when selected.
 * - Each exception carries its `id` and "the applicable, selected properties" (example 3): every top-level `$select`
 *   name but the two series collections. `cancelledOccurrences` are `OID.<master id>.<YYYY-MM-DD>`; a series with none
 *   answers `[]` — what the service answers then is not documented.
 * - Example 3 spells an exception's `Subject` with a capital S; taken as a typo in the page, the fake says `subject`.
 * - The real listing holds single events and series masters only; a test may still add an `occurrence` or an
 *   `exception` to a calendar to prove the census ignores one.
 * - Times are UTC, as Graph states them when no `Prefer: outlook.timezone` is sent. `originalStart` is served on
 *   exceptions only: a standalone event does not return it, and a master's is not documented.
 * - The body is text only when `Prefer` asks `outlook.body-content-type="text"`, HTML otherwise.
 * - Event ids are unique across the mailbox, as immutable ids are. Default page size 10 for both listings (not
 *   documented, §12.1); a request's `$top` wins.
 * - By default an event answers by id only under its own calendar. Whether Graph checks the calendar segment of
 *   `…/calendars/{id}/events/{id}` is not verified; `anyCalendarById` makes it answer under any calendar, as Graph might.
 */

const DEFAULT_PAGE = 10;
const NOT_FOUND: FakeGraphAnswer = { status: 404, body: { error: { code: "ErrorItemNotFound", message: "The specified object was not found in the store." } } };
const ACCESS_DENIED: FakeGraphAnswer = { status: 403, body: { error: { code: "ErrorAccessDenied", message: "Access is denied. Check credentials and try again." } } };
const ROUTE = /^\/v1\.0\/me\/calendars(?:\/([^/]+)(?:\/(events)(?:\/([^/]+))?)?)?$/;
const SERIES_COLLECTIONS = ["exceptionOccurrences", "cancelledOccurrences"];
const RECURRENCE = {
  pattern: { type: "weekly", interval: 1, month: 0, dayOfMonth: 0, daysOfWeek: ["tuesday"], firstDayOfWeek: "sunday", index: "first" },
  range: { type: "noEnd", startDate: "2026-11-03", endDate: "0001-01-01", recurrenceTimeZone: "GMT Standard Time", numberOfOccurrences: 0 },
};

export type FakeEventType = "singleInstance" | "seriesMaster" | "occurrence" | "exception";

export interface FakeCalendarEntry {
  readonly id: string;
  name: string;
  readonly unlisted?: boolean;
  readonly refused?: boolean;
  /** Served over the computed entry; a key set to `undefined` is left out. */
  readonly raw?: Readonly<Record<string, unknown>>;
}

/** A changed occurrence of a series. */
export interface FakeException {
  readonly id: string;
  changeKey: string;
  readonly subject: string;
  /** `YYYY-MM-DDTHH:MM:SSZ`; the occurrence starts and ends there. */
  readonly originalStart: string;
}

export interface FakeEvent {
  readonly id: string;
  readonly calendarId: string;
  readonly type: FakeEventType;
  changeKey: string;
  readonly subject: string;
  readonly text: string;
  /** Offset-less, as Graph's `dateTime`. */
  readonly start: string;
  readonly end: string;
  /** A master's. */
  readonly exceptions: FakeException[];
  /** A master's cancelled dates, `YYYY-MM-DD`. */
  readonly cancelled: string[];
  /** Served over the computed event; a key set to `undefined` is left out. */
  readonly raw?: Readonly<Record<string, unknown>>;
  unlisted?: boolean;
}

type NewCalendar = Pick<FakeCalendarEntry, "id" | "name"> & Partial<Omit<FakeCalendarEntry, "id" | "name">>;
type NewEvent = Pick<FakeEvent, "id" | "calendarId"> & Partial<Omit<FakeEvent, "id" | "calendarId">>;

interface EventFields {
  readonly id: string;
  readonly changeKey: string;
  readonly type: FakeEventType;
  readonly subject: string;
  readonly text: string;
  readonly start: string;
  readonly end: string;
  readonly originalStart?: string;
}

export class FakeCalendar {
  private readonly calendars = new Map<string, FakeCalendarEntry>();
  private readonly events = new Map<string, FakeEvent>();
  /** An event read by id ignores the calendar segment of its path (any calendar but a refused one). */
  anyCalendarById = false;

  constructor(private readonly graph: FakeGraph) {
    graph.use((request) => this.answer(request));
  }

  addCalendar(calendar: NewCalendar): FakeCalendarEntry {
    this.calendars.set(calendar.id, calendar);
    return calendar;
  }

  calendar(id: string): FakeCalendarEntry {
    const found = this.calendars.get(id);
    if (found === undefined) throw new Error(`the fake mailbox has no calendar ${id}`);
    return found;
  }

  addEvent(event: NewEvent): FakeEvent {
    const added: FakeEvent = {
      type: "singleInstance",
      changeKey: `ck-${event.id}`,
      subject: `Subject ${event.id}`,
      text: `Body of ${event.id}`,
      start: "2026-11-03T09:00:00.0000000",
      end: "2026-11-03T09:30:00.0000000",
      exceptions: [],
      cancelled: [],
      ...event,
    };
    this.events.set(added.id, added);
    return added;
  }

  event(id: string): FakeEvent {
    const found = this.events.get(id);
    if (found === undefined) throw new Error(`the fake mailbox has no event ${id}`);
    return found;
  }

  /** Deleted at Microsoft: the listing no longer names it, and by id it answers `404`. */
  remove(id: string): void {
    this.events.delete(id);
  }

  /** The calendar's listing passes this event over; it still answers by id. */
  unlist(id: string): void {
    this.event(id).unlisted = true;
  }

  private answer(request: FakeGraphRequest): FakeGraphAnswer | undefined {
    if (request.method !== "GET") return undefined;
    const match = ROUTE.exec(request.path);
    if (match === null) return undefined;
    const [, encodedCalendar, events, encodedEvent] = match;
    if (encodedCalendar === undefined) {
      return this.listing(request, [...this.calendars.values()].filter((c) => c.unlisted !== true).map((c) => calendarWire(c)));
    }
    const calendar = this.calendars.get(decodeURIComponent(encodedCalendar));
    if (calendar === undefined) return NOT_FOUND;
    if (events === undefined) return { status: 200, body: select(calendarWire(calendar), request) };
    if (calendar.refused === true) return ACCESS_DENIED;
    if (encodedEvent === undefined) {
      const listed = [...this.events.values()].filter((e) => e.calendarId === calendar.id && e.unlisted !== true);
      return this.listing(request, listed.map((e) => eventWire(e, request)));
    }
    const event = this.events.get(decodeURIComponent(encodedEvent));
    if (event === undefined || (event.calendarId !== calendar.id && !this.anyCalendarById)) return NOT_FOUND;
    return { status: 200, body: { ...select(eventWire(event, request), request), ...seriesCollections(event, request) } };
  }

  private listing(request: FakeGraphRequest, all: readonly Record<string, unknown>[]): FakeGraphAnswer {
    return this.graph.page(request, all.map((wire) => select(wire, request)), DEFAULT_PAGE);
  }
}

/** A master's two collections, each only when asked in the documented form; never on any other event. */
function seriesCollections(event: FakeEvent, request: FakeGraphRequest): Record<string, unknown> {
  if (event.type !== "seriesMaster") return {};
  const selected = new Set((request.query.get("$select") ?? "").split(","));
  const expanded = (request.query.get("$expand") ?? "").split(",").includes("exceptionOccurrences");
  const out: Record<string, unknown> = {};
  if (selected.has("exceptionOccurrences") && expanded) {
    const applicable = new URLSearchParams(request.query);
    applicable.set("$select", [...selected].filter((name) => !SERIES_COLLECTIONS.includes(name)).join(","));
    const asked = { ...request, query: applicable };
    out.exceptionOccurrences = event.exceptions.map((x) => ({ id: x.id, ...select(exceptionWire(x, request), asked) }));
  }
  if (selected.has("cancelledOccurrences")) out.cancelledOccurrences = event.cancelled.map((date) => `OID.${event.id}.${date}`);
  return out;
}

function calendarWire(calendar: FakeCalendarEntry): Record<string, unknown> {
  return {
    id: calendar.id,
    name: calendar.name,
    changeKey: `ck-${calendar.id}`,
    isDefaultCalendar: false,
    canEdit: true,
    owner: { name: "Fake Graph User", address: "user@fake-graph.test" },
    ...calendar.raw,
  };
}

function exceptionWire(exception: FakeException, request: FakeGraphRequest): Record<string, unknown> {
  const at = exception.originalStart.replace("Z", ".0000000");
  return wireOf({ ...exception, type: "exception", text: `Body of ${exception.id}`, start: at, end: at }, request);
}

function eventWire(event: FakeEvent, request: FakeGraphRequest): Record<string, unknown> {
  return { ...wireOf(event, request), ...event.raw };
}

function wireOf(o: EventFields, request: FakeGraphRequest): Record<string, unknown> {
  const person = { emailAddress: { name: "Ann Organiser", address: "ann@contoso.test" } };
  return {
    "@odata.etag": `W/"${o.changeKey}"`,
    id: o.id,
    changeKey: o.changeKey,
    type: o.type,
    subject: o.subject,
    body: prefers(request, 'outlook.body-content-type="text"')
      ? { contentType: "text", content: o.text }
      : { contentType: "html", content: `<html><body><p>${o.text}</p></body></html>` },
    start: { dateTime: o.start, timeZone: "UTC" },
    end: { dateTime: o.end, timeZone: "UTC" },
    isAllDay: false,
    ...(o.originalStart === undefined ? {} : { originalStart: o.originalStart }),
    originalStartTimeZone: "GMT Standard Time",
    recurrence: o.type === "seriesMaster" ? RECURRENCE : null,
    organizer: person,
    attendees: [{ ...person, type: "required", status: { response: "organizer", time: "0001-01-01T00:00:00Z" } }],
    location: { displayName: "Room 1" },
    locations: [{ displayName: "Room 1" }],
    onlineMeeting: null,
    webLink: `https://outlook.office365.com/owa/?itemid=${encodeURIComponent(o.id)}&exvsurl=1&path=/calendar/item`,
    iCalUId: `uid-${o.id}`,
    isCancelled: false,
    showAs: "busy",
    sensitivity: "normal",
    hasAttachments: false,
    createdDateTime: "2026-10-01T08:00:00.1234567Z",
  };
}

export const fakeCalendar = (graph: FakeGraph): FakeCalendar => new FakeCalendar(graph);
