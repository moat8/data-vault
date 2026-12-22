import { afterEach, describe, expect, it, vi } from "vitest";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE } from "../src/modules/ingestion/sources/google-calendar/config.js";
import { googleCalendarSource } from "../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import {
  CALENDAR_FRONT_MATTER_KEYS,
  normalizeCalendarEntity,
} from "../src/modules/ingestion/sources/google-calendar/normalizer.js";
import {
  type CalendarSeriesPlacement,
  seriesOf,
} from "../src/modules/ingestion/sources/google-calendar/extractor.js";
import { calendarSeriesTitle, calendarVaultPath } from "../src/modules/ingestion/sources/google-calendar/paths.js";
import type {
  CalendarEntryPointRaw,
  CalendarSeriesRaw,
} from "../src/modules/ingestion/sources/google-calendar/raw.js";
import {
  aCalendarEvent,
  aCalendarSeries,
  aCancelledException,
  aModifiedException,
  allDay,
  anAttendee,
  timed,
} from "./support/calendar-series.js";
import { expectGoldenFile } from "./support/golden.js";

/**
 * **What a Calendar series' `.md` holds**.
 *
 * The first test is the ticket's worked file reproduced byte for byte — now a golden file,
 * `test/golden/google_calendar/worked-series.md` and its `.path`, held through the real Exporter
 *  — and it is the one that matters; every other assertion here is
 * about a case the worked file could not show. What the whole suite holds is the purity law in the
 * form this Source needs it — **the rendered bytes are a pure function of the sorted composing
 * resources, with no clock, no locale and no iteration order in them** — and the reason it is asserted
 * rather than reviewed is that under `alwaysFull` there is **no `version`**: change detection is
 * `path ∨ content_hash`, so a non-deterministic renderer re-pages every file on every Device every
 * pulse for ever and *nothing else in the system can notice*.
 *
 * The second thing it holds is the set of **deliberate absences**. Those need tests of
 * their own precisely because nothing fails when one quietly returns: a file that grew an `updated`
 * timestamp, or a rendered `pin`, would look right in review and be wrong on disk.
 */

/**
 * The three facts a series carries that are not properties of any event resource, for the handful of
 * tests that compose through {@link seriesOf} rather than through the raw builders — the ones whose
 * subject is the **composition's** own rules, chiefly the one sort of the exception list [31 F4].
 */
const PLACEMENT: CalendarSeriesPlacement = {
  calendarId: "c_9f8e@group.calendar.google.com",
  calendar: "Team — Platform",
  calendarAccessRole: "reader",
  account: "alice@example.com",
};

