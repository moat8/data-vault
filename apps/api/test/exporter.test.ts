import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EntityRejected, Exporter } from "../src/modules/export/exporter.js";
import { stableIdToken } from "../src/modules/export/path-rules.js";
import type { Normalizer, VaultFile } from "../src/modules/export/vault-file.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import {
  NotProviderDerived,
  type ProviderObjectId,
  providerObjectId,
  requireProviderObjectId,
} from "../src/modules/ingestion/provider-object-id.js";

/**
 * **The Exporter — the one place that decides how a file looks on disk**.
 *
 * Two refusals carry this ticket's acceptance criteria, and neither is a warning: an Entity whose
 * stable id is not provider-derived **fails the read**, and so does a leaf that does not carry the
 * id. A refusal throws; the Source Runtime turns it into a `failed` `EnumerationResult`, which
 * reconciliation writes nothing from — so a broken Normalizer costs one read and never half a
 * Manifest.
 */

const exporter = new Exporter();
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha256 = (text: string): string => createHash("sha256").update(bytes(text)).digest("hex");

interface Raw {
  readonly subject: string;
}

function anEntity(overrides: Partial<Entity<Raw>> = {}): Entity<Raw> {
  return {
    stableId: providerObjectId("msg-42"),
    sourceType: "fixture",
    title: "A note about the roof",
    kind: "note",
    contentAt: new Date("2026-08-04T00:00:00Z"),
    breadcrumbs: ["Inbox"],
    sourceUrl: "https://example.test/msg-42",
    body: "the roof is fine",
    raw: { subject: "A note about the roof" },
    ...overrides,
  };
}

/** A well-behaved Normalizer: fused path and content, leaf carrying the id. */
const normalizer: Normalizer<Raw> = (entity) => [
  {
    segments: ["fixture", "2026-08", `${entity.title}-${stableIdToken(entity.stableId)}.md`],
    content: bytes(entity.body ?? ""),
    kind: entity.kind,
  },
];

describe("the Exporter's happy path", () => {
  it("keeps the path bounded when a full 2048-byte routing identity is exported", () => {
    const identity = providerObjectId("x".repeat(2048));
    const [file] = exporter.export(anEntity({ stableId: identity }), normalizer);
    expect(file?.object.sourceObjectId).toBe(identity);
    expect(Buffer.byteLength(stableIdToken(identity), "utf8")).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(file!.object.path.split("/").at(-1)!, "utf8")).toBeLessThanOrEqual(120);
  });

  it("produces exactly the fields the Manifest stores, and the bytes beside them", () => {
    const [file] = exporter.export(anEntity(), normalizer);

    expect(file?.object).toEqual({
      sourceType: "fixture",
      sourceObjectId: "msg-42",
      kind: "note",
      path: "fixture/2026-08/A note about the roof-msg-42.md",
      contentHash: sha256("the roof is fine"),
      sizeBytes: 16,
      // ⚠ The seventh, and the only one with no column behind it yet: a `version` is
      // a *census's* answer about an object it did not fetch, and this class only ever sees an
      // Entity somebody did. `undefined` is what every enumerating read supplies.
      version: undefined,
    });
    // The title, the permalink, the breadcrumbs and the raw pocket do not survive the call —
    // which is why `manifest_files` has no column for any of them.
    expect(Object.keys(file?.object ?? {})).toHaveLength(7);
    expect(file?.content).toEqual(bytes("the roof is fine"));
  });

  it("sanitises every segment, so a Normalizer cannot land a path the filesystem refuses", () => {
    const dangerous: Normalizer<Raw> = (entity) => [
      {
        segments: ["../etc", "CON", `re: <urgent>-${stableIdToken(entity.stableId)}.md`],
        content: bytes("x"),
        kind: "note",
      },
    ];

    const [file] = exporter.export(anEntity(), dangerous);

    expect(file?.object.path).toBe(".._etc/_CON/re_ _urgent_-msg-42.md");
  });

  it("lets one Entity land as several files, each with its own kind", () => {
    // A Postgres table is `rows.csv` **and** `schema.md` — the case a split path/content port
    // breaks on, and the reason the Normalizer is fused.
    const twoFiles: Normalizer<Raw> = (entity) => [
      { segments: ["t", `rows-${stableIdToken(entity.stableId)}.csv`], content: bytes("a,b"), kind: "rows" },
      { segments: ["t", `schema-${stableIdToken(entity.stableId)}.md`], content: bytes("# t"), kind: "schema" },
    ];

    const files = exporter.export(anEntity(), twoFiles);

    expect(files.map((file) => file.object.kind)).toEqual(["rows", "schema"]);
    expect(files.map((file) => file.object.path)).toEqual(["t/rows-msg-42.csv", "t/schema-msg-42.md"]);
  });
});

