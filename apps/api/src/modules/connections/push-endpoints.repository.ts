import { and, eq, exists, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { connections } from "./connections.table.js";
import { pushEndpoints } from "./push-endpoints.table.js";

/**
 * The `push_endpoints` rows — **scoped through the Connection they hang off**, as `credentials` are
 * [`credentials.repository.ts`]: the table has no `vault_id`, and every write here first proves the
 * Connection is in the caller's scope. The webhook's unscoped lookup by secret hash is a different
 * door with a different principal, and it arrives with the webhook.
 */
export interface UpsertPushEndpointInput {
  readonly connectionId: string;
  readonly sourceType: string;
  readonly providerAccountId: string;
  /** SHA-256 of the webhook secret, lowercase hex. The secret never reaches this file. */
  readonly secretSha256: string;
  readonly registeredAt: Date;
}

export class PushEndpointsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * **Writes the Connection's row, or replaces its secret** — one statement for every registration, a
   * connect's, a replacement's and a revival's. Answers `false` when the Connection is not in this scope.
   *
   * `insert … on conflict (connection_id) do update` **updates** the hash and its time for a live
   * Connection (`active`, `needs_reconnect`) and **inserts** for one that has no row — a first connect,
   * and a revived `disconnected` Connection, whose row its disconnect deleted. The account pair is not
   * in the update: a replacement never changes the account (the lifecycle refuses a different one).
   * *Rejected: separate insert and update paths* — two places for the collision below to be forgotten.
   *
   * ⚠ **A collision on the server-wide account index is thrown, not answered** — it is the driver's
   * `23505`, reachable only on the insert arm, and the lifecycle matches it by the index's name
   * (`PUSH_ACCOUNT_UNIQUE_INDEX_NAMES`) into `connected_in_another_vault`. Any other unique violation —
   * the secret hash — stays a real failure.
   */
  async upsert(scope: VaultScope, input: UpsertPushEndpointInput): Promise<boolean> {
    const owned = await this.#db
      .select({ id: connections.id })
      .from(connections)
      .where(and(eq(connections.id, input.connectionId), ownedByVault(connections, scope)))
      .limit(1);
    if (!owned[0]) return false;

    await this.#db
      .insert(pushEndpoints)
      .values({
        id: newUuidV7(),
        connectionId: input.connectionId,
        sourceType: input.sourceType,
        providerAccountId: input.providerAccountId,
        secretSha256: input.secretSha256,
        registeredAt: input.registeredAt,
      })
      .onConflictDoUpdate({
        target: pushEndpoints.connectionId,
        set: { secretSha256: input.secretSha256, registeredAt: input.registeredAt, updatedAt: input.registeredAt },
      });
    return true;
  }

  /**
   * **Deletes the Connection's row, if it has one** — the disconnect's, inside its transaction. From this statement's commit the old secret matches
   * nothing (every delivery carrying it is `404`) and the account is free for any Vault to connect.
   * Zero rows for a Source that is not push, and for a Connection outside this scope.
   */
  async deleteByConnection(scope: VaultScope, connectionId: string): Promise<void> {
    await this.#db
      .delete(pushEndpoints)
      .where(
        and(
          eq(pushEndpoints.connectionId, connectionId),
          // The tenant filter, as `credentials.repository.ts` writes it: the Connection is in the scope.
          exists(
            this.#db
              .select({ one: sql`1` })
              .from(connections)
              .where(and(eq(connections.id, connectionId), ownedByVault(connections, scope))),
          ),
        ),
      );
  }
}
