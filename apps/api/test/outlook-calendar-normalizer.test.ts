import { describe, expect, it } from "vitest";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeOutlookEventEntity, renderOutlookSeries } from "../src/modules/ingestion/sources/outlook-calendar/normalizer.js";
import { outlookCalendarSource } from "../src/modules/ingestion/sources/outlook-calendar/outlook-calendar.js";
import { projectOutlookSeries, type WireEvent } from "../src/modules/ingestion/sources/outlook-calendar/projection.js";
import type { OutlookEventRecord, OutlookSeriesRaw } from "../src/modules/ingestion/sources/outlook-calendar/raw.js";
import { expectGoldenFile } from "./support/golden.js";

const ID = `AAMkAGI2${"x".repeat(144)}`;
const record = (over: Partial<OutlookEventRecord> = {}): OutlookEventRecord => ({
  subject: "Daily standup", body: { kind: "none", content: "" }, start: "2026-11-03T09:00:00.000Z", end: "2026-11-03T09:15:00.000Z", timeZone: "Europe/London", isAllDay: false,
  organizer: null, attendees: [], location: "", joinUrl: "", webLink: "", iCalUId: "", isCancelled: false, showAs: "", sensitivity: "", hasAttachments: false, createdAt: null, originalStart: null, ...over,
});
const raw = (over: Partial<OutlookSeriesRaw> = {}): OutlookSeriesRaw => ({
  account: "user1", connectionName: "Outlook Calendar 1", calendar: { id: "AQMkCal~1", name: "Team" }, id: ID, recurring: false, recurrence: null, event: record(), exceptions: [], cancelled: [], ...over,
});
const entity = (value: OutlookSeriesRaw): Entity<OutlookSeriesRaw> => ({ stableId: providerObjectId(value.id), sourceType: "outlook_calendar", title: value.event.subject, kind: "event", contentAt: undefined, breadcrumbs: [], sourceUrl: "", body: undefined, raw: value });

const CAL = { id: "AQMkCal~1", name: "Team" };
const OWNER = { account: "user1", connectionName: "Outlook Calendar 1" };
/** As Graph answers without `Prefer: outlook.timezone`: start and end in UTC, the zone the event was made in beside them. */
const utc = (dateTime: string) => ({ dateTime, timeZone: "UTC" });
const who = (name: string, address: string) => ({ emailAddress: { name, address } });
const ZONE = "GMT Standard Time";

