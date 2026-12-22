import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { billingPricesResponseSchema } from "@moat8/contract";
import { isIP } from "node:net";
import type {
  BillingCheckoutResponseWire,
  BillingLocationWire,
  BillingPricesResponseWire,
  BillingSummaryWire,
} from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import { MetricsService } from "../../platform/metrics/metrics.service.js";
import { ApiError } from "../../platform/http/api-error.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import { accounts } from "../identity/accounts.table.js";
import { AccountPlanService, AccountPlanUnavailable } from "./access.service.js";
import {
  billingAccounts,
  billingCatalog,
  billingCheckouts,
  billingCustomers,
  accountSubscriptions,
  billingOperations,
  billingTransactions,
  billingPaddleTransactions,
  billingSubscriptions,
  retiredBillingIdentities,
} from "./billing.table.js";
import {
  PaddleClient,
  PaddleUnavailable,
  paddleId,
  paddlePriceSchema,
  supportedTrial,
  paddlePricingPreviewSchema,
  paddleSubscriptionSchema,
  paddleTransactionSchema,
  type PaddleTransaction,
  type PaddleAdjustment,
} from "./paddle.js";
import { freeTrialStart, financialContribution, paymentCaptured, offerMatches, type FinancialContribution, type ExpectedOffer } from "./payment-facts.js";
import {
  BillingRepository,
  canonicalHash,
  type BillingOperation,
} from "./unscoped/billing.repository.js";

