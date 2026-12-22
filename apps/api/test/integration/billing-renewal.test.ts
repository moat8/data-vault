import { sessionVaultOf } from "../support/sign-in.js";
import { billingSummaryResponseSchema, quotaSelectionResponseSchema } from "@moat8/contract";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import { PaddleClient } from "../../src/modules/billing/paddle.js";
import { BillingReconciliation } from "../../src/modules/billing/billing.reconciliation.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aTestPlugin } from "../support/source-plugin.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakePaddle, type FakePaddle } from "../support/fake-paddle.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, getAsBrowser, postAsBrowser, signInThroughGoogle, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, type BrowserCredentials } from "../support/sign-in.js";

const day = 86400_000;
const iso = (time: number) => new Date(time).toISOString();
describeIntegration("normalized payment periods and bounded renewal access", () => {
  const schema = useIntegrationSchema();
  let api: TestApi; let google: FakeGoogle; let paddle: FakePaddle; let browser: BrowserCredentials; let accountId: string;
  let initialId: string; let subscriptionId: string; let boundary: number;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    paddle = await startFakePaddle();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    Object.assign(api.app.get(ConfigService).config.billing, { environment: "sandbox", purchasesEnabled: true, apiKey: "local-fixture", clientToken: "test_local", productId: paddle.productId, monthlyPriceId: paddle.monthlyPriceId, yearlyPriceId: paddle.yearlyPriceId, paymentPageUrl: "https://sandbox.example.test/app/billing/pay" });
    api.app.get(PaddleClient).useFixture(new FetchHttpTransport({ allowedHosts: [new URL(paddle.url).host], allowedOrigin: paddle.url, authorize: r => r, defaultTimeoutMs: 1000, maxResponseBytes: 2 * 1024 * 1024 }), paddle.url);
  });
  beforeEach(async () => {
    api.resetRegistrationLimit();
    const uid = randomUUID();
    const signed = await signInThroughGoogle({ api, google, identity: { sub: uid, email: `${uid}@example.com` } });
    browser = { session: signed.sessionCookie!, csrf: signed.csrfCookie, vault: await sessionVaultOf(api, signed.sessionCookie!) };
    // These tests move the billing clock across several cycles, independently of Session expiry.
    await schema.query("update sessions set expires_at = now() + interval '120 days'");
    accountId = (await schema.query<{ id: string }>("select id from accounts")).rows[0]!.id;
    const response = await postAsBrowser(api, "/api/dashboard/billing/checkout", browser, { interval: "monthly" });
    expect(response.status).toBe(200);
    initialId = ((await response.json()) as { transaction_id: string }).transaction_id;
    boundary = Date.now() + day;
    subscriptionId = paddle.complete(initialId, { starts_at: iso(boundary - 30 * day), ends_at: iso(boundary) });
    await reconcile();
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => { await api?.close(); await google?.close(); await paddle?.close(); });
  const reconcile = () => api.app.get(BillingReconciliation).reconcile(accountId);
  const summary = async () => (await (await getAsBrowser(api, "/api/dashboard/billing", browser)).json()) as { plan: { plan: string; effective_until: string | null }; subscriptions: { eligible_period_end: string | null; grace_deadline: string | null }[]; checkout: { state: string } };
  const at = (time: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(time); };
  const recurring = (start: number, end: number, status = "past_due") => {
    const transaction = structuredClone(paddle.transactions.get(initialId)!);
    transaction.id = `txn_${randomUUID().replaceAll("-", "").slice(0, 26)}`;
    Object.assign(transaction, { origin: "subscription_recurring", status, billing_period: { starts_at: iso(start), ends_at: iso(end) }, custom_data: null, payments: status === "completed" ? [{ status: "captured", amount: "1000", captured_at: new Date().toISOString() }] : [] });
    transaction.details.totals.balance = status === "completed" ? "0" : "1000";
    paddle.transactions.set(transaction.id, transaction);
    Object.assign(paddle.subscriptions.get(subscriptionId)!, { status: status === "completed" ? "active" : "past_due", current_billing_period: transaction.billing_period });
    return transaction;
  };
  it("keeps one owned common UUID across repeated payment verification and reconciliation", async () => {
    const first = billingSummaryResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/billing", browser)).json());
    expect(first.subscriptions).toHaveLength(1);
    expect(first.subscriptions[0]).toMatchObject({id: expect.any(String), source: "paddle", plan: "pro", indefinite: false});
    expect(first.subscriptions[0]!.id).not.toBe(subscriptionId);
    await reconcile(); await reconcile();
    const retry = billingSummaryResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/billing", browser)).json());
    expect(retry.subscriptions).toEqual(first.subscriptions);
  });
  it("never supplies current Pro or fresh grace from a cycle first paid after it completely expired", async () => {
    const debt = recurring(boundary, boundary + 30 * day);
    await reconcile();
    at(boundary + 31 * day);
    Object.assign(debt, { status: "completed", payments: [{ status: "captured", amount: "1000", captured_at: new Date().toISOString() }] });
    debt.details.totals.balance = "0";
    paddle.subscriptions.get(subscriptionId)!.status = "active";
    await reconcile();
    expect((await summary()).plan.plan).toBe("free");
    await reconcile();
    expect((await summary()).plan.plan).toBe("free");
  });
  it("expires unknown renewal grace locally at B+72h even if no scheduler ever runs again", async () => {
    at(boundary);
    expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: iso(boundary + 3 * day)});
    vi.setSystemTime(boundary + 3 * day);
    expect((await summary()).plan.plan).toBe("free");
  });
  it("uses the earliest linked A and never resets it on later history or retries", async () => {
    const debt = recurring(boundary, boundary + 30 * day);
    const history = paddle.history.get(subscriptionId)!;
    history.push({ id: "earliest-failure", subscription_id: subscriptionId, occurred_at: iso(boundary - 3600_000), detail: { action: "subscription_past_due", transaction_id: debt.id } });
    await reconcile();
    const deadline = iso(boundary + 3 * day - 3600_000);
    expect((await summary()).subscriptions[0]!.grace_deadline).toBe(deadline);
    history.splice(1, 1, { id: "later-failure", subscription_id: subscriptionId, occurred_at: iso(boundary + 3600_000), detail: { action: "subscription_past_due", transaction_id: debt.id } });
    await reconcile();
    expect((await summary()).subscriptions[0]!.grace_deadline).toBe(deadline);
    at(boundary + 3 * day - 3600_000);
    expect((await summary()).plan.plan).toBe("free");
  });
  it("caps unknown-to-known history and scheduled cancellation without stacking windows", async () => {
    const debt = recurring(boundary, boundary + 30 * day);
    await reconcile();
    expect((await summary()).subscriptions[0]!.grace_deadline).toBe(iso(boundary + 3 * day));
    paddle.history.get(subscriptionId)!.push({ id: "late-observed-failure", subscription_id: subscriptionId, occurred_at: iso(boundary + day), detail: { action: "subscription_past_due", transaction_id: debt.id } });
    paddle.subscriptions.get(subscriptionId)!.scheduled_change = { action: "cancel", effective_at: iso(boundary + day / 2) };
    await reconcile();
    expect((await summary()).subscriptions[0]!.grace_deadline).toBe(iso(boundary + day / 2));
  });
  it("restores the same debt's original paid period without using a moved admin period", async () => {
    const debt = recurring(boundary, boundary + 30 * day);
    await reconcile();
    Object.assign(debt, { status: "completed", payments: [{ status: "captured", amount: "1000", captured_at: new Date().toISOString() }] });
    debt.details.totals.balance = "0";
    Object.assign(paddle.subscriptions.get(subscriptionId)!, { status: "active", current_billing_period: { starts_at: iso(boundary + 5 * day), ends_at: iso(boundary + 40 * day) } });
    await reconcile();
    expect((await summary()).subscriptions[0]!.eligible_period_end).toBe(iso(boundary + 30 * day));
    at(boundary + 31 * day);
    expect((await summary()).subscriptions[0]!.eligible_period_end).toBe(iso(boundary + 30 * day));
    expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: iso(boundary + 33 * day)});
  });
  it("does not let a zero-value method update extend access", async () => {
    const change = recurring(boundary, boundary + 365 * day, "completed");
    change.origin = "subscription_payment_method_change";
    change.payments = [{ status: "captured", amount: "0", captured_at: new Date().toISOString() }];
    change.details.totals.grand_total = "0";
    await reconcile();
    expect((await summary()).subscriptions[0]!.eligible_period_end).toBe(iso(boundary));
  });
  it("verifies a previously known recurring transaction omitted from a listing before changing current Pro", async () => {
    const paid = recurring(boundary, boundary + 30 * day, "completed"); await reconcile(); at(boundary + day);
    const base = new FetchHttpTransport({allowedHosts:[new URL(paddle.url).host],allowedOrigin:paddle.url,authorize:r=>r,defaultTimeoutMs:1000,maxResponseBytes:2*1024*1024});
    api.app.get(PaddleClient).useFixture({send:async request=>{
      const response=await base.send(request);
      if(new URL(request.url).pathname!=="/transactions") return response;
      const body=response.json() as {data:{id:string}[]}; body.data=body.data.filter(t=>t.id!==paid.id);
      return {...response,json:<T>()=>body as T};
    }},paddle.url);
    try { await reconcile(); expect((await summary()).plan).toMatchObject({plan:"pro",effective_until:iso(boundary+30*day)}); }
    finally { api.app.get(PaddleClient).useFixture(base,paddle.url); }
  });
  it("keeps a later independent paid period when an older recurring payment is disputed", async () => {
    const historical = recurring(boundary, boundary + 30 * day, "completed");
    await reconcile();
    const current = recurring(boundary + 30 * day, boundary + 60 * day, "completed");
    paddle.adjustment(historical.id, "chargeback", "100");
    await reconcile();
    at(boundary + 31 * day);
    expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: current.billing_period.ends_at});
  });
  it("keeps the current paid cycle available when a future cycle is already captured", async () => {
    recurring(boundary, boundary + 30 * day, "completed");
    await reconcile();
    expect((await summary()).plan.plan).toBe("pro");
  });
  it.each(["canceled", "paused"])("ends paid/grace Pro immediately when provider %s takes effect", async (status) => {
    at(boundary + day);
    expect((await summary()).plan.plan).toBe("pro");
    paddle.subscriptions.get(subscriptionId)!.status = status;
    await reconcile();
    expect((await summary()).plan.plan).toBe("free");
    expect((await summary()).subscriptions[0]!.grace_deadline).toBeNull();
  });
  it("never restores a terminal cancellation on later financial readback", async () => {
    paddle.subscriptions.get(subscriptionId)!.status = "canceled";
    await reconcile();
    paddle.subscriptions.get(subscriptionId)!.status = "active";
    await reconcile();
    expect((await summary()).plan.plan).toBe("free");
  });
  it("keeps an initial payment with no authoritative original period pending and gives no grace", async () => {
    paddle.transactions.get(initialId)!.billing_period = null;
    paddle.subscriptions.get(subscriptionId)!.current_billing_period = null;
    paddle.history.set(subscriptionId, []);
    await reconcile();
    expect((await summary()).plan.plan).toBe("free");
    expect((await summary()).subscriptions[0]!.grace_deadline).toBeNull();
  });
});

