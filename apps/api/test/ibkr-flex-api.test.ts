import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IbkrFlexApi, IbkrFlexError, IbkrStatementNotReady } from "../src/modules/ingestion/sources/ibkr/flex-api.js";
import { HttpResponseError } from "../src/modules/ingestion/transport.js";
import { defineIbkrSource } from "../src/modules/ingestion/sources/ibkr/ibkr.js";
import { type FakeIbkr, startFakeIbkr } from "./support/fake-ibkr.js";
import { IBKR_ACCOUNT, IBKR_QUERY, ibkrSession, virtualClock } from "./support/ibkr-harness.js";
import { ibkrStatementXml } from "./support/ibkr-statement-xml.js";

/** **The Flex client** against the fake: the call shape, `1019` polling, `1018`/429 waits, `1017`, the ten minutes, abort. */

let fake: FakeIbkr;
let clock: ReturnType<typeof virtualClock>;

const apiFor = (signal?: AbortSignal) => {
  const source = defineIbkrSource(fake.endpoints, clock.now, clock.pause);
  return new IbkrFlexApi(ibkrSession(fake, source.authKind, signal), fake.endpoints, clock.now, clock.pause);
};
const ok = () => ibkrStatementXml({ accountId: IBKR_ACCOUNT });
const operations = () => fake.requests.map((request) => request.operation);
const THROTTLE_WAIT_MS = 20_000;

beforeEach(async () => {
  clock = virtualClock();
  fake = await startFakeIbkr({ now: clock.now });
  fake.setStatement(IBKR_QUERY, "p=1", ok());
});

afterEach(async () => {
  await fake.close();
});

