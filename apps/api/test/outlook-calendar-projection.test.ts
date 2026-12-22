import { describe, expect, it } from "vitest";
import { GraphBadDate, GraphIncompleteObject } from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { EVENT_SELECT, MASTER_VERSION_QUERY, projectOutlookSeries, type WireEvent } from "../src/modules/ingestion/sources/outlook-calendar/projection.js";

const OWNER = { account: "user1", connectionName: "Outlook Calendar 1" };
const CAL = { id: "cal1", name: "Team" };
const single = (over: Record<string, unknown> = {}): WireEvent =>
  ({
    id: "ev1", changeKey: "ck", type: "singleInstance", subject: "Standup", body: { contentType: "text", content: "hi" },
    start: { dateTime: "2026-11-03T09:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-11-03T09:15:00.0000000", timeZone: "UTC" },
    isAllDay: false, originalStartTimeZone: "GMT Standard Time", organizer: { emailAddress: { name: "Ann", address: "ann@x.com" } }, attendees: [], location: { displayName: "Room 1" },
    onlineMeeting: null, webLink: "https://o/x", iCalUId: "uid", isCancelled: false, showAs: "busy", sensitivity: "normal", hasAttachments: false,
    createdDateTime: "2026-10-01T08:00:00.1234567Z", ...over,
  }) as WireEvent;
