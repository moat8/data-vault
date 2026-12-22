import { createServer, type Server, type RequestListener } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { driveExtractor } from "../../src/modules/ingestion/sources/google-drive/extractor.js";
import { defineGoogleDriveSource } from "../../src/modules/ingestion/sources/google-drive/google-drive.js";
import { RefreshConsumer, REFRESH_CONCURRENCY, WORKER_DATABASE_POOL } from "../../src/modules/refresh/refresh.consumer.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { type Converter, socketConverter } from "../../src/platform/converter/index.js";
import { MetricsService } from "../../src/platform/metrics/metrics.service.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { startFakeDrive, type FakeDrive } from "../support/fake-drive.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeSourceProvider, type FakeSourceProvider } from "../support/fake-source-provider.js";
import { listenOnEphemeralPort } from "../support/ephemeral-server.js";
import { readsSettled, withRefreshQueue } from "../support/queue.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

// Not a new CI gate. Only Google is fake; no runtime scheduler/reader is replaced.
const runLoad = process.env.CONVERTER_LOAD === "1" ? describe : describe.skip;
runLoad("Converter load through real worker read slots", () => {
  const schema = useIntegrationSchema();
  const connections = Number(process.env.LOAD_CONNECTIONS ?? "1");
  let api: TestApi;
  let drive: FakeDrive;
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let proxy: Server;
  let sheetsProxy: Server;
  let started = 0;
  const fixtures: TestAccountFixture[] = [];
  const calls: { name: string; enteredMs: number; seconds: number; outcome: string }[] = [];
  const native: { id: string; route: string; enteredMs: number; finishedMs: number }[] = [];
  const sourceType = "google_drive_load";

  beforeAll(async () => {
    if (!Number.isInteger(connections) || connections < 1 || connections > 32) throw new Error("LOAD_CONNECTIONS must be 1..32");
    const inputs = new Map<string, Buffer>();
    const directory = process.env.LOAD_INPUTS ?? "/inputs";
    for (const [extension, name] of [["pdf", "stand-images.pdf"], ["pptx", "stand-images.pptx"], ["xlsx", "stand-table.xlsx"]]) {
      inputs.set(extension!, await readFile(`${directory}/${name}`));
    }
    drive = await startFakeDrive();
    drive.pageSize = 1000;
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: "load-source-client", clientSecret: "load-source-secret" });
    // The existing fake serves UTF-8 text. This boundary proxy supplies exact
    // binary fixtures for media downloads and forwards every other Drive route.
    const answer: RequestListener = async (request, response) => {
      try {
        const url = new URL(request.url ?? "/", "http://load.test");
        const id = /\/files\/([^/]+)/.exec(url.pathname)?.[1];
        if (url.searchParams.get("alt") === "media" && id) {
          const extension = id.split("-").at(-1)!;
          const bytes = inputs.get(extension);
          if (bytes) { response.writeHead(200).end(bytes); return; }
        }
        const enteredMs = performance.now() - started;
        const origin = url.pathname.startsWith("/v4/") ? new URL(drive.endpoints.sheetsApiBaseUrl).origin : new URL(drive.endpoints.driveApiBaseUrl).origin;
        const upstream = await fetch(`${origin}${request.url}`, {
          headers: request.headers.authorization ? { authorization: request.headers.authorization } : {},
        });
        const body = Buffer.from(await upstream.arrayBuffer());
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }).end(body);
        if (started && /\/export$/.test(url.pathname)) native.push({ id: id!, route: "doc", enteredMs, finishedMs: performance.now() - started });
        if (started && /\/values:batchGet$/.test(url.pathname)) native.push({ id: /\/spreadsheets\/([^/]+)/.exec(url.pathname)![1]!, route: "sheet", enteredMs, finishedMs: performance.now() - started });
      } catch { response.writeHead(502).end(); }
    };
    proxy = createServer(answer);
    const listener = await listenOnEphemeralPort(proxy, "load binary provider");
    sheetsProxy = createServer(answer);
    const sheetsListener = await listenOnEphemeralPort(sheetsProxy, "load Sheets provider");
    const endpoints = { driveApiBaseUrl: `${listener.url}/drive/v3`, sheetsApiBaseUrl: `${sheetsListener.url}/v4` };
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: {
      GOOGLE_SOURCE_CLIENT_ID: "load-source-client", GOOGLE_SOURCE_CLIENT_SECRET: "load-source-secret", METRICS_PORT: "0", METRICS_HOST: "127.0.0.1",
    } });
    api.app.get(DatabaseService).sizePool(WORKER_DATABASE_POOL);
    const metrics = api.app.get(MetricsService);
    const real = socketConverter({ socketPath: process.env.LOAD_SOCKET ?? "/run/moat8-converter/converter.sock", metrics });
    const observed: Converter = { convert: async (input) => {
      const enteredMs = performance.now() - started;
      let outcome = "unavailable";
      try { const result = await real.convert(input); outcome = result.kind === "converted" ? "converted" : result.reason; return result; }
      finally { calls.push({ name: input.name, enteredMs, seconds: (performance.now() - started - enteredMs) / 1000, outcome }); }
    } };
    const plugin = defineGoogleDriveSource(endpoints, observed);
    const extractor = driveExtractor(endpoints, observed);
    api.app.get(SourceRegistry).register({ ...plugin, sourceType, instructions: undefined, authKind: { ...plugin.authKind,
      authorizationEndpoint: `${provider.url}/authorize`, tokenEndpoint: `${provider.url}/token`,
    }, extractor: { ...extractor, fetchObject: async (...args: Parameters<typeof extractor.fetchObject>) => ({ ...(await extractor.fetchObject(...args)), sourceType }) } } as SourcePlugin);
    for (let index = 0; index < connections; index++) {
      const folder = `load-folder-${index}`;
      drive.put({ id: folder, name: folder, mimeType: "application/vnd.google-apps.folder" });
      for (const [ordinal, extension] of ["xlsx", "pdf", "pptx", "pdf"].entries()) {
        drive.put({ id: `load-${index}-${ordinal}-${extension}`, name: `${index}-${ordinal}.${extension}`, mimeType: { pdf: "application/pdf", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }[extension]!, parents: [folder], sizeBytes: inputs.get(extension)!.length });
      }
      drive.put({ id: `native-doc-${index}`, name: "Native Doc", mimeType: "application/vnd.google-apps.document", parents: [folder], content: "# native doc\n" });
      drive.put({ id: `native-sheet-${index}`, name: "Native Sheet", mimeType: "application/vnd.google-apps.spreadsheet", parents: [folder], tabs: [{ sheetId: 1, title: "Native", rows: [["native", "sheet"]] }] });
      api.resetRegistrationLimit();
      // Each Connection represents a distinct provider account, hence a real
      // independent provider-budget lane; selection still isolates its files.
      drive.account = `load-${index}@example.com`;
      const fixture = await createTestAccount({ api, google, schema, identity: { sub: `load-${index}`, email: `load-${index}@example.com` } });
      fixtures.push(fixture);
      const created = await postAsBrowser(api, "/api/dashboard/connections", fixture.browser, { source_type: sourceType, config: { selection: [folder] } });
      expect(created.status).toBe(201);
      const connection = await created.json() as { authorize_url: string };
      const authorized = await fetch(connection.authorize_url, { redirect: "manual" });
      const callback = new URL(authorized.headers.get("location")!);
      const cookie = created.headers.getSetCookie().find((value) => value.startsWith("session_connect="))!.split(";")[0]!;
      const result = await fetch(`${api.baseUrl}${callback.pathname}${callback.search}`, { redirect: "manual", headers: { cookie } });
      expect(result.status).toBe(302);
    }
  }, 180_000);

  afterAll(async () => {
    let settleFailure: unknown;
    try { if (api && started) await readsSettled(api.queuePrefix, 600_000); }
    catch (error) { settleFailure = error; }
    finally {
      const results = await Promise.allSettled([
        api?.close(),
        new Promise<void>((resolve) => { if (proxy) { proxy.closeAllConnections(); proxy.close(() => resolve()); } else resolve(); }),
        new Promise<void>((resolve) => { if (sheetsProxy) { sheetsProxy.closeAllConnections(); sheetsProxy.close(() => resolve()); } else resolve(); }),
        drive?.close(), provider?.close(), google?.close(),
      ]);
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (settleFailure !== undefined) throw settleFailure;
      if (failures.length) throw new AggregateError(failures, "load harness cleanup failed");
    }
  }, 660_000);

  it("records actual converter waits and native reads under configured Connection load", async () => {
    started = performance.now();
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
    const queue = await withRefreshQueue(api.queuePrefix, async (queue) => {
      const samples: { atMs: number; active: number; waiting: number }[] = [];
      const deadline = performance.now() + 600_000;
      let lastSnapshot = 0;
      for (;;) {
        const counts = await queue.getJobCounts("active", "waiting");
        samples.push({ atMs: performance.now() - started, active: counts.active ?? 0, waiting: counts.waiting ?? 0 });
        // A cgroup kill must not erase the observed load. These are public
        // metrics and completed calls, not an alternate runtime/control path.
        if (performance.now() - lastSnapshot > 2000) {
          lastSnapshot = performance.now();
          await writeFile(`${process.env.LOAD_OUTPUT ?? "/tmp/converter-load.json"}.progress`, JSON.stringify({ connections, elapsedSeconds: (performance.now() - started) / 1000, samples, calls, native, metrics: await api.app.get(MetricsService).render() }));
        }
        if ((counts.active ?? 0) + (counts.waiting ?? 0) === 0) break;
        if (performance.now() > deadline) throw new Error("load read queue did not settle in ten minutes");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await readsSettled(api.queuePrefix, 600_000);
      const jobs = await queue.getJobs(["completed", "failed"]);
      return { configuredConcurrency: REFRESH_CONCURRENCY, samples, jobs: jobs.map((job) => ({ state: job.failedReason ? "failed" : "completed", queuedMs: job.timestamp, startedMs: job.processedOn, finishedMs: job.finishedOn, result: job.returnvalue })) };
    });
    const elapsedSeconds = (performance.now() - started) / 1000;
    const manifests = await Promise.all(fixtures.map(async (fixture) => {
      const response = await fixture.client.get("/api/device/manifest");
      expect(response.status).toBe(200);
      return await response.json() as { items: { path: string }[] };
    }));
    const result = { connections, elapsedSeconds, queue, calls, native, manifests: manifests.map((page) => page.items.map((item) => item.path)), metrics: await api.app.get(MetricsService).render() };
    await writeFile(process.env.LOAD_OUTPUT ?? "/tmp/converter-load.json", JSON.stringify(result, null, 2));
    console.log(`load_connections=${connections} elapsed_seconds=${elapsedSeconds} converter_calls=${calls.length} unavailable=${calls.filter((call) => call.outcome === "unavailable").length} native_reads=${native.length}`);
    // Successful production jobs are removed on completion. Active samples
    // prove these reads used the actual worker slots without retaining jobs.
    expect(Math.max(...queue.samples.map((sample) => sample.active))).toBe(connections);
    expect(calls.length).toBeGreaterThanOrEqual(connections);
    if (connections === 1) {
      expect(calls.filter((call) => call.outcome === "unavailable")).toHaveLength(0);
      expect(native.filter((read) => read.route === "doc").length).toBe(1);
      expect(native.filter((read) => read.route === "sheet").length).toBe(1);
      for (const page of manifests) {
        expect(page.items.some((item) => item.path.includes("Native Doc"))).toBe(true);
        expect(page.items.some((item) => item.path.includes("Native Sheet"))).toBe(true);
      }
    }
  }, 660_000);
});
