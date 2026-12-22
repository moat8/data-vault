import type { Entity } from "../entity.js";
import { createHash } from "node:crypto";
import type { Converter } from "../../../platform/converter/index.js";
import { type Step, resumable } from "../resumable.js";
import type { Extractor, ExtractorContext, ObjectRef, ObservedFileExclusion } from "../source-plugin.js";
import type { ManifestFileFacts } from "../../vault/manifest-files.repository.js";
import { excludesHtmlFile } from "../../../platform/file-content/html-file-policy.js";
import type { SourceSession } from "../source-session.js";
import {
  type VendoredRaw,
  type VendoredSourceTable,
  vendoredConnectionIdentity,
  vendoredEntity,
} from "./vendored-normalizer.js";
import { type VendoredForkLocation, vendoredEntities } from "./vendored-read.js";
import type { JsonValue } from "./worker-protocol.js";
import { DeferredFileMalformed, deferredFileOf } from "./deferred-file.js";
import { vendoredDump, vendoredSidecar } from "./vendored-entity.js";
import { contentRecipe, validateVendoredContent, vendoredContentOf } from "./vendored-content.js";
import { vendoredTuple } from "./vendored-identity.js";
import { landVendoredFile, vendoredResourceBody } from "./vendored-artifacts.js";
import { ObjectReadFailure, SourceReadAborted } from "../source-outcome.js";
import { HttpResponseError, ResponseTooLarge } from "../transport.js";
import { textAdmission } from "./vendored-text.js";

/** Trusted row declarations, attached to the extractor without adding a SourcePlugin capability. */
export interface VendoredWorkerPolicy {
  readonly runtimeSigned?: true;
  readonly deferredFiles?: true;
  readonly workerOrigin?: { readonly field: string; readonly projection: "origin" | "host" | "label" };
}
const POLICIES = new WeakMap<object, VendoredWorkerPolicy>();
export function vendoredWorkerPolicyOf(extractor: object): VendoredWorkerPolicy | undefined {
  return POLICIES.get(extractor);
}

/**
 * **The Extractor of every vendored Source: one worker, one walk, and no policy of its own**.
 *
 * `linear` and `notion` each needed the same boundary code. Nothing
 * in it is a provider's: which Source the worker runs is the table's `sourceType`, and the vendor
 * config crosses **minus the pick**  — `{}` for Linear,
 * Notion (its own fields all default; `selection` is carried separately, below), and
 * document360's `base_url` for document360, validated worker-side against the fork's own
 * `config_class` (`sources/vendored.py`'s `_VendoredRun.entities`).
 *
 * It has exactly one method because every vendored plugin declares `prepare: "wholeConnection"` —
 * the vendor offers a whole-corpus generator and no per-object fetch, so `fetchObject` is *absent*
 * rather than unimplemented, and the compiler is what says so.
 *
 * ## Why a failure throws, and what that costs and buys
 *
 * ⚠ The `alwaysFull` arm earns the deletion permit **on every read that ends on its own terms**
 * [`source-plugin.ts`, `source-runtime.ts`]. So a read that failed half way must not `return`: a
 * generator that stopped over a *prefix* of the corpus would end `complete`, coverage would answer
 * `full-connection`, and reconciliation would delete every object the walk had not reached. Throwing
 * makes the pass `truncated`, which refuses the permit — the same reason Calendar's Extractor throws
 * on an abort rather than returning short.
 *
 * The mirror of that is honest too: a vendored read has no per-object continuation, because a
 * failure inside the worker ends the worker. `resumable` is still the door — it is the only
 * constructor of the brand `enumerate` requires — and this generator simply never yields a `skip`.
 * ⚠ **That is a property of the boundary, not a `TODO`**: the vendor's Source decides for itself
 * whether one bad object stops its generator, and nothing on this side can offer it a continuation
 * it has no way to take.
 *
 * ## Where the cursor and the pick are, and are not
 *
 * Always: every vendored Source declares `alwaysFull`. The pick is `context.config.selection ?? []` — `TConfig` is
 * constrained to *may carry one*, never *must*, because `linear`'s config has no such field (its
 * plugin declares `selection: null`, so no picker ever writes one) and a required property here would
 * refuse to compile against it. `notion` declares `selection` in its `configSchema`, and
 * the row's own worker-side adapter (`sources/vendored.py`) is what turns
 * each id into the fork's `NodeSelectionData` — this file only carries the ids across the wire.
 */
