import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import type { CensusEntry, ExtractorContext, SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { GRAPH_API_HOST, outlookAuthKind } from "../src/modules/ingestion/sources/microsoft-graph/graph-auth.js";
import { GraphReadRefused, classifyGraphError } from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { MEMO_TTL_MS } from "../src/modules/ingestion/sources/microsoft-graph/graph-read.js";
import { RECHECK_PER_PASS } from "../src/modules/ingestion/sources/microsoft-graph/recheck.js";
import type { OutlookMailConfig } from "../src/modules/ingestion/sources/outlook-mail/config.js";
import { outlookMailExtractor } from "../src/modules/ingestion/sources/outlook-mail/extractor.js";
import { OutlookSelectionGone } from "../src/modules/ingestion/sources/outlook-mail/folders.js";
import { renderOutlookMessage } from "../src/modules/ingestion/sources/outlook-mail/normalizer.js";
import { defineOutlookMailSource } from "../src/modules/ingestion/sources/outlook-mail/outlook-mail.js";
import { MESSAGE_SELECT } from "../src/modules/ingestion/sources/outlook-mail/projection.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeGraph, startFakeGraph } from "./support/fake-graph.js";
import { type FakeMail, WELL_KNOWN_FOLDER, fakeMail } from "./support/fake-graph-mail.js";
import { readStoring } from "./support/stored-read.js";

/**
 * **Outlook Mail — the census, the one-message fetch, and the fetch through the real `SourceRuntime` — against the
 * fake Graph**. The census is driven directly with a stub `storedFilePage` (the
 * runtime without a database has none); file bytes are compared only through `renderOutlookMessage`.
 */

const graphTarget = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("./support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "graph.microsoft.com", graphTarget) };
});

const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000b801";
const VAULT_ID = "018f5b3c-0000-7000-8000-00000000b802";
const CONNECTION_NAME = "Outlook Mail 1";
const scope = { vaultId: VAULT_ID } as never;
const { inbox: INBOX, sentitems: SENT, deleteditems: DELETED } = WELL_KNOWN_FOLDER;

let graph: FakeGraph;
let mail: FakeMail;

beforeEach(async () => {
  graph = await startFakeGraph();
  graphTarget.host = graph.host;
  mail = fakeMail(graph);
});

afterEach(async () => {
  vi.useRealTimers();
  graphTarget.host = "";
  await graph.close();
});

// ── Harness ──────────────────────────────────────────────────────────────────────────────────────

type Stored = { readonly id: string; readonly version: string | null };

function storedPageOver(rows: readonly Stored[]): NonNullable<ExtractorContext<OutlookMailConfig>["storedFilePage"]> {
  return async (query) => {
    const files = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1)).filter(() => query.kinds === undefined || query.kinds.includes("message"));
    const from = query.after === undefined ? 0 : Number(query.after);
    const page = files.slice(from, from + query.limit);
    return {
      files: page.map((row) => ({ sourceObjectId: row.id, kind: "message", sourceVersion: row.version, path: "p", contentHash: "h", sizeBytes: 1, unretrievableCode: null })),
      next: from + page.length < files.length ? String(from + page.length) : undefined,
    };
  };
}

interface Over {
  readonly selection?: readonly string[];
  readonly stored?: readonly Stored[];
  readonly noStore?: true;
  readonly pathName?: string | null;
  readonly account?: string | undefined;
}

function directly(over: Over = {}) {
  const extractor = outlookMailExtractor();
  const session = new RuntimeSourceSession({
    sourceType: "outlook_mail",
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [GRAPH_API_HOST], authorize: tokenAuthorizer(outlookAuthKind("Mail.Read"), "fake-token") }),
  });
  const context: ExtractorContext<OutlookMailConfig> = {
    config: { selection: [...(over.selection ?? [])] },
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: over.pathName === undefined ? CONNECTION_NAME : over.pathName,
    mode: "full",
    providerAccountId: "account" in over ? over.account : graph.me.id,
    ...(over.noStore === true ? {} : { storedFilePage: storedPageOver(over.stored ?? []) }),
  };
  const census = async (): Promise<CensusEntry[]> => {
    const entries: CensusEntry[] = [];
    for await (const entry of (await extractor.census(session, context)) ?? []) entries.push(entry);
    return entries;
  };
  const fetchObject = (sourceObjectId: string) => extractor.fetchObject(session, context, { sourceObjectId, kind: "message" });
  return { session, census, fetchObject };
}

