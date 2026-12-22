import { and, asc, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { newUuidV7 } from "../../../platform/db/uuid.js";
import { sessions } from "../sessions.table.js";
import { type VaultRow, vaults } from "../vaults.table.js";

/**
 * ⚠ **`unscoped/` — see [`accounts.repository.ts`](./accounts.repository.ts) for what this
 * directory means.**
 *
 * `vaults` is here because a Vault row *is* the tenant: scoping it by `VaultScope` would be
 * circular — the scope's value is this table's primary key. Every *other* table that belongs to a
 * Vault carries `vault_id` and its repository takes a scope first, outside this directory.
 *
 * The rule for adding a method here holds: no argument may be reachable from a request body or
 * query **on its own**. `create`, `findFirstByAccountId` and `listByAccountId` take an account id the
 * sign-in flow minted or a principal resolved. `rename`, `setSessionVault` and `lock` take the **row** of a
 * Vault the caller found in `listByAccountId`, never an id out of a request: another Account's Vault is simply
 * not in that list and answers exactly what an unknown id does.
 * None of them mints a `VaultScope`.
 */
export class VaultsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * Creates a Vault of one Account. The sign-in transaction creates the first one, and the column's
   * default names it (`name` left out); the Vaults API names the rest. There is no `create` that takes an existing Vault's owner, because a Vault
   * has one owner, fixed here.
   */
  async create(accountId: string, name?: string): Promise<VaultRow> {
    const rows = await this.#db.insert(vaults).values({ id: newUuidV7(), accountId, name }).returning();
    const row = rows[0];
    if (!row) {
      throw new Error("vaults.create inserted no row");
    }
    return row;
  }

  /** The Account's oldest Vault, by `(created_at, id)` — the one a new sign-in opens. */
  async findFirstByAccountId(accountId: string): Promise<VaultRow | undefined> {
    const rows = await this.#db
      .select()
      .from(vaults)
      .where(eq(vaults.accountId, accountId))
      .orderBy(asc(vaults.createdAt), asc(vaults.id))
      .limit(1);
    return rows[0];
  }

  /** The Account's Vaults, oldest first — a list of what one owner has, never of who may reach one Vault. */
  async listByAccountId(accountId: string): Promise<VaultRow[]> {
    return await this.#db
      .select()
      .from(vaults)
      .where(eq(vaults.accountId, accountId))
      .orderBy(asc(vaults.createdAt), asc(vaults.id));
  }

  /** Renames a Vault the caller found among its Account's own; `undefined` if it has gone since. A taken name is a `23505`. */
  async rename(owned: VaultRow, name: string): Promise<VaultRow | undefined> {
    const rows = await this.#db
      .update(vaults)
      .set({ name, updatedAt: sql`now()` })
      .where(and(eq(vaults.id, owned.id), eq(vaults.accountId, owned.accountId)))
      .returning();
    return rows[0];
  }

  /**
   * Moves a session onto a Vault **of the same Account**. One `UPDATE … FROM vaults`, matched on the
   * Vault's owner as well as its id: a session of another Account matches no row, so the answer is `0`
   * rather than a foreign-key error, and the composite foreign key stays the backstop.
   */
  async setSessionVault(sessionId: string, owned: VaultRow): Promise<number> {
    const rows = await this.#db
      .update(sessions)
      .set({ vaultId: sql`${vaults.id}`, updatedAt: sql`now()` })
      .from(vaults)
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.accountId, owned.accountId),
          eq(vaults.id, owned.id),
          eq(vaults.accountId, owned.accountId),
        ),
      )
      .returning({ id: sessions.id });
    return rows.length;
  }

  /**
   * Locks a Vault's row `FOR UPDATE` until the transaction ends. Whatever inserts a row
   * that names the Vault — a Connection, a Buffer object, a push registration, a Session switching in —
   * takes a `FOR KEY SHARE` on it for its foreign key, so it waits here and then fails once the Vault is
   * gone, instead of being cascaded away unseen. `false` if the Vault has gone since the caller listed it.
   */
  async lock(owned: VaultRow): Promise<boolean> {
    const rows = await this.#db
      .select({ id: vaults.id })
      .from(vaults)
      .where(and(eq(vaults.id, owned.id), eq(vaults.accountId, owned.accountId)))
      .for("update");
    return rows.length > 0;
  }

  /**
   * Deletes a Vault the caller has already emptied of Sources and Buffer. Every Session
   * that showed it is first moved onto `main` — without that the composite foreign key would cascade
   * and sign those browsers out of the Account. Both Vaults must be the same Account's; run it in a
   * transaction.
   */
  async deleteOnto(doomed: VaultRow, main: VaultRow): Promise<void> {
    if (doomed.accountId !== main.accountId) throw new Error("vaults.deleteOnto: Vaults of two Accounts");
    await this.#db
      .update(sessions)
      .set({ vaultId: main.id, updatedAt: sql`now()` })
      .where(and(eq(sessions.vaultId, doomed.id), eq(sessions.accountId, doomed.accountId)));
    await this.#db.delete(vaults).where(and(eq(vaults.id, doomed.id), eq(vaults.accountId, doomed.accountId)));
  }
}
