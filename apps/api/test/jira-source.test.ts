import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { ObjectReadFailure, SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import type { CensusEntry, ExtractorContext, SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import type { JiraConfig } from "../src/modules/ingestion/sources/jira/config.js";
import { JiraReadRefused } from "../src/modules/ingestion/sources/jira/errors.js";
import {
  MAX_IDLE_LISTING_PAGES,
  MAX_OVERFLOW_PAGES,
  RECHECK_ALL_MAX,
  RECHECK_SAMPLE,
  jiraExtractor,
} from "../src/modules/ingestion/sources/jira/extractor.js";
import { ISSUE_MEMO_MAX, issueMemoSize } from "../src/modules/ingestion/sources/jira/issue-memo.js";
import { defineJiraSource } from "../src/modules/ingestion/sources/jira/jira.js";
import { jiraIssueVersion, jiraProjectVersion } from "../src/modules/ingestion/sources/jira/version.js";
import { renderJiraIssueJson, renderJiraIssueMarkdown } from "../src/modules/ingestion/sources/jira/normalizer.js";
import type { JiraIssueRaw } from "../src/modules/ingestion/sources/jira/raw.js";
import { FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";
import { type FakeAtlassian, type FakeAtlassianRequest, atlassianThrottle, startFakeAtlassian } from "./support/fake-atlassian.js";
import { readStoring } from "./support/stored-read.js";

/**
 * **The Jira Source — the Extractor alone, and through the real `SourceRuntime` — against the fake
 * Atlassian**. The census and the one-object fetch
 * are driven directly (their guards are the Extractor's), and the runtime is real where the question is
 * what it does with a thrown object (isolation, the four-worker window).
 *
 * ⚠ No database, so the stored ids of the re-check come from a stub `storedFilePage` (the runtime
 * without a database has none); the real rows are `integration/jira-read.test.ts`'s. File bytes are
 * compared only through `renderJira*` — never a literal.
 */

const atlassian = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback: loopback } = await import("./support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: loopback(actual.FetchHttpTransport, "api.atlassian.com", atlassian) };
});

const ACME = { cloudId: "11111111-aaaa-4aaa-8aaa-111111111111", name: "acme", url: "https://acme.atlassian.net" };
const GLOBEX = { cloudId: "22222222-bbbb-4bbb-8bbb-222222222222", name: "globex", url: "https://globex.atlassian.net" };
const ACCOUNT = "5b10ac8d82e05b22cc7d4ef5";
const CONNECTION_NAME = "Jira 1";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000a101";
const VAULT_ID = "018f5b3c-0000-7000-8000-00000000a102";
const scope = { vaultId: VAULT_ID } as never;

let fake: FakeAtlassian;

beforeAll(async () => {
  fake = await startFakeAtlassian({ clientId: "c", clientSecret: "s", accountId: ACCOUNT });
  atlassian.host = fake.host;
});

afterAll(async () => {
  atlassian.host = "";
  await fake.close();
});

beforeEach(() => {
  fake.reset();
  fake.addSite(ACME);
  fake.addProject({ cloudId: ACME.cloudId, id: "10000", key: "WEB", name: "Website", description: "The public site.", lead: "Ada Invented" });
  fake.addProject({ cloudId: ACME.cloudId, id: "10010", key: "DOC", name: "Docs" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Harness ──────────────────────────────────────────────────────────────────────────────────────

const issue = (id: string, over: Partial<Parameters<FakeAtlassian["addIssue"]>[0]> = {}): Parameters<FakeAtlassian["addIssue"]>[0] => ({
  cloudId: ACME.cloudId,
  projectId: "10000",
  id,
  key: `WEB-${id.slice(-3)}`,
  summary: `Issue ${id}`,
  status: "To Do",
  updated: "2026-10-13T11:00:00.000+0000",
  ...over,
});

const objectId = (id: string, cloudId = ACME.cloudId): string => `${cloudId}:${id}`;

type Stored = { readonly id: string; readonly version?: string | null; readonly cloudId?: string };

/** `storedFilePage` over a list of rows, answering as the repository does: prefix, kinds, limit, a cursor. */
function storedPageOver(rows: readonly Stored[], calls: unknown[] = []): NonNullable<ExtractorContext<JiraConfig>["storedFilePage"]> {
  return async (query) => {
    calls.push(query);
    const files = rows
      .flatMap((row) => ["issue", "issue_data"].map((kind) => ({ sourceObjectId: objectId(row.id, row.cloudId), kind, sourceVersion: row.version ?? null })))
      .filter((file) => query.prefix === undefined || file.sourceObjectId.startsWith(query.prefix))
      .filter((file) => query.kinds === undefined || query.kinds.includes(file.kind))
      .sort((a, b) => (a.sourceObjectId + a.kind < b.sourceObjectId + b.kind ? -1 : 1));
    const from = query.after === undefined ? 0 : Number(query.after);
    const page = files.slice(from, from + query.limit);
    return {
      files: page.map((file) => ({ ...file, path: "p", contentHash: "h", sizeBytes: 1, unretrievableCode: null })),
      next: from + page.length < files.length ? String(from + page.length) : undefined,
    };
  };
}

function directly(over: { selection?: readonly string[]; stored?: readonly Stored[]; pathName?: string | null; account?: string | undefined; signal?: AbortSignal } = {}) {
  const extractor = jiraExtractor();
  const plugin = defineJiraSource();
  const storedCalls: unknown[] = [];
  const session = new RuntimeSourceSession({
    sourceType: "jira",
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: over.signal ?? new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: ["api.atlassian.com"], authorize: tokenAuthorizer(plugin.authKind, fake.doorkeeper.grant().accessToken) }),
  });
  const context: ExtractorContext<JiraConfig> = {
    config: { selection: [...(over.selection ?? [])] },
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: over.pathName === undefined ? CONNECTION_NAME : over.pathName,
    mode: "full",
    providerAccountId: "account" in over ? over.account : ACCOUNT,
    storedFilePage: storedPageOver(over.stored ?? [], storedCalls),
  };
  const census = async (): Promise<CensusEntry[]> => {
    const entries: CensusEntry[] = [];
    for await (const entry of (await extractor.census(session, context)) ?? []) entries.push(entry);
    return entries;
  };
  const fetchObject = (sourceObjectId: string, kind: string) => extractor.fetchObject(session, context, { sourceObjectId, kind });
  return { extractor, session, context, census, fetchObject, storedCalls, plugin };
}

const searches = (): FakeAtlassianRequest[] => fake.requests.filter((r) => r.pathname.endsWith("/search/jql"));
const issueGets = (id: string): FakeAtlassianRequest[] =>
  fake.requests.filter((r) => r.pathname.endsWith(`/issue/${id}`) && r.query.fields === "*all");
const ids = (entries: readonly CensusEntry[], kind: string): string[] => entries.filter((e) => e.kind === kind).map((e) => e.sourceObjectId);
const classify = (error: unknown) => defineJiraSource().errorClassifier(error);

// ── The census ───────────────────────────────────────────────────────────────────────────────────

describe("the census [spec §3]", () => {
  it("one search/jql per site: project in (all picked ids), pages by nextPageToken, issue and issue_data per issue with one version", async () => {
    fake.jqlPageSize = 2;
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10002", { projectId: "10010", key: "DOC-2", updated: "2026-10-14T08:00:00.000+0000" }));
    fake.addIssue(issue("10003"));
    fake.addIssue(issue("10004", { projectId: "10010", key: "DOC-4" }));
    fake.addIssue(issue("10005"));

    const entries = await directly().census();

    expect(searches().map((r) => r.query.jql)).toEqual(Array(3).fill("project in (10000,10010) ORDER BY id"));
    expect(searches().map((r) => r.query.nextPageToken)).toEqual([undefined, "after-10002", "after-10004"]);
    expect(ids(entries, "issue")).toEqual(["10001", "10002", "10003", "10004", "10005"].map((id) => objectId(id)));
    expect(ids(entries, "issue_data")).toEqual(ids(entries, "issue"));
    const byKind = (kind: string) => entries.find((e) => e.kind === kind && e.sourceObjectId === objectId("10002"));
    expect(byKind("issue")?.version).toBe(jiraIssueVersion("2026-10-14T08:00:00.000+0000", "DOC-2", "acme"));
    expect(byKind("issue_data")?.version).toBe(byKind("issue")?.version);
  });

  it("names each project once, with a digest of what its file shows", async () => {
    const entries = await directly().census();

    expect(entries.filter((e) => e.kind === "project")).toEqual([
      { sourceObjectId: objectId("10000"), kind: "project", version: jiraProjectVersion({ name: "Website", key: "WEB", description: "The public site.", leadAccountId: "acc-ada-invented", siteName: "acme" }) },
      { sourceObjectId: objectId("10010"), kind: "project", version: jiraProjectVersion({ name: "Docs", key: "DOC", description: null, leadAccountId: null, siteName: "acme" }) },
    ]);
  });

  it("a project and an issue of one site may share a numeric id — both are named", async () => {
    fake.addIssue(issue("10000"));

    const entries = await directly().census();

    expect(entries.filter((e) => e.sourceObjectId === objectId("10000")).map((e) => e.kind).sort()).toEqual(["issue", "issue_data", "project"]);
  });

  it("more than 100 projects are split into listings and every issue is still yielded once", async () => {
    for (let n = 0; n < 101; n += 1) fake.addProject({ cloudId: ACME.cloudId, id: String(20000 + n), key: `P${n}`, name: `Project ${n}` });
    fake.addIssue(issue("10001", { projectId: "20000" }));
    fake.addIssue(issue("10002", { projectId: "20100" }));

    const entries = await directly().census();

    const listings = searches().filter((r) => r.query.nextPageToken === undefined);
    expect(listings).toHaveLength(2);
    expect(listings.map((r) => (r.query.jql?.match(/,/g)?.length ?? 0) + 1)).toEqual([100, 3]);
    expect(ids(entries, "issue")).toEqual([objectId("10001"), objectId("10002")]);
  });

  it("with an empty pick reads every site; a pick narrows to its sites and projects", async () => {
    fake.addSite(GLOBEX);
    fake.addProject({ cloudId: GLOBEX.cloudId, id: "10000", key: "OPS", name: "Operations" });
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10002", { cloudId: GLOBEX.cloudId, key: "OPS-2" }));
    fake.addIssue(issue("10003", { projectId: "10010", key: "DOC-3" }));

    expect(ids(await directly().census(), "issue")).toEqual([objectId("10001"), objectId("10003"), objectId("10002", GLOBEX.cloudId)]);
    expect(ids(await directly({ selection: [`${ACME.cloudId}/10010`] }).census(), "issue")).toEqual([objectId("10003")]);
    expect(ids(await directly({ selection: [GLOBEX.cloudId] }).census(), "issue")).toEqual([objectId("10002", GLOBEX.cloudId)]);
  });
});

describe("⚠ a page must end, or name a fresh token [spec §3]", () => {
  const twoPages = (): void => {
    fake.jqlPageSize = 1;
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10002"));
  };
  const second = (r: FakeAtlassianRequest) => r.pathname.endsWith("/search/jql") && r.query.nextPageToken === "after-10001";

  it.each<[string, () => void]>([
    ["a page with issues and neither isLast nor a token", () => {
      fake.losePaging = true;
    }],
    ["an empty page with neither, after pages of issues", () => {
      fake.answer(second, { status: 200, body: { issues: [] } });
    }],
    ["a repeated token", () => {
      fake.answer(second, { status: 200, body: { issues: [{ id: "10002", key: "WEB-002", fields: { updated: "2026-10-13T11:00:00.000+0000" } }], nextPageToken: "after-10001", isLast: false } });
    }],
  ])("%s throws", async (_what, breakPaging) => {
    twoPages();
    breakPaging();

    await expect(directly().census()).rejects.toThrow(JiraReadRefused);
  });

  /** Pages with no issue on them, each naming a token no earlier page used — a provider that cannot end. */
  const emptyPagesWithFreshTokens = (count: number): void => {
    for (let n = 0; n < count; n += 1) {
      fake.answer((r) => r.pathname.endsWith("/search/jql") && r.query.nextPageToken === (n === 0 ? undefined : `after-0~${n - 1}`), {
        status: 200,
        body: { issues: [], nextPageToken: `after-0~${n}`, isLast: false },
      });
    }
  };

  it("⚠ empty pages with fresh tokens for ever end in a throw at the ceiling, not in a spin", async () => {
    fake.addIssue(issue("10001"));
    emptyPagesWithFreshTokens(MAX_IDLE_LISTING_PAGES + 5);

    const error = await directly().census().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(JiraReadRefused);
    expect(classify(error)).toMatchObject({ kind: "fatal" });
    expect(searches()).toHaveLength(MAX_IDLE_LISTING_PAGES);
  });

  it("one empty page fewer than the ceiling, and the listing still lands", async () => {
    fake.addIssue(issue("10001"));
    emptyPagesWithFreshTokens(MAX_IDLE_LISTING_PAGES - 1);

    const entries = await directly().census();

    expect(ids(entries, "issue")).toEqual([objectId("10001")]);
  });

  it("a page that does not parse is a retry, not a census", async () => {
    fake.answer((r) => r.pathname.endsWith("/search/jql"), { status: 200, body: { issues: "nope" } });

    const error = await directly().census().catch((cause: unknown) => cause);

    expect(classify(error)).toMatchObject({ kind: "retry" });
  });
});

describe("⚠ moves and a lagging index [spec §3 step 3]", () => {
  it("an issue moved from B into A at a page boundary of the one listing is yielded once", async () => {
    fake.jqlPageSize = 1;
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10002", { projectId: "10010", key: "DOC-2" }));
    fake.addIssue(issue("10003"));
    // Between page one and page two the issue crosses into a project the listing already covers.
    fake.before((r) => r.pathname.endsWith("/search/jql") && r.query.nextPageToken === "after-10001", () => fake.moveIssue(ACME.cloudId, "10002", "10000", "WEB-2"));

    const entries = await directly().census();

    expect(ids(entries, "issue")).toEqual([objectId("10001"), objectId("10002"), objectId("10003")]);
    expect(entries.filter((e) => e.sourceObjectId === objectId("10002") && e.kind === "issue")).toHaveLength(1);
  });

  it.each([
    ["no source_version, as the vendored Source left it", null],
    ["a source_version", "2026-10-01T00:00:00.000+0000|WEB-005|acme"],
  ])("a stored issue the listing lags on is asked by id and, alive in a picked project, is yielded — rows with %s", async (_label, version) => {
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10005", { key: "WEB-5", updated: "2026-10-20T09:00:00.000+0000" }));
    fake.lagIndex(ACME.cloudId, "10005");

    const entries = await directly({ stored: [{ id: "10001", version }, { id: "10005", version }] }).census();

    expect(ids(entries, "issue")).toEqual([objectId("10001"), objectId("10005")]);
    expect(entries.find((e) => e.sourceObjectId === objectId("10005") && e.kind === "issue_data")?.version).toBe(
      jiraIssueVersion("2026-10-20T09:00:00.000+0000", "WEB-5", "acme"),
    );
    expect(fake.requests.filter((r) => r.query.fields === "updated,project").map((r) => r.pathname.split("/").pop())).toEqual(["10005"]);
  });

  it("a stored issue that is 404, or alive in an unpicked project, is not yielded", async () => {
    fake.addProject({ cloudId: ACME.cloudId, id: "10099", key: "OUT", name: "Out" });
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10007", { projectId: "10099", key: "OUT-7" }));

    const entries = await directly({ selection: [`${ACME.cloudId}/10000`], stored: [{ id: "10001" }, { id: "10006" }, { id: "10007" }] }).census();

    expect(ids(entries, "issue")).toEqual([objectId("10001")]);
  });

  it("ids of a site that is not in the pass are not asked about", async () => {
    fake.addSite(GLOBEX);
    fake.addIssue(issue("10001"));
    const direct = directly({ selection: [ACME.cloudId], stored: [{ id: "10001" }, { id: "10002", cloudId: GLOBEX.cloudId }] });

    await direct.census();

    expect((direct.storedCalls as { prefix: string }[]).map((query) => query.prefix)).toEqual([`${ACME.cloudId}:`]);
    expect(fake.requests.some((r) => r.pathname.includes(GLOBEX.cloudId) && r.pathname.includes("/issue/"))).toBe(false);
  });

  it("the stored ids come from storedFilePage with the site prefix and both kinds, a page at a time — not from storedVersions", async () => {
    const direct = directly({ stored: Array.from({ length: 1_030 }, (_, n) => ({ id: String(30_000 + n) })).slice(0, 600) });
    // 600 ids × 2 kinds = 1 200 rows: two pages of 1 024. All are absent from the listing, and all 404.
    await direct.census().catch(() => undefined);

    const calls = direct.storedCalls as { prefix: string; kinds: string[]; limit: number; after?: string }[];
    expect(calls[0]).toMatchObject({ prefix: `${ACME.cloudId}:`, kinds: ["issue", "issue_data"], limit: 1_024 });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.after).toBeDefined();
    expect(direct.context).not.toHaveProperty("storedVersions");
  });

  it("⚠ more than 100 absent: a sample of 30, spread over the sorted ids, all gone → none yielded and the pass stays complete", async () => {
    fake.addIssue(issue("10001"));
    const absent = Array.from({ length: RECHECK_ALL_MAX + 20 }, (_, n) => ({ id: String(10_101 + n) }));
    const direct = directly({ stored: [{ id: "10001" }, ...absent] });

    const entries = await direct.census();

    expect(ids(entries, "issue")).toEqual([objectId("10001")]);
    const asked = fake.requests.filter((r) => r.query.fields === "updated,project").map((r) => r.pathname.split("/").pop());
    expect(asked).toHaveLength(RECHECK_SAMPLE);
    expect(asked[0]).toBe("10101");
    expect(new Set(asked).size).toBe(RECHECK_SAMPLE);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("⚠ more than 100 absent, one alive in the sample: it is yielded and the census marks itself incomplete", async () => {
    const absent = Array.from({ length: RECHECK_ALL_MAX + 20 }, (_, n) => ({ id: String(10_101 + n) }));
    const sampled = absent[8]?.id as string; // 120 ids, step 4: index 8 is in the sample
    fake.addIssue(issue(sampled, { key: "WEB-8" }));
    fake.lagIndex(ACME.cloudId, sampled);
    const direct = directly({ stored: absent });

    const entries = await direct.census();

    expect(ids(entries, "issue")).toEqual([objectId(sampled)]);
    expect(direct.session.incompleteReasons).toHaveLength(1);
  });

  it("⚠ a site that lists no project while its issues are stored deletes nothing: the pass is incomplete and nothing is asked by id", async () => {
    fake.addIssue(issue("10001"));
    fake.answer((r) => r.pathname.endsWith("/project/search"), { status: 200, body: { values: [], isLast: true }, times: 99 });
    const direct = directly({ stored: [{ id: "10001" }, { id: "10002" }] });

    const entries = await direct.census();

    expect(direct.session.incompleteReasons).toHaveLength(1);
    expect(entries).toEqual([]);
    expect(fake.requests.filter((r) => r.query.fields === "updated,project")).toEqual([]);
  });

  it("a site that lists no project and stores no issue is left as it is", async () => {
    fake.answer((r) => r.pathname.endsWith("/project/search"), { status: 200, body: { values: [], isLast: true }, times: 99 });
    const direct = directly();

    expect(await direct.census()).toEqual([]);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("a picked project gone from a site that has others is not that guard's: its stored issues are asked and leave", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const direct = directly({ selection: [`${ACME.cloudId}/10099`], stored: [{ id: "10001" }] });

    expect(ids(await direct.census(), "issue")).toEqual([]);
    expect(direct.session.incompleteReasons).toEqual([]);
    expect(fake.requests.filter((r) => r.query.fields === "updated,project")).toHaveLength(1);
  });

  it("a failing re-check throws and the census is absent", async () => {
    fake.answer((r) => r.query.fields === "updated,project", { status: 503, body: {} });

    const error = await directly({ stored: [{ id: "10005" }] }).census().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(HttpResponseError);
    expect(classify(error)).toMatchObject({ kind: "retry" });
  });

  it("without storedFilePage the census throws — it cannot prove what is absent", async () => {
    const direct = directly();

    const { storedFilePage: _removed, ...context } = direct.context;
    await expect(direct.extractor.census(direct.session, context)).rejects.toThrow(JiraReadRefused);
  });
});

describe("⚠ the grant and the pick [spec §3]", () => {
  it("an empty accessible-resources throws — a grant that lost every site is a reconnect", async () => {
    fake.answer((r) => r.pathname === "/oauth/token/accessible-resources", { status: 200, body: [] });
    fake.addIssue(issue("10001"));

    await expect(directly({ stored: [{ id: "10001" }] }).census()).rejects.toThrow(JiraReadRefused);
  });

  it("a picked site missing from accessible-resources throws with a reason the person can act on", async () => {
    const error = await directly({ selection: [GLOBEX.cloudId] }).census().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(JiraReadRefused);
    expect((error as Error).message).toMatch(/reconnect Jira or change what you picked/);
    expect(classify(error)).toMatchObject({ kind: "fatal" });
  });

  it("a picked project gone from project/search is skipped and logged, and its issues leave through the re-check", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    fake.addIssue(issue("10001"));

    const entries = await directly({ selection: [`${ACME.cloudId}/10000`, `${ACME.cloudId}/10099`] }).census();

    expect(entries.filter((e) => e.kind === "project").map((e) => e.sourceObjectId)).toEqual([objectId("10000")]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("10099"));
  });

  it("a picked project id with a newline in it cannot forge a log line", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);

    await directly({ selection: [`${ACME.cloudId}/10000`, `${ACME.cloudId}/10099\nERROR forged line`] }).census();

    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n]/);
  });

  it("an issue with an unparseable updated is left out and the census marks itself incomplete", async () => {
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10002", { updated: "yesterday" }));
    const direct = directly();

    const entries = await direct.census();

    expect(ids(entries, "issue")).toEqual([objectId("10001")]);
    expect(direct.session.incompleteReasons).toHaveLength(1);
  });
});

