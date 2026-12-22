import { type SqlText, ident, sql } from "../../sql-text.js";

/**
 * **The effective order of one relation**  — always total, so `LIMIT N` names the same rows until
 * the data changes.
 *
 * A pure function of the catalog facts (`catalog-sql.ts` reads them, one row per relation) and the
 * relation's stored node settings. Browse labels the `key` option with what rule 1 picks here; the
 * census decides each relation's order here before any statement runs, so a choice that no longer
 * applies falls back instead of failing on the customer's server.
 */

export type Direction = "asc" | "desc";

/** The stored `order_by` value that means rule 1 — the key. Every other value names a column. */
export const ORDER_BY_KEY = "key";

/** A column the role can read, in ordinal position [§9.6]. */
export interface ColumnFact {
  readonly name: string;
  readonly notNull: boolean;
  /**
   * `ORDER BY` it works: its type, through domains and array elements, is one a default btree operator
   * class takes [§9.4] — `catalog-sql.ts`'s `SORTABLE_LEAF` says exactly which.
   */
  readonly sortable: boolean;
}

/** A unique index, as the catalog has it; rule 1 decides which one, if any, is a key. */
export interface UniqueIndexFact {
  readonly name: string;
  readonly primary: boolean;
  readonly valid: boolean;
  /** `indpred IS NOT NULL`. */
  readonly partial: boolean;
  readonly replicaIdentity: boolean;
  /** The key columns in index order; `null` for an expression column. */
  readonly columns: readonly (string | null)[];
}

export interface OrderFacts {
  /** The readable columns only, in ordinal position. */
  readonly columns: readonly ColumnFact[];
  readonly uniqueIndexes: readonly UniqueIndexFact[];
}

/** One relation's stored node settings, as the census finds them — raw, never validated. */
export interface OrderChoice {
  readonly orderBy?: string;
  readonly direction?: string;
}

/** What rule 1 picks for a relation: what the `key` option means for it. */
export type OrderKey =
  | { readonly kind: "primaryKey"; readonly index: string; readonly columns: readonly string[] }
  | { readonly kind: "uniqueIndex"; readonly index: string; readonly columns: readonly string[] }
  | { readonly kind: "everyColumn"; readonly columns: readonly string[] };

/** One `ORDER BY` term. `asText` is `::text COLLATE "C"`; otherwise the column keeps its own collation. */
export interface OrderTerm {
  readonly column: string;
  readonly direction: Direction;
  readonly asText: boolean;
}

export interface EffectiveOrder {
  readonly key: OrderKey;
  /** The person's column when rule 2 applies; `null` when the key leads. */
  readonly chosen: { readonly column: string; readonly direction: Direction } | null;
  /** Empty for a relation with no readable column: the statement then has no `ORDER BY`. */
  readonly terms: readonly OrderTerm[];
}

/**
 * **The order the census applies, and what browse's `key` option means.**
 *
 * - Nothing stored, or `key`: rule 1's key leads, in the stored direction (ascending by default). The
 *   every-column fallback casts each column `::text COLLATE "C"`, so the order is byte order: total
 *   over any two rows whose CSV differs, and immune to a collation-library upgrade.
 * - A column: it leads in the stored direction and its own collation, then the tiebreak ascending — the
 *   key minus the chosen column; or, when there is no key, every remaining column `::text COLLATE "C"`
 *   and then the chosen column's own text. That last term is ours, beyond §9.5's words, and it is what
 *   keeps the order total: `1.0` and `1.00`, or `'A'` and `'a'` under a case-blind collation, are equal
 *   in the column's own ordering and differ in the CSV.
 * - A stored column that is gone, unreadable or not sortable reads as `key`,
 *   the stored direction kept: a failing statement would skip the relation silently every pass.
 *
 * NULLs take the server's default placement (`ASC` last, `DESC` first); pinning `NULLS LAST` on both
 * would stop `DESC` using a plain index (rule 3).
 */
export function effectiveOrder(facts: OrderFacts, choice: OrderChoice): EffectiveOrder {
  const key = keyOf(facts);
  const direction: Direction = choice.direction === "desc" ? "desc" : "asc";
  const keyIsText = key.kind === "everyColumn";

  const chosen = choice.orderBy === undefined || choice.orderBy === ORDER_BY_KEY ? undefined : choice.orderBy;
  if (chosen === undefined || !facts.columns.some((column) => column.name === chosen && column.sortable)) {
    return { key, chosen: null, terms: key.columns.map((column) => ({ column, direction, asText: keyIsText })) };
  }
  const tiebreak: OrderTerm[] = key.columns
    .filter((column) => column !== chosen)
    .map((column) => ({ column, direction: "asc", asText: keyIsText }));
  if (keyIsText) tiebreak.push({ column: chosen, direction: "asc", asText: true });
  return { key, chosen: { column: chosen, direction }, terms: [{ column: chosen, direction, asText: false }, ...tiebreak] };
}

/**
 * The `ORDER BY` fragment for {@link effectiveOrder}'s terms — every column quoted, every direction
 * stated; nothing at all for a relation with no readable column, where `ORDER BY` alone is a syntax
 * error.
 */
export function orderByClause(order: EffectiveOrder): SqlText {
  const terms = order.terms.map((term) => {
    const direction = term.direction === "desc" ? sql`DESC` : sql`ASC`;
    return term.asText ? sql`${ident(term.column)}::text COLLATE "C" ${direction}` : sql`${ident(term.column)} ${direction}`;
  });
  const [first, ...rest] = terms;
  if (first === undefined) return sql``;
  return sql`ORDER BY ${rest.reduce((list, term) => sql`${list}, ${term}`, first)}`;
}

/**
 * **Byte order**, as the server orders names under `COLLATE "C"` — JavaScript's `<` compares UTF-16 code
 * units, which differs past the Basic Multilingual Plane. Every name this Source sorts on our side
 * sorts through here.
 */
export function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Rule 1: the primary key; else the first unique index that makes the order total — valid, not partial,
 * no expression column, every key column `NOT NULL` and readable — preferring the replica identity,
 * then fewest columns, then the name; else every readable column. A partial index leaves rows outside
 * its predicate tied, and an expression or nullable column lets two rows tie. A
 * primary key holding a column the role cannot read is skipped the same way: `ORDER BY` needs `SELECT`
 * on it.
 */
function keyOf(facts: OrderFacts): OrderKey {
  const readable = new Map(facts.columns.map((column) => [column.name, column]));
  const keyColumns = (index: UniqueIndexFact): readonly string[] | null => {
    if (!index.valid || index.partial) return null;
    const names: string[] = [];
    for (const name of index.columns) {
      if (name === null || readable.get(name)?.notNull !== true) return null;
      names.push(name);
    }
    return names;
  };

  const primary = facts.uniqueIndexes.find((index) => index.primary);
  const primaryColumns = primary ? keyColumns(primary) : null;
  if (primary && primaryColumns) return { kind: "primaryKey", index: primary.name, columns: primaryColumns };

  const candidates = facts.uniqueIndexes
    .filter((index) => !index.primary)
    .flatMap((index) => {
      const columns = keyColumns(index);
      return columns ? [{ index, columns }] : [];
    })
    .sort(
      (a, b) =>
        Number(b.index.replicaIdentity) - Number(a.index.replicaIdentity) ||
        a.columns.length - b.columns.length ||
        compareBytes(a.index.name, b.index.name),
    );
  const [first] = candidates;
  if (first) return { kind: "uniqueIndex", index: first.index.name, columns: first.columns };
  return { kind: "everyColumn", columns: facts.columns.map((column) => column.name) };
}
