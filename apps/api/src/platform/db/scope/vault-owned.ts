import { type SQL, eq } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { requireVaultScope, type VaultScope } from "./vault-scope.js";

/**
 * The query-builder half of the scoping mechanism, next to
 * [`scoped-database.ts`](./scoped-database.ts)'s raw-SQL half.
 *
 * `ownedByVault(table, scope)` is how a scoped repository writes its `where`. Two things it buys
 * over `eq(table.vaultId, scope.vaultId)` written out by hand:
 *
 * - **The table must be Vault-owned.** `VaultOwnedTable` requires a `vaultId` column, so pointing
 *   this at `accounts` — a table with no tenant — is a compile error rather than a query that
 *   filters on `undefined`.
 * - **The scope is re-checked at runtime.** A value that reached here through `any` or a
 *   two-step cast fails closed  instead of building `where vault_id = undefined`,
 *   which Postgres would happily accept as `where vault_id = null` — zero rows on a read, and a
 *   silently unscoped `delete` if the caller had built one.
 */

/** Structural requirement, not a base class: any Drizzle table carrying a `vault_id` column. */
export interface VaultOwnedTable {
  readonly vaultId: PgColumn;
}

/** The tenant predicate. Compose it with `and(...)` for anything else a query needs. */
export function ownedByVault(table: VaultOwnedTable, scope: VaultScope): SQL {
  const checked = requireVaultScope(scope);
  return eq(table.vaultId, checked.vaultId);
}

/** The value a scoped `insert` writes into `vault_id`; there is no other way to fill the column. */
export function vaultIdFor(scope: VaultScope): string {
  return requireVaultScope(scope).vaultId;
}
