import { sql } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  PROBE_TABLE_DDL,
  ScopeProbeRepository,
} from "../../src/platform/db/scope/scope-probe.repository.js";
import { ScopedDatabase } from "../../src/platform/db/scope/scoped-database.js";
import { ScopeResolutionError } from "../../src/platform/db/scope/vault-scope.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * The scope mechanism against real Postgres. The type tests
 * (`../scope-type-invariants.test.ts`, `../scope-first-parameter.test.ts`) prove the unscoped
 * call cannot be *written*; this file proves that when the scoped call is written, the rows the
 * database returns really are one tenant's.
 *
 * It runs over the probe table [`scope-probe.repository.ts`], not a real one: L0b is not allowed
 * to design `vaults`, `sessions` or `devices`, and shipping the mechanism with no end-to-end
 * evidence would be worse. The probe's DDL is created here, in this file's own cloned schema —
 * it is in no migration.
 */
describeIntegration("VaultScope against real Postgres", () => {
  const schema = useIntegrationSchema();
  const alice = vaultScopeForTest();
  const bob = vaultScopeForTest();

  beforeAll(async () => {
    await schema.query(PROBE_TABLE_DDL);
  });

  it("returns only the scope's rows, and the other tenant's are invisible", async () => {
    const repo = new ScopeProbeRepository(schema.db);
    await repo.insert(alice, "alice-one");
    await repo.insert(alice, "alice-two");
    await repo.insert(bob, "bob-only");

    const aliceRows = await repo.list(alice);
    const bobRows = await repo.list(bob);

    expect(aliceRows.map((row) => row.note).sort()).toEqual(["alice-one", "alice-two"]);
    expect(bobRows.map((row) => row.note)).toEqual(["bob-only"]);
  });

  it("writes the tenant column from the scope, never from an argument", async () => {
    const repo = new ScopeProbeRepository(schema.db);
    const id = await repo.insert(alice, "written-under-alice");

    const { rows } = await schema.query<{ vault_id: string }>(`select vault_id from scope_probe_rows where id = $1`, [
      id,
    ]);

    expect(rows[0]?.vault_id).toBe(alice.vaultId);
  });

  it("scopes the raw-SQL escape hatch too", async () => {
    const repo = new ScopeProbeRepository(schema.db);
    await repo.insert(alice, "one");
    await repo.insert(alice, "two");
    await repo.insert(bob, "three");

    expect(await repo.countByRawSql(alice)).toBe(2);
    expect(await repo.countByRawSql(bob)).toBe(1);
  });

  it("refuses to run a raw query that never mentioned the scope", async () => {
    // A raw query
    // that drops the tenant is not "unchecked", it does not run.
    const scoped = ScopedDatabase.for(schema.db, alice);

    await expect(scoped.execute(() => sql`select count(*) from scope_probe_rows`)).rejects.toThrow(
      ScopeResolutionError,
    );
  });

  it("refuses to open a scoped handle over a forged scope", async () => {
    const forged = { vaultId: alice.vaultId } as unknown as ReturnType<typeof vaultScopeForTest>;

    expect(() => ScopedDatabase.for(schema.db, forged)).toThrow(ScopeResolutionError);
  });

  it("cannot be talked into an unscoped read by an empty result", async () => {
    // Fail-closed, stated as data: a scope with no rows returns none — not "everything", which
    // is what a `where vault_id = null` degradation would look like from the outside.
    const repo = new ScopeProbeRepository(schema.db);
    await repo.insert(alice, "only-alice");

    const stranger = vaultScopeForTest();

    expect(await repo.list(stranger)).toEqual([]);
    expect(await repo.countByRawSql(stranger)).toBe(0);
  });
});
