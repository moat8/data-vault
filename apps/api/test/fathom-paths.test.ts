import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { MAX_SEGMENT_BYTES, leafCarriesStableId } from "../src/modules/export/path-rules.js";
import { normalizeFathomEntity } from "../src/modules/ingestion/sources/fathom/normalizer.js";
import {
  FATHOM_UNTITLED_MEETING,
  FathomMeetingUnaddressable,
  fathomMeetingTitle,
  fathomSourceObjectId,
  fathomVaultPath,
  parseFathomSourceObjectId,
} from "../src/modules/ingestion/sources/fathom/paths.js";
import { FATHOM_MEETING_KIND, type FathomMeetingRaw } from "../src/modules/ingestion/sources/fathom/raw.js";
import { GOLDEN_OBJECT_ID, aFathomMeeting, aFathomMeetingListedAs, fathomEntityOf } from "./support/fathom-meeting.js";

/**
 * **Where a Fathom meeting lands, and the id that addresses it** — seam 2, pure functions and no
 * HTTP.
 *
 * Every expected path is what `Exporter.export` **actually returned**, not what `fathomVaultPath`
 * proposed — `gmail-paths.test.ts`'s discipline. The leaf must carry the whole object id, and the
 * only way to know it does is to construct against the thing that would reject it.
 */

const exporter = new Exporter();

function exported(meeting: FathomMeetingRaw) {
  const files = exporter.export(fathomEntityOf(meeting), normalizeFathomEntity);
  expect(files).toHaveLength(1);
  const [file] = files;
  if (file === undefined) throw new Error("no file");
  return file;
}

const exportedPath = (meeting: FathomMeetingRaw): string => exported(meeting).object.path;
const contentOf = (meeting: FathomMeetingRaw): string => Buffer.from(exported(meeting).content ?? []).toString("utf8");
const leafOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

// ── The path ─────────────────────────────────────────────────────────────────────────────────────

describe("where a meeting lands [spec §6.1]", () => {
  it("is fathom/<user_id>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<sourceObjectId>.md", () => {
    expect(exportedPath(aFathomMeeting())).toBe(
      "fathom/987654/2026/08/2026-08-23 Weekly sync__123456789-20260823T143012Z.md",
    );
  });

  it("⚠ carries the whole object id in the leaf, which the Exporter demands", () => {
    const file = exported(aFathomMeeting());

    expect(file.object.sourceObjectId).toBe(GOLDEN_OBJECT_ID);
    expect(leafCarriesStableId(leafOf(file.object.path), GOLDEN_OBJECT_ID)).toBe(true);
    expect(file.object.kind).toBe(FATHOM_MEETING_KIND);
  });

  it("names the corpus with a fixed lowercase constant and the account by the bare user_id", () => {
    expect(fathomVaultPath(aFathomMeeting({ account: "42" })).segments.slice(0, 2)).toEqual(["fathom", "42"]);
  });

  it("⚠ keeps two accounts apart when both are shown the same meeting", () => {
    // Two Connections for different Fathom users in one Vault can list one shared meeting; without the
    // account segment both would claim one path.
    expect(exportedPath(aFathomMeeting({ account: "987654" }))).not.toBe(
      exportedPath(aFathomMeeting({ account: "123123" })),
    );
  });

  it("⚠ a renamed meeting gets a new path under the same sourceObjectId", () => {
    const before = exported(aFathomMeetingListedAs({ title: "Weekly sync" }));
    const after = exported(aFathomMeetingListedAs({ title: "Weekly sync — Q3 planning" }));

    expect(after.object.path).not.toBe(before.object.path);
    expect(after.object.path).toBe(
      "fathom/987654/2026/08/2026-08-23 Weekly sync — Q3 planning__123456789-20260823T143012Z.md",
    );
    expect(after.object.sourceObjectId).toBe(before.object.sourceObjectId);
    expect(after.object.kind).toBe(before.object.kind);
  });

  it("⚠⚠ a 2021 recording_start_time with a 2026 created_at files under 2026, and drops start, duration and moat8_started_at", () => {
    // A recurring series stamps its first occurrence into recording_start_time — a 2026 call said
    // 2021 on stage. The path is dated by created_at, and the implausible start is not repeated.
    const meeting = aFathomMeetingListedAs({ recording_start_time: "2021-09-06T13:30:00Z" });
    const content = contentOf(meeting);

    expect(exportedPath(meeting)).toBe("fathom/987654/2026/08/2026-08-23 Weekly sync__123456789-20260823T143012Z.md");
    expect(content).toContain("- **Recorded:** ended 2026-08-23 14:30 UTC\n");
    expect(content).not.toContain("2021");
    expect(content).not.toContain("moat8_started_at");
    expect(content).not.toContain(" min");
    expect(content).toContain('moat8_ended_at: "2026-08-23T14:30:00Z"');
  });

  it("dates by created_at in UTC, so a call ending after midnight UTC files under the next day", () => {
    const path = exportedPath(
      aFathomMeetingListedAs({
        recording_start_time: "2026-08-31T23:10:00Z",
        recording_end_time: "2026-08-31T23:59:50Z",
        created_at: "2026-09-01T00:00:03+00:00",
      }),
    );

    expect(path).toBe("fathom/987654/2026/09/2026-09-01 Weekly sync__123456789-20260901T000003Z.md");
  });

  it("reads created_at's offset rather than the server's timezone", () => {
    const path = exportedPath(aFathomMeetingListedAs({ created_at: "2026-12-31T20:30:00-05:00" }));

    expect(path).toBe("fathom/987654/2027/01/2027-01-01 Weekly sync__123456789-20270101T013000Z.md");
  });
});

