/** Final-image verification only. Production modules are imported from the image's compiled dist. */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import dns from "node:dns/promises";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

assert.equal(process.platform, "linux", "final-image verification requires Linux");
assert.equal(process.getuid(), 1000, "the production image runs as user node");
assert(readFileSync("/etc/passwd", "utf8").split("\n").some((line) => line.startsWith("node:x:1000:")));
const DIST = "/app/apps/api/dist/";
const CHECK = "/opt/remaining-check/";
assert(existsSync(DIST + "modules/ingestion/source-runtime.js"));
assert(!existsSync("/app/apps/api/src"), "verification must use compiled image code");
assert.equal(process.env.CONVERTER_LOAD, undefined, "capacity/load is an external gate");
const cohort = ["box", "onedrive", "word", "powerpoint", "onenote", "sharepoint",
  "freshdesk", "zendesk", "salesforce", "zoho_crm", "servicenow", "github", "gitlab", "bitbucket", "pipedrive"];

// Only fixture imports are adapted. There is no copied production source tree to resolve to.
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(pathToFileURL(CHECK).href) && specifier.endsWith(".js")) {
    const candidate = new URL(specifier, context.parentURL);
    if (candidate.pathname.startsWith(CHECK + "src/")) {
      return next(pathToFileURL(DIST + candidate.pathname.slice((CHECK + "src/").length)).href, context);
    }
    const typed = fileURLToPath(candidate).replace(/\.js$/, ".ts");
    if (existsSync(typed)) return next(pathToFileURL(typed).href, context);
  }
  return next(specifier, context);
} });

const loop = { origin: "", hosts: new Set() };
const nativeFetch = globalThis.fetch;
const nativeLookup = dns.lookup;
// DNS is a finite docs-built fixture. Production validates these public answers before the socket
// adapter rewrites the destination, just as the host suite's toLoopback adapter does.
dns.lookup = async (host, options) => {
  assert(loop.hosts.has(host), `unexpected DNS destination ${host}`);
  const answer = { address: "8.8.8.8", family: 4 };
  return options?.all ? [answer] : answer;
};
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert.equal(url.protocol, "https:");
  assert(loop.hosts.has(url.host), `unexpected provider destination ${url.host}`);
  assert(loop.origin, "the fake socket must exist before a provider request");
  const destination = new URL(url.pathname + url.search, loop.origin);
  // Keep the compiled transport's already-signed headers, manual redirects, signal and bounds.
  // Its public-DNS dispatcher is replaced only at this test socket boundary.
  const { dispatcher: _dispatcher, ...socketOptions } = options ?? {};
  return nativeFetch(destination, socketOptions);
};

const spawn = childProcess.spawn;
const workerFrames = [];
const workerPids = [];
let workerFrameBytes = 0;
let captureQueue = false;
let queueTranscriptBytes = 0;
function remember(chunk) {
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  workerFrameBytes += bytes.length;
  assert(workerFrameBytes <= 16 * 1024 * 1024, "verification transcript unexpectedly exceeds 16MiB");
  workerFrames.push(bytes);
}
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  if (args[1]?.includes("moat8_source_worker")) {
    workerPids.push(child.pid);
    // The intentional large synthetic queue is measured separately from the sentinel transcript.
    const capture = captureQueue ? (chunk) => { queueTranscriptBytes += Buffer.byteLength(chunk); } : remember;
    child.stdio[3].on("data", capture);
    child.stderr.on("data", capture);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => { capture(chunk); return write(chunk, ...rest); };
  }
  return child;
};
syncBuiltinESMExports();

