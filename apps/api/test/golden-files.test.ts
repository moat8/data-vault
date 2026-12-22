import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stableIdToken } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import type { EnumerationDeclaration } from "../src/modules/ingestion/source-plugin.js";
import { expectGoldenFile, type GoldenSource } from "./support/golden.js";
import { A_PUSH_DELIVERY } from "./support/source-plugin.js";

/**
 * **The golden-file harness itself**.
 *
 * Every test here runs against a throwaway directory, never `test/golden/`, and passes the update
 * flag explicitly (bar the two that are about the flag's default), so the suite means the same thing
 * whether or not `UPDATE_GOLDEN=1` is set in the shell that runs it.
 */

interface Note {
  readonly text: string;
}

function aNote(text: string): Entity<Note> {
  return {
    stableId: providerObjectId("note-7"),
    sourceType: "fixture",
    title: "A note about the roof",
    kind: "note",
    contentAt: new Date("2026-08-04T00:00:00Z"),
    breadcrumbs: [],
    sourceUrl: undefined,
    body: undefined,
    raw: { text },
  };
}

/**
 * A Source as small as one can be: its Normalizer files the note under `folder`, with the title for
 * the leaf and the raw text for the bytes. `pushOnly` unless a test is about another declaration.
 */
function aNoteSource(
  folder = "2026-08",
  enumeration: EnumerationDeclaration = { kind: "pushOnly", delivery: A_PUSH_DELIVERY },
): GoldenSource<Note> {
  return {
    sourceType: "fixture",
    enumeration,
    normalizer: (entity) => [
      {
        segments: ["fixture", folder, `${entity.title}__${stableIdToken(entity.stableId)}.md`],
        content: new TextEncoder().encode(entity.raw.text),
        kind: entity.kind,
      },
    ],
  };
}

const NOTE_PATH = "fixture/2026-08/A note about the roof__note-7.md";
const ROOF_NOTE = "# A note\n\nthe roof is fine\nthe gutter is not\n";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "golden-harness-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Stands in for a committed golden pair, written by hand: the independent truth to compare with. The
 * bytes file takes the extension of the committed path's leaf, as the harness names it.
 */
function givenCommittedGolden(name: string, bytes: string, path: string): void {
  writeFileSync(join(directory, `${name}${extname(path)}`), bytes);
  writeFileSync(join(directory, `${name}.path`), `${path}\n`);
}

function failureOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("the harness passed where it should have failed");
}

