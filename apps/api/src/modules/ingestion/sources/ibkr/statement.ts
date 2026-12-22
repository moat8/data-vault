import { SaxesParser } from "saxes";
import type {
  IbkrCashBalanceRow,
  IbkrCashRow,
  IbkrNavRow,
  IbkrCorporateActionRow,
  IbkrPositionRow,
  IbkrTradeRow,
  IbkrTransferRow,
} from "./raw.js";

export class IbkrStatementUnreadable extends Error {
  constructor(readonly kind: "xml" | "html") {
    super(`IBKR returned an unreadable ${kind} statement`);
    this.name = "IbkrStatementUnreadable";
  }
}

/** A body that is not XML at all — CSV or Text chosen in the Query's format. */
export class IbkrStatementNotXml extends Error {
  constructor() {
    super("IBKR returned a statement that is not XML");
    this.name = "IbkrStatementNotXml";
  }
}

export class IbkrStatementDtd extends Error {
  constructor() {
    super("IBKR statement contains a DTD");
    this.name = "IbkrStatementDtd";
  }
}

export class IbkrStatementFailure extends Error {
  constructor(readonly code: string | undefined) {
    super(`IBKR Flex request failed with ${code ?? "an unknown code"}`);
    this.name = "IbkrStatementFailure";
  }
}

export interface IbkrStatement {
  readonly statementCount: number;
  readonly accountId: string;
  readonly fromDate: string;
  readonly toDate: string;
  readonly accountAlias: string | null;
  readonly accountCurrency: string;
  readonly accountType: string;
  readonly dateOpened: string | null;
  readonly positions: readonly IbkrPositionRow[];
  readonly trades: readonly IbkrTradeRow[];
  readonly cash: readonly IbkrCashRow[];
  readonly transfers: readonly IbkrTransferRow[];
  readonly corporateActions: readonly IbkrCorporateActionRow[];
  /** Cash by currency at `toDate`, with `BASE_SUMMARY` as the total [D18]. */
  readonly balances: readonly IbkrCashBalanceRow[];
  /** The account's value by day, in the base currency [D18]. */
  readonly nav: readonly IbkrNavRow[];
  readonly sections: ReadonlySet<string>;
  /** Row elements that came, none of them at the level the reader takes (`Trade` not `EXECUTION`, and so on). */
  readonly wrongLevel: ReadonlySet<string>;
}

const SECTIONS = ["AccountInformation", "OpenPositions", "Trades", "CashTransactions", "Transfers", "CorporateActions", "CashReport", "EquitySummaryInBase"] as const;
const rowAttributes = {
  OpenPosition: ["assetCategory", "symbol", "description", "conid", "isin", "currency", "position", "markPrice", "positionValue", "costBasisMoney", "fifoPnlUnrealized", "side"],
  Trade: ["tradeID", "ibExecID", "tradeDate", "dateTime", "buySell", "assetCategory", "symbol", "description", "conid", "quantity", "tradePrice", "proceeds", "ibCommission", "ibCommissionCurrency", "fifoPnlRealized", "currency", "openCloseIndicator"],
  CashTransaction: ["transactionID", "type", "dateTime", "reportDate", "settleDate", "symbol", "description", "amount", "currency"],
  Transfer: ["transactionID", "type", "direction", "date", "symbol", "description", "quantity", "cashTransfer", "currency"],
  CorporateAction: ["transactionID", "actionID", "type", "dateTime", "reportDate", "symbol", "actionDescription", "quantity", "amount", "currency"],
  CashReportCurrency: ["currency", "endingCash", "endingSettledCash"],
  EquitySummaryByReportDateInBase: ["reportDate", "cash", "stock", "options", "bonds", "funds", "commodities", "crypto", "dividendAccruals", "interestAccruals", "total"],
} as const;
/** Which `levelOfDetail` the reader takes, per row element. */
const notSummary = (level: string | undefined) => level !== "SUMMARY";
const rowLevels: Readonly<Record<keyof typeof rowAttributes, (level: string | undefined) => boolean>> = {
  OpenPosition: (level) => level === "SUMMARY" || level === undefined,
  Trade: (level) => level === "EXECUTION",
  CashTransaction: notSummary,
  Transfer: notSummary,
  CorporateAction: notSummary,
  // Both are summaries by design: every row is taken [D18].
  CashReportCurrency: () => true,
  EquitySummaryByReportDateInBase: () => true,
};

function attrs<T>(attributes: Record<string, string>, keys: readonly string[]): T {
  return Object.fromEntries(keys.map((key) => [key, attributes[key] ?? ""])) as T;
}

