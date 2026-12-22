import type {
  CalendarAttendeeRaw,
  CalendarEventRaw,
  CalendarExceptionRaw,
  CalendarSeriesRaw,
  CalendarWhen,
} from "../../src/modules/ingestion/sources/google-calendar/raw.js";

/**
 * **`Entity.raw` for a Calendar series, built by hand** — the Normalizer's and the path scheme's
 * input, with no Extractor and no provider in the way.
 *
 * These builders exist for the reason `gmail-thread.ts` gives. given the same set of composing resources, the same bytes
 * and the same path. Driving that through a live fake would test the Extractor's composition as well,
 * and a failure would not say which half moved. `fake-google-calendar.ts` is where the wire is proved;
 * this is where the file is.
 *
 * ⚠ **`startsAt` defaults to the master's own `start` interpreted UTC**, which is exactly what the
 * Extractor computes. A fixture that let the two drift would let a
 * renderer read the wrong field and still pass — and the drift would be invisible in the file and
 * visible only in the path, which is the prototype's own defect wearing a test suite. Overriding it
 * explicitly is still allowed, because a test about the bucket needs to pin it.
 *
 * ⚠ Every optional field defaults to **absent**, never to an empty string: *Google strips by omission,
 * not by substitution*, and a builder that defaulted to `""` would
 * quietly test a shape the API does not send.
 */

export const timed = (dateTime: string, timeZone?: string): CalendarWhen => ({
  kind: "timed",
  dateTime,
  timeZone,
});

export const allDay = (date: string): CalendarWhen => ({ kind: "all_day", date });

const DEFAULT_START = timed("2024-01-08T09:00:00Z");

export function aCalendarEvent(overrides: Partial<CalendarEventRaw> = {}): CalendarEventRaw {
  return {
    eventId: "5t6u7v8w9x0y1z2a3b4c5d6e7f",
    summary: "Daily standup",
    description: undefined,
    location: undefined,
    status: undefined,
    visibility: undefined,
    transparency: undefined,
    eventType: undefined,
    created: undefined,
    htmlLink: undefined,
    iCalUid: undefined,
    creator: undefined,
    organizer: undefined,
    start: DEFAULT_START,
    end: undefined,
    endTimeUnspecified: false,
    recurrence: [],
    attendees: [],
    attendeesOmitted: false,
    guestsCanSeeOtherGuests: undefined,
    conferencing: undefined,
    hangoutLink: undefined,
    attachments: [],
    ...overrides,
  };
}

/**
 * One attendee, defaulting to *present, having answered, and nothing special* — the three booleans are
 * non-optional on the raw pocket because Google's own resource states each of them, and a builder that
 * let them be forgotten would make a test about `(organiser)` pass for the wrong reason.
 */
export function anAttendee(overrides: Partial<CalendarAttendeeRaw> = {}): CalendarAttendeeRaw {
  return {
    email: "bob@example.com",
    displayName: undefined,
    responseStatus: "accepted",
    organizer: false,
    optional: false,
    resource: false,
    ...overrides,
  };
}

/** The instant the Extractor derives from the master's own start — UTC, and nothing else. */
function startsAtOf(when: CalendarWhen): Date {
  if (when.kind === "timed") return new Date(when.dateTime);
  const [year, month, day] = when.date.split("-").map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1));
}

export function aCalendarSeries(overrides: Partial<CalendarSeriesRaw> = {}): CalendarSeriesRaw {
  const master = overrides.master ?? aCalendarEvent();

  return {
    calendarId: "c_9f8e@group.calendar.google.com",
    calendar: "Team — Platform",
    calendarAccessRole: "reader",
    account: "alice@example.com",
    // `seriesIdOf`'s answer for a master is its own id, and the Extractor is the only place that
    // computes it. Derived here so a fixture cannot silently address one series
    // by another's id.
    seriesId: master.eventId,
    startsAt: startsAtOf(master.start),
    exceptions: [],
    ...overrides,
    master,
  };
}

/**
 * ⚠⚠ **The routine object every renderer written from the docs gets wrong**: Google guarantees a cancelled exception only `id`, `recurringEventId` and
 * `originalStartTime`, and this builder gives exactly that and nothing else. Every declined or deleted
 * occurrence of a weekly standup is one.
 */
export function aCancelledException(eventId: string, originalStartAt: CalendarWhen): CalendarExceptionRaw {
  return { kind: "cancelled", eventId, originalStartAt };
}

export function aModifiedException(
  eventId: string,
  originalStartAt: CalendarWhen,
  event: Partial<CalendarEventRaw> = {},
): CalendarExceptionRaw {
  return { kind: "modified", eventId, originalStartAt, event: aCalendarEvent({ eventId, ...event }) };
}
