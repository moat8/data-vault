import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import type { JiraConfig } from "../../src/modules/ingestion/sources/jira/config.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { RECHECK_SAMPLE } from "../../src/modules/ingestion/sources/jira/extractor.js";
import { defineJiraSource } from "../../src/modules/ingestion/sources/jira/jira.js";
import { jiraIssuePath, jiraProjectPath } from "../../src/modules/ingestion/sources/jira/paths.js";
import type { JiraIssueKind, JiraIssueRaw, JiraProjectRaw, JiraRaw, JiraSite } from "../../src/modules/ingestion/sources/jira/raw.js";
import { jiraIssueVersion } from "../../src/modules/ingestion/sources/jira/version.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeAtlassian, type FakeAtlassianRequest, atlassianThrottle, startFakeAtlassian } from "../support/fake-atlassian.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

/**
 * **Jira through the real runtime and real Postgres, against a fake Atlassian**: `RefreshService` → `SourceRuntime` → the census → the diff against
 * `manifest_files.source_version` → `fetchObject` → the `Exporter` → reconciliation. Only Atlassian is
 * fake.
 *
 * ## The overrides, and why none of them is cheating — `support/vendored-under-test.ts`'s
 *
 * 1. ⚠ **The network, not the plugin, is pointed at the fake**: the Source's URLs are
 *    `https://api.atlassian.com/…`, so `FetchHttpTransport` is swapped, in this file only, for one that
 *    sends a request for `api.atlassian.com` to the fake's loopback port. The host allowlist, the budget
 *    and the signing are all still judged against `api.atlassian.com`.
 * 2. **The plugin is registered a second time under its own key**, with the fake's token endpoint —
 *    renewal POSTs with global `fetch`, which the swap does not reach.
 * 3. **The pacing is lifted**: the refill is a hundred times Atlassian's, on the real lane key.
 *
 * Every read is seven hours after the last: `minReadInterval`'s two-hour floor is real here too.
 *
 * ⚠ Paths and bytes come from `jiraIssuePath` / `jiraProjectPath` and the Normalizer itself, never a
 * literal: block A owns the layout, and these tests must survive its renderers replacing the scaffold's.
 */

const atlassian = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "api.atlassian.com", atlassian) };
});

const JIRA_UNDER_TEST = "jira_under_test";
const ACCOUNT = "5b10ac8d82e05b22cc7d4ef5";
const CONNECTION_NAME = "Jira 1";
const CLIENT = { id: "jira-under-test-client", secret: "jira-under-test-secret" };
const T0 = Date.parse("2026-09-16T08:00:00Z");
const HOURS = 60 * 60 * 1000;

/** Two sites whose numeric ids overlap — Jira mints project and issue ids per site. */
const ACME: JiraSite = { cloudId: "11111111-aaaa-4aaa-8aaa-111111111111", name: "acme", url: "https://acme.atlassian.net" };
const GLOBEX: JiraSite = { cloudId: "22222222-bbbb-4bbb-8bbb-222222222222", name: "globex", url: "https://globex.atlassian.net" };

// ── The corpus, and where the layout puts it ─────────────────────────────────────────────────────

