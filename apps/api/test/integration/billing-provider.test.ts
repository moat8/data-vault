import { sessionVaultOf } from "../support/sign-in.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { MIGRATIONS_FOLDER } from "../../src/platform/db/migrate.js";
import { type MockInstance, beforeAll, beforeEach, afterAll, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import * as addressPolicy from "../../src/modules/ingestion/address-policy.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { MetricsService } from "../../src/platform/metrics/metrics.service.js";
import {
  PaddleClient,
  PaddleUnavailable,
} from "../../src/modules/billing/paddle.js";
import { BillingReconciliation } from "../../src/modules/billing/billing.reconciliation.js";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { BillingService } from "../../src/modules/billing/billing.service.js";
import { accountSubscriptions, billingPaddleTransactions, billingSubscriptions, billingTransactions } from "../../src/modules/billing/billing.table.js";
import { accounts } from "../../src/modules/identity/accounts.table.js";
import { LoopsService } from "../../src/modules/identity/loops.service.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakePaddle, type FakePaddle } from "../support/fake-paddle.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import {
  bootApi,
  getAsBrowser,
  postAsBrowser,
  signInThroughGoogle,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  type BrowserCredentials,
} from "../support/sign-in.js";

// All provider traffic goes to the selected loopback fake, never Sandbox/live.
describeIntegration("durable billing through local provider HTTP", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let google: FakeGoogle;
  let paddle: FakePaddle;
  let browser: BrowserCredentials;
  let accountId: string;
  let loopsDeleted: MockInstance<LoopsService["deleted"]>;
  const secret = "local-platform-only-webhook-secret";
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    paddle = await startFakePaddle();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    loopsDeleted = vi.spyOn(api.app.get(LoopsService), "deleted").mockResolvedValue(undefined);
    Object.assign(api.app.get(ConfigService).config.billing, {
      environment: "sandbox",
      purchasesEnabled: true,
      apiKey: "local-fixture-key",
      clientToken: "test_local",
      webhookSecret: secret,
      productId: paddle.productId,
      monthlyPriceId: paddle.monthlyPriceId,
      yearlyPriceId: paddle.yearlyPriceId,
      paymentPageUrl: "https://sandbox.example.test/app/billing/pay",
    });
    api.app.get(PaddleClient).useFixture(
      new FetchHttpTransport({
        allowedHosts: [new URL(paddle.url).host],
        allowedOrigin: paddle.url,
        authorize: (r) => r,
        defaultTimeoutMs: 1000,
        maxResponseBytes: 2 * 1024 * 1024,
      }),
      paddle.url,
    );
  });
  beforeEach(async () => {
    api.resetRegistrationLimit();
    loopsDeleted.mockClear();
    api.app.get(PaddleClient).useFixture(transport(), paddle.url);
    paddle.requests.length = 0;
    paddle.faults.length = 0;
    paddle.pageSize = 200;
    paddle.prices.clear();
    paddle.ipLocations.clear();
    paddle.locations.clear();
    paddle.locations.set("US", {currency: "USD", monthly: "1000", yearly: "10000"});
    paddle.locations.set("DE", {currency: "EUR", monthly: "850", yearly: "8500"});
    paddle.locations.set("JP", {currency: "JPY", monthly: "1500", yearly: "15000"});
    const uid = randomUUID();
    const signed = await signInThroughGoogle({
      api,
      google,
      identity: { sub: uid, email: `${uid}@example.com` },
    });
    browser = { session: signed.sessionCookie!, csrf: signed.csrfCookie, vault: await sessionVaultOf(api, signed.sessionCookie!) };
    accountId = (await schema.query<{ id: string }>("select id from accounts"))
      .rows[0]!.id;
  });
  afterAll(async () => {
    await api?.close();
    await google?.close();
    await paddle?.close();
  });
  const transport = () =>
    new FetchHttpTransport({
      allowedHosts: [new URL(paddle.url).host],
      allowedOrigin: paddle.url,
      authorize: (r) => r,
      defaultTimeoutMs: 1000,
      maxResponseBytes: 2 * 1024 * 1024,
    });

  it.each(["200", "1000"])("grants Pro for a Paddle coupon of %s minor units, including recurring discounted periods", async discount => {
    const first = await checkout();
    const transaction = paddle.transactions.get(first.body.transaction_id)!;
    const discountId = `dsc_${"d".repeat(26)}`;
    const amount = (1000n - BigInt(discount)).toString();
    transaction.discount_id = discountId;
    Object.assign(transaction.details.line_items[0].totals, {discount, total: amount});
    Object.assign(transaction.details.totals, {discount, total: amount, grand_total: amount, balance: amount});
    Object.assign(transaction.details.adjusted_totals, {subtotal: amount, total: amount});
    expect((await checkout()).body.transaction_id).toBe(transaction.id);
    expect((await summary()).plan.plan).toBe("free");
    const subscriptionId = paddle.complete(transaction.id);
    if (amount === "0") transaction.payments = [];
    paddle.subscriptions.get(subscriptionId)!.discount = {id: discountId, starts_at: transaction.billing_period.starts_at, ends_at: null};
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect((await summary()).transactions[0]).toMatchObject({outcome: "paid", purchase_amount: amount, payable_amount: amount, collected_amount: amount});

    const renewal = structuredClone(transaction);
    renewal.id = `txn_${"r".repeat(26)}`;
    renewal.origin = "subscription_recurring";
    renewal.custom_data = null;
    const boundary = Date.parse(transaction.billing_period.ends_at);
    renewal.billing_period = {starts_at: new Date(boundary).toISOString(), ends_at: new Date(boundary + 30 * 86400000).toISOString()};
    paddle.transactions.set(renewal.id, renewal);
    paddle.subscriptions.get(subscriptionId)!.current_billing_period = renewal.billing_period;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions).toHaveLength(2);
    expect((await summary()).transactions.every((t: {outcome: string}) => t.outcome === "paid")).toBe(true);
    expect((await schema.query("select eligible,unresolved from billing_paddle_transactions where id=$1", [renewal.id])).rows[0]).toMatchObject({eligible: true, unresolved: false});
  });
  it("retains a discounted period after a partial refund and removes Pro after refunding its remaining consideration", async () => {
    const first = await checkout();
    const transaction = paddle.transactions.get(first.body.transaction_id)!;
    transaction.discount_id = `dsc_${"d".repeat(26)}`;
    Object.assign(transaction.details.line_items[0].totals, {discount: "200", total: "800"});
    Object.assign(transaction.details.totals, {discount: "200", total: "800", grand_total: "800", balance: "800"});
    Object.assign(transaction.details.adjusted_totals, {subtotal: "800", total: "800"});
    paddle.complete(transaction.id);
    paddle.adjustment(transaction.id, "refund", "300");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    paddle.adjustment(transaction.id, "refund", "500");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("free");
  });

  it("projects unfinished operator work only to its owner and blocks a competing purchase", async () => {
    const operationId = randomUUID();
    await schema.query("insert into billing_operations (id,account_id,environment,action,request_hash,actor,reason,phase,correlation) values ($1,$2,'sandbox','past-due-to-manual','fixture','operator','local test','verification_started',$3)", [operationId, accountId, randomUUID()]);
    expect(await summary()).toMatchObject({purchase_checking: true, plan: {plan: "free"}});
    expect((await postAsBrowser(api, "/api/dashboard/billing/checkout", browser, {interval: "yearly"})).status).toBe(409);
    expect(paddle.requests.some(request => request.method === "POST" && request.path === "/transactions")).toBe(false);
    const other = await signInThroughGoogle({api, google, identity: {sub: randomUUID(), email: "other-buyer@example.com"}});
    const response = await getAsBrowser(api, "/api/dashboard/billing", {session: other.sessionCookie!, csrf: other.csrfCookie});
    expect(await response.json()).toMatchObject({purchase_checking: false});
    await schema.query("update billing_operations set phase='succeeded' where id=$1", [operationId]);
    expect(await summary()).toMatchObject({purchase_checking: false});
  });

  it("previews configured monthly and yearly offers excluding tax without accepting browser prices", async () => {
    const response = await postAsBrowser(api, "/api/dashboard/billing/prices", browser, {
      intervals: ["monthly", "yearly"], location: {country_code: "DE", postal_code: "10115"},
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({environment: "sandbox", currency: "EUR",
      location: {country_code: "DE", postal_code: "10115"}, offers: [
        {interval: "monthly", price_id: paddle.monthlyPriceId, product_id: paddle.productId, subtotal: "850", formatted_subtotal: "€8.50"},
        {interval: "yearly", price_id: paddle.yearlyPriceId, product_id: paddle.productId, subtotal: "8500", formatted_subtotal: "€85.00"},
      ]});
    expect((await summary()).plan.plan).toBe("free");
  });

  it("rejects invalid or browser-authoritative pricing input", async () => {
    for (const body of [
      {intervals: []}, {intervals: ["weekly"]}, {intervals: ["monthly", "monthly"]},
      {intervals: ["monthly"], amount: "1"}, {intervals: ["monthly"], price_id: "foreign"},
      {intervals: ["monthly"], customer_id: "foreign"}, {intervals: ["monthly"], customer_ip_address: "8.8.8.8"},
      {intervals: ["monthly"], location: {country_code: "Germany"}},
      {intervals: ["monthly"], location: {country_code: "DE", postal_code: ""}},
      {intervals: ["monthly"], location: {country_code: "DE", currency: "USD"}},
    ]) {
      expect((await postAsBrowser(api, "/api/dashboard/billing/prices", browser, body)).status, JSON.stringify(body)).toBe(400);
      expect(paddle.requests, JSON.stringify(body)).toHaveLength(0);
    }
  });
  it("requires Session and CSRF for preview and never substitutes a price when preview is unavailable", async () => {
    expect((await postAsBrowser(api, "/api/dashboard/billing/prices", {}, {intervals: ["monthly"]})).status).toBe(401);
    expect((await postAsBrowser(api, "/api/dashboard/billing/prices", {session: browser.session}, {intervals: ["monthly"]})).status).toBe(403);
    paddle.faults.push({path: "/pricing-preview", kind: "unavailable"});
    expect((await postAsBrowser(api, "/api/dashboard/billing/prices", browser, {intervals: ["monthly"]})).status).toBe(503);
    expect((await summary()).plan.plan).toBe("free");
    expect(paddle.requests.some(r => r.path === "/transactions" && r.method === "POST")).toBe(false);
  });

  it("buys annual Pro in localized zero-decimal currency and reports exact original collection", async () => {
    const response = await postAsBrowser(api, "/api/dashboard/billing/checkout", browser, {interval: "yearly", location: {country_code: "JP"}});
    expect(response.status).toBe(200);
    const purchase = await response.json() as Record<string, any>;
    expect(purchase.state).toBe("ready");
    const transaction = paddle.transactions.get(purchase.transaction_id)!;
    expect(transaction.currency_code).toBe("JPY");
    expect(transaction.items[0].price.unit_price.currency_code).toBe("USD");
    expect((await summary()).plan.plan).toBe("free");
    paddle.complete(transaction.id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const confirmed = await summary();
    expect(confirmed.plan.plan).toBe("pro");
    expect(confirmed.transactions).toHaveLength(1);
    expect(confirmed.transactions[0]).toMatchObject({currency: "JPY", purchase_amount: "15000", payable_amount: "15000", collected_amount: "15000", outcome: "paid"});
  });

  it("retains one common transaction and support evidence for an ineligible localized lost create", async () => {
    paddle.faults.push({path: "/transactions", kind: "lose_response"});
    const response = await postAsBrowser(api, "/api/dashboard/billing/checkout", browser, {interval: "monthly", location: {country_code: "DE"}});
    expect(response.status).toBe(202);
    const reserved = await transactionRecord();
    const transaction = [...paddle.transactions.values()].at(-1)!;
    paddle.complete(transaction.id);
    transaction.items[0].quantity = 2;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const checked = await summary();
    expect(checked.plan.plan).toBe("free");
    expect(checked.transactions).toEqual([]);
    expect(await transactionRecord(reserved.id)).toMatchObject({id: reserved.id, outcome: "checking", currency: "EUR", collected_amount: "850"});
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
    expect(paddle.requests.filter(r => r.method === "PATCH" || r.path.endsWith("/cancel"))).toHaveLength(0);
  });

  it("shows provider-calculated tax-inclusive subtotals rather than catalog unit prices", async () => {
    const catalog = await api.app.get(PaddleClient).request("GET", `/prices/${paddle.monthlyPriceId}`) as {data: Record<string, any>};
    catalog.data.tax_mode = "internal";
    catalog.data.unit_price_overrides = [{country_codes: ["DE"], unit_price: {amount: "1000", currency_code: "EUR"}}];
    paddle.prices.set(paddle.monthlyPriceId, catalog.data);
    paddle.locations.set("DE", {currency: "EUR", monthly: "840", yearly: "8400", tax: "160"});
    const response = await postAsBrowser(api, "/api/dashboard/billing/prices", browser, {intervals: ["monthly"], location: {country_code: "DE"}});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({currency: "EUR", offers: [{subtotal: "840", formatted_subtotal: "€8.40"}]});
    const purchase = await checkout("monthly", {country_code: "DE"});
    expect(purchase.status).toBe(200);
    paddle.complete(purchase.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions[0]).toMatchObject({purchase_amount: "840", payable_amount: "1000", collected_amount: "1000", currency: "EUR", outcome: "paid"});
  });
  it("freshly reuses a payable localized offer and verified-cancels incompatible context before replacement", async () => {
    const first = await checkout("monthly", {country_code: "DE", postal_code: "10115"});
    expect(first.status).toBe(200);
    const again = await checkout("monthly", {country_code: "DE", postal_code: "10115"});
    expect(again.body.transaction_id).toBe(first.body.transaction_id);
    const freshReads = paddle.requests.filter(r => r.method === "GET" && r.path === `/transactions/${first.body.transaction_id}`);
    expect(freshReads.length).toBeGreaterThanOrEqual(2);
    const changed = await checkout("monthly", {country_code: "JP"});
    expect(changed.status).toBe(200);
    expect(changed.body.transaction_id).not.toBe(first.body.transaction_id);
    expect(paddle.transactions.get(first.body.transaction_id)!.status).toBe("canceled");
    expect(changed.body.offer).toMatchObject({currency: "JPY", location: {country_code: "JP"}});
    const requests = paddle.requests;
    const cancel = requests.findIndex(r => r.method === "PATCH");
    const creates = requests.flatMap((r, index) => r.method === "POST" && r.path === "/transactions" ? [index] : []);
    expect(cancel).toBeGreaterThan(creates[0]!);
    expect(creates[1]).toBeGreaterThan(cancel);
  });
  it("refuses stale reuse on unavailable fresh provider read and keeps one checkout after concurrent payment", async () => {
    const first = await checkout("monthly", {country_code: "DE"});
    for (let i = 0; i < 3; i++) paddle.faults.push({path: `/transactions/${first.body.transaction_id}`, kind: "unavailable"});
    expect((await checkout("monthly", {country_code: "DE"})).status).toBe(503);
    paddle.complete(first.body.transaction_id);
    const retry = await checkout("monthly", {country_code: "DE"});
    expect(retry.body.error).toBe("billing_source_occupied");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it("recovers localized paid response loss on the original transaction and never replays unknown creation", async () => {
    paddle.faults.push({path: "/transactions", kind: "lose_response"});
    const first = await checkout("monthly", {country_code: "DE"});
    expect(first.status).toBe(202);
    const original = await transactionRecord();
    const transaction = [...paddle.transactions.values()].at(-1)!;
    paddle.complete(transaction.id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const recovered = await summary();
    expect(recovered.plan.plan).toBe("pro");
    expect(recovered.transactions).toHaveLength(1);
    expect(recovered.transactions[0]).toMatchObject({id: original.id, currency: "EUR", collected_amount: "850", outcome: "paid"});
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });

  it("accepts a provider address/currency recalculation before capture and localized recurring cycles", async () => {
    const first = await checkout("monthly", {country_code: "DE"});
    const initial = paddle.transactions.get(first.body.transaction_id)!;
    const recalculate = (transaction: Record<string, any>, currency: string, subtotal: string) => {
      transaction.currency_code = currency;
      Object.assign(transaction.details.totals, {currency_code: currency, total: subtotal, grand_total: subtotal, balance: subtotal});
      Object.assign(transaction.details.adjusted_totals, {currency_code: currency, subtotal, total: subtotal});
      Object.assign(transaction.details.line_items[0].totals, {subtotal, total: subtotal});
    };
    recalculate(initial, "JPY", "1500");
    const boundary = Date.now() + 86400000;
    const subId = paddle.complete(initial.id, {starts_at: new Date(boundary - 30 * 86400000).toISOString(), ends_at: new Date(boundary).toISOString()});
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const collected = (await summary()).transactions[0];
    expect(collected).toMatchObject({currency: "JPY", purchase_amount: "1500", collected_amount: "1500", outcome: "paid"});
    const renewal = structuredClone(initial);
    renewal.id = `txn_${"r".repeat(26)}`;
    renewal.origin = "subscription_recurring";
    renewal.custom_data = null;
    renewal.billing_period = {starts_at: new Date(boundary).toISOString(), ends_at: new Date(boundary + 30 * 86400000).toISOString()};
    recalculate(renewal, "EUR", "850");
    renewal.details.totals.balance = "0";
    renewal.payments = [{status: "captured", amount: "850", captured_at: new Date().toISOString()}];
    paddle.transactions.set(renewal.id, renewal);
    paddle.subscriptions.get(subId)!.current_billing_period = renewal.billing_period;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const verified = await summary();
    expect(verified.plan.plan).toBe("pro");
    expect(verified.subscriptions).toHaveLength(1);
    expect(verified.transactions).toHaveLength(2);
    expect(verified.transactions.find((t: {id: string}) => t.id === collected.id)).toMatchObject({currency: "JPY", collected_amount: "1500"});
    expect(verified.transactions.find((t: {id: string}) => t.id !== collected.id)).toMatchObject({currency: "EUR", collected_amount: "850", outcome: "paid"});
    vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(boundary + 3600000);
    try {
      paddle.adjustment(initial.id, "chargeback", "1");
      await api.app.get(BillingReconciliation).reconcile(accountId);
      expect((await summary()).plan.plan).toBe("pro");
    } finally { vi.useRealTimers(); }
  });
  it("does not replay localized cancellation after response loss or concurrent capture", async () => {
    const first = await checkout("monthly", {country_code: "DE"});
    const base = transport();
    api.app.get(PaddleClient).useFixture({send: request => {
      if (request.method === "PATCH") paddle.faults.push({path: new URL(request.url).pathname, kind: "lose_response"});
      return base.send(request);
    }}, paddle.url);
    expect((await checkout("yearly", {country_code: "JP"})).status).toBe(409);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const replacement = await checkout("yearly", {country_code: "JP"});
    expect(replacement.status).toBe(200);
    expect(paddle.transactions.get(first.body.transaction_id)!.status).toBe("canceled");
    expect(paddle.requests.filter(r => r.method === "PATCH")).toHaveLength(1);
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(2);
  });
  it("replaces an unpaid stale localized amount only after verified cancellation", async () => {
    const first = await checkout("monthly", {country_code: "DE"});
    paddle.locations.set("DE", {currency: "EUR", monthly: "900", yearly: "9000"});
    const replaced = await checkout("monthly", {country_code: "DE"});
    expect(replaced.status).toBe(200);
    expect(replaced.body.transaction_id).not.toBe(first.body.transaction_id);
    expect(replaced.body.offer.offers[0]).toMatchObject({subtotal: "900", formatted_subtotal: "€9.00"});
    expect(paddle.transactions.get(first.body.transaction_id)!.status).toBe("canceled");
  });

  it("keeps malformed fresh provider readback unavailable without reusing stale checkout", async () => {
    const first = await checkout("monthly", {country_code: "DE"});
    const base = transport();
    api.app.get(PaddleClient).useFixture({send: async request => {
      const response = await base.send(request);
      return new URL(request.url).pathname === `/transactions/${first.body.transaction_id}`
        ? {...response, json: <T>() => ({data: {id: first.body.transaction_id}} as T)} : response;
    }}, paddle.url);
    expect((await checkout("monthly", {country_code: "DE"})).status).toBe(503);
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });

  it("localizes from the trusted proxy visitor IP rather than locale or an untrusted earlier forwarded hop", async () => {
    paddle.ipLocations.set("9.9.9.9", "JP"); paddle.ipLocations.set("1.2.3.4", "DE");
    const response = await fetch(`${api.baseUrl}/api/dashboard/billing/prices`, {method: "POST",
      headers: {origin: api.publicOrigin, "content-type": "application/json", "x-moat8-vault": browser.vault!, [CSRF_HEADER]: browser.csrf!,
        cookie: `${api.cookies.session}=${browser.session}; ${api.cookies.csrf}=${browser.csrf}`,
        "x-forwarded-for": "1.2.3.4, 9.9.9.9", "x-real-ip": "1.2.3.4", "accept-language": "de-DE", "cf-ipcountry": "DE"},
      body: JSON.stringify({intervals: ["monthly"]}),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({currency: "JPY", location: {country_code: "JP"}});
    expect(paddle.requests.find(r => r.path === "/pricing-preview")!.body).toMatchObject({customer_ip_address: "9.9.9.9"});
  });
  it.each(["collection", "product", "currency", "refund", "dispute"])("keeps localized %s failures from granting Pro while preserving original collection", async kind => {
    const first = await checkout("monthly", {country_code: "DE"});
    const transaction = paddle.transactions.get(first.body.transaction_id)!;
    paddle.complete(transaction.id);
    if (kind === "collection") transaction.collection_mode = "manual";
    if (kind === "product") transaction.items[0].price.product_id = `pro_${"f".repeat(26)}`;
    if (kind === "currency") transaction.details.totals.currency_code = "JPY";
    if (kind === "refund") paddle.adjustment(transaction.id, "refund", "850");
    if (kind === "dispute") paddle.adjustment(transaction.id, "chargeback", "1");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const verified = await summary();
    expect(verified.plan.plan).toBe("free");
    const outcome = ["refund", "dispute"].includes(kind) ? "paid" : "checking";
    expect(verified.transactions).toEqual(outcome === "paid" ? [expect.objectContaining({currency: "EUR", collected_amount: "850", outcome})] : []);
    expect(await transactionRecord()).toMatchObject({currency: "EUR", collected_amount: "850", outcome});
    expect(paddle.requests.filter(r => r.method === "PATCH" || r.path.endsWith("/cancel"))).toHaveLength(0);
  });
  it("requires complete localized dispute-reversal evidence before restoring the original eligible cycle", async () => {
    const first = await checkout("monthly", {country_code: "DE"});
    const subId = paddle.complete(first.body.transaction_id);
    const originalEnd = paddle.subscriptions.get(subId)!.current_billing_period.ends_at;
    paddle.adjustment(first.body.transaction_id, "chargeback", "100");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("free");
    paddle.adjustment(first.body.transaction_id, "chargeback_reverse", "100");
    Object.assign(paddle.transactions.get(first.body.transaction_id)!.details.adjusted_totals, {subtotal: "850", total: "850"});
    const base = transport();
    api.app.get(PaddleClient).useFixture({send: request => {
      if (new URL(request.url).pathname === "/adjustments") paddle.faults.push({path: "/adjustments", kind: "unavailable"});
      return base.send(request);
    }}, paddle.url);
    await expect(api.app.get(BillingReconciliation).reconcile(accountId)).rejects.toThrow();
    expect((await summary()).plan.plan).toBe("free");
    api.app.get(PaddleClient).useFixture(base, paddle.url);
    vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(Date.now() + 31000);
    try {
      await api.app.get(BillingReconciliation).reconcile(accountId);
      const restored = await summary();
      expect(restored.plan.plan).toBe("pro");
      expect(restored.subscriptions[0].eligible_period_end).toBe(originalEnd);
      expect(restored.transactions).toHaveLength(1);
      expect(restored.transactions[0]).toMatchObject({currency: "EUR", collected_amount: "850", outcome: "paid"});
    } finally {vi.useRealTimers();}
  });

  it("preserves legacy null checkout facts until fresh provider validation and blocks localized foreign ownership", async () => {
    const first = await checkout();
    await schema.query("update billing_checkouts set offer = null where id=$1", [first.body.attempt_id]);
    expect((await checkout()).body.transaction_id).toBe(first.body.transaction_id);
    const localized = await checkout("monthly", {country_code: "DE"});
    const transaction = paddle.transactions.get(localized.body.transaction_id)!;
    paddle.complete(transaction.id);
    transaction.customer_id = `ctm_${"f".repeat(26)}`;
    await expect(api.app.get(BillingReconciliation).reconcile(accountId)).rejects.toThrow();
    expect((await summary()).plan.plan).toBe("free");
    expect((await checkout("yearly", {country_code: "JP"})).status).toBe(409);
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(2);
  });
  it("operator recovery verifies a localized paid candidate without issuing another checkout", async () => {
    paddle.faults.push({path: "/transactions", kind: "lose_response"});
    const first = await checkout("monthly", {country_code: "DE"});
    const transaction = [...paddle.transactions.values()].at(-1)!;
    paddle.complete(transaction.id);
    expect((await op("resolve-checkout", {attemptId: first.body.attempt_id, transactionId: transaction.id,
      evidence: "provider-reviewed:localized-fixture"})).exitCode).toBe(0);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect((await summary()).transactions).toHaveLength(1);
    expect(paddle.requests.filter(r => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });

  it("reaches Paddle through VPN FakeIP using its real transport configuration", async () => {
    const resolver = vi.spyOn(addressPolicy, "systemAddressResolver").mockResolvedValue([{ address: "198.19.10.16", family: 4 }]);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      expect(url).toBe("https://sandbox-api.paddle.com/products");
      expect(options?.redirect).toBe("manual");
      expect(options?.headers).toMatchObject({ Authorization: "Bearer local-fixture-key" });
      return new Response(JSON.stringify({ data: [] }));
    });
    try {
      const client = new PaddleClient(api.app.get(ConfigService), api.app.get(DatabaseService), api.app.get(MetricsService));
      await expect(client.request("GET", "/products")).resolves.toEqual({ data: [] });
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(client.request("GET", "https://foreign.invalid/products")).rejects.toThrow("Invalid Paddle path");
    } finally {
      fetch.mockRestore();
      resolver.mockRestore();
    }
  });

  it("preserves HTTP 400, 409, 429 and 503 from the real Paddle transport", async () => {
    for (const status of [400, 409, 429, 503]) {
      const client = api.app.get(PaddleClient);
      client.useFixture(new FetchHttpTransport({
        allowedHosts: [new URL(paddle.url).host],
        authorize: (request) => request,
        fetchImpl: vi.fn().mockResolvedValue(new Response("{}", { status, headers: { "Retry-After": "17" } })),
      }), paddle.url);
      await expect(client.request("POST", "/customers", {}), `HTTP ${status}`).rejects.toMatchObject({
        status,
        unknownOutcome: status >= 500,
        retryAfterSeconds: status === 429 ? 17 : 5,
      });
    }
  });

  const checkout = async (interval = "monthly", location?: {country_code: string; postal_code?: string}) => {
    const response = await postAsBrowser(
      api,
      "/api/dashboard/billing/checkout",
      browser,
      { interval, ...(location ? {location} : {}) },
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, any>,
    };
  };
  const summary = async () =>
    (await (
      await getAsBrowser(api, "/api/dashboard/billing", browser)
    ).json()) as Record<string, any>;
  const transactionRecord = async (id?: string) => (await schema.query<{id: string}>(
    "select * from billing_transactions where account_id=$1 and ($2::uuid is null or id=$2) order by created_at limit 1", [accountId, id ?? null],
  )).rows[0]!;
  const op = (action: string, extras: Record<string, unknown> = {}) =>
    api.app.get(BillingOperatorService).execute({
      action,
      accountId,
      operationId: randomUUID(),
      actor: "local-operator",
      reason: "local acceptance",
      ...extras,
    });
  it.each([
    "transaction_checkout_url_domain_is_not_approved",
    "transaction_creation_blocked",
  ])("releases a documented create refusal (%s) for a corrected retry", async (code) => {
    paddle.faults.push({
      path: "/transactions", kind: "error", status: 400,
      body: { error: { type: "request_error", code, detail: "must-not-retain" } },
    });
    const refused = await checkout();
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({
      error: "billing_checkout_refused",
      details: { provider_error_code: code },
    });
    expect((await summary()).checkout.state).toBe("canceled");
    const records = (await schema.query("select phase, result from billing_operations where action='checkout'")).rows;
    expect(records).toEqual([{ phase: "refused", result: { provider_status: 400, provider_error_code: code } }]);
    expect(JSON.stringify(records)).not.toContain("must-not-retain");
    const corrected = await checkout();
    expect(corrected.status).toBe(200);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/customers")).toHaveLength(1);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(2);
  });
  it.each([
    [400, { error: { type: "request_error", code: "unreviewed_error" } }],
    [400, { error: { code: "transaction_creation_blocked" } }],
    [400, { error: { type: "proxy_error", code: "transaction_creation_blocked" } }],
    [400, { error: { type: "request_error", code: 123 } }],
    [403, { error: { type: "request_error", code: "transaction_creation_blocked" } }],
    [503, { error: { type: "request_error", code: "transaction_creation_blocked" } }],
  ])("retains unknown creation for an unreviewed or invalid refusal (%s, %j)", async (status, body) => {
    paddle.faults.push({ path: "/transactions", kind: "error", status, body });
    const first = await checkout();
    expect(first.status).toBe(202);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout()).body).toMatchObject({ state: "pending", attempt_id: first.body.attempt_id });
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
    expect((await schema.query("select phase from billing_operations where action='checkout'")).rows).toEqual([{ phase: "transaction_unknown" }]);
  });
  it("keeps a pre-existing customer conflict explicit without adopting by email", async () => {
    const email = (await schema.query<{ email: string }>("select email from accounts")).rows[0]!.email;
    paddle.customers.set(`ctm_${"f".repeat(26)}`, {
      id: `ctm_${"f".repeat(26)}`, email, status: "active", custom_data: null, created_at: new Date().toISOString(),
    });
    expect((await checkout()).body.error).toBe("billing_operation_unresolved");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout()).status).toBe(409);
    expect((await schema.query("select * from billing_customers")).rows).toHaveLength(0);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(0);
  });
  it("reuses one unpaid transaction and trusts provider completion rather than browser assertions", async () => {
    const first = await checkout();
    expect(first.status).toBe(200);
    expect(first.body.state).toBe("ready");
    const second = await checkout();
    expect(second.body.transaction_id).toBe(first.body.transaction_id);
    expect(
      paddle.requests.filter(
        (r) => r.method === "POST" && r.path === "/transactions",
      ),
    ).toHaveLength(1);
    expect((await summary()).plan.plan).toBe("free");
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect((await checkout()).status).toBe(409);
  });
  it("verifies cancellation before replacing interval and before issuing manual access", async () => {
    const first = await checkout();
    const second = await checkout("yearly");
    expect(second.status).toBe(200);
    expect(second.body.transaction_id).not.toBe(first.body.transaction_id);
    expect(paddle.transactions.get(first.body.transaction_id)!.status).toBe(
      "canceled",
    );
    const grant = await op("grant", { indefinite: true });
    expect(grant.exitCode).toBe(0);
    expect(paddle.transactions.get(second.body.transaction_id)!.status).toBe(
      "canceled",
    );
    expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: null});
  });
  it.each(["lose_response", "malformed_response"] as const)("recovers a create with %s without repeating a payable POST", async (kind) => {
    paddle.faults.push({ path: "/transactions", kind });
    const first = await checkout();
    expect(first.status).toBe(202);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const recovered = await summary();
    expect(recovered.checkout.transaction_id).toBeTruthy();
    expect(
      paddle.requests.filter(
        (r) => r.method === "POST" && r.path === "/transactions",
      ),
    ).toHaveLength(1);
    const repeated = await checkout();
    expect(repeated.body.transaction_id).toBe(
      recovered.checkout.transaction_id,
    );
  });
  it.each(["draft", "billed", "past_due", "paid", "completed", "canceled"])("recovers a lost %s transaction across pages without another create", async (status) => {
    paddle.faults.push({ path: "/transactions", kind: "lose_response" });
    const first = await checkout();
    const reserved = await transactionRecord();
    expect(reserved).toMatchObject({outcome: "checking", subscription_id: null, purchase_amount: null, payable_amount: null, collected_amount: null});
    const transaction = [...paddle.transactions.values()].at(-1)!;
    if (["paid", "completed"].includes(status)) paddle.complete(transaction.id);
    transaction.status = status;
    const unrelated = structuredClone(transaction);
    unrelated.id = `txn_${"x".repeat(26)}`;
    unrelated.origin = "subscription_payment_method_change";
    const tooEarly = structuredClone(transaction);
    tooEarly.id = `txn_${"y".repeat(26)}`;
    tooEarly.created_at = "2000-01-01T00:00:00.000Z";
    paddle.transactions.delete(transaction.id);
    paddle.transactions.set(unrelated.id, unrelated);
    paddle.transactions.set(tooEarly.id, tooEarly);
    paddle.transactions.set(transaction.id, transaction);
    paddle.pageSize = 1;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const recovered = await summary();
    expect(recovered.checkout.transaction_id).toBe(transaction.id);
    expect(recovered.checkout.attempt_id).toBe(first.body.attempt_id);
    expect(recovered.checkout.state).toBe({ draft: "ready", billed: "ready", past_due: "ready", paid: "confirming", completed: "none", canceled: "canceled" }[status]);
    expect(await transactionRecord(reserved.id)).toMatchObject({outcome: {draft: "pending", billed: "pending", past_due: "failed", paid: "checking", completed: "paid", canceled: "canceled"}[status]});
    expect(recovered.transactions.some((t: {id: string}) => t.id === reserved.id)).toBe(["past_due", "completed"].includes(status));
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it("recovers a late transaction after repeated empty discovery, without releasing the reservation", async () => {
    paddle.faults.push({ path: "/transactions", kind: "lose_response" });
    const first = await checkout();
    const transaction = [...paddle.transactions.values()].at(-1)!;
    paddle.transactions.delete(transaction.id);
    for (let read = 0; read < 2; read++) {
      await api.app.get(BillingReconciliation).reconcile(accountId);
      expect((await checkout()).body).toMatchObject({ state: "pending", attempt_id: first.body.attempt_id });
    }
    paddle.transactions.set(transaction.id, transaction);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout()).body).toMatchObject({ state: "ready", attempt_id: first.body.attempt_id, transaction_id: transaction.id });
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it("keeps conflicting correlated purchases unresolved even when only one offer matches", async () => {
    paddle.faults.push({ path: "/transactions", kind: "lose_response" });
    const first = await checkout();
    const other = structuredClone([...paddle.transactions.values()].at(-1)!);
    other.id = `txn_${"z".repeat(26)}`;
    other.items[0].quantity = 2;
    paddle.transactions.set(other.id, other);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout()).body).toMatchObject({ state: "pending", attempt_id: first.body.attempt_id });
    expect((await summary()).checkout.transaction_id).toBeNull();
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it("reads back a lost cancellation before allowing replacement", async () => {
    const first = await checkout();
    const base = transport();
    api.app.get(PaddleClient).useFixture({ send: async (request) => {
      if (request.method === "PATCH") paddle.faults.push({ path: new URL(request.url).pathname, kind: "lose_response" });
      return base.send(request);
    } }, paddle.url);
    expect((await checkout("yearly")).status).toBe(409);
    expect(paddle.transactions.get(first.body.transaction_id)!.status).toBe("canceled");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout("yearly")).status).toBe(200);
    expect(paddle.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(2);
  });
  it("does not retrospectively release a historical unknown attempt without refusal evidence", async () => {
    paddle.faults.push({ path: "/transactions", kind: "unavailable" });
    const first = await checkout();
    await schema.query("update billing_operations set created_at=now()-interval '1 day' where action='checkout'");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout()).body).toMatchObject({ state: "pending", attempt_id: first.body.attempt_id });
    expect((await schema.query("select phase, result from billing_operations where action='checkout'")).rows).toEqual([{
      phase: "transaction_unknown", result: { customer_id: expect.stringMatching(/^ctm_/) },
    }]);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it("reconciles payment that wins a cancellation race instead of replacing checkout", async () => {
    const first = await checkout();
    const base = transport();
    api.app.get(PaddleClient).useFixture({ send: async (request) => {
      if (request.method === "PATCH") {
        paddle.complete(first.body.transaction_id);
        paddle.faults.push({ path: new URL(request.url).pathname, kind: "lose_response" });
      }
      return base.send(request);
    } }, paddle.url);
    expect((await checkout("yearly")).status).toBe(409);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect((await checkout("yearly")).status).toBe(409);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it("retains the reservation when Paddle refuses cancellation of a draft", async () => {
    const first = await checkout();
    const base = transport();
    api.app.get(PaddleClient).useFixture({ send: async (request) => {
      if (request.method === "PATCH") paddle.faults.push({
        path: new URL(request.url).pathname, kind: "error", status: 400,
        body: { error: { type: "request_error", code: "transaction_invalid_status_change" } },
      });
      return base.send(request);
    } }, paddle.url);
    expect((await checkout("yearly")).status).toBe(409);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout("yearly")).status).toBe(409);
    expect(paddle.transactions.get(first.body.transaction_id)!.status).toBe("draft");
    expect(paddle.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it.each(["paid", "past_due", "unknown"])("does not PATCH an automatic checkout in unsupported cancellation state %s", async (status) => {
    const first = await checkout();
    paddle.transactions.get(first.body.transaction_id)!.status = status;
    expect((await checkout("yearly")).status).toBe(409);
    expect(paddle.requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
    expect(paddle.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
  });
  it("keeps empty unknown-create discovery blocked until authoritative absence evidence", async () => {
    paddle.faults.push({ path: "/transactions", kind: "lose_response" });
    const first = await checkout();
    const id = [...paddle.transactions.keys()].at(-1)!;
    paddle.transactions.delete(id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await checkout()).status).toBe(202);
    expect((await op("grant", { indefinite: true })).exitCode).toBe(3);
    expect(
      (
        await op("resolve-checkout", {
          attemptId: first.body.attempt_id,
          absent: true,
          evidence: "empty-list",
        })
      ).exitCode,
    ).toBe(2);
  });
  it("removes an exhausted payment while its nonterminal subscription still occupies issuance", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    paddle.adjustment(first.body.transaction_id, "refund", "400");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    paddle.adjustment(first.body.transaction_id, "refund", "600");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("free");
    expect((await op("grant", { indefinite: true })).exitCode).toBe(2); // a nonterminal subscription still occupies issuance
  });
  it("quarantines a charged transaction whose final offer changed", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    paddle.transactions.get(first.body.transaction_id)!.items[0].quantity = 2;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const screen = await summary();
    expect(screen.checkout.state).toBe("unresolved");
    expect(screen.plan.plan).toBe("free");
  });
  it("authenticates exact webhook bytes, commits duplicate receipt once, and refuses stale signatures", async () => {
    const first = await checkout();
    const t = paddle.transactions.get(first.body.transaction_id)!;
    const payload = JSON.stringify({
      event_id: `evt_${"1".repeat(26)}`,
      event_type: "transaction.updated",
      occurred_at: new Date().toISOString(),
      data: {
        id: t.id,
        customer_id: t.customer_id,
        email: "not-retained@example.com",
      },
    });
    const post = (timestamp: number, bytes = payload) =>
      fetch(`${api.baseUrl}/api/billing/paddle/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Paddle-Signature": `ts=${timestamp};h1=${createHmac("sha256", secret)
            .update(timestamp + ":" + payload)
            .digest("hex")}`,
        },
        body: bytes,
      });
    const ts = Math.floor(Date.now() / 1000);
    expect((await post(ts)).status).toBe(200);
    expect((await post(ts)).status).toBe(200);
    expect((await post(ts, payload + " ")).status).toBe(401);
    expect((await post(ts - 30)).status).toBe(401);
    expect(
      (await schema.query("select * from billing_inbox")).rows,
    ).toHaveLength(1);
    expect(
      JSON.stringify((await schema.query("select * from billing_inbox")).rows),
    ).not.toContain("not-retained");
  });
  it("keeps portal behind Session, CSRF and recent-auth while allowing suspended owners", async () => {
    await checkout();
    let response = await postAsBrowser(
      api,
      "/api/dashboard/billing/portal",
      browser,
      {},
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(((await response.json()) as { url: string }).url).toContain(
      "sandbox-customer-portal.paddle.com",
    );
    await schema.query(
      "update sessions set authenticated_at = now() - interval '2 hours'",
    );
    response = await postAsBrowser(
      api,
      "/api/dashboard/billing/portal",
      browser,
      {},
    );
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toBe(
      "step_up_required",
    );
  });
  it("navigates to a fresh portal without CSRF and recovers an expired recent-auth check", async () => {
    await checkout();
    await schema.query("insert into connections (id,vault_id,source_type,config,state) select gen_random_uuid(),id,'fixture','{}','active' from vaults cross join generate_series(1,4) where account_id=$1", [accountId]);
    expect((await summary()).plan).toMatchObject({plan: "free", over_limit: true});
    const path = "/api/dashboard/billing/portal";
    const response = await getAsBrowser(api, path, {session: browser.session});
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://sandbox-customer-portal.paddle.com/capability-secret");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(paddle.requests.at(-1)).toMatchObject({method: "POST", path: expect.stringMatching(/\/portal-sessions$/)});
    const count = paddle.requests.length;
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");
    const stale = await getAsBrowser(api, path, browser);
    expect(stale.status).toBe(302);
    expect(stale.headers.get("location")).toBe("/app/billing/portal");
    expect(paddle.requests).toHaveLength(count);
    const anonymous = await getAsBrowser(api, path);
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe("/app/sign-in");
  });
  it("opens a fresh inline invoice for the owned completed transaction without recent-auth", async () => {
    const first = await checkout("yearly");
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const transaction = (await summary()).transactions[0];
    expect(transaction).toMatchObject({interval: "yearly", invoice_available: true});
    await schema.query("update billing_subscriptions set status='canceled' where account_id=$1", [accountId]);
    await schema.query("insert into connections (id,vault_id,source_type,config,state) select gen_random_uuid(),id,'fixture','{}','active' from vaults cross join generate_series(1,4) where account_id=$1", [accountId]);
    expect((await summary()).plan).toMatchObject({plan: "free", over_limit: true});
    const path = `/api/dashboard/billing/transactions/${transaction.id}/invoice`;
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");
    const invoice = await getAsBrowser(api, path, {session: browser.session});
    expect(invoice.status).toBe(302);
    expect(invoice.headers.get("location")).toContain(`https://sandbox-api.paddle.com/invoices/${first.body.transaction_id}.pdf?token=`);
    expect(invoice.headers.get("cache-control")).toBe("no-store");
    expect(invoice.headers.get("referrer-policy")).toBe("no-referrer");
    const again = await getAsBrowser(api, path, {session: browser.session});
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).not.toBe(invoice.headers.get("location"));
    expect(paddle.requests.filter(r => r.path === `/transactions/${first.body.transaction_id}/invoice?disposition=inline`)).toHaveLength(2);
    const anonymous = await getAsBrowser(api, path);
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe("/app/sign-in");
  });
  it("refuses unowned, other-environment and zero-value invoices before asking Paddle", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const transaction = (await summary()).transactions[0];
    const [payment] = await schema.db.select().from(billingPaddleTransactions);
    const [common] = await schema.db.select().from(billingTransactions);
    const foreignId = randomUUID();
    await schema.db.insert(accounts).values({id: foreignId, email: `${foreignId}@example.com`});
    const rejected = [randomUUID()];
    for (const [suffix, owner, environment, amount] of [["other", foreignId, "sandbox", 1000n], ["live", accountId, "live", 1000n], ["zero", accountId, "sandbox", 0n]] as const) {
      const id = randomUUID(); rejected.push(id);
      await schema.db.insert(billingTransactions).values({...common!, id, accountId: owner, subscriptionId: null, payableAmount: amount, collectedAmount: amount});
      await schema.db.insert(billingPaddleTransactions).values({...payment!, id: `${payment!.id}-${suffix}`, accountId: owner, environment, commonTransactionId: id});
    }
    expect((await summary()).transactions.find((t: {id: string}) => t.id === rejected.at(-1))).toMatchObject({invoice_available: false});
    const count = paddle.requests.length;
    for (const id of rejected) {
      const response = await getAsBrowser(api, `/api/dashboard/billing/transactions/${id}/invoice`, browser);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
    expect(paddle.requests).toHaveLength(count);
    expect((await getAsBrowser(api, "/api/dashboard/billing/transactions/not-a-uuid/invoice", browser)).status).toBe(400);
    expect((await getAsBrowser(api, `/api/dashboard/billing/transactions/${first.body.transaction_id}/invoice`, browser)).status).toBe(400);
    expect(transaction.id).not.toBe(first.body.transaction_id);
  });
  it("retains the verified interval when catalog prices change and leaves unknown historical terms unnamed", async () => {
    const first = await checkout("yearly");
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    await schema.query("delete from billing_checkouts where account_id=$1", [accountId]);
    await schema.query("update billing_transactions set subscription_id=null,outcome='failed' where account_id=$1", [accountId]);
    await schema.query("update billing_paddle_transactions set price_id='retired-price' where account_id=$1", [accountId]);
    expect((await summary()).transactions[0]).toMatchObject({interval: "yearly", outcome: "failed", invoice_available: false});
    await schema.query("update billing_paddle_transactions set price_id=null,verification=verification-'interval' where account_id=$1", [accountId]);
    expect((await summary()).transactions[0]).toMatchObject({interval: null});
  });
  it("does not redirect to an invoice while payment is unfinished or the provider cannot supply a safe URL", async () => {
    const first = await checkout();
    const transaction = await transactionRecord();
    expect(transaction).toMatchObject({outcome: "pending"});
    expect((await summary()).transactions).toEqual([]);
    const path = `/api/dashboard/billing/transactions/${transaction.id}/invoice`;
    const count = paddle.requests.length;
    expect((await getAsBrowser(api, path, browser)).status).toBe(404);
    expect(paddle.requests).toHaveLength(count);
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const invoicePath = `/transactions/${first.body.transaction_id}/invoice`;
    for (let i = 0; i < 3; i++) paddle.faults.push({path: invoicePath, kind: "unavailable"});
    const unavailable = await getAsBrowser(api, path, browser);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("cache-control")).toBe("no-store");
    expect(unavailable.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await unavailable.text()).toContain("Retry");
    const base = transport();
    api.app.get(PaddleClient).useFixture({send: async request => {
      const response = await base.send(request);
      return new URL(request.url).pathname === invoicePath
        ? {...response, json: <T>() => ({data: {url: "javascript:alert(1)"}} as T)} : response;
    }}, paddle.url);
    const unsafe = await getAsBrowser(api, path, browser);
    expect(unsafe.status).toBe(503);
    expect(unsafe.headers.get("location")).toBeNull();
    expect(await unsafe.text()).not.toContain("javascript:");
  });
  it("opens cancellation only for an owned subscription through the existing protected portal", async () => {
    const first = await checkout();
    const subscriptionId = paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const [owned] = await schema.db.select().from(billingSubscriptions);
    const commonId = owned!.commonSubscriptionId;
    const response = await postAsBrowser(api, "/api/dashboard/billing/portal", browser, {cancel_subscription_id:commonId});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({url:`https://sandbox-customer-portal.paddle.com/cancel-fixture?subscription_id=${subscriptionId}`});
    expect(paddle.requests.at(-1)?.body).toEqual({subscription_ids:[subscriptionId]});
    const foreignAccountId = randomUUID();
    await schema.db.insert(accounts).values({id:foreignAccountId,email:`${foreignAccountId}@example.com`});
    const foreignCommonId = randomUUID();
    await schema.db.insert(accountSubscriptions).values({ id: foreignCommonId, accountId: foreignAccountId, source: "paddle", startsAt: new Date(), indefinite: false, operationId: randomUUID() });
    const foreignSubscriptionId = `sub_${"z".repeat(26)}`;
    await schema.db.insert(billingSubscriptions).values({...owned!,id:foreignSubscriptionId,commonSubscriptionId:foreignCommonId,accountId:foreignAccountId});
    const count = paddle.requests.length;
    const foreign = await postAsBrowser(api, "/api/dashboard/billing/portal", browser, {cancel_subscription_id:foreignCommonId});
    expect(foreign.status).toBe(404);
    expect(paddle.requests).toHaveLength(count);
    const malformed = await postAsBrowser(api, "/api/dashboard/billing/portal", browser, {cancel_subscription_id:"invalid"});
    expect(malformed.status).toBe(400);
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");
    expect((await postAsBrowser(api, "/api/dashboard/billing/portal", browser, {cancel_subscription_id:commonId})).status).toBe(403);
  });
  it("refuses contradictory external subscription ownership without moving another Account's common identity", async () => {
    const first = await checkout(); const providerId = paddle.complete(first.body.transaction_id);
    const foreignAccount = randomUUID(), commonId = randomUUID();
    await schema.db.insert(accounts).values({id: foreignAccount, email: `${foreignAccount}@example.test`});
    await schema.db.insert(accountSubscriptions).values({id: commonId, accountId: foreignAccount, source: "paddle", startsAt: new Date(), indefinite: false, operationId: randomUUID()});
    await schema.db.insert(billingSubscriptions).values({id: providerId, commonSubscriptionId: commonId, accountId: foreignAccount, customerId: `ctm_${"z".repeat(26)}`, environment: "sandbox", status: "active", interval: "monthly", providerUpdatedAt: new Date()});
    await expect(api.app.get(BillingReconciliation).reconcile(accountId)).rejects.toThrow();
    const [retained] = await schema.db.select().from(billingSubscriptions);
    expect(retained).toMatchObject({id: providerId, commonSubscriptionId: commonId, accountId: foreignAccount});
    const response = await getAsBrowser(api, "/api/dashboard/billing", browser);
    expect(await response.json()).toMatchObject({plan: {plan: "free"}, subscriptions: []});
  });
  it("keeps one common transaction UUID through pending, failed collection, checking and verified paid", async () => {
    const first = await checkout();
    const pending = await transactionRecord();
    expect(pending).toMatchObject({id: expect.any(String), source: "paddle", subscription_id: null, outcome: "pending", currency: "USD", purchase_amount: "1000", payable_amount: "1000", collected_amount: "0"});
    expect(pending.id).not.toBe(first.body.transaction_id);
    const transaction = paddle.transactions.get(first.body.transaction_id)!;
    transaction.status = "past_due";
    transaction.payments = [{status: "error", amount: "1000", captured_at: null}];
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions).toEqual([expect.objectContaining({id: pending.id, outcome: "failed", subscription_id: null})]);
    expect((await summary()).plan.plan).toBe("free");
    transaction.status = "paid";
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions).toEqual([]);
    expect(await transactionRecord(pending.id)).toMatchObject({id: pending.id, outcome: "checking"});
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const completed = await summary();
    expect(completed.transactions).toEqual([expect.objectContaining({id: pending.id, outcome: "paid", subscription_id: completed.subscriptions[0].id, collected_amount: "1000"})]);
    expect(completed.plan.plan).toBe("pro");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions[0].id).toBe(pending.id);
  });
  it.each([
    {action:"refund", amount:"400", status:"approved", plan:"pro"},
    {action:"refund", amount:"1000", status:"approved", plan:"free"},
    {action:"refund", amount:"1000", status:"pending_approval", plan:"pro"},
    {action:"refund", amount:"1000", status:"rejected", plan:"pro"},
    {action:"chargeback", amount:"100", status:"approved", plan:"free"},
    {action:"chargeback_warning", amount:"100", status:"approved", plan:"free"},
  ])("keeps original transaction collection separate from $action/$status eligibility", async ({action,amount,status,plan}) => {
    const first = await checkout(); paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const id = (await summary()).transactions[0].id;
    const adjustmentId = paddle.adjustment(first.body.transaction_id, action, amount, status);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const current = await summary();
    expect(current.plan.plan).toBe(plan);
    expect(current.transactions).toEqual([expect.objectContaining({id,outcome:"paid",purchase_amount:"1000",payable_amount:"1000",collected_amount:"1000"})]);
    const [source] = await schema.db.select().from(billingPaddleTransactions);
    expect(source!.verification).toMatchObject({complete_at: expect.any(String), adjustments:[expect.objectContaining({id:adjustmentId,updated_at:expect.any(String),action,status,amount})]});
    expect((await schema.query("select table_name from information_schema.tables where table_schema=current_schema() and table_name in ('billing_payments','billing_adjustments')")).rows).toEqual([]);
    expect(JSON.stringify(current)).not.toContain(adjustmentId);
  });
  it("requires complete uniquely matched reversal evidence and preserves the same original collection", async () => {
    const first = await checkout(); paddle.complete(first.body.transaction_id);
    paddle.adjustment(first.body.transaction_id,"chargeback","100");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const id = (await summary()).transactions[0].id;
    expect((await summary()).plan.plan).toBe("free");
    paddle.adjustment(first.body.transaction_id,"chargeback_reverse","100");
    const transaction = paddle.transactions.get(first.body.transaction_id)!;
    transaction.details.adjusted_totals.subtotal="1000"; transaction.details.adjusted_totals.total="1000";
    paddle.pageSize=1;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect((await summary()).transactions).toEqual([expect.objectContaining({id,outcome:"paid",collected_amount:"1000"})]);
    const prior = (await schema.db.select().from(billingPaddleTransactions))[0]!;
    paddle.adjustments.set(transaction.id,[]);
    await expect(api.app.get(BillingReconciliation).reconcile(accountId)).rejects.toThrow("Previously known adjustment absent");
    expect((await schema.db.select().from(billingPaddleTransactions))[0]!.verification).toEqual(prior.verification);
  });
  it("quarantines ambiguous reversals and refuses stale financial evidence without rewriting collection", async () => {
    const first = await checkout(); paddle.complete(first.body.transaction_id);
    paddle.adjustment(first.body.transaction_id,"chargeback","100");
    paddle.adjustment(first.body.transaction_id,"chargeback","100");
    paddle.adjustment(first.body.transaction_id,"chargeback_reverse","100");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("free");
    expect((await summary()).transactions).toEqual([]);
    expect(await transactionRecord()).toMatchObject({outcome:"checking",collected_amount:"1000"});
    const source = (await schema.db.select().from(billingPaddleTransactions))[0]!;
    paddle.adjustments.get(first.body.transaction_id)![0]!.updated_at="2000-01-01T00:00:00.000Z";
    await expect(api.app.get(BillingReconciliation).reconcile(accountId)).rejects.toThrow("Older authoritative adjustment");
    expect((await schema.db.select().from(billingPaddleTransactions))[0]!.verification).toEqual(source.verification);
  });
  it.each(["refund", "chargeback_warning"])("does not revoke recurring consideration for a tax-only %s", async action => {
    const first=await checkout(); const transaction=paddle.transactions.get(first.body.transaction_id)!;
    Object.assign(transaction.details.line_items[0].totals,{tax:"89",total:"1089"});
    transaction.details.totals.total="1089"; transaction.details.totals.grand_total="1089";
    paddle.complete(transaction.id); const id=paddle.adjustment(transaction.id,action,"0");
    const adjustment=paddle.adjustments.get(transaction.id)!.find(a=>a.id===id)!;
    Object.assign(adjustment.items[0].totals,{tax:"89",total:"89"}); Object.assign(adjustment.totals,{tax:"89",total:"89"});
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect((await summary()).transactions[0]).toMatchObject({outcome:"paid",purchase_amount:"1000",payable_amount:"1089",collected_amount:"1089"});
  });
  it("does not restore disputed Pro from an incomplete provider adjustment fetch", async () => {
    const first=await checkout(); paddle.complete(first.body.transaction_id); paddle.adjustment(first.body.transaction_id,"chargeback","100");
    await api.app.get(BillingReconciliation).reconcile(accountId); expect((await summary()).plan.plan).toBe("free");
    const source=(await schema.db.select().from(billingPaddleTransactions))[0]!;
    paddle.adjustment(first.body.transaction_id,"chargeback_reverse","100");
    Object.assign(paddle.transactions.get(first.body.transaction_id)!.details.adjusted_totals,{subtotal:"1000",total:"1000"});
    paddle.pageSize=1; const base=transport();
    api.app.get(PaddleClient).useFixture({send:request=>{
      const url=new URL(request.url);
      if(url.pathname==="/adjustments" && url.searchParams.has("after")) paddle.faults.push({path:"/adjustments",kind:"unavailable"});
      return base.send(request);
    }},paddle.url);
    try {
      await expect(api.app.get(BillingReconciliation).reconcile(accountId)).rejects.toThrow();
      expect((await summary()).plan.plan).toBe("free");
      expect((await schema.db.select().from(billingPaddleTransactions))[0]!.verification).toEqual(source.verification);
    } finally {api.app.get(PaddleClient).useFixture(base,paddle.url);}
    await schema.query("update billing_operations set lease_until=now()-interval '1 second' where account_id=$1 and action='reconcile-pass'",[accountId]);
    await api.app.get(BillingReconciliation).reconcile(accountId); expect((await summary()).plan.plan).toBe("pro");
  });
  it("keeps original collection currency honest when later provider currency contradicts the trusted purchase", async () => {
    const first=await checkout(); paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId); const id=(await summary()).transactions[0].id;
    const transaction=paddle.transactions.get(first.body.transaction_id)!;
    transaction.currency_code="EUR"; transaction.details.totals.currency_code="EUR"; transaction.details.adjusted_totals.currency_code="EUR";
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("free");
    expect((await summary()).transactions).toEqual([]);
    expect(await transactionRecord(id)).toMatchObject({id,outcome:"checking",currency:"USD",purchase_amount:"1000",payable_amount:"1000",collected_amount:"1000"});
  });
  it("keeps the reserved identity and complete verification when reconciliation sees a create before its response returns", async () => {
    const base=transport(); let release!:()=>void; const gate=new Promise<void>(resolve=>release=resolve);
    let entered!:()=>void; const seen=new Promise<void>(resolve=>entered=resolve);
    api.app.get(PaddleClient).useFixture({send:async request=>{
      const response=await base.send(request);
      if(request.method==="POST" && new URL(request.url).pathname==="/transactions") {entered(); await gate;}
      return response;
    }},paddle.url);
    const creating=checkout(); await seen;
    const reserved=await transactionRecord();
    const transaction=[...paddle.transactions.values()].at(-1)!;
    paddle.complete(transaction.id); const adjustmentId=paddle.adjustment(transaction.id,"refund","1000");
    try {
      await api.app.get(BillingReconciliation).reconcile(accountId);
      expect((await summary()).transactions).toEqual([expect.objectContaining({id:reserved.id})]);
      expect((await summary()).plan.plan).toBe("free");
    } finally {release(); await creating; api.app.get(PaddleClient).useFixture(base,paddle.url);}
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions).toEqual([expect.objectContaining({id:reserved.id,collected_amount:"1000"})]);
    expect((await summary()).plan.plan).toBe("free");
    const source=(await schema.db.select().from(billingPaddleTransactions))[0]!;
    expect(source.verification.adjustments).toEqual([expect.objectContaining({id:adjustmentId,amount:"1000"})]);
    expect(paddle.requests.filter(r=>r.method==="POST" && r.path==="/transactions")).toHaveLength(1);
  });
  it("does not bind another customer's provider response to an owned transaction", async () => {
    const base=transport();
    api.app.get(PaddleClient).useFixture({send:async request=>{
      const response=await base.send(request);
      if(request.method!=="POST" || new URL(request.url).pathname!=="/transactions") return response;
      const body=response.json() as {data:Record<string,unknown>}; body.data.customer_id=`ctm_${"z".repeat(26)}`;
      return {...response,json:<T>()=>body as T};
    }},paddle.url);
    const first=await checkout(); expect(first.status).toBe(409);
    const current=await summary(); expect(current.plan.plan).toBe("free");
    expect(current.checkout).toMatchObject({state:"unresolved",transaction_id:null});
    expect(current.transactions).toEqual([]);
    expect(await transactionRecord()).toMatchObject({outcome:"checking",collected_amount:null});
    expect((await schema.db.select().from(billingPaddleTransactions))).toEqual([]);
    const id=(await transactionRecord()).id;
    api.app.get(PaddleClient).useFixture(base,paddle.url); await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions).toEqual([]);
    expect(await transactionRecord(id)).toMatchObject({id,outcome:"pending"});
  });
  it("refuses a bound customer from another provider environment before any provider I/O", async () => {
    await checkout(); const before=paddle.requests.length; const config=api.app.get(ConfigService).config.billing;
    Object.assign(config,{environment:"live"});
    try { expect((await checkout()).status).toBe(409); expect(paddle.requests).toHaveLength(before); }
    finally {Object.assign(config,{environment:"sandbox"});}
  });
  it("returns availability failure rather than empty financial history when local common facts cannot be read", async () => {
    await checkout(); const before=await summary(); const requests=paddle.requests.length;
    await schema.query("alter table billing_transactions rename to unavailable_transactions");
    try {
      const response=await getAsBrowser(api,"/api/dashboard/billing",browser);
      expect(response.status).toBe(503); expect(await response.json()).toMatchObject({error:"internal_error"});
    } finally {await schema.query("alter table unavailable_transactions rename to billing_transactions");}
    expect((await summary()).transactions).toEqual(before.transactions);
    expect(paddle.requests).toHaveLength(requests);
  });
  it("migrates original money and selected financial verification before retiring legacy child tables", async () => {
    const first = await checkout(); paddle.complete(first.body.transaction_id);
    paddle.adjustment(first.body.transaction_id,"refund","400");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const before = await summary();
    const [source] = await schema.db.select().from(billingPaddleTransactions);
    const independent = ["accounts","vaults","connections","credentials","devices","manifest_files","account_subscriptions","billing_subscriptions","billing_operations","billing_audit","billing_inbox","billing_renewal_clocks","retired_billing_identities"];
    const snapshot = async () => Promise.all(independent.map(async table => (await schema.query(`select row_to_json(t) as value from ${table} t order by row_to_json(t)::text`)).rows));
    const unchanged = await snapshot();
    const checkoutBefore = (await schema.query("select to_jsonb(t)-'source'-'common_transaction_id' as value from billing_checkouts t")).rows;
    const legacy = readFileSync(join(MIGRATIONS_FOLDER,"0039_billing_platform_access.sql"),"utf8");
    const legacyFinancialDdl = legacy.split("--> statement-breakpoint").filter(statement =>
      /CREATE TABLE "billing_(payments|adjustments)"|ALTER TABLE "billing_(payments|adjustments)"|CREATE UNIQUE INDEX "billing_(payment|adjustment)_external_key"/.test(statement)).join("\n");
    const restoreLegacy = legacyFinancialDdl + `
      insert into billing_payments (id,environment,account_id,customer_id,subscription_id,origin,item_id,price_id,currency,consideration,payable,captured,period_start,period_end,eligible,unresolved,adjustment_digest,provider_updated_at,revision)
      select p.id,p.environment,p.account_id,p.customer_id,p.subscription_id,p.origin,p.item_id,p.price_id,t.currency,t.purchase_amount,t.payable_amount,t.collected_amount,p.period_start,p.period_end,p.eligible,p.unresolved,p.adjustment_digest,p.provider_updated_at,p.revision from billing_paddle_transactions p join billing_transactions t on t.id=p.common_transaction_id;
      insert into billing_adjustments (id,environment,account_id,transaction_id,action,status,currency,item_id,amount,tax,provider_updated_at,unresolved)
      select a->>'id',p.environment,p.account_id,p.id,a->>'action',a->>'status',a->>'currency',a->>'item_id',(a->>'amount')::bigint,(a->>'tax')::bigint,(a->>'updated_at')::timestamptz,(a->>'unresolved')::boolean from billing_paddle_transactions p,jsonb_array_elements(p.verification->'adjustments') a;
      drop table billing_paddle_transactions;
      alter table billing_checkouts drop column common_transaction_id cascade;
      alter table billing_checkouts drop column source cascade;
      drop table billing_transactions;
    `;
    const migration = readFileSync(join(MIGRATIONS_FOLDER,"0044_common_billing_transactions.sql"),"utf8");
    await expect(schema.db.transaction(async tx => {
      await tx.execute(sql.raw(restoreLegacy));
      await tx.execute(sql`update billing_adjustments set transaction_id='unmapped-fixture'`);
      await tx.execute(sql.raw(migration));
    })).rejects.toThrow();
    expect(await snapshot()).toEqual(unchanged);
    expect((await schema.db.select().from(billingPaddleTransactions))[0]).toEqual(source);
    await schema.db.transaction(async tx => {
      await tx.execute(sql.raw(restoreLegacy));
      await tx.execute(sql.raw(migration));
      // 0052 adds a column to the table 0044 just recreated; without it every later test in this file
      // reads a billing_transactions the app no longer has.
      await tx.execute(sql.raw(readFileSync(join(MIGRATIONS_FOLDER,"0052_loops_payment_announced.sql"),"utf8")));
    });
    expect(await snapshot()).toEqual(unchanged);
    expect((await schema.query("select to_jsonb(t)-'source'-'common_transaction_id' as value from billing_checkouts t")).rows).toEqual(checkoutBefore);
    const after = await summary();
    expect({...after.plan,server_time:null}).toEqual({...before.plan,server_time:null});
    expect(after.transactions).toEqual([]);
    expect(await transactionRecord()).toMatchObject({outcome:"checking",purchase_amount:"1000",payable_amount:"1000",collected_amount:"1000",subscription_id:before.transactions[0].subscription_id});
    const [mapped] = await schema.db.select().from(billingPaddleTransactions);
    expect(mapped).toMatchObject({id:source!.id,accountId:source!.accountId,environment:source!.environment,customerId:source!.customerId,subscriptionId:source!.subscriptionId,itemId:source!.itemId,priceId:source!.priceId,periodStart:source!.periodStart,periodEnd:source!.periodEnd,eligible:source!.eligible,unresolved:source!.unresolved,adjustmentDigest:source!.adjustmentDigest,providerUpdatedAt:source!.providerUpdatedAt,revision:source!.revision,providerStatus:"unknown"});
    const normalize = (a: (typeof billingPaddleTransactions.$inferSelect)["verification"]["adjustments"][number]) => ({...a,updated_at:new Date(a.updated_at).toISOString()});
    expect(mapped!.verification.adjustments.map(normalize)).toEqual(source!.verification.adjustments.map(normalize));
    expect(mapped!.verification.complete_at).not.toBeNull();
    expect((await schema.query("select table_name from information_schema.tables where table_schema=current_schema() and table_name in ('billing_payments','billing_adjustments')")).rows).toEqual([]);
    const id=(await transactionRecord()).id;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).transactions).toEqual([expect.objectContaining({id,outcome:"paid",collected_amount:"1000"})]);
    expect(paddle.requests.filter(r=>r.path.endsWith("/cancel"))).toEqual([]);
  });
  it("returns only the owner's current-environment transaction history with exact amounts", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const original = (await summary()).transactions;
    expect(original).toEqual([expect.objectContaining({id:expect.any(String),currency:"USD",purchase_amount:"1000",payable_amount:"1000",collected_amount:"1000",outcome:"paid"})]);
    expect(original[0].id).not.toBe(first.body.transaction_id);
    const foreignId = randomUUID();
    await schema.db.insert(accounts).values({id:foreignId,email:`${foreignId}@example.com`});
    const [payment] = await schema.db.select().from(billingPaddleTransactions);
    const [common] = await schema.db.select().from(billingTransactions);
    for (const [suffix, owner, environment] of [["other", foreignId, "sandbox"], ["live", accountId, "live"]] as const) {
      const id = randomUUID();
      await schema.db.insert(billingTransactions).values({...common!, id, accountId: owner, subscriptionId: null});
      await schema.db.insert(billingPaddleTransactions).values({...payment!, id: `${payment!.id}-${suffix}`, accountId: owner, environment, commonTransactionId: id});
    }
    expect((await summary()).transactions).toEqual(original);
  });
  it("hides only zero-value payment-method changes before limiting history and retains their records", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const [payment] = await schema.db.select().from(billingPaddleTransactions);
    const [common] = await schema.db.select().from(billingTransactions);
    const visible = [common!.id];
    for (const [index, origin, payableAmount, collectedAmount] of [
      ...Array.from({length: 50}, (_, i) => [i, "subscription_payment_method_change", 0n, 0n] as const),
      [50, "api", 0n, 0n], [51, "subscription_payment_method_change", 100n, 0n], [52, "subscription_payment_method_change", 0n, 100n],
    ] as const) {
      const id = randomUUID();
      await schema.db.insert(billingTransactions).values({...common!, id, purchaseAmount: 0n, payableAmount, collectedAmount, updatedAt: new Date("2099-01-01T00:00:00Z")});
      await schema.db.insert(billingPaddleTransactions).values({...payment!, id: `fixture-${index}`, commonTransactionId: id, origin});
      if (index >= 50) visible.push(id);
    }
    const requests = paddle.requests.length;
    expect((await summary()).transactions.map((transaction: {id:string}) => transaction.id).sort()).toEqual(visible.sort());
    expect(paddle.requests).toHaveLength(requests);
    expect((await schema.db.select().from(billingPaddleTransactions))).toHaveLength(54);
  });
  it("filters hidden outcomes before limiting history so newer attempts cannot displace payments", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const [common] = await schema.db.select().from(billingTransactions);
    const [provider] = await schema.db.select().from(billingPaddleTransactions);
    const failedId = randomUUID();
    for (const [index, outcome] of [...Array.from({length: 50}, (_, i) => [i, "canceled"] as const), [50, "pending"], [51, "checking"], [52, "failed"]] as const) {
      const id = outcome === "failed" ? failedId : randomUUID();
      await schema.db.insert(billingTransactions).values({...common!, id, outcome,
        createdAt: new Date("2099-01-01T00:00:00Z"), updatedAt: new Date("2000-01-01T00:00:00Z")});
      await schema.db.insert(billingPaddleTransactions).values({...provider!, id: `history-${index}`, commonTransactionId: id});
    }
    const requests = paddle.requests.length;
    expect((await summary()).transactions).toEqual([
      expect.objectContaining({id: failedId, outcome: "failed"}),
      expect.objectContaining({id: common!.id, outcome: "paid"}),
    ]);
    expect(paddle.requests).toHaveLength(requests);
    expect(await schema.db.select().from(billingTransactions)).toHaveLength(54);
  });
  it("deletes only after every paginated subscription cancellation verifies, then refuses late events", async () => {
    const first = await checkout();
    const sub = paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    paddle.pageSize = 1;
    const source = paddle.subscriptions.get(sub)!;
    for (let i = 1; i <= 2; i++)
      paddle.subscriptions.set(`sub_${String(i + 99).padStart(26, "0")}`, {
        ...source,
        id: `sub_${String(i + 99).padStart(26, "0")}`,
      });
    const { email } = (await schema.query<{ email: string }>("select email from accounts")).rows[0]!;
    // Asked from another connection at the moment Loops is called: zero rows means the delete had committed.
    let accountsLeftAtCall: number | undefined;
    loopsDeleted.mockImplementationOnce(async () => {
      accountsLeftAtCall = (await schema.query("select id from accounts")).rows.length;
    });
    const deletion = await op("delete-account");
    expect(deletion.exitCode).toBe(0);
    expect(loopsDeleted.mock.calls).toEqual([[{ accountId, email }]]);
    expect(accountsLeftAtCall).toBe(0);
    expect(
      [...paddle.subscriptions.values()]
        .filter((s) => s.customer_id === source.customer_id)
        .every((s) => s.status === "canceled"),
    ).toBe(true);
    expect((await schema.query("select * from accounts")).rows).toEqual([]);
    expect(
      (await schema.query("select * from retired_billing_identities")).rows
        .length,
    ).toBeGreaterThan(3);
  });
  it("accepts the cancellation DTO, removes owner reconciliation and preserves durable housekeeping", async () => {
    const first = await checkout();
    const response = await postAsBrowser(
      api,
      "/api/dashboard/billing/checkout/cancel",
      browser,
      { attempt_id: first.body.attempt_id },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ state: "canceled" });
    const removed = await postAsBrowser(api, "/api/dashboard/billing/reconcile", browser, {});
    expect(removed.status).toBe(404);
    await expect(
      api.app.get(BillingService).requestReconciliation(accountId),
    ).resolves.toBeUndefined();
  });
  it("rejects missing pagination or a foreign next page rather than treating deletion discovery as complete", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const base = transport();
    let mode = "missing";
    api.app.get(PaddleClient).useFixture(
      {
        send: async (request) => {
          const response = await base.send(request);
          if (new URL(request.url).pathname !== "/subscriptions")
            return response;
          const data = response.json() as Record<string, unknown>;
          if (mode === "missing") delete data.meta;
          else
            data.meta = {
              pagination: {
                has_more: true,
                next: "https://foreign.invalid/page",
              },
            };
          return { ...response, json: <T>() => data as T };
        },
      },
      paddle.url,
    );
    const request = {
      action: "delete-account",
      accountId,
      operationId: randomUUID(),
      actor: "local-operator",
      reason: "Malformed discovery acceptance",
    };
    expect(
      (await api.app.get(BillingOperatorService).execute(request)).exitCode,
    ).toBe(3);
    mode = "foreign-next-page";
    expect(
      (await api.app.get(BillingOperatorService).execute(request)).exitCode,
    ).toBe(3);
    expect((await schema.query("select id from accounts")).rows).toHaveLength(
      1,
    );
    expect(
      paddle.requests.filter(
        (r) => r.method === "POST" && r.path.endsWith("/cancel"),
      ),
    ).toHaveLength(0);
  });
  it("recovers a lost subscription cancellation response after failed verification without another POST", async () => {
    const first = await checkout();
    const subId = paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const base = transport();
    let lose = true;
    let failRead = true;
    api.app.get(PaddleClient).useFixture(
      {
        send: async (request) => {
          const path = new URL(request.url).pathname;
          if (
            path === `/subscriptions/${subId}/cancel` &&
            request.method === "POST" &&
            lose
          ) {
            lose = false;
            paddle.faults.push({ path, kind: "lose_response" });
          }
          if (path === `/subscriptions/${subId}` && failRead)
            throw new PaddleUnavailable(false, 429, 1);
          return base.send(request);
        },
      },
      paddle.url,
    );
    const request = {
      action: "delete-account",
      accountId,
      operationId: randomUUID(),
      actor: "local-operator",
      reason: "Lost cancel acceptance",
    };
    expect(
      (await api.app.get(BillingOperatorService).execute(request)).exitCode,
    ).toBe(3);
    expect((await schema.query("select id from accounts")).rows).toHaveLength(
      1,
    );
    failRead = false;
    expect(
      (await api.app.get(BillingOperatorService).execute(request)).exitCode,
    ).toBe(0);
    expect(
      paddle.requests.filter(
        (r) =>
          r.method === "POST" && r.path === `/subscriptions/${subId}/cancel`,
      ),
    ).toHaveLength(1);
  });
  it("resumes selected partial transaction pages under its lease and clears provider caches on deletion", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    paddle.pageSize = 1;
    const t = paddle.transactions.get(first.body.transaction_id)!;
    t.custom_data.email = "must-not-persist@example.com";
    t.custom_data.card = { number: "must-not-persist" };
    const other = structuredClone(t);
    other.id = `txn_${"z".repeat(26)}`;
    other.origin = "subscription_payment_method_change";
    paddle.transactions.set(other.id, other);
    const base = transport();
    let fail = true;
    api.app.get(PaddleClient).useFixture(
      {
        send: async (request) => {
          const url = new URL(request.url);
          if (
            url.pathname === "/transactions" &&
            url.searchParams.get("after") === "1" &&
            fail
          )
            throw new PaddleUnavailable(false, 429, 1);
          return base.send(request);
        },
      },
      paddle.url,
    );
    await expect(
      api.app.get(BillingReconciliation).reconcile(accountId),
    ).rejects.toBeInstanceOf(PaddleUnavailable);
    const rows = (
      await schema.query<{ result: Record<string, unknown> }>(
        "select result from billing_operations where action='reconcile-pass'",
      )
    ).rows;
    expect(JSON.stringify(rows)).toContain("facts_hash");
    expect(JSON.stringify(rows)).not.toContain("must-not-persist");
    const count = paddle.requests.filter(
      (r) =>
        r.method === "GET" &&
        r.path.startsWith("/transactions?") &&
        !r.path.includes("after="),
    ).length;
    // A live lease refuses a second safe-reader job before any additional provider I/O.
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect(
      paddle.requests.filter(
        (r) =>
          r.method === "GET" &&
          r.path.startsWith("/transactions?") &&
          !r.path.includes("after="),
      ).length,
    ).toBe(count);
    fail = false;
    await schema.query(
      "update billing_operations set lease_until=now()-interval '1 second' where action='reconcile-pass'",
    );
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect(
      paddle.requests.filter(
        (r) =>
          r.method === "GET" &&
          r.path.startsWith("/transactions?") &&
          !r.path.includes("after="),
      ).length,
    ).toBe(count);
    expect((await summary()).plan.plan).toBe("pro");
    // Retained operational results are scrubbed even if a failed pass left selected page data.
    await schema.query(
      "update billing_operations set result='{\"pages\":{\"test\":[]}}'::jsonb where action='reconcile-pass'",
    );
    expect((await op("delete-account")).exitCode).toBe(0);
    expect(
      JSON.stringify(
        (await schema.query("select result from billing_operations")).rows,
      ),
    ).not.toContain("pages");
  });
  it("retains the Account when final discovery finds a new billable subscription", async () => {
    const first = await checkout();
    const subId = paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const base = transport();
    let lists = 0;
    api.app.get(PaddleClient).useFixture(
      {
        send: async (request) => {
          if (
            new URL(request.url).pathname === "/subscriptions" &&
            ++lists === 2
          ) {
            const fresh = structuredClone(paddle.subscriptions.get(subId)!);
            fresh.id = `sub_${"x".repeat(26)}`;
            fresh.status = "active";
            paddle.subscriptions.set(fresh.id, fresh);
          }
          return base.send(request);
        },
      },
      paddle.url,
    );
    const outcome = await op("delete-account");
    expect(outcome.exitCode).toBe(3);
    expect(outcome.result.stage).toBe("final_discovery");
    expect((await schema.query("select id from accounts")).rows).toHaveLength(
      1,
    );
    expect(loopsDeleted).not.toHaveBeenCalled();
  });
  it("holds the deployment budget until response handling finishes and refuses a third concurrent request", async () => {
    const base = transport();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    api.app.get(PaddleClient).useFixture(
      {
        send: async (request) => {
          entered++;
          await gate;
          return base.send(request);
        },
      },
      paddle.url,
    );
    const client = api.app.get(PaddleClient);
    const first = client.request("GET", `/products/${paddle.productId}`);
    const second = client.request("GET", `/products/${paddle.productId}`);
    for (let i = 0; i < 100 && entered < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(entered).toBe(2);
    await expect(
      client.request("GET", `/products/${paddle.productId}`),
    ).rejects.toMatchObject({ status: 429 });
    expect(entered).toBe(2);
    release();
    await Promise.all([first, second]);
  });
  it("refuses an equal-version financial snapshot that changes during stable readback", async () => {
    const first = await checkout();
    paddle.complete(first.body.transaction_id);
    const base = transport();
    api.app.get(PaddleClient).useFixture(
      {
        send: async (request) => {
          const response = await base.send(request);
          if (
            new URL(request.url).pathname !==
            `/transactions/${first.body.transaction_id}`
          )
            return response;
          const payload = response.json() as { data: Record<string, any> };
          payload.data.details.adjusted_totals.currency_code = "EUR";
          return { ...response, json: <T>() => payload as T };
        },
      },
      paddle.url,
    );
    await expect(
      api.app.get(BillingReconciliation).reconcile(accountId),
    ).rejects.toThrow("Financial facts changed");
    expect((await summary()).plan.plan).toBe("free");
    expect(
      (await schema.query("select * from billing_paddle_transactions where eligible")).rows,
    ).toHaveLength(0);
  });
  it("fences a reconciliation when an operator changes checkout association during provider reads", async () => {
    const first = await checkout();
    const subId = paddle.complete(first.body.transaction_id);
    const base = transport();
    let changed = false;
    api.app.get(PaddleClient).useFixture(
      {
        send: async (request) => {
          const response = await base.send(request);
          if (
            !changed &&
            new URL(request.url).pathname === `/subscriptions/${subId}`
          ) {
            changed = true;
            expect(
              (
                await op("resolve-checkout", {
                  attemptId: first.body.attempt_id,
                  transactionId: first.body.transaction_id,
                  evidence: "provider-reviewed:local-fence-case",
                })
              ).exitCode,
            ).toBe(0);
          }
          return response;
        },
      },
      paddle.url,
    );
    await expect(
      api.app.get(BillingReconciliation).reconcile(accountId),
    ).rejects.toThrow("checkout facts changed");
    expect(
      (await schema.query("select * from billing_paddle_transactions where eligible")).rows,
    ).toHaveLength(0);
    expect((await summary()).plan.plan).toBe("free");
  });
});