/**
 * What is wrong with a body before any XML is read: not XML, or a proxy's HTML page (a retry). Not XML is the
 * Query's format only for a statement body: the `SendRequest` envelope is XML whatever the Query says, so a
 * text envelope is somebody else's page — a retry, not a broken Query.
 */
function assertXmlBody(xml: string, formatIsTheQuerys: boolean): void {
  const body = xml.trimStart();
  if (body === "") throw new IbkrStatementUnreadable("xml");
  if (!body.startsWith("<")) throw formatIsTheQuerys ? new IbkrStatementNotXml() : new IbkrStatementUnreadable("xml");
  if (/^(<\?xml[^>]*\?>\s*)?(<html[\s>]|<!doctype\s+html)/i.test(body)) throw new IbkrStatementUnreadable("html");
}

/**
 * The `saxes` set-up both Flex bodies share: DTD and malformed XML refused, the `ErrorCode` and `ReferenceCode`
 * texts collected, `onOpen` called for every element. `failed` is a `Status` of `Fail` in a `FlexStatementResponse`.
 */
function readFlexXml(xml: string, formatIsTheQuerys: boolean, onOpen: (name: string, attributes: Record<string, string>) => void) {
  assertXmlBody(xml, formatIsTheQuerys);
  const texts = { ErrorCode: "", ReferenceCode: "" };
  let root = "";
  let current = "";
  let sawDtd = false;
  let htmlDoctype = false;
  let parseError: Error | undefined;
  const parser = new SaxesParser({ xmlns: false });
  parser.on("doctype", (doctype) => {
    sawDtd = true;
    // `<!-- cdn --><!DOCTYPE html>` slips past the prefix check: an HTML page is a proxy's, a retry [acceptance item 2].
    htmlDoctype = /^\s*html\b/i.test(doctype);
  });
  parser.on("error", (error) => {
    parseError ??= error;
  });
  parser.on("opentag", (tag) => {
    root ||= tag.name;
    current = tag.name;
    onOpen(tag.name, tag.attributes as Record<string, string>);
  });
  parser.on("text", (text) => {
    if (current === "ErrorCode" || current === "ReferenceCode") texts[current] += text;
  });
  parser.on("closetag", () => {
    current = "";
  });
  try {
    parser.write(xml).close();
  } catch {
    throw new IbkrStatementUnreadable("xml");
  }
  if (sawDtd) throw htmlDoctype ? new IbkrStatementUnreadable("html") : new IbkrStatementDtd();
  if (parseError) throw new IbkrStatementUnreadable("xml");
  return {
    root,
    reference: texts.ReferenceCode.trim(),
    failureCode: texts.ErrorCode.trim() || undefined,
    failed: root === "FlexStatementResponse" && /<Status>\s*Fail\s*<\/Status>/i.test(xml),
  };
}

/** Strict XML parsing, retaining only fields that cross the reader/render seam. */
export function parseIbkrStatement(xml: string): IbkrStatement {
  const sections = new Set<string>();
  const seenRows = new Set<string>();
  const kept = { OpenPosition: [] as IbkrPositionRow[], Trade: [] as IbkrTradeRow[], CashTransaction: [] as IbkrCashRow[], Transfer: [] as IbkrTransferRow[], CorporateAction: [] as IbkrCorporateActionRow[], CashReportCurrency: [] as IbkrCashBalanceRow[], EquitySummaryByReportDateInBase: [] as IbkrNavRow[] };
  let statement: Record<string, string> = {};
  let statementCount = 0;
  let accountInformation: Record<string, string> | undefined;
  const { root, failureCode, failed } = readFlexXml(xml, true, (name, attributes) => {
    if (SECTIONS.includes(name as (typeof SECTIONS)[number])) sections.add(name);
    if (name === "FlexStatement") { statementCount += 1; statement = attributes; }
    if (name === "AccountInformation") accountInformation ??= attributes;
    if (!Object.hasOwn(rowAttributes, name)) return;
    const row = name as keyof typeof rowAttributes;
    seenRows.add(row);
    if (rowLevels[row](attributes.levelOfDetail)) (kept[row] as object[]).push(attrs(attributes, rowAttributes[row]));
  });
  if (failed) throw new IbkrStatementFailure(failureCode);
  if (root !== "FlexQueryResponse") throw new IbkrStatementUnreadable("xml");
  return {
    statementCount,
    accountId: statement.accountId ?? "",
    fromDate: statement.fromDate ?? "",
    toDate: statement.toDate ?? "",
    accountAlias: accountInformation?.acctAlias || null,
    accountCurrency: accountInformation?.currency ?? "",
    accountType: accountInformation?.accountType ?? "",
    dateOpened: accountInformation?.dateOpened || null,
    positions: kept.OpenPosition,
    trades: kept.Trade,
    cash: kept.CashTransaction,
    transfers: kept.Transfer,
    corporateActions: kept.CorporateAction,
    balances: kept.CashReportCurrency,
    nav: kept.EquitySummaryByReportDateInBase,
    sections,
    wrongLevel: new Set([...seenRows].filter((row) => kept[row as keyof typeof kept].length === 0)),
  };
}

