import { z } from "zod";
import { type SqlText, ident, param, sql } from "../../sql-text.js";
import type { SqlRow } from "../../transport.js";
import { type EffectiveOrder, type OrderFacts, orderByClause } from "./order.js";
import type { ParsedRelationId, RelationName, RelationNames } from "./paths.js";
import { CONSTRAINT_TYPES, type PrintedFacts, RELATION_KINDS, type RelationKind } from "./raw.js";
import type { RelationColumn } from "./version.js";

/**
 * **The listing predicate**
 * — one `FROM … WHERE`, used by the probe's `EXISTS`, and later by browse and the census, so the three
 * cannot disagree about what the role can read.
 *
 * Tables, partitioned tables, views, materialized views (populated ones) and foreign tables; never a
 * child in `pg_inherits` (partitions, inheritance children — their rows come through the parent); no
 * system schema, no other session's temp schema, no temp relation, nothing an extension owns; and only
 * what the role has `USAGE` on the schema of and `SELECT` on at least one column of. No vendor schema
 * list: the role decides what is visible. Never `information_schema.tables`.
 */
export const LISTED_RELATIONS: SqlText = sql`FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid)
  AND (c.relkind <> 'm' OR c.relispopulated)
  AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
  AND NOT pg_is_other_temp_schema(n.oid) AND c.relpersistence <> 't'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d
                  WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  AND has_schema_privilege(n.oid, 'USAGE')
  AND has_any_column_privilege(c.oid, 'SELECT')`;

/**
 * **The probe's one statement**: the login role, the server's version and whether
 * anything is readable. `current_user` rather than `session_user` — no `SET ROLE` is ever issued, so
 * the two are the same, and the role is what a grant is judged against. Rows come back as server text.
 */
export const PROBE_STATEMENT: SqlText = sql`SELECT current_user AS role,
  current_setting('server_version_num')::int AS server_version_num,
  EXISTS (SELECT 1 ${LISTED_RELATIONS}) AS readable`;

/** The name class a node id may carry as it is; any other name is hashed (§9.3, §17 C14). */
const PLAIN_NAME = sql`'^[a-z0-9_$]+$'`;

/** `~` + the first 16 hex characters of SHA-256 of the UTF-8 bytes of `quoted` — the id of a name that is not plain. */
function hashedNodeId(quoted: SqlText): SqlText {
  return sql`'~' || left(encode(sha256(convert_to(${quoted}, 'UTF8')), 'hex'), 16)`;
}

/**
 * **A schema's node id**: `nspname` when it is plain, else the hash of `format('%I',
 * nspname)` — the browse route answers `404` to an id holding a quote, a backslash or whitespace, so
 * the server's quoted name cannot be the id. Over `n`, the listing's alias for `pg_namespace`.
 */
export const SCHEMA_NODE_ID: SqlText = sql`CASE WHEN n.nspname::text COLLATE "C" ~ ${PLAIN_NAME} THEN n.nspname::text
  ELSE ${hashedNodeId(sql`format('%I', n.nspname)`)} END`;

/**
 * **A relation's node id**: `<nspname>.<relname>` when both are plain — the same string as
 * its stable id — else the hash of `format('%I.%I', nspname, relname)`. A plain id holds exactly
 * one `.` and never a `~`; a schema id never holds a `.`. Computed here, on the server, so browse and
 * the census match selected ids against one definition, never parsing one. Over the listing's `n` and
 * `c`.
 */
export const RELATION_NODE_ID: SqlText = sql`CASE WHEN n.nspname::text COLLATE "C" ~ ${PLAIN_NAME}
    AND c.relname::text COLLATE "C" ~ ${PLAIN_NAME} THEN n.nspname::text || '.' || c.relname::text
  ELSE ${hashedNodeId(sql`format('%I.%I', n.nspname, c.relname)`)} END`;

/**
 * **Whether `ORDER BY` a column of this type works**  — over the
 * leaf type `leaf` {@link ORDER_FACTS} resolves: domains to their base, arrays to their element (an
 * array sorts when its element does). The leaf sorts when a default btree operator class takes it, as
 * itself or through an implicit binary cast (`varchar` → `text`, `cidr` → `inet`), or when it is an
 * enum, a range or a multirange, whose operator classes take any. `json`, `xml`, `point` and the other
 * geometric types have none and fail `ORDER BY` with `42883` on every pass. A composite type is refused:
 * it sorts only when every field does, and a refusal only narrows what is offered, while the census's
 * fallback reads this same fact.
 */
