import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractorContext } from "../src/modules/ingestion/source-plugin.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import type { NotionConfig } from "../src/modules/ingestion/sources/notion/config.js";
import { notionExtractor } from "../src/modules/ingestion/sources/notion/extractor.js";
import { classifyNotionError } from "../src/modules/ingestion/sources/notion/errors.js";
import { type HttpRequest, HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { type FakeNotion, NOTION_LINKED_DATABASE, startFakeNotion } from "./support/fake-notion.js";

/**
 * **A linked database view inside a page is a link, not a reason the page cannot be read**.
 *
 * Notion answers `GET /v1/databases/{id}` for a linked view's `child_database` block with `400`
 * (*"does not contain any data sources accessible by this API bot"*), on every call. The worker
 * reader skipped such a block; the
 * native reader failed the whole page with `retry`, so a page holding one could never be rendered
 * again — its last render's bytes left the Delivery Buffer after 24 h and Prepare answered `queued`
 * for it forever (64 such pages on one Vault, 17–20.11.2026).
 */

const PAGE = "aaaa0000-0000-4000-8000-0000000000a1";
const LINKED_VIEW = "bbbb0000-0000-4000-8000-0000000000b1";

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

/** Forwards `api.notion.com` to the fake, throwing as `BudgetedHttpTransport` would. */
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
    markIncomplete: vi.fn(),
    raiseNotice: () => undefined,
  } as unknown as SourceSession;
}

const context = {
  config: { selection: [] },
  providerAccountId: "3c1e0000-0000-4000-8000-00000000a1b2",
  pathName: "Invented Workspace",
} as unknown as ExtractorContext<NotionConfig>;

