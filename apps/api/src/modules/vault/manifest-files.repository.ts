import { type AnyColumn, type SQL, and, asc, count, eq, gt, inArray, isNotNull, ne, not, or, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ALL_CONNECTIONS, type ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import { ScopedDatabase } from "../../platform/db/scope/scoped-database.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { type CensusRecord, type EnumeratedObject, type FileMembership, isDelivered } from "./enumeration.js";
import { manifestFileMemberships } from "./manifest-file-memberships.table.js";
import { type ManifestFileRow, manifestFiles } from "./manifest-files.table.js";

/**
 * The Manifest's rows. **Every method takes the scope first**  — and this is the first table where that machinery earns its keep, since
 * `manifest_files` is the first genuinely Vault-partitioned table in the system: `accounts` has no
 * tenant, and a `devices` row leaking across one would be visible, whereas a Manifest row leaking
 * across one is somebody else's mailbox on a stranger's disk.
 *
 * Reconciliation's *policy* is not here — it is `reconciliation.service.ts`, over these methods
 * and a transaction. The split is the ticket's own requirement ("a service over repositories, not
 * logic inside a handler"), and the test of it is that L4's Fixture Source calls the service
 * unchanged.
 */

/** What a Device is served  — four fields, where the prototype's `manifestLine` had 15. */
export interface ManifestLine {
  readonly path: string;
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly kind: string;
}

/**
 * **The three columns the delete matches on, and no more of an object than that**.
 *
 * Structural rather than `EnumeratedObject`, because what is kept is not always something the read
 * was handed: a census-driven Source earns its deletion permit from a list of *addresses and
 * versions* it never fetched, and such an entry has no `path`, no hash and no
 * `unretrievable` to offer. Asking for the identity tuple alone is what lets both shapes be passed
 * here without either of them inventing fields it does not have.
 */
export interface ObjectIdentity {
  readonly sourceType: string;
  readonly sourceObjectId: string;
  readonly kind: string;
}

/**
 * **One key for one object's identity**, so the census's diff and the rows it compares against are
 * keyed by one expression rather than by two spellings of the same tuple.
 *
 * **`\u0000` as the separator**, because it is the one byte that cannot be inside any of the three:
 * Postgres refuses a NUL in a `text` value, so no id can carry one and no two different tuples can
 * produce one key. A `:` or a `/` would let `("a:b", "c")` and `("a", "b:c")` collide — and a
 * collision here is one object's stored version answering for another's, which is a fetch that never
 * happens: the silent, permanent half of the failure this whole column exists to prevent.
 */
export function objectIdentityKey(identity: ObjectIdentity): string {
  return `${identity.sourceType}\u0000${identity.sourceObjectId}\u0000${identity.kind}`;
}

/**
 * A stored row, reduced to **exactly what `upsertByIdentity`'s conflict `where` compares** — see
 * `comparableByIdentity` for who reads it and `upsertWouldWriteNothing` for the comparison itself.
 */
export interface StoredObjectFacts {
  readonly path: string;
  readonly contentHash: string | null;
  readonly sourceVersion: string | null;
  readonly unretrievableCode: string | null;
}

/**
 * A stored row's facts **and when it was last written** — `updated_at` exactly as Postgres holds it,
 * as text, so no rounding on the way to a `Date` can make two writes look like one. Every write of a
 * row moves it (`upsertByIdentity` writes only when something changed), so an equal value means the
 * row was not written in between.
 */
/** Source-visible facts never carry Manifest UUIDs or a database handle. */
export interface ManifestAddress {
  readonly sourceObjectId: string;
  readonly kind: string;
}
export type ManifestRelatedFile = ManifestAddress & StoredObjectFacts;
export type ManifestFlatFile = ManifestRelatedFile & { readonly sizeBytes: number | null };
export interface ManifestFilePageQuery {
  readonly prefix?: string;
  readonly after?: string;
  readonly limit: number;
  readonly kinds?: readonly string[];
  readonly pendingOnly?: boolean;
  readonly orphansOnly?: boolean;
}
export interface ManifestFilePage {
  readonly files: readonly ManifestFlatFile[];
  readonly next: string | undefined;
}
export const MAX_MANIFEST_FACTS = 1024;
export interface ManifestFileFacts extends ManifestRelatedFile {
  readonly children: readonly ManifestRelatedFile[];
  readonly parents: readonly ManifestRelatedFile[];
}

export interface StoredObjectRow extends StoredObjectFacts {
  readonly lastWritten: string;
}

/**
 * **Is this the row as it was found?** Both absent, or both present with every fact and the write
 * stamp equal. The stamp closes the one gap the facts leave: a row written away and back again.
 */
export function sameStoredRow(found: StoredObjectRow | undefined, now: StoredObjectRow | undefined): boolean {
  if (found === undefined || now === undefined) return found === now;
  return (
    found.path === now.path &&
    found.contentHash === now.contentHash &&
    found.sourceVersion === now.sourceVersion &&
    found.unretrievableCode === now.unretrievableCode &&
    found.lastWritten === now.lastWritten
  );
}

interface StoredObjectSqlRow extends Record<string, unknown> {
  readonly source_type: string;
  readonly source_object_id: string;
  readonly kind: string;
  readonly path: string;
  readonly content_hash: string | null;
  readonly source_version: string | null;
  readonly unretrievable_code: string | null;
  readonly last_written: string;
}

function storedObjectRows(rows: readonly StoredObjectSqlRow[]): Map<string, StoredObjectRow> {
  return new Map(
    rows.map((row) => [
      objectIdentityKey({ sourceType: row.source_type, sourceObjectId: row.source_object_id, kind: row.kind }),
      {
        path: row.path,
        contentHash: row.content_hash,
        sourceVersion: row.source_version,
        unretrievableCode: row.unretrievable_code,
        lastWritten: row.last_written,
      },
    ]),
  );
}

/**
 * ⚠⚠ **`upsertByIdentity`'s conflict `where`, asked in TypeScript of a row already in hand**
 *  — `true` means the statement would find the row already right, write nothing and
 * return nothing, so the caller may decline to issue it at all.
 *
 * **It lives here, next to the list it mirrors, and that placement is the whole safeguard.** Two
 * expressions of one rule can drift, and this pair drifting has a specific cost: an object whose row
 * this said was current when the statement would in fact have written it is an object that stops
 * updating, silently and for ever. So the column list below and `wouldChangeTheRow`'s are read
 * together, and `test/manifest-upsert-shortcut.test.ts` runs every arm of both against real rows.
 *
 * The asymmetries are not simplifications — they are the same ones the SQL makes:
 * `unretrievable_reason` is never compared (provider prose, never sent to a Device), `size_bytes` is
 * never compared (a count of the bytes the hash is taken over), a read with **no** version compares
 * nothing about versions (the write leaves the stored one alone), and the delivered arm alone
 * compares the hash (the undeliverable arm's `set` does not touch it).
 */
export function upsertWouldWriteNothing(stored: StoredObjectFacts | undefined, object: EnumeratedObject): boolean {
  // No row is not "already right": it is an insert, which always writes.
  if (stored === undefined) return false;
  if (stored.path !== object.path) return false;
  if (stored.unretrievableCode !== (isDelivered(object) ? null : object.unretrievable.code)) return false;
  if (isDelivered(object) && stored.contentHash !== object.contentHash) return false;
  if (object.version !== undefined && stored.sourceVersion !== object.version) return false;
  return true;
}

export interface ManifestPageOptions {
  readonly limit: number;
  /** The previous page's last `path`. Keyset, never an offset. */
  readonly afterPath?: string;
}

/**
 * **The second half of a Device's scope, as a `where` clause**. A Device
 * token resolves to `{vaultId, connections}`, and `VaultScope` carries only the first — so a
 * Device enrolled against one Connection would otherwise be served every Connection's files by a
 * query that was, technically, correctly tenant-scoped.
 *
 * It is a parameter beside the scope rather than a field inside it because it is not a tenant: the
 * dashboard's session principal has no Source list at all, and reconciliation — which is nobody's
 * request — must see the whole Vault. `"all"` is `undefined`, which drizzle's `and()` drops, so the
 * wildcard costs no SQL.
 *
 * Every call site passes one, because these two reads have no other callers than the three Device
 * routes; when Connections exist the *membership* of a listed id becomes
 * checkable, and that check belongs where `parseConnectionScope` already is, not here.
 */
function withinConnections(connections: ConnectionScope): SQL | undefined {
  return connections === ALL_CONNECTIONS ? undefined : inArray(manifestFiles.connectionId, connections);
}

/**
 * **The third half: a Device's file filters, as a `where` clause** — `fileNamePasses` in SQL
 * [`file-filter.ts`]. A row of a filtered Connection must pass that Connection's filter; rows of any
 * other Connection are untouched. `strpos` over `lower()`, never `LIKE`, so `%` and `_` stay literal;
 * the name is everything after the last `/`, so a folder never matches. `{}` costs no SQL.
 */
function passesFileFilters(fileFilters: FileFilters): SQL | undefined {
  const name = sql`lower(regexp_replace(${manifestFiles.path}, '^.*/', ''))`;
  const contains = (needle: string): SQL => sql`strpos(${name}, lower(${needle})) > 0`;
  return and(
    ...Object.entries(fileFilters).map(([connectionId, filter]) =>
      or(
        ne(manifestFiles.connectionId, connectionId),
        and(
          filter.include?.length ? or(...filter.include.map(contains)) : undefined,
          ...(filter.exclude ?? []).map((needle) => not(contains(needle))),
        ) ?? sql`true`,
      ),
    ),
  );
}

/**
 * `is distinct from` and never `<>`, because every column compared through it is nullable and
 * `null <> 'x'` is `null`, which a `where` reads as *no* — so the one comparison that matters most
 * (a row that has no `unretrievable_code` acquiring one) would be the one it silently declined.
 */
function distinctFrom(column: AnyColumn, value: string | null): SQL {
  return sql`${column} is distinct from ${value}`;
}

export class ManifestFilesRepository {
  /** Invalidate rendering proofs only. Existing hashes, bytes, paths, reasons and ownership survive. */
  async invalidateConverterVersions(scope: VaultScope, connectionId: string): Promise<void> {
    await this.#db.update(manifestFiles).set({ sourceVersion: null })
      .where(and(ownedByVault(manifestFiles, scope), eq(manifestFiles.connectionId, connectionId), isNotNull(manifestFiles.sourceVersion)));
  }
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /** Flat, hard-bounded facts: no recursive ownership walk or whole-Connection inventory. */
  async filePage(scope: VaultScope, connectionId: string, sourceType: string, query: ManifestFilePageQuery): Promise<ManifestFilePage> {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_MANIFEST_FACTS) throw new TypeError("invalid Manifest facts page limit");
    if (query.kinds !== undefined && query.kinds.length > 32) throw new TypeError("too many Manifest fact kinds");
    if (query.prefix !== undefined && (!query.prefix.length || Buffer.byteLength(query.prefix) > 2048)) throw new TypeError("invalid Manifest facts prefix");
    let after: readonly [string, string] | undefined;
    if (query.after !== undefined) {
      try {
        const parsed: unknown = JSON.parse(Buffer.from(query.after, "base64url").toString("utf8"));
        if (!Array.isArray(parsed) || parsed.length !== 2 || parsed.some((v) => typeof v !== "string") || query.after.length > 6000) throw new Error();
        after = parsed as [string, string];
      } catch { throw new TypeError("invalid Manifest facts page cursor"); }
    }
    const rows = await ScopedDatabase.for(this.#db, scope).execute<ManifestFlatFile & Record<string, unknown>>(({ vaultId }) => sql`
      select mf.source_object_id as "sourceObjectId", mf.kind, mf.path, mf.content_hash as "contentHash",
        mf.size_bytes::float8 as "sizeBytes", mf.source_version as "sourceVersion", mf.unretrievable_code as "unretrievableCode"
      from manifest_files mf
      where mf.vault_id = ${vaultId} and mf.connection_id = ${connectionId} and mf.source_type = ${sourceType}
        and ${query.prefix === undefined ? sql`true` : sql`mf.source_object_id like ${query.prefix.replace(/[\\%_]/g, "\\$&") + "%"}`}
        and ${query.kinds === undefined ? sql`true` : query.kinds.length === 1 ? sql`mf.kind = ${query.kinds[0]}` : sql`mf.kind = any(${sql.param([...query.kinds])}::text[])`}
        and ${query.pendingOnly ? sql`mf.source_version is null` : sql`true`}
        and ${query.orphansOnly ? sql`not exists (select 1 from manifest_file_memberships edge where edge.child_file_id = mf.id)` : sql`true`}
        and ${after === undefined ? sql`true` : query.kinds?.length === 1 && after[1] === query.kinds[0]
          ? sql`mf.source_object_id > ${after[0]}` : sql`(mf.source_object_id, mf.kind) > (${after[0]}, ${after[1]})`}
      order by mf.source_object_id, mf.kind limit ${query.limit + 1}
    `);
    const files = rows.slice(0, query.limit);
    const last = files.at(-1);
    return { files, next: rows.length > query.limit && last ? Buffer.from(JSON.stringify([last.sourceObjectId, last.kind])).toString("base64url") : undefined };
  }

  async flatFactsByIdentity(scope: VaultScope, connectionId: string, sourceType: string, addresses: readonly ManifestAddress[]): Promise<ManifestFlatFile[]> {
    if (addresses.length > MAX_MANIFEST_FACTS) throw new TypeError("too many Manifest fact addresses");
    if (!addresses.length) return [];
    return ScopedDatabase.for(this.#db, scope).execute<ManifestFlatFile & Record<string, unknown>>(({ vaultId }) => sql`
      select mf.source_object_id as "sourceObjectId", mf.kind, mf.path, mf.content_hash as "contentHash",
        mf.size_bytes::float8 as "sizeBytes", mf.source_version as "sourceVersion", mf.unretrievable_code as "unretrievableCode"
      from manifest_files mf where mf.vault_id = ${vaultId} and mf.connection_id = ${connectionId} and mf.source_type = ${sourceType}
        and exists (select 1 from unnest(${sql.param(addresses.map((a) => a.sourceObjectId))}::text[],
          ${sql.param(addresses.map((a) => a.kind))}::text[]) as a(object_id, kind)
          where a.object_id = mf.source_object_id and a.kind = mf.kind)
      order by mf.source_object_id, mf.kind
    `);
  }

  async isOwned(scope: VaultScope, connectionId: string, identity: ObjectIdentity): Promise<boolean> {
    const ids = await this.#idsByIdentity(scope, connectionId, [identity]);
    const id = ids.get(objectIdentityKey(identity));
    if (id === undefined) return false;
    const rows = await this.#db.select({ id: manifestFileMemberships.parentFileId }).from(manifestFileMemberships)
      .where(eq(manifestFileMemberships.childFileId, id)).limit(1);
    return rows.length > 0;
  }

  /**
   * **The upsert, keyed on identity.** One statement, and both of the table's unique constraints
   * do their separate jobs through it:
   *
   * - The conflict target is `(vault_id, connection_id, source_type, source_object_id, kind)` — the
   *   object's **identity**. A retitled object therefore arrives with the same identity and a
   *   different `path`, collides, and **updates the row it found**: one row, the new path, the old
   *   path gone. That is the prototype's `store.js:1584-1600` branch, kept deliberately, and it is
   *   what stops a rename reading as delete-plus-create on somebody's disk.
   * - `(vault_id, path)` is *not* a conflict target and must never become one. A **different**
   *   object claiming a taken path finds no identity conflict, inserts, and violates that unique
   *   index — a loud `23505` instead of a silent overwrite. The prototype fell back to
   *   `ON CONFLICT (vault_id, path)` (`store.js:1310`) and thereby made the collision quiet; the
   *   absence of that fallback here is the decision.
   *
   * `connection_id` is part of identity, so the same provider object reached through two
   * Connections is two files — correct: they are two grants, and revoking one may not delete the
   * other's copy.
   *
   * ## ⚠ It returns `undefined` when the row it found was already right
   *
   * The conflict branch carries a `where`, so a re-read that produces a byte-identical object
   * writes **nothing** and `returning` yields no row. That absence is the caller's evidence, and
   * `ReconciliationService` is built on it: `manifest_version` must move when the Manifest moved
   * and not when a read merely happened, because a Device compares the version for equality and
   * re-pages the whole Manifest on any change. Without the `where`, twenty minutes
   * of Gmail autosaves on one thread are twenty-six re-fetches that re-render identical markdown,
   * upsert it, and bump the version once per pulse for a file nobody touched.
   *
   * `updated_at` therefore stops advancing on a no-op write, which is the honest reading of the
   * column: nothing was updated.
   *
   * ## ⚠ `source_version` is written only by a read that has one
   *
   * A census stamps every object it fetched with the `version` the census named it at; an ordinary
   * enumerating read and every addressed repair have none to offer and pass `undefined`. Those two
   * cases must not be the same statement: writing `null` for *I have no version* would **erase** the
   * version a census stored, so the next census would call the object changed and fetch it again —
   * and a Device reporting one Buffer miss would silently cost a re-fetch of that object on every
   * later read. So the column joins the `content` pocket's discipline exactly: absent from the write
   * when the read has nothing to say, left alone on conflict, and null on insert because a row nobody
   * has censused genuinely has no version.
   */
  async upsertByIdentity(
    scope: VaultScope,
    connectionId: string,
    object: EnumeratedObject,
  ): Promise<ManifestFileRow | undefined> {
    const now = new Date();
    // ⚠ **An undeliverable object never touches the content columns**. On an insert they are null because there is nothing to write; on a conflict they
    // are *left alone*, which is the decision worth reading twice.
    //
    // A Google Doc that synced happily for a year and then grew past Drive's 10 MB export cap keeps
    // the hash and the size of the last version we really did produce. Nulling them would be a
    // second, quieter version of the failure this outcome exists to end: the row would drop out of
    // the Device's Manifest page, the Device's cleanup would call the local file an orphan, and a
    // document that still exists at Google would be deleted off somebody's disk because we stopped
    // being able to re-export it. Keeping the last known content identity means the Device sees no
    // change, keeps its copy, and the `unretrievable_reason` beside it is what tells a person — and
    // `POST /api/device/prepare` — that a fresh copy is not coming.
    //
    // A delivered read **clears** the reason for the same reason: the object became retrievable
    // again, and a stale explanation would answer `gone` for a file whose bytes are in the Buffer.
    const content = isDelivered(object)
      ? { contentHash: object.contentHash, sizeBytes: object.sizeBytes, unretrievableReason: null, unretrievableCode: null }
      : { unretrievableReason: object.unretrievable.detail, unretrievableCode: object.unretrievable.code };

    // See the doc comment: an empty pocket is *this read has no version to offer*, which on conflict
    // leaves the stored one alone. It is spread into both the insert and the `set` so that the one
    // read that does have a version writes it in either branch.
    const version = object.version === undefined ? {} : { sourceVersion: object.version };

    // **What "the row would change" means, one column at a time.** The list mirrors the `set`
    // below exactly, and is compared against the *values being written* rather than against
    // `excluded`: `excluded` holds the **insert**'s values, and on the undeliverable arm the insert
    // omits the content columns while the `set` deliberately leaves them alone — so an `excluded`
    // comparison would report a change on every repeat read of the same oversized document.
    //
    // - `path` — a retitled object keeps its identity and moves, which is an instruction a Device
    //   has to act on even though not one byte of the file changed.
    // - `unretrievable_code` — the verdict, and the only half of the explanation a Device is given.
    //   `unretrievable_reason` is deliberately **not** compared: it is the provider's own prose, it
    //   never leaves the server, and a reworded sentence behind an unchanged verdict is not a
    //   Manifest anybody has to re-page. Its *nullness* moves with the code's by the table's check
    //   constraint, so an explanation appearing or vanishing is caught by the column beside it.
    // - `content_hash` — only on the delivered arm, since only that arm writes it. `size_bytes` is
    //   not compared because it is a count of the same bytes the hash is taken over, and cannot
    //   move without it.
    //
    // - ⚠ `source_version` — and it is the one entry here that is **not** about what a Device sees. It has to be in the list anyway, and the reason is a loop rather than a
    //   nicety: a census that named a new version for an object whose rendered bytes are identical
    //   has to *store* that version, or the next census computes the same difference, fetches the
    //   same object, renders the same bytes and stores nothing — forever, at one provider call per
    //   object per pulse. So a version-only change does write the row, does count as `changed`, and
    //   does therefore bump `manifest_version` for a file that did not move. That cost is real and
    //   it is the plugin's to avoid: a version whose inputs are not properties of the rendered file
    //   is the first way `CensusEntry`'s law can be broken, and it is why Gmail subtracts
    //   `drafts.list` from its digest rather than paying this every autosave.
    const wouldChangeTheRow = [
      distinctFrom(manifestFiles.path, object.path),
      distinctFrom(manifestFiles.unretrievableCode, content.unretrievableCode),
      ...(isDelivered(object) ? [distinctFrom(manifestFiles.contentHash, object.contentHash)] : []),
      ...(object.version === undefined ? [] : [distinctFrom(manifestFiles.sourceVersion, object.version)]),
    ];

    const rows = await this.#db
      .insert(manifestFiles)
      .values({
        id: newUuidV7(),
        vaultId: vaultIdFor(scope),
        connectionId,
        path: object.path,
        kind: object.kind,
        sourceType: object.sourceType,
        sourceObjectId: object.sourceObjectId,
        ...content,
        ...version,
      })
      .onConflictDoUpdate({
        target: [
          manifestFiles.vaultId,
          manifestFiles.connectionId,
          manifestFiles.sourceType,
          manifestFiles.sourceObjectId,
          manifestFiles.kind,
        ],
        set: {
          path: object.path,
          updatedAt: now,
          ...content,
          ...version,
        },
        setWhere: or(...wouldChangeTheRow),
      })
      .returning();
    return rows[0];
  }

  /**
   * ⚠⚠ **The stored side of the four columns `upsertByIdentity`'s `setWhere` compares, for the
   * objects one read offered**.
   *
   * `reconcile` holds the Connection's exclusive row lock across everything it does, and it upserted
   * **once per object**. For an `alwaysFull` Source that is the whole corpus on every pulse: a
   * 5 000-series Connection ran 5 000 sequential statements inside one transaction every ~45 seconds,
   * and `POST /api/dashboard/connections/:id/disconnect` — whose first statement is that same lock — waited
   * behind all of them, with no `lock_timeout` configured anywhere to bound the wait. The lock was
   * sized in wave 1 against two **census** Sources, whose `objects` is only what changed.
   *
   * This is the pre-read that lets the service skip the statements that would have written nothing.
   * It is deliberately **not** the whole slice: the parallel-array `unnest` join is the same idiom
   * `deleteAbsentFromConnection` uses, so the read costs three bound parameters and returns at most
   * one row per offered object — an incremental read of two objects against a 50 000-object
   * Connection reads two rows, not fifty thousand.
   *
   * It reads no `id` and no `size_bytes`: the caller compares and never writes, and `size_bytes`
   * cannot move without the hash it is a count of. `unretrievable_reason` is absent for the reason
   * `upsertByIdentity` does not compare it — it is provider prose that never leaves the server.
   */
  async comparableByIdentity(
    scope: VaultScope,
    connectionId: string,
    offered: readonly ObjectIdentity[],
  ): Promise<Map<string, StoredObjectRow>> {
    if (offered.length === 0) return new Map();
    const rows = await ScopedDatabase.for(this.#db, scope).execute<StoredObjectSqlRow>(
      ({ vaultId }) => sql`
        select mf.source_type, mf.source_object_id, mf.kind, mf.path, mf.content_hash,
               mf.source_version, mf.unretrievable_code, mf.updated_at::text as last_written
        from manifest_files mf
        where mf.vault_id = ${vaultId}
          and mf.connection_id = ${connectionId}
          and exists (
            select 1
            from unnest(
              ${sql.param(offered.map((object) => object.sourceType))}::text[],
              ${sql.param(offered.map((object) => object.sourceObjectId))}::text[],
              ${sql.param(offered.map((object) => object.kind))}::text[]
            ) as o(source_type, source_object_id, kind)
            where o.source_type = mf.source_type
              and o.source_object_id = mf.source_object_id
              and o.kind = mf.kind
          )
      `,
    );
    return storedObjectRows(rows);
  }

  /**
   * **Who holds each of these paths in the Vault now**, keyed by path. A portion never deletes, so an
   * object moving onto a path another row still holds would raise `23505` and fail the read; this is
   * the one pre-read that lets the portion leave it to the final land instead.
   */
  async holdersOfPaths(
    scope: VaultScope,
    paths: readonly string[],
  ): Promise<Map<string, { readonly connectionId: string; readonly key: string }>> {
    if (paths.length === 0) return new Map();
    const rows = await this.#db
      .select({
        path: manifestFiles.path,
        connectionId: manifestFiles.connectionId,
        sourceType: manifestFiles.sourceType,
        sourceObjectId: manifestFiles.sourceObjectId,
        kind: manifestFiles.kind,
      })
      .from(manifestFiles)
      .where(and(ownedByVault(manifestFiles, scope), inArray(manifestFiles.path, [...paths])));
    return new Map(rows.map((row) => [row.path, { connectionId: row.connectionId, key: objectIdentityKey(row) }]));
  }

  /**
   * ⚠⚠ **An object and its owned children, as they are now — before addressed provider work**. `ReconciliationService.reconcile` compares them, under the
   * Connection's lock, with the rows it is about to write, and an addressed read writes no row that
   * changed in between: a pass that landed a newer render while the repair was reading wins. Every
   * kind plus direct children, so exact missing-parent retirement also protects child/ownership races.
   */
  async rowsOfObject(
    scope: VaultScope,
    connectionId: string,
    object: { readonly sourceType: string; readonly sourceObjectId: string },
  ): Promise<Map<string, StoredObjectRow>> {
    const rows = await ScopedDatabase.for(this.#db, scope).execute<StoredObjectSqlRow>(
      ({ vaultId }) => sql`
        select mf.source_type, mf.source_object_id, mf.kind, mf.path, mf.content_hash,
               mf.source_version, mf.unretrievable_code, mf.updated_at::text as last_written
        from manifest_files mf
        where mf.vault_id = ${vaultId}
          and mf.connection_id = ${connectionId}
          and mf.source_type = ${object.sourceType}
          and (mf.source_object_id = ${object.sourceObjectId} or exists (
            select 1 from manifest_file_memberships edge join manifest_files parent on parent.id = edge.parent_file_id
            where edge.child_file_id = mf.id and parent.vault_id = ${vaultId}
              and parent.connection_id = ${connectionId} and parent.source_type = ${object.sourceType}
              and parent.source_object_id = ${object.sourceObjectId}
          ))
      `,
    );
    return storedObjectRows(rows);
  }

  /** Resolve only this episode's scoped identities; no UUID reaches a Source. */
  async #idsByIdentity(scope: VaultScope, connectionId: string, identities: readonly ObjectIdentity[]): Promise<Map<string, string>> {
    const ids = new Map<string, string>();
    for (let start = 0; start < identities.length; start += 128) {
      const batch = identities.slice(start, start + 128);
      const rows = await ScopedDatabase.for(this.#db, scope).execute<ObjectIdentity & { id: string; [key: string]: unknown }>(
        ({ vaultId }) => sql`
          select id, source_type as "sourceType", source_object_id as "sourceObjectId", kind
          from manifest_files mf where mf.vault_id = ${vaultId} and mf.connection_id = ${connectionId}
          and exists (select 1 from unnest(
            ${sql.param(batch.map((a) => a.sourceType))}::text[],
            ${sql.param(batch.map((a) => a.sourceObjectId))}::text[],
            ${sql.param(batch.map((a) => a.kind))}::text[]
          ) as a(source_type, object_id, kind)
          where a.source_type = mf.source_type and a.object_id = mf.source_object_id and a.kind = mf.kind)
        `,
      );
      for (const row of rows) ids.set(objectIdentityKey(row), row.id);
    }
    return ids;
  }

  /** Called only under the Connection episode lock; partial additions never remove old edges. */
  async writeMemberships(
    scope: VaultScope,
    connectionId: string,
    memberships: readonly FileMembership[],
    replaceParents: readonly ObjectIdentity[] = [],
    allowMissing = false,
  ): Promise<void> {
    const ids = await this.#idsByIdentity(scope, connectionId, [
      ...replaceParents, ...memberships.flatMap((edge) => [edge.parent, edge.child]),
    ]);
    for (let start = 0; start < replaceParents.length; start += 128) {
      const parents = replaceParents.slice(start, start + 128).map((parent) => {
        const id = ids.get(objectIdentityKey(parent));
        if (id === undefined) throw new Error("membership parent is absent from the guarded scope");
        return id;
      });
      await this.#db.delete(manifestFileMemberships).where(inArray(manifestFileMemberships.parentFileId, parents));
    }
    for (let start = 0; start < memberships.length; start += 128) {
      const values = memberships.slice(start, start + 128).flatMap((edge) => {
        if (edge.parent.sourceType !== edge.child.sourceType || objectIdentityKey(edge.parent) === objectIdentityKey(edge.child)) {
          throw new Error("membership endpoints must be distinct files in the same Source");
        }
        const parentFileId = ids.get(objectIdentityKey(edge.parent));
        const childFileId = ids.get(objectIdentityKey(edge.child));
        if (parentFileId === undefined || childFileId === undefined) {
          if (allowMissing) return [];
          throw new Error("membership endpoint is absent from the guarded scope");
        }
        return [{ parentFileId, childFileId }];
      });
      if (values.length) await this.#db.insert(manifestFileMemberships).values(values).onConflictDoNothing();
    }
  }

  async settleVersion(scope: VaultScope, connectionId: string, parent: ObjectIdentity, version: string): Promise<void> {
    await this.#db.update(manifestFiles).set({ sourceVersion: version, updatedAt: new Date() }).where(and(
      ownedByVault(manifestFiles, scope), eq(manifestFiles.connectionId, connectionId),
      eq(manifestFiles.sourceType, parent.sourceType), eq(manifestFiles.sourceObjectId, parent.sourceObjectId), eq(manifestFiles.kind, parent.kind),
    ));
  }

  /** Lazy scoped facts, including pending/reset rows and their ownership relations. */
  async factsByIdentity(
    scope: VaultScope,
    connectionId: string,
    sourceType: string,
    addresses: readonly ManifestAddress[],
  ): Promise<ManifestFileFacts[]> {
    const result: ManifestFileFacts[] = [];
    for (let start = 0; start < addresses.length; start += 128) {
      const batch = addresses.slice(start, start + 128);
      const rows = await ScopedDatabase.for(this.#db, scope).execute<ManifestRelatedFile & { id: string; [key: string]: unknown }>(
        ({ vaultId }) => sql`
          select mf.id, mf.source_object_id as "sourceObjectId", mf.kind,
            mf.path, mf.content_hash as "contentHash", mf.source_version as "sourceVersion",
            mf.unretrievable_code as "unretrievableCode"
          from manifest_files mf
          where mf.vault_id = ${vaultId} and mf.connection_id = ${connectionId}
            and mf.source_type = ${sourceType} and exists (
              select 1 from unnest(${sql.param(batch.map((a) => a.sourceObjectId))}::text[],
                ${sql.param(batch.map((a) => a.kind))}::text[]) as a(object_id, kind)
              where a.object_id = mf.source_object_id and a.kind = mf.kind
            )
          order by mf.source_object_id, mf.kind
        `,
      );
      const facts = new Map(rows.map(({ id, ...row }) => [id, { ...row, children: [] as ManifestRelatedFile[], parents: [] as ManifestRelatedFile[] }]));
      for (const direction of ["children", "parents"] as const) {
        if (facts.size === 0) continue;
        const ownerColumn = direction === "children" ? sql`edge.parent_file_id` : sql`edge.child_file_id`;
        const relatedColumn = direction === "children" ? sql`edge.child_file_id` : sql`edge.parent_file_id`;
        let after: { parentFileId: string; childFileId: string } | undefined;
        for (;;) {
          const page = await ScopedDatabase.for(this.#db, scope).execute<ManifestRelatedFile & { parentFileId: string; childFileId: string; ownerId: string; [key: string]: unknown }>(
            ({ vaultId }) => sql`
              select edge.parent_file_id as "parentFileId", edge.child_file_id as "childFileId",
                ${ownerColumn} as "ownerId", related.source_object_id as "sourceObjectId", related.kind,
                related.path, related.content_hash as "contentHash", related.source_version as "sourceVersion",
                related.unretrievable_code as "unretrievableCode"
              from manifest_file_memberships edge join manifest_files related on related.id = ${relatedColumn}
              where ${ownerColumn} = any(${sql.param([...facts.keys()])}::uuid[])
                and related.vault_id = ${vaultId} and related.connection_id = ${connectionId} and related.source_type = ${sourceType}
                and ${after === undefined ? sql`true` : sql`(edge.parent_file_id, edge.child_file_id) > (${after.parentFileId}::uuid, ${after.childFileId}::uuid)`}
              order by edge.parent_file_id, edge.child_file_id limit 128
            `,
          );
          for (const { ownerId, parentFileId, childFileId, ...related } of page) {
            facts.get(ownerId)?.[direction].push(related);
            after = { parentFileId, childFileId };
          }
          if (page.length < 128) break;
        }
      }
      for (const fact of facts.values()) {
        for (const direction of ["children", "parents"] as const) {
          fact[direction].sort((a, b) => a.sourceObjectId.localeCompare(b.sourceObjectId) || a.kind.localeCompare(b.kind));
        }
        result.push(fact);
      }
    }
    return result;
  }

  /** Projected ownerless children after guarded parent/edge changes, within this transaction. */
  async orphanedChildren(scope: VaultScope, connectionId: string, candidates: readonly ObjectIdentity[]): Promise<ObjectIdentity[]> {
    const orphaned: ObjectIdentity[] = [];
    for (let start = 0; start < candidates.length; start += 128) {
      const batch = candidates.slice(start, start + 128);
      orphaned.push(...await ScopedDatabase.for(this.#db, scope).execute<ObjectIdentity & Record<string, unknown>>(
        ({ vaultId }) => sql`
          select mf.source_type as "sourceType", mf.source_object_id as "sourceObjectId", mf.kind
          from manifest_files mf where mf.vault_id = ${vaultId} and mf.connection_id = ${connectionId}
            and exists (select 1 from unnest(
              ${sql.param(batch.map((item) => item.sourceType))}::text[],
              ${sql.param(batch.map((item) => item.sourceObjectId))}::text[],
              ${sql.param(batch.map((item) => item.kind))}::text[]
            ) as wanted(source_type, object_id, kind)
            where wanted.source_type = mf.source_type and wanted.object_id = mf.source_object_id and wanted.kind = mf.kind)
            and not exists (select 1 from manifest_file_memberships edge where edge.child_file_id = mf.id)
        `,
      ));
    }
    return orphaned;
  }

  /** Bounded local evidence; output suffix is authorized only for this transition. */
  async savedHtmlCandidates(scope: VaultScope, connectionId: string, sourceType: string, limit = 128): Promise<ObjectIdentity[]> {
    return ScopedDatabase.for(this.#db, scope).execute<ObjectIdentity & Record<string, unknown>>(({ vaultId }) => sql`
      select source_type as "sourceType", source_object_id as "sourceObjectId", kind
      from manifest_files where vault_id = ${vaultId} and connection_id = ${connectionId} and source_type = ${sourceType}
        and path ~* '(^|/)[^/]*[.]html$'
      order by source_type, source_object_id, kind limit ${limit}
    `);
  }

  async deleteByIdentity(scope: VaultScope, connectionId: string, object: ObjectIdentity): Promise<number> {
    const rows = await this.#db.delete(manifestFiles).where(and(
      ownedByVault(manifestFiles, scope), eq(manifestFiles.connectionId, connectionId),
      eq(manifestFiles.sourceType, object.sourceType), eq(manifestFiles.sourceObjectId, object.sourceObjectId),
      eq(manifestFiles.kind, object.kind),
    )).returning({ id: manifestFiles.id });
    return rows.length;
  }

  /**
   * **What did not come back is deleted**  — the destructive half of reconciliation,
   * scoped to one Connection's slice and to nothing wider.
   *
   * Raw SQL through `ScopedDatabase`, which refuses to run a statement that never mentioned the
   * scope. The alternative — read the slice, diff in
   * TypeScript, delete by id — was rejected: it reads every row of a Connection into memory to
   * decide a set difference the database can compute, and it puts the decision two round trips
   * away from the delete, where a concurrent write fits.
   *
   * The kept set is an **`ObjectIdentity[]` and not an `EnumeratedObject[]`**:
   * the statement reads exactly the three columns that type carries, so asking for a whole object
   * was asking for a `path` and a hash it never looks at. See `ObjectIdentity` for why the
   * difference is about to matter rather than merely being tidy.
   *
   * The kept set arrives as **three parallel arrays** rather than a row-value `NOT IN` list, so the
   * statement has three bound parameters whatever the enumeration's size — a 1 800-object mailbox
   * does not produce a 1 800-tuple SQL text. Each one goes through `sql.param`, because a bare
   * `${array}` in drizzle's template is **spread into one placeholder per element**: the statement
   * then has 1 800 `$n`s and Postgres reads the first as a malformed array literal.
   *
   * **Only this method is allowed to be empty-set-destructive**, and that is deliberate: a
   * completed full enumeration that returned zero objects genuinely means the Connection has no
   * files, and refusing to delete then would be the accretion this ADR exists to end. The caller
   * that must *not* reach here is the one holding a partial read, and that check lives at the
   * service's gates, one level up, where all three gates are written together.
   */
  async deleteAbsentFromConnection(
    scope: VaultScope,
    connectionId: string,
    kept: readonly ObjectIdentity[],
  ): Promise<number> {
    const rows = await ScopedDatabase.for(this.#db, scope).execute<{ id: string }>(
      ({ vaultId }) => sql`
        delete from manifest_files mf
        where mf.vault_id = ${vaultId}
          and mf.connection_id = ${connectionId}
          and not exists (
            select 1
            from unnest(
              ${sql.param(kept.map((object) => object.sourceType))}::text[],
              ${sql.param(kept.map((object) => object.sourceObjectId))}::text[],
              ${sql.param(kept.map((object) => object.kind))}::text[]
            ) as k(source_type, source_object_id, kind)
            where k.source_type = mf.source_type
              and k.source_object_id = mf.source_object_id
              and k.kind = mf.kind
          )
        returning mf.id
      `,
    );
    return rows.length;
  }

  /**
   * ⚠ **What the census diffs against — the version stored beside every object this Connection has
   * landed**.
   *
   * The reader nobody named. Without this method a census finds every **new** object and every
   * **absent** one and **never a changed one**, which is a Connection that quietly stops updating. the exact failure the census was built to prevent, arriving through the census.
   *
   * **The whole Connection in one statement, not a version per object.** A census names the corpus,
   * so the alternative is one `select` per entry — 50 000 round trips for a large mailbox against
   * one. It is `id`-free and `path`-free on purpose: four text columns, for rows the caller is about
   * to compare and not to write. The runtime keys them for its diff and hands the same list to the
   * census.
   *
   * **A row with a null version is left out, because it means what an absent row means**: an object
   * the Manifest does not hold is new, and one it holds with no version was never censused [see
   * `manifest_files.source_version`]. Both compare unequal to every version a census can name, so
   * both are fetched — the direction the version law requires, since a version may over-report
   * change and may never under-report it.
   */
  /** Stored scope identities include pending/NULL and explained rows; this is not a fresh census. */
  async identitiesByConnection(scope: VaultScope, connectionId: string, sourceType: string): Promise<ObjectIdentity[]> {
    return this.#db.select({ sourceType: manifestFiles.sourceType, sourceObjectId: manifestFiles.sourceObjectId, kind: manifestFiles.kind })
      .from(manifestFiles).where(and(ownedByVault(manifestFiles, scope), eq(manifestFiles.connectionId, connectionId), eq(manifestFiles.sourceType, sourceType)));
  }

  async versionsByIdentity(scope: VaultScope, connectionId: string, sourceType: string): Promise<CensusRecord[]> {
    const rows = await this.#db
      .select({
        sourceType: manifestFiles.sourceType,
        sourceObjectId: manifestFiles.sourceObjectId,
        kind: manifestFiles.kind,
        version: manifestFiles.sourceVersion,
      })
      .from(manifestFiles)
      .where(
        and(
          ownedByVault(manifestFiles, scope),
          eq(manifestFiles.connectionId, connectionId),
          eq(manifestFiles.sourceType, sourceType),
        ),
      );

    return rows.flatMap((row) => (row.version === null ? [] : [{ ...row, version: row.version }]));
  }

  /**
   * **The `disconnected` purge**. Unconditional: the
   * `deleteExportedData !== false` opt-out the prototype carried (`app.js:3541`) does not survive,
   * so there is no flag parameter here and none should be added.
   *
   * This is the seam it calls.
   *
   * Returns the deleted rows' content hashes, one per row (`null` for a row with no content
   * identity), so the purge can expire exactly the objects these rows named.
   */
  async deleteByConnection(scope: VaultScope, connectionId: string): Promise<(string | null)[]> {
    const rows = await this.#db
      .delete(manifestFiles)
      .where(and(ownedByVault(manifestFiles, scope), eq(manifestFiles.connectionId, connectionId)))
      .returning({ contentHash: manifestFiles.contentHash });
    return rows.map((row) => row.contentHash);
  }

  /**
   * One page of the Manifest, keyset-paginated by `path` — four fields, and no total.
   *
   * **The projection is the privacy boundary.** `source_type`, `source_object_id` and
   * `connection_id` are the server's, and they are absent from this `select` rather
   * than deleted from a row somewhere above it: there is no object in this method that ever held
   * them, so no later refactor can leak one by forgetting a `delete`.
   *
   * ## ⚠ A row with no content identity is not on this page
   *
   * `content_hash is not null` is the one filter here, and it is not a privacy rule — it is what
   * this page *is*. A Manifest line is a **delivery instruction**: `path` says where the file goes
   * and `content_hash` is the diff key a Device decides by, so a line with no hash is an
   * instruction with the operative half missing. The wire type says so too — `content_hash` is
   * `z.string().min(1)`, required, because *"this schema describes one server, and a field it
   * always sends is not optional"* [`@moat8/contract`, `manifestLineSchema`].
   *
   * Which leaves the question the ninth outcome asks: an object we listed and will never be handed
   * has a path and a kind and no hash, so **where does a person see it?** Not here, and not by
   * inventing a hash for it either — the sentinel would be compared against a real one, and would
   * be a diff key for content that does not exist. It is seen at
   * **`POST /api/device/prepare`, which answers `gone` for it**, in the
   * read's log line every pulse, and in the row itself, which reconciliation now keeps rather than
   * deleting. The object is *visible and undeliverable* rather than *silently absent*, and the
   * difference between those two is the whole of what this outcome bought.
   *
   * **A row that carries both** — a hash from a version we really did deliver, beside the reason no
   * newer one is coming — stays on the page, and that is deliberate. Dropping it would make a
   * Device's cleanup treat a file that still exists at the provider as an orphan and delete the
   * user's copy of it, which is the vendor defect this whole outcome exists to refuse.
   */
  // `fileFilters` trails with a `{}` default in these four reads only so the callers that have no
  // Device (reconciliation tests, the Buffer sweep) keep their shape; every Device route passes it.
  /** Same visibility as page(); project navigation in SQL so bytes and ordinary new leaves are irrelevant. */
  async instructionDirectories(
    scope: VaultScope, connections: ConnectionScope, fileFilters: FileFilters,
    catalogs: readonly { sourceType: string; pathDepth: number; kinds: readonly string[] }[] = [],
    excluded: readonly (ObjectIdentity & { readonly connectionId: string })[] = [],
  ): Promise<{ connectionId: string; directory: string; catalogPath: string | null }[]> {
    const clauses = catalogs.map((catalog) => {
      if (!Number.isInteger(catalog.pathDepth) || catalog.pathDepth < 2 || catalog.pathDepth > 16 || catalog.kinds.length === 0) {
        throw new Error("invalid instruction catalog visibility declaration");
      }
      return sql`when ${manifestFiles.sourceType} = ${catalog.sourceType} and ${inArray(manifestFiles.kind, [...catalog.kinds])}
        then array_to_string((string_to_array(${manifestFiles.path}, '/'))[1:${catalog.pathDepth}], '/')`;
    });
    return this.#db.selectDistinct({
      connectionId: manifestFiles.connectionId,
      directory: sql<string>`split_part(${manifestFiles.path}, '/', 1) || '/' || split_part(${manifestFiles.path}, '/', 2)`,
      catalogPath: clauses.length === 0 ? sql<null>`null` : sql<string | null>`case ${sql.join(clauses, sql` `)} else null end`,
    }).from(manifestFiles).where(and(
      ownedByVault(manifestFiles, scope), withinConnections(connections), passesFileFilters(fileFilters),
      isNotNull(manifestFiles.contentHash),
      excluded.length === 0 ? undefined : not(or(...excluded.map((object) => and(
        eq(manifestFiles.connectionId, object.connectionId), eq(manifestFiles.sourceType, object.sourceType),
        eq(manifestFiles.kind, object.kind), eq(manifestFiles.sourceObjectId, object.sourceObjectId),
      )))!),
    )).limit(4097);
  }

  async page(
    scope: VaultScope,
    connections: ConnectionScope,
    options: ManifestPageOptions,
    fileFilters: FileFilters = {},
  ): Promise<ManifestLine[]> {
    const rows = await this.#db
      .select({
        path: manifestFiles.path,
        contentHash: manifestFiles.contentHash,
        sizeBytes: manifestFiles.sizeBytes,
        kind: manifestFiles.kind,
      })
      .from(manifestFiles)
      .where(
        and(
          ownedByVault(manifestFiles, scope),
          withinConnections(connections),
          passesFileFilters(fileFilters),
          isNotNull(manifestFiles.contentHash),
          options.afterPath === undefined ? undefined : gt(manifestFiles.path, options.afterPath),
        ),
      )
      .orderBy(asc(manifestFiles.path))
      .limit(options.limit);

    // The `where` above is what makes this true; the cast is not a claim, it is drizzle's column
    // type — which cannot know about the filter — being told what the filter guarantees.
    return rows as ManifestLine[];
  }

  /**
   * The row at a path, or `undefined`. What `POST /api/device/prepare` answers `gone` from
   * and what `GET /api/device/files/download` routes on.
   *
   * The whole row, not the four public fields: the caller needs `content_hash` to reach the Buffer
   * and the identity tuple to name the unit of preparation. Nothing in it reaches a Device — the
   * two callers pick fields out by hand, and the Manifest listing above is the only projection a
   * Device ever sees.
   */
  async findByPath(
    scope: VaultScope,
    connections: ConnectionScope,
    path: string,
    fileFilters: FileFilters = {},
  ): Promise<ManifestFileRow | undefined> {
    const rows = await this.#db
      .select()
      .from(manifestFiles)
      .where(
        and(
          ownedByVault(manifestFiles, scope),
          withinConnections(connections),
          passesFileFilters(fileFilters),
          eq(manifestFiles.path, path),
        ),
      )
      .limit(1);
    return rows[0];
  }

  /**
   * **How many rows this Device is owed** — the denominator of "delivered", computed here rather
   * than accepted from the Device.
   *
   * ⚠ **The `where` is `page()`'s, deliberately and to the letter.** A Device's report carries its
   * own `listed`, but that number is *how much of the Manifest it managed to page through*, not how
   * much there is: a paginator that stopped at 900 of 1000 and wrote all 900 to disk reports a
   * hundred per cent while a tenth of the Vault is missing — and reports it in the reassuring
   * direction. The only number that can contradict the Device is one taken from the same query that
   * serves it, which is why this method sits beside `page()` and shares `withinConnections` rather
   * than restating the rule.
   *
   * `count(*)` in the database and not `rows.length`: this runs on a pulse, and a Vault of five
   * thousand rows would otherwise cross the wire every forty-five seconds to be counted here —
   * the mistake `countByConnection` beside it already documents.
   */
  async countVisibleForDevice(
    scope: VaultScope,
    connections: ConnectionScope,
    fileFilters: FileFilters = {},
  ): Promise<number> {
    const rows = await this.#db
      .select({ total: sql<number>`count(*)::int` })
      .from(manifestFiles)
      .where(
        and(
          ownedByVault(manifestFiles, scope),
          withinConnections(connections),
          passesFileFilters(fileFilters),
          isNotNull(manifestFiles.contentHash),
        ),
      );
    return rows[0]?.total ?? 0;
  }

  /**
   * **Everything this Device's Connections hold, refusals included** — the denominator of "how much
   * of the corpus is actually on the person's disk" [T6].
   *
   * The difference from {@link countVisibleForDevice} is one predicate and the whole meaning: that
   * one counts what the server *managed to fetch*, this one counts what it *found*. A file the
   * Source refused is in this number and not in the other, which is why the two shares differ
   * exactly by the refusals — and why this one never reaches a hundred per cent while a Source is
   * refusing something. That is the honest answer, not a defect: a document Drive will not export
   * is not on the person's disk, however healthy our delivery is.
   */
  async countAllForDevice(
    scope: VaultScope,
    connections: ConnectionScope,
    fileFilters: FileFilters = {},
  ): Promise<number> {
    const rows = await this.#db
      .select({ total: sql<number>`count(*)::int` })
      .from(manifestFiles)
      .where(
        and(ownedByVault(manifestFiles, scope), withinConnections(connections), passesFileFilters(fileFilters)),
      );
    return rows[0]?.total ?? 0;
  }

  async countInConnection(scope: VaultScope, connectionId: string): Promise<number> {
    const rows = await this.#db
      .select({ id: manifestFiles.id })
      .from(manifestFiles)
      .where(and(ownedByVault(manifestFiles, scope), eq(manifestFiles.connectionId, connectionId)));
    return rows.length;
  }

  /**
   * **Every Connection's file count in one statement**.
   *
   * A `group by` rather than N calls to `countInConnection`, and rather than that method's
   * count-the-returned-rows shape: this one is read on every poll of every open dashboard tab, so returning a row per *file* to count them in TypeScript would move a Vault's whole
   * Manifest across the wire every 45 seconds. `countInConnection`'s shape is fine where it is —
   * one Connection, called from tests — and is left alone.
   *
   * A Connection with no files is **absent from the map**, not zero: the caller has the Connection
   * list already and reads a missing key as `0`. Emitting a zero row would need a join from
   * `connections`, which is a second table this method has no business knowing about.
   */
  async countByConnection(scope: VaultScope): Promise<Map<string, number>> {
    const rows = await this.#db
      .select({ connectionId: manifestFiles.connectionId, files: count() })
      .from(manifestFiles)
      .where(ownedByVault(manifestFiles, scope))
      .groupBy(manifestFiles.connectionId);
    return new Map(rows.map((row) => [row.connectionId, Number(row.files)]));
  }
}
