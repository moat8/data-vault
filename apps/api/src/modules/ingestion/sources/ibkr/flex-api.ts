/**
 * **The Flex Web Service**  — block B builds the client here,
 * over `session.http()`. The scaffold holds the address only: the plugin and the fake are built from it.
 */
export interface IbkrFlexEndpoints {
  /** `https://ndcdyn.interactivebrokers.com`, or the fake's `http://127.0.0.1:<port>` in tests. */
  readonly origin: string;
}

export const IBKR_FLEX_ENDPOINTS: IbkrFlexEndpoints = { origin: "https://ndcdyn.interactivebrokers.com" };

/** `SendRequest` and `GetStatement` live under it [api §5.2]. */
export const IBKR_FLEX_SERVICE_PATH = "/AccountManagement/FlexWebService";

export function ibkrHostOf(endpoints: IbkrFlexEndpoints): string {
  return new URL(endpoints.origin).host;
}
import { setTimeout as sleep } from "node:timers/promises";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError, ResponseTooLarge } from "../../transport.js";
import { parseIbkrReference, parseIbkrStatement, IbkrStatementFailure, type IbkrStatement } from "./statement.js";

export class IbkrFlexError extends Error {
  constructor(readonly code: number, readonly operation: "SendRequest" | "GetStatement") {
    super(`IBKR ${operation} failed with ${code}`);
    this.name = "IbkrFlexError";
  }
}

export class IbkrStatementNotReady extends Error {
  constructor() {
    super("IBKR statement did not become ready in time");
    this.name = "IbkrStatementNotReady";
  }
}

export class IbkrStatementTooLarge extends Error {
  constructor() {
    super("IBKR statement exceeded the response ceiling");
    this.name = "IbkrStatementTooLarge";
  }
}

/** A wait that `signal` cuts short; tests pass a virtual one so the 10–30 s waits cost nothing. */
export type IbkrPause = (ms: number, signal: AbortSignal) => Promise<void>;

const realPause: IbkrPause = (ms, signal) => sleep(ms, undefined, { signal });

const THROTTLE_RETRIES = 3;
const THROTTLE_WAIT_MS = 20_000;
/** The limit on starting new polls of one window, from its first request. */
const WINDOW_POLL_LIMIT_MS = 10 * 60_000;
const USER_AGENT = "Moat8/0.1";

export interface IbkrWindow {
  readonly period?: number;
  readonly from?: string;
  readonly to?: string;
}

/** Flex client: the signer supplies `t`; this code never sees or serializes a token. */
export class IbkrFlexApi {
  readonly #session: SourceSession;
  readonly #endpoints: IbkrFlexEndpoints;
  readonly #now: () => number;
  readonly #pause: IbkrPause;

  constructor(
    session: SourceSession,
    endpoints: IbkrFlexEndpoints,
    now: () => number = Date.now,
    pause: IbkrPause = realPause,
  ) {
    this.#session = session;
    this.#endpoints = endpoints;
    this.#now = now;
    this.#pause = pause;
  }

  async statement(queryId: string, window: IbkrWindow): Promise<IbkrStatement> {
    let restarts = 0;
    const started = this.#now();
    while (true) {
      const reference = await this.#sendRequest(queryId, window);
      try {
        return await this.#getStatement(reference, started);
      } catch (error) {
        if (error instanceof IbkrFlexError && error.code === 1017 && restarts++ < 2) continue;
        throw error;
      }
    }
  }

  async #sendRequest(queryId: string, window: IbkrWindow): Promise<string> {
    const url = new URL(`${IBKR_FLEX_SERVICE_PATH}/SendRequest`, this.#endpoints.origin);
    url.searchParams.set("q", queryId);
    url.searchParams.set("v", "3");
    if (window.period !== undefined) url.searchParams.set("p", String(window.period));
    if (window.from !== undefined && window.to !== undefined) {
      url.searchParams.set("fd", window.from);
      url.searchParams.set("td", window.to);
    }
    return this.#request("SendRequest", url, parseIbkrReference);
  }

  async #getStatement(reference: string, started: number): Promise<IbkrStatement> {
    let delay = 10_000;
    while (true) {
      const url = new URL(`${IBKR_FLEX_SERVICE_PATH}/GetStatement`, this.#endpoints.origin);
      url.searchParams.set("q", reference);
      url.searchParams.set("v", "3");
      try {
        return await this.#request("GetStatement", url, parseIbkrStatement);
      } catch (error) {
        if (!(error instanceof IbkrFlexError) || error.code !== 1019) throw error;
        if (this.#now() - started >= WINDOW_POLL_LIMIT_MS) throw new IbkrStatementNotReady();
        await this.#pause(delay, this.#session.signal);
        delay = Math.min(delay + 10_000, 30_000);
      }
    }
  }

  /** One call; a `1018` or HTTP 429 is waited out and the same call repeated, up to three times. */
  async #request<T>(operation: "SendRequest" | "GetStatement", url: URL, parse: (xml: string) => T): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#exchange(operation, url, parse);
      } catch (error) {
        if (error instanceof ResponseTooLarge) throw new IbkrStatementTooLarge();
        const throttled = (error instanceof IbkrFlexError && error.code === 1018) || (error instanceof HttpResponseError && error.response.status === 429);
        if (!throttled || attempt >= THROTTLE_RETRIES) throw error;
        await this.#pause(THROTTLE_WAIT_MS, this.#session.signal);
      }
    }
  }

  /** `Fail` is an error of the whole call in any HTTP status: its code wins over the status. */
  async #exchange<T>(operation: "SendRequest" | "GetStatement", url: URL, parse: (xml: string) => T): Promise<T> {
    try {
      const response = await this.#session.http().send({ method: "GET", url: url.toString(), headers: { "user-agent": USER_AGENT } });
      return this.#read(operation, response.text(), parse);
    } catch (error) {
      if (!(error instanceof HttpResponseError)) throw error;
      try {
        this.#read(operation, error.response.text(), parse);
      } catch (nested) {
        if (nested instanceof IbkrFlexError) throw nested;
      }
      throw error;
    }
  }

  #read<T>(operation: "SendRequest" | "GetStatement", xml: string, parse: (xml: string) => T): T {
    try {
      return parse(xml);
    } catch (error) {
      if (error instanceof IbkrStatementFailure) throw new IbkrFlexError(Number(error.code) || 1020, operation);
      throw error;
    }
  }
}
