import { sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns, vaultIdColumn } from "../columns.js";
import type { Database } from "../database.js";
import { newUuidV7 } from "../uuid.js";
import { ScopedDatabase } from "./scoped-database.js";
import { ownedByVault, vaultIdFor } from "./vault-owned.js";
import type { VaultScope } from "./vault-scope.js";

/**
 * A Vault-owned table and its repository, existing **only** to prove the scope mechanism against
 * a real Postgres and a real compiler. Same role `platform/http/wire-contract-probe.ts` plays for the wire contract, and the
 * same reason: L0b is not allowed to design the real tenant tables (that is L1's `vaults`,
 * `sessions` and L2's `devices`), so without a probe the mechanism would ship untested against
 * anything but itself.
 *
 * **This table is not in any migration and must never be.** `drizzle.config.ts` collects
 * `src/**\/*.table.ts`; this file is a `.repository.ts`, so `drizzle-kit generate` does not see
 * it. The integration test creates it in its own cloned schema with `PROBE_TABLE_DDL` below.
 *
 * Delete it the day a real Vault-owned repository exists and its tests cover the same ground.
 */

export const scopeProbeRows = pgTable("scope_probe_rows", {
  id: idColumn(),
  vaultId: vaultIdColumn(),
  note: text("note").notNull(),
  ...timestampColumns(),
});

/** The DDL an integration test runs in its own schema — the probe's table, never migrated. */
export const PROBE_TABLE_DDL = `
  create table scope_probe_rows (
    id uuid primary key,
    vault_id uuid not null,
    note text not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )
`;

export interface ScopeProbeRow {
  readonly id: string;
  readonly note: string;
}

/**
 * Every method takes the scope **first**. There is no overload without it, and no `vaultId`
 * parameter anywhere — `apps/api/test/scope-first-parameter.test.ts` walks every
 * `*.repository.ts` under `src/` and fails the build if one appears.
 */
export class ScopeProbeRepository {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /** The tenant column is filled from the scope; a caller cannot pass a vault id of its own. */
  async insert(scope: VaultScope, note: string): Promise<string> {
    const id = newUuidV7();
    await this.#db.insert(scopeProbeRows).values({ id, vaultId: vaultIdFor(scope), note });
    return id;
  }

  /** The query-builder path: the `where` comes from the scope, so there is no version without it. */
  async list(scope: VaultScope): Promise<ScopeProbeRow[]> {
    const rows = await this.#db
      .select({ id: scopeProbeRows.id, note: scopeProbeRows.note })
      .from(scopeProbeRows)
      .where(ownedByVault(scopeProbeRows, scope));
    return rows;
  }

  /** The raw-SQL path, through `ScopedDatabase` and never `db.execute`. */
  async countByRawSql(scope: VaultScope): Promise<number> {
    const rows = await ScopedDatabase.for(this.#db, scope).execute<{ count: string }>(
      ({ vaultId }) => sql`select count(*)::text as count from scope_probe_rows where vault_id = ${vaultId}`,
    );
    return Number(rows[0]?.count ?? 0);
  }
}
