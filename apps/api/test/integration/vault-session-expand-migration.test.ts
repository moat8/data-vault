import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * **0057 over a populated schema of the release before it**. The file's own
 * clone is taken back to 0056 by hand, rows an older server wrote are seeded, and the reviewed file
 * runs in one transaction, as drizzle runs it. There is no backfill to prove: existing sessions keep
 * `vault_id` null. Release 2 removes the old authentication fallback.
 */
const MIGRATION = new URL("../../drizzle/0057_vault_names_and_session_vault.sql", import.meta.url);

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

describeIntegration("the 0057 expand migration", () => {
  const schema = useIntegrationSchema();

  /** The clone is migrated to the newest file; this puts back what 0057 changed. */
  async function revertTo0056(): Promise<void> {
    await schema.query("alter table sessions drop column vault_id");
    await schema.query("alter table oauth_provider_state drop column vault_id");
    const { rows } = await schema.query<{ name: string }>(
      `select ci.relname::text as name
         from pg_index i
         join pg_class ct on ct.oid = i.indrelid
         join pg_class ci on ci.oid = i.indexrelid
         join pg_namespace ns on ns.oid = ct.relnamespace
        where ns.nspname = $1 and ct.relname = 'vaults' and not i.indisprimary`,
      [schema.name],
    );
    for (const { name } of rows) await schema.query(`drop index "${name}"`);
    await schema.query("alter table vaults drop column name");
    await schema.query('create unique index "vaults_account_id_key" on "vaults" using btree ("account_id")');
  }

  /** One transaction, as drizzle's migrator runs every pending file. Answers milliseconds. */
  async function apply0057(): Promise<number> {
    const sql = await readFile(MIGRATION, "utf8");
    const client = await schema.pool.connect();
    let broken = false;
    try {
      const started = performance.now();
      await client.query("begin");
      await client.query(sql);
      await client.query("commit");
      return performance.now() - started;
    } catch (error) {
      broken = true;
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async function seedOlderServerRows(): Promise<{ account: string; vault: string; sessions: string[] }> {
    const account = randomUUID();
    const vault = randomUUID();
    await schema.query("insert into accounts (id, email) values ($1, 'expand-migration@example.test')", [account]);
    await schema.query("insert into vaults (id, account_id) values ($1, $2)", [vault, account]);
    const sessions = [randomUUID(), randomUUID()];
    for (const id of sessions) {
      await schema.query(
        `insert into sessions (id, account_id, token_sha256, authenticated_at, expires_at)
         values ($1, $2, $3, now(), now() + interval '14 days')`,
        [id, account, hashOf(id)],
      );
    }
    return { account, vault, sessions };
  }

  it("existing vaults are named Main", async () => {
    await revertTo0056();
    const { vault } = await seedOlderServerRows();
    await apply0057();

    const { rows } = await schema.query<{ name: string }>("select name from vaults where id = $1", [vault]);
    expect(rows).toEqual([{ name: "Main" }]);
  });

  it("existing sessions keep vault_id null", async () => {
    await revertTo0056();
    await seedOlderServerRows();
    await apply0057();

    const { rows } = await schema.query<{ vault_id: string | null }>("select vault_id from sessions order by id");
    expect(rows).toEqual([{ vault_id: null }, { vault_id: null }]);
  });

  it("a session written by an older server, without vault_id, is accepted", async () => {
    await revertTo0056();
    const { account } = await seedOlderServerRows();
    await apply0057();

    await expect(
      schema.query(
        `insert into sessions (id, account_id, token_sha256, authenticated_at, expires_at)
         values ($1, $2, $3, now(), now() + interval '14 days')`,
        [randomUUID(), account, hashOf("after-0057")],
      ),
    ).resolves.toBeDefined();
  });

  /** Task 7 runs it with twice the production sizes from preflight: `<accounts>:<sessions>`. */
  it.runIf(process.env.MOAT8_MIGRATION_ROWS)(
    "0057 finishes within one second at the measured size",
    async () => {
      const [accounts, sessions] = (process.env.MOAT8_MIGRATION_ROWS ?? "").split(":").map(Number);
      await revertTo0056();
      await schema.query(
        "insert into accounts (id, email) select gen_random_uuid(), 'load-' || g || '@example.test' from generate_series(1, $1::int) g",
        [accounts],
      );
      await schema.query("insert into vaults (id, account_id) select gen_random_uuid(), id from accounts");
      await schema.query(
        `insert into sessions (id, account_id, token_sha256, authenticated_at, expires_at)
         select gen_random_uuid(), a.ids[1 + g % array_length(a.ids, 1)], md5(g::text) || md5(random()::text), now(), now() + interval '14 days'
           from generate_series(1, $1::int) g, (select array_agg(id) as ids from accounts) a`,
        [sessions],
      );

      expect(await apply0057()).toBeLessThan(1000);
    },
    300_000,
  );
});
