import type { Entity } from "../../entity.js";
import { resumable, type Step } from "../../resumable.js";
import type { Extractor, ExtractorContext } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { IbkrConfig } from "./config.js";
import { IbkrQueryChanged, classifyIbkrError } from "./errors.js";
import { IbkrFlexApi, IbkrStatementTooLarge, type IbkrFlexEndpoints, type IbkrPause, type IbkrWindow } from "./flex-api.js";
import { ibkrDate, checkIbkrQuery, type IbkrStatement } from "./statement.js";
import { ibkrEntity, type IbkrCashRow, type IbkrCorporateActionRow, type IbkrMonthRaw, type IbkrPlacement, type IbkrRaw, type IbkrTradeRow, type IbkrTransferRow } from "./raw.js";

const dateText = (date: Date) => `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`;
const dayOf = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)));
const DAY_MS = 86_400_000;
const dayBefore = (date: string) => dateText(new Date(dayOf(date) - DAY_MS));
const dayAfter = (date: string) => dateText(new Date(dayOf(date) + DAY_MS));
/** The last day of the older half of `[from, to]`, `from` before `to`: both halves keep at least one day. */
const olderHalfEnd = (from: string, to: string) => dateText(new Date(dayOf(from) + Math.floor(Math.round((dayOf(to) - dayOf(from)) / DAY_MS) / 2) * DAY_MS));
/** `td − 364 days`: 365 days inclusive, the most IBKR allows a window. */
const windowStart = (date: string, floor: string) => {
  const candidate = dateText(new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)) - 364)));
  return candidate < floor ? floor : candidate;
};
const monthOf = (value: string) => `${value.slice(0, 4)}-${value.slice(4, 6)}`;
const rowDate = (row: IbkrTradeRow | IbkrCashRow | IbkrTransferRow | IbkrCorporateActionRow): string => "tradeDate" in row ? row.tradeDate : "date" in row ? row.date : row.dateTime || row.reportDate;
const rowKey = (section: string, row: { readonly tradeID?: string; readonly transactionID?: string }) => `${section}:${row.tradeID ?? row.transactionID ?? ""}`;

class IbkrConnectionUnidentified extends Error {
  constructor() { super("IBKR connection has no path name or account"); this.name = "IbkrConnectionUnidentified"; }
}

/** The most spans of up to 365 days one walk takes; a span past the ceiling may take several statements. */
const MAX_WINDOWS = 6;

interface WindowResult { readonly statement: IbkrStatement; readonly from: string; }

/** All windows are collected before a single entity is yielded. */
export function ibkrExtractor(endpoints: IbkrFlexEndpoints, now: () => number = Date.now, pause?: IbkrPause): Extractor<IbkrConfig, IbkrRaw> {
  return { enumerate: (session, context) => resumable(enumerate(session, context, endpoints, now, pause)) };
}

async function* enumerate(session: SourceSession, context: ExtractorContext<IbkrConfig>, endpoints: IbkrFlexEndpoints, now: () => number, pause: IbkrPause | undefined): AsyncGenerator<Step<Entity<IbkrRaw>>, void> {
  if (!context.pathName || !context.providerAccountId) throw new IbkrConnectionUnidentified();
  const api = new IbkrFlexApi(session, endpoints, now, pause);
  const first = await readFirst(api, context);
  const opened = first.dateOpened && ibkrDate(first.dateOpened) ? first.dateOpened.slice(0, 8) : undefined;
  const yearFloor = `${new Date(now()).getUTCFullYear() - 4}0101`;
  const floor = opened && opened > yearFloor ? opened : yearFloor;
  // A newest window whose boundaries or rows cannot be trusted gives no months, only `positions.md`.
  const trusted = ibkrDate(first.toDate)! >= ibkrDate(first.fromDate)! && !hasDateAfter(first, first.toDate);
  if (!trusted) session.markIncomplete("IBKR newest window has invalid boundaries or rows");
  const windows: WindowResult[] = trusted ? [{ statement: first, from: first.fromDate }] : [];
  let previousFrom = first.fromDate;
  // Spans of up to 365 days, not statements: a span past the transport's ceiling is read as several [acceptance item 4].
  let spans = 1;
  while (trusted && previousFrom > floor && spans < MAX_WINDOWS) {
    const toDate = dayBefore(previousFrom);
    const fromDate = windowStart(toDate, floor);
    try {
      const pieces = await readSpan(api, context, fromDate, toDate);
      if (pieces.some(({ statement, from, to }) => statement.fromDate !== from || statement.toDate !== to || hasDateAfter(statement, first.toDate))) { session.markIncomplete("IBKR returned a window with incomplete boundaries"); break; }
      windows.push(...pieces.map(({ statement, from }) => ({ statement, from })));
      previousFrom = fromDate;
      spans += 1;
    } catch (error) {
      const outcome = classifyIbkrError(error);
      // One day still past the ceiling ends the walk there, as an unavailable window does, instead of failing every pass.
      if (outcome.kind === "retry" || outcome.kind === "throttled" || error instanceof IbkrStatementTooLarge) { session.markIncomplete(`IBKR did not complete an older window: ${outcome.reason}`); break; }
      throw error;
    }
  }
  if (trusted && previousFrom > floor && spans === MAX_WINDOWS) throw new Error("IBKR history exceeds six windows");
  // IBKR keeps four past calendar years and this one, so every 1 January a year leaves its statements — and must
  // not leave the Vault with them. A walk that reached IBKR's limit rather than the account's opening saw a corpus
  // whose oldest part is gone, so its absences are not evidence: the read may not delete.
  if (trusted && previousFrom <= floor && (!opened || opened < yearFloor)) {
    session.markIncomplete(`IBKR keeps statements from ${yearFloor} only: older months stay in the Vault`);
  }
  const placement = { account: first.accountId, accountAlias: first.accountAlias, accountCurrency: first.accountCurrency, accountType: first.accountType, connectionName: context.pathName };
  yield { kind: "entity", entity: ibkrEntity({ ...placement, kind: "positions", asOf: first.toDate, positions: first.positions }) };
  // Cash and the account's value come from the newest window, as positions do [D18].
  yield { kind: "entity", entity: ibkrEntity({ ...placement, kind: "account", asOf: first.toDate, balances: first.balances, nav: first.nav }) };
  if (windows.length === 0) return;
  for (const raw of monthsFrom(windows, windows.at(-1)!.from, first.toDate, opened)) yield { kind: "entity", entity: ibkrEntity({ ...placement, ...raw }) };
}

