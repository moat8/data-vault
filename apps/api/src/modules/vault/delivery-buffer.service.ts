import { sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import type { ObjectStorage, StoredObject } from "../../platform/storage/object-storage.js";
import { ObjectStorageService } from "../../platform/storage/storage.module.js";
import type { BufferObjectRow } from "./buffer-objects.table.js";
import { BufferObjectsRepository, bufferStorageKey } from "./buffer-objects.repository.js";
import { BufferSweepRepository } from "./unscoped/buffer-sweep.repository.js";
import { mapWithBoundedConcurrency } from "../ingestion/bounded-concurrency.js";

/**
 * The **Delivery Buffer**'s two halves: putting content in, and the sweep that takes it out.
 *
 * ## The invariant, and where each half of it lives
 *
 * **`buffer_objects` is always a superset of the bucket, never a subset.** Two ordering rules,
 * which are one invariant:
 *
 * - `store` writes the **row first**, then the bytes. A crash between them leaves a row pointing
 *   at nothing, which the sweep deletes as a no-op.
 * - `sweep` deletes the **bytes first**, then the row. A crash — or a failed delete — between them
 *   leaves a row whose object may still exist, which the *next* sweep retries.
 *
 * Both failures leave a surplus **row**. A surplus row is harmless: deleting a key that is not
 * there is a no-op, and the row is findable by a query. A surplus **object** is the leak that put
 * 1 425 of 2 844 objects beyond reach in the prototype, reachable only by listing the whole bucket.
 *
 * ## The sweep never writes to the Manifest
 *
 * Not "does not currently" — *cannot*: it holds a `BufferSweepRepository` and an `ObjectStorage`,
 * and neither can reach `manifest_files`. That separation is the whole reason the Buffer became its
 * own table. The prototype's purge blanked `storage_key = ''` on the artifact row
 * (`store.js:1396`), and its own measurement pass was then fooled by counting NULLs.
 */

/** What one sweep run did. "The sweep reports a number, and the number is zero". */
export interface SweepReport {
  /** Rows examined — objects whose retention window had closed. */
  readonly claimed: number;
  /** Objects deleted from storage **and** whose row is gone. */
  readonly collected: number;
  /**
   * Objects whose storage delete failed. Their rows are **still there**, still expired, and the
   * next run retries them. A non-zero number here is the signal that the bucket and the table have
   * drifted in the safe direction; a persistently non-zero one is an incident, not noise.
   */
  readonly failed: number;
}

/** One sweep run's bound. A background job may not monopolise the pool the request path shares. */
const DEFAULT_SWEEP_LIMIT = 500;

/** How many of a deleted Vault's objects leave storage at once — a handful of sockets, not a flood. */
const PURGE_CONCURRENCY = 4;

function bufferLockKey(vaultId: string, hash: string): string {
  return `delivery-buffer:${vaultId}:${hash}`;
}

@Injectable()
export class DeliveryBufferService {
  readonly #logger = new Logger(DeliveryBufferService.name);
  readonly #database: DatabaseService;
  readonly #storage: ObjectStorageService;
  readonly #config: ConfigService;

  constructor(database: DatabaseService, storage: ObjectStorageService, config: ConfigService) {
    this.#database = database;
    this.#storage = storage;
    this.#config = config;
  }

  /**
   * **Row first, bytes second**. Idempotent on `(vault_id, content_hash)`: storing
   * identical bytes twice pushes the window out rather than making a second row, which is also what
   * makes a retried job harmless.
   *
   * The key is content-addressed, so several Manifest files sharing a hash share one object and
   * `content_hash` alone is enough to find it — there is no foreign key from `manifest_files` to
   * here, and adding one would mean purge writing to the Manifest.
   */
  async store(scope: VaultScope, contentHash: string, bytes: Uint8Array): Promise<BufferObjectRow> {
    return this.#database.withSessionAdvisoryLock(bufferLockKey(scope.vaultId, contentHash), async (db) => {
      const rows = new BufferObjectsRepository(db);
      const existing = await rows.findByContentHash(scope, contentHash);
      if (existing && await this.#storage.storage.exists(existing.storageKey)) {
        await rows.refreshExpiry(scope, contentHash, this.#expiryFrom(new Date()));
        return existing;
      }
      // Commit intent before PUT: another landing can publish this hash while the upload is held.
      const row = await rows.record(scope, {
        contentHash, storageKey: bufferStorageKey(scope, contentHash), sizeBytes: bytes.byteLength,
        expiresAt: this.#expiryFrom(new Date()), recoveryPending: true,
      });
      await this.#storage.storage.put(row.storageKey, bytes, "application/octet-stream");
      // Bytes are now present: a later first reference earns its normal post-PUT membership bump.
      if (!await rows.referenced(scope, contentHash)) await rows.recordRecoveryCheck(scope, contentHash, true);
      return row;
    });
  }

  /**
   * The bytes behind a content hash, or `undefined` when the Buffer has no row for it — which is
   * the **miss** `POST /api/device/prepare` prices and `GET /api/device/files/download` answers `503` to. A miss is normal, not a fault.
   *
   * **This is a pure read, and it writes nothing** — see `reconfirm` below for the half that used
   * to live here.
   *
   * The stream is handed back unconsumed. Because the caller that matters
   * is `GET /api/device/files/download`.
   */
  async open(scope: VaultScope, contentHash: string): Promise<StoredObject | undefined> {
    const row = await new BufferObjectsRepository(this.#database.db).findByContentHash(scope, contentHash);
    if (!row) return undefined;
    // A row with no object is the harmless side of the invariant, and it is a miss like any other.
    return (await this.#storage.storage.open(row.storageKey)) ?? undefined;
  }

  /**
   * Is the content there right now — a row **and** its bytes. What `POST /api/device/prepare` answers
   * `available` from.
   *
   * Both halves are checked because `buffer_objects` is deliberately a *superset* of the bucket: a row whose object a failed sweep left behind — or whose bytes never landed —
   * would otherwise be reported as available to a Device that is about to fail to download it.
   */
  async available(scope: VaultScope, contentHash: string): Promise<boolean> {
    const row = await new BufferObjectsRepository(this.#database.db).findByContentHash(scope, contentHash);
    if (!row) return false;
    return this.#storage.storage.exists(row.storageKey);
  }

  /**
   * **Re-confirmation, off the read path** — pushes `expires_at` out for content that is still
   * there.
   *
   * ## Why this is not inside `open`.
   *
   * And `apps/api/test/no-state-changing-get.test.ts`
   * enforces it by walking the call graph from every `@Get` handler. `GET /api/device/files/download` calls
   * `open`, so an `update` reachable from `open` is a state-changing GET. The refresh therefore moves to the two callers that
   * are writes already:
   *
   * - `store`, when content arrives (or re-arrives) from a Source. That *is* the moment the
   *   content was re-confirmed, in the strongest sense of the word.
   * - `POST /api/device/prepare`, when a path a Device reported as missed turns out to be present. That is
   *   the Device telling us its read pass is happening, on the verb where saying so is allowed.
   *
   * Recorded as an amendment written from the build.
   */
  async reconfirm(scope: VaultScope, contentHash: string): Promise<boolean> {
    return this.#database.withSessionAdvisoryLock(bufferLockKey(scope.vaultId, contentHash), async (db) => {
      const rows = new BufferObjectsRepository(db);
      const row = await rows.findByContentHash(scope, contentHash);
      if (!row || !await this.#storage.storage.exists(row.storageKey)) return false;
      return rows.refreshExpiry(scope, contentHash, this.#expiryFrom(new Date()));
    });
  }

  /** The caller's guarded landing transaction records availability and its version wake together. */
  async acknowledgeRecovery(tx: DbExecutor, scope: VaultScope, connectionId: string, acceptedHashes?: readonly string[]): Promise<boolean> {
    const rows = new BufferObjectsRepository(tx);
    const candidates = await rows.pendingRecovery(scope, connectionId, acceptedHashes);
    let restored = false;
    for (const candidate of candidates.sort((a, b) => a.contentHash.localeCompare(b.contentHash))) {
      // Same key as store/sweep, sorted by hash; the transaction leases this executor throughout HEAD.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${bufferLockKey(scope.vaultId, candidate.contentHash)},0))`);
      const current = await rows.findByContentHash(scope, candidate.contentHash);
      if (!current?.recoveryPending) continue;
      const available = await this.#storage.storage.exists(current.storageKey);
      await rows.recordRecoveryCheck(scope, candidate.contentHash, available);
      restored ||= available;
    }
    return restored;
  }

  /**
   * **The retention sweep** — cron's, and the backstop the Buffer is bounded by.
   *
   * It is a sweep against the *table* and not an object-store lifecycle rule. A lifecycle rule was
   * the better instinct — it does not depend on our code at all — and it does not survive
   * re-confirmation: object stores expire by creation or modification date, a re-confirmed object's
   * bytes are never rewritten, and so the rule would delete live content. Refreshing the date by
   * re-uploading identical bytes was priced and refused at ~170 000 write operations per mailbox
   * per day. Verifiability moves from "the store enforces it" to "the sweep reports a number, and
   * the number is zero" — weaker in that it is our code again, exact in that it never deletes
   * something live.
   *
   * ⚠⚠ **That refused price arrived anyway, through the other door, at ~56× the number** — and the
   * repair is upstream of this class rather than in it. `RefreshService.#land` stores **every file of every read**,
   * and an `alwaysFull` Source re-renders its whole corpus on every pulse: a 5 000-object Google
   * Calendar Connection at a 45-second pulse is 5 000 `put`s a pulse, **~9.6 M object-store writes
   * per day per warm Connection**, essentially all of them rewriting bytes that did not change. It
   * was latent until wave 6 only because no `alwaysFull` Source had ever met a real corpus — the
   * Fixture's is tiny, Drive was `incremental` and is now a census, Gmail is a census — so the
   * paragraph above was refusing a cost the system was about to pay elsewhere for the same reason.
   *
   * **The fix is `RefreshService.#store`, and it is this class's own two primitives used in the
   * order they were always meant to be used**: `available()` answers whether the row *and* the bytes
   * are there, and `reconfirm()` pushes `expires_at` out **without rewriting anything**. So a read
   * whose content the Buffer already holds re-confirms and stores nothing; only genuinely new
   * content is `put`. That is the sentence above applied to ourselves — *re-uploading identical
   * bytes to move a date is the thing we do not do* — and it needed no schema, no wire and no port
   * change. The residue is ours and is stated rather than hidden: a quiet Calendar pulse still
   * renders ~5 000 files and issues ~5 000 upserts that write no row, which is our own CPU and
   * database rather than anyone's quota, and it is visible in metrics rather than silent in a Vault.
   *
   * **`storage` is a parameter, not a field**, and that is the one seam in this class. The sweep's
   * defining property is what it does when a storage delete *fails*, and a real bucket will not
   * fail on request — so the integration suite passes a wrapper around the **real MinIO client**
   * that throws for one key and forwards everything else. Production passes nothing and gets the configured store.
   */
  async sweep(
    now: Date,
    options: { readonly limit?: number; readonly storage?: ObjectStorage } = {},
  ): Promise<SweepReport> {
    const storage = options.storage ?? this.#storage.storage;
    const rows = new BufferSweepRepository(this.#database.db);
    const expired = await rows.claimExpired(now, options.limit ?? DEFAULT_SWEEP_LIMIT);

    let collected = 0;
    let failed = 0;

    for (const object of expired) {
      await this.#database.withSessionAdvisoryLock(bufferLockKey(object.vaultId, object.contentHash), async (db) => {
        const lockedRows = new BufferSweepRepository(db);
        if (!await lockedRows.stillExpired(object.id, now)) return;
        try {
          await storage.delete(object.storageKey);
        } catch (error) {
          failed += 1;
          this.#logger.warn(`buffer sweep could not delete ${object.storageKey}; retrying next sweep: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        await lockedRows.deleteRow(object.id);
        collected += 1;
      });
    }

    return { claimed: expired.length, collected, failed };
  }

  /**
   * **Every object of a Vault about to be deleted**  — the sweep's order without its
   * clock: storage first, the row second, under the same hash lock, so the bucket never holds an object
   * no row names. Objects go `PURGE_CONCURRENCY` at a time. The first storage failure throws and
   * the Vault stays; deleting it again finishes.
   */
  async purgeVault(scope: VaultScope): Promise<void> {
    const storage = this.#storage.storage;
    const objects = await new BufferObjectsRepository(this.#database.db).list(scope);
    const settled = await mapWithBoundedConcurrency(objects, PURGE_CONCURRENCY, (object) =>
      this.#database.withSessionAdvisoryLock(bufferLockKey(object.vaultId, object.contentHash), async (db) => {
        await storage.delete(object.storageKey);
        await new BufferSweepRepository(db).deleteRow(object.id);
      }),
    );
    const failed = settled.find((result) => result.error !== undefined);
    if (failed) throw failed.error;
  }

  /** One number per deploy, from config  — never a per-Source property. */
  #expiryFrom(now: Date): Date {
    return new Date(now.getTime() + this.#config.config.deliveryBufferRetentionMs);
  }
}
