import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { ApiError } from "../../platform/http/api-error.js";
import { AccountPlanService } from "../billing/access.service.js";
import { connectionName } from "../dashboard/dashboard-connections.service.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { vaults } from "../identity/vaults.table.js";
import { connections } from "./connections.table.js";
import { quotaSelections } from "./quota-selection.table.js";

@Injectable()
export class QuotaSelectionService {
  constructor(private readonly database: DatabaseService, private readonly plans: AccountPlanService, private readonly config: ConfigService, private readonly registry: SourceRegistry) {}

  async read(accountId: string) {
    this.assertEnabled();
    return this.database.db.transaction((tx) => this.snapshot(accountId, tx), {isolationLevel: "repeatable read", accessMode: "read only"});
  }

  async confirm(accountId: string, input: {fingerprint: string; selectedIds: string[]}) {
    this.assertEnabled();
    return this.database.db.transaction(async (tx) => {
      await this.plans.settlePlanTransition(accountId, tx, async () => {
      await this.plans.assertAccount(accountId, tx);
      await tx.select({id: connections.id}).from(connections).innerJoin(vaults, eq(connections.vaultId, vaults.id))
        .where(eq(vaults.accountId, accountId)).orderBy(asc(connections.id)).for("update", {of: connections});
      const current = await this.snapshot(accountId, tx);
      if (!this.config.config.billingEnforcementEnabled) return current;
      const [receipt] = await tx.select().from(quotaSelections).where(eq(quotaSelections.accountId, accountId));
      const selected = [...input.selectedIds].sort();
      const stale = () => new ApiError(409, "connection_selection_stale", "Connections or plan changed. Refresh before confirming again.", {
        plan: current.plan.plan, connection_limit: current.plan.connection_limit, connection_usage: current.plan.connection_usage,
        selection_path: "/app/sources/select", connections_path: "/app/", billing_path: "/app/billing",
      });
      if (receipt && current.plan.plan !== "pro") {
        if (receipt.fingerprint === input.fingerprint && receipt.appliedFingerprint === current.fingerprint
          && JSON.stringify(receipt.selectedIds) === JSON.stringify(selected)) return current;
        throw stale();
      }
      if (current.state !== "required") return current;
      if (current.fingerprint !== input.fingerprint) throw stale();
      if (selected.length !== new Set(selected).size || selected.length !== current.plan.connection_limit
        || selected.some((id) => !current.selectableIds.includes(id))) {
        throw new ApiError(400, "validation_failed", "Select exactly the current plan's number of owned Connections");
      }
      const remainder = current.selectableIds.filter((id) => !selected.includes(id));
      await tx.update(connections).set({tariffPaused: true, updatedAt: new Date()}).where(inArray(connections.id, remainder));
      const applied = await this.snapshot(accountId, tx);
      await tx.insert(quotaSelections).values({accountId, fingerprint: input.fingerprint, appliedFingerprint: applied.fingerprint, selectedIds: selected});
      return {...applied, state: "confirmed" as const, selectedIds: selected};
      });
      return this.snapshot(accountId, tx);
    });
  }

  private assertEnabled(): void {
    if (!this.config.config.billingEnabled) throw new ApiError(404, "not_found", "Not found");
  }

  private async snapshot(accountId: string, db: DbExecutor) {
    const plan = await this.plans.summary(accountId, db);
    const admitted = await db.select({id: connections.id, sourceType: connections.sourceType, providerAccountId: connections.providerAccountId,
      connectedAt: connections.connectedAt, state: connections.state, paused: connections.tariffPaused,
      vaultId: vaults.id, vaultName: vaults.name, accountLabel: connections.accountLabel})
      .from(connections).innerJoin(vaults, eq(connections.vaultId, vaults.id))
      .where(and(eq(vaults.accountId, accountId), inArray(connections.state, ["active", "needs_reconnect"]))).orderBy(asc(connections.id));
    const fingerprintRows = admitted.map(({vaultId, vaultName, accountLabel, ...row}) => row);
    const fingerprint = createHash("sha256").update(JSON.stringify({plan: plan.plan, limit: plan.connection_limit, admitted: fingerprintRows})).digest("hex");
    const [receipt] = await db.select().from(quotaSelections).where(eq(quotaSelections.accountId, accountId));
    const required = this.config.config.billingEnforcementEnabled && plan.over_limit;
    const selectable = admitted.filter((connection) => !connection.paused);
    return {state: !this.config.config.billingEnforcementEnabled ? "not_needed" as const : required ? "required" as const : receipt && plan.plan !== "pro" ? "confirmed" as const : "not_needed" as const,
      plan, fingerprint, selectableIds: selectable.map((connection) => connection.id), selectedIds: receipt?.selectedIds ?? [],
      connections: selectable.map((row) => ({id: row.id, vaultId: row.vaultId, vaultName: row.vaultName, sourceType: row.sourceType, accountLabel: connectionName(row, this.registry).accountLabel}))};
  }
}
