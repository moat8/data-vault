import type { Dirent, Stats } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, posix, relative as relativePathBetween, resolve, sep } from "node:path";
import { z } from "zod";
import { stableIdToken } from "../../export/path-rules.js";
import type { VaultFile } from "../../export/vault-file.js";
import type { Entity } from "../entity.js";
import { providerObjectId } from "../provider-object-id.js";
import { type Step, resumable } from "../resumable.js";
import { type SourceOutcome, SourceReadAborted } from "../source-outcome.js";
import {
  type AddressableExtractor,
  type CensusEntry,
  type CensusExtractor,
  type ObjectRef,
  defineSourcePlugin,
} from "../source-plugin.js";
import type { SourceSession } from "../source-session.js";

/**
 * **The Fixture Source** — no provider, no quota, and a directory of local files where an API would
 * be.
 *
 * It exists so that every seam L4 built has a **live consumer** rather than a test double: the
 * plugin type, the registry, the Source Runtime's mandatory path, the Exporter's path rules,
 * reconciliation's coverage gate and the Delivery Buffer are all exercised by one read that starts
 * at a Device's pulse and ends with bytes on that Device's disk.
 *
 * ## It ships in the production image, and that is the point
 *
 * Registered by `SourceCatalog` and by nothing else, behind `FIXTURE_SOURCE_ENABLED`, which
 * `platform/config` refuses to see outside development. A Source registered only under `test/`
 * would leave the registry with one code path in tests and another in production — the seam most
 * likely to rot, and the one thing this file is arranged to prevent.
 *
 * ## It **is** a Connection, and it holds a credential it never uses
 *
 * A fixture that skipped the Connection would prove a path no real Source takes, so this one is
 * reached through `connections` + `credentials` like any other: `beginConnect` → `completeConnect`
 * → an `active` row with a sealed secret attached.
 *
 * ⚠ **Written from the build**. `SourceRuntime.read` refuses an `active` Connection with nothing attached.
 * The choice was between attaching a credential the Extractor never sees and teaching the runtime a
 * credential-free read, and the second is a branch **no real Source would ever take**, in the one
 * place the whole layer exists to keep unskippable. So the Fixture carries an `apiKey` credential,
 * `apiHosts` is deliberately **empty** — a request to any host would be refused by the transport's
 * allowlist — and "no credential" is read as *the Extractor never obtains one*, which is exit
 * criterion 3 and is true here exactly as it is for a real Source.
 *
 * ## What is a "provider" here
 *
 * The filesystem. The stable object id is the file's path **relative to the configured directory**,
 * which is provider-derived in the only sense that matters: it is the store's own
 * name for the object, it survives a re-read, and renaming the file's *title* does not change it —
 * so a retitle is a move rather than a delete-plus-create, which is the branch a generated id
 * disables.
 */

/** The catalog key. Deliberately not `"fixture"`, which is `test/support`'s word for *a test row*. */
export const FIXTURE_SOURCE_TYPE = "fixture-files";

/**
 * The `alwaysFull` variant's key.
 *
 * A second `sourceType` and not a flag on the first, because `SourceRegistry` is keyed on this string
 * and a Connection's rows are stamped with it: one plugin that changed its own enumeration
 * declaration would be one Connection whose Manifest rows were written under two different reading
 * models, which is a thing nobody could reason about afterwards.
 */
export const FIXTURE_ALWAYS_FULL_SOURCE_TYPE = "fixture-files-always-full";

/** What the Manifest's `kind` column carries for every file this Source lands. */
export const FIXTURE_FILE_KIND = "note";

/**
 * The Connection's configuration. One field, and it is a **path on this machine** — the Fixture
 * ships no sample files of its own, because `tsc -b` copies no assets into `dist/` and a Source
 * whose samples exist in the source tree but not in the image is a Source that works only where it
 * was written. Whoever turns the flag on supplies the directory; the integration test writes one.
 */
export const fixtureConfigSchema = z.object({
  directory: z.string().min(1),
});

export type FixtureConfig = z.infer<typeof fixtureConfigSchema>;

/**
 * The typed raw pocket. Small, and real: the Normalizer reads `modifiedAt` to build the
 * month folder and `sizeBytes` for the header it renders, and both are compiler-checked because
 * `TRaw` flows from the Extractor into the Normalizer through `defineSourcePlugin`.
 */