const entry = (sourceObjectId: string, version: string): CensusEntry => ({ sourceObjectId, kind: "message", version });
const byId = (entries: readonly CensusEntry[]) => [...entries].sort((a, b) => (a.sourceObjectId < b.sourceObjectId ? -1 : 1));
const enc = encodeURIComponent;
/** Requests for one message by id (the re-check's and the fetch's), not its attachments. */
const askedById = (id: string) => graph.count(new RegExp(`^/v1\\.0/me/messages/${id}$`));
const byIdAsks = () => graph.journal.filter((r) => /^\/v1\.0\/me\/messages\/[^/]+$/.test(r.path)).length;
const messageListings = (folderId: string) => graph.count(new RegExp(`^/v1\\.0/me/mailFolders/${folderId}/messages$`));
const catching = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (cause: unknown) => cause);
const many = (n: number, folderId: string, prefix = "m") =>
  Array.from({ length: n }, (_, i) => mail.addMessage({ id: `${prefix}${String(i).padStart(5, "0")}`, folderId }).id);

// ── The census ───────────────────────────────────────────────────────────────────────────────────

describe("the census [spec §3]", () => {
  it("walks nested folders and yields one entry per message with changeKey|path", async () => {
    // Graph ids are base64 and may carry `/`, `+` and `=`: every id in a path is encoded.
    const clients = mail.addFolder({ id: "fld/clients+1=", displayName: "Clients", parentFolderId: INBOX });
    const acme = mail.addFolder({ id: "fld-acme", displayName: "Acme", parentFolderId: clients.id });
    mail.addMessage({ id: "AAMk/in+1=", folderId: INBOX, changeKey: "ck1" });
    mail.addMessage({ id: "m-clients", folderId: clients.id, changeKey: "ck2" });
    mail.addMessage({ id: "m-acme", folderId: acme.id, changeKey: "ck3" });
    mail.addMessage({ id: "m-sent", folderId: SENT, changeKey: "ck4" });

    const entries = await directly().census();

    expect(byId(entries)).toEqual(
      byId([entry("AAMk/in+1=", "ck1|Inbox"), entry("m-clients", "ck2|Inbox/Clients"), entry("m-acme", "ck3|Inbox/Clients/Acme"), entry("m-sent", "ck4|Sent Items")]),
    );
    const mailRequests = graph.journal.filter((r) => r.path.startsWith("/v1.0/me/mailFolders") || r.path.startsWith("/v1.0/me/messages"));
    expect(mailRequests.length).toBeGreaterThan(0);
    for (const request of mailRequests) expect(request.headers.prefer, request.path).toContain('IdType="ImmutableId"');
    expect(graph.journal.find((r) => r.path === "/v1.0/me/mailFolders")?.query.get("$top")).toBe("100");
    expect(graph.journal.find((r) => r.path === `/v1.0/me/mailFolders/${enc(INBOX)}/messages`)?.query.get("$select")).toBe("id,changeKey");
  });

  it("does not read Deleted Items, Junk, Drafts, Outbox, Sync Issues or a search folder", async () => {
    const underDeleted = mail.addFolder({ id: "fld-old", displayName: "Old", parentFolderId: DELETED });
    const search = mail.addFolder({ id: "fld-search", displayName: "Big mails", parentFolderId: INBOX, search: true });
    const notRead = [DELETED, underDeleted.id, WELL_KNOWN_FOLDER.junkemail, WELL_KNOWN_FOLDER.drafts, WELL_KNOWN_FOLDER.outbox, WELL_KNOWN_FOLDER.syncissues, WELL_KNOWN_FOLDER.conflicts, search.id];
    for (const folderId of notRead) mail.addMessage({ id: `in-${folderId}`, folderId });
    mail.addMessage({ id: "m-inbox", folderId: INBOX });

    const entries = await directly().census();

    expect(entries.map((e) => e.sourceObjectId)).toEqual(["m-inbox"]);
    for (const folderId of notRead) expect(messageListings(folderId), folderId).toBe(0);
  });

  it("a well-known name the mailbox lacks is skipped", async () => {
    mail.removeFolder(WELL_KNOWN_FOLDER.outbox);
    mail.addMessage({ id: "m-inbox", folderId: INBOX });

    const entries = await directly().census();

    expect(entries.map((e) => e.sourceObjectId)).toEqual(["m-inbox"]);
    expect(graph.count(/^\/v1\.0\/me\/mailFolders\/outbox$/)).toBe(1);
  });

  it("a message listed in two folders is one entry, the later folder winning", async () => {
    mail.addMessage({ id: "m1", folderId: INBOX, changeKey: "ck1" });
    // Moved from Inbox (already listed) into Sent Items just before Sent Items is listed.
    graph.beforePage({ path: new RegExp(`/mailFolders/${SENT}/messages$`), page: 1 }, () => mail.move("m1", SENT));

    const entries = await directly().census();

    expect(entries).toEqual([entry("m1", "ck1|Sent Items")]);
    expect(messageListings(INBOX)).toBe(1);
  });
});

