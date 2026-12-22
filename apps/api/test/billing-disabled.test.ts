import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AccountPlanService } from "../src/modules/billing/access.service.js";
import { BillingService } from "../src/modules/billing/billing.service.js";
import { BillingOperatorService } from "../src/modules/billing/billing-operator.service.js";
import { BillingReconciliation } from "../src/modules/billing/billing.reconciliation.js";
import { BillingWorker } from "../src/modules/billing/billing.worker.js";
import { PaddleWebhookController } from "../src/modules/billing/billing.webhook.js";
import { PaddleClient, PaddleUnavailable } from "../src/modules/billing/paddle.js";
import { QuotaSelectionService } from "../src/modules/connections/quota-selection.service.js";
import type { ConnectionLifecycleService } from "../src/modules/connections/connection-lifecycle.service.js";
import type { LoopsService } from "../src/modules/identity/loops.service.js";
import type { BillingOperation } from "../src/modules/billing/unscoped/billing.repository.js";
import type { DbExecutor } from "../src/platform/db/database.js";
import type { DatabaseService } from "../src/platform/db/database.module.js";
import type { QueueService } from "../src/platform/queue/queue.module.js";
import { parseConfig } from "../src/platform/config/config.schema.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";

function disabledBilling() {
  const config = {config: parseConfig({BILLING_PURCHASES_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: "true", BILLING_ENVIRONMENT: "sandbox"})};
  const database = {get db() { throw new Error("Disabled billing touched the database"); }} as unknown as DatabaseService;
  const metrics = new MetricsService(config);
  const paddle = new PaddleClient(config, database, metrics);
  const plans = new AccountPlanService(database, config);
  const billing = new BillingService(database, config, paddle, plans, {} as QueueService, metrics);
  const reconciliation = new BillingReconciliation(billing, paddle);
  return {config, database, metrics, paddle, plans, billing, reconciliation};
}

it("bypasses plan SQL, Account billing checks and transition side effects while disabled", async () => {
  const {plans} = disabledBilling();
  const account = randomUUID();
  await expect(plans.summary(account)).resolves.toMatchObject({plan: "free", connection_limit: null, over_limit: false});
  await expect(plans.assertAccount(account)).resolves.toBeUndefined();
  const mutation = vi.fn().mockResolvedValue("disconnected");
  await expect(plans.settlePlanTransition(account, {} as DbExecutor, mutation)).resolves.toBe("disconnected");
  expect(mutation).toHaveBeenCalledOnce();
});

it("refuses every operator action before any database work", async () => {
  const {billing, reconciliation} = disabledBilling();
  const operator = new BillingOperatorService(billing, reconciliation, {} as ConnectionLifecycleService, {} as LoopsService);
  for (const action of ["grant", "extend", "indefinite", "revoke", "past-due-to-manual", "reconcile", "resolve-checkout", "resolve-customer", "delete-account"]) {
    const outcome = await operator.execute({action, accountId: randomUUID(), operationId: randomUUID(), actor: "test", reason: "Disabled"});
    expect({action, exitCode: outcome.exitCode, state: (outcome.result as {state?: string}).state}).toEqual({action, exitCode: 2, state: "disabled"});
  }
});

it("rejects billing API work and quota selection without accessing billing tables", async () => {
  const {billing, plans, config, database} = disabledBilling();
  const id = randomUUID();
  const quota = new QuotaSelectionService(database, plans, config, new (await import("../src/modules/ingestion/source-registry.js")).SourceRegistry());
  for (const call of [() => billing.summary(id), () => billing.prices(["monthly"]), () => billing.checkout(id, "monthly"),
    () => billing.cancelCheckout(id, id), () => billing.portal(id), () => billing.invoice(id, id),
    () => quota.read(id), () => quota.confirm(id, {fingerprint: "ignored", selectedIds: []})]) {
    await expect(call()).rejects.toMatchObject({status: 404, response: {error: "not_found"}});
  }
  expect(billing.publicConfig()).toEqual({billing_enabled: false, enabled: false, environment: null, client_token: null});
});

it("does not start or execute workers, catalog readiness or reconciliation while disabled", async () => {
  const {billing, reconciliation, metrics} = disabledBilling();
  const worker = new BillingWorker(billing, reconciliation, metrics);
  expect(worker.start()).toBe(false);
  expect(await worker.schedule()).toBe(false);
  await billing.onModuleInit();
  await worker.sweep();
  await worker.process(randomUUID());
  await reconciliation.reconcile(randomUUID());
  await reconciliation.readAndApply(randomUUID(), {} as BillingOperation);
  await reconciliation.recoverCreates(randomUUID());
});

it("rejects webhook ingress and provider calls while disabled", async () => {
  const {billing, paddle} = disabledBilling();
  await expect(paddle.request("POST", "/transactions", {})).rejects.toBeInstanceOf(PaddleUnavailable);
  const response = {setHeader: vi.fn(), status: vi.fn(), json: vi.fn()};
  response.status.mockReturnValue(response);
  await new PaddleWebhookController(billing).receive({body: Buffer.from("{}"), headers: {}}, response);
  expect(response.status).toHaveBeenCalledWith(401);
});
