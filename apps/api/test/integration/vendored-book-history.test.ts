import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConverterUnavailable, type Converter, type ConvertedArtifact } from "../../src/platform/converter/index.js";
import { Exporter } from "../../src/modules/export/exporter.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { sourceCredentialForTest } from "../../src/modules/connections/source-credential.testing.js";
import { InMemoryReadProgress } from "../../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget } from "../../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../../src/modules/ingestion/retry-policy.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { readAllBytes } from "../../src/platform/storage/object-storage.js";
import { InstructionCatalogStore } from "../../src/modules/connections/instruction-catalog.store.js";
import { SourceCatalog } from "../../src/modules/ingestion/source-catalog.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { BOX } from "../../src/modules/ingestion/sources/box/box.js";
import { ONENOTE } from "../../src/modules/ingestion/sources/onenote/onenote.js";
import { defineExperimentalSource } from "../../src/modules/ingestion/vendored/experimental-source.js";
import { manifestFiles } from "../../src/modules/vault/manifest-files.table.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { BOX_FILE, boxRoutes } from "../fixtures/experimental/box.js";
import { oneNoteRoutes } from "../fixtures/experimental/onenote.js";
import { airweaveBackendDir } from "../support/airweave-fork.js";
import { KEY } from "../support/experimental-harness.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, episodeOf, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeProvider, routed, type FakeProvider } from "../support/fake-vendored-provider.js";
import { readStoring } from "../support/stored-read.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const loop = vi.hoisted(() => ({ host: "" }));
vi.mock(import("../../src/modules/ingestion/transport.js"), async (original) => {
  const actual = await original(); const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, (host) => ["api.box.com", "graph.microsoft.com"].includes(host), loop) };
});
const BACKEND = airweaveBackendDir();
const suite = BACKEND ? describeIntegration : describe.skip;
suite("vendored workbook history through actual worker/Runtime and Postgres reconciliation", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, google: FakeGoogle, provider: FakeProvider;
  let mode: "refused" | "success" | "renamed" | "short" | "unavailable" = "refused";
  let filename = "book.xlsx";
  let media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  let responseMedia: string | undefined;
  let content: Uint8Array = Buffer.from("FAKE");
  let includeNew = false;
  let omitFile = false;
  let broken: "none" | "failed" | "incomplete" = "none";
  let cancelRead: (() => void) | undefined;
  let calls = 0;
  let conversionGate: (() => Promise<void>) | undefined;
  const sheets: readonly ConvertedArtifact[] = [ { key: "key:a", title: "Alpha", ext: "csv", text: "value\n=1+1\n" }, { key: "key/a", title: "Beta", ext: "csv", text: "value\nsecond\n" } ];
  const converter: Converter = { convert: async () => {
    calls++;
    await conversionGate?.();
    if (mode === "unavailable") throw new ConverterUnavailable("no_socket");
    if (mode === "refused") return { kind: "refused", reason: "malformed" };
    return { kind: "converted", artifacts: mode === "short" ? [sheets[0]!] : mode === "renamed" ? [ { ...sheets[0]!, title: "Renamed" }, sheets[1]! ] : sheets };
  } };
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    provider = await startFakeProvider(routed({ ...boxRoutes(true), ...oneNoteRoutes(),
      "GET /2.0/folders/0/items": (request) => {
        const route = boxRoutes(includeNew)["GET /2.0/folders/0/items"]!;
        return typeof route === "function" ? route(request) : route;
      },
      "GET /2.0/folders/2/items": () => ({ body: JSON.stringify({ entries: omitFile ? [] : [{ ...BOX_FILE, name: filename, extension: filename.split(".").at(-1), size: content.length, mime_type: media }] }) }),
      "GET /2.0/files/3/content": () => ({ headers: { "content-type": responseMedia ?? media }, body: content }),
      "GET /2.0/files/3/comments": request => {
        if (broken === "incomplete") return { status: 403, body: "{}" };
        const route = boxRoutes()["GET /2.0/files/3/comments"]!;
        return typeof route === "function" ? route(request) : route;
      },
      "GET /2.0/files/4/content": () => { cancelRead?.(); return broken === "failed" ? { status: 503, body: "{}" } : { headers: { "content-type": "text/plain" }, body: "Later from Box" }; },
    })); loop.host = provider.host;
  });
  afterAll(async () => { loop.host = ""; await provider?.close(); await api?.close(); await google?.close(); });
  beforeEach(() => { mode = "refused"; filename = "book.xlsx"; media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"; content = Buffer.from("FAKE"); responseMedia = undefined; includeNew = false; omitFile = false; broken = "none"; calls = 0; conversionGate = undefined; cancelRead = undefined; });

  function runtimeFor(connectionId: string, source = BOX) {
    const registry = new SourceRegistry();
    registry.register(defineExperimentalSource(source, { backendDir: BACKEND! }, converter));
    const clock = { ms: 0 };
    const runtime = new SourceRuntime(registry, api.app.get(ConnectionLifecycleService), {
      open: async () => sourceCredentialForTest({ kind: source.authKind.kind, connectionId, secret: JSON.stringify({ accessToken: KEY }) }),
    } as never, new Exporter(), new InMemoryRequestBudget({ now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms) }), new ExponentialBackoffRetryPolicy({ maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 }),
    { renew: async () => { throw new Error("not needed"); } }, new InMemoryReadProgress(), api.app.get(DatabaseService), undefined, undefined, undefined, { firstPortionMs: 0, portionEveryMs: 0 });
    return { registry, runtime };
  }

  it("excludes an explicitly observed HTML file at its historical Markdown identity while absence retains it", async () => {
    filename = "old.txt"; media = "text/plain"; content = Buffer.from("historical text"); responseMedia = undefined; includeNew = true;
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-html-history", email: "html-history@example.test" } });
    const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: "1", accountLabel: "Box 1", nameEntersPath: { orElse: "Box 1" } });
    const { registry, runtime } = runtimeFor(connectionId);
    const reconciliation = api.app.get(ReconciliationService);
    const rows = () => schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
    const pass = async () => {
      const read = await readStoring(runtime, account.scope, { connectionId });
      expect(read.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental", census: undefined });
      await reconciliation.reconcile(account.scope, read.enumeration, await episodeOf(schema, connectionId), undefined, undefined, read.landingGuard);
      return read;
    };
    await pass();
    const saved = (await rows()).find(row => row.kind === "file" && row.path.includes("old.txt"))!;
    expect(saved.path).toMatch(/\.md$/);
    const neighbor = (await rows()).find(row => row.kind === "file" && row.id !== saved.id)!;
    omitFile = true; await pass();
    expect((await rows()).find(row => row.id === saved.id)?.contentHash).toBe(saved.contentHash);
    omitFile = false; filename = "new.XhTmL"; media = "application/pdf";
    const buffer = api.app.get(DeliveryBufferService), pulses = api.app.get(PulseService);
    const refresh = new RefreshService(api.app.get(DatabaseService), pulses, registry, runtime, reconciliation, buffer,
      api.app.get(RefreshQueue), api.app.get(SourceCatalog), api.app.get(AnalyticsService), api.app.get(InstructionCatalogStore));
    const now = new Date(); await pulses.pulse(account.scope, { manifestVersion: null }, now);
    const ownership = await schema.query("select * from manifest_file_memberships order by parent_file_id, child_file_id");
    const progress = await schema.query("select cursor, last_read_at, last_full_read_at, last_pass_ms from connections where id = $1", [connectionId]);
    expect(await refresh.prepareUnit(account.scope, { connectionId, sourceType: "box" }, now)).toEqual({ kind: "read" });
    expect((await rows()).find(row => row.id === saved.id)).toMatchObject({ path: saved.path, contentHash: saved.contentHash, unretrievableCode: "refused_by_source" });
    expect(await schema.query("select * from manifest_file_memberships order by parent_file_id, child_file_id")).toEqual(ownership);
    expect(await schema.query("select cursor, last_read_at, last_full_read_at, last_pass_ms from connections where id = $1", [connectionId])).toEqual(progress);
    expect(await (await account.client.post("/api/device/prepare", { paths: [saved.path] })).json()).toMatchObject({ results: [{ path: saved.path, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }] });
    const excluded = await pass();
    expect(excluded.files.some(file => file.object.sourceObjectId === saved.sourceObjectId)).toBe(false);
    expect((await rows()).some(row => row.id === saved.id)).toBe(false);
    expect((await rows()).find(row => row.id === neighbor.id)?.contentHash).toBe(neighbor.contentHash);
    await pass();
    expect((await rows()).some(row => row.sourceObjectId === saved.sourceObjectId)).toBe(false);
    expect(await (await account.client.post("/api/device/prepare", { paths: [saved.path] })).json()).toMatchObject({ results: [{ path: saved.path, outcome: "gone" }] });
  });

  it("keeps OneNote HTML resource bodies", async () => {
    const account = await createTestAccount({ api, google, schema, identity: { sub: "onenote-html-split", email: "onenote-html@example.test" } });
    const noteConnection = await aConnection(schema, account.scope, { sourceType: "onenote", providerAccountId: "user1", nameEntersPath: { orElse: "Notes" } });
    const notes = await readStoring(runtimeFor(noteConnection, ONENOTE).runtime, account.scope, { connectionId: noteConnection });
    expect(notes.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental", fileExclusions: [] });
    expect(notes.files.filter(file => file.object.kind === "pagefile")).toHaveLength(2);
    expect(Buffer.from(notes.files.find(file => file.object.path.includes("First page"))!.content!).toString()).toContain("```html\n<p>OneNote full text</p><script>alert(1)</script>\n```");
    await api.app.get(ReconciliationService).reconcile(account.scope, notes.enumeration, await episodeOf(schema, noteConnection), undefined, undefined, notes.landingGuard);
    expect((await schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, noteConnection))).filter(row => row.kind === "pagefile")).toHaveLength(2);
  });

  it("removes only proven canonical saved workbook derivatives, all exact owners, and preserves shared bytes", async () => {
    mode = "success"; includeNew = true;
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-html-sheets", email: "html-sheets@example.test" } });
    const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: "1", accountLabel: "Box 1", nameEntersPath: { orElse: "Box 1" } });
    const { runtime } = runtimeFor(connectionId);
    const reconciliation = api.app.get(ReconciliationService);
    const rows = () => schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
    const pass = async () => {
      const read = await readStoring(runtime, account.scope, { connectionId });
      await reconciliation.reconcile(account.scope, read.enumeration, await episodeOf(schema, connectionId), undefined, undefined, read.landingGuard);
      return read;
    };
    const seed = await pass();
    const saved = await rows(), parent = saved.find(row => row.kind === "file" && row.path.includes("book.xlsx"))!;
    const tabs = saved.filter(row => row.kind === "spreadsheet_tab");
    expect(tabs).toHaveLength(2);
    const owners = saved.filter(row => row.kind === "folder");
    for (const owner of owners) await schema.query("insert into manifest_file_memberships(parent_file_id, child_file_id) values ($1, $2)", [owner.id, parent.id]);
    const shared = seed.files.find(file => file.object.sourceObjectId === tabs[0]!.sourceObjectId)!;
    const buffer = api.app.get(DeliveryBufferService);
    await buffer.store(account.scope, shared.object.contentHash!, shared.content!);
    const otherConnection = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: "2", nameEntersPath: { orElse: "Other" } });
    await reconcileLive(reconciliation, schema, account.scope, { connectionId: otherConnection, result: { outcome: "completed", coverage: "incremental", objects: [{ ...shared.object, path: "box/other/saved.csv" }] } });
    const unknown = { ...shared.object, sourceObjectId: `${shared.object.sourceObjectId}.unknown`, path: "box/ambiguous.csv" };
    const malformed = { ...shared.object, sourceObjectId: shared.object.sourceObjectId.replace(/\.[^.]+$/, ".AA"), path: "box/malformed-key.csv" };
    await reconcileLive(reconciliation, schema, account.scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [unknown, malformed] } });
    filename = "renamed.bin"; media = "text/html; charset=utf-8";
    const excluded = await pass();
    expect(excluded.enumeration.result).toMatchObject({ fileExclusions: [{ artifacts: expect.arrayContaining(tabs.map(tab => ({ sourceObjectId: tab.sourceObjectId, kind: tab.kind, sourceType: "box" }))) }] });
    const after = await rows();
    expect(after.some(row => row.id === parent.id || tabs.some(tab => tab.id === row.id))).toBe(false);
    expect(after.some(row => row.sourceObjectId === unknown.sourceObjectId)).toBe(true);
    expect(after.some(row => row.sourceObjectId === malformed.sourceObjectId)).toBe(true);
    expect(owners.every(owner => after.some(row => row.id === owner.id))).toBe(true);
    expect((await schema.query("select * from manifest_file_memberships where child_file_id = $1", [parent.id])).rows).toEqual([]);
    expect(await buffer.open(account.scope, shared.object.contentHash!)).toBeDefined();
    expect((await schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, otherConnection)))).toHaveLength(1);
    await pass();
    expect((await rows()).some(row => row.id === parent.id || tabs.some(tab => tab.id === row.id))).toBe(false);
  });

  it("retains observed HTML history through additive portions, failed, incomplete and cancelled reads", async () => {
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-html-interrupted", email: "interrupted@example.test" } });
    for (const failure of ["failed", "incomplete", "cancelled"] as const) {
      filename = "old.txt"; media = "text/plain"; content = Buffer.from("keep"); includeNew = true; broken = "none"; cancelRead = undefined;
      const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: `1-${failure}`, nameEntersPath: { orElse: `Box-${failure}` } });
      const { runtime } = runtimeFor(connectionId);
      const reconciliation = api.app.get(ReconciliationService);
      const initial = await readStoring(runtime, account.scope, { connectionId });
      await reconciliation.reconcile(account.scope, initial.enumeration, await episodeOf(schema, connectionId), undefined, undefined, initial.landingGuard);
      const rows = () => schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
      const saved = (await rows()).find(row => row.kind === "file" && row.path.includes("old.txt"))!;
      filename = "page.htm";
      const controller = new AbortController();
      if (failure === "cancelled") cancelRead = () => controller.abort();
      else broken = failure;
      let portions = 0;
      const read = await runtime.read(account.scope, { connectionId, signal: controller.signal, store: async () => undefined,
        landPortion: async (objects, memberships, guard) => {
          portions++;
          await reconciliation.reconcilePortion(account.scope, connectionId, objects, await episodeOf(schema, connectionId), memberships, guard);
          expect((await rows()).find(row => row.id === saved.id)).toEqual(saved);
          return true;
        },
      });
      expect(portions).toBeGreaterThan(0);
      if (failure !== "cancelled") expect(read.enumeration.result).toMatchObject({ outcome: "failed", coverage: "incremental" });
      expect(read.enumeration.result).not.toHaveProperty("fileExclusions");
      await reconciliation.reconcile(account.scope, read.enumeration, await episodeOf(schema, connectionId), undefined, undefined, read.landingGuard);
      expect((await rows()).find(row => row.id === saved.id)).toEqual(saved);
    }
  });

  it("rejects deferred exclusion after concurrent row, path, owners, config or episode changes", async () => {
    filename = "old.txt"; media = "text/plain"; content = Buffer.from("keep");
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-races", email: "races@example.test" } });
    for (const race of ["row", "path", "owners", "config", "episode"] as const) {
      filename = "old.txt";
      const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: `1-${race}`, nameEntersPath: { orElse: `Box-${race}` } });
      const { runtime } = runtimeFor(connectionId), reconciliation = api.app.get(ReconciliationService);
      const initial = await readStoring(runtime, account.scope, { connectionId });
      const episode = await episodeOf(schema, connectionId);
      await reconciliation.reconcile(account.scope, initial.enumeration, episode, undefined, undefined, initial.landingGuard);
      const rows = () => schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
      const saved = (await rows()).find(row => row.kind === "file")!;
      filename = "page.htm";
      const exclusion = await readStoring(runtime, account.scope, { connectionId });
      expect(exclusion.enumeration.result).toMatchObject({ fileExclusions: [{ artifacts: [{ sourceObjectId: saved.sourceObjectId }] }] });
      if (race === "row") await schema.query("update manifest_files set updated_at = updated_at + interval '1 second' where id = $1", [saved.id]);
      else if (race === "path") await schema.query("update manifest_files set path = 'box/new-path.md' where id = $1", [saved.id]);
      else if (race === "owners") await schema.query("insert into manifest_file_memberships(parent_file_id, child_file_id) values ($1, $2)", [(await rows()).find(row => row.kind === "folder")!.id, saved.id]);
      else if (race === "config") await schema.query("update connections set config = '{\"changed\":true}'::jsonb where id = $1", [connectionId]);
      else await schema.query("update connections set connected_at = connected_at + interval '1 second' where id = $1", [connectionId]);
      const newer = await rows();
      const landing = reconciliation.reconcile(account.scope, exclusion.enumeration, episode, undefined, undefined, exclusion.landingGuard);
      if (race === "episode") expect((await landing).refusal).toBe("connection-is-no-longer-live");
      else await expect(landing).rejects.toThrow(race === "config" ? "configuration changed" : race === "owners" ? "ownership changed" : "rows changed");
      expect(await rows()).toEqual(newer);
    }
  });

  it("does not resurrect a workbook from a whole-Connection Prepare already converting when exclusion lands", async () => {
    mode = "success";
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-prepare-race", email: "prepare-race@example.test" } });
    const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: "1", nameEntersPath: { orElse: "Box" } });
    const { registry, runtime } = runtimeFor(connectionId), reconciliation = api.app.get(ReconciliationService);
    const seed = await readStoring(runtime, account.scope, { connectionId });
    await reconciliation.reconcile(account.scope, seed.enumeration, await episodeOf(schema, connectionId), undefined, undefined, seed.landingGuard);
    const buffer = api.app.get(DeliveryBufferService), pulses = api.app.get(PulseService);
    const refresh = new RefreshService(api.app.get(DatabaseService), pulses, registry, runtime, reconciliation, buffer,
      api.app.get(RefreshQueue), api.app.get(SourceCatalog), api.app.get(AnalyticsService), api.app.get(InstructionCatalogStore));
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    conversionGate = async () => { entered(); await gate; };
    const now = new Date(); await pulses.pulse(account.scope, { manifestVersion: null }, now);
    const preparing = refresh.prepareUnit(account.scope, { connectionId, sourceType: "box" }, now);
    try {
      await waiting;
      filename = "page.htm";
      const read = await readStoring(runtime, account.scope, { connectionId });
      await reconciliation.reconcile(account.scope, read.enumeration, await episodeOf(schema, connectionId), undefined, undefined, read.landingGuard);
    } finally { release(); }
    expect(await preparing).toEqual({ kind: "read" });
    const rows = await schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
    expect(rows.some(row => row.kind === "file" || row.kind === "spreadsheet_tab")).toBe(false);
  });

  it("keeps distinct sheet rows and old content through first refusal, rename, short pass, refusal and recovery", async () => {
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-book-history", email: "book-history@example.test" } });
    const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: "1", accountLabel: "Box 1", nameEntersPath: { orElse: "Box 1" } });
    const reconciliation = api.app.get(ReconciliationService);
    const { runtime } = runtimeFor(connectionId);
    const rows = () => schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
    const pass = async () => {
      const read = await readStoring(runtime, account.scope, { connectionId });
      expect(read.enumeration.result.outcome).toBe("completed");
      expect(read.enumeration.result).toMatchObject({ coverage: "incremental", census: undefined });
      await reconcileLive(reconciliation, schema, account.scope, { ...read.enumeration, connectionId });
      return read;
    };
    await pass();
    const parent0 = (await rows()).find((row) => row.kind === "file")!;
    expect(parent0.contentHash).toBeNull(); expect(parent0.unretrievableCode).toBe("refused_by_source");
    mode = "success"; const success = await pass();
    const landed = await rows(); const parent = landed.find((row) => row.kind === "file")!;
    const children = landed.filter((row) => row.kind === "spreadsheet_tab");
    expect(parent.id).toBe(parent0.id); expect(parent.contentHash).not.toBeNull(); expect(children).toHaveLength(2);
    expect(new Set(children.map((row) => row.sourceObjectId)).size).toBe(2);
    expect(success.files.filter((file) => file.object.kind === "spreadsheet_tab").map((file) => Buffer.from(file.content ?? []).toString())).toContain("value\n=1+1\n");
    await pass();
    expect((await rows()).map((row) => [row.id, row.contentHash]).sort()).toEqual(landed.map((row) => [row.id, row.contentHash]).sort());
    mode = "renamed"; await pass();
    const renamed = (await rows()).find((row) => row.sourceObjectId === children.find((row) => row.path.includes("Alpha"))!.sourceObjectId)!;
    expect(renamed.id).toBe(children.find((row) => row.path.includes("Alpha"))!.id); expect(renamed.path).toContain("Renamed");
    mode = "short"; await pass();
    expect((await rows()).filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(2);
    const beforeRefusal = await rows(); mode = "refused"; filename = "renamed-while-refused.xlsx"; await pass();
    const refused = await rows(); const refusedParent = refused.find((row) => row.kind === "file")!;
    expect(refusedParent.id).toBe(parent.id); expect(refusedParent.contentHash).toBe(beforeRefusal.find((row) => row.kind === "file")!.contentHash);
    expect(refusedParent.unretrievableCode).toBe("refused_by_source");
    expect(refusedParent.path).toBe(beforeRefusal.find((row) => row.kind === "file")!.path);
    expect(refused.filter((row) => row.kind === "spreadsheet_tab").map((row) => [row.id, row.contentHash]).sort()).toEqual(beforeRefusal.filter((row) => row.kind === "spreadsheet_tab").map((row) => [row.id, row.contentHash]).sort());
    mode = "success"; filename = "book.xlsx"; await pass();
    const recovered = (await rows()).find((row) => row.kind === "file")!;
    expect(recovered.id).toBe(parent.id); expect(recovered.unretrievableCode).toBeNull();
    expect(recovered.contentHash).toBe(parent.contentHash); expect(calls).toBe(7);
    const beforeUnavailable = await rows();
    mode = "unavailable";
    const unavailable = await readStoring(runtime, account.scope, { connectionId });
    expect(unavailable.enumeration.result).toMatchObject({ outcome: "failed", kind: "retry" });
    expect(await rows()).toEqual(beforeUnavailable);
  });

  it("uses common charset processing for real deferred read and Prepare, retaining saved identity/path through refusal and repair", async () => {
    filename = "config.yaml"; media = "application/yaml; charset=windows-1251";
    content = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-text-history", email: "text-history@example.test" } });
    const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: "1", accountLabel: "Box 1", nameEntersPath: { orElse: "Box 1" } });
    const { registry, runtime } = runtimeFor(connectionId);
    const reconciliation = api.app.get(ReconciliationService);
    const read = await readStoring(runtime, account.scope, { connectionId });
    expect(read.enumeration.result.outcome).toBe("completed");
    const file = read.files.find((file) => file.object.kind === "file")!;
    expect(Buffer.from(file.content!).toString()).toContain("```text\nПривет\n```");
    expect(file.object.path).toBe("box/Box 1__1/file/config.yaml__provider_v1.ZmlsZQ.Mw.md");
    await reconcileLive(reconciliation, schema, account.scope, read.enumeration);
    const rows = () => schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
    const saved = (await rows()).find((row) => row.kind === "file")!;
    const beforeCount = (await rows()).length;
    const memberships = () => schema.query("select * from manifest_file_memberships order by parent_file_id, child_file_id");
    const beforeOwnership = await memberships();
    const buffer = api.app.get(DeliveryBufferService), pulses = api.app.get(PulseService);
    const refresh = new RefreshService(api.app.get(DatabaseService), pulses, registry, runtime, reconciliation, buffer,
      api.app.get(RefreshQueue), api.app.get(SourceCatalog), api.app.get(AnalyticsService), api.app.get(InstructionCatalogStore));
    const prepare = async () => {
      const now = new Date(); await pulses.pulse(account.scope, { manifestVersion: null }, now);
      expect(await refresh.prepareUnit(account.scope, { connectionId, sourceType: "box" }, now)).toEqual({ kind: "read" });
      const current = (await rows()).find((row) => row.id === saved.id)!;
      expect(current.path).toBe(saved.path);
      expect((await rows()).length).toBe(beforeCount);
      expect(await memberships()).toEqual(beforeOwnership);
      return current;
    };
    includeNew = true; filename = "renamed.yaml";
    const repaired = await prepare();
    expect(repaired.unretrievableCode).toBeNull();
    const stored = await buffer.open(account.scope, repaired.contentHash!);
    expect(Buffer.from(await readAllBytes(stored!.body)).toString()).toContain("```text\nПривет\n```");
    media = "application/yaml; charset=unknown";
    const refused = await prepare();
    expect(refused.contentHash).toBe(repaired.contentHash);
    expect(refused.unretrievableCode).toBe("refused_by_source");
    media = "application/yaml; charset=windows-1251";
    const recovered = await prepare();
    expect(recovered.contentHash).toBe(repaired.contentHash);
    expect(recovered.unretrievableCode).toBeNull();
  });

  it("retains workbook index, sheets and ownership through response-selected text refusal, Prepare and recovery", async () => {
    mode = "success"; filename = "book.xls"; media = "application/octet-stream";
    responseMedia = undefined; content = Buffer.from("FAKE"); includeNew = false;
    const account = await createTestAccount({ api, google, schema, identity: { sub: "vendored-response-book", email: "response-book@example.test" } });
    const connectionId = await aConnection(schema, account.scope, { sourceType: "box", providerAccountId: "1", accountLabel: "Box 1", nameEntersPath: { orElse: "Box 1" } });
    const { registry, runtime } = runtimeFor(connectionId);
    const reconciliation = api.app.get(ReconciliationService);
    const rows = () => schema.db.select().from(manifestFiles).where(eq(manifestFiles.connectionId, connectionId));
    const memberships = () => schema.query("select * from manifest_file_memberships order by parent_file_id, child_file_id");
    const pass = async () => {
      const read = await readStoring(runtime, account.scope, { connectionId });
      expect(read.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental", census: undefined });
      await reconcileLive(reconciliation, schema, account.scope, read.enumeration);
      return read;
    };
    await pass();
    const saved = await rows();
    const parent = saved.find((row) => row.kind === "file")!;
    expect(parent.contentHash).not.toBeNull();
    expect(saved.filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(2);
    const savedOwnership = await memberships();
    const stableFiles = (files: typeof saved) => files.filter((row) => row.kind === "file" || row.kind === "spreadsheet_tab").map((row) => [row.id, row.sourceObjectId, row.kind, row.path, row.contentHash]).sort();
    filename = "renamed-while-unknown.xls"; responseMedia = "text/plain"; content = Buffer.from("not a workbook inventory");
    const refused = await pass();
    expect(refused.files.find((file) => file.object.kind === "file")!.object).toMatchObject({ unretrievable: { code: "refused_by_source" } });
    expect(stableFiles(await rows())).toEqual(stableFiles(saved));
    expect(await memberships()).toEqual(savedOwnership);
    for (const html of ["text/html", "application/xhtml+xml"]) {
      responseMedia = html;
      const shifted = await pass();
      expect(shifted.enumeration.result).toMatchObject({ fileExclusions: [] });
      expect(shifted.files.find(file => file.object.kind === "file")!.object.unretrievable?.code).toBe("refused_by_source");
      expect(stableFiles(await rows())).toEqual(stableFiles(saved));
      expect(await memberships()).toEqual(savedOwnership);
    }
    const savedCount = (await rows()).length;
    const buffer = api.app.get(DeliveryBufferService), pulses = api.app.get(PulseService);
    const refresh = new RefreshService(api.app.get(DatabaseService), pulses, registry, runtime, reconciliation, buffer,
      api.app.get(RefreshQueue), api.app.get(SourceCatalog), api.app.get(AnalyticsService), api.app.get(InstructionCatalogStore));
    const prepare = async () => {
      const now = new Date(); await pulses.pulse(account.scope, { manifestVersion: null }, now);
      expect(await refresh.prepareUnit(account.scope, { connectionId, sourceType: "box" }, now)).toEqual({ kind: "read" });
      expect(stableFiles(await rows())).toEqual(stableFiles(saved));
      expect((await rows()).length).toBe(savedCount);
      expect(await memberships()).toEqual(savedOwnership);
      return (await rows()).find((row) => row.id === parent.id)!;
    };
    includeNew = true;
    expect((await prepare()).unretrievableCode).toBe("refused_by_source");
    responseMedia = undefined; filename = "book.xls"; content = Buffer.from("FAKE");
    expect((await prepare()).unretrievableCode).toBeNull();
    const stored = await buffer.open(account.scope, parent.contentHash!);
    const index = Buffer.from(await readAllBytes(stored!.body)).toString();
    expect(index).toContain("Alpha"); expect(index).toContain("Beta");
  });
});
