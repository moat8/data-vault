import { describe, expect, it } from "vitest";
import { sourceInstallGuideSchema } from "@moat8/contract";
import { connectionHttpOrigin, InvalidConnectionHttpOrigin } from "../src/modules/ingestion/connection-http-origin.js";
import { metabaseExtractor } from "../src/modules/ingestion/sources/metabase/extractor.js";
import { MetabaseApi } from "../src/modules/ingestion/sources/metabase/metabase-api.js";
import { metabaseSource } from "../src/modules/ingestion/sources/metabase/metabase.js";
import { normalizeMetabaseEntity } from "../src/modules/ingestion/sources/metabase/normalizer.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import type { HttpRequest, HttpResponse } from "../src/modules/ingestion/transport.js";
import { DestinationNotAllowed, FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";

const ORIGIN = "https://analytics.example.com";
const context = {
  config: {},
  connectionId: "connection",
  cursor: undefined,
  pathName: null,
  mode: "full" as const,
  providerAccountId: ORIGIN,
};

describe("Metabase connection instructions", () => {
  it("explains how to obtain a test instance and a key before connecting", () => {
    const guide = sourceInstallGuideSchema.parse(metabaseSource.display.install);
    expect(guide.lede).toContain("does not create or host Metabase");
    expect(guide.steps[0]?.text).toContain("public HTTPS");
    expect(guide.steps[0]?.text).not.toContain("127.0.0.1");
    expect(guide.steps[0]?.note?.text).toContain("Sample Database");
    expect(guide.steps[1]?.text).toContain("Admin → Settings → Authentication → API Keys → Manage");
    expect(guide.steps[1]?.text).toContain("download question results");
    expect(guide.steps[1]?.text).toContain("Regenerate");
    expect(guide.steps[1]?.link).toBe("Metabase's API key instructions");
    expect(guide.read_only_note).toContain("runs each saved question");
    expect(guide.read_only_note).toContain("CSV");
  });
});

function response(data: unknown, contentType = "application/json"): HttpResponse {
  const body = new TextEncoder().encode(typeof data === "string" ? data : JSON.stringify(data));
  return {
    status: 200,
    headers: { "content-type": contentType },
    body,
    json: () => JSON.parse(new TextDecoder().decode(body)),
    text: () => new TextDecoder().decode(body),
  };
}

function session(send: (request: HttpRequest) => Promise<HttpResponse>): SourceSession {
  return { http: () => ({ send }), signal: new AbortController().signal, origin: ORIGIN } as SourceSession;
}

describe("Metabase connection address", () => {
  it("accepts public HTTPS and refuses unsafe addresses by default", () => {
    expect(connectionHttpOrigin(ORIGIN)).toBe(ORIGIN);
    expect(connectionHttpOrigin(`${ORIGIN}/`)).toBe(ORIGIN);
    expect(connectionHttpOrigin("https://Analytics.Example.com.")).toBe("https://analytics.example.com");
    expect(connectionHttpOrigin("https://analytics.example.com.:8443")).toBe("https://analytics.example.com:8443");
    expect(connectionHttpOrigin("http://[::1]:3000", () => true)).toBe("http://[::1]:3000");
    for (const url of [
      "http://analytics.example.com",
      "https://localhost:3000",
      "https://10.0.0.1",
      "https://127.0.0.1",
      "https://analytics.example.com/api",
      "https://name:secret@analytics.example.com",
      "https://analytics.example.com?key=secret",
    ]) {
      expect(() => connectionHttpOrigin(url), url).toThrow(InvalidConnectionHttpOrigin);
    }
  });

  it("refuses a different scheme, port or host before signing the API key", async () => {
    let signed = 0;
    let fetched = 0;
    const transport = new FetchHttpTransport({
      allowedHosts: ["analytics.example.com"],
      allowedOrigin: ORIGIN,
      validateLiteralAddress: true,
      authorize: (request) => {
        signed += 1;
        return { ...request, headers: { "x-api-key": "secret" } };
      },
      resolveImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => {
        fetched += 1;
        return new Response("{}", { status: 200 });
      },
    });
    for (const url of [
      "http://analytics.example.com/api/card/1",
      "https://analytics.example.com:444/api/card/1",
      "https://other.example.com/api/card/1",
    ]) {
      await expect(transport.send({ method: "GET", url })).rejects.toThrow(DestinationNotAllowed);
    }
    expect(signed).toBe(0);
    expect(fetched).toBe(0);
  });
});

describe("Metabase API adapter", () => {
  it("ignores the root pseudo-collection in the collection list", async () => {
    const api = new MetabaseApi(session(async () => response([
      { id: "root", name: "Our analytics" },
      { id: 5, name: "Moat8 connector demo", location: "/" },
    ])));
    expect((await api.collections()).map((collection) => collection.id)).toEqual([5]);
  });

  it("paginates collection items and posts CSV parameters in the form body", async () => {
    const requests: HttpRequest[] = [];
    const api = new MetabaseApi(session(async (request) => {
      requests.push(request);
      if (request.url.includes("/items")) {
        return response(request.url.includes("offset=0")
          ? { data: [{ id: 7, name: "Revenue", model: "card" }], total: 2 }
          : { data: [{ id: 8, name: "Sales", model: "dashboard" }], total: 2 });
      }
      return response("month,total\nJan,4\n", "text/csv");
    }));

    expect((await api.items("root")).map((item) => item.id)).toEqual([7, 8]);
    expect(new TextDecoder().decode(await api.cardCsv(7))).toBe("month,total\nJan,4\n");
    expect(requests[0]?.url).toContain("models=card&models=dashboard");
    expect(requests[1]?.url).toContain("offset=1");
    expect(requests[2]).toMatchObject({ method: "POST", url: `${ORIGIN}/api/card/7/query/csv` });
    expect(new URLSearchParams(String(requests[2]?.body)).get("parameters")).toBe("[]");
  });
});

describe("Metabase extraction", () => {
  it("writes question Markdown, its CSV results and dashboard Markdown as separate objects", async () => {
    const requests: HttpRequest[] = [];
    const sourceSession = session(async (request) => {
      requests.push(request);
      if (request.url.endsWith("/api/collection")) return response([{ id: 2, name: "Finance", location: "/" }]);
      if (request.url.includes("/collection/root/items")) return response({ data: [], total: 0 });
      if (request.url.includes("/collection/2/items")) return response({ data: [
        { id: 7, name: "Revenue", model: "card" },
        { id: 8, name: "Sales", model: "dashboard" },
      ], total: 2 });
      if (request.url.endsWith("/api/card/7")) return response({ id: 7, name: "Revenue", collection_id: 2, dataset_query: { native: { query: "select 1" } } });
      if (request.url.endsWith("/api/dashboard/8")) return response({ id: 8, name: "Sales", collection_id: 2, dashcards: [] });
      if (request.url.endsWith("/api/card/7/query/csv")) return response("total\n4\n", "text/csv");
      throw new Error(`unexpected ${request.url}`);
    });

    const entities = [];
    for await (const entity of metabaseExtractor.enumerate(sourceSession, context)) entities.push(entity);
    expect(entities.map((entity) => entity.kind)).toEqual(["question", "question_result", "dashboard"]);
    const files = entities.flatMap((entity) => normalizeMetabaseEntity(entity));
    expect(files.map((file) => file.segments.join("/"))).toEqual([
      "metabase/analytics.example.com/questions/Finance/Revenue__7.md",
      "metabase/analytics.example.com/questions/Finance/Revenue__7.csv",
      "metabase/analytics.example.com/dashboards/Finance/Sales__8.md",
    ]);
    expect(new TextDecoder().decode(files[0]!.content)).toContain("select 1");
    expect(new TextDecoder().decode(files[1]!.content)).toBe("total\n4\n");
    expect(requests.filter((request) => request.url.endsWith("/api/collection"))).toHaveLength(1);
  });

  it("stops before emitting anything if a collection listing fails", async () => {
    const sourceSession = session(async (request) => {
      if (request.url.endsWith("/api/collection")) return response([{ id: 2, name: "Finance" }]);
      if (request.url.includes("/collection/root/items")) return response({ data: [{ id: 7, name: "Revenue", model: "card" }], total: 1 });
      throw new HttpResponseError(request, response({ message: "denied" }));
    });
    const iterator = metabaseExtractor.enumerate(sourceSession, context)[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow("complete collection listing");
  });

  it("lists a question whose query fails without its CSV, and keeps enumerating", async () => {
    const sourceSession = session(async (request) => {
      if (request.url.endsWith("/api/collection")) return response([]);
      if (request.url.includes("/items")) return response({ data: [
        { id: 7, name: "Parameterized", model: "card" },
        { id: 8, name: "Plain", model: "card" },
      ], total: 2 });
      if (request.url.endsWith("/api/card/7")) return response({ id: 7, name: "Parameterized" });
      if (request.url.endsWith("/api/card/8")) return response({ id: 8, name: "Plain" });
      if (request.url.endsWith("/api/card/7/query/csv")) {
        throw new HttpResponseError(request, { ...response(""), status: 400 });
      }
      return response("value\n1\n", "text/csv");
    });
    const iterator = metabaseExtractor.enumerate(sourceSession, context)[Symbol.asyncIterator]();
    expect((await iterator.next()).value.kind).toBe("question");
    const refused = (await iterator.next()).value;
    expect(normalizeMetabaseEntity(refused)).toMatchObject([{ kind: "question_result", unretrievable: { code: "refused_by_source" } }]);
    expect((await iterator.next()).value.kind).toBe("question");
    expect((await iterator.next()).value.kind).toBe("question_result");
    expect((await iterator.next()).done).toBe(true);
  });
});
