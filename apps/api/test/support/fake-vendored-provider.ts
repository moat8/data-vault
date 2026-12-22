import { type Server, createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A provider a vendored Source reads from — a real HTTP server on an ephemeral port**.
 *
 * Deliberately *not* a `fetch` stub. The property under test is that a request a Source made left
 * Python, crossed the channel, was performed by the Source Runtime's own transport and arrived
 * somewhere — and the only witness that can say "arrived" is a socket somebody else is listening
 * on. A stubbed `fetch` would be a witness inside the same process as the thing it is witnessing.
 *
 * ⚠ **What it records is the assertion, and what it does not record is the stronger one.** A
 * request that left the worker directly would never reach a server whose port only our side knows,
 * so an empty record is what a bypass looks like. See `vendored-request-path.test.ts`.
 *
 * ⚠ **This is not `linear`'s fixture set.** Provider-shaped fixtures. a second page, an object
 * missing its optional fields, an error body. What lives here is the server, and a test brings its
 * own answers.
 */

export interface RecordedRequest {
  readonly method: string;
  /** Path and query, as the server received them. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  /**
   * Name, value, name, value — as the socket carried them. `headers` above folds a repeated
   * `authorization` into one; this is the witness that a key went out once, not twice.
   */
  readonly rawHeaders: readonly string[];
  readonly body: string;
}

export interface ProviderAnswer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /**
   * Written one at a time with a flush between, so a client that streams sees more than one chunk.
   * Mutually exclusive with `body`.
   */
  readonly chunks?: readonly string[];
}

export type ProviderHandler = (request: RecordedRequest) => ProviderAnswer;

export interface FakeProvider {
  /** `http://127.0.0.1:<port>` — what the runtime's transport is pointed at. */
  readonly origin: string;
  /** `127.0.0.1:<port>` — what the transport's allowed-host list has to contain. */
  readonly host: string;
  /** Every request this server received, in order. Empty is a real assertion. */
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

export async function startFakeProvider(handler: ProviderHandler): Promise<FakeProvider> {
  const requests: RecordedRequest[] = [];

  const server: Server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value === "string") headers[name.toLowerCase()] = value;
        else if (Array.isArray(value)) headers[name.toLowerCase()] = value.join(", ");
      }
      const recorded: RecordedRequest = {
        method: incoming.method ?? "",
        path: incoming.url ?? "",
        headers,
        rawHeaders: incoming.rawHeaders,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);

      const answer = handler(recorded);
      outgoing.writeHead(answer.status ?? 200, {
        "content-type": "application/json",
        ...answer.headers,
      });
      if (answer.chunks !== undefined) {
        for (const chunk of answer.chunks) outgoing.write(chunk);
        outgoing.end();
        return;
      }
      outgoing.end(answer.body ?? "");
    });
  });

  const { port } = await listenOnEphemeralPort(server, "the vendored Source's fake provider");
  return {
    origin: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * **One provider, many Sources: a route → answer map** [airweave-all-sources spec, Testing Decisions].
 *
 * The key is `METHOD /path` (no query). A GraphQL provider has one route and picks its answer from
 * the body, so a value may be a handler. A request no route knows is answered `404` and still
 * recorded — a Source asking for something its fixture never offered shows up as a failed read.
 */
export type RouteMap = Readonly<Record<string, ProviderAnswer | ProviderHandler>>;

export function routed(routes: RouteMap): ProviderHandler {
  return (request) => {
    const route = routes[`${request.method} ${request.path.split("?")[0]}`];
    if (route === undefined) return { status: 404, body: JSON.stringify({ error: `no route for ${request.method} ${request.path}` }) };
    return typeof route === "function" ? route(request) : route;
  };
}