describe("⚠ a 429 inside the census is waited out in place (trap 11)", () => {
  const page = (n: number) => (r: FakeAtlassianRequest) => r.pathname.endsWith("/search/jql") && r.query.nextPageToken === (n === 1 ? undefined : `after-${10_000 + n - 1}`);

  it("on page 5 of 8 waits Retry-After, asks the same page again and completes", async () => {
    fake.jqlPageSize = 1;
    for (let n = 1; n <= 8; n += 1) fake.addIssue(issue(String(10_000 + n)));
    fake.answer(page(5), atlassianThrottle(0.05));

    const entries = await directly().census();

    expect(ids(entries, "issue")).toHaveLength(8);
    expect(searches()).toHaveLength(9);
    expect(searches().filter((r) => r.query.nextPageToken === "after-10004").map((r) => r.status)).toEqual([429, 200]);
  });

  it("past five waits throws throttled", async () => {
    fake.addIssue(issue("10001"));
    fake.answer((r) => r.pathname.endsWith("/search/jql"), { ...atlassianThrottle(0.01), times: 99 });

    const error = await directly().census().catch((cause: unknown) => cause);

    expect(searches()).toHaveLength(6);
    expect(classify(error)).toMatchObject({ kind: "throttled", retryAfterMs: 10 });
  });

  it("the re-check by id waits the same way", async () => {
    fake.addIssue(issue("10005"));
    fake.lagIndex(ACME.cloudId, "10005");
    fake.answer((r) => r.query.fields === "updated,project", atlassianThrottle(0.01));

    const entries = await directly({ stored: [{ id: "10005" }] }).census();

    expect(ids(entries, "issue")).toEqual([objectId("10005")]);
  });

  it("a cancelled read stops the wait", async () => {
    const controller = new AbortController();
    fake.addIssue(issue("10001"));
    fake.answer((r) => r.pathname.endsWith("/search/jql"), { ...atlassianThrottle(30), times: 99 });
    const started = directly({ signal: controller.signal }).census();
    setTimeout(() => controller.abort(), 50);

    await expect(started).rejects.toBeInstanceOf(SourceReadAborted);
  });
});

