import { AccountDeleting } from "../src/modules/billing/access.service.js";
import { describe, expect, it, vi } from "vitest";
import { deferredFileOf, metadataOnlyTransport } from "../src/modules/ingestion/vendored/deferred-file.js";
import { toHttpResponse } from "../src/modules/ingestion/transport.js";
import { resumable } from "../src/modules/ingestion/resumable.js";
import { contentRecipe, createVendoredContent } from "../src/modules/ingestion/vendored/vendored-content.js";
import { BudgetedHttpTransport } from "../src/modules/ingestion/budgeted-transport.js";
import { FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";
import { beginRead } from "./support/vendored-worker.js";
import { setTimeout as delay } from "node:timers/promises";
import { airweaveBackendDir, beginForkRead, describeWithFork } from "./support/airweave-fork.js";

describe("deferred worker files", () => {
  it.each([
    ["box", "https://api.box.com/2.0/folders/0/items?usemarker=true&marker=opaque"],
    ["onedrive", "https://graph.microsoft.com/v1.0/drives/d/root/children?$select=id,name,description&$skiptoken=opaque"],
    ["word", "https://graph.microsoft.com/v1.0/me/drive/items/i/children"],
    ["powerpoint", "https://graph.microsoft.com/v1.0/me/drive"],
    ["onenote", "https://graph.microsoft.com/v1.0/me/onenote/sectionGroups/g/sectionGroups"],
    ["sharepoint", "https://graph.microsoft.com/v1.0/sites/site/pages/page/microsoft.graph.sitePage?$expand=canvasLayout"],
    ["github", "https://api.github.com/repos/o/r/git/trees/" + "a".repeat(40)],
    ["github", "https://api.github.com/repos/o/r/commits/feature%2Fnested"],
    ["gitlab", "https://gitlab.com/api/v4/projects/12/repository/tree?ref=" + "a".repeat(40) + "&path=src&per_page=100&page=2"],
    ["bitbucket", "https://api.bitbucket.org/2.0/repositories/work/repo/src/" + "a".repeat(40) + "/src?format=meta&pagelen=100&page=2"],
    ["bitbucket", "https://api.bitbucket.org/2.0/repositories/work/repo/refs/branches/feature%2Fnested"],
  ])("allows the declared %s metadata recipe: %s", async (source, url) => {
    const http = metadataOnlyTransport(source, { send: async () => toHttpResponse(200, { "content-type": "application/json" }, Buffer.from("{}")) });
    expect((await http.send({ method: "GET", url })).status).toBe(200);
  });
  it.each([
    ["github", "https://api.github.com/repos/o/r/contents/code.ts?ref=" + "a".repeat(40), undefined],
    ["github", "https://api.github.com/repos/o/r/git/blobs/" + "a".repeat(40), undefined],
    ["github", "https://api.github.com/repos/o/r/commits/main", { Accept: "application/vnd.github.raw+json" }],
    ["gitlab", "https://gitlab.com/api/v4/projects/12/repository/files/code.ts", undefined],
    ["bitbucket", "https://api.bitbucket.org/2.0/repositories/work/repo/src/" + "a".repeat(40) + "/code.ts", undefined],
    ["bitbucket", "https://api.bitbucket.org/2.0/repositories/work/repo/src/" + "a".repeat(40) + "/code.ts?format=raw", undefined],
    ["onedrive", "https://graph.microsoft.com/v1.0/drives/d/items/i%2fcontent", undefined],
    ["onedrive", "https://graph.microsoft.com/v1.0/me/drive/items/i/content", undefined],
    ["onedrive", "https://graph.microsoft.com/v1.0/drives/d/items/i/content?format=json", undefined],
    ["onedrive", "https://graph.microsoft.com/v1.0/drives/d/items/i?$format=text", undefined],
    ["onedrive", "https://graph.microsoft.com/v1.0/drives/d/items/i?$expand=content", undefined],
    ["onenote", "https://graph.microsoft.com/v1.0/me/onenote/pages/p/content", undefined],
    ["sharepoint", "https://graph.microsoft.com/v1.0/sites/root", undefined],
    ["sharepoint", "https://graph.microsoft.com/v1.0/users", undefined],
    ["box", "https://api.box.com/2.0/files/1?download=true", undefined],
  ])("refuses a %s content disguise before budget/network: %s", async (source, url, headers) => {
    let sent = 0;
    const http = metadataOnlyTransport(source, { send: async () => { sent++; return toHttpResponse(200, {}, new Uint8Array()); } });
    await expect(http.send({ method: "GET", url, headers })).rejects.toThrow(); expect(sent).toBe(0);
  });
  it("bounds the actual UTF-8 queue of a stalled worker and ends its process on cancellation", async () => {
    const read = beginRead({ source: "fixture.entities", config: { inlineFiles: true, count: 40, chars: 524288 }, cursor: null });
    const before = process.memoryUsage().rss;
    const iterator = read.entities();
    await iterator.next();
    await delay(350);
    expect(read.bufferedFrames.bytes).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    expect(read.bufferedFrames.bytes).toBeLessThan(10 * 1024 * 1024);
    expect(read.bufferedFrames.count).toBeLessThan(20);
    process.stderr.write(`deferred queue: ${read.bufferedFrames.bytes} serialized bytes, ${read.bufferedFrames.count} frames, RSS increase ${Math.max(0, process.memoryUsage().rss - before)} bytes\n`);
    await iterator.return();
    expect(read.exit).toBeDefined();
    expect(read.bufferedFrames).toEqual({ count: 0, bytes: 0 });
  });
  it("refuses worker content before any inner send", async () => {
    let sent = 0;
    const http = metadataOnlyTransport("onedrive", { send: async () => { sent++; return toHttpResponse(200, {}, new Uint8Array()); } });
    await expect(http.send({ method: "GET", url: "https://graph.microsoft.com/v1.0/drives/drive/items/item/content" })).rejects.toThrow();
    expect(sent).toBe(0);
  });
  it("removes nested capabilities without rounding metadata integers", async () => {
    const body = '{"id":9007199254740993,"value":[{"remoteItem":{"@microsoft.graph.downloadUrl":"CAPABILITY"}}]}';
    const http = metadataOnlyTransport("onedrive", { send: async () => toHttpResponse(200, { "content-type": "application/json", location: "CAPABILITY" }, Buffer.from(body)) });
    const result = await http.send({ method: "GET", url: "https://graph.microsoft.com/v1.0/me/drive/root/children" });
    expect(Buffer.from(result.body).toString()).toContain("9007199254740993");
    expect(Buffer.from(result.body).toString()).not.toContain("CAPABILITY");
    expect(result.headers.location).toBeUndefined();
  });
  it("strips unused GitHub capabilities and refuses a nonmetadata response", async () => {
    const http = metadataOnlyTransport("github", { send: async () => toHttpResponse(200, { "content-type": "application/json" }, Buffer.from('{"download_url":"CAP","nested":{"raw_url":"CAP","content":"BASE64"},"sha":"opaque"}')) });
    expect((await http.send({ method: "GET", url: "https://api.github.com/repos/owner/repo/commits/main" })).text()).toBe('{"nested":{},"sha":"opaque"}');
    const binary = metadataOnlyTransport("box", { send: async () => toHttpResponse(200, { "content-type": "application/pdf" }, Buffer.from("bytes")) });
    await expect(binary.send({ method: "GET", url: "https://api.box.com/2.0/files/1" })).rejects.toThrow();
  });
  it.each(["application/json", "text/html"])("keeps an authentication refusal while removing arbitrary error prose, Location echoes and headers (%s)", async (mime) => {
    const http = metadataOnlyTransport("onedrive", { send: async (request) => { throw new HttpResponseError(request, toHttpResponse(401, { "content-type": mime, location: "CAPABILITY", "x-debug": "CAPABILITY", "retry-after": "CAPABILITY" }, Buffer.from(mime === "application/json" ? '{"error":{"code":"InvalidAuthenticationToken","message":"CAPABILITY","detail":{"url":"CAPABILITY"}}}' : "<html>CAPABILITY</html>"))); } });
    try { await http.send({ method: "GET", url: "https://graph.microsoft.com/v1.0/me/drive" }); throw new Error("must refuse"); } catch (error) {
      expect(error).toBeInstanceOf(HttpResponseError); expect(error).toMatchObject({ response: { status: 401 } });
      expect(JSON.stringify(error)).not.toContain("CAPABILITY");
      expect((error as HttpResponseError).response.text()).toBe(mime === "application/json" ? '{"error":{"code":"InvalidAuthenticationToken"}}' : "{}");
    }
  });
  it("parses only the closed descriptor shape", () => {
    expect(deferredFileOf({ version: 1, name: "a.pdf", content: { kind: "providerRequest", url: "https://api.box.com/2.0/files/1/content" } })).toMatchObject({ version: 1 });
    expect(() => deferredFileOf({ version: 1, name: "a", content: { kind: "providerRequest", url: "https://example.com", headers: { authorization: "secret" } } })).toThrow();
    expect(() => deferredFileOf({ version: 1, name: "a", declaredSize: -1, content: { kind: "inlineText", media: "plain", text: "" } })).toThrow();
  });
  it("closes an underlying resumable generator on early break", async () => {
    let closed = false;
    async function* steps() { try { yield { kind: "entity" as const, entity: 1 }; yield { kind: "entity" as const, entity: 2 }; } finally { closed = true; } }
    for await (const _value of resumable(steps())) break;
    expect(closed).toBe(true);
  });
});

describeWithFork("the real FileEntity files stand-in", () => {
  it("records actual calls by live object before flagged IDs exist, without local paths or binary frames", async () => {
    const read = beginForkRead(airweaveBackendDir()!, { source: "vendored.deferred-files-probe", config: {}, cursor: null, deferredFiles: true });
    const entities = [];
    for await (const entity of read.entities()) entities.push(entity);
    expect(entities).toMatchObject([
      { entity_id: "two", moat8: { file: { name: "two.pdf", declaredSize: 3 } } },
      { entity_id: "one", moat8: { file: { name: "one.pdf", declaredSize: 2 } } },
    ]);
    expect(JSON.stringify(entities)).not.toMatch(/local_path|bodyBase64|moat8:deferred-file/);
  });
});

const operation = { source: "box", entityType: "BoxFileEntity", file: { version: 1 as const, name: "a.pdf", content: { kind: "providerRequest" as const, url: "https://api.box.com/2.0/files/1/content" } }, dump: { id: "1" }, config: {} };
describe("trusted content operations", () => {
  it("propagates Account deletion from content dispatch without retrying or classifying it", async () => {
    const refused = new AccountDeleting();
    const send = vi.fn(async () => { throw refused; });
    const content = createVendoredContent({ signal: new AbortController().signal,
      authenticated: () => ({ send }), unsigned: () => ({ send }),
    });
    await expect(content(operation)).rejects.toBe(refused);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([2, 61])("honours Retry-After=%s on private retries within the shared wait cap", async (seconds) => {
    let sends = 0; const waits: number[] = [];
    const content = createVendoredContent({ signal: new AbortController().signal, sleep: async (ms) => { waits.push(ms); },
      authenticated: () => ({ send: async () => ++sends === 1 ? toHttpResponse(503, { "retry-after": String(seconds) }, new Uint8Array()) : toHttpResponse(200, {}, new Uint8Array()) }),
      unsigned: () => { throw new Error("not needed"); },
    });
    if (seconds <= 60) { await content(operation); expect(waits).toEqual([2000]); expect(sends).toBe(2); }
    else { await expect(content(operation)).rejects.toMatchObject({ response: { status: 503, headers: { "retry-after": "61" } } }); expect(waits).toEqual([]); expect(sends).toBe(1); }
  });
  it("binds the private GitHub raw path to config, exact path and commit rather than treating commit SHA as a blob SHA", () => {
    const sha = "a".repeat(40);
    const github = { source: "github", entityType: "GitHubCodeFileEntity", file: { version: 1 as const, name: "code.ts", content: { kind: "providerRequest" as const, url: `https://api.github.com/repos/owner/repo/contents/src/code.ts?ref=${sha}` } }, dump: { repo_owner: "owner", repo_name: "repo", path_in_repo: "src/code.ts", commit_id: sha }, config: { repo_name: "owner/repo" } };
    expect(contentRecipe(github).request.headers).toEqual({ Accept: "application/vnd.github.raw+json" });
    expect(() => contentRecipe({ ...github, config: { repo_name: "other/repo" } })).toThrow();
    expect(() => contentRecipe({ ...github, dump: { ...github.dump, path_in_repo: "different.ts" } })).toThrow();
    expect(() => contentRecipe({ ...github, file: { ...github.file, content: { kind: "providerRequest", url: `https://api.github.com/repos/owner/repo/git/blobs/${sha}` } } })).toThrow();
  });
  it("bounds further redirects to five and releases the operation signal on completion", async () => {
    let sends = 0;
    let held: AbortSignal | undefined;
    const content = createVendoredContent({ signal: new AbortController().signal,
      authenticated: (signal) => { held = signal; return { send: async () => toHttpResponse(302, { location: "https://cdn.example.test/first" }, new Uint8Array()) }; },
      unsigned: () => ({ send: async () => toHttpResponse(302, { location: `https://cdn.example.test/hop${++sends}` }, new Uint8Array()) }),
    });
    await expect(content(operation)).rejects.toThrow("content destination was refused");
    expect(sends).toBe(5); expect(held?.aborted).toBe(true);
  });
  it("bounds an operation waiting for DNS/transport to120 seconds and interrupts it when the read cancels", async () => {
    vi.useFakeTimers();
    try {
      const read = new AbortController();
      const held = (signal: AbortSignal) => ({ send: async () => new Promise<ReturnType<typeof toHttpResponse>>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) });
      const content = createVendoredContent({ signal: read.signal, authenticated: held, unsigned: (_url, _attribution, signal) => held(signal) });
      const deadline = expect(content(operation)).rejects.toThrow("exceeded its deadline");
      await vi.advanceTimersByTimeAsync(120_000); await deadline;
      const cancelled = expect(content(operation)).rejects.toThrow("read ended");
      read.abort(new Error("read ended")); await cancelled;
    } finally { vi.useRealTimers(); }
  });
  it("reacquires an expired capability once, charging every unsigned hop to the originating lane", async () => {
    const sent: { url: string; headers?: Readonly<Record<string, string>> }[] = [], spent: string[] = [];
    let acquired = 0, downloaded = 0;
    const budgeted = (inner: { send: (request: { url: string; headers?: Readonly<Record<string, string>> }) => Promise<ReturnType<typeof toHttpResponse>> }, signal: AbortSignal, attributionUrl?: string) => new BudgetedHttpTransport({
      inner, signal, attributionUrl,
      budgetIdentity: { kind: "identified", providerAccount: "owner", credentialOwner: null },
      declarations: { "api.box.com": { quota: "box", capacity: 5, refillPerMinute: 60, costPerCall: 1 } },
      budget: { spend: async (key) => { spent.push(`${key.quota}:${key.providerAccountId}`); }, pause: () => undefined },
    });
    const content = createVendoredContent({ signal: new AbortController().signal,
      authenticated: (signal) => budgeted({ send: async (request) => { sent.push({ ...request, headers: { authorization: "Bearer stored" } }); return toHttpResponse(302, { location: `https://cdn.example.test/CAPABILITY-${++acquired}` }, new Uint8Array()); } }, signal),
      unsigned: (_url, attribution, signal) => budgeted({ send: async (request) => { sent.push(request); return ++downloaded === 1 ? toHttpResponse(403, {}, new Uint8Array()) : toHttpResponse(200, { "content-type": "application/pdf" }, Buffer.from("bytes")); } }, signal, attribution),
    });
    expect((await content(operation)).text()).toBe("bytes");
    expect(spent).toEqual(Array(4).fill("box:owner"));
    expect(sent.filter((request) => request.url.includes("CAPABILITY")).every((request) => request.headers === undefined)).toBe(true);
  });
  it("does not turn a second CDN 401 into stale stored OAuth or expose its URL/body", async () => {
    const content = createVendoredContent({ signal: new AbortController().signal,
      authenticated: () => ({ send: async () => toHttpResponse(302, { location: "https://cdn.example.test/CAPABILITY" }, new Uint8Array()) }),
      unsigned: () => ({ send: async () => toHttpResponse(401, { location: "CAPABILITY" }, Buffer.from("CAPABILITY")) }),
    });
    try { await content(operation); throw new Error("expected refusal"); } catch (error) {
      expect(error).toBeInstanceOf(HttpResponseError);
      expect(error).toMatchObject({ response: { status: 403, body: new Uint8Array() }, request: { url: operation.file.content.url } });
      expect(JSON.stringify(error)).not.toContain("CAPABILITY");
    }
  });
  it("retries server failures at the same original budget and discards nested secret causes", async () => {
    let sends = 0;
    const content = createVendoredContent({ signal: new AbortController().signal, sleep: async () => undefined,
      authenticated: () => ({ send: async () => toHttpResponse(302, { location: "https://cdn.example.test/CAPABILITY" }, new Uint8Array()) }),
      unsigned: () => ({ send: async () => ++sends < 3 ? toHttpResponse(503, {}, new Uint8Array()) : toHttpResponse(200, {}, Buffer.from("ok")) }),
    });
    expect((await content(operation)).text()).toBe("ok"); expect(sends).toBe(3);
    const failed = createVendoredContent({ signal: new AbortController().signal,
      authenticated: () => ({ send: async () => toHttpResponse(302, { location: "https://cdn.example.test/CAPABILITY" }, new Uint8Array()) }),
      unsigned: () => ({ send: async () => { throw new Error("fetch CAPABILITY", { cause: "CAPABILITY" }); } }),
    });
    await expect(failed(operation)).rejects.toThrow("provider content request could not complete");
  });
  it.each(["http://cdn.example.test/CAPABILITY", "https://user:pass@cdn.example.test/CAPABILITY", "https://127.0.0.1/CAPABILITY", "https://cdn.example.test:444/CAPABILITY"])("refuses an unsafe capability before its transport is built: %s", async (location) => {
    let unsigned = 0;
    const content = createVendoredContent({ signal: new AbortController().signal,
      authenticated: () => ({ send: async () => toHttpResponse(302, { location }, new Uint8Array()) }),
      unsigned: () => { unsigned++; throw new Error("must not open"); },
    });
    await expect(content(operation)).rejects.toThrow(); expect(unsigned).toBe(0);
  });
  it("validates public DNS on a capability and counts decoded bytes despite a lying header", async () => {
    let fetched = 0;
    const make = (addresses: { address: string; family: 4 }[], bytes: number) => createVendoredContent({ signal: new AbortController().signal,
      authenticated: () => ({ send: async () => toHttpResponse(302, { location: "https://cdn.example.test/CAPABILITY" }, new Uint8Array()) }),
      unsigned: (url) => new FetchHttpTransport({ allowedHosts: [url.host], validateLiteralAddress: true, authorize: (request) => request,
        resolveImpl: async () => addresses, maxResponseBytes: 4,
        fetchImpl: async () => { fetched++; return new Response(new Uint8Array(bytes), { headers: { "content-length": "1" } }); },
      }),
    });
    await expect(make([{ address: "127.0.0.1", family: 4 }], 1)(operation)).rejects.toThrow(); expect(fetched).toBe(0);
    await expect(make([{ address: "93.184.216.34", family: 4 }], 5)(operation)).rejects.toThrow(/exceeded/); expect(fetched).toBe(1);
  });
});
