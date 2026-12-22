import { sanitiseLeaf } from "../../../export/path-rules.js";
import { MAX_RESPONSE_BYTES } from "../../transport.js";
import { tableCell } from "../table-cell.js";
import { type EffectiveOrder, compareBytes } from "./order.js";
import { POSTGRES_ROWS_KIND, POSTGRES_SUMMARY_KIND, postgresLeaf } from "./paths.js";
import { CONSTRAINT_TYPES, type PostgresReadmeRaw, type PostgresSummaryRaw, type PrintedConstraint, type RelationKind } from "./raw.js";
import { hostPart } from "./route.js";

/**
 * **The summary and the README, as text**. Pure functions of
 * the raw pocket: no clock, no count beyond the first-N count, nothing that moves without a data or
 * catalog change. Their versions (`version.ts`) hash exactly these inputs.
 */

export const KIND_WORDS: Readonly<Record<RelationKind, string>> = {
  r: "table",
  p: "partitioned table",
  v: "view",
  m: "materialized view",
  f: "foreign table",
};

const CEILING_MIB = MAX_RESPONSE_BYTES / (1024 * 1024);

const DIALECT_LINES = [
  'CSV with a header row; an empty field is NULL, `""` is an empty string.',
  "`timestamptz` values are in UTC (`+00`); `timestamp` values have no zone; `timetz` keeps its offset.",
];