describe("⚠ the re-check of stored messages the listings did not name [spec §3 step 5]", () => {
  it("⚠ a stored message the listing skipped at a page boundary is asked by id and yielded", async () => {
    const ids = many(1_001, INBOX);
    // Page 1 named m00000…m00999; one of those is deleted before page 2, so m01000 slides into page 1's range.
    graph.beforePage({ path: new RegExp(`/mailFolders/${INBOX}/messages$`), page: 2 }, () => mail.remove("m00000"));

    const entries = await directly({ stored: ids.map((id) => ({ id, version: "old|Inbox" })) }).census();

    expect(messageListings(INBOX)).toBe(2);
    expect(entries.find((e) => e.sourceObjectId === "m01000")).toEqual(entry("m01000", "ck-m01000|Inbox"));
    expect(byIdAsks()).toBe(1);
    expect(entries).toHaveLength(1_001);
  });

  it("a stored message now in Deleted Items or in Recoverable Items, or 404, is not yielded", async () => {
    const underDeleted = mail.addFolder({ id: "fld-old", displayName: "Old", parentFolderId: DELETED });
    mail.addMessage({ id: "m-deleted", folderId: DELETED });
    mail.addMessage({ id: "m-under-deleted", folderId: underDeleted.id });
    mail.addMessage({ id: "m-recoverable", folderId: WELL_KNOWN_FOLDER.recoverableitemsdeletions });
    mail.addMessage({ id: "m-inbox", folderId: INBOX });
    const stored = ["m-deleted", "m-under-deleted", "m-recoverable", "m-gone", "m-inbox"].map((id) => ({ id, version: "old|Inbox" }));

    const entries = await directly({ stored }).census();

    expect(entries).toEqual([entry("m-inbox", "ck-m-inbox|Inbox")]);
    for (const id of ["m-deleted", "m-under-deleted", "m-recoverable", "m-gone"]) expect(askedById(id), id).toBe(1);
  });

  it("no storedFilePage refuses the read", async () => {
    mail.addMessage({ id: "m-inbox", folderId: INBOX });

    const error = await catching(directly({ noStore: true }).census());

    expect(error).toBeInstanceOf(GraphReadRefused);
    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal" });
    expect(graph.journal).toEqual([]);
  });

  it("⚠ a folder the folder listing skipped at a page boundary: its stored messages answer by id from a folder the tree does not have and are yielded with their stored versions", async () => {
    for (let n = 0; n < 100; n += 1) mail.addFolder({ id: `fld-p${String(n).padStart(3, "0")}`, displayName: `Project ${n}` });
    const skipped = mail.children()[100];
    if (skipped === undefined) throw new Error("the fake has fewer than 101 root folders");
    mail.addMessage({ id: "m-skipped", folderId: skipped.id, changeKey: "ck-new" });
    // A root folder of page 1 is moved under Inbox before page 2, so the first root of page 2 slides into page 1's range.
    graph.beforePage({ path: /^\/v1\.0\/me\/mailFolders$/, page: 2 }, () => void (mail.folder("fld-p000").parentFolderId = INBOX));

    const entries = await directly({ stored: [{ id: "m-skipped", version: `ck-old|${skipped.displayName}` }] }).census();

    expect(messageListings(skipped.id)).toBe(0);
    expect(askedById("m-skipped")).toBe(1);
    expect(entries).toEqual([entry("m-skipped", `ck-old|${skipped.displayName}`)]);
  });

  it("⚠ a stored message whose re-check answer has no string id, changeKey or parentFolderId is yielded with its stored version, not dropped", async () => {
    const answers: Record<string, Record<string, unknown>> = {
      "x-no-id": { changeKey: "ck", parentFolderId: INBOX },
      "x-no-changekey": { id: "x-no-changekey", parentFolderId: INBOX },
      "x-no-folder": { id: "x-no-folder", changeKey: "ck" },
    };
    for (const [id, body] of Object.entries(answers)) graph.failNext({ path: new RegExp(`/me/messages/${id}$`) }, { status: 200, body });
    const stored = Object.keys(answers).map((id) => ({ id, version: `old-${id}|Inbox` }));

    const entries = await directly({ stored }).census();

    expect(byId(entries)).toEqual(byId(stored.map((row) => entry(row.id, row.version))));
  });

  it("a stored message alive in a folder taken out of the pick is not yielded", async () => {
    mail.addMessage({ id: "m-inbox", folderId: INBOX });
    mail.addMessage({ id: "m-sent", folderId: SENT });

    const entries = await directly({ selection: [INBOX], stored: [{ id: "m-sent", version: "ck-m-sent|Sent Items" }] }).census();

    expect(entries).toEqual([entry("m-inbox", "ck-m-inbox|Inbox")]);
    expect(askedById("m-sent")).toBe(1);
    expect(messageListings(SENT)).toBe(0);
  });

  it("⚠ 150 stored messages absent, 140 gone and 10 alive: the 10 are yielded, the 140 are not", async () => {
    const stored = Array.from({ length: 150 }, (_, n) => ({ id: `s${String(n).padStart(3, "0")}`, version: "old|Inbox" }));
    const alive = stored.filter((_, n) => n % 15 === 7).map((row) => row.id);
    for (const id of alive) {
      mail.addMessage({ id, folderId: INBOX });
      mail.unlist(id);
    }

    const entries = await directly({ stored }).census();

    expect(byIdAsks()).toBe(150);
    expect(byId(entries)).toEqual(alive.map((id) => entry(id, `ck-${id}|Inbox`)));
  });

  it("⚠ more absent than a pass asks: the ones not asked are yielded with their stored versions", async () => {
    const stored = Array.from({ length: RECHECK_PER_PASS + 3 }, (_, n) => ({ id: `s${String(n).padStart(5, "0")}`, version: `v${n}|Inbox` }));

    const entries = await directly({ stored }).census();

    expect(byIdAsks()).toBe(RECHECK_PER_PASS);
    expect(byId(entries)).toEqual(stored.slice(RECHECK_PER_PASS).map((row) => entry(row.id, row.version)));
  }, 30_000);
});

