import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { TOKEN_PROBE_DEADLINE_MS } from "../src/modules/connections/connect.service.js";
import { CredentialProbeRefused, CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import type { ExtractorContext, SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import type { IbkrConfig } from "../src/modules/ingestion/sources/ibkr/config.js";
import { IbkrQueryChanged, IbkrQueryUnfit, classifyIbkrError } from "../src/modules/ingestion/sources/ibkr/errors.js";
import { IbkrFlexError } from "../src/modules/ingestion/sources/ibkr/flex-api.js";
import { defineIbkrSource } from "../src/modules/ingestion/sources/ibkr/ibkr.js";
import type { IbkrAccountRaw, IbkrMonthRaw, IbkrPositionsRaw, IbkrRaw } from "../src/modules/ingestion/sources/ibkr/raw.js";
import { createOutboundAddressGuard } from "../src/platform/net/outbound-address-guard.js";
import { FAKE_IBKR_TOKEN, type FakeIbkr, startFakeIbkr } from "./support/fake-ibkr.js";
import { IBKR_ACCOUNT, IBKR_CONNECTION_ID, IBKR_QUERY, IBKR_TODAY, type Scenario, WINDOW_1, aCashRow, aTrade, installIbkrStatements, ibkrSession, virtualClock } from "./support/ibkr-harness.js";
import { ibkrStatementXml } from "./support/ibkr-statement-xml.js";
import { readStoring } from "./support/stored-read.js";

/**
 * **The IBKR Source: the walk of windows, the months, the probe**, directly and through the real `SourceRuntime`
 * against the fake Flex. Time is virtual: a 20 s wait costs nothing.
 * No database: the files' bytes are block C's, reached here only as `raw`.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000b100";
const CONNECTION_NAME = "Main";
const FAIL = (code: number) => `<FlexStatementResponse><Status>Fail</Status><ErrorCode>${code}</ErrorCode></FlexStatementResponse>`;

let fake: FakeIbkr;
let clock: ReturnType<typeof virtualClock>;
let source: ReturnType<typeof defineIbkrSource>;

const install = (scenario: Scenario = {}): void => installIbkrStatements(fake, scenario);

const context = (extra: Partial<ExtractorContext<IbkrConfig>> = {}): ExtractorContext<IbkrConfig> => ({
  config: { queryId: IBKR_QUERY },
  connectionId: IBKR_CONNECTION_ID,
  cursor: undefined,
  mode: "full",
  pathName: CONNECTION_NAME,
  providerAccountId: IBKR_ACCOUNT,
  ...extra,
});

async function walk(extra: Partial<ExtractorContext<IbkrConfig>> = {}, maxResponseBytes?: number) {
  const session = ibkrSession(fake, source.authKind, undefined, undefined, maxResponseBytes);
  const entities: Entity<IbkrRaw>[] = [];
  const requestsAtFirstEntity: number[] = [];
  let failure: unknown;
  try {
    for await (const entity of source.extractor.enumerate!(session, context(extra))) {
      if (entities.length === 0) requestsAtFirstEntity.push(fake.requests.length);
      entities.push(entity);
    }
  } catch (error) {
    failure = error;
  }
  const raws = entities.map((entity) => entity.raw);
  return {
    entities,
    failure,
    session,
    requestsAtFirstEntity: requestsAtFirstEntity[0],
    positions: raws.find((raw): raw is IbkrPositionsRaw => raw.kind === "positions"),
    months: raws.filter((raw): raw is IbkrMonthRaw => raw.kind === "month"),
  };
}

const windowsAsked = () => fake.requests.filter((request) => request.operation === "SendRequest").map((request) => request.window);
const monthsOf = (months: readonly IbkrMonthRaw[]) => months.map((month) => month.month);

beforeEach(async () => {
  clock = virtualClock();
  fake = await startFakeIbkr({ now: clock.now });
  source = defineIbkrSource(fake.endpoints, clock.now, clock.pause);
});

afterEach(async () => {
  await fake.close();
});

describe("the windows [plan §6]", () => {
  it("⚠ p=365 first, then windows end to end back to the year floor, each at most 365 days inclusive", async () => {
    install();

    const { failure } = await walk();

    expect(failure).toBeUndefined();
    expect(windowsAsked()).toEqual([
      "p=365",
      "fd=20241019&td=20251018",
      "fd=20231020&td=20241018",
      "fd=20221020&td=20231019",
      "fd=20220101&td=20221019",
    ]);
  });

  it("⚠ the floor is counted from today's year: on 2 January the last statement is December's and still no extra year", async () => {
    clock = virtualClock(Date.UTC(2027, 0, 2, 12));
    source = defineIbkrSource(fake.endpoints, clock.now, clock.pause);
    install({ first: { from: "20260101", to: "20261231" } });

    await walk();

    expect(windowsAsked().at(-1)).toBe("fd=20230101&td=20230101");
    expect(windowsAsked().every((window) => window === "p=365" || Number(/fd=(\d+)/.exec(window)![1]) >= 20230101)).toBe(true);
  });

  it("an account opened inside window 1 takes that one window", async () => {
    install({ dateOpened: "20260315" });

    await walk();

    expect(windowsAsked()).toEqual(["p=365"]);
  });

  it("⚠ no entity is yielded before the last window is in", async () => {
    install({ trades: ({ from }) => [aTrade(`t${from}`, from)] });

    const { entities, requestsAtFirstEntity } = await walk();

    expect(entities.length).toBeGreaterThan(1);
    expect(requestsAtFirstEntity).toBe(fake.requests.length);
  });

  it("⚠ a failure of window 1 leaves nothing behind", async () => {
    install({ answer: (_window, isFirst) => (isFirst ? { xml: FAIL(1003) } : undefined) });

    const { entities, failure } = await walk();

    expect(entities).toEqual([]);
    expect(classifyIbkrError(failure).kind).toBe("retry");
  });
});

describe("what a window may claim [plan §6]", () => {
  it("⚠ a window that answers a shorter span than asked is not accepted: the walk ends, the gap is no month", async () => {
    install({
      trades: ({ from }) => [aTrade(`t${from}`, from)],
      answer: (window, isFirst) => (!isFirst && window.from === "20231020" ? { bounds: { from: window.from, to: "20241001" } } : undefined),
    });

    const { months, session } = await walk();

    expect(session.incompleteReasons).toHaveLength(1);
    expect(windowsAsked()).toHaveLength(3);
    expect(monthsOf(months).every((month) => month >= "2024-11")).toBe(true);
  });

  it("a window with another fromDate than asked is not accepted either", async () => {
    install({ answer: (window, isFirst) => (!isFirst && window.from === "20241019" ? { bounds: { from: "20241101", to: window.to } } : undefined) });

    const { session } = await walk();

    expect(session.incompleteReasons).toHaveLength(1);
    expect(windowsAsked()).toHaveLength(2);
  });

  it("⚠ window 1 with a row of an unparsed date gives positions.md and no month, and no older window is asked", async () => {
    install({ trades: ({ from }) => [aTrade("good", from), aTrade("bad", "BAD")] });

    const { positions, months, session } = await walk();

    expect(positions?.positions).toHaveLength(1);
    expect(months).toEqual([]);
    expect(session.incompleteReasons).toHaveLength(1);
    expect(windowsAsked()).toEqual(["p=365"]);
  });

  it("⚠ window 1 with a row after its own toDate is the same", async () => {
    install({ cash: ({ to }) => [aCashRow("late", `${Number(to) + 1}`)] });

    const { positions, months, session } = await walk();

    expect(positions).toBeDefined();
    expect(months).toEqual([]);
    expect(session.incompleteReasons).toHaveLength(1);
  });

  it("⚠ window 1 with toDate before fromDate still gives positions.md", async () => {
    install({ first: { from: "20261018", to: "20251019" } });

    const { positions, months, session, failure } = await walk();

    expect(failure).toBeUndefined();
    expect(positions?.asOf).toBe("20251019");
    expect(months).toEqual([]);
    expect(session.incompleteReasons).toHaveLength(1);
  });

  it("a row of an unparsed date in an older window ends the walk there", async () => {
    install({ trades: (window) => (window.from === "20241019" ? [aTrade("good", "20241201"), aTrade("bad", "2024-12-01")] : []) });

    const { session } = await walk();

    expect(session.incompleteReasons).toHaveLength(1);
    expect(windowsAsked()).toHaveLength(2);
  });
});

describe("the account and the Query on every window [plan §5, §6]", () => {
  it("⚠ window 1 of another account is IbkrQueryChanged and nothing is yielded", async () => {
    install({ accountId: "U999" });

    const { entities, failure } = await walk();

    expect(failure).toBeInstanceOf(IbkrQueryChanged);
    expect(entities).toEqual([]);
    expect(classifyIbkrError(failure).kind).toBe("needsReconnect");
  });

  it("an older window of another account is the same", async () => {
    fake.setStatements(IBKR_QUERY, (window) => ibkrStatementXml({ accountId: window === "p=365" ? IBKR_ACCOUNT : "U999", ...(window === "p=365" ? WINDOW_1 && { fromDate: WINDOW_1.from, toDate: WINDOW_1.to } : { fromDate: /fd=(\d+)/.exec(window)![1], toDate: /td=(\d+)/.exec(window)![1] }) }));

    const { entities, failure } = await walk();

    expect(failure).toBeInstanceOf(IbkrQueryChanged);
    expect(entities).toEqual([]);
  });

  it.each(["Transfers", "CorporateActions"])("⚠ the %s section gone from the Query in an older window is needsReconnect, nothing yielded", async (section) => {
    install({ omit: (window) => (window.from === "20241019" ? [section] : undefined) });

    const { entities, failure } = await walk();

    expect(failure).toBeInstanceOf(IbkrQueryChanged);
    expect(entities).toEqual([]);
    expect(classifyIbkrError(failure).kind).toBe("needsReconnect");
  });

  it("a missing Query ID in the response of window 1 (1014) is needsReconnect on a read", async () => {
    install({ answer: (_window, isFirst) => (isFirst ? { xml: FAIL(1014) } : undefined) });

    const { failure } = await walk();

    expect(classifyIbkrError(failure).kind).toBe("needsReconnect");
  });

  it("⚠ a text page instead of the SendRequest envelope is a retry, not a changed Query [acceptance item 1]", async () => {
    install();
    fake.setRaw(IBKR_QUERY, "SendRequest", { status: 200, body: "Service temporarily unavailable" });

    const { entities, failure } = await walk();

    expect(entities).toEqual([]);
    expect(classifyIbkrError(failure).kind).toBe("retry");
  });
});

describe("when an older window fails [plan §6]", () => {
  it("⚠ an unavailable old window (1003) ends the walk: the collected tail stays, the seam month and older are not issued", async () => {
    install({
      trades: ({ from, to }) => (from < "20231020" ? [] : [aTrade(`t${from}`, to), aTrade(`seam${from}`, "20231015"), aTrade(`new${from}`, "20231125")]),
      answer: (window, isFirst) => (!isFirst && window.to <= "20231019" ? { xml: FAIL(1003) } : undefined),
    });

    const { months, session, failure } = await walk();

    expect(failure).toBeUndefined();
    expect(session.incompleteReasons).toHaveLength(1);
    const issued = monthsOf(months);
    expect(issued).not.toContain("2023-10");
    expect(issued).toContain("2023-11");
    expect(issued.at(-1)).toBe("2026-10");
  });

  it("⚠ 1018 that never lifts on an older window ends the walk; on window 1 it goes up as throttled", async () => {
    install({ answer: (window, isFirst) => (!isFirst && window.from === "20231020" ? { xml: FAIL(1018) } : undefined) });
    const older = await walk();
    expect(older.failure).toBeUndefined();
    expect(older.session.incompleteReasons).toHaveLength(1);

    install({ answer: (_window, isFirst) => (isFirst ? { xml: FAIL(1018) } : undefined) });
    const newest = await walk();
    expect(classifyIbkrError(newest.failure).kind).toBe("throttled");
  });

  it("⚠ 1018 in the middle of the walk is waited out and no window is asked twice", async () => {
    await fake.close();
    fake = await startFakeIbkr({ now: clock.now, rateLimit: true });
    source = defineIbkrSource(fake.endpoints, clock.now, clock.pause);
    install();

    const { failure, months } = await walk();

    expect(failure).toBeUndefined();
    expect(months).toEqual([]);
    // A SendRequest the limit refused is asked again; once a window has its reference the walk never goes back to it.
    const inOrder = windowsAsked().filter((window, index, all) => window !== all[index - 1]);
    expect(inOrder).toHaveLength(5);
    expect(new Set(inOrder).size).toBe(5);
    expect(clock.slept.length).toBeGreaterThan(0);
  });

  it("1012 in the middle of the walk goes up as credentialStale", async () => {
    install({ answer: (window, isFirst) => (!isFirst && window.from === "20231020" ? { xml: FAIL(1012) } : undefined) });

    const { failure, entities } = await walk();

    expect(failure).toBeInstanceOf(IbkrFlexError);
    expect(classifyIbkrError(failure).kind).toBe("credentialStale");
    expect(entities).toEqual([]);
  });

  it("1025 goes up as needsReconnect", async () => {
    install({ answer: (_window, isFirst) => (isFirst ? { xml: FAIL(1025) } : undefined) });

    const { failure } = await walk();

    expect(classifyIbkrError(failure).kind).toBe("needsReconnect");
  });
});

describe("a statement past the transport's ceiling [acceptance item 4]", () => {
  const CEILING = 50_000;
  const HUGE = `<FlexQueryResponse>${"<x/>".repeat(20_000)}</FlexQueryResponse>`;
  const days = (from: string, to: string) =>
    Math.round((Date.UTC(+to.slice(0, 4), +to.slice(4, 6) - 1, +to.slice(6, 8)) - Date.UTC(+from.slice(0, 4), +from.slice(4, 6) - 1, +from.slice(6, 8))) / 86_400_000) + 1;

  it("⚠ is read in halves — window 1 by a shorter period, an older window by halves, newer first — and every month lands", async () => {
    install({
      dateOpened: "20250601",
      answer: (window) => (days(window.from, window.to) > 100 ? { xml: HUGE } : undefined),
      trades: ({ from }) => [aTrade(`t${from}`, from)],
    });

    const { failure, months, positions, session } = await walk({}, CEILING);

    expect(failure).toBeUndefined();
    expect(positions).toBeDefined();
    expect(session.incompleteReasons).toEqual([]);
    expect(windowsAsked()).toEqual([
      "p=365",
      "p=183",
      "p=92",
      "fd=20250719&td=20260718",
      "fd=20260118&td=20260718",
      "fd=20260419&td=20260718",
      "fd=20260118&td=20260418",
      "fd=20250719&td=20260117",
      "fd=20251019&td=20260117",
      "fd=20250719&td=20251018",
      "fd=20250601&td=20250718",
    ]);
    expect([...monthsOf(months)].sort()).toEqual(["2025-06", "2025-07", "2025-10", "2026-01", "2026-04", "2026-07"]);
  });

  it("⚠ a single day still past the ceiling ends the walk there instead of failing every pass", async () => {
    install({
      answer: (window, isFirst) => (!isFirst && window.from <= "20250301" && "20250301" <= window.to ? { xml: HUGE } : undefined),
      trades: ({ to }) => [aTrade(`t${to}`, to)],
    });

    const { failure, months, positions, session } = await walk({}, CEILING);

    expect(failure).toBeUndefined();
    expect(positions).toBeDefined();
    expect(windowsAsked()).toContain("fd=20250301&td=20250301");
    expect(session.incompleteReasons).toHaveLength(1);
    expect(monthsOf(months)).toEqual(["2026-10"]);
  });
});

describe("the years IBKR stops keeping [plan §17, D17]", () => {
  it("⚠ an account older than IBKR's five years: a complete walk still may not delete, so the months IBKR forgets stay", async () => {
    install();

    const { failure, session } = await walk();

    expect(failure).toBeUndefined();
    expect(session.incompleteReasons).toEqual([expect.stringContaining("20220101")]);
  });

  it("an account opened inside the five years is read back to its opening: complete, its absences are evidence", async () => {
    install({ dateOpened: "20250601" });

    const { failure, session } = await walk();

    expect(failure).toBeUndefined();
    expect(session.incompleteReasons).toEqual([]);
  });
});

describe("the months [plan §8, §17]", () => {
  it("⚠ a month cut by a window seam is one file with the rows of both windows", async () => {
    install({ trades: (window) => (window.from === "20221020" ? [aTrade("in-w4", "20221021")] : window.to === "20221019" ? [aTrade("in-w5", "20221005")] : []) });

    const { months } = await walk();

    const october = months.find((month) => month.month === "2022-10");
    expect(october?.trades.map((row) => row.tradeID).sort()).toEqual(["in-w4", "in-w5"]);
  });

  it("the month holding coveredTo is issued as whole 'so far'; the oldest month starts at the floor", async () => {
    install({ trades: (window) => (window.to === WINDOW_1.to ? [aTrade("today", "20261017")] : window.from === "20220101" ? [aTrade("oldest", "20220102")] : []) });

    const { months } = await walk();

    expect(monthsOf(months)).toEqual(["2022-01", "2026-10"]);
  });

  it("⚠ a month without rows is no file", async () => {
    install({ trades: () => [] });

    const { months, positions } = await walk();

    expect(months).toEqual([]);
    expect(positions?.positions).toHaveLength(1);
  });

  it("⚠ the month of dateOpened is issued when the walk reached the opening, though the account was opened mid-month", async () => {
    install({ dateOpened: "20240315", trades: (window) => (window.from === "20240315" ? [aTrade("first", "20240320")] : []) });

    const { months } = await walk();

    expect(monthsOf(months)).toEqual(["2024-03"]);
  });

  it("⚠ the same tradeID in two windows is one row, the newest window's", async () => {
    install({
      trades: (window) => (window.from === "20241019" ? [aTrade("same", "20250105", { quantity: "NEW" })] : window.from === "20231020" ? [aTrade("same", "20250105", { quantity: "OLD" })] : []),
    });

    const { months } = await walk();

    expect(months.find((month) => month.month === "2025-01")?.trades.map((row) => row.quantity)).toEqual(["NEW"]);
  });

  it("⚠ inside one window nothing is collapsed: same tradeID twice, and rows without a key", async () => {
    install({
      trades: ({ from }) => (from === "20241019" ? [aTrade("dup", "20250105", { quantity: "1" }), aTrade("dup", "20250105", { quantity: "2" }), aTrade("", "20250106"), aTrade("", "20250106")] : []),
    });

    const { months } = await walk();

    expect(months.find((month) => month.month === "2025-01")?.trades).toHaveLength(4);
  });

  it("one number in two sections does not cross", async () => {
    install({
      trades: ({ from }) => (from === "20241019" ? [aTrade("77", "20250105")] : []),
      cash: ({ from }) => (from === "20241019" ? [aCashRow("77", "20250105")] : []),
    });

    const { months } = await walk();

    const january = months.find((month) => month.month === "2025-01");
    expect([january?.trades.length, january?.cash.length]).toEqual([1, 1]);
  });

  it("a row of an older window earlier than the first issued month creates no month", async () => {
    install({
      trades: ({ from }) => (from === "20221020" ? [aTrade("early", "20221025")] : from === "20220101" ? [aTrade("edge", "20220102")] : []),
    });

    const { months } = await walk();

    expect(monthsOf(months)).toEqual(["2022-01", "2022-10"]);
  });
});

describe("positions.md and the placement", () => {
  it("account.md comes from window 1: its Cash Report and its NAV [D18]", async () => {
    install();

    const { entities } = await walk();

    const account = entities.map((entity) => entity.raw).find((raw): raw is IbkrAccountRaw => raw.kind === "account");
    expect(account?.asOf).toBe(WINDOW_1.to);
    expect(account?.balances.map((row) => row.currency)).toEqual(["BASE_SUMMARY", "USD"]);
    expect(account?.nav.map((row) => row.reportDate)).toEqual([WINDOW_1.to]);
  });

  it("takes the positions of window 1 only, as of its toDate, under the Connection's name and the account", async () => {
    install();

    const { positions } = await walk();

    expect(positions).toMatchObject({ asOf: WINDOW_1.to, account: IBKR_ACCOUNT, accountAlias: "Main account", connectionName: CONNECTION_NAME });
    expect(positions?.positions.map((row) => row.symbol)).toEqual(["AAA"]);
  });

  it("an empty path name or account is refused before the first file", async () => {
    install();

    const { entities, failure } = await walk({ pathName: "" });

    expect(entities).toEqual([]);
    expect(failure).toBeInstanceOf(Error);
    expect(fake.requests).toEqual([]);
  });
});

describe("providerAccount — the probe [plan §5, §12]", () => {
  const probe = (configured: unknown = { queryId: IBKR_QUERY }) => source.providerAccount(ibkrSession(fake, source.authKind), {} as never, configured as never);

  it("asks one day and answers the account, no credential owner, the alias as the name", async () => {
    install();

    await expect(probe()).resolves.toEqual({ account: IBKR_ACCOUNT, credentialOwner: null, accountName: "Main account" });
    expect(windowsAsked()).toEqual(["p=1"]);
  });

  it.each([1010, 1014, 1016])("⚠ %i is IbkrQueryUnfit → forbidden, not a stale token", async (code) => {
    fake.setFailure(IBKR_QUERY, code);

    const error = await probe().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(IbkrQueryUnfit);
    expect(classifyIbkrError(error).kind).toBe("forbidden");
  });

  it("⚠ a Query that returns CSV is IbkrQueryUnfit → forbidden", async () => {
    fake.setStatement(IBKR_QUERY, "p=1", '"ClientAccountID","FromDate"\n"U1","20260101"');

    const error = await probe().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(IbkrQueryUnfit);
    expect((error as IbkrQueryUnfit).missing[0]).toContain("XML");
  });

  it("⚠ a text page instead of the envelope on the probe is not the Query's fault — a retry, so 503, not 409 [acceptance item 1]", async () => {
    fake.setRaw(IBKR_QUERY, "SendRequest", { status: 200, body: "Service temporarily unavailable" });

    const error = await probe().catch((cause: unknown) => cause);

    expect(error).not.toBeInstanceOf(IbkrQueryUnfit);
    expect(classifyIbkrError(error).kind).toBe("retry");
  });

  it("a Query without a section is forbidden with the section named", async () => {
    fake.setStatement(IBKR_QUERY, "p=1", ibkrStatementXml({ omit: ["Transfers"] }));

    const error = await probe().catch((cause: unknown) => cause);

    expect(classifyIbkrError(error)).toMatchObject({ kind: "forbidden", reason: expect.stringContaining("Transfers") });
  });

  it("a token IBKR refuses (1012, 1015) is credentialStale", async () => {
    fake.setFailure(IBKR_QUERY, 1012);

    expect(classifyIbkrError(await probe().catch((cause: unknown) => cause)).kind).toBe("credentialStale");
  });

  it("no Query ID in the config is IbkrQueryUnfit", async () => {
    await expect(source.providerAccount(ibkrSession(fake, source.authKind), {} as never, undefined as never)).rejects.toBeInstanceOf(IbkrQueryUnfit);
  });
});

describe("the declaration", () => {
  it("passes every registry tooth and is experimental, a pasted key on the query parameter t, read at most twice a day", () => {
    expect(() => new SourceRegistry().register(source as SourcePlugin)).not.toThrow();
    expect(source.experimental).toBe(true);
    expect(source.authKind).toMatchObject({ kind: "apiKey", queryParameter: "t" });
    expect(source.minReadInterval).toEqual({ floorMs: 43_200_000, passMultiple: 0 });
  });
});

describe("through the SourceRuntime", () => {
  let runtime: SourceRuntime;
  const scope = { vaultId: VAULT_ID } as never;

  const makeRuntime = (plugin: SourcePlugin): SourceRuntime => {
    const registry = new SourceRegistry();
    registry.register(plugin);
    const connections = {
      find: async () => ({
        id: IBKR_CONNECTION_ID,
        vaultId: VAULT_ID,
        sourceType: "ibkr",
        pathName: CONNECTION_NAME,
        accountLabel: CONNECTION_NAME,
        config: { queryId: IBKR_QUERY },
        state: "active",
        providerAccountId: IBKR_ACCOUNT,
        credentialOwnerId: null,
        connectedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      markNeedsReconnect: async () => undefined as never,
    };
    const credentials = { open: async () => sourceCredentialForTest({ connectionId: IBKR_CONNECTION_ID, secret: JSON.stringify({ accessToken: FAKE_IBKR_TOKEN }) }) };
    const renewal = { renew: async () => { throw new CredentialRenewalNotBuilt("apiKey"); } };
    return new SourceRuntime(
      registry,
      connections as never,
      credentials as never,
      new Exporter(),
      new InMemoryRequestBudget(clock.budget),
      new ExponentialBackoffRetryPolicy({ maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 1, random: () => 0 }),
      renewal as never,
      new InMemoryReadProgress(),
      undefined,
      undefined,
      createOutboundAddressGuard({ allow: ["127.0.0.0/8"] }),
    );
  };

  beforeEach(() => {
    runtime = makeRuntime(source as SourcePlugin);
  });

  // Coverage is what reconciliation deletes by: `full-connection` deletes what a read did not see.
  describe("once promoted — experimental: false [D17]", () => {
    const promoted = () => makeRuntime({ ...source, experimental: false } as SourcePlugin);

    it("⚠ an account older than IBKR's five years reads as incremental: a year IBKR dropped is never deleted", async () => {
      install();
      runtime = promoted();

      const outcome = await read();

      expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental" });
    }, 30_000);

    it("an account read back to its opening is full-connection: an object gone from IBKR leaves the Vault", async () => {
      install({ dateOpened: "20250601" });
      runtime = promoted();

      const outcome = await read();

      expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", coverage: "full-connection" });
    }, 30_000);
  });

  const read = () => readStoring(runtime, scope, { connectionId: IBKR_CONNECTION_ID });

  // The months' path and bytes are block C's: a read with months waits for its renderer, so this one has none.
  it("⚠ a whole read of an account without operations lands positions.md and account.md, the five requests paced by the declared budget", async () => {
    install();

    const outcome = await read();

    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed" });
    expect(outcome.files).toHaveLength(2);
    expect(windowsAsked()).toHaveLength(5);
    expect(clock.now()).toBeGreaterThan(IBKR_TODAY);
  }, 30_000);

  it("⚠ the Query of another account is a failed read with needsReconnect, and no file lands", async () => {
    install({ accountId: "U999" });

    const outcome = await read();

    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "needsReconnect" });
    expect(outcome.files).toEqual([]);
  }, 30_000);

  it("⚠ a token IBKR no longer accepts (1012) is credentialStale", async () => {
    install({ answer: (_window, isFirst) => (isFirst ? { xml: FAIL(1012) } : undefined) });

    const outcome = await read();

    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "credentialStale" });
  }, 30_000);

  const ROW = { id: IBKR_CONNECTION_ID, sourceType: "ibkr", config: { queryId: IBKR_QUERY }, providerAccountId: IBKR_ACCOUNT, credentialOwnerId: null };

  it("⚠ the operator's probe waits for its second request's budget, so revive confirms a live Flex token [acceptance item 3]", async () => {
    install();

    await expect(
      runtime.probeAccessToken(scope, ROW as never, FAKE_IBKR_TOKEN, undefined, undefined, { deadlineMs: TOKEN_PROBE_DEADLINE_MS, waitForBudget: true }),
    ).resolves.toBeUndefined();
    expect(windowsAsked()).toEqual(["p=1"]);
  }, 30_000);

  it("the renewal's probe keeps its bound — no waiting under the lock — and for IBKR it cannot tell, not refuse", async () => {
    install();

    await expect(runtime.probeAccessToken(scope, ROW as never, FAKE_IBKR_TOKEN)).rejects.not.toBeInstanceOf(CredentialProbeRefused);
  }, 30_000);
});