export function vendoredExtractor<TConfig extends { readonly selection?: readonly string[] }>(
  table: VendoredSourceTable,
  fork: VendoredForkLocation,
  /** The plugin's own `experimental` slot: a 2 h clock and a harder-capped worker. */
  experimental = false,
  policy: VendoredWorkerPolicy = {},
  converter?: Converter,
): Extractor<TConfig, VendoredRaw> {
  const captured = Object.freeze({ ...policy, ...(policy.workerOrigin ? { workerOrigin: Object.freeze({ ...policy.workerOrigin }) } : {}) });
  const extractor: Extractor<TConfig, VendoredRaw> = {
    ...(policy.deferredFiles ? { verifyFileExclusion: (observation: ObservedFileExclusion, facts: readonly ManifestFileFacts[]) => {
      try {
        const proof = observation.proof as { dump: JsonValue; config: Readonly<Record<string, unknown>> };
        const original = vendoredDump(proof.dump);
        const file = deferredFileOf((original.moat8 as Record<string, unknown>)?.file);
        if (!file || file.content.kind === "inlineText" || observation.file.name !== file.name || observation.file.mime !== file.mime) return false;
        contentRecipe({ source: table.sourceType, entityType: vendoredSidecar(original).entityType, file, dump: original, config: proof.config });
        const parent = vendoredEntity(proof.dump, table, { connectionName: "proof", providerAccountId: "proof" });
        if (!parent || vendoredResourceBody(parent, file) || observation.file.sourceObjectId !== parent.stableId) return false;
        return observation.artifacts.every(ref => ref.sourceObjectId === parent.stableId && ref.kind === parent.kind ||
          exactSheetOf(ref, parent) && facts.some(fact => fact.kind === ref.kind && fact.sourceObjectId === ref.sourceObjectId));
      } catch { return false; }
    } } : {}),
    enumerate: (session: SourceSession, context: ExtractorContext<TConfig>) =>
      resumable(walk(session, context, table, fork, experimental, captured, converter)),
  };
  POLICIES.set(extractor, captured);
  return extractor;
}

async function* walk<TConfig extends { readonly selection?: readonly string[] }>(
  session: SourceSession,
  context: ExtractorContext<TConfig>,
  table: VendoredSourceTable,
  fork: VendoredForkLocation,
  experimental: boolean,
  policy: VendoredWorkerPolicy,
  converter: Converter | undefined,
): AsyncGenerator<Step<Entity<VendoredRaw>>, void> {
  // ⚠ **Before a worker is spawned**: both halves of the account segment are the Connection's, not
  // the provider's, and a read that cannot name them must fail rather than file a person's objects
  // under a folder no later read could move.
  const identity = vendoredConnectionIdentity(context);

  const dumps = vendoredEntities({
    session,
    fork,
    source: table.sourceType,
    config: configWithoutSelection(context.config, session.origin, policy),
    cursor: null,
    selection: context.config.selection ?? [],
    experimental,
    deferredFiles: policy.deferredFiles === true,
  });
  const seen = new Map<string, string>();

  for await (const dump of dumps) {
    session.signal.throwIfAborted();
    const original = vendoredDump(dump);
    const file = deferredFileOf((original.moat8 as Record<string, unknown>)?.file);
    if (file && !policy.deferredFiles) throw new DeferredFileMalformed();
    // `undefined` is a kind the table does not land.
    let entity: Entity<VendoredRaw> | undefined;
    try { entity = vendoredEntity(dump, table, identity); }
    catch (error) { if (table.safeText) session.markIncomplete("a provider record could not be read deterministically"); throw error; }
    if (entity === undefined) continue;
    const contentInput = file ? { source: table.sourceType, entityType: vendoredSidecar(original).entityType, file, dump: original, config: context.config as Readonly<Record<string, unknown>> } : undefined;
    if (contentInput && file!.content.kind !== "inlineText") validateVendoredContent(session, contentInput);
    if (table.safeText) {
      const key = `${entity.kind}:${entity.stableId}`;
      const fingerprint = createHash("sha256").update(JSON.stringify(entity.raw, (_key, value) => typeof value === "bigint" ? { int64: value.toString() } : value)).digest("hex");
      const previous = seen.get(key);
      if (previous !== undefined) { if (previous !== fingerprint) session.markIncomplete("duplicate provider identity carried conflicting metadata"); continue; }
      seen.set(key, fingerprint);
    }
    if (file && !vendoredResourceBody(entity, file) && excludesHtmlFile(file)) {
      const artifacts: ObjectRef[] = [{ sourceObjectId: entity.stableId, kind: entity.kind }];
      let after: string | undefined;
      if (context.storedFilePage) for (;;) {
        const page = await context.storedFilePage({ prefix: `${vendoredTuple("sheet", [entity.kind, entity.stableId])}.`, kinds: ["spreadsheet_tab"], limit: 128, ...(after ? { after } : {}) });
        for (const fact of page.files) if (exactSheetOf(fact, entity)) artifacts.push({ sourceObjectId: fact.sourceObjectId, kind: fact.kind });
        if (page.next === undefined) break;
        after = page.next;
      }
      // Each bounded observation is checked against saved facts; unknown derivatives stay retained.
      for (let start = 0; start < artifacts.length; start += 1024) await context.observeFileExclusion?.({
        file: { sourceObjectId: entity.stableId, name: file.name, ...(file.mime === undefined ? {} : { mime: file.mime }) },
        artifacts: artifacts.slice(start, start + 1024), proof: { dump, config: context.config },
      });
      continue;
    }
    if (!file) { yield { kind: "entity", entity }; continue; }
    try {
      const operation = vendoredContentOf(session);
      const entities = await landVendoredFile(entity, file, { converter, signal: session.signal, admit: () => session.admitWork(), fetch: async () => {
        if (!operation) throw new Error("the opted-in file extractor has no bound content operation");
        return operation(contentInput!);
      } });
      for (const landed of entities) { session.signal.throwIfAborted(); yield { kind: "entity", entity: await preserveRefusalPath(landed, context) }; }
    } catch (error) {
      if (session.signal.aborted) throw session.signal.reason;
      if (error instanceof HttpResponseError && [403, 404].includes(error.response.status)) { yield { kind: "skip", error: new ObjectReadFailure(error, `${entity.kind} ${entity.stableId}`) }; continue; }
      if (error instanceof ResponseTooLarge || (error instanceof SourceReadAborted && error.outcome.kind === "unretrievable")) {
        const refusal = error instanceof ResponseTooLarge ? { code: "too_large" as const, detail: "the provider file exceeds 32 MiB" } : { code: error.outcome.kind === "unretrievable" ? error.outcome.code : "refused_by_source" as const, detail: "the provider content operation was refused" };
        yield { kind: "entity", entity: await preserveRefusalPath({ ...entity, raw: { ...entity.raw, artifact: { kind: "refused", refusal, ...(textAdmission(file.name, file.mime) === "csv" ? { ext: "csv" as const } : {}) } } }, context) }; continue;
      }
      throw error;
    }
  }
}

