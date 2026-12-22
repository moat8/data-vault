import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pgModule from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConfigService } from "../../src/platform/config/config.service.js";
import { SourceCatalog } from "../../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { MIGRATIONS_FOLDER, runMigrations } from "../../src/platform/db/migrate.js";
import { describeIntegration } from "../support/describe-integration.js";
import { requireDatabaseUrl } from "../support/integration-env.js";
import { EXPERIMENTAL_SOURCES } from "../../src/modules/ingestion/vendored/experimental-source.js";

/**
 * **Migration `0028` splits `connections.display_name` into `path_name` and `account_label`, and
 * this is the file that proves no value is lost either way**.
 *
 * Three claims are checked, and they are the three the effort promised:
 *
 * 1. **Not one Vault path changes.** `path_name` survives byte for byte for the four Sources whose
 *    paths read it (`tldv`, `jira`, `notion`, `linear`) and is `NULL` for every Source whose paths
 *    do not.
 * 2. **The copy precedes both nulls.** Asserted by outcome rather than by reading the file: every
 *    seeded name comes back out of one column or the other, including the ones step 5 and step 6
 *    deliberately erase from the column they were in.
 * 3. **The revert is exact.** `down/0028_…sql` restores a `display_name` byte-identical to the
 *    seeded one, for a row of every registered `source_type`.
 *
 * ## How it gets a pre-0028 database without a partial migration
 *
 * `runMigrations` has no "up to N" — deliberately [`platform/db/migrate.ts`]. So this test migrates
 * the whole chain into a schema of its own and then runs the **down** file, which leaves exactly the
 * shape 0027 left: one `display_name NOT NULL`. That is the pre-state it seeds into, and it means
 * the revert is exercised twice — once to build the fixture, once as the assertion — which is more
 * confidence in it than a one-way test would give, not less.
 *
 * Its own schema and raw SQL, like `migrate-from-zero.test.ts`: `useIntegrationSchema` clones an
 * *already migrated* template, and the point here is the migration. The account and Vault rows are
 * inserted directly rather than built through a sign-in, because this test is about DDL and a column
 * value — it never boots an api, and *never seed a user* is about environments a
 * person can sign in to.
 */
