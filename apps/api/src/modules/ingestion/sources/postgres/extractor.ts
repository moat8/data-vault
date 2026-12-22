import type { Entity } from "../../entity.js";
import { nodeSettingsOf } from "../../node-settings.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import { ObjectReadFailure } from "../../source-outcome.js";
import type { SourceSession } from "../../source-session.js";
import { SqlFailure } from "../../sql-failure.js";
import type { SqlText } from "../../sql-text.js";
import { ResponseTooLarge, type SqlRow, type SqlTransport } from "../../transport.js";
import {
  CENSUS_PAGE_SIZE,
  type ListedRelation,
  censusPage,
  firstCountStatement,
  firstRows,
  listedRelationOf,
  printedFactsOf,
  readmePage,
  relationById,
  relationColumnsOf,
  requiredText,
  rowsVersionStatement,
} from "./catalog-sql.js";
import { POSTGRES_NODE_SETTING_KEYS, type PostgresConfig } from "./config.js";
import { AccountNotKnown, LOAD_REFUSALS, NothingReadable, RelationNotListed } from "./errors.js";
import { type EffectiveOrder, type OrderChoice, compareBytes, effectiveOrder } from "./order.js";
import type { PostgresInstructionCatalog } from "./instructions.js";
import {
  POSTGRES_README_ID,
  POSTGRES_README_KIND,
  POSTGRES_ROWS_KIND,
  POSTGRES_SUMMARY_KIND,
  parseRelationId,
  relationStableId,
} from "./paths.js";
import { type PostgresRaw, type ReadmeRow, postgresEntity } from "./raw.js";
import { type RelationColumn, rowsVersion, summaryVersion, unreadVersion } from "./version.js";

/**
 * **The census and `fetchObject`**  — the read.
 *
 * - **The census** walks the listing in keyset pages of 1 000 relations, one row each, then runs one
 *   version statement per relation, each in its own transaction, over the COPY's own subquery. It
 *   names every relation twice — its rows and its summary — and observes the guide catalog. It never
 *   declines, and it throws {@link NothingReadable} rather than name nothing.
 * - **`fetchObject`** produces exactly one file: one catalog query that resolves the id, then one COPY
 *   for the rows, or one count for the summary; the README is a listing walk and `target()`.
 *
 * What the census must never do is under-report: the versions (`version.ts`) hash every input their
 * files render. What `fetchObject` must never do is let one relation's failure end the read, so every
 * statement- and stream-stage failure is wrapped as that object's; a failure before a statement
 * — the guard, the dial, TLS, the login — stays the read's.
 */

/** The route the folder is named from; a read without one fails rather than invent a folder (§16). */
function accountOf(context: ExtractorContext<PostgresConfig>): string {
  if (context.providerAccountId === undefined) throw new AccountNotKnown();
  return context.providerAccountId;
}

const [ORDER_BY, DIRECTION] = POSTGRES_NODE_SETTING_KEYS;

/** The person's stored choice for one relation, raw — `effectiveOrder` decides what still applies. */
function choiceFor(config: PostgresConfig, nodeId: string): OrderChoice {
  const stored = nodeSettingsOf(config).get(nodeId);
  return { orderBy: stored?.get(ORDER_BY), direction: stored?.get(DIRECTION) };
}

/** **What the rows are, for one relation**: its readable columns, its effective order, and the first N rows. */
interface ReadPlan {
  readonly relation: ListedRelation;
  readonly columns: readonly RelationColumn[];
  readonly order: EffectiveOrder;
  /** {@link firstRows} — the one subquery the version statement hashes and the COPY reads. */
  readonly rows: SqlText;
}

/**
 * The plan from a catalog row (a census page's or the resolve's) and the stored settings. The version
 * and the COPY both come from here, so they cannot disagree about which rows they mean (§10.2).
 */
function readPlanOf(row: SqlRow, config: PostgresConfig): ReadPlan {
  const relation = listedRelationOf(row);
  const { columns, facts } = relationColumnsOf(row);
  const order = effectiveOrder(facts, choiceFor(config, relation.nodeId));
  return { relation, columns, order, rows: firstRows(relation, columns.map((column) => column.name), order, config.rowLimit) };
}

/**
 * **The listing, page by page** [§10.2, §17 C4]: keyset pages of {@link CENSUS_PAGE_SIZE} by quoted
 * name, each statement unwrapped — a page that fails fails the walk.
 */
