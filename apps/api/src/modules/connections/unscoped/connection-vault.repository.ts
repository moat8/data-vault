import { eq } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { connections } from "../connections.table.js";

/**
 * ⚠ **The one thing asked of `connections` where there is no principal yet**.
 *
 * `main.revive.ts` is an operator's CLI, run by `docker exec` against a Connection id copied out of
 * a support report — there is no session, no bearer token and no Vault yet, only the id. That is not
 * a gap: shell access to the api container is already the operator boundary, and **the id is what proves which Vault**
 * — the same move `PushEndpointsUnscopedRepository.findBySecret` makes for a webhook's secret.
 * Finding the Vault by a Vault we do not yet know would be circular, so this one lookup runs with no
 * scope and the caller mints one from what it returns (`platform/db/scope/vault-scope.operator.ts`,
 * door 5) before touching anything else.
 *
 * It takes no caller-supplied Vault and returns only the id, never a row — there is nothing here a
 * request handler could usefully call to widen its reach.
 */
export class ConnectionVaultUnscopedRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /** The Vault a Connection id belongs to, or `undefined` when no such Connection exists at all. */
  async findVaultId(connectionId: string): Promise<string | undefined> {
    const rows = await this.#db
      .select({ vaultId: connections.vaultId })
      .from(connections)
      .where(eq(connections.id, connectionId))
      .limit(1);
    return rows[0]?.vaultId;
  }
}
