import { billingSummaryResponseSchema } from "@moat8/contract";
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import { PaddleClient } from "../../src/modules/billing/paddle.js";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { BillingService } from "../../src/modules/billing/billing.service.js";
import { BillingReconciliation } from "../../src/modules/billing/billing.reconciliation.js";
import { createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakePaddle, type FakePaddle } from "../support/fake-paddle.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, getAsBrowser, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, type BrowserCredentials } from "../support/sign-in.js";

const day = 86400_000;
const iso = (time: number) => new Date(time).toISOString();
// Provider traffic is loopback only. Signup is zero-value; first collection is a separate recurring transaction.
describeIntegration("confirmed free Paddle trials", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, google: FakeGoogle, paddle: FakePaddle, browser: BrowserCredentials, accountId: string;
  let initialId: string, subscriptionId: string, start: number, end: number;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    paddle = await startFakePaddle();
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    Object.assign(api.app.get(ConfigService).config.billing, {environment: "sandbox", purchasesEnabled: true,
      apiKey: "local-fixture", clientToken: "test_local", webhookSecret: "trial-fixture-secret", productId: paddle.productId, monthlyPriceId: paddle.monthlyPriceId,
      yearlyPriceId: paddle.yearlyPriceId, paymentPageUrl: "https://sandbox.example.test/app/billing/pay"});
    api.app.get(PaddleClient).useFixture(new FetchHttpTransport({allowedHosts: [new URL(paddle.url).host], allowedOrigin: paddle.url,
      authorize: r => r, defaultTimeoutMs: 1000, maxResponseBytes: 2 * 1024 * 1024}), paddle.url);
    for (const [id, interval] of [[paddle.monthlyPriceId, "month"], [paddle.yearlyPriceId, "year"]]) {
      paddle.prices.set(id!, {id, product_id: paddle.productId, status: "active", billing_cycle: {interval, frequency: 1},
        trial_period: {interval: "day", frequency: 14}, unit_price: {amount: interval === "month" ? "1000" : "10000", currency_code: "USD"},
        quantity: {minimum: 1, maximum: 1}});
    }
  });
  beforeEach(async () => {
    paddle.transactions.clear(); paddle.subscriptions.clear(); paddle.history.clear(); paddle.adjustments.clear(); paddle.customers.clear(); paddle.requests.length = 0;
    api.resetRegistrationLimit();
    const uid = randomUUID();
    const person = await createTestAccount({api, google, schema, identity: {sub: uid, email: `${uid}@example.test`}});
    browser = person.browser; accountId = person.accountId;
    await schema.query("update sessions set expires_at = now() + interval '800 days'");
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {await api?.close(); await google?.close(); await paddle?.close();});
  const reconcile = () => api.app.get(BillingReconciliation).reconcile(accountId);
  const summary = async () => billingSummaryResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/billing", browser)).json());
  const checkout = (interval = "monthly") => postAsBrowser(api, "/api/dashboard/billing/checkout", browser, {interval});
  const at = (time: number) => {vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(time);};
  const begin = async (interval = "monthly", apply = true) => {
    const response = await checkout(interval);
    expect(response.status).toBe(200);
    const ready = await response.json() as {state: string; transaction_id: string};
    expect(ready.state).toBe("ready"); initialId = ready.transaction_id;
    expect((await (await checkout(interval)).json() as {transaction_id: string}).transaction_id).toBe(initialId);
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
    await reconcile(); expect((await summary()).plan.plan).toBe("free");
    start = Date.now() - 1000; end = start + 14 * day;
    subscriptionId = paddle.complete(initialId, {starts_at: iso(start), ends_at: iso(end)});
    if (apply) await reconcile();
  };
  const event = (eventId: string, type: string, occurredAt: number, signature = true) => {
    const payload = JSON.stringify({event_id: eventId, event_type: type, occurred_at: iso(occurredAt),
      data: {id: subscriptionId, customer_id: paddle.subscriptions.get(subscriptionId)!.customer_id, status: "trialing"}});
    const timestamp = String(Math.floor(Date.now() / 1000));
    return fetch(`${api.baseUrl}/api/billing/paddle/webhook`, {method: "POST", headers: {"Content-Type": "application/json",
      "Paddle-Signature": `ts=${timestamp};h1=${createHmac("sha256", signature ? "trial-fixture-secret" : "wrong-secret").update(timestamp + ":" + payload).digest("hex")}`}, body: payload});
  };
  const firstCollection = (status: "completed" | "past_due", yearly = false) => {
    const t = structuredClone(paddle.transactions.get(initialId)!);
    const amount = yearly ? "10000" : "1000";
    Object.assign(t, {id: `txn_${randomUUID().replaceAll("-", "").slice(0, 26)}`, origin: "subscription_recurring", status,
      custom_data: null, created_at: iso(end), updated_at: iso(end), billing_period: {starts_at: iso(end), ends_at: iso(end + (yearly ? 365 : 30) * day)},
      payments: status === "completed" ? [{status: "captured", amount, captured_at: iso(end)}] : [{status: "error", amount, captured_at: null}]});
    Object.assign(t.details.totals, {total: amount, grand_total: amount, balance: status === "completed" ? "0" : amount});
    Object.assign(t.details.adjusted_totals, {subtotal: amount, total: amount});
    Object.assign(t.details.line_items[0].totals, {subtotal: amount, total: amount});
    paddle.transactions.set(t.id, t);
    Object.assign(paddle.subscriptions.get(subscriptionId)!, {status: status === "completed" ? "active" : "past_due", updated_at: iso(end), current_billing_period: t.billing_period});
    return t;
  };
  it.each(["monthly", "yearly"])("starts %s Pro only within the confirmed trial and expires without scheduler", async interval => {
    await begin(interval); const first = await summary();
    expect(first.plan).toMatchObject({plan: "pro", effective_until: iso(end)});
    expect(first.checkout.state).toBe("none"); expect(first.purchase_checking).toBe(false); expect(first.transactions).toEqual([]);
    expect(first.subscriptions[0]).toMatchObject({status: "trialing", trial_end: iso(end), eligible_period_end: null, grace_deadline: null, unresolved: false});
    expect((await schema.query("select outcome,purchase_amount,payable_amount,collected_amount from billing_transactions")).rows).toEqual([
      {outcome: "trial", purchase_amount: "0", payable_amount: "0", collected_amount: "0"},
    ]);
    expect((await schema.query("select eligible from billing_paddle_transactions")).rows).toEqual([{eligible: false}]);
    await reconcile(); expect((await summary()).subscriptions).toEqual(first.subscriptions);
    at(start - 1); expect((await summary()).plan.plan).toBe("free");
    at(start); expect((await summary()).plan.plan).toBe("pro");
    at(end); expect((await summary()).plan.plan).toBe("free");
    await reconcile(); expect((await summary()).plan.plan).toBe("free");
    expect((await checkout(interval)).status).toBe(409);
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it.each(["monthly", "yearly"])("converts %s only after captured first payment, retaining the same subscription", async interval => {
    await begin(interval); const commonId = (await summary()).subscriptions[0]!.id;
    firstCollection("completed", interval === "yearly"); at(end); await reconcile(); await reconcile();
    const result = await summary();
    expect(result.plan.plan).toBe("pro");
    expect(result.subscriptions).toHaveLength(1);
    expect(result.subscriptions[0]).toMatchObject({id: commonId, status: "active", trial_end: null, eligible_period_end: iso(end + (interval === "yearly" ? 365 : 30) * day), unresolved: false});
    expect(result.transactions).toHaveLength(1); expect(result.transactions[0]!.outcome).toBe("paid");
    expect((await checkout(interval)).status).toBe(409);
  });
  it.each(["monthly", "yearly"])("grants %s Pro when the trial is activated early by a subscription update", async interval => {
    await begin(interval);
    const commonId = (await summary()).subscriptions[0]!.id;
    end = start + 60_000;
    const payment = firstCollection("completed", interval === "yearly");
    payment.origin = "subscription_update";
    at(end);
    await reconcile();
    const result = await summary();
    expect(result.transactions[0]).toMatchObject({outcome: "paid"});
    expect(result.plan).toMatchObject({plan: "pro", effective_until: payment.billing_period.ends_at});
    expect(result.subscriptions).toHaveLength(1);
    expect(result.subscriptions[0]).toMatchObject({id: commonId, status: "active", trial_end: null,
      eligible_period_end: payment.billing_period.ends_at, unresolved: false});
    await reconcile();
    expect((await summary()).subscriptions).toEqual(result.subscriptions);
    expect((await checkout(interval)).status).toBe(409);
  });
  it.each(["paid", "past_due", "foreign-price", "proration", "unowned", "payment-method", "one-time"])("does not grant paid Pro for an early activation with %s", async kind => {
    await begin();
    end = start + 60_000;
    const payment = firstCollection("completed");
    payment.origin = "subscription_update";
    if (kind === "paid" || kind === "past_due") {
      payment.status = kind;
      payment.payments = [];
      payment.details.totals.balance = "1000";
    }
    if (kind === "foreign-price") payment.items[0].price.id = `pri_${"x".repeat(26)}`;
    if (kind === "proration") payment.items[0].proration = {rate: "0.5"};
    if (kind === "unowned") await schema.query("update billing_checkouts set transaction_id = null");
    if (kind === "payment-method") payment.origin = "subscription_payment_method_change";
    if (kind === "one-time") payment.origin = "subscription_charge";
    at(end);
    await reconcile();
    const result = await summary();
    expect(result.plan.plan).toBe("free");
    expect(result.subscriptions[0]).toMatchObject({trial_end: null, eligible_period_end: null, grace_deadline: null});
  });
  it.each(["valid", "foreign-price", "credit", "adjustment"])("settles only a verified zero-value date-change update: %s", async kind => {
    await begin("yearly");
    end = start + 60_000;
    const update = firstCollection("completed", true);
    update.origin = "subscription_update";
    update.payments = [];
    Object.assign(update.details.totals, {total: "0", grand_total: "0", balance: "0", credit_to_balance: kind === "credit" ? "1" : "0"});
    Object.assign(update.details.adjusted_totals, {subtotal: "0", total: "0"});
    const item = update.items[0];
    const line = update.details.line_items[0];
    update.items = [0, 1].map(() => ({...structuredClone(item), quantity: -1,
      proration: {rate: "0.99992", billing_period: update.billing_period}}));
    update.details.line_items = [0, 1].map(index => ({...structuredClone(line), id: `prorated-${index}`, quantity: -1,
      totals: {subtotal: "0", discount: "0", tax: "0", total: "0"}}));
    if (kind === "foreign-price") update.items[1].price.id = `pri_${"x".repeat(26)}`;
    if (kind === "adjustment") paddle.adjustments.set(update.id, [{id: `adj_${"a".repeat(26)}`, transaction_id: update.id,
      customer_id: update.customer_id, subscription_id: subscriptionId, action: "credit", status: "approved", type: "full", currency_code: "USD", updated_at: update.updated_at,
      items: [{item_id: "prorated-0", type: "full", amount: "0", totals: {subtotal: "0", tax: "0", total: "0"}}], totals: {subtotal: "0", tax: "0", total: "0"}}]);
    at(end); await reconcile();
    const beforePayment = await summary();
    expect(beforePayment.plan.plan).toBe("free");
    expect(beforePayment.subscriptions[0]).toMatchObject({eligible_period_end: null, grace_deadline: null, unresolved: kind !== "valid"});
    if (kind === "valid") expect(beforePayment.transactions[0]).toMatchObject({outcome: "paid", collected_amount: "0", invoice_available: false});
    else expect(beforePayment.transactions).toEqual([]);
    expect((await schema.query("select p.eligible,p.unresolved,t.outcome from billing_paddle_transactions p join billing_transactions t on t.id=p.common_transaction_id where p.id=$1", [update.id])).rows)
      .toEqual([{eligible: false, unresolved: kind !== "valid", outcome: kind === "valid" ? "paid" : "checking"}]);
    const renewal = firstCollection("completed", true);
    await reconcile(); await reconcile();
    const afterPayment = await summary();
    expect(afterPayment.plan).toMatchObject({plan: "pro", effective_until: renewal.billing_period.ends_at});
    expect(afterPayment.subscriptions[0]).toMatchObject({eligible_period_end: renewal.billing_period.ends_at, unresolved: kind !== "valid"});
  });
  it.each([
    ["monthly", "200"], ["monthly", "1000"], ["yearly", "2000"], ["yearly", "10000"],
  ])("reopens %s trial checkout with a coupon and converts with %s minor units off", async (interval, discount) => {
    const ready = await (await checkout(interval)).json() as {transaction_id: string};
    initialId = ready.transaction_id;
    const initial = paddle.transactions.get(initialId)!;
    const discountId = `dsc_${"d".repeat(26)}`;
    initial.discount_id = discountId;
    initial.billing_period = null;
    const reopened = await checkout(interval);
    expect(reopened.status).toBe(200);
    expect(await reopened.json()).toMatchObject({state: "ready", transaction_id: initialId});
    await reconcile();
    expect((await summary()).plan.plan).toBe("free");
    expect((await summary()).checkout.state).toBe("ready");
    start = Date.now() - 1000; end = start + 14 * day;
    subscriptionId = paddle.complete(initialId, {starts_at: iso(start), ends_at: iso(end)});
    initial.billing_period = null;
    paddle.subscriptions.get(subscriptionId)!.discount = {id: discountId, starts_at: iso(end), ends_at: null};
    await reconcile();
    const trial = await summary();
    expect(trial.plan).toMatchObject({plan: "pro", effective_until: iso(end)});
    expect(trial.checkout.state).toBe("none");
    expect(trial.transactions).toEqual([]);
    expect((await schema.query("select outcome,collected_amount from billing_transactions")).rows).toEqual([{outcome: "trial", collected_amount: "0"}]);
    const renewal = firstCollection("completed", interval === "yearly");
    const amount = (BigInt(interval === "yearly" ? 10000 : 1000) - BigInt(discount)).toString();
    Object.assign(renewal.details.line_items[0].totals, {discount, total: amount});
    Object.assign(renewal.details.totals, {discount, total: amount, grand_total: amount});
    Object.assign(renewal.details.adjusted_totals, {subtotal: amount, total: amount});
    renewal.payments = amount === "0" ? [] : [{status: "captured", amount, captured_at: iso(end)}];
    at(end); await reconcile();
    const paid = await summary();
    expect(paid.plan).toMatchObject({plan: "pro", effective_until: renewal.billing_period.ends_at});
    expect(paid.subscriptions[0]).toMatchObject({id: trial.subscriptions[0]!.id, status: "active", trial_end: null, unresolved: false});
    expect(paid.transactions).toHaveLength(1);
    expect(paid.transactions[0]).toMatchObject({outcome: "paid", purchase_amount: amount, payable_amount: amount, collected_amount: amount});
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it.each(["created", "cancel_unknown", "foreign-price", "deleting"])("rechecks a coupon-blocked trial checkout with %s", async kind => {
    const ready = await (await checkout()).json() as {transaction_id: string};
    const initial = paddle.transactions.get(ready.transaction_id)!;
    initial.discount_id = `dsc_${"d".repeat(26)}`;
    await schema.query("update billing_checkouts set state='unresolved'");
    await schema.query("update billing_operations set phase=$1 where action='checkout'", [kind === "cancel_unknown" ? kind : "created"]);
    if (kind === "foreign-price") initial.items[0].price.id = `pri_${"x".repeat(26)}`;
    if (kind === "deleting") await schema.query("update billing_accounts set deleting=true");
    await reconcile();
    const result = await summary();
    expect(result.checkout.state).toBe(kind === "created" ? "ready" : "unresolved");
    expect(result.plan.plan).toBe("free");
    expect(paddle.requests.filter(r => r.method !== "GET" && r.path.startsWith("/transactions"))).toHaveLength(1);
  });
  it("preserves existing paid subscriptions when trial is enabled on the same catalog price", async () => {
    const price = paddle.prices.get(paddle.monthlyPriceId)!;
    const trial = price.trial_period; price.trial_period = null;
    try {
      const response = await checkout(); expect(response.status).toBe(200);
      const transactionId = (await response.json() as {transaction_id: string}).transaction_id;
      paddle.complete(transactionId); await reconcile();
      const paid = await summary(); expect(paid.plan.plan).toBe("pro");
      price.trial_period = trial;
      await api.app.get(BillingService).validateCatalog(); await reconcile();
      expect((await summary()).subscriptions).toEqual(paid.subscriptions);
      expect((await summary()).transactions[0]!.outcome).toBe("paid");
    } finally {price.trial_period = trial;}
  });
  it("allows the existing verified past-due-to-manual transition after a failed first collection", async () => {
    await begin(); firstCollection("past_due"); at(end); await reconcile();
    const subscription = (await summary()).subscriptions[0]!;
    const command = {action: "past-due-to-manual", accountId, subscriptionId: subscription.id, operationId: randomUUID(),
      actor: "local-operator", reason: "Trial first collection failed", until: iso(end + 30 * day)};
    const result = await api.app.get(BillingOperatorService).execute(command);
    expect(result.exitCode).toBe(0);
    const recovered = await summary(); expect(recovered.plan.plan).toBe("pro");
    expect(recovered.subscriptions.find(s => s.source === "paddle")).toMatchObject({status: "canceled", trial_end: null});
    expect((await schema.query("select outcome from billing_transactions where outcome='trial'")).rows).toHaveLength(1);
    expect((await api.app.get(BillingOperatorService).execute(command))).toEqual(result);
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toHaveLength(1);
  });
  it("handles a first read after both trial signup and conversion", async () => {
    await begin("monthly", false); firstCollection("completed");
    paddle.history.set(subscriptionId, []);
    at(end); await reconcile();
    expect((await summary()).plan.plan).toBe("pro");
    expect((await summary()).subscriptions[0]).toMatchObject({unresolved: false});
  });
  it("failed first collection supplies no paid access/grace, and recovery uses its original cycle", async () => {
    await begin(); const debt = firstCollection("past_due"); at(end); await reconcile(); await reconcile();
    const failed = await summary(); expect(failed.plan.plan).toBe("free");
    expect(failed.subscriptions[0]).toMatchObject({status: "past_due", trial_end: null, eligible_period_end: null, grace_deadline: null, unresolved: false});
    expect(failed.transactions[0]!.outcome).toBe("failed"); expect((await checkout()).status).toBe(409);
    at(end + day);
    Object.assign(debt, {status: "completed", updated_at: iso(end + day), payments: [{status: "captured", amount: "1000", captured_at: iso(end + day)}]});
    debt.details.totals.balance = "0";
    Object.assign(paddle.subscriptions.get(subscriptionId)!, {status: "active", updated_at: iso(end + day)});
    await reconcile(); expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: iso(end + 30 * day)});
  });
  it.each(["canceled", "paused"])("effective %s stops trial access", async status => {
    await begin(); Object.assign(paddle.subscriptions.get(subscriptionId)!, {status, current_billing_period: null});
    await reconcile(); const result = await summary();
    expect(result.plan.plan).toBe("free"); expect(result.subscriptions[0]).toMatchObject({trial_end: null, grace_deadline: null});
    if (status === "canceled") {
      Object.assign(paddle.subscriptions.get(subscriptionId)!, {status: "trialing", current_billing_period: {starts_at: iso(start), ends_at: iso(end)}});
      await reconcile(); expect((await summary()).plan.plan).toBe("free");
    } else expect((await checkout()).status).toBe(409);
  });
  it.each(["cancel", "pause"])("caps trial at scheduled %s locally", async action => {
    await begin(); const boundary = start + day;
    paddle.subscriptions.get(subscriptionId)!.scheduled_change = {action, effective_at: iso(boundary)};
    await reconcile(); expect((await summary()).plan.effective_until).toBe(iso(boundary));
    at(boundary); expect((await summary()).plan.plan).toBe("free");
  });
  it("retains a newer conversion when authoritative readback temporarily goes backwards", async () => {
    await begin(); const old = structuredClone(paddle.subscriptions.get(subscriptionId)!);
    firstCollection("completed"); at(end); await reconcile();
    const converted = await summary(); paddle.subscriptions.set(subscriptionId, old);
    await reconcile(); expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: converted.plan.effective_until});
    expect((await summary()).subscriptions).toEqual(converted.subscriptions);
  });
  it.each(["missing", "mismatch", "reversed", "transaction-mismatch"])("rejects %s trial boundaries", async kind => {
    await begin("monthly", false); const s = paddle.subscriptions.get(subscriptionId)!;
    if (kind === "missing") s.items[0].trial_dates = null;
    if (kind === "mismatch") s.items[0].trial_dates = {starts_at: iso(start), ends_at: iso(end + day)};
    if (kind === "transaction-mismatch") paddle.transactions.get(initialId)!.billing_period = {starts_at: iso(start), ends_at: iso(end + day)};
    if (kind === "reversed") s.items[0].trial_dates = {starts_at: iso(end), ends_at: iso(start)};
    if (kind === "reversed") await expect(reconcile()).rejects.toThrow(); else await reconcile();
    expect((await summary()).plan.plan).toBe("free");
  });
  it("accepts completed zero signup with nullable transaction billing_period using confirmed subscription trial dates", async () => {
    await begin("monthly", false); paddle.transactions.get(initialId)!.billing_period = null;
    await reconcile(); expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: iso(end)});
  });
  it.each(["cardless", "paid", "override"])("rejects %s catalog trials before creating a transaction", async kind => {
    const price = paddle.prices.get(paddle.monthlyPriceId)!;
    const original = price.trial_period;
    price.trial_period = {...original, ...(kind === "cardless" ? {requires_payment_method: false} : kind === "paid"
      ? {unit_price: {amount: "1", currency_code: "USD"}} : {unit_price_overrides: [{country_codes: ["US"], unit_price: {amount: "1", currency_code: "USD"}}]})};
    try {
      await expect(api.app.get(BillingService).validateCatalog()).rejects.toThrow();
      expect((await checkout()).status).toBe(409); expect(paddle.transactions.size).toBe(0);
    } finally {price.trial_period = original;}
  });
  it("never treats a positive trial signup as confirmed access", async () => {
    await begin("monthly", false);
    const initial = paddle.transactions.get(initialId)!;
    initial.details.totals.grand_total = "1"; initial.payments = [{status: "captured", amount: "1", captured_at: iso(start)}];
    await reconcile(); expect((await summary()).plan.plan).toBe("free");
    expect((await summary()).subscriptions[0]).toMatchObject({unresolved: true});
  });
  it("never grants access for an unowned trial subscription", async () => {
    await begin("monthly", false);
    await schema.query("update billing_checkouts set transaction_id = null");
    await reconcile(); expect((await summary()).plan.plan).toBe("free");
    expect((await summary()).subscriptions[0]).toMatchObject({unresolved: true});
  });
  it.each(["draft", "paid"])("requires completed checkout, not %s, before granting trial Pro", async status => {
    await begin("monthly", false); paddle.transactions.get(initialId)!.status = status;
    await reconcile(); expect((await summary()).plan.plan).toBe("free");
  });
  it("handles signed duplicate and out-of-order trial events through authoritative reads", async () => {
    await begin("monthly", false);
    const created = `evt_${"a".repeat(26)}`, trialing = `evt_${"b".repeat(26)}`;
    expect((await event(trialing, "subscription.trialing", start, false)).status).toBe(401);
    expect((await summary()).plan.plan).toBe("free");
    expect((await event(trialing, "subscription.trialing", start)).status).toBe(200);
    expect((await event(trialing, "subscription.trialing", start)).status).toBe(200);
    expect((await event(created, "subscription.created", start - 1)).status).toBe(200);
    expect((await summary()).plan.plan).toBe("free");
    await reconcile(); expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: iso(end)});
    expect((await schema.query("select event_id from billing_inbox")).rows).toHaveLength(2);
    firstCollection("completed"); at(end); await reconcile();
    const converted = await summary();
    expect((await event(`evt_${"c".repeat(26)}`, "subscription.trialing", start)).status).toBe(200);
    await reconcile(); expect((await summary()).subscriptions).toEqual(converted.subscriptions);
    expect((await summary()).transactions).toHaveLength(1);
  });
});
