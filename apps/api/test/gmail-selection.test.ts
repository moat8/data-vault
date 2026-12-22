import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowseNode } from "../src/modules/ingestion/source-plugin.js";
import { isSkipping } from "../src/modules/ingestion/source-outcome.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { GmailApi } from "../src/modules/ingestion/sources/gmail/gmail-api.js";
import { classifyGmailError } from "../src/modules/ingestion/sources/gmail/errors.js";
import { browseGmailLabels } from "../src/modules/ingestion/sources/gmail/selection.js";
import { HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { type FakeGmail, startFakeGmail } from "./support/fake-gmail.js";

/**
 * **The Gmail label picker**.
 *
 * Driven against `fake-gmail.ts` rather than a stubbed `GmailApi`, because two of the three things
 * this suite asserts are properties of the *response*: that `labels.list` is called exactly once for
 * a roots page, and that a `nextPageToken` is passed back through only when one arrives. A double
 * would have agreed with any implementation.
 *
 * ⚠ The sharpest test here is the last one. A label a person deleted must reach the classifier as
 * `itemGone`, because the browse route turns a skipping outcome into `unresolvable` — *"a selected id
 * that no longer resolves is kept and reported, never silently dropped"*. Dropped, it
 * would look to a person like their selection quietly widening to the whole mailbox.
 */

let gmail: FakeGmail;

beforeEach(async () => {
  gmail = await startFakeGmail();
});

afterEach(async () => {
  await gmail.close();
});

/**
 * A session carrying the one member `GmailApi` reaches for.
 *
 * Cast rather than implemented: `SourceSession`'s other members exist for a *read*, and a browse has
 * no cursor to record and no incompleteness to report. The transport below is the real contract —
 * a non-2xx becomes an `HttpResponseError` the way `BudgetedHttpTransport` produces one, so the
 * classifier sees what it would see in production.
 */
function session(): SourceSession {
  return {
    sourceType: "gmail",
    connectionId: "connection-1",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: () => ({
      send: async (request: { readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; readonly url: string }) => {
        const answer = await fetch(request.url, {
          method: request.method,
          headers: { authorization: "Bearer an-access-token" },
        });
        const response = toHttpResponse(
          answer.status,
          answer.headers,
          new Uint8Array(await answer.arrayBuffer()),
        );
        if (answer.status >= 400) throw new HttpResponseError({ method: request.method, url: request.url }, response);
        return response;
      },
    }),
  } as unknown as SourceSession;
}

const browse = (nodeId: string | null, pageToken?: string): ReturnType<typeof browseGmailLabels> =>
  browseGmailLabels(new GmailApi(session(), gmail.endpoints), nodeId, pageToken);

/** Every offered id, across however many pages the fake decided to serve. */
async function everyOfferedId(): Promise<string[]> {
  const ids: string[] = [];
  let token: string | undefined;
  do {
    const page = await browse(null, token);
    ids.push(...page.nodes.map((node) => node.id));
    token = page.nextPageToken;
  } while (token !== undefined);
  return ids.sort();
}

const SYSTEM_LABELS_OFFERED = [
  "CATEGORY_FORUMS",
  "CATEGORY_PERSONAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_SOCIAL",
  "CATEGORY_UPDATES",
  "CHAT",
  "INBOX",
  "SENT",
];

describe("the roots — one call, one level, every node a root", () => {
  it("offers every user label plus INBOX, SENT, CHAT and the five CATEGORY_*", async () => {
    gmail.addLabel({ id: "Label_12", name: "Client work" });
    gmail.addLabel({ id: "Label_13", name: "Receipts" });

    const page = await browse(null);

    expect(page.nodes.map((node) => node.id).sort()).toEqual([...SYSTEM_LABELS_OFFERED, "Label_12", "Label_13"].sort());
  });

  it("⚠⚠ refuses SPAM, TRASH and DRAFT — offering them would offer to widen past the corpus law", async () => {
    const ids = (await browse(null)).nodes.map((node) => node.id);

    // A Gmail Connection copies the whole mailbox *minus* spam, trash and unsent drafts,
    // and the connect card promises exactly that. A picker offering them invites a choice the product
    // does not honour.
    expect(ids).not.toContain("SPAM");
    expect(ids).not.toContain("TRASH");
    expect(ids).not.toContain("DRAFT");
  });

  it("⚠⚠ refuses UNREAD, STARRED and IMPORTANT — a selection names which mail, not its state", async () => {
    const ids = (await browse(null)).nodes.map((node) => node.id);

    // A Vault scoped to `STARRED` gains and loses files as a by-product of *reading mail*, and every
    // loss is a deletion at the next complete read.
    expect(ids).not.toContain("UNREAD");
    expect(ids).not.toContain("STARRED");
    expect(ids).not.toContain("IMPORTANT");
  });

  it("hands back label **ids** as node ids and the readable name separately", async () => {
    gmail.addLabel({ id: "Label_12", name: "Client work" });

    const node = (await browse(null)).nodes.find((candidate) => candidate.id === "Label_12");

    // *"Client work"* holds whitespace and would be answered `404` by `FORBIDDEN_IN_A_PROVIDER_ID` at
    // the browse route before the plugin ever saw it — so the name goes where a name belongs.
    expect(node).toEqual<BrowseNode>({ id: "Label_12", name: "Client work", kind: "root", hasChildren: false });
    for (const candidate of (await browse(null)).nodes) expect(candidate.id).not.toMatch(/\s/);
  });

  it("marks every node a childless root, so `selectedViaAncestor` has nothing to inherit from", async () => {
    const nodes = (await browse(null)).nodes;

    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect(node.kind).toBe("root");
      expect(node.hasChildren).toBe(false);
    }
  });

  it("costs exactly one `labels.list` and sends no `q` anywhere", async () => {
    await browse(null);

    expect(gmail.requests).toEqual(["/gmail/v1/users/me/labels"]);
  });
});