/** Saved canonical tuples prove the precise parent and sheet key without guessing an inventory. */
function exactSheetOf(ref: ObjectRef, parent: Pick<Entity<VendoredRaw>, "kind" | "stableId">): boolean {
  if (ref.kind !== "spreadsheet_tab") return false;
  const prefix = `${vendoredTuple("sheet", [parent.kind, parent.stableId])}.`;
  if (!ref.sourceObjectId.startsWith(prefix)) return false;
  const key = Buffer.from(ref.sourceObjectId.slice(prefix.length), "base64url").toString("utf8");
  try { return vendoredTuple("sheet", [parent.kind, parent.stableId, key]) === ref.sourceObjectId; }
  catch { return false; }
}

/** A content refusal is not evidence that an already delivered file moved. */
async function preserveRefusalPath(entity: Entity<VendoredRaw>, context: ExtractorContext<unknown>): Promise<Entity<VendoredRaw>> {
  const artifact = entity.raw.artifact;
  if (artifact?.kind !== "refused") return entity;
  const previous = (await context.storedFiles?.([{ sourceObjectId: entity.stableId, kind: entity.kind }]))?.[0];
  return previous ? { ...entity, raw: { ...entity.raw, artifact: { ...artifact, storedPath: previous.path } } } : entity;
}

/**
 * **The Connection's own config, minus the pick**. `selection`
 * rides the wire on its own field instead (see {@link vendoredEntities}'s `selection` parameter) — no
 * vendor `config_class` has a field for a person's pick, so it is ours to carry and never the vendor's
 * config to see. (Pydantic's own default is to ignore an extra key rather than raise on it, so this is
 * a routing decision on this side, not a refusal `_VendoredRun.entities` would otherwise hit.)
 *
 * `{}` for every plugin whose `configSchema` carries nothing but `selection` (`linear`, `notion`,
 * and every other {@link import("./experimental-source.js").ExperimentalSourceRow} but
 * document360's) — unchanged from before this ticket. document360's `base_url` is the one field that
 * survives, and it crosses exactly as `Document360Config.base_url` expects it, with no adapter.
 */
function configWithoutSelection<TConfig extends { readonly selection?: readonly string[] }>(config: TConfig, origin: string | undefined, policy: VendoredWorkerPolicy): JsonValue {
  const { selection: _selection, ...rest } = config as unknown as Record<string, unknown>;
  if (policy.workerOrigin) {
    if (!origin) throw new Error("the worker requires its sealed provider destination");
    const { field, projection } = policy.workerOrigin;
    const url = new URL(origin);
    rest[field] = projection === "origin" ? origin : projection === "host" ? url.host : url.hostname.split(".")[0];
  }
  return rest as JsonValue;
}
