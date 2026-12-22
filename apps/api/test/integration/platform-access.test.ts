import { billingAccounts, accountSubscriptions, billingSubscriptions } from "../../src/modules/billing/billing.table.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { billingSummaryResponseSchema, dashboardConnectionsResponseSchema } from "@moat8/contract";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { mintEmailSignInToken } from "../../src/modules/identity/email-sign-in-token.js";
import { MIGRATIONS_FOLDER } from "../../src/platform/db/migrate.js";
import { BillingRepository } from "../../src/modules/billing/unscoped/billing.repository.js";
import { createTestAccount } from "../support/account-fixture.js";
import { beforeAll, afterAll, beforeEach, expect, it } from "vitest";
import { AccountPlanService } from "../../src/modules/billing/access.service.js";
import { SignInService } from "../../src/modules/identity/sign-in.service.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, signInThroughGoogle, getAsBrowser, postAsBrowser } from "../support/sign-in.js";

describeIntegration("Free-default Account plans", () => {
  const schema = useIntegrationSchema(); let api: TestApi; let google: FakeGoogle;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
  });
  beforeEach(() => api.resetRegistrationLimit());
  afterAll(async () => {await api?.close(); await google?.close();});

  it("creates Free through both registration doors without any subscription or trial schema", async () => {
    const signIn = api.app.get(SignInService);
    const emailAddress = "free-email@example.test";
    const {token} = mintEmailSignInToken(emailAddress, api.app.get(ConfigService).config.sessionSecret);
    const emailSignIn = await postAsBrowser(api, "/api/auth/email/confirm", {}, {token});
    expect(emailSignIn.status).toBe(200);
    const googleSignIn = await signInThroughGoogle({api, google, identity: {sub: "free-google", email: "free-google@example.test"}});
    expect(googleSignIn.response.status).toBe(302);
    for (const response of [emailSignIn, googleSignIn.response]) {
      const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
      const summary = await fetch(`${api.baseUrl}/api/dashboard/billing`, {headers: {cookie}});
      expect(summary.status).toBe(200);
      expect(billingSummaryResponseSchema.parse(await summary.json())).toMatchObject({
        plan: {plan: "free", connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null},
        subscriptions: [],
      });
    }
    expect((await schema.query("select table_name from information_schema.tables where table_schema = $1 and table_name in ('platform_trials', 'billing_activation')", [schema.name])).rows).toEqual([]);
    expect(await signIn.resolveByEmail(emailAddress, {clientIp: null, tipsOptOut: true})).toMatchObject({created: false});
  });
  it("counts only owned admitted rows, excludes tariff pauses, and shares the billing projection with Connections", async () => {
    const owner = await createTestAccount({api, google, schema, identity: {sub: "quota-owner", email: "quota-owner@example.test"}});
    const other = await signInThroughGoogle({api, google, identity: {sub: "other", email: "other@example.test"}});
    const otherVault = (await schema.query<{id: string}>("select v.id from vaults v join accounts a on a.id=v.account_id where a.email='other@example.test'")).rows[0]!.id;
    for (const [index, state] of ["active", "active", "active", "needs_reconnect", "connecting", "disconnected", "active"].entries()) {
      await schema.query("insert into connections (id,vault_id,source_type,config,state,tariff_paused) values (gen_random_uuid(),$1,'google_drive','{}',$2,$3)", [owner.scope.vaultId, state, index === 6]);
    }
    await schema.query("insert into connections (id,vault_id,source_type,config,state) values (gen_random_uuid(),$1,'google_drive','{}','active')", [otherVault]);
    const billing = billingSummaryResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/billing", owner.browser)).json());
    const connections = dashboardConnectionsResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/connections", owner.browser)).json());
    expect(billing.plan).toMatchObject({plan: "free", connection_limit: 3, connection_usage: 4, over_limit: true});
    expect(connections.plan).toEqual({...billing.plan, server_time: connections.plan.server_time});
    const otherBilling = await getAsBrowser(api, "/api/dashboard/billing", {session: other.sessionCookie, csrf: other.csrfCookie});
    expect(billingSummaryResponseSchema.parse(await otherBilling.json()).plan.connection_usage).toBe(1);
  });

  it("returns an availability error when local facts cannot be read and recovers without provider I/O", async () => {
    const owner = await createTestAccount({api, google, schema, identity: {sub: "unavailable", email: "unavailable@example.test"}});
    await schema.query("alter table account_subscriptions rename to unavailable_manual_grants");
    try {
      const response = await getAsBrowser(api, "/api/dashboard/billing", owner.browser);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({error: "internal_error"});
    } finally {await schema.query("alter table unavailable_manual_grants rename to account_subscriptions");}
    await new BillingRepository(schema.db).locked(owner.accountId, async (tx) => {
      const response = await getAsBrowser(api, "/api/dashboard/billing", owner.browser);
      expect(response.status).toBe(200);
      expect(billingSummaryResponseSchema.parse(await response.json()).plan.plan).toBe("free");
      await tx.insert(accountSubscriptions).values({id: newUuidV7(), accountId: owner.accountId, startsAt: new Date(Date.now() - 1000), indefinite: true, operationId: newUuidV7()});
      expect((await api.app.get(AccountPlanService).summary(owner.accountId, tx)).plan).toBe("pro");
    });
  });

  it("drops a legacy trial without manufacturing Pro or changing independent Account and Device data", async () => {
    const owner = await createTestAccount({api, google, schema, identity: {sub: "legacy", email: "legacy@example.test"}});
    const historical = readFileSync(join(MIGRATIONS_FOLDER, "0039_billing_platform_access.sql"), "utf8");
    await schema.query(historical.split("--> statement-breakpoint").slice(0, 2).join(";"));
    await schema.query("insert into billing_activation (id,activated_at,duration_days) values (1,now(),14)");
    await schema.query("insert into platform_trials (account_id,issued_at,expires_at,duration_days,activation_id) values ($1,now(),now()+interval '14 days',14,1)", [owner.accountId]);
    await schema.query("alter table connections drop column tariff_paused");
    const tables = ["accounts", "vaults", "connections", "credentials", "devices", "manifest_files", "account_subscriptions", "billing_subscriptions"];
    const snapshots = await Promise.all(tables.map(async (table) => (await schema.query(`select * from ${table} order by id`)).rows));
    await schema.query(readFileSync(join(MIGRATIONS_FOLDER, "0041_free_default_without_trial.sql"), "utf8"));
    expect(await Promise.all(tables.map(async (table) => (await schema.query(`select * from ${table} order by id`)).rows))).toEqual(snapshots);
    const response = await getAsBrowser(api, "/api/dashboard/billing", owner.browser);
    expect(billingSummaryResponseSchema.parse(await response.json()).plan.plan).toBe("free");
  });

  it("blocks business effects for a deleting Account while preserving billing recovery and its valid Pro facts", async () => {
    const owner = await createTestAccount({api, google, schema, identity: {sub: "deleting", email: "deleting@example.test"}});
    await schema.db.insert(accountSubscriptions).values({id: newUuidV7(), accountId: owner.accountId, startsAt: new Date(), indefinite: true, operationId: newUuidV7()});
    await schema.db.insert(billingAccounts).values({accountId: owner.accountId, deleting: true});
    const response = await getAsBrowser(api, "/api/dashboard/billing", owner.browser);
    expect(response.status).toBe(200);
    expect(billingSummaryResponseSchema.parse(await response.json()).plan.plan).toBe("pro");
    expect((await owner.client.get("/api/device/manifest")).status).toBe(409);
    expect((await getAsBrowser(api, "/api/dashboard/account", owner.browser)).status).toBe(200);
  });

  it("isolates provider environments, honors manual revocation, and never treats an unknown initial period as indefinite Pro", async () => {
    const owner = await createTestAccount({api, google, schema, identity: {sub: "facts", email: "facts@example.test"}});
    const starts = new Date(Date.now() - 120_000), revoked = new Date(Date.now() - 60_000);
    await schema.db.insert(accountSubscriptions).values({id: newUuidV7(), accountId: owner.accountId, startsAt: starts, indefinite: true, revokedAt: revoked, operationId: newUuidV7()});
    const commonIds = [newUuidV7(), newUuidV7()];
    for (const id of commonIds) await schema.db.insert(accountSubscriptions).values({id, accountId: owner.accountId, source: "paddle", startsAt: starts, indefinite: false, operationId: newUuidV7()});
    await schema.db.insert(billingSubscriptions).values([
      {commonSubscriptionId: commonIds[0]!, id: "sub_other_environment", environment: "live", accountId: owner.accountId, customerId: "ctm_other", status: "active", interval: "monthly", periodStart: starts, paidUntil: new Date(Date.now() + 86_400_000), providerUpdatedAt: starts},
      {commonSubscriptionId: commonIds[1]!, id: "sub_unknown_period", environment: "sandbox", accountId: owner.accountId, customerId: "ctm_unknown", status: "active", interval: "monthly", periodStart: starts, paidUntil: null, providerUpdatedAt: starts},
    ]);
    const config = api.app.get(ConfigService).config.billing;
    const original = config.environment; Object.assign(config, {environment: "sandbox"});
    try {
      const response = await getAsBrowser(api, "/api/dashboard/billing", owner.browser);
      expect(billingSummaryResponseSchema.parse(await response.json()).plan).toMatchObject({plan: "free", effective_until: null});
    } finally {Object.assign(config, {environment: original});}
  });

});
