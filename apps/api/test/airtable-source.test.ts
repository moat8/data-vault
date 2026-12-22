import { describe, expect, it, vi } from "vitest";
import { sourceInstallGuideSchema } from "@moat8/contract";
import { AirtableApi, AirtableListingFailure } from "../src/modules/ingestion/sources/airtable/airtable-api.js";
import { AIRTABLE } from "../src/modules/ingestion/sources/airtable/airtable.js";
import { airtableSource } from "../src/modules/ingestion/sources/airtable/native-source.js";
import { airtableExtractor } from "../src/modules/ingestion/sources/airtable/extractor.js";
import { classifyAirtableError } from "../src/modules/ingestion/sources/airtable/errors.js";
import { normalizeAirtableEntity } from "../src/modules/ingestion/sources/airtable/normalizer.js";
import { projectRecord } from "../src/modules/ingestion/sources/airtable/raw.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { HttpResponseError, type HttpRequest, type HttpResponse } from "../src/modules/ingestion/transport.js";

const USER = { id: "usrLPjq0LgeZ2Nn5", email: "grace@example.test" };
const BASE = { id: "appQd5Yl6Bxa3Cxk", name: "Product Launch", permissionLevel: "read" };
const TABLE = { id: "tblRx1vBTG2u9wF6", name: "Launch Tasks", fields: [{ name: "Task", type: "singleLineText" }], views: [] };
const RECORD = { id: "recAB12CD34EF56g", createdTime: "2025-09-01T10:00:00Z", fields: { Task: "Draft the launch announcement", Empty: "", Done: false, Count: 0 } };
const COMMENT = { id: "comMN34OP56QR78s", text: "Add the press contact list before sending.", createdTime: "2025-09-02T12:00:00Z", lastUpdatedTime: null, author: { id: USER.id, name: "Grace", email: USER.email } };
const ORIGIN = "https://api.airtable.com";
const CONTEXT = { config: {}, connectionId: "connection", cursor: undefined, pathName: "Airtable 1", mode: "full" as const, providerAccountId: USER.id };
const RECORD_PATH = `/v0/${BASE.id}/${TABLE.id}`;
const COMMENT_PATH = `${RECORD_PATH}/${RECORD.id}/comments`;

function response(body: unknown, status = 200, headers: Record<string, string> = {}): HttpResponse {
  const text = JSON.stringify(body);
  return { status, headers, body: new TextEncoder().encode(text), json: () => JSON.parse(text), text: () => text };
}
function fixture(extra?: (request: HttpRequest) => HttpResponse | undefined) {
  const send = vi.fn(async (request: HttpRequest) => {
    const supplied = extra?.(request);
    if (supplied !== undefined) {
      if (supplied.status >= 400) throw new HttpResponseError(request, supplied);
      return supplied;
    }
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/v0/meta/whoami": return response(USER);
      case "/v0/meta/bases": return response({ bases: [BASE] });
      case `/v0/meta/bases/${BASE.id}/tables`: return response({ tables: [TABLE] });
      case RECORD_PATH: return response({ records: [RECORD] });
      case COMMENT_PATH: return response({ comments: [COMMENT] });
      default: throw new Error("unexpected fixture route");
    }
  });
  const incomplete = vi.fn();
  const session = { http: () => ({ send }), signal: new AbortController().signal, markIncomplete: incomplete } as unknown as SourceSession;
  return { send, session, incomplete };
}
async function collect(session: SourceSession) {
  const entities = [];
  for await (const entity of airtableSource.extractor.enumerate!(session, CONTEXT)) entities.push(entity);
  return entities;
}

