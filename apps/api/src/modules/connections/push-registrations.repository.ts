import { and, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { pushRegistrations, type PushRegistrationRow } from "./push-registrations.table.js";

export class PushRegistrationsRepository {
  constructor(private readonly db: DbExecutor) {}

  async create(scope: VaultScope, input: Omit<typeof pushRegistrations.$inferInsert, "vaultId">): Promise<PushRegistrationRow> {
    const [row] = await this.db.insert(pushRegistrations).values({...input, vaultId: vaultIdFor(scope)}).returning();
    if (!row) throw new Error("push registration insert returned no row");
    return row;
  }

  async find(scope: VaultScope, id: string): Promise<PushRegistrationRow | undefined> {
    const [row] = await this.db.select().from(pushRegistrations).where(and(ownedByVault(pushRegistrations, scope), eq(pushRegistrations.id, id)));
    return row;
  }

  async forConnection(scope: VaultScope, connectionId: string): Promise<PushRegistrationRow | undefined> {
    const [row] = await this.db.select().from(pushRegistrations).where(and(ownedByVault(pushRegistrations, scope), eq(pushRegistrations.connectionId, connectionId)));
    return row;
  }

  /** Whether this Vault holds a registration — a row lives only until its provider write is settled, so one is unfinished work. */
  async exists(scope: VaultScope): Promise<boolean> {
    const rows = await this.db.select({id: pushRegistrations.id}).from(pushRegistrations).where(ownedByVault(pushRegistrations, scope)).limit(1);
    return rows.length > 0;
  }

  async mark(scope: VaultScope, id: string, phase: PushRegistrationRow["phase"]): Promise<void> {
    await this.db.update(pushRegistrations).set({phase, retryAt: new Date(Date.now() + 60_000), updatedAt: new Date(),
    }).where(and(ownedByVault(pushRegistrations, scope), eq(pushRegistrations.id, id)));
  }

  async replacePayload(scope: VaultScope, id: string, payloadEncrypted: Uint8Array): Promise<void> {
    await this.db.update(pushRegistrations).set({payloadEncrypted, updatedAt: new Date()})
      .where(and(ownedByVault(pushRegistrations, scope), eq(pushRegistrations.id, id)));
  }

  async defer(scope: VaultScope, id: string, now: Date): Promise<void> {
    await this.db.update(pushRegistrations).set({retryAt: sql`greatest(${pushRegistrations.retryAt}, ${now}) + interval '1 minute'`, updatedAt: now})
      .where(and(ownedByVault(pushRegistrations, scope), eq(pushRegistrations.id, id)));
  }

  async remove(scope: VaultScope, id: string): Promise<void> {
    await this.db.delete(pushRegistrations).where(and(ownedByVault(pushRegistrations, scope), eq(pushRegistrations.id, id)));
  }

}
