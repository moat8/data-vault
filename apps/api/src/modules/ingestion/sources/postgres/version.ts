import { createHash } from "node:crypto";
import type { SqlFailure } from "../../sql-failure.js";
import { type ColumnFact, type EffectiveOrder, compareBytes } from "./order.js";

/**
 * **The census's two versions**.
 *
 * Each is a hash of exactly what its file renders, so the diff fetches a file when, and only when, its
 * bytes can have changed. Over-reporting re-pages every Device's Manifest, so it is not free; under-
 * reporting leaves a file stale for ever, so it is not allowed. Every input is serialised in a fixed
 * order, so nothing about how a page arrived reaches a version.
 */

/** A readable column as the census reads it: {@link ColumnFact} plus what the rows' shape needs. */
export interface RelationColumn extends ColumnFact {
  /** `format_type(atttypid, atttypmod)`: `integer[]`, `character varying(80)`, a domain's name. */
  readonly type: string;
  /** The column's collation by name, `null` for a type that has none. */
  readonly collation: string | null;
}

const VERSION_PREFIX = "v1:";

function versionOf(value: unknown): string {
  return `${VERSION_PREFIX}${createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex")}`;
}

/** What the rows version hashes, besides the rows. */
export interface RowsVersionInput {
  /** The version statement's `count(*)` and the sum of per-row hashes, as the server printed them. */
  readonly count: string;
  readonly sum: string | null;
  readonly columns: readonly RelationColumn[];
  readonly order: EffectiveOrder;
  readonly rowLimit: number;
}

/**
 * **The rows version**: `v1:` + SHA-256 of the `(count, sum)` pair and the **shape** — the
 * column names and types in order, the effective order's terms with each order column's collation by
 * name, and N. A changed row, `TRUNCATE`, sort column, direction, N or column grant each move it. The
 * sum is order-insensitive on purpose: the order is a total function of the row values and the shape.
 *
 * A collation is in the shape because `ALTER COLUMN … TYPE text COLLATE "C"` re-sorts the file while
 * `format_type` still prints `text`. A term compared `::text COLLATE "C"` is sorted
 * by `C` whatever the column's own collation, so only a term in the column's own collation reads it.
 */
export function rowsVersion(input: RowsVersionInput): string {
  const collationOf = new Map(input.columns.map((column) => [column.name, column.collation]));
  return versionOf({
    count: input.count,
    sum: input.sum,
    columns: input.columns.map((column) => [column.name, column.type]),
    order: input.order.terms.map((term) => [
      term.column,
      term.direction,
      term.asText ? "C" : (collationOf.get(term.column) ?? null),
    ]),
    rowLimit: input.rowLimit,
  });
}

/** What the summary renders, with its free text as one server-side hash. */
export interface SummaryVersionInput {
  readonly id: string;
  readonly quoted: string;
  /** SHA-256 of the catalog facts the summary prints, computed on the server (`catalog-sql.ts`). */
  readonly printedSha: string;
  /** The first-N count — the rows version's `count`, never a live count or an estimate. */
  readonly count: string;
  readonly order: EffectiveOrder;
  readonly rowLimit: number;
}

/**
 * **The summary version** [§10.2, §17 C21]: a hash of exactly the facts the summary prints — the
 * catalog facts, the first-N count, the order applied and N. No live count, no `reltuples`.
 */
export function summaryVersion(input: SummaryVersionInput): string {
  return versionOf({
    id: input.id,
    quoted: input.quoted,
    printed: input.printedSha,
    count: input.count,
    // The key's kind and columns, never its index's name: the summary does not print it, and a
    // renamed index would re-page every Device for identical bytes.
    order: { key: [input.order.key.kind, input.order.key.columns], chosen: input.order.chosen, terms: input.order.terms },
    rowLimit: input.rowLimit,
  });
}

/**
 * **A relation whose version statement failed** [§10.3]: `unread:<sqlstate>` for both its entries —
 * its files stay, the diff sees them as changed, and `fetchObject` tries them. Stable on purpose: a
 * relation whose COPY then succeeds lands once and is held until its version statement works again
 * or fails otherwise (§17 C8).
 */
export function unreadVersion(failure: SqlFailure): string {
  return `unread:${failure.sqlstate ?? failure.code ?? "failed"}`;
}