// ── One object ───────────────────────────────────────────────────────────────────────────────────

describe("fetchObject [spec §4]", () => {
  it("answers an Entity of the ref's kind: stableId, title, the account and the folder name", async () => {
    fake.addIssue(issue("10234", { key: "WEB-128", summary: "Fix login", status: "In Progress", assignee: "Ada Invented" }));
    const direct = directly();

    const entity = await direct.fetchObject(objectId("10234"), "issue_data");

    expect(entity).toMatchObject({
      stableId: objectId("10234"),
      sourceType: "jira",
      kind: "issue_data",
      title: "WEB-128 Fix login",
      sourceUrl: "https://acme.atlassian.net/browse/WEB-128",
      raw: { kind: "issue_data", account: ACCOUNT, connectionName: CONNECTION_NAME, site: ACME },
    });
    const raw = entity.raw as JiraIssueRaw;
    expect(raw.issue).toMatchObject({ id: "10234", key: "WEB-128", status: { category: "indeterminate" }, assignee: { accountId: "acc-ada-invented" } });
    // Bytes only through the renderers: they are a function of `raw` alone.
    expect(renderJiraIssueJson(raw)).toContain("WEB-128");
    expect(renderJiraIssueMarkdown({ ...raw, kind: "issue" })).toContain("WEB-128");
  });

  it("answers a project Entity from project/{id}", async () => {
    const entity = await directly().fetchObject(objectId("10000"), "project");

    expect(entity).toMatchObject({
      kind: "project",
      title: "WEB Website",
      raw: { kind: "project", project: { id: "10000", key: "WEB", name: "Website", description: "The public site.", lead: { accountId: "acc-ada-invented" } } },
    });
  });

  it("⚠ an answer with no comment block fails that object as retry; comments [] with total 0 lands", async () => {
    fake.addIssue(issue("10234"));
    fake.addIssue(issue("10235"));
    fake.omitBlock(ACME.cloudId, "10234", "comment");
    const direct = directly();

    const error = await direct.fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classify(error)).toMatchObject({ kind: "retry" });
    expect(((await direct.fetchObject(objectId("10235"), "issue")).raw as JiraIssueRaw).issue.comments).toEqual([]);
  });

  it("failFast=true turns a field that fails to load into a retry, not a 200 without it", async () => {
    fake.addIssue(issue("10234"));
    fake.failToLoad(ACME.cloudId, "10234", "comment");

    const error = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);

    expect(classify(error)).toMatchObject({ kind: "retry" });
  });

  it("⚠ a bad created date is unretrievable (refused_by_source), through ObjectReadFailure", async () => {
    fake.addIssue(issue("10234", { raw: { created: "31/02/2026" } }));

    const error = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classify(error)).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
  });

  it("⚠ overflow comments: embedded 2, whole 5 → read from startAt=0, every id once", async () => {
    fake.embedded.comments = 2;
    fake.commentPageSize = 2;
    fake.addIssue(issue("10234", { comments: Array.from({ length: 5 }, (_, n) => ({ author: "Ada Invented", created: "2026-10-13T10:02:00.000+0000", text: `c${n}` })) }));

    const raw = (await directly().fetchObject(objectId("10234"), "issue")).raw as JiraIssueRaw;

    expect(raw.issue.comments.map((c) => c.id).sort()).toEqual(["1", "2", "3", "4", "5"]);
    const pages = fake.requests.filter((r) => r.pathname.endsWith("/comment"));
    expect(pages.map((r) => r.query.startAt)).toEqual(["0", "2", "4"]);
  });

  it("⚠ overflow worklogs are read whole too", async () => {
    fake.embedded.worklogs = 1;
    fake.worklogPageSize = 2;
    fake.addIssue(issue("10234", { worklogs: Array.from({ length: 3 }, () => ({ author: "Ada Invented", started: "2026-10-13T09:00:00.000+0000", seconds: 60 })) }));

    const raw = (await directly().fetchObject(objectId("10234"), "issue")).raw as JiraIssueRaw;

    expect(raw.issue.worklogs.map((w) => w.id).sort()).toEqual(["1", "2", "3"]);
    expect(fake.requests.filter((r) => r.pathname.endsWith("/worklog")).map((r) => r.query.startAt)).toEqual(["0", "2"]);
  });

  it("⚠ overflow histories: embedded newest-first 100, /changelog oldest-first 250 → the exact set of 250 ids, the first overflow request has startAt=0", async () => {
    const history = Array.from({ length: 250 }, (_, n) => ({
      id: String(n + 1),
      author: "Ada Invented",
      created: `2026-10-${String(1 + (n % 28)).padStart(2, "0")}T09:00:00.000+0000`,
      items: [{ field: "labels", toText: `l${n}` }],
    }));
    fake.addIssue(issue("10234", { history }));

    const raw = (await directly().fetchObject(objectId("10234"), "issue")).raw as JiraIssueRaw;

    expect(raw.issue.history).toHaveLength(250);
    expect(new Set(raw.issue.history.map((h) => h.id))).toEqual(new Set(history.map((h) => h.id)));
    const pages = fake.requests.filter((r) => r.pathname.endsWith("/changelog"));
    expect(pages.map((r) => r.query.startAt)).toEqual(["0", "100", "200"]);
  });

  it("an issue past MAX_OVERFLOW_PAGES on any list is unretrievable, after exactly that many pages", async () => {
    fake.embedded.comments = 1;
    fake.commentPageSize = 1;
    const comments = Array.from({ length: MAX_OVERFLOW_PAGES + 5 }, (_, n) => ({ author: "Ada Invented", created: "2026-10-13T10:02:00.000+0000", text: `c${n}` }));
    fake.addIssue(issue("10234", { comments }));

    const error = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);

    expect(classify(error)).toMatchObject({ kind: "unretrievable", code: "too_large" });
    expect(fake.requests.filter((r) => r.pathname.endsWith("/comment"))).toHaveLength(MAX_OVERFLOW_PAGES);
  });

  it("⚠ a failed overflow page fails that object only — and the other issue still reads", async () => {
    fake.embedded.comments = 1;
    fake.commentPageSize = 1;
    const comments = [1, 2, 3].map((n) => ({ author: "Ada Invented", created: "2026-10-13T10:02:00.000+0000", text: `c${n}` }));
    fake.addIssue(issue("10234", { comments }));
    fake.addIssue(issue("10235"));
    fake.answer((r) => r.pathname.endsWith("/issue/10234/comment") && r.query.startAt === "1", { status: 503, body: {} });
    const direct = directly();

    const error = await direct.fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);

    expect(classify(error)).toMatchObject({ kind: "retry" });
    await expect(direct.fetchObject(objectId("10235"), "issue")).resolves.toMatchObject({ kind: "issue" });
  });

  it("404 is itemGone", async () => {
    const error = await directly().fetchObject(objectId("99999"), "issue").catch((cause: unknown) => cause);

    expect(classify(error)).toMatchObject({ kind: "itemGone" });
  });

  it("an id that is not <cloudId>:<digits>, or a kind that is not Jira's, is itemGone without a call", async () => {
    const direct = directly();

    for (const [id, kind] of [["nonsense", "issue"], [objectId("10234"), "transcript"]] as const) {
      const error = await direct.fetchObject(id, kind).catch((cause: unknown) => cause);
      expect(classify(error), id).toMatchObject({ kind: "itemGone" });
    }
    expect(fake.requests.filter((r) => r.pathname.includes("/issue/"))).toEqual([]);
  });

  it("403 with /myself answering is forbidden for that object; with /myself 401 it is credentialStale; with /myself 403 it is fatal", async () => {
    fake.addIssue(issue("10234"));
    const refuse = { status: 403, body: { errorMessages: ["SECRET"] } };
    fake.answer((r) => r.pathname.endsWith("/issue/10234"), refuse);
    const first = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);
    expect(classify(first)).toMatchObject({ kind: "forbidden" });
    expect(fake.requests.at(-1)?.pathname).toBe(`/ex/jira/${ACME.cloudId}/rest/api/3/myself`);

    fake.answer((r) => r.pathname.endsWith("/issue/10234"), refuse);
    fake.answer((r) => r.pathname.endsWith("/myself"), { status: 401 });
    const second = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);
    expect(classify(second)).toMatchObject({ kind: "credentialStale" });

    fake.answer((r) => r.pathname.endsWith("/issue/10234"), refuse);
    fake.answer((r) => r.pathname.endsWith("/myself"), { status: 403 });
    const third = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);
    expect(classify(third)).toMatchObject({ kind: "fatal" });
  });

  it.each([
    [403, "fatal"],
    [503, "retry"],
  ] as const)("⚠ the grant's site list answering %s is the read's, not one object's: unwrapped, %s, no issue asked", async (status, kind) => {
    fake.addIssue(issue("10234"));
    fake.answer((r) => r.pathname === "/oauth/token/accessible-resources", { status, body: { message: "SECRET" } });

    const error = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);

    expect(error).not.toBeInstanceOf(ObjectReadFailure);
    expect(classify(error)).toMatchObject({ kind });
    expect(JSON.stringify(classify(error))).not.toContain("SECRET");
    expect(fake.requests.filter((r) => r.pathname.includes("/issue/"))).toEqual([]);
  });

  it("no pathName or providerAccountId refuses the read, unwrapped, before any call", async () => {
    for (const over of [{ pathName: null }, { pathName: "" }, { account: undefined }] as const) {
      const error = await directly(over).fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(JiraReadRefused);
      expect(classify(error)).toMatchObject({ kind: "fatal" });
    }
    expect(fake.requests).toEqual([]);
  });

  it("a 429 on a fetch is throttled, not waited", async () => {
    fake.addIssue(issue("10234"));
    fake.answer((r) => r.pathname.endsWith("/issue/10234"), atlassianThrottle(7, "jira-burst-based"));

    const error = await directly().fetchObject(objectId("10234"), "issue").catch((cause: unknown) => cause);

    expect(classify(error)).toMatchObject({ kind: "throttled", retryAfterMs: 7_000 });
    expect(issueGets("10234")).toHaveLength(1);
  });
});

