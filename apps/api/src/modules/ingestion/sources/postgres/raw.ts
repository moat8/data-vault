import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import type { SqlTarget } from "../../transport.js";
import { POSTGRES_SOURCE_TYPE } from "./config.js";
import type { EffectiveOrder } from "./order.js";
import { POSTGRES_README_ID, type POSTGRES_README_KIND, type POSTGRES_ROWS_KIND, type POSTGRES_SUMMARY_KIND } from "./paths.js";

/**
 * **What `fetchObject` hands the Normalizer**  — one Entity per
 * file, so one per `(relation, kind)` and one for the README. The raw pocket says which file it is,
 * and the Normalizer refuses an Entity whose `kind` disagrees with it.
 */

/** A relation's `relkind`: table, partitioned table, view, materialized view, foreign table (§9.1). */
export const RELATION_KINDS = ["r", "p", "v", "m", "f"] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

/** The constraints a summary prints, in the order it prints them: primary, unique, foreign, check. */
export const CONSTRAINT_TYPES = ["p", "u", "f", "c"] as const;

/** One readable column as the summary prints it (§11.5). */
export interface PrintedColumn {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  /** `pg_get_expr` of the default, or `null`. */
  readonly default: string | null;
  /** `col_description`, or `null`. */
  readonly comment: string | null;
}

/** One key or check, as `pg_get_constraintdef` and the catalog name it (§11.5). */
export interface PrintedConstraint {
  readonly type: (typeof CONSTRAINT_TYPES)[number];
  readonly name: string;
  readonly definition: string;
  /** A foreign key's own columns, its target's quoted name and the target's columns; `null` otherwise. */
  readonly columns: readonly string[] | null;
  readonly target: string | null;
  readonly targetColumns: readonly string[] | null;
}

/**
 * **The catalog facts a summary prints** — one JSON object, built by one SQL expression
 * (`catalog-sql.ts`'s `PRINTED_FACTS`). The census reads its SHA-256 and the summary its text, so the
 * summary version covers exactly what is printed.
 */
export interface PrintedFacts {
  readonly kind: RelationKind;
  readonly comment: string | null;
  readonly columns: readonly PrintedColumn[];
  /** Columns the role cannot read, left out of every file. */
  readonly leftOut: number;
  readonly constraints: readonly PrintedConstraint[];
  /** `pg_get_viewdef` for a view or materialized view, else `null`. */
  readonly definition: string | null;
}

/** A relation's rows: the server's COPY bytes, untouched (§11.3). */
export interface PostgresRowsRaw {
  readonly kind: typeof POSTGRES_ROWS_KIND;
  readonly account: string;
  readonly id: string;
  readonly csv: Uint8Array;
}

/** A relation's summary (§11.5). */
export interface PostgresSummaryRaw {
  readonly kind: typeof POSTGRES_SUMMARY_KIND;
  readonly account: string;
  readonly id: string;
  /** The server's `format('%I.%I', …)`: valid SQL, the title. */
  readonly quoted: string;
  readonly facts: PrintedFacts;
  /** The first-N count, as the server printed it. */
  readonly count: string;
  readonly order: EffectiveOrder;
  readonly rowLimit: number;
}

/** One row of the README's table. */
export interface ReadmeRow {
  readonly id: string;
  readonly quoted: string;
  readonly kind: RelationKind;
  readonly comment: string | null;
}

/** The Connection's README (§11.7): from `target()`, N and the listing, nothing else. */
export interface PostgresReadmeRaw {
  readonly kind: typeof POSTGRES_README_KIND;
  readonly account: string;
  readonly target: SqlTarget;
  readonly rowLimit: number;
  readonly relations: readonly ReadmeRow[];
}

export type PostgresRaw = PostgresRowsRaw | PostgresSummaryRaw | PostgresReadmeRaw;

/** The Entity for one file: its stable id, and a `kind` that is the raw pocket's. */
export function postgresEntity(raw: PostgresRaw): Entity<PostgresRaw> {
  const id = raw.kind === "postgresReadme" ? POSTGRES_README_ID : raw.id;
  return {
    stableId: providerObjectId(id),
    sourceType: POSTGRES_SOURCE_TYPE,
    title: raw.kind === "postgresSummary" ? raw.quoted : id,
    kind: raw.kind,
    contentAt: undefined,
    breadcrumbs: [],
    sourceUrl: undefined,
    body: undefined,
    raw,
  };
}
