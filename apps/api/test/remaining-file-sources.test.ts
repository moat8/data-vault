import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Converter } from "../src/platform/converter/index.js";
import { EXPERIMENTAL_SOURCES, defineExperimentalSource } from "../src/modules/ingestion/vendored/experimental-source.js";
import { EXPERIMENTAL_FIXTURES } from "./fixtures/experimental/index.js";
import { BOX_FILE, boxRoutes } from "./fixtures/experimental/box.js";
import { officeRoutes, WORD_MIME, PPT_MIME } from "./fixtures/experimental/word.js";
import { oneDriveRoutes } from "./fixtures/experimental/onedrive.js";
import { SP_SITES, sharePointRoutes } from "./fixtures/experimental/sharepoint.js";
import { airweaveBackendDir, describeWithFork } from "./support/airweave-fork.js";
import { CONNECTION_ID, KEY, harness, scope, silenceNestLogger } from "./support/experimental-harness.js";
import { routed, startFakeProvider, type FakeProvider, type RouteMap } from "./support/fake-vendored-provider.js";
import { readStoring } from "./support/stored-read.js";

const loop = vi.hoisted(() => ({ host: "", realHosts: ["api.box.com", "graph.microsoft.com", "cdn.example.test", "cdn2.example.test"] }));
vi.mock(import("../src/modules/ingestion/transport.js"), async (original) => {
  const actual = await original(); const { toLoopback } = await import("./support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, (host) => loop.realHosts.includes(host), loop) };
});
const BACKEND = airweaveBackendDir() ?? "";
let provider: FakeProvider | undefined;
beforeEach(silenceNestLogger);
afterEach(async () => { loop.host = ""; await provider?.close(); provider = undefined; });
const json = (value: unknown) => ({ body: JSON.stringify(value) });
async function run(source: string, routes: RouteMap, converter?: Converter) {
  const row = EXPERIMENTAL_SOURCES.find((row) => row.sourceType === source)!;
  const fixture = EXPERIMENTAL_FIXTURES[source]!;
  provider = await startFakeProvider(routed(routes)); loop.host = provider.host;
  const setup = harness(defineExperimentalSource(row, { backendDir: BACKEND }, converter ?? fixture.converter), fixture.account.account, fixture.config);
  const read = await readStoring(setup.runtime, scope, { connectionId: CONNECTION_ID });
  return { ...setup, read, requests: provider.requests };
}

describeWithFork("new file providers through their actual generator, Runtime and Exporter", () => {
  it.each([
    ["box", "GET /2.0/folders/2/items"], ["onedrive", "GET /v1.0/drives/drive1/items/F%2B/children"],
    ["word", "GET /v1.0/me/drive/items/G%3D/children"],
    ["onenote", "GET /v1.0/me/onenote/sectionGroups/g2/sections"],
    ["sharepoint", `GET /v1.0/sites/${encodeURIComponent(SP_SITES[1])}`],
  ])("%s reports failed traversal instead of successful partial coverage", async (source, route) => {
    const fixture = EXPERIMENTAL_FIXTURES[source]!;
    const { read } = await run(source, { ...fixture.routes, [route]: { status: 403, body: JSON.stringify({ error: { code: "accessDenied" } }) } });
    expect(read.enumeration.result.outcome).toBe("failed");
    expect(read.enumeration.result).not.toMatchObject({ census: expect.anything() });
    expect(read.connectionBroken).toBe(false);
  });

  it.each(["word", "powerpoint"] as const)("%s refuses an unsupported legacy file and still lands the following document", async (source) => {
    const mime = source === "word" ? WORD_MIME : PPT_MIME;
    const ext = source === "word" ? "docx" : "pptx";
    const badExt = source === "word" ? "docm" : "ppt";
    const { read, requests } = await run(source, { ...officeRoutes(source), "GET /v1.0/me/drive/items/G%3D/children": json({ value: [
      { id: "legacy", name: `legacy.${badExt}`, file: { mimeType: source === "word" ? "application/vnd.ms-word.document.macroEnabled.12" : "application/vnd.ms-powerpoint" } },
      { id: "final", name: `final.${ext}`, file: { mimeType: mime } },
    ] }) });
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(read.files.find((file) => file.object.path.includes("legacy"))?.object.unretrievable?.code).toBe("refused_by_source");
    expect(read.files.find((file) => file.object.path.includes("final"))?.content).toBeDefined();
    expect(requests.some((request) => request.path.includes("/legacy/content"))).toBe(false);
  });

  it("Box rejects unsupported content before fetching but continues comments and later files", async () => {
    const { read, requests } = await run("box", { ...boxRoutes(), "GET /2.0/folders/2/items": json({ entries: [{ ...BOX_FILE, name: "note.boxnote", extension: "boxnote" }] }) });
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(read.files.find((file) => file.object.path.includes("note.boxnote"))?.object.unretrievable?.code).toBe("refused_by_source");
    expect(read.files.find((file) => file.object.path.includes("later.txt"))?.content).toBeDefined();
    expect(requests.some((request) => request.path.startsWith("/2.0/files/3/content"))).toBe(false);
    expect(requests.filter((request) => request.path.startsWith("/2.0/files/3/comments")).map((request) => new URL(request.path, "https://api.box.com").searchParams.get("offset"))).toEqual(["0", "1"]);
  });

  it("actual Box deferred content follows multiple public capability hops without forwarding API credentials", async () => {
    const { read, entities, requests } = await run("box", { ...boxRoutes(),
      "GET /2.0/files/3/content": { status: 302, headers: { location: "https://cdn.example.test/CAPABILITY-first" } },
      "GET /CAPABILITY-first": { status: 302, headers: { location: "https://cdn2.example.test/CAPABILITY-final" } },
      "GET /CAPABILITY-final": { headers: { "content-type": "text/plain" }, body: "Box capability bytes" },
    });
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(read.files.some((file) => Buffer.from(file.content ?? []).toString().includes("Box capability bytes"))).toBe(true);
    const hops = requests.filter((request) => request.path.startsWith("/CAPABILITY")); expect(hops).toHaveLength(2);
    expect(hops.every((request) => request.headers.authorization === undefined && request.headers.cookie === undefined)).toBe(true);
    expect(requests.find((request) => request.path.startsWith("/2.0/files/3/content"))?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify({ entities, enumeration: read.enumeration })).not.toContain("CAPABILITY");
  });

  it("OneDrive workbook produces independent CSV sheets and a stable parent index", async () => {
    const converter: Converter = { convert: async () => ({ kind: "converted", artifacts: [
      { key: "sheet:one", title: "Alpha", ext: "csv", text: "value\n=1+1\n" },
      { key: "sheet/one", title: "Beta", ext: "csv", text: "value\nsecond\n" },
    ] }) };
    const { read, entities } = await run("onedrive", { ...oneDriveRoutes(),
      "GET /v1.0/drives/drive1/items/F%2B/children": json({ value: [{ id: "hello", name: "book.xlsx", file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } }] }),
      "GET /v1.0/drives/drive1/items/hello/content": { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, body: "FAKE" },
    }, converter);
    expect(read.enumeration.result.outcome).toBe("completed");
    const sheets = entities.filter((entity) => entity.kind === "spreadsheet_tab"); expect(sheets).toHaveLength(2);
    expect(sheets[0]!.stableId).not.toBe(sheets[1]!.stableId);
    const index = Buffer.from(read.files.find((file) => file.object.path.includes("book.xlsx") && file.object.kind === "driveitem")?.content ?? []).toString();
    expect(index).toContain("## Current sheets"); expect(index).toContain("Alpha"); expect(index).toContain("Beta");
    expect(read.files.filter((file) => file.object.kind === "spreadsheet_tab").every((file) => file.object.path.endsWith(".csv"))).toBe(true);
  });

  it("Box denied download permission lands an explicit refusal without fetching its bytes", async () => {
    const { read, requests } = await run("box", { ...boxRoutes(), "GET /2.0/folders/2/items": json({ entries: [{ ...BOX_FILE, permissions: { can_download: false } }] }) });
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(read.files.find((file) => file.object.path.includes("hello.txt"))?.object.unretrievable?.code).toBe("refused_by_source");
    expect(requests.some((request) => request.path.startsWith("/2.0/files/3/content"))).toBe(false);
  });

  it("a permanent OneDrive file refusal is journaled by canonical identity and does not stop the next file", async () => {
    const { read, entities } = await run("onedrive", { ...oneDriveRoutes(), "GET /v1.0/drives/drive1/items/final/content": { status: 404, body: "{}" } });
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(read.enumeration.result).toMatchObject({ coverage: "incremental" });
    const refused = read.files.find((file) => file.object.path.includes("final.txt"));
    expect(refused?.content).toBeUndefined();
    expect(refused).toBeUndefined();
    expect(read.skipped).toMatchObject([{ outcome: { kind: "itemGone" }, subject: "driveitem provider:v1.ZHJpdmVpdGVt.ZHJpdmUx.ZmluYWw" }]);
    expect(read.files.find((file) => file.object.path.includes("hello.txt"))?.content).toBeDefined();
    expect(entities.every((entity) => entity.contentAt === undefined)).toBe(true);
  });

  it("OneNote nests section groups and keeps HTML inert without manufactured dates or resource downloads", async () => {
    const { read, entities, requests } = await run("onenote", EXPERIMENTAL_FIXTURES.onenote!.routes);
    expect(read.enumeration.result.outcome).toBe("completed");
    const page = entities.find((entity) => entity.kind === "pagefile");
    expect(page?.breadcrumbs).toEqual(["Notebook", "Group", "Nested", "Section"]);
    expect(entities.every((entity) => entity.contentAt === undefined)).toBe(true);
    expect(requests.some((request) => request.path.includes("/resources/"))).toBe(false);
    expect(Buffer.from(read.files.find((file) => file.object.path.includes("First page"))?.content ?? []).toString()).toContain("```html\n<p>OneNote full text</p><script>alert(1)</script>\n```");
  });

  it("SharePoint separates colliding site/list/drive identities and keeps both canvas dimensions", async () => {
    const { read, entities, requests } = await run("sharepoint", sharePointRoutes());
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(new Set(entities.map((entity) => `${entity.kind}:${entity.stableId}`)).size).toBe(entities.length);
    expect(entities.filter((entity) => entity.kind === "listitem")).toHaveLength(2);
    expect(entities.filter((entity) => entity.kind === "driveitem")).toHaveLength(2);
    for (const file of read.files.filter((file) => file.object.kind === "page")) {
      const text = Buffer.from(file.content ?? []).toString(); expect(text).toContain("Horizontal text"); expect(text).toContain("Vertical text"); expect(text).toContain("```html");
    }
    expect(requests.every((request) => request.headers.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(requests.some((request) => /\/users|\/groups|\/sites\/root|\/security/.test(request.path))).toBe(false);
  });

  it("SharePoint follows final pages of lists, list items, pages, drives and drive children", async () => {
    const routes = { ...sharePointRoutes() };
    const base = `/v1.0/sites/${encodeURIComponent(SP_SITES[0])}`;
    const paged = (path: string, first: unknown, last: unknown) => {
      routes[`GET ${path}`] = (request) => json(new URL(request.path, "https://graph.microsoft.com").searchParams.has("$skiptoken") ? { value: [last] } : { value: [first], "@odata.nextLink": `https://graph.microsoft.com${path}?$skiptoken=final` });
    };
    paged(`${base}/lists`, { id: "l1", displayName: "List" }, { id: "l2", displayName: "Final list" });
    paged(`${base}/lists/l1/items`, { id: "1", fields: { Title: "Row" } }, { id: "2", fields: { Title: "Final row" } });
    routes[`GET ${base}/lists/l2/items`] = json({ value: [] });
    paged(`${base}/pages/microsoft.graph.sitePage`, { id: "p1" }, { id: "p2" });
    routes[`GET ${base}/pages/p2/microsoft.graph.sitePage`] = json({ id: "p2", title: "Final page", canvasLayout: {} });
    paged(`${base}/drives`, { id: "d1", name: "Documents" }, { id: "d3", name: "Final drive" });
    routes["GET /v1.0/drives/d3/root/children"] = json({ value: [] });
    paged("/v1.0/drives/d1/root/children", { id: "same", name: "hello.txt", file: { mimeType: "text/plain" } }, { id: "last", name: "last.txt", file: { mimeType: "text/plain" } });
    routes["GET /v1.0/drives/d1/items/last/content"] = { headers: { "content-type": "text/plain" }, body: "Final child bytes" };
    const { read, entities } = await run("sharepoint", routes);
    expect(read.enumeration.result.outcome).toBe("completed");
    for (const title of ["Final list", "Final row", "Final page", "Final drive", "last.txt"]) expect(entities.filter((entity) => entity.title === title)).toHaveLength(1);
  });

  it("repeated Graph nextLink reports incomplete coverage instead of looping", async () => {
    const path = "/v1.0/me/drive/root/children";
    const { read, requests } = await run("word", { ...officeRoutes("word"), [`GET ${path}`]: json({ value: [], "@odata.nextLink": `https://graph.microsoft.com${path}?$skiptoken=repeated` }) });
    expect(read.enumeration.result.outcome).toBe("failed"); expect(requests).toHaveLength(3);
  });

  it("foreign Graph nextLink is refused before any request to the foreign host", async () => {
    const { read, requests } = await run("word", { ...officeRoutes("word"), "GET /v1.0/me/drive/root/children": json({ value: [], "@odata.nextLink": "https://attacker.invalid/token" }) });
    expect(read.enumeration.result.outcome).toBe("failed"); expect(requests).toHaveLength(2);
  });

  it("a malformed present provider date causes a failed read instead of silently dropping or inventing it", async () => {
    const { read } = await run("word", { ...officeRoutes("word"), "GET /v1.0/me/drive/items/G%3D/children": json({ value: [{ id: "bad", name: "bad.docx", file: { mimeType: WORD_MIME }, createdDateTime: "2025-02-30T00:00:00Z" }] }) });
    expect(read.enumeration.result.outcome).toBe("failed"); expect(read.files).toHaveLength(0);
  });
});
