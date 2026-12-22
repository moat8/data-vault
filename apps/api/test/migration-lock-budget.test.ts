import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/platform/db/migrate.js";

/**
 * **The lock budget, as a test**. Every pending migration runs in one
 * transaction, so a lock on `sessions` or `vaults` — which every authenticated request reads — is
 * held until commit, not for one statement. From 0057 on a file therefore opens by bounding how long
 * it may wait for a lock (1 s) and how long the whole transaction may run (3 s), and closes by
 * resetting both, so the bound never leaks into a later migration of the same transaction.
 */
const FIRST_BUDGETED = 57;

const statements = (sql: string): string[] =>
  sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .replaceAll("--> statement-breakpoint", "")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");

describe("the migration lock budget", () => {
  it("every migration from 0057 on sets lock_timeout 1s and transaction_timeout 3s first and resets both last", () => {
    const budgeted = readdirSync(MIGRATIONS_FOLDER).filter(
      (name) => name.endsWith(".sql") && Number.parseInt(name, 10) >= FIRST_BUDGETED,
    );
    expect(budgeted.length).toBeGreaterThan(0);

    for (const name of budgeted) {
      const body = statements(readFileSync(join(MIGRATIONS_FOLDER, name), "utf8"));
      expect(body.slice(0, 2), name).toEqual(["SET LOCAL lock_timeout = '1s'", "SET LOCAL transaction_timeout = '3s'"]);
      expect(body.slice(-2), name).toEqual(["SET LOCAL lock_timeout = DEFAULT", "SET LOCAL transaction_timeout = DEFAULT"]);
    }
  });
});
