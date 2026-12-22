import { AccountsRepository } from "../identity/unscoped/accounts.repository.js";
import { isUuid } from "../../platform/db/uuid.js";
import { acquireBillingAccountLock } from "./unscoped/billing.repository.js";
import { quotaSelections } from "../connections/quota-selection.table.js";
import { Injectable } from "@nestjs/common";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { ConfigService } from "../../platform/config/config.service.js";
import type { DbExecutor } from "../../platform/db/database.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { ApiError } from "../../platform/http/api-error.js";
import { vaults } from "../identity/vaults.table.js";
import { connections } from "../connections/connections.table.js";
import { billingAccounts, accountSubscriptions, billingSubscriptions } from "./billing.table.js";
import { calculatePlan, type ProFact } from "./access.js";

export class AccountDeleting extends ApiError {
  constructor() { super(409, "billing_operation_unresolved", "Account deletion is in progress"); }
}
export class AccountPlanUnavailable extends ApiError {
  constructor(cause?: unknown) { super(503, "internal_error", "Account plan is temporarily unavailable", {retry_after_seconds: 60}, {cause}); }
}
export class ConnectionTariffPaused extends ApiError {
  constructor(plan: ReturnType<typeof calculatePlan>) {
    super(409, "connection_tariff_paused", "This Connection is paused by its plan", {
      plan: plan.plan, connection_limit: plan.connection_limit, connection_usage: plan.connection_usage,
      connections_path: "/app/", billing_path: "/app/billing",
    });
  }
}
export function isAccountAvailabilityFailure(error: unknown): boolean {
  return error instanceof AccountDeleting || error instanceof AccountPlanUnavailable || error instanceof ConnectionTariffPaused;
}

@Injectable()
export class AccountPlanService {
  constructor(private readonly database: DatabaseService, private readonly config: ConfigService) {}

  /** Local authoritative rows only: no provider I/O or mutation lock on reads. */
  async summary(accountId: string, executor?: DbExecutor) {
    if (!this.config.config.billingEnabled) return {...calculatePlan([], 0, new Date()), connection_limit: null};
    try {
      const {facts, usage} = await this.readPlan(accountId, executor ?? this.database.db);
      return calculatePlan(facts, usage, new Date());
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new AccountPlanUnavailable(error);
    }
  }

  private async readPlan(accountId: string, db: DbExecutor) {
    // A transaction executor shares one pg client, which must not run overlapping queries.
    const manual = await db.select().from(accountSubscriptions).where(and(eq(accountSubscriptions.accountId, accountId), eq(accountSubscriptions.source, "manual")));
    const subscriptions = await db.select().from(billingSubscriptions).where(and(eq(billingSubscriptions.accountId, accountId), eq(billingSubscriptions.environment, this.config.config.billing.environment ?? "unconfigured")));
    const usage = await db.select({count: count()}).from(connections).innerJoin(vaults, eq(connections.vaultId, vaults.id))
      .where(and(eq(vaults.accountId, accountId), inArray(connections.state, ["active", "needs_reconnect"]), eq(connections.tariffPaused, false)));
    const facts: ProFact[] = [];
    for (const grant of manual) {
      if (!grant.indefinite && grant.expiresAt === null) continue;
      const end = grant.indefinite ? null : grant.expiresAt;
      facts.push({kind: "manual", startsAt: grant.startsAt, endsAt: grant.revokedAt && (end === null || grant.revokedAt < end) ? grant.revokedAt : end});
    }
    for (const subscription of subscriptions) {
      const cap = (end: Date): Date => subscription.scheduledEffectiveAt && subscription.scheduledEffectiveAt < end ? subscription.scheduledEffectiveAt : end;
      if (subscription.status === "trialing" && subscription.trialStart && subscription.trialEnd)
        facts.push({kind: "subscription", startsAt: subscription.trialStart, endsAt: cap(subscription.trialEnd)});
      if (!subscription.periodStart || !["active", "past_due"].includes(subscription.status)) continue;
      if (subscription.paidUntil) facts.push({kind: "subscription", startsAt: subscription.periodStart, endsAt: cap(subscription.paidUntil)});
      if (subscription.confirmedBoundary && subscription.graceUntil) facts.push({kind: "renewal_grace", startsAt: subscription.confirmedBoundary, endsAt: cap(subscription.graceUntil)});
    }
    return {facts, usage: usage[0]!.count};
  }

  async assertConnectionSettings(vaultId: string, connectionId: string, executor?: DbExecutor): Promise<void> {
    if (!isUuid(connectionId)) throw new ApiError(404, "not_found", "No such connection");
    const db = executor ?? this.database.db;
    await this.assertVault(vaultId, db);
    const [connection] = await db.select({paused: connections.tariffPaused, accountId: vaults.accountId}).from(connections)
      .innerJoin(vaults, eq(connections.vaultId, vaults.id)).where(and(eq(connections.vaultId, vaultId), eq(connections.id, connectionId)));
    if (this.config.config.billingEnforcementEnabled && connection?.paused) throw new ConnectionTariffPaused(await this.summary(connection.accountId, db));
  }

