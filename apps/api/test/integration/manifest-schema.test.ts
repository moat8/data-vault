import { expect, it } from "vitest";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * The two tables' **constraints**, read out of the catalogue of a real cloned schema.
 *
 * Every assertion here is on `indexdef` and never on an index *name*: the harness clones each test
 * file's schema with `CREATE TABLE … LIKE … INCLUDING ALL`, and Postgres **renames the copied
 * indexes**. A test asserting on a name passes in the template and
 * fails in a clone, which is the trap this comment exists to keep the next person out of.
 *
 * Both uniques on `manifest_files` are policy rather than lookup indexes, and they say different
 * things — one makes a path collision loud, the other is the object's identity and is what makes a
 * rename *move*. `reconciliation.test.ts` proves the behaviour; this file proves the constraints
 * that behaviour rests on are actually in the database a clone runs against.
 *
 * `oauth_states` joined it with migration 0008 for exactly that reason and no other: its single-use
 * burn is *one conditional write*, so the unique index it burns through is not a
 * lookup optimisation that a clone may quietly lack — it is the reason two racing callbacks cannot
 * both win. A behavioural test of the burn written against a clone with no unique index would pass
 * while the real database was the only thing holding the invariant.
 */
describeIntegration("the schema constraints a clone actually runs against", () => {
  const schema = useIntegrationSchema();

  const indexDefsOf = async (table: string): Promise<string[]> => {
    const { rows } = await schema.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = $1 and tablename = $2",
      [schema.name, table],
    );
    // The schema name is per-file and random; strip it so the expectation is about the shape.
    return rows.map((row) => row.indexdef.replaceAll(`${schema.name}.`, "")).sort();
  };

  it("constrains memberships to two existing, distinct files with a child lookup index", async () => {
    const defs = await indexDefsOf("manifest_file_memberships");
    expect(defs).toContainEqual(expect.stringMatching(/CREATE UNIQUE INDEX .* USING btree \(parent_file_id, child_file_id\)/));
    expect(defs).toContainEqual(expect.stringMatching(/CREATE INDEX .* USING btree \(child_file_id\)/));
    const { rows } = await schema.query<{ type: string; definition: string }>(
      `select contype::text as type, pg_get_constraintdef(c.oid) as definition
       from pg_constraint c join pg_class t on t.oid = c.conrelid
       join pg_namespace n on n.oid = t.relnamespace
       where n.nspname = $1 and t.relname = 'manifest_file_memberships'`, [schema.name],
    );
    expect(rows.filter((row) => row.type === "f").map((row) => row.definition)).toEqual([
      expect.stringContaining("REFERENCES manifest_files(id) ON DELETE CASCADE"),
      expect.stringContaining("REFERENCES manifest_files(id) ON DELETE CASCADE"),
    ]);
    expect(rows).toContainEqual({ type: "c", definition: "CHECK ((parent_file_id <> child_file_id))" });
    const columns = await schema.query<{ column_name: string; is_nullable: string }>(
      `select column_name, is_nullable from information_schema.columns
       where table_schema = $1 and table_name = 'manifest_file_memberships' order by column_name`, [schema.name],
    );
    expect(columns.rows).toEqual([
      { column_name: "child_file_id", is_nullable: "NO" },
      { column_name: "parent_file_id", is_nullable: "NO" },
    ]);
  });

  it("gives manifest_files both uniques — the path collision and the object's identity", async () => {
    const defs = await indexDefsOf("manifest_files");

    expect(defs).toContainEqual(
      expect.stringMatching(/CREATE UNIQUE INDEX .* ON manifest_files USING btree \(vault_id, "?path"?\)/),
    );
    const identity =
      "CREATE UNIQUE INDEX .* ON manifest_files USING btree " +
      "\\(vault_id, connection_id, source_type, source_object_id, kind\\)";
    expect(defs).toContainEqual(expect.stringMatching(new RegExp(identity)));
  });

  /** Every foreign key declared on `manifest_files`, with the delete action Postgres recorded. */
  const manifestForeignKeys = async (): Promise<{ conname: string; ref: string; confdeltype: string }[]> => {
    const { rows } = await schema.query<{ conname: string; ref: string; confdeltype: string }>(
      `select con.conname::text as conname, refcl.relname::text as ref, con.confdeltype::text as confdeltype
       from pg_constraint con
       join pg_class cl on cl.oid = con.conrelid
       join pg_namespace ns on ns.oid = cl.relnamespace
       join pg_class refcl on refcl.oid = con.confrelid
       where con.contype = 'f' and ns.nspname = $1 and cl.relname = 'manifest_files'`,
      [schema.name],
    );
    return rows;
  };

  it("gives buffer_objects one row per (vault, content hash), and an expiry index for the sweep", async () => {
    const defs = await indexDefsOf("buffer_objects");

    expect(defs).toContainEqual(
      expect.stringMatching(/CREATE UNIQUE INDEX .* ON buffer_objects USING btree \(vault_id, content_hash\)/),
    );
    // Not vault-prefixed on purpose: the sweep is cron's, has no principal and therefore no scope,
    // and its query is `expires_at <= now()` across every Vault.
    expect(defs).toContainEqual(expect.stringMatching(/CREATE INDEX .* ON buffer_objects USING btree \(expires_at\)/));
  });

  it("has no foreign key from a Manifest row to a Buffer row — the link is the hash", async () => {
    // A foreign key must be nulled when the object is purged, which means **purge
    // writes to the Manifest** — exactly what the prototype did (`store.js:1396` blanked
    // `storage_key = ''`), and why its own first measurement pass was fooled by counting NULLs.
    //
    // The Manifest points at a Connection by key and at the Buffer by hash.
    const refs = await manifestForeignKeys();

    expect(refs.map((row) => row.ref).sort()).toEqual(["connections", "vaults"]);
    expect(refs.map((row) => row.ref)).not.toContain("buffer_objects");
  });

  it("references connections from connection_id, and the delete action is NO ACTION", async () => {
    // **The one thing this constraint must not be.** A cascade would delete Manifest rows *without
    // bumping `manifest_version`*, and a Device compares that version for equality only — so it
    // would read an unchanged version over a Manifest that had lost rows and conclude nothing had
    // changed. Which is the single failure this
    // layer exists to prevent.
    //
    // The delete that *is* allowed is `ReconciliationService.purgeConnection`, which deletes the
    // slice, expires the unreferenced Buffer objects and bumps the version in one transaction.
    const refs = await manifestForeignKeys();
    const toConnections = refs.find((row) => row.ref === "connections");

    expect(toConnections).toBeDefined();
    // `a` is `NO ACTION` in `pg_constraint.confdeltype`; `c` would be `CASCADE`.
    expect(toConnections?.confdeltype).toBe("a");
  });

  it("gives oauth_states the unique the burn spends, and an expiry index for the sweep", async () => {
    const defs = await indexDefsOf("oauth_states");

    // Unique as policy, not as a lookup: two rows sharing a hash would be two flows one `state`
    // could burn, and the burn is `update … where state_sha256 = $1 and used_at is null and
    // expires_at > now() returning *` — one statement, so a replay loses the race rather than
    // being caught by a check that ran before it.
    expect(defs).toContainEqual(
      expect.stringMatching(/CREATE UNIQUE INDEX .* ON oauth_states USING btree \(state_sha256\)/),
    );
    // Not vault-prefixed, on the same grounds as `buffer_objects_expires_at_idx`: the sweep is
    // housekeeping's, has no principal and therefore no scope, and its query is
    // `expires_at <= now()` across every Vault.
    expect(defs).toContainEqual(expect.stringMatching(/CREATE INDEX .* ON oauth_states USING btree \(expires_at\)/));
  });

  it("cascades oauth_states from both the Vault and the Connection", async () => {
    // Unlike `manifest_files`, a cascade is right here and the asymmetry is the point. an abandoned
    // flow has nothing to keep once its Connection is gone. no version to bump, no file on
    // anybody's disk. Same table, two foreign keys, two different
    // answers to "what does deleting the parent owe anyone".
    const { rows } = await schema.query<{ ref: string; confdeltype: string }>(
      `select refcl.relname::text as ref, con.confdeltype::text as confdeltype
       from pg_constraint con
       join pg_class cl on cl.oid = con.conrelid
       join pg_namespace ns on ns.oid = cl.relnamespace
       join pg_class refcl on refcl.oid = con.confrelid
       where con.contype = 'f' and ns.nspname = $1 and cl.relname = 'oauth_states'`,
      [schema.name],
    );

    expect(rows.map((row) => row.ref).sort()).toEqual(["connections", "vaults"]);
    // `c` is CASCADE in `pg_constraint.confdeltype`; `a` would be NO ACTION.
    expect(rows.map((row) => row.confdeltype)).toEqual(["c", "c"]);
  });

  it("adds the five cursor columns to connections, four of them nullable", async () => {
    // The nullability *is* the decision: `null` reads as "the next read is full",
    // "never read completely", "no flow has completed" and "nothing to say" respectively, which is
    // why the migration needed no backfill and was recorded rather than escalated. The fifth is the
    // exception with a default, so it needs none either.
    const { rows } = await schema.query<{ column_name: string; is_nullable: string; column_default: string | null }>(
      `select column_name, is_nullable, column_default from information_schema.columns
       where table_schema = $1 and table_name = 'connections'
         and column_name in ('cursor', 'last_full_read_at', 'granted_scopes', 'cursor_reset', 'force_full_next_read')
       order by column_name`,
      [schema.name],
    );

    expect(rows.filter((row) => row.is_nullable === "YES").map((row) => row.column_name)).toEqual([
      "cursor",
      "cursor_reset",
      "granted_scopes",
      "last_full_read_at",
    ]);
    const forceFull = rows.find((row) => row.column_name === "force_full_next_read");
    expect(forceFull?.is_nullable).toBe("NO");
    expect(forceFull?.column_default).toBe("false");
  });

  it("starts manifest_version at 0 and types it as a bigint", async () => {
    const { rows } = await schema.query<{ column_default: string | null; data_type: string; is_nullable: string }>(
      `select column_default, data_type, is_nullable from information_schema.columns
       where table_schema = $1 and table_name = 'vaults' and column_name = 'manifest_version'`,
      [schema.name],
    );

    expect(rows[0]?.data_type).toBe("bigint");
    expect(rows[0]?.is_nullable).toBe("NO");
    expect(rows[0]?.column_default).toBe("0");
  });
});
