import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { stableIdToken } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeOutlookEventEntity } from "../src/modules/ingestion/sources/outlook-calendar/normalizer.js";
import { outlookEventPath } from "../src/modules/ingestion/sources/outlook-calendar/paths.js";
import type { OutlookEventRecord, OutlookSeriesRaw } from "../src/modules/ingestion/sources/outlook-calendar/raw.js";

const ID = `AAMkAGI2${"x".repeat(144)}`;
const CAL = "AQMkCal~1";
const record = (over: Partial<OutlookEventRecord> = {}): OutlookEventRecord => ({
  subject: "Daily standup", body: { kind: "none", content: "" }, start: "2026-11-03T09:00:00.000Z", end: "2026-11-03T09:15:00.000Z", timeZone: "UTC", isAllDay: false,
  organizer: null, attendees: [], location: "", joinUrl: "", webLink: "", iCalUId: "", isCancelled: false, showAs: "", sensitivity: "", hasAttachments: false, createdAt: null, originalStart: null, ...over,
});
const raw = (over: Partial<OutlookEventRecord> = {}, id = ID): OutlookSeriesRaw => ({
  account: "user1", connectionName: "Outlook Calendar 1", calendar: { id: CAL, name: "Team" }, id, recurring: false, recurrence: null, event: record(over), exceptions: [], cancelled: [],
});
const exported = (value: OutlookSeriesRaw) => {
  const entity: Entity<OutlookSeriesRaw> = { stableId: providerObjectId(value.id), sourceType: "outlook_calendar", title: value.event.subject, kind: "event", contentAt: undefined, breadcrumbs: [], sourceUrl: "", body: undefined, raw: value };
  return new Exporter().export(entity, normalizeOutlookEventEntity)[0]!.object.path;
};

describe("Outlook Calendar paths [outlook-connector spec §7, plan Task 10]", () => {
  it("lands an event under the account, the calendar and the UTC month of its start", () => {
    expect(outlookEventPath(raw())).toEqual(["outlook_calendar", "Outlook Calendar 1__user1", `Team__${stableIdToken(CAL)}`, "2026", "11", `Daily standup__${stableIdToken(ID)}.md`]);
    expect(exported(raw()).startsWith("outlook_calendar/Outlook Calendar 1__user1/Team__")).toBe(true);
  });

  it.each(["a/b", "..", "🦄", "x".repeat(300), "   ", ""])("⚠ keeps the id token through subjects with /, .., emoji, 300 chars and blank (%#)", (subject) => {
    const path = exported(raw({ subject }));
    expect(path).toContain(stableIdToken(ID));
    expect(path.endsWith(".md")).toBe(true);
  });

  it("renders a blank subject as (no subject)", () => {
    expect(outlookEventPath(raw({ subject: " " })).at(-1)).toBe(`(no subject)__${stableIdToken(ID)}.md`);
  });

  it("the month is the master's start, in UTC", () => {
    expect(outlookEventPath(raw({ start: "2026-10-31T23:30:00.000Z" })).slice(3, 5)).toEqual(["2026", "10"]);
    expect(outlookEventPath(raw({ start: "2026-12-31T23:59:59.999Z" })).slice(3, 5)).toEqual(["2026", "12"]);
    expect(outlookEventPath(raw({ start: "0001-01-01T00:00:00.000Z" })).slice(3, 5)).toEqual(["0001", "01"]);
  });
});