describe("pagination, for a listing Gmail documents as unpaged", () => {
  it("returns no `nextPageToken` when the response carries none", async () => {
    expect((await browse(null)).nextPageToken).toBeUndefined();
  });

  it("passes a `nextPageToken` back through when a response ever carries one, and names the same labels", async () => {
    gmail.addLabel({ id: "Label_12", name: "Client work" });
    const unpaged = await everyOfferedId();

    gmail.labelsPageSize = 3;
    const firstPage = await browse(null);

    expect(firstPage.nextPageToken).toBeDefined();
    expect(await everyOfferedId()).toEqual(unpaged);
  });
});

describe("browsing one label", () => {
  it("answers an empty page for a label that exists, because a label holds mail and not labels", async () => {
    gmail.addLabel({ id: "Label_12", name: "Client work" });

    expect(await browse("Label_12")).toEqual({ nodes: [], nextPageToken: undefined });
  });

  it("answers an empty page for a label that exists but is not offered, rather than calling it gone", async () => {
    // A selection cannot legitimately hold `SPAM` — the picker never offered it — but one that somehow
    // does is naming an id that *exists*, and reporting it as gone would say a person's selection is
    // broken when what is true is that it is not offered.
    expect(await browse("SPAM")).toEqual({ nodes: [], nextPageToken: undefined });
  });

  it("⚠⚠ reaches the classifier as `itemGone` for a label the person deleted", async () => {
    gmail.addLabel({ id: "Label_12", name: "Client work" });
    gmail.removeLabel("Label_12");

    const failure = await browse("Label_12").then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeDefined();
    const outcome = classifyGmailError(failure);
    expect(outcome.kind).toBe("itemGone");
    // The route's own predicate: a skipping outcome becomes `{nodes: [], unresolvable: [nodeId]}`
    // rather than a `404`, because the id is still in the user's selection and the screen still has to
    // render it.
    expect(isSkipping(outcome)).toBe(true);
  });

  it("finds a label that only appears on a later page before calling anything gone", async () => {
    gmail.addLabel({ id: "Label_12", name: "Client work" });
    gmail.labelsPageSize = 2;

    expect(await browse("Label_12")).toEqual({ nodes: [], nextPageToken: undefined });
  });
});