describe("a leaf whose title crowds the stable id", () => {
  // **The latent defect, for every Source and not only Drive**. `sanitiseSegment`
  // cut a long leaf from the end, so a title-first leaf lost the id and the Exporter then refused
  // the Entity — for having a readable name. Gmail escapes it only because it happens to put the id
  // first; the built Fixture Source is title-first and is one long filename away from it.
  const fileId = providerObjectId("1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms");
  const leafOf = (file: { object: { path: string } } | undefined): string =>
    file?.object.path.split("/").at(-1) ?? "";

  const titleFirst: Normalizer<Raw> = (entity) => [
    {
      segments: ["google_drive", "My Drive", `${entity.title}__${stableIdToken(entity.stableId)}.md`],
      content: bytes("x"),
      kind: "document",
    },
  ];

  it("exports it, keeping the id and the extension and losing the title", () => {
    const entity = anEntity({ stableId: fileId, title: "Квартальный план".repeat(20) });

    const [file] = exporter.export(entity, titleFirst);
    const leaf = leafOf(file);

    expect(leaf).toContain(fileId);
    expect(leaf.endsWith(".md")).toBe(true);
    expect(Buffer.byteLength(leaf, "utf8")).toBeLessThanOrEqual(120);
    // The directories are untouched by any of this: they carry no id and lose nothing to a blind cut.
    expect(file?.object.path.startsWith("google_drive/My Drive/")).toBe(true);
  });

  it("keeps a spreadsheet tab's `<fileId>~<sheetId>` one string, in the row and in the path", () => {
    // Each tab is its own object, and `~` is the separator that survives the
    // sanitiser — so `manifest_files.source_object_id` and the token in the path are not two forms
    // of one value that somebody has to know how to convert between.
    const tabId = providerObjectId(`${fileId}~1846273950`);
    const entity = anEntity({ stableId: tabId, title: "Бюджет третьего квартала".repeat(10) });
    const tab: Normalizer<Raw> = (one) => [
      {
        segments: ["google_drive", "My Drive", "Budget 2026", `${one.title}__${stableIdToken(one.stableId)}.csv`],
        content: bytes("a,b"),
        kind: "spreadsheet_tab",
      },
    ];

    const [file] = exporter.export(entity, tab);

    expect(file?.object.sourceObjectId).toBe(tabId);
    expect(leafOf(file)).toContain(tabId);
    expect(leafOf(file).endsWith(".csv")).toBe(true);
  });

  it("still refuses a long leaf that never carried the id at all", () => {
    const idless: Normalizer<Raw> = (entity) => [
      { segments: ["google_drive", `${entity.title}.md`], content: bytes("x"), kind: "document" },
    ];
    const entity = anEntity({ stableId: fileId, title: "Квартальный план".repeat(20) });

    expect(() => exporter.export(entity, idless)).toThrow(/does not carry the stable object id/);
  });
});

