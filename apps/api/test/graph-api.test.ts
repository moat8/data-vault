import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import { HttpResponseError } from "../src/modules/ingestion/transport.js";
import { GraphApi } from "../src/modules/ingestion/sources/microsoft-graph/graph-api.js";
import { GraphReadRefused, GraphResponseUnreadable, classifyGraphError } from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { type Answer, fakeGraphSession } from "./support/fake-graph-session.js";

/** **The Graph client against a scripted transport**. */

const BASE = "https://graph.microsoft.com/v1.0";
const nextLink = (n: number) => `${BASE}/me/messages?$skiptoken=page${n}`;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function collect<T>(pages: AsyncIterable<readonly T[]>): Promise<(readonly T[])[]> {
  const out: (readonly T[])[] = [];
  for await (const page of pages) out.push(page);
  return out;
}

/** Runs a promise to its end while the fake clock moves, so that waits elapse. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  const done = promise.then((value) => ({ value }), (error: unknown) => ({ error }));
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1_000_000);
  const result = await done;
  if ("error" in result) throw result.error;
  return result.value;
}

/** `pages` of `n` pages, the `refused` ones answering `refusal` the first `times` times. */
function walk(total: number, refusedPage: number, refusal: Answer, times: number) {
  const asked = new Map<string, number>();
  return (url: string): Answer => {
    const n = url === `${BASE}/me/messages` ? 1 : Number(/page(\d+)/.exec(url)?.[1]);
    const count = (asked.get(url) ?? 0) + 1;
    asked.set(url, count);
    if (n === refusedPage && count <= times) return refusal;
    return { status: 200, body: { value: [n], ...(n < total ? { "@odata.nextLink": nextLink(n + 1) } : {}) } };
  };
}

describe("the headers", () => {
  it("every request carries Prefer: IdType=\"ImmutableId\", nextLink pages included", async () => {
    const { session, log } = fakeGraphSession(walk(3, 0, { status: 500 }, 0));
    await collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: false }));
    expect(log).toHaveLength(3);
    for (const request of log) expect(request.headers.prefer).toBe('IdType="ImmutableId"');
  });

  it("textBody adds outlook.body-content-type=\"text\" to the same Prefer header", async () => {
    const { session, log } = fakeGraphSession(() => ({ status: 200, body: { id: "m" } }));
    await new GraphApi(session).get("/me/messages/m", { textBody: true });
    expect(log[0]?.headers.prefer).toBe('IdType="ImmutableId", outlook.body-content-type="text"');
    expect(log[0]?.url).toBe(`${BASE}/me/messages/m`);
  });
});

describe("paging", () => {
  it("a nextLink is requested byte for byte, $skip untouched", async () => {
    const link = `${BASE}/me/messages?%24skip=10&$top=1000&x=a%2Fb`;
    const { session, log } = fakeGraphSession((url) =>
      url === `${BASE}/me/messages` ? { status: 200, body: { value: [1], "@odata.nextLink": link } } : { status: 200, body: { value: [2] } });
    expect(await collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: false }))).toEqual([[1], [2]]);
    expect(log[1]?.url).toBe(link);
  });

  it("a nextLink on another host is refused", async () => {
    const foreign = [
      "https://evil.example/v1.0/me/messages",
      "https://graph.microsoft.com.evil.example/v1.0/me/messages",
      "https://graph.microsoft.com@evil.example/v1.0/me/messages",
      "http://graph.microsoft.com/v1.0/me/messages",
    ];
    for (const link of foreign) {
      const { session, log } = fakeGraphSession(() => ({ status: 200, body: { value: [], "@odata.nextLink": link } }));
      await expect(collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: false })), link).rejects.toBeInstanceOf(GraphResponseUnreadable);
      expect(log, link).toHaveLength(1);
    }
  });

  it("an empty page with a nextLink goes on; a page without one ends", async () => {
    const { session, log } = fakeGraphSession((url) =>
      url === `${BASE}/me/messages` ? { status: 200, body: { value: [], "@odata.nextLink": nextLink(2) } } : { status: 200, body: { value: [7] } });
    expect(await collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: false }))).toEqual([[], [7]]);
    expect(log).toHaveLength(2);
  });

  it("a repeated nextLink is refused", async () => {
    const { session } = fakeGraphSession(() => ({ status: 200, body: { value: [1], "@odata.nextLink": nextLink(2) } }));
    await expect(collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: false }))).rejects.toBeInstanceOf(GraphReadRefused);
  });

  it("a value that is not an array is unreadable, and the error names the path without its query", async () => {
    const { session } = fakeGraphSession(() => ({ status: 200, body: { value: "no" } }));
    const error = await collect(new GraphApi(session).pages("/me/messages?$select=subject", { waitOutThrottle: false })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GraphResponseUnreadable);
    expect((error as Error).message).toContain("/v1.0/me/messages");
    expect((error as Error).message).not.toContain("subject");
  });

  it("a body that is not a JSON object is unreadable", async () => {
    const { session } = fakeGraphSession(() => ({ status: 200, body: "<html>" }));
    await expect(new GraphApi(session).get("/me")).rejects.toBeInstanceOf(GraphResponseUnreadable);
  });
});

