import { describe, expect, it } from "vitest";
import { aCashRow, aTrade } from "./support/ibkr-harness.js";
import { ibkrStatementXml } from "./support/ibkr-statement-xml.js";
import { IbkrStatementDtd, IbkrStatementFailure, IbkrStatementNotXml, IbkrStatementUnreadable, checkIbkrQuery, parseIbkrReference, parseIbkrStatement } from "../src/modules/ingestion/sources/ibkr/statement.js";

const trade = aTrade("1", "20260110", { symbol: "A&B" });
const checked = (options: Parameters<typeof ibkrStatementXml>[0]) => checkIbkrQuery(parseIbkrStatement(ibkrStatementXml(options)));

describe("the Cash Report and the NAV [D18]", () => {
  it("are read: cash by currency with the BASE_SUMMARY total, and the value by day", () => {
    const statement = parseIbkrStatement(ibkrStatementXml({
      balances: [{ currency: "BASE_SUMMARY", levelOfDetail: "BaseCurrency", endingCash: "1500", endingSettledCash: "1400" }, { currency: "EUR", levelOfDetail: "Currency", endingCash: "200", endingSettledCash: "200", startingCash: "9" }],
      nav: [{ reportDate: "20260130", cash: "1500", stock: "3000", total: "4500" }, { reportDate: "20260131", cash: "1500", stock: "3100", total: "4600" }],
    }));

    expect(statement.balances).toEqual([
      { currency: "BASE_SUMMARY", endingCash: "1500", endingSettledCash: "1400" },
      { currency: "EUR", endingCash: "200", endingSettledCash: "200" },
    ]);
    expect(statement.nav.map((row) => [row.reportDate, row.total, row.options])).toEqual([["20260130", "4500", ""], ["20260131", "4600", ""]]);
  });

  it.each(["CashReport", "EquitySummaryInBase"])("⚠ a Query without %s is unfit: absence is not a zero balance", (section) => {
    expect(checked({ omit: [section] })).toContain(`${section}: section is not selected`);
  });
});

describe("IBKR statement", () => {
  it("keeps selected execution rows and accepts empty mandatory sections", () => {
    const statement = parseIbkrStatement(ibkrStatementXml({ trades: [trade] }));
    expect(statement.trades).toHaveLength(1);
    expect(statement.trades[0]?.symbol).toBe("A&B");
    expect(checkIbkrQuery(statement)).toEqual([]);
  });

  it("does not confuse a proxy page with a Query format error", () => {
    expect(() => parseIbkrStatement("<html><body>temporary</body></html>")).toThrow(IbkrStatementUnreadable);
  });

  it("⚠ a proxy's XHTML page behind an XML prolog is a retry too, not a DTD", () => {
    const page = '<?xml version="1.0"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><html><body>busy</body></html>';
    expect(() => parseIbkrStatement(page)).toThrow(IbkrStatementUnreadable);
  });

  it("refuses a DTD", () => {
    expect(() => parseIbkrStatement("<!DOCTYPE FlexQueryResponse SYSTEM 'x'><FlexQueryResponse/>")).toThrow(IbkrStatementDtd);
  });

  it("⚠ a proxy's HTML page with a comment before its doctype is a retry, not a DTD [acceptance item 2]", () => {
    expect(() => parseIbkrStatement("<!-- cdn --><!DOCTYPE html><html></html>")).toThrow(IbkrStatementUnreadable);
  });

  it.each([["truncated XML", '<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1"'], ["an empty body", "  "]])("%s is unreadable — a retry", (_name, body) => {
    expect(() => parseIbkrStatement(body)).toThrow(IbkrStatementUnreadable);
  });

  it.each([["CSV", '"ClientAccountID","FromDate"\n"U1","20260101"'], ["Text", "BOF|U1\nEOF"]])("⚠ %s instead of XML is a Query format error, not a retry", (_name, body) => {
    expect(() => parseIbkrStatement(body)).toThrow(IbkrStatementNotXml);
  });

  it("a Fail response carries its code", () => {
    const error = (() => { try { parseIbkrStatement("<FlexStatementResponse><Status>Fail</Status><ErrorCode>1012</ErrorCode></FlexStatementResponse>"); } catch (cause) { return cause; } })();
    expect(error).toBeInstanceOf(IbkrStatementFailure);
    expect((error as IbkrStatementFailure).code).toBe("1012");
  });

  it("expands entities and keeps only the listed attributes", () => {
    const statement = parseIbkrStatement(ibkrStatementXml({ trades: [{ ...trade, secret: "x" }], account: { name: "Alice Holder", currency: "USD" } }));
    expect(JSON.stringify(statement)).not.toContain("Alice");
    expect(JSON.stringify(statement)).not.toContain("secret");
  });
});