const calendarEntity = (series: CalendarSeriesRaw): Entity<CalendarSeriesRaw> => {
  const placement = calendarVaultPath(series);
  return {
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
};

function renderedFile(series: CalendarSeriesRaw): string {
  const files = normalizeCalendarEntity(calendarEntity(series));
  expect(files).toHaveLength(1);
  const content = files[0]?.content;
  if (content === undefined) throw new Error("this series rendered no bytes");
  return Buffer.from(content).toString("utf8");
}

afterEach(() => {
  vi.useRealTimers();
});

/** A standup on a group calendar, with one cancelled and one moved occurrence. */
const workedSeries = (): CalendarSeriesRaw =>
  aCalendarSeries({
    calendarId: "c_9f8e@group.calendar.google.com",
    calendar: "Team — Platform",
    calendarAccessRole: "reader",
    account: "alice@example.com",
    master: aCalendarEvent({
      eventId: "5t6u7v8w9x0y1z2a3b4c5d6e7f",
      summary: "Daily standup",
      description: '<div>Standing agenda: blockers, then the board.<br><a href="https://…">Board</a></div>',
      location: "Meeting room 2 / remote",
      status: "confirmed",
      visibility: "default",
      transparency: "opaque",
      eventType: "default",
      created: new Date("2023-11-02T14:08:11.000Z"),
      htmlLink: "https://www.google.com/calendar/event?eid=NXQ2dTd2OHc5eDB5MXoyYTNi",
      iCalUid: "5t6u7v8w9x0y1z2a3b4c5d6e7f@google.com",
      organizer: { email: "bob@example.com", displayName: "Bob Chen" },
      start: timed("2024-01-08T09:00:00Z", "Europe/London"),
      end: timed("2024-01-08T09:15:00Z", "Europe/London"),
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "EXDATE;TZID=Europe/London:20241225T090000"],
      attendees: [
        anAttendee({ email: "bob@example.com", displayName: "Bob Chen", organizer: true }),
        anAttendee({ email: "alice@example.com", displayName: "Alice Ruiz" }),
        anAttendee({ email: "dana@example.com", displayName: "Dana Ito", responseStatus: "needsAction" }),
        anAttendee({ email: "c_188@resource.calendar.google.com", displayName: "Meeting room 2", resource: true }),
      ],
      conferencing: {
        solutionName: "Google Meet",
        conferenceId: undefined,
        notes: undefined,
        entryPoints: [
          {
            entryPointType: "video",
            uri: "https://meet.google.com/abc-defg-hij",
            label: undefined,
            meetingCode: undefined,
          },
          { entryPointType: "phone", uri: "tel:+44-20-7946-0000", label: "United Kingdom", meetingCode: undefined },
        ],
        secretsOmitted: true,
      },
      attachments: [
        {
          title: "Standup notes",
          fileUrl: "https://drive.google.com/open?id=1BxiMVs0XRA5",
          mimeType: "application/vnd.google-apps.document",
        },
      ],
    }),
    exceptions: [
      aCancelledException("5t6u7v8w9x0y1z2a3b4c5d6e7f_20240311T090000Z", timed("2024-03-11T09:00:00Z")),
      aModifiedException("5t6u7v8w9x0y1z2a3b4c5d6e7f_20240402T090000Z", timed("2024-04-02T09:00:00Z"), {
        summary: "Daily standup (moved for the all-hands)",
        status: "confirmed",
        start: timed("2024-04-02T14:00:00Z"),
        end: timed("2024-04-02T14:30:00Z"),
      }),
    ],
  });

// ── The worked file ──────────────────────────────────────────────────────────────────────────────

describe("the worked series file", () => {
  it("⚠⚠ renders byte for byte as the ticket prints it, at the path the scheme decided", () => {
    // Two places where the ticket's own **prose** overrules its illustration, both recorded rather
    // than silently taken:
    //
    // 1. **The attendees are sorted by address.** §5.5 rules *"sorted by email with the id-style total
    //    ordering rule"*; the worked file lists the organiser first. The rule is what makes the bytes a
    //    function of the set rather than of the response, so the rule wins and the illustration is the
    //    same four people in the order the rule puts them.
    // 2. **`- **Created:**` prints milliseconds**, because it is `Date.prototype.toISOString()` —
    //    Gmail's built idiom for the same job (`Date: 2026-06-02T09:14:07.000Z`) and the one
    //    formatting of a `Date` with no locale and no host timezone in it. The ticket's
    //    `2023-11-02T14:08:11Z` is prose.
    //
    // The committed golden: `test/golden/google_calendar/worked-series.md` and `.path`.
    expectGoldenFile("worked-series", googleCalendarSource, calendarEntity(workedSeries()));
  });

});

// ── The front matter, and C6's count ─────────────────────────────────────────────────────────────

const frontMatterKeysOf = (file: string): readonly string[] => {
  const fenced = file.split("---\n");
  const block = fenced[1] ?? "";
  return block
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.slice(0, line.indexOf(":")));
};

