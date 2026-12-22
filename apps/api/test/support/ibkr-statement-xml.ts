type Attributes = Readonly<Record<string, string | number | undefined>>;

const escape = (value: string | number | undefined) => String(value ?? "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
const tag = (name: string, attributes: Attributes = {}) => `<${name}${Object.entries(attributes).map(([key, value]) => ` ${key}="${escape(value)}"`).join("")}/>`;

/** Small XML builder for tests; it mirrors Flex attribute spelling without copying vendor fixtures. */
export function ibkrStatementXml(options: {
  readonly accountId?: string;
  readonly fromDate?: string;
  readonly toDate?: string;
  readonly account?: Attributes;
  readonly positions?: readonly Attributes[];
  readonly trades?: readonly Attributes[];
  readonly cash?: readonly Attributes[];
  readonly transfers?: readonly Attributes[];
  readonly corporateActions?: readonly Attributes[];
  /** `CashReportCurrency` rows; by default USD and the `BASE_SUMMARY` total [D18]. */
  readonly balances?: readonly Attributes[];
  /** `EquitySummaryByReportDateInBase` rows; by default one, on `toDate` [D18]. */
  readonly nav?: readonly Attributes[];
  /** Section elements left out altogether (`"Transfers"`), as a Query that does not select them. */
  readonly omit?: readonly string[];
} = {}): string {
  const section = (name: string, row: string) => (options.omit?.includes(name) ? "" : `<${name}>${row}</${name}>`);
  return `<?xml version="1.0"?><FlexQueryResponse><FlexStatements><FlexStatement accountId="${escape(options.accountId ?? "U1234567")}" fromDate="${escape(options.fromDate ?? "20260101")}" toDate="${escape(options.toDate ?? "20260131")}">${options.omit?.includes("AccountInformation") ? "" : tag("AccountInformation", options.account ?? { acctAlias: "Test", currency: "USD", accountType: "INDIVIDUAL", dateOpened: "20200101" })}${section("OpenPositions", (options.positions ?? []).map((row) => tag("OpenPosition", row)).join(""))}${section("Trades", (options.trades ?? []).map((row) => tag("Trade", row)).join(""))}${section("CashTransactions", (options.cash ?? []).map((row) => tag("CashTransaction", row)).join(""))}${section("Transfers", (options.transfers ?? []).map((row) => tag("Transfer", row)).join(""))}${section("CorporateActions", (options.corporateActions ?? []).map((row) => tag("CorporateAction", row)).join(""))}${section("CashReport", (options.balances ?? [{ currency: "BASE_SUMMARY", levelOfDetail: "BaseCurrency", endingCash: "1000", endingSettledCash: "1000" }, { currency: "USD", levelOfDetail: "Currency", endingCash: "1000", endingSettledCash: "1000" }]).map((row) => tag("CashReportCurrency", row)).join(""))}${section("EquitySummaryInBase", (options.nav ?? [{ currency: "USD", reportDate: options.toDate ?? "20260131", cash: "1000", stock: "0", total: "1000" }]).map((row) => tag("EquitySummaryByReportDateInBase", row)).join(""))}</FlexStatement></FlexStatements></FlexQueryResponse>`;
}