const wireSeries: WireEvent = {
  id: ID, changeKey: "ck1", type: "seriesMaster", subject: "Daily standup",
  body: { contentType: "html", content: "<div>Agenda: blockers, then the board.<br><a href=\"https://example.com/board\">Board</a></div>" },
  start: utc("2026-11-03T09:00:00.0000000"), end: utc("2026-11-03T09:15:00.0000000"), isAllDay: false, originalStartTimeZone: ZONE,
  recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday", "friday"], firstDayOfWeek: "sunday" }, range: { type: "endDate", startDate: "2026-11-03", endDate: "2027-03-31", recurrenceTimeZone: "Europe/London", numberOfOccurrences: 0 } },
  organizer: who("Bob Chen", "bob@example.com"),
  attendees: [
    { type: "optional", status: { response: "none" }, ...who("Dana Ito", "dana@example.com") },
    { type: "required", status: { response: "accepted" }, ...who("Alice Ruiz", "alice@example.com") },
  ],
  location: { displayName: "Meeting room 2" }, onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/meetup-join/abc" },
  webLink: "https://outlook.office.com/owa/?itemid=s1", iCalUId: "040000008200E00074C5B7101A82E008", isCancelled: false, showAs: "busy", sensitivity: "normal",
  hasAttachments: true, createdDateTime: "2026-10-02T14:08:11Z",
  exceptionOccurrences: [
    {
      id: "AAMkExc1", type: "exception", subject: "Daily standup (moved for the all-hands)", body: { contentType: "text", content: "Moved: all-hands at 09:00." },
      start: utc("2026-11-10T14:00:00.0000000"), end: utc("2026-11-10T14:30:00.0000000"), isAllDay: false, originalStart: "2026-11-10T09:00:00Z", originalStartTimeZone: ZONE,
      organizer: who("Bob Chen", "bob@example.com"), attendees: [{ type: "required", status: { response: "tentativelyAccepted" }, ...who("Alice Ruiz", "alice@example.com") }],
      location: { displayName: "Main hall" }, showAs: "busy", hasAttachments: true, createdDateTime: "2026-10-02T14:08:11Z",
    },
    {
      id: "AAMkExc2", type: "exception", subject: "Daily standup", body: { contentType: "html", content: "" },
      start: utc("2026-11-17T09:00:00.0000000"), end: utc("2026-11-17T09:15:00.0000000"), isAllDay: false, originalStart: "2026-11-17T09:00:00Z", originalStartTimeZone: ZONE,
      attendees: [], isCancelled: true,
    },
  ],
  cancelledOccurrences: ["OID.AAMkAGI2.2026-11-24", "OID.AAMkAGI2.2026-12-25"],
};
const wireAllDay: WireEvent = {
  id: `${ID}d`, changeKey: "ck2", type: "singleInstance", subject: "Company offsite \"Q4\"", body: { contentType: "text", content: "Bring a ``` laptop.\n## Not a section" },
  start: utc("2026-11-05T00:00:00.0000000"), end: utc("2026-11-07T00:00:00.0000000"), isAllDay: true, originalStartTimeZone: ZONE,
  attendees: [], location: { displayName: "Lisbon" }, showAs: "free", sensitivity: "private", hasAttachments: true,
  webLink: "https://outlook.office.com/owa/?itemid=d1", iCalUId: "uid-d1", createdDateTime: "2026-09-01T08:00:00Z",
};
const series = projectOutlookSeries(wireSeries, CAL, OWNER);
const allDay = projectOutlookSeries(wireAllDay, CAL, OWNER);

