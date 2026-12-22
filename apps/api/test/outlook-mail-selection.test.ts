import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { GraphApi } from "../src/modules/ingestion/sources/microsoft-graph/graph-api.js";
import { GRAPH_API_HOST, outlookAuthKind } from "../src/modules/ingestion/sources/microsoft-graph/graph-auth.js";
import { GraphReadRefused, classifyGraphError } from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { browseMailFolders } from "../src/modules/ingestion/sources/outlook-mail/selection.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeGraph, startFakeGraph } from "./support/fake-graph.js";
import { type FakeMail, WELL_KNOWN_FOLDER, fakeMail } from "./support/fake-graph-mail.js";
import { toLoopback } from "./support/vendored-under-test.js";

/**
 * **The Outlook Mail picker: root folders, then `childFolders`**. One page, one `get`:
 * a person's request does not wait out a throttle (Global Constraints).
 */

let graph: FakeGraph;
let mail: FakeMail;

beforeEach(async () => {
  graph = await startFakeGraph();
  mail = fakeMail(graph);
});
afterEach(() => graph.close());

function browse(nodeId: string | null, pageToken?: string) {
  const Loopback = toLoopback(FetchHttpTransport, GRAPH_API_HOST, graph);
  const session = new RuntimeSourceSession({
    sourceType: "outlook_mail",
    connectionId: "018f5b3c-0000-7000-8000-00000000b811",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new Loopback({ allowedHosts: [GRAPH_API_HOST], authorize: tokenAuthorizer(outlookAuthKind("Mail.Read"), "fake-token") }),
  });
  return browseMailFolders(new GraphApi(session), nodeId, pageToken);
}

const folderListings = () => graph.count(/^\/v1\.0\/me\/mailFolders(\/[^/]+\/childFolders)?$/);

describe("browseMailFolders [spec §2]", () => {
  it("roots, then children; excluded and search folders are not offered", async () => {
    const clients = mail.addFolder({ id: "fld/clients+1=", displayName: "Clients", parentFolderId: WELL_KNOWN_FOLDER.inbox });
    mail.addFolder({ id: "fld-search", displayName: "Big mails", parentFolderId: WELL_KNOWN_FOLDER.inbox, search: true });
    mail.addFolder({ id: "fld-old", displayName: "Old", parentFolderId: WELL_KNOWN_FOLDER.deleteditems });
    mail.addFolder({ id: "fld-archive", displayName: "Archive" });

    const roots = await browse(null);
    const children = await browse(WELL_KNOWN_FOLDER.inbox);
    const grandchildren = await browse(clients.id);

    expect(roots).toEqual({
      nodes: [
        { id: WELL_KNOWN_FOLDER.inbox, name: "Inbox", kind: "folder", hasChildren: true },
        { id: WELL_KNOWN_FOLDER.sentitems, name: "Sent Items", kind: "folder", hasChildren: false },
        { id: "fld-archive", name: "Archive", kind: "folder", hasChildren: false },
      ],
      nextPageToken: undefined,
    });
    expect(children).toEqual({ nodes: [{ id: clients.id, name: "Clients", kind: "folder", hasChildren: false }], nextPageToken: undefined });
    expect(grandchildren).toEqual({ nodes: [], nextPageToken: undefined });
    expect(folderListings()).toBe(3);
  });

  it("a nextLink page token on another host, or for another listing than mail folders, is refused", async () => {
    for (let n = 0; n < 100; n += 1) mail.addFolder({ id: `fld-p${String(n).padStart(3, "0")}`, displayName: `Project ${n}` });

    const first = await browse(null);
    expect(first.nextPageToken).toMatch(/^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/mailFolders\?/);
    const second = await browse(null, first.nextPageToken);
    expect([...first.nodes, ...second.nodes]).toHaveLength(102);
    expect(second.nextPageToken).toBeUndefined();

    const before = graph.journal.length;
    const foreign = (first.nextPageToken as string).replace("https://graph.microsoft.com", "https://graph.microsoft.com.evil.test");
    const messages = "https://graph.microsoft.com/v1.0/me/messages?$skip=100";
    const climbing = "https://graph.microsoft.com/v1.0/me/mailFolders/../messages?$skip=100";
    const beside = "https://graph.microsoft.com/v1.0/me/mailFoldersX?$skip=100";
    for (const token of [foreign, messages, climbing, beside, "http://graph.microsoft.com/v1.0/me/mailFolders?$skip=100", "not a link"]) {
      await expect(browse(null, token), token).rejects.toThrow(GraphReadRefused);
    }
    expect(graph.journal.length).toBe(before);
  });

  it("⚠ a 429 on a folder listing is not waited out: browse throws at once and the classifier calls it throttled with its Retry-After", async () => {
    graph.failNext({ path: /^\/v1\.0\/me\/mailFolders$/ }, { status: 429, headers: { "Retry-After": "30" }, body: { error: { code: "TooManyRequests", message: "SECRET" } } });

    const error = await browse(null).catch((cause: unknown) => cause);

    expect(classifyGraphError(error)).toMatchObject({ kind: "throttled", retryAfterMs: 30_000 });
    expect(folderListings()).toBe(1);
  });
});
