import { describe, expect, it } from "vitest";
import { paddleAdjustmentSchema, paddleTransactionSchema, paddlePriceSchema, paddleSubscriptionSchema, type PaddleAdjustment, type PaddleTransaction } from "../src/modules/billing/paddle.js";
import { confirmedTrialPeriod, freeTrialStart, financialContribution, offerMatches, subscriptionMatches, zeroValueSubscriptionUpdate, paymentCaptured, renewalDeadline, type ExpectedOffer } from "../src/modules/billing/payment-facts.js";
import { canonicalHash } from "../src/modules/billing/unscoped/billing.repository.js";

const id = (prefix: string, n = 1) => `${prefix}_${String(n).padStart(26, "0")}`;
const instant = "2026-10-11T12:00:00.000Z";
const offer: ExpectedOffer = { customerId: id("ctm"), priceId: id("pri"), productId: id("pro"), interval: "monthly", currency: "USD" };
function payment(): PaddleTransaction {
  return paddleTransactionSchema.parse({
    id: id("txn"), customer_id: offer.customerId, subscription_id: id("sub"), status: "completed", origin: "api", collection_mode: "automatic", currency_code: "USD", discount_id: null,
    billing_period: { starts_at: instant, ends_at: "2026-11-11T12:00:00.000Z" }, custom_data: null, created_at: instant, updated_at: instant,
    items: [{ price: { id: offer.priceId, product_id: offer.productId, status: "active", billing_cycle: { interval: "month", frequency: 1 }, trial_period: null, unit_price: { amount: "1000", currency_code: "USD" }, quantity: { minimum: 1, maximum: 1 } }, quantity: 1, proration: null }],
    details: { totals: { total: "1200", grand_total: "1200", balance: "0", discount: "0", currency_code: "USD" }, adjusted_totals: { subtotal: "1000", tax: "200", total: "1200", currency_code: "USD" }, line_items: [{ id: "recurring-item", price_id: offer.priceId, quantity: 1, totals: { subtotal: "1000", discount: "0", tax: "200", total: "1200" } }] },
    payments: [{ status: "captured", amount: "1200", captured_at: instant }],
  });
}
function adjustment(action: string, amount: bigint, n = 1, status = "approved", tax = 0n): PaddleAdjustment {
  return paddleAdjustmentSchema.parse({ id: id("adj", n), transaction_id: id("txn"), customer_id: offer.customerId, subscription_id: id("sub"), action, status, type: "partial", currency_code: "USD", updated_at: instant,
    items: [{ item_id: "recurring-item", type: "partial", amount: amount.toString(), totals: { subtotal: amount.toString(), tax: tax.toString(), total: (amount + tax).toString() } }],
    totals: { subtotal: amount.toString(), tax: tax.toString(), total: (amount + tax).toString() },
  });
}
function normalized(adjustments: PaddleAdjustment[], remaining: bigint, remainingTax = 200n) {
  const transaction = payment();
  transaction.details.adjusted_totals = { subtotal: remaining, tax: remainingTax, total: remaining + remainingTax, currency_code: "USD" };
  return financialContribution(transaction, adjustments);
}