describe("the front matter", () => {
  it("omits the three conditional keys rather than defaulting them, and keeps the other eleven", () => {
    const bare = aCalendarSeries({
      // A calendar the corpus read called but `calendarList` did not list  — the name is
      // **dropped rather than fetched**.
      calendar: undefined,
      master: aCalendarEvent({
        start: timed("2024-01-08T09:00:00Z"),
        // `endTimeUnspecified` means `end` is present and **meaningless**, so no key is written.
        end: timed("2024-01-08T09:15:00Z"),
        endTimeUnspecified: true,
        htmlLink: "https://www.google.com/calendar/event?eid=x",
        iCalUid: "x@google.com",
      }),
    });

    expect(frontMatterKeysOf(renderedFile(bare))).toEqual([
      "moat8_kind",
      "moat8_source_type",
      "moat8_source_object_id",
      "moat8_account",
      "moat8_calendar_id",
      "moat8_title",
      "moat8_source_url",
      "moat8_ical_uid",
      "moat8_recurring",
      "moat8_all_day",
      "moat8_starts_at",
    ]);
  });

  it("never invents a fifteenth key, whatever the resource carries", () => {
    for (const series of [workedSeries(), aCalendarSeries(), hiddenSeries()]) {
      for (const key of frontMatterKeysOf(renderedFile(series))) {
        expect(CALENDAR_FRONT_MATTER_KEYS).toContain(key);
      }
    }
  });

  it("prints no `moat8_time_zone` for an all-day series, because an all-day event specifies no time", () => {
    const file = renderedFile(
      aCalendarSeries({ master: aCalendarEvent({ start: allDay("2026-08-03"), end: allDay("2026-08-04") }) }),
    );
    expect(file).toContain('moat8_starts_at: "2026-08-03"');
    expect(file).toContain("moat8_all_day: true");
    expect(file).not.toContain("moat8_time_zone");
  });

  it("quotes with `JSON.stringify`, so a title carrying a quote, a backslash or a newline still parses", () => {
    const file = renderedFile(
      aCalendarSeries({ master: aCalendarEvent({ summary: 'Review "Q3"\\final\nand the rest' }) }),
    );
    expect(file).toContain('moat8_title: "Review \\"Q3\\"\\\\final\\nand the rest"');
  });
});

// ── The details-hidden event, and the conjunction ────────────────────────────────────────────────

/** The live capture's hidden resource: ten fields, `summary` among the eleven that are simply gone. */
const hiddenSeries = (): CalendarSeriesRaw =>
  aCalendarSeries({
    calendarAccessRole: "reader",
    master: aCalendarEvent({
      eventId: "59s69c2cs5ho9c3qd0hrf54fr4",
      summary: undefined,
      status: "confirmed",
      visibility: "private",
      htmlLink: "https://www.google.com/calendar/event?eid=REDACTED",
      iCalUid: "59s69c2cs5ho9c3qd0hrf54fr4@google.com",
      start: timed("2026-08-12T22:00:00+03:00", "Europe/Moscow"),
      end: timed("2026-08-12T23:00:00+03:00", "Europe/Moscow"),
    }),
  });