async function* listingPages(sql: SqlTransport, page: (after: string) => SqlText): AsyncGenerator<readonly SqlRow[]> {
  let after = "";
  for (;;) {
    const rows = await sql.query(page(after));
    yield rows;
    if (rows.length < CENSUS_PAGE_SIZE) return;
    after = requiredText(rows.at(-1), "quoted");
  }
}

/**
 * **A version statement that failed about its relation** [§10.3]: the statement ran and the server
 * refused it — a view past `statement_timeout`, `42501` on a column the listing still showed, a replica
 * conflict, `22021`. A lost connection is the read's (§10.3's last paragraph): marking every remaining
 * relation unread would fetch and fail each of them. So is the server refusing load — out of
 * connections, memory or disk (class `53` but our own sort's `53400`) — which §12.2 makes read-wide
 * even when wrapped, for the same reason.
 */
function isRelationFailure(error: unknown): error is SqlFailure {
  return (
    error instanceof SqlFailure &&
    error.stage === "statement" &&
    !error.connectionLost &&
    !(error.sqlstate !== undefined && LOAD_REFUSALS.has(error.sqlstate))
  );
}

/** Both versions of one relation, or the one `unread:` sentinel for both. */
async function versionsOf(sql: SqlTransport, plan: ReadPlan, row: SqlRow, config: PostgresConfig): Promise<{ readonly rows: string; readonly summary: string }> {
  let counted: SqlRow | undefined;
  try {
    [counted] = await sql.query(rowsVersionStatement(plan.rows));
  } catch (error) {
    if (!isRelationFailure(error)) throw error;
    const unread = unreadVersion(error);
    return { rows: unread, summary: unread };
  }
  const count = requiredText(counted, "count");
  const { columns, order, relation } = plan;
  return {
    rows: rowsVersion({ count, sum: counted?.sum ?? null, columns, order, rowLimit: config.rowLimit }),
    summary: summaryVersion({
      id: relationStableId(relation),
      quoted: relation.quoted,
      printedSha: requiredText(row, "printed_sha"),
      count,
      order,
      rowLimit: config.rowLimit,
    }),
  };
}

/** **The census** [§10.1, §10.2]: the walk, as an iterator the runtime drains. */
async function* censusWalk(session: SourceSession, config: PostgresConfig): AsyncGenerator<CensusEntry> {
  const sql = session.sql();
  const relations: PostgresInstructionCatalog["relations"] = [];
  for await (const page of listingPages(sql, (after) => censusPage(config.selection, after))) {
    for (const row of page) {
      const plan = readPlanOf(row, config);
      const id = relationStableId(plan.relation);
      relations.push({ id, quoted: plan.relation.quoted, kind: plan.relation.kind, comment: row.comment ?? null });
      const versions = await versionsOf(sql, plan, row, config);
      yield { sourceObjectId: id, kind: POSTGRES_ROWS_KIND, version: versions.rows };
      yield { sourceObjectId: id, kind: POSTGRES_SUMMARY_KIND, version: versions.summary };
    }
  }
  // Never an empty census: a complete census of nothing empties the Connection (§10.7).
  if (relations.length === 0) throw new NothingReadable();
  const { host, port, database, user, ssh } = sql.target();
  session.observeInstructionCatalog({
    target: { host, port, database, user, sshHost: ssh?.host ?? null }, rowLimit: config.rowLimit,
    relations: relations.sort((a, b) => compareBytes(a.id, b.id)),
  } satisfies PostgresInstructionCatalog);

}

/** One relation by its stable id, in one catalog query — or {@link RelationNotListed} (§11.2). */
async function resolve(sql: SqlTransport, id: string): Promise<SqlRow> {
  const parsed = parseRelationId(id);
  if (parsed === undefined) throw new RelationNotListed();
  const rows = await sql.query(relationById(parsed));
  // Re-derived from the row, so the only relation that answers is the one this id names.
  const found = rows.find((row) => relationStableId(listedRelationOf(row)) === id);
  if (found === undefined) throw new RelationNotListed();
  return found;
}