// ── Both kinds, one fetch  ──────────────────────────────────────────────────────────────

describe("⚠ two kinds of one issue cost one GET issue", () => {
  it("the second kind, asked after the first has finished, costs no second GET issue", async () => {
    fake.addIssue(issue("10234"));
    const direct = directly();

    const first = await direct.fetchObject(objectId("10234"), "issue");
    const second = await direct.fetchObject(objectId("10234"), "issue_data");

    expect(issueGets("10234")).toHaveLength(1);
    expect(first.kind).toBe("issue");
    expect(second.kind).toBe("issue_data");
    expect((second.raw as JiraIssueRaw).issue).toBe((first.raw as JiraIssueRaw).issue);
    expect(issueMemoSize(direct.session)).toBe(0);
  });

  it("a new session fetches again", async () => {
    fake.addIssue(issue("10234"));

    await directly().fetchObject(objectId("10234"), "issue");
    await directly().fetchObject(objectId("10234"), "issue");

    expect(issueGets("10234")).toHaveLength(2);
  });

  it("only one kind asked: the memo holds one entry; 20 such issues never leave more than ISSUE_MEMO_MAX", async () => {
    for (let n = 0; n < 20; n += 1) fake.addIssue(issue(String(10_100 + n)));
    const direct = directly();

    await direct.fetchObject(objectId("10100"), "issue");
    expect(issueMemoSize(direct.session)).toBe(1);
    for (let n = 1; n < 20; n += 1) await direct.fetchObject(objectId(String(10_100 + n)), "issue");

    expect(issueMemoSize(direct.session)).toBe(ISSUE_MEMO_MAX);
  });

  it("a failed fetch is shared: both kinds fail, one request", async () => {
    fake.addIssue(issue("10234"));
    fake.omitBlock(ACME.cloudId, "10234", "worklog");
    const direct = directly();

    const results = await Promise.allSettled([direct.fetchObject(objectId("10234"), "issue"), direct.fetchObject(objectId("10234"), "issue_data")]);

    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(issueGets("10234")).toHaveLength(1);
  });

  it("a proven 403 is checked once for the two kinds", async () => {
    fake.addIssue(issue("10234"));
    fake.answer((r) => r.pathname.endsWith("/issue/10234") && r.query.fields === "*all", { status: 403 });
    const direct = directly();

    await Promise.allSettled([direct.fetchObject(objectId("10234"), "issue"), direct.fetchObject(objectId("10234"), "issue_data")]);

    expect(fake.requests.filter((r) => r.pathname.endsWith("/myself"))).toHaveLength(1);
  });
});

