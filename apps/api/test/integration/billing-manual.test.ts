import { sessionVaultOf } from "../support/sign-in.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { MIGRATIONS_FOLDER } from "../../src/platform/db/migrate.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { BillingSummaryWire } from "@moat8/contract";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import { PaddleClient } from "../../src/modules/billing/paddle.js";
import { BillingOperatorService, type BillingOperatorOutcome } from "../../src/modules/billing/billing-operator.service.js";
import { BillingReconciliation } from "../../src/modules/billing/billing.reconciliation.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakePaddle, type FakePaddle } from "../support/fake-paddle.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, getAsBrowser, postAsBrowser, signInThroughGoogle, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type BrowserCredentials, type TestApi } from "../support/sign-in.js";

describeIntegration("Manual access operator commands with local billing obligations", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, google: FakeGoogle, paddle: FakePaddle, browser: BrowserCredentials, accountId: string;
  let loseCancelResponse = false;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    paddle = await startFakePaddle();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    Object.assign(api.app.get(ConfigService).config.billing, {
      environment: "sandbox", purchasesEnabled: true, apiKey: "local-fixture-key", clientToken: "test_local", webhookSecret: "local-platform-secret",
      productId: paddle.productId, monthlyPriceId: paddle.monthlyPriceId, yearlyPriceId: paddle.yearlyPriceId, paymentPageUrl: "https://sandbox.example.test/app/billing/pay",
    });
    const transport = new FetchHttpTransport({ allowedHosts: [new URL(paddle.url).host], allowedOrigin: paddle.url, authorize: request => request, defaultTimeoutMs: 1000, maxResponseBytes: 2 * 1024 * 1024 });
    api.app.get(PaddleClient).useFixture({ send: request => {
      if (loseCancelResponse && request.method === "PATCH") {
        loseCancelResponse = false;
        paddle.faults.push({ path: new URL(request.url).pathname, kind: "lose_response" });
      }
      return transport.send(request);
    } }, paddle.url);
  });
  beforeEach(async () => {
    api.resetRegistrationLimit();
    loseCancelResponse = false;
    paddle.requests.length = 0; paddle.faults.length = 0; paddle.pageSize = 200;
    paddle.customers.clear(); paddle.transactions.clear(); paddle.subscriptions.clear(); paddle.adjustments.clear(); paddle.history.clear();
    const uid = randomUUID();
    const signed = await signInThroughGoogle({ api, google, identity: { sub: uid, email: `${uid}@example.com` } });
    browser = { session: signed.sessionCookie!, csrf: signed.csrfCookie, vault: await sessionVaultOf(api, signed.sessionCookie!) };
    accountId = (await schema.query<{ id: string }>("select id from accounts")).rows[0]!.id;
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => { await api?.close(); await google?.close(); await paddle?.close(); });
  const deadline = (days = 2) => new Date(Date.now() + days * 86_400_000).toISOString();
  const command = (action: string, extras: Record<string, unknown> = {}) => ({ action, accountId, operationId: randomUUID(), actor: "local-operator", reason: "Manual access acceptance", ...extras });
  const execute = (request: unknown) => api.app.get(BillingOperatorService).execute(request);
  const op = (action: string, extras: Record<string, unknown> = {}) => execute(command(action, extras));
  const grantId = (outcome: BillingOperatorOutcome): string => {
    expect(outcome.exitCode).toBe(0);
    if (typeof outcome.result.grant_id !== "string") throw new Error("Successful grant did not return its identity");
    return outcome.result.grant_id;
  };
  const summary = async () => {
    const response = await getAsBrowser(api, "/api/dashboard/billing", browser);
    expect(response.status).toBe(200);
    return await response.json() as BillingSummaryWire;
  };
  const checkout = async () => {
    const response = await postAsBrowser(api, "/api/dashboard/billing/checkout", browser, { interval: "monthly" });
    return { status: response.status, body: await response.json() as { transaction_id: string; attempt_id: string; state: string } };
  };

  it("issues a finite grant and exposes its exact deadline through the owner summary", async () => {
    const until = deadline(); const id = grantId(await op("grant", { until }));
    expect(await summary()).toMatchObject({ plan: { plan: "pro", effective_until: until }, subscriptions: [{ id, expires_at: until, indefinite: false, manual: { revoked_at: null } }] });
    expect((await summary()).subscriptions).toEqual([expect.objectContaining({ id, source: "manual", plan: "pro", starts_at: expect.any(String), expires_at: until, indefinite: false, manual: { revoked_at: null } })]);
    expect((await summary()).subscriptions[0]).not.toHaveProperty("interval");
    expect(paddle.requests).toEqual([]);
  });
  it("grants through the CLI by email and duration, and replays with the resolved IDs and deadline", async () => {
    await schema.query("update accounts set email=$1 where id=$2", ["Owner@Example.com", accountId]);
    const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["apps/api/dist/main.billing-ops.js", ...args], {
      env: {...process.env, BILLING_ENVIRONMENT: "off"}, timeout: 10_000,
    });
    const before = Date.now();
    const {stdout, stderr} = await cli("grant", "--email", " OWNER@example.COM ", "--reason", "Direct contract", "--duration", "2w");
    const outcome = JSON.parse(stdout.trim().split("\n").at(-1)!) as {operation_id: string; actor: string; account_id: string; subscription_id: string; until: string};
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(stderr).not.toMatch(/VendoredWorkerCheck|DeprecationWarning/);
    expect(outcome.account_id).toBe(accountId);
    expect(stderr).toContain(outcome.operation_id);
    expect(stderr).toContain(outcome.actor);
    expect(stderr).toContain(outcome.until);
    expect(Date.parse(outcome.until)).toBeGreaterThanOrEqual(before + 14 * 86_400_000);
    expect(Date.parse(outcome.until)).toBeLessThanOrEqual(Date.now() + 14 * 86_400_000);
    expect((await summary()).subscriptions).toEqual([expect.objectContaining({id: outcome.subscription_id, expires_at: outcome.until, indefinite: false})]);
    expect((await schema.query("select account_id, actor from billing_operations where id=$1", [outcome.operation_id])).rows)
      .toEqual([{account_id: accountId, actor: outcome.actor}]);
    const retry = ["grant", "--account", accountId, "--operation", outcome.operation_id, "--actor", outcome.actor, "--until", outcome.until];
    expect(JSON.parse((await cli(...retry, "--reason", "Direct contract")).stdout.trim().split("\n").at(-1)!)).toEqual(outcome);
    await expect(cli(...retry, "--reason", "Changed reason")).rejects.toMatchObject({code: 2, stdout: expect.stringContaining('"state":"conflict"')});
    expect((await schema.query("select id from account_subscriptions")).rows).toHaveLength(1);
    expect(paddle.requests).toEqual([]);
  });
  it("refuses an unknown CLI email without creating billing operations", async () => {
    await expect(promisify(execFile)(process.execPath, ["apps/api/dist/main.billing-ops.js", "grant", "--email", "missing@example.com", "--reason", "Direct contract", "--indefinite"], {
      env: {...process.env, BILLING_ENVIRONMENT: "off"}, timeout: 10_000,
    })).rejects.toMatchObject({code: 2, stdout: expect.stringContaining('"message":"Account email not found"')});
    expect((await schema.query("select id from billing_operations")).rows).toEqual([]);
    expect((await schema.query("select id from account_subscriptions")).rows).toEqual([]);
    expect(paddle.requests).toEqual([]);
  });
  it("records the manual basis and supporting reference durably without payment or invoice facts", async () => {
    const until = deadline(); const request = command("grant", { until, evidence: "case:contract-42" });
    const before = Date.now(); const outcome = await execute(request); const id = grantId(outcome);
    expect(outcome.result).toMatchObject({ subscription_id: id, term: { starts_at: expect.any(String), expires_at: until, indefinite: false, revoked_at: null }, recorded_at: expect.any(String) });
    expect(Date.parse(String(outcome.result.recorded_at))).toBeGreaterThanOrEqual(before);
    const operations = await schema.query<{ actor: string; reason: string; account_id: string; evidence: string }>("select actor,reason,account_id,evidence from billing_operations where id=$1", [request.operationId]);
    expect(operations.rows).toEqual([{ actor: "local-operator", reason: "Manual access acceptance", account_id: accountId, evidence: "case:contract-42" }]);
    expect((await schema.query("select * from billing_transactions")).rows).toEqual([]);
    expect(await execute({...request, evidence: "case:changed"})).toMatchObject({exitCode: 2, result: {state: "conflict"}});
    await op("extend", { grantId: id, until: deadline(4) });
    expect(await execute(request)).toEqual(outcome);
  });
  it("uses exact half-open server UTC boundaries for manual terms without grace", async () => {
    const until = deadline(); const id = grantId(await op("grant", {until}));
    const subscription = (await summary()).subscriptions.find(s => s.id === id)!;
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(Date.parse(subscription.starts_at) - 1);
    expect((await summary()).plan.plan).toBe("free");
    vi.setSystemTime(Date.parse(subscription.starts_at));
    expect((await summary()).plan.plan).toBe("pro");
    vi.setSystemTime(Date.parse(until) - 1);
    expect((await summary()).plan.plan).toBe("pro");
    vi.setSystemTime(Date.parse(until));
    expect((await summary()).plan.plan).toBe("free");
  });
  it("migrates populated manual/Paddle history without changing terms, financial facts or recovery references", async () => {
    const until = deadline(); const manualId = grantId(await op("grant", {until}));
    const manualBefore = await summary();
    const uid = randomUUID();
    const signed = await signInThroughGoogle({api, google, identity: {sub: uid, email: `${uid}@example.test`}});
    const paidBrowser = {session: signed.sessionCookie!, csrf: signed.csrfCookie, vault: await sessionVaultOf(api, signed.sessionCookie!)};
    const paidAccount = (await schema.query<{id: string}>("select id from accounts where email=$1", [`${uid}@example.test`])).rows[0]!.id;
    const purchase = await postAsBrowser(api, "/api/dashboard/billing/checkout", paidBrowser, {interval: "monthly"});
    const {transaction_id} = await purchase.json() as {transaction_id: string};
    const providerId = paddle.complete(transaction_id);
    await api.app.get(BillingReconciliation).reconcile(paidAccount);
    const paidBefore = await (await getAsBrowser(api, "/api/dashboard/billing", paidBrowser)).json() as BillingSummaryWire;
    await schema.query("insert into billing_renewal_clocks (environment,transaction_id,subscription_id,account_id,boundary,deadline,evidence) values ('sandbox',$1,$2,$3,now(),now()+interval '72 hours','confirmed_cycle_boundary')", [transaction_id,providerId,paidAccount]);
    await schema.query("insert into billing_inbox (event_id,environment,event_type,occurred_at,entity_id,digest,phase) values ('fixture-event','sandbox','subscription.updated',now(),$1,'fixture-digest','pending')", [providerId]);
    await schema.query("insert into retired_billing_identities (environment,external_id,operation_id) values ('sandbox','fixture-retired',$1)", [randomUUID()]);
    const tables = ["accounts","vaults","connections","credentials","devices","manifest_files","billing_customers","billing_operations","billing_audit","billing_checkouts","billing_transactions","billing_paddle_transactions","billing_inbox","billing_renewal_clocks","retired_billing_identities"];
    const snapshot = async () => Promise.all(tables.map(async table => (await schema.query(`select row_to_json(t) as value from ${table} t order by row_to_json(t)::text`)).rows));
    const manualTerms = (await schema.query("select id,account_id,starts_at,expires_at,indefinite,revoked_at,operation_id from account_subscriptions where source='manual' order by id")).rows;
    const preserved = await snapshot();
    const providerBefore = (await schema.query("select to_jsonb(t)-'common_subscription_id'-'source' as value from billing_subscriptions t")).rows;
    const restoreOldShape = `
      alter table billing_transactions drop constraint billing_transaction_owned_subscription_fk;
      alter table billing_subscriptions drop column common_subscription_id cascade;
      alter table billing_subscriptions drop column source cascade;
      delete from account_subscriptions where source='paddle';
      alter table account_subscriptions drop column source cascade;
      alter table account_subscriptions drop column plan cascade;
      alter table account_subscriptions drop column created_at;
      alter table account_subscriptions drop column last_operation_id;
      alter table account_subscriptions add constraint billing_grant_deadline check ((indefinite and expires_at is null) or (not indefinite and expires_at > starts_at));
      alter table account_subscriptions rename constraint account_subscriptions_account_id_accounts_id_fk to billing_manual_grants_account_id_accounts_id_fk;
      alter table account_subscriptions rename to billing_manual_grants;
    `;
    const migration = readFileSync(join(MIGRATIONS_FOLDER, "0042_common_account_subscriptions.sql"), "utf8");
    // An ownership gap aborts the migration transaction rather than discarding provider history.
    await expect(schema.db.transaction(async tx => {
      await tx.execute(sql.raw(restoreOldShape));
      await tx.execute(sql`update billing_customers set customer_id='conflicting-fixture' where account_id=${paidAccount}`);
      await tx.execute(sql.raw(migration));
    })).rejects.toThrow();
    expect(await snapshot()).toEqual(preserved);
    await schema.db.transaction(async tx => {
      await tx.execute(sql.raw(restoreOldShape));
      await tx.execute(sql.raw(migration));
      await tx.execute(sql`update billing_transactions t set subscription_id=s.common_subscription_id from billing_paddle_transactions p join billing_subscriptions s on s.id=p.subscription_id and s.environment=p.environment and s.account_id=p.account_id where t.id=p.common_transaction_id`);
      await tx.execute(sql`alter table billing_transactions add constraint billing_transaction_owned_subscription_fk foreign key (subscription_id,account_id,source) references account_subscriptions(id,account_id,source)`);
    });
    const afterPreserved = await snapshot();
    // 0042 creates the legacy provider common UUID once; later003 references follow that mapping.
    const transactionsIndex = tables.indexOf("billing_transactions");
    expect(afterPreserved.filter((_, i) => i !== transactionsIndex)).toEqual(preserved.filter((_, i) => i !== transactionsIndex));
    expect((await schema.query("select id,account_id,starts_at,expires_at,indefinite,revoked_at,operation_id from account_subscriptions where source='manual' order by id")).rows).toEqual(manualTerms);
    expect((await schema.query("select to_jsonb(t)-'common_subscription_id'-'source' as value from billing_subscriptions t")).rows).toEqual(providerBefore);
    const after = await summary();
    expect(after.subscriptions.map(({created_at: _created, ...term}) => term)).toEqual(manualBefore.subscriptions.map(({created_at: _created, ...term}) => term));
    expect(after.subscriptions).toEqual([expect.objectContaining({id: manualId, source: "manual", indefinite: false, expires_at: until})]);
    expect({...after.plan, server_time: null}).toEqual({...manualBefore.plan, server_time: null});
    const paidAfter = await (await getAsBrowser(api, "/api/dashboard/billing", paidBrowser)).json() as BillingSummaryWire;
    expect({...paidAfter.plan, server_time: null}).toEqual({...paidBefore.plan, server_time: null});
    const commonId = paidAfter.subscriptions[0]!.id;
    expect(commonId).not.toBe(providerId);
    await api.app.get(BillingReconciliation).reconcile(paidAccount);
    expect((await (await getAsBrowser(api, "/api/dashboard/billing", paidBrowser)).json() as BillingSummaryWire).subscriptions[0]!.id).toBe(commonId);
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
  });
  it("issues indefinite access and keeps replay of the same operation append-only and idempotent", async () => {
    const request = command("grant", { indefinite: true });
    const first = await execute(request), second = await execute(request);
    expect(second).toEqual(first);
    expect(await summary()).toMatchObject({ plan: { plan: "pro", effective_until: null }, subscriptions: [{ indefinite: true, expires_at: null }] });
    expect((await schema.query("select * from account_subscriptions where source = 'manual'")).rows).toHaveLength(1);
    const audit = await schema.query<{ result: string }>("select result from billing_audit where operation_id = $1 order by created_at", [request.operationId]);
    expect(audit.rows.map(row => row.result)).toEqual(["reserved", "succeeded"]);
  });
  it("extends in place, reports equal extension as noop, and refuses shortening", async () => {
    const until = deadline(), id = grantId(await op("grant", { until }));
    expect((await op("extend", { grantId: id, until })).result.state).toBe("noop");
    expect((await op("extend", { grantId: id, until: deadline(1) })).exitCode).toBe(2);
    const later = deadline(4);
    expect((await op("extend", { grantId: id, until: later })).exitCode).toBe(0);
    expect((await summary()).subscriptions).toEqual([expect.objectContaining({ id, expires_at: later })]);
  });
  it("restarts an expired finite grant at the operator action without creating a second ground", async () => {
    const id = grantId(await op("grant", { until: deadline() }));
    await schema.query("update account_subscriptions set starts_at = now() - interval '2 days', expires_at = now() - interval '1 day' where id = $1", [id]);
    expect((await summary()).plan.plan).toBe("free");
    const before = Date.now(); const until = deadline(3);
    expect((await op("extend", { grantId: id, until })).exitCode).toBe(0);
    const screen = await summary();
    expect(screen.subscriptions).toHaveLength(1);
    expect(Date.parse(screen.subscriptions[0]!.starts_at)).toBeGreaterThanOrEqual(before);
    expect(screen.plan).toMatchObject({ plan: "pro", effective_until: until });
  });
  it("converts a finite grant to indefinite and cannot later turn it finite", async () => {
    const id = grantId(await op("grant", { until: deadline() }));
    expect((await op("indefinite", { grantId: id })).exitCode).toBe(0);
    expect((await op("indefinite", { grantId: id })).result.state).toBe("noop");
    expect((await op("extend", { grantId: id, until: deadline(3) })).exitCode).toBe(2);
    expect((await summary()).subscriptions).toEqual([expect.objectContaining({ id, indefinite: true, expires_at: null })]);
  });
  it("revokes with replay/noop outcomes and refuses every attempt to revive that grant", async () => {
    const id = grantId(await op("grant", { indefinite: true }));
    const request = command("revoke", { grantId: id }); const revoked = await execute(request);
    expect(revoked.exitCode).toBe(0); expect(await execute(request)).toEqual(revoked);
    expect((await op("revoke", { grantId: id })).result.state).toBe("noop");
    expect((await op("indefinite", { grantId: id })).exitCode).toBe(2);
    expect((await op("extend", { grantId: id, until: deadline() })).exitCode).toBe(2);
    expect((await summary()).plan.plan).toBe("free");
    expect((await op("grant", { until: deadline() })).exitCode).toBe(0);
    expect((await summary()).subscriptions).toHaveLength(2);
  });
  it("refuses invalid/past deadlines and a foreign Account grant without mutating it", async () => {
    expect((await op("grant", { until: new Date(Date.now() - 1000).toISOString() })).exitCode).toBe(2);
    expect((await op("grant", {})).exitCode).toBe(2);
    expect((await op("grant", { indefinite: true, until: deadline() })).exitCode).toBe(2);
    const id = grantId(await op("grant", { indefinite: true }));
    const uid = randomUUID();
    await signInThroughGoogle({ api, google, identity: { sub: uid, email: `${uid}@example.com` } });
    const foreign = (await schema.query<{ id: string }>("select id from accounts where id <> $1", [accountId])).rows[0]!.id;
    expect((await op("revoke", { accountId: foreign, grantId: id })).exitCode).toBe(2);
    expect((await summary()).subscriptions).toEqual([expect.objectContaining({ id, manual: { revoked_at: null } })]);
  });
  it("refuses UUID reuse with changed arguments before another effect", async () => {
    const request = command("grant", { until: deadline() });
    expect((await execute(request)).exitCode).toBe(0);
    expect(await execute({ ...request, reason: "different request" })).toMatchObject({ exitCode: 2, result: { state: "conflict" } });
    expect((await schema.query("select * from account_subscriptions where source = 'manual'")).rows).toHaveLength(1);
  });
  it("serializes concurrent Manual issuance to one ground and blocks checkout while occupied", async () => {
    const requests = [command("grant", { indefinite: true }), command("grant", { until: deadline() })];
    const outcomes = await Promise.all(requests.map(execute));
    expect(outcomes.filter(result => result.exitCode === 0)).toHaveLength(1);
    expect((await schema.query("select * from account_subscriptions where source = 'manual'")).rows).toHaveLength(1);
    expect((await checkout()).status).toBe(409);
    expect(paddle.transactions.size).toBe(0);
  });
  it("closes an unpaid checkout before Manual issuance and blocks on unknown cancellation", async () => {
    const first = await checkout(); expect(first.status).toBe(200);
    loseCancelResponse = true;
    const request = command("grant", { indefinite: true });
    expect((await execute(request)).exitCode).toBe(3);
    expect((await schema.query("select * from account_subscriptions where source = 'manual'")).rows).toHaveLength(0);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await execute(request)).exitCode).toBe(0);
    expect(paddle.transactions.get(first.body.transaction_id)!.status).toBe("canceled");
  });
  it("never issues Manual access over a completed or nonterminal subscription", async () => {
    const first = await checkout(); paddle.complete(first.body.transaction_id);
    expect((await op("grant", { indefinite: true })).exitCode).toBe(3);
    const commonId = (await summary()).subscriptions[0]!.id;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await summary()).subscriptions[0]!.id).toBe(commonId);
    expect((await op("grant", { indefinite: true })).exitCode).toBe(2);
    expect((await schema.query("select * from account_subscriptions where source = 'manual'")).rows).toHaveLength(0);
  });
  it.each(["past_due", "paused"])("keeps %s Paddle obligations blocking manual issuance", async (status) => {
    const first = await checkout(); const providerId = paddle.complete(first.body.transaction_id);
    paddle.subscriptions.get(providerId)!.status = status;
    await api.app.get(BillingReconciliation).reconcile(accountId);
    expect((await op("grant", { indefinite: true })).exitCode).toBe(2);
    expect((await summary()).subscriptions.every(s => s.source === "paddle")).toBe(true);
  });
  it("retains ended Paddle history while changing sources and permits checkout after manual revocation", async () => {
    const first = await checkout(); const providerId = paddle.complete(first.body.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const oldCommonId = (await summary()).subscriptions[0]!.id;
    paddle.subscriptions.get(providerId)!.status = "canceled";
    await api.app.get(BillingReconciliation).reconcile(accountId);
    const manualId = grantId(await op("grant", {indefinite: true}));
    expect((await summary()).subscriptions).toEqual(expect.arrayContaining([
      expect.objectContaining({id: oldCommonId, source: "paddle", status: "canceled"}),
      expect.objectContaining({id: manualId, source: "manual"}),
    ]));
    expect((await summary()).plan.plan).toBe("pro");
    await op("revoke", {grantId: manualId});
    expect((await summary()).plan.plan).toBe("free");
    const replacement = await checkout(); expect(replacement.status).toBe(200);
    expect(replacement.body.transaction_id).not.toBe(first.body.transaction_id);
    expect(paddle.requests.filter(r => r.path.endsWith("/cancel"))).toEqual([]);
  });
  it("keeps simultaneous checkout and Manual issuance from leaving two payable sources", async () => {
    const [manual, purchase] = await Promise.all([op("grant", { indefinite: true }), checkout()]);
    expect(manual.exitCode === 0 && purchase.status === 200 && paddle.transactions.get(purchase.body.transaction_id)?.status !== "canceled").toBe(false);
    const activeGrants = (await schema.query("select * from account_subscriptions where source = 'manual' and revoked_at is null")).rows.length;
    const payable = [...paddle.transactions.values()].filter(transaction => transaction.status !== "canceled").length;
    expect(activeGrants + payable).toBeLessThanOrEqual(1);
  });
});
