import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import {
  MAX_SEGMENT_BYTES,
  leafCarriesStableId,
  sanitiseLeaf,
  sanitiseSegment,
} from "../src/modules/export/path-rules.js";
import type { Normalizer } from "../src/modules/export/vault-file.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import {
  type DriveContent,
  type DriveObject,
  type DriveResidence,
  GOOGLE_DRIVE_CORPUS_SEGMENT,
  MY_DRIVE_SEGMENT,
  SHARED_DRIVES_SEGMENT,
  SHARED_WITH_ME_SEGMENT,
  driveSourceObjectId,
  driveVaultPath,
} from "../src/modules/ingestion/sources/google-drive/paths.js";

/**
 * **The Drive path scheme, asserted through the real Exporter**.
 *
 * Every expected path below is what `Exporter.export` *actually returned*, not what
 * `driveVaultPath` proposed. That is the whole reason this module was written before the plugin. a title-first leaf truncated past its stable id, rejected at
 * runtime. and the way to know it is unconstructable from this scheme is to construct against the
 * thing that would reject it, rather than against a copy of its rules.
 *
 * So there is no double of the sanitiser here, no re-implementation of `leafCarriesStableId`, and
 * the last suite runs every shape this module can produce through the same class the Source Runtime
 * calls.
 */

const FILE_ID = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
const SECOND_FILE_ID = "1cD9zQ7pLm3XyT0aBn6RwHkVfJs2eGuI4oPq8ZdC1vXy";
const SHEET_ID = 1846273950;
/** `connections.provider_account_id` — the lowercased primary email. */
const ACCOUNT = "person@example.test";

const byteLength = (value: string): number => Buffer.byteLength(value, "utf8");

const exporter = new Exporter();

/** What the Drive plugin's Normalizer will be, minus the content half. */
const driveNormalizer: Normalizer<DriveObject> = (entity) => {
  const placement = driveVaultPath(entity.raw);
  return [{ segments: placement.segments, content: new TextEncoder().encode("body"), kind: placement.kind }];
};

/** The path the object lands at on a Device's disk — sanitised, capped, and id-checked. */
function exportedPath(object: DriveObject): string {
  const placement = driveVaultPath(object);
  const entity: Entity<DriveObject> = {
    stableId: providerObjectId(placement.sourceObjectId),
    sourceType: "google_drive",
    title: object.title,
    kind: placement.kind,
    contentAt: undefined,
    breadcrumbs: [],
    sourceUrl: undefined,
    body: undefined,
    raw: object,
  };

  const files = exporter.export(entity, driveNormalizer);
  expect(files).toHaveLength(1);
  return files[0]?.object.path ?? "";
}

const myDrive = (...folders: string[]): DriveResidence => ({ kind: "my-drive", folders });
const sharedDrive = (driveName: string, ...folders: string[]): DriveResidence => ({
  kind: "shared-drive",
  driveName,
  folders,
});
const sharedWithMe: DriveResidence = { kind: "shared-with-me" };

const object = (
  title: string,
  residence: DriveResidence,
  content: DriveContent = { kind: "document" },
  fileId: string = FILE_ID,
  account: string = ACCOUNT,
): DriveObject => ({ account, fileId, title, content, residence });

const tab = (sheetId: number, tabTitle: string): DriveContent => ({ kind: "spreadsheet_tab", sheetId, tabTitle });

