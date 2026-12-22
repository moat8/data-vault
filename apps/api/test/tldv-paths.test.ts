import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { MAX_SEGMENT_BYTES, leafCarriesStableId } from "../src/modules/export/path-rules.js";
import { normalizeTldvEntity } from "../src/modules/ingestion/sources/tldv/normalizer.js";
import {
  TLDV_UNTITLED_MEETING,
  TldvMeetingUnaddressable,
  parseTldvSourceObjectId,
  tldvMeetingTitle,
  tldvSourceObjectId,
  tldvVaultPath,
} from "../src/modules/ingestion/sources/tldv/paths.js";
import { projectTldvMeeting } from "../src/modules/ingestion/sources/tldv/projection.js";
import { TLDV_MEETING_KIND, type TldvMeetingRaw } from "../src/modules/ingestion/sources/tldv/raw.js";
import { tldvDigest } from "../src/modules/ingestion/sources/tldv/version.js";
import {
  GOLDEN_MEETING_ID,
  aTldvFetchedMeeting,
  aTldvListedMeeting,
  aTldvMeeting,
  aTldvMeetingFetchedAs,
  tldvEntityOf,
} from "./support/tldv-meeting.js";

/**
 * Every expected path below is what `Exporter.export` **actually returned**, not what `tldvVaultPath`
 * proposed — `gmail-paths.test.ts`'s discipline. The leaf must carry the whole object id, and the
 * only way to know it does is to construct against the thing that would reject it.
 */

const exporter = new Exporter();

function exported(meeting: TldvMeetingRaw) {
  const files = exporter.export(tldvEntityOf(meeting), normalizeTldvEntity);
  expect(files).toHaveLength(1);
  const [file] = files;
  if (file === undefined) throw new Error("no file");
  return file;
}

const exportedPath = (meeting: TldvMeetingRaw): string => exported(meeting).object.path;
const leafOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * **Where a tl;dv meeting lands, and the id that addresses it** — seam 2, pure functions and no
 * HTTP.
 */

describe("the object id [spec §5.1]", () => {
  it("is the bare 24-hex meeting id, verbatim", () => {
    expect(tldvSourceObjectId("65a1b2c3d4e5f6a7b8c9d0e1")).toBe("65a1b2c3d4e5f6a7b8c9d0e1");
  });

  it("refuses every malformed id as unaddressable", () => {
    const cases: [string, string][] = [
      ["an empty string", ""],
      ["23 hex", "65a1b2c3d4e5f6a7b8c9d0e"],
      ["25 hex", "65a1b2c3d4e5f6a7b8c9d0e12"],
      ["upper-case hex", "65A1B2C3D4E5F6A7B8C9D0E1"],
      ["a non-hex character", "65a1b2c3d4e5f6a7b8c9d0g1"],
      ["surrounding space", " 65a1b2c3d4e5f6a7b8c9d0e1 "],
      ["a Fathom-shaped id", "123456789-20260823T143012Z"],
      ["a path", "meetings/65a1b2c3d4e5f6a7b8c9d0e1"],
    ];
    for (const [label, id] of cases) {
      expect(() => tldvSourceObjectId(id), `refuses ${label}`).toThrow(TldvMeetingUnaddressable);
      expect(parseTldvSourceObjectId(id), `parse refuses ${label}`).toBeUndefined();
    }
  });

  it("reads a stored id back, for the caller to turn an unparseable one into itemGone", () => {
    expect(parseTldvSourceObjectId("65a1b2c3d4e5f6a7b8c9d0e1")).toBe("65a1b2c3d4e5f6a7b8c9d0e1");
  });
});

// ── The path ─────────────────────────────────────────────────────────────────────────────────────

