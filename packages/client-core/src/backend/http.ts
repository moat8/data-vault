import { BackendError } from "../errors.js";
import { type Clock, type EventSink, silentSink, systemClock } from "../runtime.js";
import type { ClientInfo } from "../types.js";

/**
 * The transport both adapters sit on: one `fetch` with headers, retries, backoff and a `Retry-After`
 * that is honoured.
 *
 * It knows nothing about Moat8. It does not know which statuses mean what — an adapter says which
 * ones it wants handed back instead of thrown (`passthroughStatuses`), and that is the seam that
 * matters: on the new server a `503` from a download is a **normal outcome**, not a transient fault,
 * and retrying it six times with backoff would turn every Delivery Buffer miss into minutes of
 * silent stalling.
 */

export const DEFAULT_BASE_URL = "http://localhost:8080";

/** Transient statuses: back off and try again rather than surfacing a failure. */
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_REQUEST_RETRIES = 6;
const MAX_BACKOFF_MS = 30_000;
const MAX_RETRY_AFTER_MS = 120_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  baseUrl?: string;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: FetchLike;
  clock?: Clock;
  /** Injectable jitter, so retry tests are deterministic. */
  random?: () => number;
  maxRetries?: number;
}

export interface RequestOptions {
  method?: "GET" | "POST";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  token?: string | undefined;
  client?: ClientInfo | undefined;
  /**
   * Statuses to hand back to the caller instead of throwing.
   *
   * Checked **before** the retry decision, deliberately: a status listed here is an answer this
   * adapter understands, and re-asking for it would be asking a question that has been answered.
   */
  passthroughStatuses?: number[];
  /**
   * Retry budget for **this** request, overriding the client's.
   *
   * It exists for calls whose value is gone by the time a backoff would finish: a best-effort
   * self-revocation on the way out of a Vault must not hold a person for the minutes six
   * exponential retries take against a server that is down.
   */
  maxRetries?: number;
  /** This Vault's sink, so a retry is attributed to the Vault that provoked it. */
  onEvent?: EventSink | undefined;
  /**
   * The caller's stop. Once it aborts, the request rejects with the signal's reason — whether it
   * was in flight (the stop reaches `fetch`, so a streamed body stops too) or sleeping before a
   * retry, `Retry-After` included. It is never retried and never wrapped in a `BackendError`: a stop
   * is not a network fault, and a caller counting failures must not count it.
   */
  signal?: AbortSignal | undefined;
}

export interface RawResponse {
  status: number;
  response: Response;
}

export interface HttpClient {
  readonly baseUrl: string;
  request(options: RequestOptions): Promise<RawResponse>;
  requestJson(options: RequestOptions): Promise<{ status: number; body: unknown }>;
}

export function createHttpClient(options: HttpClientOptions = {}): HttpClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const clock = options.clock ?? systemClock;
  const random = options.random ?? Math.random;
  const maxRetries = options.maxRetries ?? MAX_REQUEST_RETRIES;

  async function request(options: RequestOptions): Promise<RawResponse> {
    const link = linkTo(options.signal);
    try {
      const answer = await send(options, link?.signal);
      return link ? { status: answer.status, response: link.releaseOnceRead(answer.response) } : answer;
    } catch (error) {
      link?.release();
      throw error;
    }
  }

  /** The attempts themselves. `fetchSignal` is this request's own stop; see {@link linkTo}. */
  async function send(
    {
      method = "GET",
      path,
      query,
      body,
      token,
      client,
      passthroughStatuses = [],
      maxRetries: requestRetries,
      onEvent,
      signal,
    }: RequestOptions,
    fetchSignal: AbortSignal | undefined,
  ): Promise<RawResponse> {
    const emit = onEvent ?? silentSink;
    const retries = requestRetries ?? maxRetries;
    const url = buildUrl(baseUrl, path, query);
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers["authorization"] = `Bearer ${token}`;
    if (client) {
      headers["x-moat8-client-version"] = client.version;
      headers["x-moat8-client-data-deletion"] = "1";
      headers["x-moat8-client-kind"] = client.kind;
      headers["x-moat8-client-id"] = client.id;
      headers["x-moat8-client-name"] = client.name;
      headers["x-moat8-client-platform"] = client.platform;
    }
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (fetchSignal) init.signal = fetchSignal;

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      // Before every attempt, which is also straight after every backoff: `sleep` resolves early on
      // an abort rather than throwing, so this is where a stop during a wait becomes a rejection.
      signal?.throwIfAborted();
      let response: Response;
      try {
        response = await doFetch(url, init);
      } catch (error) {
        // A stop is not a network failure: not retried, not wrapped, not counted.
        signal?.throwIfAborted();
        // A network-level failure is exactly as transient as a 503.
        lastError = error;
        if (attempt === retries) {
          throw new BackendError(`${method} ${path} failed: ${describe(error)}`, {
            retryable: true,
            cause: error,
          });
        }
        const waitMs = backoffMs(attempt, null, random);
        emit({
          type: "http:retry",
          method,
          path,
          attempt: attempt + 1,
          status: null,
          waitMs,
          message: describe(error),
        });
        await clock.sleep(waitMs, signal);
        continue;
      }

      if (response.ok || passthroughStatuses.includes(response.status)) {
        return { status: response.status, response };
      }

      const retryable = RETRYABLE_STATUSES.has(response.status);
      if (!retryable || attempt === retries) {
        const failure = await readErrorBody(response);
        // Reading the body swallows its own failures, an abort among them — and a stop that landed
        // while it was read must still arrive as a stop, not as the server's error.
        signal?.throwIfAborted();
        throw new BackendError(`${method} ${path} failed with ${response.status}${failure.detail}`, {
          status: response.status,
          retryable,
          code: failure.code,
          details: failure.details,
        });
      }

      // Drain so the connection can be reused, then honour Retry-After if present.
      await response.arrayBuffer().catch(() => undefined);
      signal?.throwIfAborted();
      const waitMs = backoffMs(attempt, response.headers.get("retry-after"), random);
      emit({
        type: "http:retry",
        method,
        path,
        attempt: attempt + 1,
        status: response.status,
        waitMs,
        message: `HTTP ${response.status}`,
      });
      await clock.sleep(waitMs, signal);
    }

    /* c8 ignore next */
    throw new BackendError(`${method} ${path} failed: ${describe(lastError)}`, { retryable: true });
  }

  async function requestJson(options: RequestOptions): Promise<{ status: number; body: unknown }> {
    const { status, response } = await request(options);
    if (status === 204) return { status, body: {} };
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      // The body is read under the same signal as the request, so a stop mid-body lands here.
      options.signal?.throwIfAborted();
      throw error;
    }
    if (!text) return { status, body: {} };
    try {
      return { status, body: JSON.parse(text) as unknown };
    } catch (error) {
      throw new BackendError(`${options.method ?? "GET"} ${options.path} returned malformed JSON`, {
        status,
        retryable: false,
        cause: error,
      });
    }
  }

  return { baseUrl, request, requestJson };
}