/** `5 000`, `100 000`: a space between thousands, as the spec prints them. */
function grouped(value: number | string): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** A code span around `text`, fenced by more backticks than it holds. */
function code(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function capitalised(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** The leaf a file of this relation lands at, as the Exporter will write it. */
function landedLeaf(id: string, kind: typeof POSTGRES_ROWS_KIND | typeof POSTGRES_SUMMARY_KIND): string {
  return sanitiseLeaf(postgresLeaf(id, kind), id);
}

/**
 * **The order applied, as a rule** [§9.5, §11.5]: the key, the unique index or every column, or the
 * person's column and direction followed by the tiebreak.
 */
export function orderSentence(order: EffectiveOrder): string {
  const names = (columns: readonly string[]): string => columns.map(code).join(", ");
  const everyColumn = "every column in turn, compared as text";
  if (order.terms.length === 0) return "in the order the server returns them";

  const direction = order.terms[0]?.direction === "desc" ? "descending" : "ascending";
  if (order.chosen === null) {
    return order.key.kind === "everyColumn" ? `by ${everyColumn}, ${direction}` : `by ${names(order.key.columns)} ${direction}`;
  }
  const lead = `by ${code(order.chosen.column)} ${direction}`;
  if (order.key.kind === "everyColumn") return `${lead}, then ${everyColumn}`;
  const rest = order.key.columns.filter((column) => column !== order.chosen?.column);
  return rest.length === 0 ? lead : `${lead}, then ${names(rest)} ascending`;
}

function rowsLine(raw: PostgresSummaryRaw): string {
  const count = Number(raw.count);
  // "in the view" for a view: the count is of what the relation returns, whatever it is.
  const where = `in the ${KIND_WORDS[raw.facts.kind]}`;
  const table = count >= raw.rowLimit ? `${grouped(raw.rowLimit)} or more ${where}` : `${grouped(raw.count)} ${where}`;
  return (
    `**Rows:** ${table}. The file holds the first ones ${orderSentence(raw.order)} — at most ${grouped(raw.rowLimit)} ` +
    `rows and at most ${CEILING_MIB} MiB, whole rows only; fewer rows in the file means it was cut to fit.`
  );
}

/** A markdown table row; an empty cell is a single space, as `| |`. */
function tableRow(cells: readonly string[]): string {
  return `|${cells.map((cell) => (cell === "" ? " " : ` ${tableCell(cell)} `)).join("|")}|`;
}

const CONSTRAINT_LABEL: Readonly<Record<PrintedConstraint["type"], string>> = {
  p: "Primary key",
  u: "Unique",
  f: "Foreign key",
  c: "Check",
};
const CONSTRAINT_KEYWORD = /^(PRIMARY KEY|UNIQUE|CHECK) /;

function constraintLine(constraint: PrintedConstraint): string {
  if (constraint.type === "f" && constraint.columns !== null && constraint.target !== null && constraint.targetColumns !== null) {
    // Named `schema.relation`, not linked: the target may not be selected (§11.5).
    return `- Foreign key: (${constraint.columns.join(", ")}) → ${constraint.target} (${constraint.targetColumns.join(", ")})`;
  }
  return `- ${CONSTRAINT_LABEL[constraint.type]}: ${constraint.definition.replace(CONSTRAINT_KEYWORD, "")}`;
}

/** A fenced block around `text`, fenced by more backticks than any run inside it. */
function fenced(language: string, text: string): string {
  const longest = Math.max(0, ...(text.match(/`{3,}/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

/** **The summary `<id>.md`** [§11.5]. */
export function renderSummary(raw: PostgresSummaryRaw): string {
  const { facts } = raw;
  const kind = capitalised(KIND_WORDS[facts.kind]);
  const blocks: string[] = [
    `# ${raw.quoted}`,
    facts.comment === null ? `${kind}.` : `${kind}. ${facts.comment}`,
    rowsLine(raw),
    [`**Data:** ${code(landedLeaf(raw.id, POSTGRES_ROWS_KIND))} — ${DIALECT_LINES[0]}`, DIALECT_LINES[1]].join("\n"),
  ];

  const table = [
    "## Columns",
    "",
    "| Column | Type | Not null | Default | Comment |",
    "| --- | --- | --- | --- | --- |",
    ...facts.columns.map((column) =>
      tableRow([column.name, column.type, column.notNull ? "yes" : "no", column.default ?? "", column.comment ?? ""]),
    ),
  ].join("\n");
  blocks.push(table);
  if (facts.leftOut > 0) {
    blocks.push(
      facts.leftOut === 1
        ? "1 column is not readable by this role and is left out."
        : `${grouped(facts.leftOut)} columns are not readable by this role and are left out.`,
    );
  }

  const constraints = [...facts.constraints].sort(
    (a, b) =>
      CONSTRAINT_TYPES.indexOf(a.type) - CONSTRAINT_TYPES.indexOf(b.type) || compareBytes(a.name, b.name),
  );
  if (constraints.length > 0) blocks.push(["## Keys", "", ...constraints.map(constraintLine)].join("\n"));
  if (facts.definition !== null) blocks.push(["## Definition", "", fenced("sql", facts.definition.trim())].join("\n"));

  return `${blocks.join("\n\n")}\n`;
}

/**
 * `[<quoted name>](<leaf>)`: brackets in the name escaped for the link text, the target the landed leaf
 * (which the Exporter's sanitiser has already cleared of `<`, `>` and `|`). The table cell's own
 * escaping is `tableRow`'s.
 */
function relationLink(quoted: string, id: string): string {
  return `[${quoted.replace(/[[\]\\]/g, "\\$&")}](<${landedLeaf(id, POSTGRES_SUMMARY_KIND)}>)`;
}

/** **The README** [§11.7]: what the folder is, the CSV dialect, and the relations by id. */
export function renderReadme(raw: PostgresReadmeRaw): string {
  const { target } = raw;
  const via = target.ssh === null ? "" : ` via ${hostPart(target.ssh.host)}`;
  const viaSentence = target.ssh === null ? "" : ` (via ${code(hostPart(target.ssh.host))})`;
  const rows = raw.rowLimit === 1 ? "The first row" : `The first ${grouped(raw.rowLimit)} rows`;
  const relations = [...raw.relations].sort((a, b) => compareBytes(a.id, b.id));

  const blocks = [
    `# PostgreSQL · ${target.database} @ ${hostPart(target.host)}${via}`,
    `${rows} of each selected relation of database ${code(target.database)} at ${code(`${hostPart(target.host)}:${target.port}`)}` +
      `${viaSentence}, read by login ${code(target.user)}. Each relation is a \`.csv\` of rows and a \`.md\` describing it. ` +
      "Relations are read one at a time, so two files may reflect different moments.",
    DIALECT_LINES.join("\n"),
    [
      "| Relation | Kind | Comment |",
      "| --- | --- | --- |",
      ...relations.map((relation) => tableRow([relationLink(relation.quoted, relation.id), KIND_WORDS[relation.kind], relation.comment ?? ""])),
    ].join("\n"),
  ];
  return `${blocks.join("\n\n")}\n`;
}
