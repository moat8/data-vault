import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectDatabaseResponseSchema, prepareResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { logsDuring } from "../support/captured-logs.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { readObjectsStoring } from "../support/stored-read.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **A selected relation lands as its rows and a summary**  — the real Source through the real refresh: a Connection made by the
 * database route, `RefreshService` → `SourceRuntime` → the census → the version diff against
 * `manifest_files.source_version` → `fetchObject` → the Exporter → reconciliation, against the customer
 * PostgreSQL, real Postgres, Redis and MinIO.
 *
 * Every scenario that changes the customer's database works in a schema of its own and selects only
 * that schema, so no scenario sees another's changes. Every read is sixteen minutes after the last:
 * `minReadInterval`'s fifteen-minute floor is real here too.
 *
 * What it cannot prove: a managed provider, a pooler or a standby.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const DATABASE_PATH = "/api/dashboard/connections/database";
const MINUTE = 60_000;

const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

interface ManifestRow {
  readonly path: string;
  readonly kind: string;
  readonly source_object_id: string;
  readonly source_version: string | null;
  readonly content_hash: string | null;
}

describeCustomerDatabase("PostgreSQL: a selected relation lands as its rows and a summary", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  let refresh: RefreshService;
  let pulses: PulseService;
  let clock = Date.now();

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await google?.close();
    await customer?.drop();
  });

  interface Connected {
    readonly fixture: TestAccountFixture;
    readonly connectionId: string;
    /** `postgres/<database>@<host>__<h8>/`, computed here from the spec's formula (§11.1). */
    readonly folder: string;
  }

  function asBrowser(fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  /** A Vault with one active PostgreSQL Connection, made through the route a browser uses. */
  async function aConnection(config: { readonly selection: readonly string[]; readonly row_limit?: number }): Promise<Connected> {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `postgres-read-${newUuidV7()}`, email: `postgres-read-${newUuidV7()}@example.com` },
    });
    const created = await asBrowser(fixture, "POST", DATABASE_PATH, {
      source_type: "postgres",
      config,
      database: {
        host: customer.host,
        port: customer.port,
        name: customer.database,
        user: customer.user,
        password: customer.password,
        tls: { mode: "verify-full", ca: customer.ca },
      },
    });
    const text = await created.text();
    expect(created.status, text).toBe(201);
    const account = `${customer.host}:${customer.port}/${customer.database}`;
    return {
      fixture,
      connectionId: connectDatabaseResponseSchema.parse(JSON.parse(text)).connection_id,
      folder: `postgres/${customer.database}@${customer.host}__${sha256(account).slice(0, 8)}/`,
    };
  }

  /** One refresh, sixteen minutes after the last. The pulse is the real demand signal. */
  async function read(connected: Connected): Promise<{ readonly failedReads: number; readonly logs: string }> {
    clock += 16 * MINUTE;
    const at = new Date(clock);
    await pulses.pulse(connected.fixture.scope, { manifestVersion: null }, at);
    const { result, logs } = await logsDuring(() => readVault(refresh, connected.fixture.scope, at));
    if (result.kind !== "refreshed") throw new Error(`the refresh did not run: ${result.kind}`);
    return { failedReads: result.failedReads, logs };
  }

  async function readCleanly(connected: Connected): Promise<void> {
    const { failedReads, logs } = await read(connected);
    expect(failedReads, logs.split("\n").filter((line) => line.includes("could not be read")).join("\n")).toBe(0);
  }

  async function rowsOf(connected: Connected): Promise<ManifestRow[]> {
    const { rows } = await schema.query<ManifestRow>(
      "select path, kind, source_object_id, source_version, content_hash from manifest_files where vault_id = $1 order by path",
      [connected.fixture.scope.vaultId],
    );
    return rows;
  }

  async function manifestVersionOf(connected: Connected): Promise<string> {
    const { rows } = await schema.query<{ manifest_version: string }>("select manifest_version::text from vaults where id = $1", [
      connected.fixture.scope.vaultId,
    ]);
    return rows[0]!.manifest_version;
  }

  /** The leaves whose file a read wrote: its version moved, or it came or went. */
  function rewritten(before: readonly ManifestRow[], after: readonly ManifestRow[], folder: string): string[] {
    const was = new Map(before.map((row) => [row.path, row.source_version]));
    const is = new Map(after.map((row) => [row.path, row.source_version]));
    const paths = new Set([...was.keys(), ...is.keys()]);
    return [...paths].filter((path) => was.get(path) !== is.get(path)).map((path) => path.slice(folder.length)).sort();
  }

  /** A schema of the scenario's own, readable by the customer role, with what `body` creates in it. */
  async function aSchema(name: string, body: string): Promise<void> {
    const to = `"${customer.user}"`;
    await customer.admin(`CREATE SCHEMA ${name}; SET search_path = ${name}; ${body}; RESET search_path;
      GRANT USAGE ON SCHEMA ${name} TO ${to}; GRANT SELECT ON ALL TABLES IN SCHEMA ${name} TO ${to};`);
  }

  it("lands <id>.csv beside <id>.md for every selected relation, in one flat folder (§11.1)", async () => {
    const connected = await aConnection({ selection: ["public"] });
    await readCleanly(connected);

    const rows = await rowsOf(connected);
    const relations = [
      "public.Orders~74e5f6f1",
      "public.mv_totals",
      "public.nokey",
      "public.orders",
      "public.p",
      "public.parent",
      "public.types",
      "public.uniq",
      "public.uniq_partial",
      "public.users",
      "public.v_orders",
    ];
    expect(rows.map((row) => row.path).sort()).toEqual(
      relations.flatMap((id) => [`${connected.folder}${id}.csv`, `${connected.folder}${id}.md`]).sort(),
    );
    expect(rows.filter((row) => row.path.endsWith(".csv")).every((row) => row.kind === "postgresRows")).toBe(true);
    expect(rows.some((row) => row.kind === "postgresReadme")).toBe(false);
    // `"Orders"` beside `orders`: two relations, two files each, apart on a case-insensitive disk too.
    expect(rows.filter((row) => row.path.toLowerCase().endsWith("/public.orders.csv"))).toHaveLength(1);
    // What the server prints, through the whole read: the type matrix, byte for byte (§11.4).
    const types = rows.find((row) => row.path.endsWith("/public.types.csv"));
    expect(types?.content_hash).toBe(sha256(readFileSync(resolve(HERE, "../fixtures/postgres/pg17-types.csv"))));
  }, 60_000);

  it("fetches nothing and writes no Manifest row on a second read with nothing changed (§10.2)", async () => {
    const connected = await aConnection({ selection: ["public"] });
    await readCleanly(connected);
    const before = await rowsOf(connected);
    const version = await manifestVersionOf(connected);

    await readCleanly(connected);

    expect(await manifestVersionOf(connected)).toBe(version);
    expect(await rowsOf(connected)).toEqual(before);
  }, 60_000);

  it("re-renders exactly the files each change moves: a row, a column comment, TRUNCATE, a column grant, N (§10.2)", async () => {
    await aSchema(
      "s_changes",
      `CREATE TABLE a (id int PRIMARY KEY, v text, secret text);
       INSERT INTO a VALUES (1, 'one', 's1'), (2, 'two', 's2'), (3, 'three', 's3');
       COMMENT ON COLUMN a.v IS 'a value';
       CREATE TABLE b (id int PRIMARY KEY, w text);
       INSERT INTO b VALUES (1, 'x'), (2, 'y')`,
    );
    const connected = await aConnection({ selection: ["s_changes"] });
    await readCleanly(connected);
    let before = await rowsOf(connected);
    expect(before.map((row) => row.path.slice(connected.folder.length))).toEqual(["s_changes.a.csv", "s_changes.a.md", "s_changes.b.csv", "s_changes.b.md"]);

    const after = async (change: string): Promise<string[]> => {
      await customer.admin(change);
      await readCleanly(connected);
      const now = await rowsOf(connected);
      const moved = rewritten(before, now, connected.folder);
      before = now;
      return moved;
    };

    expect(await after("UPDATE s_changes.a SET v = 'uno' WHERE id = 1")).toEqual(["s_changes.a.csv"]);
    expect(await after("COMMENT ON COLUMN s_changes.a.v IS 'a changed value'")).toEqual(["s_changes.a.md"]);
    expect(await after("TRUNCATE s_changes.b")).toEqual(["s_changes.b.csv", "s_changes.b.md"]);
    expect(
      await after(`REVOKE SELECT ON s_changes.a FROM "${customer.user}"; GRANT SELECT (id, v) ON s_changes.a TO "${customer.user}"`),
    ).toEqual(["s_changes.a.csv", "s_changes.a.md"]);

    const saved = await asBrowser(connected.fixture, "PUT", `/api/dashboard/connections/${connected.connectionId}/config`, {
      config: { row_limit: 2, selection: ["s_changes"], node_settings: [] },
    });
    expect(saved.status, await saved.text()).toBe(200);
    expect(await after("SELECT 1")).toEqual(["s_changes.a.csv", "s_changes.a.md", "s_changes.b.csv", "s_changes.b.md"]);
  }, 120_000);

  it("keeps a drop-and-recreate's files and rewrites nothing, with default privileges (§11.2)", async () => {
    await aSchema(
      "s_dbt",
      `CREATE TABLE model (id int PRIMARY KEY, v text); INSERT INTO model VALUES (1, 'a'), (2, 'b');
       CREATE TABLE "Model" (id int PRIMARY KEY); INSERT INTO "Model" VALUES (1)`,
    );
    await customer.admin(`ALTER DEFAULT PRIVILEGES IN SCHEMA s_dbt GRANT SELECT ON TABLES TO "${customer.user}"`);
    const connected = await aConnection({ selection: ["s_dbt"] });
    await readCleanly(connected);
    const before = await rowsOf(connected);
    const version = await manifestVersionOf(connected);
    expect(before.map((row) => row.source_object_id)).toContain(`s_dbt.Model~${sha256('s_dbt."Model"').slice(0, 8)}`);
    expect(before.map((row) => row.source_object_id)).toContain("s_dbt.model");

    // dbt's table materialisation: the model dropped and built again, same name, same rows.
    await customer.admin(`DROP TABLE s_dbt.model;
      CREATE TABLE s_dbt.model (id int PRIMARY KEY, v text); INSERT INTO s_dbt.model VALUES (1, 'a'), (2, 'b')`);
    await readCleanly(connected);

    expect(await rowsOf(connected)).toEqual(before);
    expect(await manifestVersionOf(connected)).toBe(version);
  }, 60_000);

  it("takes a dropped relation's two files away on the next read, and nothing else (§10.7)", async () => {
    await aSchema("s_drop", "CREATE TABLE kept (id int PRIMARY KEY); CREATE TABLE gone (id int PRIMARY KEY)");
    const connected = await aConnection({ selection: ["s_drop"] });
    await readCleanly(connected);
    const before = await rowsOf(connected);

    await customer.admin("DROP TABLE s_drop.gone");
    await readCleanly(connected);

    expect(rewritten(before, await rowsOf(connected), connected.folder)).toEqual(["s_drop.gone.csv", "s_drop.gone.md"]);
    expect((await rowsOf(connected)).map((row) => row.path.slice(connected.folder.length))).toEqual([
      "s_drop.kept.csv",
      "s_drop.kept.md",
    ]);
  }, 60_000);

  it("fails the read as forbidden and deletes nothing when every grant is revoked (§10.7)", async () => {
    await aSchema("s_revoke", "CREATE TABLE only_one (id int PRIMARY KEY)");
    const connected = await aConnection({ selection: ["s_revoke"] });
    await readCleanly(connected);
    const before = await rowsOf(connected);
    const version = await manifestVersionOf(connected);

    await customer.admin(`REVOKE SELECT ON ALL TABLES IN SCHEMA s_revoke FROM "${customer.user}"`);
    const { failedReads, logs } = await read(connected);

    expect(failedReads).toBe(1);
    expect(logs).toContain("pg:census:nothing_readable");
    expect(await rowsOf(connected)).toEqual(before);
    expect(await manifestVersionOf(connected)).toBe(version);
    const { rows } = await schema.query<{ state: string }>("select state from connections where id = $1", [connected.connectionId]);
    expect(rows[0]?.state).toBe("active");
  }, 60_000);

  it("lands a relation whose version statement fails but COPY succeeds once, then holds it until the version works (§10.3)", async () => {
    await aSchema(
      "s_unread",
      `CREATE TABLE t (id int PRIMARY KEY, v text); INSERT INTO t VALUES (1, 'a');
       -- Refuses to run inside the version statement, the only statement that hashes rows.
       CREATE FUNCTION refuse_the_hash() RETURNS int LANGUAGE plpgsql VOLATILE AS $$
       BEGIN
         IF strpos(current_query(), 'bit(64)') > 0 THEN RAISE EXCEPTION 'no hashing here' USING ERRCODE = '22023'; END IF;
         RETURN 1;
       END $$;
       CREATE VIEW v AS SELECT id, v, s_unread.refuse_the_hash() AS one FROM s_unread.t`,
    );
    const connected = await aConnection({ selection: ["s_unread"] });
    await readCleanly(connected);
    const landed = await rowsOf(connected);
    const view = landed.filter((row) => row.source_object_id === "s_unread.v");
    expect(view.map((row) => [row.kind, row.source_version])).toEqual([
      ["postgresRows", "unread:22023"],
      ["postgresSummary", "unread:22023"],
    ]);
    expect(view.every((row) => row.content_hash !== null)).toBe(true);

    // Held: the sentinel is stable, so a changed row is not seen while the version still fails.
    await customer.admin("UPDATE s_unread.t SET v = 'b'");
    const version = await manifestVersionOf(connected);
    await readCleanly(connected);
    expect(rewritten(landed, await rowsOf(connected), connected.folder)).toEqual(["s_unread.t.csv"]);
    expect((await rowsOf(connected)).filter((row) => row.source_object_id === "s_unread.v")).toEqual(view);
    expect(await manifestVersionOf(connected)).not.toBe(version);

    // The version statement works again: the view re-renders once, under a real version.
    const held = await rowsOf(connected);
    await customer.admin(`CREATE OR REPLACE FUNCTION s_unread.refuse_the_hash() RETURNS int LANGUAGE sql VOLATILE AS $$ SELECT 1 $$`);
    await readCleanly(connected);
    expect(rewritten(held, await rowsOf(connected), connected.folder)).toEqual(["s_unread.v.csv", "s_unread.v.md"]);
  }, 90_000);

  it("re-renders a relation's two files for a sort column and a direction, and once for a sort column that vanished (§9.5, §10.2)", async () => {
    await aSchema(
      "s_order",
      `CREATE TABLE sales (id int PRIMARY KEY, total int, note text);
       INSERT INTO sales VALUES (1, 30, 'a'), (2, 10, 'b'), (3, 20, 'c');
       CREATE TABLE other (id int PRIMARY KEY)`,
    );
    const connected = await aConnection({ selection: ["s_order"] });
    await readCleanly(connected);
    let before = await rowsOf(connected);
    const settle = async (): Promise<string[]> => {
      await readCleanly(connected);
      const now = await rowsOf(connected);
      const moved = rewritten(before, now, connected.folder);
      before = now;
      return moved;
    };
    const save = async (settings: readonly { readonly key: string; readonly value: string }[]): Promise<void> => {
      const saved = await asBrowser(connected.fixture, "PUT", `/api/dashboard/connections/${connected.connectionId}/config`, {
        config: { row_limit: 5000, selection: ["s_order"], node_settings: settings.map((setting) => ({ node: "s_order.sales", ...setting })) },
      });
      expect(saved.status, await saved.text()).toBe(200);
    };

    await save([{ key: "order_by", value: "total" }]);
    expect(await settle()).toEqual(["s_order.sales.csv", "s_order.sales.md"]);
    await save([
      { key: "order_by", value: "total" },
      { key: "direction", value: "desc" },
    ]);
    expect(await settle()).toEqual(["s_order.sales.csv", "s_order.sales.md"]);

    // The chosen column goes: the order falls back to the key, the direction kept, and the two files
    // re-render once — then hold.
    await customer.admin("ALTER TABLE s_order.sales RENAME COLUMN total TO amount");
    expect(await settle()).toEqual(["s_order.sales.csv", "s_order.sales.md"]);
    expect(await settle()).toEqual([]);
  }, 90_000);

  it("lands an unpopulated materialized view only once it is refreshed (§9.2)", async () => {
    await aSchema("s_matview", "CREATE TABLE base (id int PRIMARY KEY); INSERT INTO base VALUES (1); CREATE MATERIALIZED VIEW later AS SELECT id FROM base WITH NO DATA");
    await customer.admin(`GRANT SELECT ON s_matview.later TO "${customer.user}"`);
    const connected = await aConnection({ selection: ["s_matview"] });
    await readCleanly(connected);
    expect((await rowsOf(connected)).map((row) => row.source_object_id)).not.toContain("s_matview.later");

    await customer.admin("REFRESH MATERIALIZED VIEW s_matview.later");
    await readCleanly(connected);
    expect((await rowsOf(connected)).filter((row) => row.source_object_id === "s_matview.later").map((row) => row.kind)).toEqual([
      "postgresRows",
      "postgresSummary",
    ]);
  }, 60_000);

  // ── Prepare [§10.6, §17 C45] ────────────────────────────────────────────────────────────────────────

  it("prepares a .csv and a .md as exactly one file each, and a dropped relation as itemGone", async () => {
    await aSchema("s_prepare", "CREATE TABLE kept (id int PRIMARY KEY); INSERT INTO kept VALUES (1); CREATE TABLE doomed (id int PRIMARY KEY)");
    const connected = await aConnection({ selection: ["s_prepare"] });
    await readCleanly(connected);
    const runtime = api.app.get(SourceRuntime);

    for (const ref of [
      { sourceObjectId: "s_prepare.kept", kind: "postgresRows" },
      { sourceObjectId: "s_prepare.kept", kind: "postgresSummary" },
    ]) {
      const outcome = await readObjectsStoring(runtime, connected.fixture.scope, connected.connectionId, [ref]);
      expect(outcome.skipped).toEqual([]);
      expect(outcome.files.map((file) => [file.object.kind, file.object.sourceObjectId])).toEqual([[ref.kind, ref.sourceObjectId]]);
    }

    await customer.admin("DROP TABLE s_prepare.doomed");
    const gone = await readObjectsStoring(runtime, connected.fixture.scope, connected.connectionId, [
      { sourceObjectId: "s_prepare.doomed", kind: "postgresRows" },
    ]);
    expect(gone.files).toEqual([]);
    expect(gone.skipped.map((item) => item.outcome.kind)).toEqual(["itemGone"]);
  }, 60_000);

  it("gives a Device missing both files of one relation both, from its one prepare request", async () => {
    await aSchema("s_missing", "CREATE TABLE both_gone (id int PRIMARY KEY, v text); INSERT INTO both_gone VALUES (1, 'a')");
    const connected = await aConnection({ selection: ["s_missing"] });
    await readCleanly(connected);
    const { fixture } = connected;
    const paths = [`${connected.folder}s_missing.both_gone.csv`, `${connected.folder}s_missing.both_gone.md`];
    const rows = (await rowsOf(connected)).filter((row) => paths.includes(row.path));
    expect(rows).toHaveLength(2);

    // The Buffer's retention takes both files' bytes, through the real sweep.
    for (const row of rows) {
      await schema.query("update buffer_objects set expires_at = now() - interval '1 day' where vault_id = $1 and content_hash = $2", [
        fixture.scope.vaultId,
        row.content_hash,
      ]);
    }
    await api.app.get(DeliveryBufferService).sweep(new Date());
    const status = async (path: string): Promise<number> =>
      (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`)).status;
    for (const path of paths) expect(await status(path)).not.toBe(200);

    // The worker's consumer, in process, runs the preparation jobs. Started here and not before: every
    // earlier read is this file's own `refreshVault` on its own clock, never a queued one racing it.
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
    const prepared = await fixture.client.post("/api/device/prepare", { paths });
    expect(prepared.status).toBe(200);
    const body = prepareResponseSchema.parse(await prepared.json());
    expect(body.results.map((result) => result.outcome)).toEqual(["queued", "queued"]);

    // One job per kind, so both come back — before the key held the kind, one job landed one of them.
    const deadline = Date.now() + 40_000;
    while ((await Promise.all(paths.map(status))).some((code) => code !== 200)) {
      if (Date.now() > deadline) throw new Error(`still missing after prepare: ${(await Promise.all(paths.map(status))).join(", ")}`);
      await new Promise((wait) => setTimeout(wait, 200));
    }
  }, 60_000);
});