describe("⚠ the walk's guards [spec §3 steps 1, 3]", () => {
  it("⚠ two folders, one entry damaged: the readable folder is walked and the pass is marked incomplete", async () => {
    const damaged = mail.addFolder({ id: "fld-damaged", displayName: "Damaged", raw: { displayName: undefined } });
    mail.addMessage({ id: "m-inbox", folderId: INBOX });
    mail.addMessage({ id: "m-damaged", folderId: damaged.id });
    const direct = directly();

    const entries = await direct.census();

    expect(entries).toEqual([entry("m-inbox", "ck-m-inbox|Inbox")]);
    expect(direct.session.incompleteReasons).toEqual(["a mail folder entry has no usable id, name or child count — this pass deletes nothing"]);
  });

  it("⚠ a 404 on the first folder listing throws and yields nothing", async () => {
    graph.failNext({ path: /^\/v1\.0\/me\/mailFolders$/ }, { status: 404, body: { error: { code: "ErrorItemNotFound", message: "SECRET" } } });
    mail.addMessage({ id: "m-inbox", folderId: INBOX });

    const error = await catching(directly().census());

    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal", reason: expect.stringContaining("404") });
    expect(JSON.stringify(classifyGraphError(error))).not.toContain("SECRET");
    expect(graph.count(/^\/v1\.0\/me\/mailFolders$/)).toBe(1);
    expect(messageListings(INBOX)).toBe(0);
  });

  it("⚠ a well-known folder id that is not in the tree fails the census and yields nothing", async () => {
    mail.addMessage({ id: "m-inbox", folderId: INBOX });
    // The same folder spelled another way: excluded by this id, Drafts and everything under it would be read.
    graph.failNext({ path: /^\/v1\.0\/me\/mailFolders\/drafts$/ }, { status: 200, body: { id: "FLD-DRAFTS" } });

    const error = await catching(directly().census());

    expect(error).toBeInstanceOf(GraphReadRefused);
    expect((error as Error).message).toContain("a well-known folder's id is not in the folder tree — the exclusion cannot be applied");
    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal" });
    expect(messageListings(INBOX)).toBe(0);
  });

  it("⚠ a 404 on deleteditems fails the census", async () => {
    mail.addMessage({ id: "m-inbox", folderId: INBOX });
    graph.failNext({ path: /^\/v1\.0\/me\/mailFolders\/deleteditems$/ }, { status: 404, body: { error: { code: "ErrorItemNotFound", message: "SECRET" } } });

    const error = await catching(directly().census());

    expect(error).toBeInstanceOf(GraphReadRefused);
    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal" });
    expect(messageListings(INBOX)).toBe(0);
  });

  it("⚠ every picked folder gone throws", async () => {
    mail.addMessage({ id: "m-inbox", folderId: INBOX });

    const error = await catching(directly({ selection: ["fld-gone"] }).census());

    expect(error).toBeInstanceOf(OutlookSelectionGone);
    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal" });
    expect(messageListings(INBOX)).toBe(0);
  });
});