interface Issue {
  readonly site: JiraSite;
  readonly projectKey: string;
  readonly key: string;
  readonly summary: string;
  readonly id: string;
}
interface Project {
  readonly site: JiraSite;
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

const WEB_1: Issue = { site: ACME, projectKey: "WEB", key: "WEB-1", summary: "Login fails on Safari", id: "10001" };
const WEB_2: Issue = { site: ACME, projectKey: "WEB", key: "WEB-2", summary: "Dark mode for settings", id: "10002" };
const WEB_3: Issue = { site: ACME, projectKey: "WEB", key: "WEB-3", summary: "Export a board as CSV", id: "10003" };
const OPS_1: Issue = { site: GLOBEX, projectKey: "OPS", key: "OPS-1", summary: "Rotate the backup keys", id: "10001" };
const OPS_2: Issue = { site: GLOBEX, projectKey: "OPS", key: "OPS-2", summary: "Retire the old mirror", id: "10002" };
/** The same key and summary as acme's WEB-1, on the other site: only the id tells the two apart. */
const WEB_1_GLOBEX: Issue = { site: GLOBEX, projectKey: "WEB", key: "WEB-1", summary: "Login fails on Safari", id: "10003" };
const ISSUES = [WEB_1, WEB_2, WEB_3, OPS_1, OPS_2, WEB_1_GLOBEX];

const WEBSITE: Project = { site: ACME, id: "10000", key: "WEB", name: "Website" };
const OPERATIONS: Project = { site: GLOBEX, id: "10000", key: "OPS", name: "Operations" };
const WEBSITE_GLOBEX: Project = { site: GLOBEX, id: "10005", key: "WEB", name: "Website" };
const PROJECTS = [WEBSITE, OPERATIONS, WEBSITE_GLOBEX];

const issuePath = (issue: Issue, kind: JiraIssueKind): string =>
  jiraIssuePath(
    {
      kind,
      account: ACCOUNT,
      connectionName: CONNECTION_NAME,
      site: issue.site,
      issue: { id: issue.id, key: issue.key, summary: issue.summary, project: { id: "", key: issue.projectKey, name: "" } },
    } as unknown as JiraIssueRaw,
    kind,
  ).join("/");

const projectPath = (project: Project): string =>
  jiraProjectPath({
    kind: "project",
    account: ACCOUNT,
    connectionName: CONNECTION_NAME,
    site: project.site,
    project: { id: project.id, key: project.key, name: project.name, description: null, lead: null },
  } as JiraProjectRaw).join("/");

const pathsOf = (...parts: readonly (readonly Issue[] | readonly Project[])[]): string[] =>
  parts
    .flatMap((part) =>
      (part as readonly (Issue | Project)[]).flatMap((one) =>
        "projectKey" in one ? [issuePath(one, "issue"), issuePath(one, "issue_data")] : [projectPath(one)],
      ),
    )
    .sort();

const EVERY_PATH = pathsOf(ISSUES, PROJECTS);
const ACME_PATHS = pathsOf([WEB_1, WEB_2, WEB_3], [WEBSITE]);

/** The real Source's Entities, stamped with the test key the Connection is registered under (a Manifest row is `(source_type, …)`). */
function stamped(extractor: CensusExtractor<JiraConfig, JiraRaw>): CensusExtractor<JiraConfig, JiraRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<JiraRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: JIRA_UNDER_TEST,
    }),
  };
}

