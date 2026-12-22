import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import type { IbkrFlexEndpoints } from "../../src/modules/ingestion/sources/ibkr/flex-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

export const FAKE_IBKR_TOKEN = "ibkr-test-token";

export interface FakeIbkrRequest {
  readonly at: number;
  readonly operation: "SendRequest" | "GetStatement" | "unknown";
  readonly query: string | undefined;
  readonly hasToken: boolean;
  readonly window: string;
  readonly userAgent: string | undefined;
}

export interface FakeIbkr {
  readonly endpoints: IbkrFlexEndpoints;
  readonly requests: FakeIbkrRequest[];
  setStatement(queryId: string, window: string, xml: string): void;
  /** Every window of the Query from one builder (`"p=365"` or `"fd=…&td=…"`); `undefined` is "not available" (`1003`). */
  setStatements(queryId: string, build: (window: string) => string | undefined): void;
  /** `Fail <code>` for the next `times` calls of `operation` on the Query (HTTP 200). */
  setFailure(queryId: string, code: number, times?: number, operation?: "SendRequest" | "GetStatement"): void;
  /** `1019` ("generating") for the first `times` `GetStatement` calls of each statement of the Query. */
  setGenerating(queryId: string, times: number): void;
  /** An arbitrary answer (status, body) for the next `times` calls of `operation` on the Query. */
  setRaw(queryId: string, operation: "SendRequest" | "GetStatement", answer: { readonly status: number; readonly body: string }, times?: number): void;
  /** Another token the fake takes for the same accounts (a rotated one). */
  acceptToken(token: string): void;
  reset(): void;
  close(): Promise<void>;
}

const fail = (code: number) => `<?xml version="1.0"?><FlexStatementResponse><Status>Fail</Status><ErrorCode>${code}</ErrorCode></FlexStatementResponse>`;
const reference = (value: string) => `<?xml version="1.0"?><FlexStatementResponse><Status>Success</Status><ReferenceCode>${value}</ReferenceCode></FlexStatementResponse>`;

/** IBKR's limit per token: one request a second and ten a minute, `SendRequest` and `GetStatement` together. */
const LIMIT_PER_SECOND_MS = 1_000;
const LIMIT_PER_MINUTE = 10;

/**
 * A local Flex adapter. Its journal deliberately records only whether a token was present.
 * `rateLimit` makes it answer `1018` over the limit, by `now` (a virtual clock in tests, so a wait costs nothing).
 */
export async function startFakeIbkr(options: { readonly token?: string; readonly now?: () => number; readonly rateLimit?: boolean } = {}): Promise<FakeIbkr> {
  const tokens = new Set([options.token ?? FAKE_IBKR_TOKEN]);
  const now = options.now ?? Date.now;
  const statements = new Map<string, string>();
  const builders = new Map<string, (window: string) => string | undefined>();
  const failures = new Map<string, { code: number; remaining: number }>();
  const raws = new Map<string, { status: number; body: string; remaining: number }>();
  const generating = new Map<string, number>();
  const polls = new Map<string, number>();
  const references = new Map<string, { queryId: string; xml: string }>();
  const accepted: number[] = [];
  const requests: FakeIbkrRequest[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    const operation = url.pathname.endsWith("/SendRequest") ? "SendRequest" : url.pathname.endsWith("/GetStatement") ? "GetStatement" : "unknown";
    const query = url.searchParams.get("q") ?? undefined;
    const supplied = url.searchParams.get("t");
    const window = url.searchParams.has("p") ? `p=${url.searchParams.get("p")}` : `fd=${url.searchParams.get("fd")}&td=${url.searchParams.get("td")}`;
    requests.push({ at: now(), operation, query, hasToken: supplied !== null, window, userAgent: request.headers["user-agent"] });
    response.setHeader("content-type", "application/xml");
    if (request.method !== "GET" || supplied === null || !tokens.has(supplied) || !query) { response.statusCode = 200; response.end(fail(1015)); return; }
    if (options.rateLimit) {
      const at = now();
      const lastMinute = accepted.filter((time) => at - time < 60_000);
      if ((lastMinute.at(-1) ?? -Infinity) > at - LIMIT_PER_SECOND_MS || lastMinute.length >= LIMIT_PER_MINUTE) { response.end(fail(1018)); return; }
      accepted.push(at);
    }
    const queryOf = operation === "GetStatement" ? references.get(query ?? "")?.queryId ?? query : query;
    const raw = raws.get(`${operation}:${queryOf}`);
    if (raw && raw.remaining > 0) { raw.remaining -= 1; response.statusCode = raw.status; response.end(raw.body); return; }
    const forced = failures.get(`${operation}:${queryOf}`);
    if (forced && forced.remaining > 0) { forced.remaining -= 1; response.end(fail(forced.code)); return; }
    if (operation === "SendRequest") {
      const key = `${query}:${window}`;
      const ref = `r${references.size + 1}`;
      references.set(ref, { queryId: query, xml: statements.get(key) ?? builders.get(query)?.(window) ?? fail(1003) });
      response.end(reference(ref));
      return;
    }
    if (operation === "GetStatement") {
      const held = references.get(query);
      if (!held) { response.end(fail(1017)); return; }
      const seen = polls.get(query) ?? 0;
      polls.set(query, seen + 1);
      response.end(seen < (generating.get(held.queryId) ?? 0) ? fail(1019) : held.xml);
      return;
    }
    response.statusCode = 404;
    response.end("<html>not found</html>");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  const listener = await listenOnEphemeralPort(server, "fake IBKR");
  return {
    endpoints: { origin: listener.url },
    requests,
    setStatement(queryId, window, xml) { statements.set(`${queryId}:${window}`, xml); },
    setStatements(queryId, build) { builders.set(queryId, build); },
    setFailure(queryId, code, times = 1, operation = "SendRequest") { failures.set(`${operation}:${queryId}`, { code, remaining: times }); },
    acceptToken(token) { tokens.add(token); },
    setGenerating(queryId, times) { generating.set(queryId, times); },
    setRaw(queryId, operation, answer, times = 1) { raws.set(`${operation}:${queryId}`, { ...answer, remaining: times }); },
    reset() { requests.length = 0; statements.clear(); builders.clear(); failures.clear(); raws.clear(); generating.clear(); polls.clear(); references.clear(); accepted.length = 0; },
    async close() { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}