async function fetchRows(sql: SqlTransport, config: PostgresConfig, account: string, id: string): Promise<PostgresRaw> {
  const plan = readPlanOf(await resolve(sql, id), config);
  const chunks: Uint8Array[] = [];
  for await (const chunk of sql.copyOut(plan.rows)) chunks.push(chunk);
  // A cut at the byte ceiling keeps whole records only, and is a success (§11.6): the bytes pass as they are.
  return { kind: POSTGRES_ROWS_KIND, account, id, csv: Buffer.concat(chunks) };
}

async function fetchSummary(sql: SqlTransport, config: PostgresConfig, account: string, id: string): Promise<PostgresRaw> {
  const row = await resolve(sql, id);
  const { relation, order } = readPlanOf(row, config);
  const [counted] = await sql.query(firstCountStatement(relation, config.rowLimit));
  return {
    kind: POSTGRES_SUMMARY_KIND,
    account,
    id,
    quoted: relation.quoted,
    facts: printedFactsOf(row),
    count: requiredText(counted, "count"),
    order,
    rowLimit: config.rowLimit,
  };
}

async function fetchReadme(sql: SqlTransport, config: PostgresConfig, account: string): Promise<PostgresRaw> {
  const relations: ReadmeRow[] = [];
  for await (const page of listingPages(sql, (after) => readmePage(config.selection, after))) {
    for (const row of page) {
      const relation = listedRelationOf(row);
      relations.push({ id: relationStableId(relation), quoted: relation.quoted, kind: relation.kind, comment: row.comment ?? null });
    }
  }
  if (relations.length === 0) throw new NothingReadable();
  return { kind: POSTGRES_README_KIND, account, target: sql.target(), rowLimit: config.rowLimit, relations };
}

/**
 * **Whether a failure is about the object being fetched** [§12.2, §17 C33]: every statement- and
 * stream-stage `SqlFailure` (the classifier maps the inner failure; a lost connection is the object's
 * too, and the next relation reopens), an id the listing lost, and a response past the ceiling. A
 * failure before a statement — `resolve`, `guard`, `ssh`, `connect`, `tls`, `auth` — is the read's.
 */
function isObjectScoped(error: unknown): boolean {
  if (error instanceof SqlFailure) return error.stage === "statement" || error.stage === "stream";
  return error instanceof RelationNotListed || error instanceof ResponseTooLarge;
}

/** How a skip names the file it stepped over, in a person's words. */
function subjectOf(ref: ObjectRef): string {
  if (ref.kind === POSTGRES_ROWS_KIND) return `the rows of the PostgreSQL relation ${ref.sourceObjectId}`;
  if (ref.kind === POSTGRES_SUMMARY_KIND) return `the summary of the PostgreSQL relation ${ref.sourceObjectId}`;
  return "the README of this PostgreSQL database";
}

/** **`fetchObject`** [§10.6]: one file, of the asked kind. */
async function fetchPostgresObject(
  session: SourceSession,
  context: ExtractorContext<PostgresConfig>,
  ref: ObjectRef,
): Promise<Entity<PostgresRaw>> {
  const account = accountOf(context);
  const sql = session.sql();
  const { config } = context;
  try {
    switch (ref.kind) {
      case POSTGRES_ROWS_KIND:
        return postgresEntity(await fetchRows(sql, config, account, ref.sourceObjectId));
      case POSTGRES_SUMMARY_KIND:
        return postgresEntity(await fetchSummary(sql, config, account, ref.sourceObjectId));
      case POSTGRES_README_KIND:
        // Repair only the known retained legacy row until its complete replacement is verified.
        if (ref.sourceObjectId !== POSTGRES_README_ID || (context.instructionsCatalogMissing === false &&
          !(await context.storedFiles?.([ref]) ?? []).some((file) => file.kind === ref.kind && file.sourceObjectId === ref.sourceObjectId))) throw new RelationNotListed();
        return postgresEntity(await fetchReadme(sql, config, account));
      default:
        throw new Error(`the PostgreSQL Source lands no file of kind ${ref.kind}`);
    }
  } catch (error) {
    if (isObjectScoped(error)) throw new ObjectReadFailure(error, subjectOf(ref));
    throw error;
  }
}

export const postgresExtractor: CensusExtractor<PostgresConfig, PostgresRaw> = {
  census: async (session, context) => {
    // Checked before the walk: a read without a route would name every entry and then land nothing.
    accountOf(context);
    return censusWalk(session, context.config);
  },
  fetchObject: fetchPostgresObject,
};