// ── Through the real runtime ─────────────────────────────────────────────────────────────────────

describe("through the real SourceRuntime", () => {
  let runtime: SourceRuntime;

  beforeEach(() => {
    const plugin = defineJiraSource() as SourcePlugin;
    const registry = new SourceRegistry();
    registry.register(plugin);
    const connections = {
      find: async () => ({
        id: CONNECTION_ID,
        vaultId: VAULT_ID,
        sourceType: "jira",
        pathName: CONNECTION_NAME,
        accountLabel: CONNECTION_NAME,
        config: {},
        state: "active",
        providerAccountId: ACCOUNT,
        credentialOwnerId: null,
        connectedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      markNeedsReconnect: async () => undefined as never,
    };
    const token = fake.doorkeeper.grant().accessToken;
    const credentials = { open: async () => sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: token, refreshToken: "r" }) }) };
    const renewal = {
      renew: async () => {
        throw new CredentialRenewalNotBuilt("oauth2-refresh");
      },
    };
    let clock = Date.now();
    runtime = new SourceRuntime(
      registry,
      connections as never,
      credentials as never,
      new Exporter(),
      new InMemoryRequestBudget({ now: () => clock, sleep: async (ms) => void (clock += ms) }),
      new ExponentialBackoffRetryPolicy({ maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 5, random: () => 0 }),
      renewal as never,
      new InMemoryReadProgress(),
    );
  });

  const read = () => readStoring(runtime, scope, { connectionId: CONNECTION_ID });

  it("lands a project, an issue and its twin, byte for byte what the renderers make of the Entity", async () => {
    fake.addIssue(issue("10234", { key: "WEB-128", summary: "Fix login", description: ["Broken."], comments: [{ author: "Ada Invented", created: "2026-10-13T10:02:00.000+0000", text: "Seen." }] }));

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    const files = new Map(outcome.files.map((file) => [file.object.path, Buffer.from(file.content ?? []).toString("utf8")]));
    const raw = (await directly().fetchObject(objectId("10234"), "issue")).raw as JiraIssueRaw;
    const expected = [renderJiraIssueMarkdown({ ...raw, kind: "issue" }), renderJiraIssueJson({ ...raw, kind: "issue_data" })];
    expect([...files.values()]).toEqual(expect.arrayContaining(expected));
    expect(files.size).toBe(4);
  });

  it.each<[string, () => void, string]>([
    ["a bad date", () => fake.addIssue(issue("10001", { raw: { created: "31/02/2026" } })), "unretrievable"],
    ["a missing comment block", () => {
      fake.addIssue(issue("10001"));
      fake.omitBlock(ACME.cloudId, "10001", "comment");
    }, "retry"],
  ])("⚠ %s is one object's: its twin is skipped, the other issue lands, the read completes — not oursFailed", async (_what, breakIssue, kind) => {
    breakIssue();
    fake.addIssue(issue("10002", { key: "WEB-2" }));

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped.map((one) => one.outcome.kind)).toEqual([kind, kind]);
    expect(outcome.skipped.map((one) => one.ref?.sourceObjectId)).toEqual([objectId("10001"), objectId("10001")]);
    expect(outcome.files.map((file) => file.object.path).filter((path) => path.includes("WEB-2"))).toHaveLength(2);
  });

  it("⚠ four workers, two issues held back: every issue is still fetched exactly once for its two kinds", async () => {
    for (let n = 1; n <= 6; n += 1) fake.addIssue(issue(String(10_000 + n), { key: `WEB-${n}` }));
    // Two early issues are slow, so their twins' workers and the later issues interleave.
    for (const slow of ["10001", "10002"]) {
      fake.before((r) => r.pathname.endsWith(`/issue/${slow}`) && r.query.fields === "*all", () => new Promise<void>((resolve) => setTimeout(resolve, 150)));
    }

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    for (let n = 1; n <= 6; n += 1) expect(issueGets(String(10_000 + n)), String(n)).toHaveLength(1);
    expect(outcome.files).toHaveLength(2 + 6 * 2);
  });

  it("⚠ the grant's site list refused once the memory of it is stale fails the read — it is not one skip per object", async () => {
    fake.addIssue(issue("10001"));
    fake.addIssue(issue("10002", { key: "WEB-2" }));
    // The census names the sites once; by the body pass the memory is eleven minutes old, and Atlassian refuses the second asking.
    fake.answer((r) => r.pathname === "/oauth/token/accessible-resources", { status: 403, skip: 1, times: 1_000 });
    vi.useFakeTimers({ toFake: ["Date"] });
    fake.before((r) => r.pathname.endsWith("/search/jql"), () => void vi.setSystemTime(Date.now() + 11 * 60_000));

    const outcome = await read().finally(() => vi.useRealTimers());

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.skipped).toEqual([]);
  });

  it("the class of every thrown fetch error is something the runtime can isolate", async () => {
    fake.addIssue(issue("10001"));
    fake.answer((r) => r.pathname.endsWith("/issue/10001") && r.query.fields === "*all", { status: 404, times: 99 });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped.map((one) => one.outcome.kind)).toEqual(["itemGone", "itemGone"]);
  });
});