const SORTABLE_LEAF: SqlText = sql`(leaf.typtype IN ('e', 'r', 'm') OR EXISTS (
    SELECT 1 FROM pg_opclass oc JOIN pg_am am ON am.oid = oc.opcmethod
    WHERE am.amname = 'btree' AND oc.opcdefault
      AND (oc.opcintype = leaf.oid OR EXISTS (
        SELECT 1 FROM pg_cast k WHERE k.castsource = leaf.oid AND k.casttarget = oc.opcintype
          AND k.castmethod = 'b' AND k.castcontext = 'i'))))`;

/**
 * **The facts {@link effectiveOrder} decides from, for the relation `p.oid`**  — two
 * JSON columns, `columns` and `unique_indexes`, read by {@link orderFactsOf}.
 *
 * - `columns`: the readable ones (`attnum > 0 AND NOT attisdropped AND has_column_privilege`), in
 *   ordinal order, with `NOT NULL`, whether they sort, and — for the census's rows version —
 *   the type as `format_type` prints it and the collation by its qualified name. The database's
 *   default collation is named with the database's `datcollate`, since `pg_catalog."default"` says
 *   nothing about the locale it sorts by: a dump restored into a database of another locale re-sorts
 *   text, and the version must move with it. (An ICU default's own locale is not read: its column
 *   differs across the supported majors.)
 * - `unique_indexes`: every unique index with what rule 1 judges it by; its key columns only (`indkey`
 *   past `indnkeyatts` are `INCLUDE` columns, which uniqueness does not cover), `null` for an
 *   expression. Their names come from the catalog, readable or not: rule 1 skips an index over a column
 *   the role cannot read.
 */
export const ORDER_FACTS: SqlText = sql`(SELECT coalesce(json_agg(json_build_object(
      'name', a.attname, 'notNull', a.attnotnull, 'sortable', ${SORTABLE_LEAF},
      'type', format_type(a.atttypid, a.atttypmod),
      'collation', (SELECT CASE WHEN co.oid = 'pg_catalog.default'::regcollation
                           THEN 'default:' || (SELECT d.datcollate FROM pg_database d WHERE d.datname = current_database())
                           ELSE format('%I.%I', cn.nspname, co.collname) END
                    FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace
                    WHERE co.oid = a.attcollation)) ORDER BY a.attnum), '[]')
    FROM pg_attribute a
    CROSS JOIN LATERAL (
      WITH RECURSIVE walk(oid, depth) AS (
        SELECT a.atttypid, 0
        UNION ALL
        SELECT CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.typelem END, w.depth + 1
        FROM walk w JOIN pg_type t ON t.oid = w.oid
        WHERE (t.typtype = 'd' OR (t.typelem <> 0 AND t.typlen = -1)) AND w.depth < 32
      )
      SELECT t.oid, t.typtype FROM walk w JOIN pg_type t ON t.oid = w.oid ORDER BY w.depth DESC LIMIT 1
    ) leaf
    WHERE a.attrelid = p.oid AND a.attnum > 0 AND NOT a.attisdropped
      AND has_column_privilege(a.attrelid, a.attnum, 'SELECT')) AS columns,
  (SELECT coalesce(json_agg(json_build_object(
      'name', ic.relname, 'primary', i.indisprimary, 'valid', i.indisvalid, 'partial', i.indpred IS NOT NULL,
      'replicaIdentity', i.indisreplident,
      'columns', (SELECT json_agg(ka.attname ORDER BY k.ord)
                  FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                  LEFT JOIN pg_attribute ka ON ka.attrelid = i.indrelid AND ka.attnum = k.attnum
                  WHERE k.ord <= i.indnkeyatts))), '[]')
    FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
    WHERE i.indrelid = p.oid AND i.indisunique) AS unique_indexes`;

const orderFactsSchema = z.object({
  columns: z.array(z.object({ name: z.string(), notNull: z.boolean(), sortable: z.boolean() })),
  uniqueIndexes: z.array(
    z.object({
      name: z.string(),
      primary: z.boolean(),
      valid: z.boolean(),
      partial: z.boolean(),
      replicaIdentity: z.boolean(),
      columns: z.array(z.string().nullable()),
    }),
  ),
});

/**
 * The {@link ORDER_FACTS} of one row, parsed from the server's JSON text. Kept beside the SQL because
 * the two change together. Both columns are always filled (`coalesce … '[]'`); a row without them is a
 * statement that lost its facts, and reading it as a relation with no columns would drop its order.
 */