describe("a golden comparison", () => {
  it("⚠⚠ fails on one changed byte, calls it a renderer change, names the cursor reset it ships with, and shows the diff", () => {
    givenCommittedGolden("roof", ROOF_NOTE, NOTE_PATH);

    const message = failureOf(() =>
      expectGoldenFile("roof", aNoteSource(), aNote(ROOF_NOTE.replace("fine", "fina")), { directory, update: false }),
    );

    expect(message).toContain("This is a renderer change.");
    expect(message).toContain("update connections set cursor = null,");
    expect(message).toContain("cursor_reset = jsonb_build_object('at', now(), 'reason', '<what changed in the renderer>')");
    expect(message).toContain("where source_type = 'fixture' and cursor is not null;");
    expect(message).toContain("-the roof is fine");
    expect(message).toContain("+the roof is fina");
  });

  it("names the character when the changed byte is one a line diff cannot show", () => {
    givenCommittedGolden("roof", ROOF_NOTE, NOTE_PATH);

    const message = failureOf(() =>
      expectGoldenFile("roof", aNoteSource(), aNote(ROOF_NOTE.replace("roof is", "roof\u00A0is")), {
        directory,
        update: false,
      }),
    );

    expect(message).toContain("line 3");
    expect(message).toContain("committed U+0020");
    expect(message).toContain("rendered U+00A0");
  });

  it("names the whole character, at its first byte, when only a later byte of it changed", () => {
    // `é` is C3 A9 and `è` is C3 A8: the first differing byte is the second of the character.
    givenCommittedGolden("roof", "café\n", NOTE_PATH);

    const message = failureOf(() =>
      expectGoldenFile("roof", aNoteSource(), aNote("cafè\n"), { directory, update: false }),
    );

    expect(message).toContain('first at byte 3 (line 1): committed U+00E9 "é", rendered U+00E8 "è"');
  });

  it("⚠ holds the path as well as the bytes: the same bytes at a new path are a renderer change too", () => {
    givenCommittedGolden("roof", ROOF_NOTE, "fixture/2026-07/A note about the roof__note-7.md");

    const message = failureOf(() =>
      expectGoldenFile("roof", aNoteSource(), aNote(ROOF_NOTE), { directory, update: false }),
    );

    expect(message).toContain("This is a renderer change.");
    expect(message).toContain('-"fixture/2026-07/A note about the roof__note-7.md"');
    expect(message).toContain(`+"${NOTE_PATH}"`);
    expect(message).not.toContain("The bytes changed");
  });

  it("holds the path the real Exporter lands, not the Normalizer's raw segments", () => {
    // `:` is illegal on Windows, and the Exporter's sanitiser — not the Normalizer — turns it into `_`.
    givenCommittedGolden("colon", ROOF_NOTE, "fixture/Q3_ roof/A note about the roof__note-7.md");

    expect(() =>
      expectGoldenFile("colon", aNoteSource("Q3: roof"), aNote(ROOF_NOTE), { directory, update: false }),
    ).not.toThrow();
  });

  it("passes when the path and every byte are what is committed", () => {
    givenCommittedGolden("roof", ROOF_NOTE, NOTE_PATH);

    expect(() =>
      expectGoldenFile("roof", aNoteSource(), aNote(ROOF_NOTE), { directory, update: false }),
    ).not.toThrow();
  });
});

/**
 * A Source whose Normalizer lands one Entity as two files of two kinds, the way a PostgreSQL relation
 * lands as its rows and a summary beside them.
 */
function aTableSource(): GoldenSource<Note> {
  return {
    sourceType: "fixture",
    enumeration: { kind: "census" },
    normalizer: (entity) => [
      {
        segments: ["fixture", `${stableIdToken(entity.stableId)}.csv`],
        content: new TextEncoder().encode(TABLE_ROWS),
        kind: "tableRows",
      },
      {
        segments: ["fixture", `${stableIdToken(entity.stableId)}.md`],
        content: new TextEncoder().encode(entity.raw.text),
        kind: "tableSummary",
      },
    ],
  };
}

const TABLE_ROWS = "id,name\r\n1,roof\r\n2,gutter\r\n";

/** The two committed cases of the table: its rows, and its summary of `ROOF_NOTE`. */
function givenCommittedTable(): void {
  givenCommittedGolden("table.tableRows", TABLE_ROWS, "fixture/note-7.csv");
  givenCommittedGolden("table.tableSummary", ROOF_NOTE, "fixture/note-7.md");
}

