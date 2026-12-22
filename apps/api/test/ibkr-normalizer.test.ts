import { describe, expect, it } from "vitest";
import { ibkrSource } from "../src/modules/ingestion/sources/ibkr/ibkr.js";
import {
  type IbkrAccountRaw,
  type IbkrCashRow,
  type IbkrCorporateActionRow,
  type IbkrMonthRaw,
  type IbkrPositionRow,
  type IbkrPositionsRaw,
  type IbkrTradeRow,
  type IbkrTransferRow,
  ibkrEntity,
} from "../src/modules/ingestion/sources/ibkr/raw.js";
import { renderIbkrAccount, renderIbkrMonth, renderIbkrPositions } from "../src/modules/ingestion/sources/ibkr/normalizer.js";
import { expectGoldenFile } from "./support/golden.js";

/**
 * **What an IBKR file holds**  — the one place literal bytes live (`test/golden/ibkr/`).
 * Every other test reaches bytes through `renderIbkr*`.
 */

const placement = { account: "U1234567", accountAlias: "Main", accountCurrency: "USD", accountType: "Individual", connectionName: "Interactive Brokers" };

const position = (change: Partial<IbkrPositionRow> = {}): IbkrPositionRow => ({
  assetCategory: "STK", symbol: "AAPL", description: "APPLE INC", conid: "265598", isin: "US0378331005", currency: "USD",
  position: "10", markPrice: "190.5", positionValue: "1905", costBasisMoney: "1800.25", fifoPnlUnrealized: "104.75", side: "Long", ...change,
});
const trade = (change: Partial<IbkrTradeRow> = {}): IbkrTradeRow => ({
  tradeID: "1001", ibExecID: "0000e0d5.1", tradeDate: "20260305", dateTime: "20260305;093015", buySell: "BUY", assetCategory: "STK",
  symbol: "AAPL", description: "APPLE INC", conid: "265598", quantity: "10", tradePrice: "180.025", proceeds: "-1800.25",
  ibCommission: "-1", ibCommissionCurrency: "USD", fifoPnlRealized: "0", currency: "USD", openCloseIndicator: "O", ...change,
});
const cash = (change: Partial<IbkrCashRow> = {}): IbkrCashRow => ({
  transactionID: "2001", type: "Dividends", dateTime: "20260312", reportDate: "20260312", settleDate: "20260312", symbol: "AAPL",
  description: "AAPL(US0378331005) CASH DIVIDEND USD 0.24 PER SHARE", amount: "2.4", currency: "USD", ...change,
});
const transfer = (change: Partial<IbkrTransferRow> = {}): IbkrTransferRow => ({
  transactionID: "3001", type: "ACATS", direction: "IN", date: "20260320", symbol: "MSFT", description: "MICROSOFT CORP", quantity: "5", cashTransfer: "0", currency: "USD", ...change,
});
const action = (change: Partial<IbkrCorporateActionRow> = {}): IbkrCorporateActionRow => ({
  transactionID: "4001", actionID: "9001", type: "FS", dateTime: "20260325;202500", reportDate: "20260326", symbol: "TSLA",
  actionDescription: "TSLA(US88160R1014) SPLIT 3 FOR 1", quantity: "20", amount: "0", currency: "USD", ...change,
});

const positionsRaw = (change: Partial<IbkrPositionsRaw> = {}): IbkrPositionsRaw => ({
  ...placement, kind: "positions", asOf: "20260331",
  positions: [position({ symbol: "MSFT", description: "MICROSOFT CORP", conid: "272093", isin: "US5949181045", position: "5", markPrice: "420", positionValue: "2100", costBasisMoney: "2000", fifoPnlUnrealized: "100" }), position(), position({ assetCategory: "CASH", symbol: "EUR.USD", description: "EUR.USD", conid: "12087792", isin: "", position: "-2500", markPrice: "1.08", positionValue: "-2700", costBasisMoney: "-2650", fifoPnlUnrealized: "-50", side: "Short" })],
  ...change,
});
const monthRaw = (change: Partial<IbkrMonthRaw> = {}): IbkrMonthRaw => ({
  ...placement, kind: "month", month: "2026-03",
  trades: [trade({ tradeID: "1002", ibExecID: "0000e0d5.2", tradePrice: "190", dateTime: "20260306;101500", tradeDate: "20260306", buySell: "SELL", openCloseIndicator: "C", quantity: "-4", proceeds: "760", fifoPnlRealized: "40.1" }), trade()],
  cash: [cash(), cash({ transactionID: "2002", type: "Broker Interest Paid", dateTime: "20260314", reportDate: "20260314", symbol: "", description: "USD DEBIT INT FOR MAR-2026", amount: "-0.5" })],
  transfers: [transfer()],
  corporateActions: [action()],
  ...change,
});

