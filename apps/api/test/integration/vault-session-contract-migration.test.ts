import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { SessionsRepository } from "../../src/modules/identity/unscoped/sessions.repository.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

const migration = new URL("../../drizzle/0058_session_vault_required.sql", import.meta.url);

describeIntegration("the 0058 session Vault migration", () => {
  const schema = useIntegrationSchema();
  async function apply(): Promise<number> {
    const sql = await readFile(migration, "utf8");
    const client = await schema.pool.connect();
    try {
      const start = performance.now();
      await client.query("begin");
      await client.query(sql);
      await client.query("commit");
      const elapsed = performance.now() - start;
      client.release();
      return elapsed;
    } catch (error) {
      client.release(true);
      throw error;
    }
  }
  async function seeded() {
    await schema.query("alter table sessions alter column vault_id drop not null");
    const account = randomUUID(), first = randomUUID(), second = randomUUID();
    await schema.query("insert into accounts (id, email) values ($1, 'migration@example.test')", [account]);
    await schema.query("insert into vaults (id, account_id, name, created_at) values ($1, $3, 'First', '2020-01-01'), ($2, $3, 'Second', '2021-01-01')", [first, second, account]);
    await schema.query("insert into sessions (id, account_id, vault_id, token_sha256, authenticated_at, expires_at) values ($1, $3, null, 'one', now(), now()), ($2, $3, $4, 'two', now(), now())", [randomUUID(), randomUUID(), account, second]);
    await apply();
    return {account, first, second};
  }
  it("a session left without a vault is put on the oldest vault", async () => {
    const {first} = await seeded();
    expect((await schema.query("select vault_id from sessions where token_sha256 = 'one'")).rows).toEqual([{vault_id: first}]);
    expect((await new SessionsRepository(schema.db).findByTokenHash("one"))?.vaultId).toBe(first);
  });
  it("a session already on a second vault stays there", async () => {
    const {second} = await seeded();
    expect((await schema.query("select vault_id from sessions where token_sha256 = 'two'")).rows).toEqual([{vault_id: second}]);
  });
  it("a session without vault_id is refused after the migration", async () => {
    const {account} = await seeded();
    await expect(schema.query("insert into sessions (id, account_id, token_sha256, authenticated_at, expires_at) values ($1, $2, 'three', now(), now())", [randomUUID(), account])).rejects.toMatchObject({code: "23502"});
  });
  it.runIf(process.env.MOAT8_MIGRATION_ROWS)("0058 finishes within one second at the measured size", async () => {
    const [accounts, sessions, missing] = (process.env.MOAT8_MIGRATION_ROWS ?? "").split(":").map(Number);
    await schema.query("alter table sessions alter column vault_id drop not null");
    await schema.query("insert into accounts (id, email) select gen_random_uuid(), 'load-' || g || '@example.test' from generate_series(1, $1::int) g", [accounts]);
    await schema.query("insert into vaults (id, account_id) select gen_random_uuid(), id from accounts");
    await schema.query("insert into sessions (id, account_id, token_sha256, authenticated_at, expires_at) select gen_random_uuid(), a.ids[1 + g % array_length(a.ids, 1)], md5(g::text) || md5(random()::text), now(), now() from generate_series(1, $1::int) g, (select array_agg(id) as ids from accounts) a", [sessions]);
    const elapsed = await apply();
    console.log(`0058 migration: ${elapsed.toFixed(1)} ms`);
    expect(missing).toBe(sessions);
    expect(elapsed).toBeLessThan(1000);
  }, 300_000);
});
