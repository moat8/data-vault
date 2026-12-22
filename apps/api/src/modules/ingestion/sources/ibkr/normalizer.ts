import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { ibkrVaultPath } from "./paths.js";
import {
  IBKR_ACCOUNT_KIND,
  IBKR_POSITIONS_KIND,
  type IbkrAccountRaw,
  type IbkrMonthRaw,
  type IbkrPositionsRaw,
  type IbkrRaw,
} from "./raw.js";

/**
 * **The file**. Signatures are frozen: tests outside block C reach bytes only
 * through `renderIbkrPositions` / `renderIbkrMonth`, never a literal. Bytes are a function of `raw` alone —
 * no clock, no session, and row order never depends on the order in `raw`.
 */
export function normalizeIbkrEntity(entity: Entity<IbkrRaw>): readonly VaultFile[] {
  const placement = ibkrVaultPath(entity.raw);
  const raw = entity.raw;
  const content = raw.kind === IBKR_POSITIONS_KIND ? renderIbkrPositions(raw) : raw.kind === IBKR_ACCOUNT_KIND ? renderIbkrAccount(raw) : renderIbkrMonth(raw);
  return [{ segments: placement.segments, content: new TextEncoder().encode(content), kind: placement.kind }];
}

/** The open positions as of `asOf`; no rows is a sentence, not an empty table. */
export function renderIbkrPositions(raw: IbkrPositionsRaw): string {
  const header = frontMatter([
    ["source", "ibkr"],
    ["account", raw.account],
    ["as_of", day(raw.asOf)],
    // Only what IBKR gave; never the holder's name or address.
    ["alias", raw.accountAlias ?? ""],
    ["currency", raw.accountCurrency],
    ["account_type", raw.accountType],
  ]);
  const rows = raw.positions.map((p) => ({
    // sorted by assetCategory, symbol, conid; the rest breaks ties so the order is total.
    lead: [p.assetCategory, p.symbol, p.conid],
    cells: [p.assetCategory, p.symbol, p.description, p.conid, p.isin, p.currency, p.position, p.markPrice, p.positionValue, p.costBasisMoney, p.fifoPnlUnrealized, p.side],
  }));
  const body =
    rows.length === 0
      ? "No open positions."
      : table(["Category", "Symbol", "Description", "conid", "ISIN", "Currency", "Quantity", "Price", "Value", "Cost basis", "Unrealized P&L", "Side"], rows);
  return `${header}\n# Open positions\n\n${body}\n`;
}

/** The account's value by component, in the order a statement prints it; empty attributes are not printed [D18]. */
const NAV_PARTS: readonly (readonly [keyof IbkrAccountRaw["nav"][number], string])[] = [
  ["cash", "Cash"],
  ["stock", "Stocks"],
  ["options", "Options"],
  ["bonds", "Bonds"],
  ["funds", "Funds"],
  ["commodities", "Commodities"],
  ["crypto", "Crypto"],
  ["dividendAccruals", "Dividend accruals"],
  ["interestAccruals", "Interest accruals"],
  ["total", "Total"],
];

/**
 * Cash by currency at `asOf` with IBKR's total in the base currency, then the account's value (NAV): by component
 * on the latest day, and on each month's last day of the newest window [D18]. Values as IBKR wrote them.
 */
export function renderIbkrAccount(raw: IbkrAccountRaw): string {
  const header = frontMatter([
    ["source", "ibkr"],
    ["account", raw.account],
    ["as_of", day(raw.asOf)],
    ["alias", raw.accountAlias ?? ""],
    ["currency", raw.accountCurrency],
    ["account_type", raw.accountType],
  ]);
  const base = raw.accountCurrency === "" ? "" : ` (${raw.accountCurrency})`;
  const blocks: string[] = [];

  const currencies = raw.balances.filter((row) => row.currency !== "BASE_SUMMARY");
  const total = raw.balances.find((row) => row.currency === "BASE_SUMMARY");
  if (currencies.length > 0 || total !== undefined) {
    const lines = [`## Cash by currency`];
    if (currencies.length > 0) {
      lines.push(table(["Currency", "Cash", "Settled cash"], currencies.map((row) => ({ lead: [row.currency], cells: [row.currency, row.endingCash, row.endingSettledCash] }))));
    }
    if (total !== undefined) lines.push(`Total in base currency${base}: ${total.endingCash}, settled: ${total.endingSettledCash}.`);
    blocks.push(lines.join("\n\n"));
  }

  // Code-unit order of `yyyyMMdd`: the same as calendar order, and the same bytes on every host.
  const days = raw.nav.filter((row) => row.reportDate !== "").sort((a, b) => (a.reportDate < b.reportDate ? -1 : a.reportDate > b.reportDate ? 1 : 0));
  const latest = days.at(-1);
  if (latest === undefined) {
    blocks.push("No account value data.");
  } else {
    const parts = NAV_PARTS.filter(([field]) => latest[field] !== "").map(([field, label], index) => ({ lead: [String(index).padStart(2, "0")], cells: [label, latest[field]] }));
    blocks.push(`## Account value on ${day(latest.reportDate)}${base}\n\n${table(["Component", "Amount"], parts)}`);
    const monthEnds = new Map(days.map((row) => [row.reportDate.slice(0, 6), row] as const));
    blocks.push(`## Value at month end${base}\n\n${table(["Date", "Total"], [...monthEnds.values()].map((row) => ({ lead: [row.reportDate], cells: [day(row.reportDate), row.total] })))}`);
  }
  return `${header}\n# Account\n\n${blocks.join("\n\n")}\n`;
}