describe("native Airtable declarations", () => {
  it("registers exactly once without a fork and keeps the existing OFF switch", () => {
    const registry = new SourceRegistry();
    const catalog = new SourceCatalog({ config: { fixtureSourceEnabled: false, vendoredSourcesEnabled: false, experimentalSourcesOff: ["airtable"] } } as unknown as ConfigService, registry);
    catalog.onModuleInit();
    expect(registry.require("airtable").extractor).toBe(airtableSource.extractor);
    expect(catalog.vendoredSourceTypes).not.toContain("airtable");
    expect(registry.list().filter((plugin) => plugin.sourceType === "airtable")).toHaveLength(1);
    const entry = catalog.describe({ hasOauthClient: () => true, publicOrigin: new URL("https://vault.example") }).find((row) => row.sourceType === "airtable");
    expect(entry?.available).toBe(false);
    expect(entry?.unavailableReason).toBe("switched_off");
  });
  it("preserves OAuth, own client, read scopes, immutable account folder and the experimental safety policy", () => {
    expect(airtableSource.authKind).toEqual(AIRTABLE.authKind);
    expect(airtableSource.authKind).toMatchObject({ kind: "oauth2-refresh", tokenEndpointClientAuth: "basic", oauthClient: { from: "connection" }, scopes: ["data.records:read", "data.recordComments:read", "schema.bases:read", "user.email:read"] });
    expect(airtableSource.display.accountNameInPaths).toBe(true);
    expect(airtableSource.experimental).toBe(true);
    expect(airtableSource.enumeration.kind).toBe("alwaysFull");
    expect(airtableSource.prepare).toBe("wholeConnection");
    expect(airtableSource.minReadInterval.floorMs).toBe(21_600_000);
    expect(airtableSource.selection).toBeNull();
    expect(airtableSource.configSchema.parse({})).toEqual({});
    expect(() => new SourceRegistry().register(airtableSource)).not.toThrow();
    expect(sourceInstallGuideSchema.parse(airtableSource.display.install).steps[2]?.copyable).toContain("data.recordComments:read");
  });

  it("explains saving scopes, generating the OAuth secret and granting access to bases", () => {
    const guide = sourceInstallGuideSchema.parse(airtableSource.display.install);
    const instructions = guide.steps.map((step) => [step.text, step.note?.text].filter(Boolean).join(" ")).join("\n");
    expect(instructions).toContain("Save changes");
    expect(instructions).toContain("Generate client secret");
    expect(instructions).toContain("not a secret you create under Builder Hub");
    expect(instructions).toContain("Custom access");
    expect(instructions).toContain("Grant access");
    expect(guide.credential_hint).toContain("Developer details");
  });

  it("keeps account identity by user id, not email, and fails closed on an empty id", async () => {
    const { session } = fixture();
    await expect(airtableSource.providerAccount(session)).resolves.toEqual({ account: USER.id, credentialOwner: null, accountName: USER.email });
    const invalid = fixture((request) => request.url.endsWith("whoami") ? response({ id: "", email: USER.email }) : undefined);
    await expect(airtableSource.providerAccount(invalid.session)).rejects.toThrow("invalid id");
  });
});