describe("⚠⚠ a details-hidden event says so", () => {
  it("renders the banner for the live capture's hidden resource, so the file is not read as an empty event", () => {
    const file = renderedFile(hiddenSeries());

    expect(file).toContain("> _Google withheld this event's details from us.");
    expect(file).toContain("It is marked `private` on a calendar we hold as `reader`");
    // The withholding is `unretrievable`-shaped rather than `gone`-shaped: the object is there, and
    // what it discloses is *that it exists and when it occupies*.
    expect(file).toContain('moat8_starts_at: "2026-08-12T22:00:00+03:00"');
    expect(file).toContain("# (no title)");
    // ⚠ And the constant that would otherwise lie is made honest by the banner above it rather than by
    // a branch in the content: no section tests for hiddenness.
    expect(file).toContain("_(no description)_");
  });

  it("⚠⚠ needs the whole conjunction: `visibility` alone detects nothing", () => {
    // The control capture: an event marked Private on the person's **own** calendar comes back
    // complete, carrying the same `"visibility":"private"`. Owner-side privacy is metadata;
    // reader-side privacy is redaction; the wire says the same word for both.
    const ownPrivate = aCalendarSeries({
      calendarAccessRole: "owner",
      master: aCalendarEvent({ summary: "Therapy", visibility: "private" }),
    });
    expect(renderedFile(ownPrivate)).not.toContain("withheld");

    // A private event that arrived complete on a **shared** calendar: nothing was withheld from us.
    const sharedButComplete = aCalendarSeries({
      calendarAccessRole: "reader",
      master: aCalendarEvent({ summary: "Budget review", visibility: "private" }),
    });
    expect(renderedFile(sharedButComplete)).not.toContain("withheld");

    // And an untitled event is not a hidden one — absence of `summary` alone is not enough either.
    const untitled = aCalendarSeries({ master: aCalendarEvent({ summary: undefined }) });
    expect(renderedFile(untitled)).not.toContain("withheld");
    expect(renderedFile(untitled)).toContain("# (no title)");

    // ⚠ An untitled **private** event on the person's own calendar satisfies two of the three
    // conjuncts, and the third is what keeps it out of the banner.
    const untitledOwnPrivate = aCalendarSeries({
      calendarAccessRole: "owner",
      master: aCalendarEvent({ summary: undefined, visibility: "private" }),
    });
    expect(renderedFile(untitledOwnPrivate)).not.toContain("withheld");
  });

  it("treats `confidential` as `private` and prints the provider's own word [26 §5.9]", () => {
    const file = renderedFile(
      aCalendarSeries({
        calendarAccessRole: "reader",
        master: aCalendarEvent({ summary: undefined, visibility: "confidential" }),
      }),
    );
    expect(file).toContain("It is marked `confidential` on a calendar we hold as `reader`");
  });

  it("still fires for a calendar absent from `calendarList`, claiming no access it was never told about", () => {
    const file = renderedFile({ ...hiddenSeries(), calendarAccessRole: undefined, calendar: undefined });
    expect(file).toContain("It is marked `private`, and the");
    expect(file).not.toContain("we hold as");
  });

  it("⚠⚠ says it about a withheld *occurrence* too, or it reads as one that was merely moved [31 F6]", () => {
    // **Google withholds per resource, and this file renders a whole series.** One occurrence of a
    // visible series made private on a calendar shared to us at `reader` arrives with the same eleven
    // fields gone — and a modified exception suppresses the `_(no description)_` fallback by rule, so with the test applied to the master alone the two rendered **byte-identically**:
    // *"we did not copy this"* and *"this was empty"* made indistinguishable, which is the
    // distinction this map has already paid for twice.
    const withheld = aCalendarSeries({
      calendarAccessRole: "reader",
      master: aCalendarEvent({ summary: "Weekly sync", recurrence: ["RRULE:FREQ=WEEKLY"] }),
      exceptions: [
        aModifiedException("sync_1", timed("2026-03-09T09:00:00Z"), {
          summary: undefined,
          visibility: "private",
          start: timed("2026-03-09T11:00:00Z"),
        }),
      ],
    });
    const moved = aCalendarSeries({
      calendarAccessRole: "reader",
      master: aCalendarEvent({ summary: "Weekly sync", recurrence: ["RRULE:FREQ=WEEKLY"] }),
      exceptions: [
        aModifiedException("sync_1", timed("2026-03-09T09:00:00Z"), { summary: undefined, start: timed("2026-03-09T11:00:00Z") }),
      ],
    });

    const file = renderedFile(withheld);
    expect(file).toContain("> _Google withheld this occurrence's details from us.");
    expect(file).toContain("It is marked `private` on a calendar we hold as `reader`");
    // The series itself is not withheld — the master has a title — so the file carries the
    // occurrence's notice and **not** the master's banner.
    expect(file).not.toContain("withheld this event's details");
    expect(file).not.toBe(renderedFile(moved));
    expect(renderedFile(moved)).not.toContain("withheld");
  });

  it("⚠ does not say it about an occurrence on a calendar we can write, which is the same third conjunct", () => {
    const ownCalendar = aCalendarSeries({
      calendarAccessRole: "owner",
      master: aCalendarEvent({ summary: "Weekly sync", recurrence: ["RRULE:FREQ=WEEKLY"] }),
      exceptions: [
        aModifiedException("sync_1", timed("2026-03-09T09:00:00Z"), { summary: undefined, visibility: "private" }),
      ],
    });

    // An untitled private occurrence on the person's own calendar is metadata, not redaction — the
    // control capture's lesson, applied at the second call site rather than restated.
    expect(renderedFile(ownCalendar)).not.toContain("withheld");
  });
});

// ── Determinism: the law with no version behind it ───────────────────────────────────────────────

