import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/platform/db/migrate.js";

/**
 * The migration folder's own conventions, checked without a database so
 * they hold even in the `unit` project.
 */

interface Journal {
  readonly entries: readonly { readonly idx: number; readonly tag: string; readonly when: number }[];
}

const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as Journal;
const sqlFiles = readdirSync(MIGRATIONS_FOLDER).filter((name) => name.endsWith(".sql"));

describe("migrations", () => {
  it("has one reviewed .sql per journal entry, and no orphans", () => {
    const tags = journal.entries.map((entry) => entry.tag).sort();

    expect(sqlFiles.map((name) => name.replace(/\.sql$/, "")).sort()).toEqual(tags);
  });

  it("numbers entries from zero without gaps", () => {
    expect(journal.entries.map((entry) => entry.idx)).toEqual(journal.entries.map((_, index) => index));
  });

  it("keeps migration timestamps increasing so appended migrations are not skipped", () => {
    for (let index = 1; index < journal.entries.length; index++) {
      expect(journal.entries[index]!.when).toBeGreaterThan(journal.entries[index - 1]!.when);
    }
  });

  it("keeps merged snapshots linear and retains the Slack archive schema", () => {
    const metadata = join(MIGRATIONS_FOLDER, "meta");
    const slack = JSON.parse(readFileSync(join(metadata, "0040_snapshot.json"), "utf8")) as { id: string; tables: Record<string, unknown> };
    let previousId = slack.id;
    const ids = new Set<string>();
    for (const entry of journal.entries.filter(entry => entry.idx > 40)) {
      const snapshot = JSON.parse(readFileSync(join(metadata, `${String(entry.idx).padStart(4, "0")}_snapshot.json`), "utf8")) as { id: string; prevId: string; tables: Record<string, unknown> };
      for (const [table, definition] of Object.entries(slack.tables).filter(([table]) => table.startsWith("public.slack_archive_"))) {
        expect(snapshot.tables[table]).toEqual(definition);
      }
      expect(snapshot.prevId).toBe(previousId);
      expect(ids.has(snapshot.id)).toBe(false);
      ids.add(snapshot.id);
      previousId = snapshot.id;
    }
  });

  it("adds no NOT NULL column without a default", () => {
    // A column added `NOT NULL` with no `DEFAULT` fails outright against a table that has rows —
    // so this is not style, it is the difference between a deploy and an outage. Every such column
    // in this folder so far carries a default whose value is the true statement about every
    // existing row (`vaults.manifest_version` 0 = never reconciled;
    // `connections.force_full_next_read` false = nothing has narrowed a selection), which is what
    // lets each of those migrations say "nothing to backfill" and mean it. A migration that really
    // does need a backfill has to say so in its header and do it in three steps, and this test is
    // what makes that a decision rather than an oversight.
    for (const name of sqlFiles) {
      const sql = readFileSync(join(MIGRATIONS_FOLDER, name), "utf8");
      const additions = sql.match(/alter table[^;]*?add column[^;]*/gi) ?? [];

      for (const statement of additions) {
        if (!/\bnot null\b/i.test(statement)) continue;
        expect(/\bdefault\b/i.test(statement), `${name}: ${statement.trim()}`).toBe(true);
      }
    }
  });

  it("qualifies no statement with a schema name", () => {
    // `drizzle-kit generate` emits `REFERENCES "public"."accounts"`. The integration harness runs
    // every test file in its own cloned schema, so a hard-coded `public.` points that clone's
    // foreign key at another schema's table — the tests then pass against constraints that are not
    // the ones production has. A diff
    // cannot infer a rename or a backfill), but "remember to strip the schema" is the kind of
    // review rule that survives exactly as long as the person who wrote it, so it is a test.
    for (const name of sqlFiles) {
      const sql = readFileSync(join(MIGRATIONS_FOLDER, name), "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n");
      expect(sql).not.toMatch(/"(public|template)"\s*\./i);
    }
  });
});
