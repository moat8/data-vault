import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineNotionSource } from "../../src/modules/ingestion/sources/notion/notion.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { airweaveBackendDir } from "../support/airweave-fork.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  type FakeNotion,
  type FakeNotionRequest,
  NOTION_BLOCK_GONE,
  NOTION_CURSOR_INVALID,
  NOTION_LINKED_DATABASE,
  NOTION_MULTI_SOURCE_DATABASE,
  NOTION_UNSUPPORTED_BLOCK,
  startFakeNotion,
} from "../support/fake-notion.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

/**
 * **Notion through the real runtime, a real worker and the fork's `NotionSource`, against a fake
 * Notion**.
 *
 * `RefreshService` → `SourceRuntime` → the budgeted transport → the worker channel → the fork's
 * Notion walk → the Vendored Normalizer → the `Exporter` → reconciliation, on real Postgres. Only
 * Notion is fake, and the fork is the one `MOAT8_AIRWEAVE_BACKEND` names (skipped without one).
 *
 * ## The overrides, and why none of them is cheating — `support/vendored-under-test.ts`, for `api.notion.com`
 *
 * 1. ⚠ **The network, not the plugin, is pointed at the fake.** The fork's URLs are hard-coded
 *    `https://api.notion.com/…`, so `FetchHttpTransport` is swapped, in this file only, for one that
 *    sends a request for `api.notion.com` to the fake's loopback port. The allowlist, the budget and
 *    the credential all still see the real host.
 * 2. **The plugin is registered a second time under its own key**, to lift its pacing (a hundred
 *    times Notion's refill, on the real lane key) and to keep the files its Normalizer made. No
 *    renewal happens — the grant is access-only — so the token endpoint is left as it is.
 *
 * Every read is two hours after the last: `minReadInterval`'s one-hour floor is real here too.
 *
 * ## ⚠ What "the read goes on" is observed as
 *
 * The fork swallows every one of Notion's refusals below (`except Exception` around each block walk,
 * database and page). What decides the read is the worker's ledger with the `notion` row's content
 * calls: a refusal on a content call's first page is not recorded, one on a continuation
 * is. So each case asserts the Vault: what landed, and whether a page removed in the same read left.
 */

const notionHost = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "api.notion.com", notionHost) };
});

const NOTION_UNDER_TEST = "notion_under_test";
const WORKSPACE = "3c1e0000-0000-4000-8000-00000000a1b2";
const GRANTING_USER = "0a0e0000-0000-4000-8000-0000000000ad";
const CLIENT = { id: "notion-under-test-client", secret: "notion-under-test-secret" };
const T0 = Date.parse("2026-09-16T08:00:00Z");
const HOURS = 60 * 60 * 1000;

/** The corpus's ids — dashed UUIDs, as Notion's API returns them. */
const ID = {
  roadmap: "d0000000-0000-4000-8000-000000000001",
  importer: "a0000000-0000-4000-8000-000000000011",
  guide: "a0000000-0000-4000-8000-000000000012",
  handbook: "a0000000-0000-4000-8000-000000000021",
  onboarding: "a0000000-0000-4000-8000-000000000022",
  tasks: "d0000000-0000-4000-8000-000000000002",
  laptop: "a0000000-0000-4000-8000-000000000023",
  notes: "a0000000-0000-4000-8000-000000000031",
  untitled: "a0000000-0000-4000-8000-000000000041",
  pipelines: "d0000000-0000-4000-8000-000000000003",
};

const FORK = airweaveBackendDir();
const describeNotion: typeof describe.skip = FORK === undefined ? describe.skip : describeIntegration;