describe("⚠⚠ the bytes are a pure function of the composing resources", () => {
  it("renders the same bytes for a series whose exceptions arrive in reverse order [26 §7's fourth fixture]", () => {
    // One here by the provider's
    // string, one there by the instant. each with a comment explaining why the *other* was wrong;
    // the renderer's ran last, so the constructor's was discarded work. The invariant is unchanged
    // and it is asserted where it now lives: arrival order does not reach the bytes.
    const master = { id: "standup", summary: "Standup", start: { dateTime: "2026-03-02T09:00:00Z" }, recurrence: ["RRULE:FREQ=WEEKLY"] };
    const first = { id: "standup_1", recurringEventId: "standup", status: "cancelled", originalStartTime: { dateTime: "2026-03-09T09:00:00Z" } };
    const second = { id: "standup_2", recurringEventId: "standup", status: "cancelled", originalStartTime: { dateTime: "2026-03-16T09:00:00Z" } };

    const forwards = seriesOf(PLACEMENT, master, [first, second]);
    const backwards = seriesOf(PLACEMENT, master, [second, first]);

    expect(renderedFile(backwards)).toBe(renderedFile(forwards));
  });

  it("renders the same bytes for attendees that arrive in a different order", () => {
    const forwards = workedSeries();
    const shuffled: CalendarSeriesRaw = {
      ...forwards,
      master: { ...forwards.master, attendees: [...forwards.master.attendees].reverse() },
    };
    expect(renderedFile(shuffled)).toBe(renderedFile(forwards));
  });

  it("⚠⚠ renders the same bytes with the system clock and the host timezone moved between renders", () => {
    const series = workedSeries();
    const timeZone = process.env.TZ;
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2024-02-01T00:00:00Z"));
      process.env.TZ = "UTC";
      const first = renderedFile(series);

      vi.setSystemTime(new Date("2031-12-31T23:59:59Z"));
      process.env.TZ = "Pacific/Kiritimati";
      expect(renderedFile(series)).toBe(first);
    } finally {
      process.env.TZ = timeZone;
    }
  });

  it("orders exceptions by the occurrence they replace, tie-broken on the event id", () => {
    const master = { id: "standup", summary: "Standup", start: { dateTime: "2024-01-08T09:00:00Z" }, recurrence: ["RRULE:FREQ=DAILY"] };
    const cancelled = (id: string, dateTime: string) => ({
      id,
      recurringEventId: "standup",
      status: "cancelled",
      originalStartTime: { dateTime },
    });

    const file = renderedFile(
      seriesOf(PLACEMENT, master, [
        cancelled("zzz", "2024-05-01T09:00:00Z"),
        cancelled("bbb", "2024-01-01T09:00:00Z"),
        cancelled("aaa", "2024-05-01T09:00:00Z"),
      ]),
    );

    const order = [...file.matchAll(/### Cancelled — originally (\S+)/g)].map((match) => match[1]);
    // The tie-break itself is on the id and is asserted where it is computed
    // (`google-calendar-read.test.ts`): a cancelled occurrence renders from three fields and its id
    // is not one of them, so this file can only see the instants.
    expect(order).toEqual(["2024-01-01T09:00:00Z", "2024-05-01T09:00:00Z", "2024-05-01T09:00:00Z"]);
  });

  it("⚠⚠ orders two exceptions on the same date by the *instant*, not by how the provider spelled it", () => {
    // **The fixture that tells the two sorts apart, and the case no test covered**.
    // Google returns whichever spelling the organiser's client sent, so one occurrence can arrive as
    // `+03:00` and its neighbour as `Z`: `11:15+03:00` **is** `08:15Z` and therefore comes first,
    // while a lexical sort over the raw strings puts `09:00:00Z` first because `0` sorts before `1`.
    // That is an order that is a property of *this read's spelling* rather than of the object — and
    // under `alwaysFull` the compared column is a hash of bytes we produced, so a Vault that changed
    // its mind about the order would re-page every Device with nothing able to notice.
    const master = { id: "standup", summary: "Standup", start: { dateTime: "2026-08-01T09:00:00Z" }, recurrence: ["RRULE:FREQ=DAILY"] };
    const moscow = {
      id: "standup_moscow",
      recurringEventId: "standup",
      status: "cancelled",
      originalStartTime: { dateTime: "2026-08-26T11:15:00+03:00", timeZone: "Europe/Moscow" },
    };
    const utc = { id: "standup_utc", recurringEventId: "standup", status: "cancelled", originalStartTime: { dateTime: "2026-08-26T09:00:00Z" } };

    const file = renderedFile(seriesOf(PLACEMENT, master, [utc, moscow]));

    const order = [...file.matchAll(/### Cancelled — originally (\S+)/g)].map((match) => match[1]);
    expect(order).toEqual(["2026-08-26T11:15:00+03:00", "2026-08-26T09:00:00Z"]);
  });
});

// ── The deliberate absences  ────────────────────────────────────────────────────

describe("what is deliberately absent, and stays absent", () => {
  it("⚠ renders the `RRULE` verbatim and never a sentence about it", () => {
    // The largest loss in the file, and ruling 3's own accepted cost: *"an agent asking 'what do I
    // have on Tuesday' must read an `RRULE` itself."* A hand-rolled expansion would be derived and
    // sometimes wrong, and a wrong sentence beside a correct rule is the `_No body_` class of defect.
    const series = aCalendarSeries({
      master: aCalendarEvent({
        recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=4;BYDAY=WE", "EXDATE;TZID=Europe/London:20241225T090000"],
      }),
    });
    const file = renderedFile(series);

    expect(file).toContain("RRULE:FREQ=WEEKLY;WKST=MO;COUNT=4;BYDAY=WE");
    for (const sentence of ["every week", "weekly on", "repeats", "occurrences remaining", "next occurrence"]) {
      expect(file.toLowerCase()).not.toContain(sentence);
    }
  });

});

// ── The four conference secrets  ───────────────────────────

describe("⚠⚠ the conference secrets, which never enter the file [ruling 5's amendment, 26 §5.7]", () => {
  /** A wire-shaped entry point that also carries the four fields the raw pocket deliberately lacks. */
  const smuggled = (): CalendarEntryPointRaw =>
    ({
      entryPointType: "phone",
      uri: "tel:+44-20-7946-0000",
      label: "United Kingdom",
      meetingCode: "abc-defg-hij",
      pin: "4417",
      accessCode: "99110",
      passcode: "s3cret",
      password: "hunter2",
    }) as CalendarEntryPointRaw;

  it("prints none of `pin`, `accessCode`, `passcode` or `password`, however they arrive", () => {
    const file = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          conferencing: {
            solutionName: "Google Meet",
            conferenceId: "abc-defg-hij",
            notes: "Dial in from reception.",
            entryPoints: [smuggled()],
            secretsOmitted: true,
          },
        }),
      }),
    );

    for (const secret of ["4417", "99110", "s3cret", "hunter2"]) {
      expect(file).not.toContain(secret);
    }
    // The four **words** appear exactly once each, in the notice that says they were not copied —
    // never as a labelled field. `pin` is counted case-sensitively as `PIN`, which is how the notice
    // spells it and how a rendered field never would.
    for (const word of ["PIN", "access code", "passcode", "password"]) {
      expect([...file.matchAll(new RegExp(word, "g"))]).toHaveLength(1);
    }
    // ⚠ `meetingCode` **is** kept: it is the `abc-defg-hij` inside the join URI — the same object the
    // person forwards in every invitation — and omitting it while printing the URI would be theatre.
    expect(file).toContain("meeting code abc-defg-hij");
    expect(file).toContain("- **Conference id:** abc-defg-hij");
  });

  it("⚠ fires the omission notice only when something was actually omitted", () => {
    const withSecret = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          conferencing: {
            solutionName: "Google Meet",
            conferenceId: undefined,
            notes: undefined,
            entryPoints: [smuggled()],
            secretsOmitted: true,
          },
        }),
      }),
    );
    expect(withSecret).toContain("_Not copied into the Vault: this event's conference PIN / access code / passcode");

    // The live capture's ordinary Meet conference: one `video` entry point and **no secret field at
    // all**, so the common case has nothing to omit. A notice on every file would make *"a secret was
    // withheld"* and *"there was no secret"* indistinguishable.
    const withoutSecret = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          conferencing: {
            solutionName: "Google Meet",
            conferenceId: "abc-defg-hij",
            notes: undefined,
            entryPoints: [
              {
                entryPointType: "video",
                uri: "https://meet.google.com/abc-defg-hij",
                label: "meet.google.com/abc-defg-hij",
                meetingCode: undefined,
              },
            ],
            secretsOmitted: false,
          },
        }),
      }),
    );
    expect(withoutSecret).toContain("- **video** — https://meet.google.com/abc-defg-hij (meet.google.com/abc-defg-hij)");
    expect(withoutSecret).not.toContain("Not copied into the Vault");
  });

  it("⚠ is structural rather than a redaction: prose we copy is copied whole, secrets and all", () => {
    // `notes` and `description` are the person's own words. An organiser who typed *"PIN: 4417"* into
    // either has put it in the Vault, and we do not scan prose for secrets: that is a heuristic with
    // silent false negatives and lossy false positives, and it would mean editing somebody's words.
    // Stated so nobody reads the omission above as a guarantee it is not.
    const file = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          description: "Dial in and use PIN: 4417",
          conferencing: {
            solutionName: undefined,
            conferenceId: undefined,
            notes: "PIN: 4417",
            entryPoints: [],
            secretsOmitted: false,
          },
        }),
      }),
    );

    expect(file).toContain("Dial in and use PIN: 4417");
    expect(file).toContain("- **Notes:** PIN: 4417");
  });

  it("prints the top-level `hangoutLink` only when there is no `conferenceData` to have printed it", () => {
    const both = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          hangoutLink: "https://meet.google.com/abc-defg-hij",
          conferencing: {
            solutionName: "Google Meet",
            conferenceId: undefined,
            notes: undefined,
            entryPoints: [
              {
                entryPointType: "video",
                uri: "https://meet.google.com/abc-defg-hij",
                label: undefined,
                meetingCode: undefined,
              },
            ],
            secretsOmitted: false,
          },
        }),
      }),
    );
    expect([...both.matchAll(/https:\/\/meet\.google\.com\/abc-defg-hij/g)]).toHaveLength(1);

    const linkOnly = renderedFile(
      aCalendarSeries({ master: aCalendarEvent({ hangoutLink: "https://meet.google.com/abc-defg-hij" }) }),
    );
    expect(linkOnly).toContain("## Conferencing\n\n- https://meet.google.com/abc-defg-hij");
  });
});