export const BILLING_QUEUE = "billing" as const;
type Checkout = typeof billingCheckouts.$inferSelect;
const checkoutOfferSchema = z.strictObject({catalogCurrency: z.string().regex(/^[A-Z]{3}$/), preview: billingPricesResponseSchema});
const customerSchema = z.object({
  id: paddleId("ctm"),
  email: z.string(),
  status: z.string(),
  custom_data: z.object({ moat8_operation: z.string().optional() }).nullable(),
  created_at: z.iso.datetime(),
});
const nonblockingOperationPhases = ["succeeded", "noop", "revoked", "deleted", "completed", "canceled", "created", "customer_bound", "refused"];
@Injectable()
export class BillingService implements OnModuleInit {
  readonly logger = new Logger(BillingService.name);
  constructor(
    readonly database: DatabaseService,
    readonly config: ConfigService,
    readonly paddle: PaddleClient,
    readonly access: AccountPlanService,
    readonly queues: QueueService,
    readonly metrics: MetricsService,
  ) {}
  async onModuleInit(): Promise<void> {
    if (
      this.config.config.billingEnabled &&
      this.config.config.billing.environment &&
      this.config.config.billing.purchasesEnabled
    )
      await this.validateCatalog().catch(() =>
        this.logger.warn(
          "Billing catalog unavailable at readiness; checkout requires fresh validation",
        ),
      );
  }
  assertEnabled(): void {
    if (!this.config.config.billingEnabled) throw new ApiError(404, "not_found", "Not found");
  }
  get repository(): BillingRepository {
    this.assertEnabled();
    return new BillingRepository(this.database.db);
  }
  publicConfig() {
    const b = this.config.config.billing;
    if (!this.config.config.billingEnabled) return {billing_enabled: false, enabled: false, environment: null, client_token: null};
    return {
      billing_enabled: true,
      enabled: !!b.environment,
      environment: b.environment ?? null,
      client_token: b.environment ? (b.clientToken ?? null) : null,
    };
  }
  async summary(accountId: string): Promise<BillingSummaryWire> {
    this.assertEnabled();
    try {
      const [plan, grants, subscriptions, attempts, payments, checking] = await Promise.all([
        this.access.summary(accountId),
        this.database.db
          .select()
          .from(accountSubscriptions)
          .where(and(eq(accountSubscriptions.accountId, accountId), eq(accountSubscriptions.source, "manual"))),
        this.database.db
          .select({ details: billingSubscriptions, common: accountSubscriptions })
          .from(billingSubscriptions)
          .innerJoin(accountSubscriptions, and(eq(accountSubscriptions.id, billingSubscriptions.commonSubscriptionId), eq(accountSubscriptions.accountId, billingSubscriptions.accountId), eq(accountSubscriptions.source, "paddle")))
          .where(
            and(
              eq(billingSubscriptions.accountId, accountId),
              eq(
                billingSubscriptions.environment,
                this.config.config.billing.environment ?? "off",
              ),
            ),
          ),
        this.database.db
          .select()
          .from(billingCheckouts)
          .where(eq(billingCheckouts.accountId, accountId))
          .orderBy(desc(billingCheckouts.createdAt))
          .limit(1),
        // shortcut: latest 50 paid/failed transactions only, add pagination when owners need older history.
        this.database.db.select({ transaction: billingTransactions, provider: billingPaddleTransactions, checkout: billingCheckouts }).from(billingTransactions)
          .leftJoin(billingPaddleTransactions, eq(billingPaddleTransactions.commonTransactionId, billingTransactions.id))
          .leftJoin(billingCheckouts, eq(billingCheckouts.commonTransactionId, billingTransactions.id))
          .where(and(
            eq(billingTransactions.accountId, accountId),
            inArray(billingTransactions.outcome, ["paid", "failed"]),
            or(eq(billingPaddleTransactions.environment, this.config.config.billing.environment ?? "off"), eq(billingCheckouts.environment, this.config.config.billing.environment ?? "off")),
            or(isNull(billingPaddleTransactions.id), ne(billingPaddleTransactions.origin, "subscription_payment_method_change"), ne(billingTransactions.payableAmount, 0n), ne(billingTransactions.collectedAmount, 0n)),
          )).orderBy(desc(billingTransactions.createdAt), desc(billingTransactions.id)).limit(50),
        this.database.db.select({id: billingOperations.id}).from(billingOperations).where(and(
          eq(billingOperations.accountId, accountId),
          notInArray(billingOperations.phase, nonblockingOperationPhases),
          notInArray(billingOperations.action, ["checkout", "reconcile", "reconcile-pass"]),
        )).limit(1),
      ]);
      const attempt = attempts[0];
      return {
        enforcement_enabled: this.config.config.billingEnforcementEnabled,
        purchase_checking: checking.length > 0,
        plan,
        subscriptions: [
          ...grants.map((g) => ({
            id: g.id, plan: "pro" as const, source: "manual" as const,
            created_at: g.createdAt.toISOString(), starts_at: g.startsAt.toISOString(),
            expires_at: g.expiresAt?.toISOString() ?? null, indefinite: g.indefinite,
            manual: { revoked_at: g.revokedAt?.toISOString() ?? null },
          })),
          ...subscriptions.map(({ details: s, common }) => ({
            id: common.id, plan: "pro" as const, source: "paddle" as const,
            created_at: common.createdAt.toISOString(), starts_at: common.startsAt.toISOString(),
            expires_at: common.expiresAt?.toISOString() ?? null, indefinite: false as const,
            interval: s.interval as "monthly" | "yearly", status: s.status,
            trial_end: s.trialEnd?.toISOString() ?? null,
            eligible_period_end: s.paidUntil?.toISOString() ?? null,
            grace_deadline: s.graceUntil?.toISOString() ?? null,
            scheduled_action: s.scheduledAction as "cancel" | "pause" | null,
            scheduled_effective_at: s.scheduledEffectiveAt?.toISOString() ?? null,
            unresolved: s.unresolved,
          })),
        ],
        checkout: {
          state: !attempt
            ? "none"
            : attempt.state === "completed"
              ? "none"
              : (attempt.state as BillingSummaryWire["checkout"]["state"]),
          attempt_id: attempt?.id ?? null,
          interval:
            (attempt?.interval as "monthly" | "yearly" | undefined) ?? null,
          transaction_id: attempt?.state === "unresolved" ? null : attempt?.transactionId ?? null,
          reference: attempt?.state === "unresolved" ? attempt.id : null,
        },
        permitted_intervals: this.config.config.billing.purchasesEnabled
          ? ["monthly", "yearly"]
          : [],
        transactions: payments.map(({transaction, provider, checkout}) => ({
          id: transaction.id, source: "paddle", subscription_id: transaction.subscriptionId,
          interval: provider?.verification.interval ?? (checkout?.interval as "monthly" | "yearly" | undefined)
            ?? (provider?.priceId && provider.priceId === this.config.config.billing.monthlyPriceId ? "monthly"
              : provider?.priceId && provider.priceId === this.config.config.billing.yearlyPriceId ? "yearly" : null),
          invoice_available: transaction.outcome === "paid" && provider?.providerStatus === "completed" && transaction.payableAmount !== null && transaction.payableAmount > 0n,
          created_at: transaction.createdAt.toISOString(), updated_at: transaction.updatedAt.toISOString(),
          collected_at: transaction.collectedAt?.toISOString() ?? null, currency: transaction.currency,
          purchase_amount: transaction.purchaseAmount?.toString() ?? null,
          payable_amount: transaction.payableAmount?.toString() ?? null,
          collected_amount: transaction.collectedAmount?.toString() ?? null,
          outcome: transaction.outcome as BillingSummaryWire["transactions"][number]["outcome"],
        })),
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new AccountPlanUnavailable(error);
    }
  }
  async requestReconciliation(accountId: string): Promise<void> {
    this.assertEnabled();
    const enqueue = await this.repository.locked(accountId, async (tx) => {
      const [current] = await tx
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.accountId, accountId));
      await tx
        .update(billingAccounts)
        .set({ reconciliationRequested: true })
        .where(eq(billingAccounts.accountId, accountId));
      return !current?.reconciliationRequested;
    });
    if (enqueue && this.queues.isConfigured) {
      void this.queues
        .queue(BILLING_QUEUE)
        .add(
          "reconcile",
          { accountId },
          {
            jobId: `account-${accountId}`,
            removeOnComplete: true,
            removeOnFail: true,
          },
        )
        .catch(() => {
          this.logger.warn(
            "billing queue delivery deferred; durable request retained",
          );
        });
    }
  }
  async validateCatalog(): Promise<void> {
    this.assertEnabled();
    const b = this.config.config.billing;
    if (!b.environment || !b.productId || !b.monthlyPriceId || !b.yearlyPriceId)
      throw new PaddleUnavailable(false);
    const product = await this.paddle.get(
      `/products/${b.productId}`,
      z.object({ id: paddleId("pro"), status: z.string() }),
    );
    if (product.status !== "active" || product.id !== b.productId)
      throw new PaddleUnavailable(false);
    const validatedPrices = [];
    for (const [id, interval] of [
      [b.monthlyPriceId, "month"],
      [b.yearlyPriceId, "year"],
    ] as const) {
      const price = await this.paddle.get(`/prices/${id}`, paddlePriceSchema);
      validatedPrices.push({
        id: price.id,
        interval: price.billing_cycle?.interval,
        amount: price.unit_price.amount.toString(),
        currency: price.unit_price.currency_code,
        trial_period: price.trial_period,
        tax_mode: price.tax_mode, unit_price_overrides: price.unit_price_overrides,
      });
      if (
        price.id !== id ||
        price.status !== "active" ||
        price.product_id !== product.id ||
        price.billing_cycle?.interval !== interval ||
        price.billing_cycle.frequency !== 1 ||
        !supportedTrial(price.trial_period) ||
        price.unit_price.amount <= 0n ||
        price.unit_price.currency_code !== b.currency ||
        price.quantity.minimum !== 1 ||
        price.quantity.maximum !== 1
      )
        throw new ApiError(
          409,
          "billing_operation_unresolved",
          "Configured recurring offer is not eligible",
        );
    }
    const values = {
      environment: b.environment,
      productId: b.productId,
      monthlyPriceId: b.monthlyPriceId,
      yearlyPriceId: b.yearlyPriceId,
      currency: b.currency,
      validatedAt: new Date(),
      digest: canonicalHash(validatedPrices),
    };
    await this.database.db
      .insert(billingCatalog)
      .values(values)
      .onConflictDoUpdate({ target: billingCatalog.environment, set: values });
  }
  async prices(
    intervals: ("monthly" | "yearly")[],
    location?: BillingLocationWire,
    visitorIp?: string,
  ): Promise<BillingPricesResponseWire> {
    await this.validateCatalog();
    if (!location && (!visitorIp || !isIP(visitorIp))) throw new PaddleUnavailable(false);
    const b = this.config.config.billing;
    const ids = intervals.map(interval => interval === "monthly" ? b.monthlyPriceId! : b.yearlyPriceId!);
    try {
      const preview = z.object({data: paddlePricingPreviewSchema}).parse(await this.paddle.request("POST", "/pricing-preview", {
        items: ids.map(price_id => ({price_id, quantity: 1})),
        ...(location ? {address: location} : {customer_ip_address: visitorIp}),
      })).data;
      if ((location && (preview.address?.country_code !== location.country_code ||
        (location.postal_code !== undefined && preview.address.postal_code !== location.postal_code))) ||
        preview.discount_id !== null || preview.details.line_items.length !== ids.length)
        throw new Error("Unexpected preview items or discount");
      const offers = intervals.map((interval, index) => {
        const lines = preview.details.line_items.filter(line => line.price.id === ids[index]);
        const line = lines[0];
        if (lines.length !== 1 || !line || line.quantity !== 1 || line.price.product_id !== b.productId ||
          line.price.status !== "active" || line.price.unit_price.amount <= 0n ||
          line.price.quantity.minimum !== 1 || line.price.quantity.maximum !== 1 ||
          line.price.unit_price.currency_code !== b.currency || !supportedTrial(line.price.trial_period) ||
          line.price.billing_cycle?.interval !== (interval === "monthly" ? "month" : "year") ||
          line.price.billing_cycle.frequency !== 1 || line.totals.subtotal <= 0n || line.totals.discount !== 0n ||
          line.totals.subtotal + line.totals.tax !== line.totals.total)
          throw new Error("Unexpected calculated offer");
        return {interval, price_id: line.price.id, product_id: line.price.product_id,
          subtotal: line.totals.subtotal.toString(), formatted_subtotal: line.formatted_totals.subtotal,
          offer_id: canonicalHash({price: line.price, currency: preview.currency_code, location: preview.address, subtotal: line.totals.subtotal}),
        };
      });
      return {environment: this.paddle.environment, currency: preview.currency_code, location: preview.address, offers};
    } catch (error) {
      throw error instanceof PaddleUnavailable ? error : new PaddleUnavailable(false);
    }
  }
  async checkout(
    accountId: string,
    interval: "monthly" | "yearly",
    location?: BillingLocationWire,
    visitorIp?: string,
  ): Promise<BillingCheckoutResponseWire> {
    this.assertEnabled();
    const b = this.config.config.billing;
    if (!b.purchasesEnabled || !b.environment)
      throw new ApiError(
        503,
        "billing_provider_unavailable",
        "New purchases are not enabled",
        { retry_after_seconds: 60 },
      );
    await this.discoverOccupancy(accountId);
    const preview = await this.prices([interval], location, visitorIp);
    const offer = {catalogCurrency: b.currency, preview};
    let createdNow = false;
    let attempt = await this.repository.locked(accountId, async (tx) => {
      await this.assertIssuance(tx, accountId);
      const [current] = await tx
        .select()
        .from(billingCheckouts)
        .where(
          and(
            eq(billingCheckouts.accountId, accountId),
            notInArray(billingCheckouts.state, ["canceled", "completed"]),
          ),
        );
      if (current) return current;
      const id = randomUUID();
      const op = await this.repository.begin(tx, {
        id,
        accountId,
        environment: b.environment!,
        action: "checkout",
        request: { interval, offer },
        actor: "account-owner",
        reason: "Account checkout",
      });
      const commonTransactionId = randomUUID();
      await tx.insert(billingTransactions).values({ id: commonTransactionId, accountId, currency: preview.currency, outcome: "pending" });
      const [created] = await tx
        .insert(billingCheckouts)
        .values({
          id,
          accountId,
          operationId: op.id,
          commonTransactionId,
          environment: b.environment!,
          interval,
          priceId: (interval === "monthly"
            ? b.monthlyPriceId
            : b.yearlyPriceId)!,
          productId: b.productId!,
          currency: preview.currency,
          offer,
          state: "pending",
        })
        .returning();
      createdNow = true;
      return created!;
    });
    const priorOffer = attempt.offer ? checkoutOfferSchema.parse(attempt.offer) : null;
    if (attempt.interval !== interval || attempt.priceId !== preview.offers[0]!.price_id ||
      attempt.productId !== b.productId || attempt.environment !== b.environment ||
      (priorOffer && priorOffer.preview.offers[0]?.offer_id !== preview.offers[0]!.offer_id)) {
      const canceled = await this.cancelCheckout(accountId, attempt.id);
      if (canceled.state !== "canceled")
        throw new ApiError(
          409,
          "billing_checkout_pending",
          "Previous checkout must be verified canceled",
          { attempt_id: attempt.id, retry_after_seconds: 5 },
        );
      return this.checkout(accountId, interval, location, visitorIp);
    }
    attempt = await this.advanceCheckout(attempt);
    if (attempt.state === "ready" && attempt.transactionId) {
      const fresh = await this.paddle.get(`/transactions/${attempt.transactionId}`, paddleTransactionSchema);
      if (fresh.id !== attempt.transactionId || fresh.origin !== "api" ||
        !offerMatches(fresh, this.expected(attempt, attempt.customerId!))) {
        await this.repository.locked(accountId, async tx => {
          const [current] = await tx.select().from(billingCheckouts).where(eq(billingCheckouts.id, attempt.id));
          const [operation] = await tx.select().from(billingOperations).where(eq(billingOperations.id, attempt.operationId));
          if (canonicalHash(current) === canonicalHash(attempt) && operation?.phase === "created")
            await tx.update(billingCheckouts).set({state: "unresolved", updatedAt: new Date()}).where(eq(billingCheckouts.id, attempt.id));
        });
        await this.requestReconciliation(accountId);
        throw new ApiError(409, "billing_operation_unresolved", "Checkout facts changed during readback", {reference: attempt.id});
      }
      if (fresh.status === "canceled") {
        await this.cancelCheckout(accountId, attempt.id);
        return this.checkout(accountId, interval, location, visitorIp);
      }
      if (!["draft", "ready"].includes(fresh.status) || paymentCaptured(fresh).captured > 0n ||
        (fresh.details.totals.balance === 0n && fresh.details.totals.grand_total > 0n)) {
        await this.requestReconciliation(accountId);
        return {attempt_id: attempt.id, state: "pending", retry_after_seconds: 5};
      }
      if (fresh.currency_code !== preview.currency || (!freeTrialStart(fresh) && fresh.details.line_items[0]!.totals.subtotal.toString() !== preview.offers[0]!.subtotal)) {
        if (createdNow) throw new ApiError(409, "billing_checkout_pending", "Provider calculation changed; refresh pricing", {attempt_id: attempt.id, retry_after_seconds: 5});
        const canceled = await this.cancelCheckout(accountId, attempt.id);
        if (canceled.state !== "canceled") return {attempt_id: attempt.id, state: "pending", retry_after_seconds: 5};
        return this.checkout(accountId, interval, location, visitorIp);
      }
      await this.repository.locked(accountId, async tx => {
        await this.assertIssuance(tx, accountId);
        const [current] = await tx.select().from(billingCheckouts).where(eq(billingCheckouts.id, attempt.id));
        const [operation] = await tx.select().from(billingOperations).where(eq(billingOperations.id, attempt.operationId));
        if (canonicalHash(current) !== canonicalHash(attempt) || operation?.phase !== "created")
          throw new ApiError(409, "billing_checkout_pending", "Checkout changed during readback", {attempt_id: attempt.id, retry_after_seconds: 5});
      });
      this.metrics.billingOutcome("checkout", "success");
      return {
        attempt_id: attempt.id,
        state: "ready",
        offer: preview,
        transaction_id: attempt.transactionId,
        environment: b.environment,
        client_token: b.clientToken!,
      };
    }
    if (attempt.state === "unresolved")
      throw new ApiError(
        409,
        "billing_operation_unresolved",
        "Payment needs billing support",
        { attempt_id: attempt.id, reference: attempt.id },
      );
    this.metrics.billingOutcome("checkout", "pending");
    await this.requestReconciliation(accountId);
    return { attempt_id: attempt.id, state: "pending", retry_after_seconds: 5 };
  }
  async discoverOccupancy(accountId: string): Promise<void> {
    this.assertEnabled();
    const [customer] = await this.database.db
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.accountId, accountId));
    if (!customer) return;
    if (customer.environment !== this.paddle.environment)
      throw new ApiError(409, "billing_identity_conflict", "Billing customer belongs to another environment");
    const discovered = await this.paddle.list(
      `/subscriptions?customer_id=${customer.customerId}&per_page=200&status=active,canceled,past_due,paused,trialing`,
      paddleSubscriptionSchema,
    );
    if (discovered.some((s) => s.customer_id !== customer.customerId))
      throw new ApiError(
        409,
        "billing_identity_conflict",
        "Provider discovery returned a conflicting customer",
      );
    await this.repository.locked(accountId, async (tx) => {
      for (const s of discovered.filter((s) => s.status !== "canceled")) {
        const [known] = await tx
          .select({ id: billingSubscriptions.id, accountId: billingSubscriptions.accountId, customerId: billingSubscriptions.customerId })
          .from(billingSubscriptions)
          .where(
            and(
              eq(billingSubscriptions.environment, customer.environment),
              eq(billingSubscriptions.id, s.id),
            ),
          );
        if (known) {
          if (known.accountId !== accountId || known.customerId !== customer.customerId)
            throw new ApiError(409, "billing_identity_conflict", "Subscription belongs to another Account");
          continue;
        }
        const commonSubscriptionId = randomUUID();
        await tx.insert(accountSubscriptions).values({
          id: commonSubscriptionId, accountId, source: "paddle", indefinite: false,
          createdAt: new Date(s.created_at), startsAt: new Date(s.created_at),
          expiresAt: s.current_billing_period ? new Date(s.current_billing_period.ends_at) : null,
          operationId: customer.operationId, lastOperationId: customer.operationId,
        });
        await tx
          .insert(billingSubscriptions)
          .values({
            id: s.id,
            commonSubscriptionId,
            environment: customer.environment,
            accountId,
            customerId: customer.customerId,
            status: s.status,
            interval:
              s.items[0]?.price.billing_cycle?.interval === "year"
                ? "yearly"
                : "monthly",
            periodStart: s.current_billing_period
              ? new Date(s.current_billing_period.starts_at)
              : null,
            periodEnd: s.current_billing_period
              ? new Date(s.current_billing_period.ends_at)
              : null,
            unresolved: true,
            duplicate:
              discovered.filter((s) => s.status !== "canceled").length > 1,
            providerUpdatedAt: new Date(s.updated_at),
          });
        await tx
          .update(billingAccounts)
          .set({
            generation: sql`${billingAccounts.generation}+1`,
            reconciliationRequested: true,
          })
          .where(eq(billingAccounts.accountId, accountId));
        this.metrics.billingOutcome("ownership", "unresolved");
        this.logger.warn(
          "Unexpected nonterminal subscription retained for operator review",
        );
      }
    });
  }
  async assertIssuance(
    tx: DbExecutor,
    accountId: string,
    exceptGrant?: string,
    exceptOperation?: string,
  ): Promise<void> {
    const [state] = await tx
      .select()
      .from(billingAccounts)
      .where(eq(billingAccounts.accountId, accountId));
    if (state?.deleting)
      throw new ApiError(
        409,
        "billing_operation_unresolved",
        "Account deletion is in progress",
      );
    const grants = await tx
      .select()
      .from(accountSubscriptions)
      .where(
        and(
          eq(accountSubscriptions.accountId, accountId),
          eq(accountSubscriptions.source, "manual"),
          isNull(accountSubscriptions.revokedAt),
        ),
      );
    const subscriptions = await tx
      .select()
      .from(billingSubscriptions)
      .where(
        and(
          eq(billingSubscriptions.accountId, accountId),
          ne(billingSubscriptions.status, "canceled"),
        ),
      );
    if (
      grants.some(
        (g) =>
          g.id !== exceptGrant && (g.indefinite || g.expiresAt! > new Date()),
      ) ||
      subscriptions.length
    )
      throw new ApiError(
        409,
        "billing_source_occupied",
        "An existing billing source occupies this Account",
        { settings_path: "/app/account" },
      );
    const unresolved = await tx
      .select()
      .from(billingOperations)
      .where(
        and(
          eq(billingOperations.accountId, accountId),
          notInArray(billingOperations.phase, nonblockingOperationPhases),
        ),
      );
    const [ownOperation] = exceptOperation
      ? await tx
          .select()
          .from(billingOperations)
          .where(eq(billingOperations.id, exceptOperation))
      : [];
    if (
      unresolved.some(
        (o) =>
          o.id !== exceptOperation &&
          o.action !== "checkout" &&
          o.action !== "reconcile" &&
          o.action !== "reconcile-pass" &&
          !(
            ownOperation &&
            o.phase === "reserved" &&
            ["grant", "extend", "indefinite"].includes(o.action) &&
            (o.createdAt > ownOperation.createdAt ||
              (o.createdAt.getTime() === ownOperation.createdAt.getTime() &&
                o.id > ownOperation.id))
          ),
      )
    )
      throw new ApiError(
        409,
        "billing_operation_unresolved",
        "An earlier billing operation requires recovery",
      );
  }
  async advanceCheckout(attempt: Checkout): Promise<Checkout> {
    if (
      attempt.transactionId ||
      ["completed", "canceled", "unresolved"].includes(attempt.state)
    )
      return attempt;
    const repo = this.repository;
    let operation = await repo.locked(attempt.accountId, async (tx) => {
      const [o] = await tx
        .select()
        .from(billingOperations)
        .where(eq(billingOperations.id, attempt.operationId));
      return o!;
    });
    if (
      operation.phase.endsWith("started") ||
      operation.phase.endsWith("unknown")
    )
      return attempt;
    let [bound] = await this.database.db
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.accountId, attempt.accountId));
    if (!bound) {
      operation = await repo.locked(attempt.accountId, async (tx) =>
        repo.transition(tx, operation, "customer_started"),
      );
      const [account] = await this.database.db
        .select()
        .from(accounts)
        .where(eq(accounts.id, attempt.accountId));
      try {
        const result = z
          .object({ data: customerSchema })
          .parse(
            await this.paddle.request("POST", "/customers", {
              email: account!.email,
              custom_data: { moat8_operation: operation.correlation },
            }),
          ).data;
        if (
          result.status !== "active" ||
          result.email.toLowerCase() !== account!.email.toLowerCase() ||
          result.custom_data?.moat8_operation !== operation.correlation ||
          Date.parse(result.created_at) <
            operation.createdAt.getTime() - 60_000 ||
          Date.parse(result.created_at) > Date.now() + 60_000
        )
          throw new Error(
            "Created customer does not match the trusted request",
          );
        await repo.locked(attempt.accountId, async (tx) => {
          await this.bindCustomer(tx, attempt.accountId, result.id, operation);
          operation = await repo.transition(tx, operation, "customer_bound", {
            customer_id: result.id,
          });
        });
      } catch (error) {
        await this.recordUnknown(
          attempt,
          operation,
          error instanceof PaddleUnavailable &&
            !error.unknownOutcome &&
            error.status === 409
            ? "customer_conflict"
            : "customer_unknown",
        );
        return this.readAttempt(attempt.accountId, attempt.id);
      }
      [bound] = await this.database.db
        .select()
        .from(billingCustomers)
        .where(eq(billingCustomers.accountId, attempt.accountId));
    }
    if (bound?.environment !== operation.environment)
      throw new ApiError(409, "billing_identity_conflict", "Billing customer environment changed");
    operation = await repo.locked(attempt.accountId, async (tx) => {
      await this.assertIssuance(tx, attempt.accountId);
      await tx
        .update(billingCheckouts)
        .set({ customerId: bound!.customerId })
        .where(eq(billingCheckouts.id, attempt.id));
      return repo.transition(tx, operation, "transaction_started");
    });
    try {
      const transaction = z
        .object({ data: paddleTransactionSchema })
        .parse(
          await this.paddle.request("POST", "/transactions", {
            customer_id: bound!.customerId,
            collection_mode: "automatic",
            currency_code: attempt.currency,
            items: [{ price_id: attempt.priceId, quantity: 1 }],
            checkout: { url: this.config.config.billing.paymentPageUrl },
            custom_data: { moat8_operation: operation.correlation },
          }),
        ).data;
      await repo.locked(attempt.accountId, async (tx) => {
        const [state] = await tx
          .select()
          .from(billingAccounts)
          .where(eq(billingAccounts.accountId, attempt.accountId));
        await repo.transition(tx, operation, "created", {
          transaction_id: transaction.id,
        });
        const eligible =
          ["draft", "ready", "paid", "completed", "canceled"].includes(
            transaction.status,
          ) &&
          transaction.origin === "api" &&
          offerMatches(transaction, this.expected(attempt, bound!.customerId));
        await tx
          .update(billingCheckouts)
          .set({
            transactionId: transaction.id,
            customerId: bound!.customerId,
            state:
              !eligible || state?.deleting
                ? "unresolved"
                : transaction.status === "canceled"
                  ? "canceled"
                  : ["paid", "completed"].includes(transaction.status)
                    ? "confirming"
                    : "ready",
            updatedAt: new Date(),
          })
          .where(eq(billingCheckouts.id, attempt.id));
        if (transaction.customer_id === bound!.customerId)
          await this.recordTransaction(tx, attempt.accountId, {
            transaction, adjustments: [], financial: financialContribution(transaction, []), captured: paymentCaptured(transaction),
            eligible: false, unresolved: !eligible || !!state?.deleting,
          }, null, false);
        else await tx.update(billingTransactions).set({outcome: "checking", updatedAt: new Date()}).where(eq(billingTransactions.id, attempt.commonTransactionId));
      });
    } catch (error) {
      if (
        error instanceof PaddleUnavailable &&
        error.status === 400 &&
        [
          "transaction_checkout_url_domain_is_not_approved",
          "transaction_creation_blocked",
        ].includes(error.code ?? "")
      ) {
        const result = {
          provider_status: error.status,
          provider_error_code: error.code,
        };
        await repo.locked(attempt.accountId, async (tx) => {
          await repo.transition(tx, operation, "refused", result);
          await tx.update(billingTransactions).set({outcome: "canceled", updatedAt: new Date()}).where(eq(billingTransactions.id, attempt.commonTransactionId));
          await tx
            .update(billingCheckouts)
            .set({ state: "canceled", updatedAt: new Date() })
            .where(eq(billingCheckouts.id, attempt.id));
        });
        this.metrics.billingOutcome("checkout", "refused");
        throw new ApiError(
          503,
          "billing_checkout_refused",
          "Checkout could not be created. Contact support before trying again.",
          { attempt_id: attempt.id, ...result },
        );
      }
      await this.recordUnknown(attempt, operation, "transaction_unknown");
    }
    return this.readAttempt(attempt.accountId, attempt.id);
  }
  expected(attempt: Checkout, customerId: string): ExpectedOffer {
    return {
      customerId,
      priceId: attempt.priceId,
      productId: attempt.productId,
      interval: attempt.interval as "monthly" | "yearly",
      currency: attempt.currency,
      ...(attempt.offer ? {catalogCurrency: checkoutOfferSchema.parse(attempt.offer).catalogCurrency} : {}),
    };
  }
  async bindCustomer(
    tx: DbExecutor,
    accountId: string,
    customerId: string,
    operation: BillingOperation,
  ): Promise<void> {
    const external = and(
      eq(billingCustomers.environment, operation.environment),
      eq(billingCustomers.customerId, customerId),
    );
    const [foreign] = await tx.select().from(billingCustomers).where(external);
    const [retired] = await tx
      .select()
      .from(retiredBillingIdentities)
      .where(
        and(
          eq(retiredBillingIdentities.environment, operation.environment),
          eq(retiredBillingIdentities.externalId, customerId),
        ),
      );
    if (retired || (foreign && foreign.accountId !== accountId))
      throw new ApiError(
        409,
        "billing_identity_conflict",
        "Customer ownership cannot be established",
      );
    const [own] = await tx
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.accountId, accountId));
    if (own && own.customerId !== customerId)
      throw new ApiError(
        409,
        "billing_identity_conflict",
        "Account already has a different bound customer",
      );
    await tx
      .insert(billingCustomers)
      .values({
        accountId,
        environment: operation.environment,
        customerId,
        operationId: operation.id,
      })
      .onConflictDoNothing();
  }
  /** One owned identity; original collection is separate from financial contribution eligibility. */
  async recordTransaction(
    tx: DbExecutor, accountId: string,
    payment: { transaction: PaddleTransaction; adjustments: readonly PaddleAdjustment[]; financial: FinancialContribution;
      captured: ReturnType<typeof paymentCaptured>; eligible: boolean; unresolved: boolean; trial?: boolean; zeroValueUpdate?: boolean },
    subscriptionId: string | null, complete: boolean,
  ): Promise<void> {
    const {transaction: t, financial, captured} = payment;
    const env = this.paddle.environment;
    if (!t.customer_id) throw new ApiError(409, "billing_identity_conflict", "Transaction customer is not known");
    const [prior] = await tx.select().from(billingPaddleTransactions).where(and(eq(billingPaddleTransactions.environment, env), eq(billingPaddleTransactions.id, t.id)));
    let [attempt] = await tx.select().from(billingCheckouts).where(and(eq(billingCheckouts.accountId, accountId), eq(billingCheckouts.environment, env), eq(billingCheckouts.transactionId, t.id)));
    const correlation = t.custom_data?.moat8_operation;
    if (!attempt && t.origin === "api" && z.uuid().safeParse(correlation).success) {
      const pending = await tx.select({attempt: billingCheckouts, operation: billingOperations}).from(billingCheckouts)
        .innerJoin(billingOperations, eq(billingOperations.id, billingCheckouts.operationId))
        .where(and(eq(billingCheckouts.accountId, accountId), eq(billingCheckouts.environment, env), isNull(billingCheckouts.transactionId), eq(billingOperations.accountId, accountId), eq(billingOperations.environment, env), eq(billingOperations.correlation, correlation!)));
      // Correlation identifies the financial record; eligibility still requires the full offer verification.
      const matches = pending.filter(p => p.attempt.customerId !== null && p.attempt.customerId === t.customer_id
        && Date.parse(t.created_at) >= p.operation.createdAt.getTime() - 60_000
        && Date.parse(t.created_at) <= p.operation.createdAt.getTime() + 16 * 60_000);
      if (matches.length > 1) throw new ApiError(409, "billing_identity_conflict", "Transaction correlation is ambiguous");
      const candidate = matches[0]?.attempt;
      const [associated] = candidate ? await tx.select({id: billingPaddleTransactions.id}).from(billingPaddleTransactions)
        .where(eq(billingPaddleTransactions.commonTransactionId, candidate.commonTransactionId)) : [];
      attempt = associated && associated.id !== t.id ? undefined : candidate;
    }
    if (prior && (prior.accountId !== accountId || prior.customerId !== t.customer_id || (attempt && prior.commonTransactionId !== attempt.commonTransactionId)))
      throw new ApiError(409, "billing_identity_conflict", "Transaction identity belongs to a different purchase or Account");
    if (prior && prior.providerUpdatedAt > new Date(t.updated_at)) throw new Error("Older authoritative transaction facts");
    const id = prior?.commonTransactionId ?? attempt?.commonTransactionId ?? randomUUID();
    const [priorCommon] = await tx.select().from(billingTransactions).where(eq(billingTransactions.id, id));
    const offerConflict = !!attempt && !offerMatches(t, this.expected(attempt, attempt.customerId!));
    const currencyConflict = priorCommon?.collectedAmount !== null && priorCommon?.collectedAmount !== undefined && priorCommon.collectedAmount > 0n && priorCommon.currency !== t.currency_code;
    const outcome = payment.unresolved || currencyConflict || offerConflict ? "checking"
      : t.status === "canceled" ? "canceled"
      : t.status === "completed" ? complete && payment.trial ? "trial" : complete && (captured.eligible || payment.zeroValueUpdate) ? "paid" : "checking"
      : t.status === "paid" ? "checking"
      : t.status === "past_due" || t.payments.some(p => p.status === "error") ? "failed"
      : ["draft", "ready", "billed"].includes(t.status) ? "pending" : "checking";
    const captureTimes = t.payments.filter(p => p.status === "captured" && p.captured_at !== null).map(p => Date.parse(p.captured_at!));
    const common = { currency: t.currency_code, purchaseAmount: financial.consideration,
      payableAmount: t.details.totals.grand_total, collectedAmount: captured.captured, outcome,
      subscriptionId: subscriptionId ?? priorCommon?.subscriptionId ?? null, updatedAt: new Date(),
      collectedAt: captureTimes.length ? new Date(Math.max(...captureTimes)) : null,
      // A contradictory currency cannot relabel the already verified original collection.
      ...(currencyConflict ? {currency: priorCommon!.currency, purchaseAmount: priorCommon!.purchaseAmount,
        payableAmount: priorCommon!.payableAmount, collectedAmount: priorCommon!.collectedAmount, collectedAt: priorCommon!.collectedAt} : {}),
    };
    await tx.insert(billingTransactions).values({id, accountId, createdAt: new Date(t.created_at), ...common})
      .onConflictDoUpdate({target: billingTransactions.id, set: common,
        setWhere: and(eq(billingTransactions.accountId, accountId), eq(billingTransactions.source, "paddle"))});
    const line = t.details.line_items[0];
    const values = {
      id: t.id, commonTransactionId: id, accountId, environment: env, customerId: t.customer_id,
      subscriptionId: t.subscription_id, origin: t.origin, itemId: line?.id ?? null, priceId: line?.price_id ?? null,
      periodStart: t.billing_period ? new Date(t.billing_period.starts_at) : null,
      periodEnd: t.billing_period ? new Date(t.billing_period.ends_at) : null,
      eligible: payment.eligible && !currencyConflict && !offerConflict, unresolved: payment.unresolved || currencyConflict || offerConflict, adjustmentDigest: financial.digest,
      providerStatus: t.status, providerCreatedAt: new Date(t.created_at), providerUpdatedAt: new Date(t.updated_at),
      verification: !complete && prior ? prior.verification : { interval: t.items.length === 1 && t.items[0]!.price.billing_cycle?.frequency === 1
        ? t.items[0]!.price.billing_cycle.interval === "year" ? "yearly" as const
          : t.items[0]!.price.billing_cycle.interval === "month" ? "monthly" as const : null : null,
        transaction_currency: currencyConflict ? priorCommon!.currency : t.currency_code, complete_at: complete ? new Date().toISOString() : null, adjustments: payment.adjustments.map(a => {
        const item = a.items.find(i => i.item_id === line?.id);
        return { id: a.id, updated_at: a.updated_at, action: a.action, status: a.status, currency: a.currency_code,
          item_id: item?.item_id ?? null, amount: (item?.totals.subtotal ?? 0n).toString(), tax: (item?.totals.tax ?? 0n).toString(), unresolved: financial.unresolved };
      }) },
    };
    const applied = await tx.insert(billingPaddleTransactions).values(values).onConflictDoUpdate({
      target: [billingPaddleTransactions.environment, billingPaddleTransactions.id],
      set: {...values, revision: sql`${billingPaddleTransactions.revision}+1`},
      setWhere: and(eq(billingPaddleTransactions.accountId, accountId), eq(billingPaddleTransactions.customerId, t.customer_id), eq(billingPaddleTransactions.commonTransactionId, id)),
    }).returning({id: billingPaddleTransactions.commonTransactionId});
    if (!applied.length) throw new ApiError(409, "billing_identity_conflict", "Transaction identity changed ownership");
  }
  async readAttempt(accountId: string, id: string): Promise<Checkout> {
    this.assertEnabled();
    const [attempt] = await this.database.db
      .select()
      .from(billingCheckouts)
      .where(
        and(
          eq(billingCheckouts.accountId, accountId),
          eq(billingCheckouts.id, id),
        ),
      );
    if (!attempt)
      throw new ApiError(404, "not_found", "No such checkout attempt");
    return attempt;
  }
  async recordUnknown(
    attempt: Checkout,
    operation: BillingOperation,
    phase: string,
  ): Promise<void> {
    this.metrics.billingOutcome("checkout", "unresolved");
    await this.repository.locked(attempt.accountId, async (tx) => {
      await this.repository.transition(tx, operation, phase);
      await tx.update(billingTransactions).set({outcome: "checking", updatedAt: new Date()}).where(eq(billingTransactions.id, attempt.commonTransactionId));
      await tx
        .update(billingCheckouts)
        .set({
          state: phase === "customer_conflict" ? "unresolved" : "pending",
          updatedAt: new Date(),
        })
        .where(eq(billingCheckouts.id, attempt.id));
    });
  }
  async cancelCheckout(
    accountId: string,
    attemptId: string,
  ): Promise<
    { state: "canceled" } | { state: "pending"; retry_after_seconds: 5 }
  > {
    const attempt = await this.readAttempt(accountId, attemptId);
    if (attempt.state === "canceled") return { state: "canceled" };
    if (!attempt.transactionId) {
      const canceled = await this.repository.locked(accountId, async (tx) => {
        const [op] = await tx
          .select()
          .from(billingOperations)
          .where(eq(billingOperations.id, attempt.operationId));
        if (!op || !["reserved", "customer_bound"].includes(op.phase))
          return false;
        await this.repository.transition(tx, op, "canceled");
        await tx.update(billingTransactions).set({outcome: "canceled", updatedAt: new Date()}).where(eq(billingTransactions.id, attempt.commonTransactionId));
        await tx
          .update(billingCheckouts)
          .set({ state: "canceled", updatedAt: new Date() })
          .where(eq(billingCheckouts.id, attempt.id));
        return true;
      });
      if (canceled) return { state: "canceled" };
      await this.requestReconciliation(accountId);
      return { state: "pending", retry_after_seconds: 5 };
    }
    let [operation] = await this.database.db
      .select()
      .from(billingOperations)
      .where(eq(billingOperations.id, attempt.operationId));
    if (!operation) throw new Error("checkout operation missing");
    if (attempt.environment !== this.paddle.environment)
      throw new ApiError(409, "billing_identity_conflict", "Checkout belongs to another environment");
    const transaction = await this.paddle.get(
      `/transactions/${attempt.transactionId}`,
      paddleTransactionSchema,
    );
    if (
      transaction.id !== attempt.transactionId ||
      transaction.customer_id !== attempt.customerId ||
      transaction.origin !== "api"
    )
      throw new ApiError(
        409,
        "billing_operation_unresolved",
        "Checkout ownership or purpose changed",
      );
    if (["completed", "paid"].includes(transaction.status)) {
      await this.requestReconciliation(accountId);
      return { state: "pending", retry_after_seconds: 5 };
    }
    if (transaction.status !== "canceled") {
      if (
        !["draft", "ready", "billed"].includes(transaction.status) ||
        operation.phase === "cancel_started" ||
        operation.phase === "cancel_unknown"
      ) {
        await this.requestReconciliation(accountId);
        return { state: "pending", retry_after_seconds: 5 };
      }
      operation = await this.repository.locked(accountId, (tx) =>
        this.repository.transition(tx, operation!, "cancel_started"),
      );
      try {
        await this.paddle.request(
          "PATCH",
          `/transactions/${attempt.transactionId}`,
          { status: "canceled" },
        );
      } catch (error) {
        await this.recordUnknown(attempt, operation, "cancel_unknown");
        return { state: "pending", retry_after_seconds: 5 };
      }
    }
    const verified = await this.paddle.get(
      `/transactions/${attempt.transactionId}`,
      paddleTransactionSchema,
    );
    if (
      verified.status !== "canceled" ||
      verified.id !== attempt.transactionId ||
      verified.customer_id !== attempt.customerId ||
      verified.origin !== "api"
    ) {
      await this.requestReconciliation(accountId);
      return { state: "pending", retry_after_seconds: 5 };
    }
    await this.repository.locked(accountId, async (tx) => {
      await this.repository.transition(tx, operation!, "canceled");
      await tx.update(billingTransactions).set({outcome: "canceled", updatedAt: new Date()}).where(eq(billingTransactions.id, attempt.commonTransactionId));
      await tx
        .update(billingCheckouts)
        .set({ state: "canceled", updatedAt: new Date() })
        .where(eq(billingCheckouts.id, attemptId));
    });
    return { state: "canceled" };
  }
  async invoice(accountId: string, transactionId: string): Promise<{ url: string }> {
    this.assertEnabled();
    const [owned] = await this.database.db
      .select({ transaction: billingTransactions, provider: billingPaddleTransactions })
      .from(billingTransactions)
      .innerJoin(billingPaddleTransactions, and(
        eq(billingPaddleTransactions.commonTransactionId, billingTransactions.id),
        eq(billingPaddleTransactions.accountId, accountId),
        eq(billingPaddleTransactions.environment, this.paddle.environment),
      ))
      .innerJoin(billingCustomers, and(
        eq(billingCustomers.accountId, accountId),
        eq(billingCustomers.environment, billingPaddleTransactions.environment),
        eq(billingCustomers.customerId, billingPaddleTransactions.customerId),
      ))
      .where(and(eq(billingTransactions.accountId, accountId), eq(billingTransactions.id, transactionId)));
    if (!owned || owned.transaction.outcome !== "paid" || owned.provider.providerStatus !== "completed"
      || owned.transaction.payableAmount === null || owned.transaction.payableAmount === 0n)
      throw new ApiError(404, "not_found", "Invoice is not available");
    const result = await this.paddle.get(
      `/transactions/${owned.provider.id}/invoice?disposition=inline`,
      z.object({ url: z.url() }),
    );
    const url = new URL(result.url);
    // Paddle returns an expiring PDF capability on its storage host, not the customer-portal host.
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      throw new PaddleUnavailable(false);
    return { url: url.href };
  }
  async portal(accountId: string, cancelSubscriptionId?: string): Promise<{ url: string }> {
    this.assertEnabled();
    const [customer] = await this.database.db
      .select()
      .from(billingCustomers)
      .where(and(
        eq(billingCustomers.accountId, accountId),
        eq(billingCustomers.environment, this.paddle.environment),
      ));
    if (!customer)
      throw new ApiError(404, "not_found", "No bound billing customer");
    let providerSubscriptionId: string | undefined;
    if (cancelSubscriptionId) {
      const [subscription] = await this.database.db.select().from(billingSubscriptions)
        .where(and(
          eq(billingSubscriptions.accountId, accountId),
          eq(billingSubscriptions.environment, this.paddle.environment),
          eq(billingSubscriptions.customerId, customer.customerId),
          eq(billingSubscriptions.commonSubscriptionId, cancelSubscriptionId),
          ne(billingSubscriptions.status, "canceled"),
        ));
      if (!subscription) throw new ApiError(404, "not_found", "No owned subscription");
      providerSubscriptionId = subscription.id;
    }
    const response = z
      .object({
        data: z.object({
          urls: z.object({
            general: z.object({ overview: z.url() }),
            subscriptions: z.array(z.object({ id: paddleId("sub"), cancel_subscription: z.url() })).optional(),
          }),
        }),
      })
      .safeParse(
        await this.paddle.request(
          "POST",
          `/customers/${customer.customerId}/portal-sessions`,
          providerSubscriptionId ? { subscription_ids: [providerSubscriptionId] } : {},
        ),
      );
    if (!response.success) throw new PaddleUnavailable(false);
    const url = cancelSubscriptionId
      ? response.data.data.urls.subscriptions?.find((subscription) => subscription.id === providerSubscriptionId)?.cancel_subscription
      : response.data.data.urls.general.overview;
    if (!url) throw new PaddleUnavailable(false);
    const portal = new URL(url);
    if (
      portal.protocol !== "https:" ||
      portal.hostname !==
        (this.paddle.environment === "sandbox"
          ? "sandbox-customer-portal.paddle.com"
          : "customer-portal.paddle.com") ||
      portal.username ||
      portal.password ||
      portal.port
    )
      throw new PaddleUnavailable(false);
    return { url: portal.href };
  }
}
