import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { connections } from "../connections.table.js";
import { RECEIVING_STATES, endMigrationWait } from "../telegram-store.repository.js";
import { telegramGroups, telegramMessages } from "../telegram-store.table.js";

/**
 * ⚠ **The held Telegram messages whose three days are up, across every Vault**.
 *
 * Unscoped like `deliveries-sweep.repository.ts`, and for the same reason: cron has no principal, so
 * there is no Vault to mint a scope from. It takes no caller-supplied Vault; it selects by age and by the
 * held flag, and each write is bound to the Connection and group the selection named.
 *
 * **It opens nothing.** A held row is deleted by its id, never read: the store's one opener stays the
 * only file that holds a data key [`telegram-store.repository.ts`].
 *
 * Two halves, so the caller can give each group a transaction of its own:
 *
 * - {@link HeldMessagesSweepRepository.expired} — the pick, with no lock;
 * - {@link HeldMessagesSweepRepository.discard} — one group's delete and stamp, inside the caller's
 *   transaction, in the house lock order: the Connection **for share** → the group **for update** → its
 *   messages.
 */

/** One group's share of a pick: the held rows the pick found expired in it, oldest first. */
export interface ExpiredHeldGroup {
  readonly connectionId: string;
  readonly groupId: string;
  readonly messageIds: readonly string[];
}

export class HeldMessagesSweepRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * **Up to `limit` held rows stored at or before `before`, oldest first, by group** — only on
   * Connections that may still receive, so a skipped Connection's rows never crowd out another's.
   *
   * The held flag is written as the bare column, as the partial index `telegram_messages_held_group_id_
   * created_at_idx` states it (`where held`): that index holds only the rows waiting for a verdict, so
   * scanning it is the whole cost [`telegram-store.table.ts`]. The groups come back in the order of their
   * oldest row.
   */
  async expired(before: Date, limit: number): Promise<ExpiredHeldGroup[]> {
    const rows = await this.#db
      .select({ id: telegramMessages.id, connectionId: telegramMessages.connectionId, groupId: telegramMessages.groupId })
      .from(telegramMessages)
      .innerJoin(connections, eq(connections.id, telegramMessages.connectionId))
      .where(
        and(
          sql`${telegramMessages.held}`,
          lte(telegramMessages.createdAt, before),
          inArray(connections.state, RECEIVING_STATES),
        ),
      )
      .orderBy(asc(telegramMessages.createdAt), asc(telegramMessages.id))
      .limit(limit);

    const groups = new Map<string, Omit<ExpiredHeldGroup, "messageIds"> & { messageIds: string[] }>();
    for (const row of rows) {
      const group = groups.get(row.groupId) ?? { connectionId: row.connectionId, groupId: row.groupId, messageIds: [] };
      group.messageIds.push(row.id);
      groups.set(row.groupId, group);
    }
    return [...groups.values()];
  }

  /**
   * ⚠⚠ **Deletes one group's picked rows that are still held and still expired, and stamps when** —
   * inside the caller's transaction. Answers how many it deleted.
   *
   * 1. **The Connection for share**, where it is `active` or `needs_reconnect`; else nothing. For share,
   *    as the webhook takes it: it waits behind a disconnect's for-update (which purges the rows anyway)
   *    and never blocks a delivery.
   * 2. **The group for update** — the row a release is written under [`TelegramStoreWriter.recordGate`].
   *    So **a release and an expiry serialise on the group row**, and the delete below runs after
   *    whichever release committed first: a released row is no longer held, so it is not deleted, and a
   *    deleted row is not there to release. A row is released or deleted, never both.
   * 3. ⚠⚠ **The group's migration wait ends first, when it has passed**  — its
   *    deadline cleared and, for a `collecting` group, its held rows **released** (unheld and re-stamped)
   *    before anything is deleted. A group waiting for its link holds even what it collects, so without
   *    this a Vault with no pulsing Device — whose read would have ended the wait — would lose an admitted
   *    group's messages to it. The store's own rule (`endMigrationWait`), one of the three places a wait
   *    ends.
   * 4. **The delete** re-states both conditions, under the lock: held, and stored at or before `before`.
   * 5. **The stamp**, `held_discarded_at = now`, only when something was deleted — what the group list
   *    shows as *Messages from before … were deleted unread*. It does not stamp
   *    `changed_xid`: no file shows it, and a held row was never rendered, so deleting one keeps *no
   *    rendered row is deleted except by disconnect* [`telegram-store.table.ts`].
   */
  async discard(group: ExpiredHeldGroup, before: Date, now: Date): Promise<number> {
    const live = await this.#db
      .select({ id: connections.id })
      .from(connections)
      .where(and(eq(connections.id, group.connectionId), inArray(connections.state, RECEIVING_STATES)))
      .limit(1)
      .for("share");
    if (!live[0]) return 0;

    const inGroup = and(eq(telegramGroups.connectionId, group.connectionId), eq(telegramGroups.id, group.groupId));
    const locked = await this.#db.select({ id: telegramGroups.id }).from(telegramGroups).where(inGroup).for("update");
    // A group gone since the pick — folded into another — took its rows with it.
    if (!locked[0]) return 0;

    await endMigrationWait(this.#db, group.connectionId, group.groupId, now);

    const deleted = await this.#db
      .delete(telegramMessages)
      .where(
        and(
          eq(telegramMessages.connectionId, group.connectionId),
          eq(telegramMessages.groupId, group.groupId),
          inArray(telegramMessages.id, [...group.messageIds]),
          sql`${telegramMessages.held}`,
          lte(telegramMessages.createdAt, before),
        ),
      )
      .returning({ id: telegramMessages.id });
    if (deleted.length === 0) return 0;

    await this.#db.update(telegramGroups).set({ heldDiscardedAt: now, updatedAt: new Date() }).where(inGroup);
    return deleted.length;
  }
}
