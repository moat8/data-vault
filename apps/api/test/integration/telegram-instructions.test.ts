import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientInfo, type LocalVault, claimLocalVault, createMoat8V1Backend, loadState, runPulseLoop } from "@moat8/client-core";
import { instructionsSnapshotSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { encodeTelegramCursor } from "../../src/modules/ingestion/sources/telegram/attachment-read.js";
import { telegramDaySourceObjectId } from "../../src/modules/ingestion/sources/telegram/paths.js";
import { ReceivedContentStore } from "../../src/modules/connections/received-content.store.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { refreshWith, quickLadder } from "../support/bounded-refresh.js";
import { reconcileLive } from "../support/connection-fixture.js";
import { aCompletedPartialEnumeration, anObject } from "../support/enumeration.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeTelegram, type FakeTelegram, type FakeBot } from "../support/fake-telegram.js";
import { collectEveryGroup, migrationWaitsOver, migrationPair } from "../support/telegram-gate.js";
import { aMessage, OPS, FORUM, PRIYA, TOMAS, inTopic, topicCreation } from "../support/telegram-day.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi } from "../support/sign-in.js";

describeIntegration("Telegram instruction catalogs through ordinary reads, Device HTTP and the shared client", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;
  const paths: string[] = [];
  const client: ClientInfo = { id: newUuidV7(), name: "Telegram instructions", version: "9.9.9", platform: "test", kind: "cli" };
  let nextBot = 7_000_010_000;
  const bot = (): FakeBot => telegram.addBot({ id: ++nextBot, username: `instructions_${nextBot}_bot` });
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    Object.assign(api.app.get(SourceRegistry).require("telegram"), defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN));
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
  });
  afterEach(async () => {
    telegram.resetCalls();
    await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });
  afterAll(async () => { await api?.close(); await telegram?.close(); await google?.close(); });
  async function enrol(): Promise<TestAccountFixture> {
    api.resetRegistrationLimit();
    const id = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
  }
  async function connect(fixture: TestAccountFixture, value: FakeBot, collect = true): Promise<string> {
    const response = await postAsBrowser(api, "/api/dashboard/connections/token", fixture.browser, {
      source_type: "telegram", config: {}, token: value.token,
    });
    expect(response.status).toBe(201);
    const id = (await response.json() as { connection_id: string }).connection_id;
    if (collect) await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId: id });
    // Held-only fixtures preserve a legacy unpaired bot with its gate already on.
    else await schema.query("update telegram_bots b set gate_on = true from connections c where c.id = b.connection_id and c.id = $1 and c.vault_id = $2", [id, fixture.scope.vaultId]);
    return id;
  }
  async function deliver(value: FakeBot, ...messages: Record<string, unknown>[]): Promise<void> {
    for (const message of messages) telegram.post(value.id, { message });
    expect(await telegram.deliverPending(value.id)).toEqual(messages.map(() => 200));
  }
  async function ingest(fixture: TestAccountFixture, id: string): Promise<void> {
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    expect(await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date())).toEqual({ kind: "read" });
  }
  async function vault(fixture: TestAccountFixture): Promise<LocalVault> {
    const path = await mkdtemp(join(tmpdir(), "moat8-telegram-instructions-")); paths.push(path);
    claimLocalVault(path, { vaultId: fixture.scope.vaultId, installId: client.id, clientKind: "cli" });
    return { vaultId: fixture.scope.vaultId, label: "Telegram", path };
  }
  async function tick(fixture: TestAccountFixture, local: LocalVault, token = fixture.accessToken): Promise<void> {
    const backend = createMoat8V1Backend({ baseUrl: api.baseUrl, maxRetries: 0 }).connect({
      baseUrl: api.baseUrl, token, vaultId: fixture.scope.vaultId, client,
    });
    const abort = new AbortController();
    await runPulseLoop(backend, local, { signal: abort.signal,
      clock: { now: () => Date.now(), sleep: async () => { abort.abort(); } }, sync: { attempts: 1 } });
  }
  async function snapshot(fixture: TestAccountFixture) {
    const response = await fixture.client.get("/api/device/instructions"); expect(response.status).toBe(200);
    return instructionsSnapshotSchema.parse(await response.json());
  }

  it("retires a legacy bot README from a warm Local Vault with an unchanged received-store cursor", async () => {
    const fixture = await enrol(); const value = bot(); const id = await connect(fixture, value);
    await deliver(value, aMessage(1, "2026-03-01T09:00:00Z", { from: TOMAS, text: "original stored history" }, OPS));
    await ingest(fixture, id);
    const { items } = await (await fixture.client.get("/api/device/manifest")).json() as { items: { path: string }[] };
    const day = items.find((item) => item.path.includes("/days/"))!.path;
    const directory = day.split("/").slice(0, 2).join("/");
    const legacy = anObject({ sourceType: "telegram", sourceObjectId: String(value.id), kind: "telegramBot",
      path: `${directory}/README__${value.id}.md`, body: "legacy bot reference" });
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope,
      aCompletedPartialEnumeration(id, "incremental", [legacy]));
    await api.app.get(DeliveryBufferService).store(fixture.scope, legacy.contentHash!, Buffer.from("legacy bot reference"));
    await schema.query("update connections set instruction_catalog_sealed=null,instruction_catalog_revision=null where id=$1", [id]);
    const local = await vault(fixture); await tick(fixture, local);
    const original = await readFile(join(local.path, day), "utf8");
    expect(await readFile(join(local.path, legacy.path), "utf8")).toBe("legacy bot reference");
    const mark = telegram.calls.length;
    await ingest(fixture, id); await tick(fixture, local);
    expect(telegram.calls.slice(mark).map((call) => call.method)).toEqual(["getWebhookInfo", "getMe"]);
    expect(await lstat(join(local.path, legacy.path)).catch(() => null)).toBeNull();
    expect(await readFile(join(local.path, day), "utf8")).toBe(original);
    expect(await readFile(join(local.path, "telegram/AGENTS.md"), "utf8")).toContain("Northwind Ops");
    expect(Object.keys((await loadState(local.path)).files)).toEqual([day]);
    expect((await loadState(local.path)).deliveryReport).toMatchObject({ listed: 1, written: 0, present: 1, missing: 0 });
  }, 60_000);

  it("discovers groups and topics without extra provider calls and restores cached shared guides", async () => {
    const fixture = await enrol(); const value = bot(); const id = await connect(fixture, value);
    await deliver(value, aMessage(11, "2026-03-01T09:00:00Z", { from: TOMAS, text: "first day" }, OPS));
    const mark = telegram.calls.length;
    await ingest(fixture, id);
    expect(telegram.calls.slice(mark).map((call) => call.method)).toEqual(["getWebhookInfo", "getMe"]);
    const local = await vault(fixture);
    const requests: string[] = [];
    const record = (request: IncomingMessage): void => { requests.push(request.url ?? ""); };
    const server = api.app.getHttpServer() as Server; server.on("request", record);
    try {
      const providerMark = telegram.calls.length;
      await tick(fixture, local);
      const before = await snapshot(fixture);
      let guide = await readFile(join(local.path, "telegram/AGENTS.md"), "utf8");
      expect(guide).toContain(`## Connection ${id} · bot ${value.id}`);
      expect(guide).toContain("| Northwind Ops | 1001234567890 | -1001234567890 |");
      expect(telegram.calls.slice(providerMark)).toEqual([]);
      const fetches = requests.filter((path) => path === "/api/device/instructions").length;
      await rm(join(local.path, "telegram/AGENTS.md")); await tick(fixture, local);
      expect(await readFile(join(local.path, "telegram/AGENTS.md"), "utf8")).toBe(guide);
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(fetches);
      await deliver(value, aMessage(12, "2026-03-02T09:00:00Z", { from: TOMAS, text: "ordinary new day" }, OPS));
      await ingest(fixture, id); await tick(fixture, local);
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(fetches);
      expect((await snapshot(fixture)).version).toBe(before.version);
      const root = topicCreation(27, "2026-03-03T09:00:00Z", PRIYA, "Releases");
      await deliver(value, root, inTopic(28, "2026-03-03T10:00:00Z", 27, root, { from: TOMAS, text: "release" }));
      await ingest(fixture, id); await tick(fixture, local);
      guide = await readFile(join(local.path, "telegram/AGENTS.md"), "utf8");
      expect(guide).toContain("| Releases | 27 |");
      expect((await snapshot(fixture)).version).not.toBe(before.version);
      await ingest(fixture, id);
      const received = api.app.get(ReceivedContentStore).open(fixture.scope, id, new AbortController().signal);
      const setup = await received.changes("0", { limit: 500 });
      expect(setup.next).toBeUndefined();
      const ready = await schema.query<{ source_object_id: string }>("select source_object_id from manifest_files where connection_id=$1 and kind='telegramDay' and source_version is not null", [id]);
      expect(new Set(ready.rows.map((row) => row.source_object_id))).toEqual(new Set(setup.days.map((day) => telegramDaySourceObjectId(day.fileKey, day.topicId, day.day))));
      await deliver(value, inTopic(29, "2026-03-04T09:00:00Z", 27, root, { from: PRIYA, forum_topic_edited: { name: "Shipments" } }),
        aMessage(30, "2026-03-04T09:00:00Z", { from: PRIYA, new_chat_title: "Renamed Ops" }, FORUM));
      // Pin only the proved-rendered setup prefix; retain real xmin even while other schemas hold old transactions.
      const bounds = await received.changes("0", { limit: 1 });
      await schema.query("update connections set cursor=$2 where id=$1", [id, encodeTelegramCursor({ since: "0", horizon: bounds.horizon, scanCeiling: bounds.scanCeiling, after: setup.days.at(-1)! })]);
      await ingest(fixture, id); await tick(fixture, local);
      guide = await readFile(join(local.path, "telegram/AGENTS.md"), "utf8");
      expect(guide).toContain("| Renamed Ops |");
      expect(guide).toContain("| Shipments | 27 | Releases |");
      expect(guide).toContain("Northwind%20Ops__1001234567890/");
      expect(guide).toContain("Renamed%20Ops__1001234567890/");
      const files = Object.keys((await loadState(local.path)).files);
      expect(files.some((path) => path.includes("README__"))).toBe(false);
      const manifest = await fixture.client.get("/api/device/manifest");
      const { items } = await manifest.json() as { items: unknown[] };
      expect((await loadState(local.path)).deliveryReport?.listed).toBe(items.length);
    } finally { server.off("request", record); }
  }, 60_000);

  it("projects filename-filtered groups/topics and separates bots from ungranted and held-only content", async () => {
    const fixture = await enrol(); const firstBot = bot(); const first = await connect(fixture, firstBot);
    const root = topicCreation(27, "2026-03-03T09:00:00Z", PRIYA, "Releases");
    const secret = topicCreation(31, "2026-03-03T09:00:00Z", PRIYA, "HiddenTopic");
    const otherGroup = { id: -900000123, type: "group", title: "HiddenGroup" };
    await deliver(firstBot, root, secret, aMessage(14, "2026-03-03T09:00:00Z", { from: TOMAS, text: "hidden" }, otherGroup));
    await ingest(fixture, first);
    const secondBot = bot(); const second = await connect(fixture, secondBot);
    await deliver(secondBot, aMessage(15, "2026-03-03T09:00:00Z", { from: TOMAS, text: "another bot" }, OPS));
    await ingest(fixture, second);
    const privateBot = bot(); const ungranted = await connect(fixture, privateBot);
    await deliver(privateBot, aMessage(16, "2026-03-03T09:00:00Z", { from: TOMAS, text: "private" }, OPS));
    await ingest(fixture, ungranted);
    const heldBot = bot(); const held = await connect(fixture, heldBot, false);
    await deliver(heldBot, aMessage(17, "2026-03-03T09:00:00Z", { from: TOMAS, text: "held" }, { id: -900000124, type: "group", title: "HeldSecret" }));
    await ingest(fixture, held);
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
      device_name: "filtered Telegram", sources: [first, second, held], file_filters: { [first]: { include: ["_27_"] } },
    });
    expect(minted.status).toBe(201);
    const { code } = await minted.json() as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "filtered Telegram" }) });
    expect(redeemed.status).toBe(200);
    const { access_token: token } = await redeemed.json() as { access_token: string };
    const local = await vault(fixture); const mark = telegram.calls.length; await tick(fixture, local, token);
    const guide = await readFile(join(local.path, "telegram/AGENTS.md"), "utf8");
    expect(guide).toContain(`## Connection ${first} · bot ${firstBot.id}`);
    expect(guide).toContain(`## Connection ${second} · bot ${secondBot.id}`);
    expect(guide).toContain("| Releases | 27 |");
    for (const hidden of ["HiddenTopic", "HiddenGroup", "900000123", "HeldSecret", "900000124", String(privateBot.id), ungranted, held]) {
      expect(guide).not.toContain(hidden);
    }
    expect(telegram.calls.slice(mark)).toEqual([]);
    expect(Object.keys((await loadState(local.path)).files).filter((path) => path.includes(String(firstBot.id)))).toHaveLength(1);
  }, 60_000);

  it("keeps the completed catalog after health failure or an unreadable stored group", async () => {
    const fixture = await enrol(); const value = bot(); const id = await connect(fixture, value);
    await deliver(value, aMessage(11, "2026-03-01T09:00:00Z", { from: TOMAS, text: "first day" }, OPS));
    await ingest(fixture, id); const before = await snapshot(fixture);
    await deliver(value, aMessage(12, "2026-03-02T09:00:00Z", { from: TOMAS, new_chat_title: "not-yet-complete" }, OPS));
    telegram.failEveryCall(502);
    expect(await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date())).toEqual({ kind: "failed" });
    expect(await snapshot(fixture)).toEqual(before);
    telegram.resetCalls();
    const original = await schema.query<{ document: Buffer }>("select document_encrypted as document from telegram_groups where connection_id=$1", [id]);
    await schema.query("update telegram_groups set document_encrypted=$2 where connection_id=$1", [id, Buffer.from("unreadable")]);
    await ingest(fixture, id);
    let guide = (await snapshot(fixture)).files.find((file) => file.path === "telegram/AGENTS.md")!.content;
    expect(guide).toContain("| Northwind Ops | 1001234567890 |");
    expect(guide).not.toContain("| not-yet-complete |");
    await schema.query("update telegram_groups set document_encrypted=$2 where connection_id=$1", [id, original.rows[0]!.document]);
    await ingest(fixture, id);
    guide = (await snapshot(fixture)).files.find((file) => file.path === "telegram/AGENTS.md")!.content;
    expect(guide).toContain("| not-yet-complete | 1001234567890 |");
    await ingest(fixture, id);
    const complete = await snapshot(fixture);
    await schema.query("update telegram_groups set document_encrypted=$2 where connection_id=$1", [id, Buffer.from("unreadable")]);
    await ingest(fixture, id);
    expect(await snapshot(fixture)).toEqual(complete);
    await schema.query("update telegram_groups set document_encrypted=$2 where connection_id=$1", [id, original.rows[0]!.document]);
    await deliver(value, aMessage(13, "2026-03-03T09:00:00Z", { from: TOMAS, new_chat_title: "message-not-open" }, { ...OPS, title: "not-yet-complete" }));
    await schema.query("update telegram_messages set document_encrypted=$2 where connection_id=$1 and message_id=13", [id, Buffer.from("unreadable")]);
    await ingest(fixture, id);
    guide = (await snapshot(fixture)).files.find((file) => file.path === "telegram/AGENTS.md")!.content;
    expect(guide).toContain("| not-yet-complete | 1001234567890 |");
    expect(guide).not.toContain("| message-not-open |");
  }, 60_000);


  it("delivers migration split links only when both counterpart histories are Device-visible", async () => {
    const fixture = await enrol(); const value = bot(); const id = await connect(fixture, value);
    const old = { id: -900001001, type: "group", title: "Migrating group" };
    const supergroup = { id: -1000900001001, type: "supergroup", title: "Migrating group" };
    await deliver(value, aMessage(1, "2026-03-01T09:00:00Z", { from: TOMAS, text: "old history" }, old),
      aMessage(1, "2026-03-01T09:01:00Z", { from: TOMAS, text: "new history rendered independently" }, supergroup));
    await ingest(fixture, id);
    const before = await snapshot(fixture);
    const pair = migrationPair({ old, supergroup, by: PRIYA, date: "2026-03-02T09:00:00Z", oldMessageId: 2, newMessageId: 2 });
    telegram.post(value.id, pair.migrateFrom); telegram.post(value.id, pair.migrateTo);
    expect(await telegram.deliverPending(value.id)).toEqual([200, 200]);
    await ingest(fixture, id);
    const local = await vault(fixture); await tick(fixture, local);
    const guide = await readFile(join(local.path, "telegram/AGENTS.md"), "utf8");
    expect(guide).toContain("later messages under key 1000900001001");
    expect(guide).toContain("continues key 900001001");
    expect((await snapshot(fixture)).version).not.toBe(before.version);
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
      device_name: "old history only", sources: [id], file_filters: { [id]: { include: ["900001001_"], exclude: ["1000900001001_"] } },
    });
    expect(minted.status).toBe(201);
    const { code } = await minted.json() as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "old history only" }) });
    const { access_token: token } = await redeemed.json() as { access_token: string };
    const filtered = await vault(fixture); await tick(fixture, filtered, token);
    const privateGuide = await readFile(join(filtered.path, "telegram/AGENTS.md"), "utf8");
    expect(privateGuide).toContain("| Migrating group | 900001001 |");
    expect(privateGuide).not.toContain("1000900001001");
    expect(privateGuide).not.toContain("later messages under key");
  }, 60_000);


  it("backfills an unchanged store after Buffer expiry and never resurrects a disconnected episode", async () => {
    const fixture = await enrol(); const value = bot(); const id = await connect(fixture, value);
    await deliver(value, aMessage(1, "2026-03-01T09:00:00Z", { from: TOMAS, text: "stored archive" }, OPS));
    await ingest(fixture, id); await ingest(fixture, id);
    const before = await snapshot(fixture);
    await schema.query("update connections set instruction_catalog_sealed=null,instruction_catalog_revision=null where id=$1", [id]);
    await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
    expect((await api.app.get(DeliveryBufferService).sweep(new Date())).collected).toBeGreaterThan(0);
    const mark = telegram.calls.length; await ingest(fixture, id);
    expect(telegram.calls.slice(mark).map((call) => call.method)).toEqual(["getWebhookInfo", "getMe"]);
    expect(await snapshot(fixture)).toEqual(before);
    const local = await vault(fixture); const providerMark = telegram.calls.length; await tick(fixture, local);
    expect(await readFile(join(local.path, "telegram/AGENTS.md"), "utf8")).toBe(before.files.find((file) => file.path === "telegram/AGENTS.md")!.content);
    expect(telegram.calls.slice(providerMark)).toEqual([]);
    const hold = telegram.holdNext("getMe");
    const delayed = refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date());
    await hold.reached;
    try {
      expect((await postAsBrowser(api, `/api/dashboard/connections/${id}/disconnect`, fixture.browser, {})).status).toBe(200);
    } finally { hold.release(); }
    await delayed;
    expect((await snapshot(fixture)).files.map((file) => file.path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
    const reattached = await connect(fixture, value);
    await ingest(fixture, reattached);
    expect((await snapshot(fixture)).files.map((file) => file.path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
  }, 60_000);

});
