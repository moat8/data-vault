import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TldvMeetingUnaddressable } from "../src/modules/ingestion/sources/tldv/paths.js";
import { type TldvMeetingProjection, projectTldvMeeting } from "../src/modules/ingestion/sources/tldv/projection.js";
import type { TldvMeeting } from "../src/modules/ingestion/sources/tldv/tldv-api.js";
import { tldvAgeBand, tldvAgeTerm, tldvDigest, tldvVersion } from "../src/modules/ingestion/sources/tldv/version.js";
import { GOLDEN_MEETING_ID, aTldvListedMeeting } from "./support/tldv-meeting.js";

/**
 * **A meeting's census version: the digest of what the file shows, and an age term** — seam 2, pure
 * functions and no HTTP.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const THIRTY_DAYS = 30 * DAY;

const aListedMeeting = aTldvListedMeeting;
const digestOf = (item: TldvMeeting): string => tldvDigest(projectTldvMeeting(item));
const GOLDEN_DIGEST = digestOf(aTldvListedMeeting());

describe("the projection [spec §6.2]", () => {
  it("picks exactly the six fields the file renders", () => {
    expect(Object.keys(projectTldvMeeting(aListedMeeting())).sort()).toEqual([
      "duration",
      "happenedAt",
      "invitees",
      "name",
      "organizer",
      "url",
    ]);
  });

  it("keeps only the name and the email of every person, in tl;dv's order", () => {
    const projection = projectTldvMeeting(aListedMeeting());

    expect(projection.organizer).toEqual({ name: "Anna Petrova", email: "anna@acme.com" });
    expect(projection.invitees).toEqual([
      { name: "Anna Petrova", email: "anna@acme.com" },
      { name: "", email: "bob@client.com" },
    ]);
  });

  it("reads an absent field as null, so absent and null digest alike", () => {
    const { name: _name, organizer: _organizer, invitees: _invitees, url: _url, duration: _duration, ...bare } =
      aListedMeeting();
    const absent = projectTldvMeeting(bare);

    expect(absent).toEqual({ name: null, happenedAt: "2026-01-05T10:30:00Z", duration: null, organizer: null, invitees: null, url: null });
  });

  it("⚠ parses happenedAt to one whole second, from either of tl;dv's two formats", () => {
    const listed = projectTldvMeeting(aListedMeeting());
    const fetched = projectTldvMeeting(aListedMeeting({ happenedAt: "2026-01-05T10:30:00.849Z" }));

    expect(listed.happenedAt).toBe("2026-01-05T10:30:00Z");
    expect(fetched.happenedAt).toBe("2026-01-05T10:30:00Z");
  });

  it("reads the offset tl;dv wrote rather than the server's timezone", () => {
    expect(projectTldvMeeting(aListedMeeting({ happenedAt: "2026-01-05T12:30:00+02:00" })).happenedAt).toBe(
      "2026-01-05T10:30:00Z",
    );
    expect(
      projectTldvMeeting(aListedMeeting({ happenedAt: "Mon Jan 05 2026 12:30:00 GMT+0200" })).happenedAt,
    ).toBe("2026-01-05T10:30:00Z");
  });

  it("carries duration as tl;dv sent it, fraction and all", () => {
    expect(projectTldvMeeting(aListedMeeting()).duration).toBe(1260.436);
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["not an instant", "yesterday"],
    ["empty", ""],
  ])("⚠ reports a happenedAt that is %s as unaddressable", (_label, happenedAt) => {
    expect(() => projectTldvMeeting(aListedMeeting({ happenedAt }))).toThrow(TldvMeetingUnaddressable);
  });
});

// ── The digest ───────────────────────────────────────────────────────────────────────────────────

describe("the digest [spec §4.5]", () => {
  it("is the first 32 hex characters of a sha-256", () => {
    expect(GOLDEN_DIGEST).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is sha-256 over the projection's JSON with its keys sorted, at every depth", () => {
    const projection: TldvMeetingProjection = {
      name: "t",
      happenedAt: "2026-01-05T10:30:00Z",
      duration: 60,
      organizer: { name: "n", email: "e" },
      invitees: [],
      url: null,
    };
    const canonical =
      '{"duration":60,"happenedAt":"2026-01-05T10:30:00Z","invitees":[],"name":"t",' +
      '"organizer":{"email":"e","name":"n"},"url":null}';

    expect(tldvDigest(projection)).toBe(createHash("sha256").update(canonical).digest("hex").slice(0, 32));
  });

  it("does not depend on the order tl;dv's keys arrived in", () => {
    const reversed = Object.fromEntries(Object.entries(aTldvListedMeeting()).reverse()) as TldvMeeting;

    expect(digestOf(reversed)).toBe(GOLDEN_DIGEST);
  });

  it("⚠ stands still when tl;dv changes happenedAt's format, or the two stores agree to the second", () => {
    expect(digestOf(aTldvListedMeeting({ happenedAt: "2026-01-05T10:30:00.849Z" }))).toBe(GOLDEN_DIGEST);
    expect(digestOf(aTldvListedMeeting({ happenedAt: "2026-01-05T12:30:00+02:00" }))).toBe(GOLDEN_DIGEST);
  });

  const golden = aTldvListedMeeting();
  const [firstInvitee] = golden.invitees ?? [];

  it("⚠ moves when any rendered field changes", () => {
    const moves: [string, Partial<TldvMeeting>][] = [
      ["name", { name: "Weekly sync (moved)" }],
      ["happenedAt, by a whole second", { happenedAt: "2026-01-05T10:30:01.000Z" }],
      ["duration", { duration: 1260.437 }],
      ["duration, against absent", { duration: null }],
      ["organizer.name", { organizer: { ...golden.organizer, name: "Anna P." } }],
      ["organizer.email", { organizer: { ...golden.organizer, email: "anna@acme.org" } }],
      ["organizer, against absent", { organizer: null }],
      ["an invitee's name", { invitees: [{ ...firstInvitee, name: "Anna" }, golden.invitees?.[1] ?? {}] }],
      ["an invitee's email", { invitees: [{ ...firstInvitee, email: "a@acme.com" }, golden.invitees?.[1] ?? {}] }],
      ["the invitee list", { invitees: [firstInvitee ?? {}] }],
      ["the invitees' order", { invitees: [golden.invitees?.[1] ?? {}, firstInvitee ?? {}] }],
      ["an empty invitee list, against absent", { invitees: [] }],
      ["url", { url: "https://tldv.io/app/meetings/other" }],
    ];
    for (const [field, change] of moves) expect(digestOf(aTldvListedMeeting(change)), `moves when ${field} changes`).not.toBe(GOLDEN_DIGEST);
  });

  it.each<[string, Partial<TldvMeeting>]>([
    ["template", { template: { id: "other", label: "Other" } }],
    ["extraProperties", { extraProperties: { conferenceId: "zzz-zzzz-zzz" } }],
    ["phoneNumber", { phoneNumber: "+1 555 0100" }],
    ["metadata", { metadata: { anything: true } }],
  ])("⚠ stands still when %s changes", (_field, change) => {
    expect(digestOf(aTldvListedMeeting(change))).toBe(GOLDEN_DIGEST);
  });
});

// ── The age term ─────────────────────────────────────────────────────────────────────────────────

describe("the age term [spec §4.5]", () => {
  const meeting = projectTldvMeeting(aTldvListedMeeting({ duration: 1260 }));
  /** The meeting's **end**: the bands are measured from it, not from the start. */
  const endedMs = Date.parse("2026-01-05T10:51:00Z");
  const termAt = (ageMs: number): string => tldvAgeTerm(GOLDEN_MEETING_ID, meeting, endedMs + ageMs);

  it.each<[string, number, string]>([
    ["at the end", 0, "b0"],
    ["a millisecond before 1 h", HOUR - 1, "b0"],
    ["at 1 h", HOUR, "b1"],
    ["a millisecond before 24 h", DAY - 1, "b1"],
    ["at 24 h", DAY, "b2"],
    ["a millisecond before 7 d", 7 * DAY - 1, "b2"],
  ])("is the band %s", (_label, age, term) => {
    expect(termAt(age)).toBe(term);
  });

  it("is b0 while the meeting is still running, and while the clock is behind its start", () => {
    expect(termAt(-MINUTE)).toBe("b0");
    expect(termAt(-2 * HOUR)).toBe("b0");
  });

  it("⚠ measures from the end, so a three-hour meeting is not half a band old when it is listed", () => {
    const long = projectTldvMeeting(aTldvListedMeeting({ duration: 3 * 3600 }));
    const startedMs = Date.parse("2026-01-05T10:30:00Z");

    // Three hours after the start the meeting has just ended: b0, not b1.
    expect(tldvAgeTerm(GOLDEN_MEETING_ID, long, startedMs + 3 * HOUR)).toBe("b0");
    expect(tldvAgeTerm(GOLDEN_MEETING_ID, long, startedMs + 4 * HOUR)).toBe("b1");
  });

  it.each<[string, number | null]>([
    ["absent", null],
    ["negative", -60],
    ["not a number", Number.NaN],
  ])("⚠ counts a duration that is %s as zero, so the age runs from the start", (_label, duration) => {
    const without = projectTldvMeeting(aTldvListedMeeting({ duration }));
    const startedMs = Date.parse("2026-01-05T10:30:00Z");

    expect(tldvAgeTerm(GOLDEN_MEETING_ID, without, startedMs + HOUR - 1)).toBe("b0");
    expect(tldvAgeTerm(GOLDEN_MEETING_ID, without, startedMs + HOUR)).toBe("b1");
  });

  it("becomes m + floor((pass clock + offset) / 30 d) at 7 d, the offset hashed from the meeting id", () => {
    const clock = endedMs + 7 * DAY;

    expect(termAt(7 * DAY)).toBe(`m${Math.floor((clock + offsetOf(GOLDEN_MEETING_ID)) / THIRTY_DAYS)}`);
  });

  it("moves exactly once every 30 days after that", () => {
    const offset = offsetOf(GOLDEN_MEETING_ID);
    const flip = Math.ceil((endedMs + 7 * DAY + offset) / THIRTY_DAYS) * THIRTY_DAYS - offset - endedMs;

    expect(termAt(flip)).not.toBe(termAt(flip - 1));
    expect(termAt(flip + THIRTY_DAYS - 1)).toBe(termAt(flip));
    expect(termAt(flip + THIRTY_DAYS)).not.toBe(termAt(flip));
  });

  it("⚠ staggers: two meetings' 30-day terms flip on different days", () => {
    const other = "65a1b2c3d4e5f6a7b8c9d0e2";
    const [offsetA, offsetB] = [offsetOf(GOLDEN_MEETING_ID), offsetOf(other)];
    expect(Math.abs(offsetA - offsetB)).toBeGreaterThanOrEqual(DAY);

    // A year on, both are in the monthly band. At A's flip, A's term moves and B's does not.
    const flipA = Math.ceil((endedMs + 365 * DAY + offsetA) / THIRTY_DAYS) * THIRTY_DAYS - offsetA;
    const termA = (clock: number): string => tldvAgeTerm(GOLDEN_MEETING_ID, meeting, clock);
    const termB = (clock: number): string => tldvAgeTerm(other, meeting, clock);

    expect(termA(flipA)).not.toBe(termA(flipA - 1));
    expect(termB(flipA)).toBe(termB(flipA - 1));
  });

  it("⚠ measures from the very end the file states, rounded to the second, so the two cannot drift", () => {
    // `moat8_ended_at` and the Recorded line round `happenedAt + duration` to the second; the band
    // reads the same instant, not the unrounded one 400 ms earlier.
    const rounded = projectTldvMeeting(aTldvListedMeeting({ duration: 1260.6 }));
    const endedMs = Date.parse("2026-01-05T10:51:01Z");

    expect(tldvAgeBand(rounded, endedMs + HOUR - 1)).toBe("b0");
    expect(tldvAgeBand(rounded, endedMs + HOUR)).toBe("b1");
  });

  it("names the band the renderer reads, with the monthly term as m", () => {
    expect(tldvAgeBand(meeting, endedMs + 7 * DAY - 1)).toBe("b2");
    expect(tldvAgeBand(meeting, endedMs + 7 * DAY)).toBe("m");
    expect(tldvAgeBand(meeting, endedMs)).toBe("b0");
  });
});

describe("the version [spec §4.5]", () => {
  it("is <digest>:<age term>", () => {
    const projection = projectTldvMeeting(aTldvListedMeeting({ duration: 1260 }));
    const clock = Date.parse("2026-01-05T10:51:00Z") + 2 * HOUR;

    expect(tldvVersion(GOLDEN_MEETING_ID, projection, clock)).toBe(`${tldvDigest(projection)}:b1`);
  });
});

/**
 * `(first 8 bytes of sha-256(<24-hex id>), unsigned big-endian) mod 30 d, in ms`.
 */
function offsetOf(meetingId: string): number {
  const first8 = createHash("sha256").update(meetingId).digest().readBigUInt64BE(0);
  return Number(first8 % BigInt(THIRTY_DAYS));
}
