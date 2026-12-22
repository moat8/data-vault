import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { connections } from "../connections/connections.table.js";
import { vaults } from "../identity/vaults.table.js";
import { AccountPlanService, AccountPlanUnavailable, isAccountAvailabilityFailure } from "./access.service.js";

/** A processing stop, never a provider or credential failure, and never a Device admission error. */
export class SourceWorkBlocked extends Error {
  override readonly name = "SourceWorkBlocked";
  constructor() { super("Source updates are waiting for the Account's Connection usage to fit its plan"); }
}
export function isSourceWorkStopped(error: unknown): boolean {
  return error instanceof SourceWorkBlocked || isAccountAvailabilityFailure(error);
}

@Injectable()
export class SourceWorkPolicy {
  constructor(private readonly database: DatabaseService, private readonly plans: AccountPlanService, private readonly config: ConfigService) {}

  async assertAllowed(scope: VaultScope, connectionId?: string): Promise<void> {
    await this.plans.assertVault(scope.vaultId);
    if (!this.config.config.billingEnforcementEnabled) return;
    try {
      const [vault] = await this.database.db.select({accountId: vaults.accountId}).from(vaults).where(eq(vaults.id, scope.vaultId));
      if (!vault) throw new AccountPlanUnavailable();
      if ((await this.plans.summary(vault.accountId)).over_limit) throw new SourceWorkBlocked();
      if (connectionId) {
        const [connection] = await this.database.db.select({paused: connections.tariffPaused}).from(connections)
          .where(and(eq(connections.vaultId, scope.vaultId), eq(connections.id, connectionId)));
        if (connection?.paused) throw new SourceWorkBlocked();
      }
    } catch (error) {
      if (isSourceWorkStopped(error)) throw error;
      throw new AccountPlanUnavailable(error);
    }
  }
}