describe("⚠ a throttle inside the census is waited out in place (trap 11)", () => {
  const PAGE_5 = { path: new RegExp(`/mailFolders/${INBOX}/messages$`), page: 5 };

  it("⚠ a 429 on messages page 5 of 8 is waited out and the census completes", async () => {
    many(7_500, INBOX);
    graph.failNext(PAGE_5, { status: 429, headers: { "Retry-After": "0.05" }, body: { error: { code: "TooManyRequests", message: "slow down" } } });

    const entries = await directly().census();

    expect(entries).toHaveLength(7_500);
    expect(messageListings(INBOX)).toBe(9);
  });

  it("⚠ a 503 with Retry-After on messages page 5 of 8, and on a re-check request, is waited out", async () => {
    many(7_500, INBOX);
    mail.addMessage({ id: "s-unlisted", folderId: INBOX });
    mail.unlist("s-unlisted");
    graph.failNext(PAGE_5, { status: 503, headers: { "Retry-After": "0.05" } });
    graph.failNext({ path: /\/me\/messages\/s-unlisted$/ }, { status: 503, headers: { "Retry-After": "0.05" } });

    const entries = await directly({ stored: [{ id: "s-unlisted", version: "old|Inbox" }] }).census();

    expect(entries).toHaveLength(7_501);
    expect(entries.find((e) => e.sourceObjectId === "s-unlisted")).toEqual(entry("s-unlisted", "ck-s-unlisted|Inbox"));
    expect(messageListings(INBOX)).toBe(9);
    expect(askedById("s-unlisted")).toBe(2);
  });
});

// ── One message ──────────────────────────────────────────────────────────────────────────────────