describe("zero-value subscription date-change credits", () => {
  function update() {
    const t = payment();
    t.origin = "subscription_update";
    t.payments = [];
    t.details.totals = {total: 0n, grand_total: 0n, balance: 0n, discount: 0n, credit: 0n, credit_to_balance: 0n, currency_code: "USD"};
    t.details.adjusted_totals = {subtotal: 0n, tax: 0n, total: 0n, currency_code: "USD"};
    t.items = [0, 1].map(() => ({...structuredClone(t.items[0]!), quantity: -1,
      proration: {rate: "0.99992", billing_period: t.billing_period}}));
    t.details.line_items = [0, 1].map(index => ({id: `credit-${index}`, price_id: offer.priceId, quantity: -1,
      totals: {subtotal: 0n, discount: 0n, tax: 0n, total: 0n}}));
    return t;
  }
  it("settles a zero-value update without making it a payment or paid consideration", () => {
    const t = update();
    expect(zeroValueSubscriptionUpdate(t, offer)).toBe(true);
    expect(offerMatches(t, offer)).toBe(false);
    expect(paymentCaptured(t)).toEqual({captured: 0n, eligible: false});
    expect(financialContribution(t, [])).toMatchObject({eligible: false, unresolved: false, consideration: 0n});
  });
  it.each(["origin", "status", "customer", "subscription", "collection", "currency", "product", "price", "interval", "quantity", "proration", "proration-rate", "proration-period", "line-count", "line-price", "line-quantity", "duplicate-line", "line-money", "payment", "failed-zero-payment", "total", "credit", "adjusted"])("refuses contradictory %s", kind => {
    const t = update();
    if (kind === "origin") t.origin = "api";
    if (kind === "status") t.status = "paid";
    if (kind === "customer") t.customer_id = id("ctm", 2);
    if (kind === "subscription") t.subscription_id = null;
    if (kind === "collection") t.collection_mode = "manual";
    if (kind === "currency") t.currency_code = "EUR";
    if (kind === "product") t.items[1]!.price.product_id = id("pro", 2);
    if (kind === "price") t.items[1]!.price.id = id("pri", 2);
    if (kind === "interval") t.items[1]!.price.billing_cycle!.interval = "year";
    if (kind === "quantity") t.items[1]!.quantity = 1;
    if (kind === "proration") t.items[1]!.proration = null;
    if (kind === "proration-rate") t.items[1]!.proration = {rate: "1.5", billing_period: t.billing_period};
    if (kind === "proration-period") t.items[1]!.proration = {rate: "0.5", billing_period: {starts_at: instant, ends_at: instant}};
    if (kind === "line-count") t.details.line_items.pop();
    if (kind === "line-price") t.details.line_items[1]!.price_id = id("pri", 2);
    if (kind === "line-quantity") t.details.line_items[1]!.quantity = 1;
    if (kind === "duplicate-line") t.details.line_items[1]!.id = t.details.line_items[0]!.id;
    if (kind === "line-money") t.details.line_items[1]!.totals.tax = 1n;
    if (kind === "payment") t.payments = [{amount: 1n, status: "captured", captured_at: instant}];
    if (kind === "failed-zero-payment") t.payments = [{amount: 0n, status: "error", captured_at: null}];
    if (kind === "total") t.details.totals.grand_total = 1n;
    if (kind === "credit") t.details.totals.credit_to_balance = 1n;
    if (kind === "adjusted") t.details.adjusted_totals!.tax = 1n;
    expect(zeroValueSubscriptionUpdate(t, offer)).toBe(false);
  });
});