describe("a case of several files: each case names the kind it pins [postgres-connector spec §11.8]", () => {
  it("⚠⚠ pins each file as its own case, named by its kind, with the extension its leaf has", () => {
    givenCommittedTable();

    expect(readdirSync(directory).sort()).toEqual([
      "table.tableRows.csv",
      "table.tableRows.path",
      "table.tableSummary.md",
      "table.tableSummary.path",
    ]);
    expect(() =>
      expectGoldenFile("table", aTableSource(), aNote(ROOF_NOTE), { directory, update: false, kind: "tableRows" }),
    ).not.toThrow();
    expect(() =>
      expectGoldenFile("table", aTableSource(), aNote(ROOF_NOTE), { directory, update: false, kind: "tableSummary" }),
    ).not.toThrow();
  });

  it("⚠ holds each kind's bytes on their own: a change in the summary fails the summary's case only", () => {
    givenCommittedTable();
    const changed = aNote(ROOF_NOTE.replace("fine", "fina"));

    const message = failureOf(() =>
      expectGoldenFile("table", aTableSource(), changed, { directory, update: false, kind: "tableSummary" }),
    );

    expect(message).toContain("This is a renderer change.");
    expect(message).toContain(`The bytes changed (${join(directory, "table.tableSummary.md")})`);
    expect(message).toContain("+the roof is fina");
    expect(() =>
      expectGoldenFile("table", aTableSource(), changed, { directory, update: false, kind: "tableRows" }),
    ).not.toThrow();
  });

  it("writes each kind's case under its own name when the update flag is set", () => {
    expectGoldenFile("table", aTableSource(), aNote(ROOF_NOTE), { directory, update: true, kind: "tableRows" });
    expectGoldenFile("table", aTableSource(), aNote(ROOF_NOTE), { directory, update: true, kind: "tableSummary" });

    expect(readdirSync(directory).sort()).toEqual([
      "table.tableRows.csv",
      "table.tableRows.path",
      "table.tableSummary.md",
      "table.tableSummary.path",
    ]);
    expect(readFileSync(join(directory, "table.tableRows.csv"), "utf8")).toBe(TABLE_ROWS);
    expect(readFileSync(join(directory, "table.tableRows.path"), "utf8")).toBe("fixture/note-7.csv\n");
  });

  it("refuses a case that names no kind when the Entity lands as several files, and says to name one", () => {
    const message = failureOf(() =>
      expectGoldenFile("table", aTableSource(), aNote(ROOF_NOTE), { directory, update: true }),
    );

    expect(message).toContain('golden case "table" landed as 2 files');
    expect(message).toContain('"tableRows"');
    expect(message).toContain('"tableSummary"');
    expect(message).toContain("names the kind it pins");
    expect(readdirSync(directory)).toEqual([]);
  });

  it("refuses a case whose kind the Entity did not land, and names the kinds it did", () => {
    const message = failureOf(() =>
      expectGoldenFile("table", aTableSource(), aNote(ROOF_NOTE), { directory, update: true, kind: "tableIndex" }),
    );

    expect(message).toContain('golden case "table" pins the kind "tableIndex"');
    expect(message).toContain('"tableRows"');
    expect(message).toContain('"tableSummary"');
    expect(readdirSync(directory)).toEqual([]);
  });
});

describe("a changed extension is a renderer change, not a missing golden", () => {
  const TXT_PATH = "fixture/2026-08/A note about the roof__note-7.txt";

  it("⚠⚠ fails as a changed path, held against the bytes file the committed path names", () => {
    givenCommittedGolden("roof", ROOF_NOTE, TXT_PATH);

    const message = failureOf(() =>
      expectGoldenFile("roof", aNoteSource(), aNote(ROOF_NOTE), { directory, update: false }),
    );

    expect(message).toContain("This is a renderer change.");
    expect(message).toContain(`-${JSON.stringify(TXT_PATH)}`);
    expect(message).toContain(`+"${NOTE_PATH}"`);
    expect(message).not.toContain("has no committed");
    expect(message).not.toContain("The bytes changed");
  });

  it("rewrites the case under the new extension when the update flag is set, and leaves no old bytes file", () => {
    givenCommittedGolden("roof", ROOF_NOTE, TXT_PATH);

    expectGoldenFile("roof", aNoteSource(), aNote(ROOF_NOTE), { directory, update: true });

    expect(readdirSync(directory).sort()).toEqual(["roof.md", "roof.path"]);
    expect(readFileSync(join(directory, "roof.path"), "utf8")).toBe(`${NOTE_PATH}\n`);
  });
});

