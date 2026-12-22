import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { FathomMeeting } from "../src/modules/ingestion/sources/fathom/fathom-api.js";
import { type FathomMeetingProjection, projectFathomMeeting } from "../src/modules/ingestion/sources/fathom/projection.js";
import {
  fathomAgeBand,
  fathomAgeTerm,
  fathomDigest,
  fathomVersion,
} from "../src/modules/ingestion/sources/fathom/version.js";
import { GOLDEN_RECORDING_ID, aFathomListedMeeting } from "./support/fathom-meeting.js";

/**
 * **A meeting's census version: the digest of what the file shows, and an age term** — seam 2, pure
 * functions and no HTTP.
 *
 * The law these tests hold: *a version may over-report change, never under-report it.* Every field
 * the file renders is in the projection and moves the digest; every field it does not render moves
 * nothing. The file's half of that second clause is in `fathom-normalizer.test.ts`.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const THIRTY_DAYS = 30 * DAY;

const digestOf = (item: FathomMeeting): string => fathomDigest(projectFathomMeeting(item));
const GOLDEN_DIGEST = digestOf(aFathomListedMeeting());

// ── The projection ───────────────────────────────────────────────────────────────────────────────

describe("the projection [spec §6.2]", () => {
  it("picks exactly the ten listing fields the file renders", () => {
    expect(Object.keys(projectFathomMeeting(aFathomListedMeeting())).sort()).toEqual([
      "action_items",
      "calendar_invitees",
      "created_at",
      "meeting_title",
      "recorded_by",
      "recording_end_time",
      "recording_start_time",
      "title",
      "transcript_language",
      "url",
    ]);
  });

  it("keeps only the rendered half of every person and action item", () => {
    const projection = projectFathomMeeting(aFathomListedMeeting());

    expect(projection.recorded_by).toEqual({ name: "Anna Petrova", email: "anna@acme.com" });
    expect(projection.calendar_invitees).toEqual([
      { name: "Anna Petrova", email: "anna@acme.com" },
      { name: null, email: "bob@client.com" },
    ]);
    expect(projection.action_items?.[0]).toEqual({
      description: "Send the deck",
      completed: false,
      recording_timestamp: "00:12:34",
      recording_playback_url: "https://fathom.video/calls/…?timestamp=754.0",
      assignee: { name: "Anna Petrova", email: "anna@acme.com" },
    });
  });

  it("reads an absent field as null, so absent and null digest alike", () => {
    const { title: _title, action_items: _items, recorded_by: _by, ...bare } = aFathomListedMeeting();
    const absent = projectFathomMeeting(bare as FathomMeeting);

    expect(absent.title).toBeNull();
    expect(absent.action_items).toBeNull();
    expect(absent.recorded_by).toBeNull();
    expect(fathomDigest(absent)).toBe(
      digestOf(aFathomListedMeeting({ title: null, action_items: null, recorded_by: null })),
    );
  });
});

// ── The digest ───────────────────────────────────────────────────────────────────────────────────

describe("the digest [spec §4.3]", () => {
  it("is the first 32 hex characters of a sha-256", () => {
    expect(GOLDEN_DIGEST).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is sha-256 over the projection's JSON with its keys sorted, at every depth", () => {
    const projection: FathomMeetingProjection = {
      title: "t",
      meeting_title: null,
      url: null,
      recording_start_time: null,
      recording_end_time: null,
      created_at: "2026-08-23T14:30:12Z",
      recorded_by: { name: "n", email: "e" },
      calendar_invitees: [],
      transcript_language: "ru",
      action_items: null,
    };
    const canonical =
      '{"action_items":null,"calendar_invitees":[],"created_at":"2026-08-23T14:30:12Z","meeting_title":null,' +
      '"recorded_by":{"email":"e","name":"n"},"recording_end_time":null,"recording_start_time":null,"title":"t",' +
      '"transcript_language":"ru","url":null}';

    expect(fathomDigest(projection)).toBe(createHash("sha256").update(canonical).digest("hex").slice(0, 32));
  });

  it("does not depend on the order the listing's keys arrived in", () => {
    const golden = aFathomListedMeeting();
    const reversed = Object.fromEntries(Object.entries(golden).reverse()) as unknown as FathomMeeting;

    expect(digestOf(reversed)).toBe(GOLDEN_DIGEST);
  });

  const golden = aFathomListedMeeting();
  const [firstItem, secondItem] = golden.action_items ?? [];
  const [firstInvitee] = golden.calendar_invitees ?? [];

  it("moves when any rendered field changes", () => {
    const moves: [string, Partial<FathomMeeting>][] = [
      ["title", { title: "Weekly sync (moved)" }],
      ["meeting_title", { meeting_title: "Acme × Client biweekly" }],
      ["url", { url: "https://fathom.video/calls/1" }],
      ["recording_start_time", { recording_start_time: "2026-08-23T13:31:00Z" }],
      ["recording_end_time", { recording_end_time: "2026-08-23T14:31:00Z" }],
      ["created_at", { created_at: "2026-08-23T14:30:13Z" }],
      ["recorded_by.name", { recorded_by: { ...golden.recorded_by, name: "Anna P." } }],
      ["recorded_by.email", { recorded_by: { ...golden.recorded_by, email: "anna@acme.org" } }],
      ["a calendar invitee's name", { calendar_invitees: [{ ...firstInvitee, name: "Anna" }] }],
      ["a calendar invitee's email", { calendar_invitees: [{ ...firstInvitee, email: "a@acme.com" }] }],
      ["the invitee list", { calendar_invitees: [firstInvitee ?? {}] }],
      ["transcript_language", { transcript_language: "en" }],
      ["an action item's description", { action_items: [{ ...firstItem, description: "Send the decks" }, secondItem ?? {}] }],
      ["an action item's completed", { action_items: [{ ...firstItem, completed: true }, secondItem ?? {}] }],
      ["an action item's timestamp", { action_items: [{ ...firstItem, recording_timestamp: "00:12:35" }, secondItem ?? {}] }],
      ["an action item's link", { action_items: [{ ...firstItem, recording_playback_url: "https://x" }, secondItem ?? {}] }],
      ["an assignee's name", { action_items: [{ ...firstItem, assignee: { name: "Bob" } }, secondItem ?? {}] }],
      ["an assignee's email", { action_items: [firstItem ?? {}, { ...secondItem, assignee: { name: null, email: "b@c.com" } }] }],
      ["action_items, [] against null", { action_items: [] }],
    ];
    for (const [field, change] of moves) expect(digestOf(aFathomListedMeeting(change)), `moves when ${field} changes`).not.toBe(GOLDEN_DIGEST);
  });

  it("tells an empty action-item list from an absent one", () => {
    expect(digestOf(aFathomListedMeeting({ action_items: [] }))).not.toBe(
      digestOf(aFathomListedMeeting({ action_items: null })),
    );
  });
});

// ── The age term ─────────────────────────────────────────────────────────────────────────────────

describe("the age term [spec §4.3]", () => {
  const CREATED = "2026-08-23T14:30:12Z";
  const createdMs = Date.parse(CREATED);
  const termAt = (ageMs: number): string => fathomAgeTerm(GOLDEN_RECORDING_ID, CREATED, createdMs + ageMs);

  it.each<[string, number, string]>([
    ["at creation", 0, "b0"],
    ["a millisecond before 20 min", 20 * MINUTE - 1, "b0"],
    ["at 20 min", 20 * MINUTE, "b1"],
    ["a millisecond before 1 h", HOUR - 1, "b1"],
    ["at 1 h", HOUR, "b2"],
    ["a millisecond before 6 h", 6 * HOUR - 1, "b2"],
    ["at 6 h", 6 * HOUR, "b3"],
    ["a millisecond before 24 h", DAY - 1, "b3"],
    ["at 24 h", DAY, "b4"],
    ["a millisecond before 7 d", 7 * DAY - 1, "b4"],
  ])("is the band %s", (_label, age, term) => {
    expect(termAt(age)).toBe(term);
  });

  it("is b0 when the pass clock is behind created_at", () => {
    expect(termAt(-HOUR)).toBe("b0");
  });

  it("becomes m + floor((pass clock + offset) / 30 d) at 7 d, the offset hashed from the recording id", () => {
    const offset = offsetOf(GOLDEN_RECORDING_ID);
    const clock = createdMs + 7 * DAY;

    expect(termAt(7 * DAY)).toBe(`m${Math.floor((clock + offset) / THIRTY_DAYS)}`);
  });

  it("moves exactly once every 30 days after that", () => {
    const offset = offsetOf(GOLDEN_RECORDING_ID);
    // The first instant past the week at which this id's term flips.
    const flip = Math.ceil((createdMs + 7 * DAY + offset) / THIRTY_DAYS) * THIRTY_DAYS - offset;
    const before = termAt(flip - createdMs - 1);

    expect(termAt(flip - createdMs)).not.toBe(before);
    expect(termAt(flip - createdMs + THIRTY_DAYS - 1)).toBe(termAt(flip - createdMs));
    expect(termAt(flip - createdMs + THIRTY_DAYS)).not.toBe(termAt(flip - createdMs));
  });

  it("⚠ staggers: two recordings' 30-day terms flip on different days", () => {
    const other = GOLDEN_RECORDING_ID + 1;
    const [offsetA, offsetB] = [offsetOf(GOLDEN_RECORDING_ID), offsetOf(other)];
    expect(Math.abs(offsetA - offsetB)).toBeGreaterThanOrEqual(DAY);

    // A year on, both are in the monthly band. At A's flip, A's term moves and B's does not.
    const flipA = Math.ceil((createdMs + 365 * DAY + offsetA) / THIRTY_DAYS) * THIRTY_DAYS - offsetA;
    const termA = (clock: number): string => fathomAgeTerm(GOLDEN_RECORDING_ID, CREATED, clock);
    const termB = (clock: number): string => fathomAgeTerm(other, CREATED, clock);

    expect(termA(flipA)).not.toBe(termA(flipA - 1));
    expect(termB(flipA)).toBe(termB(flipA - 1));
  });

  it("names the band the renderer reads, with the monthly term as m", () => {
    expect(fathomAgeBand(CREATED, createdMs + 7 * DAY - 1)).toBe("b4");
    expect(fathomAgeBand(CREATED, createdMs + 7 * DAY)).toBe("m");
    expect(fathomAgeBand(CREATED, createdMs)).toBe("b0");
  });
});

describe("the version [spec §4.3]", () => {
  it("is <digest>:<age term>", () => {
    const projection = projectFathomMeeting(aFathomListedMeeting());
    const clock = Date.parse(projection.created_at) + 2 * HOUR;

    expect(fathomVersion(GOLDEN_RECORDING_ID, projection, clock)).toBe(`${GOLDEN_DIGEST}:b2`);
  });
});

/**
 * `(first 8 bytes of sha-256(decimal recording_id), unsigned) mod 30 d, in ms`.
 */
function offsetOf(recordingId: number): number {
  const first8 = createHash("sha256").update(String(recordingId)).digest().readBigUInt64BE(0);
  return Number(first8 % BigInt(THIRTY_DAYS));
}
