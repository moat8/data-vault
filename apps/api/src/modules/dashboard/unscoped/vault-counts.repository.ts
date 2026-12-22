import { and, count, eq, isNull, ne } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { connections } from "../../connections/connections.table.js";
import { devices } from "../../identity/devices.table.js";
import { vaults } from "../../identity/vaults.table.js";

export interface VaultCounts {
  readonly sources: number;
  readonly devices: number;
}

/**
 * **What each Vault of one Account holds**, counted for the Vaults screen: Sources that are
 * not disconnected, and computers whose key still works. Keyed by the Account, never by a Vault id from a
 * request — the counts are the Account's own, as its Vault list is.
 */
export class VaultCountsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async ofAccount(accountId: string): Promise<ReadonlyMap<string, VaultCounts>> {
    const [sources, computers] = await Promise.all([
      this.#db
        .select({ vault: connections.vaultId, n: count() })
        .from(connections)
        .innerJoin(vaults, eq(connections.vaultId, vaults.id))
        .where(and(eq(vaults.accountId, accountId), ne(connections.state, "disconnected")))
        .groupBy(connections.vaultId),
      this.#db
        .select({ vault: devices.vaultId, n: count() })
        .from(devices)
        .innerJoin(vaults, eq(devices.vaultId, vaults.id))
        .where(and(eq(vaults.accountId, accountId), eq(devices.kind, "standard"), isNull(devices.revokedAt)))
        .groupBy(devices.vaultId),
    ]);
    const counts = new Map<string, VaultCounts>();
    for (const row of sources) counts.set(row.vault, { sources: row.n, devices: 0 });
    for (const row of computers) counts.set(row.vault, { sources: counts.get(row.vault)?.sources ?? 0, devices: row.n });
    return counts;
  }
}
