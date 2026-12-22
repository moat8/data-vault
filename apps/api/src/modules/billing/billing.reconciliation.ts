import { Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  accountSubscriptions,
  billingAccounts,
  billingAudit,
  billingCheckouts,
  billingCustomers,
  billingInbox,
  billingOperations,
  billingPaddleTransactions,
  billingTransactions,
  billingRenewalClocks,
  billingSubscriptions,
  retiredBillingIdentities,
} from "./billing.table.js";
import { BillingService } from "./billing.service.js";
import {
  PaddleClient,
  PaddleUnavailable,
  paddleAdjustmentSchema,
  paddleId,
  paddleSubscriptionSchema,
  paddleTransactionSchema,
  type PaddleTransaction,
  type PaddleAdjustment,
  type PaddleSubscription,
} from "./paddle.js";
import {
  confirmedTrialPeriod,
  freeTrialStart,
  financialContribution,
  offerMatches,
  paymentCaptured,
  renewalDeadline,
  subscriptionMatches,
  zeroValueSubscriptionUpdate,
} from "./payment-facts.js";
import {
  canonicalHash,
  type BillingOperation,
} from "./unscoped/billing.repository.js";
import { accounts } from "../identity/accounts.table.js";
import { ApiError } from "../../platform/http/api-error.js";
const historySchema = z.object({
  id: z.string(),
  subscription_id: paddleId("sub"),
  occurred_at: z.iso.datetime(),
  detail: z.object({
    action: z.string(),
    transaction_id: z.string().optional(),
    transaction: z.object({ id: z.string() }).optional(),
    current_billing_period: z
      .object({ starts_at: z.iso.datetime(), ends_at: z.iso.datetime() })
      .nullable()
      .optional(),
  }),
});
const customerSchema = z.object({
  id: paddleId("ctm"),
  email: z.string(),
  status: z.string(),
  custom_data: z.object({ moat8_operation: z.string().optional() }).nullable(),
  created_at: z.iso.datetime(),
});