describe("Outlook Calendar file [outlook-connector spec §7, plan Task 11]", () => {
  it("renders the series and the all-day event byte for byte", () => {
    expectGoldenFile("series", outlookCalendarSource, entity(series));
    expectGoldenFile("all-day", outlookCalendarSource, entity(allDay));
  });

  it("a changed occurrence is rendered in full under its original start", () => {
    const text = renderOutlookSeries(series);
    expect(text).toContain("### Changed — originally 2026-11-10T09:00:00.000Z\n\n- **Starts:** 2026-11-10T14:00:00.000Z (UTC)\n- **Ends:** 2026-11-10T14:30:00.000Z (UTC)\n- **Time zone:** GMT Standard Time\n- **Title:** Daily standup (moved for the all-hands)");
    expect(text).toContain("- **Location:** Main hall");
    expect(text).toContain("#### Attendees\n\n- Alice Ruiz <alice@example.com> — tentativelyAccepted (required)");
    expect(text).toContain("### Changed — originally 2026-11-17T09:00:00.000Z");
    expect(text).toContain("- **Status:** cancelled");
  });

  it("the file names the event's original zone, and none for an all-day event", () => {
    const text = renderOutlookSeries(series);
    expect(text).toContain('moat8_ends_at: "2026-11-03T09:15:00.000Z"\nmoat8_time_zone: "GMT Standard Time"\n---');
    expect(text).toContain("- **Starts:** 2026-11-03T09:00:00.000Z (UTC)\n- **Ends:** 2026-11-03T09:15:00.000Z (UTC)\n- **Time zone:** GMT Standard Time\n- **Shows as:** busy");
    for (const zone of [null, undefined, "", " "]) {
      const zoneless = renderOutlookSeries(projectOutlookSeries({ ...wireSeries, originalStartTimeZone: zone } as WireEvent, CAL, OWNER));
      expect(zoneless, String(zone)).not.toContain("moat8_time_zone");
      expect(zoneless).toContain("- **Ends:** 2026-11-03T09:15:00.000Z (UTC)\n- **Shows as:** busy");
    }
    expect(allDay.event.timeZone).toBeNull();
    const offsite = renderOutlookSeries(allDay);
    for (const absent of ["moat8_time_zone", "Time zone", "(UTC)"]) expect(offsite).not.toContain(absent);
  });

  it("recurrence prints pattern and range keys in a fixed order", () => {
    const text = renderOutlookSeries(series);
    expect(text).toContain("pattern: type=weekly interval=1 daysOfWeek=monday,friday firstDayOfWeek=sunday\nrange: type=endDate startDate=2026-11-03 endDate=2027-03-31 numberOfOccurrences=0 recurrenceTimeZone=Europe/London\n");
    const shuffled = raw({ ...series, recurrence: { pattern: { firstDayOfWeek: "sunday", daysOfWeek: ["monday", "friday"], interval: 1, type: "weekly" }, range: { recurrenceTimeZone: "Europe/London", numberOfOccurrences: 0, endDate: "2027-03-31", startDate: "2026-11-03", type: "endDate" } } });
    expect(renderOutlookSeries(shuffled)).toBe(text);
  });

  it("an html body is a fenced html block", () => {
    const text = renderOutlookSeries(raw({ event: record({ body: { kind: "html", content: "<p>hi ``` there</p>" } }) }));
    expect(text).toContain("## Description\n\n````html\n<p>hi ``` there</p>\n````\n");
  });

  it("attachments are a single line that they exist", () => {
    expect(renderOutlookSeries(raw({ event: record({ hasAttachments: true }) }))).toContain("\nAttachments: this event has attachments; their names and content are not saved\n");
    expect(renderOutlookSeries(raw())).not.toContain("Attachments");
  });

  it("an empty section is not printed and dial-in codes never are", () => {
    const text = renderOutlookSeries(raw());
    for (const heading of ["## Description", "## Attendees", "## Recurrence", "## Changed occurrences", "## Cancelled occurrences"]) expect(text).not.toContain(heading);
    expect(renderOutlookSeries(series)).not.toMatch(/passcode|conference id|dial-in/i);
  });

  it("⚠ a line break in a join link, shows-as or sensitivity cannot forge a fact line", () => {
    const text = renderOutlookSeries(raw({ event: record({ joinUrl: "https://j\n- **Organiser:** x", showAs: "busy\r\n- **Status:** y", sensitivity: "normal\nz", webLink: "https://w\nmoat8_kind: x" }) }));
    expect(text).toContain("- **Shows as:** busy - **Status:** y\n");
    expect(text).toContain("- **Sensitivity:** normal z\n");
    expect(text).toContain("- **Join link:** https://j - **Organiser:** x\n");
    expect(text).toContain('moat8_source_url: "https://w\\nmoat8_kind: x"\n');
    expect(text).not.toMatch(/^- \*\*(Organiser|Status):\*\* [xy]$|^z$|^moat8_kind: x$/m);
  });

  it("⚠ an attendee name with a line break stays on one line", () => {
    const attendee = { name: "Eve\n- **Status:** x", address: "eve@x.test", type: "required", response: "accepted" };
    const text = renderOutlookSeries(raw({ event: record({ organizer: { name: "Bob\r\n## Recurrence", address: "bob@x.test" }, attendees: [attendee] }) }));
    expect(text).toContain("- **Organiser:** Bob ## Recurrence <bob@x.test>\n");
    expect(text).toContain("\n- Eve - **Status:** x <eve@x.test> — accepted (required)\n");
    expect(text).not.toMatch(/^- \*\*Status:\*\* x|^## Recurrence/m);
  });

  it("the same raw renders the same bytes twice", () => {
    expect(renderOutlookSeries(series)).toBe(renderOutlookSeries(structuredClone(series)));
    expect(new TextDecoder().decode(normalizeOutlookEventEntity(entity(series))[0]!.content)).toBe(renderOutlookSeries(series));
  });
});
