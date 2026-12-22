import { createHash, randomUUID } from "node:crypto";
import { type BrowseNodeWire, browseResponseSchema, connectDatabaseResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pastedAccess } from "../../src/modules/ingestion/credential-authorizer.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { orderFactsOf, relationsPage } from "../../src/modules/ingestion/sources/postgres/catalog-sql.js";
import { effectiveOrder, orderByClause } from "../../src/modules/ingestion/sources/postgres/order.js";
import { postgresSource } from "../../src/modules/ingestion/sources/postgres/postgres.js";
import { ident, inlinedSql, sql } from "../../src/modules/ingestion/sql-text.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Owner picks relations and their order**  — the
 * schema → relation tree through the browse route a browser uses, against the customer PostgreSQL.
 *
 * Beside the shared fixture's cases this file seeds, in its own database only: a schema named
 * `Sales Team`, a foreign table (`postgres_fdw`, a server at a TEST-NET address never dialled), a table
 * an extension owns (`ALTER EXTENSION … ADD TABLE`, as an extension script would), a table with
 * `json`, `xml` and `point` columns and a column named `key`.
 *
 * What it cannot prove: a managed provider's catalog, a pooler or a standby.
 */

const DATABASE_PATH = "/api/dashboard/connections/database";

/** `~` and 16 hex characters of SHA-256 of the server's quoted name — the spec's formula, computed here (§9.3). */
const hashedId = (quoted: string): string => `~${createHash("sha256").update(quoted, "utf8").digest("hex").slice(0, 16)}`;