describeIntegration("verified purchase through renewal and one-time Free selection", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, google: FakeGoogle, paddle: FakePaddle;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    paddle = await startFakePaddle();
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    api.app.get(SourceRegistry).register(aTestPlugin());
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    Object.assign(api.app.get(ConfigService).config.billing, {environment: "sandbox", purchasesEnabled: true,
      apiKey: "local-fixture", clientToken: "test_local", productId: paddle.productId, monthlyPriceId: paddle.monthlyPriceId,
      yearlyPriceId: paddle.yearlyPriceId, paymentPageUrl: "https://sandbox.example.test/app/billing/pay"});
    api.app.get(PaddleClient).useFixture(new FetchHttpTransport({allowedHosts: [new URL(paddle.url).host], allowedOrigin: paddle.url,
      authorize: r => r, defaultTimeoutMs: 1000, maxResponseBytes: 2 * 1024 * 1024}), paddle.url);
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {await api?.close(); await google?.close(); await paddle?.close();});

  it.each(["monthly", "yearly"] as const)("retains data across %s purchase, original-cycle recovery, grace expiry and selection", async interval => {
    api.resetRegistrationLimit();
    const uid = randomUUID();
    const person = await createTestAccount({api, google, schema, identity: {sub: uid, email: `${uid}@example.test`}});
    await schema.query("update sessions set expires_at = now() + interval '800 days'");
    const summary = async () => billingSummaryResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/billing", person.browser)).json());
    const reconcile = () => api.app.get(BillingReconciliation).reconcile(person.accountId);
    const at = (time: number) => {vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(time);};
    expect((await summary()).plan).toMatchObject({plan: "free", connection_limit: 3, connection_usage: 0});
    const checkout = await postAsBrowser(api, "/api/dashboard/billing/checkout", person.browser, {interval});
    expect(checkout.status).toBe(200);
    const transactionId = (await checkout.json() as {transaction_id: string}).transaction_id;
    await reconcile();
    expect((await summary()).plan.plan).toBe("free");
    const cycle = (interval === "monthly" ? 30 : 365) * day, boundary = Date.now() + cycle;
    const subscriptionId = paddle.complete(transactionId, {starts_at: iso(boundary - cycle), ends_at: iso(boundary)});
    await reconcile();
    const commonId = (await summary()).subscriptions[0]!.id;
    expect((await summary()).plan.plan).toBe("pro");

    const lifecycle = api.app.get(ConnectionLifecycleService), ids: string[] = [];
    for (let index = 0; index < 4; index++) {
      const connection = await lifecycle.beginConnect(person.scope, {sourceType: "test-source", typedName: `Notes ${index}`, config: {folder: `kept-${index}`}});
      await lifecycle.completeConnect(person.scope, connection.id, {providerAccountId: randomUUID(), credentialOwnerId: null,
        accountName: null, nameEntersPath: false, credential: {kind: "apiKey", secret: JSON.stringify({accessToken: `synthetic-${index}`})}});
      ids.push(connection.id);
    }
    await api.app.get(RefreshService).readConnection(person.scope, ids[0]!, new Date(), {afterConnect: true});
    const retained = async () => ({
      connections: (await schema.query("select id, vault_id, config, state, connected_at, provider_account_id from connections order by id")).rows,
      credentials: (await schema.query("select * from credentials order by id")).rows,
      manifest: (await schema.query("select id, path, content_hash from manifest_files order by id")).rows,
      devices: (await schema.query("select * from devices order by id")).rows,
    });
    const before = await retained();
    expect(before.manifest.length).toBeGreaterThan(0);
    expect((await summary()).plan).toMatchObject({plan: "pro", connection_usage: 4, over_limit: false});

    const debt = structuredClone(paddle.transactions.get(transactionId)!);
    Object.assign(debt, {id: `txn_${randomUUID().replaceAll("-", "").slice(0, 26)}`, origin: "subscription_recurring", status: "past_due",
      billing_period: {starts_at: iso(boundary), ends_at: iso(boundary + cycle)}, created_at: iso(boundary), updated_at: iso(boundary), custom_data: null, payments: []});
    debt.details.totals.balance = debt.details.totals.grand_total;
    paddle.transactions.set(debt.id, debt);
    Object.assign(paddle.subscriptions.get(subscriptionId)!, {status: "past_due", current_billing_period: debt.billing_period, updated_at: iso(boundary)});
    at(boundary); await reconcile();
    expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: iso(boundary + 3 * day)});
    at(boundary + day);
    Object.assign(debt, {status: "completed", updated_at: iso(boundary + day), payments: [{status: "captured", amount: debt.details.totals.grand_total, captured_at: iso(boundary + day)}]});
    debt.details.totals.balance = "0";
    Object.assign(paddle.subscriptions.get(subscriptionId)!, {status: "active", updated_at: iso(boundary + day), current_billing_period: {starts_at: iso(boundary + 5 * day), ends_at: iso(boundary + cycle + 5 * day)}});
    await reconcile(); await reconcile();
    expect((await summary()).subscriptions).toHaveLength(1);
    expect((await summary()).subscriptions[0]).toMatchObject({id: commonId, eligible_period_end: iso(boundary + cycle)});
    at(boundary + cycle);
    expect((await summary()).plan).toMatchObject({plan: "pro", effective_until: iso(boundary + cycle + 3 * day)});
    at(boundary + cycle + 3 * day);
    expect((await summary()).plan).toMatchObject({plan: "free", connection_usage: 4, over_limit: true});
    const path = "/api/dashboard/connections/quota-selection";
    const choice = quotaSelectionResponseSchema.parse(await (await getAsBrowser(api, path, person.browser)).json());
    expect(choice.state).toBe("required");
    const body = {fingerprint: choice.fingerprint, selected_ids: ids.slice(0, 3)};
    for (let retry = 0; retry < 2; retry++) {
      const selected = await postAsBrowser(api, path, person.browser, body);
      expect(selected.status).toBe(200);
      expect(quotaSelectionResponseSchema.parse(await selected.json())).toMatchObject({state: "confirmed", plan: {plan: "free", connection_usage: 3, over_limit: false}});
    }
    expect((await postAsBrowser(api, path, person.browser, {...body, selected_ids: ids.slice(1)})).status).toBe(409);
    expect((await schema.query("select id from connections where tariff_paused=true")).rows).toEqual([{id: ids[3]}]);
    expect(await retained()).toEqual(before);
    expect((await summary()).subscriptions).toHaveLength(1);
  });
});