describeNotion("Notion: a read lands every page and database, and fails without retiring", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeNotion;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  /** Every file the Normalizer produced, latest by path — what the Manifest's hashes are held to. */
  const normalized = new Map<string, VaultFile>();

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
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    const real = defineNotionSource({ backendDir: FORK ?? "" });
    api.app.get(SourceRegistry).register(underTest(real, { sourceType: NOTION_UNDER_TEST, normalized }));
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

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
  }

  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `notion-${newUuidV7()}`, email: `notion-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: NOTION_UNDER_TEST, typedName: "Notion 1", config: {} });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: WORKSPACE,
      accountName: null,
      nameEntersPath: { orElse: "Notion" },
      credentialOwnerId: GRANTING_USER,
      credential: { kind: "oauth2-access-only", secret: JSON.stringify({ accessToken: fake.grant() }) },
    });
    return { scope: account.scope, connectionId: created.id };
  };

  /**
   * **A pick, saved the production way**, `jira-read.test.ts`'s
   * precedent: the config bag `ConnectService` writes, `forceFullNextRead` and all — reached through
   * the repository directly, since these tests are about the read and not about the save.
   */
  const pick = async (fixture: Fixture, selection: readonly string[], atMs: number): Promise<void> => {
    await new ConnectionsRepository(schema.db).updateConfig(
      fixture.scope,
      fixture.connectionId,
      { selection },
      { forceFullNextRead: true, invalidateCursor: false, at: new Date(atMs) },
    );
  };

  const readAt = async (fixture: Fixture, atMs: number): Promise<{ failedReads: number }> => {
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    const outcome = await readVault(refresh, fixture.scope, at);
    expect(outcome).toMatchObject({ kind: "refreshed", connections: 1, skippedByInterval: 0 });
    return outcome as { failedReads: number };
  };

  interface ManifestRow {
    readonly source_object_id: string;
    readonly path: string;
    readonly content_hash: string | null;
  }

  const rowsOf = async (scope: VaultScope): Promise<ManifestRow[]> => {
    const { rows } = await schema.query<ManifestRow>(
      "select source_object_id, path, content_hash from manifest_files where vault_id = $1 order by path",
      [scope.vaultId],
    );
    return rows;
  };

  const pathsOf = async (scope: VaultScope): Promise<string[]> => (await rowsOf(scope)).map((row) => row.path);

  /** How many reads reached Notion: each one starts by searching for databases. */
  const readsStarted = (): number =>
    fake.requests.filter(
      (request) => request.pathname === "/v1/search" && request.body.includes('"database"') && !request.body.includes("start_cursor"),
    ).length;

  const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
  const text = (path: string): string => new TextDecoder().decode(normalized.get(path)?.content);

  const childrenOf = (id: string) => (request: FakeNotionRequest) => request.pathname === `/v1/blocks/${id}/children`;
  const databaseCall = (id: string) => (request: FakeNotionRequest) => request.pathname.startsWith(`/v1/databases/${id}`);

  const ROOT = `notion/Notion 1__${WORKSPACE}`;
  const P = {
    roadmap: `${ROOT}/database/Roadmap__${ID.roadmap}.md`,
    tasks: `${ROOT}/database/Tasks__${ID.tasks}.md`,
    handbook: `${ROOT}/page/Team Handbook__${ID.handbook}.md`,
    importer: `${ROOT}/page/Ship the importer__${ID.importer}.md`,
    guide: `${ROOT}/page/Write the guide__${ID.guide}.md`,
    laptop: `${ROOT}/page/Order a laptop__${ID.laptop}.md`,
    notes: `${ROOT}/page/Old notes__${ID.notes}.md`,
    onboarding: `${ROOT}/page/Onboarding__${ID.onboarding}.md`,
    untitled: `${ROOT}/page/Untitled__${ID.untitled}.md`,
  };
  const EVERY_PATH = Object.values(P).sort();

  it("lands every page and database, rows with their values beside their body, byte for byte the Normalizer's", async () => {
    const fixture = await aConnectedVault();
    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    const rows = await rowsOf(fixture.scope);
    expect(rows.map((row) => row.path)).toEqual(EVERY_PATH);
    expect(rows.map((row) => row.source_object_id)).toContain(ID.handbook);
    for (const row of rows) expect(row.content_hash, row.path).toBe(sha256(normalized.get(row.path)?.content ?? ""));

    // A page with nested blocks, a database row
    // with its values, a database with its schema.
    expect(text(P.handbook)).toBe(HANDBOOK_GOLDEN);
    expect(text(P.importer)).toBe(IMPORTER_GOLDEN);
    expect(text(P.roadmap)).toBe(ROADMAP_GOLDEN);
    expect(text(P.onboarding)).toContain("- **Path:** Team Handbook");
    // Handbook's blocks were read in two pages, the second a continuation.
    expect(fake.requests.filter(childrenOf(ID.handbook)).map((request) => request.query.start_cursor)).toEqual([
      undefined,
      "cursor-3",
    ]);
  }, 120_000);

  it("⚠ lands pages whose unsupported block, linked database or gone block Notion refuses, and keeps the permit", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);

    fake.appendBlocks(ID.handbook, [{ id: "b1000000-0000-4000-8000-0000000000e1", type: "unsupported" }]);
    fake.appendBlocks("b1000000-0000-4000-8000-0000000000e1", [{ id: "b1000000-0000-4000-8000-0000000000e2", type: "paragraph", text: "x" }]);
    fake.appendBlocks(ID.onboarding, [{ id: "b1000000-0000-4000-8000-0000000000e3", type: "child_database", text: "Linked view" }]);
    fake.appendBlocks(ID.importer, [{ id: "b1000000-0000-4000-8000-0000000000e4", type: "toggle", text: "Details" }]);
    fake.appendBlocks("b1000000-0000-4000-8000-0000000000e4", [{ id: "b1000000-0000-4000-8000-0000000000e5", type: "paragraph", text: "y" }]);
    fake.answer(childrenOf("b1000000-0000-4000-8000-0000000000e1"), NOTION_UNSUPPORTED_BLOCK);
    fake.answer(databaseCall("b1000000-0000-4000-8000-0000000000e3"), NOTION_LINKED_DATABASE);
    fake.answer(childrenOf("b1000000-0000-4000-8000-0000000000e4"), NOTION_BLOCK_GONE);
    // Listed by search, refused on its retrieve: the page cannot be read, so it is not in this read.
    fake.answer((request) => request.pathname === `/v1/pages/${ID.untitled}`, NOTION_BLOCK_GONE);
    fake.unshare(ID.notes);

    expect(await readAt(fixture, T0 + 2 * HOURS)).toMatchObject({ failedReads: 0 });

    // The refusals cost what they refused, not the read's right to delete: Old notes, and the page
    // whose retrieve was refused, left in the same read.
    expect(await pathsOf(fixture.scope)).toEqual(EVERY_PATH.filter((path) => path !== P.notes && path !== P.untitled));
    expect(text(P.handbook)).toContain("*[Unsupported block type]*");
    expect(text(P.handbook)).toContain("Keep it short.");
    expect(text(P.onboarding)).toContain("🗃️ **[Linked view]** (Child Database)");
    expect(text(P.onboarding)).toContain("Day one: accounts.");
    expect(text(P.importer)).toContain("Details");
    expect(text(P.importer)).toContain("- **Properties Text:** Status: Now");
    // Each refusal was met, and met once.
    const statuses = (match: (request: FakeNotionRequest) => boolean) => fake.requests.filter(match).map((request) => request.status);
    expect(statuses(childrenOf("b1000000-0000-4000-8000-0000000000e1"))).toEqual([400]);
    expect(statuses(databaseCall("b1000000-0000-4000-8000-0000000000e3"))).toEqual([400]);
    expect(statuses(childrenOf("b1000000-0000-4000-8000-0000000000e4"))).toEqual([404]);
    // Read whole on the first read, refused on this one.
    expect(statuses((request) => request.pathname === `/v1/pages/${ID.untitled}`)).toEqual([200, 404]);
  }, 120_000);

  it("⚠ leaves out a multi-source database's rows when its query answers 400, and the read goes on", async () => {
    fake.addDatabase({ id: ID.pipelines, title: "Pipelines", lastEdited: "2026-09-10T09:00:00.000Z" });
    fake.addPage({
      id: "a0000000-0000-4000-8000-000000000051",
      title: "Nightly build",
      parent: { databaseId: ID.pipelines },
      lastEdited: "2026-09-10T09:00:00.000Z",
    });
    // The retrieve is left to answer, so the query is
    // reached and its refusal is the one the ledger must not record.
    const pipelinesQuery = (request: FakeNotionRequest) => request.pathname === `/v1/databases/${ID.pipelines}/query`;
    fake.answer(pipelinesQuery, NOTION_MULTI_SOURCE_DATABASE);
    const fixture = await aConnectedVault();

    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    // Databases are read before pages, so every page landing is the read having gone on past it. The
    // database itself lands, with its schema; its row does not.
    const pipelines = `${ROOT}/database/Pipelines__${ID.pipelines}.md`;
    expect(await pathsOf(fixture.scope)).toEqual([...EVERY_PATH, pipelines].sort());
    expect(fake.requests.filter(pipelinesQuery).map((request) => request.status)).toEqual([400]);

    // And it did not cost the permit: a page removed at Notion leaves on the next read.
    fake.unshare(ID.notes);
    expect(await readAt(fixture, T0 + 2 * HOURS)).toMatchObject({ failedReads: 0 });
    expect(await pathsOf(fixture.scope)).toEqual([...EVERY_PATH, pipelines].sort().filter((path) => path !== P.notes));
  }, 120_000);

  it("⚠ fails a read whose block-children continuation answers start_cursor invalid, and retires nothing", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture.scope);

    fake.unshare(ID.notes);
    fake.answer((request) => childrenOf(ID.handbook)(request) && request.query.start_cursor !== undefined, NOTION_CURSOR_INVALID);
    const started = readsStarted();
    expect(await readAt(fixture, T0 + 2 * HOURS)).toMatchObject({ failedReads: 1 });

    // `fatal`, read once; and the half-read Handbook did not land as a whole one.
    expect(readsStarted() - started).toBe(1);
    expect(await rowsOf(fixture.scope)).toEqual(before);
  }, 240_000);

  it("retires a page un-shared at Notion on the next read", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);

    fake.unshare(ID.notes);
    expect(await readAt(fixture, T0 + 2 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(await pathsOf(fixture.scope)).toEqual(EVERY_PATH.filter((path) => path !== P.notes));
  }, 120_000);

  it("re-sends a page's blocks after one 502, and the page lands whole", async () => {
    const fixture = await aConnectedVault();
    fake.answer(childrenOf(ID.handbook), { status: 502, body: { object: "error", status: 502, code: "bad_gateway", message: "" } });

    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    expect(fake.requests.filter(childrenOf(ID.handbook)).map((request) => request.status)).toEqual([502, 200, 200]);
    expect(text(P.handbook)).toBe(HANDBOOK_GOLDEN);
    expect(await pathsOf(fixture.scope)).toEqual(EVERY_PATH);
  }, 120_000);

  // ── The picker  ───────────────────────────────────────────────────────

  it("picking a page reads it, its embedded database's rows and two levels of sub-pages, and nothing else; the rest leaves on that read", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);

    // A second level under Onboarding, so the recursion's depth is actually exercised.
    const weekTwo = "a0000000-0000-4000-8000-000000000024";
    fake.addPage({ id: weekTwo, title: "Onboarding continued", parent: { pageId: ID.onboarding }, lastEdited: "2026-09-14T10:02:00.000Z" });
    fake.appendBlocks(ID.onboarding, [{ id: weekTwo, type: "child_page", text: "Onboarding continued" }]);

    await pick(fixture, [`page:${ID.handbook}`], T0 + 2 * HOURS);
    expect(await readAt(fixture, T0 + 2 * HOURS)).toMatchObject({ failedReads: 0 });

    const weekTwoPath = `${ROOT}/page/Onboarding continued__${weekTwo}.md`;
    // Handbook itself, its embedded Tasks database and Tasks' one row, Onboarding and — two levels
    // down — Onboarding continued. Everything else (Roadmap and its rows, Old notes, Untitled) left.
    expect((await pathsOf(fixture.scope)).sort()).toEqual([P.handbook, P.onboarding, weekTwoPath, P.tasks, P.laptop].sort());
  }, 120_000);

});

describe("the fake Notion's token endpoint", () => {
  it("takes the client only as Basic, and answers the workspace, the owner and no expiry", async () => {
    const fake = await startFakeNotion({
      clientId: "id",
      clientSecret: "secret",
      workspaceId: WORKSPACE,
      workspaceName: "Invented Workspace",
      userId: "user-1",
    });
    try {
      const consent = await fetch(`${fake.origin}/v1/oauth/authorize?client_id=id&response_type=code&owner=user&redirect_uri=https://app.example/cb`, {
        redirect: "manual",
      });
      const code = new URL(consent.headers.get("location") ?? "").searchParams.get("code") ?? "";
      const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: "https://app.example/cb" });

      const asForm = await fetch(fake.tokenEndpoint, {
        method: "POST",
        body: new URLSearchParams({ ...Object.fromEntries(form), client_id: "id", client_secret: "secret" }),
      });
      expect(asForm.status).toBe(401);

      const basic = await fetch(fake.tokenEndpoint, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from("id:secret").toString("base64")}` },
        body: form,
      });
      expect(basic.status).toBe(200);
      const body = (await basic.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ workspace_id: WORKSPACE, workspace_name: "Invented Workspace", owner: { user: { id: "user-1" } } });
      expect(typeof body.refresh_token).toBe("string");
      expect(typeof body.bot_id).toBe("string");
      expect(body).not.toHaveProperty("expires_in");
    } finally {
      await fake.close();
    }
  });
});

/**
 * The fake's corpus: a database with two rows, a page with nested blocks, a sub-page and an inline
 * database, a page to un-share, and an untitled page. Three to a page of results, so the Handbook's
 * blocks take a continuation.
 */
function seed(fake: FakeNotion): void {
  fake.pageSize = 3;
  const edited = "2026-09-14T10:02:00.000Z";

  fake.addDatabase({
    id: ID.roadmap,
    title: "Roadmap",
    lastEdited: edited,
    properties: {
      Status: { id: "st", name: "Status", type: "select", select: { options: [{ name: "Now" }, { name: "Later" }] } },
      Due: { id: "du", name: "Due", type: "date", date: {} },
    },
  });
  fake.addPage({
    id: ID.importer,
    title: "Ship the importer",
    parent: { databaseId: ID.roadmap },
    lastEdited: edited,
    properties: {
      Status: { id: "st", type: "select", select: { name: "Now" } },
      Due: { id: "du", type: "date", date: { start: "2026-09-20", end: null } },
    },
    blocks: [{ id: "b0000000-0000-4000-8000-000000000011", type: "paragraph", text: "Row body." }],
  });
  fake.addPage({
    id: ID.guide,
    title: "Write the guide",
    parent: { databaseId: ID.roadmap },
    lastEdited: edited,
    properties: { Status: { id: "st", type: "select", select: { name: "Later" } }, Due: { id: "du", type: "date", date: null } },
  });

  fake.addPage({
    id: ID.handbook,
    title: "Team Handbook",
    lastEdited: edited,
    blocks: [
      { id: "b0000000-0000-4000-8000-000000000021", type: "heading_1", text: "Welcome" },
      { id: "b0000000-0000-4000-8000-000000000022", type: "paragraph", text: "Keep it short." },
      {
        id: "b0000000-0000-4000-8000-000000000023",
        type: "bulleted_list_item",
        text: "Tools",
        children: [{ id: "b0000000-0000-4000-8000-000000000024", type: "bulleted_list_item", text: "Editor" }],
      },
      // ⚠ Real Notion: a `child_page` block's own id *is* the page's id. `ID.tasks` below was already right.
      { id: ID.onboarding, type: "child_page", text: "Onboarding" },
      { id: ID.tasks, type: "child_database", text: "Tasks" },
    ],
  });
  fake.addPage({
    id: ID.onboarding,
    title: "Onboarding",
    parent: { pageId: ID.handbook },
    lastEdited: edited,
    blocks: [{ id: "b0000000-0000-4000-8000-000000000031", type: "paragraph", text: "Day one: accounts." }],
  });
  fake.addDatabase({
    id: ID.tasks,
    title: "Tasks",
    parent: { pageId: ID.handbook },
    lastEdited: edited,
    properties: { Done: { id: "dn", name: "Done", type: "checkbox", checkbox: {} } },
  });
  fake.addPage({
    id: ID.laptop,
    title: "Order a laptop",
    parent: { databaseId: ID.tasks },
    lastEdited: edited,
    properties: { Done: { id: "dn", type: "checkbox", checkbox: true } },
  });

  fake.addPage({
    id: ID.notes,
    title: "Old notes",
    lastEdited: edited,
    blocks: [{ id: "b0000000-0000-4000-8000-000000000041", type: "paragraph", text: "Nothing here matters now." }],
  });
  fake.addPage({ id: ID.untitled, title: "", lastEdited: edited });
}

const HANDBOOK_GOLDEN = `---
moat8_kind: page
moat8_source_type: notion
moat8_source_object_id: "${ID.handbook}"
moat8_title: "Team Handbook"
moat8_source_url: "https://www.notion.so/a0000000000040008000000000000021"
moat8_updated_at: "2026-09-14T10:02:00.000Z"
---
# Team Handbook

# Welcome

Keep it short.

- Tools

  - Editor

📄 **[Onboarding]** (Child Page)

🗃️ **[Tasks]** (Child Database)
`;

const IMPORTER_GOLDEN = `---
moat8_kind: page
moat8_source_type: notion
moat8_source_object_id: "${ID.importer}"
moat8_title: "Ship the importer"
moat8_source_url: "https://www.notion.so/a0000000000040008000000000000011"
moat8_updated_at: "2026-09-14T10:02:00.000Z"
---
# Ship the importer

- **Path:** Roadmap
- **Properties Text:** Status: Now | Due: 2026-09-20

Row body.
`;

const ROADMAP_GOLDEN = `---
moat8_kind: database
moat8_source_type: notion
moat8_source_object_id: "${ID.roadmap}"
moat8_title: "Roadmap"
moat8_source_url: "https://www.notion.so/d0000000000040008000000000000001"
moat8_updated_at: "2026-09-14T10:02:00.000Z"
---
# Roadmap

- **Properties Text:** Name (title) | Status (select) options: Now, Later | Due (date)
`;