const navRow = (reportDate: string, total: string, change: Partial<IbkrAccountRaw["nav"][number]> = {}): IbkrAccountRaw["nav"][number] => ({
  reportDate, cash: "1200", stock: "4005", options: "", bonds: "", funds: "", commodities: "", crypto: "", dividendAccruals: "2.4", interestAccruals: "-0.5", total, ...change,
});
const accountRaw = (change: Partial<IbkrAccountRaw> = {}): IbkrAccountRaw => ({
  ...placement, kind: "account", asOf: "20260331",
  balances: [
    { currency: "BASE_SUMMARY", endingCash: "1250.5", endingSettledCash: "1200" },
    { currency: "USD", endingCash: "1200", endingSettledCash: "1150" },
    { currency: "EUR", endingCash: "46.3", endingSettledCash: "46.3" },
  ],
  nav: [navRow("20260130", "4980.1"), navRow("20260227", "5101.7"), navRow("20260331", "5206.9"), navRow("20260330", "5190")],
  ...change,
});

describe("account.md [D18]", () => {
  it("⚠⚠ renders account.md byte for byte", () => {
    expectGoldenFile("account", ibkrSource, ibkrEntity(accountRaw()));
  });

  it("says so when IBKR gave no value, and prints no empty tables", () => {
    const text = renderIbkrAccount(accountRaw({ balances: [], nav: [] }));
    expect(text).toContain("No account value data.");
    expect(text).not.toContain("Cash by currency");
  });
});

describe("the golden files [plan §9]", () => {
  it("⚠⚠ renders positions.md byte for byte", () => {
    expectGoldenFile("positions", ibkrSource, ibkrEntity(positionsRaw()));
  });

  it("⚠⚠ renders a month byte for byte", () => {
    expectGoldenFile("month", ibkrSource, ibkrEntity(monthRaw()));
  });
});

describe("the order of rows [plan §8]", () => {
  it("does not depend on the order in raw", () => {
    const month = monthRaw();
    const reversed = monthRaw({
      trades: [...month.trades].reverse(), cash: [...month.cash].reverse(), transfers: [...month.transfers].reverse(),
      corporateActions: [...month.corporateActions].reverse(),
    });
    expect(renderIbkrMonth(reversed)).toBe(renderIbkrMonth(month));
    const open = positionsRaw();
    expect(renderIbkrPositions({ ...open, positions: [...open.positions].reverse() })).toBe(renderIbkrPositions(open));
    const account = accountRaw();
    expect(renderIbkrAccount({ ...account, balances: [...account.balances].reverse(), nav: [...account.nav].reverse() })).toBe(renderIbkrAccount(account));
  });

  it("tells rows with the same key apart by their fields, whatever their order", () => {
    const rows = [cash({ transactionID: "", amount: "2" }), cash({ transactionID: "", amount: "1" })];
    const month = monthRaw({ cash: rows });
    expect(renderIbkrMonth({ ...month, cash: [...rows].reverse() })).toBe(renderIbkrMonth(month));
  });

  it("sorts positions by category, symbol, conid", () => {
    const open = positionsRaw({ positions: [position({ symbol: "B", conid: "2" }), position({ symbol: "B", conid: "1" }), position({ symbol: "A", conid: "9" })] });
    const order = renderIbkrPositions(open).split("\n").filter((line) => line.startsWith("| STK |")).map((line) => line.split(" | ").filter((_, i) => i === 1 || i === 3).join("/"));
    expect(order).toEqual(["A/9", "B/1", "B/2"]);
  });
});

describe("what is printed", () => {
  it("says so when there are no positions", () => {
    expect(renderIbkrPositions(positionsRaw({ positions: [] }))).toContain("No open positions.");
  });

  it("leaves a section with no rows out, and keeps the others in order", () => {
    const text = renderIbkrMonth(monthRaw({ trades: [], transfers: [] }));
    expect(text).not.toContain("## Trades");
    expect(text).not.toContain("## Transfers");
    expect(text.indexOf("## Cash movements")).toBeLessThan(text.indexOf("## Corporate actions"));
  });

  it("escapes a pipe, a backslash and a line break in a cell", () => {
    const text = renderIbkrMonth(monthRaw({ cash: [cash({ description: "a|b\\c\nd" })] }));
    expect(text).toContain("a\\|b\\\\c<br>d");
  });

  it("prints empty values as empty cells, never null or undefined", () => {
    const text = renderIbkrMonth(monthRaw({ trades: [trade({ ibExecID: "", description: "" })] })) + renderIbkrPositions(positionsRaw({ accountAlias: null, accountType: "" }));
    expect(text).not.toMatch(/null|undefined/);
  });

  it("keeps a value that is not a statement date as IBKR wrote it", () => {
    expect(renderIbkrMonth(monthRaw({ transfers: [transfer({ date: "n/a" })] }))).toContain("| n/a |  |");
  });
});
