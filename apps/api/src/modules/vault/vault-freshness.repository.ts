import { eq } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { vaults } from "../identity/vaults.table.js";

/**
 * The `vaults` columns a pulse answers with — `manifest_version` and `last_pulse_at` — read, and the
 * pulse stamp written.
 *
 * It lives in `modules/vault/` for the reason `manifest-version.repository.ts` does: identity
 * creates the Vault row and never touches these columns, and everything that moves them is in this
 * directory, so "what can change a Vault's freshness?" is answered by reading one folder.
 *
 * **`ownedByVault` does not apply here and cannot** — `vaults` has an `id` rather than a
 * `vault_id`; it *is* the tenant rather than belonging to one. The filter is `eq(vaults.id,
 * vaultIdFor(scope))`, which runs the same `requireVaultScope` check on the way through, so a
 * forged scope still fails closed.
 */

export interface VaultFreshness {
  /** Serialised to the wire as a string; `0n` means never reconciled. */
  readonly manifestVersion: bigint;
  readonly lastPulseAt: Date | null;
}

/** Thrown when a scope resolves to a Vault row that is not there — never a silent zero. */
export class NoSuchVault extends Error {
  constructor(vaultId: string) {
    super(`no vault ${vaultId} — a scope resolved to a vault that is not there`);
    this.name = "NoSuchVault";
  }
}

export class VaultFreshnessRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async read(scope: VaultScope): Promise<VaultFreshness | undefined> {
    const rows = await this.#db
      .select({
        manifestVersion: vaults.manifestVersion,
        lastPulseAt: vaults.lastPulseAt,
      })
      .from(vaults)
      .where(eq(vaults.id, vaultIdFor(scope)))
      .limit(1);
    return rows[0];
  }

  /**
   * **The pulse's one write to this row**, and it returns what the pulse has to answer with — the
   * stamp and the read are one statement, so a Device cannot be told a version that was already
   * stale by the time its pulse was recorded.
   */
  async stampPulse(scope: VaultScope, at: Date): Promise<VaultFreshness> {
    const rows = await this.#db
      .update(vaults)
      .set({ lastPulseAt: at, updatedAt: at })
      .where(eq(vaults.id, vaultIdFor(scope)))
      .returning({
        manifestVersion: vaults.manifestVersion,
        lastPulseAt: vaults.lastPulseAt,
      });
    const row = rows[0];
    if (!row) throw new NoSuchVault(scope.vaultId);
    return row;
  }
}
