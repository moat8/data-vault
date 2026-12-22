import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * **Shared runtime and connect code names no Source**. A lever added for one Source's convenience is how a demo flag reached
 * production config once; the layout draws the line. Shared is `modules/ingestion/*.ts`, all of
 * `modules/connections/` and all of `platform/`. `source-catalog.ts` is the one shared file whose job
 * *is* to list the Sources, and the `telegram-*` files in `connections/` (Telegram's pairing surface,
 * which exists only for that Source) are Source files by name, not shared code.
 */
const src = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
const REGISTRY = "modules/ingestion/source-catalog.ts";

const filesIn = (directory: string, recurse: boolean): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return recurse ? filesIn(path, true) : [];
    return entry.name.endsWith(".ts") ? [path] : [];
  });

it("no shared-runtime file imports a Source's module", () => {
  const shared = [
    ...filesIn(join(src, "modules/ingestion"), false),
    ...filesIn(join(src, "modules/connections"), true),
    ...filesIn(join(src, "platform"), true),
  ].filter((path) => relative(src, path) !== REGISTRY && !basename(path).startsWith("telegram-"));
  expect(shared.length).toBeGreaterThan(20);

  const importsSource = /(?:from|import)\s*\(?\s*["'][^"']*\bsources\/[^"']+["']/;
  const offenders = shared.filter((path) => importsSource.test(readFileSync(path, "utf8"))).map((path) => relative(src, path));
  expect(offenders).toEqual([]);
});