// ── The when, which is the field whose silence was the prototype's worst defect ──────────────────

describe("the when", () => {
  it("prints the provider's own string and the timezone beside it, never merged", () => {
    const file = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          start: timed("2026-08-01T00:30:00+02:00", "Europe/Berlin"),
          end: timed("2026-08-01T01:30:00+02:00", "Europe/Berlin"),
        }),
      }),
    );
    expect(file).toContain("- **Starts:** 2026-08-01T00:30:00+02:00 (Europe/Berlin)");
    expect(file).toContain("- **Ends:** 2026-08-01T01:30:00+02:00");
  });

  it("⚠ says on the line itself that an all-day `end` is exclusive", () => {
    // *An all-day event on the 3rd has `end.date = 2026-08-04`* — off-by-one is the documented default
    // failure mode, and a file agents read must not leave the convention to be guessed.
    const file = renderedFile(
      aCalendarSeries({ master: aCalendarEvent({ start: allDay("2026-08-03"), end: allDay("2026-08-04") }) }),
    );
    expect(file).toContain("- **Ends:** 2026-08-04 (exclusive — the last day is 2026-08-03)");
  });

  it("⚠ says in words that an `endTimeUnspecified` end is meaningless, rather than printing it", () => {
    const file = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          start: timed("2026-08-03T09:00:00Z"),
          end: timed("2026-08-03T09:00:00Z"),
          endTimeUnspecified: true,
        }),
      }),
    );
    expect(file).toContain("- **Ends:** not stated — Google marks this event's end time as unspecified");
    expect(file).not.toContain("moat8_ends_at");
  });

  it("omits the `Ends:` line entirely when the provider sent no end at all", () => {
    const file = renderedFile(aCalendarSeries({ master: aCalendarEvent({ end: undefined }) }));
    expect(file).not.toContain("**Ends:**");
  });
});