/** Parses the small SendRequest envelope without accepting a non-XML success body. */
export function parseIbkrReference(xml: string): string {
  const { root, reference, failureCode, failed } = readFlexXml(xml, false, () => {});
  if (root !== "FlexStatementResponse") throw new IbkrStatementUnreadable("xml");
  if (failed) throw new IbkrStatementFailure(failureCode);
  if (!reference) throw new IbkrStatementUnreadable("xml");
  return reference;
}

const validDate = (value: string): boolean => {
  const matched = /^(\d{4})(\d{2})(\d{2})(?:;(\d{2})(\d{2})(\d{2}))?$/.exec(value);
  if (!matched) return false;
  const [year, month, day, hour = "00", minute = "00", second = "00"] = matched.slice(1);
  const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)));
  return Number(year) >= 1990 && Number(year) <= 2100 && parsed.getUTCFullYear() === Number(year) && parsed.getUTCMonth() === Number(month) - 1 && parsed.getUTCDate() === Number(day);
};

/** A missing attribute is a violation only when no row of the section has it; an empty cell in some rows is not [plan Task 3]. */
function sectionIssues(statement: IbkrStatement, name: string, row: keyof typeof rowAttributes, level: string, rows: readonly object[], required: readonly string[], date: (row: object) => string): string[] {
  if (rows.length === 0) return statement.wrongLevel.has(row) ? [`${name}: ${level} level of detail is not selected`] : [];
  const issues = required.filter((field) => rows.every((value) => !(value as Record<string, string>)[field])).map((field) => `${name}: ${field} is not selected`);
  if (rows.every((value) => !validDate(date(value)))) issues.push(`${name}: date format is not selected`);
  return issues;
}

/** Returns human-readable missing grants; empty means the selected Query is fit. */
export function checkIbkrQuery(statement: IbkrStatement): readonly string[] {
  const issues: string[] = [];
  if (statement.statementCount !== 1 || !statement.accountId || !validDate(statement.fromDate) || !validDate(statement.toDate)) issues.push("Account Information: exactly one statement with account ID and dates is not selected");
  for (const section of SECTIONS) if (!statement.sections.has(section)) issues.push(`${section}: section is not selected`);
  const bySection: readonly [string, keyof typeof rowAttributes, string, readonly object[], readonly string[], (row: object) => string][] = [
    ["Open Positions", "OpenPosition", "Summary", statement.positions, ["symbol", "position", "currency"], () => "19900101"],
    ["Trades", "Trade", "Executions", statement.trades, ["tradeDate", "buySell", "symbol", "quantity", "tradePrice", "currency"], (row) => (row as IbkrTradeRow).tradeDate],
    ["Cash Transactions", "CashTransaction", "Detail", statement.cash, ["type", "amount", "currency"], (row) => { const value = row as IbkrCashRow; return value.dateTime || value.reportDate; }],
    ["Transfers", "Transfer", "Detail", statement.transfers, ["date", "type", "currency"], (row) => (row as IbkrTransferRow).date],
    ["Corporate Actions", "CorporateAction", "Detail", statement.corporateActions, ["type"], (row) => { const value = row as IbkrCorporateActionRow; return value.dateTime || value.reportDate; }],
    ["Cash Report", "CashReportCurrency", "any", statement.balances, ["currency", "endingCash"], () => "19900101"],
    ["Net Asset Value (NAV)", "EquitySummaryByReportDateInBase", "any", statement.nav, ["reportDate", "total"], (row) => (row as IbkrNavRow).reportDate],
  ];
  for (const [name, row, level, rows, required, date] of bySection) issues.push(...sectionIssues(statement, name, row, level, rows, required, date));
  return issues;
}

export function ibkrDate(value: string): Date | undefined {
  if (!validDate(value)) return undefined;
  return new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8))));
}
