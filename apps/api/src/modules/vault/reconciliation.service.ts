import { isSavedHtmlPath } from "../../platform/file-content/html-file-policy.js";
import { isDeepStrictEqual } from "node:util";
import type { ConnectionRow } from "../connections/connections.table.js";
import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { DeliveryBufferService } from "./delivery-buffer.service.js";
import { BufferObjectsRepository } from "./buffer-objects.repository.js";
import type { ConnectionEnumeration, EnumeratedObject, FileMembership, ParentCompletion, FileExpectation, FileAlias } from "./enumeration.js";
import type { ReceivedProof, OccurrenceProof, ObjectRef } from "../ingestion/source-plugin.js";
import {
  ManifestFilesRepository,
  type StoredObjectRow,
  type ObjectIdentity,
  objectIdentityKey,
  sameStoredRow,
  upsertWouldWriteNothing,
  type ManifestFlatFile,
} from "./manifest-files.repository.js";
import { ManifestVersionRepository } from "./manifest-version.repository.js";
import { InstructionsUnavailable } from "./instructions.js";

/**
 * **Reconciliation** — the Manifest is reconciled, not accretive.
 *
 * A service over repositories and a transaction, deliberately **not** logic inside a handler. It was built before any
 * Source existed, against the integration suite's enumeration factory alone, on the bet that the
 * shape would survive a real read. It did: `RefreshService.#land` is the one production caller of
 * `reconcile`, it hands over whatever `SourceRuntime.read` returned, and neither the Fixture Source
 * nor Google Drive needed a line of it changed.
 *
 * ## What accretion costs, which is why this exists
 *
 * A Connection holds A, B, C; C is deleted at the Source and D appears. The prototype's export
 * upserted A, B and D and **never looked at C** (`exporter.js:870-941` — no listing, no seen-set,
 * no comparison anywhere in the file). C's content then expires from the Buffer and never returns,
 * so every sync forever: the Device requests C, misses, and escalates to a full re-crawl of the
 * mailbox for a file that no longer exists anywhere. *"Forcing a full sync every time
 * re-enumerates whole sources and is what tripped provider rate limits (the Gmail 429 storm)"*
 * (`cli/moat8.js:929-932`). The file also stays on the user's disk forever, because it is still in
 * the Manifest and therefore still "seen".
 *
 * ## The three gates are one obligation
 *
 * "successfully completed" and "never serve a partial Manifest as authoritative" are one rule with
 * two names. They are therefore written **once**, in `#refusal` below, and not split between a
 * completeness check here and a floor check somewhere near the Manifest route:
 *
 * 1. The enumeration **completed**. A read that failed half-way reconciles nothing — reconciling
 *    half an enumeration deletes half the Manifest, and a fully-managed client folder then deletes
 *    half the user's files.
 * 2. It knows what the **whole Connection** holds. A cursor cannot distinguish "not returned because
 *    unchanged" from "not returned because deleted"; an addressed single-object read is not an
 *    enumeration at all. ⚠ Since the census there are **two** ways to satisfy this and they are one
 *    expression: `full-connection` coverage — the read rendered the corpus — or a completed
 *    `census`, which named it without fetching it. What the gate asks is *is this
 *    read evidence about what exists*, and a listing is, which is why a Source that can list far
 *    more cheaply than it can render now deletes on every pulse instead of once a day.
 * 3. Its result is **authoritative** — which is what the version bump asserts, and is why the bump
 *    and the delete are the same transaction rather than two.
 *
 * ## What a failed or unfinished read may write: upserts, and nothing else
 *
 * This used to say a failed read writes *nothing*, not even the objects it did get. Since sync-by-chunk
 *  a running read lands **portions** and a failed one
 * lands its **tail**, both through `reconcilePortion`: the objects it stored, as an `incremental`
 * enumeration with no census and no position. The gates below then refuse the delete, the cursor and
 * every stamp on their own, so the rule is *a failed or unfinished read deletes nothing, advances no
 * cursor and stamps nothing; it may upsert what it stored*. An upsert-only portion can never make a
 * Device delete a file, and the version moves only when a row did. `reconcile` itself still writes
 * nothing for a `failed` enumeration: the runtime has already landed the tail.
 *
 * ## Why the cursor is written *here*, of all places
 *
 * Because this is where the transaction is. `RefreshService.#land` already fixes two thirds of the
 * order and says why. the cursor is last,
 * and inside this transaction rather than after it. Writing it in `RefreshService` would be
 * at-least-once (correct, since the upserts are idempotent) where one more statement in an already
 * open transaction is exactly-once.
 *
 * It arrives as an optional `ReadPosition` and not as a field of `ConnectionEnumeration`, because
 * an enumeration is *what a read saw* and a cursor is *where the reader is* — the test factory in
 * `test/support/enumeration.ts` produces the first and has no business producing the second.
 */

/** Which gate refused, when one did. Named, because "nothing happened" is not a useful log line. */
export type ReconciliationRefusal =
  /** Gate 1 — the read failed part-way. */
  | "read-did-not-complete"
  /** Gates 2 and 3 — an incremental or addressed read may update rows, but may never delete. */
  | "read-was-not-a-full-enumeration"
  /**
   * ⚠ **The subject went away while the read ran**  — the Connection was disconnected,
   * or disconnected and reconnected, so this read no longer belongs to the attachment episode it
   * began under. It is **not** a fourth gate in `#refusal`: those three ask *is this read evidence
   * about what exists*, are computed from the enumeration alone and answer before the transaction
   * opens; this one asks *is there still a subject*, is decided inside the transaction under the
   * row lock, and is the only refusal that can arrive after the enumeration is beyond reproach.
   */
  | "connection-is-no-longer-live";

/**
 * **Where the read that produced this enumeration got to**.
 *
 * Passed by `RefreshService` and by nothing else. The cursor is third and last,
 * inside this transaction. After it would also be correct — a crash between them re-reads the same
 * window, and the upserts are idempotent — but it is at-least-once where exactly-once costs one
 * more statement in a transaction that is already open.
 *
 * It carries no coverage of its own. Whether this read may stamp `last_full_read_at` is
 * `#refusal`'s answer, computed once and used for both the delete and the stamp; see `reconcile`.
 */
export interface ReadPosition {
  /** Trusted composition opens these guards on the transaction already holding the Connection. */
  readonly guards?: (db: DbExecutor) => ReadGuards;
  /** Sealed successful catalog acquisition, saved under the same attachment-episode lock. */
  readonly catalog?: { readonly revision: string; readonly sealed: Uint8Array };
  /** Preserve this exact synthetic object until this pass publishes its replacement. */
  readonly legacyInstructionObject?: ObjectIdentity;
  /** Validates the complete replacement against this transaction's just-landed data and catalog. */
  readonly validateReplacement?: (db: DbExecutor) => Promise<void>;
  /** What the read recorded, or `undefined` when it recorded none [`SourceReadOutcome.cursor`]. */
  readonly cursor: string | undefined;
  /** The read's own clock, so the stamp and the Vault's freshness row agree to the millisecond. */
  readonly at?: Date;
  readonly onCommit?: (db: DbExecutor, live: ConnectionRow) => Promise<void>;
}

export interface ReadGuards {
  received(proof: ReceivedProof): Promise<boolean>;
  occurrence(proof: OccurrenceProof): Promise<boolean>;
  verifyFileSnapshot(facts: readonly ManifestFlatFile[], proof: unknown, target: ObjectRef & { readonly version: string }): boolean;
  verifyOccurrenceFile(file: ObjectRef, occurrence: OccurrenceProof): boolean;
}

