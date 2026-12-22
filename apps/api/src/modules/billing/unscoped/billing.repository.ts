import { and, eq, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import type { Database, DbExecutor } from "../../../platform/db/database.js";
import { ApiError } from "../../../platform/http/api-error.js";
import { accounts } from "../../identity/accounts.table.js";
import {
  billingAccounts,
  billingAudit,
  billingOperations,
} from "../billing.table.js";

export type BillingOperation = typeof billingOperations.$inferSelect;
export function canonicalHash(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    typeof v === "bigint"
      ? v.toString()
      : v instanceof Date
        ? v.toISOString()
        : Array.isArray(v)
          ? v.map(canonical)
          : v !== null && typeof v === "object"
            ? Object.fromEntries(
                Object.entries(v)
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([k, x]) => [k, canonical(x)]),
              )
            : v;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
/** Shared Account-first boundary for billing and Connection admission writers. */
export async function acquireBillingAccountLock(tx: DbExecutor, accountId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`billing-account:${accountId}`},0))`);
}
/** Account ownership is explicit here; operator and webhook resolution are the only unscoped doors. */
export class BillingRepository {
  constructor(readonly db: Database) {}
  async locked<T>(
    accountId: string,
    work: (tx: DbExecutor) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await acquireBillingAccountLock(tx, accountId);
      const [account] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.id, accountId));
      if (!account) throw new ApiError(404, "not_found", "No such Account");
      await tx
        .insert(billingAccounts)
        .values({ accountId })
        .onConflictDoNothing();
      return work(tx);
    });
  }
  async begin(
    tx: DbExecutor,
    input: {
      id: string;
      accountId: string;
      environment: string;
      action: string;
      request: unknown;
      actor: string;
      reason: string;
      evidence?: string;
    },
  ): Promise<BillingOperation> {
    const requestHash = canonicalHash({
      accountId: input.accountId,
      environment: input.environment,
      action: input.action,
      request: input.request,
      actor: input.actor,
      reason: input.reason,
      evidence: input.evidence ?? null,
    });
    const [existing] = await tx
      .select()
      .from(billingOperations)
      .where(eq(billingOperations.id, input.id));
    if (existing) {
      if (
        existing.requestHash !== requestHash ||
        existing.accountId !== input.accountId
      )
        throw new ApiError(
          409,
          "billing_operation_unresolved",
          "Operation identity was reused with different arguments",
        );
      return existing;
    }
    const [operation] = await tx
      .insert(billingOperations)
      .values({
        id: input.id,
        accountId: input.accountId,
        environment: input.environment,
        action: input.action,
        requestHash,
        actor: input.actor,
        reason: input.reason,
        evidence: input.evidence ?? null,
        phase: "reserved",
        correlation: randomUUID(),
      })
      .returning();
    if (!operation) throw new Error("operation insert failed");
    await this.audit(tx, operation, "reserved");
    return operation;
  }
  async transition(
    tx: DbExecutor,
    operation: BillingOperation,
    phase: string,
    result?: Record<string, unknown>,
  ): Promise<BillingOperation> {
    const [updated] = await tx
      .update(billingOperations)
      .set({
        phase,
        revision: operation.revision + 1,
        leaseUntil: phase.endsWith("started")
          ? new Date(Date.now() + 30_000)
          : null,
        updatedAt: new Date(),
        ...(result === undefined ? {} : { result }),
      })
      .where(
        and(
          eq(billingOperations.id, operation.id),
          eq(billingOperations.revision, operation.revision),
        ),
      )
      .returning();
    if (!updated)
      throw new ApiError(
        409,
        "billing_operation_unresolved",
        "A newer billing operation result already exists",
      );
    await this.audit(tx, updated, phase);
    return updated;
  }
  async audit(
    tx: DbExecutor,
    operation: BillingOperation,
    result: string,
  ): Promise<void> {
    await tx
      .insert(billingAudit)
      .values({
        operationId: operation.id,
        action: operation.action,
        actor: operation.actor,
        reason: operation.reason,
        result,
        evidence: operation.evidence,
      });
  }
}
