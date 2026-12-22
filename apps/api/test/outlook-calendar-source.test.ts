import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { stableIdToken } from "../src/modules/export/path-rules.js";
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
import type { OutlookCalendarConfig } from "../src/modules/ingestion/sources/outlook-calendar/config.js";
import { outlookCalendarExtractor } from "../src/modules/ingestion/sources/outlook-calendar/extractor.js";
import { defineOutlookCalendarSource } from "../src/modules/ingestion/sources/outlook-calendar/outlook-calendar.js";
import { EVENT_SELECT, MASTER_VERSION_QUERY } from "../src/modules/ingestion/sources/outlook-calendar/projection.js";
import { outlookSeriesVersion } from "../src/modules/ingestion/sources/outlook-calendar/version.js";
import { FetchHttpTransport, HttpResponseError, type HttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeGraph, startFakeGraph } from "./support/fake-graph.js";
import { type FakeCalendar, type FakeException, fakeCalendar } from "./support/fake-graph-calendar.js";
import { readObjectsStoring, readStoring } from "./support/stored-read.js";

/**
 * **Outlook Calendar — the census, the one-event fetch, and both through the real `SourceRuntime` — against the fake
 * Graph**. The census is driven directly with a stub `storedFilePage` (the runtime without
 * a database has none).
 */

const graphTarget = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("./support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "graph.microsoft.com", graphTarget) };
});

const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000c801";
const VAULT_ID = "018f5b3c-0000-7000-8000-00000000c802";
const CONNECTION_NAME = "Outlook Calendar 1";
const scope = { vaultId: VAULT_ID } as never;
const TEXT_BODY = 'IdType="ImmutableId", outlook.body-content-type="text"';
const NOT_FOUND = { status: 404, body: { error: { code: "ErrorItemNotFound", message: "SECRET" } } };
const ACCESS_DENIED = { status: 403, body: { error: { code: "ErrorAccessDenied", message: "SECRET" } } };
const DAMAGED_CALENDAR = "a calendar has no usable id or name — this pass deletes nothing";
const DAMAGED_LISTING = "a calendar listing named an event with no usable id, changeKey or type — it cannot be addressed";
const UNVERSIONED_SERIES = "a series master answered without usable exceptions or cancellations — it cannot be versioned";

let graph: FakeGraph;
let calendar: FakeCalendar;

beforeEach(async () => {
  graph = await startFakeGraph();
  graphTarget.host = graph.host;
  calendar = fakeCalendar(graph);
});

afterEach(async () => {
  vi.useRealTimers();
  graphTarget.host = "";
  await graph.close();
});

// ── Harness ──────────────────────────────────────────────────────────────────────────────────────

type Stored = { readonly id: string; readonly version: string | null };

function storedPageOver(rows: readonly Stored[]): NonNullable<ExtractorContext<OutlookCalendarConfig>["storedFilePage"]> {
  return async (query) => {
    const files = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1)).filter(() => query.kinds === undefined || query.kinds.includes("event"));
    const from = query.after === undefined ? 0 : Number(query.after);
    const page = files.slice(from, from + query.limit);
    return {
      files: page.map((row) => ({ sourceObjectId: row.id, kind: "event", sourceVersion: row.version, path: "p", contentHash: "h", sizeBytes: 1, unretrievableCode: null })),
      next: from + page.length < files.length ? String(from + page.length) : undefined,
    };
  };
}

interface Over {
  readonly selection?: readonly string[];
  readonly stored?: readonly Stored[];
  readonly wrap?: (http: HttpTransport) => HttpTransport;
}

function directly(over: Over = {}) {
  const extractor = outlookCalendarExtractor();
  const http = new FetchHttpTransport({ allowedHosts: [GRAPH_API_HOST], authorize: tokenAuthorizer(outlookAuthKind("Calendars.Read"), "fake-token") });
  const session = new RuntimeSourceSession({
    sourceType: "outlook_calendar",
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: over.wrap === undefined ? http : over.wrap(http),
  });
  const context: ExtractorContext<OutlookCalendarConfig> = {
    config: { selection: [...(over.selection ?? [])] },
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: CONNECTION_NAME,
    mode: "full",
    providerAccountId: graph.me.id,
    storedFilePage: storedPageOver(over.stored ?? []),
  };
  const census = async (): Promise<CensusEntry[]> => {
    const entries: CensusEntry[] = [];
    for await (const entry of (await extractor.census(session, context)) ?? []) entries.push(entry);
    return entries;
  };
  const fetchObject = (sourceObjectId: string) => extractor.fetchObject(session, context, { sourceObjectId, kind: "event" });
  return { session, census, fetchObject };
}

const entry = (sourceObjectId: string, version: string): CensusEntry => ({ sourceObjectId, kind: "event", version });
const byId = (entries: readonly CensusEntry[]) => [...entries].sort((a, b) => (a.sourceObjectId < b.sourceObjectId ? -1 : 1));
const enc = encodeURIComponent;
const eventPath = (calendarId: string, eventId: string) => `/v1.0/me/calendars/${enc(calendarId)}/events/${enc(eventId)}`;
const requestsTo = (path: string) => graph.journal.filter((request) => request.path === path);
const headAsks = (calendarId: string, eventId: string) => requestsTo(eventPath(calendarId, eventId)).filter((r) => r.query.get("$select") === "id,changeKey,type").length;
const versionAsks = (calendarId: string, eventId: string) => requestsTo(eventPath(calendarId, eventId)).filter((r) => r.query.get("$expand") === "exceptionOccurrences").length;
const eventRequests = () => graph.journal.filter((request) => /\/events\/[^/]+$/.test(request.path));
const catching = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (cause: unknown) => cause);
const series = (changeKey: string, calendarName: string, exceptions: readonly FakeException[] = [], cancelled: readonly string[] = []) =>
  outlookSeriesVersion({ changeKey, exceptions: exceptions.map((x) => ({ id: x.id, changeKey: x.changeKey })), cancelled, calendarName });