function matchesExpected(row: { path: string; contentHash: string | null; sourceVersion: string | null; unretrievableCode: string | null } | undefined, fact: FileExpectation | undefined): boolean {
  return fact !== undefined && row !== undefined && row.path === fact.path && row.contentHash === fact.contentHash &&
    row.sourceVersion === fact.sourceVersion && row.unretrievableCode === fact.unretrievableCode;
}

/**
 * ⚠⚠ **An addressed read's rows as they were before it read the Source**, keyed by `objectIdentityKey` — every row the object had, and none for a kind
 * it did not have yet.
 *
 * A preparation job and a pulse's refresh job for one Vault run side by side (different job ids).
 * A repair that read an object, then landed after a pass had rendered a newer version of it, would
 * write its older bytes over the newer ones — and for a Source whose pass renders only what changed
 * since a cursor the pass had already moved past, the newer content would stay off every Device
 * until the object changed again. So `reconcile` writes an addressed object only when its row is
 * still the one found here; a row written in between means a newer render landed, and it stands.
 * Source-agnostic: every `byObject` repair goes through it. The repair's bytes still reach the
 * Buffer, unreferenced, and age out on the ordinary clock.
 */
/** Captured before provider work; shared by portions and final landing. */
export interface LandingGuard {
  /** A render begun before OCR activation cannot restore obsolete rendering proofs. */
  readonly converterOcrRevision?: string | null;
  readonly config: unknown;
  readonly rows: Map<string, StoredObjectRow>;
  readonly ownership?: Map<string, readonly ObjectIdentity[]>;
  readonly owners?: Map<string, readonly ObjectIdentity[]>;
  /** Current streams require an admitted render, even when an older parent row survives. */
  readonly parentRenders?: Map<string, FileExpectation | undefined>;
  readonly landedParents?: Set<string>;
  readonly identities?: readonly ObjectIdentity[];
  readonly decodeParent?: import("../ingestion/source-plugin.js").BoundedCensusDeclaration["decodeParent"];
  readonly validate?: (db: DbExecutor, live: ConnectionRow) => Promise<void>;
}

export type RowsAsFound = ReadonlyMap<string, StoredObjectRow>;

export interface ReconciliationOutcome {
  /** True only when the Connection's slice was **replaced** — the destructive path. */
  readonly reconciled: boolean;
  /** Set when the slice was not replaced, whether or not rows were written. */
  readonly refusal: ReconciliationRefusal | undefined;
  /**
   * How many objects the read handed over — **not** how many rows moved. An object whose row was already right is upserted-as-in-offered and written
   * nowhere. `versionBumped` is the field that answers *did the Manifest change*.
   */
  readonly upserted: number;
  readonly deleted: number;
  /**
   * How many of an addressed read's objects were **not** written because their row changed after the
   * read began — a newer render landed meanwhile and stands. Always 0 for a pass. See `rowsAsFound`.
   */
  readonly superseded: number;
  /** The version **after** this call. Unchanged from before when nothing was written. */
  readonly manifestVersion: bigint;
  readonly versionBumped: boolean;
}