export interface FixtureRaw {
  readonly relativePath: string;
  readonly modifiedAt: Date;
  readonly sizeBytes: number;
}

/**
 * Thrown when the configured directory cannot be listed, and classified **`fatal`** rather than
 * `itemGone`.
 *
 * The distinction is the most consequential line in this file. `itemGone` is a *skipping* outcome:
 * the read continues, completes, claims `full-connection` coverage, and reconciliation then deletes
 * every file that did not come back. A directory that is temporarily missing — an unmounted volume,
 * a typo in a config edit — would therefore erase the whole Connection's slice from a person's
 * disk. A failed read is a non-event; an empty successful one is an instruction.
 */
export class FixtureDirectoryUnreadable extends Error {
  constructor(directory: string, reason: string) {
    super(
      `the fixture directory ${JSON.stringify(directory)} could not be listed (${reason}) — the read fails rather ` +
        "than completing empty, because a completed empty enumeration is an instruction to delete the Connection's files",
    );
    this.name = "FixtureDirectoryUnreadable";
  }
}

/** Node's errno, as much of it as a classifier can rely on. */
function errnoOf(error: unknown): string | undefined {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * **The classifier** — the plugin slot that maps this "provider's" errors into the runtime's closed
 * vocabulary.
 *
 * Three answers, and the runtime reacts to each without knowing what a filesystem is: a file that
 * vanished between the listing and the read is `itemGone` (skip it, and let its absence reach the
 * Manifest), one we may not open is `forbidden` (skip it, and **downgrade coverage** so its absence
 * is not read as a deletion), and everything else — including an unreadable directory — is `fatal`.
 */
export function classifyFixtureError(error: unknown): SourceOutcome {
  if (error instanceof FixtureDirectoryUnreadable) return { kind: "fatal", reason: error.message };
  const code = errnoOf(error);
  if (code === "ENOENT") return { kind: "itemGone", reason: `a fixture file disappeared mid-read: ${messageOf(error)}` };
  if (code === "EACCES" || code === "EPERM") {
    return { kind: "forbidden", reason: `a fixture file could not be opened: ${messageOf(error)}` };
  }
  return { kind: "fatal", reason: messageOf(error) };
}

/** Every readable file under `directory`, as ids relative to it, in a deterministic order. */
async function listRelativePaths(directory: string): Promise<string[]> {
  let entries: Dirent<string>[];
  try {
    entries = await readdir(directory, { recursive: true, withFileTypes: true });
  } catch (error) {
    throw new FixtureDirectoryUnreadable(directory, messageOf(error));
  }

  const paths: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // `parentPath` is absolute; the id is what is left after the configured root, normalised to
    // `/` so the same file produces the same id on Windows and on Linux — an id that changed with
    // the host's separator would make every path move on a migration.
    const absolute = join(entry.parentPath, entry.name);
    const id = relativePathBetween(directory, absolute).split(sep).filter(Boolean).join(posix.sep);
    if (id.length > 0 && !id.startsWith("..")) paths.push(id);
  }
  return paths.sort();
}

/**
 * **The version a census names a file at** — this "provider's" answer to `CensusEntry.version`.
 *
 * `mtime` and `size`, and the law it has to keep is the one the port states: *a version may
 * over-report change and must never under-report it*. Held against what
 * `normalizeFixtureEntity` actually renders — the title, the relative path, the modified timestamp
 * and the body — every input the file has is either fixed for the object's life (its path, which is
 * also its id) or moves the mtime. An editor that rewrote a file to the same size **and** restored
 * its mtime would defeat it, which is the honest limit and is why this is a Fixture and not a
 * product: a real Source has a provider-supplied `etag`, `modifiedTime` or digest to name instead.
 *
 * Not a hash of the bytes: that is what the census exists **not** to compute, since computing one
 * means reading every file, which is the read a census exists to avoid.
 */
function fixtureVersion(stats: Stats): string {
  return `${stats.mtimeMs}:${stats.size}`;
}

