import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ⚠ **`connections.path_name` is a folder and never a title**.
 *
 * The column exists because two path builders need the readable half of an account segment, and it
 * is frozen at connect for that reason: a second write moves every file the Connection ever landed,
 * on every Device. What a person reads is `account_label`, which is free to follow a rename — and
 * the split is worth nothing the moment a screen starts reading the frozen one instead.
 *
 * *"`path_name` is never rendered, on any screen"* is a sentence, and a sentence is what the next
 * person needing a name in a view will read past. So it is asserted the way
 * `credential-owner-is-not-visible.test.ts` asserts its column: **by reach**. The identifier appears
 * in a handful of named files in `apps/api/src`, in nothing at all in the wire contract, and in
 * nothing at all in `apps/web`. A `display_name: row.pathName` added to a view — which is exactly
 * where one would be added, because it is what the code said for a year — fails here.
 *
 * The allowlist is short by design and every entry on it has a job. It does **not** include the
 * services that name a Connection: `connections-view.ts`, `dashboard-connections.service.ts`,
 * `dashboard-account.service.ts` and `vault-line.ts` all read `account_label` and this test is what
 * keeps them there.
 *
 * The port's own name for the value `source-runtime.ts` was already allowed to construct. and the
 * two path builders the column exists for, `tldv/extractor.ts` and `vendored-normalizer.ts`, now read
 * it off that context. Every other file that talks about the same idea (`tldv/paths.ts`, `tldv/raw.ts`)
 * says so without the identifier, on purpose, so this list stays the true reach of the column and not
 * of the concept.
 *
 * ⚠ **Widened by the fireflies fleet** from 6 files to 7: `fireflies/extractor.ts` is a third path
 * builder that reads it off the same context.
 *
 * ⚠ **Widened by the shopify fleet** from 7 files to 8: `shopify/extractor.ts` is a fourth path builder
 * that reads it off the same context.
 * Native Airtable adds a ninth allowed reader for the same immutable account-folder contract.
 * Native IBKR adds a tenth reader to build its account-folder placement, and an eleventh file: its offline
 * statement check builds one Extractor context by hand, with a constant folder name and no Connection row.
 * Native Jira adds a twelfth reader: `jira/extractor.ts` puts the frozen folder name into `raw.connectionName`
 * for the same account-folder contract, kept byte-identical to the vendored one.
 * Native Zoom adds a thirteenth reader: `zoom/extractor.ts`, for the experimental Zoom account folder.
 * Native Outlook adds a fourteenth and a fifteenth: `outlook-mail/extractor.ts` and `outlook-calendar/extractor.ts` do the
 * The same applies to Outlook Mail, Outlook Calendar, Confluence and Teams.
 */

const API_SRC = fileURLToPath(new URL("../src", import.meta.url));
const CONTRACT_SRC = fileURLToPath(new URL("../../../packages/contract/src", import.meta.url));
const WEB_SRC = fileURLToPath(new URL("../../web/src", import.meta.url));

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) found.push(full);
  }
  return found;
}

/** Either spelling: the column, and the property drizzle maps it to. */
const MENTIONS = /path_name|pathName/;

/** Every file in `apps/api/src` allowed to know the name, and why it is allowed. */
const ALLOWED = new Set([
  // The column, and the whole argument for freezing it.
  "modules/connections/connections.table.ts",
  // The one statement that writes it — at connect, once.
  "modules/connections/connections.repository.ts",
  // The Source Runtime's single Extractor-context construction site: the one read, handing the
  // value to the two builders below and to nothing else.
  "modules/ingestion/source-runtime.ts",
  // The port: `ExtractorContext.pathName`'s own declaration.
  "modules/ingestion/source-plugin.ts",
  // The two path builders `source-runtime.ts` hands it to, and the only two Sources that read it.
  "modules/ingestion/sources/tldv/extractor.ts",
  "modules/ingestion/vendored/vendored-normalizer.ts",
  "modules/ingestion/sources/fireflies/extractor.ts",
  "modules/ingestion/sources/shopify/extractor.ts",
  "modules/ingestion/sources/airtable/extractor.ts",
  "modules/ingestion/sources/ibkr/extractor.ts",
  "modules/ingestion/sources/jira/extractor.ts",
  "modules/ingestion/sources/zoom/extractor.ts",
  "modules/ingestion/sources/outlook-mail/extractor.ts",
  "modules/ingestion/sources/outlook-calendar/extractor.ts",
  "modules/ingestion/sources/confluence/extractor.ts",
  "modules/ingestion/sources/teams/extractor.ts",
  "modules/ingestion/sources/notion/extractor.ts",
  // A one-shot command, not a role: a constant folder name for the files it writes, read from no row.
  "main.ibkr-check.ts",
]);

describe("path_name reaches the two path builders and nothing else", () => {
  it("is named only where it is written, read once, and put in a path", () => {
    const offenders = sourceFiles(API_SRC)
      .filter((file) => MENTIONS.test(readFileSync(file, "utf8")))
      .map((file) => relative(API_SRC, file).replaceAll("\\", "/"))
      .filter((file) => !ALLOWED.has(file));

    expect(offenders, "a new reader of connections.path_name — it is a folder, not a name on a screen").toEqual([]);
  });

  it("scans something", () => {
    // The guard every allowlist test needs: a regex that matched nothing would pass forever.
    const named = sourceFiles(API_SRC).filter((file) => MENTIONS.test(readFileSync(file, "utf8")));
    expect(named.length).toBe(ALLOWED.size);
  });

  it("is unknown to the wire contract and to the SPA", () => {
    for (const root of [CONTRACT_SRC, WEB_SRC]) {
      const named = sourceFiles(root)
        .filter((file) => MENTIONS.test(readFileSync(file, "utf8")))
        .map((file) => relative(root, file));
      expect(named, "path_name is server-side only — a Vault folder, not a served field").toEqual([]);
    }
  });
});
