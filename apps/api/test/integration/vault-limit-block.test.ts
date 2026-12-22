import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { drizzle } from "drizzle-orm/node-postgres";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createMoat8V1Backend, loadState, saveState, SyncSupervisor } from "@moat8/client-core";
import { AccountPlanService, AccountDeleting, AccountPlanUnavailable } from "../../src/modules/billing/access.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { SourceWorkBlocked } from "../../src/modules/billing/source-work-policy.js";
import { type Entity } from "../../src/modules/ingestion/entity.js";
import type { SourceSession } from "../../src/modules/ingestion/source-session.js";
import { pastedAccess } from "../../src/modules/ingestion/credential-authorizer.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { RedisRequestBudget } from "../../src/modules/ingestion/redis-request-budget.js";
import { budgetSleep } from "../../src/modules/ingestion/request-budget.js";
import { QueueService } from "../../src/platform/queue/queue.module.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { createDatabaseHandle, type Database } from "../../src/platform/db/database.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { sql } from "../../src/modules/ingestion/sql-text.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { connectionReadJobId } from "../../src/modules/vault/refresh-jobs.js";
import { MetricsService } from "../../src/platform/metrics/metrics.service.js";
import { REFRESH_QUEUE } from "../../src/platform/queue/queue-names.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PREPARATION_RETRY_AFTER_SECONDS, PreparationQueue } from "../../src/modules/vault/preparation-queue.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { refreshWith } from "../support/bounded-refresh.js";
import { sample } from "../support/exposition.js";
import { withRefreshQueue } from "../support/queue.js";
import { listenOnEphemeralPort } from "../support/ephemeral-server.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { aCensusPlugin, aTestPlugin, anEntity, type TestRaw } from "../support/source-plugin.js";
import { beginRead, collectEntities } from "../support/vendored-worker.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, postAsBrowser } from "../support/sign-in.js";