/** One file, read and turned into the canonical `Entity`. */
async function readEntity(directory: string, relativePath: string): Promise<Entity<FixtureRaw>> {
  const absolute = join(directory, ...relativePath.split(posix.sep));
  const stats = await stat(absolute);
  const body = await readFile(absolute, "utf8");
  const segments = relativePath.split(posix.sep);
  const leaf = segments[segments.length - 1] ?? relativePath;

  return {
    // The store's own name for the object — not a hash of the bytes, which would change on every
    // edit, and not a uuid, which would address nothing [`provider-object-id.ts`].
    stableId: providerObjectId(relativePath),
    sourceType: FIXTURE_SOURCE_TYPE,
    title: leaf.replace(/\.[^.]+$/, ""),
    kind: FIXTURE_FILE_KIND,
    contentAt: stats.mtime,
    breadcrumbs: segments.slice(0, -1),
    sourceUrl: undefined,
    body,
    raw: { relativePath, modifiedAt: stats.mtime, sizeBytes: stats.size },
  };
}

/**
 * **The Normalizer** — `Entity` → the file it lands as, path and content **fused**.
 *
 * The leaf carries `stableIdToken(entity.stableId)` because the Exporter *validates* that rather
 * than appending it: a Normalizer that ignored the rule fails the read instead of quietly getting a
 * path it did not design [`exporter.ts`, `path-rules.ts`]. It is built with the same function the
 * Exporter checks with, so the two cannot drift.
 *
 * Note what does **not** leave here: `title`, `breadcrumbs` and `sourceUrl` are rendered *into* the
 * file, on the user's machine, and never into a Manifest column.
 */
export function normalizeFixtureEntity(entity: Entity<FixtureRaw>): readonly VaultFile[] {
  const at = entity.contentAt ?? entity.raw.modifiedAt;
  const year = String(at.getUTCFullYear());
  const month = String(at.getUTCMonth() + 1).padStart(2, "0");

  const header = [
    `# ${entity.title}`,
    "",
    `- source: ${entity.sourceType}`,
    `- object: ${entity.raw.relativePath}`,
    `- modified: ${at.toISOString()}`,
    ...(entity.breadcrumbs.length > 0 ? [`- folder: ${entity.breadcrumbs.join(" / ")}`] : []),
    "",
    "",
  ].join("\n");

  return [
    {
      segments: [FIXTURE_SOURCE_TYPE, year, month, `${entity.title}-${stableIdToken(entity.stableId)}.md`],
      content: new TextEncoder().encode(header + (entity.body ?? "")),
      kind: FIXTURE_FILE_KIND,
    },
  ];
}

/**
 * `prepare: 'byObject'`'s second method — one object by its id, which is what a Buffer miss escalates
 * to instead of re-listing the whole directory, and what a **census** read calls for
 * every address whose version moved. One spelling, shared by both Extractors below,
 * because it is the same act.
 */
const fetchFixtureObject = async (
  _session: SourceSession,
  context: { readonly config: FixtureConfig },
  ref: ObjectRef,
): Promise<Entity<FixtureRaw>> => readEntity(context.config.directory, ref.sourceObjectId);

/**
 * ⚠ **The census Extractor — the one the registered Fixture uses**.
 *
 * It lists every file with a cheap `stat` and fetches none of them; the runtime diffs each `version`
 * against `manifest_files.source_version` and calls `fetchObject` for what is new or changed. On this
 * "provider" the saving is a `readFile` per unchanged file, which is small — the point is not the
 * saving, it is that **the census path has a live consumer** that a test can drive end to end,
 * exactly as the Fixture exists to be a live consumer of every other seam.
 *
 * ## Three rules, written out because they are what makes a census safe
 *
 * 1. **A listing failure kills the census; it never shortens it.** `listRelativePaths` throws
 *    `FixtureDirectoryUnreadable` — classified `fatal` — *before* the generator is built, so an
 *    unreadable directory produces no census, no permit and no deletion. A census that returned the
 *    files it managed to see would be a complete-looking listing over a **prefix** of the corpus, and
 *    reconciliation would delete everything it had not reached.
 * 2. **An aborted walk throws.** `SourceSession.signal` invites a `return`, and `enumerate` above
 *    takes that invitation because `EnumerationEnding` catches it — but a census's truncation is
 *    caught by *absence*, and a census that returns short is indistinguishable from one that
 *    finished. So this one throws, and the runtime's own `signal.aborted` check is the belt beside
 *    that brace.
 * 3. **Nothing per-object is skipped.** A file that vanishes between the listing and its `stat` is
 *    simply **not in the census** — which is the truth, and is what makes its Manifest row go, since
 *    a census's absences *are* evidence. That is not a skip: a skip is an object we could not look at,
 *    and this is an object that is not there.
 *
 * ## And it never declines
 *
 * `undefined` says *the provider told me nothing has changed and I did not enumerate*, and a
 * directory offers no such signal — there is no quiescence token to compare and asking would cost the
 * same walk it would save. So this Extractor always censuses, and the decline is driven where it can
 * be driven honestly, in `test/source-runtime.test.ts` against a plugin whose census is a stub.
 */