const anException = (id: string, changeKey = `ck-${id}`): FakeException => ({ id, changeKey, subject: `Moved ${id}`, originalStart: "2026-11-10T09:00:00Z" });
const graphAnswer = async (path: string, prefer = 'IdType="ImmutableId"'): Promise<Record<string, unknown>> =>
  (await (await fetch(`${graph.origin}${path}`, { headers: { prefer } })).json()) as Record<string, unknown>;

// ── The census ───────────────────────────────────────────────────────────────────────────────────

describe("the census [spec §6 steps 1–3]", () => {
  it("lists every calendar and yields singles and masters, ignoring occurrences and exceptions", async () => {
    // Graph ids are base64 and may carry `/`, `+` and `=`: every id in a path is encoded.
    calendar.addCalendar({ id: "AAMk/cal+1=", name: "Calendar" });
    calendar.addCalendar({ id: "cal-team", name: "Team" });
    calendar.addEvent({ id: "AAMk/ev+1=", calendarId: "AAMk/cal+1=", changeKey: "ck1" });
    const exception = anException("x1");
    calendar.addEvent({ id: "m1", calendarId: "cal-team", type: "seriesMaster", changeKey: "ck-m1", exceptions: [exception], cancelled: ["2026-11-17"] });
    calendar.addEvent({ id: "occ1", calendarId: "cal-team", type: "occurrence" });
    calendar.addEvent({ id: "exc1", calendarId: "cal-team", type: "exception" });

    const entries = await directly().census();

    expect(byId(entries)).toEqual(byId([entry("AAMk/cal+1=~AAMk/ev+1=", "ck1|Calendar"), entry("cal-team~m1", series("ck-m1", "Team", [exception], ["OID.m1.2026-11-17"]))]));
    for (const request of graph.journal) expect(request.headers.prefer, request.path).toContain('IdType="ImmutableId"');
    expect(requestsTo("/v1.0/me/calendars").map((r) => r.query.get("$select"))).toEqual(["id,name,owner,isDefaultCalendar"]);
    const events = requestsTo(`/v1.0/me/calendars/${enc("AAMk/cal+1=")}/events`);
    expect(events.map((r) => [r.query.get("$select"), r.query.get("$top")])).toEqual([["id,changeKey,type", "100"]]);
    expect(requestsTo(eventPath("cal-team", "m1")).map((r) => [r.query.get("$select"), r.query.get("$expand")])).toEqual([
      ["id,changeKey,exceptionOccurrences,cancelledOccurrences", "exceptionOccurrences"],
    ]);
    expect(requestsTo(eventPath("cal-team", "occ1")).length + requestsTo(eventPath("cal-team", "exc1")).length).toBe(0);
  });

  it("the census asks /me/calendars with $top=100: one page, so no calendar shifts between pages during a pass", async () => {
    for (let n = 0; n < 12; n += 1) calendar.addCalendar({ id: `cal-${String(n).padStart(2, "0")}`, name: `Calendar ${n}` });

    await directly().census();

    expect(requestsTo("/v1.0/me/calendars").map((r) => [r.query.get("$top"), r.query.has("$skip")])).toEqual([["100", false]]);
  });

  it("⚠ a calendar asked by id that answers another id is not read and marks the pass incomplete", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-hidden", name: "Hidden", unlisted: true });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });
    calendar.addEvent({ id: "e-h", calendarId: "cal-hidden" });
    // As a picked `..` might: `/me/calendars/..` is `/me/`, which answers with the user's id.
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-hidden$/ }, { status: 200, body: { id: "cal-a", name: "Calendar" } });
    const direct = directly({ selection: ["cal-a", "cal-hidden"] });

    expect(await direct.census()).toEqual([entry("cal-a~e-a", "ck-e-a|Calendar")]);
    expect(direct.session.incompleteReasons).toEqual([DAMAGED_CALENDAR]);
    expect(graph.journal.filter((r) => r.path.startsWith("/v1.0/me/calendars/cal-hidden/events"))).toEqual([]);
  });

  it("a picked calendar absent from the listing whose by-id request answers 403 or 404 is left out like a refused listing", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-locked", name: "Locked", unlisted: true });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });
    calendar.addEvent({ id: "e-locked", calendarId: "cal-locked" });
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-locked$/ }, ACCESS_DENIED);
    const stored = [{ id: "cal-locked~e-locked", version: "ck-e-locked|Locked" }, { id: "cal-gone~e-gone", version: "ck|Gone" }];
    const direct = directly({ selection: ["cal-a", "cal-locked", "cal-gone"], stored });

    const entries = await direct.census();

    expect(entries).toEqual([entry("cal-a~e-a", "ck-e-a|Calendar")]);
    expect(requestsTo("/v1.0/me/calendars/cal-locked").map((r) => r.query.get("$select"))).toEqual(["id,name"]);
    expect(requestsTo("/v1.0/me/calendars/cal-gone")).toHaveLength(1);
    expect(graph.journal.filter((r) => /\/calendars\/cal-(locked|gone)\/events/.test(r.path))).toEqual([]);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("⚠ with an empty pick, a calendar the listing did not show but which still answers by id is read: its stored events stay", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-hidden", name: "Shared Team", unlisted: true });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });
    calendar.addEvent({ id: "e-h1", calendarId: "cal-hidden" });
    calendar.addEvent({ id: "e-h2", calendarId: "cal-hidden" });
    const stored = [{ id: "cal-hidden~e-h1", version: "ck-e-h1|Shared Team" }, { id: "cal-hidden~e-h2", version: "ck-e-h2|Shared Team" }];
    const direct = directly({ stored });

    const entries = await direct.census();

    expect(byId(entries)).toEqual(byId([entry("cal-a~e-a", "ck-e-a|Calendar"), ...stored.map((row) => entry(row.id, row.version))]));
    expect(requestsTo("/v1.0/me/calendars/cal-hidden").map((r) => r.query.get("$select"))).toEqual(["id,name"]);
    expect(requestsTo("/v1.0/me/calendars/cal-a")).toEqual([]);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("with an empty pick, a stored calendar that answers 404 by id is left out", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });
    const direct = directly({ stored: [{ id: "cal-gone~e-g1", version: "ck|Gone" }, { id: "cal-gone~e-g2", version: "ck|Gone" }] });

    const entries = await direct.census();

    expect(entries).toEqual([entry("cal-a~e-a", "ck-e-a|Calendar")]);
    expect(requestsTo("/v1.0/me/calendars/cal-gone")).toHaveLength(1);
    expect(graph.journal.filter((r) => r.path.startsWith("/v1.0/me/calendars/cal-gone/"))).toEqual([]);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("⚠ a calendar, listed or asked by id, without a string name is not read and marks the pass incomplete", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-nameless", name: "unused", raw: { name: undefined } });
    calendar.addCalendar({ id: "cal-hidden", name: "unused", unlisted: true, raw: { name: null } });
    for (const calendarId of ["cal-a", "cal-nameless", "cal-hidden"]) calendar.addEvent({ id: `e-${calendarId}`, calendarId });
    const everyListed = directly();
    const picked = directly({ selection: ["cal-a", "cal-nameless", "cal-hidden"] });

    expect(await everyListed.census()).toEqual([entry("cal-a~e-cal-a", "ck-e-cal-a|Calendar")]);
    expect(everyListed.session.incompleteReasons).toEqual([DAMAGED_CALENDAR]);
    expect(await picked.census()).toEqual([entry("cal-a~e-cal-a", "ck-e-cal-a|Calendar")]);
    expect(picked.session.incompleteReasons).toEqual([DAMAGED_CALENDAR, DAMAGED_CALENDAR]);
    expect(requestsTo("/v1.0/me/calendars/cal-hidden")).toHaveLength(1);
    expect(graph.journal.filter((r) => /\/calendars\/cal-(nameless|hidden)\/events/.test(r.path))).toEqual([]);
  });

  it("⚠ one calendar refused and the other without a usable name: the read throws and yields nothing", async () => {
    calendar.addCalendar({ id: "cal-refused", name: "Shared", refused: true });
    calendar.addCalendar({ id: "cal-nameless", name: "unused", raw: { name: 42 } });
    calendar.addEvent({ id: "e1", calendarId: "cal-nameless" });

    const error = await catching(directly().census());

    expect(error).toBeInstanceOf(GraphReadRefused);
    expect((error as Error).message).toContain("no calendar of this account can be read");
    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal" });
  });

  it("⚠ a listed event without a string id or changeKey, or with a type none of the four, is not yielded and marks the pass incomplete", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "e-no-id", calendarId: "cal-a", raw: { id: undefined } });
    calendar.addEvent({ id: "e-no-changekey", calendarId: "cal-a", raw: { changeKey: null } });
    calendar.addEvent({ id: "e-odd-type", calendarId: "cal-a", raw: { type: "meeting" } });
    calendar.addEvent({ id: "e-good", calendarId: "cal-a" });
    const direct = directly();

    expect(await direct.census()).toEqual([entry("cal-a~e-good", "ck-e-good|Calendar")]);
    expect(direct.session.incompleteReasons).toEqual([DAMAGED_LISTING, DAMAGED_LISTING, DAMAGED_LISTING]);
  });

  it("⚠ a master whose exception changed while its changeKey stood still gets a new version; an untouched master keeps its version", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    const changing = anException("x1", "ck-x1-v1");
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", changeKey: "ck-m1", exceptions: [changing] });
    calendar.addEvent({ id: "m2", calendarId: "cal-a", type: "seriesMaster", changeKey: "ck-m2", exceptions: [anException("x2")] });
    const direct = directly();
    const versionOf = (entries: readonly CensusEntry[], id: string) => entries.find((e) => e.sourceObjectId === id)?.version;

    const before = await direct.census();
    changing.changeKey = "ck-x1-v2";
    const after = await direct.census();

    expect(calendar.event("m1").changeKey).toBe("ck-m1");
    expect(versionOf(after, "cal-a~m1")).not.toBe(versionOf(before, "cal-a~m1"));
    expect(versionOf(after, "cal-a~m1")).toBe(series("ck-m1", "Calendar", [changing]));
    expect(versionOf(after, "cal-a~m2")).toBe(versionOf(before, "cal-a~m2"));
  });

  it("asks at most four masters at once", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    for (let n = 0; n < 10; n += 1) calendar.addEvent({ id: `m${n}`, calendarId: "cal-a", type: "seriesMaster" });
    let inFlight = 0;
    let most = 0;
    const wrap = (http: HttpTransport): HttpTransport => ({
      send: async (request) => {
        if (!request.url.includes("$expand=exceptionOccurrences")) return http.send(request);
        inFlight += 1;
        most = Math.max(most, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return await http.send(request);
        } finally {
          inFlight -= 1;
        }
      },
    });

    const entries = await directly({ wrap }).census();

    expect(entries).toHaveLength(10);
    expect(most).toBe(4);
  });

  it("a master gone between the listing and the version request is not yielded", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster" });
    calendar.addEvent({ id: "e1", calendarId: "cal-a" });
    graph.failNext({ path: /\/events\/m1$/ }, NOT_FOUND);
    const direct = directly();

    expect(await direct.census()).toEqual([entry("cal-a~e1", "ck-e1|Calendar")]);
    expect(versionAsks("cal-a", "m1")).toBe(1);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("⚠ with nothing picked, a calendar listing entry without a string id marks the pass incomplete", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-idless", name: "No id", raw: { id: undefined } });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });
    const direct = directly();

    expect(await direct.census()).toEqual([entry("cal-a~e-a", "ck-e-a|Calendar")]);
    expect(direct.session.incompleteReasons).toEqual([DAMAGED_CALENDAR]);
  });

  it("a 429 on a calendar asked by id and on the second page of an events listing is waited out", async () => {
    calendar.addCalendar({ id: "cal-hidden", name: "Hidden", unlisted: true });
    for (let n = 0; n < 101; n += 1) calendar.addEvent({ id: `e${String(n).padStart(3, "0")}`, calendarId: "cal-hidden" });
    const throttled = { status: 429, headers: { "Retry-After": "0.05" }, body: { error: { code: "TooManyRequests", message: "slow down" } } };
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-hidden$/ }, throttled);
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-hidden\/events$/, page: 2 }, throttled);

    const entries = await directly({ selection: ["cal-hidden"] }).census();

    expect(entries).toHaveLength(101);
    expect(requestsTo("/v1.0/me/calendars/cal-hidden")).toHaveLength(2);
    expect(requestsTo("/v1.0/me/calendars/cal-hidden/events").map((r) => r.query.get("$skip"))).toEqual([null, "100", "100"]);
  });

  it("⚠ a version answer without the exceptionOccurrences array names no entry for that master and marks the pass incomplete", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m-bare", calendarId: "cal-a", type: "seriesMaster" });
    calendar.addEvent({ id: "m-keyless", calendarId: "cal-a", type: "seriesMaster" });
    calendar.addEvent({ id: "e1", calendarId: "cal-a" });
    graph.failNext({ path: /\/events\/m-bare$/ }, { status: 200, body: { id: "m-bare", changeKey: "ck-m-bare", cancelledOccurrences: [] } });
    // An exception without its changeKey cannot be versioned either.
    graph.failNext({ path: /\/events\/m-keyless$/ }, { status: 200, body: { id: "m-keyless", changeKey: "ck", exceptionOccurrences: [{ id: "x1" }], cancelledOccurrences: [] } });
    const direct = directly();

    expect(await direct.census()).toEqual([entry("cal-a~e1", "ck-e1|Calendar")]);
    expect(direct.session.incompleteReasons).toEqual([UNVERSIONED_SERIES, UNVERSIONED_SERIES]);
  });

  it("⚠ a version answer for another id or with exceptionOccurrences@odata.nextLink names no entry and marks the pass incomplete", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m-foreign", calendarId: "cal-a", type: "seriesMaster" });
    calendar.addEvent({ id: "m-truncated", calendarId: "cal-a", type: "seriesMaster", exceptions: [anException("x1")] });
    calendar.addEvent({ id: "e1", calendarId: "cal-a" });
    graph.failNext({ path: /\/events\/m-foreign$/ }, { status: 200, body: { id: "m-other", changeKey: "ck", exceptionOccurrences: [], cancelledOccurrences: [] } });
    // Truncated exceptions: the array alone would version a series some of whose changes it never saw.
    const truncated = await graphAnswer(`${eventPath("cal-a", "m-truncated")}?${MASTER_VERSION_QUERY}`);
    graph.failNext({ path: /\/events\/m-truncated$/ }, { status: 200, body: { ...truncated, "exceptionOccurrences@odata.nextLink": `https://graph.microsoft.com${eventPath("cal-a", "m-truncated")}/exceptionOccurrences?$skip=1` } });
    const direct = directly();

    expect(await direct.census()).toEqual([entry("cal-a~e1", "ck-e1|Calendar")]);
    expect(direct.session.incompleteReasons).toEqual([UNVERSIONED_SERIES, UNVERSIONED_SERIES]);
  });

  it("a version answer without cancelledOccurrences names the same version as one with []", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", exceptions: [anException("x1")] });
    const direct = directly();
    const withEmpty = await direct.census();
    const answer = await graphAnswer(`${eventPath("cal-a", "m1")}?${MASTER_VERSION_QUERY}`);
    expect(answer.cancelledOccurrences).toEqual([]);
    graph.failNext({ path: /\/events\/m1$/ }, { status: 200, body: Object.fromEntries(Object.entries(answer).filter(([key]) => key !== "cancelledOccurrences")) });

    const withoutKey = await direct.census();

    expect(withoutKey).toEqual(withEmpty);
    expect(direct.session.incompleteReasons).toEqual([]);
  });
});

