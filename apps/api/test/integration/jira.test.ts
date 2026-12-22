import { createHash } from "node:crypto";
import {
  createConnectionResponseSchema,
  dashboardConnectionsResponseSchema,
  disconnectResponseSchema,
} from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import type { JiraConfig } from "../../src/modules/ingestion/sources/jira/config.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { JIRA_SOURCE_TYPE, defineJiraSource } from "../../src/modules/ingestion/sources/jira/jira.js";
import { jiraIssuePath, jiraProjectPath } from "../../src/modules/ingestion/sources/jira/paths.js";
import type { JiraIssueKind, JiraIssueRaw, JiraProjectRaw, JiraRaw, JiraSite } from "../../src/modules/ingestion/sources/jira/raw.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { type FakeAtlassian, startFakeAtlassian } from "../support/fake-atlassian.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

/**
 * **Jira, end to end: connect through Atlassian's consent and the real callback → read → export →
 * Manifest → Delivery Buffer → a Device's disk → a narrowed pick → disconnect**.
 *
 * The connect is the real `POST /api/dashboard/connections` → the fake's `/authorize` → the real
 * `/api/oauth/callback`, whose code exchange goes to the fake's token endpoint in the form body and
 * whose `providerAccount` is the shipped plugin's own `GET /me`, through the budgeted transport. The
 * read is `RefreshService` → `SourceRuntime` → the native census and `fetchObject`; the bytes a Device
 * receives are the Delivery Buffer's. Only Atlassian is fake — read `support/fake-atlassian.ts`'s
 * header for what that leaves unproven.
 *
 * ## What this file holds that the others do not
 *
 * `jira-read.test.ts` seeds its Connections past the consent and asserts Manifest rows: the census
 * guards, moves, the promotion out of the fork, a removed issue, a renewal inside one process and the
 * picker's corners. Nothing here repeats them. Here: the consent and its refusals, a Device's bytes,
 * a pick saved through the dashboard's own route, a renewal raced by a second process, disconnect.
 *
 * ## The overrides — `support/vendored-under-test.ts`'s three
 *
 * ⚠ Every successful connect queues a first read: `connect` waits for it,
 * so nothing after it races it.
 *
 * The transport sends `api.atlassian.com` to the fake; the plugin is registered again as
 * `jira_under_test` with the fake's authorize and token endpoints (the code exchange and the renewal
 * POST with global `fetch`), keeping its scopes, `audience`/`prompt`, client key and `permissionsUrl`;
 * the pacing is lifted. The real `jira` plugin's consent URL is asserted unfollowed.
 *
 * Reads are driven with `PulseService` + `RefreshService.refreshVault` at a clock this file moves seven
 * hours per read — Jira's two-hour floor is real here — as `jira-read.test.ts` and
 * `postgres-end-to-end.test.ts` do; `fathom.test.ts` proves the pulse → queue → consumer hop.
 */

const atlassian = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "api.atlassian.com", atlassian) };
});

const JIRA_UNDER_TEST = "jira_under_test";
/** Its own account id, so no other file's budget bucket is shared. */
const ACCOUNT = "5b10ac8d82e05b22cc7d0039";
const CLIENT = { id: "jira-end-to-end-client", secret: "jira-end-to-end-secret" };
/**
 * **The Atlassian account's own name, as `/me` gives it**.
 * It was `TYPED_NAME` — a name the connect form asked a person to invent — and Jira names its own
 * account: `me.name` was computed at the callback and thrown away. It is now the card's second line
 * and the readable half of the account folder, frozen at connect. `fake-atlassian.ts`'s default.
 */
const ACCOUNT_NAME = "Invented Person";
const HOURS = 60 * 60 * 1000;

const ACME = { cloudId: "33333333-aaaa-4aaa-8aaa-333333333333", name: "acme", url: "https://acme.atlassian.net" };
const GLOBEX = { cloudId: "44444444-bbbb-4bbb-8bbb-444444444444", name: "globex", url: "https://globex.atlassian.net" };