describeIntegration("Jira: a read lands every site's projects and issues, and fails without retiring", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeAtlassian;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  /** Every file the Normalizer produced, latest by path — what the Manifest's hashes are held to. */
  const normalized = new Map<string, VaultFile>();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeAtlassian({ clientId: CLIENT.id, clientSecret: CLIENT.secret, accountId: ACCOUNT });
    atlassian.host = fake.host;
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { JIRA_SOURCE_CLIENT_ID: CLIENT.id, JIRA_SOURCE_CLIENT_SECRET: CLIENT.secret },
    });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    const real = defineJiraSource();
    const registered = underTest(real, { sourceType: JIRA_UNDER_TEST, normalized, endpoints: { tokenEndpoint: fake.tokenEndpoint } });
    api.app.get(SourceRegistry).register({ ...registered, extractor: stamped(real.extractor as CensusExtractor<JiraConfig, JiraRaw>) } as SourcePlugin);
  }, 120_000);

  beforeEach(() => {
    fake.reset();
    normalized.clear();
    seed(fake);
  });

  afterAll(async () => {
    atlassian.host = "";
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
    readonly accessToken: string;
  }

  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `jira-${newUuidV7()}`, email: `jira-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: JIRA_UNDER_TEST, typedName: CONNECTION_NAME, config: {} });
    const pair = fake.doorkeeper.grant();
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: ACCOUNT,
      accountName: null,
      nameEntersPath: { orElse: "Jira" },
      credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify(pair) },
    });
    fake.requests.length = 0;
    return { scope: account.scope, connectionId: created.id, accessToken: pair.accessToken };
  };

  const readAt = async (fixture: Fixture, atMs: number): Promise<{ failedReads: number }> => {
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    const outcome = await readVault(refresh, fixture.scope, at);
    expect(outcome).toMatchObject({ kind: "refreshed", connections: 1, skippedByInterval: 0 });
    return outcome as { failedReads: number };
  };

  interface ManifestRow {
    readonly id: string;
    readonly source_object_id: string;
    readonly kind: string;
    readonly path: string;
    readonly content_hash: string | null;
    readonly source_version: string | null;
  }

  const rowsOf = async (scope: VaultScope): Promise<ManifestRow[]> => {
    const { rows } = await schema.query<ManifestRow>(
      "select id, source_object_id, kind, path, content_hash, source_version from manifest_files where vault_id = $1 order by path",
      [scope.vaultId],
    );
    return rows;
  };

  const paths = async (fixture: Fixture): Promise<string[]> => (await rowsOf(fixture.scope)).map((row) => row.path);

  const stateOf = async (fixture: Fixture): Promise<string | undefined> =>
    (await api.app.get(ConnectionLifecycleService).find(fixture.scope, fixture.connectionId))?.state;

  /** A pick, saved the production way: the config bag `ConnectService` writes, `forceFullNextRead` and all. */
  const pick = async (fixture: Fixture, selection: readonly string[], atMs: number): Promise<void> => {
    await new ConnectionsRepository(schema.db).updateConfig(
      fixture.scope,
      fixture.connectionId,
      { selection },
      { forceFullNextRead: true, invalidateCursor: false, at: new Date(atMs) },
    );
  };

  /** How many reads reached Atlassian: each one starts by listing the grant's sites. */
  const readsStarted = (): number => fake.requests.filter((request) => request.pathname === "/oauth/token/accessible-resources").length;

  const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

  const bodyFetches = (id: string, site = ACME): FakeAtlassianRequest[] =>
    fake.requests.filter((request) => request.pathname === `/ex/jira/${site.cloudId}/rest/api/3/issue/${id}` && request.query.fields === "*all");

  const rowOf = (rows: readonly ManifestRow[], issue: Issue, kind: JiraIssueKind): ManifestRow | undefined =>
    rows.find((row) => row.path === issuePath(issue, kind));

  const text = (path: string): string => new TextDecoder().decode(normalized.get(path)?.content);

  const listing = (site: JiraSite) => (request: FakeAtlassianRequest) =>
    request.pathname === `/ex/jira/${site.cloudId}/rest/api/3/search/jql`;

  // ── The first read, and the next ───────────────────────────────────────────────────────────────

  it("lands every project, issue and JSON twin of both sites, byte for byte the Normalizer's, ids carrying the site", async () => {
    const fixture = await aConnectedVault();
    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    const rows = await rowsOf(fixture.scope);
    expect(rows.map((row) => row.path)).toEqual(EVERY_PATH);
    // Two sites minted `10001`; both issues landed, each under its own site's id, in both kinds.
    for (const kind of ["issue", "issue_data"]) {
      expect(rows.filter((row) => row.kind === kind).map((row) => row.source_object_id).sort()).toEqual(
        ISSUES.map((issue) => `${issue.site.cloudId}:${issue.id}`).sort(),
      );
    }
    expect(rows.filter((row) => row.kind === "project")).toHaveLength(PROJECTS.length);
    for (const row of rows) expect(row.content_hash, row.path).toBe(sha256(normalized.get(row.path)?.content ?? ""));

    // The twin is JSON for code (what else it carries is block A's renderer, held by its goldens).
    expect(JSON.parse(text(issuePath(WEB_1, "issue_data")))).toMatchObject({ schema: "moat8.jira.issue/1", id: "10001", key: "WEB-1" });
    // Every census row carries its census version, the two kinds of one issue the same one.
    expect(rowOf(rows, WEB_1, "issue")?.source_version).toBe(jiraIssueVersion("2026-09-14T10:02:00.000+0000", "WEB-1", "acme"));
    expect(rowOf(rows, WEB_1, "issue_data")?.source_version).toBe(rowOf(rows, WEB_1, "issue")?.source_version);
    // One listing per site, one body per issue for its two kinds.
    expect(fake.requests.filter((request) => request.pathname.endsWith("/search/jql"))).toHaveLength(2);
    for (const issue of ISSUES) expect(bodyFetches(issue.id, issue.site).length >= 1).toBe(true);
    expect(bodyFetches(WEB_1.id)).toHaveLength(1);
  }, 120_000);

  it("a second read fetches only the issue whose updated moved", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.requests.length = 0;
    fake.updateIssue(ACME.cloudId, WEB_2.id, { updated: "2026-09-20T12:00:00.000+0000", status: "Done" });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(bodyFetches(WEB_2.id)).toHaveLength(1);
    for (const issue of ISSUES.filter((one) => one !== WEB_2)) expect(bodyFetches(issue.id, issue.site), issue.key).toHaveLength(0);
    const after = await rowsOf(fixture.scope);
    expect(after.map((row) => row.path)).toEqual(before.map((row) => row.path));
    // By version, not bytes: what a renderer puts in a file is block A's, and a version moves with the census.
    const changed = after.filter((row, index) => row.source_version !== before[index]?.source_version).map((row) => row.path);
    expect(changed.sort()).toEqual([issuePath(WEB_2, "issue"), issuePath(WEB_2, "issue_data")].sort());
    expect(rowOf(after, WEB_2, "issue")?.source_version).toBe(jiraIssueVersion("2026-09-20T12:00:00.000+0000", "WEB-2", "acme"));
  }, 120_000);

  // ── A bad object is one object ─────────────────────────────────────────────────────────────────

  it("⚠ a failed overflow page keeps that issue's old files byte for byte and lands the rest", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.embedded.comments = 1;
    fake.commentPageSize = 1;
    fake.updateIssue(ACME.cloudId, WEB_1.id, {
      updated: "2026-09-21T12:00:00.000+0000",
      comments: [1, 2, 3].map((n) => ({ author: "Ada Invented", created: "2026-09-12T08:00:00.000+0000", text: `Comment ${n}` })),
    });
    fake.updateIssue(ACME.cloudId, WEB_2.id, { updated: "2026-09-21T12:00:00.000+0000", status: "Done" });
    fake.answer((request) => request.pathname.endsWith(`/issue/${WEB_1.id}/comment`) && request.query.startAt === "1", { status: 503, body: {}, times: 1_000 });

    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture.scope);
    for (const kind of ["issue", "issue_data"] as const) {
      expect(rowOf(after, WEB_1, kind), `WEB-1 ${kind} untouched`).toEqual(rowOf(before, WEB_1, kind));
      expect(rowOf(after, WEB_2, kind)?.source_version, `WEB-2 ${kind} updated`).not.toBe(rowOf(before, WEB_2, kind)?.source_version);
    }
    expect(after).toHaveLength(before.length);
  }, 120_000);

  it("⚠ a bad date and a missing block are one object each: their old files and versions stay, the rest updates, the read completes", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    const moved = "2026-09-22T12:00:00.000+0000";
    fake.updateIssue(ACME.cloudId, WEB_1.id, { updated: moved, summary: WEB_1.summary, status: "Done" });
    fake.updateIssue(ACME.cloudId, WEB_2.id, { updated: moved, raw: { created: "31/02/2026" } });
    fake.updateIssue(ACME.cloudId, WEB_3.id, { updated: moved });
    fake.omitBlock(ACME.cloudId, WEB_3.id, "comment");

    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture.scope);
    for (const kind of ["issue", "issue_data"] as const) {
      for (const stays of [WEB_2, WEB_3]) expect(rowOf(after, stays, kind), `${stays.key} ${kind}`).toEqual(rowOf(before, stays, kind));
      expect(rowOf(after, WEB_1, kind)?.source_version).toBe(jiraIssueVersion(moved, "WEB-1", "acme"));
    }
    expect(await stateOf(fixture)).toBe("active");
  }, 120_000);

  // ── The census guards ──────────────────────────────────────────────────────────────────────────

  it("⚠ a census page without isLast and token fails the read and retires nothing", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.removeIssue(GLOBEX.cloudId, OPS_2.id);
    fake.jqlPageSize = 1;
    fake.losePaging = true;
    const started = readsStarted();
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 1 });
    // `fatal`, so read once; the transport's retry never sees it.
    expect(readsStarted() - started).toBe(1);

    expect(await rowsOf(fixture.scope)).toEqual(before);
  }, 240_000);

  it("⚠ an empty page with neither, after pages of issues, fails the read and retires both kinds of every issue", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.jqlPageSize = 1;
    fake.answer((request) => listing(ACME)(request) && request.query.nextPageToken === "after-10001", { status: 200, body: { issues: [] } });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 1 });

    expect(await rowsOf(fixture.scope)).toEqual(before);
    expect(await stateOf(fixture)).toBe("active");
  }, 240_000);

  it("⚠ a 429 mid-census ends the read completed, not failed", async () => {
    const fixture = await aConnectedVault();
    fake.jqlPageSize = 1;
    // Acme's page 3 of 3.
    fake.answer((request) => listing(ACME)(request) && request.query.nextPageToken === "after-10002", atlassianThrottle(0.05));

    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    expect(await paths(fixture)).toEqual(EVERY_PATH);
    expect(fake.requests.filter((request) => request.status === 429)).toHaveLength(1);
  }, 120_000);

  it("⚠ an empty accessible-resources fails the read and retires nothing", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.answer((request) => request.pathname === "/oauth/token/accessible-resources", { status: 200, body: [], times: 1_000 });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 1 });

    expect(await rowsOf(fixture.scope)).toEqual(before);
  }, 240_000);

  it("⚠ a picked site gone from accessible-resources fails the read and retires nothing", async () => {
    const fixture = await aConnectedVault();
    await pick(fixture, [ACME.cloudId, GLOBEX.cloudId], T0);
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.answer((request) => request.pathname === "/oauth/token/accessible-resources", { status: 200, body: [sitesBody(ACME)], times: 1_000 });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 1 });

    expect(await rowsOf(fixture.scope)).toEqual(before);
  }, 240_000);

  it("with an empty pick, a site that left takes its files", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);

    fake.answer((request) => request.pathname === "/oauth/token/accessible-resources", { status: 200, body: [sitesBody(ACME)], times: 1_000 });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(await paths(fixture)).toEqual(ACME_PATHS);
  }, 120_000);

  it.each([
    ["an empty pick", []],
    ["both sites picked whole", [ACME.cloudId, GLOBEX.cloudId]],
  ])("⚠ a transient empty project list keeps the site's files — %s", async (_label, selection) => {
    const fixture = await aConnectedVault();
    await pick(fixture, selection, T0);
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    // One site's `project/search` answers 200 with nothing, as an index that has lost its footing does.
    fake.answer((request) => request.pathname === `/ex/jira/${ACME.cloudId}/rest/api/3/project/search`, { status: 200, body: { startAt: 0, maxResults: 50, total: 0, isLast: true, values: [] }, times: 1_000 });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(await rowsOf(fixture.scope)).toEqual(before);
    expect(await stateOf(fixture)).toBe("active");
  }, 120_000);

  // ── Deletion, moves and a lagging index ────────────────────────────────────────────────────────

  it("an issue removed at Atlassian retires both files", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);

    fake.removeIssue(GLOBEX.cloudId, OPS_2.id);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(await paths(fixture)).toEqual(EVERY_PATH.filter((path) => !path.includes("OPS-2")));
    expect(bodyFetches(OPS_2.id, GLOBEX)).toHaveLength(1);
  }, 120_000);

  it("an issue moved to another picked project keeps its id and moves", async () => {
    const fixture = await aConnectedVault();
    fake.addProject({ cloudId: ACME.cloudId, id: "10010", key: "DOC", name: "Docs" });
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.moveIssue(ACME.cloudId, WEB_2.id, "10010", "DOC-1");
    fake.updateIssue(ACME.cloudId, WEB_2.id, { updated: "2026-09-23T12:00:00.000+0000" });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture.scope);
    const moved: Issue = { ...WEB_2, projectKey: "DOC", key: "DOC-1" };
    for (const kind of ["issue", "issue_data"] as const) {
      const was = rowOf(before, WEB_2, kind);
      const now = rowOf(after, moved, kind);
      expect(now?.id, kind).toBe(was?.id);
      expect(now?.source_object_id).toBe(`${ACME.cloudId}:${WEB_2.id}`);
      expect(rowOf(after, WEB_2, kind)).toBeUndefined();
    }
  }, 120_000);

  it.each([
    ["as the vendored Source left them: no source_version", true],
    ["with a source_version", false],
  ])("⚠ an issue the listing lags on keeps both rows when its rows are %s", async (_label, vendored) => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    if (vendored) {
      await schema.query("update manifest_files set source_version = null where vault_id = $1 and source_object_id = $2", [fixture.scope.vaultId, `${ACME.cloudId}:${WEB_3.id}`]);
    }
    const before = await rowsOf(fixture.scope);

    // The index has not caught up with WEB-3: absent from the listing, present by id, in a picked project.
    fake.lagIndex(ACME.cloudId, WEB_3.id);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture.scope);
    expect(after.map((row) => row.path)).toEqual(before.map((row) => row.path));
    for (const kind of ["issue", "issue_data"] as const) {
      expect(rowOf(after, WEB_3, kind)?.id).toBe(rowOf(before, WEB_3, kind)?.id);
      expect(rowOf(after, WEB_3, kind)?.source_version).toBe(jiraIssueVersion("2026-09-08T09:00:00.000+0000", "WEB-3", "acme"));
    }
  }, 120_000);

  it("⚠ more than 100 absent because a project was deselected: the sample says all gone and the project's files leave", async () => {
    const fixture = await aConnectedVault();
    fake.addProject({ cloudId: ACME.cloudId, id: "10010", key: "DOC", name: "Docs" });
    fake.addIssue({ cloudId: ACME.cloudId, projectId: "10010", id: "30000", key: "DOC-1", summary: "Write the install guide", updated: "2026-09-08T09:00:00.000+0000" });
    for (let n = 0; n < 101; n += 1) {
      fake.addIssue({ cloudId: ACME.cloudId, projectId: "10000", id: String(20_000 + n), key: `WEB-${100 + n}`, summary: `Bulk ${n}`, updated: "2026-09-08T09:00:00.000+0000" });
    }
    await readAt(fixture, T0);
    expect((await paths(fixture)).filter((path) => path.includes("/issues/"))).toHaveLength(3 + 101 + 1 + 3); // acme: WEB-1..3, 101 bulk, DOC-1; globex: three

    await pick(fixture, [`${ACME.cloudId}/10010`], T0 + 7 * HOURS);
    fake.requests.length = 0;
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const left = (await rowsOf(fixture.scope)).map((row) => row.path);
    expect(left.sort()).toEqual(
      pathsOf([{ site: ACME, projectKey: "DOC", key: "DOC-1", summary: "Write the install guide", id: "30000" }], [{ site: ACME, id: "10010", key: "DOC", name: "Docs" }]),
    );
    expect(fake.requests.filter((request) => request.query.fields === "updated,project")).toHaveLength(RECHECK_SAMPLE);
  }, 240_000);

  // ── Picks  ───────────────────────────────────────────────────────────────────────────

  it("picking one project reads only its issues; the other projects' files leave on that read", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);

    await pick(fixture, [`${ACME.cloudId}/10000`], T0 + 7 * HOURS);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(await paths(fixture)).toEqual(ACME_PATHS);
  }, 120_000);

  it("picking a site reads all its projects, including one the fake adds after the pick", async () => {
    const fixture = await aConnectedVault();
    await pick(fixture, [ACME.cloudId], T0);
    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });
    expect(await paths(fixture)).toEqual(ACME_PATHS);

    fake.addProject({ cloudId: ACME.cloudId, id: "10099", key: "NEW", name: "New Team" });
    fake.addIssue({ cloudId: ACME.cloudId, projectId: "10099", id: "20001", key: "NEW-1", summary: "First ticket", status: "To Do", updated: "2026-09-15T09:00:00.000+0000" });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const landed = await paths(fixture);
    const added = pathsOf([{ site: ACME, projectKey: "NEW", key: "NEW-1", summary: "First ticket", id: "20001" }], [{ site: ACME, id: "10099", key: "NEW", name: "New Team" }]);
    expect(landed).toEqual([...ACME_PATHS, ...added].sort());
    // Never picked, and stays out.
    expect(landed.some((path) => path.includes(GLOBEX.name))).toBe(false);
  }, 120_000);

  it("a picked project the fake removed → the read completes, its files leave, other picks land", async () => {
    const fixture = await aConnectedVault();
    await pick(fixture, [`${ACME.cloudId}/10000`, `${GLOBEX.cloudId}/10000`], T0);
    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });
    expect(await paths(fixture)).toEqual(pathsOf([WEB_1, WEB_2, WEB_3, OPS_1, OPS_2], [WEBSITE, OPERATIONS]));

    fake.removeProject(GLOBEX.cloudId, "10000");
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    // The gone project is skipped, not a listing error: the read completes and, the re-check finding
    // its issues outside the pick, they retire like any object reconciliation dropped.
    expect(await paths(fixture)).toEqual(ACME_PATHS);
  }, 120_000);

  it("an empty selection reads every site", async () => {
    const fixture = await aConnectedVault();
    await pick(fixture, [], T0);
    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    expect(await paths(fixture)).toEqual(EVERY_PATH);
  }, 120_000);

  // ── A token that dies mid-read ─────────────────────────────────────────────────────────────────

  // ── The promotion out of the fork  ────────────────────────────────────────────────────

  it("⚠⚠ reads a Connection the vendored Source left behind natively — same ids and kinds on new paths, issue_data beside them, nothing deleted or orphaned", async () => {
    const fixture = await aConnectedVault();
    // As the vendored Source left it: kinds `issue` and `project` under `…/issue/` and `…/project/`, no source_version.
    const seeded = new Map<string, { id: string; kind: string; oldPath: string }>();
    const folder = `jira/${CONNECTION_NAME}__${ACCOUNT}`;
    for (const issue of ISSUES) {
      seeded.set(`${issue.site.cloudId}:${issue.id}|issue`, {
        id: newUuidV7(),
        kind: "issue",
        oldPath: `${folder}/issue/${issue.key} ${issue.summary}__${issue.site.cloudId}_${issue.id}.md`,
      });
    }
    for (const project of PROJECTS) {
      seeded.set(`${project.site.cloudId}:${project.id}|project`, {
        id: newUuidV7(),
        kind: "project",
        oldPath: `${folder}/project/${project.name}__${project.site.cloudId}_${project.id}.md`,
      });
    }
    for (const [key, row] of seeded) {
      await schema.query(
        `insert into manifest_files (id, vault_id, connection_id, path, content_hash, size_bytes, kind, source_type, source_object_id)
         values ($1, $2, $3, $4, $5, 10, $6, $7, $8)`,
        [row.id, fixture.scope.vaultId, fixture.connectionId, row.oldPath, `sha256-${row.oldPath}`, row.kind, JIRA_UNDER_TEST, key.split("|")[0]],
      );
    }

    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    const rows = await rowsOf(fixture.scope);
    expect(rows.map((row) => row.path)).toEqual(EVERY_PATH);
    // Every vendored row is still there, under its own row id, on a new path.
    for (const [key, was] of seeded) {
      const now = rows.find((row) => row.id === was.id);
      expect(now, `${key} moved, not recreated`).toBeDefined();
      expect([now?.source_object_id, now?.kind]).toEqual([key.split("|")[0], was.kind]);
      expect(now?.path).not.toBe(was.oldPath);
    }
    // The twins are new; nothing sits on an old path.
    expect(rows.filter((row) => row.kind === "issue_data")).toHaveLength(ISSUES.length);
    expect(rows.filter((row) => [...seeded.values()].some((one) => one.oldPath === row.path))).toEqual([]);
    expect(rows).toHaveLength(seeded.size + ISSUES.length);
    expect(rows.every((row) => row.source_version !== null)).toBe(true);
  }, 120_000);
});

/** What `accessible-resources` answers for one site. */
function sitesBody(site: JiraSite): unknown {
  return { id: site.cloudId, url: site.url, name: site.name, scopes: [], avatarUrl: "" };
}

/** The fake's corpus: two sites, three projects, six issues, and ids that collide across sites. */
function seed(fake: FakeAtlassian): void {
  fake.addSite(ACME);
  fake.addSite(GLOBEX);
  fake.addProject({ cloudId: ACME.cloudId, id: "10000", key: "WEB", name: "Website", description: "The public site.", lead: "Ada Invented" });
  fake.addProject({ cloudId: GLOBEX.cloudId, id: "10000", key: "OPS", name: "Operations" });
  fake.addProject({ cloudId: GLOBEX.cloudId, id: "10005", key: "WEB", name: "Website" });

  fake.addIssue({
    cloudId: ACME.cloudId,
    projectId: "10000",
    id: WEB_1.id,
    key: WEB_1.key,
    summary: WEB_1.summary,
    description: ["Safari 18 shows a blank page after sign-in.", "Chrome is fine."],
    status: "In Progress",
    issueType: "Bug",
    created: "2026-09-10T09:00:00.000+0000",
    updated: "2026-09-14T10:02:00.000+0000",
    assignee: "Ada Invented",
    reporter: "Bo Fictional",
    priority: "High",
    labels: ["bug", "ui"],
    components: ["Auth"],
    sprints: [{ id: 42, name: "Sprint 42" }],
    storyPoints: 3,
    comments: [
      { author: "Bo Fictional", created: "2026-09-11T08:00:00.000+0000", text: "Reproduced on macOS 15." },
      { author: "Ada Invented", created: "2026-09-12T08:00:00.000+0000", text: "A cookie flag is missing." },
      { author: "Bo Fictional", created: "2026-09-13T08:00:00.000+0000", text: "Fixed on staging." },
    ],
    worklogs: [{ author: "Ada Invented", started: "2026-09-12T09:00:00.000+0000", seconds: 5400, text: "Reviewed the flow." }],
    history: [{ author: "Ada Invented", created: "2026-09-12T09:14:00.000+0000", items: [{ field: "status", from: "10000", fromText: "To Do", to: "3", toText: "In Progress" }] }],
  });
  fake.addIssue({
    cloudId: ACME.cloudId,
    projectId: "10000",
    id: WEB_2.id,
    key: WEB_2.key,
    summary: WEB_2.summary,
    description: ["Settings pages ignore the system theme."],
    status: "To Do",
    issueType: "Story",
    created: "2026-09-09T09:00:00.000+0000",
    updated: "2026-09-09T09:00:00.000+0000",
    comments: [{ author: "Ada Invented", created: "2026-09-10T08:00:00.000+0000", text: "Needs design first." }],
  });
  fake.addIssue({
    cloudId: ACME.cloudId,
    projectId: "10000",
    id: WEB_3.id,
    key: WEB_3.key,
    summary: WEB_3.summary,
    status: "Done",
    issueType: "Task",
    created: "2026-09-08T09:00:00.000+0000",
    updated: "2026-09-08T09:00:00.000+0000",
  });
  for (const [issue, projectId, updated] of [
    [OPS_1, "10000", "2026-09-07T09:00:00.000+0000"],
    [OPS_2, "10000", "2026-09-06T09:00:00.000+0000"],
    [WEB_1_GLOBEX, "10005", "2026-09-05T09:00:00.000+0000"],
  ] as const) {
    fake.addIssue({
      cloudId: GLOBEX.cloudId,
      projectId,
      id: issue.id,
      key: issue.key,
      summary: issue.summary,
      status: "To Do",
      issueType: "Task",
      created: updated,
      updated,
    });
  }
}