  async editConnectionSettings<T>(vaultId: string, connectionId: string, mutation: (tx: DbExecutor) => Promise<T>): Promise<T> {
    if (!isUuid(connectionId)) throw new ApiError(404, "not_found", "No such connection");
    const [vault] = await this.database.db.select({accountId: vaults.accountId}).from(vaults).where(eq(vaults.id, vaultId));
    if (!vault) throw new AccountPlanUnavailable();
    return this.database.db.transaction(async (tx) => {
      if (this.config.config.billingEnabled) await acquireBillingAccountLock(tx, vault.accountId);
      await tx.select({id: connections.id}).from(connections)
        .where(and(eq(connections.vaultId, vaultId), eq(connections.id, connectionId))).for("update");
      await this.assertConnectionSettings(vaultId, connectionId, tx);
      return mutation(tx);
    });
  }

  /** Only local SQL belongs in this Account-first boundary; the caller owns the transaction. */
  async settlePlanTransition<T>(accountId: string, tx: DbExecutor, mutation: () => Promise<T>, wakeRecordedFor?: (result: T) => string | undefined): Promise<T> {
    if (!this.config.config.billingEnabled) return mutation();
    await acquireBillingAccountLock(tx, accountId);
    const admitted = () => tx.select({id: connections.id, vaultId: connections.vaultId, state: connections.state, paused: connections.tariffPaused})
      .from(connections).innerJoin(vaults, eq(connections.vaultId, vaults.id))
      .where(and(eq(vaults.accountId, accountId), inArray(connections.state, ["active", "needs_reconnect"])));
    const before = this.config.config.billingEnforcementEnabled ? await admitted() : [];
    const beforeFacts = before.length ? await this.readPlan(accountId, tx) : undefined;
    const result = await mutation();
    const afterFacts = await this.readPlan(accountId, tx);
    // Evaluate both projections after the mutation, including a newly issued grant's starts_at.
    const now = new Date();
    const plan = calculatePlan(afterFacts.facts, afterFacts.usage, now);
    const beforePlan = beforeFacts && calculatePlan(beforeFacts.facts, beforeFacts.usage, now);
    if (plan.plan === "pro") {
      await new AccountsRepository(tx).completePlanChoice(accountId, now);
      const ownedVaults = await tx.select({id: vaults.id}).from(vaults).where(eq(vaults.accountId, accountId));
      if (ownedVaults.length) await tx.update(connections).set({tariffPaused: false, updatedAt: now})
        .where(and(inArray(connections.vaultId, ownedVaults.map((vault) => vault.id)), eq(connections.tariffPaused, true)));
      await tx.delete(quotaSelections).where(eq(quotaSelections.accountId, accountId));
    }
    if (before.length) {
      const previous = new Map(before.map((connection) => [connection.id, connection]));
      const restored = new Set((await admitted()).filter((connection) => {
        const old = previous.get(connection.id);
        return old !== undefined && connection.state === "active" && !connection.paused && !plan.over_limit &&
          (old.paused || beforePlan!.over_limit);
      }).map((connection) => connection.vaultId));
      for (const id of [...restored].sort()) {
        // Disconnect's purge already records this transaction's wake; never coalesce a concurrent bump.
        if (id === wakeRecordedFor?.(result)) continue;
        await tx.update(vaults).set({manifestVersion: sql`${vaults.manifestVersion} + 1`, updatedAt: now})
          .where(and(eq(vaults.id, id), sql`${vaults.manifestVersion} > 0`));
      }
    }
    return result;
  }

  /** Deletion is independent of Free/Pro and remains a business-operation safeguard. */
  async assertAccount(accountId: string, executor?: DbExecutor): Promise<void> {
    if (!this.config.config.billingEnabled) return;
    await this.assertNotDeleting(accountId, executor);
  }

  /** Platform delegation must refuse an in-flight deletion even when billing is switched off. */
  async assertNotDeleting(accountId: string, executor?: DbExecutor): Promise<void> {
    try {
      const [account] = await (executor ?? this.database.db).select({deleting: billingAccounts.deleting}).from(billingAccounts).where(eq(billingAccounts.accountId, accountId));
      if (account?.deleting) throw new AccountDeleting();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new AccountPlanUnavailable(error);
    }
  }
  async assertVault(vaultId: string, executor?: DbExecutor): Promise<void> {
    try {
      const [vault] = await (executor ?? this.database.db).select({accountId: vaults.accountId}).from(vaults).where(eq(vaults.id, vaultId));
      if (!vault) throw new AccountPlanUnavailable();
      await this.assertAccount(vault.accountId, executor);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new AccountPlanUnavailable(error);
    }
  }
}
