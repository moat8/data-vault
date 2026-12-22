import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { GRAPH_BASE_URL } from "../../src/modules/ingestion/sources/microsoft-graph/graph-auth.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **Microsoft Graph, in memory: the core the mail and calendar halves mount on**.
 *
 * One loopback server. It knows `GET /v1.0/me`, a journal, `$top`/`$skip` paging with an absolute
 * `@odata.nextLink`, and scripted refusals; every other route comes from handlers registered with
 * `use` (`fake-graph-mail.ts`, `fake-graph-calendar.ts`). The token endpoint is not here (`fake-doorkeeper.ts`).
 *
 * ## Provenance and limits
 *
 * - `@odata.nextLink` is absolute on the real Graph host (`https://graph.microsoft.com/v1.0/...`), as the real
 *   one is and as `GraphApi` insists; a test reaches the fake with `toLoopback(FetchHttpTransport, GRAPH_API_HOST, fake)`
 *   (`host`). A test that `fetch`es the fake directly maps a link back with `origin`. Its `$skip` is a plain item offset here; the real one counts every object
 *   the mailbox viewed and may exceed the page size — `beforePage` is how a test shifts pages.
 * - Failures are queued by the test and served verbatim, once per `times`. The throttled response
 *   shape was not confirmed against a live tenant, so the fake sends only what a test queues; it never throttles itself.
 * - The `Prefer: IdType="ImmutableId"` header is only recorded in the journal; honouring it is up to the
 *   handler that serves ids.
 * - Nothing here checks tokens or scopes.
 */

const GRAPH_ORIGIN = new URL(GRAPH_BASE_URL).origin;

export interface FakeGraphRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  /** Header names are lower-cased. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface FakeGraphAnswer {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Return `undefined` to pass the request on to the next handler. */
export type FakeGraphHandler = (request: FakeGraphRequest) => FakeGraphAnswer | undefined;

interface PathMatch {
  readonly path: RegExp;
  readonly page?: number;
}

interface QueuedFailure {
  readonly match: PathMatch;
  readonly answer: FakeGraphAnswer;
  remaining: number;
}

interface PendingHook {
  readonly match: Required<PathMatch>;
  readonly hook: () => void;
}

export class FakeGraph {
  me = { id: "fake-graph-user-1", displayName: "Fake Graph User", userPrincipalName: "user@fake-graph.test", mail: "user@fake-graph.test" as string | null };

  private readonly handlers: FakeGraphHandler[] = [];
  private readonly failures: QueuedFailure[] = [];
  private readonly hooks: PendingHook[] = [];
  private readonly requests: FakeGraphRequest[] = [];

  private constructor(
    private readonly server: ReturnType<typeof createServer>,
    private originUrl = "",
  ) {}

  static async start(): Promise<FakeGraph> {
    const server = createServer();
    const graph = new FakeGraph(server);
    server.on("request", (req, res) => graph.serve(req, res));
    graph.originUrl = (await listenOnEphemeralPort(server, "the fake Microsoft Graph")).url;
    return graph;
  }

  get origin(): string {
    return this.originUrl;
  }

  /** `127.0.0.1:<port>` — what `toLoopback` takes as its target. */
  get host(): string {
    return new URL(this.originUrl).host;
  }

  get journal(): readonly FakeGraphRequest[] {
    return this.requests;
  }

  count(path: RegExp): number {
    return this.requests.filter((request) => path.test(request.path)).length;
  }

  /** Handlers run in registration order; the first to return an answer wins. */
  use(handler: FakeGraphHandler): void {
    this.handlers.push(handler);
  }

  /**
   * One page of `items`: `$top` (else `defaultSize`) and `$skip`; `@odata.nextLink` is absolute on the Graph host and keeps the
   * request's other query options. Page `N` is `floor($skip / size) + 1`; `failNext` and `beforePage` with a
   * `page` fire here, before the slice is taken.
   */
  page<T>(request: FakeGraphRequest, items: readonly T[], defaultSize: number): FakeGraphAnswer {
    const size = Number(request.query.get("$top") ?? defaultSize);
    const skip = Number(request.query.get("$skip") ?? 0);
    const pageNumber = Math.floor(skip / size) + 1;

    for (const pending of this.hooks.filter((h) => h.match.page === pageNumber && h.match.path.test(request.path))) {
      this.hooks.splice(this.hooks.indexOf(pending), 1);
      pending.hook();
    }
    const refusal = this.takeFailure(request.path, pageNumber);
    if (refusal !== undefined) return refusal;

    const body: Record<string, unknown> = { value: items.slice(skip, skip + size) };
    if (skip + size < items.length) {
      const next = new URLSearchParams(request.query);
      next.set("$skip", String(skip + size));
      body["@odata.nextLink"] = `${GRAPH_ORIGIN}${request.path}?${next.toString().replaceAll("%24", "$")}`;
    }
    return { status: 200, body };
  }

  /** Answer the next `times` (default 1) matching requests with `answer`; with `page`, only that page of a paged route. */
  failNext(match: PathMatch, answer: FakeGraphAnswer, times = 1): void {
    this.failures.push({ match, answer, remaining: times });
  }

  /** Run `hook` once, when page `page` of a paged route matching `path` is requested, before it is cut. */
  beforePage(match: { path: RegExp; page: number }, hook: () => void): void {
    this.hooks.push({ match, hook });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.server.close((error) => (error ? reject(error) : resolve())));
  }

  private takeFailure(path: string, page: number | undefined): FakeGraphAnswer | undefined {
    const failure = this.failures.find((f) => f.match.page === page && f.match.path.test(path));
    if (failure === undefined) return undefined;
    failure.remaining -= 1;
    if (failure.remaining === 0) this.failures.splice(this.failures.indexOf(failure), 1);
    return failure.answer;
  }

  private answer(request: FakeGraphRequest): FakeGraphAnswer {
    const refusal = this.takeFailure(request.path, undefined);
    if (refusal !== undefined) return refusal;
    if (request.method === "GET" && request.path === "/v1.0/me") return { status: 200, body: this.me };
    for (const handler of this.handlers) {
      const answer = handler(request);
      if (answer !== undefined) return answer;
    }
    return { status: 404, body: { error: { code: "ErrorItemNotFound", message: "The specified object was not found in the store." } } };
  }

  private serve(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", this.originUrl);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
    const request: FakeGraphRequest = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers };
    this.requests.push(request);

    const answer = this.answer(request);
    res.writeHead(answer.status, { ...(answer.body === undefined ? {} : { "content-type": "application/json" }), ...answer.headers });
    res.end(answer.body === undefined ? undefined : JSON.stringify(answer.body));
  }
}

export const startFakeGraph = (): Promise<FakeGraph> => FakeGraph.start();