describe("⚠ a calendar that cannot be read [spec §6 step 3]", () => {
  it("a calendar whose events answer 403 or 404 is left out and the others are read", async () => {
    calendar.addCalendar({ id: "cal-refused", name: "Shared", refused: true });
    calendar.addCalendar({ id: "cal-vanishing", name: "Old" });
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    for (const calendarId of ["cal-refused", "cal-vanishing", "cal-a"]) calendar.addEvent({ id: `e-${calendarId}`, calendarId });
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-vanishing\/events$/ }, NOT_FOUND);
    const direct = directly();

    expect(await direct.census()).toEqual([entry("cal-a~e-cal-a", "ck-e-cal-a|Calendar")]);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("⚠ a 403 on the second page of an events listing drops the first page's events too: the calendar is left out", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-b", name: "Team" });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });
    for (let n = 0; n < 101; n += 1) calendar.addEvent({ id: `e${String(n).padStart(3, "0")}`, calendarId: "cal-b" });
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-b\/events$/, page: 2 }, ACCESS_DENIED);
    const direct = directly({ stored: [{ id: "cal-b~e000", version: "ck-e000|Team" }] });

    expect(await direct.census()).toEqual([entry("cal-a~e-a", "ck-e-a|Calendar")]);
    expect(requestsTo("/v1.0/me/calendars/cal-b/events")).toHaveLength(2);
    expect(requestsTo(eventPath("cal-b", "e000"))).toEqual([]);
    expect(direct.session.incompleteReasons).toEqual([]);
  });

  it("⚠ every calendar refused throws and yields nothing", async () => {
    calendar.addCalendar({ id: "cal-refused", name: "Shared", refused: true });
    calendar.addCalendar({ id: "cal-vanishing", name: "Old" });
    calendar.addEvent({ id: "m1", calendarId: "cal-vanishing", type: "seriesMaster" });
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-vanishing\/events$/ }, NOT_FOUND);

    const error = await catching(directly({ stored: [{ id: "cal-refused~e1", version: "ck|Shared" }] }).census());

    expect(error).toBeInstanceOf(GraphReadRefused);
    expect((error as Error).message).toContain("no calendar of this account can be read");
    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal" });
    expect(eventRequests()).toEqual([]);
  });

  it("⚠ a 404 on /me/calendars throws", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    graph.failNext({ path: /^\/v1\.0\/me\/calendars$/ }, NOT_FOUND);

    const error = await catching(directly().census());

    expect(classifyGraphError(error)).toMatchObject({ kind: "fatal", reason: expect.stringContaining("404") });
    expect(JSON.stringify(classifyGraphError(error))).not.toContain("SECRET");
    expect(graph.journal.filter((r) => r.path.includes("/events"))).toEqual([]);
  });

  it("a 500 on one calendar's listing throws", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-b", name: "Team" });
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-b\/events$/ }, { status: 500 });

    const error = await catching(directly().census());

    expect(error).toBeInstanceOf(HttpResponseError);
    expect(classifyGraphError(error)).toMatchObject({ kind: "retry" });
  });
});

