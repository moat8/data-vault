import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMoat8V1Backend, loadState, SyncSupervisor, type CoreEvent, type VaultBackend } from "@moat8/client-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineGoogleDriveSource, GOOGLE_DRIVE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/google-drive/google-drive.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { DEFAULT_MANIFEST_PAGE_SIZE } from "../../src/modules/vault/manifest.service.js";
import type { EnumeratedObject } from "../../src/modules/vault/enumeration.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { quickLadder, refreshWith } from "../support/bounded-refresh.js";
import { enrollTestVault } from "../support/client-enrollment.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { anObject } from "../support/enumeration.js";
import { FAKE_MY_DRIVE_ROOT_ID, startFakeDrive, type FakeDrive } from "../support/fake-drive.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

// Historical rows are seeded through public reconciliation: current Runtime correctly cannot emit .html.
// Provider reads, Buffer, HTTP, enrollment, client lifecycle and temporary disk are otherwise real.
describeIntegration("HTML policy through the real Device and its Local Vault", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle, drive: FakeDrive, api: TestApi;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    drive = await startFakeDrive();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { FIXTURE_SOURCE_ENABLED: "true" } });
    Object.assign(api.app.get(SourceRegistry).require(GOOGLE_DRIVE_SOURCE_TYPE), defineGoogleDriveSource(drive.endpoints));
    // No background consumer: ordinary reads are driven explicitly, so provider-free assertions are exact.
  }, 60_000);
  afterAll(async () => { await api?.close(); await drive?.close(); await google?.close(); });

  const account = async () => {
    api.resetRegistrationLimit();
    return createTestAccount({ api, google, schema, identity: { sub: newUuidV7(), email: `${newUuidV7()}@example.com` } });
  };
  const device = async (fixture: TestAccountFixture, decorate?: (raw: VaultBackend) => VaultBackend) => {
    const folder = await mkdtemp(join(tmpdir(), "moat8-html-device-"));
    const client = { id: newUuidV7(), name: "HTML transition test", version: "9.9.9", platform: "test", kind: "cli" as const };
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: client.name, sources: "all" });
    expect(minted.status).toBe(201);
    const { code } = await minted.json() as { code: string };
    const factory = createMoat8V1Backend({ baseUrl: api.baseUrl });
    const enrolled = await enrollTestVault(factory, { setupCode: code, client, localPath: folder, baseUrl: api.baseUrl });
    const raw = factory.connect({ baseUrl: api.baseUrl, token: enrolled.deviceToken, vaultId: enrolled.vaultId, client });
    const backend = decorate?.(raw) ?? raw;
    const events: CoreEvent[] = [];
    const supervisor = new SyncSupervisor({ sync: { attempts: 1, noRepair: true }, onEvent: (_label, event) => events.push(event) });
    supervisor.add({ backend, vault: { path: folder, label: "test", vaultId: enrolled.vaultId } });
    return { folder, backend, events, supervisor, client, factory, enrolled,
      sync: async (signal?: AbortSignal) => (await supervisor.syncNow(undefined, { signal }))[0]!,
      close: async () => { await supervisor.stop(); await rm(folder, { recursive: true, force: true }); } };
  };
  const connection = async (fixture: TestAccountFixture, folder: string) => {
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const row = await lifecycle.beginConnect(fixture.scope, { sourceType: GOOGLE_DRIVE_SOURCE_TYPE, typedName: "fake Drive", config: { selection: [folder] } });
    await lifecycle.completeConnect(fixture.scope, row.id, { providerAccountId: newUuidV7(), credentialOwnerId: null, accountName: null, nameEntersPath: false,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: "fake-provider-token", refreshToken: "not-used" }) } });
    await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, row.id, new Date(), { afterConnect: true });
    return row.id;
  };
  const facts = async (id: string) => (await schema.query<{ source_object_id: string; kind: string; path: string; content_hash: string; size_bytes: string; source_version: string | null }>(
    "select source_object_id,kind,path,content_hash,size_bytes,source_version from manifest_files where connection_id=$1 order by source_object_id", [id])).rows;
  const localExclusion = async (fixture: TestAccountFixture, id: string) => {
    const live = (await new ConnectionsRepository(schema.db).findById(fixture.scope, id))!;
    return api.app.get(ReconciliationService).excludeSavedHtml(fixture.scope, live);
  };
  const savedHistory = async (fixture: TestAccountFixture, htmlCount: number, supportedCount: number) => {
    const id = await aConnection(schema, fixture.scope);
    const body = "previously delivered bytes\n";
    const html = Array.from({ length: htmlCount }, (_, i) => anObject({ sourceObjectId: `html-${i}`, path: `fixture/old-${i}.html`, body }));
    const supported = Array.from({ length: supportedCount }, (_, i) => anObject({ sourceObjectId: `keep-${i}`, path: `fixture/keep-${i}.txt`, body }));
    await api.app.get(DeliveryBufferService).store(fixture.scope, html[0]!.contentHash!, Buffer.from(body));
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, { connectionId: id, result: {
      outcome: "completed", coverage: "full-connection", objects: [...html, ...supported],
    } });
    return { id, html, supported, body };
  };

  it("delivers historical .HTML, excludes it without provider requests, and deletes the tracked local copy on completed Sync", async () => {
    const fixture = await account(), folder = newUuidV7(), html = `${folder}-html`, json = `${folder}-json`;
    drive.put({ id: folder, name: "history.html", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
    drive.put({ id: html, name: "page.txt", mimeType: "text/plain", parents: [folder], content: "historical HTML bytes\n" });
    drive.put({ id: json, name: "data.json", mimeType: "application/json", parents: [folder], content: '{ "kept": true }\n' });
    const id = await connection(fixture, folder);
    const before = await facts(id), original = before.find(row => row.source_object_id === html)!, supported = before.find(row => row.source_object_id === json)!;
    const oldPath = original.path.replace(/\.txt$/, ".HTML");
    const historical: EnumeratedObject = { sourceType: GOOGLE_DRIVE_SOURCE_TYPE, sourceObjectId: html, kind: original.kind,
      path: oldPath, contentHash: original.content_hash, sizeBytes: Number(original.size_bytes), version: original.source_version };
    const parent: EnumeratedObject = { sourceType: GOOGLE_DRIVE_SOURCE_TYPE, sourceObjectId: json, kind: supported.kind,
      path: supported.path, contentHash: supported.content_hash, sizeBytes: Number(supported.size_bytes), version: supported.source_version };
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, { connectionId: id, result: {
      outcome: "completed", coverage: "incremental", objects: [historical], memberships: [{ parent, child: historical }],
    } });
    const local = await device(fixture);
    try {
      expect(await local.sync()).toMatchObject({ error: null, result: { downloaded: 2, deleted: 0, missing: [] } });
      expect(await readFile(join(local.folder, oldPath), "utf8")).toBe("historical HTML bytes\n");
      expect((await loadState(local.folder)).files[oldPath]).toBeDefined();
      const oldManifest = await local.backend.fetchManifest({});
      expect((await local.backend.prepare({ paths: [oldPath] })).results).toMatchObject([{ path: oldPath, outcome: "unretrievable" }]);
      const requests = drive.requests.length;
      expect(await localExclusion(fixture, id)).toBe(1);
      expect(drive.requests).toHaveLength(requests);
      const after = await local.backend.fetchManifest({});
      expect(BigInt(after.manifestVersion!)).toBeGreaterThan(BigInt(oldManifest.manifestVersion!));
      expect(after.items.map(row => row.path)).toEqual([supported.path]);
      expect((await schema.query("select * from manifest_file_memberships")).rows).toEqual([]);
      expect((await local.backend.prepare({ paths: [oldPath] })).results).toMatchObject([{ path: oldPath, outcome: "gone" }]);
      expect(await local.sync()).toMatchObject({ error: null, result: { deleted: 1, cleanupSkipped: false, missing: [] } });
      await expect(readFile(join(local.folder, oldPath))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await loadState(local.folder)).files[oldPath]).toBeUndefined();
      expect(await readFile(join(local.folder, supported.path), "utf8")).toBe('{ "kept": true }\n');
      expect(await localExclusion(fixture, id)).toBe(0);
      await local.sync();
      await expect(readFile(join(local.folder, oldPath))).rejects.toMatchObject({ code: "ENOENT" });
      expect(drive.requests).toHaveLength(requests);
    } finally { await local.close(); }
  }, 60_000);

  it("retains historical MD, htm and xhtml until complete original metadata observation, then Sync removes only those files", async () => {
    const fixture = await account(), folder = newUuidV7();
    drive.put({ id: folder, name: "gradual", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
    const targets = [
      { id: `${folder}-hidden`, suffix: ".md", name: "opaque", mimeType: "Text/HTML; charset=utf-8" },
      { id: `${folder}-htm`, suffix: ".htm", name: "page.HTM", mimeType: "application/pdf" },
      { id: `${folder}-xhtml`, suffix: ".xhtml", name: "page.xhtml", mimeType: "application/pdf" },
    ];
    const lookalike = `${folder}-lookalike`, json = `${folder}-json`;
    for (const target of targets) drive.put({ id: target.id, name: `${target.id}.txt`, mimeType: "text/plain", parents: [folder], content: "retained historical bytes\n" });
    drive.put({ id: lookalike, name: "page.html.md", mimeType: "text/plain", parents: [folder], content: "supported Markdown\n" });
    drive.put({ id: json, name: "data.json", mimeType: "application/json", parents: [folder], content: '{ "stable": true }\n' });
    const id = await connection(fixture, folder), before = await facts(id);
    const historical = targets.map(target => {
      const saved = before.find(row => row.source_object_id === target.id)!;
      return { sourceType: GOOGLE_DRIVE_SOURCE_TYPE, sourceObjectId: target.id, kind: saved.kind,
        path: saved.path.replace(/\.txt$/, target.suffix), contentHash: saved.content_hash,
        sizeBytes: Number(saved.size_bytes), version: saved.source_version };
    });
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, { connectionId: id, result: {
      outcome: "completed", coverage: "incremental", objects: historical,
    } });
    const local = await device(fixture);
    try {
      expect(await local.sync()).toMatchObject({ error: null, result: { downloaded: 5, missing: [] } });
      const requests = drive.requests.length;
      expect(await localExclusion(fixture, id)).toBe(0);
      expect(drive.requests).toHaveLength(requests);
      for (const row of historical) expect(await readFile(join(local.folder, row.path), "utf8")).toBe("retained historical bytes\n");
      for (const target of targets) drive.put({ id: target.id, name: target.name, mimeType: target.mimeType, parents: [folder], content: "excluded original file" });
      drive.incompleteSearchNext = true;
      await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date());
      expect((await facts(id)).map(row => row.path)).toEqual(expect.arrayContaining(historical.map(row => row.path)));
      await local.sync();
      for (const row of historical) expect(await readFile(join(local.folder, row.path), "utf8")).toBe("retained historical bytes\n");
      await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date());
      const after = await local.backend.fetchManifest({});
      expect(after.items.map(row => row.path).sort()).toEqual(before.filter(row => [lookalike, json].includes(row.source_object_id)).map(row => row.path).sort());
      expect(await local.sync()).toMatchObject({ error: null, result: { deleted: 3, cleanupSkipped: false, missing: [] } });
      for (const row of historical) await expect(readFile(join(local.folder, row.path))).rejects.toMatchObject({ code: "ENOENT" });
      const stableJson = before.find(row => row.source_object_id === json)!;
      expect(stableJson.path.endsWith(".json")).toBe(true);
      expect(await readFile(join(local.folder, stableJson.path), "utf8")).toBe('{ "stable": true }\n');
      expect(await readFile(join(local.folder, before.find(row => row.source_object_id === lookalike)!.path), "utf8")).toBe("supported Markdown\n");
      await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date());
      await local.sync();
      expect((await loadState(local.folder)).files).toEqual(expect.objectContaining(Object.fromEntries(after.items.map(row => [row.path, expect.any(Object)]))));
      for (const row of historical) expect((await loadState(local.folder)).files[row.path]).toBeUndefined();
    } finally { await local.close(); }
  }, 60_000);

  it("pages the real Manifest, preserves files after aborted/refused pages, and confirms mass HTML cleanup on the next completed Sync", async () => {
    const fixture = await account();
    const keep = DEFAULT_MANIFEST_PAGE_SIZE + 1;
    const history = await savedHistory(fixture, keep + 1, keep);
    let mode: "normal" | "abort" | "refuse" = "normal";
    const cancellation = new AbortController();
    const unauthorized = createMoat8V1Backend({ baseUrl: api.baseUrl }).connect({ baseUrl: api.baseUrl, token: "invalid-device-token",
      vaultId: fixture.scope.vaultId, client: { id: newUuidV7(), name: "refused client", version: "9.9.9", platform: "test", kind: "cli" } });
    const local = await device(fixture, raw => ({ ...raw, fetchManifest: async (input, options) => {
      if (input.cursor && mode === "abort") cancellation.abort();
      return (input.cursor && mode === "refuse" ? unauthorized : raw).fetchManifest(input, options);
    } }));
    try {
      expect(await local.sync()).toMatchObject({ error: null, result: { listed: keep * 2 + 1, downloaded: keep * 2 + 1, missing: [] } });
      expect(local.events.filter(event => event.type === "manifest:page").map(event => event.hasMore)).toEqual([true, true, false]);
      const tracked = await loadState(local.folder), requests = drive.requests.length;
      expect(Object.keys(tracked.files)).toHaveLength(keep * 2 + 1);
      expect(await localExclusion(fixture, history.id)).toBe(keep + 1);
      expect(drive.requests).toHaveLength(requests);
      mode = "abort";
      expect(await local.sync(cancellation.signal)).toMatchObject({ aborted: true, error: null });
      expect(await loadState(local.folder)).toMatchObject({ files: tracked.files, manifestVersion: tracked.manifestVersion, cleanupDeferred: null });
      mode = "refuse";
      const refused = await local.sync();
      expect(refused).toMatchObject({ error: expect.any(String), result: null, refusal: "enrollment-rejected" });
      expect(await loadState(local.folder)).toMatchObject({ files: tracked.files, manifestVersion: tracked.manifestVersion, cleanupDeferred: null });
      mode = "normal";
      local.events.length = 0;
      expect(await local.sync()).toMatchObject({ error: null, result: { listed: keep, deleted: 0, cleanupSkipped: true } });
      expect(local.events.filter(event => event.type === "manifest:page").map(event => event.hasMore)).toEqual([true, false]);
      expect((await loadState(local.folder)).cleanupDeferred).toMatchObject({ stale: keep + 1 });
      for (const file of history.html) expect(await readFile(join(local.folder, file.path), "utf8")).toBe(history.body);
      const confirmingVersion = (await local.backend.fetchManifest({})).manifestVersion;
      expect(await localExclusion(fixture, history.id)).toBe(0);
      expect(await local.sync()).toMatchObject({ error: null, result: { listed: keep, deleted: keep + 1, cleanupSkipped: false, missing: [] } });
      const complete = await loadState(local.folder);
      expect(complete.manifestVersion).toBe(confirmingVersion); expect(complete.cleanupDeferred).toBeNull();
      expect(Object.keys(complete.files).sort()).toEqual(history.supported.map(file => file.path).sort());
      for (const file of history.html) await expect(readFile(join(local.folder, file.path))).rejects.toMatchObject({ code: "ENOENT" });
      for (const file of history.supported) expect(await readFile(join(local.folder, file.path), "utf8")).toBe(history.body);
      expect(drive.requests).toHaveLength(requests);
    } finally { await local.close(); }
  }, 120_000);

  it("confirms a real empty Manifest after local exclusion before deleting the final tracked files", async () => {
    const fixture = await account(), history = await savedHistory(fixture, 2, 0), local = await device(fixture);
    try {
      expect(await local.sync()).toMatchObject({ error: null, result: { downloaded: 2, missing: [] } });
      expect(await localExclusion(fixture, history.id)).toBe(2);
      expect((await local.backend.fetchManifest({})).items).toEqual([]);
      expect(await local.sync()).toMatchObject({ error: null, result: { listed: 0, deleted: 0, cleanupSkipped: true } });
      for (const file of history.html) expect(await readFile(join(local.folder, file.path), "utf8")).toBe(history.body);
      expect(await local.sync()).toMatchObject({ error: null, result: { listed: 0, deleted: 2, cleanupSkipped: false } });
      expect((await loadState(local.folder)).files).toEqual({});
      for (const file of history.html) await expect(readFile(join(local.folder, file.path))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await localExclusion(fixture, history.id)).toBe(0);
      await local.sync(); expect((await loadState(local.folder)).files).toEqual({});
    } finally { await local.close(); }
  }, 60_000);
});