export function orderFactsOf(row: SqlRow): OrderFacts {
  const { columns, unique_indexes: uniqueIndexes } = row;
  if (typeof columns !== "string" || typeof uniqueIndexes !== "string") throw new Error("the catalog row carries no order facts");
  return orderFactsSchema.parse({ columns: JSON.parse(columns), uniqueIndexes: JSON.parse(uniqueIndexes) });
}

/** Browse pages schemas and relations at this many, by name. */
export const BROWSE_PAGE_SIZE = 500;

/**
 * **One page of the roots**: the schemas holding at least one listed relation, by name in
 * byte order, after `after` (the last name of the page before, or `""`). One row more than a page, so
 * the caller knows whether another follows.
 */
export function schemasPage(after: string): SqlText {
  return sql`SELECT n.nspname AS name, ${SCHEMA_NODE_ID} AS id
${LISTED_RELATIONS}
  AND n.nspname::text COLLATE "C" > ${param(after)}
GROUP BY n.oid, n.nspname
ORDER BY n.nspname::text COLLATE "C"
LIMIT ${param(BROWSE_PAGE_SIZE + 1)}`;
}

/**
 * **One page of a schema's relations**: the listed relations of the schema whose node
 * id is `schemaId`, by name in byte order, after `after`, each with its kind, its node id and the
 * {@link ORDER_FACTS} its settings are served from. The page is chosen first and the facts computed for
 * its rows only.
 */
export function relationsPage(schemaId: string, after: string): SqlText {
  return sql`SELECT p.name, p.kind, p.id, ${ORDER_FACTS}
FROM (
  SELECT c.oid, c.relname AS name, c.relkind AS kind, ${RELATION_NODE_ID} AS id
  ${LISTED_RELATIONS}
    AND ${SCHEMA_NODE_ID} = ${param(schemaId)}
    AND c.relname::text COLLATE "C" > ${param(after)}
  ORDER BY c.relname::text COLLATE "C"
  LIMIT ${param(BROWSE_PAGE_SIZE + 1)}
) p
ORDER BY p.name::text COLLATE "C"`;
}

// ── The read  ─────────────────────────────────────────────────

/** The server's quoted name, `format('%I.%I', …)`: the census's keyset, the title, the exotic id's hash input. */
const QUOTED_NAME: SqlText = sql`format('%I.%I', n.nspname, c.relname)`;

/** Hex SHA-256 of a text's UTF-8 bytes, on the server; `NULL` stays `NULL`. */
function sha256Of(text: SqlText): SqlText {
  return sql`encode(sha256(convert_to(${text}, 'UTF8')), 'hex')`;
}

/**
 * **The catalog facts a summary prints, as one JSON object over the relation `p`** [§11.5] — kind,
 * comment, the readable columns (type, `NOT NULL`, default, comment), how many columns are left out,
 * the keys and checks, and a view's definition. The census reads its hash and the summary its text,
 * so the summary's version covers exactly what the summary prints. Only relation comments ride a
 * census page, for the instruction catalog. A foreign key carries its columns and its target by
 * name, quoted, for the summary to print `(a) → schema.relation (b)`.
 */
const PRINTED_FACTS: SqlText = sql`json_build_object(
  'kind', p.kind,
  'comment', obj_description(p.oid, 'pg_class'),
  'columns', (SELECT coalesce(json_agg(json_build_object(
        'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'notNull', a.attnotnull,
        'default', pg_get_expr(d.adbin, d.adrelid), 'comment', col_description(a.attrelid, a.attnum)) ORDER BY a.attnum), '[]')
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = p.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege(a.attrelid, a.attnum, 'SELECT')),
  'leftOut', (SELECT count(*) FROM pg_attribute a
      WHERE a.attrelid = p.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND NOT has_column_privilege(a.attrelid, a.attnum, 'SELECT')),
  'constraints', (SELECT coalesce(json_agg(json_build_object(
        'type', k.contype, 'name', k.conname, 'definition', pg_get_constraintdef(k.oid),
        'columns', CASE WHEN k.contype = 'f' THEN (
          SELECT json_agg(quote_ident(ka.attname) ORDER BY o.ord)
          FROM unnest(k.conkey) WITH ORDINALITY o(attnum, ord)
          JOIN pg_attribute ka ON ka.attrelid = k.conrelid AND ka.attnum = o.attnum) END,
        'target', CASE WHEN k.contype = 'f' THEN (
          SELECT format('%I.%I', tn.nspname, tc.relname)
          FROM pg_class tc JOIN pg_namespace tn ON tn.oid = tc.relnamespace WHERE tc.oid = k.confrelid) END,
        'targetColumns', CASE WHEN k.contype = 'f' THEN (
          SELECT json_agg(quote_ident(ta.attname) ORDER BY o.ord)
          FROM unnest(k.confkey) WITH ORDINALITY o(attnum, ord)
          JOIN pg_attribute ta ON ta.attrelid = k.confrelid AND ta.attnum = o.attnum) END)
      ORDER BY array_position(ARRAY['p', 'u', 'f', 'c'], k.contype::text), k.conname::text COLLATE "C"), '[]')
      FROM pg_constraint k WHERE k.conrelid = p.oid AND k.contype IN ('p', 'u', 'f', 'c')),
  'definition', CASE WHEN p.kind IN ('v', 'm') THEN pg_get_viewdef(p.oid) END
)`;

