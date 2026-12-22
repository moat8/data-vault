import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pgModule from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATIONS_FOLDER, runMigrations } from "../../src/platform/db/migrate.js";
import { describeIntegration } from "../support/describe-integration.js";
import { requireDatabaseUrl } from "../support/integration-env.js";

/**
 * *"`pnpm --filter @moat8/api migrate` builds the schema from zero on an empty database"*
 *  and *"a migration is tested by running it from zero on an empty
 * database in CI"*, as a test rather than as a step someone remembers.
 *
 * "Empty database" is here an empty Postgres *schema* — the same substitution the harness makes
 * everywhere [`support/template-schema.ts`], and the same one `runMigrations` supports for it.
 * This file does not use `useIntegrationSchema`, because that clones an *already migrated*
 * template; the point of this one is the migration itself, starting from nothing.
 */
describeIntegration("migrations from zero", () => {
  const { Pool } = pgModule;
  const schemaName = `migrate_from_zero_${randomUUID().replaceAll("-", "")}`;
  // Opened in `beforeAll`, not here: a `describe.skip` body still *runs* to collect its tests, so
  // touching `DATABASE_URL` at this level would throw during collection instead of skipping.
  let admin: InstanceType<typeof Pool>;

  beforeAll(() => {
    // `max: 1`, as every pool in this suite is bounded: `max_connections` is one budget shared by
    // every worker process at once, and exhausting it surfaces as `Failed query` inside whichever
    // api happened to be serving a request [`support/database.ts`].
    admin = new Pool({ connectionString: requireDatabaseUrl(), max: 1 });
  });

  afterAll(async () => {
    await admin.query(`drop schema if exists "${schemaName}" cascade`);
    await admin.end();
  });

  it("creates the whole schema on an empty one, and is idempotent on a second run", async () => {
    const first = await runMigrations({ connectionString: requireDatabaseUrl(), schema: schemaName });

    expect(first.schema).toBe(schemaName);

    const tablesAfterFirst = await tableNames();
    expect(tablesAfterFirst).toContain("accounts");
    // The newest migration's table, named explicitly: "from zero" is only a claim about the whole
    // chain if the *last* link is checked as well as the first. `oauth_states` (0006) is also the
    // first table to arrive after the folder had six reviewed migrations in it, so a journal entry
    // whose tag no longer matches its file would surface here as a missing table rather than as a
    // silently short run.
    expect(tablesAfterFirst).toContain("oauth_states");
    // The journal lives in the target schema, so dropping the schema really resets the state.
    expect(tablesAfterFirst).toContain("__drizzle_migrations");

    // Running it twice is what a redeploy does; the second run must apply nothing and not fail.
    await runMigrations({ connectionString: requireDatabaseUrl(), schema: schemaName });

    // One journal row per reviewed migration, read from the journal itself rather than hard-coded
    // — the count changed the moment L1 added a second migration, and the assertion that matters
    // is "the second run applied nothing", not the literal number.
    const { rows } = await admin.query<{ count: string }>(
      `select count(*)::text as count from "${schemaName}"."__drizzle_migrations"`,
    );
    expect(rows[0]?.count).toBe(String(migrationCount()));
  });

  it("writes accounts exactly as the reviewed migration declares", async () => {
    await runMigrations({ connectionString: requireDatabaseUrl(), schema: schemaName });

    const { rows } = await admin.query<{ indexdef: string }>(
      `select indexdef from pg_indexes where schemaname = $1 and tablename = 'accounts' order by indexname`,
      [schemaName],
    );

    expect(rows.map((row) => row.indexdef).join("\n")).toContain("accounts_google_sub_key");
    expect(rows.map((row) => row.indexdef).join("\n")).toContain("UNIQUE INDEX");
  });

  it("keeps the unused Vault freshness columns as a rollback window", async () => {
    await runMigrations({ connectionString: requireDatabaseUrl(), schema: schemaName });
    expect(await vaultColumns()).toEqual(expect.arrayContaining(["last_refresh_at", "last_refresh_error"]));
  });

  it("refuses a schema name it would have to interpolate unsafely", async () => {
    await expect(
      runMigrations({ connectionString: requireDatabaseUrl(), schema: 'public"; drop table accounts; --' }),
    ).rejects.toThrow(/unsafe schema name/);
  });

  function migrationCount(): number {
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as {
      entries: unknown[];
    };
    return journal.entries.length;
  }

  async function vaultColumns(): Promise<string[]> {
    const { rows } = await admin.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = $1 and table_name = 'vaults'`,
      [schemaName],
    );
    return rows.map((row) => row.column_name);
  }

  async function tableNames(): Promise<string[]> {
    const { rows } = await admin.query<{ table_name: string }>(
      `select table_name from information_schema.tables where table_schema = $1`,
      [schemaName],
    );
    return rows.map((row) => row.table_name);
  }
});