describe("the Exporter's refusals", () => {
  it("rejects an Entity whose stable id is not provider-derived", () => {
    // **The named defect**: the prototype's `stableObjectId` fell back to
    // `crypto.randomUUID()`, and in that branch the Manifest's identity index can never match — so
    // identity degrades to path-keyed and a changed title becomes delete-plus-create on somebody's
    // disk. There is no random fallback here, and a cast that manufactures one is caught at the
    // runtime boundary rather than passing because it happens to be a string.
    const blank = anEntity({ stableId: "   " as unknown as ProviderObjectId });

    expect(() => exporter.export(blank, normalizer)).toThrow(NotProviderDerived);
    expect(() => exporter.export(blank, normalizer)).toThrow(/empty or blank/);
  });

  it("rejects an id that is absent altogether, however it got there", () => {
    for (const forged of [undefined, null, 42, {}]) {
      const entity = anEntity({ stableId: forged as unknown as ProviderObjectId });

      expect(() => exporter.export(entity, normalizer)).toThrow(NotProviderDerived);
    }
  });

  it("cannot be handed a generated id without a deliberate cast — which is the point", () => {
    // `providerObjectId` is the only expression that produces the type, so writing the prototype's
    // fallback means writing `as ProviderObjectId` into a diff. This test documents the line the
    // types draw and where it ends, exactly as `vault-scope.test.ts` does for a forged scope: a
    // uuid *shaped* like a provider id still passes the runtime check, because at runtime a
    // provider id and a random uuid are both strings.
    const forged = anEntity({ stableId: randomUUID() as ProviderObjectId });

    expect(() => exporter.export(forged, normalizer)).not.toThrow();
  });

  it("rejects a leaf that does not carry the stable object id", () => {
    // What makes a collision unconstructable rather than handled. The Exporter validates rather
    // than appends: a Normalizer that ignored the rule fails the read instead of quietly getting a
    // path it did not design.
    const idless: Normalizer<Raw> = (entity) => [
      { segments: ["fixture", `${entity.title}.md`], content: bytes("x"), kind: "note" },
    ];

    expect(() => exporter.export(anEntity(), idless)).toThrow(EntityRejected);
    expect(() => exporter.export(anEntity(), idless)).toThrow(/does not carry the stable object id/);
  });

  it("checks the leaf and not a parent directory", () => {
    const inTheFolder: Normalizer<Raw> = (entity) => [
      { segments: [stableIdToken(entity.stableId), "body.md"], content: bytes("x"), kind: "note" },
    ];

    expect(() => exporter.export(anEntity(), inTheFolder)).toThrow(/does not carry the stable object id/);
  });

  it("still finds the id in a leaf the sanitiser truncated", () => {
    // The id token is capped at 64 bytes with its own hash suffix, so a very long id survives
    // truncation as the *same* token on both sides — validate and build cannot drift.
    const longId = providerObjectId(`gmail-thread-${"я".repeat(200)}`);
    const withLongId: Normalizer<Raw> = (entity) => [
      { segments: ["fixture", `${stableIdToken(entity.stableId)}.md`], content: bytes("x"), kind: "note" },
    ];

    const [file] = exporter.export(anEntity({ stableId: longId }), withLongId);

    expect(Buffer.byteLength(file?.object.path.split("/")[1] ?? "", "utf8")).toBeLessThanOrEqual(120);
  });

  it("rejects a Normalizer that produced no files", () => {
    // An Entity that lands as nothing is an Entity the next reconciliation deletes from the
    // Manifest while it still exists at the Source — silent data loss wearing an empty array.
    expect(() => exporter.export(anEntity(), () => [])).toThrow(/produced no files/);
  });

  it("refuses two files of one Entity that share a kind", () => {
    // **One `sourceObjectId` per Entity**, so `kind` is the only part of Manifest
    // identity that varies between an Entity's files. Twelve tabs of one spreadsheet are twelve
    // rows with one identity: the upsert finds the first and updates its path, no constraint is
    // violated, and eleven files are prepared into the Buffer and never named. The database has no
    // error to give here. a moved file is exactly what that branch is for.
    const twoTabs: Normalizer<Raw> = (entity) => [
      { segments: ["s", `Q3-${stableIdToken(entity.stableId)}.csv`], content: bytes("a"), kind: "spreadsheet_tab" },
      { segments: ["s", `Q4-${stableIdToken(entity.stableId)}.csv`], content: bytes("b"), kind: "spreadsheet_tab" },
    ];

    expect(() => exporter.export(anEntity(), twoTabs)).toThrow(EntityRejected);
    expect(() => exporter.export(anEntity(), twoTabs)).toThrow(/share the kind "spreadsheet_tab"/);
  });

  it("rejects a file with no path segments", () => {
    const pathless: Normalizer<Raw> = () => [{ segments: [], content: bytes("x"), kind: "note" } as VaultFile];

    expect(() => exporter.export(anEntity(), pathless)).toThrow(/no path segments/);
  });
});

describe("providerObjectId", () => {
  it("accepts a 2048-byte routing identity at both boundaries and rejects 2049 UTF-8 bytes", () => {
    const maximum = "界".repeat(682) + "ab";
    const tooLong = maximum + "c";
    expect(Buffer.byteLength(maximum, "utf8")).toBe(2048);
    for (const validate of [providerObjectId, requireProviderObjectId]) {
      expect(validate(maximum)).toBe(maximum);
      expect(() => validate(tooLong)).toThrow(/longer than 2048 bytes/);
      expect(validate("  msg-42  ")).toBe("  msg-42  ");
      expect(() => validate(maximum + " ")).toThrow(/longer than 2048 bytes/);
      for (const malformed of ["\tmsg-42", "msg-42\n"]) expect(() => validate(malformed)).toThrow(/control characters/);
      for (const malformed of ["", " ", "msg\u000142", "msg\u007f42"]) expect(() => validate(malformed)).toThrow(NotProviderDerived);
    }
  });

  it("preserves provider whitespace, and refuses anything that is not an id", () => {
    expect(providerObjectId("  msg-42  ")).toBe("  msg-42  ");
    expect(() => providerObjectId("")).toThrow(NotProviderDerived);
    expect(() => providerObjectId("   ")).toThrow(NotProviderDerived);
    expect(() => providerObjectId("msg 42")).toThrow(/control characters/);
    expect(() => providerObjectId("x".repeat(2049))).toThrow(/longer than 2048 bytes/);
  });
});
