import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { GraphApi } from "../src/modules/ingestion/sources/microsoft-graph/graph-api.js";
import { GRAPH_API_HOST, outlookAuthKind } from "../src/modules/ingestion/sources/microsoft-graph/graph-auth.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeGraph, startFakeGraph } from "./support/fake-graph.js";
import { toLoopback } from "./support/vendored-under-test.js";

/** **The fake Graph core**. */

let graph: FakeGraph;
beforeEach(async () => {
  graph = await startFakeGraph();
  graph.use((request) => (request.path === "/v1.0/things" ? graph.page(request, ITEMS, 10) : undefined));
});
afterEach(() => graph.close());

const ITEMS = Array.from({ length: 25 }, (_, i) => ({ n: i }));
/** A nextLink is on the Graph host; the test reaches the fake by swapping that origin for the fake's. */
const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(path.replace(`https://${GRAPH_API_HOST}`, graph.origin).replace(/^\//, `${graph.origin}/`), { headers });

describe("fake Graph", () => {
  it("pages by $top and $skip and ends without a nextLink", async () => {
    const first = (await (await get("/v1.0/things")).json()) as { value: unknown[]; "@odata.nextLink"?: string };
    expect(first.value).toHaveLength(10);
    expect(first["@odata.nextLink"]).toBe(`https://${GRAPH_API_HOST}/v1.0/things?$skip=10`);

    const second = (await (await get(first["@odata.nextLink"] as string)).json()) as typeof first;
    expect(second.value).toHaveLength(10);

    const last = (await (await get(second["@odata.nextLink"] as string)).json()) as typeof first;
    expect(last.value).toHaveLength(5);
    expect(last["@odata.nextLink"]).toBeUndefined();

    const small = (await (await get("/v1.0/things?$top=7")).json()) as typeof first;
    expect(small.value).toHaveLength(7);
    expect(small["@odata.nextLink"]).toContain("$top=7");
  });

  it("a real GraphApi follows every nextLink through toLoopback", async () => {
    const Loopback = toLoopback(FetchHttpTransport, GRAPH_API_HOST, graph);
    const session = new RuntimeSourceSession({
      sourceType: "outlook_mail",
      connectionId: "018f5b3c-0000-7000-8000-00000000a001",
      cursor: undefined,
      mode: "full",
      signal: new AbortController().signal,
      http: new Loopback({ allowedHosts: [GRAPH_API_HOST], authorize: tokenAuthorizer(outlookAuthKind("Mail.Read"), "fake-token") }),
    });
    const seen: { n: number }[] = [];
    let pages = 0;
    for await (const page of new GraphApi(session).pages<{ n: number }>("/things", { waitOutThrottle: false })) {
      pages += 1;
      seen.push(...page);
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(ITEMS);
  });

  it("failNext answers page 5 once, then lets it through", async () => {
    graph.failNext(
      { path: /\/things$/, page: 5 },
      { status: 429, headers: { "Retry-After": "3" }, body: { error: { code: "TooManyRequests", message: "slow down" } } },
    );
    const page5 = "/v1.0/things?$top=5&$skip=20";
    expect((await get("/v1.0/things?$top=5&$skip=15")).status).toBe(200);
    const refused = await get(page5);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("3");
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("TooManyRequests");
    expect((await get(page5)).status).toBe(200);

    graph.failNext({ path: /\/me$/ }, { status: 503 }, 2);
    expect([(await get("/v1.0/me")).status, (await get("/v1.0/me")).status, (await get("/v1.0/me")).status]).toEqual([503, 503, 200]);
  });

  it("beforePage runs once at the boundary", async () => {
    let runs = 0;
    graph.beforePage({ path: /\/things$/, page: 2 }, () => {
      runs += 1;
    });
    await get("/v1.0/things");
    expect(runs).toBe(0);
    await get("/v1.0/things?$skip=10");
    await get("/v1.0/things?$skip=10");
    expect(runs).toBe(1);
  });

  it("the journal keeps headers", async () => {
    await get("/v1.0/me", { Prefer: 'IdType="ImmutableId"' });
    await get("/v1.0/things?$top=2");
    expect(graph.journal[0]).toMatchObject({ method: "GET", path: "/v1.0/me", headers: { prefer: 'IdType="ImmutableId"' } });
    expect(graph.journal[1]?.query.get("$top")).toBe("2");
    expect(graph.count(/\/things$/)).toBe(1);
    const me = (await (await get("/v1.0/me")).json()) as { id: string };
    expect(me.id).toBe(graph.me.id);
  });

  it("an unknown path is 404", async () => {
    const response = await get("/v1.0/nowhere");
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("ErrorItemNotFound");
  });
});
