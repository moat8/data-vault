import { createHash } from "node:crypto";
import { z } from "zod";
import { supportedTrial } from "./paddle.js";
import type {
  PaddleAdjustment,
  PaddleSubscription,
  PaddleTransaction,
} from "./paddle.js";

export interface ExpectedOffer {
  customerId: string;
  priceId: string;
  productId: string;
  interval: "monthly" | "yearly";
  currency: string;
  // Localized checkouts retain catalog identity while Paddle calculates final payment currency.
  catalogCurrency?: string;
}
function priceMatches(price: PaddleTransaction["items"][number]["price"], expected: ExpectedOffer): boolean {
  return price.id === expected.priceId && price.product_id === expected.productId &&
    price.unit_price.currency_code === (expected.catalogCurrency ?? expected.currency) &&
    supportedTrial(price.trial_period) && price.billing_cycle?.frequency === 1 &&
    price.billing_cycle.interval === (expected.interval === "monthly" ? "month" : "year");
}
export function offerMatches(
  transaction: PaddleTransaction,
  expected: ExpectedOffer,
): boolean {
  const item = transaction.items[0];
  const line = transaction.details.line_items[0];
  return (
    transaction.customer_id === expected.customerId &&
    transaction.collection_mode === "automatic" &&
    (expected.catalogCurrency !== undefined || transaction.currency_code === expected.currency) &&
    /^[A-Z]{3}$/.test(transaction.currency_code) &&
    transaction.details.totals.currency_code === transaction.currency_code &&
    transaction.items.length === 1 &&
    transaction.details.line_items.length === 1 &&
    !!item &&
    !!line &&
    item.quantity === 1 &&
    line.quantity === 1 &&
    priceMatches(item.price, expected) &&
    line.price_id === expected.priceId &&
    item.proration === null &&
    transaction.details.totals.discount === line.totals.discount &&
    (line.totals.discount === 0n || transaction.discount_id !== null) &&
    line.totals.discount <= line.totals.subtotal &&
    (line.totals.subtotal > 0n || freeTrialStart(transaction)) &&
    (transaction.origin !== "api" || item.price.trial_period === null || freeTrialStart(transaction)) &&
    line.totals.subtotal - line.totals.discount + line.totals.tax === line.totals.total &&
    transaction.details.totals.total === line.totals.total
  );
}
export function subscriptionMatches(
  subscription: PaddleSubscription,
  expected: ExpectedOffer,
): boolean {
  const item = subscription.items[0];
  return (
    subscription.customer_id === expected.customerId &&
    subscription.collection_mode === "automatic" &&
    subscription.items.length === 1 &&
    !!item &&
    item.quantity === 1 &&
    (item.trial_dates === null || item.price.trial_period !== null) &&
    priceMatches(item.price, expected)
  );
}
const updateProration = z.object({
  rate: z.string().regex(/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/),
  billing_period: z.object({starts_at: z.iso.datetime(), ends_at: z.iso.datetime()})
    .refine(p => Date.parse(p.ends_at) > Date.parse(p.starts_at)),
});
/** A zero-value credit for unused time settles history, never an eligible paid period. */
// shortcut: only zero-value credits are settled; add signed-money verification before supporting charged proration.
export function zeroValueSubscriptionUpdate(transaction: PaddleTransaction, expected: ExpectedOffer): boolean {
  const {totals, adjusted_totals: adjusted, line_items: lines} = transaction.details;
  return transaction.origin === "subscription_update" && transaction.status === "completed" &&
    transaction.customer_id === expected.customerId && transaction.subscription_id !== null &&
    transaction.collection_mode === "automatic" && transaction.billing_period !== null &&
    (expected.catalogCurrency !== undefined || transaction.currency_code === expected.currency) &&
    /^[A-Z]{3}$/.test(transaction.currency_code) && totals.currency_code === transaction.currency_code &&
    totals.total === 0n && totals.grand_total === 0n && totals.balance === 0n && totals.discount === 0n &&
    (totals.credit ?? 0n) === 0n && (totals.credit_to_balance ?? 0n) === 0n &&
    (!adjusted || (adjusted.currency_code === transaction.currency_code && adjusted.subtotal === 0n && adjusted.tax === 0n && adjusted.total === 0n)) &&
    transaction.payments.length === 0 && transaction.items.length > 0 &&
    transaction.items.length === lines.length && new Set(lines.map(l => l.id)).size === lines.length &&
    transaction.items.every(item => item.quantity === -1 && priceMatches(item.price, expected) && updateProration.safeParse(item.proration).success) &&
    lines.every(line => line.quantity === -1 && line.price_id === expected.priceId && Object.values(line.totals).every(amount => amount === 0n));
}
/** A coupon may carry over after the zero-value trial; signup proves no paid cycle or renewal grace. */
export function freeTrialStart(transaction: PaddleTransaction): boolean {
  const trial = transaction.items[0]?.price.trial_period;
  const line = transaction.details.line_items[0];
  return trial != null && supportedTrial(trial) && transaction.origin === "api" &&
    transaction.items.length === 1 &&
    transaction.details.line_items.length === 1 && !!line &&
    Object.values(line.totals).every(amount => amount === 0n) &&
    transaction.details.totals.total === 0n && transaction.details.totals.grand_total === 0n &&
    transaction.details.totals.balance === 0n && transaction.details.totals.discount === 0n &&
    transaction.payments.every(payment => payment.amount === 0n);
}
export function confirmedTrialPeriod(subscription: PaddleSubscription, expected: ExpectedOffer) {
  const dates = subscription.items[0]?.trial_dates;
  const current = subscription.current_billing_period;
  return subscription.status === "trialing" && subscriptionMatches(subscription, expected) &&
    subscription.items[0]!.price.trial_period !== null && dates && current &&
    Date.parse(dates.starts_at) === Date.parse(current.starts_at) &&
    Date.parse(dates.ends_at) === Date.parse(current.ends_at) ? dates : null;
}
export interface FinancialContribution {
  eligible: boolean;
  unresolved: boolean;
  consideration: bigint;
  digest: string;
}
/** Recompute the complete selected set; refunds alter consideration, never duration. */
export function financialContribution(
  transaction: PaddleTransaction,
  adjustments: readonly PaddleAdjustment[],
): FinancialContribution {
  const line = transaction.details.line_items[0];
  const consideration = line ? line.totals.subtotal - line.totals.discount : 0n;
  const unique = new Map<string, PaddleAdjustment>();
  let unresolved =
    !line ||
    line.totals.subtotal - line.totals.discount + line.totals.tax !== line.totals.total ||
    transaction.details.line_items.reduce((sum, item) => sum + item.totals.total, 0n) !== transaction.details.totals.total;
  const canonical = (value: PaddleAdjustment) =>
    JSON.stringify(value, (_, v: unknown) =>
      typeof v === "bigint" ? v.toString() : v,
    );
  for (const adjustment of adjustments) {
    const prior = unique.get(adjustment.id);
    if (prior && canonical(prior) !== canonical(adjustment)) unresolved = true;
    unique.set(adjustment.id, adjustment);
  }
  const all = [...unique.values()].sort((a, b) => a.id.localeCompare(b.id));
  const digest = createHash("sha256")
    .update(all.map(canonical).join("\n"))
    .digest("hex");
  const amount = (a: PaddleAdjustment): bigint =>
    a.items
      .filter((i) => i.item_id === line?.id)
      .reduce((sum, i) => sum + i.totals.subtotal, 0n);
  for (const a of all) {
    if (
      a.items.reduce((s, i) => s + i.totals.tax, 0n) !== a.totals.tax ||
      a.items.reduce((s, i) => s + i.totals.total, 0n) !== a.totals.total ||
      !["full", "partial"].includes(a.type) ||
      a.items.some((i) => !["full", "partial"].includes(i.type))
    )
      unresolved = true;
    if (
      a.transaction_id !== transaction.id ||
      a.customer_id !== transaction.customer_id ||
      a.subscription_id !== transaction.subscription_id ||
      a.currency_code !== transaction.currency_code ||
      a.items.some((i) => i.item_id !== line?.id) ||
      a.items.reduce((s, i) => s + i.totals.subtotal, 0n) !==
        a.totals.subtotal ||
      a.items.some((i) => i.totals.subtotal + i.totals.tax !== i.totals.total)
    )
      unresolved = true;
    if (
      ![
        "refund",
        "credit",
        "credit_reverse",
        "chargeback",
        "chargeback_reverse",
        "chargeback_warning",
        "chargeback_warning_reverse",
      ].includes(a.action) ||
      !["pending_approval", "approved", "rejected", "reversed"].includes(
        a.status,
      )
    )
      unresolved = true;
  }
  if (
    transaction.details.adjusted_totals?.currency_code !== undefined &&
    transaction.details.adjusted_totals.currency_code !==
      transaction.currency_code
  )
    unresolved = true;
  if (
    all.some((a) => a.action.endsWith("_reverse") && a.status === "approved") &&
    !transaction.details.adjusted_totals
  )
    unresolved = true;
  const removed = new Set<string>();
  for (const reversal of all.filter(
    (a) => a.action.endsWith("_reverse") && a.status === "approved",
  )) {
    const family = reversal.action.replace(/_reverse$/, "");
    const candidates = all.filter(
      (original) =>
        original.action === family &&
        (original.status === "approved" || original.status === "reversed") &&
        amount(original) === amount(reversal) &&
        original.totals.tax === reversal.totals.tax &&
        original.items.length === reversal.items.length &&
        original.items.every((item) =>
          reversal.items.some(
            (other) =>
              other.item_id === item.item_id &&
              other.totals.subtotal === item.totals.subtotal &&
              other.totals.tax === item.totals.tax,
          ),
        ),
    );
    if (candidates.length !== 1 || removed.has(candidates[0]!.id))
      unresolved = true;
    else removed.add(candidates[0]!.id);
  }
  let refund = 0n;
  let disputed = false;
  for (const a of all) {
    if (
      a.status !== "approved" ||
      removed.has(a.id) ||
      a.action.endsWith("_reverse")
    )
      continue;
    if (a.action === "refund" || a.action === "credit") refund += amount(a);
    if (
      (a.action === "chargeback" || a.action === "chargeback_warning") &&
      amount(a) > 0n
    )
      disputed = true;
  }
  if (refund > consideration) unresolved = true;
  // Authoritative totals catch missing or contradictory reversal effects before restoration.
  const effectiveRemoval = all
    .filter(
      (a) =>
        a.status === "approved" &&
        !removed.has(a.id) &&
        !a.action.endsWith("_reverse"),
    )
    .reduce((sum, a) => sum + amount(a), 0n);
  if (
    transaction.details.adjusted_totals &&
    transaction.details.adjusted_totals.subtotal !==
      consideration - effectiveRemoval
  )
    unresolved = true;
  return {
    eligible:
      !unresolved && !disputed &&
      (consideration > 0n ? refund < consideration :
        consideration === 0n && transaction.discount_id !== null &&
        !!line && line.totals.subtotal > 0n),
    unresolved,
    consideration,
    digest,
  };
}
export function paymentCaptured(transaction: PaddleTransaction): {
  captured: bigint;
  eligible: boolean;
} {
  const captured = transaction.payments
    .filter((p) => p.status === "captured" && p.captured_at !== null)
    .reduce((sum, p) => sum + p.amount, 0n);
  return {
    captured,
    eligible:
      transaction.status === "completed" &&
      transaction.details.totals.balance === 0n &&
      (transaction.details.totals.grand_total > 0n ||
        // A completed fully discounted period needs no captured payment.
        (transaction.discount_id !== null && transaction.details.totals.discount > 0n &&
          transaction.details.totals.total === 0n)) &&
      captured >= transaction.details.totals.grand_total,
  };
}
export const RENEWAL_GRACE_MS = 72 * 60 * 60 * 1000;
export function renewalDeadline(
  boundary: Date,
  anchor: Date | null,
  prior: Date | null,
  cap: Date | null,
): Date {
  return new Date(
    Math.min(
      boundary.getTime() + RENEWAL_GRACE_MS,
      anchor ? anchor.getTime() + RENEWAL_GRACE_MS : Infinity,
      prior?.getTime() ?? Infinity,
      cap?.getTime() ?? Infinity,
    ),
  );
}