@Injectable()
export class BillingReconciliation {
  readonly #logger = new Logger(BillingReconciliation.name);
  constructor(
    readonly billing: BillingService,
    readonly paddle: PaddleClient,
  ) {}
  /** Every fetch is outside SQL; a complete set commits only under an unchanged receipt generation. */
  async reconcile(accountId: string): Promise<void> {
    if (!this.billing.config.config.billingEnabled) return;
    const repo = this.billing.repository;
    const env = this.billing.config.config.billing.environment;
    if (!env) return;
    let operation: BillingOperation | undefined;
    try {
      operation = await repo.locked(accountId, async (tx) => {
        const op = await repo.begin(tx, {
          id: reconcileId(accountId + env),
          accountId,
          environment: env,
          action: "reconcile-pass",
          request: {},
          actor: "billing-worker",
          reason: "Authoritative billing housekeeping",
        });
        if (op.leaseUntil && op.leaseUntil > new Date()) return undefined;
        const claimed = await repo.transition(
          tx,
          op,
          "read_started",
          op.result ?? {},
        );
        await tx
          .update(billingOperations)
          .set({ leaseUntil: new Date(Date.now() + 15 * 60_000) })
          .where(eq(billingOperations.id, claimed.id));
        return claimed;
      });
      if (!operation) return;
      await this.readAndApply(accountId, operation);
    } catch (error) {
      if (operation)
        await repo.locked(accountId, async (tx) => {
          const [current] = await tx
            .select()
            .from(billingOperations)
            .where(eq(billingOperations.id, operation!.id));
          if (current?.revision === operation!.revision) {
            await tx
              .update(billingOperations)
              .set({
                phase: "retry",
                ...(error instanceof PaddleUnavailable ? {} : { result: {} }),
                leaseUntil: new Date(
                  Date.now() +
                    ((error instanceof Error && "retryAfterSeconds" in error
                      ? Number(error.retryAfterSeconds)
                      : 5) || 5) *
                      1000,
                ),
              })
              .where(
                and(
                  eq(billingOperations.id, current.id),
                  eq(billingOperations.revision, current.revision),
                ),
              );
          }
        });
      throw error;
    }
  }
  async readAndApply(
    accountId: string,
    operation: BillingOperation,
  ): Promise<void> {
    if (!this.billing.config.config.billingEnabled) return;
    const db = this.billing.database.db;
    const repo = this.billing.repository;
    const env = this.billing.config.config.billing.environment;
    if (!env) return;
    await this.recoverCreates(accountId);
    const snapshot = await repo.locked(accountId, async (tx) => {
      const [state] = await tx
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.accountId, accountId));
      const [customer] = await tx
        .select()
        .from(billingCustomers)
        .where(eq(billingCustomers.accountId, accountId));
      const attempts = await tx
        .select()
        .from(billingCheckouts)
        .where(eq(billingCheckouts.accountId, accountId));
      const subscriptions = await tx
        .select()
        .from(billingSubscriptions)
        .where(eq(billingSubscriptions.accountId, accountId));
      const clocks = await tx
        .select()
        .from(billingRenewalClocks)
        .where(eq(billingRenewalClocks.accountId, accountId));
      const payments = await tx
        .select()
        .from(billingPaddleTransactions)
        .where(and(eq(billingPaddleTransactions.accountId, accountId), eq(billingPaddleTransactions.environment, env)));
      const adjustments = payments.flatMap(p => p.verification.adjustments.map(a => ({...a, transactionId: p.id})));
      return {
        generation: state!.generation,
        customer,
        attempts,
        subscriptions,
        clocks,
        payments,
        adjustments,
      };
    });
    if (snapshot.customer && snapshot.customer.environment !== env) throw new Error("Billing customer environment mismatch");
    if (!snapshot.customer) {
      await repo.locked(accountId, (tx) =>
        repo.transition(tx, operation, "completed", {}),
      );
      return;
    }
    const factsHash = canonicalHash({
      generation: snapshot.generation,
      subscriptions: snapshot.subscriptions,
      attempts: snapshot.attempts,
      customer: snapshot.customer,
      payments: snapshot.payments,
      adjustments: snapshot.adjustments,
    });
    type Progress = { next: string | null; items: unknown[] };
    const cached =
      operation.result?.facts_hash === factsHash &&
      typeof operation.result.pages === "object" &&
      operation.result.pages !== null
        ? (operation.result.pages as Record<string, Progress>)
        : {};
    const pages: Record<string, Progress> = { ...cached };
    const list = <T>(path: string, schema: z.ZodType<T>) =>
      this.paddle.list(path, schema, {
        ...(pages[path] ? { resume: pages[path] } : {}),
        page: async (next, items) => {
          pages[path] = {
            next,
            items: JSON.parse(
              JSON.stringify(items, (_, v: unknown) =>
                typeof v === "bigint" ? v.toString() : v,
              ),
            ) as unknown[],
          };
          await repo.locked(accountId, async (tx) => {
            const updated = await tx
              .update(billingOperations)
              .set({
                result: { facts_hash: factsHash, pages },
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(billingOperations.id, operation.id),
                  eq(billingOperations.revision, operation.revision),
                ),
              )
              .returning({ id: billingOperations.id });
            if (!updated.length)
              throw new Error("Stale reconciliation pagination worker");
            await tx
              .update(billingAccounts)
              .set({ reconciliationCursor: next })
              .where(eq(billingAccounts.accountId, accountId));
          });
        },
      });

    const customerId = snapshot.customer.customerId;
    const subscriptions = await list(
      `/subscriptions?customer_id=${customerId}&per_page=200&status=active,canceled,past_due,paused,trialing`,
      paddleSubscriptionSchema,
    );
    const transactions = await list(
      `/transactions?customer_id=${customerId}&per_page=30`,
      paddleTransactionSchema,
    );
    for (const attempt of snapshot.attempts)
      if (
        attempt.transactionId &&
        !transactions.some((t) => t.id === attempt.transactionId)
      )
        transactions.push(
          await this.paddle.get(
            `/transactions/${attempt.transactionId}`,
            paddleTransactionSchema,
          ),
        );
    for (const known of snapshot.payments)
      if (!transactions.some(t => t.id === known.id)) transactions.push(await this.paddle.get(`/transactions/${known.id}`, paddleTransactionSchema));
    if (transactions.some(t => t.customer_id !== customerId)) throw new Error("Paddle transaction ownership conflict");
    const readFinancial = async (transaction: PaddleTransaction) => {
        const storedPayment = snapshot.payments.find(
          (p) => p.id === transaction.id,
        );
        if (
          storedPayment &&
          storedPayment.providerUpdatedAt > new Date(transaction.updated_at)
        )
          throw new Error("Older authoritative payment readback");
        const adjustments = await list(
          `/adjustments?transaction_id=${transaction.id}&per_page=50`,
          paddleAdjustmentSchema,
        );
        if (
          adjustments.some((a) => {
            const prior = snapshot.adjustments.find((p) => p.id === a.id);
            return prior && new Date(prior.updated_at) > new Date(a.updated_at);
          })
        )
          throw new Error("Older authoritative adjustment readback");
        const priorAdjustmentIds = snapshot.adjustments
          .filter((a) => a.transactionId === transaction.id)
          .map((a) => a.id);
        if (
          priorAdjustmentIds.some((id) => !adjustments.some((a) => a.id === id))
        )
          throw new Error(
            "Previously known adjustment absent from complete readback",
          );
        const financial = financialContribution(transaction, adjustments);
        const captured = paymentCaptured(transaction);
        this.billing.metrics.billingOutcome("financial", financial.unresolved ? "unresolved" : financial.eligible ? "success" : "refused");
        return {transaction, adjustments, financial, captured};
    };
    const details: {
      subscription: PaddleSubscription;
      history: z.infer<typeof historySchema>[];
      payments: {
        transaction: PaddleTransaction;
        adjustments: PaddleAdjustment[];
        financial: ReturnType<typeof financialContribution>;
        captured: ReturnType<typeof paymentCaptured>;
        eligible: boolean;
        unresolved: boolean;
        trial: boolean;
        zeroValueUpdate: boolean;
      }[];
    }[] = [];
    for (const subscription of subscriptions) {
      if (subscription.customer_id !== customerId)
        throw new Error("Paddle customer-filter conflict");
      const history = await list(
        `/subscriptions/${subscription.id}/history?per_page=100`,
        historySchema,
      );
      if (history.some((h) => h.subscription_id !== subscription.id))
        throw new Error("Paddle history ownership conflict");
      const related = transactions.filter(
        (t) => t.subscription_id === subscription.id,
      );
      const payments = [];
      for (const transaction of related) {
        const {adjustments, financial, captured} = await readFinancial(transaction);
        const attempt = snapshot.attempts.find(
          (a) => a.transactionId === transaction.id,
        );
        const existing = snapshot.subscriptions.find(
          (s) => s.id === subscription.id,
        );
        const originating =
          attempt ??
          snapshot.attempts.find(
            (a) => a.transactionId === existing?.originatingTransactionId,
          ) ?? snapshot.attempts.find(a => related.some(t => t.id === a.transactionId && t.origin === "api"));
        const expected = originating
          ? this.billing.expected(originating, customerId)
          : null;
        const trusted =
          !!expected &&
          (attempt
            ? transaction.origin === "api"
            : ["subscription_recurring", "subscription_update"].includes(transaction.origin) &&
              !!originating?.transactionId);
        const priorPayment = snapshot.payments.find(payment => payment.id === transaction.id);
        const changedCollectedCurrency = priorPayment?.providerStatus === "completed" && priorPayment.verification.complete_at !== null &&
          priorPayment.verification.transaction_currency !== transaction.currency_code;
        const offer =
          !changedCollectedCurrency && !!expected &&
          offerMatches(transaction, expected) &&
          subscriptionMatches(subscription, expected);
        const originalCreation =
          history.find((h) => h.detail.action === "subscription_created")
            ?.detail.current_billing_period ??
          subscription.current_billing_period;
        const validPeriod =
          transaction.billing_period &&
          new Date(transaction.billing_period.ends_at) >
            new Date(transaction.billing_period.starts_at);
        const initialAssociation =
          !attempt ||
          (originalCreation &&
            transaction.billing_period &&
            new Date(originalCreation.starts_at).getTime() ===
              new Date(transaction.billing_period.starts_at).getTime() &&
            new Date(originalCreation.ends_at).getTime() ===
              new Date(transaction.billing_period.ends_at).getTime());
        const trial = trusted && offer && !!attempt && freeTrialStart(transaction) &&
          transaction.status === "completed" &&
          (subscription.status !== "trialing" || transaction.billing_period === null || !!initialAssociation) &&
          !financial.unresolved && adjustments.length === 0;
        const zeroValueUpdate = trusted && !changedCollectedCurrency && !!expected &&
          subscriptionMatches(subscription, expected) && zeroValueSubscriptionUpdate(transaction, expected) &&
          !financial.unresolved && adjustments.length === 0;
        const eligible =
          trusted &&
          offer &&
          captured.eligible &&
          financial.eligible &&
          !!validPeriod &&
          !!initialAssociation;
        payments.push({
          transaction,
          adjustments,
          financial,
          captured,
          eligible,
          trial,
          zeroValueUpdate,
          unresolved:
            trusted &&
            transaction.status === "completed" && !trial && !zeroValueUpdate &&
            (!offer ||
              !captured.eligible ||
              !validPeriod ||
              !initialAssociation ||
              financial.unresolved),
        });
      }
      details.push({ subscription, history, payments });
    }
    const unlinked: (Awaited<ReturnType<typeof readFinancial>> & {eligible: boolean; unresolved: boolean})[] = [];
    for (const transaction of transactions.filter(t => !details.some(d => d.subscription.id === t.subscription_id))) {
      const facts = await readFinancial(transaction);
      const attempt = snapshot.attempts.find(a => a.transactionId === transaction.id);
      const trusted = !!attempt && transaction.origin === "api" && offerMatches(transaction, this.billing.expected(attempt, customerId));
      unlinked.push({...facts, eligible: false, unresolved: !trusted || facts.financial.unresolved || ["paid", "completed"].includes(transaction.status)});
    }
    // A second stable lifecycle read prevents equal-version conflicting snapshots selecting arrival order.
    for (const payment of [...details.flatMap(d => d.payments), ...unlinked]) {
        const freshPayment = await this.paddle.get(
          `/transactions/${payment.transaction.id}`,
          paddleTransactionSchema,
        );
        const freshAdjustments = await this.paddle.list(
          `/adjustments?transaction_id=${payment.transaction.id}&per_page=50`,
          paddleAdjustmentSchema,
        );
        if (
          canonicalHash(freshPayment) !== canonicalHash(payment.transaction) ||
          canonicalHash(
            [...freshAdjustments].sort((a, b) => a.id.localeCompare(b.id)),
          ) !==
            canonicalHash(
              [...payment.adjustments].sort((a, b) => a.id.localeCompare(b.id)),
            )
        )
          throw new Error(
            "Financial facts changed during authoritative readback",
          );
    }
    for (const detail of details) {
      const fresh = await this.paddle.get(
        `/subscriptions/${detail.subscription.id}`,
        paddleSubscriptionSchema,
      );
      if (
        JSON.stringify(fresh, (_, v: unknown) =>
          typeof v === "bigint" ? v.toString() : v,
        ) !==
        JSON.stringify(detail.subscription, (_, v: unknown) =>
          typeof v === "bigint" ? v.toString() : v,
        )
      )
        throw new Error("Paddle lifecycle changed during reconciliation");
    }
    await repo.locked(accountId, (tx) => this.billing.access.settlePlanTransition(accountId, tx, async () => {
      const [state] = await tx
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.accountId, accountId));
      if (state!.generation !== snapshot.generation)
        throw new Error("Billing receipt generation changed during readback");
      const [leased] = await tx
        .select()
        .from(billingOperations)
        .where(eq(billingOperations.id, operation.id));
      if (leased?.revision !== operation.revision)
        throw new Error("Stale reconciliation operation fence");
      const currentFacts = await tx
        .select({
          id: billingSubscriptions.id,
          revision: billingSubscriptions.revision,
        })
        .from(billingSubscriptions)
        .where(eq(billingSubscriptions.accountId, accountId));
      if (
        currentFacts.length !== snapshot.subscriptions.length ||
        currentFacts.some(
          (f) =>
            snapshot.subscriptions.find((s) => s.id === f.id)?.revision !==
            f.revision,
        )
      )
        throw new Error("Billing fact revision changed during readback");
      const actualAttempts = await tx
        .select()
        .from(billingCheckouts)
        .where(eq(billingCheckouts.accountId, accountId));
      const actualCustomers = await tx
        .select()
        .from(billingCustomers)
        .where(eq(billingCustomers.accountId, accountId));
      if (
        canonicalHash(
          [...actualAttempts].sort((a, b) => a.id.localeCompare(b.id)),
        ) !==
          canonicalHash(
            [...snapshot.attempts].sort((a, b) => a.id.localeCompare(b.id)),
          ) ||
        canonicalHash(actualCustomers[0]) !== canonicalHash(snapshot.customer)
      )
        throw new Error(
          "Billing ownership or checkout facts changed during readback",
        );
      const actualPayments = await tx
        .select()
        .from(billingPaddleTransactions)
        .where(and(eq(billingPaddleTransactions.accountId, accountId), eq(billingPaddleTransactions.environment, env)));
      const actualAdjustments = actualPayments.flatMap(p => p.verification.adjustments.map(a => ({...a, transactionId: p.id})));
      const sortById = <T extends { id: string }>(rows: T[]) =>
        rows.sort((a, b) => a.id.localeCompare(b.id));
      if (
        canonicalHash(sortById(actualPayments)) !==
          canonicalHash(sortById(snapshot.payments)) ||
        canonicalHash(sortById(actualAdjustments)) !==
          canonicalHash(sortById(snapshot.adjustments))
      )
        throw new Error("Financial local revisions changed during readback");
      for (const { subscription, history, payments } of details) {
        const prior = snapshot.subscriptions.find(
          (s) => s.id === subscription.id,
        );
        if (
          prior &&
          prior.providerUpdatedAt > new Date(subscription.updated_at)
        )
          continue;
        const origin = snapshot.attempts.find((a) =>
          payments.some(
            (p) =>
              p.transaction.id === a.transactionId &&
              p.transaction.origin === "api",
          ),
        );
        const originatingId =
          prior?.originatingTransactionId ?? origin?.transactionId ?? null;
        const known = !!originatingId;
        const originatingAttempt = snapshot.attempts.find(a => a.transactionId === originatingId);
        const trialPeriod = originatingAttempt && !payments.some(p => p.unresolved) && payments.some(p => p.trial && p.transaction.id === originatingId) &&
          (!prior || prior.status === "trialing") && !state!.deleting
          ? confirmedTrialPeriod(subscription, this.billing.expected(originatingAttempt, customerId)) : null;
        let unresolved =
          !known ||
          payments.some((p) => p.unresolved) ||
          (subscription.status === "trialing" && !trialPeriod);
        const commonSubscriptionId = prior?.commonSubscriptionId ?? randomUUID();
        await tx.insert(accountSubscriptions).values({
          id: commonSubscriptionId, accountId, source: "paddle", indefinite: false,
          createdAt: new Date(subscription.created_at), startsAt: new Date(subscription.created_at),
          expiresAt: subscription.current_billing_period ? new Date(subscription.current_billing_period.ends_at) : null,
          operationId: origin?.operationId ?? operation.id, lastOperationId: operation.id,
        }).onConflictDoUpdate({ target: accountSubscriptions.id, set: {
          expiresAt: subscription.current_billing_period ? new Date(subscription.current_billing_period.ends_at) : null,
          lastOperationId: operation.id,
        } });
        for (const payment of payments) {
          const { transaction } = payment;
          await this.billing.recordTransaction(tx, accountId, payment, commonSubscriptionId, true);
          const attempt = snapshot.attempts.find(
            (a) => a.transactionId === transaction.id,
          );
          if (attempt) {
            const attemptState =
              transaction.status === "canceled"
                ? "canceled"
                : payment.eligible ||
                    (transaction.status === "completed" && !payment.unresolved)
                  ? "completed"
                  : payment.unresolved
                    ? "unresolved"
                    : ["paid", "completed"].includes(transaction.status)
                      ? "confirming"
                      : "ready";
            await tx
              .update(billingCheckouts)
              .set({ state: attemptState, updatedAt: new Date() })
              .where(eq(billingCheckouts.id, attempt.id));
            const [op] = await tx
              .select()
              .from(billingOperations)
              .where(eq(billingOperations.id, attempt.operationId));
            if (
              op &&
              ((attemptState === "canceled" && op.phase !== "canceled") ||
                (attemptState === "completed" && op.phase !== "completed"))
            )
              await repo.transition(tx, op, attemptState, {
                transaction_id: transaction.id,
              });
          }
        }
        const eligiblePayments = payments
          .filter((p) => p.eligible && p.transaction.billing_period)
          .sort(
            (a, b) =>
              Date.parse(b.transaction.billing_period!.starts_at) -
              Date.parse(a.transaction.billing_period!.starts_at),
          );
        const latest = eligiblePayments[0]?.transaction;
        let paidUntil = latest?.billing_period
          ? new Date(latest.billing_period.ends_at)
          : null;
        let periodStart = latest?.billing_period
          ? new Date(latest.billing_period.starts_at)
          : (prior?.periodStart ?? null);
        // A captured adjacent future cycle must not erase the currently paid cycle.
        // Only exact adjacency joins periods; historical gaps and overlapping obligations do not.
        for (const earlier of eligiblePayments.slice(1)) {
          const period = earlier.transaction.billing_period!;
          if (
            periodStart &&
            Date.parse(period.ends_at) === periodStart.getTime()
          )
            periodStart = new Date(period.starts_at);
        }
        let boundary = paidUntil;
        let anchor: Date | null = null;
        let grace: Date | null = null;
        const effective =
          subscription.scheduled_change &&
          ["cancel", "pause"].includes(subscription.scheduled_change.action)
            ? new Date(subscription.scheduled_change.effective_at)
            : null;
        const unpaid = payments
          .filter(
            (p) =>
              p.transaction.origin === "subscription_recurring" &&
              !p.eligible &&
              p.transaction.status !== "canceled" &&
              p.transaction.billing_period &&
              (!latest?.billing_period ||
                Date.parse(p.transaction.billing_period.starts_at) >
                  Date.parse(latest.billing_period.starts_at)),
          )
          .sort(
            (a, b) =>
              Date.parse(b.transaction.billing_period!.starts_at) -
              Date.parse(a.transaction.billing_period!.starts_at),
          )[0];
        if (unpaid && known) {
          const start = new Date(unpaid.transaction.billing_period!.starts_at);
          const preceding = eligiblePayments.find(
            (p) => new Date(p.transaction.billing_period!.starts_at) < start,
          );
          boundary = preceding
            ? new Date(
                Math.min(
                  Date.parse(preceding.transaction.billing_period!.ends_at),
                  start.getTime(),
                ),
              )
            : (prior?.confirmedBoundary ?? null);
          if (boundary && paidUntil && paidUntil > boundary)
            paidUntil = boundary;
          const clock = snapshot.clocks.find(
            (c) => c.transactionId === unpaid.transaction.id,
          );
          const anchors = history
            .filter(
              (h) =>
                h.detail.action === "subscription_past_due" &&
                (h.detail.transaction_id === unpaid.transaction.id ||
                  h.detail.transaction?.id === unpaid.transaction.id),
            )
            .map((h) => new Date(h.occurred_at));
          anchor = anchors.length
            ? new Date(
                Math.min(
                  ...anchors.map((a) => a.getTime()),
                  clock?.anchor?.getTime() ?? Infinity,
                ),
              )
            : (clock?.anchor ?? null);
          if (
            boundary &&
            !unpaid.financial.unresolved &&
            unpaid.financial.eligible
          ) {
            const normalizedBoundary = clock
              ? new Date(Math.min(clock.boundary.getTime(), boundary.getTime()))
              : boundary;
            grace = renewalDeadline(
              normalizedBoundary,
              anchor,
              clock?.deadline ?? null,
              effective,
            );
            boundary = normalizedBoundary;
            await tx
              .insert(billingRenewalClocks)
              .values({
                environment: env,
                accountId,
                transactionId: unpaid.transaction.id,
                subscriptionId: subscription.id,
                boundary,
                anchor,
                deadline: grace,
                evidence: anchors.length
                  ? "lifetime_subscription_history"
                  : "confirmed_cycle_boundary",
              })
              .onConflictDoUpdate({
                target: [
                  billingRenewalClocks.environment,
                  billingRenewalClocks.transactionId,
                ],
                set: { boundary, anchor, deadline: grace },
              });
            if (!anchor) unresolved = true;
          }
        } else if (
          paidUntil &&
          known &&
          (paidUntil > new Date() || (prior?.confirmedBoundary?.getTime() === paidUntil.getTime() && prior.graceUntil !== null)) &&
          !payments.some(
            (p) =>
              p.transaction.status === "completed" &&
              !p.financial.eligible &&
              p.transaction.billing_period &&
              new Date(p.transaction.billing_period.ends_at).getTime() ===
                paidUntil!.getTime(),
          )
        ) {
          // Missing renewal is bounded by the existing paid cycle, even with a stalled scheduler.
          boundary = paidUntil;
          grace = renewalDeadline(boundary, null,
            prior?.confirmedBoundary?.getTime() === boundary.getTime() ? prior.graceUntil : null, effective);
        }
        if (
          subscription.current_billing_period &&
          paidUntil &&
          latest?.billing_period
        ) {
          const lifecycleEnd = new Date(
            subscription.current_billing_period.ends_at,
          );
          // An older confirmed cycle end does not truncate an already captured adjacent cycle.
          if (
            lifecycleEnd > new Date(latest.billing_period.starts_at) &&
            lifecycleEnd < paidUntil
          )
            paidUntil = lifecycleEnd;
        }
        if (paidUntil && latest?.billing_period) {
          const recoveredEnds = history
            .flatMap((h) =>
              h.detail.current_billing_period
                ? [new Date(h.detail.current_billing_period.starts_at)]
                : [],
            )
            .filter(
              (start) =>
                start > new Date(latest.billing_period!.starts_at) &&
                start < paidUntil!,
            );
          if (recoveredEnds.length)
            paidUntil = new Date(
              Math.min(
                paidUntil.getTime(),
                ...recoveredEnds.map((d) => d.getTime()),
              ),
            );
          if (boundary && paidUntil < boundary) {
            boundary = paidUntil;
            if (grace)
              grace = renewalDeadline(boundary, anchor, grace, effective);
          }
        }
        if (
          prior?.status === "canceled" ||
          !["active", "past_due"].includes(subscription.status) ||
          state!.deleting
        ) {
          paidUntil = null;
          grace = null;
        }
        if (prior?.status === "canceled") {
          const transitions = await tx.select().from(billingOperations).where(and(eq(billingOperations.accountId, accountId), eq(billingOperations.environment, env), eq(billingOperations.action, "past-due-to-manual"), eq(billingOperations.phase, "succeeded")));
          for (const transition of transitions.filter(o => o.result?.paddle_subscription_id === subscription.id)) {
            for (const payment of payments.filter(p => p.captured.eligible)) {
              const collections = transition.result?.verified_collections;
              if (!Array.isArray(collections) || collections.includes(payment.transaction.id)) continue;
              const [source] = await tx.select().from(billingPaddleTransactions).where(and(eq(billingPaddleTransactions.accountId, accountId), eq(billingPaddleTransactions.environment, env), eq(billingPaddleTransactions.id, payment.transaction.id)));
              if (source) await tx.insert(billingAudit).values({
                id: reconcileId(`past-due-late-payment:${transition.id}:${payment.transaction.id}`),
                operationId: transition.id, action: "past-due-late-payment", actor: transition.actor,
                reason: transition.reason, result: "operator_review", evidence: `transaction:${source.commonTransactionId}`,
              }).onConflictDoNothing();
            }
          }
        }
        const values = {
          commonSubscriptionId,
          id: subscription.id,
          environment: env,
          accountId,
          customerId,
          originatingTransactionId: originatingId,
          status:
            prior?.status === "canceled" ? "canceled" : subscription.status,
          interval:
            origin?.interval ??
            prior?.interval ??
            (subscription.items[0]?.price.billing_cycle?.interval === "year"
              ? "yearly"
              : "monthly"),
          periodStart,
          periodEnd: subscription.current_billing_period
            ? new Date(subscription.current_billing_period.ends_at)
            : null,
          trialStart: trialPeriod ? new Date(trialPeriod.starts_at) : null,
          trialEnd: trialPeriod ? new Date(trialPeriod.ends_at) : null,
          paidUntil,
          confirmedBoundary: boundary,
          failureAnchor: anchor,
          graceUntil: grace,
          scheduledAction:
            subscription.scheduled_change &&
            ["cancel", "pause"].includes(subscription.scheduled_change.action)
              ? subscription.scheduled_change.action
              : null,
          scheduledEffectiveAt: effective,
          unresolved,
          duplicate:
            subscriptions.filter((s) => s.status !== "canceled").length > 1,
          providerUpdatedAt: new Date(subscription.updated_at),
        };
        const applied = await tx
          .insert(billingSubscriptions)
          .values(values)
          .onConflictDoUpdate({
            target: [billingSubscriptions.environment, billingSubscriptions.id],
            set: {
              ...values,
              revision: sql`${billingSubscriptions.revision}+1`,
            },
            setWhere: and(eq(billingSubscriptions.accountId, accountId), eq(billingSubscriptions.customerId, customerId), eq(billingSubscriptions.commonSubscriptionId, commonSubscriptionId)),
          }).returning({ id: billingSubscriptions.commonSubscriptionId });
        if (!applied.length)
          throw new ApiError(409, "billing_identity_conflict", "Subscription identity belongs to another Account");
      }
      for (const payment of unlinked) await this.billing.recordTransaction(tx, accountId, payment, null, true);
      for (const attempt of snapshot.attempts.filter(
        (a) =>
          a.transactionId &&
          !transactions.some(
            (t) => t.subscription_id && t.id === a.transactionId,
          ),
      )) {
        const t = transactions.find((t) => t.id === attempt.transactionId);
        if (t?.status === "canceled")
          await tx
            .update(billingCheckouts)
            .set({ state: "canceled", updatedAt: new Date() })
            .where(eq(billingCheckouts.id, attempt.id));
        else if (!state!.deleting && attempt.state === "unresolved" && t && ["draft", "ready"].includes(t.status) &&
          unlinked.some(p => p.transaction.id === t.id && !p.unresolved)) {
          const [checkoutOperation] = await tx.select().from(billingOperations).where(eq(billingOperations.id, attempt.operationId));
          // Fresh trusted facts can repair a rejected offer, never an unknown provider mutation.
          if (checkoutOperation?.phase === "created")
            await tx.update(billingCheckouts).set({state: "ready", updatedAt: new Date()}).where(eq(billingCheckouts.id, attempt.id));
        }
      }
      await repo.transition(tx, operation, "completed", {});
      await tx
        .update(billingAccounts)
        .set({
          reconciledAt: new Date(),
          reconciliationRequested: false,
          reconciliationCursor: null,
        })
        .where(eq(billingAccounts.accountId, accountId));
      await tx
        .update(billingInbox)
        .set({ phase: "processed" })
        .where(
          and(
            eq(billingInbox.environment, env),
            eq(billingInbox.customerId, customerId),
            eq(billingInbox.phase, "pending"),
          ),
        );
    }));
  }
  async recoverCreates(accountId: string): Promise<void> {
    if (!this.billing.config.config.billingEnabled) return;
    const db = this.billing.database.db;
    const repo = this.billing.repository;
    const env = this.paddle.environment;
    const operations = await db
      .select()
      .from(billingOperations)
      .where(
        and(
          eq(billingOperations.accountId, accountId),
          eq(billingOperations.environment, env),
          inArray(billingOperations.phase, [
            "customer_unknown",
            "customer_started",
            "transaction_unknown",
            "transaction_started",
            "cancel_unknown",
            "cancel_started",
          ]),
        ),
      );
    for (const operation of operations) {
      if (operation.leaseUntil && operation.leaseUntil > new Date()) continue;
      const [attempt] = await db
        .select()
        .from(billingCheckouts)
        .where(eq(billingCheckouts.operationId, operation.id));
      if (!attempt) continue;
      if (operation.phase.startsWith("customer")) {
        const [account] = await db
          .select()
          .from(accounts)
          .where(eq(accounts.id, accountId));
        if (!account) continue;
        const candidates = await this.paddle.list(
          `/customers?email=${encodeURIComponent(account.email)}&status=active,archived&per_page=200`,
          customerSchema,
        );
        const valid = candidates.filter(
          (c) =>
            c.status === "active" &&
            c.email.toLowerCase() === account.email.toLowerCase() &&
            c.custom_data?.moat8_operation === operation.correlation &&
            Date.parse(c.created_at) >=
              operation.createdAt.getTime() - 60_000 &&
            Date.parse(c.created_at) <=
              operation.createdAt.getTime() + 16 * 60_000,
        );
        if (valid.length !== 1) continue;
        await repo.locked(accountId, async (tx) => {
          await this.billing.bindCustomer(
            tx,
            accountId,
            valid[0]!.id,
            operation,
          );
          await repo.transition(tx, operation, "customer_bound", {
            customer_id: valid[0]!.id,
          });
        });
        await this.billing.advanceCheckout(
          await this.billing.readAttempt(accountId, attempt.id),
        );
      } else if (operation.phase.startsWith("transaction")) {
        const [bound] = await db
          .select()
          .from(billingCustomers)
          .where(eq(billingCustomers.accountId, accountId));
        if (!bound) continue;
        const candidates = await this.paddle.list(
          `/transactions?customer_id=${bound.customerId}&origin=api&collection_mode=automatic&created_at[GTE]=${encodeURIComponent(new Date(operation.createdAt.getTime() - 60_000).toISOString())}&per_page=30`,
          paddleTransactionSchema,
        );
        const matching = candidates.filter(
          (t) =>
            t.origin === "api" &&
            t.custom_data?.moat8_operation === operation.correlation &&
            Date.parse(t.created_at) >=
              operation.createdAt.getTime() - 60_000 &&
            Date.parse(t.created_at) <=
              operation.createdAt.getTime() + 16 * 60_000,
        );
        if (
          matching.length !== 1 ||
          !["draft", "ready", "billed", "past_due", "paid", "completed", "canceled"].includes(matching[0]!.status) ||
          !offerMatches(matching[0]!, this.billing.expected(attempt, bound.customerId))
        )
          continue;
        const transaction = matching[0]!;
        await repo.locked(accountId, async (tx) => {
          await repo.transition(tx, operation, "created", {
            transaction_id: transaction.id,
          });
          await tx
            .update(billingCheckouts)
            .set({
              customerId: bound.customerId,
              transactionId: transaction.id,
              state:
                transaction.status === "canceled"
                  ? "canceled"
                  : ["paid", "completed"].includes(transaction.status)
                    ? "confirming"
                    : "ready",
              updatedAt: new Date(),
            })
            .where(eq(billingCheckouts.id, attempt.id));
          await this.billing.recordTransaction(tx, accountId, {transaction, adjustments: [], financial: financialContribution(transaction, []), captured: paymentCaptured(transaction), eligible: false, unresolved: false}, null, false);
        });
      } else if (attempt.transactionId) {
        const transaction = await this.paddle.get(
          `/transactions/${attempt.transactionId}`,
          paddleTransactionSchema,
        );
        if (
          transaction.status === "canceled" &&
          transaction.id === attempt.transactionId &&
          transaction.customer_id === attempt.customerId &&
          transaction.origin === "api"
        )
          await repo.locked(accountId, async (tx) => {
            await repo.transition(tx, operation, "canceled");
            await tx.update(billingTransactions).set({outcome: "canceled", updatedAt: new Date()}).where(eq(billingTransactions.id, attempt.commonTransactionId));
            await tx
              .update(billingCheckouts)
              .set({ state: "canceled", updatedAt: new Date() })
              .where(eq(billingCheckouts.id, attempt.id));
          });
      }
    }
  }
}

function reconcileId(value: string): string {
  const hex = createHash("sha256").update(value).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