/** The listed relations a selection names — by relation or schema node id (§9.3); empty means all. */
function selected(selection: readonly string[]): SqlText {
  if (selection.length === 0) return sql`TRUE`;
  return sql`(${RELATION_NODE_ID} = ANY(${param(selection)}::text[]) OR ${SCHEMA_NODE_ID} = ANY(${param(selection)}::text[]))`;
}

/** The census walks the listing this many relations at a time (§10.2, §17 C4). */
export const CENSUS_PAGE_SIZE = 1_000;

/**
 * One keyset page of the selected, listed relations, by quoted name in byte order after `after`, each
 * as one row: its names, kind, quoted name and node id, then `facts` computed for the page's rows only.
 */
function relationPage(selection: readonly string[], after: string, facts: SqlText): SqlText {
  return sql`SELECT p.nspname, p.relname, p.kind, p.quoted, p.node_id, ${facts}
FROM (
  SELECT c.oid, n.nspname, c.relname, c.relkind AS kind, ${QUOTED_NAME} AS quoted, ${RELATION_NODE_ID} AS node_id
  ${LISTED_RELATIONS}
    AND ${selected(selection)}
    AND ${QUOTED_NAME} COLLATE "C" > ${param(after)}
  ORDER BY ${QUOTED_NAME} COLLATE "C"
  LIMIT ${param(CENSUS_PAGE_SIZE)}
) p
ORDER BY p.quoted COLLATE "C"`;
}

/**
 * **One census page** [§10.2]: per relation, the {@link ORDER_FACTS} its order and rows shape are
 * decided from, the summary hash, and the relation comment for instructions.
 */
export function censusPage(selection: readonly string[], after: string): SqlText {
  return relationPage(
    selection,
    after,
    sql`${ORDER_FACTS},
  ${sha256Of(sql`(${PRINTED_FACTS})::text`)} AS printed_sha,
  obj_description(p.oid, 'pg_class') AS comment`,
  );
}

/** **One page of the README's walk** [§10.6, §11.7]: each relation's kind and comment. */
export function readmePage(selection: readonly string[], after: string): SqlText {
  return relationPage(selection, after, sql`obj_description(p.oid, 'pg_class') AS comment`);
}

/**
 * **A stable id, resolved in one catalog query** [§11.2, §10.6], under the listing predicate: a plain id
 * by its two names, an exotic one by its readable half and the hash of the server's quoted name. The
 * caller re-derives the id from the row, so a hash that two names share cannot answer for the wrong
 * one. The row carries what both fetches need: the {@link ORDER_FACTS}, the node id the relation's
 * settings are stored under, and the printed facts' text.
 */
export function relationById(id: ParsedRelationId): SqlText {
  const match =
    id.kind === "plain"
      ? sql`n.nspname = ${param(id.nspname)} AND c.relname = ${param(id.relname)}`
      : sql`n.nspname || '.' || c.relname = ${param(id.readable)}
    AND left(${sha256Of(QUOTED_NAME)}, 8) = ${param(id.hash)}`;
  return sql`SELECT p.nspname, p.relname, p.kind, p.quoted, p.node_id, ${ORDER_FACTS}, ${PRINTED_FACTS} AS printed
FROM (
  SELECT c.oid, n.nspname, c.relname, c.relkind AS kind, ${QUOTED_NAME} AS quoted, ${RELATION_NODE_ID} AS node_id
  ${LISTED_RELATIONS}
    AND ${match}
) p`;
}

/** A relation by its two names, quoted: a dot or a quote inside a name stays inside it. */
function relationRef(name: RelationNames): SqlText {
  return sql`${ident(name.nspname)}.${ident(name.relname)}`;
}

/**
 * **The first N rows, as the COPY reads them and the rows version hashes them** [§9.5, §9.6, §10.2] —
 * the readable columns named, never `*` (which fails under a column grant); plain `FROM`, never `ONLY`,
 * so a parent's file holds its children's rows; the effective order; `LIMIT N`. One builder, so the
 * version and the COPY cannot disagree about which rows they mean.
 */
