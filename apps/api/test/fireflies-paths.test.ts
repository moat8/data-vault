import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { MAX_ID_TOKEN_BYTES, MAX_SEGMENT_BYTES, leafCarriesStableId } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeFirefliesEntity } from "../src/modules/ingestion/sources/fireflies/normalizer.js";
import {
  FIREFLIES_CORPUS_SEGMENT,
  FIREFLIES_UNTITLED_MEETING,
  FirefliesMeetingUnaddressable,
  firefliesMeetingTitle,
  firefliesSourceObjectId,
  firefliesVaultPath,
  parseFirefliesSourceObjectId,
} from "../src/modules/ingestion/sources/fireflies/paths.js";
import type { FirefliesMeetingProjection } from "../src/modules/ingestion/sources/fireflies/projection.js";
import { FIREFLIES_MEETING_KIND, type FirefliesMeetingRaw } from "../src/modules/ingestion/sources/fireflies/raw.js";

/**
 * **Where a Fireflies meeting lands, and the id that addresses it** — seam 2, pure functions and no
 * HTTP. Every expected path through the Exporter is what
 * `Exporter.export` actually returned, not what `firefliesVaultPath` proposed.
 */

const MEETING_ID = "ASxwZxCstx";
const exporter = new Exporter();

function aMeeting(change: Partial<FirefliesMeetingRaw> = {}, listing: Partial<FirefliesMeetingProjection> = {}): FirefliesMeetingRaw {
  return {
    id: MEETING_ID,
    account: "u_0000000001",
    connectionName: "Fireflies",
    listing: {
      title: "Weekly sync",
      date: Date.parse("2026-09-23T13:30:00Z"),
      dateString: null,
      duration: 60,
      organizer_email: null,
      participants: null,
      meeting_attendees: null,
      transcript_url: null,
      meeting_link: null,
      summary_status: "processed",
      is_live: false,
      ...listing,
    },
    transcript: { state: "notReady" },
    summary: { state: "notReady" },
    band: "b0",
    ...change,
  };
}

function exportedPath(meeting: FirefliesMeetingRaw): string {
  const entity: Entity<FirefliesMeetingRaw> = {
    stableId: providerObjectId(meeting.id),
    sourceType: "fireflies",
    title: meeting.listing.title ?? "",
    kind: FIREFLIES_MEETING_KIND,
    contentAt: new Date(meeting.listing.date),
    breadcrumbs: [],
    sourceUrl: undefined,
    body: undefined,
    raw: meeting,
  };
  const files = exporter.export(entity, normalizeFirefliesEntity);
  expect(files).toHaveLength(1);
  expect(files[0]?.object.sourceObjectId).toBe(meeting.id);
  return files[0]?.object.path ?? "";
}

const leafOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

describe("the object id [spec §5.1]", () => {
  it.each([MEETING_ID, "01HZX-abc_DEF.9", "x".repeat(128)])("admits %s verbatim", (id) => {
    expect(firefliesSourceObjectId(id)).toBe(id);
    expect(parseFirefliesSourceObjectId(id)).toBe(id);
  });

  it.each<[string, unknown]>([
    ["an empty string", ""],
    ["a space", "ASxw ZxCstx"],
    ["a slash", "view/ASxwZxCstx"],
    ["a backslash", "ASxw\\ZxCstx"],
    ["a control character", "ASxw\u0000ZxCstx"],
    ["a line break", "ASxwZxCstx\n"],
    ["129 characters", "x".repeat(129)],
  ])("refuses %s", (_label, id) => {
    expect(() => firefliesSourceObjectId(id)).toThrow(FirefliesMeetingUnaddressable);
    if (typeof id === "string") expect(parseFirefliesSourceObjectId(id)).toBeUndefined();
  });

  it.each([null, undefined, 42])("refuses a non-string id: %s", (id) => {
    expect(() => firefliesSourceObjectId(id)).toThrow(FirefliesMeetingUnaddressable);
  });
});

