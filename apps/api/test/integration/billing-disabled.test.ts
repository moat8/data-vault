import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { authSessionResponseSchema, dashboardAccountResponseSchema, dashboardConnectionsResponseSchema } from "@moat8/contract";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { AccountPlanService } from "../../src/modules/billing/access.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { mintEmailSignInToken } from "../../src/modules/identity/email-sign-in-token.js";
import { createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { aTestPlugin } from "../support/source-plugin.js";
import { bootApi, getAsBrowser, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

describeIntegration("Platform with billing completely disabled", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  beforeAll(async () => { google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET); });
  beforeEach(async () => {
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {
      BILLING_ENABLED: "false", BILLING_PURCHASES_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: "true",
    }});
    api.app.get(SourceRegistry).register(aTestPlugin({extractor: {enumerate: async function* () {}}}));
  });
  afterEach(async () => { await api?.close(); });
  afterAll(async () => { await google?.close(); });

  it("connects more than three Sources, edits, reads, delivers and disconnects without billing tables", async () => {
    const fixture = await createTestAccount({api, google, schema, identity: {sub: randomUUID(), email: "disabled@example.com"}});
    const lifecycle = api.app.get(ConnectionLifecycleService);
    // Rename only this test schema's tables: any accidental billing SQL now fails loudly.
    const tables = ["billing_accounts", "account_subscriptions", "billing_subscriptions", "connection_quota_selections"];
    for (const name of tables) await schema.query(`alter table "${name}" rename to "disabled_${name}"`);
    try {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const pending = await lifecycle.beginConnect(fixture.scope, {sourceType: "test-source", typedName: `Source ${i}`, config: {}});
        const ready = await lifecycle.completeConnect(fixture.scope, pending.id, {
          providerAccountId: randomUUID(), accountName: null, nameEntersPath: false, credentialOwnerId: null,
          credential: {kind: "apiKey", secret: JSON.stringify({accessToken: "fixture"})},
        });
        ids.push(ready.id);
      }
      const listing = await getAsBrowser(api, "/api/dashboard/connections", fixture.browser);
      expect(listing.status).toBe(200);
      expect(dashboardConnectionsResponseSchema.parse(await listing.json())).toMatchObject({plan: {connection_limit: null, over_limit: false}});
      const plans = api.app.get(AccountPlanService);
      await expect(plans.editConnectionSettings(fixture.scope.vaultId, ids[0]!, async () => "saved")).resolves.toBe("saved");
      expect((await api.app.get(RefreshService).readConnection(fixture.scope, ids[0]!, new Date(), {afterConnect: true})).kind).toBe("read");
      expect((await fixture.client.get("/api/device/manifest")).status).toBe(200);
      expect((await fixture.client.get("/api/device/instructions")).status).toBe(200);
      expect((await fixture.client.post("/api/device/pulse", {manifest_version: null})).status).toBe(200);
      expect((await fixture.client.post("/api/device/prepare", {paths: ["not-yet-present.md"]})).status).toBe(200);
      const enrolled = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {device_name: "Second computer", sources: "all"});
      expect(enrolled.status).toBe(201);
      await lifecycle.disconnect(fixture.scope, ids[0]!);
      expect((await getAsBrowser(api, "/api/dashboard/billing", fixture.browser)).status).toBe(404);
    } finally {
      for (const name of tables) await schema.query(`alter table "disabled_${name}" rename to "${name}"`);
    }
  });

  it("remembers skipped Google onboarding and exposes server enablement without replacing the client", async () => {
    const fixture = await createTestAccount({api, google, schema, identity: {sub: randomUUID(), email: "reenable@example.com"}});
    const account = dashboardAccountResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/account", fixture.browser)).json());
    expect(account.plan_choice_completed_at).toEqual(expect.any(String));
    const session = async () => authSessionResponseSchema.parse(await (await getAsBrowser(api, "/api/auth/session", fixture.browser)).json());
    expect((await session()).billing_enabled).toBe(false);
    await api.close();
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    expect((await session()).billing_enabled).toBe(true);
    const after = dashboardAccountResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/account", fixture.browser)).json());
    expect(after.plan_choice_completed_at).toBe(account.plan_choice_completed_at);
    expect((await getAsBrowser(api, "/api/dashboard/billing", fixture.browser)).status).toBe(200);
  });

  it("also skips and persists plan choice for email registration", async () => {
    const {token} = mintEmailSignInToken("email-disabled@example.com", api.app.get(ConfigService).config.sessionSecret);
    expect((await postAsBrowser(api, "/api/auth/email/confirm", {}, {token})).status).toBe(200);
    const accounts = await schema.query<{plan_choice_completed_at: Date | null}>("select plan_choice_completed_at from accounts");
    expect(accounts.rows).toHaveLength(1);
    expect(accounts.rows[0]!.plan_choice_completed_at).not.toBeNull();
  });
});
