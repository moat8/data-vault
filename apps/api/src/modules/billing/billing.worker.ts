import { Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Worker } from "bullmq";
import { BillingService } from "./billing.service.js";
import { BillingReconciliation } from "./billing.reconciliation.js";
import {
  billingAccounts,
  billingInbox,
  billingOperations,
} from "./billing.table.js";
import { MetricsService } from "../../platform/metrics/metrics.service.js";

@Injectable()
export class BillingWorker implements OnApplicationShutdown {
  readonly #logger = new Logger(BillingWorker.name);
  #timer: ReturnType<typeof setInterval> | undefined;
  #sweeping = false;
  #worker: Worker<{ accountId?: string }> | undefined;
  constructor(
    readonly billing: BillingService,
    readonly reconciliation: BillingReconciliation,
    readonly metrics: MetricsService,
  ) {}
  start(): boolean {
    if (!this.billing.config.config.billingEnabled) return false;
    if (this.#worker || this.#timer) return true;
    if (!this.billing.config.config.billing.environment) return false;
    this.#timer = setInterval(() => {
      if (!this.#sweeping)
        void this.sweep().catch(() =>
          this.#logger.warn("Billing database recovery sweep deferred"),
        );
    }, 60_000);
    this.#timer.unref();
    if (!this.billing.queues.isConfigured) {
      this.#logger.warn(
        "Billing uses database recovery while Redis is unconfigured",
      );
      return true;
    }
    this.#worker = this.billing.queues.createWorker<{ accountId?: string }>(
      "billing",
      async (job) => {
        if (job.data.accountId) await this.process(job.data.accountId);
        else await this.sweep();
      },
      { concurrency: 1 },
    );
    return true;
  }
  async schedule(): Promise<boolean> {
    if (!this.billing.config.config.billingEnabled) return false;
    if (
      !this.billing.config.config.billing.environment ||
      !this.billing.queues.isConfigured
    )
      return false;
    await this.billing.queues
      .queue("billing")
      .upsertJobScheduler(
        "billing-recovery",
        { every: 60_000 },
        { name: "billing-recovery", data: {} },
      );
    return true;
  }
  async sweep(): Promise<void> {
    if (!this.billing.config.config.billingEnabled) return;
    if (this.#sweeping) return;
    this.#sweeping = true;
    try {
      if (this.billing.config.config.billing.purchasesEnabled)
        await this.billing
          .validateCatalog()
          .catch(() =>
            this.#logger.warn(
              "Billing catalog refresh unavailable; new purchases require revalidation",
            ),
          );
      const db = this.billing.database.db;
      const cutoff = new Date(Date.now() - 15 * 60_000);
      const rows = await db
        .select()
        .from(billingAccounts)
        .where(
          or(
            eq(billingAccounts.reconciliationRequested, true),
            isNull(billingAccounts.reconciledAt),
            lt(billingAccounts.reconciledAt, cutoff),
          ),
        )
        .orderBy(asc(billingAccounts.reconciledAt))
        .limit(100);
      for (const row of rows) await this.process(row.accountId);
      const [oldest] = await db
        .select({ createdAt: billingOperations.createdAt })
        .from(billingOperations)
        .where(
          sql`${billingOperations.phase} in ('unresolved','customer_unknown','customer_conflict','transaction_unknown','cancel_unknown')`,
        )
        .orderBy(asc(billingOperations.createdAt))
        .limit(1);
      const [coverage] = await db
        .select({ at: billingAccounts.reconciledAt })
        .from(billingAccounts)
        .orderBy(asc(billingAccounts.reconciledAt))
        .limit(1);
      const deletions = await db
        .select({ id: billingAccounts.accountId })
        .from(billingAccounts)
        .where(eq(billingAccounts.deleting, true));
      const unknown = await db
        .select({ id: billingInbox.eventId })
        .from(billingInbox)
        .where(eq(billingInbox.phase, "quarantined"))
        .limit(1);
      if (unknown.length)
        this.metrics.billingOutcome("ownership", "unresolved");
      this.metrics.billingBacklog(
        oldest
          ? Math.max(0, (Date.now() - oldest.createdAt.getTime()) / 1000)
          : 0,
        coverage?.at
          ? Math.max(0, (Date.now() - coverage.at.getTime()) / 1000)
          : 0,
        deletions.length,
      );
    } finally {
      this.#sweeping = false;
    }
  }
  onApplicationShutdown(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }
  async process(accountId: string): Promise<void> {
    if (!this.billing.config.config.billingEnabled) return;
    try {
      await this.reconciliation.reconcile(accountId);
      this.metrics.billingOutcome("reconciliation", "success");
    } catch (error) {
      this.metrics.billingOutcome("reconciliation", "failure");
      this.#logger.warn(
        "Billing reconciliation deferred; durable facts retained",
      );
      await this.billing.repository.locked(accountId, async (tx) => {
        await tx
          .update(billingAccounts)
          .set({ reconciliationRequested: true })
          .where(eq(billingAccounts.accountId, accountId));
      });
    }
  }
}
