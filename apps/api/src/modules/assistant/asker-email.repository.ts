import { eq } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { requireVaultScope, type VaultScope } from "../../platform/db/scope/vault-scope.js";
import { accounts } from "../identity/accounts.table.js";
import { vaults } from "../identity/vaults.table.js";

/**
 * **The address of the person who owns a Vault, for the assistant's support desk alone**.
 *
 * Scoped, not under `unscoped/`: the tenant arrives as the scope the grant guard minted, and the
 * query cannot name any other Vault. One column comes back — no account id, no Google subject.
 */
export class AskerEmailRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async email(scope: VaultScope): Promise<string | undefined> {
    const rows = await this.#db
      .select({ email: accounts.email })
      .from(vaults)
      .innerJoin(accounts, eq(accounts.id, vaults.accountId))
      .where(eq(vaults.id, requireVaultScope(scope).vaultId))
      .limit(1);
    return rows[0]?.email;
  }
}