describe("⚠ the re-check of stored events the listings did not name [spec §6 step 4]", () => {
  it("⚠ a stored event the listing skipped is asked by id and yielded", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "s1", calendarId: "cal-a", changeKey: "ck-s1" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", changeKey: "ck-m1" });
    calendar.unlist("s1");
    calendar.unlist("m1");
    const stored = [{ id: "cal-a~s1", version: "old|Calendar" }, { id: "cal-a~m1", version: "old" }, { id: "cal-a~gone", version: "old|Calendar" }];

    const entries = await directly({ stored }).census();

    expect(byId(entries)).toEqual(byId([entry("cal-a~s1", "ck-s1|Calendar"), entry("cal-a~m1", series("ck-m1", "Calendar"))]));
    expect([headAsks("cal-a", "s1"), headAsks("cal-a", "m1"), versionAsks("cal-a", "m1"), headAsks("cal-a", "gone")]).toEqual([1, 1, 1, 1]);
  });

  it("a 429, and a 503 with Retry-After, on a version request and on a re-check request are waited out", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", changeKey: "ck-m1" });
    calendar.addEvent({ id: "s1", calendarId: "cal-a", changeKey: "ck-s1" });
    calendar.unlist("s1");
    for (const path of [/\/events\/m1$/, /\/events\/s1$/]) {
      graph.failNext({ path }, { status: 429, headers: { "Retry-After": "0.05" }, body: { error: { code: "TooManyRequests", message: "slow down" } } });
      graph.failNext({ path }, { status: 503, headers: { "Retry-After": "0.05" } });
    }

    const entries = await directly({ stored: [{ id: "cal-a~s1", version: "old|Calendar" }] }).census();

    expect(byId(entries)).toEqual(byId([entry("cal-a~m1", series("ck-m1", "Calendar")), entry("cal-a~s1", "ck-s1|Calendar")]));
    expect(versionAsks("cal-a", "m1")).toBe(3);
    expect(headAsks("cal-a", "s1")).toBe(3);
  });

  it("⚠ stored events of a calendar taken out of the pick are not asked by id and not yielded, though they still answer", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-b", name: "Team" });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });
    calendar.addEvent({ id: "e-b", calendarId: "cal-b" });
    // With them: an event of a calendar gone from the account, and an id this Source could not have made.
    const stored = [{ id: "cal-b~e-b", version: "ck-e-b|Team" }, { id: "cal-vanished~e-v", version: "ck|Old" }, { id: "no-tilde", version: "ck|Old" }];

    const entries = await directly({ selection: ["cal-a"], stored }).census();

    expect(entries).toEqual([entry("cal-a~e-a", "ck-e-a|Calendar")]);
    expect(graph.journal.filter((r) => r.path.startsWith("/v1.0/me/calendars/cal-b") || r.path.includes("cal-vanished"))).toEqual([]);
    expect(eventRequests()).toEqual([]);
    expect((await graphAnswer(`${eventPath("cal-b", "e-b")}?$select=id`)).id).toBe("e-b");
  });

  it("⚠ stored events of a calendar whose listing answers 403 are not asked: the 403 they would answer never fails the pass", async () => {
    calendar.addCalendar({ id: "cal-refused", name: "Shared", refused: true });
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "e-r", calendarId: "cal-refused" });
    calendar.addEvent({ id: "e-a", calendarId: "cal-a" });

    const entries = await directly({ stored: [{ id: "cal-refused~e-r", version: "ck-e-r|Shared" }] }).census();

    expect(entries).toEqual([entry("cal-a~e-a", "ck-e-a|Calendar")]);
    expect(requestsTo(eventPath("cal-refused", "e-r"))).toEqual([]);
  });

  it("⚠ an event moved to another calendar leaves its old path even when Graph answers it under the old calendar", async () => {
    calendar.anyCalendarById = true;
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addCalendar({ id: "cal-b", name: "Team" });
    calendar.addEvent({ id: "e1", calendarId: "cal-b", changeKey: "ck-e1" });
    // A master listed under its own calendar whose answers by id stay unusable: it keeps its stored row.
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster" });
    graph.failNext({ path: /\/events\/m1$/ }, { status: 200, body: { id: "m1", changeKey: "ck-m1", cancelledOccurrences: [] } }, 2);
    const stored = [{ id: "cal-a~e1", version: "ck-e1|Calendar" }, { id: "cal-a~m1", version: "old" }];

    const entries = await directly({ stored }).census();

    expect(byId(entries)).toEqual(byId([entry("cal-b~e1", "ck-e1|Team"), entry("cal-a~m1", "old")]));
    expect(headAsks("cal-a", "e1")).toBe(0);
    // The premise: asked under the old calendar, it would have answered.
    expect((await graphAnswer(`${eventPath("cal-a", "e1")}?$select=id`)).id).toBe("e1");
  });

  it("a stored event whose re-check answer is an occurrence or exception is not named", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "occ1", calendarId: "cal-a", type: "occurrence" });
    calendar.addEvent({ id: "exc1", calendarId: "cal-a", type: "exception" });
    const stored = [{ id: "cal-a~occ1", version: "old|Calendar" }, { id: "cal-a~exc1", version: "old|Calendar" }];

    const entries = await directly({ stored }).census();

    expect(entries).toEqual([]);
    expect([headAsks("cal-a", "occ1"), headAsks("cal-a", "exc1")]).toEqual([1, 1]);
  });

  it("⚠ a stored event whose re-check answer has no string changeKey or a type none of the four is yielded with its stored version, not dropped", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    const answers: Record<string, Record<string, unknown>> = {
      "x-no-id": { changeKey: "ck", type: "singleInstance" },
      "x-no-changekey": { id: "x-no-changekey", type: "singleInstance" },
      "x-odd-type": { id: "x-odd-type", changeKey: "ck", type: "meeting" },
    };
    for (const [id, body] of Object.entries(answers)) graph.failNext({ path: new RegExp(`/events/${id}$`) }, { status: 200, body });
    const stored = Object.keys(answers).map((id) => ({ id: `cal-a~${id}`, version: `old-${id}|Calendar` }));

    const entries = await directly({ stored }).census();

    expect(byId(entries)).toEqual(byId(stored.map((row) => entry(row.id, row.version))));
  });
});

