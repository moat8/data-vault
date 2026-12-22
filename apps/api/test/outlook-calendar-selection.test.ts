import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { GraphApi } from "../src/modules/ingestion/sources/microsoft-graph/graph-api.js";
import { GRAPH_API_HOST, outlookAuthKind } from "../src/modules/ingestion/sources/microsoft-graph/graph-auth.js";
import { GraphReadRefused } from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { browseCalendars } from "../src/modules/ingestion/sources/outlook-calendar/selection.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeGraph, startFakeGraph } from "./support/fake-graph.js";
import { type FakeCalendar, fakeCalendar } from "./support/fake-graph-calendar.js";
import { toLoopback } from "./support/vendored-under-test.js";

/** **The Outlook Calendar picker: calendars, one level**. One page, one `get`. */

let graph: FakeGraph;
let calendar: FakeCalendar;

beforeEach(async () => {
  graph = await startFakeGraph();
  calendar = fakeCalendar(graph);
});
afterEach(() => graph.close());

function browse(nodeId: string | null, pageToken?: string) {
  const Loopback = toLoopback(FetchHttpTransport, GRAPH_API_HOST, graph);
  const session = new RuntimeSourceSession({
    sourceType: "outlook_calendar",
    connectionId: "018f5b3c-0000-7000-8000-00000000c811",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new Loopback({ allowedHosts: [GRAPH_API_HOST], authorize: tokenAuthorizer(outlookAuthKind("Calendars.Read"), "fake-token") }),
  });
  return browseCalendars(new GraphApi(session), nodeId, pageToken);
}

describe("browseCalendars [spec §2]", () => {
  it("one flat level", async () => {
    calendar.addCalendar({ id: "AAMk/cal+1=", name: "Calendar" });
    calendar.addCalendar({ id: "cal-team", name: "Team" });
    calendar.addCalendar({ id: "cal-hidden", name: "Hidden", unlisted: true });

    const roots = await browse(null);
    const children = await browse("cal-team");

    expect(roots).toEqual({
      nodes: [
        { id: "AAMk/cal+1=", name: "Calendar", kind: "root", hasChildren: false },
        { id: "cal-team", name: "Team", kind: "root", hasChildren: false },
      ],
      nextPageToken: undefined,
    });
    expect(children).toEqual({ nodes: [], nextPageToken: undefined });
    expect(graph.journal.map((request) => request.path)).toEqual(["/v1.0/me/calendars"]);
  });

  it("⚠ a page token for another Graph path is refused like a foreign host", async () => {
    // A page holds 100 (`$top`, the census's query).
    for (let n = 0; n < 102; n += 1) calendar.addCalendar({ id: `cal-${String(n).padStart(3, "0")}`, name: `Calendar ${n}` });

    const first = await browse(null);
    expect(first.nextPageToken).toMatch(/^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/calendars\?/);
    const second = await browse(null, first.nextPageToken);
    expect([first.nodes.length, second.nodes.length]).toEqual([100, 2]);
    expect(second.nextPageToken).toBeUndefined();

    const before = graph.journal.length;
    const refused = [
      (first.nextPageToken as string).replace("https://graph.microsoft.com", "https://graph.microsoft.com.evil.test"),
      "https://graph.microsoft.com/v1.0/me/calendars/cal-00/events?$skip=10",
      "https://graph.microsoft.com/v1.0/me/calendarsX?$skip=10",
      "https://graph.microsoft.com/v1.0/me/calendars/../messages?$skip=10",
      "https://graph.microsoft.com/v1.0/me/messages?$skip=10",
      "http://graph.microsoft.com/v1.0/me/calendars?$skip=10",
      "https://graph.microsoft.com:8443/v1.0/me/calendars?$skip=10",
      "not a link",
    ];
    for (const token of refused) await expect(browse(null, token), token).rejects.toThrow(GraphReadRefused);
    expect(graph.journal.length).toBe(before);
  });
});
