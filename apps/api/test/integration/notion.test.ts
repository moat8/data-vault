import { createHash } from "node:crypto";
import {
  createConnectionResponseSchema,
  dashboardConnectionsResponseSchema,
  disconnectResponseSchema,
} from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineNotionSource } from "../../src/modules/ingestion/sources/notion/notion.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { airweaveBackendDir } from "../support/airweave-fork.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeNotion, startFakeNotion } from "../support/fake-notion.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

/**
 * **Notion, end to end: connect through Notion's consent and the real callback → read → export →
 * Manifest → Delivery Buffer → a Device's disk → a narrowed pick → an un-shared page → disconnect**.
 *
 * The connect is the real `POST /api/dashboard/connections` → the fake's `/v1/oauth/authorize` → the
 * real `/api/oauth/callback`, whose code exchange carries the client **only as HTTP Basic** (the fake
 * refuses anything else) and whose `providerAccount` is the shipped plugin's, read off the token
 * response. The read is `RefreshService` → `SourceRuntime` → a real worker running the fork's
 * `NotionSource`; the bytes a Device receives are the Delivery Buffer's. Only Notion is fake — read
 * `support/fake-notion.ts`'s header for what that leaves unproven.
 *
 * ## What this file holds that the others do not
 *
 * `notion-read.test.ts` seeds its Connections past the consent and asserts Manifest rows: goldens,
 * every refusal Notion answers, the re-send, the picker's corners. Nothing here repeats them. Here:
 * the consent and its refusals, a Device's bytes, a pick saved through the dashboard's own route, an
 * un-shared page leaving the Device, disconnect. Notion is access-only, so no renewal.
 *
 * ## The overrides — `support/vendored-under-test.ts`'s three
 *
 * The transport sends `api.notion.com` to the fake; the plugin is registered again as
 * `notion_under_test` with the fake's authorize and token endpoints (the code exchange POSTs with
 * global `fetch`), keeping its client key, `owner: user` and Basic client auth; the pacing is lifted.
 *
 * Reads are driven at a clock this file moves two hours per read — Notion's one-hour floor is real
 * here — as `jira.test.ts` does.
 */

const notionHost = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "api.notion.com", notionHost) };
});

const NOTION_UNDER_TEST = "notion_under_test";
const WORKSPACE = "3c1e0000-0000-4000-8000-00000000e2e0";
const GRANTING_USER = "0a0e0000-0000-4000-8000-00000000e2e1";
/** Another member of the same workspace. */
const COLLEAGUE = "0a0e0000-0000-4000-8000-00000000e2e2";
const CLIENT = { id: "notion-end-to-end-client", secret: "notion-end-to-end-secret" };
/**
 * **The workspace's own name, as Notion's token response gives it**. It was `TYPED_NAME` — the name the connect form asked a person to invent — and Notion
 * names its own account, so nothing is asked and nothing typed: this is the card's second line *and*
 * the readable half of the account folder, frozen at connect.
 */
const WORKSPACE_NAME = "Invented Workspace";
const HOURS = 60 * 60 * 1000;

const ID = {
  roadmap: "d0000000-0000-4000-8000-00000000e201",
  importer: "a0000000-0000-4000-8000-00000000e211",
  handbook: "a0000000-0000-4000-8000-00000000e221",
  onboarding: "a0000000-0000-4000-8000-00000000e222",
  firstWeek: "a0000000-0000-4000-8000-00000000e223",
  notes: "a0000000-0000-4000-8000-00000000e231",
};

const ROOT = `notion/${WORKSPACE_NAME}__${WORKSPACE}`;
const P = {
  roadmap: `${ROOT}/database/Roadmap__${ID.roadmap}.md`,
  importer: `${ROOT}/page/Ship the importer__${ID.importer}.md`,
  handbook: `${ROOT}/page/Team Handbook__${ID.handbook}.md`,
  onboarding: `${ROOT}/page/Onboarding__${ID.onboarding}.md`,
  firstWeek: `${ROOT}/page/First week__${ID.firstWeek}.md`,
  notes: `${ROOT}/page/Old notes__${ID.notes}.md`,
};
const EVERY_PATH = Object.values(P).sort();

const FORK = airweaveBackendDir();
const describeNotion: typeof describe.skip = FORK === undefined ? describe.skip : describeIntegration;