/** Paths come from the layout's own functions, never a literal: block A owns the layout. */
interface Doc {
  readonly site: JiraSite;
  readonly projectKey: string;
  readonly key: string;
  readonly summary: string;
  readonly id: string;
}

const issuePath = (doc: Doc, kind: JiraIssueKind): string =>
  jiraIssuePath(
    {
      kind,
      account: ACCOUNT,
      connectionName: ACCOUNT_NAME,
      site: doc.site,
      issue: { id: doc.id, key: doc.key, summary: doc.summary, project: { id: "", key: doc.projectKey, name: "" } },
    } as unknown as JiraIssueRaw,
    kind,
  ).join("/");

const projectPath = (site: JiraSite, id: string, key: string, name: string): string =>
  jiraProjectPath({
    kind: "project",
    account: ACCOUNT,
    connectionName: ACCOUNT_NAME,
    site,
    project: { id, key, name, description: null, lead: null },
  } as JiraProjectRaw).join("/");

const WEB_1: Doc = { site: ACME, projectKey: "WEB", key: "WEB-1", summary: "Login fails on Safari", id: "10001" };
const WEB_2: Doc = { site: ACME, projectKey: "WEB", key: "WEB-2", summary: "Dark mode for settings", id: "10002" };
const DOC_1: Doc = { site: ACME, projectKey: "DOC", key: "DOC-1", summary: "Write the install guide", id: "10011" };
const OPS_1: Doc = { site: GLOBEX, projectKey: "OPS", key: "OPS-1", summary: "Rotate the backup keys", id: "10001" };

const P = {
  web1: issuePath(WEB_1, "issue"),
  web1Data: issuePath(WEB_1, "issue_data"),
  web2: issuePath(WEB_2, "issue"),
  web2Data: issuePath(WEB_2, "issue_data"),
  website: projectPath(ACME, "10000", "WEB", "Website"),
  doc1: issuePath(DOC_1, "issue"),
  doc1Data: issuePath(DOC_1, "issue_data"),
  docs: projectPath(ACME, "10010", "DOC", "Docs"),
  ops1: issuePath(OPS_1, "issue"),
  ops1Data: issuePath(OPS_1, "issue_data"),
  operations: projectPath(GLOBEX, "10000", "OPS", "Operations"),
};
const EVERY_PATH = Object.values(P).sort();

interface ManifestPage {
  readonly items: { readonly path: string; readonly content_hash: string; readonly size_bytes: number }[];
  readonly manifest_version: string;
}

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

