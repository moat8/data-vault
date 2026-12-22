import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { connections } from "../connections.table.js";
import { pushEndpoints } from "../push-endpoints.table.js";
import { pushRegistrations } from "../push-registrations.table.js";

/**
 * ⚠ **The one thing asked of `push_endpoints` where there is no principal yet, and the reason this
 * file is under `unscoped/`**.
 *
 * A provider's delivery arrives at a `@Public()` route with no session and no bearer token, so there
 * is no `VaultScope` when the row is looked up. That is not a gap: **the row is the credential** — a
 * 256-bit secret stored only as its SHA-256, re-minted at every registration, dead at disconnect — and
 * the Vault it names is what the caller then mints a scope from (principal kind `webhook-secret`).
 * Finding it by a Vault we do not yet know would be circular.
 *
 * What keeps it safe is that **it takes no caller-supplied Vault**: it selects by the hash of a
 * secret under a unique index, and by the source types that deliver to the path the request came in
 * on, so a future push Source's secret cannot be presented at Telegram's path.
 */
export interface PushEndpointOwner {
  readonly connectionId: string;
  readonly vaultId: string;
  /** Which of the source types delivering to the path it is — the plugin the owner gate's check calls through. */
  readonly sourceType: string;
}

export class PushEndpointsUnscopedRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async findProvider(sourceType: string, providerAccountId: string): Promise<PushEndpointOwner | undefined> {
    const [row] = await this.#db.select({connectionId: pushEndpoints.connectionId, vaultId: connections.vaultId, sourceType: pushEndpoints.sourceType})
      .from(pushEndpoints).innerJoin(connections, eq(connections.id, pushEndpoints.connectionId))
      .where(and(eq(pushEndpoints.sourceType, sourceType), eq(pushEndpoints.providerAccountId, providerAccountId))).limit(1);
    return row;
  }

  /** The Connection and Vault a secret's hash belongs to, or `undefined` — the one refusal, whatever the reason. */
  async findBySecret(secretSha256: string, sourceTypes: readonly string[]): Promise<PushEndpointOwner | undefined> {
    if (sourceTypes.length === 0) return undefined;
    const rows = await this.#db
      .select({ connectionId: pushEndpoints.connectionId, vaultId: connections.vaultId, sourceType: pushEndpoints.sourceType })
      .from(pushEndpoints)
      .innerJoin(connections, eq(connections.id, pushEndpoints.connectionId))
      .where(and(eq(pushEndpoints.secretSha256, secretSha256), inArray(pushEndpoints.sourceType, [...sourceTypes]), inArray(connections.state, ["active", "needs_reconnect"])))
      .limit(1);
    if (rows[0]) return rows[0];
    // Only an already-admitted, unchanged episode may accept its pending replacement secret.
    const [candidate] = await this.#db.select({connectionId: connections.id, vaultId: connections.vaultId, sourceType: connections.sourceType})
      .from(pushRegistrations).innerJoin(connections, and(eq(connections.id, pushRegistrations.connectionId), eq(connections.vaultId, pushRegistrations.vaultId)))
      .where(and(eq(pushRegistrations.candidateSecretSha256, secretSha256), eq(pushRegistrations.purpose, "repair"),
        eq(pushRegistrations.phase, "registering"), inArray(connections.state, ["active", "needs_reconnect"]),
        inArray(connections.sourceType, [...sourceTypes]), eq(connections.sourceType, pushRegistrations.sourceType),
        eq(connections.providerAccountId, pushRegistrations.providerAccountId),
        sql`${connections.connectedAt} is not distinct from ${pushRegistrations.expectedConnectedAt}`)).limit(1);
    return candidate;
  }
}