describe("⚠ the fake answers only what was asked", () => {
  it("⚠ a master asked without $expand, or without exceptionOccurrences in $select, carries no exceptions; without cancelledOccurrences in $select, no such key", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", exceptions: [anException("x1")], cancelled: ["2026-11-17"] });
    const ask = (query: string) => graphAnswer(`${eventPath("cal-a", "m1")}?${query}`);

    const documented = await ask(MASTER_VERSION_QUERY);
    const noExpand = await ask("$select=id,changeKey,exceptionOccurrences,cancelledOccurrences");
    const notSelected = await ask("$select=id,changeKey,cancelledOccurrences&$expand=exceptionOccurrences");
    const nested = await ask("$select=id,changeKey,exceptionOccurrences&$expand=exceptionOccurrences($select=id,changeKey)");
    const noCancelled = await ask("$select=id,changeKey,exceptionOccurrences&$expand=exceptionOccurrences");

    expect(documented.exceptionOccurrences).toEqual([{ "@odata.etag": 'W/"ck-x1"', id: "x1", changeKey: "ck-x1" }]);
    expect(documented.cancelledOccurrences).toEqual(["OID.m1.2026-11-17"]);
    for (const answer of [noExpand, notSelected, nested]) expect(answer).not.toHaveProperty("exceptionOccurrences");
    expect(noCancelled).not.toHaveProperty("cancelledOccurrences");
    expect(noCancelled.exceptionOccurrences).toHaveLength(1);
  });
});