/** One month: trades, cash movements, transfers, corporate actions; a section with no rows is not printed. */
export function renderIbkrMonth(raw: IbkrMonthRaw): string {
  const header = frontMatter([
    ["source", "ibkr"],
    ["account", raw.account],
    ["month", raw.month],
  ]);
  const sections = [
    section("Trades", ["Date", "Time", "ID", "Execution ID", "Side", "Category", "Symbol", "Description", "conid", "Quantity", "Price", "Proceeds", "Commission", "Commission currency", "Realized P&L", "Currency", "Open/close"],
      raw.trades.map((t) => ({
        lead: [t.dateTime || t.tradeDate, t.tradeID],
        cells: [day(t.tradeDate), clock(t.dateTime), t.tradeID, t.ibExecID, t.buySell, t.assetCategory, t.symbol, t.description, t.conid, t.quantity, t.tradePrice, t.proceeds, t.ibCommission, t.ibCommissionCurrency, t.fifoPnlRealized, t.currency, t.openCloseIndicator],
      }))),
    section("Cash movements", ["Date", "Time", "ID", "Type", "Report date", "Settle date", "Symbol", "Description", "Amount", "Currency"],
      raw.cash.map((c) => ({
        lead: [c.dateTime || c.reportDate, c.transactionID],
        cells: [day(c.dateTime), clock(c.dateTime), c.transactionID, c.type, day(c.reportDate), day(c.settleDate), c.symbol, c.description, c.amount, c.currency],
      }))),
    section("Transfers", ["Date", "Time", "ID", "Type", "Direction", "Symbol", "Description", "Quantity", "Amount", "Currency"],
      raw.transfers.map((t) => ({
        lead: [t.date, t.transactionID],
        cells: [day(t.date), clock(t.date), t.transactionID, t.type, t.direction, t.symbol, t.description, t.quantity, t.cashTransfer, t.currency],
      }))),
    section("Corporate actions", ["Date", "Time", "ID", "Action ID", "Type", "Report date", "Symbol", "Description", "Quantity", "Amount", "Currency"],
      raw.corporateActions.map((a) => ({
        lead: [a.dateTime || a.reportDate, a.transactionID],
        cells: [day(a.dateTime), clock(a.dateTime), a.transactionID, a.actionID, a.type, day(a.reportDate), a.symbol, a.actionDescription, a.quantity, a.amount, a.currency],
      }))),
  ].filter((block) => block !== undefined);
  return `${header}\n# ${raw.month}\n\n${sections.join("\n\n")}${sections.length === 0 ? "" : "\n"}`;
}

// ── Small things ─────────────────────────────────────────────────────────────────────────────────

/** Values JSON-quoted (a valid YAML scalar), empty keys dropped. */
function frontMatter(fields: readonly (readonly [string, string])[]): string {
  const lines = fields.filter(([, value]) => value !== "").map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `---\n${lines.join("\n")}\n---\n`;
}

interface Row {
  /** What orders the row before its cells do. */
  readonly lead: readonly string[];
  readonly cells: readonly string[];
}

function section(title: string, headers: readonly string[], rows: readonly Row[]): string | undefined {
  return rows.length === 0 ? undefined : `## ${title}\n\n${table(headers, rows)}`;
}

/** Rows in a full order — `lead`, then every printed cell — so equal keys still land the same way. */
function table(headers: readonly string[], rows: readonly Row[]): string {
  // Code-unit order, not a locale's: the same bytes on every host. NUL cannot occur in an XML 1.0 value.
  const ordered = rows.map((row) => ({ order: [...row.lead, ...row.cells].join("\0"), cells: row.cells })).sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  return [headers, headers.map(() => "---"), ...ordered.map((row) => row.cells)].map((cells) => `| ${cells.map(cell).join(" | ")} |`).join("\n");
}

/** A pipe or a line break would end the cell early. */
function cell(value: string): string {
  return value.replace(/[\\|]/g, "\\$&").replace(/\r?\n|\r/g, "<br>");
}

const STATEMENT_DATE = /^(\d{4})(\d{2})(\d{2})(?:;(\d{2})(\d{2})(\d{2}))?$/;

/** `yyyyMMdd[;HHmmss]` → `yyyy-MM-dd`; anything else as IBKR wrote it. */
function day(value: string): string {
  const m = STATEMENT_DATE.exec(value);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : value;
}

/** `yyyyMMdd;HHmmss` → `HH:mm:ss`; no time part, no time. */
function clock(value: string): string {
  const m = STATEMENT_DATE.exec(value);
  return m?.[4] ? `${m[4]}:${m[5]}:${m[6]}` : "";
}