/**
 * Window 1: `p=365`, or a shorter period while its statement is past the transport's ceiling (32 MiB, about ten
 * thousand executions a year with every field) [acceptance item 4]. Only a single day still too large goes up.
 */
async function readFirst(api: IbkrFlexApi, context: ExtractorContext<IbkrConfig>): Promise<IbkrStatement> {
  for (let period = 365; ; period = Math.ceil(period / 2)) {
    try {
      return await readWindow(api, context, { period });
    } catch (error) {
      if (!(error instanceof IbkrStatementTooLarge) || period === 1) throw error;
    }
  }
}

interface Piece { readonly statement: IbkrStatement; readonly from: string; readonly to: string; }

/** An older span, whole or — while past the ceiling — as two halves, newer first, down to one day [acceptance item 4]. */
async function readSpan(api: IbkrFlexApi, context: ExtractorContext<IbkrConfig>, from: string, to: string): Promise<readonly Piece[]> {
  try {
    return [{ statement: await readWindow(api, context, { from, to }), from, to }];
  } catch (error) {
    if (!(error instanceof IbkrStatementTooLarge) || from === to) throw error;
    const olderEnd = olderHalfEnd(from, to);
    return [...(await readSpan(api, context, dayAfter(olderEnd), to)), ...(await readSpan(api, context, from, olderEnd))];
  }
}

/** One window: the Query fit and the account the Connection's. */
async function readWindow(api: IbkrFlexApi, context: ExtractorContext<IbkrConfig>, window: IbkrWindow): Promise<IbkrStatement> {
  const statement = await api.statement(context.config.queryId, window);
  assertQuery(statement);
  if (statement.accountId !== context.providerAccountId) throw new IbkrQueryChanged("the Query returned another account");
  return statement;
}

function assertQuery(statement: IbkrStatement): void {
  const missing = checkIbkrQuery(statement);
  if (missing.length > 0) throw new IbkrQueryChanged(missing.join(", "));
}

function hasDateAfter(statement: IbkrStatement, coveredTo: string): boolean {
  return [...statement.trades, ...statement.cash, ...statement.transfers, ...statement.corporateActions].some((row) => !ibkrDate(rowDate(row)) || rowDate(row).slice(0, 8) > coveredTo);
}

/** Whole month inside the covered span; `dateOpened`'s month starts at the opening when the walk reached it. */
function completeMonth(month: string, from: string, to: string, opened: string | undefined): boolean {
  const first = `${month.replace("-", "")}01`;
  const start = opened !== undefined && from <= opened && monthOf(opened) === month ? opened : first;
  const end = dateText(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)));
  return start >= from && (end <= to || monthOf(to) === month);
}

/** Months from windows given newest first: a key seen in a newer window drops the older copy, within a window nothing collapses. */
function monthsFrom(windows: readonly WindowResult[], coveredFrom: string, coveredTo: string, opened: string | undefined): readonly Omit<IbkrMonthRaw, keyof IbkrPlacement>[] {
  const buckets = new Map<string, { trades: IbkrTradeRow[]; cash: IbkrCashRow[]; transfers: IbkrTransferRow[]; corporateActions: IbkrCorporateActionRow[] }>();
  const seen = new Set<string>();
  for (const window of windows) {
    const windowKeys: string[] = [];
    for (const [section, rows, key] of [["trade", window.statement.trades, "trades"], ["cash", window.statement.cash, "cash"], ["transfer", window.statement.transfers, "transfers"], ["corporate", window.statement.corporateActions, "corporateActions"]] as const) for (const row of rows) {
      const identity = rowKey(section, row);
      if (!identity.endsWith(":")) { if (seen.has(identity)) continue; windowKeys.push(identity); }
      const month = monthOf(rowDate(row));
      const bucket = buckets.get(month) ?? { trades: [], cash: [], transfers: [], corporateActions: [] };
      (bucket[key] as Array<typeof row>).push(row);
      buckets.set(month, bucket);
    }
    for (const identity of windowKeys) seen.add(identity);
  }
  return [...buckets.entries()].filter(([month]) => completeMonth(month, coveredFrom, coveredTo, opened)).sort(([left], [right]) => left.localeCompare(right)).map(([month, rows]) => ({ kind: "month" as const, month, ...rows }));
}