describe("native Airtable reading", () => {
  it("exports the five existing kinds under their existing account and singular kind folders", async () => {
    const { session, send } = fixture();
    const entities = await collect(session);
    expect(entities.map((entity) => entity.kind)).toEqual(["user", "base", "table", "record", "comment"]);
    expect(entities.map((entity) => entity.stableId)).toEqual([USER.id, BASE.id, TABLE.id, RECORD.id, COMMENT.id]);
    const files = entities.flatMap(normalizeAirtableEntity);
    expect(files.map((file) => file.segments.join("/"))).toEqual([
      `airtable/Airtable 1__${USER.id}/user/${USER.email}__${USER.id}.md`,
      `airtable/Airtable 1__${USER.id}/base/${BASE.name}__${BASE.id}.md`,
      `airtable/Airtable 1__${USER.id}/table/${TABLE.name}__${TABLE.id}.md`,
      `airtable/Airtable 1__${USER.id}/record/${RECORD.fields.Task}__${RECORD.id}.md`,
      `airtable/Airtable 1__${USER.id}/comment/${COMMENT.text}__${COMMENT.id}.md`,
    ]);
    const record = new TextDecoder().decode(files[3]!.content);
    expect(record).toContain("false");
    expect(record).toContain("\n0\n");
    expect(new TextDecoder().decode(files[4]!.content)).toContain(COMMENT.text);
    expect(new TextDecoder().decode(files[4]!.content)).toContain(USER.email);
    expect(send.mock.calls.every(([request]) => request.method === "GET" && new URL(request.url).origin === ORIGIN)).toBe(true);
  });

  it("follows every bases/records/comments offset with no maximum-record filter or stored cursor", async () => {
    const offsetRecords = { ...RECORD, id: "recSecond", fields: { Task: "Second" } };
    const moreComment = { ...COMMENT, id: "comSecond", text: "Second comment" };
    const { session, send } = fixture((request) => {
      const url = new URL(request.url);
      const next = url.searchParams.has("offset");
      if (url.pathname === "/v0/meta/bases") return response(next ? { bases: [] } : { bases: [BASE], offset: "bases-next" });
      if (url.pathname === RECORD_PATH) return response(next ? { records: [offsetRecords] } : { records: [RECORD], offset: "records-next" });
      if (url.pathname === COMMENT_PATH) return response(next ? { comments: [moreComment] } : { comments: [COMMENT], offset: "comments-next" });
      if (url.pathname.includes("recSecond/comments")) return response({ comments: [] });
      return undefined;
    });
    const entities = await collect(session);
    expect(entities.filter((entity) => entity.kind === "record")).toHaveLength(2);
    expect(entities.filter((entity) => entity.kind === "comment")).toHaveLength(2);
    for (const [request] of send.mock.calls) {
      expect(request.url).not.toContain("maxRecords");
      expect(request.url).not.toContain("view=");
    }
    expect(send.mock.calls.filter(([request]) => request.url.includes("offset=")).length).toBe(3);
  });

  it("keeps reading later records when one comment list is refused, recording incompleteness", async () => {
    const second = { ...RECORD, id: "recSecond", fields: { Task: "Second" } };
    const { session, incomplete } = fixture((request) => {
      const path = new URL(request.url).pathname;
      if (path === RECORD_PATH) return response({ records: [RECORD, second] });
      if (path === COMMENT_PATH) return response({ error: { type: "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND", message: "private provider content" } }, 403);
      if (path.includes("recSecond/comments")) return response({ comments: [] });
      return undefined;
    });
    const iterator = airtableSource.extractor.enumerate!(session, CONTEXT)[Symbol.asyncIterator]();
    const ids = [];
    let skips = 0;
    for (;;) {
      try { const step = await iterator.next(); if (step.done) break; ids.push(step.value.stableId); }
      catch (error) { expect(classifyAirtableError(error).kind).toBe("forbidden"); skips += 1; }
    }
    expect(ids).toContain(second.id);
    expect(skips).toBe(1);
    expect(incomplete).toHaveBeenCalled();
  });

  it.each([401, 429])("keeps HTTP %s read-wide even at a comment boundary", async (status) => {
    const { session } = fixture((request) => new URL(request.url).pathname === COMMENT_PATH ? response({}, status) : undefined);
    const error = await collect(session).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(AirtableListingFailure);
    expect(classifyAirtableError(error).kind).toBe(status === 401 ? "credentialStale" : "throttled");
  });

  it("does not infer parentage from Get-record and samples no wall clock for unchanged bytes", async () => {
    const { session, send } = fixture();
    const first = (await collect(session)).flatMap(normalizeAirtableEntity);
    const second = (await collect(session)).flatMap(normalizeAirtableEntity);
    expect(second).toEqual(first);
    expect(send.mock.calls.some(([request]) => new URL(request.url).pathname === `${RECORD_PATH}/${RECORD.id}`)).toBe(false);
  });

  it("excludes expiring attachment and thumbnail URLs but keeps attachment metadata", async () => {
    const create = (url: string) => fixture((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/tables")) return response({ tables: [{ ...TABLE, fields: [...TABLE.fields, { name: "File", type: "multipleAttachments" }] }] });
      if (path === RECORD_PATH) return response({ records: [{ ...RECORD, fields: { ...RECORD.fields, File: [{ id: "att123", filename: "report.pdf", size: 50, url, thumbnails: { small: { url } } }] } }] });
      return undefined;
    });
    const first = (await collect(create("https://cdn.example/first-secret").session)).flatMap(normalizeAirtableEntity);
    const second = (await collect(create("https://cdn.example/second-secret").session)).flatMap(normalizeAirtableEntity);
    expect(first).toEqual(second);
    const text = new TextDecoder().decode(first[3]!.content);
    expect(text).toContain("report.pdf");
    expect(text).not.toContain("secret");
  });

  it.each(["multipleLookupValues", "rollup", "formula"])("recognises attachment results of %s without removing ordinary user URL cells", (type) => {
    const projected = projectRecord({ id: RECORD.id, fields: {
      Computed: [{ id: "att123", filename: "report.pdf", url: "https://cdn.example/capability" }],
      Link: "https://customer.example/report", Button: { label: "Open", url: "https://customer.example/button" },
    } }, { ...TABLE, viewCount: 0, fields: [{ name: "Computed", type, options: { result: { type: "multipleAttachments" } } }] });
    expect(projected.fields.Computed).toEqual([{ id: "att123", filename: "report.pdf" }]);
    expect(projected.fields.Link).toBe("https://customer.example/report");
    expect(projected.fields.Button).toEqual({ label: "Open", url: "https://customer.example/button" });
  });
});