describe("the cursor reset a failure names, by the Source's enumeration [source-plugin.ts]", () => {
  const failureFor = (enumeration: EnumerationDeclaration): string => {
    givenCommittedGolden("roof", ROOF_NOTE, NOTE_PATH);
    return failureOf(() =>
      expectGoldenFile("roof", aNoteSource("2026-08", enumeration), aNote("changed\n"), { directory, update: false }),
    );
  };

  it("a census Source: the versions and the cursor, with no cursor_reset", () => {
    const message = failureFor({ kind: "census" });

    expect(message).toContain("update manifest_files set source_version = null where source_type = 'fixture';");
    expect(message).toContain("update connections set cursor = null where source_type = 'fixture';");
    expect(message).not.toContain("cursor_reset");
  });

  it("an incremental Source: the cursor, stamping cursor_reset", () => {
    const message = failureFor({ kind: "incremental" });

    expect(message).toContain("cursor_reset = jsonb_build_object(");
    expect(message).not.toContain("manifest_files");
  });

  it("an alwaysFull Source: no reset, because its next read renders every file again", () => {
    const message = failureFor({ kind: "alwaysFull" });

    expect(message).toContain("This is a renderer change.");
    expect(message).toContain("it ships with no cursor reset");
    expect(message).not.toContain("and the reset");
    expect(message).not.toContain("update ");
  });
});

describe("the update flag", () => {
  it("⚠⚠ rewrites both files when set, and the next run without it passes", () => {
    givenCommittedGolden("roof", ROOF_NOTE, "fixture/old/place__note-7.md");
    const changed = ROOF_NOTE.replace("fine", "leaking");

    expectGoldenFile("roof", aNoteSource(), aNote(changed), { directory, update: true });

    expect(readFileSync(join(directory, "roof.md"), "utf8")).toBe(changed);
    expect(readFileSync(join(directory, "roof.path"), "utf8")).toBe(`${NOTE_PATH}\n`);
    expect(() =>
      expectGoldenFile("roof", aNoteSource(), aNote(changed), { directory, update: false }),
    ).not.toThrow();
  });

  it("writes a new case's files when set", () => {
    expectGoldenFile("fresh", aNoteSource(), aNote(ROOF_NOTE), { directory, update: true });

    expect(readFileSync(join(directory, "fresh.md"), "utf8")).toBe(ROOF_NOTE);
    expect(readFileSync(join(directory, "fresh.path"), "utf8")).toBe(`${NOTE_PATH}\n`);
  });

  it("⚠⚠ never writes without it: a stale golden stays as committed", () => {
    givenCommittedGolden("roof", ROOF_NOTE, NOTE_PATH);

    failureOf(() =>
      expectGoldenFile("roof", aNoteSource(), aNote("something else\n"), { directory, update: false }),
    );

    expect(readFileSync(join(directory, "roof.md"), "utf8")).toBe(ROOF_NOTE);
    expect(readFileSync(join(directory, "roof.path"), "utf8")).toBe(`${NOTE_PATH}\n`);
  });

  it("⚠⚠ never writes without it: a missing golden fails, is named, and is not created", () => {
    const message = failureOf(() =>
      expectGoldenFile("missing", aNoteSource(), aNote(ROOF_NOTE), { directory, update: false }),
    );

    expect(message).toContain("missing.md");
    expect(message).toContain("UPDATE_GOLDEN=1");
    expect(readdirSync(directory)).toEqual([]);
  });

  describe("read from UPDATE_GOLDEN when a test does not pass it", () => {
    let saved: string | undefined;
    beforeEach(() => {
      saved = process.env.UPDATE_GOLDEN;
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.UPDATE_GOLDEN;
      else process.env.UPDATE_GOLDEN = saved;
    });

    it("writes under UPDATE_GOLDEN=1", () => {
      process.env.UPDATE_GOLDEN = "1";

      expectGoldenFile("from-env", aNoteSource(), aNote(ROOF_NOTE), { directory });

      expect(readFileSync(join(directory, "from-env.md"), "utf8")).toBe(ROOF_NOTE);
    });

    it("compares, and writes nothing, when UPDATE_GOLDEN is unset", () => {
      delete process.env.UPDATE_GOLDEN;

      failureOf(() => expectGoldenFile("from-env", aNoteSource(), aNote(ROOF_NOTE), { directory }));

      expect(readdirSync(directory)).toEqual([]);
    });
  });
});
