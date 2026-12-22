import { eq, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { vaults } from "../identity/vaults.table.js";

/**
 * `vaults.manifest_version` — read, and bumped.
 *
 * It lives in `modules/vault/` rather than beside `vaults.table.ts` in `modules/identity/` because
 * of what it *is*: the Manifest's version, which happens to be stored on the Vault row. Identity
 * creates that row and never touches this column. Reconciliation records its mutations here;
 * the shared Account plan boundary also records nonzero processing-resumption wakes.
 *
 * **`ownedByVault` does not apply here, and cannot.** That helper requires a `vault_id` column, and
 * `vaults` has an `id` instead — it *is* the tenant rather than belonging to one. The filter is
 * therefore `eq(vaults.id, vaultIdFor(scope))`, which runs the same `requireVaultScope` check on
 * the way through, so a forged scope still fails closed. This is the one place in
 * the codebase where that distinction is visible; it is written out rather than papered over with
 * a second helper that would make `vaults` look Vault-owned.
 */
export class ManifestVersionRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /** `0n` means **never reconciled**; `undefined` means there is no such Vault. */
  async current(scope: VaultScope): Promise<bigint | undefined> {
    const rows = await this.#db
      .select({ manifestVersion: vaults.manifestVersion })
      .from(vaults)
      .where(eq(vaults.id, vaultIdFor(scope)))
      .limit(1);
    return rows[0]?.manifestVersion;
  }

  /**
   * **`+ 1` in the database, never `read, add, write`.** The increment is computed by Postgres from
   * the row it locks, so two Manifest mutations that commit in either order still produce two
   * distinct versions — a read-modify-write here would let them both write `n + 1` and leave a
   * Device holding a version that says "nothing changed" about a Manifest that did.
   *
   * The caller is expected to hand in the **transaction** that performed the mutation. Nothing in this class can enforce
   * that — a repository does not know whether its `DbExecutor` is a `tx` — so the obligation lives
   * with `reconciliation.service.ts`, which is the only caller and opens the transaction itself.
   */
  async bump(scope: VaultScope, at: Date): Promise<bigint> {
    const rows = await this.#db
      .update(vaults)
      .set({ manifestVersion: sql`${vaults.manifestVersion} + 1`, updatedAt: at })
      .where(eq(vaults.id, vaultIdFor(scope)))
      .returning({ manifestVersion: vaults.manifestVersion });
    const bumped = rows[0]?.manifestVersion;
    if (bumped === undefined) {
      throw new Error(`cannot bump the manifest version of a vault that does not exist (${scope.vaultId})`);
    }
    return bumped;
  }
}
