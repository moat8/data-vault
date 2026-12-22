import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { DbExecutor } from "../database.js";
import { ScopeResolutionError, requireVaultScope, type VaultScope } from "./vault-scope.js";

/**
 * The raw-SQL escape hatch, scoped.
 *
 * A repository that needs SQL Drizzle's builder cannot express writes it here instead of reaching
 * for `db.execute`, and gets three things the bare call does not have:
 *
 * 1. The scope is a **constructor argument**, so there is no way to open this handle without one.
 * 2. The vault id is available *only* as an already-parameterised fragment handed to the builder
 *    callback — a query cannot mention the tenant by string-pasting it, so the escape hatch is
 *    also the injection-safe path.
 * 3. **The built query is checked before it runs.** If the fragment never made it into the SQL,
 *    the call throws instead of executing an unscoped statement. That is the difference between
 *    "the helper offers you the scope" and "the helper will not run a query that ignored it".
 *
 * What it cannot check: *where* the fragment landed. `where vault_id = $1` and
 * `where true or vault_id = $1` both pass. Deliberate — a SQL semantic analyser here would be a
 * second query planner, and the property that carries the weight is that the tenant reached the
 * statement at all, which is exactly the line the prototype omitted.
 */
export class ScopedDatabase {
  readonly #db: DbExecutor;
  readonly #scope: VaultScope;

  private constructor(db: DbExecutor, scope: VaultScope) {
    this.#db = db;
    this.#scope = scope;
  }

  /**
   * The only constructor. `requireVaultScope` is the runtime half of the invariant — fail closed.
   *
   * Takes a `DbExecutor` and not a `Database` [widened at L3]: reconciliation's slice delete is
   * raw SQL that runs **inside the transaction that bumps `manifest_version`**, and a
   * signature that accepted only the pooled handle would have forced a cast at exactly the
   * boundary the invariant lives on — the same reason `DbExecutor` exists at all.
   */
  static for(db: DbExecutor, scope: VaultScope): ScopedDatabase {
    return new ScopedDatabase(db, requireVaultScope(scope));
  }

  get scope(): VaultScope {
    return this.#scope;
  }

  get vaultId(): string {
    return this.#scope.vaultId;
  }

  /**
   * Builds and runs a raw statement. The callback receives the scope's fragments; the returned
   * `SQL` must use `vaultId` or the query is refused.
   *
   * ```ts
   * await scoped.execute<{ count: string }>(
   *   ({ vaultId }) => sql`select count(*) from probe_rows where vault_id = ${vaultId}`,
   * );
   * ```
   */
  async execute<Row extends Record<string, unknown> = Record<string, unknown>>(
    build: (fragments: ScopeFragments) => SQL,
  ): Promise<Row[]> {
    const query = build({ vaultId: sql`${this.#scope.vaultId}` });
    this.#assertMentionsScope(query);
    const result = await this.#db.execute<Row>(query);
    // Drizzle types raw rows as `Assume<Row, QueryResultRow>`; the caller's `Row` is the shape it
    // asked for, and a raw query is unchecked either way — that is what "escape hatch" means.
    return result.rows as Row[];
  }

  #assertMentionsScope(query: SQL): void {
    // `sqlToQuery` is the same rendering Drizzle does before sending, so this inspects the
    // statement that would actually run — not the caller's intent.
    const { params } = new PgDialect().sqlToQuery(query);
    if (!params.includes(this.#scope.vaultId)) {
      throw new ScopeResolutionError(
        "refusing to run a raw query that never referenced its VaultScope — interpolate the " +
          "`vaultId` fragment the builder callback is handed, or the statement is unscoped",
      );
    }
  }
}

/** What `ScopedDatabase.execute`'s callback is handed. One member today; the shape is the point. */
export interface ScopeFragments {
  /** The scope's vault id, already a bound parameter. */
  readonly vaultId: SQL;
}