describe("billing financial facts — synthetic documented adjustment shapes", () => {
  it("requires completed payment with the full payable total captured and no debt", () => {
    const transaction = payment();
    expect(paymentCaptured(transaction)).toEqual({ captured: 1200n, eligible: true });
    transaction.payments[0]!.amount = 1000n;
    expect(paymentCaptured(transaction).eligible).toBe(false);
    transaction.payments[0]!.amount = 1200n;
    transaction.status = "paid";
    expect(paymentCaptured(transaction).eligible).toBe(false);
    transaction.status = "completed";
    transaction.details.totals.balance = 1n;
    expect(paymentCaptured(transaction).eligible).toBe(false);
  });
  it("counts captured installments but excludes authorized or unconfirmed captures", () => {
    const transaction = payment();
    transaction.payments = [{ status: "captured", amount: 500n, captured_at: instant }, { status: "captured", amount: 700n, captured_at: instant }, { status: "authorized", amount: 1200n, captured_at: instant }, { status: "captured", amount: 1200n, captured_at: null }];
    expect(paymentCaptured(transaction)).toEqual({ captured: 1200n, eligible: true });
  });
  it("keeps integer minor units exact beyond Number's safe range", () => {
    const transaction = payment();
    const amount = 9_007_199_254_740_993n;
    transaction.details.totals.total = amount; transaction.details.totals.grand_total = amount;
    transaction.details.line_items[0]!.totals = { subtotal: amount, discount: 0n, tax: 0n, total: amount };
    transaction.details.adjusted_totals = { subtotal: amount, tax: 0n, total: amount, currency_code: "USD" };
    transaction.payments[0]!.amount = amount;
    expect(paymentCaptured(transaction)).toEqual({ captured: amount, eligible: true });
    expect(financialContribution(transaction, [])).toMatchObject({ consideration: amount, eligible: true });
  });
  it.each(["customer", "price", "product", "quantity", "trial", "collection", "currency", "proration"])("refuses unexpected final %s", field => {
    const transaction = payment();
    if (field === "customer") transaction.customer_id = id("ctm", 2);
    if (field === "price") transaction.items[0]!.price.id = id("pri", 2);
    if (field === "product") transaction.items[0]!.price.product_id = id("pro", 2);
    if (field === "quantity") transaction.items[0]!.quantity = 2;
    if (field === "trial") transaction.items[0]!.price.trial_period = { interval: "day", frequency: 7, requires_payment_method: false };
    if (field === "collection") transaction.collection_mode = "manual";
    if (field === "currency") transaction.details.totals.currency_code = "EUR";
    if (field === "proration") transaction.items[0]!.proration = {};
    expect(offerMatches(transaction, offer)).toBe(false);
  });
  it.each([200n, 1000n])("accepts a provider coupon of %s minor units with consistent final totals", discount => {
    const transaction = payment();
    transaction.discount_id = id("dsc");
    const subtotal = 1000n - discount;
    const tax = subtotal / 5n;
    Object.assign(transaction.details.line_items[0]!.totals, {discount, tax, total: subtotal + tax});
    Object.assign(transaction.details.totals, {discount, total: subtotal + tax, grand_total: subtotal + tax});
    Object.assign(transaction.details.adjusted_totals!, {subtotal, tax, total: subtotal + tax});
    transaction.payments = subtotal === 0n ? [] : [{status: "captured", amount: subtotal + tax, captured_at: instant}];
    expect(offerMatches(transaction, offer)).toBe(true);
    expect(paymentCaptured(transaction).eligible).toBe(true);
    expect(financialContribution(transaction, [])).toMatchObject({eligible: true, consideration: subtotal});
    transaction.status = "ready";
    expect(paymentCaptured(transaction).eligible).toBe(false);
    transaction.status = "completed";
    transaction.discount_id = null;
    expect(offerMatches(transaction, offer)).toBe(false);
    if (subtotal === 0n) {
      expect(paymentCaptured(transaction).eligible).toBe(false);
      expect(financialContribution(transaction, []).eligible).toBe(false);
    }
  });
  it("refuses contradictory aggregate discounts and discounts exceeding the recurring subtotal", () => {
    const transaction = payment();
    transaction.discount_id = id("dsc");
    transaction.details.totals.discount = 100n;
    expect(offerMatches(transaction, offer)).toBe(false);
    transaction.details.line_items[0]!.totals.discount = 1001n;
    transaction.details.totals.discount = 1001n;
    expect(offerMatches(transaction, offer)).toBe(false);
  });
  it("does not use editable metadata as authority for an already bound payment", () => {
    const transaction = payment(); transaction.custom_data = { moat8_operation: "edited" };
    expect(offerMatches(transaction, offer)).toBe(true);
  });
  it("refuses a final recurring price in an inconsistent currency", () => {
    const transaction = payment(); transaction.items[0]!.price.unit_price.currency_code = "EUR";
    expect(offerMatches(transaction, offer)).toBe(false);
  });
  it("preserves a partial refund and ends contribution when partial refunds cumulatively exhaust consideration", () => {
    const first = adjustment("refund", 400n);
    expect(normalized([first], 600n)).toMatchObject({ eligible: true, unresolved: false, consideration: 1000n });
    expect(normalized([first, adjustment("refund", 600n, 2)], 0n)).toMatchObject({ eligible: false, unresolved: false });
  });
  it.each(["pending_approval", "rejected", "reversed"])("ignores a %s original refund", status => {
    expect(normalized([adjustment("refund", 1000n, 1, status)], 1000n)).toMatchObject({ eligible: true, unresolved: false });
  });
  it("deduplicates identities and gives complete sets an order-independent digest", () => {
    const a = adjustment("refund", 100n), b = adjustment("credit", 200n, 2);
    expect(normalized([a, b, a], 700n)).toEqual(normalized([b, a], 700n));
    const conflict = structuredClone(a); conflict.totals.subtotal = 101n;
    expect(normalized([a, conflict], 900n)).toMatchObject({ eligible: false, unresolved: true });
  });
  it.each(["refund", "chargeback", "chargeback_warning"])("leaves tax-only %s corrections without an access effect", action => {
    expect(normalized([adjustment(action, 0n, 1, "approved", 200n)], 1000n, 0n)).toMatchObject({ eligible: true, unresolved: false });
  });
  it.each(["chargeback", "chargeback_warning"])("invalidates any positive non-tax %s amount", action => {
    expect(normalized([adjustment(action, 1n)], 999n)).toMatchObject({ eligible: false, unresolved: false });
  });
  it.each(["credit", "chargeback", "chargeback_warning"])("restores only a uniquely matched %s reversal", action => {
    const original = adjustment(action, 400n), reversal = adjustment(`${action}_reverse`, 400n, 2);
    expect(normalized([original, reversal], 1000n)).toMatchObject({ eligible: true, unresolved: false });
    original.status = "reversed";
    expect(normalized([original, reversal], 1000n)).toMatchObject({ eligible: true, unresolved: false });
  });
  it("does not restore when another full refund or dispute remains", () => {
    const dispute = adjustment("chargeback", 400n), reversal = adjustment("chargeback_reverse", 400n, 2);
    expect(normalized([dispute, reversal, adjustment("refund", 1000n, 3)], 0n).eligible).toBe(false);
    expect(normalized([dispute, reversal, adjustment("chargeback_warning", 1n, 3)], 999n).eligible).toBe(false);
  });
  it("quarantines ambiguous originals and overlapping duplicate reversal effects", () => {
    const original = adjustment("chargeback", 400n), reversal = adjustment("chargeback_reverse", 400n, 3);
    expect(normalized([original, adjustment("chargeback", 400n, 2), reversal], 600n)).toMatchObject({ eligible: false, unresolved: true });
    expect(normalized([original, reversal, adjustment("chargeback_reverse", 400n, 4)], 1000n)).toMatchObject({ eligible: false, unresolved: true });
  });
  it("quarantines foreign transaction, currency and item allocations", () => {
    for (const field of ["transaction", "currency", "item"] as const) {
      const a = adjustment("refund", 1n);
      if (field === "transaction") a.transaction_id = id("txn", 2);
      if (field === "currency") a.currency_code = "EUR";
      if (field === "item") a.items[0]!.item_id = "foreign-item";
      expect(normalized([a], 999n)).toMatchObject({ eligible: false, unresolved: true });
    }
  });
  it("quarantines contradictory authoritative totals currency", () => {
    const transaction = payment(); transaction.details.adjusted_totals!.currency_code = "EUR";
    expect(financialContribution(transaction, [])).toMatchObject({ eligible: false, unresolved: true });
  });
  it("requires authoritative adjusted totals before restoring from a reversal", () => {
    const transaction = payment(); delete transaction.details.adjusted_totals;
    expect(financialContribution(transaction, [adjustment("chargeback", 400n), adjustment("chargeback_reverse", 400n, 2)])).toMatchObject({ eligible: false, unresolved: true });
  });
  it("quarantines aggregate adjustment totals that contradict their item allocations", () => {
    const a = adjustment("refund", 100n); a.totals.tax = 500n; a.totals.total = 600n;
    expect(normalized([a], 900n)).toMatchObject({ eligible: false, unresolved: true });
  });
  it("quarantines unsupported adjustment types instead of guessing their allocation", () => {
    const a = adjustment("refund", 100n); a.type = "unknown"; a.items[0]!.type = "unknown";
    expect(normalized([a], 900n)).toMatchObject({ eligible: false, unresolved: true });
  });
  it("quarantines a recurring line whose total contradicts consideration and tax", () => {
    const transaction = payment(); transaction.details.line_items[0]!.totals.total = 1n;
    expect(financialContribution(transaction, [])).toMatchObject({ eligible: false, unresolved: true });
  });
  it("isolates historical adjustments from independently eligible payment facts", () => {
    expect(normalized([adjustment("chargeback", 1n)], 999n).eligible).toBe(false);
    const next = payment(); next.id = id("txn", 2);
    expect(financialContribution(next, []).eligible).toBe(true);
  });
  it("rejects negative wire minor units without floating point coercion", () => {
    const a = adjustment("refund", 1n);
    expect(paddleAdjustmentSchema.safeParse({ ...a, items: [{ ...a.items[0]!, amount: "-1", totals: { subtotal: "-1", tax: "0", total: "-1" } }], totals: { subtotal: "-1", tax: "0", total: "-1" } }).success).toBe(false);
  });
});