interface ManifestPage {
  readonly items: { readonly path: string; readonly content_hash: string; readonly size_bytes: number }[];
  readonly manifest_version: string;
}

describeNotion("Notion, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeNotion;
  let api: TestApi;
  const normalized = new Map<string, VaultFile>();
  let clockMs = Date.now();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeNotion({
      clientId: CLIENT.id,
      clientSecret: CLIENT.secret,
      workspaceId: WORKSPACE,
      workspaceName: "Invented Workspace",
      userId: GRANTING_USER,
    });
    notionHost.host = fake.host;
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { NOTION_SOURCE_CLIENT_ID: CLIENT.id, NOTION_SOURCE_CLIENT_SECRET: CLIENT.secret, AIRWEAVE_BACKEND_DIR: FORK },
    });
    const real = defineNotionSource({ backendDir: FORK ?? "" });
    api.app.get(SourceRegistry).register(
      underTest(real, {
        sourceType: NOTION_UNDER_TEST,
        normalized,
        endpoints: { authorizationEndpoint: `${fake.origin}/v1/oauth/authorize`, tokenEndpoint: fake.tokenEndpoint },
      }),
    );
  }, 120_000);

  beforeEach(() => {
    fake.reset();
    normalized.clear();
    seed(fake);
  });

  afterAll(async () => {
    notionHost.host = "";
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  // ── Harness: fathom.test.ts's browser, trimmed ─────────────────────────────────────────────────

  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const id = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: `notion-e2e-${id}`, email: `notion-e2e-${id}@example.com` } });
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

  const startConnect = async (fixture: TestAccountFixture): Promise<Flow> => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
      source_type: NOTION_UNDER_TEST,
      config: {},
    });
    expect(response.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await response.json());
    return { connectionId: body.connection_id, authorizeUrl: body.authorize_url, cookie: flowCookieOf(response) };
  };

  const startReauthorize = async (fixture: TestAccountFixture, connectionId: string): Promise<Flow> => {
    const response = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/reauthorize`);
    expect(response.status).toBe(200);
    const { authorize_url: authorizeUrl } = (await response.json()) as { authorize_url: string };
    return { connectionId, authorizeUrl, cookie: flowCookieOf(response) };
  };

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
    return flow.connectionId;
  };

  const connectionRow = async (connectionId: string) =>
    (
      await schema.query<{ state: string; provider_account_id: string | null; path_name: string | null; account_label: string | null }>(
        "select state, provider_account_id, path_name, account_label from connections where id = $1",
        [connectionId],
      )
    ).rows[0];

  const storedAccessToken = async (fixture: TestAccountFixture, connectionId: string): Promise<string | undefined> => {
    const stored = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
    return stored && (JSON.parse(revealSourceSecret(stored)) as { accessToken: string }).accessToken;
  };

  const read = async (fixture: TestAccountFixture): Promise<{ readonly failedReads: number }> => {
    clockMs += 2 * HOURS;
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

  describe("connecting through Notion's consent and the real callback", () => {
    it("⚠ exchanges the code with the client as Basic and no form secret, and connects the workspace under its own name", async () => {
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      // The fake refuses a form-borne client, so connecting at all is half the proof; the request is the other half.
      const exchanges = fake.requests.filter((request) => request.pathname === "/v1/oauth/token");
      expect(exchanges).toHaveLength(1);
      const [exchange] = exchanges;
      expect(exchange?.authorization).toBe(`Basic ${Buffer.from(`${CLIENT.id}:${CLIENT.secret}`).toString("base64")}`);
      const form = new URLSearchParams(exchange?.body);
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.has("client_secret")).toBe(false);
      expect(form.has("client_id")).toBe(false);
      expect(exchange?.status).toBe(200);

      // ⚠ The workspace, off the token response — no API call to identify it. And with it
      // its **name**, into both columns.
      expect(await connectionRow(connectionId)).toEqual({
        state: "active",
        provider_account_id: WORKSPACE,
        path_name: WORKSPACE_NAME,
        account_label: WORKSPACE_NAME,
      });
      const cards = dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).connections;
      expect(cards.find((card) => card.id === connectionId)).toMatchObject({ source_name: "Notion", account_label: WORKSPACE_NAME });
    }, 60_000);

    it("⚠⚠ refuses another member's grant of the same workspace on reconnect as different_account, and the Manifest does not move", async () => {
      // A colleague sees different private pages: installed, their token would make the person's
      // own pages look deleted, and reconciliation would take them off the Device.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      expect(await read(fixture)).toMatchObject({ failedReads: 0 });
      const before = await manifestOf(fixture);
      expect(pathsOf(before)).toEqual(EVERY_PATH);
      const token = await storedAccessToken(fixture, connectionId);

      const flow = await startReauthorize(fixture, connectionId);
      fake.userId = COLLEAGUE;

      expect(await travel(flow)).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=failed&reason=different_account&vault=${fixture.scope.vaultId}`);
      expect(await connectionRow(connectionId)).toMatchObject({ state: "active", provider_account_id: WORKSPACE });
      expect(await storedAccessToken(fixture, connectionId)).toBe(token);
      expect(await manifestOf(fixture)).toEqual(before);
    }, 180_000);

    it("⚠ a workspace renamed at Notion shows its new name after a reconnect, and moves no file", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      expect(await read(fixture)).toMatchObject({ failedReads: 0 });
      const before = await manifestOf(fixture);
      expect(pathsOf(before)).toEqual(EVERY_PATH);
      const roadmapBefore = await download(fixture, P.roadmap);
      expect(await connectionRow(connectionId)).toEqual({
        state: "active",
        provider_account_id: WORKSPACE,
        path_name: WORKSPACE_NAME,
        account_label: WORKSPACE_NAME,
      });

      const RENAMED_WORKSPACE = "Renamed Workspace";
      const flow = await startReauthorize(fixture, connectionId);
      fake.workspaceName = RENAMED_WORKSPACE;

      expect(await travel(flow)).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);

      // ⚠ The card's second line follows the rename; the folder segment does not. `path_name` — the value every Vault path for this Connection is
      // built from — is the exact string it was before the reconnect, not merely "similar".
      expect(await connectionRow(connectionId)).toEqual({
        state: "active",
        provider_account_id: WORKSPACE,
        path_name: WORKSPACE_NAME,
        account_label: RENAMED_WORKSPACE,
      });
      const cards = dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).connections;
      expect(cards.find((card) => card.id === connectionId)).toMatchObject({ source_name: "Notion", account_label: RENAMED_WORKSPACE });

      // Not one file moved: the same Manifest rows, at the same paths under the frozen folder name,
      // and the same bytes on a fresh download — "the folder does not move" proven by reach, not by
      // reading a column.
      expect(await manifestOf(fixture)).toEqual(before);
      expect(P.roadmap.startsWith(`notion/${WORKSPACE_NAME}__${WORKSPACE}/`)).toBe(true);
      expect(await download(fixture, P.roadmap)).toEqual(roadmapBefore);
    }, 180_000);
  });
});