describe("where a meeting lands [spec §6.1]", () => {
  it("is tldv/<name>__<12 hex>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<id>.md", () => {
    const placement = tldvVaultPath(aTldvMeeting());

    expect(placement.segments).toEqual([
      "tldv",
      "tl;dv 1__3f9a1c2d5e7b",
      "2026",
      "01",
      "2026-01-05 Weekly sync__65a1b2c3d4e5f6a7b8c9d0e1.md",
    ]);
    expect(placement.sourceObjectId).toBe("65a1b2c3d4e5f6a7b8c9d0e1");
    expect(placement.kind).toBe(TLDV_MEETING_KIND);
  });

  it("⚠ keeps two keys apart when both are shown the same meeting", () => {
    // Two Owners' keys in one Vault list the same meetings (stage: 655 shared); without the account
    // segment both would claim one path and the read would fail on the Manifest's unique index.
    const mine = tldvVaultPath(aTldvMeeting());
    const theirs = tldvVaultPath(aTldvMeeting({ account: "9a1c3f2d5e7b0c4a8e61d9f3b25748ac0e16d8b3f9a27c5e410d6b8f2a3c1e7d" }));

    expect(theirs.segments[1]).toBe("tl;dv 1__9a1c3f2d5e7b");
    expect(theirs.segments).not.toEqual(mine.segments);
  });

  it("takes the readable half of the account segment from the Connection's name", () => {
    expect(tldvVaultPath(aTldvMeeting({ connectionName: "Работа" })).segments[1]).toBe("Работа__3f9a1c2d5e7b");
  });

  it("⚠ is dated by GET's happenedAt in UTC, so a call starting after midnight files under that day", () => {
    const placement = tldvVaultPath(aTldvMeetingFetchedAs({ happenedAt: "2026-01-01T00:00:03.120Z" }));

    expect(placement.segments.slice(2)).toEqual(["2026", "01", "2026-01-01 Weekly sync__65a1b2c3d4e5f6a7b8c9d0e1.md"]);
  });

  it("reads happenedAt's offset rather than the server's timezone", () => {
    const placement = tldvVaultPath(aTldvMeetingFetchedAs({ happenedAt: "2026-12-31T20:30:00.000-05:00" }));

    expect(placement.segments.slice(2)).toEqual(["2027", "01", "2027-01-01 Weekly sync__65a1b2c3d4e5f6a7b8c9d0e1.md"]);
  });

  it("carries no time of day and no meetings/ segment", () => {
    expect(tldvVaultPath(aTldvMeeting()).segments).toHaveLength(5);
    expect(tldvVaultPath(aTldvMeeting()).segments).not.toContain("meetings");
  });

  it("hands the Exporter a raw title and lets it sanitise", () => {
    expect(tldvVaultPath(aTldvMeetingFetchedAs({ name: "Q3: ../../plan\tand/or" })).segments.at(-1)).toBe(
      "2026-01-05 Q3: ../../plan\tand/or__65a1b2c3d4e5f6a7b8c9d0e1.md",
    );
  });
});

// ── The title in the leaf ────────────────────────────────────────────────────────────────────────

describe("the title [spec §6.1]", () => {
  it("names a meeting, or falls back when the name is empty, blank or missing", () => {
    const cases: [string, string | null, string][] = [
      ["a name", "Weekly sync", "Weekly sync"],
      ["an empty name", "", TLDV_UNTITLED_MEETING],
      ["a blank name", "   ", "Untitled meeting"],
      ["no name", null, "Untitled meeting"],
    ];
    for (const [label, name, title] of cases) expect(tldvMeetingTitle({ name }), label).toBe(title);
  });

  it("uses the fallback in the leaf", () => {
    expect(tldvVaultPath(aTldvMeetingFetchedAs({ name: " " })).segments.at(-1)).toBe(
      "2026-01-05 Untitled meeting__65a1b2c3d4e5f6a7b8c9d0e1.md",
    );
  });
});

// ── Through the real Exporter ────────────────────────────────────────────────────────────────────

