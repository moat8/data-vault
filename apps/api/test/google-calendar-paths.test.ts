import { afterEach, describe, expect, it, vi } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { MAX_ID_TOKEN_BYTES, MAX_SEGMENT_BYTES, leafCarriesStableId } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE } from "../src/modules/ingestion/sources/google-calendar/config.js";
import { normalizeCalendarEntity } from "../src/modules/ingestion/sources/google-calendar/normalizer.js";
import {
  GOOGLE_CALENDAR_CORPUS_SEGMENT,
  calendarSeriesTitle,
  calendarVaultPath,
} from "../src/modules/ingestion/sources/google-calendar/paths.js";
import {
  CALENDAR_EVENT_SERIES_KIND,
  CALENDAR_NO_TITLE,
  type CalendarSeriesRaw,
} from "../src/modules/ingestion/sources/google-calendar/raw.js";
import { aCalendarEvent, aCalendarSeries, aCancelledException, allDay, timed } from "./support/calendar-series.js";

/**
 * **The Calendar path scheme, asserted through the real Exporter**.
 *
 * Every expected path below is what `Exporter.export` *actually returned*, not what
 * `calendarVaultPath` proposed — `gmail-paths.test.ts`'s discipline, and it matters more here than it
 * did there. Calendar's leaf carries a **compound** id (`<calendarId>~<masterEventId>`), which is the
 * longest stable id any Source in this build produces: on a group calendar it clips against
 * `MAX_ID_TOKEN_BYTES` and leaves the title about 51 bytes. The only way to know that still yields a
 * legal, id-carrying leaf is to construct against the thing that would reject it rather than against a
 * copy of its rules.
 *
 * So there is no double of the sanitiser here and no re-implementation of `leafCarriesStableId`.
 *
 * And each fails the build for
 * a different reason.
 */

const GROUP_CALENDAR = "c_9f8e7d6c5b4a3210fedcba9876543210@group.calendar.google.com";
const ACCOUNT = "alice@example.com";
const EVENT_ID = "5t6u7v8w9x0y1z2a3b4c5d6e7f";

const exporter = new Exporter();

/** The path this series lands at on a Device's disk — sanitised, capped, and id-checked. */
function exportedPath(series: CalendarSeriesRaw): string {
  const placement = calendarVaultPath(series);
  const entity: Entity<CalendarSeriesRaw> = {
    stableId: providerObjectId(placement.sourceObjectId),
    sourceType: GOOGLE_CALENDAR_SOURCE_TYPE,
    title: calendarSeriesTitle(series),
    kind: placement.kind,
    contentAt: series.startsAt,
    breadcrumbs: [],
    sourceUrl: series.master.htmlLink,
    body: undefined,
    raw: series,
  };

  const files = exporter.export(entity, normalizeCalendarEntity);
  expect(files).toHaveLength(1);
  return files[0]?.object.path ?? "";
}

const leafOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

afterEach(() => {
  vi.useRealTimers();
});

// ── The scheme ───────────────────────────────────────────────────────────────────────────────────

