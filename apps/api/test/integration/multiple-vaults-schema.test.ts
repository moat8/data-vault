import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { addVault } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * Not against the history
 * of SQL files. An Account may own several Vaults; a Vault still has exactly one owner, and a
 * Session cannot point at a Vault of another Account.
 */
describeIntegration("several Vaults of one Account", () => {
  const schema = useIntegrationSchema();

  async function account(): Promise<string> {
    const id = randomUUID();
    await schema.query("insert into accounts (id, email) values ($1, $2)", [id, `${id}@example.test`]);
    return id;
  }

  it("an account can own two vaults", async () => {
    const owner = await account();
    await addVault(schema, owner, "Main");
    await addVault(schema, owner, "Home");

    const { rows } = await schema.query<{ n: number }>("select count(*)::int as n from vaults where account_id = $1", [owner]);
    expect(rows[0]?.n).toBe(2);
  });

  it("vaults carry one owner column and it is NOT NULL", async () => {
    const owners = await schema.query<{ column: string }>(
      `select att.attname::text as column
         from pg_constraint con
         join pg_class cl on cl.oid = con.conrelid
         join pg_namespace ns on ns.oid = cl.relnamespace
         join pg_class ref on ref.oid = con.confrelid
         join unnest(con.conkey) as k(attnum) on true
         join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k.attnum
        where con.contype = 'f' and ns.nspname = $1 and cl.relname = 'vaults' and ref.relname = 'accounts'`,
      [schema.name],
    );
    expect(owners.rows.map((row) => row.column)).toEqual(["account_id"]);

    const nullable = await schema.query<{ is_nullable: string }>(
      "select is_nullable from information_schema.columns where table_schema = $1 and table_name = 'vaults' and column_name = 'account_id'",
      [schema.name],
    );
    expect(nullable.rows).toEqual([{ is_nullable: "NO" }]);
  });

  it("two vaults of one account cannot share a name, case-insensitively", async () => {
    const owner = await account();
    await addVault(schema, owner, "Work");

    await expect(addVault(schema, owner, "work")).rejects.toMatchObject({ code: "23505" });
  });

  it("a session cannot point at another account's vault", async () => {
    const mine = await account();
    await addVault(schema, mine, "Main");
    const theirs = await addVault(schema, await account(), "Main");

    await expect(
      schema.query(
        `insert into sessions (id, account_id, vault_id, token_sha256, authenticated_at, expires_at)
         values ($1, $2, $3, $4, now(), now() + interval '1 day')`,
        [randomUUID(), mine, theirs, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
});