// ── One event ────────────────────────────────────────────────────────────────────────────────────

describe("fetchObject [spec §6]", () => {
  it("a master is read with its exceptions and cancelled occurrences; a single with one request", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", subject: "Weekly", exceptions: [anException("x1")], cancelled: ["2026-11-17"] });
    calendar.addEvent({ id: "s1", calendarId: "cal-a", subject: "One-off" });
    const direct = directly();

    const master = await direct.fetchObject("cal-a~m1");
    const single = await direct.fetchObject("cal-a~s1");

    expect(master).toMatchObject({ stableId: "cal-a~m1", sourceType: "outlook_calendar", kind: "event", title: "Weekly" });
    expect(master.raw).toMatchObject({ id: "cal-a~m1", account: graph.me.id, connectionName: CONNECTION_NAME, calendar: { id: "cal-a", name: "Calendar" }, recurring: true, cancelled: ["OID.m1.2026-11-17"] });
    expect(master.raw.exceptions).toMatchObject([{ subject: "Moved x1", originalStart: "2026-11-10T09:00:00.000Z", body: { kind: "text", content: "Body of x1" } }]);
    expect(single.raw).toMatchObject({ id: "cal-a~s1", recurring: false, exceptions: [], cancelled: [], event: { subject: "One-off", body: { kind: "text", content: "Body of s1" } } });
    const masterRequests = requestsTo(eventPath("cal-a", "m1"));
    const singleRequests = requestsTo(eventPath("cal-a", "s1"));
    expect([masterRequests.length, singleRequests.length]).toEqual([2, 1]);
    for (const request of [...masterRequests, ...singleRequests]) expect(request.headers.prefer).toBe(TEXT_BODY);
  });

  it("the master's second request names exceptionOccurrences in $select and in $expand and nests no $select", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", exceptions: [anException("x1")] });

    await directly().fetchObject("cal-a~m1");

    const [first, second] = requestsTo(eventPath("cal-a", "m1"));
    expect([first?.query.get("$select"), first?.query.has("$expand")]).toEqual([EVENT_SELECT, false]);
    expect([second?.query.get("$select"), second?.query.get("$expand")]).toEqual([`${EVENT_SELECT},exceptionOccurrences,cancelledOccurrences`, "exceptionOccurrences"]);
  });

  it("an unparseable id is itemGone", async () => {
    for (const id of ["no-tilde", "~e1", "cal-a~"]) {
      const error = await catching(directly().fetchObject(id));
      expect(error, id).toBeInstanceOf(ObjectReadFailure);
      expect(classifyGraphError(error), id).toMatchObject({ kind: "itemGone" });
    }
    expect(graph.journal).toEqual([]);
  });

  it("404 is itemGone", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "e1", calendarId: "cal-a" });

    const event = await catching(directly().fetchObject("cal-a~nowhere"));
    // The event answers and its calendar is gone (a cold memo asks it): the event is gone with it.
    graph.failNext({ path: /^\/v1\.0\/me\/calendars\/cal-a$/ }, NOT_FOUND);
    const calendarGone = await catching(directly().fetchObject("cal-a~e1"));

    for (const error of [event, calendarGone]) {
      expect(error).toBeInstanceOf(ObjectReadFailure);
      expect(classifyGraphError(error)).toMatchObject({ kind: "itemGone" });
    }
  });

  it("403 with /me answering is forbidden", async () => {
    calendar.addCalendar({ id: "cal-refused", name: "Shared", refused: true });
    calendar.addEvent({ id: "e1", calendarId: "cal-refused" });

    const error = await catching(directly().fetchObject("cal-refused~e1"));

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "forbidden" });
    expect(graph.journal.at(-1)?.path).toBe("/v1.0/me");
  });

  it("a calendar name comes from the memo, and from the calendar when the memo is cold", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "e1", calendarId: "cal-a" });
    const direct = directly();
    await direct.census();
    const calendarRequests = () => graph.count(/^\/v1\.0\/me\/calendars(\/[^/]+)?$/);
    const afterCensus = calendarRequests();

    expect((await direct.fetchObject("cal-a~e1")).raw.calendar).toEqual({ id: "cal-a", name: "Calendar" });
    expect(calendarRequests()).toBe(afterCensus);

    calendar.calendar("cal-a").name = "Renamed";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + MEMO_TTL_MS + 1);

    expect((await direct.fetchObject("cal-a~e1")).raw.calendar).toEqual({ id: "cal-a", name: "Renamed" });
    expect(requestsTo("/v1.0/me/calendars/cal-a").map((r) => r.query.get("$select"))).toEqual(["id,name"]);
  });

  it("⚠ a fetched event whose id is not the asked id is that event's retry", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "e-broken", calendarId: "cal-a" });
    calendar.addEvent({ id: "e-good", calendarId: "cal-a" });
    const another = await graphAnswer(`${eventPath("cal-a", "e-good")}?$select=${EVENT_SELECT}`, TEXT_BODY);
    graph.failNext({ path: /\/events\/e-broken$/ }, { status: 200, body: another });

    const error = await catching(directly().fetchObject("cal-a~e-broken"));

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "retry", reason: expect.stringContaining("without its id") });
  });

  it("⚠ a master's second fetch answering another id is that event's retry", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster" });
    calendar.addEvent({ id: "m2", calendarId: "cal-a", type: "seriesMaster", exceptions: [anException("x2")] });
    const own = await graphAnswer(`${eventPath("cal-a", "m1")}?$select=${EVENT_SELECT}`, TEXT_BODY);
    const another = await graphAnswer(`${eventPath("cal-a", "m2")}?$select=${EVENT_SELECT},exceptionOccurrences,cancelledOccurrences&$expand=exceptionOccurrences`, TEXT_BODY);
    graph.failNext({ path: /\/events\/m1$/ }, { status: 200, body: own });
    graph.failNext({ path: /\/events\/m1$/ }, { status: 200, body: another });
    const mark = graph.journal.length;

    const error = await catching(directly().fetchObject("cal-a~m1"));

    expect(graph.journal.slice(mark).map((r) => r.path)).toEqual([eventPath("cal-a", "m1"), eventPath("cal-a", "m1")]);
    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "retry", reason: expect.stringContaining("without its id") });
  });

  it("⚠ a master's second fetch carrying exceptionOccurrences@odata.nextLink is that event's retry", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar" });
    calendar.addEvent({ id: "m1", calendarId: "cal-a", type: "seriesMaster", exceptions: [anException("x1")] });
    const own = await graphAnswer(`${eventPath("cal-a", "m1")}?$select=${EVENT_SELECT}`, TEXT_BODY);
    const second = await graphAnswer(`${eventPath("cal-a", "m1")}?$select=${EVENT_SELECT},exceptionOccurrences,cancelledOccurrences&$expand=exceptionOccurrences`, TEXT_BODY);
    graph.failNext({ path: /\/events\/m1$/ }, { status: 200, body: own });
    graph.failNext({ path: /\/events\/m1$/ }, { status: 200, body: { ...second, "exceptionOccurrences@odata.nextLink": `https://graph.microsoft.com${eventPath("cal-a", "m1")}/exceptionOccurrences?$skip=1` } });

    const error = await catching(directly().fetchObject("cal-a~m1"));

    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "retry", reason: expect.stringContaining("without its exceptionOccurrences") });
  });
});