describe("the path of a series", () => {
  it("is google_calendar/<account>/<calendarId>/<yyyy>/<mm>/<summary>__<calendarId>~<masterEventId>.md", () => {
    const series = aCalendarSeries({
      calendarId: "c_9f8e@group.calendar.google.com",
      account: ACCOUNT,
      master: aCalendarEvent({ eventId: EVENT_ID, summary: "Q3 planning", start: timed("2026-08-03T09:00:00Z") }),
    });

    expect(exportedPath(series)).toBe(
      "google_calendar/alice@example.com/c_9f8e@group.calendar.google.com/2026/08/" +
        "Q3 planning__c_9f8e@group.calendar.google.com~5t6u7v8w9x0y1z2a3b4c5d6e7f.md",
    );
  });

  it("names the corpus in fixed lowercase English with an underscore, and never from the catalog key", () => {
    // The prototype's `google-calendar/` came from `short_name.replace(/_/g,"-")`, a mechanical
    // transform of a catalog key — the construction `gmail/paths.ts` refuses in so many words. The two strings coincide today, exactly as Gmail's do; the point is that they
    // are two constants, so a catalog rename does not rename a person's Vault.
    expect(GOOGLE_CALENDAR_CORPUS_SEGMENT).toBe("google_calendar");
    expect(GOOGLE_CALENDAR_CORPUS_SEGMENT).not.toContain("-");
    expect(calendarVaultPath(aCalendarSeries()).segments[0]).toBe(GOOGLE_CALENDAR_CORPUS_SEGMENT);
  });

  it("forces the account segment from the Connection's own account and never defaults it [26 §2]", () => {
    // `CalendarSeriesRaw.account` is a non-optional `string`, so there is no arm here to default. the refusal that keeps it that way is the Extractor's `CalendarAccountUnknown`, Gmail's
    // `#requireMailbox` verbatim.
    const series = aCalendarSeries({ account: "someone.else@example.test" });
    expect(calendarVaultPath(series).segments.slice(0, 2)).toEqual(["google_calendar", "someone.else@example.test"]);
  });

  it("puts the calendar's id in the segment for every calendar, so the primary spells its address twice", () => {
    // Google's primary calendar id **is** the account address, and the
    // literal `primary` keyword was refused because the leaf still carries `alice@example.com~<id>`,
    // so the directory and the leaf would spell one calendar two ways inside a single path.
    const series = aCalendarSeries({
      calendarId: ACCOUNT,
      account: ACCOUNT,
      master: aCalendarEvent({ eventId: "5t6u7v8w9x", summary: "Q3 planning", start: timed("2026-08-03T09:00:00Z") }),
    });

    expect(exportedPath(series)).toBe(
      "google_calendar/alice@example.com/alice@example.com/2026/08/Q3 planning__alice@example.com~5t6u7v8w9x.md",
    );
  });

  it("carries a calendar id holding `#` and `@` to disk byte for byte", () => {
    // `ILLEGAL` (`path-rules.ts`) holds no `@`, no `.`, no `#` and — deliberately — no `~`, so the
    // value the config holds, the value `manifest_files.source_object_id` holds and the string on disk
    // are one string. The `#` is dangerous in a **URL**, which is the
    // Extractor's rule (`encodeURIComponent`) and deliberately not this one.
    const holidays = "en.usa#holiday@group.v.calendar.google.com";
    const path = exportedPath(
      aCalendarSeries({
        calendarId: holidays,
        master: aCalendarEvent({ eventId: "20260704", summary: "Independence Day", start: allDay("2026-07-04") }),
      }),
    );

    expect(path).toBe(
      `google_calendar/alice@example.com/${holidays}/2026/07/Independence Day__${holidays}~20260704.md`,
    );
  });

  it("renders the same kind the Manifest holds, once, from the constant nobody restates", () => {
    const placement = calendarVaultPath(aCalendarSeries());
    expect(placement.kind).toBe(CALENDAR_EVENT_SERIES_KIND);
    expect(CALENDAR_EVENT_SERIES_KIND).toBe("event_series");
  });
});

// ── Fixture 1: the byte budget  ──────────────────────────────────────────────────