const fixtureCensusExtractor: CensusExtractor<FixtureConfig, FixtureRaw> = {
  census: async (session: SourceSession, context) => {
    const { directory } = context.config;
    // Outside the generator on purpose: rule 1. A directory that cannot be listed must fail the read
    // rather than yield a shorter corpus, and a `throw` inside a generator body would not happen
    // until the runtime pulled the first value — by which time the shape is *a census that started*.
    const paths = await listRelativePaths(directory);

    return (async function* (): AsyncGenerator<CensusEntry, void> {
      for (const relativePath of paths) {
        // Rule 2, and it is one line rather than a `return` for the reason above it.
        if (session.signal.aborted) {
          throw new SourceReadAborted({ kind: "fatal", reason: "the read was cancelled during the census" });
        }
        let stats: Stats;
        try {
          stats = await stat(join(directory, ...relativePath.split(posix.sep)));
        } catch {
          // Rule 3. The file is gone, so it is not in the corpus, so it is not in the census — and
          // the deletion that follows is correct rather than tolerated.
          continue;
        }
        yield { sourceObjectId: relativePath, kind: FIXTURE_FILE_KIND, version: fixtureVersion(stats) };
      }
    })();
  },

  fetchObject: fetchFixtureObject,
};

/**
 * **The walking Extractor**, kept so the pre-census path stays covered rather than becoming untested
 * code  — it is `fixtureAlwaysFullSource`'s.
 *
 * Both members are function-typed properties, so their `SourceSession` parameter is checked
 * contravariantly and an author cannot widen it into something credential-bearing
 * [`source-plugin.ts`]. What this one actually uses from the session is `signal`: a read the
 * runtime cancelled stops between files rather than after the last one.
 */
const fixtureExtractor: AddressableExtractor<FixtureConfig, FixtureRaw> = {
  /**
   * ⚠ **Through `resumable`, because `Extractor.enumerate` accepts nothing else**. The walk *yields* the one per-object failure it can have — a file listed and then gone,
   * which `classifyFixtureError` answers `itemGone` — instead of throwing it, so the runtime can
   * journal the skip and ask for the next file rather than mistaking a dead generator for the end of
   * the directory. An unreadable **directory** still throws out of here and is `fatal`, which is the
   * split `test/fixture-source.test.ts` exists to hold: a completed empty read deletes the Manifest.
   */
  enumerate: (session: SourceSession, context) =>
    resumable(
      (async function* (): AsyncGenerator<Step<Entity<FixtureRaw>>, void> {
        const { directory } = context.config;
        for (const relativePath of await listRelativePaths(directory)) {
          if (session.signal.aborted) return;
          try {
            yield { kind: "entity", entity: await readEntity(directory, relativePath) };
          } catch (error) {
            yield { kind: "skip", error };
          }
        }
        // `alwaysFull` — there is no cursor to record, and recording one would make the runtime hand
        // back a value the next read is told to ignore [`source-runtime.ts`, `#initialMode`].
      })(),
    ),

  fetchObject: fetchFixtureObject,
};

/**
 * **One registration, thirteen slots, and the compiler holds the shape**.
 *
 * `enumeration: census` and `prepare: byObject` are declarations with live consumers, which is the
 * whole reason they are these two values:
 *
 * - ⚠ **`census`**. It is read by `SourceRuntime.#censusOnce`, and it is
 *   what makes this Source the live consumer of the census path: one listing pass names the whole
 *   directory with a `version`, the runtime diffs those versions against
 *   `manifest_files.source_version`, `fetchObject` is called for what is new or changed, and the
 *   census's presence is what earns the deletion permit — `#coverage` deliberately never answers
 *   `full-connection` for a census Source. Declaring it is also what makes
 *   `extractor.census` required, `prepare: "byObject"` required and `extractor.enumerate` **absent**,
 *   which is why this plugin's Extractor is a different value from `fixtureAlwaysFullSource`'s rather
 *   than the same one with a flag.
 * - `byObject` is read by `RefreshService.prepareUnit` and by the census's own body pass, and it is
 *   what makes `fetchObject` exist at all: declaring it is what the plugin type turns into a required
 *   method, so "forgot" and "decided not to" stay distinguishable in
 *   review.
 *
 * The two slots the Google map added are answered with the directory and `null`, and the `null` is a
 * decision rather than a blank: this Source has no in-Source selection, because a
 * Connection's whole directory is its selection.
 */
