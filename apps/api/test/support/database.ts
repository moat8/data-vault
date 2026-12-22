import { randomUUID } from "node:crypto";
import pgModule from "pg";
import { afterAll, afterEach, beforeAll } from "vitest";
import { type Database, type DatabaseHandle, createDatabaseHandle } from "../../src/platform/db/database.js";
import { requireDatabaseUrl } from "./integration-env.js";
import { templateSchema } from "./template-schema.js";

const { Pool } = pgModule;
type Pool = InstanceType<typeof pgModule.Pool>;

/**
 * What one test file's own pool may hold of the compose stack's `max_connections`. A test file
 * queries serially almost everywhere; the exceptions (`pulse.test.ts` fires ten requests at once)
 * are the api's pool's business, not this one's. See `useIntegrationSchema` for what overspending
 * looks like when it happens.
 */
const HARNESS_POOL_MAX = 4;

interface TableRow {
  readonly table_name: string;
}

async function tablesIn(pool: Pool, schema: string): Promise<string[]> {
  const { rows } = await pool.query<TableRow>(
    `select table_name from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE'`,
    [schema],
  );
  return rows.map((row) => row.table_name);
}

interface ForeignKeyRow {
  readonly conname: string;
  readonly table_name: string;
  readonly ref_table_name: string;
  readonly columns: string[];
  readonly ref_columns: string[];
  readonly confupdtype: string;
  readonly confdeltype: string;
  readonly condeferrable: boolean;
  readonly condeferred: boolean;
}

const REFERENTIAL_ACTION: Record<string, string> = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
};

function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function quoteIdentList(identifiers: readonly string[]): string {
  return identifiers.map(quoteIdent).join(", ");
}

/**
 * Foreign keys declared on `schema`'s tables, read out of `pg_constraint` rather than off
 * `pg_get_constraintdef` — that function schema-qualifies the referenced table with the
 * *source* schema's own name (`template.accounts`, not the clone's), which is exactly wrong for
 * a clone. Rebuilding the `REFERENCES` clause column-by-column lets `replayForeignKeys` point
 * every reference at the target schema instead.
 *
 * This is the `pg_constraint`-reconstruction fallback the harness's build ticket allows when
 * `pg_dump` is not reachable from the test process: `which pg_dump` finds nothing on this
 * environment's `PATH` (confirmed while building this fix), so `pg_dump --schema-only` was not
 * an option here. A pure-catalog reconstruction also keeps the harness's behavior identical
 * across machines that happen to have the Postgres client tools installed and machines that
 * don't, rather than silently taking a different code path when it does.
 */
async function foreignKeysIn(pool: Pool, schema: string): Promise<ForeignKeyRow[]> {
  const { rows } = await pool.query<ForeignKeyRow>(
    `
    select
      con.conname::text as conname,
      cl.relname::text as table_name,
      refcl.relname::text as ref_table_name,
      (
        select array_agg(att.attname::text order by k.ord)
        from unnest(con.conkey) with ordinality as k(attnum, ord)
        join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k.attnum
      ) as columns,
      (
        select array_agg(att.attname::text order by k.ord)
        from unnest(con.confkey) with ordinality as k(attnum, ord)
        join pg_attribute att on att.attrelid = con.confrelid and att.attnum = k.attnum
      ) as ref_columns,
      con.confupdtype,
      con.confdeltype,
      con.condeferrable,
      con.condeferred
    from pg_constraint con
    join pg_class cl on cl.oid = con.conrelid
    join pg_namespace ns on ns.oid = cl.relnamespace
    join pg_class refcl on refcl.oid = con.confrelid
    where con.contype = 'f' and ns.nspname = $1
    order by con.conname
    `,
    [schema],
  );
  return rows;
}

/**
 * Recreates, in `targetSchema`, every foreign key found on `sourceSchema`'s tables — the one
 * piece `CREATE TABLE... (LIKE... INCLUDING ALL)` cannot do; Postgres's `LIKE` clause never
 * copies foreign keys, `INCLUDING ALL` notwithstanding. Called after
 * every table already exists in `targetSchema`, since a foreign key can reference a table that
 * sorts later than its own.
 */