describe("the title [spec §6.1]", () => {
  it.each([
    ["a title", "Weekly sync", "Weekly sync"],
    ["an empty title", "", FIREFLIES_UNTITLED_MEETING],
    ["a blank title", "   ", "Untitled meeting"],
    ["no title", null, "Untitled meeting"],
  ])("is %s", (_label, title, expected) => {
    expect(firefliesMeetingTitle({ title })).toBe(expected);
  });

  it("⚠ is Untitled meeting in the leaf, not an id-bearing name: the id is already there", () => {
    expect(firefliesVaultPath(aMeeting({}, { title: " " })).segments.at(-1)).toBe(
      "2026-09-23 Untitled meeting__ASxwZxCstx.md",
    );
  });
});

describe("where a meeting lands [spec §6.1]", () => {
  it("is fireflies/<name>__<user_id>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<id>.md", () => {
    const placement = firefliesVaultPath(aMeeting());

    expect(placement.segments).toEqual([
      "fireflies",
      "Fireflies__u_0000000001",
      "2026",
      "09",
      "2026-09-23 Weekly sync__ASxwZxCstx.md",
    ]);
    expect(placement.sourceObjectId).toBe(MEETING_ID);
    expect(placement.kind).toBe(FIREFLIES_MEETING_KIND);
    expect(FIREFLIES_CORPUS_SEGMENT).toBe("fireflies");
  });

  it("⚠ keeps the whole user_id in the account folder, as the experimental Source wrote it", () => {
    expect(firefliesVaultPath(aMeeting({ connectionName: "Работа", account: "01HZX0000000000000000USER" })).segments[1]).toBe(
      "Работа__01HZX0000000000000000USER",
    );
  });

  it("⚠ is dated by date in UTC, so a call just after midnight UTC files under that day", () => {
    const placement = firefliesVaultPath(aMeeting({}, { date: Date.parse("2026-12-31T23:30:00-05:00") }));

    expect(placement.segments.slice(2)).toEqual(["2027", "01", "2027-01-01 Weekly sync__ASxwZxCstx.md"]);
  });

  it("refuses a meeting without a finite date rather than invent a path", () => {
    expect(() => firefliesVaultPath(aMeeting({}, { date: Number.NaN }))).toThrow(FirefliesMeetingUnaddressable);
  });

  it("refuses a meeting whose id it cannot address", () => {
    expect(() => firefliesVaultPath(aMeeting({ id: "a/b" }))).toThrow(FirefliesMeetingUnaddressable);
  });
});

describe("what the Exporter actually writes [spec §6.1]", () => {
  it("⚠ carries the whole id in the leaf, which the Exporter demands", () => {
    const path = exportedPath(aMeeting());

    expect(path).toBe("fireflies/Fireflies__u_0000000001/2026/09/2026-09-23 Weekly sync__ASxwZxCstx.md");
    expect(leafCarriesStableId(leafOf(path), MEETING_ID)).toBe(true);
  });

  it("sanitises a title without losing the id or the extension", () => {
    const path = exportedPath(aMeeting({}, { title: "Q3: ../../plan\tand/or" }));

    expect(path.split("/")).toHaveLength(5);
    expect(leafOf(path)).toBe("2026-09-23 Q3_ .._.._plan_and_or__ASxwZxCstx.md");
  });

  it("⚠ keeps the id token and the .md when a long title and a long id overflow the caps", () => {
    const longId = "x".repeat(MAX_ID_TOKEN_BYTES + 10);
    const leaf = leafOf(exportedPath(aMeeting({ id: longId }, { title: "Квартальное планирование ".repeat(12) })));

    expect(Buffer.byteLength(leaf, "utf8")).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    expect(leafCarriesStableId(leaf, longId)).toBe(true);
    expect(leaf.startsWith("2026-09-23 ")).toBe(true);
    expect(leaf.endsWith(".md")).toBe(true);
  });

  it("⚠ a renamed meeting moves under the same sourceObjectId", () => {
    const before = exportedPath(aMeeting());
    const after = exportedPath(aMeeting({}, { title: "Weekly sync — Q4" }));

    expect(after).not.toBe(before);
    expect(after).toBe("fireflies/Fireflies__u_0000000001/2026/09/2026-09-23 Weekly sync — Q4__ASxwZxCstx.md");
  });
});
