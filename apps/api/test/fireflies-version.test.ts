import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FirefliesMeetingUnaddressable } from "../src/modules/ingestion/sources/fireflies/paths.js";
import {
  type FirefliesMeetingProjection,
  projectFirefliesMeeting,
} from "../src/modules/ingestion/sources/fireflies/projection.js";
import {
  firefliesAgeBand,
  firefliesMeetingEndMs,
  firefliesVersion,
} from "../src/modules/ingestion/sources/fireflies/version.js";
import { GOLDEN_DATE, GOLDEN_MEETING_ID, aFirefliesMeeting } from "./support/fireflies-meeting.js";

/**
 * **The projection and the version**  — pure functions, no HTTP.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;

const golden = (): FirefliesMeetingProjection => projectFirefliesMeeting(aFirefliesMeeting());
/** The meeting's end: 13:30 plus sixty minutes. */
const END = GOLDEN_DATE + 60 * MINUTE;
const digestOf = (version: string): string => version.split(":")[0] ?? "";

describe("the projection [spec §6.2]", () => {
  it("keeps exactly the listing fields the file renders, summary_status lifted out of meeting_info", () => {
    expect(golden()).toEqual({
      title: "Weekly sync",
      date: GOLDEN_DATE,
      dateString: "2026-09-23T13:30:00.000Z",
      duration: 60,
      organizer_email: "organizer@example.com",
      participants: ["organizer@example.com", "guest@example.com", "silent@example.com"],
      meeting_attendees: [
        { displayName: "Organizer Person", email: "organizer@example.com" },
        { displayName: "Guest Person", email: "guest@example.com" },
      ],
      transcript_url: `https://app.fireflies.ai/view/${GOLDEN_MEETING_ID}`,
      meeting_link: "https://meet.example.com/abc-defg-hij",
      summary_status: "processed",
      is_live: false,
    });
  });

  it("turns every absence into null, drops null participants and trims nothing", () => {
    expect(
      projectFirefliesMeeting({
        id: "x",
        date: GOLDEN_DATE,
        title: "  padded  ",
        participants: ["a@example.com", null],
        meeting_attendees: [null, { email: "b@example.com" }],
      }),
    ).toEqual({
      title: "  padded  ",
      date: GOLDEN_DATE,
      dateString: null,
      duration: null,
      organizer_email: null,
      participants: ["a@example.com"],
      meeting_attendees: [
        { displayName: null, email: null },
        { displayName: null, email: "b@example.com" },
      ],
      transcript_url: null,
      meeting_link: null,
      summary_status: null,
      is_live: null,
    });
  });

  it("refuses an item without a finite date, or one outside what a Date can hold", () => {
    for (const date of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1e20, 8.64e15 + 1]) {
      expect(() => projectFirefliesMeeting({ id: "x", date })).toThrow(FirefliesMeetingUnaddressable);
    }
  });
});

