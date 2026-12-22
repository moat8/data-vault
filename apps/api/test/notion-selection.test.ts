import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SourceReadAborted, isSkipping } from "../src/modules/ingestion/source-outcome.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { classifyNotionError } from "../src/modules/ingestion/sources/notion/errors.js";
import { browseNotion } from "../src/modules/ingestion/sources/notion/selection.js";
import { toConnectionView } from "../src/modules/connections/connections-view.js";
import type { ConnectionRow } from "../src/modules/connections/connections.table.js";
import { type HttpRequest, HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { type FakeNotion, startFakeNotion } from "./support/fake-notion.js";
import { airweaveBackendDir, beginForkRead, describeWithFork } from "./support/airweave-fork.js";
import { collectEntities } from "./support/vendored-worker.js";

/**
 * **The Notion picker: two groups, then pages, each carrying its embedded databases and sub-pages**. Driven against `fake-notion.ts` rather
 * than a stubbed session, `jira-selection.test.ts`'s reason: paging, the database-row exclusion and
 * a gone page's `404` are properties of the *response*, and a hand double would agree with any
 * implementation. `api.notion.com` is hard-coded in `selection.ts`, so the session forwards to the
 * fake's loopback port itself rather than taking an injectable base URL.
 */

let fake: FakeNotion;

beforeEach(async () => {
  fake = await startFakeNotion({
    clientId: "c",
    clientSecret: "s",
    workspaceId: "3c1e0000-0000-4000-8000-00000000a1b2",
    workspaceName: "Invented Workspace",
    userId: "0a0e0000-0000-4000-8000-0000000000ad",
  });
});

afterEach(async () => {
  await fake?.close();
});

/** A session that forwards `api.notion.com` to the fake, throwing as `BudgetedHttpTransport` would. */
function session(): SourceSession {
  const accessToken = fake.grant();
  return {
    http: () => ({
      send: async (request: HttpRequest) => {
        const url = new URL(request.url);
        const answer = await fetch(`${fake.origin}${url.pathname}${url.search}`, {
          method: request.method,
          headers: { ...request.headers, authorization: `Bearer ${accessToken}` },
          body: request.body,
        });
        const response = toHttpResponse(answer.status, answer.headers, new Uint8Array(await answer.arrayBuffer()));
        if (answer.status >= 300) throw new HttpResponseError({ method: request.method, url: request.url }, response);
        return response;
      },
    }),
  } as unknown as SourceSession;
}

const browse = (nodeId: string | null, pageToken?: string): ReturnType<typeof browseNotion> => browseNotion(session(), nodeId, pageToken);

describe("the roots — two groups, no call", () => {
  it("lists Pages and Databases as expandable folders", async () => {
    const page = await browse(null);

    expect(page.nextPageToken).toBeUndefined();
    expect(page.nodes).toEqual([
      { id: "pages", name: "Pages", kind: "folder", hasChildren: true },
      { id: "databases", name: "Databases", kind: "folder", hasChildren: true },
    ]);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("the Pages group — search minus database rows, untitled becomes Untitled", () => {
  it("lists top-level pages as expandable folders, and excludes a database's own row", async () => {
    fake.addPage({ id: "aaaa0000-0000-4000-8000-000000000001", title: "Runbook", lastEdited: "2026-09-10T00:00:00.000Z" });
    fake.addPage({ id: "aaaa0000-0000-4000-8000-000000000002", title: "", lastEdited: "2026-09-10T00:00:00.000Z" });
    fake.addDatabase({ id: "bbbb0000-0000-4000-8000-000000000001", title: "Tracker", lastEdited: "2026-09-10T00:00:00.000Z" });
    fake.addPage({
      id: "cccc0000-0000-4000-8000-000000000001",
      title: "Row one",
      parent: { databaseId: "bbbb0000-0000-4000-8000-000000000001" },
      lastEdited: "2026-09-10T00:00:00.000Z",
    });

    const page = await browse("pages");
    expect(fake.requests.every(request => request.notionVersion === "2026-03-11")).toBe(true);

    expect(page.nodes).toEqual([
      { id: "page:aaaa0000-0000-4000-8000-000000000001", name: "Runbook", kind: "folder", hasChildren: true },
      { id: "page:aaaa0000-0000-4000-8000-000000000002", name: "Untitled", kind: "folder", hasChildren: true },
    ]);
  });

  it("pages through Notion's own cursor", async () => {
    fake.pageSize = 2;
    for (let index = 0; index < 5; index += 1) {
      fake.addPage({ id: `aaaa0000-0000-4000-8000-00000000000${index}`, title: `Page ${index}`, lastEdited: "2026-09-10T00:00:00.000Z" });
    }

    const first = await browse("pages");
    expect(first.nodes).toHaveLength(2);
    expect(first.nextPageToken).toBeDefined();

    const second = await browse("pages", first.nextPageToken);
    expect(second.nodes).toHaveLength(2);
    expect(second.nextPageToken).toBeDefined();

    const third = await browse("pages", second.nextPageToken);
    expect(third.nodes).toHaveLength(1);
    expect(third.nextPageToken).toBeUndefined();
  });
});

describe("the Databases group — search data sources by their parent database", () => {
  it("lists databases as leaves", async () => {
    fake.addDatabase({ id: "bbbb0000-0000-4000-8000-000000000001", title: "Tracker", lastEdited: "2026-09-10T00:00:00.000Z" });
    fake.addDatabase({ id: "bbbb0000-0000-4000-8000-000000000002", title: "", lastEdited: "2026-09-10T00:00:00.000Z" });

    // The shared fake only searches legacy databases. Native search returns their data sources.
    fake.answer((request) => request.method === "POST" && request.pathname === "/v1/search", {
      status: 200,
      body: {
        object: "list", has_more: false, next_cursor: null,
        results: [
          { object: "data_source", id: "dddd0000-0000-4000-8000-000000000001", parent: { type: "database_id", database_id: "bbbb0000-0000-4000-8000-000000000001" } },
          { object: "data_source", id: "dddd0000-0000-4000-8000-000000000002", parent: { type: "database_id", database_id: "bbbb0000-0000-4000-8000-000000000002" } },
        ],
      },
    });

    const page = await browse("databases");
    expect(JSON.parse(fake.requests[0]!.body).filter).toEqual({ property: "object", value: "data_source" });

    expect(page.nodes).toEqual([
      { id: "database:bbbb0000-0000-4000-8000-000000000001", name: "Tracker", kind: "file", hasChildren: false },
      { id: "database:bbbb0000-0000-4000-8000-000000000002", name: "Untitled", kind: "file", hasChildren: false },
    ]);
  });
});

describe("a page — its sub-pages and its embedded databases, both from GET blocks/children", () => {
  it("lists a child_page as a folder and a child_database as a leaf, and skips every other block type", async () => {
    const pageId = "aaaa0000-0000-4000-8000-000000000001";
    fake.addPage({
      id: pageId,
      title: "Runbook",
      lastEdited: "2026-09-10T00:00:00.000Z",
      blocks: [
        { id: "d000d000-0000-4000-8000-000000000001", type: "paragraph", text: "not a node" },
        { id: "d000d000-0000-4000-8000-000000000002", type: "child_page", text: "Sub-page" },
        { id: "d000d000-0000-4000-8000-000000000003", type: "child_database", text: "" },
      ],
    });

    const page = await browse(`page:${pageId}`);

    expect(page.nodes).toEqual([
      { id: "page:d000d000-0000-4000-8000-000000000002", name: "Sub-page", kind: "folder", hasChildren: true },
      { id: "database:d000d000-0000-4000-8000-000000000003", name: "Untitled", kind: "file", hasChildren: false },
    ]);
  });

  it("throws a page the grant no longer has, and the classifier calls it skippable", async () => {
    fake.answer((request) => request.method === "GET" && request.pathname === "/v1/users/me", {
      status: 200, body: { object: "user", type: "bot", id: "b0770000-0000-4000-8000-000000000001" },
    });
    const thrown = await browse("page:gone-0000-0000-4000-8000-000000000000").then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeDefined();
    expect(fake.requests.map(({ pathname, status }) => [pathname, status])).toEqual([
      ["/v1/blocks/gone-0000-0000-4000-8000-000000000000/children", 404],
      ["/v1/users/me", 200],
    ]);
    const outcome = classifyNotionError(thrown);
    expect(outcome.kind).toBe("forbidden");
    expect(isSkipping(outcome)).toBe(true);
  });
});

/**
 * **The worker's own adapter, malformed-id branch**. `_build_node_selections` runs before a client or a token is built
 * [`vendored.py:340-342`], so this needs the fork's `notion` module importable and no fake Notion
 * at all.
 */
const BACKEND = airweaveBackendDir() ?? "";

describeWithFork("the worker adapter — a pick shaped wrong for group, page or database", () => {
  it("ends the read fatal on a malformed pick, naming the id's length and never the id itself", async () => {
    const badId = "not-a-known-shape";
    const read = beginForkRead(BACKEND, { source: "notion", config: {}, cursor: null, selection: [badId] });

    const failure = await collectEntities(read).then(
      () => undefined,
      (error: unknown) => error as SourceReadAborted,
    );

    expect(failure).toBeInstanceOf(SourceReadAborted);
    expect(failure?.outcome.kind).toBe("fatal");
    expect(failure?.outcome.reason).toContain(`${badId.length}-character`);
    expect(failure?.outcome.reason).not.toContain(badId);
  });
});

/**
 * **The line under the picker**  — `plugin.selection?.note` reaches the
 * Connection view exactly as `plugin.display.notices` does [`connection-notices.test.ts`'s pattern].
 */
describe("the Connection view's selection note", () => {
  const AT = new Date("2026-09-16T09:00:00Z");

  function aRow(): ConnectionRow {
    return {
      id: "01920000-0000-7000-8000-000000000037",
      vaultId: "01920000-0000-7000-8000-000000000001",
      sourceType: "notion",
      pathName: "Notion 1",
      accountLabel: "Notion 1",
      state: "active",
      providerAccountId: "3c1e0000-0000-4000-8000-00000000a1b2",
      credentialOwnerId: null,
      connectedAt: AT,
      config: {},
      grantedScopes: null,
      cursor: null,
      forceFullNextRead: false,
      cursorReset: null,
      lastFullReadAt: null,
      createdAt: AT,
      updatedAt: AT,
    } as ConnectionRow;
  }

  it("serves the plugin's line when one is declared", () => {
    const view = toConnectionView(aRow(), {
      supportsBrowse: true,
      enumeration: { kind: "alwaysFull" },
      selectionNote: "Only what you shared when connecting. Need more? Reconnect Notion.",
    });
    expect(view.selectionNote).toBe("Only what you shared when connecting. Need more? Reconnect Notion.");
  });

  it("serves nothing for a Source that declares none", () => {
    const view = toConnectionView(aRow(), { supportsBrowse: true, enumeration: { kind: "alwaysFull" } });
    expect(view.selectionNote).toBeUndefined();
  });
});