// ── Through the real runtime ─────────────────────────────────────────────────────────────────────

describe("through the real SourceRuntime", () => {
  let runtime: SourceRuntime;
  let config: OutlookCalendarConfig;

  beforeEach(() => {
    config = { selection: [] };
    const registry = new SourceRegistry();
    registry.register(defineOutlookCalendarSource() as SourcePlugin);
    const connections = {
      find: async () => ({
        id: CONNECTION_ID,
        vaultId: VAULT_ID,
        sourceType: "outlook_calendar",
        pathName: CONNECTION_NAME,
        accountLabel: CONNECTION_NAME,
        config,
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

  it("a picked calendar absent from the listing is asked by id for its name, then read: its event lands under <name>__<token(id)> and a second pass names the same version", async () => {
    calendar.addCalendar({ id: "cal-listed", name: "Calendar" });
    calendar.addCalendar({ id: "cal-hidden", name: "Shared Team", unlisted: true });
    calendar.addEvent({ id: "e1", calendarId: "cal-hidden", changeKey: "ck-e1", subject: "Planning" });
    config = { selection: ["cal-hidden"] };

    const first = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });
    const second = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

    expect(first.enumeration.result.outcome).toBe("completed");
    expect(first.files.map((file) => file.object.path)).toEqual([expect.stringContaining(`/Shared Team__${stableIdToken("cal-hidden")}/2026/11/Planning__`)]);
    expect(first.files.map((file) => file.object.version)).toEqual(["ck-e1|Shared Team"]);
    expect(second.files.map((file) => file.object.version)).toEqual(["ck-e1|Shared Team"]);
    const paths = graph.journal.map((request) => request.path);
    expect(paths.indexOf("/v1.0/me/calendars/cal-hidden")).toBeLessThan(paths.indexOf("/v1.0/me/calendars/cal-hidden/events"));
    expect(paths.filter((path) => path.startsWith("/v1.0/me/calendars/cal-listed"))).toEqual([]);
  });

  it("⚠ a cold memo whose calendar answer has no string name fails that event as retry through ObjectReadFailure: nothing is exported for it", async () => {
    calendar.addCalendar({ id: "cal-a", name: "unused", raw: { name: undefined } });
    calendar.addEvent({ id: "e1", calendarId: "cal-a" });

    // An addressed read (a Buffer miss) is where a memo is cold: a `retry` there keeps the ref pending and fails the read.
    const outcome = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "cal-a~e1", kind: "event" }]);
    const error = await catching(directly().fetchObject("cal-a~e1"));

    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "retry", partialObjects: [], reason: expect.stringContaining("calendar.name") });
    expect(outcome.files).toEqual([]);
    expect(error).toBeInstanceOf(ObjectReadFailure);
    expect(classifyGraphError(error)).toMatchObject({ kind: "retry", reason: expect.stringContaining("calendar.name") });
  });

  it("⚠ a cold memo whose calendar answer names another calendar fails that event as retry: nothing is exported for it", async () => {
    calendar.addCalendar({ id: "cal-a", name: "Calendar", raw: { id: "cal-b" } });
    calendar.addCalendar({ id: "cal-idless", name: "Calendar", raw: { id: undefined } });
    calendar.addEvent({ id: "e1", calendarId: "cal-a" });
    calendar.addEvent({ id: "e2", calendarId: "cal-idless" });

    const outcome = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "cal-a~e1", kind: "event" }]);
    const errors = [await catching(directly().fetchObject("cal-a~e1")), await catching(directly().fetchObject("cal-idless~e2"))];

    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "retry", partialObjects: [], reason: expect.stringContaining("calendar.id") });
    expect(outcome.files).toEqual([]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(ObjectReadFailure);
      expect(classifyGraphError(error)).toMatchObject({ kind: "retry", reason: expect.stringContaining("calendar.id") });
    }
  });
});