/** A database with a row; a page with a sub-page that has its own; a page to un-share. */
function seed(fake: FakeNotion): void {
  const edited = "2026-09-14T10:02:00.000Z";
  fake.addDatabase({
    id: ID.roadmap,
    title: "Roadmap",
    lastEdited: edited,
    properties: { Status: { id: "st", name: "Status", type: "select", select: { options: [{ name: "Now" }] } } },
  });
  fake.addPage({
    id: ID.importer,
    title: "Ship the importer",
    parent: { databaseId: ID.roadmap },
    lastEdited: edited,
    properties: { Status: { id: "st", type: "select", select: { name: "Now" } } },
  });
  fake.addPage({
    id: ID.handbook,
    title: "Team Handbook",
    lastEdited: edited,
    blocks: [
      { id: "b0000000-0000-4000-8000-00000000e221", type: "paragraph", text: "Keep it short." },
      { id: ID.onboarding, type: "child_page", text: "Onboarding" },
    ],
  });
  fake.addPage({
    id: ID.onboarding,
    title: "Onboarding",
    parent: { pageId: ID.handbook },
    lastEdited: edited,
    blocks: [{ id: ID.firstWeek, type: "child_page", text: "First week" }],
  });
  fake.addPage({
    id: ID.firstWeek,
    title: "First week",
    parent: { pageId: ID.onboarding },
    lastEdited: edited,
    blocks: [{ id: "b0000000-0000-4000-8000-00000000e223", type: "paragraph", text: "Laptop and accounts." }],
  });
  fake.addPage({
    id: ID.notes,
    title: "Old notes",
    lastEdited: edited,
    blocks: [{ id: "b0000000-0000-4000-8000-00000000e231", type: "paragraph", text: "Nothing here matters now." }],
  });
}