const exception = (id: string, originalStart: string | undefined, over: Record<string, unknown> = {}) => single({ id, type: "exception", originalStart, ...over });
const master = (over: Record<string, unknown> = {}): WireEvent =>
  single({ id: "m1", type: "seriesMaster", recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd" } }, exceptionOccurrences: [], cancelledOccurrences: [], ...over });
const project = (w: WireEvent) => projectOutlookSeries(w, CAL, OWNER);

describe("projectOutlookSeries [outlook-connector spec §6, plan Task 10]", () => {
  it("EVENT_SELECT lists the spec fields, originalStart among them; the version query is the documented form", () => {
    expect(EVENT_SELECT).toBe("id,changeKey,type,subject,body,start,end,isAllDay,originalStart,originalStartTimeZone,recurrence,organizer,attendees,location,locations,onlineMeeting,webLink,iCalUId,isCancelled,showAs,sensitivity,hasAttachments,createdDateTime");
    expect(MASTER_VERSION_QUERY).toBe("$select=id,changeKey,exceptionOccurrences,cancelledOccurrences&$expand=exceptionOccurrences");
  });

  it("a standalone event has no recurrence and no exceptions", () => {
    const raw = project(single());
    expect(raw).toMatchObject({ account: "user1", connectionName: "Outlook Calendar 1", calendar: CAL, id: "cal1~ev1", recurring: false, recurrence: null, exceptions: [], cancelled: [] });
    expect(raw.event).toMatchObject({ subject: "Standup", start: "2026-11-03T09:00:00.000Z", end: "2026-11-03T09:15:00.000Z", timeZone: "GMT Standard Time", location: "Room 1", joinUrl: "", createdAt: "2026-10-01T08:00:00.123Z", organizer: { name: "Ann", address: "ann@x.com" }, body: { kind: "text", content: "hi" } });
  });

  it("⚠ a master without exceptionOccurrences is GraphIncompleteObject; with [] is a series without exceptions", () => {
    expect(() => project(master({ exceptionOccurrences: undefined }))).toThrow(new GraphIncompleteObject("exceptionOccurrences"));
    expect(() => project(master({ exceptionOccurrences: null }))).toThrow(new GraphIncompleteObject("exceptionOccurrences"));
    expect(project(master())).toMatchObject({ recurring: true, exceptions: [], recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd" } } });
    expect(() => project(master({ recurrence: null }))).toThrow(new GraphIncompleteObject("recurrence"));
  });

  it("⚠ a start that is no date, or year 10000, is GraphBadDate naming the field", () => {
    for (const bad of ["garbage", "+010000-01-01T00:00:00", "-000001-01-01T00:00:00", "10000-01-01T00:00:00", ""]) {
      expect(() => project(single({ start: { dateTime: bad, timeZone: "UTC" } }))).toThrow(new GraphBadDate("start.dateTime"));
      expect(() => project(single({ end: { dateTime: bad, timeZone: "UTC" } }))).toThrow(new GraphBadDate("end.dateTime"));
    }
    expect(project(single({ start: { dateTime: "0000-01-01T00:00:00.0000000", timeZone: "UTC" } })).event.start).toBe("0000-01-01T00:00:00.000Z");
    expect(project(single({ start: { dateTime: "9999-12-31T23:59:59.9999999", timeZone: "UTC" } })).event.start).toBe("9999-12-31T23:59:59.999Z");
    expect(() => project(single({ start: null }))).toThrow(new GraphIncompleteObject("start.dateTime"));
    expect(() => project(single({ end: { timeZone: "UTC" } }))).toThrow(new GraphIncompleteObject("end.dateTime"));
  });

  it("an offset-less dateTime is UTC, whatever the fraction", () => {
    for (const s of ["2026-11-03T09:00:00", "2026-11-03T09:00:00.0", "2026-11-03T09:00:00.0000000", "2026-11-03T09:00:00Z"]) {
      expect(project(single({ start: { dateTime: s, timeZone: "UTC" } })).event.start).toBe("2026-11-03T09:00:00.000Z");
    }
  });

  it("⚠ a start or end in a zone other than UTC is an incomplete event, never read as UTC", () => {
    for (const zone of [undefined, null, "", "GMT Standard Time", "Pacific Standard Time"]) {
      expect(() => project(single({ start: { dateTime: "2026-11-03T09:00:00.0000000", timeZone: zone } }))).toThrow(new GraphIncompleteObject("start.timeZone"));
      expect(() => project(single({ end: { dateTime: "2026-11-03T09:15:00.0000000", timeZone: zone } }))).toThrow(new GraphIncompleteObject("end.timeZone"));
    }
    const moved = exception("e1", "2026-11-04T09:00:00Z", { start: { dateTime: "2026-11-04T10:00:00.0000000", timeZone: "Pacific Standard Time" } });
    expect(() => project(master({ exceptionOccurrences: [moved] }))).toThrow(new GraphIncompleteObject("exceptionOccurrences.start.timeZone"));
  });

  it("⚠ an absent attendees, body or isAllDay is an incomplete event; [] and a null body.content are empty", () => {
    for (const field of ["attendees", "body", "isAllDay"]) {
      for (const absent of [undefined, null]) {
        expect(() => project(single({ [field]: absent }))).toThrow(new GraphIncompleteObject(field));
        expect(() => project(master({ exceptionOccurrences: [exception("e1", "2026-11-04T09:00:00Z", { [field]: absent })] }))).toThrow(new GraphIncompleteObject(`exceptionOccurrences.${field}`));
      }
    }
    for (const bad of ["true", 0]) expect(() => project(single({ isAllDay: bad }))).toThrow(new GraphIncompleteObject("isAllDay"));
    expect(() => project(single({ body: { contentType: "text" } }))).toThrow(new GraphIncompleteObject("body.content"));
    expect(project(single({ attendees: [] })).event.attendees).toEqual([]);
    expect(project(single({ body: { contentType: "html", content: null } })).event.body).toEqual({ kind: "none", content: "" });
    expect(project(single({ body: { contentType: "text", content: "" } })).event.body).toEqual({ kind: "none", content: "" });
  });

  it("an all-day event keeps its dates and says all-day", () => {
    const raw = project(single({ isAllDay: true, start: { dateTime: "2026-11-03T00:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-11-04T00:00:00.0000000", timeZone: "UTC" } }));
    expect(raw.event).toMatchObject({ isAllDay: true, start: "2026-11-03T00:00:00.000Z", end: "2026-11-04T00:00:00.000Z" });
  });

  it("attendees carry type and response", () => {
    const raw = project(single({ attendees: [{ type: "required", status: { response: "accepted" }, emailAddress: { name: "Bob", address: "b@x.com" } }, { emailAddress: { address: "c@x.com" } }, { type: null, status: null, emailAddress: {} }] }));
    expect(raw.event.attendees).toEqual([
      { name: "Bob", address: "b@x.com", type: "required", response: "accepted" },
      { name: "", address: "c@x.com", type: "", response: "" },
      { name: "", address: "", type: "", response: "" },
    ]);
  });

  it("⚠ a malformed person, type or response is GraphIncompleteObject naming the field", () => {
    for (const bad of ["x", 1, null, {}, { emailAddress: "x" }, { emailAddress: { address: 5 } }, { type: 5, emailAddress: {} }, { status: { response: 5 }, emailAddress: {} }, { status: "x", emailAddress: {} }]) {
      expect(() => project(single({ attendees: [bad] }))).toThrow(new GraphIncompleteObject("attendees"));
    }
    expect(() => project(single({ attendees: "x" }))).toThrow(new GraphIncompleteObject("attendees"));
    for (const bad of ["x", { emailAddress: "x" }, { emailAddress: { name: 3 } }]) expect(() => project(single({ organizer: bad }))).toThrow(new GraphIncompleteObject("organizer"));
    expect(project(single({ organizer: null })).event.organizer).toBeNull();
    expect(() => project(master({ exceptionOccurrences: [exception("e1", "2026-11-04T09:00:00Z", { attendees: [5] })] }))).toThrow(new GraphIncompleteObject("attendees"));
  });

  it("exceptions are ordered by original start, then id; cancelled by string", () => {
    const raw = project(master({
      exceptionOccurrences: [
        exception("b", "2026-11-05T09:00:00Z", { subject: "b" }), exception("z", "2026-11-04T09:00:00Z", { subject: "z" }),
        exception("a", "2026-11-05T09:00:00Z", { subject: "a" }), exception("m", "2026-11-04T09:00:00.0000000Z", { subject: "m" }),
      ],
      cancelledOccurrences: ["B", "a", "C"],
    }));
    expect(raw.exceptions.map((e) => e.subject)).toEqual(["m", "z", "a", "b"]);
    expect(raw.exceptions[0]!.originalStart).toBe("2026-11-04T09:00:00.000Z");
    expect(raw.cancelled).toEqual(["B", "C", "a"]);
  });

  it("dial-in codes are not taken", () => {
    const raw = project(single({ onlineMeeting: { joinUrl: "https://teams/j", conferenceId: "123", tollNumber: "+1555", quickDial: "x;;123#" } }));
    expect(raw.event.joinUrl).toBe("https://teams/j");
    expect(JSON.stringify(raw)).not.toMatch(/123#|\+1555|conferenceId/);
  });

  it("⚠ an exception without originalStart is GraphIncompleteObject naming it", () => {
    const incomplete = new GraphIncompleteObject("exceptionOccurrences.originalStart");
    for (const bad of [undefined, null, "garbage", "+010000-01-01T00:00:00Z"]) {
      expect(() => project(master({ exceptionOccurrences: [exception("e1", bad as string | undefined)] }))).toThrow(incomplete);
    }
    expect(project(master({ exceptionOccurrences: [exception("e1", "0000-01-01T00:00:00Z")] })).exceptions[0]!.originalStart).toBe("0000-01-01T00:00:00.000Z");
  });

  it("⚠ the whole response is checked: missing id or type, bad cancelledOccurrences, exception without id", () => {
    expect(() => project(single({ id: undefined }))).toThrow(new GraphIncompleteObject("id"));
    expect(() => project(single({ type: undefined }))).toThrow(new GraphIncompleteObject("type"));
    expect(() => project(master({ cancelledOccurrences: "x" }))).toThrow(new GraphIncompleteObject("cancelledOccurrences"));
    expect(() => project(master({ cancelledOccurrences: [1] }))).toThrow(new GraphIncompleteObject("cancelledOccurrences"));
    expect(project(master({ cancelledOccurrences: undefined })).cancelled).toEqual([]);
    expect(() => project(master({ exceptionOccurrences: [exception("", "2026-11-04T09:00:00Z")] }))).toThrow(new GraphIncompleteObject("exceptionOccurrences.id"));
  });

  it("⚠ a createdDateTime that is no date or year 10000 is GraphIncompleteObject naming it; absent or null is no creation time", () => {
    const incomplete = new GraphIncompleteObject("createdDateTime");
    for (const bad of ["garbage", "+010000-01-01T00:00:00", 5]) {
      expect(() => project(single({ createdDateTime: bad }))).toThrow(incomplete);
      expect(() => project(master({ exceptionOccurrences: [exception("e1", "2026-11-04T09:00:00Z", { createdDateTime: bad })] }))).toThrow(incomplete);
    }
    expect(project(single({ createdDateTime: null })).event.createdAt).toBeNull();
    expect(project(single({ createdDateTime: undefined })).event.createdAt).toBeNull();
  });
});
