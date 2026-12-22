import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SourceWorkBlocked } from "../../src/modules/billing/source-work-policy.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeTelegram, type FakeTelegram } from "../support/fake-telegram.js";
import { botMembership, pairAccount, switchGate, collectEveryGroup, migrationWaitsOver } from "../support/telegram-gate.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi } from "../support/sign-in.js";

describeIntegration("Telegram receipt during a Vault limit block", () => {
  const schema = useIntegrationSchema();
  let api: TestApi; let google: FakeGoogle; let telegram: FakeTelegram;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: "true"}});
    api.app.get(SourceRegistry).register({...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN), sourceType: "telegram_under_test", instructions: undefined});
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
  });
  afterAll(async () => {await api?.close(); await telegram?.close(); await google?.close();});

  it("Vault block keeps receiving while rendering waits, then catches up under ordinary demand", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const bot = telegram.addBot({id: 7_000_000_806, username: "quota_fixture_bot"});
    const response = await postAsBrowser(api, "/api/dashboard/connections/token", fixture.browser, {source_type: "telegram_under_test", config: {}, token: bot.token});
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    await collectEveryGroup({baseUrl: api.baseUrl, fixture, connectionId});
    for (let i = 0; i < 3; i++) await schema.query("insert into connections (id,vault_id,source_type,account_label,config,state,connected_at) values ($1,$2,'test-source','carried forward','{}','active',now())", [newUuidV7(), fixture.scope.vaultId]);
    const chat = {id: -1_001_234_567_806, type: "supergroup", title: "Quota fixture"};
    telegram.post(bot.id, {message: {message_id: 1, date: Date.parse("2026-10-15T00:00:00Z") / 1000, chat, from: {id: 5_550_000_806, is_bot: false, first_name: "Fixture"}, text: "stored while rendering waits"}});
    expect(await telegram.deliverPending(bot.id)).toEqual([200]);
    expect((await schema.query("select count(*)::int as n from telegram_messages where connection_id=$1", [connectionId])).rows).toEqual([{n: 1}]);
    await fixture.client.post("/api/device/pulse", {manifest_version: null});
    await expect(api.app.get(RefreshService).readConnection(fixture.scope, connectionId, new Date())).rejects.toBeInstanceOf(SourceWorkBlocked);
    expect((await (await fixture.client.get("/api/device/manifest")).json() as {items: unknown[]}).items).toEqual([]);
    await schema.query("update connections set state='disconnected' where vault_id=$1 and id<>$2", [fixture.scope.vaultId, connectionId]);
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    await api.app.get(RefreshService).readConnection(fixture.scope, connectionId, new Date());
    const manifest = await (await fixture.client.get("/api/device/manifest")).json() as {items: {path: string}[]};
    const day = manifest.items.find((item) => item.path.endsWith("2026-10-15.md"));
    expect(day).toBeDefined();
    const downloaded = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(day!.path)}`);
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toContain("stored while rendering waits");
  });
  it("keeps mandatory owner-consent checks and defensive leave available for a tariff-paused bot", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const bot = telegram.addBot({id: 7_000_000_808, username: "consent_pause_fixture"});
    const created = await postAsBrowser(api, "/api/dashboard/connections/token", fixture.browser, {source_type: "telegram_under_test", config: {}, token: bot.token});
    expect(created.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await created.json()).connection_id;
    const owner = {id: 5_550_000_808, is_bot: false, first_name: "Synthetic owner"};
    await pairAccount({baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: owner});
    expect((await switchGate({baseUrl: api.baseUrl, fixture, connectionId, on: true})).status).toBe(200);
    for (let index = 0; index < 3; index++) await schema.query("insert into connections (id,vault_id,source_type,config,state,connected_at) values ($1,$2,'test-source','{}','active',now())", [newUuidV7(), fixture.scope.vaultId]);
    const snapshot = await (await fetch(`${api.baseUrl}/api/dashboard/connections/quota-selection`, {headers: {cookie: `session=${fixture.browser.session}`}})).json() as {fingerprint: string; selectable_ids: string[]};
    expect((await postAsBrowser(api, "/api/dashboard/connections/quota-selection", fixture.browser, {fingerprint: snapshot.fingerprint, selected_ids: snapshot.selectable_ids.filter((id) => id !== connectionId)})).status).toBe(200);
    telegram.resetCalls();
    const chat = {id: -1_234_567_808, type: "group" as const, title: "Consent paused fixture"};
    telegram.post(bot.id, botMembership({chat, bot, by: {id: 5_550_000_809, is_bot: false, first_name: "Synthetic other"}, date: "2026-10-15T00:00:00Z"}));
    telegram.post(bot.id, {message: {message_id: 2, date: Date.parse("2026-10-15T00:01:00Z") / 1000, chat,
      from: {id: 5_550_000_809, is_bot: false, first_name: "Synthetic other"}, text: "Do not collect without consent"}});
    expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
    expect(telegram.callsTo("getChatMember")).toHaveLength(1);
    expect(telegram.callsTo("leaveChat")).toHaveLength(1);
    expect((await schema.query("select tariff_paused from connections where id=$1", [connectionId])).rows).toEqual([{tariff_paused: true}]);
    expect((await schema.query("select count(*)::int as n from telegram_messages where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

});