/**
 * One request's own stop, following the caller's.
 *
 * **`fetch` never lets go of a signal it was handed**: it hangs a listener on it and removes it only
 * when garbage collection reclaims the request. The signal a loop passes lives as long as the
 * Device runs, and a first sync sends one request per file under it — so handing it to `fetch`
 * directly piles thousands of listeners onto one signal, and Node prints a leak warning at 1 500 in
 * the log of a run nobody ever stopped. So `fetch` gets a signal of its own per request, and the one
 * link from the caller's to it is removed as soon as the request is done with: failed, or its
 * response read to the end or cancelled.
 */
interface StopLink {
  signal: AbortSignal;
  release(): void;
  /** `response`, with a body that releases the link once it is read to the end, fails, or is cancelled. */
  releaseOnceRead(response: Response): Response;
}

function linkTo(parent: AbortSignal | undefined): StopLink | null {
  if (!parent) return null;
  const own = new AbortController();
  const follow = (): void => own.abort(parent.reason);
  parent.addEventListener("abort", follow, { once: true });
  const release = (): void => parent.removeEventListener("abort", follow);
  return { signal: own.signal, release, releaseOnceRead: (response) => releasingOnceRead(response, release) };
}

function releasingOnceRead(response: Response, release: () => void): Response {
  const source = response.body;
  if (!source) {
    release();
    return response;
  }
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * A base URL with no trailing slash. An empty value uses the caller's `fallback`.
 */
export function normalizeBaseUrl(value: string, fallback: string = DEFAULT_BASE_URL): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  try {
    return new URL(trimmed).toString().replace(/\/+$/, "");
  } catch {
    throw new BackendError(`not a usable base URL: ${value}`);
  }
}

function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(path, `${baseUrl}/`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

/** Exponential backoff with jitter, overridden by a usable `Retry-After`. */
function backoffMs(attempt: number, retryAfter: string | null, random: () => number): number {
  const fromHeader = retryAfterMs(retryAfter);
  if (fromHeader > 0) return fromHeader;
  return Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS) + Math.floor(random() * 500);
}

export function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return clamp(seconds * 1000, 0, MAX_RETRY_AFTER_MS);
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) return clamp(timestamp - Date.now(), 0, MAX_RETRY_AFTER_MS);
  return 0;
}

export function clampSeconds(
  value: number | null,
  fallback: number,
  { min, max }: { min: number; max: number },
): number {
  if (value === null || !Number.isFinite(value)) return fallback;
  return clamp(Math.floor(value), min, max);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/** Bytes as an `AsyncIterable`, for a `fetch` shim that gave us no streaming body. */
export async function* singleChunk(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

/**
 * Read a failure body once: a line for the message, and the envelope's own `error` code and
 * `details` for an adapter to branch on.
 *
 * Nothing here decides what a code *means* — this file knows no Moat8 vocabulary. It only stops
 * throwing away the one field that lets an adapter tell a server's refusal from a proxy's.
 */
async function readErrorBody(
  response: Response,
): Promise<{ detail: string; code: string | null; details: Record<string, unknown> | null }> {
  let text: string;
  try {
    text = (await response.text()).trim();
  } catch {
    return { detail: "", code: null, details: null };
  }
  const detail = text ? `: ${text.slice(0, 200)}` : "";
  try {
    const body = JSON.parse(text) as { error?: unknown; details?: unknown };
    return {
      detail,
      code: typeof body.error === "string" ? body.error : null,
      details:
        typeof body.details === "object" && body.details !== null
          ? (body.details as Record<string, unknown>)
          : null,
    };
  } catch {
    // A body that is not JSON is a middlebox, an error page, or an empty response — all of which
    // are exactly the case a status alone must not be trusted for.
    return { detail, code: null, details: null };
  }
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