describe("renewal deadline bounds", () => {
  const boundary = new Date("2026-10-11T12:00:00.000Z");
  it("caps uncertainty at boundary plus exactly 72 hours", () => {
    expect(renewalDeadline(boundary, null, null, null).toISOString()).toBe("2026-10-14T12:00:00.000Z");
  });
  it("earlier history shortens the deadline and later retries cannot reset it", () => {
    const first = renewalDeadline(boundary, new Date("2026-10-11T10:00:00.000Z"), null, null);
    expect(first.toISOString()).toBe("2026-10-14T10:00:00.000Z");
    expect(renewalDeadline(boundary, new Date("2026-10-12T12:00:00.000Z"), first, null)).toEqual(first);
    expect(renewalDeadline(boundary, new Date("2026-10-11T09:00:00.000Z"), first, null).toISOString()).toBe("2026-10-14T09:00:00.000Z");
  });
  it("caps grace at effective cancellation or pause", () => {
    const cap = new Date("2026-10-12T00:00:00.000Z");
    expect(renewalDeadline(boundary, null, null, cap)).toEqual(cap);
  });
});

describe("authoritative financial snapshot fingerprints", () => {
  it("fingerprints parsed integer money facts without coercion or serialization failure", () => {
    expect(canonicalHash(payment())).toBe(canonicalHash(structuredClone(payment())));
    const changed = payment(); changed.details.totals.grand_total += 1n;
    expect(canonicalHash(changed)).not.toBe(canonicalHash(payment()));
  });
  it("preserves Date boundaries when fencing stored payment facts", () => {
    expect(canonicalHash({ periodEnd: new Date("2026-10-11T12:00:00.000Z") })).not.toBe(canonicalHash({ periodEnd: new Date("2026-10-12T12:00:00.000Z") }));
  });
});

