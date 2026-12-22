import { and, eq, notExists, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { type BufferObjectRow, bufferObjects } from "./buffer-objects.table.js";
import { manifestFiles } from "./manifest-files.table.js";

/**
 * The Delivery Buffer's rows, per Vault. The **cross-Vault** half — the retention sweep, which is
 * cron's and has no principal to mint a scope from — lives in
 * [`unscoped/buffer-sweep.repository.ts`](./unscoped/buffer-sweep.repository.ts), where the path
 * declares the exception.
 *
 * **Nothing here writes to `manifest_files`, and nothing there does either.** That separation is
 * the entire reason the Buffer became its own table  — the prototype's purge blanked
 * `storage_key` on the artifact row, which is why its first measurement pass was fooled by counting
 * NULLs. The one query below that *reads* `manifest_files` is `expireUnreferenced`, and reading is
 * the direction that was always allowed: liveness is a `NOT EXISTS`, not a maintained counter.
 */

/**
 * The bucket key of one object. **Content-addressed and Vault-prefixed.** Content-addressed so
 * storage-level dedup survives (several files may share one object) and so a key can be re-derived
 * from a row rather than only recorded in one; Vault-prefixed so a bucket listing during an
 * incident is legible per tenant, and so no two Vaults can ever be handed the same key by accident.
 */
export function bufferStorageKey(scope: VaultScope, contentHash: string): string {
  return `vaults/${vaultIdFor(scope)}/objects/${contentHash}`;
}

export interface RecordBufferObjectInput {
  readonly contentHash: string;
  readonly storageKey: string;
  readonly sizeBytes: number;
  readonly expiresAt: Date;
  readonly recoveryPending?: boolean;
}

export class BufferObjectsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * **The row, written before the bytes**. Its existence — not
   * a column on a file — is what records that bytes may be in the bucket, so it has to exist first:
   * a row with no object is a no-op for the sweep, an object with no row is the leak that put 1 425
   * of 2 844 objects beyond reach in the prototype.
   *
   * Idempotent on `(vault_id, content_hash)`. Re-storing identical bytes pushes `expires_at` out
   * rather than inserting a second row — the same effect a read that re-confirms content has, and
   * the reason `expires_at` is `greatest(...)`: a concurrent refresh must never be able to *shorten*
   * a window.
   */
  async record(scope: VaultScope, input: RecordBufferObjectInput): Promise<BufferObjectRow> {
    const now = new Date();
    const rows = await this.#db
      .insert(bufferObjects)
      .values({
        id: newUuidV7(),
        vaultId: vaultIdFor(scope),
        contentHash: input.contentHash,
        storageKey: input.storageKey,
        sizeBytes: input.sizeBytes,
        expiresAt: input.expiresAt,
        recoveryPending: input.recoveryPending ?? false,
      })
      .onConflictDoUpdate({
        target: [bufferObjects.vaultId, bufferObjects.contentHash],
        set: {
          storageKey: input.storageKey,
          sizeBytes: input.sizeBytes,
          expiresAt: sql`greatest(${bufferObjects.expiresAt}, ${input.expiresAt})`,
          updatedAt: now,
          recoveryPending: sql`${bufferObjects.recoveryPending} or ${input.recoveryPending ?? false}`,
        },
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error("bufferObjects.record wrote no row");
    return row;
  }

  /** "Is this file available right now" — a row with this hash, in this Vault. */
  async findByContentHash(scope: VaultScope, contentHash: string): Promise<BufferObjectRow | undefined> {
    const rows = await this.#db
      .select()
      .from(bufferObjects)
      .where(and(ownedByVault(bufferObjects, scope), eq(bufferObjects.contentHash, contentHash)))
      .limit(1);
    return rows[0];
  }

  /**
   * **The clock is refreshed by a read, never by a pulse**. The window measures how recently the content came from the Source,
   * so a read that returns unchanged content moves it and a heartbeat does not. `greatest` again:
   * two concurrent reads may not shorten a window between them.
   */
  async refreshExpiry(scope: VaultScope, contentHash: string, expiresAt: Date): Promise<boolean> {
    const now = new Date();
    const rows = await this.#db
      .update(bufferObjects)
      .set({ expiresAt: sql`greatest(${bufferObjects.expiresAt}, ${expiresAt})`, updatedAt: now })
      .where(and(ownedByVault(bufferObjects, scope), eq(bufferObjects.contentHash, contentHash)))
      .returning({ id: bufferObjects.id });
    return rows.length > 0;
  }

  /**
   * Expires — **immediately, and does not delete** — each of `contentHashes` that no Manifest row
   * in this Vault references any more. What the `disconnected` purge calls, in its transaction,
   * with the hashes of the Connection's Manifest rows it has just deleted.
   *
   * ## Why only the hashes the purge deleted, never "everything unreferenced" in the Vault
   *
   * A read stores each file's bytes as it exports them and writes the Manifest only when it lands. For the whole read, another Connection's objects have a Buffer row and no
   * Manifest row — a Vault-wide sweep of the unreferenced would take them, and that Device would
   * miss. The cost, accepted: the disconnected Connection's never-landed objects age out on the
   * ordinary clock instead of at once.
   *
   * ## Why this expires rather than deletes, and why that is still a hard delete
   *
   * The bucket object must go **before** the row, and the row
   * delete is inside the transaction that bumps `manifest_version`. Deleting the bucket object
   * there would mean a network call inside a database transaction — held locks for the duration of
   * an S3 round trip, and an unrecoverable state if the transaction then rolls back: the bytes are
   * gone and the Manifest still points at them. So the transaction marks the objects collectable
   * and the sweep — which already implements storage-before-row correctly, and is idempotent —
   * performs the deletion. The row is hard-deleted, by the component whose job that is; nothing is
   * tombstoned and nothing is filtered out to pretend it is not there.
   *
   * ## Liveness is a query, not a counter
   *
   * `NOT EXISTS` against `manifest_files` in the same Vault. There is no reference count to drift,
   * which matters because content-addressed keys mean several files legitimately share one object —
   * a Connection's purge must not collect an object another Connection's file still points at.
   *
   * ## The hashes are one bound parameter, not one each
   *
   * A Connection's hashes scale with its corpus, and Postgres caps a statement at 65 535 bound
   * parameters — an `inArray` list would make a big Connection's disconnect throw and roll back a
   * purge that must always delete. So they go as a single `text[]` through `sql.param`, the same
   * way `deleteAbsentFromConnection` passes its kept set (a bare `${array}` is spread one
   * placeholder per element).
   */
  async expireUnreferenced(scope: VaultScope, contentHashes: readonly string[], at: Date): Promise<number> {
    if (contentHashes.length === 0) return 0;
    const referenced = this.#db
      .select({ one: sql`1` })
      .from(manifestFiles)
      .where(
        and(ownedByVault(manifestFiles, scope), eq(manifestFiles.contentHash, bufferObjects.contentHash)),
      );
    const rows = await this.#db
      .update(bufferObjects)
      .set({ expiresAt: at, updatedAt: at })
      .where(
        and(
          ownedByVault(bufferObjects, scope),
          sql`${bufferObjects.contentHash} = any(${sql.param([...new Set(contentHashes)])}::text[])`,
          notExists(referenced),
        ),
      )
      .returning({ id: bufferObjects.id });
    return rows.length;
  }

  async referenced(scope: VaultScope, contentHash: string): Promise<boolean> {
    const rows = await this.#db.select({id: manifestFiles.id}).from(manifestFiles)
      .where(and(ownedByVault(manifestFiles, scope), eq(manifestFiles.contentHash, contentHash))).limit(1);
    return rows.length > 0;
  }

  /** Only current references in this live landing's Connection can acknowledge recovery. */
  async pendingRecovery(scope: VaultScope, connectionId: string, acceptedHashes?: readonly string[]): Promise<BufferObjectRow[]> {
    const referenced = this.#db.select({one: sql`1`}).from(manifestFiles).where(and(
      ownedByVault(manifestFiles, scope), eq(manifestFiles.connectionId, connectionId),
      eq(manifestFiles.contentHash, bufferObjects.contentHash),
    ));
    return this.#db.select().from(bufferObjects).where(and(
      ownedByVault(bufferObjects, scope), eq(bufferObjects.recoveryPending, true), sql`exists (${referenced})`,
      acceptedHashes === undefined ? undefined : sql`${bufferObjects.contentHash} = any(${sql.param([...acceptedHashes])}::text[])`,
    )).orderBy(bufferObjects.updatedAt, bufferObjects.contentHash).limit(128);
  }

  async recordRecoveryCheck(scope: VaultScope, contentHash: string, available: boolean): Promise<void> {
    // Rotate failed PUTs behind other pending hashes without extending their retention window.
    await this.#db.update(bufferObjects).set({recoveryPending: !available, updatedAt: new Date()})
      .where(and(ownedByVault(bufferObjects, scope), eq(bufferObjects.contentHash, contentHash)));
  }

  /** Every Buffer row of this Vault. For the Vault's own accounting and for tests. */
  async list(scope: VaultScope): Promise<BufferObjectRow[]> {
    return this.#db.select().from(bufferObjects).where(ownedByVault(bufferObjects, scope));
  }
}
