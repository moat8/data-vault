import { AccountPlanService } from "../../src/modules/billing/access.service.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { SlackArchiveService } from "../../src/modules/ingestion/sources/slack/archive.service.js";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { InstructionCatalogStore } from "../../src/modules/connections/instruction-catalog.store.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "../../src/modules/connections/credential-cipher.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { SourceCatalog } from "../../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineSlackSource } from "../../src/modules/ingestion/sources/slack/slack.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { InstructionsService } from "../../src/modules/vault/instructions.service.js";
import type { InstructionsConnection } from "../../src/modules/vault/instructions.js";
import type { DbExecutor } from "../../src/platform/db/database.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, episodeOf, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { quickLadder, runtimeFrom } from "../support/bounded-refresh.js";
import { aCensusEntry, aCompletedCensusEnumeration, aCompletedFullEnumeration, aCompletedPartialEnumeration, aFailedEnumeration, anObject } from "../support/enumeration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeSlack } from "../support/fake-slack.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

describeIntegration("atomic retirement of synthetic Connection instructions", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });
  afterEach(() => api.resetRegistrationLimit());
  afterAll(async () => { await api?.close(); await google?.close(); });

  it("a completed census preserves the exact synthetic README while replacement metadata is missing", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
    const connectionId = await aConnection(schema, fixture.scope);
    const legacy = anObject({ sourceType: "slack", sourceObjectId: "TLEGACY", kind: "slackWorkspace", path: "slack/team/README__TLEGACY.md" });
    const data = anObject({ sourceType: "slack", sourceObjectId: "day", kind: "slackDay", path: "slack/team/general/2026-10-01.md" });
    const reconciliation = api.app.get(ReconciliationService);
    await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(connectionId, [legacy, data]));
    await reconcileLive(reconciliation, schema, fixture.scope, aCompletedCensusEnumeration(connectionId, [aCensusEntry({ sourceType: data.sourceType, sourceObjectId: data.sourceObjectId, kind: data.kind })]), {
      cursor: undefined, at: new Date(), legacyInstructionObject: legacy,
    });
    const response = await fixture.client.get("/api/device/manifest");
    expect(response.status).toBe(200);
    expect((await response.json() as { items: { path: string }[] }).items.map((item) => item.path).sort()).toEqual([legacy.path, data.path].sort());
    expect(await api.app.get(InstructionCatalogStore).open(fixture.scope, connectionId)).toBeUndefined();
  });

  it("a completed incremental pass retires only the declared identity together with its sealed catalog", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
    const connectionId = await aConnection(schema, fixture.scope);
    const legacy = anObject({ sourceType: "telegram", sourceObjectId: "123", kind: "telegramBot", path: "telegram/bot/README__123.md" });
    const data = [
      anObject({ sourceType: "telegram", sourceObjectId: "123", kind: "telegramDay", path: "telegram/bot/group/2026-10-01.md" }),
      anObject({ sourceType: "telegram", sourceObjectId: "other", kind: "telegramBot", path: "telegram/bot/README__other.md" }),
      anObject({ sourceType: "postgres", sourceObjectId: "123", kind: "telegramBot", path: "postgres/db/README.md" }),
    ];
    const reconciliation = api.app.get(ReconciliationService);
    await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(connectionId, [legacy, ...data]));
    const store = api.app.get(InstructionCatalogStore);
    const catalog = { groups: [{ chatId: "-1001", title: "group" }] };
    const result = await reconcileLive(reconciliation, schema, fixture.scope, aCompletedPartialEnumeration(connectionId, "incremental", []), {
      cursor: "after-catalog", at: new Date(), legacyInstructionObject: legacy, catalog: await store.seal(connectionId, catalog),
      validateReplacement: async (db) => { await api.app.get(InstructionsService).snapshot(fixture.scope, "all", {}, db); },
    });
    expect(result).toMatchObject({ deleted: 1, versionBumped: true, reconciled: false });
    expect(await store.open(fixture.scope, connectionId)).toEqual(catalog);
    const response = await fixture.client.get("/api/device/manifest");
    expect(response.status).toBe(200);
    expect((await response.json() as { items: { path: string }[] }).items.map((item) => item.path).sort()).toEqual(data.map((object) => object.path).sort());
  });

  it("only the completed current pass retires documentation and an in-flight addressed repair cannot resurrect it", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
    const connectionId = await aConnection(schema, fixture.scope);
    const legacy = anObject({ sourceType: "postgres", sourceObjectId: "README", kind: "postgresReadme", path: "postgres/db/README.md" });
    const reconciliation = api.app.get(ReconciliationService);
    const store = api.app.get(InstructionCatalogStore);
    const previous = { relations: [{ id: "42", name: "provider relation" }] };
    await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(connectionId, [legacy]), {
      cursor: undefined, at: new Date(), catalog: await store.seal(connectionId, previous),
    });
    const position = { cursor: "completed", at: new Date(), legacyInstructionObject: legacy, catalog: await store.seal(connectionId, { relations: [] }),
      validateReplacement: async (db: DbExecutor) => { await api.app.get(InstructionsService).snapshot(fixture.scope, "all", {}, db); },
    };
    const episode = await episodeOf(schema, connectionId);
    const rowsAsFound = await reconciliation.rowsAsFound(fixture.scope, connectionId, legacy);
    await reconciliation.reconcilePortion(fixture.scope, connectionId, [], episode);
    for (const enumeration of [aFailedEnumeration(connectionId, []), aCompletedPartialEnumeration(connectionId, "addressed-object", [])]) {
      expect((await reconciliation.reconcile(fixture.scope, enumeration, episode, position)).deleted).toBe(0);
      expect(await store.open(fixture.scope, connectionId)).toEqual(previous);
    }
    expect((await reconciliation.reconcile(fixture.scope, aCompletedFullEnumeration(connectionId, []), new Date(0), position)).refusal).toBe("connection-is-no-longer-live");
    expect(await store.open(fixture.scope, connectionId)).toEqual(previous);
    const pending = await fixture.client.get("/api/device/manifest");
    expect((await pending.json() as { items: { path: string }[] }).items.map((item) => item.path)).toEqual([legacy.path]);
    expect((await reconciliation.reconcile(fixture.scope, aCompletedCensusEnumeration(connectionId, []), episode, position)).deleted).toBe(1);
    expect(await store.open(fixture.scope, connectionId)).toEqual({ relations: [] });
    expect((await reconciliation.reconcile(fixture.scope, aCompletedPartialEnumeration(connectionId, "addressed-object", [legacy]), episode,
      { cursor: undefined, at: new Date() }, rowsAsFound)).superseded).toBe(1);
    const retired = await fixture.client.get("/api/device/manifest");
    expect((await retired.json() as { items: unknown[] }).items).toEqual([]);
  });

  it("a provider-data transaction failure rolls back retirement and catalog publication together", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
    const connectionId = await aConnection(schema, fixture.scope);
    const otherConnection = await aConnection(schema, fixture.scope);
    const legacy = anObject({ sourceType: "postgres", sourceObjectId: "README", kind: "postgresReadme", path: "postgres/db/README.md" });
    const provider = anObject({ sourceObjectId: "provider", path: "fixture/provider-README.md" });
    const reconciliation = api.app.get(ReconciliationService);
    const store = api.app.get(InstructionCatalogStore);
    const previous = { relations: [{ id: "42" }] };
    await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(connectionId, [legacy]), {
      cursor: undefined, at: new Date(), catalog: await store.seal(connectionId, previous),
    });
    await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(otherConnection, [provider]));
    await expect(reconcileLive(reconciliation, schema, fixture.scope,
      aCompletedPartialEnumeration(connectionId, "incremental", [{ ...provider, sourceObjectId: "conflicting" }]), {
        cursor: "must-not-land", at: new Date(), legacyInstructionObject: legacy, catalog: await store.seal(connectionId, { relations: [] }),
      })).rejects.toThrow();
    expect(await store.open(fixture.scope, connectionId)).toEqual(previous);
    const manifest = await fixture.client.get("/api/device/manifest");
    expect((await manifest.json() as { items: { path: string }[] }).items.map((item) => item.path).sort()).toEqual([legacy.path, provider.path].sort());
  });

  it("a guide encryption failure keeps its previous catalog and README while ordinary data reconciles", async () => {
    const slack = await startFakeSlack();
    const now = Date.UTC(2026, 9, 9, 12);
    Object.assign(api.app.get(SourceRegistry).require("slack"), defineSlackSource(slack.endpoints, () => now));
    try {
      slack.addChannel({ id: "CPROVIDER", name: "general" });
      slack.post({ channelId: "CPROVIDER", ts: `${now / 1000 - 3600}.000000`, text: "ordinary provider data" });
      const id = newUuidV7();
      const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
      const connected = await postAsBrowser(api, "/api/dashboard/connections/token", fixture.browser, {
        source_type: "slack", config: { selection: [], horizonDays: 30 }, token: "xoxp-instructions-test",
      });
      expect(connected.status).toBe(201);
      const { connection_id: connectionId } = await connected.json() as { connection_id: string };
      const legacy = anObject({ sourceType: "slack", sourceObjectId: slack.teamId, kind: "slackWorkspace", path: `slack/team/README__${slack.teamId}.md` });
      const removed = anObject({ sourceType: "slack", sourceObjectId: "CDELETED:2026-10-01", kind: "slackDay", path: "slack/team/removed/2026-10-01.md" });
      const store = api.app.get(InstructionCatalogStore);
      const previous = { teamId: slack.teamId, channels: [] };
      await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, aCompletedFullEnumeration(connectionId, [legacy, removed]), {
        cursor: undefined, at: new Date(), catalog: await store.seal(connectionId, previous),
      });
      const cipher = api.app.get<CredentialCipher>(CREDENTIAL_CIPHER);
      // The custody adapter is the failure boundary; ingestion, reconciliation and HTTP stay real.
      const unavailableCipher: CredentialCipher = {
        encrypt: async () => { throw new Error("custody unavailable; payload must never appear in warnings"); },
        decrypt: (sealed, context) => cipher.decrypt(sealed, context),
      };
      const refresh = new RefreshService(
        api.app.get(DatabaseService), api.app.get(PulseService), api.app.get(SourceRegistry), runtimeFrom(api.app, quickLadder()),
        api.app.get(ReconciliationService), api.app.get(DeliveryBufferService), api.app.get(RefreshQueue), api.app.get(SourceCatalog),
        api.app.get(AnalyticsService), new InstructionCatalogStore(api.app.get(DatabaseService), unavailableCipher), api.app.get(AccountPlanService), undefined, api.app.get(ConfigService), api.app.get(SlackArchiveService),
      );
      expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
      expect(await refresh.readConnection(fixture.scope, connectionId, new Date())).toEqual({ kind: "read" });
      const response = await fixture.client.get("/api/device/manifest");
      expect(response.status).toBe(200);
      const paths = (await response.json() as { items: { path: string }[] }).items.map((item) => item.path);
      expect(paths).toContain(legacy.path);
      expect(paths).not.toContain(removed.path);
      expect(paths.some((path) => path.endsWith("2026-10-09.md"))).toBe(true);
      expect(await store.open(fixture.scope, connectionId)).toEqual(previous);
    } finally {
      await slack.close();
    }
  });

  it.each(["render failure", "combined Source size", "combined snapshot size"] as const)("%s preserves its legacy README while ordinary data lands", async (failure) => {
    const slack = await startFakeSlack();
    const now = Date.UTC(2026, 9, 9, 12);
    const plugin = defineSlackSource(slack.endpoints, () => now);
    Object.assign(api.app.get(SourceRegistry).require("slack"), {
      ...plugin, instructions: { ...plugin.instructions!, render: (connections: readonly InstructionsConnection[]) => {
        if (failure === "render failure") throw new Error("unrenderable provider reference");
        return "reference ".repeat(15_000 * connections.length);
      } },
    });
    const restore: (() => void)[] = [];
    try {
      slack.addChannel({ id: "CREPLACEMENT", name: "general" });
      slack.post({ channelId: "CREPLACEMENT", ts: `${now / 1000 - 3600}.000000`, text: "provider data survives guide failure" });
      const id = newUuidV7();
      const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
      const connected = await postAsBrowser(api, "/api/dashboard/connections/token", fixture.browser, {
        source_type: "slack", config: { selection: [], horizonDays: 30 }, token: "xoxp-instructions-test",
      });
      expect(connected.status).toBe(201);
      const { connection_id: connectionId } = await connected.json() as { connection_id: string };
      const legacy = anObject({ sourceType: "slack", sourceObjectId: slack.teamId, kind: "slackWorkspace", path: `slack/${slack.teamName}__${slack.teamId}/README__${slack.teamId}.md` });
      const store = api.app.get(InstructionCatalogStore);
      const previous = { teamId: slack.teamId, channels: [] };
      const reconciliation = api.app.get(ReconciliationService);
      if (failure === "combined Source size") {
        const other = await aConnection(schema, fixture.scope, { sourceType: "slack", providerAccountId: "TOTHER" });
        await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(other, [
          anObject({ sourceType: "slack", sourceObjectId: "other-day", kind: "slackDay", path: "slack/Other__TOTHER/other__COTHER/days/2026/10/COTHER_2026-10-08.md" }),
        ]));
      }
      if (failure === "combined snapshot size") {
        for (const sourceType of ["gmail", "google_drive", "google_calendar", "fathom", "tldv"]) {
          const source = api.app.get(SourceRegistry).require(sourceType);
          const original = source.instructions!;
          restore.push(() => Object.assign(source, { instructions: original }));
          Object.assign(source, { instructions: { ...original, render: () => "reference ".repeat(19_000) } });
          const other = await aConnection(schema, fixture.scope, { sourceType });
          await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(other, [
            anObject({ sourceType, sourceObjectId: "other-data", path: `${original.directory}/other/data.md` }),
          ]));
        }
      }
      await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, aCompletedFullEnumeration(connectionId, [legacy]), {
        cursor: undefined, at: new Date(), catalog: await store.seal(connectionId, previous),
      });
      expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
      const refresh = new RefreshService(
        api.app.get(DatabaseService), api.app.get(PulseService), api.app.get(SourceRegistry), runtimeFrom(api.app, quickLadder()),
        api.app.get(ReconciliationService), api.app.get(DeliveryBufferService), api.app.get(RefreshQueue), api.app.get(SourceCatalog),
        api.app.get(AnalyticsService), store, api.app.get(AccountPlanService), undefined, api.app.get(ConfigService), api.app.get(SlackArchiveService),
      );
      expect(await refresh.readConnection(fixture.scope, connectionId, new Date())).toEqual({ kind: "read" });
      const response = await fixture.client.get("/api/device/manifest");
      expect(response.status).toBe(200);
      const paths = (await response.json() as { items: { path: string }[] }).items.map((item) => item.path);
      expect(paths).toContain(legacy.path);
      expect(paths.some((path) => path.endsWith("2026-10-09.md"))).toBe(true);
      expect(await store.open(fixture.scope, connectionId)).toEqual(previous);
      if (failure === "render failure") {
        // The previous catalog does not prove retirement: its pending row can still repair expired bytes.
        expect(await refresh.prepareUnit(fixture.scope, { connectionId, sourceType: legacy.sourceType, sourceObjectId: legacy.sourceObjectId, kind: legacy.kind }, new Date())).toEqual({ kind: "read" });
        expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(legacy.path)}`)).status).toBe(200);
        Object.assign(api.app.get(SourceRegistry).require("slack"), plugin);
        expect(await refresh.readConnection(fixture.scope, connectionId, new Date())).toEqual({ kind: "read" });
        const retired = await fixture.client.get("/api/device/manifest");
        expect((await retired.json() as { items: { path: string }[] }).items.some((item) => item.path === legacy.path)).toBe(false);
        const providerRequests = slack.requests.length;
        expect(await refresh.prepareUnit(fixture.scope, { connectionId, sourceType: legacy.sourceType, sourceObjectId: legacy.sourceObjectId, kind: legacy.kind }, new Date())).toEqual({ kind: "read" });
        expect(slack.requests).toHaveLength(providerRequests);
      }
    } finally {
      for (const reset of restore) reset();
      Object.assign(api.app.get(SourceRegistry).require("slack"), plugin);
      await slack.close();
    }
  });
});
