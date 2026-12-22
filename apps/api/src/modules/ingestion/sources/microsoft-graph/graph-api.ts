import { SourceReadAborted } from "../../source-outcome.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError, type HttpResponse } from "../../transport.js";
import { GRAPH_API_HOST, GRAPH_BASE_URL } from "./graph-auth.js";
import { GraphReadRefused, GraphResponseUnreadable, graphRetryAfterMs, pathnameOf } from "./graph-errors.js";

/**
 * **Every call the two Outlook Sources make to Graph**, over `session.http()`
 * and nothing else. A body is never logged, quoted or put in an error (trap 9).
 */

interface GraphGetOptions {
  /** Ask for the body as text (`outlook.body-content-type="text"` in `Prefer`). */
  readonly textBody?: boolean;
  /** A census call (`true`) waits out a `429`/`503`; a fetch or a picker call throws it at once. */
  readonly waitOutThrottle?: boolean;
}

/** A wait is the header's, never shorter; a header with none is 30 s; more than 10 min is not waited at all. */
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 600_000;
const MAX_WAITS = 5;

export class GraphApi {
  readonly #session: SourceSession;

  constructor(session: SourceSession) {
    this.#session = session;
  }

  async get<T>(pathAndQuery: string, options?: GraphGetOptions): Promise<T> {
    const url = `${GRAPH_BASE_URL}${pathAndQuery}`;
    return this.#object<T>(url, await this.#send(url, options ?? {}));
  }

  /** `undefined` for a `404`. */
  async getOrGone<T>(pathAndQuery: string, options?: GraphGetOptions): Promise<T | undefined> {
    try {
      return await this.get<T>(pathAndQuery, options);
    } catch (error) {
      if (error instanceof HttpResponseError && error.response.status === 404) return undefined;
      throw error;
    }
  }

  /** `waitOutThrottle` has no default: every call says whether it is a census (`true`) or a fetch (`false`). */
  async *pages<T>(pathAndQuery: string, options: { readonly waitOutThrottle: boolean }): AsyncIterable<readonly T[]> {
    const seen = new Set<string>();
    let url: string | undefined = `${GRAPH_BASE_URL}${pathAndQuery}`;
    while (url !== undefined) {
      const at: string = url;
      const page: { value?: unknown; "@odata.nextLink"?: unknown } = this.#object(at, await this.#send(at, options));
      if (!Array.isArray(page.value)) throw new GraphResponseUnreadable(pathOf(at));
      yield page.value as readonly T[];
      const next: unknown = page["@odata.nextLink"];
      if (next === undefined || next === null) return;
      if (typeof next !== "string" || !isGraphUrl(next)) throw new GraphResponseUnreadable(pathOf(at));
      if (seen.has(next)) throw new GraphReadRefused("a listing repeats its page");
      seen.add(next);
      url = next;
    }
  }

  #send(url: string, { textBody = false, waitOutThrottle = false }: GraphGetOptions): Promise<HttpResponse> {
    const prefer = textBody ? 'IdType="ImmutableId", outlook.body-content-type="text"' : 'IdType="ImmutableId"';
    const send = (): Promise<HttpResponse> => this.#session.http().send({ method: "GET", url, headers: { accept: "application/json", prefer } });
    return waitOutThrottle ? graphWaiting(this.#session, send) : send();
  }

  #object<T>(url: string, response: HttpResponse): T {
    let body: unknown;
    try {
      body = response.json();
    } catch {
      throw new GraphResponseUnreadable(pathOf(url));
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new GraphResponseUnreadable(pathOf(url));
    return body as T;
  }
}

function isGraphUrl(link: string): boolean {
  try {
    const url = new URL(link);
    return url.protocol === "https:" && url.host === GRAPH_API_HOST;
  } catch {
    return false;
  }
}

/** The path of a request, query left out — the only part of a URL that may be named in an error. */
const pathOf = (url: string): string => pathnameOf(url) || "a Graph request";

/**
 * A picker's page token is an `@odata.nextLink` as Graph gave it, accepted only on the Graph host for the listing at
 * `root` itself or, with `allowChildren`, below it — never beside it (`/me/mailFoldersX`). Judged after parsing, so a
 * dot segment (`mailFolders/../messages`) is judged where the request would really go. Answers the path for `get`.
 */
export function pageTokenPath(token: string, root: string, options: { readonly allowChildren: boolean; readonly refusal: string }): string {
  const { origin, pathname } = new URL(`${GRAPH_BASE_URL}${root}`);
  const url = URL.canParse(token) ? new URL(token) : undefined;
  if (url === undefined || url.origin !== origin || (url.pathname !== pathname && !(options.allowChildren && url.pathname.startsWith(`${pathname}/`)))) {
    throw new GraphReadRefused(options.refusal);
  }
  return `${root}${url.pathname.slice(pathname.length)}${url.search}`;
}

/** Waits out a `429`/`503` with `Retry-After` inside a census call; any other call throws at once. */
async function graphWaiting<T>(session: SourceSession, call: () => Promise<T>): Promise<T> {
  for (let waits = 0; ; waits++) {
    try {
      return await call();
    } catch (error) {
      const waitMs = waitFor(error);
      if (waitMs === undefined || waitMs > MAX_WAIT_MS || waits >= MAX_WAITS) throw error;
      await pause(waitMs, session.signal);
    }
  }
}

/** How long a failure asks to be waited out; `undefined` where it is not a throttle (or a `503` that names its wait). */
function waitFor(error: unknown): number | undefined {
  if (!(error instanceof HttpResponseError)) return undefined;
  const { status, headers } = error.response;
  if (status === 429) return graphRetryAfterMs(headers) ?? DEFAULT_WAIT_MS;
  return status === 503 ? graphRetryAfterMs(headers) : undefined;
}

const cancelled = (): SourceReadAborted => new SourceReadAborted({ kind: "fatal", reason: "the read was cancelled while reading Microsoft Graph" });

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  // An aborted signal fires `abort` only once: a wait begun after it would run its full term.
  if (signal.aborted) throw cancelled();
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
  if (signal.aborted) throw cancelled();
}
