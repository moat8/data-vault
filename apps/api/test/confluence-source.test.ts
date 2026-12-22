import { describe, expect, it, vi } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import { InvalidExperimentalOff, SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import type { CensusExtractor } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import type { ConfluenceConfig } from "../src/modules/ingestion/sources/confluence/config.js";
import { confluenceSource, defineConfluenceSource } from "../src/modules/ingestion/sources/confluence/confluence.js";
import { classifyConfluenceError } from "../src/modules/ingestion/sources/confluence/errors.js";
import { confluenceVersion, type ConfluenceRaw } from "../src/modules/ingestion/sources/confluence/normalizer.js";
import { adfToMarkdown } from "../src/modules/ingestion/sources/jira/adf.js";
import { HttpResponseError, ResponseTooLarge, toHttpResponse, type HttpRequest, type HttpResponse } from "../src/modules/ingestion/transport.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { expectGoldenFile } from "./support/golden.js";

/** Shapes from Confluence's REST v2 OpenAPI (2.0.0) and the 3LO guide; content invented, no live grant. */
const CLOUD = "11111111-2222-4333-8444-555555555555";
const JIRA_ONLY = "99999999-2222-4333-8444-555555555555";
const API = `https://api.atlassian.com/ex/confluence/${CLOUD}/wiki/api/v2`;
const ACCOUNT = "712020:3f3c1a2b-0000-4000-8000-1234567890ab";
const RESOURCES = [
  { id: CLOUD, name: "acme", url: "https://acme.atlassian.net", scopes: ["read:space:confluence", "read:page:confluence"] },
  { id: JIRA_ONLY, name: "acme-jira", url: "https://acme-jira.atlassian.net", scopes: ["read:jira-work"] },
  { id: CLOUD, name: "acme", url: "https://acme.atlassian.net/", scopes: ["read:page:confluence"] },
];
const ENG = { id: "98305", key: "ENG", name: "Engineering", type: "global", status: "current" };
const HOME = { id: "98306", key: "~5f1a", name: "Amelia Hart", type: "personal", status: "current" };
const ADF = {
  type: "doc", version: 1,
  content: [
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Первый день" }] },
    { type: "paragraph", content: [{ type: "text", text: "Read the " }, { type: "text", text: "handbook", marks: [{ type: "strong" }, { type: "link", attrs: { href: "https://acme.example/handbook" } }] }, { type: "text", text: " first." }] },
    { type: "extension", attrs: { extensionType: "com.atlassian.confluence.macro.core", extensionKey: "toc" } },
    { type: "layoutSection", content: [
      { type: "layoutColumn", attrs: { width: 50 }, content: [{ type: "paragraph", content: [{ type: "text", text: "Left column" }] }] },
      { type: "layoutColumn", attrs: { width: 50 }, content: [{ type: "paragraph", content: [{ type: "text", text: "Right column" }] }] },
    ] },
    { type: "taskList", attrs: { localId: "t" }, content: [
      { type: "taskItem", attrs: { localId: "1", state: "DONE" }, content: [{ type: "text", text: "Get a laptop" }] },
      { type: "taskItem", attrs: { localId: "2", state: "TODO" }, content: [{ type: "text", text: "Meet the team" }] },
    ] },
    { type: "expand", attrs: { title: "Access" }, content: [{ type: "paragraph", content: [{ type: "text", text: "Ask IT." }] }] },
  ],
};
const PAGE = {
  id: "65537", status: "current", title: "Onboarding", spaceId: ENG.id, parentId: "65536", parentType: "page", authorId: ACCOUNT,
  createdAt: "2026-10-01T09:00:00.000Z", version: { number: 7, createdAt: "2026-11-09T16:20:00.000Z", authorId: ACCOUNT },
  body: { atlas_doc_format: { value: JSON.stringify(ADF), representation: "atlas_doc_format" } },
  _links: { webui: "/spaces/ENG/pages/65537/Onboarding" },
};
const BLOGPOST = {
  id: "70001", status: "current", title: "Release notes 1.4", spaceId: ENG.id, createdAt: "2026-11-02T10:00:00.000Z",
  version: { number: 2, createdAt: "2026-11-03T08:00:00.000Z" },
  body: { atlas_doc_format: { value: JSON.stringify({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Shipped." }] }] }) } },
  _links: { webui: "/spaces/ENG/blog/2026/11/02/70001/Release+notes+1.4" },
};
const listed = ({ id, title, parentId, version }: { id: string; title: string; parentId?: string | null; version: { number: number } }) => ({ id, title, parentId: parentId ?? null, version: { number: version.number } });
const CONTEXT = { config: { selection: [] as string[] }, connectionId: "connection", cursor: undefined, pathName: "Confluence 1", mode: "full" as const, providerAccountId: ACCOUNT };

function reply(body: unknown, status = 200, headers: Record<string, string> = {}): HttpResponse {
  return toHttpResponse(status, headers, new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)));
}

/** Confluence as the OpenAPI describes it: `routes` may override any URL; ≥300 throws as the real transport does. */
function fixture(routes: (url: URL) => HttpResponse | Error | undefined = () => undefined) {
  const send = vi.fn(async (request: HttpRequest) => {
    const url = new URL(request.url);
    const answered = routes(url) ?? defaults(url);
    if (answered instanceof Error) throw answered;
    if (answered.status >= 300) throw new HttpResponseError(request, answered);
    return answered;
  });
  const incomplete = vi.fn();
  const session = { http: () => ({ send }), signal: new AbortController().signal, markIncomplete: incomplete, connectionId: `c-${Math.random()}` } as unknown as SourceSession;
  return { send, session, incomplete };
}
function defaults(url: URL): HttpResponse {
  const path = url.pathname.replace(`/ex/confluence/${CLOUD}/wiki/api/v2`, "");
  if (url.pathname === "/oauth/token/accessible-resources") return reply(RESOURCES);
  if (url.pathname === "/me") return reply({ account_id: ACCOUNT, name: "Amelia Hart", email: "amelia@example.test" });
  if (path === "/spaces" && url.searchParams.get("cursor") === null) return reply({ results: [ENG], _links: { next: "/wiki/api/v2/spaces?cursor=c2&limit=250", base: "https://acme.atlassian.net/wiki" } });
  if (path === "/spaces" && url.searchParams.get("cursor") === "c2") return reply({ results: [HOME], _links: { base: "https://acme.atlassian.net/wiki" } });
  if (path === `/spaces/${ENG.id}/pages`) return reply({ results: [listed(PAGE), listed({ id: "65536", title: "Engineering Home", version: { number: 3 } })], _links: {} });
  if (path === `/spaces/${ENG.id}/blogposts`) return reply({ results: [listed(BLOGPOST)], _links: {} });
  if (path === `/spaces/${HOME.id}/pages` || path === `/spaces/${HOME.id}/blogposts`) return reply({ results: [], _links: {} });
  if (path === `/spaces/${ENG.id}`) return reply(ENG);
  if (path === `/pages/${PAGE.id}`) return reply(PAGE);
  if (path === `/blogposts/${BLOGPOST.id}`) return reply(BLOGPOST);
  return reply({ errors: [{ status: 404 }] }, 404);
}
const extractor = confluenceSource.extractor as CensusExtractor<ConfluenceConfig, ConfluenceRaw>;
async function census(session: SourceSession, selection: readonly string[] = []) {
  const entries = [];
  for await (const entry of (await extractor.census(session, { ...CONTEXT, config: { selection: [...selection] } }))!) entries.push(entry);
  return entries;
}
const fetch = (session: SourceSession, sourceObjectId = `${CLOUD}:${PAGE.id}`, kind = "page") => extractor.fetchObject(session, CONTEXT, { sourceObjectId, kind });
const outcomeOf = async (promise: Promise<unknown>) => classifyConfluenceError(await promise.then(() => undefined, (error: unknown) => error));
const httpError = (url: string, status: number, headers: Record<string, string> = {}) => new HttpResponseError({ method: "GET", url }, reply("", status, headers));

describe("the Confluence declaration", () => {
  it("registers natively, is not configured without its own client, and the OFF switch refuses it", () => {
    const boot = (off: string[]) => {
      const registry = new SourceRegistry();
      const catalog = new SourceCatalog({ config: { fixtureSourceEnabled: false, vendoredSourcesEnabled: false, experimentalSourcesOff: off, converterSocketPath: "/nonexistent/converter.sock" } } as unknown as ConfigService, registry);
      catalog.onModuleInit();
      return { registry, catalog };
    };
    const { registry, catalog } = boot([]);
    expect(registry.require("confluence").extractor).toBe(confluenceSource.extractor);
    const hasOauthClient = vi.fn((key: string) => key !== "confluence");
    const row = catalog.describe({ hasOauthClient, publicOrigin: new URL("https://vault.example") }).find((entry) => entry.sourceType === "confluence");
    expect(row).toMatchObject({ displayName: "Confluence", unavailableReason: "not_configured", experimental: false });
    expect(hasOauthClient).toHaveBeenCalledWith("confluence");
    expect(() => boot(["confluence"])).toThrow(InvalidExperimentalOff);
  });
  it("asks Atlassian for its own app, the two v2 read scopes and its own lane — never Jira's", () => {
    expect(confluenceSource.authKind).toMatchObject({
      kind: "oauth2-refresh",
      oauthClient: { from: "config", key: "confluence" },
      scopes: ["offline_access", "read:space:confluence", "read:page:confluence", "read:confluence-content.summary", "read:me"],
      extraAuthorizeParameters: { audience: "api.atlassian.com", prompt: "consent" },
      apiHosts: ["api.atlassian.com"],
    });
    expect(confluenceSource.budget).toEqual({ "api.atlassian.com": { quota: "confluence", capacity: 20, refillPerMinute: 180, costPerCall: 1 } });
    expect(confluenceSource).toMatchObject({ experimental: false, enumeration: { kind: "census" }, prepare: "byObject", longReads: false, display: { accountNameInPaths: true } });
    expect(() => new SourceRegistry().register(defineConfluenceSource())).not.toThrow();
  });
  it("names the account by /me and refuses a grant /me will not name", async () => {
    await expect(confluenceSource.providerAccount!(fixture().session)).resolves.toEqual({ account: ACCOUNT, credentialOwner: null, accountName: "Amelia Hart" });
    const nameless = fixture((url) => (url.pathname === "/me" ? reply({ name: "x" }) : undefined));
    await expect(confluenceSource.providerAccount!(nameless.session)).rejects.toThrow(/no account_id/);
  });
});

describe("the census", () => {
  it("walks Confluence sites only, every space page by its cursor, and each space's current pages and blog posts", async () => {
    const { session, send, incomplete } = fixture();
    const entries = await census(session);
    expect(entries.map((entry) => [entry.kind, entry.sourceObjectId])).toEqual([
      ["page", `${CLOUD}:65537`], ["page", `${CLOUD}:65536`], ["blogpost", `${CLOUD}:70001`],
    ]);
    expect(entries.every((entry) => /^[0-9a-f]{32}$/.test(entry.version))).toBe(true);
    const urls = send.mock.calls.map(([request]) => new URL(request.url));
    expect(urls.some((url) => url.pathname.includes(JIRA_ONLY))).toBe(false);
    expect(urls.filter((url) => url.pathname.endsWith("/spaces")).map((url) => url.searchParams.get("cursor"))).toEqual([null, "c2"]);
    const lists = urls.filter((url) => /\/(spaces|pages|blogposts)$/.test(url.pathname));
    expect(lists.every((url) => url.searchParams.get("status") === "current" && url.searchParams.get("limit") === "250")).toBe(true);
    expect(send.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
    expect(incomplete).not.toHaveBeenCalled();
  });
  it("narrows to the pick, and fails a read whose picked site the grant lost", async () => {
    expect(await census(fixture().session, [`${CLOUD}/${HOME.id}`])).toEqual([]);
    expect((await census(fixture().session, [`${CLOUD}/${ENG.id}`])).length).toBe(3);
    expect((await census(fixture().session, [CLOUD])).length).toBe(3);
    await expect(census(fixture().session, [JIRA_ONLY])).rejects.toThrow(/no longer reachable/);
  });
  it("refuses an empty grant and a repeated cursor, so nothing is deleted on a guess", async () => {
    await expect(census(fixture((url) => (url.pathname.endsWith("accessible-resources") ? reply([RESOURCES[1]]) : undefined)).session)).rejects.toThrow(/no Confluence site/);
    const loop = fixture((url) => (url.pathname.endsWith("/spaces") ? reply({ results: [], _links: { next: "/wiki/api/v2/spaces?cursor=same" } }) : undefined));
    await expect(census(loop.session)).rejects.toThrow(/repeated its cursor/);
    const opaque = fixture((url) => (url.pathname.endsWith("/spaces") ? reply({ results: [], _links: { next: "/wiki/api/v2/spaces?limit=250" } }) : undefined));
    await expect(census(opaque.session)).rejects.toThrow(/cannot read/);
  });
  it("keeps a site whose scopes name Confluence in any form, and counts why a grant kept none", async () => {
    const classic = fixture((url) => (url.pathname.endsWith("accessible-resources") ? reply([{ ...RESOURCES[0], scopes: ["read:confluence-content.all"] }]) : undefined));
    expect((await census(classic.session)).length).toBe(3);
    const bare = fixture((url) => (url.pathname.endsWith("accessible-resources") ? reply([RESOURCES[1], { ...RESOURCES[0], scopes: [] }]) : undefined));
    await expect(census(bare.session)).rejects.toThrow(/\(2 listed, 0 without id, name or url, 1 with no scope\)/);
  });
  it("skips an unusable item and marks an empty answer incomplete", async () => {
    const odd = fixture((url) => (url.pathname.endsWith(`/spaces/${ENG.id}/pages`) ? reply({ results: [listed(PAGE), { id: "x", title: "no id" }, { id: "65540", title: "no version" }] }) : undefined));
    expect((await census(odd.session)).map((entry) => entry.sourceObjectId)).toEqual([`${CLOUD}:65537`, `${CLOUD}:70001`]);
    expect(odd.incomplete.mock.calls.join("\n")).toMatch(/no usable id, title or version/);
    const empty = fixture((url) => (url.pathname.endsWith("/spaces") ? reply({ results: [] }) : undefined));
    expect(await census(empty.session)).toEqual([]);
    expect(empty.incomplete.mock.calls.join("\n")).toMatch(/no space on a site/);
    expect(empty.incomplete.mock.calls.join("\n")).toMatch(/no page or blog post/);
    expect(empty.incomplete).toHaveBeenCalledTimes(2);
  });
  it("waits out a 429 in the middle of the walk and asks the same page again", async () => {
    let throttled = 0;
    const { session } = fixture((url) => {
      if (!url.pathname.endsWith(`/spaces/${ENG.id}/blogposts`) || throttled >= 2) return undefined;
      throttled += 1;
      return reply("", 429, { "retry-after": "0.001" });
    });
    expect((await census(session)).length).toBe(3);
    expect(throttled).toBe(2);
  });
  it("versions what the file shows: the version number, title, parent, space and site", () => {
    const site = { cloudId: CLOUD, name: "acme", url: "https://acme.atlassian.net" };
    const base = confluenceVersion({ version: 7, title: "Onboarding", parentId: "65536" }, ENG, site);
    expect(confluenceVersion({ version: 7, title: "Onboarding", parentId: "65536" }, ENG, site)).toBe(base);
    for (const changed of [
      confluenceVersion({ version: 8, title: "Onboarding", parentId: "65536" }, ENG, site),
      confluenceVersion({ version: 7, title: "Onboarding 2", parentId: "65536" }, ENG, site),
      confluenceVersion({ version: 7, title: "Onboarding", parentId: null }, ENG, site),
      confluenceVersion({ version: 7, title: "Onboarding", parentId: "65536" }, { ...ENG, name: "Eng" }, site),
      confluenceVersion({ version: 7, title: "Onboarding", parentId: "65536" }, ENG, { ...site, name: "acme2" }),
    ]) expect(changed).not.toBe(base);
  });
});

describe("one page or blog post", () => {
  it("renders the page with its ADF body as Markdown", async () => {
    expectGoldenFile("page", confluenceSource, await fetch(fixture().session));
  });
  it("places pages and blog posts flat per space, the id token in the leaf", async () => {
    const exporter = new Exporter();
    const page = exporter.export(await fetch(fixture().session), confluenceSource.normalizer);
    const blog = exporter.export(await fetch(fixture().session, `${CLOUD}:${BLOGPOST.id}`, "blogpost"), confluenceSource.normalizer);
    expect(page[0]!.object.path).toBe(`confluence/Confluence 1__${ACCOUNT.replace(":", "_")}/acme/ENG/pages/Onboarding__${CLOUD}_65537.md`);
    expect(blog[0]!.object.path).toBe(`confluence/Confluence 1__${ACCOUNT.replace(":", "_")}/acme/ENG/blog/Release notes 1.4__${CLOUD}_70001.md`);
  });
  it("asks for the space only when the census has not just named it", async () => {
    const cold = fixture();
    await fetch(cold.session);
    expect(cold.send.mock.calls.some(([request]) => request.url.endsWith(`/spaces/${ENG.id}`))).toBe(true);
    const warm = fixture();
    await census(warm.session);
    warm.send.mockClear();
    await fetch(warm.session);
    expect(warm.send.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([`/ex/confluence/${CLOUD}/wiki/api/v2/pages/65537`]);
  });
  it("calls a deleted or hidden page gone, and an unaddressable ref gone", async () => {
    expect(await outcomeOf(fetch(fixture((url) => (url.pathname.endsWith("/pages/65537") ? reply({}, 404) : undefined)).session))).toMatchObject({ kind: "itemGone" });
    expect(await outcomeOf(fetch(fixture().session, "not-an-id"))).toMatchObject({ kind: "itemGone" });
    expect(await outcomeOf(fetch(fixture().session, `${CLOUD}:65537`, "comment"))).toMatchObject({ kind: "itemGone" });
  });
  it("proves a 403 is the page's before skipping it, and fails the read when the site refuses", async () => {
    const pageOnly = fixture((url) => (url.pathname.endsWith("/pages/65537") ? reply({}, 403) : undefined));
    expect(await outcomeOf(fetch(pageOnly.session))).toMatchObject({ kind: "forbidden" });
    const siteWide = fixture((url) => (url.pathname.endsWith("/pages/65537") || url.pathname.endsWith("/spaces") ? reply({}, 403) : undefined));
    expect(await outcomeOf(fetch(siteWide.session))).toMatchObject({ kind: "fatal" });
    const stale = fixture((url) => (url.pathname.endsWith("/pages/65537") ? reply({}, 403) : url.pathname.endsWith("/spaces") ? reply({}, 401) : undefined));
    expect(await outcomeOf(fetch(stale.session))).toMatchObject({ kind: "credentialStale" });
  });
  it("never writes a page whose body, id or dates it cannot trust", async () => {
    const without = (patch: Record<string, unknown>) => fixture((url) => (url.pathname.endsWith("/pages/65537") ? reply({ ...PAGE, ...patch }) : undefined)).session;
    expect(await outcomeOf(fetch(without({ body: {} })))).toMatchObject({ kind: "retry" });
    expect(await outcomeOf(fetch(without({ body: { atlas_doc_format: { value: "{not json" } } })))).toMatchObject({ kind: "retry" });
    expect(await outcomeOf(fetch(without({ id: "65538" })))).toMatchObject({ kind: "retry" });
    expect(await outcomeOf(fetch(without({ createdAt: "+010000-01-01T00:00:00Z" })))).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
    expect(await outcomeOf(fetch(without({ createdAt: "not a date" })))).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
    expect(await outcomeOf(fetch(without({ createdAt: undefined })))).toMatchObject({ kind: "retry" });
    expect(await outcomeOf(fetch(without({ version: { number: 7 } })))).toMatchObject({ kind: "retry" });
  });
  it("refuses, unwrapped, a Connection with no folder and a site the grant no longer names", async () => {
    await expect(extractor.fetchObject(fixture().session, { ...CONTEXT, pathName: null }, { sourceObjectId: `${CLOUD}:65537`, kind: "page" })).rejects.toThrow(/no folder name/);
    const gone = await fetch(fixture().session, `${JIRA_ONLY}:65537`).catch((error: unknown) => error);
    expect(gone).not.toBeInstanceOf(ObjectReadFailure);
    expect(classifyConfluenceError(gone)).toMatchObject({ kind: "fatal" });
  });
});

describe("the classifier", () => {
  it("reads a status and the shape of a path, never a body", () => {
    expect(classifyConfluenceError(httpError(`${API}/pages/1`, 401))).toMatchObject({ kind: "credentialStale" });
    expect(classifyConfluenceError(httpError(`${API}/pages/1`, 404))).toMatchObject({ kind: "itemGone" });
    expect(classifyConfluenceError(httpError(`${API}/blogposts/1`, 404))).toMatchObject({ kind: "itemGone" });
    expect(classifyConfluenceError(httpError(`${API}/spaces/98305`, 404))).toMatchObject({ kind: "fatal" });
    expect(classifyConfluenceError(httpError(`${API}/spaces/98305/pages`, 404))).toMatchObject({ kind: "fatal" });
    expect(classifyConfluenceError(httpError(`${API}/pages/1`, 429, { "retry-after": "12" }))).toEqual({ kind: "throttled", reason: "Confluence is rate limiting this app (429)", retryAfterMs: 12_000 });
    expect(classifyConfluenceError(httpError(`${API}/pages/1`, 503))).toMatchObject({ kind: "retry" });
    expect(classifyConfluenceError(httpError(`${API}/pages/1`, 400))).toMatchObject({ kind: "fatal", reason: "Confluence answered 400" });
    expect(classifyConfluenceError(new ResponseTooLarge(1))).toMatchObject({ kind: "unretrievable", code: "too_large" });
  });
});

describe("the picker", () => {
  it("offers Confluence sites, then a site's spaces by Confluence's own cursor", async () => {
    const browse = confluenceSource.selection!.browse;
    const { session } = fixture();
    expect(await browse(session, null, undefined)).toEqual({ nodes: [{ id: CLOUD, name: "acme", kind: "folder", hasChildren: true }], nextPageToken: undefined });
    expect(await browse(session, CLOUD, undefined)).toEqual({ nodes: [{ id: `${CLOUD}/${ENG.id}`, name: "ENG — Engineering", kind: "file", hasChildren: false }], nextPageToken: "c2" });
    expect(await browse(session, CLOUD, "c2")).toEqual({ nodes: [{ id: `${CLOUD}/${HOME.id}`, name: "~5f1a — Amelia Hart", kind: "file", hasChildren: false }], nextPageToken: undefined });
  });
});

describe("Confluence's own ADF nodes", () => {
  it("keeps layout columns, action items and an expand's title apart", () => {
    expect(adfToMarkdown(ADF)).toBe([
      "## Первый день",
      "Read the [**handbook**](https://acme.example/handbook) first.",
      "Left column",
      "Right column",
      "- [x] Get a laptop\n- [ ] Meet the team",
      "**Access**\n\nAsk IT.",
    ].join("\n\n"));
  });
});
