import { sessionVaultOf } from "../support/sign-in.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { BillingSummaryWire } from "@moat8/contract";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import { PaddleClient } from "../../src/modules/billing/paddle.js";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { BillingReconciliation } from "../../src/modules/billing/billing.reconciliation.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakePaddle, type FakePaddle } from "../support/fake-paddle.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, getAsBrowser, postAsBrowser, signInThroughGoogle, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type BrowserCredentials, type TestApi } from "../support/sign-in.js";

describeIntegration("Verified past-due to manual operator transition", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, google: FakeGoogle, paddle: FakePaddle, browser: BrowserCredentials, accountId: string;
  let afterCancel: (() => void | Promise<void>) | undefined;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    paddle = await startFakePaddle();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    Object.assign(api.app.get(ConfigService).config.billing, {
      environment: "sandbox", purchasesEnabled: true, apiKey: "local-fixture-key", clientToken: "test_local", webhookSecret: "local-platform-secret",
      productId: paddle.productId, monthlyPriceId: paddle.monthlyPriceId, yearlyPriceId: paddle.yearlyPriceId, paymentPageUrl: "https://sandbox.example.test/app/billing/pay",
    });
    const transport = new FetchHttpTransport({ allowedHosts: [new URL(paddle.url).host], allowedOrigin: paddle.url, authorize: request => request, defaultTimeoutMs: 1000, maxResponseBytes: 2 * 1024 * 1024 });
    api.app.get(PaddleClient).useFixture({send: request => {
      const response = transport.send(request);
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/cancel") && afterCancel) {
        const hook = afterCancel; afterCancel = undefined;
        return response.finally(hook);
      }
      return response;
    }}, paddle.url);
  });
  beforeEach(async () => {
    api.resetRegistrationLimit();
    afterCancel = undefined;
    paddle.requests.length = 0; paddle.faults.length = 0; paddle.pageSize = 200;
    paddle.customers.clear(); paddle.transactions.clear(); paddle.subscriptions.clear(); paddle.adjustments.clear(); paddle.history.clear();
    const uid = randomUUID();
    const signed = await signInThroughGoogle({ api, google, identity: { sub: uid, email: `${uid}@example.com` } });
    browser = { session: signed.sessionCookie!, csrf: signed.csrfCookie, vault: await sessionVaultOf(api, signed.sessionCookie!) };
    accountId = (await schema.query<{ id: string }>("select id from accounts")).rows[0]!.id;
  });
  afterAll(async () => { await api?.close(); await google?.close(); await paddle?.close(); });
  afterEach(() => vi.useRealTimers());
  const deadline = () => new Date(Date.now() + 2 * 86_400_000).toISOString();
  const command = (extras: Record<string, unknown> = {}) => ({ action: "past-due-to-manual", accountId, operationId: randomUUID(), actor: "local-operator", reason: "Manual transition acceptance", ...extras });
  const execute = (request: unknown) => api.app.get(BillingOperatorService).execute(request);
  const summary = async () => {
    const response = await getAsBrowser(api, "/api/dashboard/billing", browser);
    expect(response.status).toBe(200);
    return await response.json() as BillingSummaryWire;
  };
  const pastDue = async () => {
    const response = await postAsBrowser(api, "/api/dashboard/billing/checkout", browser, { interval: "monthly" });
    expect(response.status).toBe(200);
    const purchase = await response.json() as {transaction_id: string};
    const end = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const start = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const providerId = paddle.complete(purchase.transaction_id, { starts_at: start, ends_at: end });
    paddle.subscriptions.get(providerId)!.status = "past_due";
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const id = (await summary()).subscriptions.find(s => s.source === "paddle")!.id;
    return {id, providerId, transactionId: purchase.transaction_id};
  };
  it("verifies cancellation before one audited finite manual subscription and immutable replay", async () => {
    const {id, providerId} = await pastDue();
    const until = deadline();
    const request = command({subscriptionId: id, until, evidence: "case:past-due"});
    const outcome = await execute(request);
    expect(outcome.exitCode).toBe(0);
    expect(paddle.subscriptions.get(providerId)!.status).toBe("canceled");
    expect(await summary()).toMatchObject({plan: {plan: "pro"}, subscriptions: expect.arrayContaining([expect.objectContaining({id: outcome.result.subscription_id, source: "manual", expires_at: until})])});
    expect(await execute(request)).toEqual(outcome);
    expect(await execute({...request, reason: "changed"})).toMatchObject({exitCode: 2, result: {state: "conflict"}});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toHaveLength(1);
    const phases = (await schema.query<{result: string}>("select result from billing_audit where operation_id=$1", [request.operationId])).rows.map(r=>r.result);
    expect(phases).toEqual(expect.arrayContaining(["checks_started", "cancel_started", "verification_started", "issuance_verified", "succeeded"]));
  });
  it.each(["active", "paused"])("refuses %s without canceling or issuing manual", async status => {
    const {id, providerId} = await pastDue();
    paddle.subscriptions.get(providerId)!.status = status;
    expect(await execute(command({subscriptionId: id, indefinite: true}))).toMatchObject({exitCode: 2});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
  });
  it("refuses paid coverage despite past_due status", async () => {
    const {id, transactionId} = await pastDue();
    const t = paddle.transactions.get(transactionId)!;
    t.billing_period = {starts_at: new Date(Date.now()-1000).toISOString(), ends_at: deadline()};
    expect(await execute(command({subscriptionId: id, indefinite: true}))).toMatchObject({exitCode: 2});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
  });
  it("issues guarded indefinite manual for an already canceled relationship without POST", async () => {
    const {id, providerId} = await pastDue();
    paddle.subscriptions.get(providerId)!.status = "canceled";
    const outcome = await execute(command({subscriptionId: id, indefinite: true}));
    expect(outcome.exitCode).toBe(0);
    expect(await summary()).toMatchObject({plan: {plan: "pro", effective_until: null}, subscriptions: expect.arrayContaining([expect.objectContaining({id: outcome.result.subscription_id, source: "manual", indefinite: true, expires_at: null})])});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
  });
  it("recovers lost cancellation response after an unavailable readback without repeating POST or issuance", async () => {
    const {id, providerId} = await pastDue();
    const request = command({subscriptionId: id, until: deadline()});
    paddle.faults.push({path: `/subscriptions/${providerId}/cancel`, kind: "lose_response"});
    afterCancel = () => { for (let i = 0; i < 3; i++) paddle.faults.push({path: "/subscriptions", kind: "unavailable"}); };
    expect(await execute(request)).toMatchObject({exitCode: 3, result: {state: "unresolved"}});
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
    const outcome = await execute(request); expect(outcome.exitCode).toBe(0);
    expect(await execute(request)).toEqual(outcome);
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toHaveLength(1);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toHaveLength(1);
  });
  it("keeps ambiguous cancellation pending and never retries the mutation", async () => {
    const {id, providerId} = await pastDue();
    const request = command({subscriptionId: id, indefinite: true});
    paddle.faults.push({path: `/subscriptions/${providerId}/cancel`, kind: "unavailable"});
    expect(await execute(request)).toMatchObject({exitCode: 3});
    expect(await execute(request)).toMatchObject({exitCode: 3});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toHaveLength(1);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
    paddle.subscriptions.get(providerId)!.status = "canceled";
    expect(await execute(request)).toMatchObject({exitCode: 0});
  });
  const renewal = (transactionId: string, providerId: string) => {
    const id = "txn_00000000000000000000999999";
    const t = structuredClone(paddle.transactions.get(transactionId)!);
    Object.assign(t, {id, origin: "subscription_recurring", custom_data: null, subscription_id: providerId, status: "past_due", payments: [], billing_period: {starts_at: new Date(Date.now()-1000).toISOString(), ends_at: deadline()}});
    t.details.totals.balance = t.details.totals.grand_total;
    paddle.transactions.set(id, t);
    return id;
  };
  it("retains payment discovered before issuance for operator review without manual", async () => {
    const {id, providerId, transactionId} = await pastDue();
    const renewalId = renewal(transactionId, providerId);
    afterCancel = () => {
      const t = paddle.transactions.get(renewalId)!;
      t.status = "completed"; t.details.totals.balance = "0";
      t.payments = [{status: "captured", amount: t.details.totals.grand_total, captured_at: new Date().toISOString()}];
      t.updated_at = new Date().toISOString();
    };
    const request = command({subscriptionId: id, indefinite: true});
    expect(await execute(request)).toMatchObject({exitCode: 2, result: {state: "operator_review"}});
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
    expect((await summary()).transactions).toEqual(expect.arrayContaining([expect.objectContaining({outcome: "paid", collected_amount: "1000"})]));
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toHaveLength(1);
  });
  it.each(["expiry", "revoke"])("retains a late paid operator case without Paddle resurrection after manual %s", async end => {
    const {id, providerId, transactionId} = await pastDue();
    const until = deadline();
    const request = command({subscriptionId: id, until});
    const outcome = await execute(request); expect(outcome.exitCode).toBe(0);
    const renewalId = renewal(transactionId, providerId);
    const t = paddle.transactions.get(renewalId)!;
    t.status = "completed"; t.details.totals.balance = "0";
    t.payments = [{status: "captured", amount: t.details.totals.grand_total, captured_at: new Date().toISOString()}];
    paddle.subscriptions.get(providerId)!.status = "active";
    paddle.subscriptions.get(providerId)!.current_billing_period = t.billing_period;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const current = await summary();
    expect(current.plan.plan).toBe("pro");
    expect(current.transactions).toEqual(expect.arrayContaining([expect.objectContaining({outcome: "paid"})]));
    expect(current.subscriptions.find(s => s.id === id)).toMatchObject({source: "paddle", status: "canceled", eligible_period_end: null, grace_deadline: null});
    expect((await schema.query("select * from billing_audit where operation_id=$1 and action='past-due-late-payment'", [request.operationId])).rows).toHaveLength(1);
    expect(await execute(request)).toEqual(outcome);
    if (end === "revoke") {
      expect(await execute(command({action: "revoke", grantId: outcome.result.grant_id}))).toMatchObject({exitCode: 0});
    } else { vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(Date.parse(until)); }
    expect((await summary()).plan.plan).toBe("free");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("free");
    expect((await schema.query("select * from billing_audit where operation_id=$1 and action='past-due-late-payment'", [request.operationId])).rows).toHaveLength(1);
  });
  it("fences a stale claimant after lease expiry and returns the one recorded issuance", async () => {
    const {id} = await pastDue();
    const request = command({subscriptionId: id, indefinite: true});
    let seen!: () => void, release!: () => void;
    const canceled = new Promise<void>(resolve => {seen = resolve;});
    const resume = new Promise<void>(resolve => {release = resolve;});
    afterCancel = async () => { seen(); await resume; };
    const first = execute(request);
    await canceled;
    try {
      expect(await execute(request)).toMatchObject({exitCode: 3});
      await schema.query("update billing_operations set lease_until=now()-interval '1 second' where id=$1", [request.operationId]);
      const recovered = await execute(request); expect(recovered.exitCode).toBe(0);
      release();
      expect(await first).toEqual(recovered);
      expect(await execute(request)).toEqual(recovered);
    } finally { release(); await first; }
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toHaveLength(1);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toHaveLength(1);
  });
  it("rechecks local generation after provider IO and resumes the same cancellation intent", async () => {
    const {id} = await pastDue();
    const request = command({subscriptionId: id, indefinite: true});
    afterCancel = async () => { await schema.query("update billing_accounts set generation=generation+1 where account_id=$1", [accountId]); };
    expect(await execute(request)).toMatchObject({exitCode: 3});
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
    expect(await execute(request)).toMatchObject({exitCode: 0});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toHaveLength(1);
  });
  it("refuses an unowned subscription UUID and clears its refused operation reservation", async () => {
    await pastDue();
    const request = command({subscriptionId: randomUUID(), indefinite: true});
    expect(await execute(request)).toMatchObject({exitCode: 2});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
    expect((await schema.query<{phase: string}>("select phase from billing_operations where id=$1", [request.operationId])).rows[0]!.phase).toBe("refused");
  });
  it("refuses an expired finite term without leaving a live operation reservation", async () => {
    const {id} = await pastDue();
    const request = command({subscriptionId: id, until: new Date(Date.now()-1000).toISOString()});
    expect(await execute(request)).toMatchObject({exitCode: 2});
    expect((await schema.query<{phase: string}>("select phase from billing_operations where id=$1", [request.operationId])).rows[0]!.phase).toBe("refused");
  });
  it.each(["checkout", "unknown operation"])("refuses competing %s before cancellation", async kind => {
    const {id} = await pastDue();
    if (kind === "checkout") await schema.query("update billing_checkouts set state='unresolved' where account_id=$1", [accountId]);
    else await schema.query("insert into billing_operations (id,account_id,environment,action,request_hash,actor,reason,phase,correlation) values ($1,$2,'sandbox','checkout','fixture','operator','unknown create','transaction_unknown',$3)", [randomUUID(),accountId,randomUUID()]);
    expect(await execute(command({subscriptionId: id, indefinite: true}))).toMatchObject({exitCode: 2});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
  });
  it("keeps missing previously verified adjustment evidence unresolved before cancellation", async () => {
    const {id, transactionId} = await pastDue();
    paddle.adjustment(transactionId, "refund", "100");
    await api.app.get(BillingReconciliation).reconcile(accountId);
    paddle.adjustments.set(transactionId, []);
    expect(await execute(command({subscriptionId: id, indefinite: true}))).toMatchObject({exitCode: 3});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
  });
  it("rejects cross-environment customer binding before provider IO", async () => {
    const {id} = await pastDue();
    await schema.query("update billing_customers set environment='live' where account_id=$1", [accountId]);
    paddle.requests.length = 0;
    expect(await execute(command({subscriptionId: id, indefinite: true}))).toMatchObject({exitCode: 2});
    expect(paddle.requests).toEqual([]);
  });
  it("does not treat a verified zero method-change transaction as paid coverage", async () => {
    const {id, transactionId} = await pastDue();
    const t = structuredClone(paddle.transactions.get(transactionId)!);
    Object.assign(t, {id: "txn_00000000000000000000888888", origin: "subscription_payment_method_change", custom_data: null, billing_period: null, payments: []});
    Object.assign(t.details.totals, {total: "0", grand_total: "0", balance: "0"});
    Object.assign(t.details.line_items[0].totals, {subtotal: "0", total: "0"});
    Object.assign(t.details.adjusted_totals, {subtotal: "0", total: "0"});
    paddle.transactions.set(t.id, t);
    expect(await execute(command({subscriptionId: id, indefinite: true}))).toMatchObject({exitCode: 0});
    expect((await summary()).transactions).toHaveLength(1);
  });
  it("retains an operator case for late captured money with unresolved financial details", async () => {
    const {id, providerId, transactionId} = await pastDue();
    const request = command({subscriptionId: id, indefinite: true});
    expect(await execute(request)).toMatchObject({exitCode: 0});
    const renewalId = renewal(transactionId, providerId);
    const t = paddle.transactions.get(renewalId)!;
    t.status = "completed"; t.details.totals.balance = "0";
    t.payments = [{status: "captured", amount: "1000", captured_at: new Date().toISOString()}];
    t.details.line_items[0].totals.total = "999";
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).plan.plan).toBe("pro");
    expect((await schema.query("select outcome,collected_amount from billing_transactions where account_id=$1 and outcome='checking'", [accountId])).rows).toEqual([expect.objectContaining({outcome: "checking", collected_amount: "1000"})]);
    expect((await summary()).transactions.every((transaction: {outcome: string}) => ["paid", "failed"].includes(transaction.outcome))).toBe(true);
    expect((await schema.query("select * from billing_audit where operation_id=$1 and action='past-due-late-payment'", [request.operationId])).rows).toHaveLength(1);
  });
  it("refuses contradictory canceled financial status with captured funds before cancellation", async () => {
    const {id, transactionId} = await pastDue();
    const t = paddle.transactions.get(transactionId)!;
    t.status = "canceled";
    expect(await execute(command({subscriptionId: id, indefinite: true}))).toMatchObject({exitCode: 2});
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
    expect((await summary()).subscriptions.filter(s => s.source === "manual")).toEqual([]);
  });
  it.each([
    {indefinite: true},
    {subscriptionId: "sub_00000000000000000000000000", indefinite: true},
    {subscriptionId: randomUUID(), indefinite: true, until: "2099-01-01T00:00:00.000Z"},
    {subscriptionId: randomUUID(), indefinite: true, attemptId: randomUUID()},
    {subscriptionId: randomUUID(), indefinite: true, reason: " "},
  ])("rejects invalid transition arguments before any provider effects %j", async extras => {
    expect(await execute(command(extras))).toMatchObject({exitCode: 2, result: {state: "invalid"}});
    expect(paddle.requests).toEqual([]);
  });
});
