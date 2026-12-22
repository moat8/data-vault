import { tokenAuthorizer } from "../../src/modules/ingestion/credential-authorizer.js";
import { RuntimeSourceSession } from "../../src/modules/ingestion/source-session.js";
import { IBKR_SOURCE_TYPE } from "../../src/modules/ingestion/sources/ibkr/config.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import { FAKE_IBKR_TOKEN, type FakeIbkr } from "./fake-ibkr.js";
import { ibkrStatementXml } from "./ibkr-statement-xml.js";

export const IBKR_CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000b101";
export const IBKR_ACCOUNT = "U1234567";
export const IBKR_QUERY = "123456";

/** "Today" for every IBKR test: the year floor of the walk is 2022-01-01. */
export const IBKR_TODAY = Date.UTC(2026, 9, 19, 12);

/** Time that only moves when something waits: the 10–30 s polls and the 20 s throttle waits cost nothing. */
export function virtualClock(start = IBKR_TODAY) {
  let time = start;
  const slept: number[] = [];
  return {
    now: () => time,
    slept,
    pause: async (ms: number, signal: AbortSignal): Promise<void> => {
      signal.throwIfAborted();
      slept.push(ms);
      time += ms;
    },
    budget: { now: () => time, sleep: async (ms: number): Promise<void> => void (time += ms) },
  };
}

export const ibkrSession = (
  fake: FakeIbkr,
  authKind: Parameters<typeof tokenAuthorizer>[0],
  signal: AbortSignal = new AbortController().signal,
  token = FAKE_IBKR_TOKEN,
  /** A small ceiling, so a test reaches `ResponseTooLarge` without a 32 MiB body. */
  maxResponseBytes?: number,
): RuntimeSourceSession =>
  new RuntimeSourceSession({
    sourceType: IBKR_SOURCE_TYPE,
    connectionId: IBKR_CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal,
    http: new FetchHttpTransport({
      allowedHosts: [new URL(fake.endpoints.origin).host],
      authorize: tokenAuthorizer(authKind, token),
      ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
    }),
  });

/** A trade row that passes the Query check; `tradeDate` and `tradeID` are the usual overrides. */
export const aTrade = (tradeID: string, tradeDate: string, extra: Record<string, string> = {}): Record<string, string> => ({
  levelOfDetail: "EXECUTION",
  tradeID,
  tradeDate,
  buySell: "BUY",
  symbol: "AAA",
  quantity: "1",
  tradePrice: "2",
  currency: "USD",
  ...extra,
});

export const aCashRow = (transactionID: string, dateTime: string, extra: Record<string, string> = {}): Record<string, string> => ({
  levelOfDetail: "DETAIL",
  transactionID,
  type: "Dividends",
  dateTime,
  amount: "1",
  currency: "USD",
  ...extra,
});

/** Window 1 of "today" (2026-10-19): `p=365` answers the day before, 365 days inclusive. */
export const WINDOW_1 = { from: "20251019", to: "20261018" };

export interface Bounds { readonly from: string; readonly to: string }
export interface Scenario {
  readonly first?: Bounds;
  readonly accountId?: string;
  readonly dateOpened?: string;
  readonly trades?: (window: Bounds) => Record<string, string>[];
  readonly cash?: (window: Bounds) => Record<string, string>[];
  readonly omit?: (window: Bounds) => string[] | undefined;
  /** What the window answers instead of its statement: boundaries it claims, or a body of its own. */
  readonly answer?: (window: Bounds, isFirst: boolean) => { readonly bounds?: Bounds; readonly xml?: string } | undefined;
}

function windowOf(window: string, first: Bounds): Bounds & { readonly isFirst: boolean } {
  if (window === "p=365") return { ...first, isFirst: true };
  if (window === "p=1") return { from: first.to, to: first.to, isFirst: true };
  // A shorter window 1, asked when `p=365` was past the transport's ceiling: the last `p` days up to `first.to`.
  const period = /^p=(\d+)$/.exec(window)?.[1];
  if (period !== undefined) {
    const to = Date.UTC(Number(first.to.slice(0, 4)), Number(first.to.slice(4, 6)) - 1, Number(first.to.slice(6, 8)));
    return { from: new Date(to - (Number(period) - 1) * 86_400_000).toISOString().slice(0, 10).replaceAll("-", ""), to: first.to, isFirst: true };
  }
  const [, from, to] = /fd=(\d+)&td=(\d+)/.exec(window)!;
  return { from: from!, to: to!, isFirst: false };
}

export function installIbkrStatements(fake: FakeIbkr, scenario: Scenario = {}): void {
  fake.setStatements(IBKR_QUERY, (window) => {
    const asked = windowOf(window, scenario.first ?? WINDOW_1);
    const custom = scenario.answer?.(asked, asked.isFirst);
    if (custom?.xml) return custom.xml;
    const bounds = custom?.bounds ?? asked;
    return ibkrStatementXml({
      accountId: scenario.accountId ?? IBKR_ACCOUNT,
      fromDate: bounds.from,
      toDate: bounds.to,
      account: { acctAlias: "Main account", currency: "USD", accountType: "INDIVIDUAL", dateOpened: scenario.dateOpened ?? "20200101" },
      positions: asked.isFirst ? [{ symbol: "AAA", position: "5", currency: "USD" }] : [{ symbol: "OLD", position: "9", currency: "USD" }],
      trades: scenario.trades?.(asked) ?? [],
      cash: scenario.cash?.(asked) ?? [],
      omit: scenario.omit?.(asked),
    });
  });
}

