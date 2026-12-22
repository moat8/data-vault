import { asc, inArray, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { deliveries } from "../deliveries.table.js";

/**
 * **The age half of `deliveries`, across every Vault** [T6].
 *
 * Deletion *rights* are not this file's business and never become it: a Vault removed or a Device
 * revoked takes its confirmations with it through the foreign keys, at the moment of the removal
 * [`0013_deliveries.sql`]. What is left is age — a confirmation older than the window answers no
 * question anybody asks, because every board reads the last day.
 *
 * Unscoped like `buffer-sweep.repository.ts` beside it, and for the same reason: cron has no
 * principal, so there is no Vault to mint a scope from.
 */
export class DeliveriesSweepRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /** Removes confirmations received before `before`, oldest first, at most `limit` of them. */
  async deleteReceivedBefore(before: Date, limit: number): Promise<number> {
    const doomed = this.#db
      .select({ id: deliveries.id })
      .from(deliveries)
      .where(lte(deliveries.receivedAt, before))
      .orderBy(asc(deliveries.receivedAt))
      .limit(limit);
    const rows = await this.#db.delete(deliveries).where(inArray(deliveries.id, doomed)).returning({ id: deliveries.id });
    return rows.length;
  }
}