describe("the SendRequest envelope", () => {
  it("answers the reference code", () => {
    expect(parseIbkrReference("<FlexStatementResponse><Status>Success</Status><ReferenceCode> 123 </ReferenceCode></FlexStatementResponse>")).toBe("123");
  });

  it("a Fail has its code; a body without a reference is unreadable; HTML is unreadable", () => {
    expect(() => parseIbkrReference("<FlexStatementResponse><Status>Fail</Status><ErrorCode>1018</ErrorCode></FlexStatementResponse>")).toThrow(IbkrStatementFailure);
    expect(() => parseIbkrReference("<FlexStatementResponse><Status>Success</Status></FlexStatementResponse>")).toThrow(IbkrStatementUnreadable);
    expect(() => parseIbkrReference("<!DOCTYPE html><html></html>")).toThrow(IbkrStatementUnreadable);
  });

  it("⚠ text where the envelope should be is somebody else's page, a retry — the envelope's format is not the Query's [acceptance item 1]", () => {
    expect(() => parseIbkrReference("a,b")).toThrow(IbkrStatementUnreadable);
    expect(() => parseIbkrReference("Service temporarily unavailable")).toThrow(IbkrStatementUnreadable);
  });
});

describe("the Query check [plan §5]", () => {
  it.each(["AccountInformation", "OpenPositions", "Trades", "CashTransactions", "Transfers", "CorporateActions"])("%s missing as an element is a violation that names it", (section) => {
    expect(checked({ omit: [section] })).toEqual([expect.stringContaining(section)]);
  });

  it("a correct account without a single row is fit", () => {
    expect(checked({})).toEqual([]);
  });

  it("a section with no rows is not the same as a section with rows of the wrong level", () => {
    expect(checked({ trades: [aTrade("1", "20260110", { levelOfDetail: "ORDER" })] })).toEqual([expect.stringContaining("Trades: Executions level of detail")]);
    expect(checked({ trades: [{ ...trade, levelOfDetail: undefined }] })).toEqual([expect.stringContaining("Trades: Executions level of detail")]);
    expect(checked({ positions: [{ levelOfDetail: "LOT", symbol: "A", position: "1", currency: "USD" }] })).toEqual([expect.stringContaining("Open Positions: Summary level of detail")]);
    expect(checked({ cash: [aCashRow("1", "20260110", { levelOfDetail: "SUMMARY" })] })).toEqual([expect.stringContaining("Cash Transactions: Detail level of detail")]);
  });

  it("a row of the right level next to rows of another is fit", () => {
    expect(checked({ trades: [trade, aTrade("2", "20260111", { levelOfDetail: "ORDER" })] })).toEqual([]);
  });

  it("an open position without levelOfDetail is a SUMMARY one", () => {
    expect(checked({ positions: [{ symbol: "A", position: "1", currency: "USD" }] })).toEqual([]);
  });

  it("⚠ a mandatory attribute no row has is a violation naming it", () => {
    expect(checked({ trades: [{ ...trade, tradePrice: undefined }, aTrade("2", "20260111", { tradePrice: "" })] })).toEqual(["Trades: tradePrice is not selected"]);
  });

  it("⚠ an attribute empty in some rows only — different ones in each — is an empty cell, not a violation", () => {
    expect(checked({ trades: [{ ...trade, symbol: "" }, aTrade("2", "20260111", { quantity: "" })] })).toEqual([]);
  });

  it("a date format no row parses is a violation", () => {
    expect(checked({ trades: [aTrade("1", "10/01/2026")] })).toEqual(["Trades: date format is not selected"]);
  });

  it("⚠ a FlexQueryResponse without a FlexStatement, and two of them, fail the one-statement rule", () => {
    expect(checkIbkrQuery(parseIbkrStatement("<FlexQueryResponse><FlexStatements/></FlexQueryResponse>"))).toContain("Account Information: exactly one statement with account ID and dates is not selected");
    const two = ibkrStatementXml().replace("</FlexStatements>", ibkrStatementXml().match(/<FlexStatement .*<\/FlexStatement>/)![0] + "</FlexStatements>");
    expect(checkIbkrQuery(parseIbkrStatement(two))).toContain("Account Information: exactly one statement with account ID and dates is not selected");
  });

  it("an empty account ID is a violation", () => {
    expect(checked({ accountId: "" })).toHaveLength(1);
  });
});