describe("⚠⚠ the compound id in the leaf of a long meeting title", () => {
  /** 300 Cyrillic characters — 600 bytes — which is a meeting title somebody really types. */
  const LONG_TITLE = "Квартальный план".repeat(19).slice(0, 300);

  const titled = (calendarId: string, summary: string, account = ACCOUNT): CalendarSeriesRaw =>
    aCalendarSeries({
      calendarId,
      account,
      master: aCalendarEvent({ eventId: EVENT_ID, summary, start: timed("2024-01-08T09:00:00Z") }),
    });

  const longTitled = (calendarId: string): CalendarSeriesRaw => titled(calendarId, LONG_TITLE);

  it("keeps the whole compound id in a leaf of at most 120 **bytes**, measured in bytes and not characters", () => {
    expect(LONG_TITLE).toHaveLength(300);
    // Nearly two bytes a character, which is the whole reason `path-rules.ts` measures bytes: a
    // 120-*character* cap passes a test written in English and fails on this one.
    expect(Buffer.byteLength(LONG_TITLE, "utf8")).toBeGreaterThan(2 * MAX_SEGMENT_BYTES);

    const series = longTitled(GROUP_CALENDAR);
    const leaf = leafOf(exportedPath(series));
    const sourceObjectId = calendarVaultPath(series).sourceObjectId;

    // Bytes, never `.length` — a 120-*character* cap passes a test written in English and fails on
    // exactly this title [`path-rules.ts`'s own header].
    // ⚠ At most the cap, and within one byte of it: the cut drops **whole code points**, so a
    // two-byte character straddling the budget is dropped rather than split into a U+FFFD nobody can
    // name [`path-rules.ts`, `clipToBytes`].
    expect(Buffer.byteLength(leaf, "utf8")).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    expect(Buffer.byteLength(leaf, "utf8")).toBeGreaterThanOrEqual(MAX_SEGMENT_BYTES - 1);
    expect(leaf.length).toBeLessThan(MAX_SEGMENT_BYTES);
    expect(leafCarriesStableId(leaf, sourceObjectId)).toBe(true);
    expect(leaf.endsWith(".md")).toBe(true);
  });

  it("⚠ leaves a group calendar's title about 51 bytes, which is the finding rather than a rounding", () => {
    // The arithmetic, run against built code rather than asserted: `stableIdToken` caps
    // the id at 64 bytes, the leaf is `<title>__<token>.md`, and the cap is 120 — so an uncut title
    // gets `120 − 64 − 2 − 3 = 51` bytes, about **25 Cyrillic characters**. This test fails the day
    // `MAX_ID_TOKEN_BYTES`, the `__` separator or the compound id's shape moves.
    expect(MAX_ID_TOKEN_BYTES).toBe(64);

    const uncut = "и".repeat(25); // 50 bytes of title + 2 + 64 + 3 = 119 — under the cap
    const cut = "и".repeat(26); // 52 bytes of title + 2 + 64 + 3 = 121 — over it

    const uncutLeaf = leafOf(exportedPath(titled(GROUP_CALENDAR, uncut)));
    expect(uncutLeaf.startsWith(`${uncut}__`)).toBe(true);
    expect(Buffer.byteLength(uncutLeaf, "utf8")).toBe(119);

    const cutLeaf = leafOf(exportedPath(titled(GROUP_CALENDAR, cut)));
    expect(cutLeaf.startsWith(`${cut}__`)).toBe(false);
    expect(Buffer.byteLength(cutLeaf, "utf8")).toBe(MAX_SEGMENT_BYTES);
  });

  it("gives a primary calendar's title more room, because its id fits the token cap whole", () => {
    // The same table's first row: `alice@example.com~<26-char id>` is 44 bytes, under the 64-byte cap,
    // so nothing is clipped and an uncut title gets 71 bytes.
    const uncut = "и".repeat(35); // 70 bytes + 2 + 44 + 3 = 119
    expect(leafOf(exportedPath(titled(ACCOUNT, uncut, ACCOUNT)))).toBe(`${uncut}__${ACCOUNT}~${EVENT_ID}.md`);

    const leaf = leafOf(exportedPath(titled(ACCOUNT, LONG_TITLE, ACCOUNT)));
    expect(leaf.endsWith(`${ACCOUNT}~${EVENT_ID}.md`)).toBe(true);
    expect(Buffer.byteLength(leaf, "utf8")).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    expect(Buffer.byteLength(leaf, "utf8")).toBeGreaterThanOrEqual(MAX_SEGMENT_BYTES - 1);
  });

  it("cuts injectively, so two titles sharing a prefix never claim one path", () => {
    const first = leafOf(exportedPath(longTitled(GROUP_CALENDAR)));
    const second = leafOf(
      exportedPath({
        ...longTitled(GROUP_CALENDAR),
        master: aCalendarEvent({ eventId: EVENT_ID, summary: `${LONG_TITLE} (моё)` }),
      }),
    );

    expect(first).not.toBe(second);
  });
});

// ── Fixture 2: the bucket, and the clock that may not reach it  ──────────────────

describe("⚠⚠ the month bucket is the master's own start and never the clock", () => {
  it("buckets a timed series by the master's start, in UTC", () => {
    const series = aCalendarSeries({
      master: aCalendarEvent({ start: timed("2015-04-13T08:30:00+01:00") }),
    });
    expect(calendarVaultPath(series).segments.slice(3, 5)).toEqual(["2015", "04"]);
  });

  it("buckets an all-day series by its date, with no `undated/` arm to reach", () => {
    const series = aCalendarSeries({ master: aCalendarEvent({ start: allDay("2026-08-03") }) });
    expect(calendarVaultPath(series).segments.slice(3, 5)).toEqual(["2026", "08"]);
    // ⚠ There is no `undated/` because there is nothing to branch on: `startsAt` is non-optional, so
    // *a bucket reachable only by a bug is a bucket nobody debugs*.
    expect(calendarVaultPath(series).segments.join("/")).not.toContain("undated");
  });

  it("⚠ buckets a timed event near a month boundary by its instant, in the neighbouring month", () => {
    // "2026-08-01T00:30:00+02:00"` sits in `2026/07/`, because the bucket is the instant and not the
    // provider's serialisation of it.
    const series = aCalendarSeries({ master: aCalendarEvent({ start: timed("2026-08-01T00:30:00+02:00") }) });
    expect(calendarVaultPath(series).segments.slice(3, 5)).toEqual(["2026", "07"]);
  });

  it("⚠⚠ renders the same bytes and the same path with the system clock and the host timezone moved", () => {
    // The prototype's `validDate` fell through to `new Date()` and moved three files **every
    // midnight** [`calendar-prior-art.md` §3.5]. Under `alwaysFull` there is no `version` to catch a
    // renderer that reads a clock — the compared column is a hash of bytes we produced — so this is
    // that defect turned into a red test.
    const series = aCalendarSeries({
      master: aCalendarEvent({
        start: timed("2024-01-08T09:00:00Z"),
        end: timed("2024-01-08T09:15:00Z"),
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
        created: new Date("2023-11-02T14:08:11.000Z"),
      }),
      exceptions: [aCancelledException("ex-1", timed("2024-03-11T09:00:00Z"))],
    });

    const timeZone = process.env.TZ;
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2024-02-01T00:00:00Z"));
      process.env.TZ = "UTC";
      const first = exportedPath(series);
      const firstBytes = renderedBytes(series);

      vi.setSystemTime(new Date("2031-12-31T23:59:59Z"));
      process.env.TZ = "Asia/Tokyo";
      expect(exportedPath(series)).toBe(first);
      expect(renderedBytes(series)).toBe(firstBytes);
    } finally {
      process.env.TZ = timeZone;
    }
  });
});

