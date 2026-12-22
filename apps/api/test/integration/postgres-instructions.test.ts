import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientInfo, type LocalVault, claimLocalVault, createMoat8V1Backend, loadState, runPulseLoop } from "@moat8/client-core";
import { instructionsSnapshotSchema } from "@moat8/contract";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { SessionSqlTransport } from "../../src/modules/ingestion/sql-adapter.js";
import { parameterisedSql } from "../../src/modules/ingestion/sql-text.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { refreshWith, quickLadder } from "../support/bounded-refresh.js";
import { reconcileLive } from "../support/connection-fixture.js";
import { aCompletedPartialEnumeration, anObject } from "../support/enumeration.js";
import { useIntegrationSchema } from "../support/database.js";
import { CUSTOMER_GUARD_ALLOW, createCustomerDatabase, customerServerUrl, type CustomerDatabase } from "../support/customer-database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, postAsBrowser, putAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const { escapeIdentifier, escapeLiteral } = pg;

describeCustomerDatabase("PostgreSQL instruction catalogs through ingestion, Device HTTP and the shared client", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  let queries: MockInstance<SessionSqlTransport["query"]>;
  let copies: MockInstance<SessionSqlTransport["copyOut"]>;
  const customers: CustomerDatabase[] = [];
  const folders: string[] = [];
  const client: ClientInfo = { id: newUuidV7(), name: "PostgreSQL instructions", version: "9.9.9", platform: "test", kind: "cli" };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
  });
  beforeEach(async () => {
    customer = await database();
    // Pass-through observers only: every query and COPY reaches the real customer PostgreSQL.
    queries = vi.spyOn(SessionSqlTransport.prototype, "query");
    copies = vi.spyOn(SessionSqlTransport.prototype, "copyOut");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    api.resetRegistrationLimit();
    await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
    await Promise.all(customers.splice(0).map((database) => database.drop()));
  });
  afterAll(async () => { await api?.close(); await google?.close(); });

  async function database(): Promise<CustomerDatabase> {
    const database = await createCustomerDatabase();
    customers.push(database);
    await database.admin(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;
      CREATE TABLE public.orders (id int PRIMARY KEY, note text);
      INSERT INTO public.orders VALUES (1, ''), (2, NULL);
      COMMENT ON TABLE public.orders IS 'Customer orders';
      CREATE VIEW public.secret AS SELECT id FROM public.orders;
      COMMENT ON VIEW public.secret IS 'Hidden relation comment';
      GRANT USAGE ON SCHEMA public TO ${escapeIdentifier(database.user)};
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${escapeIdentifier(database.user)};`);
    return database;
  }

  function requests(): string[] {
    return queries.mock.calls.map(([statement]): string => {
      const { text } = parameterisedSql(statement);
      if (text.startsWith("SELECT current_user")) return "probe";
      if (text.includes("AS printed_sha")) return "census";
      if (text.includes("AS comment\nFROM")) return "readme";
      if (text.includes(" AS printed\nFROM")) return "resolve";
      if (text.includes(" AS sum\nFROM")) return "version";
      return "count";
    }).concat(copies.mock.calls.map(() => "copy"));
  }

  async function enrol(): Promise<TestAccountFixture> {
    const id = newUuidV7();
    api.resetRegistrationLimit();
    return createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
  }
  async function connect(fixture: TestAccountFixture, selection: string[] = [], database = customer): Promise<string> {
    const response = await postAsBrowser(api, "/api/dashboard/connections/database", fixture.browser, {
      source_type: "postgres", config: { selection, row_limit: 25 },
      database: { host: database.host, port: database.port, name: database.database, user: database.user, password: database.password, tls: { mode: "verify-full", ca: database.ca } },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json() as { connection_id: string }).connection_id;
  }
  async function ingest(fixture: TestAccountFixture, id: string): Promise<void> {
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    expect(await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date())).toEqual({ kind: "read" });
  }
  async function localVault(fixture: TestAccountFixture): Promise<LocalVault> {
    const path = await mkdtemp(join(tmpdir(), "moat8-postgres-instructions-"));
    folders.push(path);
    claimLocalVault(path, { vaultId: fixture.scope.vaultId, installId: client.id, clientKind: "cli" });
    return { vaultId: fixture.scope.vaultId, label: "PostgreSQL", path };
  }
  async function tick(fixture: TestAccountFixture, vault: LocalVault, token = fixture.accessToken, baseUrl = api.baseUrl): Promise<void> {
    const backend = createMoat8V1Backend({ baseUrl, maxRetries: 0 }).connect({ baseUrl, token, vaultId: fixture.scope.vaultId, client });
    const abort = new AbortController();
    await runPulseLoop(backend, vault, { signal: abort.signal, clock: { now: () => Date.now(), sleep: async () => { abort.abort(); } }, sync: { attempts: 1 } });
  }
  async function snapshot(fixture: TestAccountFixture) {
    const response = await fixture.client.get("/api/device/instructions");
    expect(response.status).toBe(200);
    return instructionsSnapshotSchema.parse(await response.json());
  }

  it("upgrades legacy database documentation after Buffer expiry without losing a real README relation", async () => {
    await customer.admin(`CREATE TABLE public.readme (id int PRIMARY KEY, body text);
      INSERT INTO public.readme VALUES (1, 'provider README content');
      COMMENT ON TABLE public.readme IS 'A real provider README relation';
      GRANT SELECT ON public.readme TO ${escapeIdentifier(customer.user)}`);
    const fixture = await enrol(); const id = await connect(fixture);
    await ingest(fixture, id);
    const { items } = await (await fixture.client.get("/api/device/manifest")).json() as { items: { path: string; kind: string }[] };
    const summary = items.find((item) => item.path.endsWith("/public.readme.md"))!.path;
    const csv = items.find((item) => item.path.endsWith("/public.readme.csv"))!.path;
    const legacy = anObject({ sourceType: "postgres", sourceObjectId: "README", kind: "postgresReadme",
      path: `${summary.split("/").slice(0, 2).join("/")}/README.md`, body: "legacy database reference", version: "legacy-catalog-version" });
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope,
      aCompletedPartialEnumeration(id, "incremental", [legacy]));
    await api.app.get(DeliveryBufferService).store(fixture.scope, legacy.contentHash!, Buffer.from("legacy database reference"));
    await schema.query("update connections set instruction_catalog_sealed=null,instruction_catalog_revision=null,cursor='legacy-quiescence' where id=$1", [id]);
    const vault = await localVault(fixture); await tick(fixture, vault);
    const summaryBefore = await readFile(join(vault.path, summary), "utf8");
    const csvBefore = await readFile(join(vault.path, csv), "utf8");
    expect(await readFile(join(vault.path, legacy.path), "utf8")).toBe("legacy database reference");
    await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
    await api.app.get(DeliveryBufferService).sweep(new Date());
    queries.mockClear(); copies.mockClear();
    await ingest(fixture, id);
    expect(requests().sort()).toEqual(["census", "version", "version", "version"].sort());
    await tick(fixture, vault);
    expect(await lstat(join(vault.path, legacy.path)).catch(() => null)).toBeNull();
    expect(await readFile(join(vault.path, summary), "utf8")).toBe(summaryBefore);
    expect(await readFile(join(vault.path, csv), "utf8")).toBe(csvBefore);
    expect(csvBefore).toContain("provider README content");
    expect(await readFile(join(vault.path, "postgres/AGENTS.md"), "utf8")).toContain("A real provider README relation");
    expect(Object.keys((await loadState(vault.path)).files)).toHaveLength(6);
    expect((await loadState(vault.path)).deliveryReport).toMatchObject({ listed: 6, written: 0, present: 6, missing: 0 });
  }, 60_000);

  it("delivers read-all catalog context without SQL on guide checks or fetching guides for row-only changes", async () => {
    const fixture = await enrol();
    const id = await connect(fixture);
    queries.mockClear();
    copies.mockClear();
    await ingest(fixture, id);
    expect(requests().sort()).toEqual(["census", "version", "version", "resolve", "resolve", "resolve", "resolve", "copy", "copy", "count", "count"].sort());
    const vault = await localVault(fixture);
    const http: string[] = [];
    const record = (request: IncomingMessage): void => { http.push(request.url ?? ""); };
    const server = api.app.getHttpServer() as Server;
    server.on("request", record);
    try {
      const sqlMark = requests().length;
      await tick(fixture, vault);
      const before = await snapshot(fixture);
      const guide = await readFile(join(vault.path, "postgres/AGENTS.md"), "utf8");
      expect(guide).toContain(`## Connection ${id}`);
      expect(guide).toContain("Customer orders");
      expect(guide).toContain("Hidden relation comment");
      expect(guide).toContain("First 25 rows");
      expect(guide).toContain(`${customer.host}:${customer.port}`);
      expect(guide).toContain(`login ${customer.user.replaceAll("_", "&#95;")}`);
      expect(guide).toContain("/public.orders.md)");
      expect(guide).not.toContain(customer.password);
      expect(await readFile(join(vault.path, "postgres/CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
      expect(requests()).toHaveLength(sqlMark);
      const fetches = http.filter((path) => path === "/api/device/instructions").length;
      await customer.admin("UPDATE public.orders SET note='changed value' WHERE id=1");
      await ingest(fixture, id);
      await tick(fixture, vault);
      expect(http.filter((path) => path === "/api/device/instructions")).toHaveLength(fetches);
      expect((await snapshot(fixture)).version).toBe(before.version);
      expect(Object.keys((await loadState(vault.path)).files)).toHaveLength(4);

      await ingest(fixture, id);
      expect((await snapshot(fixture)).version).toBe(before.version);
      await customer.admin(`CREATE TABLE public.new_table (id int) PARTITION BY RANGE(id);
        COMMENT ON TABLE public.new_table IS 'Newly discovered';
        GRANT SELECT ON public.new_table TO ${escapeIdentifier(customer.user)}`);
      await ingest(fixture, id);
      await tick(fixture, vault);
      expect(await readFile(join(vault.path, "postgres/AGENTS.md"), "utf8")).toContain("public.new&#95;table | partitioned table | Newly discovered");
      expect((await snapshot(fixture)).version).not.toBe(before.version);

      await customer.admin(`DROP VIEW public.secret; DROP TABLE public.orders;
        CREATE MATERIALIZED VIEW public.orders AS SELECT 1 AS id;
        COMMENT ON MATERIALIZED VIEW public.orders IS ${escapeLiteral("Current comment | [source](data)\n# embedded")};
        GRANT SELECT ON public.orders TO ${escapeIdentifier(customer.user)}`);
      await ingest(fixture, id);
      await tick(fixture, vault);
      const updated = await readFile(join(vault.path, "postgres/AGENTS.md"), "utf8");
      expect(updated).toContain("public.orders | materialized view | Current comment &#124; &#91;source&#93;");
      expect(updated).not.toContain("\n# embedded");

      await customer.admin("DROP TABLE public.new_table");
      await ingest(fixture, id);
      await tick(fixture, vault);
      expect(await readFile(join(vault.path, "postgres/AGENTS.md"), "utf8")).not.toContain("public.new_table");
      const manifest = await fixture.client.get("/api/device/manifest");
      const { items } = await manifest.json() as { items: { kind: string }[] };
      expect(items.some((item) => item.kind === "postgresReadme")).toBe(false);
    } finally { server.off("request", record); }
  }, 60_000);

  it("separates explicit-selection catalogs and links exactly the files admitted by each Device filter", async () => {
    const fixture = await enrol();
    const first = await connect(fixture, ["public.orders", "public.secret"]);
    await ingest(fixture, first);
    const analytics = await database();
    const second = await connect(fixture, ["public.secret"], analytics);
    await ingest(fixture, second);
    const hidden = await database();
    const ungranted = await connect(fixture, [], hidden);
    await ingest(fixture, ungranted);
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
      device_name: "filtered databases", sources: [first, second], file_filters: {
        [first]: { include: ["orders.csv"] }, [second]: { include: ["secret.md"] },
      },
    });
    expect(minted.status).toBe(201);
    const { code } = await minted.json() as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, device_name: "filtered databases" }),
    });
    expect(redeemed.status).toBe(200);
    const { access_token: token } = await redeemed.json() as { access_token: string };
    const vault = await localVault(fixture);
    const mark = requests().length;
    await tick(fixture, vault, token);
    const guide = await readFile(join(vault.path, "postgres/AGENTS.md"), "utf8");
    const firstSection = guide.split(`## Connection ${first}`)[1]!.split("## Connection")[0]!;
    const secondSection = guide.split(`## Connection ${second}`)[1]!.split("## Connection")[0]!;
    expect(firstSection).toContain(`Database ${customer.database.replaceAll("_", "&#95;")}`);
    expect(firstSection).toContain("public.orders");
    expect(firstSection).toContain("[CSV]");
    expect(firstSection).not.toContain("[Summary]");
    expect(firstSection).not.toContain("public.secret");
    expect(firstSection).not.toContain("Hidden relation comment");
    expect(secondSection).toContain(`Database ${analytics.database.replaceAll("_", "&#95;")}`);
    expect(secondSection).toContain("public.secret");
    expect(secondSection).toContain("[Summary]");
    expect(secondSection).not.toContain("[CSV]");
    expect(secondSection).not.toContain("public.orders");
    expect(guide).not.toContain(ungranted);
    expect(guide).not.toContain(hidden.database.replaceAll("_", "&#95;"));
    expect(requests()).toHaveLength(mark);
    expect(Object.keys((await loadState(vault.path)).files)).toHaveLength(2);

    const before = await snapshot(fixture);
    expect((await putAsBrowser(api, `/api/dashboard/connections/${first}/config`, fixture.browser, {
      config: { row_limit: 2, selection: ["public.orders"], node_settings: [] },
    })).status).toBe(200);
    await ingest(fixture, first);
    const changed = await snapshot(fixture);
    expect(changed.version).not.toBe(before.version);
    const fullGuide = changed.files.find((file) => file.path === "postgres/AGENTS.md")!.content;
    const context = fullGuide.split(`## Connection ${first}`)[1]!.split("## Connection")[0]!;
    expect(context).toContain("First 2 rows");
    expect(context).not.toContain("public.secret");
  }, 60_000);

  it("preserves successful catalogs after failed acquisition and a bounded partial read", async () => {
    const fixture = await enrol();
    const id = await connect(fixture);
    await ingest(fixture, id);
    const before = await snapshot(fixture);
    await customer.admin(`COMMENT ON TABLE public.orders IS 'Not authoritative yet';
      REVOKE USAGE ON SCHEMA public FROM ${escapeIdentifier(customer.user)}`);
    expect(await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date())).toEqual({ kind: "failed" });
    expect(await snapshot(fixture)).toEqual(before);
    await customer.admin(`GRANT USAGE ON SCHEMA public TO ${escapeIdentifier(customer.user)}`);
    for (let index = 0; index < 10; index++) await customer.admin(`CREATE TABLE public.added${index} (id int);
      GRANT SELECT ON public.added${index} TO ${escapeIdentifier(customer.user)}`);
    await refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes: 1, firstPortionMs: 0, portionEveryMs: 0 } }).readConnection(fixture.scope, id, new Date());
    const partial = (await snapshot(fixture)).files.find((file) => file.path === "postgres/AGENTS.md")!.content;
    expect(partial).toContain("Customer orders");
    expect(partial).not.toContain("Not authoritative yet");
    expect(partial).not.toContain("| public.added");
    await ingest(fixture, id);
    const complete = (await snapshot(fixture)).files.find((file) => file.path === "postgres/AGENTS.md")!.content;
    expect(complete).toContain("Not authoritative yet");
    expect(complete).toContain("| public.added9");
  }, 60_000);

  it("backfills after expired Buffer without table-body reads and delivers from a cold API cache", async () => {
    const fixture = await enrol();
    const id = await connect(fixture);
    await ingest(fixture, id);
    const before = await snapshot(fixture);
    await schema.query("update connections set instruction_catalog_sealed=null,instruction_catalog_revision=null where id=$1", [id]);
    await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
    expect((await api.app.get(DeliveryBufferService).sweep(new Date())).collected).toBeGreaterThan(0);
    queries.mockClear();
    copies.mockClear();
    await ingest(fixture, id);
    expect(requests().sort()).toEqual(["census", "version", "version"].sort());
    expect(await snapshot(fixture)).toEqual(before);
    const coldApi = await bootApi({ schema: schema.name, googleUrl: google.url });
    try {
      const vault = await localVault(fixture);
      const mark = requests().length;
      await tick(fixture, vault, fixture.accessToken, coldApi.baseUrl);
      expect(await readFile(join(vault.path, "postgres/AGENTS.md"), "utf8")).toBe(before.files.find((file) => file.path === "postgres/AGENTS.md")!.content);
      expect(requests()).toHaveLength(mark);
      expect((await loadState(vault.path)).deliveryReport).toMatchObject({ listed: 4, written: 0, missing: 4 });
    } finally { await coldApi.close(); }
  }, 60_000);

  it("refuses a catalog acquired by an obsolete Connection attachment episode", async () => {
    const fixture = await enrol();
    const id = await connect(fixture);
    await ingest(fixture, id);
    const before = await snapshot(fixture);
    await customer.admin("COMMENT ON TABLE public.orders IS 'Obsolete read comment'");
    const url = new URL(customerServerUrl());
    url.pathname = `/${customer.database}`;
    const locker = new pg.Client({ connectionString: url.toString() });
    await locker.connect();
    await locker.query("BEGIN; LOCK TABLE public.orders IN ACCESS EXCLUSIVE MODE");
    const reading = refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date());
    try {
      await vi.waitFor(async () => {
        expect(await customer.admin("SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'", [customer.user])).toHaveLength(1);
      }, { timeout: 5000 });
      // The lifecycle's attachment stamp changes while the old read is blocked at the customer DB.
      await schema.query("update connections set connected_at=$2 where id=$1", [id, new Date(Date.now() + 1000)]);
    } finally {
      await locker.query("COMMIT");
      await locker.end();
      await reading;
    }
    expect(await snapshot(fixture)).toEqual(before);
    await ingest(fixture, id);
    expect((await snapshot(fixture)).files.find((file) => file.path === "postgres/AGENTS.md")!.content).toContain("Obsolete read comment");
  }, 60_000);
});
