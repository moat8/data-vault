import type { BillingPricesResponseWire } from "@moat8/contract";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts } from "../identity/accounts.table.js";
const at = (name: string) => timestamp(name, { withTimezone: true });
const owner = () =>
  uuid("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" });
export const billingAccounts = pgTable("billing_accounts", {
  accountId: owner().primaryKey(),
  generation: integer("generation").notNull().default(0),
  deleting: boolean("deleting").notNull().default(false),
  reconciliationRequested: boolean("reconciliation_requested")
    .notNull()
    .default(false),
  reconciledAt: at("reconciled_at"),
  reconciliationCursor: text("reconciliation_cursor"),
});
export const billingCustomers = pgTable(
  "billing_customers",
  {
    accountId: owner().primaryKey(),
    environment: text("environment").notNull(),
    customerId: text("customer_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("billing_customer_external_key").on(
      t.environment,
      t.customerId,
    ),
  ],
);
export const billingOperations = pgTable(
  "billing_operations",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    environment: text("environment").notNull(),
    action: text("action").notNull(),
    requestHash: text("request_hash").notNull(),
    actor: text("actor").notNull(),
    reason: text("reason").notNull(),
    phase: text("phase").notNull(),
    revision: integer("revision").notNull().default(0),
    leaseUntil: at("lease_until"),
    correlation: uuid("correlation").notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    evidence: text("evidence"),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [index("billing_operations_account_phase").on(t.accountId, t.phase)],
);
export const billingAudit = pgTable("billing_audit", {
  id: uuid("id").primaryKey().defaultRandom(),
  operationId: uuid("operation_id").notNull(),
  action: text("action").notNull(),
  actor: text("actor").notNull(),
  reason: text("reason").notNull(),
  result: text("result").notNull(),
  evidence: text("evidence"),
  createdAt: at("created_at").notNull().defaultNow(),
});
export const billingCheckouts = pgTable(
  "billing_checkouts",
  {
    id: uuid("id").primaryKey(),
    accountId: owner(),
    operationId: uuid("operation_id").notNull(),
    commonTransactionId: uuid("common_transaction_id").notNull(),
    source: text("source").notNull().default("paddle"),
    environment: text("environment").notNull(),
    customerId: text("customer_id"),
    transactionId: text("transaction_id"),
    interval: text("interval").notNull(),
    priceId: text("price_id").notNull(),
    productId: text("product_id").notNull(),
    currency: text("currency").notNull(),
    offer: jsonb("offer").$type<{catalogCurrency: string; preview: BillingPricesResponseWire}>(),
    state: text("state").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("billing_checkout_source", sql`${t.source} = 'paddle'`),
    foreignKey({ name: "billing_checkout_owned_transaction_fk", columns: [t.commonTransactionId, t.accountId, t.source], foreignColumns: [billingTransactions.id, billingTransactions.accountId, billingTransactions.source] }).onDelete("cascade"),
    uniqueIndex("billing_checkout_transaction_key").on(
      t.environment,
      t.transactionId,
    ),
    uniqueIndex("billing_checkout_unresolved_account_key")
      .on(t.accountId)
      .where(sql`${t.state} not in ('canceled', 'completed')`),
  ],
);
export const accountSubscriptions = pgTable(
  "account_subscriptions",
  {
    id: uuid("id").primaryKey(),
    accountId: owner(),
    plan: text("plan").notNull().default("pro"),
    source: text("source").notNull().default("manual"),
    createdAt: at("created_at").notNull().defaultNow(),
    startsAt: at("starts_at").notNull(),
    expiresAt: at("expires_at"),
    indefinite: boolean("indefinite").notNull(),
    revokedAt: at("revoked_at"),
    operationId: uuid("operation_id").notNull(),
    lastOperationId: uuid("last_operation_id"),
  },
  (t) => [
    uniqueIndex("account_subscription_owner_source_key").on(t.id, t.accountId, t.source),
    check("account_subscription_plan", sql`${t.plan} = 'pro'`),
    check("account_subscription_source", sql`${t.source} in ('manual', 'paddle')`),
    check("account_subscription_term", sql`${t.source} = 'paddle' or ((${t.indefinite} and ${t.expiresAt} is null) or (not ${t.indefinite} and ${t.expiresAt} > ${t.startsAt}))`),
    check("account_subscription_paddle_term", sql`${t.source} = 'manual' or (not ${t.indefinite} and ${t.revokedAt} is null)`),
  ],
);
export const billingSubscriptions = pgTable(
  "billing_subscriptions",
  {
    commonSubscriptionId: uuid("common_subscription_id").notNull(),
    source: text("source").notNull().default("paddle"),
    id: text("id").notNull(),
    environment: text("environment").notNull(),
    accountId: owner(),
    customerId: text("customer_id").notNull(),
    originatingTransactionId: text("originating_transaction_id"),
    status: text("status").notNull(),
    interval: text("interval").notNull(),
    periodStart: at("period_start"),
    periodEnd: at("period_end"),
    scheduledAction: text("scheduled_action"),
    scheduledEffectiveAt: at("scheduled_effective_at"),
    trialStart: at("trial_start"),
    trialEnd: at("trial_end"),
    paidUntil: at("paid_until"),
    graceUntil: at("grace_until"),
    failureAnchor: at("failure_anchor"),
    confirmedBoundary: at("confirmed_boundary"),
    unresolved: boolean("unresolved").notNull().default(false),
    duplicate: boolean("duplicate").notNull().default(false),
    providerUpdatedAt: at("provider_updated_at").notNull(),
    revision: integer("revision").notNull().default(0),
  },
  (t) => [
    uniqueIndex("billing_subscription_external_key").on(t.environment, t.id),
    uniqueIndex("billing_subscription_common_key").on(t.commonSubscriptionId),
    check("billing_subscription_trial_window", sql`(${t.trialStart} is null and ${t.trialEnd} is null) or (${t.trialStart} is not null and ${t.trialEnd} is not null and ${t.trialEnd} > ${t.trialStart})`),
    check("billing_subscription_source", sql`${t.source} = 'paddle'`),
    foreignKey({ name: "billing_subscription_owned_common_fk", columns: [t.commonSubscriptionId, t.accountId, t.source], foreignColumns: [accountSubscriptions.id, accountSubscriptions.accountId, accountSubscriptions.source] }).onDelete("cascade"),
  ],
);
export const billingTransactions = pgTable("billing_transactions", {
  id: uuid("id").primaryKey(),
  accountId: owner(),
  source: text("source").notNull().default("paddle"),
  subscriptionId: uuid("subscription_id"),
  currency: text("currency").notNull(),
  purchaseAmount: bigint("purchase_amount", { mode: "bigint" }),
  payableAmount: bigint("payable_amount", { mode: "bigint" }),
  collectedAmount: bigint("collected_amount", { mode: "bigint" }),
  outcome: text("outcome").notNull().default("checking"),
  createdAt: at("created_at").notNull().defaultNow(),
  updatedAt: at("updated_at").notNull().defaultNow(),
  collectedAt: at("collected_at"),
  // When Loops was told about this payment, or when it was decided not to tell it. Null = still owed.
  loopsAnnouncedAt: at("loops_announced_at"),
}, t => [
  uniqueIndex("billing_transaction_owner_source_key").on(t.id, t.accountId, t.source),
  check("billing_transaction_source", sql`${t.source} = 'paddle'`),
  check("billing_transaction_outcome", sql`${t.outcome} in ('pending','failed','paid','canceled','checking','trial')`),
  check("billing_transaction_amounts", sql`${t.purchaseAmount} >= 0 and ${t.payableAmount} >= 0 and ${t.collectedAmount} >= 0`),
  foreignKey({ name: "billing_transaction_owned_subscription_fk", columns: [t.subscriptionId, t.accountId, t.source], foreignColumns: [accountSubscriptions.id, accountSubscriptions.accountId, accountSubscriptions.source] }),
]);
export const billingPaddleTransactions = pgTable(
  "billing_paddle_transactions",
  {
    id: text("id").notNull(),
    commonTransactionId: uuid("common_transaction_id").notNull(),
    source: text("source").notNull().default("paddle"),
    environment: text("environment").notNull(),
    accountId: owner(),
    customerId: text("customer_id").notNull(),
    subscriptionId: text("subscription_id"),
    origin: text("origin").notNull(),
    itemId: text("item_id"),
    priceId: text("price_id"),
    periodStart: at("period_start"),
    periodEnd: at("period_end"),
    eligible: boolean("eligible").notNull(),
    unresolved: boolean("unresolved").notNull(),
    adjustmentDigest: text("adjustment_digest").notNull(),
    providerStatus: text("provider_status").notNull().default("unknown"),
    providerCreatedAt: at("provider_created_at"),
    providerUpdatedAt: at("provider_updated_at").notNull(),
    revision: integer("revision").notNull().default(0),
    verification: jsonb("verification").notNull().$type<{
      interval?: "monthly" | "yearly" | null;
      transaction_currency: string;
      complete_at: string | null;
      adjustments: { id: string; updated_at: string; action: string; status: string; currency: string;
        item_id: string | null; amount: string; tax: string; unresolved: boolean }[];
    }>(),
  },
  t => [
    uniqueIndex("billing_paddle_transaction_external_key").on(t.environment, t.id),
    uniqueIndex("billing_paddle_transaction_common_key").on(t.commonTransactionId),
    check("billing_paddle_transaction_source", sql`${t.source} = 'paddle'`),
    foreignKey({ name: "billing_paddle_transaction_owned_common_fk", columns: [t.commonTransactionId, t.accountId, t.source], foreignColumns: [billingTransactions.id, billingTransactions.accountId, billingTransactions.source] }).onDelete("cascade"),
  ],
);
export const billingInbox = pgTable(
  "billing_inbox",
  {
    eventId: text("event_id").notNull(),
    environment: text("environment").notNull(),
    eventType: text("event_type").notNull(),
    occurredAt: at("occurred_at").notNull(),
    entityId: text("entity_id").notNull(),
    customerId: text("customer_id"),
    digest: text("digest").notNull(),
    phase: text("phase").notNull(),
    attempts: integer("attempts").notNull().default(0),
    retryAt: at("retry_at"),
    receivedAt: at("received_at").notNull().defaultNow(),
    conflict: boolean("conflict").notNull().default(false),
  },
  (t) => [
    uniqueIndex("billing_inbox_event_key").on(t.environment, t.eventId),
    index("billing_inbox_pending").on(t.phase, t.retryAt),
  ],
);
export const retiredBillingIdentities = pgTable(
  "retired_billing_identities",
  {
    environment: text("environment").notNull(),
    externalId: text("external_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    retiredAt: at("retired_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("retired_billing_identity_key").on(t.environment, t.externalId),
  ],
);
export const billingRequestBudget = pgTable("billing_request_budget", {
  id: uuid("id").primaryKey(),
  environment: text("environment").notNull(),
  startedAt: at("started_at").notNull(),
  leaseUntil: at("lease_until").notNull(),
  completed: boolean("completed").notNull().default(false),
});
export const billingCatalog = pgTable("billing_catalog", {
  environment: text("environment").primaryKey(),
  productId: text("product_id").notNull(),
  monthlyPriceId: text("monthly_price_id").notNull(),
  yearlyPriceId: text("yearly_price_id").notNull(),
  currency: text("currency").notNull(),
  validatedAt: at("validated_at").notNull(),
  digest: text("digest").notNull(),
});
export const billingRenewalClocks = pgTable(
  "billing_renewal_clocks",
  {
    environment: text("environment").notNull(),
    transactionId: text("transaction_id").notNull(),
    subscriptionId: text("subscription_id").notNull(),
    accountId: owner(),
    boundary: at("boundary").notNull(),
    anchor: at("anchor"),
    deadline: at("deadline").notNull(),
    evidence: text("evidence").notNull(),
  },
  (t) => [
    uniqueIndex("billing_renewal_clock_key").on(t.environment, t.transactionId),
  ],
);