describeIntegration("0028 — two columns out of display_name", () => {
  const { Pool } = pgModule;
  const schemaName = `connection_name_columns_${randomUUID().replaceAll("-", "")}`;
  let admin: InstanceType<typeof Pool>;

  const UP = readFileSync(join(MIGRATIONS_FOLDER, "0028_connection_path_name_and_account_label.sql"), "utf8");
  const DOWN = readFileSync(join(MIGRATIONS_FOLDER, "down", "0028_connection_path_name_and_account_label.sql"), "utf8");

  /**
   * One seeded row per case, and every registered `source_type` appears at least once — the set is
   * asserted against the composition root below, so a Source added to the catalog fails this test
   * rather than quietly going unchecked.
   *
   * `pathName` and `accountLabel` are what 0028 must produce from `displayName`.
   */
  const ROWS: ReadonlyArray<{
    readonly what: string;
    readonly sourceType: string;
    readonly displayName: string;
    readonly pathName: string | null;
    readonly accountLabel: string | null;
  }> = [
    // The four the SPA named for the person, because their connect form never asked. Step 5
    // nulls the label; step 6 nulls the path name for the three whose paths never read it.
    { what: "a Gmail row holding the catalog's own string", sourceType: "gmail", displayName: "Gmail", pathName: null, accountLabel: null },
    { what: "a Drive row", sourceType: "google_drive", displayName: "Google Drive", pathName: null, accountLabel: null },
    { what: "a Calendar row", sourceType: "google_calendar", displayName: "Google Calendar", pathName: null, accountLabel: null },
    // ⚠ Linear keeps its path name and loses only its label: `linear/Linear__<viewer id>/…` is on
    // disk, and this is the whole of why the two columns are allowed to disagree.
    { what: "a Linear row, whose folder is already on disk", sourceType: "linear", displayName: "Linear", pathName: "Linear", accountLabel: null },
    // Step 5 is scoped to a *value*, not a type: a Gmail row holding anything else is a name
    // somebody meant, and it stays.
    { what: "a Gmail row holding something a person would recognise", sourceType: "gmail", displayName: "anna@northwind.test", pathName: null, accountLabel: "anna@northwind.test" },
    // ⚠ The Notion form *did* ask for a name, so a person who typed exactly `Notion` keeps it — a
    // comparison cannot tell their word from ours, and where it cannot, theirs wins.
    { what: "a Notion row the person named `Notion`", sourceType: "notion", displayName: "Notion", pathName: "Notion", accountLabel: "Notion" },
    { what: "a Notion row with a workspace's name", sourceType: "notion", displayName: "Anna's space", pathName: "Anna's space", accountLabel: "Anna's space" },
    { what: "a Jira row", sourceType: "jira", displayName: "Jira 1", pathName: "Jira 1", accountLabel: "Jira 1" },
    // The native Outlook Sources, which left the experimental list: 0028 does not name them either, so a
    // row keeps its label and loses its path name, as every experimental row does.
    { what: "an Outlook Mail row", sourceType: "outlook_mail", displayName: "Outlook Mail 1", pathName: null, accountLabel: "Outlook Mail 1" },
    { what: "an Outlook Calendar row", sourceType: "outlook_calendar", displayName: "Outlook Calendar 1", pathName: null, accountLabel: "Outlook Calendar 1" },
    // Native Zoom left the experimental list  and keeps its terms; Confluence came after 0028.
    { what: "a Zoom row", sourceType: "zoom", displayName: "Zoom 1", pathName: null, accountLabel: "Zoom 1" },
    { what: "a Confluence row", sourceType: "confluence", displayName: "Confluence 1", pathName: null, accountLabel: "Confluence 1" },
    // Native Teams left the experimental list too  and keeps the same terms.
    { what: "a Teams row", sourceType: "teams", displayName: "Teams 1", pathName: null, accountLabel: "Teams 1" },
    { what: "a tl;dv row", sourceType: "tldv", displayName: "tl;dv 1", pathName: "tl;dv 1", accountLabel: "tl;dv 1" },
    // Every experimental Source, from its one list. 0028 predates them,
    // so its path-name keep-list does not name them: a row keeps its label and loses its path name, as Fathom's.
    ...EXPERIMENTAL_SOURCES.map((row) => {
      const name = `${row.display.name} 1`;
      return { what: `a ${row.display.name} row`, sourceType: row.sourceType, displayName: name, pathName: null, accountLabel: name };
    }),
    // ⚠ The three whose paste and database routes fell back to `?? plugin.display.name`: no form asked, so a label equal to the type can only be ours. Nulled,
    // while the real names of the same three types just below are kept.
    { what: "a Slack row holding our fallback", sourceType: "slack", displayName: "Slack", pathName: null, accountLabel: null },
    { what: "a Telegram row holding our fallback", sourceType: "telegram", displayName: "Telegram", pathName: null, accountLabel: null },
    { what: "a PostgreSQL row holding our fallback", sourceType: "postgres", displayName: "PostgreSQL", pathName: null, accountLabel: null },
    { what: "a Slack row", sourceType: "slack", displayName: "Northwind Labs", pathName: null, accountLabel: "Northwind Labs" },
    { what: "a Telegram row", sourceType: "telegram", displayName: "@northwind_archive_bot", pathName: null, accountLabel: "@northwind_archive_bot" },
    { what: "a Fathom row", sourceType: "fathom", displayName: "Fathom 1", pathName: null, accountLabel: "Fathom 1" },
    { what: "an Airtable row", sourceType: "airtable", displayName: "Airtable 1", pathName: null, accountLabel: "Airtable 1" },
    { what: "a Metabase row", sourceType: "metabase", displayName: "Metabase 1", pathName: null, accountLabel: "Metabase 1" },
    { what: "a Shopify row", sourceType: "shopify", displayName: "Shopify 1", pathName: null, accountLabel: "Shopify 1" },
    { what: "an Interactive Brokers row", sourceType: "ibkr", displayName: "IBKR 1", pathName: null, accountLabel: "IBKR 1" },
    // Fireflies left the experimental list above when it was promoted; its row keeps the same terms.
    { what: "a Fireflies row", sourceType: "fireflies", displayName: "Fireflies 1", pathName: null, accountLabel: "Fireflies 1" },
    { what: "a PostgreSQL row", sourceType: "postgres", displayName: "reachout @ 172.19.0.3", pathName: null, accountLabel: "reachout @ 172.19.0.3" },
    { what: "a Fixture row", sourceType: "fixture-files", displayName: "Local samples", pathName: null, accountLabel: "Local samples" },
    { what: "a re-read-in-full Fixture row", sourceType: "fixture-files-always-full", displayName: "Local samples, again", pathName: null, accountLabel: "Local samples, again" },
    // An apostrophe and a quote go through four statements of SQL untouched, or somebody's name is
    // mangled on the way back.
    { what: "a name with the quoting in it", sourceType: "slack", displayName: `O'Hara's "big" team`, pathName: null, accountLabel: `O'Hara's "big" team` },
  ];

  beforeAll(async () => {
    await runMigrations({ connectionString: requireDatabaseUrl(), schema: schemaName });
    // `options`, not a `set search_path` — a libpq startup parameter is scoped to every connection
    // the pool opens, where a `SET` is scoped to whichever one happened to run it [`support/database.ts`].
    admin = new Pool({
      connectionString: requireDatabaseUrl(),
      max: 1,
      options: `-c search_path=${schemaName}`,
    });
  });

  afterAll(async () => {
    await admin.query(`drop schema if exists "${schemaName}" cascade`);
    await admin.end();
  });

  it("seeds every registered source type", () => {
    const registry = new SourceRegistry();
    new SourceCatalog({ config: { fixtureSourceEnabled: true, shopifySourceEnabled: true, ibkrSourceEnabled: true } } as ConfigService, registry).onModuleInit();
    const seeded = new Set(ROWS.map((row) => row.sourceType));
    for (const plugin of registry.list()) {
      expect(seeded, `no row of ${plugin.sourceType} is seeded, so 0028 is untested for it`).toContain(plugin.sourceType);
    }
  });

  it("copies before it nulls, in one transaction, and reverts to the name every row had", async () => {
    // The down file, run first, is what gives us 0027's shape to seed into.
    await inOneTransaction(DOWN);
    await seed();

    await inOneTransaction(UP);

    const afterUp = await readRows();
    for (const [index, expected] of ROWS.entries()) {
      const row = afterUp[index];
      expect(row, `${expected.what} is missing`).toBeDefined();
      expect(row?.path_name, `${expected.what}: path_name`).toBe(expected.pathName);
      expect(row?.account_label, `${expected.what}: account_label`).toBe(expected.accountLabel);
      // The copy really did precede both nulls: nothing fell out of both columns unless 0028 says
      // that value is reconstructible from `source_type` alone.
      const survived = expected.pathName !== null || expected.accountLabel !== null;
      const ours = ["Gmail", "Google Drive", "Google Calendar", "Linear", "Slack", "Telegram", "PostgreSQL"].includes(expected.displayName);
      expect(survived || ours, `${expected.what}: ${expected.displayName} is in neither column`).toBe(true);
    }

    await inOneTransaction(DOWN);

    const afterDown = await admin.query<{ display_name: string }>(
      `select display_name from connections order by created_at, id`,
    );
    expect(afterDown.rows.map((row) => row.display_name)).toEqual(ROWS.map((row) => row.displayName));

    // The `NOT NULL` is back, or the revert has not put the column back the way it found it.
    const { rows } = await admin.query<{ is_nullable: string }>(
      `select is_nullable from information_schema.columns where table_schema = $1 and table_name = 'connections' and column_name = 'display_name'`,
      [schemaName],
    );
    expect(rows[0]?.is_nullable).toBe("NO");
  });

  /** ⚠ `-1`'s equivalent: the forward file's whole safety is that its six statements are atomic. */
  async function inOneTransaction(sql: string): Promise<void> {
    await admin.query("begin");
    try {
      await admin.query(sql.replaceAll("--> statement-breakpoint", ""));
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
  }

  async function seed(): Promise<void> {
    const accountId = randomUUID();
    const vaultId = randomUUID();
    await admin.query(`insert into accounts (id, google_sub, email) values ($1, $2, $3)`, [
      accountId,
      `sub-${accountId}`,
      "anna@northwind.test",
    ]);
    await admin.query(`insert into vaults (id, account_id) values ($1, $2)`, [vaultId, accountId]);

    for (const [index, row] of ROWS.entries()) {
      await admin.query(
        `insert into connections (id, vault_id, source_type, display_name, config, state, created_at)
         values ($1, $2, $3, $4, '{}'::jsonb, 'active', now() + ($5 || ' seconds')::interval)`,
        [randomUUID(), vaultId, row.sourceType, row.displayName, String(index)],
      );
    }
  }

  async function readRows(): Promise<Array<{ path_name: string | null; account_label: string | null }>> {
    const { rows } = await admin.query<{ path_name: string | null; account_label: string | null }>(
      `select path_name, account_label from connections order by created_at, id`,
    );
    return rows;
  }
});