async function replayForeignKeys(pool: Pool, sourceSchema: string, targetSchema: string): Promise<void> {
  const foreignKeys = await foreignKeysIn(pool, sourceSchema);
  for (const fk of foreignKeys) {
    const onUpdate = REFERENTIAL_ACTION[fk.confupdtype] ?? "NO ACTION";
    const onDelete = REFERENTIAL_ACTION[fk.confdeltype] ?? "NO ACTION";
    const deferrable = fk.condeferrable ? ` DEFERRABLE INITIALLY ${fk.condeferred ? "DEFERRED" : "IMMEDIATE"}` : "";
    await pool.query(`
      alter table ${quoteIdent(targetSchema)}.${quoteIdent(fk.table_name)}
      add constraint ${quoteIdent(fk.conname)}
      foreign key (${quoteIdentList(fk.columns)})
      references ${quoteIdent(targetSchema)}.${quoteIdent(fk.ref_table_name)} (${quoteIdentList(fk.ref_columns)})
      on update ${onUpdate} on delete ${onDelete}${deferrable}
    `);
  }
}

/**
 * Replays `sourceSchema`'s DDL into a fresh `targetSchema`. Two passes:
 *
 * 1. `CREATE TABLE... (LIKE... INCLUDING ALL)` per table — columns, defaults, identity,
 *    generated columns, not-null, primary key, unique and check constraints, and indexes.
 *    Postgres renames the copied indexes (`accounts_google_sub_key` becomes something else in
 *    the clone) — cosmetic, not a correctness gap; assert on `indexdef`, never on the index name.
 * 2. `replayForeignKeys` — the one thing pass 1 cannot do. Foreign keys were silently absent from every clone. `sessions.account_id`) would have made every integration test run
 *    against a schema with no referential integrity.
 *
 * Exported — not `useIntegrationSchema`'s private detail — so
 * `schema-clone-foreign-keys.test.ts` can call it directly against a scratch schema instead of
 * mutating the shared `template`, which every other integration test file clones concurrently.
 */
export async function cloneSchema(pool: Pool, sourceSchema: string, targetSchema: string): Promise<void> {
  await pool.query(`create schema ${quoteIdent(targetSchema)}`);
  const tables = await tablesIn(pool, sourceSchema);
  for (const table of tables) {
    await pool.query(
      `create table ${quoteIdent(targetSchema)}.${quoteIdent(table)} (like ${quoteIdent(sourceSchema)}.${quoteIdent(table)} including all)`,
    );
  }
  await replayForeignKeys(pool, sourceSchema, targetSchema);
}

export interface IntegrationSchema {
  /** The Postgres schema this test file's rows live in — unique per file, per run. */
  readonly name: string;
  /**
   * `Row extends object`, not `Row extends Record<string, unknown>`. The stricter constraint read
   * well and was wrong in a way only `tsc` sees: TypeScript gives an *implicit* index signature to
   * object **type aliases** but never to **interfaces**, so `query<{ count: string }>` compiled
   * while an identical `interface CountRow` did not — a rule about declaration syntax, not about
   * rows. Nothing here needs the index signature (the implementation forwards to `pg`, whose own
   * generic it does not thread), so the constraint only ever cost callers a workaround, and every
   * `extends Record<string, unknown>` written to satisfy it has since been dropped. Rejected:
   * leaving the constraint and rewriting each named row type as a `type` — that keeps the trap and
   * pays for it once per new test file.
   */
  query<Row extends object = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[] }>;
  /**
   * The Drizzle handle a repository under test is constructed with — the same
   * `createDatabaseHandle` production uses [`src/platform/db/database.ts`], pointed at this
   * file's cloned schema. A test builds `new AccountsRepository(schema.db)` and exercises the
   * real query path; there is no in-memory double anywhere in this suite.
   */
  readonly db: Database;
  /**
   * The pool behind `db`, for a test that needs a session of its own — one that holds or probes a
   * session advisory lock, which lives on the connection that took it.
   */
  readonly pool: Pool;
}