describe("the call", () => {
  it("asks SendRequest with the Query and the window, then GetStatement with the reference; the token is the signer's", async () => {
    const statement = await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(statement.accountId).toBe(IBKR_ACCOUNT);
    expect(fake.requests).toMatchObject([
      { operation: "SendRequest", query: IBKR_QUERY, window: "p=1", hasToken: true },
      { operation: "GetStatement", hasToken: true },
    ]);
    expect(JSON.stringify(fake.requests)).not.toContain("ibkr-test-token");
  });

  it("asks a dated window as fd and td", async () => {
    fake.setStatement(IBKR_QUERY, "fd=20250101&td=20251231", ok());

    await apiFor().statement(IBKR_QUERY, { from: "20250101", to: "20251231" });

    expect(fake.requests[0]?.window).toBe("fd=20250101&td=20251231");
  });

  it("⚠ introduces itself as Moat8", async () => {
    await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(fake.requests.map((request) => request.userAgent)).toEqual([expect.stringMatching(/^Moat8\//), expect.stringMatching(/^Moat8\//)]);
  });

  it("a Fail is an IbkrFlexError with its code, in any HTTP status", async () => {
    fake.setRaw(IBKR_QUERY, "SendRequest", { status: 500, body: '<FlexStatementResponse><Status>Fail</Status><ErrorCode>1012</ErrorCode></FlexStatementResponse>' });

    const error = await apiFor().statement(IBKR_QUERY, { period: 1 }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(IbkrFlexError);
    expect((error as IbkrFlexError).code).toBe(1012);
    expect(String(error)).not.toContain("Status");
  });

  it("a 5xx without a Fail stays the HTTP error", async () => {
    fake.setRaw(IBKR_QUERY, "SendRequest", { status: 503, body: "<html>down</html>" });

    await expect(apiFor().statement(IBKR_QUERY, { period: 1 })).rejects.toBeInstanceOf(HttpResponseError);
  });
});

describe("1019 — the statement is being generated", () => {
  it("polls GetStatement, 10 s then growing to 30 s, until it is ready", async () => {
    fake.setGenerating(IBKR_QUERY, 4);

    await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(operations()).toEqual(["SendRequest", "GetStatement", "GetStatement", "GetStatement", "GetStatement", "GetStatement"]);
    expect(clock.slept).toEqual([10_000, 20_000, 30_000, 30_000]);
  });

  it("⚠ ten minutes from the window's first request stop new polls: IbkrStatementNotReady, no request left running", async () => {
    fake.setGenerating(IBKR_QUERY, 1_000);

    const error = await apiFor().statement(IBKR_QUERY, { period: 1 }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(IbkrStatementNotReady);
    const requestsAfter = fake.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.requests).toHaveLength(requestsAfter);
    expect(clock.slept.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(10 * 60_000);
  });

  it("⚠ the ten minutes are the window's, not each restart's: 1017 does not reset the count", async () => {
    fake.setGenerating(IBKR_QUERY, 1_000);
    fake.setFailure(IBKR_QUERY, 1017, 1, "GetStatement");

    const error = await apiFor().statement(IBKR_QUERY, { period: 1 }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(IbkrStatementNotReady);
    expect(clock.slept.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(11 * 60_000);
  });
});

describe("1017 — the reference is not found", () => {
  it("asks SendRequest again for the same window, twice at most", async () => {
    fake.setFailure(IBKR_QUERY, 1017, 2, "GetStatement");

    await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(operations()).toEqual(["SendRequest", "GetStatement", "SendRequest", "GetStatement", "SendRequest", "GetStatement"]);
  });

  it("gives up with 1017 after the second restart", async () => {
    fake.setFailure(IBKR_QUERY, 1017, 10, "GetStatement");

    const error = await apiFor().statement(IBKR_QUERY, { period: 1 }).catch((cause: unknown) => cause);

    expect((error as IbkrFlexError).code).toBe(1017);
    expect(operations().filter((operation) => operation === "SendRequest")).toHaveLength(3);
  });
});

describe("1018 and HTTP 429 — the limit", () => {
  it("⚠ waits 20 s and repeats the same SendRequest", async () => {
    fake.setFailure(IBKR_QUERY, 1018, 2);

    await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(clock.slept).toEqual([THROTTLE_WAIT_MS, THROTTLE_WAIT_MS]);
    expect(operations()).toEqual(["SendRequest", "SendRequest", "SendRequest", "GetStatement"]);
  });

  it("⚠ repeats GetStatement with the same reference, not a new SendRequest", async () => {
    fake.setFailure(IBKR_QUERY, 1018, 1, "GetStatement");

    await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(operations()).toEqual(["SendRequest", "GetStatement", "GetStatement"]);
    expect(fake.requests[1]?.query).toBe(fake.requests[2]?.query);
  });

  it("⚠ HTTP 429 is waited out the same way", async () => {
    fake.setRaw(IBKR_QUERY, "SendRequest", { status: 429, body: "slow down" }, 1);

    await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(clock.slept).toEqual([THROTTLE_WAIT_MS]);
  });

  it("⚠ after three repeats the 1018 goes up as it is", async () => {
    fake.setFailure(IBKR_QUERY, 1018, 10);

    const error = await apiFor().statement(IBKR_QUERY, { period: 1 }).catch((cause: unknown) => cause);

    expect((error as IbkrFlexError).code).toBe(1018);
    expect(operations()).toEqual(["SendRequest", "SendRequest", "SendRequest", "SendRequest"]);
    expect(clock.slept).toEqual([THROTTLE_WAIT_MS, THROTTLE_WAIT_MS, THROTTLE_WAIT_MS]);
  });

  it("after three repeats the 429 goes up as the HTTP error", async () => {
    fake.setRaw(IBKR_QUERY, "SendRequest", { status: 429, body: "slow down" }, 10);

    const error = await apiFor().statement(IBKR_QUERY, { period: 1 }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(HttpResponseError);
  });

  it("⚠ the fake's own limit (1 a second per token): the GetStatement right after SendRequest is waited out, with its reference", async () => {
    await fake.close();
    fake = await startFakeIbkr({ now: clock.now, rateLimit: true });
    fake.setStatement(IBKR_QUERY, "p=1", ok());

    await apiFor().statement(IBKR_QUERY, { period: 1 });

    expect(operations()).toEqual(["SendRequest", "GetStatement", "GetStatement"]);
    expect(clock.slept).toEqual([THROTTLE_WAIT_MS]);
  });
});

describe("abort", () => {
  it("⚠ a cancelled read leaves the 1018 wait and sends nothing more", async () => {
    fake.setFailure(IBKR_QUERY, 1018, 10);
    const controller = new AbortController();
    const abortingPause = async (_ms: number, signal: AbortSignal): Promise<void> => {
      controller.abort();
      signal.throwIfAborted();
    };
    const source = defineIbkrSource(fake.endpoints, clock.now, abortingPause);
    const api = new IbkrFlexApi(ibkrSession(fake, source.authKind, controller.signal), fake.endpoints, clock.now, abortingPause);

    await expect(api.statement(IBKR_QUERY, { period: 1 })).rejects.toThrow();

    expect(operations()).toEqual(["SendRequest"]);
  });
});