describe("what the Exporter actually writes [spec §6.1]", () => {
  it("⚠ carries the whole object id in the leaf, which the Exporter demands", () => {
    const file = exported(aTldvMeeting());

    expect(file.object.path).toBe(
      "tldv/tl;dv 1__3f9a1c2d5e7b/2026/01/2026-01-05 Weekly sync__65a1b2c3d4e5f6a7b8c9d0e1.md",
    );
    expect(file.object.sourceObjectId).toBe(GOLDEN_MEETING_ID);
    expect(leafCarriesStableId(leafOf(file.object.path), GOLDEN_MEETING_ID)).toBe(true);
    expect(file.object.kind).toBe(TLDV_MEETING_KIND);
  });

  it("keeps tl;dv's semicolon in the account segment: the sanitiser has no quarrel with it", () => {
    expect(exportedPath(aTldvMeeting()).split("/")[1]).toBe("tl;dv 1__3f9a1c2d5e7b");
  });

  it("sanitises a title without losing the id or the extension", () => {
    const path = exportedPath(aTldvMeetingFetchedAs({ name: "Q3: ../../plan\tand/or" }));

    expect(path.split("/")).toHaveLength(5);
    expect(leafOf(path)).toBe("2026-01-05 Q3_ .._.._plan_and_or__65a1b2c3d4e5f6a7b8c9d0e1.md");
  });

  it("⚠ keeps the id and the .md when a long title overflows the segment cap", () => {
    const leaf = leafOf(exportedPath(aTldvMeetingFetchedAs({ name: "Квартальное планирование ".repeat(12) })));

    expect(Buffer.byteLength(leaf, "utf8")).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    expect(leafCarriesStableId(leaf, GOLDEN_MEETING_ID)).toBe(true);
    expect(leaf.startsWith("2026-01-05 ")).toBe(true);
    expect(leaf.endsWith(`${GOLDEN_MEETING_ID}.md`)).toBe(true);
  });

  it("⚠ a renamed meeting gets a new path under the same sourceObjectId", () => {
    const before = exported(aTldvMeetingFetchedAs({ name: "Weekly sync" }));
    const after = exported(aTldvMeetingFetchedAs({ name: "Weekly sync — Q1 planning" }));

    expect(after.object.path).not.toBe(before.object.path);
    expect(after.object.path).toBe(
      "tldv/tl;dv 1__3f9a1c2d5e7b/2026/01/2026-01-05 Weekly sync — Q1 planning__65a1b2c3d4e5f6a7b8c9d0e1.md",
    );
    expect(after.object.sourceObjectId).toBe(before.object.sourceObjectId);
    expect(after.object.kind).toBe(before.object.kind);
  });

  it("⚠⚠ the two stores disagreeing by seconds move neither the digest nor the path [spec §6.2]", () => {
    // Live, 3 of 12 sampled meetings: the listing (a search index) and `GET` (the primary store)
    // differ by −72 s to +8 s, and one differs in two invitee names. The digest reads the listing
    // only; the path and the file read `GET` only; so neither store can flip the other's answer.
    const listed = aTldvListedMeeting({
      happenedAt: "Mon Jan 05 2026 10:31:12 GMT+0000 (Coordinated Universal Time)",
      invitees: [
        { name: "Anna P.", email: "anna@acme.com" },
        { name: "", email: "bob@client.com" },
      ],
    });
    const fetchedEarlier = aTldvMeetingFetchedAs({ happenedAt: "2026-01-05T10:30:00.849Z" });
    const fetchedLater = aTldvMeetingFetchedAs({ happenedAt: "2026-01-05T10:31:12.000Z" });

    // One digest, whatever `GET` says — it is never an input to it.
    expect(tldvDigest(projectTldvMeeting(listed))).toBe(tldvDigest(projectTldvMeeting(listed)));
    expect(tldvDigest(projectTldvMeeting(aTldvListedMeeting()))).not.toBe(tldvDigest(projectTldvMeeting(listed)));

    // One path, dated by `GET`: the listing's `Date.toString()` never reaches it.
    expect(exportedPath(fetchedEarlier)).toBe(
      "tldv/tl;dv 1__3f9a1c2d5e7b/2026/01/2026-01-05 Weekly sync__65a1b2c3d4e5f6a7b8c9d0e1.md",
    );
    expect(exportedPath(fetchedLater)).toBe(exportedPath(fetchedEarlier));
  });

  it("⚠ the path date is GET's, even when the two stores fall on different UTC days", () => {
    const listedOnTheFifth = projectTldvMeeting(
      aTldvListedMeeting({ happenedAt: "Mon Jan 05 2026 23:59:58 GMT+0000 (Coordinated Universal Time)" }),
    );
    const fetchedOnTheSixth = aTldvMeetingFetchedAs({ happenedAt: "2026-01-06T00:00:04.000Z" });

    expect(listedOnTheFifth.happenedAt).toBe("2026-01-05T23:59:58Z");
    expect(exportedPath(fetchedOnTheSixth)).toBe(
      "tldv/tl;dv 1__3f9a1c2d5e7b/2026/01/2026-01-06 Weekly sync__65a1b2c3d4e5f6a7b8c9d0e1.md",
    );
  });

  it("⚠ refuses a meeting it cannot place rather than invent a path", () => {
    expect(() => tldvVaultPath(aTldvMeeting({ meetingId: "not-a-meeting" }))).toThrow(TldvMeetingUnaddressable);
    expect(() => projectTldvMeeting(aTldvFetchedMeeting({ happenedAt: "soon" }))).toThrow(TldvMeetingUnaddressable);
  });
});