// ── The rest of the file, conditional line by line ───────────────────────────────────────────────

describe("every line is conditional, and there is no default value anywhere", () => {
  it("renders a series of one as a header, a title, a `when` and one honest silence", () => {
    const file = renderedFile(
      aCalendarSeries({
        calendar: undefined,
        calendarAccessRole: undefined,
        master: aCalendarEvent({ summary: "One-off", start: timed("2026-02-02T10:00:00Z") }),
      }),
    );

    expect(file).toContain("moat8_recurring: false");
    expect(file).toContain("- **Calendar:** `c_9f8e@group.calendar.google.com`");
    expect(file).toContain("## Description\n\n_(no description)_");
    for (const section of ["## Recurrence", "## Attendees", "## Conferencing", "## Attachments", "## Occurrences"]) {
      expect(file).not.toContain(section);
    }
    // The prototype's `f"Event {event_id}"` and its `_No description._` are both repudiated: nothing
    // here says *this was empty* about something we did not copy.
    expect(file).not.toContain("Event 5t6u");
  });

  it("keeps the occurrences section for a master that stopped recurring and still owns fragments [25 §5a]", () => {
    const file = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({ recurrence: [] }),
        exceptions: [aCancelledException("ex-1", timed("2024-03-11T09:00:00Z"))],
      }),
    );
    expect(file).toContain("moat8_recurring: false");
    expect(file).toContain("## Occurrences that differ from the rule");
  });

  it("renders the two attendee truth-flags as sentences, and only when they are true [26 §5.5]", () => {
    const file = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          attendees: [anAttendee({ optional: true })],
          attendeesOmitted: true,
          guestsCanSeeOtherGuests: false,
        }),
      }),
    );

    expect(file).toContain("- <bob@example.com> — accepted (optional)");
    expect(file).toContain("_Google did not return this event's full attendee list (`attendeesOmitted`)");
    expect(file).toContain("_The organiser hid the guest list from other guests");

    const quiet = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({
          attendees: [anAttendee()],
          guestsCanSeeOtherGuests: true,
        }),
      }),
    );
    expect(quiet).not.toContain("attendeesOmitted");
    expect(quiet).not.toContain("hid the guest list");
  });

  it("fences the description **always**, and long enough to survive backticks inside it", () => {
    // A `<`-sniffing heuristic is the class of rule this map has repudiated twice; the cost is that a
    // plain-text description renders inside a fence, which is ugly for a person and lossless for the
    // agent these files are written for.
    const plain = renderedFile(aCalendarSeries({ master: aCalendarEvent({ description: "Just words." }) }));
    expect(plain).toContain("## Description\n\n```html\nJust words.\n```");

    const backticked = renderedFile(
      aCalendarSeries({ master: aCalendarEvent({ description: "```\ncode\n```" }) }),
    );
    expect(backticked).toContain("## Description\n\n````html\n```\ncode\n```\n````");
  });

  it("renders `transparency` in Google's own words and an unfamiliar value verbatim", () => {
    const busy = renderedFile(aCalendarSeries({ master: aCalendarEvent({ transparency: "opaque" }) }));
    expect(busy).toContain("- **Shows as:** busy");
    const free = renderedFile(aCalendarSeries({ master: aCalendarEvent({ transparency: "transparent" }) }));
    expect(free).toContain("- **Shows as:** free");
    const unknown = renderedFile(aCalendarSeries({ master: aCalendarEvent({ transparency: "translucent" }) }));
    expect(unknown).toContain("- **Shows as:** translucent");
  });

  it("renders a modified exception's own resource in full, one heading level down, and never as a diff", () => {
    const file = renderedFile(
      aCalendarSeries({
        master: aCalendarEvent({ recurrence: ["RRULE:FREQ=WEEKLY"] }),
        exceptions: [
          aModifiedException("ex-1", timed("2024-04-02T09:00:00Z"), {
            summary: "Standup (extended)",
            description: "<p>Retro this week</p>",
            start: timed("2024-04-02T14:00:00Z"),
            end: timed("2024-04-02T15:00:00Z"),
            attendees: [anAttendee({ email: "dana@example.com" })],
          }),
        ],
      }),
    );

    expect(file).toContain("### Moved — originally 2024-04-02T09:00:00Z");
    expect(file).toContain("- **Title:** Standup (extended)");
    expect(file).toContain("#### Description\n\n```html\n<p>Retro this week</p>\n```");
    expect(file).toContain("#### Attendees\n\n- <dana@example.com> — accepted");
    // ⚠ An exception carries no rule of its own, so it never grows a Recurrence section, and it never
    // prints `_(no description)_`: the file's own silence deserves a sentence, an exception's does not.
    expect(file).not.toContain("#### Recurrence");
  });
});