// ── Fixture 3: the routine object every renderer gets wrong  ─────────────────────

describe("⚠⚠ a cancelled exception carrying only its three guaranteed fields", () => {
  it("renders, and lands the series at the master's own path", () => {
    // Google guarantees a cancelled exception only `id`, `recurringEventId` and `originalStartTime`
    // [`calendar-api-facts.md` §4]; any renderer reaching for `summary` or `updated` here crashes or
    // lies, which is how the prototype materialised a deleted occurrence on somebody's disk as a file
    // named after its own id.
    const series = aCalendarSeries({
      master: aCalendarEvent({
        eventId: EVENT_ID,
        summary: "Daily standup",
        start: timed("2024-01-08T09:00:00Z"),
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"],
      }),
      exceptions: [aCancelledException(`${EVENT_ID}_20240311T090000Z`, timed("2024-03-11T09:00:00Z"))],
    });

    const path = exportedPath(series);
    expect(path).toBe(
      "google_calendar/alice@example.com/c_9f8e@group.calendar.google.com/2024/01/" +
        "Daily standup__c_9f8e@group.calendar.google.com~5t6u7v8w9x0y1z2a3b4c5d6e7f.md",
    );
    // ⚠⚠ The fragment's own id — `<masterId>_<basicTimeUTC>` — reaches **nothing**. A census naming
    // those against a Manifest of series ids would empty the Connection.
    expect(path).not.toContain("20240311T090000Z");
    expect(renderedBytes(series)).toContain("### Cancelled — originally 2024-03-11T09:00:00Z");
  });
});

// ── The title, in all three places ───────────────────────────────────────────────────────────────

describe("the title the leaf, the heading and `moat8_title` all share", () => {
  it("falls back to `(no title)` for an absent or blank summary, so no leaf opens with the separator", () => {
    for (const summary of [undefined, "", "   "]) {
      const series = aCalendarSeries({ master: aCalendarEvent({ summary }) });
      expect(calendarSeriesTitle(series)).toBe(CALENDAR_NO_TITLE);
      expect(leafOf(exportedPath(series)).startsWith("__")).toBe(false);
      expect(leafOf(exportedPath(series)).startsWith(CALENDAR_NO_TITLE)).toBe(true);
    }
  });

  it("does not collide when two hundred meetings are called the same thing, because every leaf carries its id", () => {
    const busy = (eventId: string): CalendarSeriesRaw =>
      aCalendarSeries({ master: aCalendarEvent({ eventId, summary: "Busy" }) });

    expect(exportedPath(busy("aaa"))).not.toBe(exportedPath(busy("bbb")));
  });
});

/** The rendered file, for the two assertions above that are about bytes rather than about a path. */
function renderedBytes(series: CalendarSeriesRaw): string {
  const placement = calendarVaultPath(series);
  const entity: Entity<CalendarSeriesRaw> = {
    stableId: providerObjectId(placement.sourceObjectId),
    sourceType: GOOGLE_CALENDAR_SOURCE_TYPE,
    title: calendarSeriesTitle(series),
    kind: placement.kind,
    contentAt: series.startsAt,
    breadcrumbs: [],
    sourceUrl: series.master.htmlLink,
    body: undefined,
    raw: series,
  };

  const content = normalizeCalendarEntity(entity)[0]?.content;
  if (content === undefined) throw new Error("this series rendered no bytes");
  return Buffer.from(content).toString("utf8");
}