describe("the digest [spec §4.4]", () => {
  const changes: readonly Partial<ReturnType<typeof aFirefliesMeeting>>[] = [
    { title: "Renamed" },
    { date: GOLDEN_DATE + 1 },
    { dateString: "other" },
    { duration: 61 },
    { organizer_email: "other@example.com" },
    { participants: ["organizer@example.com"] },
    { meeting_attendees: [{ displayName: "Organizer Person", email: "organizer@example.com" }] },
    { transcript_url: "https://app.fireflies.ai/view/other" },
    { meeting_link: "https://meet.example.com/other" },
    { meeting_info: { summary_status: "processing" } },
    { is_live: true },
  ];

  it("moves on every projected field, readiness and a live meeting ending included", () => {
    const before = digestOf(firefliesVersion(GOLDEN_MEETING_ID, golden(), END));
    for (const change of changes) {
      const after = digestOf(firefliesVersion(GOLDEN_MEETING_ID, projectFirefliesMeeting(aFirefliesMeeting(change)), END));
      expect(after, JSON.stringify(change)).not.toBe(before);
    }
  });

  it("is 32 hex of sha-256 over the projection's JSON with keys sorted, whatever order they arrive in", () => {
    const projection = golden();
    const reversed = Object.fromEntries(Object.entries(projection).reverse()) as unknown as FirefliesMeetingProjection;
    const sorted = Object.fromEntries(Object.entries(projection).sort(([left], [right]) => (left < right ? -1 : 1)));
    const expected = createHash("sha256").update(JSON.stringify(sorted), "utf8").digest("hex").slice(0, 32);

    expect(digestOf(firefliesVersion(GOLDEN_MEETING_ID, reversed, END))).toBe(expected);
    expect(digestOf(firefliesVersion(GOLDEN_MEETING_ID, projection, END))).toBe(expected);
  });

  it("does not see the parts — the age term covers them", () => {
    const withoutParts = projectFirefliesMeeting(aFirefliesMeeting({ sentences: [], summary: null }));
    expect(firefliesVersion(GOLDEN_MEETING_ID, withoutParts, END)).toBe(firefliesVersion(GOLDEN_MEETING_ID, golden(), END));
  });
});

describe("the age term, from the meeting's end [spec §4.4]", () => {
  it("ends at date + duration minutes, or at date without a usable duration", () => {
    expect(firefliesMeetingEndMs(golden())).toBe(END);
    expect(firefliesMeetingEndMs({ ...golden(), duration: null })).toBe(GOLDEN_DATE);
    expect(firefliesMeetingEndMs({ ...golden(), duration: -5 })).toBe(GOLDEN_DATE);
  });

  it("is b0 below a day, b1 below a week, then m — and no one-hour band", () => {
    expect(firefliesAgeBand(golden(), END - HOUR)).toBe("b0");
    expect(firefliesAgeBand(golden(), END + 30 * MINUTE)).toBe("b0");
    expect(firefliesAgeBand(golden(), END + 2 * HOUR)).toBe("b0");
    expect(firefliesAgeBand(golden(), END + DAY - 1)).toBe("b0");
    expect(firefliesAgeBand(golden(), END + DAY)).toBe("b1");
    expect(firefliesAgeBand(golden(), END + 7 * DAY - 1)).toBe("b1");
    expect(firefliesAgeBand(golden(), END + 7 * DAY)).toBe("m");

    expect(firefliesVersion(GOLDEN_MEETING_ID, golden(), END + 2 * HOUR).endsWith(":b0")).toBe(true);
    expect(firefliesVersion(GOLDEN_MEETING_ID, golden(), END + 2 * DAY).endsWith(":b1")).toBe(true);
  });

  it("measures the age from date alone when the duration is missing", () => {
    const noDuration = { ...golden(), duration: null };
    expect(firefliesAgeBand(noDuration, GOLDEN_DATE + DAY)).toBe("b1");
    expect(firefliesAgeBand(golden(), GOLDEN_DATE + DAY)).toBe("b0");
  });

  it("past the week is m<floor((clock + offset) / 30 d)>, the offset from the id's sha-256", () => {
    const clock = END + 40 * DAY;
    const offset = Number(createHash("sha256").update(GOLDEN_MEETING_ID, "utf8").digest().readBigUInt64BE(0) % BigInt(MONTH));

    expect(firefliesVersion(GOLDEN_MEETING_ID, golden(), clock).split(":")[1]).toBe(`m${Math.floor((clock + offset) / MONTH)}`);
  });

  it("staggers ids so a corpus is not re-checked on one day", () => {
    const termOn = (id: string, day: number): string | undefined => firefliesVersion(id, golden(), END + 40 * DAY + day * DAY).split(":")[1];
    const flipDay = (id: string): number => Array.from({ length: 31 }, (_unused, day) => day).findIndex((day) => day > 0 && termOn(id, day) !== termOn(id, day - 1));

    expect(new Set(["a", "b", "c", "d", "e", "f"].map(flipDay)).size).toBeGreaterThan(1);
  });
});
