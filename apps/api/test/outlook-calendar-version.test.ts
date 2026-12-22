import { describe, expect, it } from "vitest";
import { outlookEventId, outlookSeriesVersion, outlookSingleVersion, parseOutlookEventId } from "../src/modules/ingestion/sources/outlook-calendar/version.js";

const base = { changeKey: "m1", exceptions: [{ id: "e1", changeKey: "k1" }, { id: "e2", changeKey: "k2" }], cancelled: ["c1", "c2"], calendarName: "Team" };

describe("Outlook Calendar versions [outlook-connector spec §6, plan Task 10]", () => {
  it("a single event's version is changeKey and calendar name", () => {
    expect(outlookSingleVersion("ck", "Team")).toBe("ck|Team");
    expect(outlookSingleVersion("ck", "Other")).not.toBe(outlookSingleVersion("ck", "Team"));
  });

  it("the series version moves when the master, any exception's changeKey, the cancelled set or the calendar name moves — and not with their order", () => {
    const v = outlookSeriesVersion(base);
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(outlookSeriesVersion({ ...base, changeKey: "m2" })).not.toBe(v);
    expect(outlookSeriesVersion({ ...base, exceptions: [{ id: "e1", changeKey: "k1" }, { id: "e2", changeKey: "kX" }] })).not.toBe(v);
    expect(outlookSeriesVersion({ ...base, exceptions: [base.exceptions[0]!] })).not.toBe(v);
    expect(outlookSeriesVersion({ ...base, cancelled: ["c1"] })).not.toBe(v);
    expect(outlookSeriesVersion({ ...base, calendarName: "Other" })).not.toBe(v);
    expect(outlookSeriesVersion({ ...base, exceptions: [...base.exceptions].reverse(), cancelled: ["c2", "c1"] })).toBe(v);
  });

  it("the encoding is unambiguous across separators", () => {
    const a = outlookSeriesVersion({ changeKey: "a", exceptions: [{ id: "b", changeKey: "c" }], cancelled: [], calendarName: "n" });
    expect(outlookSeriesVersion({ changeKey: "a", exceptions: [], cancelled: ["b", "c"], calendarName: "n" })).not.toBe(a);
    expect(outlookSeriesVersion({ changeKey: "a|b", exceptions: [], cancelled: [], calendarName: "n" })).not.toBe(outlookSeriesVersion({ changeKey: "a", exceptions: [], cancelled: [], calendarName: "b|n" }));
  });

  it("ids round-trip through a calendar id that itself contains ~", () => {
    expect(parseOutlookEventId(outlookEventId("AAMk~cal", "ev1"))).toEqual({ calendarId: "AAMk~cal", eventId: "ev1" });
    expect(parseOutlookEventId(outlookEventId("cal", "ev1"))).toEqual({ calendarId: "cal", eventId: "ev1" });
    for (const bad of ["nope", "~ev", "cal~"]) expect(parseOutlookEventId(bad)).toBeUndefined();
  });
});