// ── The title in the leaf ────────────────────────────────────────────────────────────────────────

describe("the title [spec §6.1]", () => {
  it("falls back from title to meeting_title to Untitled meeting", () => {
    expect(fathomMeetingTitle({ title: "Weekly sync", meeting_title: "Acme" })).toBe("Weekly sync");
    expect(fathomMeetingTitle({ title: "", meeting_title: "Acme" })).toBe("Acme");
    expect(fathomMeetingTitle({ title: "   ", meeting_title: null })).toBe(FATHOM_UNTITLED_MEETING);
    expect(fathomMeetingTitle({ title: null, meeting_title: "" })).toBe("Untitled meeting");
  });

  it("uses the fallback in the leaf", () => {
    expect(leafOf(exportedPath(aFathomMeetingListedAs({ title: "", meeting_title: "Acme × Client weekly" })))).toBe(
      "2026-08-23 Acme × Client weekly__123456789-20260823T143012Z.md",
    );
    expect(leafOf(exportedPath(aFathomMeetingListedAs({ title: null, meeting_title: null })))).toBe(
      "2026-08-23 Untitled meeting__123456789-20260823T143012Z.md",
    );
  });

  it("hands the Exporter a raw title and lets it sanitise", () => {
    const meeting = aFathomMeetingListedAs({ title: "Q3: ../../plan\tand/or" });

    expect(fathomVaultPath(meeting).segments.at(-1)).toBe("2026-08-23 Q3: ../../plan\tand/or__123456789-20260823T143012Z.md");
    const path = exportedPath(meeting);
    expect(path.split("/")).toHaveLength(5);
    expect(leafOf(path)).toBe("2026-08-23 Q3_ .._.._plan_and_or__123456789-20260823T143012Z.md");
  });

  it("⚠ keeps the id and the .md when a long title overflows the segment cap", () => {
    const leaf = leafOf(exportedPath(aFathomMeetingListedAs({ title: "Квартальное планирование ".repeat(12) })));

    expect(Buffer.byteLength(leaf, "utf8")).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    expect(leafCarriesStableId(leaf, GOLDEN_OBJECT_ID)).toBe(true);
    expect(leaf.startsWith("2026-08-23 ")).toBe(true);
    expect(leaf.endsWith(`${GOLDEN_OBJECT_ID}.md`)).toBe(true);
  });
});

// ── The object id ────────────────────────────────────────────────────────────────────────────────

describe("the object id [spec §5.1]", () => {
  it("is <recording_id>-<created_at as yyyymmddThhmmssZ>", () => {
    expect(fathomSourceObjectId(123456789, "2026-08-23T14:30:12Z")).toBe("123456789-20260823T143012Z");
  });

  it("writes the instant in UTC, whatever offset Fathom listed it with", () => {
    expect(fathomSourceObjectId(123456789, "2026-08-23T16:30:12+02:00")).toBe("123456789-20260823T143012Z");
  });

  it("drops a fraction of a second, because the id's instant is the listed second", () => {
    expect(fathomSourceObjectId(123456789, "2026-08-23T14:30:12.999Z")).toBe("123456789-20260823T143012Z");
  });

  it("refuses a meeting it cannot address rather than invent an id", () => {
    expect(() => fathomSourceObjectId(123456789, "yesterday")).toThrow(FathomMeetingUnaddressable);
    expect(() => fathomSourceObjectId(0, "2026-08-23T14:30:12Z")).toThrow(FathomMeetingUnaddressable);
    expect(() => fathomSourceObjectId(-5, "2026-08-23T14:30:12Z")).toThrow(FathomMeetingUnaddressable);
    expect(() => fathomSourceObjectId(1.5, "2026-08-23T14:30:12Z")).toThrow(FathomMeetingUnaddressable);
  });

  it("parses back to the recording id and the listed second", () => {
    const address = parseFathomSourceObjectId("123456789-20260823T143012Z");

    expect(address?.recordingId).toBe(123456789);
    expect(address?.createdAt.toISOString()).toBe("2026-08-23T14:30:12.000Z");
  });

  it("round-trips: parse then format gives the same id", () => {
    const id = fathomSourceObjectId(987, "1999-12-31T23:59:59Z");
    const address = parseFathomSourceObjectId(id);
    if (address === undefined) throw new Error("a formatted id did not parse");

    expect(fathomSourceObjectId(address.recordingId, address.createdAt.toISOString())).toBe(id);
  });

  it.each([
    ["an empty string", ""],
    ["no timestamp", "123456789"],
    ["no recording id", "-20260823T143012Z"],
    ["a recording id with a leading zero", "0123456789-20260823T143012Z"],
    ["a zero recording id", "0-20260823T143012Z"],
    ["a recording id past the safe integers", "99999999999999999-20260823T143012Z"],
    ["a timestamp without its Z", "123456789-20260823T143012"],
    ["a timestamp with a fraction", "123456789-20260823T143012.5Z"],
    ["a thirteenth month", "123456789-20261323T143012Z"],
    ["a thirty-first of February", "123456789-20260231T143012Z"],
    ["a sixty-first second", "123456789-20260823T143061Z"],
    ["trailing bytes", "123456789-20260823T143012Z.md"],
    ["a Slack-shaped id", "CDEMOCHAN01:2026-03-04"],
  ])("reports %s as unparseable, for the caller to turn into itemGone", (_label, id) => {
    expect(parseFathomSourceObjectId(id)).toBeUndefined();
  });
});