@Injectable()
export class ReconciliationService {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService, private readonly buffer: DeliveryBufferService) {
    this.#database = database;
  }

  /**
   * Applies one Connection's read to the Manifest, in **one transaction**.
   *
   * Everything a caller can ask for happens here or does not happen at all: the deletes, the
   * upserts and the version bump commit together, so no reader can observe a Manifest that has
   * been half-replaced, and no reader can observe a changed Manifest carrying an unchanged version.
   * The second is the one that would break a Device: it compares the version for equality only, so
   * a bump that landed in a second transaction would let a Device conclude "nothing changed" about
   * a Manifest that had.
   *
   * ⚠⚠ **`episode` is `connections.connected_at` as the read began, and it is required**. Folding it into the optional `position` would mean a caller that records no cursor
   * gets no guard, and this guard has no business being skippable: it is what makes *purge, then
   * reconcile* — Manifest rows written for a Connection with no card and no credential, removable by
   * nothing — unreachable rather than unlikely. `ConnectionsRepository.lockIfLive` is where the
   * whole of it lives; see it for why the episode and not the state is the subject of the question.
   */
  async reconcile(
    scope: VaultScope,
    enumeration: ConnectionEnumeration,
    episode: Date | null,
    position?: ReadPosition,
    rowsAsFound?: RowsAsFound,
    guard?: LandingGuard,
  ): Promise<ReconciliationOutcome> {
    return this.#reconcile(scope, enumeration, episode, position, rowsAsFound, false, guard);
  }

  /**
   * **A running read's portion, or a failed read's tail**  — `reconcile` with a slice: `incremental`, no census, no position. So it
   * upserts and bumps for changed rows or restored contents, and deletes nothing, writes no cursor and stamps nothing.
   *
   * ⚠ **An object moving onto a path another row still holds is left out**, and the final land's
   * delete-then-upsert places it. Without the delete that frees the path first, its upsert would raise
   * `23505` and fail the read over a rename the final land handles as today.
   */
  async reconcilePortion(
    scope: VaultScope,
    connectionId: string,
    objects: readonly EnumeratedObject[],
    episode: Date | null,
    memberships: readonly FileMembership[] = [],
    guard?: LandingGuard,
    silentVersions: readonly ObjectIdentity[] = [],
    completions: readonly ParentCompletion[] = [],
  ): Promise<ReconciliationOutcome> {
    if (completions.some((entry) => !entry.checkpoint || entry.settlement === null || entry.received || entry.retirements?.length) || (completions.length > 0 && guard === undefined)) {
      throw new Error("portion settlement requires guarded independently complete census parents");
    }
    const enumeration: ConnectionEnumeration = { connectionId, result: { outcome: "completed", coverage: "incremental", objects, memberships, silentVersions, parentCompletions: completions } };
    return this.#reconcile(scope, enumeration, episode, undefined, undefined, true, guard);
  }

  /** Ordinary live processing only. Eight finite batches keep a large transition off long locks. */
  async excludeSavedHtml(scope: VaultScope, connection: ConnectionRow): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < 8; batch++) {
      // An empty transition must not block a received read behind its in-flight delivery.
      if ((await new ManifestFilesRepository(this.#database.db).savedHtmlCandidates(scope, connection.id, connection.sourceType, 1)).length === 0) break;
      const snapshot = await this.#database.db.transaction(async tx => {
        const live = await new ConnectionsRepository(tx).lockIfLive(scope, connection.id, connection.connectedAt);
        if (!live || live.state !== "active" || live.tariffPaused || !isDeepStrictEqual(live.config, connection.config)) return undefined;
        const files = new ManifestFilesRepository(tx);
        const candidates = await files.savedHtmlCandidates(scope, connection.id, connection.sourceType);
        const affected = new Map(candidates.map(ref => [objectIdentityKey(ref), ref]));
        const ownership = new Map<string, readonly ObjectIdentity[]>(), owners = new Map<string, readonly ObjectIdentity[]>();
        for (const sourceType of new Set(candidates.map(ref => ref.sourceType))) {
          const facts = await files.factsByIdentity(scope, connection.id, sourceType, candidates.filter(ref => ref.sourceType === sourceType));
          for (const fact of facts) for (const related of [...fact.children, ...fact.parents]) {
            const ref = { ...related, sourceType }; affected.set(objectIdentityKey(ref), ref);
          }
        }
        const identities = [...affected.values()];
        for (const sourceType of new Set(identities.map(ref => ref.sourceType))) {
          for (const fact of await files.factsByIdentity(scope, connection.id, sourceType, identities.filter(ref => ref.sourceType === sourceType))) {
            const key = objectIdentityKey({ ...fact, sourceType });
            ownership.set(key, fact.children.map(ref => ({ ...ref, sourceType })));
            owners.set(key, fact.parents.map(ref => ({ ...ref, sourceType })));
          }
        }
        const rows = await files.comparableByIdentity(scope, connection.id, identities);
        const guard: LandingGuard = { config: live.config, rows, ownership, owners };
        return { candidates: candidates.filter(ref => isSavedHtmlPath(rows.get(objectIdentityKey(ref))?.path ?? "")), guard };
      });
      if (!snapshot?.candidates.length) break;
      const applied = await this.reconcile(scope, { connectionId: connection.id, result: {
        outcome: "completed", coverage: "incremental", objects: [], fileExclusions: [{ artifacts: snapshot.candidates }],
      } }, connection.connectedAt, undefined, undefined, snapshot.guard);
      deleted += applied.deleted;
      if (applied.deleted === 0) break;
    }
    return deleted;
  }

  async #reconcile(
    scope: VaultScope,
    enumeration: ConnectionEnumeration,
    episode: Date | null,
    position: ReadPosition | undefined,
    rowsAsFound: RowsAsFound | undefined,
    portion: boolean,
    guard?: LandingGuard,
  ): Promise<ReconciliationOutcome> {
    const refusal = this.#refusal(enumeration);

    if (refusal === "read-did-not-complete") {
      // Nothing is written, so nothing is bumped — **and no cursor either**. The
      // early return is what makes that true: a read that failed part-way never reaches the
      // transaction below, so there is no branch anywhere that could advance a position past
      // objects whose files never landed.
      const current = await this.#currentVersion(this.#database.db, scope);
      return {
        reconciled: false,
        refusal,
        upserted: 0,
        deleted: 0,
        superseded: 0,
        manifestVersion: current,
        versionBumped: false,
      };
    }

    /**
     * ⚠ **One boolean, two consequences**. It gates the delete below and it is
     * what `recordReadPosition` stamps `last_full_read_at` on — so *the clock that schedules a
     * deletion-capable read is the predicate that permits one*, not a second expression that agrees
     * with it today. They cannot drift, because there is only one of them.
     *
     * `test/integration/reconciliation.test.ts` holds it from the other side: the read that was
     * refused a delete is the same read that did not stamp.
     */
    const deletionCapable = refusal === undefined;

    const guardUpdates = new Map<string, StoredObjectRow | undefined>();
    const ownershipUpdates = new Map<string, readonly ObjectIdentity[]>();
    const ownerUpdates = new Map<string, readonly ObjectIdentity[]>();
    const landedParents = new Map<string, FileExpectation>();
    const applied = await this.#database.db.transaction(async (tx): Promise<ReconciliationOutcome> => {
      // ⚠⚠ **First statement, and it is both the lock and the question**. Everything
      // below writes this Connection's slice; if the Connection has been disconnected — or
      // disconnected and reconnected — since the read began, none of it may happen, and the honest
      // moment to find out is under the lock rather than before it. `undefined` is a full refusal:
      // no rows, no version, no cursor, no `last_read_at`.
      const live = await new ConnectionsRepository(tx).lockIfLive(scope, enumeration.connectionId, episode);
      if (!live) {
        return {
          reconciled: false,
          refusal: "connection-is-no-longer-live",
          upserted: 0,
          deleted: 0,
          superseded: 0,
          manifestVersion: await this.#currentVersion(tx, scope),
          versionBumped: false,
        };
      }

      if (guard !== undefined) {
        if (guard.converterOcrRevision !== undefined && (live.converterOcrRevision ?? null) !== guard.converterOcrRevision) {
          throw new Error("Converter output revision changed before landing");
        }
        if (!isDeepStrictEqual(live.config, guard.config)) {
          if (rowsAsFound !== undefined) return {
            reconciled: false, refusal: "connection-is-no-longer-live" as const, upserted: 0, deleted: 0, superseded: 0,
            manifestVersion: await this.#currentVersion(tx, scope), versionBumped: false,
          };
          throw new Error("Source read configuration changed before landing");
        }
        await guard.validate?.(tx, live);
      }
      const files = new ManifestFilesRepository(tx);
      const exclusionFacts = enumeration.result.outcome === "completed" ? enumeration.result.fileExclusions ?? [] : [];
      const exclusions = exclusionFacts.flatMap(fact => fact.artifacts);
      const excludedKeys = new Set(exclusions.map(objectIdentityKey));
      if (exclusions.length && (live.state !== "active" || live.tariffPaused)) throw new Error("file exclusion requires active unpaused Connection");
      if (exclusions.length && (portion || rowsAsFound !== undefined || enumeration.result.coverage === "addressed-object" || guard?.ownership === undefined || guard.owners === undefined)) {
        throw new Error("file exclusion requires a guarded final ordinary read");
      }
      const exactGone = enumeration.result.outcome === "completed" ? enumeration.result.exactParentsGone ?? [] : [];
      if (exactGone.length && (rowsAsFound === undefined || guard === undefined || enumeration.result.coverage !== "addressed-object")) {
        throw new Error("exact parent retirement requires guarded addressed Prepare");
      }
      let exactDeleted = 0;
      for (const parent of exactGone) {
        exactDeleted += await this.#retireExactParent(files, scope, enumeration.connectionId, parent, rowsAsFound!);
      }
      const publishCatalog = position?.catalog !== undefined && !portion && rowsAsFound === undefined && enumeration.result.coverage !== "addressed-object";
      const legacy = position?.legacyInstructionObject;
      const retiredKey = publishCatalog && legacy !== undefined ? objectIdentityKey(legacy) : undefined;
      let objects = enumeration.result.outcome === "completed"
        ? enumeration.result.objects.filter((object) => objectIdentityKey(object) !== retiredKey) : [];
      const census = enumeration.result.outcome === "completed" ? enumeration.result.census : undefined;

      // ⚠ **The kept set is the union `census ∪ objects`, not the census alone**. Delete-then-upsert already makes the difference invisible inside one
      // transaction — an object in `objects` and not in the census would be deleted and immediately
      // re-inserted — but that ordering exists for **renames**, and leaning on it here would make a
      // second, unrelated property depend on it. The union is the same guarantee by construction, and
      // it costs one array literal. A duplicate between the two lists is harmless: the statement's
      // `not exists` is a membership test, not a count.
      let completions = enumeration.result.outcome === "completed" ? enumeration.result.parentCompletions ?? [] : [];
      // A prior portion may already have settled this exact render. The final pass must not
      // overwrite it with the older pending (NULL) render, including when another object failed.
      // Replays still pass the ordinary episode, configuration, row, ownership and child guards.
      const checkpointed = completions.filter((entry) => entry.checkpoint && entry.settlement !== null);
      const replayed = new Set<string>();
      if (checkpointed.length) {
        const offeredByIdentity = new Map<string, EnumeratedObject[]>();
        for (const object of objects) {
          const key = objectIdentityKey(object), offered = offeredByIdentity.get(key);
          if (offered) offered.push(object); else offeredByIdentity.set(key, [object]);
        }
        const current = await files.comparableByIdentity(scope, enumeration.connectionId, checkpointed.map((entry) => entry.parent));
        completions = completions.map((entry) => {
          if (!entry.checkpoint || entry.settlement === null) return entry;
          if (entry.received || entry.retirements?.length || !guard) throw new Error("census checkpoint requires ordinary guarded landing");
          const expected = { ...entry.settlement.expectedParent, sourceVersion: entry.settlement.version };
          if (!matchesExpected(current.get(objectIdentityKey(entry.parent)), expected)) return entry;
          const offered = offeredByIdentity.get(objectIdentityKey(entry.parent)) ?? [];
          if (offered.some((object) => !upsertWouldWriteNothing(entry.settlement!.expectedParent, object))) throw new Error("checkpoint replay offered a different parent render");
          replayed.add(objectIdentityKey(entry.parent));
          return { ...entry, settlement: { ...entry.settlement, expectedParent: expected } };
        });
        objects = objects.filter((object) => !replayed.has(objectIdentityKey(object)));
      }
      let memberships = enumeration.result.outcome === "completed" ? enumeration.result.memberships ?? [] : [];
      const aliases = enumeration.result.outcome === "completed" ? enumeration.result.aliases ?? [] : [];
      const guards = position?.guards?.(tx);
      const silentVersions = new Set(enumeration.result.outcome === "completed" ? (enumeration.result.silentVersions ?? []).map(objectIdentityKey) : []);
      const guardedRead = completions.some((completion) => completion.received !== undefined);
      if (aliases.length && (portion || rowsAsFound !== undefined || enumeration.result.coverage !== "incremental" || census !== undefined)) {
        throw new Error("aliases require an ordinary incremental read");
      }
      if (completions.some((completion) => completion.retirements?.length) && (portion || rowsAsFound !== undefined || census !== undefined)) {
        throw new Error("occurrence retirement requires an ordinary received read");
      }
      for (const fact of exclusionFacts) {
        if (fact.received !== undefined || fact.occurrence !== undefined) {
          if (!fact.received || !fact.occurrence || await guards?.received(fact.received) !== true || await guards?.occurrence(fact.occurrence) !== true ||
              fact.artifacts.some(ref => guards?.verifyOccurrenceFile(ref, fact.occurrence!) !== true)) {
            throw new Error("file exclusion received occurrence changed before landing");
          }
        }
      }
      const receivedValid = new Map<string, boolean>();
      for (const completion of completions) {
        if (completion.received) receivedValid.set(objectIdentityKey(completion.parent), await guards?.received(completion.received) === true);
      }
      const failedParents = new Set<string>();
      const failAlias = (received: unknown): void => {
        for (const completion of completions) if (JSON.stringify(completion.received) === JSON.stringify(received)) failedParents.add(objectIdentityKey(completion.parent));
      };
      if ((memberships.length || completions.length) && (rowsAsFound !== undefined || enumeration.result.coverage === "addressed-object")) {
        throw new Error("addressed Prepare cannot write ownership or settle parents");
      }
      const retainedAll = deletionCapable && enumeration.result.outcome === "completed" && enumeration.result.boundedCensus === undefined ? await this.#retainedChildren(files, scope, enumeration.connectionId, census ?? objects, completions) : [];
      const retained = retainedAll.filter(ref => !excludedKeys.has(objectIdentityKey(ref)));
      const conflicting = [...objects, ...memberships.flatMap(edge => [edge.parent, edge.child]),
        ...completions.flatMap(completion => [completion.parent, ...completion.children]),
        ...aliases.flatMap(alias => [{ ...alias.target, sourceType: alias.sourceType }, { ...alias.donor, sourceType: alias.sourceType }])];
      if (conflicting.some(ref => excludedKeys.has(objectIdentityKey(ref)))) throw new Error("excluded file is also published or retained");
      const kept = [...(census ?? []), ...objects, ...retained, ...memberships.map((edge) => edge.child),
        ...(legacy === undefined ? [] : [legacy])];

      const bounded = enumeration.result.outcome === "completed" ? enumeration.result.boundedCensus : undefined;
      const affected = new Map<string, ObjectIdentity>();
      const remember = (identity: ObjectIdentity) => affected.set(objectIdentityKey(identity), identity);
      for (const excluded of exclusions) {
        if (excluded.sourceType !== live.sourceType) throw new Error("file exclusion Source does not match Connection");
        remember(excluded);
        for (const related of [...guard?.ownership?.get(objectIdentityKey(excluded)) ?? [], ...guard?.owners?.get(objectIdentityKey(excluded)) ?? []]) remember(related);
      }
      for (const object of objects) remember(object);
      for (const edge of memberships) { remember(edge.parent); remember(edge.child); }
      for (const completion of completions) {
        remember(completion.parent);
        for (const child of [...completion.children, ...(guard?.ownership?.get(objectIdentityKey(completion.parent)) ?? [])]) remember(child);
      }
      for (const parent of enumeration.result.outcome === "completed" ? enumeration.result.boundedCensus?.retiredParents ?? [] : []) {
        remember(parent);
        for (const child of guard?.ownership?.get(objectIdentityKey(parent)) ?? []) remember(child);
      }
      const strict = guard !== undefined && (guard.parentRenders !== undefined || exclusions.length > 0) && rowsAsFound === undefined && enumeration.result.coverage !== "addressed-object";
      if (strict) {
        if (deletionCapable && bounded === undefined) {
          const keptKeys = new Set(kept.map(objectIdentityKey));
          const currentIdentities = await files.identitiesByConnection(scope, enumeration.connectionId, live.sourceType);
          for (const identity of [...guard.identities ?? [], ...currentIdentities]) {
            if (keptKeys.has(objectIdentityKey(identity))) continue;
            remember(identity);
            for (const child of guard.ownership?.get(objectIdentityKey(identity)) ?? []) remember(child);
          }
        }
        const current = await files.comparableByIdentity(scope, enumeration.connectionId, [...affected.values()]);
        for (const [key] of affected) {
          if (!sameStoredRow(guard.rows.get(key), current.get(key))) throw new Error("Source read affected rows changed before publication");
        }
        const sameIdentities = (expected: readonly ObjectIdentity[], actual: readonly ObjectIdentity[]) =>
          expected.length === actual.length && new Set(expected.map(objectIdentityKey)).size === new Set([...expected, ...actual].map(objectIdentityKey)).size;
        for (const sourceType of new Set([...affected.values()].map((identity) => identity.sourceType))) {
          const identities = [...affected.values()].filter((identity) => identity.sourceType === sourceType);
          const facts = await files.factsByIdentity(scope, enumeration.connectionId, sourceType, identities);
          const byKey = new Map(facts.map((fact) => [objectIdentityKey({ ...fact, sourceType }), fact]));
          for (const identity of identities) {
            const key = objectIdentityKey(identity);
            const fact = byKey.get(key);
            if (!sameIdentities(guard.ownership?.get(key) ?? [], fact?.children.map((child) => ({ ...child, sourceType })) ?? []) ||
                !sameIdentities(guard.owners?.get(key) ?? [], fact?.parents.map((parent) => ({ ...parent, sourceType })) ?? [])) {
              throw new Error("Source read affected ownership changed before publication");
            }
          }
        }
        if (guard.parentRenders !== undefined) {
          const offered = new Set(objects.filter((object) => {
            const required = guard.parentRenders?.get(objectIdentityKey(object));
            return required !== undefined && upsertWouldWriteNothing(required, object);
          }).map(objectIdentityKey));
          const deferred = new Set<string>();
          if (portion) {
            const holders = await files.holdersOfPaths(scope, objects.map((object) => object.path));
            for (const object of objects) {
              const key = objectIdentityKey(object);
              const holder = holders.get(object.path);
              if (holder !== undefined && (holder.connectionId !== enumeration.connectionId || holder.key !== key)) deferred.add(key);
            }
          }
          const dependencies = [...memberships, ...completions.flatMap((completion) => completion.children.map((child) => ({ parent: completion.parent, child })))];
          for (const edge of dependencies) {
            const key = objectIdentityKey(edge.parent);
            if (!guard.landedParents?.has(key) && !offered.has(key)) {
              if (!portion && guard.parentRenders?.get(key) !== undefined) throw new Error("parent publication requires its current-stream render");
              deferred.add(key);
            }
          }
          // A blocked required render and its attachments wait together for delete-first final landing.
          let expanded = true;
          while (expanded) {
            expanded = false;
            for (const edge of dependencies) {
              const parent = objectIdentityKey(edge.parent), child = objectIdentityKey(edge.child);
              if (deferred.has(parent) || deferred.has(child)) {
                for (const key of [parent, child]) if (!deferred.has(key)) { deferred.add(key); expanded = true; }
              }
            }
          }
          // A byte-interrupted child-first stream has no render yet; leave that unit pending on final land too.
          completions = completions.filter((completion) => !deferred.has(objectIdentityKey(completion.parent)));
          objects = objects.filter((object) => !deferred.has(objectIdentityKey(object)));
          memberships = memberships.filter((edge) => !deferred.has(objectIdentityKey(edge.parent)) && !deferred.has(objectIdentityKey(edge.child)));
        }
      }

      const orphanCandidates: ObjectIdentity[] = [];
      let boundedDeleted = 0;
      let boundedSuperseded = 0;
      for (const parent of bounded?.retiredParents ?? []) {
        const current = (await files.comparableByIdentity(scope, enumeration.connectionId, [parent])).get(objectIdentityKey(parent));
        if (guard === undefined || !sameStoredRow(guard.rows.get(objectIdentityKey(parent)), current)) { boundedSuperseded += 1; continue; }
        const facts = await files.factsByIdentity(scope, enumeration.connectionId, parent.sourceType, [parent]);
        const children = facts.flatMap((fact) => fact.children.map((child) => ({ ...child, sourceType: parent.sourceType })));
        const expectedChildren = guard.ownership?.get(objectIdentityKey(parent));
        if (expectedChildren !== undefined && (expectedChildren.length !== children.length || children.some((child) => !expectedChildren.some((expected) => objectIdentityKey(expected) === objectIdentityKey(child))))) { boundedSuperseded += 1; continue; }
        const currentChildren = await files.comparableByIdentity(scope, enumeration.connectionId, children);
        if (children.some((child) => !sameStoredRow(guard.rows.get(objectIdentityKey(child)), currentChildren.get(objectIdentityKey(child))))) { boundedSuperseded += 1; continue; }
        orphanCandidates.push(...children);
        boundedDeleted += await files.deleteByIdentity(scope, enumeration.connectionId, parent);
      }
      if (bounded !== undefined) {
        for (const completion of completions) {
          const facts = await files.factsByIdentity(scope, enumeration.connectionId, completion.parent.sourceType, [completion.parent]);
          orphanCandidates.push(...facts.flatMap((fact) => fact.children.map((child) => ({ ...child, sourceType: completion.parent.sourceType }))));
        }
      }

      // **Delete first, then upsert.** Both orders commit the same set, and this one is the only
      // one that lets a *renamed* object take a path a *deleted* object was holding: with the
      // upserts first, the moved row would collide with a row this same call was about to remove,
      // and a legitimate rename inside a reconciliation would raise `23505`. Colliding with a row
      // that is genuinely staying — a different object claiming a taken path — still raises, which
      // is the loud failure `(vault_id, path)` exists for.
      let deleted = deletionCapable && bounded === undefined
        ? await files.deleteAbsentFromConnection(scope, enumeration.connectionId, kept)
        : 0;
      deleted += boundedDeleted + exactDeleted;
      const excludedHashes: string[] = [];
      for (const excluded of exclusions) {
        const hash = guard?.rows.get(objectIdentityKey(excluded))?.contentHash;
        deleted += await files.deleteByIdentity(scope, enumeration.connectionId, excluded);
        if (hash) excludedHashes.push(hash);
      }

      // ⚠⚠ **One statement for the objects that have not moved, instead of one statement each**. This loop is inside the Connection's exclusive row lock, and a `disconnect`
      // opens by asking for that same lock — so its length is how long a person waits after pressing
      // *Disconnect*, and there is no `lock_timeout` anywhere to bound the wait. It was sized in
      // wave 1 against two **census** Sources, whose `objects` is only what changed; an `alwaysFull`
      // Source offers its **whole corpus on every pulse**, which made a 5 000-object Connection
      // 5 000 sequential statements under an exclusive lock every ~45 seconds.
      //
      // The pre-read is `upsertByIdentity`'s own conflict `where`, asked once for the objects this
      // read offered [`manifest-files.repository.ts`]. An object it says is already right is one the
      // statement would have found already right: nothing written, `returning` empty, `changed`
      // unmoved. So the skip is not an optimization the outcome can notice — the same rows, the same
      // count, the same `manifest_version` — it is only the round trips that go.
      //
      // ⚠ It runs **after** the delete, so it reads the slice the upserts will actually run against;
      // an object in `objects` is in `kept` by construction and can never be one the delete removed,
      // but reading it before would make that a fact somebody has to re-derive.
      //
      // Rejected: batching the upserts into a multi-row `insert … on conflict … returning` per
      // chunk. It is the stronger fix for a corpus that genuinely *did* move, and it collides with
      // the two shapes `upsertByIdentity` deliberately keeps apart — the delivered and undeliverable
      // arms write different column sets, and a batch would have to compare against `excluded`,
      // which is exactly the comparison that method's comment explains is wrong for the second arm.
      const stored = await files.comparableByIdentity(scope, enumeration.connectionId, objects);
      // A portion's one extra read: who holds the paths it is about to write [`reconcilePortion`].
      const holders = portion ? await files.holdersOfPaths(scope, objects.map((object) => object.path)) : undefined;

      // ⚠ **`changed` counts rows the database actually wrote, not objects the read handed over**. `upsertByIdentity` returns nothing when the row it found was already
      // right, and that is the only honest source for the question the bump below asks. Counting
      // `objects.length` instead would make `mutated` mean *this read enumerated something*, which
      // is true of every read of a live Source and would defeat the narrowing outright.
      let changed = 0;
      let superseded = boundedSuperseded;
      const written = new Set<string>();
      const acceptedHashes = new Set<string>();
      const supersededKeys = new Set<string>();
      for (const object of objects) {
        const key = objectIdentityKey(object);
        // ⚠⚠ **An addressed read never replaces a row written after it began** — see `RowsAsFound`.
        // Compared here, under the Connection's lock that every reconcile takes first, so no other
        // write can land between this comparison and the upsert below.
        if (rowsAsFound !== undefined && (!rowsAsFound.has(key) || !sameStoredRow(rowsAsFound.get(key), stored.get(key)))) {
          superseded += 1;
          supersededKeys.add(key);
          continue;
        }
        if (guard !== undefined && !written.has(key) && !sameStoredRow(guard.rows.get(key), stored.get(key))) {
          superseded += 1;
          supersededKeys.add(key);
          continue;
        }
        // A stream can render one identity again; after writing it, the pre-read is stale.
        if (strict && guard.parentRenders?.has(key)) {
          const required = guard.parentRenders.get(key);
          if (required !== undefined && upsertWouldWriteNothing(required, object)) landedParents.set(key, required);
        }
        const holder = holders?.get(object.path);
        if (holder !== undefined && (holder.connectionId !== enumeration.connectionId || holder.key !== key)) continue;
        if (object.contentHash !== undefined) acceptedHashes.add(object.contentHash);
        if (!written.has(key) && upsertWouldWriteNothing(stored.get(key), object)) continue;
        const metadataOnly = silentVersions.has(key) && upsertWouldWriteNothing(stored.get(key), { ...object, version: undefined });
        const updated = await files.upsertByIdentity(scope, enumeration.connectionId, object);
        if (updated !== undefined) {
          if (!metadataOnly) changed += 1;
          if (silentVersions.has(key)) stored.set(key, { path: updated.path, contentHash: updated.contentHash, sourceVersion: updated.sourceVersion,
            unretrievableCode: updated.unretrievableCode, lastWritten: updated.updatedAt.toISOString() });
          written.add(key);
        }
      }

      // Donor identity, complete set and size are read again under the same lifecycle lock.
      const signatures = new WeakMap<FileAlias["snapshot"], string>();
      const snapshots = new Map<string, { expected: string; facts: readonly ManifestFlatFile[]; byIdentity: Map<string, ManifestFlatFile>; complete: boolean }>();
      for (const alias of aliases) {
        const matchingParent = completions.find((completion) => JSON.stringify(completion.received) === JSON.stringify(alias.received));
        let valid = matchingParent !== undefined && receivedValid.get(objectIdentityKey(matchingParent.parent)) === true &&
          alias.sourceType === matchingParent.parent.sourceType && alias.snapshot.expected.length > 0 && alias.snapshot.expected.length <= 1024 &&
          alias.occurrence.familyKey !== null && await guards?.occurrence(alias.occurrence) === true &&
          guards?.verifyOccurrenceFile(alias.target, alias.occurrence) === true;
        let signature = signatures.get(alias.snapshot);
        if (signature === undefined) {
          signature = JSON.stringify([alias.snapshot.expected, alias.snapshot.proof]);
          signatures.set(alias.snapshot, signature);
        }
        const snapshotKey = JSON.stringify([alias.sourceType, alias.snapshot.prefix]);
        let snapshot = snapshots.get(snapshotKey);
        if (!snapshot || snapshot.expected !== signature) {
          const page = await files.filePage(scope, enumeration.connectionId, alias.sourceType, { prefix: alias.snapshot.prefix, limit: 1024 });
          const expected = new Map(alias.snapshot.expected.map((fact) => [objectIdentityKey(fact), fact]));
          const complete = page.next === undefined && page.files.length === expected.size && expected.size === alias.snapshot.expected.length &&
            page.files.every((fact) => fact.contentHash !== null && fact.sourceVersion !== null && fact.unretrievableCode === null &&
              matchesExpected(fact, expected.get(objectIdentityKey({ ...fact, sourceType: alias.sourceType }))!));
          snapshot = { expected: signature, facts: page.files, byIdentity: new Map(page.files.map((fact) => [objectIdentityKey({ ...fact, sourceType: alias.sourceType }), fact])), complete };
          snapshots.set(snapshotKey, snapshot);
        }
        const donor = snapshot.byIdentity.get(objectIdentityKey({ ...alias.donor, sourceType: alias.sourceType }));
        valid &&= snapshot.complete && guards?.verifyFileSnapshot(snapshot.facts, alias.snapshot.proof, alias.target) === true && donor !== undefined && donor.kind === alias.target.kind && donor.contentHash !== null &&
          donor.sizeBytes !== null && Number.isSafeInteger(donor.sizeBytes) && donor.sizeBytes >= 0 && alias.target.version.length > 0;
        const target = { sourceType: alias.sourceType, ...alias.target };
        const holder = (await files.holdersOfPaths(scope, [alias.path])).get(alias.path);
        valid &&= holder === undefined || (holder.connectionId === enumeration.connectionId && holder.key === objectIdentityKey(target));
        if (!valid || !donor || donor.contentHash === null || donor.sizeBytes === null) { failAlias(alias.received); continue; }
        const object: EnumeratedObject = { ...target, path: alias.path, contentHash: donor.contentHash, sizeBytes: donor.sizeBytes };
        if (await files.upsertByIdentity(scope, enumeration.connectionId, object)) changed += 1;
      }
      let durableReceiveValidated = enumeration.result.outcome === "completed" && enumeration.result.durableReceivedProgress === true &&
        enumeration.result.coverage === "incremental" && census === undefined && !portion && rowsAsFound === undefined;
      for (const completion of completions) {
        const expected = completion.expectedPendingParent;
        const current = expected && (await files.comparableByIdentity(scope, enumeration.connectionId, [expected])).get(objectIdentityKey(expected));
        durableReceiveValidated &&= completion.received !== undefined && expected !== undefined &&
          objectIdentityKey(expected) === objectIdentityKey(completion.parent) && expected.sourceVersion === null &&
          receivedValid.get(objectIdentityKey(completion.parent)) === true && matchesExpected(current, expected);
      }
      const retiredHashes: string[] = [...excludedHashes];
      await files.writeMemberships(scope, enumeration.connectionId, memberships.filter((edge) => !supersededKeys.has(objectIdentityKey(edge.parent))), [], portion || guardedRead);

      for (const completion of completions) {
        if (supersededKeys.has(objectIdentityKey(completion.parent))) continue;
        const parentKey = objectIdentityKey(completion.parent);
        let receivedReady = completion.received === undefined || (receivedValid.get(parentKey) === true && !failedParents.has(parentKey));
        if (completion.received && completion.settlement !== null) {
          const expectations = [completion.settlement.expectedParent, ...completion.children];
          const current = await files.comparableByIdentity(scope, enumeration.connectionId, expectations);
          receivedReady &&= expectations.every((fact) => matchesExpected(current.get(objectIdentityKey(fact)), fact));
          for (const candidate of completion.retirements ?? []) {
            if (candidate.expected.sourceType !== completion.parent.sourceType || guards?.verifyOccurrenceFile(candidate.expected, { ...candidate.occurrence, familyKey: null }) !== true ||
                await guards?.occurrence(candidate.occurrence) !== true) { receivedReady = false; break; }
            const found = (await files.comparableByIdentity(scope, enumeration.connectionId, [candidate.expected])).get(objectIdentityKey(candidate.expected));
            if (found !== undefined && !matchesExpected(found, candidate.expected)) { receivedReady = false; break; }
          }
        }
        if (completion.settlement === null || !receivedReady) {
          if (!receivedReady) durableReceiveValidated = false;
          await files.writeMemberships(scope, enumeration.connectionId,
            completion.children.map((child) => ({ parent: completion.parent, child })), [], true);
          continue;
        }
        if (guard !== undefined) {
          const priorChildren = (guard.ownership?.get(objectIdentityKey(completion.parent)) ?? [])
            .filter(child => !excludedKeys.has(objectIdentityKey(child)));
          const currentChildren = await files.comparableByIdentity(scope, enumeration.connectionId, priorChildren);
          const changedChild = priorChildren.some((child) => !written.has(objectIdentityKey(child)) && !sameStoredRow(guard.rows.get(objectIdentityKey(child)), currentChildren.get(objectIdentityKey(child))));
          if (changedChild) { superseded += 1; continue; }
        }
        const { expectedParent, version } = completion.settlement;
        if (objectIdentityKey(expectedParent) !== objectIdentityKey(completion.parent) ||
            (expectedParent.sourceVersion !== null && !(completion.checkpoint && expectedParent.sourceVersion === version && replayed.has(parentKey)))) {
          throw new Error("parent settlement requires its current pending render");
        }
        const expected = [expectedParent, ...completion.children];
        for (let start = 0; start < expected.length; start += 128) {
          const batch = expected.slice(start, start + 128);
          const current = await files.comparableByIdentity(scope, enumeration.connectionId, batch);
          for (const fact of batch) {
            const row = current.get(objectIdentityKey(fact));
            if (row === undefined || row.path !== fact.path || row.contentHash !== fact.contentHash ||
                row.sourceVersion !== fact.sourceVersion || row.unretrievableCode !== fact.unretrievableCode) {
              throw new Error("parent settlement did not land its expected render and children");
            }
          }
        }
        await files.writeMemberships(scope, enumeration.connectionId,
          completion.children.map((child) => ({ parent: completion.parent, child })), [completion.parent]);
        if (!replayed.has(parentKey)) {
          await files.settleVersion(scope, enumeration.connectionId, completion.parent, version);
          if (!silentVersions.has(objectIdentityKey(completion.parent))) changed += 1;
        }
        for (const candidate of completion.retirements ?? []) {
          if (await files.isOwned(scope, enumeration.connectionId, candidate.expected)) continue;
          const removed = await files.deleteByIdentity(scope, enumeration.connectionId, candidate.expected);
          deleted += removed;
          if (removed && candidate.expected.contentHash !== null) retiredHashes.push(candidate.expected.contentHash);
        }
      }

      if (retiredHashes.length) await new BufferObjectsRepository(tx).expireUnreferenced(scope, retiredHashes, new Date());
      if (bounded !== undefined) {
        for (const child of await files.orphanedChildren(scope, enumeration.connectionId, orphanCandidates)) {
          const key = objectIdentityKey(child);
          const current = (await files.comparableByIdentity(scope, enumeration.connectionId, [child])).get(key);
          if (guard === undefined || sameStoredRow(guard.rows.get(key), current)) deleted += await files.deleteByIdentity(scope, enumeration.connectionId, child);
        }
      }
      if (guard !== undefined) {
        const identities = [...affected.values()];
        const current = await files.comparableByIdentity(scope, enumeration.connectionId, identities);
        for (const identity of identities) {
          const key = objectIdentityKey(identity);
          if (strict || written.has(key)) guardUpdates.set(key, current.get(key));
        }
        for (const identity of identities) {
          ownershipUpdates.set(objectIdentityKey(identity), []);
          ownerUpdates.set(objectIdentityKey(identity), []);
        }
        for (const sourceType of new Set(identities.map((identity) => identity.sourceType))) {
          const facts = await files.factsByIdentity(scope, enumeration.connectionId, sourceType, identities.filter((identity) => identity.sourceType === sourceType));
          for (const fact of facts) {
            const key = objectIdentityKey({ ...fact, sourceType });
            ownershipUpdates.set(key, fact.children.map((child) => ({ ...child, sourceType })));
            ownerUpdates.set(key, fact.parents.map((parent) => ({ ...parent, sourceType })));
          }
        }
      }

      if (publishCatalog && position?.catalog !== undefined) {
        const connections = new ConnectionsRepository(tx);
        await connections.saveInstructionCatalog(scope, enumeration.connectionId, position.catalog);
        if (legacy !== undefined && (await files.comparableByIdentity(scope, enumeration.connectionId, [legacy])).has(objectIdentityKey(legacy))) {
          let replacementReady = false;
          if (position.validateReplacement !== undefined) {
            try { await position.validateReplacement(tx); replacementReady = true; }
            catch (error) { if (!(error instanceof InstructionsUnavailable)) throw error; }
          }
          // A complete catalog is insufficient when the shared Source guide or full snapshot cannot be produced.
          if (replacementReady) deleted += await files.deleteByIdentity(scope, enumeration.connectionId, legacy);
          else await connections.saveInstructionCatalog(scope, enumeration.connectionId,
            live.instructionCatalogRevision === null || live.instructionCatalogSealed === null ? undefined
              : { revision: live.instructionCatalogRevision, sealed: live.instructionCatalogSealed });
        }
      }

      // **A Device compares the version for equality**, so a bump is an instruction to re-page the
      // whole Manifest when rows move or referenced content becomes available. Availability recovery coalesces with these ordinary bumps:
      //
      // - `mutated` — a row was deleted or written. Coverage does not enter into it. an incremental
      //   read that changed a file changed the Manifest just as much as a full one did.
      // - **version 0 and a completed full enumeration**. Empty at version ≥ 1 is legitimately empty and a Device may delete
      //   accordingly. Nothing else can
      //   ever move a Vault off 0, because a first read that found nothing writes no row.
      //
      // The `currentVersion` read is hoisted above the decision because the decision now needs it: one extra `select` per deletion-capable read that then bumps, which is the
      // whole price of not re-paging every Device on every quiet pulse of every Source.
      if (guard?.decodeParent !== undefined) {
        const identities = await files.identitiesByConnection(scope, enumeration.connectionId, live.sourceType);
        const oldest = identities.flatMap((identity) => {
          const day = guard.decodeParent!(identity)?.retainedDay;
          return day === undefined ? [] : [day];
        }).sort()[0] ?? null;
        await new ConnectionsRepository(tx).recordCoverageFrom(scope, enumeration.connectionId, oldest, new Date());
      }
      const currentVersion = await this.#currentVersion(tx, scope);
      const mutated = deleted > 0 || changed > 0;
      const restored = await this.buffer.acknowledgeRecovery(tx, scope, enumeration.connectionId,
        portion || rowsAsFound !== undefined || enumeration.result.coverage === "addressed-object" ? [...acceptedHashes] : undefined);
      const shouldBump = mutated || (deletionCapable && currentVersion === 0n) || (restored && currentVersion > 0n);

      const manifestVersion = shouldBump ? await new ManifestVersionRepository(tx).bump(scope, new Date()) : currentVersion;

      // **Third and last**  — after the deletes, the upserts and the bump, and
      // inside the same transaction as all three. A partially-applied read (one this method upserted
      // but declined to delete from) still advances: its objects *are* in the Manifest, and
      // re-reading them next time would spend quota writing rows that are already right.
      if (position?.onCommit !== undefined && superseded > 0) throw new Error("Source read rows changed before checkpoint");
      await position?.onCommit?.(tx, live);
      if (position?.at !== undefined) {
        await new ConnectionsRepository(tx).recordReadPosition(scope, enumeration.connectionId, {
          cursor: (guardedRead || aliases.length || enumeration.result.outcome === "completed" && enumeration.result.durableReceivedProgress)
            ? (durableReceiveValidated ? position.cursor : undefined)
            : completions.some((completion) => completion.settlement === null) ? undefined : position.cursor,
          fullCoverage: deletionCapable,
          at: position.at,
        });
      }

      return {
        reconciled: deletionCapable,
        refusal,
        upserted: objects.length,
        deleted,
        superseded,
        manifestVersion,
        versionBumped: shouldBump,
      };
    });
    for (const [key, row] of guardUpdates) {
      if (row === undefined) guard?.rows.delete(key); else guard?.rows.set(key, row);
    }
    for (const [key, children] of ownershipUpdates) guard?.ownership?.set(key, children);
    for (const [key, parents] of ownerUpdates) guard?.owners?.set(key, parents);
    for (const [key, required] of landedParents) {
      if (isDeepStrictEqual(guard?.parentRenders?.get(key), required)) guard?.landedParents?.add(key);
    }
    return applied;
  }

  async #retireExactParent(
    files: ManifestFilesRepository, scope: VaultScope, connectionId: string,
    parent: ObjectIdentity, found: RowsAsFound,
  ): Promise<number> {
    const key = objectIdentityKey(parent);
    if (!found.has(key)) return 0;
    const current = await files.rowsOfObject(scope, connectionId, parent);
    // Ownership can grow while a pending parent keeps its bytes; compare its children as well.
    if (current.size !== found.size || [...current].some(([identity, row]) => !sameStoredRow(found.get(identity), row))) return 0;
    const facts = await files.factsByIdentity(scope, connectionId, parent.sourceType, [parent]);
    const children = facts.flatMap((fact) => fact.children.map((child) => ({ ...child, sourceType: parent.sourceType })));
    let deleted = await files.deleteByIdentity(scope, connectionId, parent);
    for (const child of await files.orphanedChildren(scope, connectionId, children)) {
      deleted += await files.deleteByIdentity(scope, connectionId, child);
    }
    return deleted;
  }

  async #retainedChildren(
    files: ManifestFilesRepository,
    scope: VaultScope,
    connectionId: string,
    parents: readonly ObjectIdentity[],
    completions: readonly ParentCompletion[],
  ): Promise<ObjectIdentity[]> {
    const replacements = new Map(completions.filter((entry) => entry.settlement !== null).map((entry) => [objectIdentityKey(entry.parent), entry]));
    const children: ObjectIdentity[] = [];
    for (const sourceType of new Set(parents.map((parent) => parent.sourceType))) {
      const facts = await files.factsByIdentity(scope, connectionId, sourceType, parents.filter((parent) => parent.sourceType === sourceType));
      for (const parent of facts) {
        const replacement = replacements.get(objectIdentityKey({ ...parent, sourceType }));
        children.push(...(replacement?.children ?? parent.children.map((child) => ({ ...child, sourceType }))));
      }
    }
    // New parents have no durable facts yet; their projected children must still be retained.
    children.push(...completions.flatMap((entry) => entry.children));
    return children;
  }

  /**
   * **What an addressed repair must find unchanged when it lands** — read *before* it reads the Source,
   * and handed back to `reconcile` as `rowsAsFound`. See `RowsAsFound`.
   */
  async rowsAsFound(
    scope: VaultScope,
    connectionId: string,
    object: { readonly sourceType: string; readonly sourceObjectId: string },
  ): Promise<RowsAsFound> {
    return new ManifestFilesRepository(this.#database.db).rowsOfObject(scope, connectionId, object);
  }

  /**
   * **The `disconnected` purge**. Hard-deletes the
   * Connection's Manifest rows, marks the Buffer objects those rows named and nothing else references
   * collectable, and bumps the version — all three in one transaction, unconditionally. There is no
   * `deleteExportedData` opt-out and no flag parameter; the prototype's (`app.js:3541`) does not
   * survive.
   *
   * **This is the seam the `connections` table plugs into**, and it is plugged in:
   * `ConnectionLifecycleService.disconnect` is the one production caller. It calls this *first*, before the state write and the credential delete, because
   * this is the thing that bumps `manifest_version` — and it adds no logic of its own, which was the
   * point of writing the purge here rather than inventing a state machine in the layer that does not
   * own one. `POST /api/dashboard/connections/:id/disconnect` is the route above it, step-up gated.
   *
   * The bump matters as much as the delete. the floor would break deletion, or
   * deletion would break the floor.
   *
   * ⚠ **`db` is a parameter so the purge can join the caller's transaction**, the way
   * `CredentialStore.attach`/`detach` already take one. The three statements below are still one
   * transaction either way: given nothing, this opens one; given a `tx`, it is inside a bigger one.
   * That is what closes the window in which the Manifest was already empty and the row still said
   * `active` — the window no state-based check could ever have seen through.
   */
  async purgeConnection(
    scope: VaultScope,
    connectionId: string,
    db?: DbExecutor,
  ): Promise<ReconciliationOutcome> {
    if (db) return this.#purge(db, scope, connectionId);
    return this.#database.db.transaction(async (tx) => this.#purge(tx, scope, connectionId));
  }

  async #purge(db: DbExecutor, scope: VaultScope, connectionId: string): Promise<ReconciliationOutcome> {
    const at = new Date();
    const contentHashes = await new ManifestFilesRepository(db).deleteByConnection(scope, connectionId);
    await new BufferObjectsRepository(db).expireUnreferenced(
      scope,
      contentHashes.filter((hash) => hash !== null),
      at,
    );
    const currentVersion = await this.#currentVersion(db, scope);
    const versionBumped = contentHashes.length > 0;
    const manifestVersion = versionBumped ? await new ManifestVersionRepository(db).bump(scope, at) : currentVersion;
    return {
      reconciled: true,
      refusal: undefined,
      upserted: 0,
      deleted: contentHashes.length,
      superseded: 0,
      manifestVersion,
      versionBumped,
    };
  }

  /**
   * The three gates, in one place, as one obligation.
   *
   * ⚠ **Gate 2 has two sufficient inputs since the census, and they live in one expression**. A census Source lists its whole corpus without fetching it,
   * so *"this read saw everything the Connection holds"* can be true of a read whose coverage is
   * `incremental` — which is **every** census read, because `SourceRuntime.#coverage` refuses
   * `full-connection` to one on purpose.
   *
   * It is written here rather than as `deletionCapable = refusal === undefined || census !==
   * undefined` beside it, and the difference is not style. Two expressions can disagree, and this
   * pair would: every census read would carry `reconciled: true` beside
   * `refusal: "read-was-not-a-full-enumeration"` — a `ReconciliationOutcome` that says both things,
   * and an operator log line telling somebody that skips cost this read its deletions on a read that
   * deleted twelve rows. Here, `deletionCapable = refusal === undefined` stays one boolean and one
   * expression, and the delete, the `last_full_read_at` stamp, `reconciled` and the log agree by
   * construction.
   *
   * **`read-did-not-complete` still wins**, correctly and without needing to be ordered against
   * anything: a failed read has no census at all, because the runtime is the only thing that may
   * construct one and it does so only from a walk that ended on its own terms.
   *
   * ⚠ **The fourth `ReconciliationRefusal` is deliberately not here**.
   * `connection-is-no-longer-live` is not a property of the enumeration — a read can be perfect
   * evidence about a corpus whose Connection has since been disconnected — so it is decided in
   * `reconcile`'s transaction, under the row lock, where the answer cannot go stale between the
   * question and the writes it guards. Three gates, four refusals, and the fourth one's origin is
   * why the count differs.
   */
  #refusal(enumeration: ConnectionEnumeration): ReconciliationRefusal | undefined {
    if (enumeration.result.outcome !== "completed") return "read-did-not-complete";
    if (enumeration.result.coverage !== "full-connection" && enumeration.result.census === undefined && enumeration.result.boundedCensus === undefined) {
      return "read-was-not-a-full-enumeration";
    }
    return undefined;
  }

  async #currentVersion(db: DbExecutor, scope: VaultScope): Promise<bigint> {
    const current = await new ManifestVersionRepository(db).current(scope);
    if (current === undefined) {
      throw new Error(`no such vault (${scope.vaultId}) — a scope resolved to a vault that is not there`);
    }
    return current;
  }
}