describeIntegration("Jira, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeAtlassian;
  /** The process that reads. */
  let api: TestApi;
  /** A second process over the same database: the one that renews mid-read. */
  let other: TestApi;
  const normalized = new Map<string, VaultFile>();
  const real = defineJiraSource();
  let clockMs = Date.now();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeAtlassian({
      clientId: CLIENT.id,
      clientSecret: CLIENT.secret,
      accountId: ACCOUNT,
      // Atlassian echoes the granted scopes; the callback checks them against the request.
      scope: real.authKind.kind === "oauth2-refresh" ? real.authKind.scopes.join(" ") : "",
    });
    atlassian.host = fake.host;
    const env = { JIRA_SOURCE_CLIENT_ID: CLIENT.id, JIRA_SOURCE_CLIENT_SECRET: CLIENT.secret };
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env });
    other = await bootApi({ schema: schema.name, googleUrl: google.url, env });
    const endpoints = { authorizationEndpoint: `${fake.origin}/authorize`, tokenEndpoint: fake.tokenEndpoint };
    for (const app of [api, other]) {
      const registered = underTest(real, { sourceType: JIRA_UNDER_TEST, normalized, endpoints });
      app.app.get(SourceRegistry).register({ ...registered, extractor: stamped(real.extractor as CensusExtractor<JiraConfig, JiraRaw>) } as SourcePlugin);
    }
    // The first read after connect is a queued job, and nothing consumes the queue until a worker is started.
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 120_000);

  beforeEach(() => {
    fake.reset();
    normalized.clear();
    seed(fake);
  });

  afterAll(async () => {
    atlassian.host = "";
    await other?.close();
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  // ── Harness: fathom.test.ts's browser, trimmed ─────────────────────────────────────────────────

  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const id = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: `jira-e2e-${id}`, email: `jira-e2e-${id}@example.com` } });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, redirect: "manual", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  const flowCookieOf = (response: Response): string => {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "";
      if (pair.startsWith("session_connect=") && !pair.endsWith("=")) return pair;
    }
    throw new Error("the response set no session_connect cookie");
  };

  interface Flow {
    readonly connectionId: string;
    readonly authorizeUrl: string;
    readonly cookie: string;
  }

  const startConnect = async (fixture: TestAccountFixture, sourceType = JIRA_UNDER_TEST): Promise<Flow> => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
      source_type: sourceType,
      config: {},
    });
    expect(response.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await response.json());
    return { connectionId: body.connection_id, authorizeUrl: body.authorize_url, cookie: flowCookieOf(response) };
  };

  /** The consent clicked through, then the real callback. Answers where the callback sent the browser. */
  const travel = async (flow: Flow): Promise<string | null> => {
    const consent = await fetch(flow.authorizeUrl, { redirect: "manual" });
    expect(consent.status).toBe(302);
    const landed = new URL(consent.headers.get("location") ?? "");
    expect(`${landed.origin}${landed.pathname}`).toBe(`${TEST_PUBLIC_ORIGIN}/api/oauth/callback`);
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, { redirect: "manual", headers: { cookie: flow.cookie } });
    expect(callback.status).toBe(302);
    return callback.headers.get("location");
  };

  const connect = async (fixture: TestAccountFixture): Promise<string> => {
    const flow = await startConnect(fixture);
    expect(await travel(flow)).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
    // The first read the connect queued, so nothing after this races it.
    await readsSettled(api.queuePrefix);
    return flow.connectionId;
  };

  const connectionRow = async (connectionId: string) =>
    (
      await schema.query<{ state: string; provider_account_id: string | null; path_name: string | null; account_label: string | null }>(
        "select state, provider_account_id, path_name, account_label from connections where id = $1",
        [connectionId],
      )
    ).rows[0];

  const connectionsIn = async (fixture: TestAccountFixture): Promise<number> =>
    (await schema.query("select 1 from connections where vault_id = $1", [fixture.scope.vaultId])).rows.length;

  /** One read, seven hours after the last: the pulse is the demand, the refresh is the read. */
  const read = async (fixture: TestAccountFixture): Promise<{ readonly failedReads: number }> => {
    clockMs += 7 * HOURS;
    const at = new Date(clockMs);
    await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, at);
    const outcome = await readVault(api.app.get(RefreshService), fixture.scope, at);
    if (outcome.kind !== "refreshed") throw new Error(`the refresh did not run: ${outcome.kind}`);
    expect(outcome.connections).toBe(1);
    return outcome;
  };

  const manifestOf = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const pathsOf = (page: ManifestPage): string[] => page.items.map((item) => item.path).sort();

  const download = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status, path).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };

  const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

  // ── 1. Connecting ──────────────────────────────────────────────────────────────────────────────

  describe("connecting through Atlassian's consent and the real callback", () => {
    it("connects on /me's account_id, under the typed name, shows no account, and is read-only on the Account screen", async () => {
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      expect(await connectionRow(connectionId)).toEqual({
        state: "active",
        provider_account_id: ACCOUNT,
        path_name: ACCOUNT_NAME,
        account_label: ACCOUNT_NAME,
      });
      // `/me` was asked with the fresh token, through the budgeted transport.
      expect(fake.requests.filter((request) => request.pathname === "/me").map((request) => request.status)).toEqual([200]);
      // The client went in the form body, Atlassian's default.
      expect(fake.doorkeeper.tokenRequests.at(-1)).toMatchObject({ grant_type: "authorization_code", client_id: CLIENT.id, client_secret: CLIENT.secret });

      const cards = dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).connections;
      expect(cards.find((card) => card.id === connectionId)).toMatchObject({ source_name: "Jira", account_label: ACCOUNT_NAME });
    }, 60_000);

    it("sends the real Jira plugin's consent URL audience, prompt=consent and the scope list", async () => {
      // The shipped declaration under the shipped key; not followed — `auth.atlassian.com` is not reachable.
      const fixture = await enrol();

      const url = new URL((await startConnect(fixture, JIRA_SOURCE_TYPE)).authorizeUrl);

      expect(`${url.origin}${url.pathname}`).toBe("https://auth.atlassian.com/authorize");
      expect(url.searchParams.get("audience")).toBe("api.atlassian.com");
      expect(url.searchParams.get("prompt")).toBe("consent");
      expect(url.searchParams.get("client_id")).toBe(CLIENT.id);
      expect(url.searchParams.get("scope")?.split(" ")).toEqual([
        "offline_access",
        "read:jira-user",
        "read:jira-work",
        "read:workflow:jira",
        "read:application-role:jira",
        "read:avatar:jira",
        "read:group:jira",
        "read:issue-type:jira",
        "read:issue-type-hierarchy:jira",
        "read:project:jira",
        "read:project-category:jira",
        "read:project-version:jira",
        "read:project.component:jira",
        "read:project.property:jira",
        "read:user:jira",
        "read:me",
      ]);
    }, 60_000);

    it("⚠ fails closed on a /me with no account_id — provider_error, nothing stored", async () => {
      const fixture = await enrol();
      const flow = await startConnect(fixture);
      fake.accountId = undefined;

      expect(await travel(flow)).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=provider_error`);

      expect(await api.app.get(CredentialStore).open(fixture.scope, flow.connectionId)).toBeUndefined();
      expect(await connectionsIn(fixture)).toBe(0);
    }, 60_000);
  });

  // ── 3. Disconnecting ───────────────────────────────────────────────────────────────────────────

  describe("disconnecting", () => {
    it("deletes the credential and the files, and points at Atlassian's apps page", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await read(fixture);
      expect(pathsOf(await manifestOf(fixture))).toEqual(EVERY_PATH);

      const response = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);

      expect(response.status).toBe(200);
      const body = disconnectResponseSchema.parse(await response.json());
      expect(body.connection.state).toBe("disconnected");
      // Atlassian has no revocation endpoint: the grant stays until the person removes it there.
      expect(body.provider_grant_remains).toBe(true);
      expect(body.provider_permissions_url).toBe("https://id.atlassian.com/manage-profile/apps");
      expect(await api.app.get(CredentialStore).open(fixture.scope, connectionId)).toBeUndefined();
      expect((await manifestOf(fixture)).items).toEqual([]);
    }, 180_000);
  });
});

/** Two sites whose project and issue ids overlap; two projects on acme, one on globex. */
function seed(fake: FakeAtlassian): void {
  fake.addSite(ACME);
  fake.addSite(GLOBEX);
  fake.addProject({ cloudId: ACME.cloudId, id: "10000", key: "WEB", name: "Website" });
  fake.addProject({ cloudId: ACME.cloudId, id: "10010", key: "DOC", name: "Docs" });
  fake.addProject({ cloudId: GLOBEX.cloudId, id: "10000", key: "OPS", name: "Operations" });
  const at = "2026-09-14T10:02:00.000+0000";
  fake.addIssue({
    cloudId: ACME.cloudId,
    projectId: "10000",
    id: "10001",
    key: "WEB-1",
    summary: "Login fails on Safari",
    description: ["Safari 18 shows a blank page after sign-in."],
    status: "In Progress",
    issueType: "Bug",
    created: at,
    updated: at,
    comments: [{ author: "Ada Invented", created: at, text: "A cookie flag is missing." }],
  });
  fake.addIssue({ cloudId: ACME.cloudId, projectId: "10000", id: "10002", key: "WEB-2", summary: "Dark mode for settings", created: at, updated: at });
  fake.addIssue({ cloudId: ACME.cloudId, projectId: "10010", id: "10011", key: "DOC-1", summary: "Write the install guide", created: at, updated: at });
  fake.addIssue({ cloudId: GLOBEX.cloudId, projectId: "10000", id: "10001", key: "OPS-1", summary: "Rotate the backup keys", created: at, updated: at });
}