/**
 * Wires `beforeAll` / `afterEach` / `afterAll` for one vitest test file. Call it once
 * per file, at the top of a `describeIntegration` block (or the file's top level) — not inside a
 * single `it`, since the schema is set up once and reused across that file's tests.
 *
 * - `beforeAll` clones a fresh schema from this run's template and points a pool's `search_path` at
 *   it, so every query the returned handle runs is scoped to that schema without qualifying table
 *   names. The template's name is read from the environment rather than a constant, and
 *   `template-schema.ts` says why at length: a fixed name is a global in a database that a second
 *   `vitest run` can also reach.
 * - `afterEach` truncates every table the clone (or the test) created in that schema — so tests
 *   within one file do not see each other's rows either, without needing a schema per test.
 * - `afterAll` drops the schema and closes the pool, so a long-lived `docker compose up` Postgres
 *   does not accumulate one schema per historical test run.
 *
 * **Every pool opened here is bounded.** `max_connections` is 100 on the compose stack and is spent
 * by roughly two dozen worker processes at once, each holding this file's pool *and* the pool of
 * the api it booted. Exhausting it does not fail tidily — it surfaces as `Failed query` inside the
 * server, which the test reads as a 500 from the route it was asserting about. The admin pools want
 * exactly one connection each (a clone, then a drop) and say so; the handle wants a handful, and a
 * default of ten was ten reserved against a budget it never spends.
 */
export function useIntegrationSchema(): IntegrationSchema {
  const schemaName = `test_${randomUUID().replaceAll("-", "")}`;
  let handle: DatabaseHandle | undefined;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: requireDatabaseUrl(), max: 1 });
    try {
      await cloneSchema(admin, templateSchema(), schemaName);
    } finally {
      await admin.end();
    }

    // `searchPath` becomes `options: -c search_path=...`, a libpq startup parameter — every
    // connection this pool opens is scoped to the schema before any query runs on it, no `SET`
    // round-trip and no unawaited query racing a caller's first real query (pg deprecated
    // queuing an unawaited query on a client that already has one in flight — see pg#3151).
    handle = createDatabaseHandle({
      connectionString: requireDatabaseUrl(),
      searchPath: schemaName,
      maxConnections: HARNESS_POOL_MAX,
    });
  });

  afterEach(async () => {
    const pool = handle?.pool;
    if (!pool) return;
    // A test's background work can still hold a row lock here, and Postgres then aborts one side of the
    // deadlock (40P01) — seen on google-drive in a full run. Clearing again is safe.
    for (let attempt = 1; ; attempt++) {
      try {
        return await truncateNonEmpty(pool);
      } catch (error) {
        if (attempt === 3 || (error as { code?: string }).code !== "40P01") throw error;
      }
    }
  });

  async function truncateNonEmpty(pool: Pool): Promise<void> {
    const tables = await tablesIn(pool, schemaName);
    if (tables.length === 0) return;
    // Only the tables holding rows: a `truncate` rewrites every table and index it names, empty or not —
    // ~50 ms for all 43 even idle, after each of ~1,900 tests on one Postgres — and a test writes a
    // handful. No sequence exists to restart, so an empty table has nothing left to clear.
    const { rows } = await pool.query<{ qualified: string }>(
      tables.map((table) => `select '"${schemaName}"."${table}"' as qualified where exists (select 1 from "${schemaName}"."${table}")`).join(" union all "),
    );
    if (rows.length === 0) return;
    await pool.query(`truncate table ${rows.map((row) => row.qualified).join(", ")} restart identity cascade`);
  }

  afterAll(async () => {
    await handle?.close();
    const admin = new Pool({ connectionString: requireDatabaseUrl(), max: 1 });
    try {
      await admin.query(`drop schema if exists "${schemaName}" cascade`);
    } finally {
      await admin.end();
    }
  });

  function require_(): DatabaseHandle {
    if (!handle) {
      throw new Error("useIntegrationSchema: used before beforeAll ran — call it from inside a test/hook");
    }
    return handle;
  }

  return {
    name: schemaName,
    query: (text, params) => require_().pool.query(text, params as unknown[]),
    // A getter, not a value: `beforeAll` has not run when `useIntegrationSchema()` returns, so
    // the handle does not exist yet — a test reads `schema.db` from inside a test body, by which
    // time it does.
    get db(): Database {
      return require_().db;
    },
    get pool(): Pool {
      return require_().pool;
    },
  };
}