describeIntegration("Vault limit block retains delivery", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle; let api: TestApi;
  let reads = 0;
  const addressedGates = new Map<string, () => Promise<void>>();
  const walks = new Map<string, (session: SourceSession) => AsyncGenerator<Entity<TestRaw>>>();
  const sqlWalks = new Map<string, (session: SourceSession) => AsyncGenerator<Entity<TestRaw>>>();
  let providerUrl: string;
  const requests: string[] = [];
  let respond: ((response: ServerResponse) => void) | undefined;
  const provider = createServer((request, response) => {requests.push(request.url!); if (respond) respond(response); else response.end("ok");});
  beforeAll(async () => {
    providerUrl = (await listenOnEphemeralPort(provider, "quota-provider")).url;
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: "true", METRICS_PORT: "0", METRICS_HOST: "127.0.0.1"}});
    api.app.get(SourceRegistry).register(aTestPlugin({
      authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(providerUrl).host]},
      budget: {[new URL(providerUrl).host]: {quota: "quota-provider", capacity: 100, refillPerMinute: 400, costPerCall: 1, maxInFlight: 1}},
      extractor: {enumerate: async function* (session, context) {
      reads += 1;
      const walk = walks.get(context.connectionId);
      if (walk) {yield* walk(session); return;}
      yield anEntity("available", "available now");
      yield anEntity("missing", "new missing contents");
    }}}));
    api.app.get(SourceRegistry).register(aCensusPlugin({sourceType: "addressed-recovery", extractor: {
      census: async () => (async function* () {yield {sourceObjectId: "available", kind: "note", version: "v1"}; yield {sourceObjectId: "missing", kind: "note", version: "v1"};})(),
      fetchObject: async (_session, context, ref) => {
        await addressedGates.get(context.connectionId)?.();
        return {...anEntity(ref.sourceObjectId, ref.sourceObjectId === "available" ? "available now" : "new missing contents"), sourceType: "addressed-recovery"};
      },
    }}));
    api.app.get(SourceRegistry).register(aTestPlugin({sourceType: "sql-limit-fixture", authKind: {kind: "directConn", driver: "postgres"},
      budget: {sql: {quota: "quota-sql", capacity: 10, refillPerMinute: 40, costPerCall: 1}},
      extractor: {enumerate: (session, context) => sqlWalks.get(context.connectionId)!(session)},
    }));
  });
  afterAll(async () => { await api?.close(); await google?.close(); await new Promise<void>((resolve) => provider.close(() => resolve())); });

  async function connect(fixture: TestAccountFixture, sourceType = "test-source") {
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const connection = await lifecycle.beginConnect(fixture.scope, {sourceType, typedName: "notes", config: {}});
    return lifecycle.completeConnect(fixture.scope, connection.id, {
      providerAccountId: newUuidV7(), accountName: null, nameEntersPath: false, credentialOwnerId: null,
      credential: {kind: "apiKey", secret: JSON.stringify({accessToken: "fixture"})},
    });
  }
  // Existing excess can survive a downgrade/cap change; do not use admission to create it.
  async function excess(fixture: TestAccountFixture) {
    for (let i = 0; i < 3; i++) await schema.query(
      "insert into connections (id,vault_id,source_type,account_label,config,state,connected_at) values ($1,$2,'test-source','carried forward','{}','active',now())",
      [newUuidV7(), fixture.scope.vaultId],
    );
  }

  async function pausedRefresh(quota: string, providerAccountId: string) {
    expect(providerAccountId).toEqual(expect.any(String));
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => {entered = resolve;});
    const gate = new Promise<void>(resolve => {release = resolve;});
    const queues = api.app.get(QueueService);
    const budget = new RedisRequestBudget({redis: () => queues.client, prefix: `${api.queuePrefix}:budget:`,
      // Gate only the existing clock boundary after real Redis computed an empty/paused bucket.
      sleep: async (ms, signal) => {entered(); await gate; await budgetSleep(ms, signal);},
    });
    await budget.pause({quota, providerAccountId}, Date.now() + 2_000);
    return {refresh: refreshWith(api.app, {budget}), waiting, release};
  }

  it.each(["Vault block", "confirmed Connection pause", "addressed Prepare"])("%s returns queued for blocked misses, downloads available files and retains listed missing local copies", async (stop) => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const connection = await connect(fixture, stop === "addressed Prepare" ? "addressed-recovery" : "test-source");
    const refresh = api.app.get(RefreshService);
    await refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    const backend = createMoat8V1Backend({baseUrl: api.baseUrl}).connect({baseUrl: api.baseUrl, token: fixture.accessToken, vaultId: fixture.scope.vaultId, client: {id: "limit", name: "fixture", version: "9.9.9", platform: "test", kind: "cli"}});
    let manifest = await backend.fetchManifest({});
    const available = manifest.items.find((item) => item.path.includes("available"))!;
    const missing = manifest.items.find((item) => item.path.includes("missing"))!;
    await schema.query("delete from buffer_objects where vault_id=$1 and content_hash=$2", [fixture.scope.vaultId, missing.contentHash]);
    await excess(fixture);
    expect(await api.app.get(AccountPlanService).summary(fixture.accountId)).toMatchObject({connection_usage: 4, connection_limit: 3, over_limit: true});
    if (stop === "confirmed Connection pause") {
      const snapshot = await (await fetch(`${api.baseUrl}/api/dashboard/connections/quota-selection`, {headers: {cookie: `session=${fixture.browser.session}`}})).json() as {fingerprint: string; selectable_ids: string[]};
      const response = await postAsBrowser(api, "/api/dashboard/connections/quota-selection", fixture.browser, {fingerprint: snapshot.fingerprint, selected_ids: snapshot.selectable_ids.filter((id) => id !== connection.id)});
      expect(response.status).toBe(200);
      expect(await api.app.get(AccountPlanService).summary(fixture.accountId)).toMatchObject({connection_usage: 3, over_limit: false});
      expect((await backend.pulse({manifestVersion: manifest.manifestVersion})).status).toBe("behind");
      manifest = await backend.fetchManifest({});
    }
    const before = reads;
    const prepared = await backend.prepare({paths: [missing.path, available.path, "absent.md"]});
    expect(prepared.results).toEqual([
      {path: missing.path, outcome: "queued", retryAfterSeconds: PREPARATION_RETRY_AFTER_SECONDS},
      {path: available.path, outcome: "available", retryAfterSeconds: null},
      {path: "absent.md", outcome: "gone", retryAfterSeconds: null},
    ]);
    expect(await api.app.get(PreparationQueue).pending(fixture.scope)).toEqual([]);
    await expect(refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true})).rejects.toThrow();
    await expect(refresh.prepareUnit(fixture.scope, {connectionId: connection.id, sourceType: "test-source"}, new Date())).rejects.toThrow();
    expect(reads).toBe(before);
    expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(missing.path)}`)).status).toBe(503);
    expect((await fixture.client.get("/api/device/instructions")).status).toBe(200);
    expect((await backend.pulse({manifestVersion: manifest.manifestVersion})).status).toBe("up_to_date");
    const folder = await mkdtemp(join(tmpdir(), "moat8-limit-delivery-"));
    const sleeps: number[] = [];
    const supervisor = new SyncSupervisor({ clock: { now: Date.now, sleep: async ms => { sleeps.push(ms); } } });
    supervisor.add({ backend, vault: { label: "Free", vaultId: fixture.scope.vaultId, path: folder } });
    try {
      await mkdir(dirname(join(folder, missing.path)), {recursive: true});
      await writeFile(join(folder, missing.path), "previous local contents");
      const state = await loadState(folder);
      state.files[missing.path] = {contentHash: "previous", size: 23};
      state.files["actually-deleted.md"] = {contentHash: "stale", size: 5};
      await writeFile(join(folder, "actually-deleted.md"), "stale");
      await saveState(folder, state);
      const [cycle] = await supervisor.syncNow();
      expect(cycle).toMatchObject({ error: null, skipped: false });
      const result = cycle!.result;
      expect(result).toMatchObject({missing: [missing.path], failed: 0, deleted: 1});
      expect(sleeps).toEqual([30_000, 30_000]);
      expect(await readFile(join(folder, missing.path), "utf8")).toBe("previous local contents");
      expect(await readFile(join(folder, available.path), "utf8")).toContain("available now");
      expect((await loadState(folder)).missing).toEqual([missing.path]);
      expect(reads).toBe(before);
      if (stop !== "confirmed Connection pause") {
        const other = (await schema.query("select id from connections where vault_id=$1 and id<>$2 limit 1", [fixture.scope.vaultId, connection.id])).rows[0]!.id as string;
        await api.app.get(ConnectionLifecycleService).disconnect(fixture.scope, other);
      } else {
        expect((await api.app.get(BillingOperatorService).execute({action: "grant", accountId: fixture.accountId, operationId: newUuidV7(), actor: "fixture", reason: "Synthetic resumption", indefinite: true, evidence: "fixture:delivery-recovery"})).exitCode).toBe(0);
      }
      expect((await backend.pulse({manifestVersion: manifest.manifestVersion})).status).toBe("behind");
      const unblocked = await backend.fetchManifest({});
      expect(BigInt(unblocked.manifestVersion!)).toBe(BigInt(manifest.manifestVersion!) + 1n);
      let started!: () => void, release!: () => void;
      const waiting = new Promise<void>((resolve) => {started = resolve;});
      const gate = new Promise<void>((resolve) => {release = resolve;});
      addressedGates.set(connection.id, async () => {started(); await gate;});
      walks.set(connection.id, async function* () {started(); await gate; yield anEntity("available", "available now"); yield anEntity("missing", "new missing contents");});
      const reading = stop !== "confirmed Connection pause"
        ? refresh.prepareUnit(fixture.scope, {connectionId: connection.id, sourceType: stop === "addressed Prepare" ? "addressed-recovery" : "test-source",
          ...(stop === "addressed Prepare" ? {sourceObjectId: "missing", kind: "note"} : {})}, new Date())
        : refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
      await waiting;
      try {
        const [early] = await supervisor.syncNow();
        expect(early).toMatchObject({ error: null, skipped: false, result: { missing: [missing.path] } });
        expect(await readFile(join(folder, missing.path), "utf8")).toBe("previous local contents");
        expect((await backend.pulse({manifestVersion: unblocked.manifestVersion})).status).toBe("up_to_date");
      } finally {release(); await reading;}
      expect((await backend.pulse({manifestVersion: unblocked.manifestVersion})).status).toBe("behind");
      const restored = await backend.fetchManifest({});
      expect(restored.items).toEqual(unblocked.items);
      expect(BigInt(restored.manifestVersion!)).toBe(BigInt(unblocked.manifestVersion!) + 1n);
      expect((await supervisor.syncNow())[0]).toMatchObject({ error: null, skipped: false });
      expect((await loadState(folder)).missing).toEqual([]);
      expect(await readFile(join(folder, missing.path), "utf8")).toContain("new missing contents");
      await refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
      expect((await backend.pulse({manifestVersion: restored.manifestVersion})).status).toBe("up_to_date");
    } finally { await supervisor.stop(); await rm(folder, {recursive: true, force: true}); }
  });
  it("stops a running pass at the next render boundary, lands complete portions and preserves unseen files, cursor and stamps", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const connection = await connect(fixture);
    const refresh = api.app.get(RefreshService);
    walks.set(connection.id, async function* () {yield anEntity("old");});
    await refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    await schema.query("update connections set cursor='old-position' where id=$1", [connection.id]);
    const progress = () => schema.query("select cursor,state,last_read_at,last_read_failed_at,last_full_read_at from connections where id=$1", [connection.id]);
    const before = (await progress()).rows;
    walks.set(connection.id, async function* () {
      yield anEntity("safe");
      await excess(fixture);
      yield anEntity("blocked");
    });
    await expect(refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true})).rejects.toBeInstanceOf(SourceWorkBlocked);
    const listing = await fixture.client.get("/api/device/manifest");
    expect(listing.status).toBe(200);
    const body = await listing.json() as {items: {path: string}[]};
    expect(body.items.map((item) => item.path).sort()).toEqual(["test-source/Note old-old.md", "test-source/Note safe-safe.md"]);
    expect((await progress()).rows).toEqual(before);
    await schema.query("update connections set state='disconnected' where vault_id=$1 and id<>$2", [fixture.scope.vaultId, connection.id]);
    walks.set(connection.id, async function* () {yield anEntity("safe"); yield anEntity("resumed");});
    await refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    const resumed = await fixture.client.get("/api/device/manifest");
    expect((await resumed.json() as {items: {path: string}[]}).items.map((item) => item.path).sort()).toEqual(["test-source/Note resumed-resumed.md", "test-source/Note safe-safe.md"]);
  });

  it("rechecks after a budget wait before any HTTP request", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const connection = await connect(fixture);
    const {refresh, waiting, release} = await pausedRefresh("quota-provider", connection.providerAccountId!);
    walks.set(connection.id, async function* (session) {
      await session.http().send({method: "GET", url: `${providerUrl}/after-budget`});
      yield anEntity("should-not-land");
    });
    const before = requests.length;
    const reading = refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    const stopped = expect(reading).rejects.toBeInstanceOf(SourceWorkBlocked);
    await waiting;
    await excess(fixture);
    release();
    await stopped;
    expect(requests.length).toBe(before);
  });

  it("rechecks after a provider semaphore wait and stops without classifying a quota stop as a bad credential", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const connection = await connect(fixture);
    let first!: () => void; let finish!: () => void;
    const started = new Promise<void>((resolve) => {first = resolve;});
    const gate = new Promise<void>((resolve) => {finish = resolve;});
    respond = (response) => {first(); void gate.then(() => response.end("ok"));};
    walks.set(connection.id, async function* (session) {
      await Promise.all([session.http().send({method: "GET", url: `${providerUrl}/first`}), session.http().send({method: "GET", url: `${providerUrl}/second`})]);
      yield anEntity("blocked");
    });
    const before = requests.length;
    const reading = api.app.get(RefreshService).readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    const stopped = expect(reading).rejects.toBeInstanceOf(SourceWorkBlocked);
    await started;
    await excess(fixture);
    finish();
    try { await stopped; } finally {respond = undefined;}
    expect(requests.slice(before)).toHaveLength(1);
    expect((await schema.query("select state,last_read_failed_at from connections where id=$1", [connection.id])).rows).toEqual([{state: "active", last_read_failed_at: null}]);
  });

  it("ends a worker-channel read on a quota stop without redispatching or completing its cursor", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const connection = await connect(fixture);
    const {refresh, waiting, release} = await pausedRefresh("quota-provider", connection.providerAccountId!);
    walks.set(connection.id, async function* (session) {
      const worker = beginRead({source: "fixture.entities", config: {channelRequests: [{method: "GET", url: `${providerUrl}/from-worker`, headers: {}, bodyBase64: null}]}, cursor: null}, {http: session.http()});
      try {
        await collectEntities(worker);
        expect(worker.cursorOut).toBeNull();
        yield anEntity("blocked");
      } finally {await worker.end();}
    });
    const before = requests.length;
    const reading = refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    const stopped = expect(reading).rejects.toBeInstanceOf(SourceWorkBlocked);
    await waiting;
    await excess(fixture);
    release();
    await stopped;
    expect(requests.length).toBe(before);
    expect((await schema.query("select state,cursor,last_read_failed_at from connections where id=$1", [connection.id])).rows).toEqual([{state: "active", cursor: null, last_read_failed_at: null}]);
  });

  it("keeps mixed Prepare outcomes independent when one Connection is tariff-paused", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const blocked = await connect(fixture);
    const eligible = await connect(fixture);
    walks.set(blocked.id, async function* () {yield anEntity("paused");});
    walks.set(eligible.id, async function* () {yield anEntity("eligible");});
    const refresh = api.app.get(RefreshService);
    await refresh.readConnection(fixture.scope, blocked.id, new Date(), {afterConnect: true});
    await refresh.readConnection(fixture.scope, eligible.id, new Date(), {afterConnect: true});
    const page = await (await fixture.client.get("/api/device/manifest")).json() as {items: {path: string}[]};
    await schema.query("delete from buffer_objects where vault_id=$1", [fixture.scope.vaultId]);
    await schema.query("update connections set tariff_paused=true where id=$1", [blocked.id]);
    const prepared = await fixture.client.post("/api/device/prepare", {paths: page.items.map((item) => item.path)});
    expect(prepared.status).toBe(200);
    expect((await prepared.json() as {results: {outcome: string}[]}).results.map((result) => result.outcome)).toEqual(["queued", "queued"]);
    expect(await api.app.get(PreparationQueue).pending(fixture.scope)).toMatchObject([{unitKey: `${eligible.id} test-source`}]);
    await fixture.client.post("/api/device/pulse", {manifest_version: null});
    expect(await refresh.fanOut(fixture.scope, new Date())).toMatchObject({kind: "fanned-out", enqueued: [eligible.id]});
    await expect(refresh.readConnection(fixture.scope, blocked.id, new Date(), {afterConnect: true})).rejects.toBeInstanceOf(SourceWorkBlocked);
  });

  it.each(["query", "copyOut"] as const)("rechecks before SQL %s after its lazy budget wait", async (method) => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(fixture.scope, {sourceType: "sql-limit-fixture", typedName: "fixture database", config: {}});
    const connection = await lifecycle.completeConnect(fixture.scope, created.id, {providerAccountId: newUuidV7(), accountName: null, nameEntersPath: false, credentialOwnerId: null,
      credential: {kind: "directConn", secret: JSON.stringify({host: "127.0.0.1", port: 1, database: "fixture", user: "fixture", password: "fixture", tls: {mode: "encrypt"}})},
    });
    const {refresh, waiting, release} = await pausedRefresh("quota-sql", connection.providerAccountId!);
    sqlWalks.set(connection.id, async function* (session) {
      if (method === "query") await session.sql().query(sql`SELECT 1`);
      else for await (const _chunk of session.sql().copyOut(sql`SELECT 1`)) { /* consume the lazy COPY */ }
      yield anEntity("blocked");
    });
    const reading = refresh.readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    const stopped = expect(reading).rejects.toBeInstanceOf(SourceWorkBlocked);
    await waiting;
    await excess(fixture);
    release();
    await stopped;
    expect((await schema.query("select state,last_read_failed_at from connections where id=$1", [connection.id])).rows).toEqual([{state: "active", last_read_failed_at: null}]);
  });

  it("leaves quota enforcement off by default for existing excess usage", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const connection = await connect(fixture);
    await excess(fixture);
    const disabled = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: undefined}});
    try {
      disabled.app.get(SourceRegistry).register(aTestPlugin());
      expect((await disabled.app.get(AccountPlanService).summary(fixture.accountId)).over_limit).toBe(true);
      expect(await disabled.app.get(RefreshService).readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true})).toMatchObject({kind: "read"});
    } finally {await disabled.close();}
  });

  it("uses the trusted leased executor for route availability without taking a second pool client, still refusing deletion and unavailable facts", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const database = api.app.get(DatabaseService);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {release = resolve;});
    // Hold the API's 13 clients; the trusted executor below is a separate leased autocommit client.
    const leases = Array.from({length: 13}, () => {
      let arrived!: () => void;
      const ready = new Promise<void>((resolve) => {arrived = resolve;});
      const done = database.db.transaction(async () => {arrived(); await held;});
      return {ready, done};
    });
    await Promise.all(leases.map((lease) => lease.ready));
    const handle = createDatabaseHandle({connectionString: api.app.get(ConfigService).config.databaseUrl!, maxConnections: 1});
    const client = await handle.pool.connect();
    const availabilityExecutor = drizzle({client}) as Database;
    const controller = new AbortController();
    try {
      const plugin = api.app.get(SourceRegistry).require("test-source");
      const session = api.app.get(SourceRuntime).openSession({scope: fixture.scope, connectionId: newUuidV7(), plugin,
        availabilityExecutor, access: pastedAccess(plugin.authKind, "fixture"), signal: controller.signal,
        budgetIdentity: {kind: "discovery", connectionId: newUuidV7()},
      });
      expect((await session.http().send({method: "GET", url: `${providerUrl}/leased-availability`})).status).toBe(200);
      await schema.query("insert into billing_accounts (account_id,deleting) values ($1,true)", [fixture.accountId]);
      await expect(session.http().send({method: "GET", url: `${providerUrl}/must-not-run`})).rejects.toBeInstanceOf(AccountDeleting);
      await schema.query("update billing_accounts set deleting=false where account_id=$1", [fixture.accountId]);
      await schema.query("alter table billing_accounts rename to unavailable_accounts");
      try {await expect(session.http().send({method: "GET", url: `${providerUrl}/must-not-run`})).rejects.toBeInstanceOf(AccountPlanUnavailable);}
      finally {await schema.query("alter table unavailable_accounts rename to billing_accounts");}
    } finally {controller.abort(); client.release(); await handle.close(); release(); await Promise.all(leases.map((lease) => lease.done));}
  });

  it("settles a queued quota stop as skipped without a failure/retry label, while local availability failures still fail", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const connection = await connect(fixture);
    await api.app.get(RefreshQueue).requestRead(fixture.scope, connection.id, REFRESH_QUEUE, {afterConnect: true});
    await excess(fixture);
    const consumer = api.app.get(RefreshConsumer);
    const metrics = api.app.get(MetricsService);
    const before = await metrics.render();
    const failedBefore = sample(before, "m8r_refresh_attempts_total", {kind: "connection-read", outcome: "failed"}) ?? 0;
    const stoppedBefore = sample(before, "m8r_refresh_attempts_total", {kind: "connection-read", outcome: "skipped_blocked"}) ?? 0;
    await withRefreshQueue(api.queuePrefix, async (queue) => {
      const job = (await queue.getJob(connectionReadJobId(connection.id)))!;
      expect(await consumer.consume(job)).toEqual({kind: "skipped-blocked"});
      const blocked = await metrics.render();
      expect(sample(blocked, "m8r_refresh_attempts_total", {kind: "connection-read", outcome: "skipped_blocked"})).toBe(stoppedBefore + 1);
      expect(sample(blocked, "m8r_refresh_attempts_total", {kind: "connection-read", outcome: "failed"}) ?? 0).toBe(failedBefore);
      expect((await schema.query("select cursor,last_read_at,last_read_failed_at from connections where id=$1", [connection.id])).rows).toEqual([{cursor: null, last_read_at: null, last_read_failed_at: null}]);
      await schema.query("alter table billing_accounts rename to unavailable_accounts");
      try {await expect(consumer.consume(job)).rejects.toBeInstanceOf(AccountPlanUnavailable);}
      finally {await schema.query("alter table unavailable_accounts rename to billing_accounts");}
      expect(sample(await metrics.render(), "m8r_refresh_attempts_total", {kind: "connection-read", outcome: "failed"})).toBe(failedBefore + 1);
    });
  });

});