export function firstRows(
  name: RelationNames,
  columns: readonly string[],
  order: EffectiveOrder,
  rowLimit: number,
): SqlText {
  const [first, ...rest] = columns.map((column) => sql`${ident(column)}`);
  const list = first === undefined ? sql`` : rest.reduce((joined, column) => sql`${joined}, ${column}`, first);
  return sql`SELECT ${list} FROM ${relationRef(name)} ${orderByClause(order)} LIMIT ${param(rowLimit)}`;
}

/**
 * **The rows version statement** [§10.2]: the count and an order-free sum of each row's SHA-256, cut to
 * 64 bits, over {@link firstRows}. `sha256` because `md5` is refused under FIPS and `hashtextextended`
 * differs across CPU architectures.
 *
 * ⚠ The row is `(t.*)::text`, not §10.2's `t::text`: in a relation with a column named `t`, the bare
 * alias resolves to that column, and the version would hash it alone — every other column's change an
 * under-report, for good. `t.*` outside a select list is always the whole row.
 */
export function rowsVersionStatement(rows: SqlText): SqlText {
  return sql`SELECT count(*) AS count,
  sum(('x' || left(encode(sha256(convert_to((t.*)::text, 'UTF8')), 'hex'), 16))::bit(64)::bigint::numeric) AS sum
FROM (${rows}) t`;
}

/**
 * **The first-N count the summary prints** [§10.6, §11.5]: how many rows `LIMIT N` reaches — a scan of
 * at most N rows, never `count(*)` of the table. The same number the rows version counts, without the
 * sort or the hashing, since which rows they are does not change how many.
 */
export function firstCountStatement(name: RelationNames, rowLimit: number): SqlText {
  return sql`SELECT count(*) AS count FROM (SELECT FROM ${relationRef(name)} LIMIT ${param(rowLimit)}) t`;
}

// ── Reading the rows back ─────────────────────────────────────────────────────────────────────────────

const relationColumnSchema = z.object({
  name: z.string(),
  notNull: z.boolean(),
  sortable: z.boolean(),
  type: z.string(),
  collation: z.string().nullable(),
});

const printedFactsSchema = z.object({
  kind: z.enum(RELATION_KINDS),
  comment: z.string().nullable(),
  columns: z.array(
    z.object({ name: z.string(), type: z.string(), notNull: z.boolean(), default: z.string().nullable(), comment: z.string().nullable() }),
  ),
  leftOut: z.number().int(),
  constraints: z.array(
    z.object({
      type: z.enum(CONSTRAINT_TYPES),
      name: z.string(),
      definition: z.string(),
      columns: z.array(z.string()).nullable(),
      target: z.string().nullable(),
      targetColumns: z.array(z.string()).nullable(),
    }),
  ),
  definition: z.string().nullable(),
});

/** A relation's names, kind and node id, as every read statement answers them. */
export interface ListedRelation extends RelationName {
  readonly kind: RelationKind;
  /** The browse node id its settings are stored under — not always its stable id (§9.3). */
  readonly nodeId: string;
}

/** A column every statement of this file fills; `null` or no row at all is a server that broke its own catalog. */
export function requiredText(row: SqlRow | undefined, column: string): string {
  const value = row?.[column];
  if (value === null || value === undefined) throw new Error(`the server answered no ${column}`);
  return value;
}

export function listedRelationOf(row: SqlRow): ListedRelation {
  return {
    nspname: requiredText(row, "nspname"),
    relname: requiredText(row, "relname"),
    kind: z.enum(RELATION_KINDS).parse(requiredText(row, "kind")),
    quoted: requiredText(row, "quoted"),
    nodeId: requiredText(row, "node_id"),
  };
}

/** The {@link ORDER_FACTS} of one row with each column's type and collation — what the rows version needs. */
export function relationColumnsOf(row: SqlRow): { readonly columns: readonly RelationColumn[]; readonly facts: OrderFacts } {
  const columns = z.array(relationColumnSchema).parse(JSON.parse(requiredText(row, "columns")));
  const uniqueIndexes = orderFactsSchema.shape.uniqueIndexes.parse(JSON.parse(requiredText(row, "unique_indexes")));
  return { columns, facts: { columns, uniqueIndexes } };
}

/** {@link PRINTED_FACTS}, parsed from the server's JSON text. */
export function printedFactsOf(row: SqlRow): PrintedFacts {
  return printedFactsSchema.parse(JSON.parse(requiredText(row, "printed")));
}