describe("Airtable API page validation", () => {
  it("stops new provider calls after the existing two-hour experimental ceiling", async () => {
    const { session, send } = fixture();
    let clock = 0;
    const iterator = airtableExtractor(ORIGIN, () => clock).enumerate!(session, CONTEXT)[Symbol.asyncIterator]();
    await iterator.next();
    expect(send).toHaveBeenCalledTimes(1);
    clock = 7_200_000;
    const error = await iterator.next().catch((error: unknown) => error);
    expect(classifyAirtableError(error)).toEqual({ kind: "fatal", reason: "Airtable experimental read reached its time limit" });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    { records: [], offset: "next" },
    { offset: "next" },
    { records: [RECORD], offset: 7 },
    { records: [{ ...RECORD, createdTime: "not-a-date" }] },
  ])("never treats a malformed page as a complete empty table: %j", async (body) => {
    const { session } = fixture((request) => new URL(request.url).pathname === RECORD_PATH ? response(body) : undefined);
    await expect(new AirtableApi(session).records(BASE.id, TABLE.id)[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(AirtableListingFailure);
  });

  it("rejects a repeated offset rather than looping forever", async () => {
    const { session } = fixture((request) => new URL(request.url).pathname === RECORD_PATH ? response({ records: [RECORD], offset: "same" }) : undefined);
    const iterator = new AirtableApi(session).records(BASE.id, TABLE.id)[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    await expect(iterator.next()).rejects.toThrow("incomplete");
  });
});

describe("Airtable failure policy", () => {
  function failure(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
    return new HttpResponseError({ method: "GET", url: `${ORIGIN}/v0/meta/bases` }, response(body, status, headers));
  }
  it.each([403, 404, 422])("does not convert ambiguous HTTP %s into itemGone", (status) => {
    expect(classifyAirtableError(failure(status)).kind).toBe("forbidden");
  });
  it.each([undefined, "", "0", "NaN"])("uses the documented 30-second throttle pause for Retry-After=%s", (value) => {
    expect(classifyAirtableError(failure(429, {}, value === undefined ? {} : { "retry-after": value }))).toMatchObject({ kind: "throttled", retryAfterMs: 30_000 });
  });
  it("honours a valid Retry-After without retrying exhausted monthly quota as a short throttle", () => {
    expect(classifyAirtableError(failure(429, {}, { "retry-after": "60" }))).toMatchObject({ kind: "throttled", retryAfterMs: 60_000 });
    expect(classifyAirtableError(failure(429, { error: { type: "PUBLIC_API_BILLING_LIMIT_EXCEEDED", message: "private" } }))).toEqual({ kind: "fatal", reason: "Airtable monthly API allowance is exhausted" });
  });
});
