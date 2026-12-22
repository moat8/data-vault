import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * **The product is "Moat8 Data Vault", in every string a person reads**. It is the name on the Google OAuth consent
 * screen and in the privacy policy; the short "Moat8 Vault" crept into the landing
 * and into these sources and had to be taken out of both. A new string with the short name fails here.
 */

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const ROOTS = ["apps/api/src", "apps/web/src", "apps/desktop/src", "apps/desktop/scripts", "apps/cli/src", "packages"];
const FILES = ["apps/web/index.html"];
const SKIP = new Set(["node_modules", "dist", "dist-types", "test"]);

function files(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...files(full));
    else if (/\.(ts|tsx|html|nsh|cjs|mjs)$/.test(entry.name)) found.push(full);
  }
  return found;
}

describe("the product name", () => {
  it("is never the short 'Moat8 Vault' in a source a person reads", () => {
    const all = [...ROOTS.flatMap((root) => files(join(REPO, root))), ...FILES.map((file) => join(REPO, file))];
    const offenders = all.filter((file) => /Moat8 Vault\b/.test(readFileSync(file, "utf8"))).map((file) => relative(REPO, file));
    expect(all.length).toBeGreaterThan(100);
    expect(offenders).toEqual([]);
  });
});