describe("waiting out a throttle in a census", () => {
  it("⚠ a 429 on page 5 of 8 is waited out by Retry-After and the walk completes", async () => {
    const { session, log } = fakeGraphSession(walk(8, 5, { status: 429, headers: { "retry-after": "7" } }, 2));
    const pages = await settle(collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: true })));
    expect(pages).toHaveLength(8);
    const page5 = log.filter((r) => r.url === nextLink(5));
    expect(page5).toHaveLength(3);
    expect(page5[1]!.at - page5[0]!.at).toBeGreaterThanOrEqual(7_000);
    expect(log.filter((r) => r.url === `${BASE}/me/messages`)).toHaveLength(1);
  });

  it("…the sixth wait throws throttled", async () => {
    const { session, log } = fakeGraphSession(walk(8, 5, { status: 429, headers: { "retry-after": "1" } }, 99));
    const error = await settle(collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: true }))).catch((e: unknown) => e);
    expect(classifyGraphError(error).kind).toBe("throttled");
    expect(log.filter((r) => r.url === nextLink(5))).toHaveLength(6);
  });

  it("⚠ a 503 with Retry-After on page 5 of 8 is waited out and the walk completes; the sixth wait throws retry", async () => {
    const ok = fakeGraphSession(walk(8, 5, { status: 503, headers: { "retry-after": "3" } }, 2));
    expect(await settle(collect(new GraphApi(ok.session).pages("/me/messages", { waitOutThrottle: true })))).toHaveLength(8);
    const never = fakeGraphSession(walk(8, 5, { status: 503, headers: { "retry-after": "3" } }, 99));
    const error = await settle(collect(new GraphApi(never.session).pages("/me/messages", { waitOutThrottle: true }))).catch((e: unknown) => e);
    expect(classifyGraphError(error)).toMatchObject({ kind: "retry", retryAfterMs: 3_000 });
    expect(never.log.filter((r) => r.url === nextLink(5))).toHaveLength(6);
  });

  it("a 429 without Retry-After waits 30 s", async () => {
    const { session, log } = fakeGraphSession(walk(2, 2, { status: 429 }, 1));
    await settle(collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: true })));
    const [first, second] = log.filter((r) => r.url === nextLink(2));
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(30_000);
  });

  it("a 503 without Retry-After, and a 500 with it, throw at once", async () => {
    for (const refusal of [{ status: 503 }, { status: 500, headers: { "retry-after": "1" } }]) {
      const { session, log } = fakeGraphSession(() => refusal);
      await expect(new GraphApi(session).get("/me", { waitOutThrottle: true })).rejects.toBeInstanceOf(HttpResponseError);
      expect(log).toHaveLength(1);
    }
  });

  it("a Retry-After of 600 s is waited in full: the same request goes again no earlier than 600 s later", async () => {
    const { session, log } = fakeGraphSession((_url, n) => (n === 1 ? { status: 429, headers: { "retry-after": "600" } } : { status: 200, body: { id: "x" } }));
    await settle(new GraphApi(session).get("/me", { waitOutThrottle: true }));
    expect(log).toHaveLength(2);
    expect(log[1]!.at - log[0]!.at).toBeGreaterThanOrEqual(600_000);
  });

  it("a Retry-After over 600 s is not waited: the original error is thrown at once, carrying its wait, and no second request is made", async () => {
    const { session, log } = fakeGraphSession(() => ({ status: 429, headers: { "retry-after": "601" } }));
    const error = await new GraphApi(session).get("/me", { waitOutThrottle: true }).catch((e: unknown) => e);
    expect(classifyGraphError(error)).toMatchObject({ kind: "throttled", retryAfterMs: 601_000 });
    expect(log).toHaveLength(1);
  });

  it("pages with waitOutThrottle: false throws a 429 on page 2 at once and asks nothing again", async () => {
    const { session, log } = fakeGraphSession(walk(3, 2, { status: 429, headers: { "retry-after": "1" } }, 99));
    const error = await collect(new GraphApi(session).pages("/me/messages", { waitOutThrottle: false })).catch((e: unknown) => e);
    expect(classifyGraphError(error).kind).toBe("throttled");
    expect(log).toHaveLength(2);
  });

  it("an aborted signal ends the wait", async () => {
    const controller = new AbortController();
    const { session, log } = fakeGraphSession(() => ({ status: 429, headers: { "retry-after": "600" } }), controller.signal);
    const running = new GraphApi(session).get("/me", { waitOutThrottle: true }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    expect(await running).toBeInstanceOf(SourceReadAborted);
    expect(log).toHaveLength(1);
  });

  it("a signal aborted before the wait starts ends it at once", async () => {
    const controller = new AbortController();
    controller.abort();
    const { session, log } = fakeGraphSession(() => ({ status: 429, headers: { "retry-after": "600" } }), controller.signal);
    const running = new GraphApi(session).get("/me", { waitOutThrottle: true }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.race([running, "still waiting"])).toBeInstanceOf(SourceReadAborted);
    expect(log).toHaveLength(1);
  });
});

describe("getOrGone", () => {
  it("answers undefined on 404 and throws on 403", async () => {
    const gone = fakeGraphSession(() => ({ status: 404 }));
    expect(await new GraphApi(gone.session).getOrGone("/me/messages/m")).toBeUndefined();
    const denied = fakeGraphSession(() => ({ status: 403 }));
    await expect(new GraphApi(denied.session).getOrGone("/me/messages/m")).rejects.toBeInstanceOf(HttpResponseError);
  });
});