const moduleOf = (path) => import(pathToFileURL(DIST + path).href);
const [experimental, fixtures, transport, credential, exporter, registryModule, runtimeModule,
  budgets, retry, progress, oauth, converterModule, probeModule, auth] = await Promise.all([
  moduleOf("modules/ingestion/vendored/experimental-source.js"),
  import("../fixtures/experimental/index.ts"),
  moduleOf("modules/ingestion/transport.js"),
  moduleOf("modules/connections/source-credential.testing.js"),
  moduleOf("modules/export/exporter.js"),
  moduleOf("modules/ingestion/source-registry.js"),
  moduleOf("modules/ingestion/source-runtime.js"),
  moduleOf("modules/ingestion/request-budget.js"),
  moduleOf("modules/ingestion/retry-policy.js"),
  moduleOf("modules/ingestion/read-progress.js"),
  moduleOf("modules/connections/oauth-token-endpoint.js"),
  moduleOf("platform/converter/index.js"),
  moduleOf("modules/connections/provider-account-probe.js"),
  moduleOf("modules/ingestion/auth-kind.js"),
]);
assert.equal(typeof transport.FetchHttpTransport, "function");
const KEY = "exp-pasted-key-0123456789abcdef";
const VAULT = "018f5b3c-0000-7000-8000-00000000e001";
const CONNECTION = "018f5b3c-0000-7000-8000-00000000e002";
const scope = { vaultId: VAULT };
const fork = { backendDir: process.env.AIRWEAVE_BACKEND_DIR, python: process.env.AIRWEAVE_WORKER_PYTHON };
const keyForms = [KEY, Buffer.from(`${KEY}:X`).toString("base64")];
function makeRuntime(plugin, fixture) {
  const registry = new registryModule.SourceRegistry();
  const entities = [];
  registry.register({ ...plugin, normalizer: (entity) => {
    entities.push(entity); return plugin.normalizer(entity);
  } });
  let state = "active", clock = 0;
  const connections = {
    find: async () => ({ id: CONNECTION, vaultId: VAULT, sourceType: plugin.sourceType,
      pathName: `${plugin.display.name} 1`, accountLabel: null, config: fixture.config ?? {}, state,
      providerAccountId: fixture.account.account, credentialOwnerId: fixture.account.credentialOwner,
      connectedAt: new Date(), createdAt: new Date(), updatedAt: new Date() }),
    markNeedsReconnect: async () => { state = "needs_reconnect"; },
  };
  const runtime = new runtimeModule.SourceRuntime(registry, connections,
    { open: async () => credential.sourceCredentialForTest({ kind: plugin.authKind.kind,
      connectionId: CONNECTION, secret: JSON.stringify({ accessToken: KEY,
        ...(fixture.origin ? { origin: fixture.origin } : {}),
        ...(fixture.binding ? { binding: fixture.binding } : {}) }) }) },
    new exporter.Exporter(), new budgets.InMemoryRequestBudget({ now: () => clock,
      sleep: async (ms) => { clock += ms; } }),
    new retry.ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, random: () => 0 }),
    { renew: async () => { throw new oauth.TokenEndpointRefused(400, "invalid_grant"); } },
    new progress.InMemoryReadProgress());
  return { runtime, entities };
}
async function read(runtime) {
  const stored = [];
  const outcome = await runtime.read(scope, { connectionId: CONNECTION, store: async (file) => { stored.push(file); } });
  assert.equal(outcome.enumeration.result.outcome, "completed", JSON.stringify(outcome.enumeration.result));
  assert.equal(outcome.connectionBroken, false);
  assert.equal(outcome.enumeration.result.census, undefined, "experimental reads cannot authorize deletion");
  const landed = new Map(stored.map((file) => [file.object, file]));
  return outcome.enumeration.result.objects.map((object) => {
    assert(landed.has(object), "every object must reach Exporter storage"); return landed.get(object);
  });
}
async function withProvider(routes, row, fixture, run) {
  const requests = [];
  const server = createServer((incoming, outgoing) => {
    const chunks = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", () => {
      const request = { method: incoming.method, path: incoming.url, headers: incoming.headers,
        rawHeaders: incoming.rawHeaders, body: Buffer.concat(chunks).toString() };
      requests.push(request);
      const value = routes[`${request.method} ${request.path.split("?")[0]}`];
      const answer = typeof value === "function" ? value(request) : value;
      if (!answer) { outgoing.writeHead(404); outgoing.end("{}"); return; }
      outgoing.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
      if (answer.chunks) for (const chunk of answer.chunks) outgoing.write(chunk);
      outgoing.end(answer.body ?? "");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  loop.origin = `http://127.0.0.1:${server.address().port}`;
  loop.hosts = new Set([...auth.apiHostsOf(row.authKind), ...(fixture.origin ? [new URL(fixture.origin).host] : [])]);
  try { return await run(requests); }
  finally {
    loop.origin = ""; loop.hosts.clear();
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
  }
}
function assertWire(requests, row, fixture) {
  assert(requests.length > 1);
  const expected = row.authKind.kind === "apiKey" && row.authKind.header !== undefined ? row.authKind.header.toLowerCase() : "authorization";
  const transcript = [];
  for (const request of requests) {
    const carrying = [], occurrences = [];
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      for (const key of keyForms) {
        const count = request.rawHeaders[i + 1].split(key).length - 1;
        if (count) { carrying.push(request.rawHeaders[i].toLowerCase()); occurrences.push(count); }
      }
    }
    const unsigned = fixture.unsignedPaths?.includes(request.path);
    assert.deepEqual(carrying, unsigned ? [] : [expected], request.path);
    const count = occurrences.reduce((sum, count) => sum + count, 0);
    assert.equal(count, unsigned ? 0 : 1, request.path);
    transcript.push({ method: request.method,
      path: unsigned ? "<provider-issued-capability>" : request.path,
      authHeaderName: unsigned ? null : expected, authOccurrences: count });
  }
  return transcript;
}
const result = { user: "node", uid: process.getuid(), node: process.version, baseImageId: process.env.VERIFICATION_BASE_IMAGE_ID ?? "unreported",
  derivativeImageId: process.env.VERIFICATION_DERIVATIVE_IMAGE_ID ?? "unreported", providers: [], formats: [], linuxWorkerChecks: [] };
const beforeRss = process.memoryUsage().rss;
for (const source of cohort) {
  const row = experimental.EXPERIMENTAL_SOURCES.find((candidate) => candidate.sourceType === source);
  assert(row?.runtimeSigned, source);
  const fixture = fixtures.EXPERIMENTAL_FIXTURES[source]; assert(fixture, source);
  const plugin = experimental.defineExperimentalSource(row, fork, fixture.converter);
  await withProvider(fixture.routes, row, fixture, async (requests) => {
    const setup = makeRuntime(plugin, fixture);
    const account = await probeModule.probeProviderAccount({ runtime: setup.runtime, plugin,
      connectionId: CONNECTION, scope, accessToken: KEY, origin: fixture.origin,
      config: fixture.config, tokenFields: fixture.tokenFields });
    assert.deepEqual({ account: account.account, accountName: account.accountName,
      credentialOwner: account.credentialOwner }, fixture.account);
    const first = await read(setup.runtime), second = await read(setup.runtime);
    assert.deepEqual(first.map((file) => file.object.path).sort(), fixture.files.map((file) => file.path).sort());
    for (const expected of fixture.files) assert(Buffer.from(first.find((file) => file.object.path === expected.path).content ?? []).toString().includes(expected.body), expected.path);
    assert.deepEqual(second.map((file) => [file.object.path, file.object.contentHash]), first.map((file) => [file.object.path, file.object.contentHash]));
    const requestTranscript = assertWire(requests, row, fixture);
    const raw = JSON.stringify(setup.entities);
    for (const key of keyForms) assert(!raw.includes(key), `${source} Entity credential leak`);
    assert(!/moat8-file|contentBytes|local_path|attacker\.invalid|CAPABILITY/.test(raw), `${source} private content leak`);
    result.providers.push({ source, files: first.length, requests: requests.length, requestTranscript, secondPassStable: true });
  });
}
assert.equal(result.providers.length, 16);

// Real bytes use the existing unchanged Converter service and Unix-socket client, never a format stub.
const temporary = mkdtempSync(join(tmpdir(), "remaining-converter-"));
const socket = join(temporary, "converter.sock");
const service = spawn("/opt/converter-venv/bin/python", ["-m", "moat8_converter"], {
  detached: true, stdio: ["ignore", "ignore", "pipe"],
  env: { PYTHONPATH: "/opt/converter", CONVERTER_SOCKET_PATH: socket, PYTHONDONTWRITEBYTECODE: "1" },
});
const serviceClosed = new Promise((resolve) => service.once("close", resolve));
let serviceError = ""; service.stderr.on("data", (chunk) => { serviceError += chunk.toString().slice(0, 2048); });
try {
  for (let attempt = 0; !existsSync(socket) && attempt < 100; attempt++) {
    assert(service.exitCode === null, serviceError); await sleep(50);
  }
  assert(existsSync(socket), `Converter readiness: ${serviceError}`);
  const metrics = [];
  const realConverter = converterModule.socketConverter({ socketPath: socket,
    metrics: { converterCall: (outcome) => metrics.push(outcome), converterUnavailable: (cause) => { throw new Error(`Converter unavailable: ${cause}`); } } });
  const names = ["text.pdf", "report.docx", "pitch.pptx", "report.odt", "pitch.odp", "cells.xlsx", "cells.xls", "cells.ods"];
  const book = (name) => /\.(?:xlsx|xls|ods)$/.test(name);
  const values = names.map((name, index) => ({ id: `real-${index}`, name,
    bytes: readFileSync(CHECK + (book(name) ? "books/" : "documents/") + name) }));
  const json = (value) => ({ body: JSON.stringify(value) });
  const routes = { "GET /v1.0/me/drive": json({ id: "real-drive", name: "Actual formats" }),
    "GET /v1.0/drives/real-drive/root/children": json({ value: values.map(({ id, name, bytes }) => ({ id, name, size: bytes.length, file: {} })) }) };
  for (const value of values) routes[`GET /v1.0/drives/real-drive/items/${value.id}/content`] = { headers: { "content-type": "application/octet-stream" }, body: value.bytes };
  const row = experimental.EXPERIMENTAL_SOURCES.find((candidate) => candidate.sourceType === "onedrive");
  const fixture = fixtures.EXPERIMENTAL_FIXTURES.onedrive;
  const plugin = experimental.defineExperimentalSource(row, fork, realConverter);
  await withProvider(routes, row, fixture, async (requests) => {
    const setup = makeRuntime(plugin, fixture);
    const first = await read(setup.runtime), second = await read(setup.runtime);
    result.formatRequestTranscript = assertWire(requests, row, fixture);
    assert.deepEqual(second.map((file) => [file.object.path, file.object.contentHash]), first.map((file) => [file.object.path, file.object.contentHash]));
    for (const value of values) {
      const parent = first.find((file) => file.object.kind === "driveitem" && file.object.path.includes(value.name + "__"));
      assert(parent?.content && !parent.object.unretrievable, value.name);
      const text = Buffer.from(parent.content).toString();
      const children = first.filter((file) => file.object.kind === "spreadsheet_tab" && file.object.path.includes(value.name + "__"));
      if (book(value.name)) {
        assert.equal(children.length, 2, value.name);
        const expected = readFileSync(CHECK + "books/" + value.name.split(".")[1] + "-data.csv");
        assert(children.some((file) => Buffer.from(file.content).equals(expected)), value.name);
        assert(children.some((file) => file.content.byteLength === 0), value.name);
        for (const child of children) assert(text.includes(child.object.path.split("/").at(-1)), "permanent book index link");
      } else {
        const expected = readFileSync(CHECK + "documents/" + value.name + ".md", "utf8").replace(/\n$/, "");
        assert(text.includes(expected), value.name);
      }
      result.formats.push({ format: value.name.split(".")[1], inputBytes: value.bytes.length,
        parent: parent.object.path, children: children.length, secondPassStable: true });
    }
    assert.equal(metrics.length, 16); assert(metrics.every((outcome) => outcome === "converted"));
  });
} finally {
  try { process.kill(-service.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  for (let attempt = 0; service.exitCode === null && service.signalCode === null && attempt < 40; attempt++) await sleep(50);
  try { process.kill(-service.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  let cleanupTimer;
  try {
    await Promise.race([serviceClosed, new Promise((_, reject) => {
      cleanupTimer = setTimeout(() => reject(new Error("Converter verification cleanup deadline")), 5000);
    })]);
  } finally { clearTimeout(cleanupTimer); }
  rmSync(temporary, { recursive: true, force: true });
}
assert.equal(result.formats.length, 8);
// Reproduce the three kernel checks skipped on macOS, using the compiled production channel.
const { VendoredWorkerRead } = await moduleOf("modules/ingestion/vendored/worker-channel.js");
const { SourceReadAborted } = await moduleOf("modules/ingestion/source-outcome.js");
for (const check of ["default-address-space", "experimental-kernel-limits", "experimental-cpu-exhaustion"]) {
  const experimental = check !== "default-address-space";
  const worker = VendoredWorkerRead.begin({ source: "fixture.entities", cursor: null, selection: [],
    experimental, config: { entities: [{ n: 1 }], ...(check === "experimental-cpu-exhaustion" ? { spinAfter: 1 } : { hangAfter: 1 }) },
  }, { python: process.env.AIRWEAVE_WORKER_PYTHON });
  let timer;
  try {
    const { pid } = await worker.started();
    const entities = worker.entities();
    if (experimental) await entities.next();
    const limits = readFileSync(`/proc/${pid}/limits`, "utf8");
    const cap = experimental ? 1073741824 : 2147483648;
    assert(new RegExp(`^Max address space\\s+${cap}\\s+${cap}\\s+bytes`, "m").test(limits));
    if (experimental) {
      assert(/^Max cpu time\s+1800\s+1860\s+seconds/m.test(limits));
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      assert.equal(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[16]), Math.min(19, getPriority() + 10));
    }
    if (check === "experimental-cpu-exhaustion") {
      childProcess.execFileSync(process.env.AIRWEAVE_WORKER_PYTHON, ["-c",
        "import resource,sys;resource.prlimit(int(sys.argv[1]),resource.RLIMIT_CPU,(2,10))", String(pid)]);
      const failure = await Promise.race([entities.next().catch((error) => error),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("CPU verification deadline")), 20000); })]);
      assert(failure instanceof SourceReadAborted);
      assert.deepEqual(failure.outcome, { kind: "fatal", reason: "the experimental read used its 1800 seconds of CPU" });
    }
    await worker.end();
    assert(!existsSync(`/proc/${pid}`), `${check} retained worker`);
    if (check === "experimental-cpu-exhaustion") {
      assert(/peak memory \d+ bytes/.test(worker.stderr), `${check} missing peak-memory report`);
    }
    result.linuxWorkerChecks.push({ check, addressSpaceBytes: cap, cleanup: true,
      ...(experimental ? { cpuSoftSeconds: 1800, cpuHardSeconds: 1860, nice: Math.min(19, getPriority() + 10) } : {}),
      ...(check === "experimental-cpu-exhaustion" ? { shortenedCpuSeconds: "2:10", namedFatal: true } : {}) });
  } finally { clearTimeout(timer); await worker.end(); }
}
assert.equal(result.linuxWorkerChecks.length, 3);
// Stalling the consumer must pause fd3 at the byte watermark; draining it must resume the worker.
captureQueue = true;
const queueRss = process.memoryUsage().rss;
const queueWorker = VendoredWorkerRead.begin({ source: "fixture.entities", cursor: null, selection: [],
  config: { inlineFiles: true, count: 40, chars: 524288 },
}, { python: process.env.AIRWEAVE_WORKER_PYTHON });
try {
  const { pid } = await queueWorker.started();
  const iterator = queueWorker.entities();
  await iterator.next();
  const filled = async () => {
    const deadline = Date.now() + 5000;
    while (queueWorker.bufferedFrames.bytes < 8 * 1024 * 1024) {
      assert(Date.now() < deadline, "inline queue did not reach its byte watermark");
      await sleep(25);
    }
    const observed = queueWorker.bufferedFrames;
    assert(observed.bytes < 10 * 1024 * 1024);
    assert(observed.count < 20);
    return observed;
  };
  const initial = await filled();
  while (queueWorker.bufferedFrames.bytes > 2 * 1024 * 1024) await iterator.next();
  const drained = queueWorker.bufferedFrames;
  const resumed = await filled();
  const rssIncreaseBytes = Math.max(0, process.memoryUsage().rss - queueRss);
  await iterator.return();
  assert(queueWorker.exit !== undefined);
  assert.deepEqual(queueWorker.bufferedFrames, { count: 0, bytes: 0 });
  assert(!existsSync(`/proc/${pid}`), "inline queue cancellation retained worker");
  result.linuxQueueCheck = { initial, drained, resumed, rssIncreaseBytes,
    transcriptBytes: queueTranscriptBytes, cleanup: true };
} finally { await queueWorker.end(); captureQueue = false; }
for (const pid of workerPids) assert(!existsSync(`/proc/${pid}`), `worker process ${pid} retained after read`);
const transcript = Buffer.concat(workerFrames).toString();
for (const key of keyForms) assert(!transcript.includes(key), "worker-channel credential leak");
const privateMarker = /attacker\.invalid|CAPABILITY|contentBytes/.exec(transcript);
assert(!privateMarker, `worker-channel private capability leak: ${privateMarker ? transcript.slice(Math.max(0, privateMarker.index - 120), privateMarker.index + 160) : ""}`);
result.workerReads = workerPids.length;
result.workerFrameBytes = workerFrameBytes;
result.rssIncreaseBytes = Math.max(0, process.memoryUsage().rss - beforeRss);
const dependencyReport = childProcess.execFileSync(process.env.AIRWEAVE_WORKER_PYTHON, ["-c", "import importlib.metadata as m,importlib.util,json;print(json.dumps({'versions':{p:m.version(p) for p in ['httpx','tenacity','pydantic','pydantic-settings']},'chardet':importlib.util.find_spec('chardet') is not None}))"], { encoding: "utf8" });
result.workerDependencies = JSON.parse(dependencyReport);
assert.equal(result.workerDependencies.chardet, false);
assert.deepEqual(result.workerDependencies.versions, {
  httpx: "0.28.1", tenacity: "9.1.4", pydantic: "2.13.5", "pydantic-settings": "2.15.0",
});
globalThis.fetch = nativeFetch; dns.lookup = nativeLookup; childProcess.spawn = spawn; syncBuiltinESMExports();
console.log(JSON.stringify(result, null, 2));
