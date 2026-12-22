import type { SourceSession } from "../../src/modules/ingestion/source-session.js";
import { HttpResponseError, type HttpRequest, type HttpResponse } from "../../src/modules/ingestion/transport.js";

/** What a fake Graph answers one request with; a non-2xx status is thrown as the transport throws it. */
export interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

export interface Logged {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly at: number;
}

export function fakeResponse({ status, body, headers }: Answer): HttpResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? {});
  return {
    status,
    headers: headers ?? {},
    body: new TextEncoder().encode(text),
    json: <T>() => JSON.parse(text) as T,
    text: () => text,
  };
}

/** A session whose transport answers from `answer(request, n)` and logs every request with the clock at that moment. */
export function fakeGraphSession(answer: (url: string, n: number) => Answer, signal: AbortSignal = new AbortController().signal) {
  const log: Logged[] = [];
  const session = {
    signal,
    http: () => ({
      send: async (request: HttpRequest): Promise<HttpResponse> => {
        log.push({ url: request.url, headers: request.headers ?? {}, at: Date.now() });
        const response = fakeResponse(answer(request.url, log.length));
        if (response.status >= 400) throw new HttpResponseError({ method: request.method, url: request.url }, response);
        return response;
      },
    }),
  } as unknown as SourceSession;
  return { session, log };
}