describeCustomerDatabase("PostgreSQL: the Owner picks relations and their order", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  let fixture: TestAccountFixture;
  let connectionId: string;

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    const to = `"${customer.user}"`;
    await customer.admin(`
      CREATE SCHEMA "Sales Team";
      CREATE TABLE "Sales Team".leads (id int PRIMARY KEY, stage text);
      CREATE TABLE "Sales Team"."Big Deals" (id int PRIMARY KEY);
      GRANT USAGE ON SCHEMA "Sales Team" TO ${to};
      GRANT SELECT ON ALL TABLES IN SCHEMA "Sales Team" TO ${to};

      CREATE EXTENSION postgres_fdw;
      CREATE SERVER elsewhere FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host '192.0.2.10', dbname 'remote');
      CREATE FOREIGN TABLE public.remote_things (id int, name text) SERVER elsewhere;
      GRANT SELECT ON public.remote_things TO ${to};

      CREATE EXTENSION hstore;
      CREATE TABLE public.ext_owned (x int);
      ALTER EXTENSION hstore ADD TABLE public.ext_owned;
      GRANT SELECT ON public.ext_owned TO ${to};

      CREATE TABLE public.docs (id int PRIMARY KEY, j json, x xml, pt point, key text, label text);
      INSERT INTO public.docs VALUES (1, '{"a":1}', '<a/>', '(1,2)', 'k1', 'first'), (2, '{"a":2}', '<b/>', '(3,4)', 'k2', 'second');
      GRANT SELECT ON public.docs TO ${to};
    `);
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
  }, 60_000);

  // Our store is truncated after every test, so every test enrols and connects afresh.
  beforeEach(async () => {
    api.resetRegistrationLimit();
    fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `postgres-browse-${newUuidV7()}`, email: "postgres-browse@example.com" },
    });
    const created = await asBrowser("POST", DATABASE_PATH, {
      source_type: "postgres",
      config: {},
      database: {
        host: customer.host,
        port: customer.port,
        name: customer.database,
        user: customer.user,
        password: customer.password,
        tls: { mode: "verify-full", ca: customer.ca },
      },
    });
    const body = await created.text();
    expect(created.status, body).toBe(201);
    connectionId = connectDatabaseResponseSchema.parse(JSON.parse(body)).connection_id;
  });

  afterAll(async () => {
    await api?.close();
    await google?.close();
    await customer?.drop();
  });

  function asBrowser(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  async function browse(node?: string, pageToken?: string) {
    const query = new URLSearchParams();
    if (node !== undefined) query.set("node", node);
    if (pageToken !== undefined) query.set("page_token", pageToken);
    const response = await asBrowser("GET", `/api/dashboard/connections/${connectionId}/browse?${query}`);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return browseResponseSchema.parse(JSON.parse(text));
  }

  const nodeNamed = (nodes: readonly BrowseNodeWire[], name: string): BrowseNodeWire => {
    const found = nodes.find((node) => node.name === name);
    if (!found) throw new Error(`no node named ${name} among ${nodes.map((node) => node.name).join(", ")}`);
    return found;
  };
  const orderByOf = (node: BrowseNodeWire) => node.settings.find((setting) => setting.key === "order_by");

  it("roots are the schemas holding a listed relation, by name; a schema without USAGE is absent", async () => {
    const roots = await browse();

    expect(roots.nodes.map(({ id, name, kind, has_children, settings }) => ({ id, name, kind, has_children, settings }))).toEqual([
      { id: hashedId('"Sales Team"'), name: "Sales Team", kind: "folder", has_children: true, settings: [] },
      { id: "public", name: "public", kind: "folder", has_children: true, settings: [] },
    ]);
    expect(roots.next_page_token).toBeNull();
  });

  it("a schema's relations are the listed ones, by name, the non-table kinds marked in words", async () => {
    const page = await browse("public");

    expect(page.nodes.map(({ id, name, kind, has_children }) => ({ id, name, kind, has_children }))).toEqual([
      { id: hashedId('public."Orders"'), name: "Orders", kind: "file", has_children: false },
      { id: "public.docs", name: "docs", kind: "file", has_children: false },
      { id: "public.mv_totals", name: "mv_totals · materialized view", kind: "file", has_children: false },
      { id: "public.nokey", name: "nokey", kind: "file", has_children: false },
      { id: "public.orders", name: "orders", kind: "file", has_children: false },
      { id: "public.p", name: "p · partitioned table", kind: "file", has_children: false },
      { id: "public.parent", name: "parent", kind: "file", has_children: false },
      { id: "public.remote_things", name: "remote_things · foreign table", kind: "file", has_children: false },
      { id: "public.types", name: "types", kind: "file", has_children: false },
      { id: "public.uniq", name: "uniq", kind: "file", has_children: false },
      { id: "public.uniq_partial", name: "uniq_partial", kind: "file", has_children: false },
      { id: "public.users", name: "users", kind: "file", has_children: false },
      { id: "public.v_orders", name: "v_orders · view", kind: "file", has_children: false },
    ]);
    // Absent: the partitions p_eu/p_us, the inheritance child, the unpopulated mv_empty, writeonly (no
    // SELECT), ext_owned (an extension's) — and hidden.secret, whose schema has no USAGE.
    expect(page.next_page_token).toBeNull();
    expect(page.unresolvable).toEqual([]);
  });

  it("a schema named `Sales Team` expands under its hashed id, its relations hashed too", async () => {
    const page = await browse(hashedId('"Sales Team"'));

    expect(page.nodes.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: hashedId('"Sales Team"."Big Deals"'), name: "Big Deals" },
      { id: hashedId('"Sales Team".leads'), name: "leads" },
    ]);
  });

  it("a relation serves order_by — the key labelled with what rule 1 picks, then each sortable readable column — and direction", async () => {
    const page = await browse("public");

    expect(nodeNamed(page.nodes, "orders").settings).toEqual([
      {
        key: "order_by",
        label: "Order by",
        options: [
          { value: "key", label: "Key (id)" },
          { value: "id", label: "id" },
          { value: "customer", label: "customer" },
          { value: "total", label: "total" },
          { value: "created_at", label: "created_at" },
          { value: "note", label: "note" },
        ],
        value: "key",
      },
      {
        key: "direction",
        label: "Direction",
        options: [
          { value: "asc", label: "Ascending" },
          { value: "desc", label: "Descending" },
        ],
        value: "asc",
      },
    ]);
  });

  it("order_by offers no json, xml or point column, no column the role cannot read, and one `key`", async () => {
    const page = await browse("public");

    expect(orderByOf(nodeNamed(page.nodes, "docs"))?.options.map((option) => option.value)).toEqual(["key", "id", "label"]);
    expect(orderByOf(nodeNamed(page.nodes, "users"))?.options.map((option) => option.value)).toEqual(["key", "id", "email"]);
    expect(orderByOf(nodeNamed(page.nodes, "types"))?.options.map((option) => option.value)).not.toContain("j");
  });

  it("offers exactly the columns of the type matrix that the server can ORDER BY", async () => {
    const columns = await customer.admin<{ name: string }>(
      "SELECT attname AS name FROM pg_attribute WHERE attrelid = 'public.types'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
    );
    const sortsOnTheServer: string[] = [];
    for (const { name } of columns) {
      const sorted = await customer.admin(`SELECT 1 FROM public.types ORDER BY "${name}" LIMIT 1`).then(
        () => true,
        () => false,
      );
      if (sorted) sortsOnTheServer.push(name);
    }

    const offered = orderByOf(nodeNamed((await browse("public")).nodes, "types"))?.options.map((option) => option.value);
    expect(offered).toEqual(["key", ...sortsOnTheServer]);
    expect(sortsOnTheServer).not.toContain("j");
  });

  it("the order each relation's facts decide runs on the server, a choice that cannot sort falling back", async () => {
    const signal = new AbortController();
    const session = api.app.get(SourceRuntime).openSession({
      connectionId: randomUUID(),
      scope: fixture.scope,
      budgetIdentity: { kind: "identified", providerAccount: `${customer.host}:${customer.port}/${customer.database}`, credentialOwner: null },
      plugin: postgresSource as unknown as SourcePlugin,
      access: pastedAccess(postgresSource.authKind, {
        host: customer.host,
        port: customer.port,
        database: customer.database,
        user: customer.user,
        password: customer.password,
        tls: { mode: "verify-full", ca: customer.ca },
      }),
      signal: signal.signal,
    });
    // A json column chosen (it cannot sort, so the key leads, the direction kept), and a chosen column
    // on a relation with no key (the tiebreak ends with its own text).
    const CHOICES: Readonly<Record<string, { orderBy: string; direction?: string }>> = {
      docs: { orderBy: "j", direction: "desc" },
      nokey: { orderBy: "b" },
    };
    try {
      const rows = await session.sql().query(relationsPage("public", ""));
      const ran: string[] = [];
      for (const row of rows) {
        // A foreign table fails by design here: no user mapping for our role (§9.2's note).
        if (row.kind === "f") continue;
        const relation = sql`${ident("public")}.${ident(row.name ?? "")}`;
        const choice = CHOICES[row.name ?? ""] ?? {};
        const order = effectiveOrder(orderFactsOf(row), choice);
        await session.sql().query(sql`SELECT 1 FROM ${relation} ${orderByClause(order)} LIMIT 5`);
        ran.push(`${row.name}: ${inlinedSql(orderByClause(order))}`);
      }

      expect(ran).toEqual([
        'Orders: ORDER BY "id" ASC',
        'docs: ORDER BY "id" DESC',
        'mv_totals: ORDER BY "customer"::text COLLATE "C" ASC, "s"::text COLLATE "C" ASC',
        'nokey: ORDER BY "b" ASC, "a"::text COLLATE "C" ASC, "b"::text COLLATE "C" ASC',
        'orders: ORDER BY "id" ASC',
        'p: ORDER BY "id" ASC, "region" ASC',
        'parent: ORDER BY "id" ASC',
        `types: ORDER BY "id" ASC`,
        'uniq: ORDER BY "code" ASC',
        'uniq_partial: ORDER BY "code"::text COLLATE "C" ASC, "active"::text COLLATE "C" ASC, "v"::text COLLATE "C" ASC',
        'users: ORDER BY "id" ASC',
        'v_orders: ORDER BY "id"::text COLLATE "C" ASC, "customer"::text COLLATE "C" ASC, "total"::text COLLATE "C" ASC',
      ]);
    } finally {
      signal.abort();
    }
  });

  it("labels the key with the unique index, or every column when nothing qualifies", async () => {
    const page = await browse("public");
    const keyLabelOf = (name: string) => orderByOf(nodeNamed(page.nodes, name))?.options[0];

    expect(keyLabelOf("p · partitioned table")).toEqual({ value: "key", label: "Key (id, region)" });
    expect(keyLabelOf("uniq")).toEqual({ value: "key", label: "Key (code)" });
    expect(keyLabelOf("uniq_partial")).toEqual({ value: "key", label: "All columns" });
    expect(keyLabelOf("nokey")).toEqual({ value: "key", label: "All columns" });
    expect(keyLabelOf("mv_totals · materialized view")).toEqual({ value: "key", label: "All columns" });
    expect(keyLabelOf("v_orders · view")).toEqual({ value: "key", label: "All columns" });
  });

  it("serves a stored order_by naming a column that is gone as it is stored", async () => {
    const saved = await asBrowser("PUT", `/api/dashboard/connections/${connectionId}/config`, {
      config: {
        row_limit: 5000,
        selection: [],
        node_settings: [
          { node: "public.orders", key: "order_by", value: "shipped_at" },
          { node: "public.orders", key: "direction", value: "desc" },
        ],
      },
    });
    expect(saved.status, await saved.text()).toBe(200);

    const orders = nodeNamed((await browse("public")).nodes, "orders");
    expect(orders.settings.map(({ key, value }) => ({ key, value }))).toEqual([
      { key: "order_by", value: "shipped_at" },
      { key: "direction", value: "desc" },
    ]);
  });

  it("a schema id with nothing listed is unresolvable, never a 404", async () => {
    await expect(browse("hidden")).resolves.toEqual({ nodes: [], next_page_token: null, unresolvable: ["hidden"] });
    await expect(browse(hashedId('"Gone Schema"'))).resolves.toMatchObject({ unresolvable: [hashedId('"Gone Schema"')] });
  });

  // Last in the file: the schemas it adds would crowd the exact root list above.
  describe("paging at 500 by name", () => {
    beforeAll(async () => {
      await customer.admin(`
        CREATE SCHEMA crowd;
        GRANT USAGE ON SCHEMA crowd TO "${customer.user}";
        DO $$ BEGIN
          FOR i IN 1..501 LOOP EXECUTE format('CREATE TABLE crowd.%I (x int)', 't' || lpad(i::text, 3, '0')); END LOOP;
          FOR i IN 1..499 LOOP
            EXECUTE format('CREATE SCHEMA %I', 's' || lpad(i::text, 3, '0'));
            EXECUTE format('CREATE TABLE %I.t (x int)', 's' || lpad(i::text, 3, '0'));
            EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', 's' || lpad(i::text, 3, '0'), '${customer.user}');
            EXECUTE format('GRANT SELECT ON %I.t TO %I', 's' || lpad(i::text, 3, '0'), '${customer.user}');
          END LOOP;
        END $$;
        GRANT SELECT ON ALL TABLES IN SCHEMA crowd TO "${customer.user}";
      `);
    });

    it("pages a schema's relations with the last name as the token", async () => {
      const first = await browse("crowd");
      expect(first.nodes).toHaveLength(500);
      expect(first.nodes.at(-1)?.name).toBe("t500");
      expect(first.next_page_token).toBe("t500");

      const second = await browse("crowd", first.next_page_token ?? undefined);
      expect(second.nodes.map((node) => node.name)).toEqual(["t501"]);
      expect(second.next_page_token).toBeNull();
    });

    it("pages the schemas the same way", async () => {
      // 502 schemas: `Sales Team`, `crowd`, `public` and s001–s499, by name in byte order.
      const first = await browse();
      expect(first.nodes).toHaveLength(500);
      expect(first.nodes.slice(0, 4).map((node) => node.name)).toEqual(["Sales Team", "crowd", "public", "s001"]);
      expect(first.next_page_token).toBe("s497");

      const second = await browse(undefined, first.next_page_token ?? undefined);
      expect(second.nodes.map((node) => node.name)).toEqual(["s498", "s499"]);
      expect(second.next_page_token).toBeNull();
    });
  });
});
