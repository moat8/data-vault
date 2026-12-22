import { and, asc, eq, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { bufferObjects } from "../buffer-objects.table.js";

/**
 * ⚠ **The retention sweep's reads and deletes — the one part of the Delivery Buffer that has no
 * tenant, and the reason this file is under `unscoped/`**.
 *
 * The sweep is **cron's**. It runs on a schedule against every Vault at once,
 * so there is no principal, and therefore no `VaultScope`: the two doors that mint one require a
 * resolved principal or are the test door [`platform/db/scope/vault-scope.ts`], and a third door
 * for "a background job asserts it is allowed everywhere" would be exactly the hole the whole
 * mechanism exists to close. The honest shape is a repository that names no tenant and *cannot* be
 * mistaken for one, in a directory that says so.
 *
 * What keeps that safe is that neither method takes a caller-supplied vault: `claimExpired` selects
 * by clock alone and `deleteRow` deletes by the primary key of a row this module just read. There
 * is no method here that a request handler could usefully call.
 *
 * **Nothing here writes to `manifest_files`**  — the sweep touches the Buffer's rows
 * and the bucket, and that separation is why the Buffer is its own table at all.
 */

/** What the sweep needs about a collectable object, and nothing more. */
export interface ExpiredBufferObject {
  readonly id: string;
  readonly vaultId: string;
  readonly contentHash: string;
  readonly storageKey: string;
}

export class BufferSweepRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * Objects whose window has closed, oldest first, across every Vault.
   *
   * `limit` bounds one run: a sweep is a background job competing with request traffic for the
   * same pool, and an unbounded `delete … where expires_at <= now()` is how a housekeeping task
   * becomes an incident. What it does not collect this run, it collects the next — the sweep is
   * idempotent by construction, since it deletes storage first and the row second.
   */
  async claimExpired(now: Date, limit: number): Promise<ExpiredBufferObject[]> {
    return this.#db
      .select({
        id: bufferObjects.id,
        vaultId: bufferObjects.vaultId,
        contentHash: bufferObjects.contentHash,
        storageKey: bufferObjects.storageKey,
      })
      .from(bufferObjects)
      .where(lte(bufferObjects.expiresAt, now))
      .orderBy(asc(bufferObjects.expiresAt))
      .limit(limit);
  }

  /** A refresh/store may have extended the window while this sweep waited for the hash lock. */
  async stillExpired(id: string, now: Date): Promise<boolean> {
    const rows = await this.#db.select({id: bufferObjects.id}).from(bufferObjects)
      .where(and(eq(bufferObjects.id, id), lte(bufferObjects.expiresAt, now)));
    return rows.length > 0;
  }

  /**
   * Deletes one Buffer row, **by the id `claimExpired` returned**.
   *
   * Called only after the bucket object is gone. If the
   * storage delete failed, this is not called at all, and the row survives — still expired, so the
   * next run retries it, and the table stays a **superset** of the bucket rather than becoming a
   * subset. A surplus row is a no-op; a surplus object is the leak.
   */
  async deleteRow(id: string): Promise<boolean> {
    const rows = await this.#db
      .delete(bufferObjects)
      .where(eq(bufferObjects.id, id))
      .returning({ id: bufferObjects.id });
    return rows.length > 0;
  }
}