describe("fetchObject [spec §4]", () => {
  it("asks for a text body and the select list", async () => {
    const clients = mail.addFolder({ id: "fld-clients", displayName: "Clients", parentFolderId: INBOX });
    mail.addMessage({ id: "AAMk/1+=", folderId: clients.id, subject: "Q3 renewal", text: "Hello Ann." });

    const entity = await directly().fetchObject("AAMk/1+=");

    expect(entity).toMatchObject({ stableId: "AAMk/1+=", sourceType: "outlook_mail", kind: "message", title: "Q3 renewal" });
    expect(entity.raw).toMatchObject({ id: "AAMk/1+=", account: graph.me.id, connectionName: CONNECTION_NAME, folderPath: "Inbox/Clients", body: { kind: "text", content: "Hello Ann." } });
    const get = graph.journal.find((r) => r.path === `/v1.0/me/messages/${enc("AAMk/1+=")}`);
    expect(get?.query.get("$select")).toBe(MESSAGE_SELECT);
    expect(get?.headers.prefer).toBe('IdType="ImmutableId", outlook.body-content-type="text"');
  });

  it("lists attachments only when hasAttachments", async () => {
    mail.addMessage({ id: "m-with", folderId: INBOX, attachments: [{ name: "Renewal.pdf", contentType: "application/pdf", size: 184_320, isInline: false }] });
    mail.addMessage({ id: "m-without", folderId: INBOX });
    const direct = directly();

    const withOne = (await direct.fetchObject("m-with")).raw;
    const without = (await direct.fetchObject("m-without")).raw;

    expect(withOne.attachments).toEqual({ state: "listed", items: [{ name: "Renewal.pdf", contentType: "application/pdf", size: 184_320, inline: false }] });
    expect(without.attachments).toEqual({ state: "none", items: [] });
    expect(graph.count(/\/me\/messages\/m-with\/attachments$/)).toBe(1);
    expect(graph.count(/\/me\/messages\/m-without\/attachments$/)).toBe(0);
    expect(graph.journal.find((r) => r.path.endsWith("/attachments"))?.query.get("$select")).toBe("id,name,contentType,size,isInline");
  });

  it("a refused attachment listing lands the message as unlisted", async () => {
    mail.addMessage({ id: "m-with", folderId: INBOX, attachments: [{ name: "a.pdf", contentType: "application/pdf", size: 1, isInline: false }] });
    graph.failNext({ path: /\/attachments$/ }, { status: 400, body: { error: { code: "RequestBroker--ParseUri", message: "SECRET" } } });

    expect((await directly().fetchObject("m-with")).raw.attachments).toEqual({ state: "unlisted", items: [] });
  });

  it("a 429 on the second page of attachments ends the fetch throttled at once: no wait, no second request for that page", async () => {
    const attachments = Array.from({ length: 12 }, (_, n) => ({ name: `a${n}.pdf`, contentType: "application/pdf", size: n, isInline: false }));
    mail.addMessage({ id: "m-with", folderId: INBOX, attachments });
    graph.failNext({ path: /\/attachments$/, page: 2 }, { status: 429, headers: { "Retry-After": "30" } });

    const error = await catching(directly().fetchObject("m-with"));

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "throttled", retryAfterMs: 30_000 });
    expect(graph.count(/\/attachments$/)).toBe(2);
  });

  it("404 is itemGone", async () => {
    const error = await catching(directly().fetchObject("m-nowhere"));

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "itemGone" });
  });

  it("403 with /me answering is forbidden for that object; with /me 401 is credentialStale", async () => {
    mail.addMessage({ id: "m1", folderId: INBOX });
    const refuse = { status: 403, body: { error: { code: "ErrorAccessDenied", message: "SECRET" } } };

    graph.failNext({ path: /\/me\/messages\/m1$/ }, refuse);
    const first = await catching(directly().fetchObject("m1"));
    expect(classifyGraphError(first)).toMatchObject({ kind: "forbidden" });
    expect(graph.journal.at(-1)?.path).toBe("/v1.0/me");

    graph.failNext({ path: /\/me\/messages\/m1$/ }, refuse);
    graph.failNext({ path: /^\/v1\.0\/me$/ }, { status: 401 });
    const second = await catching(directly().fetchObject("m1"));
    expect(classifyGraphError(second)).toMatchObject({ kind: "credentialStale" });
  });

  it("⚠ a message with no usable date fails that object as unretrievable through ObjectReadFailure", async () => {
    mail.addMessage({ id: "m1", folderId: INBOX, raw: { receivedDateTime: "31/02/2026", sentDateTime: null } });

    const error = await catching(directly().fetchObject("m1"));

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
  });

  it("the folder path comes from the memo, and from a fresh tree when the memo is cold", async () => {
    const clients = mail.addFolder({ id: "fld-clients", displayName: "Clients", parentFolderId: INBOX });
    mail.addMessage({ id: "m1", folderId: clients.id });
    const direct = directly();
    await direct.census();
    const folderRequests = () => graph.count(/^\/v1\.0\/me\/mailFolders/);
    const afterCensus = folderRequests();

    expect((await direct.fetchObject("m1")).raw.folderPath).toBe("Inbox/Clients");
    expect(folderRequests()).toBe(afterCensus);

    mail.folder(clients.id).displayName = "Customers";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + MEMO_TTL_MS + 1);

    expect((await direct.fetchObject("m1")).raw.folderPath).toBe("Inbox/Customers");
    expect(folderRequests()).toBeGreaterThan(afterCensus);
  });

  it("no pathName or providerAccountId refuses the read", async () => {
    mail.addMessage({ id: "m1", folderId: INBOX });

    for (const over of [{ pathName: null }, { pathName: "" }, { account: undefined }] as const) {
      const error = await catching(directly(over).fetchObject("m1"));
      expect(error).toBeInstanceOf(GraphReadRefused);
      expect(classifyGraphError(error)).toMatchObject({ kind: "fatal" });
    }
    expect(graph.journal).toEqual([]);
  });
});