export const fixtureSource = defineSourcePlugin({
  sourceType: FIXTURE_SOURCE_TYPE,
  /**
   * **The thirteenth slot, answered truthfully rather than decoratively** [ruled 2026-08-06].
   *
   * This Source only exists in a development boot, and the blurb says what it does instead of
   * pretending to be a product: a directory on the machine running the server. Nobody outside
   * development can read it, and the one person who can is better served by the truth than by a
   * sentence that makes a debugging tool look like a feature.
   */
  display: {
    name: "Files on this computer",
    blurb: "A folder on the machine running Moat8, read as if it were a provider.",
  },
  // No host is reachable: `apiHostsOf` hands this empty list to the transport's allowlist, so an
  // Extractor here that reached for `session.http()` would be refused rather than served.
  authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [] },
  configSchema: fixtureConfigSchema,
  extractor: fixtureCensusExtractor,
  normalizer: normalizeFixtureEntity,
  enumeration: { kind: "census" },
  prepare: "byObject",
  errorClassifier: classifyFixtureError,
  // **Empty, and that is the honest declaration**. A budget is declared per API host;
  // this Source reaches no host — `apiHosts` above is empty — so there is no host to declare one
  // for, and `SourceRegistry` holds the two lists against each other. It used to carry the smallest
  // numbers the registry would accept as coherent, which was a measurement of nothing wearing a
  // type; an empty map says *no quota* instead of pretending to model one.
  budget: {},
  // `credentialOwner: null` — there is no provider, so there is nothing below the account to name.
  // Each directory is an account, so distinct folders can coexist without allowing duplicate paths.
  providerAccount: async (_session, _tokenFields, config) => ({
    account: resolve(fixtureConfigSchema.parse(config).directory),
    credentialOwner: null,
    accountName: null,
  }),
  selection: null,
  // The zero pair: a Source with no provider has no quota to pace, and a fixture that declined to be
  // read would make every test that pulses twice a test about a clock.
  minReadInterval: { floorMs: 0, passMultiple: 0 },
  longReads: false,
  experimental: false,
});

/**
 * ⚠ **The `alwaysFull` variant, so the pre-census path stays covered rather than becoming untested
 * code**.
 *
 * Once Drive declares a census too, **no shipped Source walks a corpus of Entities** —
 * and a runtime path with no producer is a path that rots between the day it stops being used and the
 * day somebody deletes it in a refactor without noticing what they were deleting. This value is the
 * producer: the same directory, the same Normalizer, the same classifier, read the old way.
 *
 * It is deliberately **not registered** by `SourceCatalog`. Registration decides what a *deployment*
 * offers, and offering two Fixtures would put a second development-only card on a connect screen and
 * a second row in `GET /api/dashboard/catalog` for one directory read two ways — while what needs
 * exercising is the *plugin*, which `test/fixture-source.test.ts` does by registering it into a
 * `SourceRegistry` of its own and driving its Extractor. The registry's boot checks therefore still
 * run against it, at the author's desk, which is the whole of what registration would have bought.
 *
 * Everything else is `fixtureSource`'s, on purpose: two variants that differ in exactly one
 * declaration are what makes a test of the difference a test of the difference.
 */
export const fixtureAlwaysFullSource = defineSourcePlugin({
  ...fixtureSource,
  sourceType: FIXTURE_ALWAYS_FULL_SOURCE_TYPE,
  display: {
    name: "Files on this computer (re-read in full)",
    blurb: "A folder on the machine running Moat8, walked whole on every read.",
  },
  extractor: fixtureExtractor,
  enumeration: { kind: "alwaysFull" },
  prepare: "byObject",
});
