import { Injectable } from "@nestjs/common";
import { and, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { DbExecutor } from "../../platform/db/database.js";
import { ApiError } from "../../platform/http/api-error.js";
import { mintVaultScopeForOperator } from "../../platform/db/scope/vault-scope.operator.js";
import { PushRegistrationsUnscopedRepository } from "../connections/unscoped/push-registrations.repository.js";
import { connections } from "../connections/connections.table.js";
import { ConnectionLifecycleService } from "../connections/connection-lifecycle.service.js";
import { accounts } from "../identity/accounts.table.js";
import { LoopsService } from "../identity/loops.service.js";
import { vaults } from "../identity/vaults.table.js";
import {
  billingAccounts,
  billingCheckouts,
  billingTransactions,
  billingCustomers,
  accountSubscriptions,
  billingOperations,
  billingPaddleTransactions,
  billingSubscriptions,
  retiredBillingIdentities,
} from "./billing.table.js";
import { BillingService } from "./billing.service.js";
import { BillingReconciliation } from "./billing.reconciliation.js";
import {
  PaddleUnavailable,
  paddleId,
  paddleSubscriptionSchema,
  paddleTransactionSchema,
  paddleAdjustmentSchema,
} from "./paddle.js";
import { freeTrialStart, financialContribution, offerMatches, paymentCaptured } from "./payment-facts.js";
import {
  canonicalHash,
  type BillingOperation,
} from "./unscoped/billing.repository.js";

const requestSchema = z.strictObject({
  action: z.enum([
    "grant",
    "past-due-to-manual",
    "extend",
    "indefinite",
    "revoke",
    "reconcile",
    "resolve-checkout",
    "resolve-customer",
    "delete-account",
  ]),
  accountId: z.uuid(),
  operationId: z.uuid(),
  actor: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(1000),
  until: z.iso.datetime({ offset: false }).optional(),
  indefinite: z.boolean().optional(),
  grantId: z.uuid().optional(),
  subscriptionId: z.uuid().optional(),
  attemptId: z.uuid().optional(),
  transactionId: paddleId("txn").optional(),
  customerId: paddleId("ctm").optional(),
  absent: z.boolean().optional(),
  evidence: z.string().trim().min(1).max(500).optional(),
});
export type BillingOperatorRequest = z.infer<typeof requestSchema>;
export interface BillingOperatorOutcome {
  exitCode: 0 | 1 | 2 | 3;
  result: Record<string, unknown>;
}
const completedPhases = ["succeeded", "noop", "revoked", "deleted"];
@Injectable()
export class BillingOperatorService {
  constructor(
    readonly billing: BillingService,
    readonly reconciliation: BillingReconciliation,
    readonly lifecycle: ConnectionLifecycleService,
    readonly loops: LoopsService,
  ) {}
  async execute(value: unknown): Promise<BillingOperatorOutcome> {
    if (!this.billing.config.config.billingEnabled) return {
      exitCode: 2, result: {state: "disabled", message: "Billing is disabled"},
    };
    const parsed = requestSchema.safeParse(value);
    if (!parsed.success)
      return {
        exitCode: 2,
        result: { state: "invalid", message: "Invalid operator arguments" },
      };
    const request = parsed.data;
    if (!this.validArguments(request))
      return {
        exitCode: 2,
        result: {
          state: "invalid",
          message: "Arguments do not match the selected operation",
        },
      };
    const env = this.billing.config.config.billing.environment ?? "off";
    const db = this.billing.database.db;
    const repo = this.billing.repository;
    const hash = canonicalHash({
      accountId: request.accountId,
      environment: env,
      action: request.action,
      request,
      actor: request.actor,
      reason: request.reason,
      evidence: request.evidence ?? null,
    });
    const [recorded] = await db
      .select()
      .from(billingOperations)
      .where(eq(billingOperations.id, request.operationId));
    if (recorded && recorded.requestHash !== hash)
      return {
        exitCode: 2,
        result: {
          operation_id: request.operationId,
          state: "conflict",
          message: "Operation UUID already has different arguments",
        },
      };
    if (recorded && completedPhases.includes(recorded.phase))
      return {
        exitCode: 0,
        result: {
          operation_id: recorded.id,
          state: recorded.phase,
          ...recorded.result,
        },
      };
    let operation: BillingOperation | undefined;
    try {
      operation = await repo.locked(request.accountId, (tx) =>
        repo.begin(tx, {
          id: request.operationId,
          accountId: request.accountId,
          environment: env,
          action: request.action,
          request,
          actor: request.actor,
          reason: request.reason,
          ...(request.evidence ? { evidence: request.evidence } : {}),
        }),
      );
      let outcome: BillingOperatorOutcome;
      if (request.action === "reconcile") {
        await this.billing.requestReconciliation(request.accountId);
        outcome = await this.finish(operation, "succeeded", { accepted: true });
      } else if (request.action === "delete-account")
        outcome = await this.deleteAccount(request, operation);
      else if (request.action === "past-due-to-manual")
        outcome = await this.pastDueToManual(request, operation);
      else if (request.action === "resolve-checkout")
        outcome = await this.resolveCheckout(request, operation);
      else if (request.action === "resolve-customer")
        outcome = await this.resolveCustomer(request, operation);
      else outcome = await this.manual(request, operation);
      this.billing.metrics.billingOutcome(
        request.action === "delete-account" ? "deletion" : "manual",
        outcome.exitCode === 0
          ? "success"
          : outcome.exitCode === 3
            ? "unresolved"
            : "refused",
      );
      return outcome;
    } catch (error) {
      this.billing.metrics.billingOutcome(
        request.action === "delete-account" ? "deletion" : "manual",
        "failure",
      );
      const pending =
        error instanceof PaddleUnavailable ||
        (error instanceof ApiError && error.getStatus() === 503);
      if (operation && request.action !== "past-due-to-manual") {
        try {
          await repo.locked(request.accountId, async (tx) => {
            const [current] = await tx
              .select()
              .from(billingOperations)
              .where(eq(billingOperations.id, operation!.id));
            if (current)
              await repo.transition(
                tx,
                current,
                pending ? "unresolved" : "refused",
                { state: pending ? "unresolved" : "refused" },
              );
          });
        } catch {}
      }
      return {
        exitCode: pending ? 3 : error instanceof ApiError ? 2 : 1,
        result: {
          operation_id: request.operationId,
          state: pending
            ? "unresolved"
            : error instanceof ApiError
              ? "refused"
              : "failed",
          message:
            error instanceof ApiError
              ? "Billing operation refused; inspect audit and existing obligations"
              : "Billing operation did not complete",
        },
      };
    }
  }
  validArguments(r: BillingOperatorRequest): boolean {
    const has = (key: keyof BillingOperatorRequest) => r[key] !== undefined;
    const allowed: Record<
      BillingOperatorRequest["action"],
      (keyof BillingOperatorRequest)[]
    > = {
      grant: ["until", "indefinite", "evidence"],
      "past-due-to-manual": ["subscriptionId", "until", "indefinite", "evidence"],
      extend: ["grantId", "until", "evidence"],
      indefinite: ["grantId", "evidence"],
      revoke: ["grantId", "evidence"],
      reconcile: [],
      "resolve-checkout": ["attemptId", "transactionId", "absent", "evidence"],
      "resolve-customer": ["customerId", "evidence"],
      "delete-account": [],
    };
    const optional: (keyof BillingOperatorRequest)[] = [
      "until",
      "indefinite",
      "grantId",
      "subscriptionId",
      "attemptId",
      "transactionId",
      "customerId",
      "absent",
      "evidence",
    ];
    if (optional.some((k) => has(k) && !allowed[r.action].includes(k)))
      return false;
    if (r.action === "grant") return has("until") !== (r.indefinite === true);
    if (r.action === "past-due-to-manual")
      return has("subscriptionId") && (has("until") !== (r.indefinite === true));
    if (r.action === "extend") return has("grantId") && has("until");
    if (r.action === "indefinite" || r.action === "revoke")
      return has("grantId");
    if (r.action === "resolve-checkout")
      return (
        has("attemptId") &&
        has("evidence") &&
        has("transactionId") !== (r.absent === true)
      );
    if (r.action === "resolve-customer")
      return has("customerId") && has("evidence");
    return true;
  }
  async finish(
    operation: BillingOperation,
    phase: string,
    result: Record<string, unknown>,
    exitCode: 0 | 3 = 0,
  ): Promise<BillingOperatorOutcome> {
    await this.billing.repository.locked(operation.accountId!, (tx) =>
      this.billing.repository.transition(tx, operation, phase, result),
    );
    return {
      exitCode,
      result: { operation_id: operation.id, state: phase, ...result },
    };
  }
  async manual(
    request: BillingOperatorRequest,
    operation: BillingOperation,
    verified?: string,
  ): Promise<BillingOperatorOutcome> {
    const db = this.billing.database.db;
    const repo = this.billing.repository;
    if (request.action !== "revoke" && !verified) {
      await this.billing.discoverOccupancy(request.accountId);
      const attempts = await db
        .select()
        .from(billingCheckouts)
        .where(
          and(
            eq(billingCheckouts.accountId, request.accountId),
            notInArray(billingCheckouts.state, ["completed", "canceled"]),
          ),
        );
      for (const attempt of attempts)
        if (
          (await this.billing.cancelCheckout(request.accountId, attempt.id))
            .state !== "canceled"
        )
          return this.finish(
            operation,
            "unresolved",
            { attempt_id: attempt.id },
            3,
          );
    }
    return repo.locked(request.accountId, (tx) => this.billing.access.settlePlanTransition(request.accountId, tx, async () => {
      const [current] = await tx
        .select()
        .from(billingOperations)
        .where(eq(billingOperations.id, operation.id));
      if (verified && (
        current?.revision !== operation.revision ||
        canonicalHash(await this.transitionFacts(tx, request.accountId)) !== verified
      ))
        throw new PaddleUnavailable(false);
      operation = current!;
      if (completedPhases.includes(operation.phase))
        return {
          exitCode: 0 as const,
          result: {
            operation_id: operation.id,
            state: operation.phase,
            ...operation.result,
          },
        };
      const unresolved = await tx
        .select()
        .from(billingOperations)
        .where(
          and(
            eq(billingOperations.accountId, request.accountId),
            ne(billingOperations.id, operation.id),
            ne(billingOperations.action, "reconcile-pass"),
            notInArray(billingOperations.phase, [
              "succeeded",
              "noop",
              "revoked",
              "deleted",
              "completed",
              "canceled",
              "created",
              "customer_bound",
              "refused",
            ]),
          ),
        );
      if (
        request.action !== "revoke" &&
        unresolved.some(
          (o) =>
            !(
              o.phase === "reserved" &&
              ["grant", "extend", "indefinite"].includes(o.action) &&
              (o.createdAt > operation.createdAt ||
                (o.createdAt.getTime() === operation.createdAt.getTime() &&
                  o.id > operation.id))
            ),
        )
      )
        throw new ApiError(
          409,
          "billing_operation_unresolved",
          "Another operation remains unresolved",
        );
      const [grant] = request.grantId
        ? await tx
            .select()
            .from(accountSubscriptions)
            .where(
              and(
                eq(accountSubscriptions.id, request.grantId),
                eq(accountSubscriptions.source, "manual"),
                eq(accountSubscriptions.accountId, request.accountId),
              ),
            )
        : [];
      if (request.grantId && !grant)
        throw new ApiError(404, "not_found", "No such Manual access grant");
      const now = new Date();
      let phase = "succeeded";
      let grantId = grant?.id;
      if (request.action === "revoke") {
        if (grant!.revokedAt) phase = "noop";
        else
          await tx
            .update(accountSubscriptions)
            .set({ revokedAt: now, lastOperationId: operation.id })
            .where(eq(accountSubscriptions.id, grant!.id));
      } else {
        if (grant?.revokedAt)
          throw new ApiError(
            409,
            "billing_source_occupied",
            "Revoked grants cannot revive",
          );
        await this.billing.assertIssuance(
          tx,
          request.accountId,
          grant?.id,
          operation.id,
        );
        const attempts = await tx
          .select()
          .from(billingCheckouts)
          .where(
            and(
              eq(billingCheckouts.accountId, request.accountId),
              notInArray(billingCheckouts.state, ["canceled", "completed"]),
            ),
          );
        if (attempts.length)
          throw new ApiError(
            409,
            "billing_checkout_pending",
            "Checkout remains payable or unresolved",
          );
        const until = request.until ? new Date(request.until) : null;
        if (request.action === "grant") {
          if (until && until <= now)
            throw new ApiError(
              400,
              "validation_failed",
              "Grant deadline must be future",
            );
          grantId = randomUUID();
          await tx.insert(accountSubscriptions).values({
            id: grantId,
            accountId: request.accountId,
            startsAt: now,
            expiresAt: until,
            indefinite: request.indefinite === true,
            operationId: operation.id,
            lastOperationId: operation.id,
          });
        } else if (request.action === "indefinite") {
          if (grant!.indefinite) phase = "noop";
          else
            await tx
              .update(accountSubscriptions)
              .set({
                indefinite: true,
                expiresAt: null,
                lastOperationId: operation.id,
                ...(grant!.expiresAt! <= now ? { startsAt: now } : {}),
              })
              .where(eq(accountSubscriptions.id, grant!.id));
        } else if (request.action === "extend") {
          if (grant!.indefinite || !until || until < grant!.expiresAt!)
            throw new ApiError(
              409,
              "billing_source_occupied",
              "An extension cannot shorten or make indefinite access finite",
            );
          if (until.getTime() === grant!.expiresAt!.getTime()) phase = "noop";
          else {
            if (until <= now)
              throw new ApiError(
                400,
                "validation_failed",
                "Extension deadline must be future",
              );
            await tx
              .update(accountSubscriptions)
              .set({
                expiresAt: until,
                lastOperationId: operation.id,
                ...(grant!.expiresAt! <= now ? { startsAt: now } : {}),
              })
              .where(eq(accountSubscriptions.id, grant!.id));
          }
        }
      }
      const [term] = await tx.select().from(accountSubscriptions).where(eq(accountSubscriptions.id, grantId!));
      const result = {
        ...(operation.action === "past-due-to-manual" ? operation.result : {}),
        grant_id: grantId!, subscription_id: grantId!, recorded_at: now.toISOString(),
        term: { starts_at: term!.startsAt.toISOString(), expires_at: term!.expiresAt?.toISOString() ?? null,
          indefinite: term!.indefinite, revoked_at: term!.revokedAt?.toISOString() ?? null },
      };
      await repo.transition(tx, operation, phase, result);
      return {
        exitCode: 0 as const,
        result: { operation_id: operation.id, state: phase, ...result },
      };
    }));
  }
  async transitionFacts(tx: DbExecutor, accountId: string) {
    const [state] = await tx.select().from(billingAccounts).where(eq(billingAccounts.accountId, accountId));
    const customers = await tx.select().from(billingCustomers).where(eq(billingCustomers.accountId, accountId));
    const subscriptions = await tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.accountId, accountId)).orderBy(billingSubscriptions.environment, billingSubscriptions.id);
    const attempts = await tx.select().from(billingCheckouts).where(eq(billingCheckouts.accountId, accountId)).orderBy(billingCheckouts.id);
    const payments = await tx.select().from(billingPaddleTransactions).where(eq(billingPaddleTransactions.accountId, accountId)).orderBy(billingPaddleTransactions.environment, billingPaddleTransactions.id);
    const terms = await tx.select().from(accountSubscriptions).where(eq(accountSubscriptions.accountId, accountId)).orderBy(accountSubscriptions.id);
    return { generation: state!.generation, deleting: state!.deleting, customers, subscriptions, attempts, payments, terms };
  }
  async pastDueToManual(request: BillingOperatorRequest, operation: BillingOperation): Promise<BillingOperatorOutcome> {
    const repo = this.billing.repository;
    let claimed = false;
    try {
      const snapshot = await repo.locked(request.accountId, async tx => {
        const [current] = await tx.select().from(billingOperations).where(eq(billingOperations.id, operation.id));
        if (!current || current.revision !== operation.revision || (current.leaseUntil && current.leaseUntil > new Date())) return null;
        claimed = true;
        const facts = await this.transitionFacts(tx, request.accountId);
        const others = await tx.select().from(billingOperations).where(and(
          eq(billingOperations.accountId, request.accountId),
          ne(billingOperations.id, operation.id),
          notInArray(billingOperations.action, ["reconcile", "reconcile-pass"]),
          notInArray(billingOperations.phase, [...completedPhases, "completed", "canceled", "created", "customer_bound", "refused"]),
        ));
        if (
          facts.deleting || others.length ||
          facts.attempts.some(a => !["completed", "canceled"].includes(a.state)) ||
          facts.terms.some(t => t.source === "manual" && !t.revokedAt && (t.indefinite || t.expiresAt! > new Date()))
        )
          throw new ApiError(409, "billing_operation_unresolved", "Competing source or operation requires review");
        if (request.until && new Date(request.until) <= new Date()) throw new ApiError(400, "validation_failed", "Grant deadline must be future");
        operation = await repo.transition(tx, current, "checks_started", current.result ?? {});
        await tx.update(billingOperations).set({leaseUntil: new Date(Date.now() + 15 * 60_000)}).where(eq(billingOperations.id, operation.id));
        return facts;
      });
      if (!snapshot) return {exitCode: 3, result: {operation_id: operation.id, state: "unresolved"}};
      const target = snapshot.subscriptions.find(s => s.commonSubscriptionId === request.subscriptionId);
      const customer = snapshot.customers[0];
      if (
        !target || !customer || target.environment !== operation.environment ||
        customer.environment !== operation.environment || target.customerId !== customer.customerId
      )
        throw new ApiError(409, "billing_identity_conflict", "No owned Paddle relationship");
      const read = async () => {
        const subscriptions = await this.billing.paddle.list(`/subscriptions?customer_id=${customer.customerId}&per_page=200&status=active,canceled,past_due,paused,trialing`, paddleSubscriptionSchema);
        if (
          !subscriptions.some(s => s.id === target.id) ||
          subscriptions.some(s => s.customer_id !== customer.customerId) ||
          new Set(subscriptions.map(s => s.id)).size !== subscriptions.length
        ) throw new PaddleUnavailable(false);
        const transactions = await this.billing.paddle.list(`/transactions?customer_id=${customer.customerId}&per_page=200`, paddleTransactionSchema);
        for (const known of snapshot.payments.filter(p => p.environment === operation.environment))
          if (!transactions.some(t => t.id === known.id)) transactions.push(await this.billing.paddle.get(`/transactions/${known.id}`, paddleTransactionSchema));
        const payments = [];
        for (const transaction of transactions) {
          if (transaction.customer_id !== customer.customerId) throw new ApiError(409, "billing_identity_conflict", "Payment customer mismatch");
          const known = snapshot.payments.find(p => p.id === transaction.id && p.environment === operation.environment);
          if (known && (known.providerUpdatedAt > new Date(transaction.updated_at) || known.verification.transaction_currency !== transaction.currency_code)) throw new PaddleUnavailable(false);
          const adjustments = await this.billing.paddle.list(`/adjustments?transaction_id=${transaction.id}&per_page=50`, paddleAdjustmentSchema);
          if (known?.verification.adjustments.some(a => !adjustments.some(b => b.id === a.id && new Date(b.updated_at) >= new Date(a.updated_at)))) throw new PaddleUnavailable(false);
          const financial = financialContribution(transaction, adjustments);
          const captured = paymentCaptured(transaction);
          const attempt = snapshot.attempts.find(a => a.transactionId === transaction.id);
          const trial = !!known?.verification.complete_at && target.originatingTransactionId === transaction.id &&
            !!attempt && transaction.status === "completed" && freeTrialStart(transaction) &&
            offerMatches(transaction, this.billing.expected(attempt, customer.customerId)) &&
            !financial.unresolved && adjustments.length === 0;
          payments.push({transaction, adjustments, financial, captured, trial, eligible: !!known?.eligible && financial.eligible && captured.eligible, unresolved: financial.unresolved});
        }
        return {subscriptions: subscriptions.sort((a,b) => a.id.localeCompare(b.id)), payments: payments.sort((a,b) => a.transaction.id.localeCompare(b.transaction.id))};
      };
      const first = await read();
      const before = first.subscriptions.find(s => s.id === target.id)!;
      const blocked = (proof: Awaited<ReturnType<typeof read>>) => proof.payments.some(p => {
        const t = p.transaction;
        if (p.trial) return false;
        if (t.origin === "subscription_payment_method_change" && t.details.totals.grand_total === 0n && p.captured.captured === 0n && !p.financial.unresolved) return false;
        return p.financial.unresolved || !["draft", "ready", "billed", "past_due", "completed", "canceled"].includes(t.status) ||
          (p.captured.captured > 0n && !p.captured.eligible) ||
          (t.status === "completed" && (!p.captured.eligible || !t.billing_period || new Date(t.billing_period.starts_at) >= new Date(t.billing_period.ends_at) || (p.financial.eligible && new Date(t.billing_period.ends_at) > new Date()))) ||
          (t.origin === "api" && !["completed", "canceled"].includes(t.status));
      });
      if (
        blocked(first) || target.unresolved || target.duplicate ||
        target.providerUpdatedAt > new Date(before.updated_at) ||
        !["past_due", "canceled"].includes(before.status) ||
        first.subscriptions.some(s => s.id !== target.id && s.status !== "canceled") ||
        snapshot.subscriptions.some(s => s.commonSubscriptionId !== target.commonSubscriptionId && s.status !== "canceled") ||
        (target.status !== "canceled" && target.paidUntil && target.paidUntil > new Date())
      )
        throw new ApiError(409, "billing_source_occupied", "Paid, paused or uncertain obligations require review");
      operation = await repo.locked(request.accountId, async tx => {
        if (canonicalHash(await this.transitionFacts(tx, request.accountId)) !== canonicalHash(snapshot)) throw new PaddleUnavailable(false);
        return repo.transition(tx, operation,
          before.status !== "canceled" && !operation.result?.cancellation_intent ? "cancel_started" : "verification_started",
          {
            ...operation.result, paddle_subscription_id: target.id, subscription_id: request.subscriptionId,
            cancellation_intent: operation.result?.cancellation_intent === true || before.status !== "canceled",
          },
        );
      });
      // Intent survives response loss and process death: a retry only reads back, never repeats POST.
      if (operation.phase === "cancel_started") {
        try {
          await this.billing.paddle.request("POST", `/subscriptions/${target.id}/cancel`, {effective_from: "immediately"});
        } catch {
          operation = await repo.locked(request.accountId, tx => repo.transition(tx, operation, "cancel_unknown", operation.result ?? {}));
        }
      }
      operation = await repo.locked(request.accountId, tx => repo.transition(tx, operation, "verification_started", operation.result ?? {}));
      const proof = await read();
      const stable = await read();
      if (canonicalHash(proof) !== canonicalHash(stable) || proof.subscriptions.some(s => s.status !== "canceled")) throw new PaddleUnavailable(false);
      const verified = await repo.locked(request.accountId, async tx => {
        if (canonicalHash(await this.transitionFacts(tx, request.accountId)) !== canonicalHash(snapshot)) throw new PaddleUnavailable(false);
        const canceled = proof.subscriptions.find(s => s.id === target.id)!;
        if (target.providerUpdatedAt > new Date(canceled.updated_at)) throw new PaddleUnavailable(false);
        const applied = await tx.update(billingSubscriptions).set({
          status: "canceled", trialStart: null, trialEnd: null, paidUntil: null, graceUntil: null,
          scheduledAction: null, scheduledEffectiveAt: null,
          providerUpdatedAt: new Date(canceled.updated_at), revision: target.revision + 1,
        }).where(and(
          eq(billingSubscriptions.commonSubscriptionId, target.commonSubscriptionId),
          eq(billingSubscriptions.accountId, request.accountId),
          eq(billingSubscriptions.environment, operation.environment),
          eq(billingSubscriptions.revision, target.revision),
        )).returning({id: billingSubscriptions.commonSubscriptionId});
        if (applied.length !== 1) throw new PaddleUnavailable(false);
        for (const payment of proof.payments) {
          const source = snapshot.subscriptions.find(s => s.id === payment.transaction.subscription_id && s.environment === operation.environment);
          await this.billing.recordTransaction(tx, request.accountId, payment, source?.commonSubscriptionId ?? null, true);
        }
        operation = await repo.transition(tx, operation, blocked(proof) ? "operator_review" : "issuance_verified", {
          ...operation.result, verified_at: new Date().toISOString(),
          verified_collections: proof.payments.filter(p => p.captured.eligible).map(p => p.transaction.id),
        });
        return canonicalHash(await this.transitionFacts(tx, request.accountId));
      });
      if (operation.phase === "operator_review") return {exitCode: 2, result: {operation_id: operation.id, state: "operator_review"}};
      return await this.manual({...request, action: "grant"}, operation, verified);
    } catch (error) {
      const [latest] = await this.billing.database.db.select().from(billingOperations).where(eq(billingOperations.id, operation.id));
      if (latest && completedPhases.includes(latest.phase))
        return {exitCode: 0, result: {operation_id: latest.id, state: latest.phase, ...latest.result}};
      if (claimed) await repo.locked(request.accountId, async tx => {
        const [current] = await tx.select().from(billingOperations).where(eq(billingOperations.id, operation.id));
        if (current?.revision === operation.revision && !completedPhases.includes(current.phase))
          await repo.transition(tx, operation, error instanceof PaddleUnavailable ? "unresolved" : operation.result?.cancellation_intent ? "operator_review" : "refused", operation.result ?? {});
      });
      throw error;
    }
  }
  async resolveCheckout(
    request: BillingOperatorRequest,
    operation: BillingOperation,
  ): Promise<BillingOperatorOutcome> {
    const attempt = await this.billing.readAttempt(
      request.accountId,
      request.attemptId!,
    );
    const [creation] = await this.billing.database.db
      .select()
      .from(billingOperations)
      .where(eq(billingOperations.id, attempt.operationId));
    if (!creation) throw new Error("Checkout creation operation missing");
    if (request.absent) {
      // Evidence is an explicit authoritative attestation, never an empty-list inference.
      if (!request.evidence!.startsWith("provider-confirmed-absent:"))
        throw new ApiError(
          400,
          "validation_failed",
          "Absent resolution requires provider-confirmed-absent evidence",
        );
      if (attempt.transactionId) {
        const transaction = await this.billing.paddle.get(
          `/transactions/${attempt.transactionId}`,
          paddleTransactionSchema,
        );
        if (transaction.status !== "canceled")
          throw new ApiError(
            409,
            "billing_checkout_pending",
            "A payable or paid transaction survives",
          );
      }
      await this.billing.repository.locked(request.accountId, async (tx) => {
        await this.billing.repository.transition(tx, creation, "canceled", {
          evidence: request.evidence!,
        });
        await tx.update(billingTransactions).set({outcome: "canceled", updatedAt: new Date()}).where(eq(billingTransactions.id, attempt.commonTransactionId));
        await tx
          .update(billingCheckouts)
          .set({ state: "canceled", updatedAt: new Date() })
          .where(eq(billingCheckouts.id, attempt.id));
      });
      return this.finish(operation, "succeeded", {
        attempt_id: attempt.id,
        resolution: "authoritative_absence",
      });
    }
    const [bound] = await this.billing.database.db
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.accountId, request.accountId));
    if (!bound)
      throw new ApiError(
        409,
        "billing_identity_conflict",
        "Resolve customer ownership first",
      );
    const transaction = await this.billing.paddle.get(
      `/transactions/${request.transactionId!}`,
      paddleTransactionSchema,
    );
    if (
      transaction.origin !== "api" ||
      !offerMatches(
        transaction,
        this.billing.expected(attempt, bound.customerId),
      ) ||
      Date.parse(transaction.created_at) <
        creation.createdAt.getTime() - 60_000 ||
      Date.parse(transaction.created_at) >
        creation.createdAt.getTime() + 16 * 60_000 ||
      (!attempt.transactionId &&
        transaction.custom_data?.moat8_operation !== creation.correlation) ||
      (attempt.transactionId && attempt.transactionId !== transaction.id)
    )
      throw new ApiError(
        409,
        "billing_identity_conflict",
        "Candidate does not match trusted checkout facts",
      );
    await this.billing.repository.locked(request.accountId, async (tx) => {
      await this.billing.repository.transition(tx, creation, "created", {
        transaction_id: transaction.id,
      });
      await tx
        .update(billingCheckouts)
        .set({
          customerId: bound.customerId,
          transactionId: transaction.id,
          state: transaction.status === "canceled" ? "canceled" : "confirming",
          updatedAt: new Date(),
        })
        .where(eq(billingCheckouts.id, attempt.id));
    });
    await this.reconciliation.reconcile(request.accountId);
    return this.finish(operation, "succeeded", {
      attempt_id: attempt.id,
      transaction_id: transaction.id,
      resolution: "validated_candidate",
    });
  }
  async resolveCustomer(
    request: BillingOperatorRequest,
    operation: BillingOperation,
  ): Promise<BillingOperatorOutcome> {
    if (!request.evidence!.startsWith("provider-reviewed:"))
      throw new ApiError(
        400,
        "validation_failed",
        "Customer association requires reviewed provider evidence",
      );
    const customer = await this.billing.paddle.get(
      `/customers/${request.customerId!}`,
      z.object({
        id: paddleId("ctm"),
        status: z.string(),
        custom_data: z.record(z.string(), z.unknown()).nullable(),
      }),
    );
    if (customer.status !== "active")
      throw new ApiError(
        409,
        "billing_identity_conflict",
        "Customer is not active",
      );
    await this.billing.repository.locked(request.accountId, async (tx) => {
      await this.billing.bindCustomer(
        tx,
        request.accountId,
        customer.id,
        operation,
      );
      const unresolved = await tx
        .select()
        .from(billingOperations)
        .where(
          and(
            eq(billingOperations.accountId, request.accountId),
            inArray(billingOperations.phase, [
              "customer_unknown",
              "customer_conflict",
              "customer_started",
            ]),
          ),
        );
      if (unresolved.length > 1)
        throw new ApiError(
          409,
          "billing_identity_conflict",
          "Multiple customer operations remain ambiguous",
        );
      for (const creation of unresolved)
        await this.billing.repository.transition(
          tx,
          creation,
          "customer_bound",
          { customer_id: customer.id, evidence: request.evidence! },
        );
    });
    await this.billing.requestReconciliation(request.accountId);
    return this.finish(operation, "succeeded", { customer_id: customer.id });
  }
  async deleteAccount(
    request: BillingOperatorRequest,
    operation: BillingOperation,
  ): Promise<BillingOperatorOutcome> {
    const db = this.billing.database.db;
    const repo = this.billing.repository;
    await repo.locked(request.accountId, async (tx) => {
      if (await new PushRegistrationsUnscopedRepository(tx).hasUnsettled(request.accountId)) {
        throw new ApiError(409, "billing_operation_unresolved", "Push registration cleanup requires recovery before Account deletion");
      }
      const others = await tx
        .select()
        .from(billingOperations)
        .where(
          and(
            eq(billingOperations.accountId, request.accountId),
            eq(billingOperations.action, "delete-account"),
            ne(billingOperations.id, operation.id),
            notInArray(billingOperations.phase, ["deleted", "refused"]),
          ),
        );
      if (
        others.some(
          (o) =>
            o.phase !== "reserved" ||
            o.createdAt < operation.createdAt ||
            (o.createdAt.getTime() === operation.createdAt.getTime() &&
              o.id < operation.id),
        )
      )
        throw new ApiError(
          409,
          "billing_operation_unresolved",
          "Another deletion operation requires recovery",
        );
      await tx
        .update(billingAccounts)
        .set({
          deleting: true,
          generation: sql`${billingAccounts.generation}+1`,
        })
        .where(eq(billingAccounts.accountId, request.accountId));
    });
    const attempts = await db
      .select()
      .from(billingCheckouts)
      .where(
        and(
          eq(billingCheckouts.accountId, request.accountId),
          notInArray(billingCheckouts.state, ["canceled", "completed"]),
        ),
      );
    for (const attempt of attempts)
      if (
        (await this.billing.cancelCheckout(request.accountId, attempt.id))
          .state !== "canceled"
      )
        return this.finish(
          operation,
          "unresolved",
          { stage: "checkout_cleanup", attempt_id: attempt.id },
          3,
        );
    const unknown = await db
      .select()
      .from(billingOperations)
      .where(
        and(
          eq(billingOperations.accountId, request.accountId),
          ne(billingOperations.id, operation.id),
          inArray(billingOperations.phase, [
            "customer_unknown",
            "customer_conflict",
            "customer_started",
            "transaction_unknown",
            "transaction_started",
            "cancel_unknown",
            "cancel_started",
          ]),
        ),
      );
    if (
      unknown.some(
        (o) =>
          o.action !== "deletion-cancel-subscription" ||
          o.result?.parent_operation_id !== operation.id,
      )
    )
      return this.finish(
        operation,
        "unresolved",
        { stage: "unknown_operation_cleanup" },
        3,
      );
    const [customer] = await db
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.accountId, request.accountId));
    if (customer) {
      const subscriptions = await this.billing.paddle.list(
        `/subscriptions?customer_id=${customer.customerId}&per_page=200&status=active,canceled,past_due,paused,trialing`,
        paddleSubscriptionSchema,
      );
      for (const subscription of subscriptions) {
        if (subscription.customer_id !== customer.customerId)
          throw new ApiError(
            409,
            "billing_identity_conflict",
            "Subscription ownership conflict",
          );
        const childId = derivedUuid(operation.id + subscription.id);
        const [existingChild] = await db
          .select()
          .from(billingOperations)
          .where(eq(billingOperations.id, childId));
        if (subscription.status === "canceled" && !existingChild) continue;
        let child = await repo.locked(request.accountId, (tx) =>
          repo.begin(tx, {
            id: childId,
            accountId: request.accountId,
            environment: customer.environment,
            action: "deletion-cancel-subscription",
            request: { subscription_id: subscription.id },
            actor: request.actor,
            reason: request.reason,
          }),
        );
        if (child.phase === "reserved" && subscription.status !== "canceled") {
          child = await repo.locked(request.accountId, (tx) =>
            repo.transition(tx, child, "cancel_started", {
              parent_operation_id: operation.id,
              subscription_id: subscription.id,
            }),
          );
          try {
            await this.billing.paddle.request(
              "POST",
              `/subscriptions/${subscription.id}/cancel`,
              { effective_from: "immediately" },
            );
          } catch (error) {
            await repo.locked(request.accountId, (tx) =>
              repo.transition(
                tx,
                child,
                error instanceof PaddleUnavailable &&
                  !error.unknownOutcome &&
                  error.status === 429
                  ? "reserved"
                  : "cancel_unknown",
              ),
            );
          }
        }
        const verified = await this.billing.paddle.get(
          `/subscriptions/${subscription.id}`,
          paddleSubscriptionSchema,
        );
        if (
          verified.status !== "canceled" ||
          verified.customer_id !== customer.customerId
        )
          return this.finish(
            operation,
            "unresolved",
            { stage: "subscription_cleanup", subscription_id: subscription.id },
            3,
          );
        const [latest] = await db
          .select()
          .from(billingOperations)
          .where(eq(billingOperations.id, childId));
        if (latest && latest.phase !== "canceled")
          await repo.locked(request.accountId, (tx) =>
            repo.transition(tx, latest, "canceled", {
              subscription_id: subscription.id,
            }),
          );
      }
    }
    const snapshot = await repo.locked(request.accountId, async (tx) => {
      const [state] = await tx
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.accountId, request.accountId));
      return state!.generation;
    });
    const final = customer
      ? await this.billing.paddle.list(
          `/subscriptions?customer_id=${customer.customerId}&per_page=200&status=active,canceled,past_due,paused,trialing`,
          paddleSubscriptionSchema,
        )
      : [];
    if (
      final.some(
        (s) =>
          s.status !== "canceled" || s.customer_id !== customer!.customerId,
      )
    )
      return this.finish(
        operation,
        "unresolved",
        { stage: "final_discovery" },
        3,
      );
    operation = await repo.locked(request.accountId, async (tx) => {
      const [state] = await tx
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.accountId, request.accountId));
      if (state!.generation !== snapshot) throw new PaddleUnavailable(false);
      const [current] = await tx
        .select()
        .from(billingOperations)
        .where(eq(billingOperations.id, operation.id));
      if (current?.revision !== operation.revision)
        throw new PaddleUnavailable(false);
      return repo.transition(tx, operation, "cleanup_verified", {
        stage: "future_charges_verified_stopped",
      });
    });
    const live = await db
      .select({ connectionId: connections.id, vaultId: connections.vaultId })
      .from(connections)
      .innerJoin(vaults, eq(connections.vaultId, vaults.id))
      .where(
        and(
          eq(vaults.accountId, request.accountId),
          ne(connections.state, "disconnected"),
        ),
      );
    for (const { connectionId, vaultId } of live)
      await this.lifecycle.disconnect(
        mintVaultScopeForOperator({ connectionId, vaultId }),
        connectionId,
      );
    const { email, outcome } = await repo.locked(request.accountId, async (tx) => {
      const [state] = await tx
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.accountId, request.accountId));
      if (state!.generation !== snapshot) throw new PaddleUnavailable(false);
      const [current] = await tx
        .select()
        .from(billingOperations)
        .where(eq(billingOperations.id, operation.id));
      const attempts = await tx
        .select()
        .from(billingCheckouts)
        .where(eq(billingCheckouts.accountId, request.accountId));
      const ops = await tx
        .select()
        .from(billingOperations)
        .where(eq(billingOperations.accountId, request.accountId));
      const identities = [
        ...(customer ? [customer.customerId] : []),
        ...final.map((s) => s.id),
        ...attempts.flatMap((a) => (a.transactionId ? [a.transactionId] : [])),
        ...ops.map((o) => o.correlation),
      ];
      for (const externalId of identities)
        await tx
          .insert(retiredBillingIdentities)
          .values({
            environment: customer?.environment ?? operation.environment,
            externalId,
            operationId: operation.id,
          })
          .onConflictDoNothing();
      if (current?.revision !== operation.revision)
        throw new PaddleUnavailable(false);
      // Cached selected provider facts are operational state, never retained audit history.
      await tx
        .update(billingOperations)
        .set({ result: {} })
        .where(eq(billingOperations.accountId, request.accountId));
      await repo.transition(tx, operation, "deleted", {
        charges_stopped: true,
      });
      // Read before the row is gone: Loops knows the contact by the address, and nothing keeps it after.
      const [account] = await tx
        .select({ email: accounts.email })
        .from(accounts)
        .where(eq(accounts.id, request.accountId));
      await tx.delete(accounts).where(eq(accounts.id, request.accountId));
      return {
        email: account!.email,
        outcome: {
          exitCode: 0 as const,
          result: {
            operation_id: operation.id,
            state: "deleted",
            charges_stopped: true,
          },
        },
      };
    });
    // Only now — the transaction has committed, the Account is gone for good. `deleted` never rejects,
    // so a Loops that is down costs a log line and never un-deletes anything. Awaited, not `void`: this runs in a one-shot CLI and the process
    // should not end with the request in flight; the cost is at most its 5 s timeout.
    // ponytail: a crash between the commit and this call leaves the contact in Loops; delete it by
    // hand there — an operator retry sees the operation as already `deleted` and returns early.
    await this.loops.deleted({ accountId: request.accountId, email });
    return outcome;
  }
}
function derivedUuid(value: string): string {
  const hex = createHash("sha256").update(value).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
