import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { IBKR_SOURCE_TYPE } from "./config.js";

/**
 * ⚠ **Frozen seam** [ibkr plan Task 2, fleet D-seams]. What the reader (block B) produces and the file
 * (block C) renders. A change goes through `fleet ask` to the orchestrator, not through an edit.
 *
 * Every row value is the attribute **as IBKR wrote it** (`""` when the attribute is absent): numbers,
 * currencies and codes are never re-typed. Dates stay `yyyyMMdd` / `yyyyMMdd;HHmmss`;
 * the reader admits a row only after its date parsed, and the renderer formats them.
 */

export const IBKR_POSITIONS_KIND = "positions";
export const IBKR_MONTH_KIND = "month";
export const IBKR_ACCOUNT_KIND = "account";

/** What every IBKR file carries about its account. Never the holder's name, address or email. */
export interface IbkrPlacement {
  /** `FlexStatement@accountId` — the Connection's provider account (`U1234567`). */
  readonly account: string;
  /** `AccountInformation@acctAlias`, or `null`. */
  readonly accountAlias: string | null;
  /** `AccountInformation@currency` — the account's base currency. */
  readonly accountCurrency: string;
  /** `AccountInformation@accountType`. */
  readonly accountType: string;
  /** The Connection's folder name, frozen at connect (trap 7). The folder is `<connectionName>__<account>`. */
  readonly connectionName: string;
}

/** `OpenPosition` with `levelOfDetail` `SUMMARY` or absent. */
export interface IbkrPositionRow {
  readonly assetCategory: string;
  readonly symbol: string;
  readonly description: string;
  readonly conid: string;
  readonly isin: string;
  readonly currency: string;
  readonly position: string;
  readonly markPrice: string;
  readonly positionValue: string;
  readonly costBasisMoney: string;
  readonly fifoPnlUnrealized: string;
  readonly side: string;
}

/** `Trade` with `levelOfDetail="EXECUTION"`; its key is `tradeID`. */
export interface IbkrTradeRow {
  readonly tradeID: string;
  readonly ibExecID: string;
  readonly tradeDate: string;
  readonly dateTime: string;
  readonly buySell: string;
  readonly assetCategory: string;
  readonly symbol: string;
  readonly description: string;
  readonly conid: string;
  readonly quantity: string;
  readonly tradePrice: string;
  readonly proceeds: string;
  readonly ibCommission: string;
  readonly ibCommissionCurrency: string;
  readonly fifoPnlRealized: string;
  readonly currency: string;
  readonly openCloseIndicator: string;
}

/** `CashTransaction` not `SUMMARY`; its key is `transactionID`. */
export interface IbkrCashRow {
  readonly transactionID: string;
  readonly type: string;
  readonly dateTime: string;
  readonly reportDate: string;
  readonly settleDate: string;
  readonly symbol: string;
  readonly description: string;
  readonly amount: string;
  readonly currency: string;
}

/** `Transfer` not `SUMMARY`; its key is `transactionID`. */
export interface IbkrTransferRow {
  readonly transactionID: string;
  readonly type: string;
  readonly direction: string;
  readonly date: string;
  readonly symbol: string;
  readonly description: string;
  readonly quantity: string;
  readonly cashTransfer: string;
  readonly currency: string;
}

/** `CorporateAction` not `SUMMARY`; its key is `transactionID`, `actionID` groups one action. */
export interface IbkrCorporateActionRow {
  readonly transactionID: string;
  readonly actionID: string;
  readonly type: string;
  readonly dateTime: string;
  readonly reportDate: string;
  readonly symbol: string;
  readonly actionDescription: string;
  readonly quantity: string;
  readonly amount: string;
  readonly currency: string;
}

/** `CashReportCurrency`, any level: one row a currency, and `BASE_SUMMARY` for the total in the base currency [D18]. */
export interface IbkrCashBalanceRow {
  readonly currency: string;
  readonly endingCash: string;
  readonly endingSettledCash: string;
}

/** `EquitySummaryByReportDateInBase`, any level: the account's value by component on one day, in the base currency [D18]. */
export interface IbkrNavRow {
  readonly reportDate: string;
  readonly cash: string;
  readonly stock: string;
  readonly options: string;
  readonly bonds: string;
  readonly funds: string;
  readonly commodities: string;
  readonly crypto: string;
  readonly dividendAccruals: string;
  readonly interestAccruals: string;
  readonly total: string;
}

/** `account.md`: cash by currency at `asOf` and the account's value (NAV) by day of the newest window [D18]. */
export interface IbkrAccountRaw extends IbkrPlacement {
  readonly kind: typeof IBKR_ACCOUNT_KIND;
  readonly asOf: string;
  readonly balances: readonly IbkrCashBalanceRow[];
  readonly nav: readonly IbkrNavRow[];
}

/** `positions.md`: the open positions as of `asOf` (`toDate` of the newest window, `yyyyMMdd`). */
export interface IbkrPositionsRaw extends IbkrPlacement {
  readonly kind: typeof IBKR_POSITIONS_KIND;
  readonly asOf: string;
  readonly positions: readonly IbkrPositionRow[];
}

/**
 * One month's file — only a whole month reaches here. Duplicates between windows are already
 * removed; row order is the renderer's business. A section with no rows that month is
 * an empty array and the file prints no heading for it. All six query sections are mandatory, so a
 * section the query lacks never gets here.
 */
export interface IbkrMonthRaw extends IbkrPlacement {
  readonly kind: typeof IBKR_MONTH_KIND;
  /** `yyyy-mm`. */
  readonly month: string;
  readonly trades: readonly IbkrTradeRow[];
  readonly cash: readonly IbkrCashRow[];
  readonly transfers: readonly IbkrTransferRow[];
  readonly corporateActions: readonly IbkrCorporateActionRow[];
}

export type IbkrRaw = IbkrPositionsRaw | IbkrMonthRaw | IbkrAccountRaw;

/**
 * The Manifest identity of a file: `positions`, or the bare `yyyy-mm`. Bare, because the Exporter requires the
 * leaf (`yyyy-mm.md`) to contain the id's token, and `month:yyyy-mm` becomes `month_yyyy-mm`.
 */
export function ibkrStableId(raw: IbkrRaw): string {
  return raw.kind === IBKR_MONTH_KIND ? raw.month : raw.kind;
}

const TITLES = { [IBKR_POSITIONS_KIND]: "Open positions", [IBKR_ACCOUNT_KIND]: "Account" } as const;

/** The Entity around a raw value. `contentAt` is the month's first day (UTC), or `asOf` for positions and the account. */
export function ibkrEntity(raw: IbkrRaw): Entity<IbkrRaw> {
  const day = raw.kind === IBKR_MONTH_KIND ? `${raw.month.replace("-", "")}01` : raw.asOf;
  return {
    stableId: providerObjectId(ibkrStableId(raw)),
    sourceType: IBKR_SOURCE_TYPE,
    title: raw.kind === IBKR_MONTH_KIND ? raw.month : TITLES[raw.kind],
    kind: raw.kind,
    contentAt: new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)))),
    breadcrumbs: [],
    sourceUrl: undefined,
    body: undefined,
    raw,
  };
}