describe("Paddle free payment-method-required trial facts", () => {
  const trial = {interval: "day" as const, frequency: 14, requires_payment_method: true};
  const zero = () => {
    const t = payment();
    t.items[0]!.price.trial_period = trial;
    Object.assign(t.details.totals, {total: 0n, grand_total: 0n, balance: 0n, discount: 0n});
    t.details.line_items[0]!.totals = {subtotal: 0n, discount: 0n, tax: 0n, total: 0n};
    t.details.adjusted_totals = {subtotal: 0n, tax: 0n, total: 0n, currency_code: "USD"};
    t.payments = [];
    return t;
  };
  it.each(["monthly", "yearly"] as const)("accepts %s trial signup without paid consideration", interval => {
    const t = zero();
    t.items[0]!.price.billing_cycle!.interval = interval === "monthly" ? "month" : "year";
    expect(offerMatches(t, {...offer, interval})).toBe(true);
    expect(freeTrialStart(t)).toBe(true);
    expect(paymentCaptured(t)).toEqual({captured: 0n, eligible: false});
    expect(financialContribution(t, [])).toMatchObject({eligible: false, unresolved: false, consideration: 0n});
    t.origin = "subscription_recurring";
    expect(offerMatches(t, {...offer, interval})).toBe(false);
    expect(freeTrialStart(t)).toBe(false);
  });
  it("accepts the ordinary first captured renewal on the same trial price", () => {
    const t = payment();
    t.items[0]!.price.trial_period = trial;
    expect(offerMatches(t, offer)).toBe(false);
    t.origin = "subscription_recurring";
    expect(offerMatches(t, offer)).toBe(true);
    expect(paymentCaptured(t).eligible && financialContribution(t, []).eligible).toBe(true);
  });
  it.each(["ready", "completed"])("accepts a coupon on %s zero-value trial signup without paid consideration", status => {
    const t = zero();
    t.status = status;
    t.discount_id = id("dsc");
    expect(offerMatches(t, offer)).toBe(true);
    expect(freeTrialStart(t)).toBe(true);
    expect(paymentCaptured(t).eligible).toBe(false);
    expect(financialContribution(t, []).eligible).toBe(false);
    t.details.totals.discount = 1n;
    t.details.line_items[0]!.totals.discount = 1n;
    expect(offerMatches(t, offer)).toBe(false);
    expect(freeTrialStart(t)).toBe(false);
  });
  it.each([
    {...trial, requires_payment_method: false},
    {...trial, unit_price: {amount: 1n, currency_code: "USD"}},
    {...trial, unit_price: {amount: 0n, currency_code: "USD"}},
    {...trial, unit_price_overrides: [{country_codes: ["US"], unit_price: {amount: 1n, currency_code: "USD"}}]},
  ])("rejects unsupported cardless or paid trial modes: %#", mode => {
    const t = zero(); t.items[0]!.price.trial_period = mode;
    expect(offerMatches(t, offer)).toBe(false);
    expect(freeTrialStart(t)).toBe(false);
  });
  it("validates provider trial definitions and preserves default payment-method requirement", () => {
    const wire = JSON.parse(JSON.stringify(payment().items[0]!.price, (_, value) => typeof value === "bigint" ? value.toString() : value));
    expect(paddlePriceSchema.parse({...wire, trial_period: {interval: "day", frequency: 14}}).trial_period).toEqual(trial);
    for (const invalid of [{}, {interval: "hour", frequency: 1}, {interval: "day", frequency: 0}, {interval: "day", frequency: 1.5}, {interval: "day", frequency: 1000}, {...trial, requires_payment_method: null}, {...trial, unit_price: {}}, {...trial, unit_price_overrides: {}}])
      expect(paddlePriceSchema.safeParse({...wire, trial_period: invalid}).success).toBe(false);
  });
  it("requires typed, ordered trial dates matching the confirmed lifecycle period", () => {
    const t = zero();
    const wire = JSON.parse(JSON.stringify({id: id("sub"), customer_id: offer.customerId, status: "trialing", collection_mode: "automatic", discount: null,
      current_billing_period: t.billing_period, scheduled_change: null, created_at: instant, updated_at: instant,
      items: [{price: t.items[0]!.price, quantity: 1, trial_dates: t.billing_period}]}, (_, value) => typeof value === "bigint" ? value.toString() : value));
    const s = paddleSubscriptionSchema.parse(wire);
    expect(subscriptionMatches(s, offer)).toBe(true);
    expect(confirmedTrialPeriod(s, offer)).toEqual(t.billing_period);
    for (const dates of [{}, {starts_at: "bad", ends_at: instant}, {starts_at: instant, ends_at: instant}, {starts_at: "2026-11-11T12:00:00.000Z", ends_at: instant}])
      expect(paddleSubscriptionSchema.safeParse({...wire, items: [{...wire.items[0], trial_dates: dates}]}).success).toBe(false);
    s.items[0]!.trial_dates = null;
    expect(confirmedTrialPeriod(s, offer)).toBeNull();
    s.items[0]!.trial_dates = {...t.billing_period!, ends_at: "2026-11-12T12:00:00.000Z"};
    expect(confirmedTrialPeriod(s, offer)).toBeNull();
  });
});
