import type { BrowseNode, BrowsePage, NodeSetting } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { SqlRow } from "../../transport.js";
import { BROWSE_PAGE_SIZE, orderFactsOf, relationsPage, schemasPage } from "./catalog-sql.js";
import { POSTGRES_NODE_SETTING_KEYS } from "./config.js";
import { SchemaNotListed } from "./errors.js";
import { ORDER_BY_KEY, type OrderFacts, type OrderKey, effectiveOrder } from "./order.js";

/**
 * **The schema → relation tree**  — the plugin's `selection.browse`.
 *
 * - The roots are the schemas holding at least one listed relation, folders.
 * - A schema's children are its listed relations, files that are never browsed, each named by its bare
 *   name with the kind in words for anything but a plain table, and carrying the two settings.
 * - Both levels are paged at 500 by name in byte order; the page token is the last name served.
 * - Node ids come from the server (`catalog-sql.ts`): names where plain, else `~<h16>` (§17 C14).
 *
 * A schema id under which the listing holds nothing throws {@link SchemaNotListed}, which the route
 * reports as `unresolvable` (§17 C49). A later page of a schema that has emptied meanwhile is an empty
 * page: the first page proved the schema.
 */
export async function browsePostgres(session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> {
  const sql = session.sql();
  if (nodeId === null) return pageOf(await sql.query(schemasPage(pageToken ?? "")), schemaNode);

  const rows = await sql.query(relationsPage(nodeId, pageToken ?? ""));
  if (rows.length === 0 && pageToken === undefined) throw new SchemaNotListed();
  return pageOf(rows, relationNode);
}

/** The first {@link BROWSE_PAGE_SIZE} rows; a row past them means another page, after the last name served. */
function pageOf(rows: readonly SqlRow[], nodeOf: (row: SqlRow) => BrowseNode): BrowsePage {
  const served = rows.slice(0, BROWSE_PAGE_SIZE);
  return {
    nodes: served.map(nodeOf),
    nextPageToken: rows.length > BROWSE_PAGE_SIZE ? textOf(served.at(-1)?.name) : undefined,
  };
}

function schemaNode(row: SqlRow): BrowseNode {
  return { id: textOf(row.id), name: textOf(row.name), kind: "folder", hasChildren: true };
}

/** The kinds named in words after a relation's name (§9.3); a plain table carries none. */
const KIND_WORDS: Readonly<Record<string, string>> = {
  r: "",
  p: " · partitioned table",
  v: " · view",
  m: " · materialized view",
  f: " · foreign table",
};

function relationNode(row: SqlRow): BrowseNode {
  return {
    id: textOf(row.id),
    name: `${textOf(row.name)}${KIND_WORDS[textOf(row.kind)] ?? ""}`,
    kind: "file",
    hasChildren: false,
    settings: relationSettings(orderFactsOf(row)),
  };
}

const [ORDER_BY, DIRECTION] = POSTGRES_NODE_SETTING_KEYS;

/**
 * **A relation's two settings**: `order_by` — `key`, labelled with what rule 1 picks for
 * this relation, then each readable column that sorts — and `direction`. The defaults are `key` and
 * `asc`; the route overlays what config holds.
 *
 * A column named `key` is not offered: its option would carry the value that means rule 1.
 */
function relationSettings(facts: OrderFacts): readonly NodeSetting[] {
  const columns = facts.columns.filter((column) => column.sortable && column.name !== ORDER_BY_KEY);
  return [
    {
      key: ORDER_BY,
      label: "Order by",
      options: [
        { value: ORDER_BY_KEY, label: keyLabel(effectiveOrder(facts, {}).key) },
        ...columns.map((column) => ({ value: column.name, label: column.name })),
      ],
      value: ORDER_BY_KEY,
    },
    {
      key: DIRECTION,
      label: "Direction",
      options: [
        { value: "asc", label: "Ascending" },
        { value: "desc", label: "Descending" },
      ],
      value: "asc",
    },
  ];
}

function keyLabel(key: OrderKey): string {
  return key.kind === "everyColumn" ? "All columns" : `Key (${key.columns.join(", ")})`;
}

/** A column the statement always fills; `null` would be a server that broke its own catalog. */
function textOf(value: string | null | undefined): string {
  if (value === null || value === undefined) throw new Error("the catalog answered a row without a name, id or kind");
  return value;
}