describe("the tree Drive's own sidebar dictates", () => {
  it("names the three sidebar segments in fixed English, and the top segment for the corpus", () => {
    // Not display names and not localisable: a renamed or translated segment
    // moves every file in the Vault, and a move reads on a Device as delete-then-create. These four
    // literals are the decision, so an i18n pass has to delete a test to land.
    expect(GOOGLE_DRIVE_CORPUS_SEGMENT).toBe("google_drive");
    expect(MY_DRIVE_SEGMENT).toBe("My Drive");
    expect(SHARED_DRIVES_SEGMENT).toBe("Shared drives");
    expect(SHARED_WITH_ME_SEGMENT).toBe("Shared with me");
  });

  it("puts the Google account second, above all three residences, so two accounts never merge", () => {
    // The account is an identity, not a display name: the
    // Connection's `provider_account_id`, exactly as Gmail's and Calendar's second segment is.
    for (const residence of [myDrive("Work"), sharedDrive("Engineering"), sharedWithMe]) {
      const segments = driveVaultPath(object("Q3 plan", residence)).segments;
      expect(segments.slice(0, 3)).toStrictEqual([
        GOOGLE_DRIVE_CORPUS_SEGMENT,
        ACCOUNT,
        { "my-drive": MY_DRIVE_SEGMENT, "shared-drive": SHARED_DRIVES_SEGMENT, "shared-with-me": SHARED_WITH_ME_SEGMENT }[
          residence.kind
        ],
      ]);
    }
    expect(exportedPath(object("Q3 plan", myDrive(), { kind: "document" }, FILE_ID, "work@example.test"))).toBe(
      "google_drive/work@example.test/My Drive/Q3 plan__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });

  it("puts a plain Doc in My Drive under the corpus segment, title first", () => {
    expect(exportedPath(object("Q3 plan", myDrive()))).toBe(
      "google_drive/person@example.test/My Drive/Q3 plan__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });

  it("keeps the whole chain for a file nested several folders deep, and puts no id on any of it", () => {
    // Non-leaf segments carry no id, because uniqueness is already guaranteed one
    // level down. The alternative was `Work__1Ab…/Clients__1Cd…/Acme__1Ef…`, which is unreadable.
    expect(exportedPath(object("Kickoff notes", myDrive("Work", "Clients", "Acme", "2026")))).toBe(
      "google_drive/person@example.test/My Drive/Work/Clients/Acme/2026/Kickoff notes__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });

  it("gives a shared drive a segment of its own beneath the fixed constant", () => {
    expect(exportedPath(object("Design doc", sharedDrive("Engineering", "Specs")))).toBe(
      "google_drive/person@example.test/Shared drives/Engineering/Specs/Design doc__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });

  it("merges two shared drives that share a name, and still gives their files distinct paths", () => {
    // Drive permits two shared drives with one name. They collapse into one Vault
    // directory — a fidelity loss, deliberately not a correctness one, because the leaf carries the
    // id and no two objects can claim one path however their directories merge. Not surfaced to the
    // user: telling someone we merged two folders they can see is a notification about a situation
    // they created.
    const first = exportedPath(object("Roadmap", sharedDrive("Engineering"), { kind: "document" }, FILE_ID));
    const second = exportedPath(object("Roadmap", sharedDrive("Engineering"), { kind: "document" }, SECOND_FILE_ID));

    expect(first).toBe("google_drive/person@example.test/Shared drives/Engineering/Roadmap__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md");
    expect(second).toBe("google_drive/person@example.test/Shared drives/Engineering/Roadmap__1cD9zQ7pLm3XyT0aBn6RwHkVfJs2eGuI4oPq8ZdC1vXy.md");
    expect(first).not.toBe(second);
  });

  it("lands a file with no readable ancestry flat under Shared with me", () => {
    // Flat, because the ancestry is by definition not visible — inventing a
    // placeholder chain would put folder names in a path no folder we can see corresponds to. The
    // arm carries no `folders` field at all, so "flat" is a type fact rather than a rule to
    // remember.
    expect(exportedPath(object("Mutual NDA", sharedWithMe))).toBe(
      "google_drive/person@example.test/Shared with me/Mutual NDA__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });
});

describe("a spreadsheet, which is a directory that is not a Drive folder", () => {
  it("puts each tab in a directory named for the spreadsheet", () => {
    // Twelve tabs as twelve siblings would bury whatever else lives in that folder,
    // and the tab's name — the readable part — would be trapped behind the spreadsheet's.
    expect(exportedPath(object("Budget 2026", myDrive("Finance"), tab(SHEET_ID, "Q3")))).toBe(
      "google_drive/person@example.test/My Drive/Finance/Budget 2026/Q3__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms~1846273950.csv",
    );
  });

  it("lands a second tab of the same spreadsheet beside the first", () => {
    const q3 = exportedPath(object("Budget 2026", myDrive("Finance"), tab(SHEET_ID, "Q3")));
    const overview = exportedPath(object("Budget 2026", myDrive("Finance"), tab(0, "Overview")));

    expect(overview).toBe(
      "google_drive/person@example.test/My Drive/Finance/Budget 2026/Overview__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms~0.csv",
    );
    expect(q3.split("/").slice(0, -1)).toStrictEqual(overview.split("/").slice(0, -1));
  });

  it("makes each tab its own object, with the compound id and its own kind", () => {
    // Not one Entity landing as twelve `.csv`s: the Exporter stamps one
    // `sourceObjectId` per Entity and only `kind` varies, so twelve tabs would be twelve rows with
    // one Manifest identity.
    const placement = driveVaultPath(object("Budget 2026", myDrive(), tab(SHEET_ID, "Q3")));

    expect(placement.sourceObjectId).toBe(`${FILE_ID}~${SHEET_ID}`);
    expect(placement.kind).toBe("spreadsheet_tab");
    expect(driveSourceObjectId(object("Q3 plan", myDrive()))).toBe(FILE_ID);
  });

  it("puts the stored id and the path token in the path as one string", () => {
    // `~` is the only compound separator absent from `path-rules.ts`'s `ILLEGAL`
    // set, so `manifest_files.source_object_id` and the token in the path are the same string —
    // nobody has to know that one is the sanitised form of the other.
    const tabbed = object("Budget 2026", myDrive("Finance"), tab(SHEET_ID, "Q3"));

    expect(exportedPath(tabbed)).toContain(driveVaultPath(tabbed).sourceObjectId);
  });
});

describe("what the leaf is called", () => {
  it("keeps an uploaded file's own extension", () => {
    // A `.txt` renamed `.md` is a lie about its type, and the
    // settled scope is *no converter* — so nothing is converted and nothing is renamed. The
    // prototype's `baseName.replace(/\.[A-Za-z0-9]{1,8}$/, "") + ".md"` is not inherited.
    expect(exportedPath(object("meeting notes.txt", myDrive(), { kind: "uploaded_file" }))).toBe(
      "google_drive/person@example.test/My Drive/meeting notes__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.txt",
    );
    expect(exportedPath(object("archive.tar.gz", myDrive(), { kind: "uploaded_file" }))).toBe(
      "google_drive/person@example.test/My Drive/archive.tar__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.gz",
    );
  });

  it("invents no extension for an uploaded file that has none", () => {
    expect(exportedPath(object("README", myDrive(), { kind: "uploaded_file" }))).toBe(
      "google_drive/person@example.test/My Drive/README__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms",
    );
  });

  it("uses a native title whole, extension-looking suffix and all", () => {
    // A native Google file has no file extension in Drive's model, so a `.md` in its name is part of
    // the name a person chose. Stripping it would be us inventing a fact about their document.
    expect(exportedPath(object("notes.md", myDrive()))).toBe(
      "google_drive/person@example.test/My Drive/notes.md__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });

  it("hands the Exporter raw segments and lets it do the sanitising", () => {
    // [`vault-file.ts`: "Sanitised by the Exporter, never by the Normalizer"] Sanitising here would
    // run the rules twice — a second hash suffix on an already-truncated name.
    const slashed = object("Q3/Q4 plan", myDrive());

    expect(driveVaultPath(slashed).segments).toStrictEqual([
      "google_drive",
      "person@example.test",
      "My Drive",
      "Q3/Q4 plan__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    ]);
    expect(exportedPath(slashed)).toBe(
      "google_drive/person@example.test/My Drive/Q3_Q4 plan__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });

  it("does not let a `/` in a title become a directory", () => {
    // The unit is a **segment**, so a title is one segment however many separators it carries. A
    // Normalizer that wanted a folder says so with a second segment.
    expect(exportedPath(object("../../etc/passwd", myDrive())).split("/")).toHaveLength(4);
  });

  it("leaves a `~` in a title alone, exactly as in a compound id", () => {
    // `~` survives `sanitiseSegment` unchanged by design, and titles are not special-cased for it:
    // an id and a title are only ever compared as whole tokens, so a `~` in a name costs nothing.
    expect(exportedPath(object("Q3~2026 plan", myDrive()))).toBe(
      "google_drive/person@example.test/My Drive/Q3~2026 plan__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
    expect(exportedPath(object("Budget 2026", myDrive(), tab(SHEET_ID, "Q3~draft")))).toBe(
      "google_drive/person@example.test/My Drive/Budget 2026/Q3~draft__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms~1846273950.csv",
    );
  });

  it("survives a title made entirely of characters the sanitiser strips or replaces", () => {
    // The title vanishes; the id does not, so the file is still exportable and still addressable —
    // anonymous rather than lost. This is the case where "the leaf carries the id" is the only thing
    // left holding the path up.
    expect(exportedPath(object("   ", myDrive()))).toBe(
      "google_drive/person@example.test/My Drive/__1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
    expect(exportedPath(object("///", myDrive()))).toBe(
      "google_drive/person@example.test/My Drive/_____1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.md",
    );
  });
});

/**
 * Asserted unconstructable from this scheme.**.
 *
 * Title-first is what Drive bought with §0.b's change to `Exporter.#exportOne`, and it is exactly
 * the ordering that used to fail: a blind tail cut takes the id with the title, and
 * `leafCarriesStableId` then refuses an Entity whose only fault was being given a readable name.
 */
describe("a long title, and the id that must survive it", () => {
  const longTitle = "Квартальный план".repeat(20);

  it("keeps the id when the title in front of it is long enough to push it out", () => {
    const leaf = exportedPath(object(longTitle, myDrive())).split("/").at(-1) ?? "";

    expect(leaf.startsWith("Квартальный план")).toBe(true);
    expect(leaf).toContain(FILE_ID);
    expect(leaf.endsWith(".md")).toBe(true);
    expect(byteLength(leaf)).toBe(MAX_SEGMENT_BYTES);
    // The hash suffix marks where the cut fell, and keeps two titles sharing every surviving byte
    // distinct.
    expect(leaf).toMatch(new RegExp(`-[0-9a-f]{8}${FILE_ID}\\.md$`));
  });

  it("would have lost the id to the plain segment rule — which is the bug §0.b fixed", () => {
    // The negative control, from the producing side rather than the rule's side. Without id-aware
    // truncation this scheme is unshippable, and the Vault's readability was what paid for it.
    const rawLeaf = `${longTitle}__${FILE_ID}.md`;

    expect(leafCarriesStableId(sanitiseSegment(rawLeaf), FILE_ID)).toBe(false);
    expect(leafCarriesStableId(sanitiseLeaf(rawLeaf, FILE_ID), FILE_ID)).toBe(true);
  });

  it("truncates a long tab title without losing the compound id", () => {
    const tabbed = object("Бюджет".repeat(30), myDrive("Финансы"), tab(SHEET_ID, "Квартал".repeat(20)));
    const leaf = exportedPath(tabbed).split("/").at(-1) ?? "";

    expect(leaf).toContain(`${FILE_ID}~${SHEET_ID}`);
    expect(leaf.endsWith(".csv")).toBe(true);
    expect(byteLength(leaf)).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
  });

  it("keeps both the id and the extension when a long title opens with the object's own id", () => {
    // A person pastes a Drive link into the document's own name, so the title *opens with the file's
    // own id* and the leaf now contains the token twice. The one the cut must spare is the one the
    // Normalizer appended, not the one the user typed — which is why `sanitiseLeaf` searches
    // backwards [`path-rules.ts`, `lastIndexOf`]. Found here while characterising this scheme, fixed
    // there, because it is the Exporter's cut: a Normalizer that reordered its own leaf to dodge it
    // would be encoding a rule it does not own.
    const leaf = exportedPath(object(`${FILE_ID} ${longTitle}`, myDrive())).split("/").at(-1) ?? "";

    expect(leaf.startsWith(FILE_ID)).toBe(true);
    expect(leaf.endsWith(`${FILE_ID}.md`)).toBe(true);
    expect(leafCarriesStableId(leaf, FILE_ID)).toBe(true);
    expect(byteLength(leaf)).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
  });

  it("is deterministic — the same object always lands at the same path", () => {
    // A path that changed between two reads would be a move on the user's disk for no reason.
    const nested = object(longTitle, sharedDrive("Инженерия", "Спецификации"));

    expect(exportedPath(nested)).toBe(exportedPath(nested));
  });
});

/**
 * **The sweep: every shape this module can produce, against the Exporter that would refuse it.**
 *
 * The named cases above say what a path *is*; this one says what it can never be. The titles are the
 * ones that break a path scheme — empty, whitespace, dots, separators, a Windows device name, a
 * parent hop, control characters, an emoji run, a title that *is* the id — crossed with every
 * residence and every content kind, because the interesting failures live in the combinations rather
 * than in any single field.
 */
describe("what the Exporter cannot be made to reject", () => {
  const hostileTitles = [
    "Q3 plan",
    "",
    "   ",
    "...",
    "..",
    "///",
    "../../etc/passwd",
    "CON",
    "nul.txt",
    "Q3~2026",
    "Q3/Q4",
    "a:b|c?d*e",
    "bell\u0007and\u0000null",
    "trailing dot.",
    "trailing space   ",
    FILE_ID,
    `${FILE_ID}.md`,
    "Квартальный план".repeat(20),
    "🙂".repeat(60),
  ] as const;

  const residences: readonly DriveResidence[] = [
    myDrive(),
    myDrive("Work", "Q3"),
    // Folders are hostile too: they go through the plain segment rule, which carries no id and so
    // has nothing to preserve — but a folder that sanitises to nothing must still not sink the path.
    myDrive("", "   ", "a/b", "CON"),
    sharedDrive("Engineering"),
    sharedDrive("../..", "🙂".repeat(80)),
    sharedWithMe,
  ];

  /** A Drive-shaped id, 44 characters, distinct per shape. */
  const distinctId = (index: number): string => `${FILE_ID.slice(0, 38)}${String(index).padStart(6, "0")}`;

  /**
   * Every combination, and **each one a different file** — because item 5's claim is about two
   * *distinct objects*, and two titles on one id are one object with two names.
   */
  const everyShape = (): DriveObject[] =>
    hostileTitles.flatMap((title, titleIndex) =>
      residences.flatMap((residence, residenceIndex) =>
        [{ kind: "document" } as const, { kind: "uploaded_file" } as const, tab(SHEET_ID, title)].map(
          (content, contentIndex) =>
            object(title, residence, content, distinctId(titleIndex * 100 + residenceIndex * 10 + contentIndex)),
        ),
      ),
    );

  it("produces a leaf that carries the stable id, before and after the Exporter's cap", () => {
    for (const shape of everyShape()) {
      const placement = driveVaultPath(shape);
      const rawLeaf = placement.segments.at(-1) ?? "";
      const leaf = sanitiseLeaf(rawLeaf, placement.sourceObjectId);

      expect(rawLeaf, `raw leaf for ${JSON.stringify(shape.title)}`).toContain(placement.sourceObjectId);
      expect(leafCarriesStableId(leaf, placement.sourceObjectId), `sanitised leaf ${JSON.stringify(leaf)}`).toBe(true);
      expect(byteLength(leaf), `leaf bytes for ${JSON.stringify(leaf)}`).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    }
  });

  it("exports every one of them without an EntityRejected", () => {
    // The real class, the real refusals: a missing id, a leaf that does not carry it, an empty file
    // list, a repeated kind. None is reachable from this module's output.
    for (const shape of everyShape()) {
      expect(() => exportedPath(shape), `exporting ${JSON.stringify(shape.title)}`).not.toThrow();
    }
  });

  it("never lets two distinct objects claim one path", () => {
    // Together with `stableIdToken`'s injective truncation, a path collision between
    // two distinct objects is not reachable — which is what turns `(vault_id, path)` from a
    // collision handler into a bug detector.
    const shapes = everyShape();
    const paths = new Set(shapes.map((shape) => exportedPath(shape)));

    expect(paths.size).toBe(shapes.length);
  });
});