// ── Through the real runtime ─────────────────────────────────────────────────────────────────────

describe("through the real SourceRuntime", () => {
  let runtime: SourceRuntime;

  beforeEach(() => {
    const registry = new SourceRegistry();
    registry.register(defineOutlookMailSource() as SourcePlugin);
    const connections = {
      find: async () => ({
        id: CONNECTION_ID,
        vaultId: VAULT_ID,
        sourceType: "outlook_mail",
        pathName: CONNECTION_NAME,
        accountLabel: CONNECTION_NAME,
        config: {},
        state: "active",
        providerAccountId: graph.me.id,
        credentialOwnerId: null,
        connectedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      markNeedsReconnect: async () => undefined as never,
    };
    const credentials = { open: async () => sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "fake-token", refreshToken: "r" }) }) };
    const renewal = {
      renew: async () => {
        throw new CredentialRenewalNotBuilt("oauth2-refresh");
      },
    };
    let clock = Date.now();
    runtime = new SourceRuntime(
      registry,
      connections as never,
      credentials as never,
      new Exporter(),
      new InMemoryRequestBudget({ now: () => clock, sleep: async (ms) => void (clock += ms) }),
      new ExponentialBackoffRetryPolicy({ maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 5, random: () => 0 }),
      renewal as never,
      new InMemoryReadProgress(),
    );
  });

  it.each<[string, Record<string, unknown>]>([
    ["toRecipients", { toRecipients: undefined }],
    ["body", { body: undefined }],
    ["body.content", { body: { contentType: "text" } }],
    ["hasAttachments", { hasAttachments: undefined }],
  ])("⚠ a message answered without %s is skipped as retry through the runtime: nothing is exported for it, the others land", async (_part, broken) => {
    mail.addMessage({ id: "m-broken", folderId: INBOX, raw: broken });
    mail.addMessage({ id: "m-good", folderId: INBOX, subject: "Fine" });

    const outcome = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped.map((one) => [one.ref?.sourceObjectId, one.outcome.kind])).toEqual([["m-broken", "retry"]]);
    const good = (await directly().fetchObject("m-good")).raw;
    expect(outcome.files.map((file) => Buffer.from(file.content ?? []).toString("utf8"))).toEqual([renderOutlookMessage(good)]);
  });

  it("⚠ a fetch whose answer carries another id is that one message's retry, the read goes on", async () => {
    mail.addMessage({ id: "m-broken", folderId: INBOX });
    mail.addMessage({ id: "m-good", folderId: INBOX, subject: "Fine" });
    const prefer = { prefer: 'IdType="ImmutableId", outlook.body-content-type="text"' };
    const another: unknown = await (await fetch(`${graph.origin}/v1.0/me/messages/m-good?$select=${MESSAGE_SELECT}`, { headers: prefer })).json();
    graph.failNext({ path: /\/me\/messages\/m-broken$/ }, { status: 200, body: another }, 10);

    const outcome = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped.map((one) => [one.ref?.sourceObjectId, one.outcome.kind])).toEqual([["m-broken", "retry"]]);
    const good = (await directly().fetchObject("m-good")).raw;
    expect(outcome.files.map((file) => Buffer.from(file.content ?? []).toString("utf8"))).toEqual([renderOutlookMessage(good)]);
  });
});
