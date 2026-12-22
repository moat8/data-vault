import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * **An Entity is never persisted**.
 *
 * `entity.ts` has always said that no `.table.ts` imports it and that this file asserts so; until the
 * Telegram store it was a sentence with no test behind it, and there were no content tables for it to
 * police. The Telegram store's tables are the first to hold what a provider sent — as sealed,
 * whitelisted documents, never as Entities — so the rule becomes a red build here: a table that
 * imported the Entity type would be a table shaped to keep what the Normalizer is handed.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function tableFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".table.ts")) found.push(full);
    }
  };
  walk(SRC);
  return found.sort();
}

describe("no table imports the Entity type", () => {
  it("finds the tables it is asserting over, the Telegram store's among them", () => {
    const tables = tableFiles().map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(tables).toEqual(expect.arrayContaining(["modules/connections/telegram-store.table.ts"]));
  });

  it("imports ingestion/entity from no *.table.ts", () => {
    const offenders = tableFiles()
      .filter((file) => /from "[^"]*\/entity\.js"/.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(offenders).toEqual([]);
  });
});