describe("Prepare of a page holding a linked database view", () => {
  it.each([403, 404])("checks the grant on %i and skips without inferring deletion or immediately retrying", async (status) => {
    fake.answer((request) => request.pathname === `/v1/pages/${PAGE}`, { status });
    fake.answer((request) => request.pathname === "/v1/users/me", { status: 200, body: { object: "user" } });
    const read = notionExtractor({ origin: fake.origin }).fetchObject(session(), context, { kind: "page", sourceObjectId: PAGE });
    await expect(read.catch(classifyNotionError)).resolves.toMatchObject({ kind: "forbidden" });
    expect(fake.requests.map((request) => request.pathname)).toEqual([`/v1/pages/${PAGE}`, "/v1/users/me"]);
  });

  it("requests reconnection when the grant check returns 401 after an object refusal", async () => {
    fake.answer((request) => request.pathname === `/v1/pages/${PAGE}`, { status: 404 });
    fake.answer((request) => request.pathname === "/v1/users/me", { status: 401 });
    const read = notionExtractor({ origin: fake.origin }).fetchObject(session(), context, { kind: "page", sourceObjectId: PAGE });
    await expect(read.catch(classifyNotionError)).resolves.toMatchObject({ kind: "needsReconnect" });
  });

  it.each([[429, "throttled"], [502, "retry"]] as const)("keeps transient %i failures retryable", async (status, kind) => {
    fake.answer((request) => request.pathname === `/v1/pages/${PAGE}`, { status });
    const read = notionExtractor({ origin: fake.origin }).fetchObject(session(), context, { kind: "page", sourceObjectId: PAGE });
    await expect(read.catch(classifyNotionError)).resolves.toMatchObject({ kind });
  });

  it("keeps the page and its link when a child database returns an empty data_sources list", async () => {
    fake.addPage({ id: PAGE, title: "Agenda", lastEdited: "2026-11-10T09:00:00.000Z" });
    fake.appendBlocks(PAGE, [
      { id: "intro", type: "paragraph", text: "Agenda first." },
      { id: LINKED_VIEW, type: "child_database", text: "Open tasks" },
    ]);
    fake.answer((request) => request.pathname === `/v1/databases/${LINKED_VIEW}`, {
      status: 200, body: { object: "database", id: LINKED_VIEW, data_sources: [] },
    });
    const entity = await notionExtractor({ origin: fake.origin }).fetchObject(session(), context, { kind: "page", sourceObjectId: PAGE });
    expect(entity?.body).toContain("Agenda first.");
    expect(entity?.body).toContain(`[Open tasks](https://www.notion.so/${LINKED_VIEW.replaceAll("-", "")})`);
  });

  it.each([{}, { data_sources: [] }])("preserves the database when its sources are missing or empty (%j)", async (fields) => {
    fake.answer((request) => request.pathname === `/v1/databases/${LINKED_VIEW}`, {
      status: 200, body: { object: "database", id: LINKED_VIEW, last_edited_time: "2026-11-10T09:00:00Z", ...fields },
    });
    const read = notionExtractor({ origin: fake.origin }).fetchObject(session(), context,
      { kind: "database", sourceObjectId: LINKED_VIEW });
    await expect(read.catch(classifyNotionError)).resolves.toMatchObject({ kind: "forbidden" });
  });

  it.each([
    [{}, "forbidden"],
    [{ data_sources: null }, "retry"],
    [{ data_sources: "invalid" }, "retry"],
    [{ object: "page" }, "retry"],
    [{ id: "different" }, "retry"],
    [{ id: "different", data_sources: [] }, "retry"],
  ] as const)(
    "preserves the page when a child omits data_sources or is malformed (%j → %s)", async (fields, kind) => {
      fake.addPage({ id: PAGE, title: "Agenda", lastEdited: "2026-11-10T09:00:00.000Z" });
      fake.appendBlocks(PAGE, [{ id: LINKED_VIEW, type: "child_database", text: "Open tasks" }]);
      fake.answer((request) => request.pathname === `/v1/databases/${LINKED_VIEW}`, {
        status: 200, body: { object: "database", id: LINKED_VIEW, ...fields },
      });
      const read = notionExtractor({ origin: fake.origin }).fetchObject(session(), context,
        { kind: "page", sourceObjectId: PAGE });
      await expect(read.catch(classifyNotionError)).resolves.toMatchObject({ kind });
    },
  );

  it.each([{}, { data_sources: [] }])("marks the census incomplete and retains the stored database version (%j)", async (fields) => {
    const stored = { kind: "database", sourceObjectId: LINKED_VIEW, version: "previous" };
    fake.answer((request) => request.pathname === `/v1/databases/${LINKED_VIEW}`, {
      status: 200, times: 10, body: { object: "database", id: LINKED_VIEW, last_edited_time: "2026-11-10T09:00:00Z", ...fields },
    });
    const source = session();
    const census = await notionExtractor({ origin: fake.origin }).census(source, { ...context, storedVersions: async () => [stored] });
    const entries = [];
    for await (const entry of census!) entries.push(entry);
    expect(source.markIncomplete).toHaveBeenCalled();
    expect(entries).toEqual([stored]);
  });

  it("renders the page, with the view as a link under its own title", async () => {
    fake.addPage({ id: PAGE, title: "Weekly sync", lastEdited: "2026-11-10T09:00:00.000Z" });
    fake.appendBlocks(PAGE, [
      { id: "cccc0000-0000-4000-8000-0000000000c1", type: "paragraph", text: "Agenda first." },
      { id: LINKED_VIEW, type: "child_database", text: "Open tasks" },
    ]);
    fake.answer((request) => request.pathname === `/v1/databases/${LINKED_VIEW}`, { ...NOTION_LINKED_DATABASE, times: 10 });

    const entity = await notionExtractor({ origin: fake.origin }).fetchObject(session(), context, { kind: "page", sourceObjectId: PAGE });

    expect(entity?.body).toContain("Agenda first.");
    expect(entity?.body).toContain(`[Open tasks](https://www.notion.so/${LINKED_VIEW.replaceAll("-", "")})`);
  });
});
