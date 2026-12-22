import { and, asc, inArray } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { connections } from "../connections/connections.table.js";
import { devices } from "../identity/devices.table.js";

/**
 * **The two reads behind `GET /internal/assistant/status`, column by column**. Each `select` names exactly the columns the role's database login
 * is granted (`assistant-db-role.ts`), so a `select *` here would be a permission error rather than a
 * quiet widening — and the Dashboard repositories, which read whole rows, are not used for that reason.
 *
 * The same rows and order as the Sources and Devices screens: only `active` and `needs_reconnect`
 * Connections (`isVisible` in `dashboard-connections.service.ts`), ordered `(created_at, id)`; Devices
 * by `created_at`, turned-off ones included.
 */
export class AssistantStatusRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  connections(scope: VaultScope) {
    return this.#db
      .select({
        id: connections.id,
        sourceType: connections.sourceType,
        state: connections.state,
        lastReadAt: connections.lastReadAt,
        lastReadFailedAt: connections.lastReadFailedAt,
      })
      .from(connections)
      .where(and(ownedByVault(connections, scope), inArray(connections.state, ["active", "needs_reconnect"])))
      .orderBy(asc(connections.createdAt), asc(connections.id));
  }

  devices(scope: VaultScope) {
    return this.#db
      .select({ name: devices.name, sources: devices.sources, lastSeenAt: devices.lastSeenAt, revokedAt: devices.revokedAt })
      .from(devices)
      .where(ownedByVault(devices, scope))
      .orderBy(asc(devices.createdAt));
  }
}
