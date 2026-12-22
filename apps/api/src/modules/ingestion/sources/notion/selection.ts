import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { NOTION_API_HOST, NOTION_VERSION } from "./config.js";
import { HttpResponseError } from "../../transport.js";
import { NotionIncomplete, NotionSelectionUnavailable } from "./errors.js";

/**
 * **The picker: two groups, then pages, each carrying its embedded databases and sub-pages**
 * Preserves the old selection strings while using the modern database/data-source model.
 *
 * Four node shapes, told apart by the id's own prefix rather than by a second lookup:
 *
 * - `null` (root) → the two groups, `pages` and `databases`, neither costing a call.
 * - `"pages"` → `POST /v1/search` filtered to pages, **minus database rows** — a row's own
 *   `parent.type === "database_id"` is filtered out here, because Notion's search still lists rows
 *   as pages and the picker's "Pages" group is only ever top-level pages and sub-pages, never rows
 *   (a database's rows are not pickable on their own — picking the database is what brings them).
 * - `"databases"` → Search data sources, deduplicated back to their database container IDs.
 * - `page:<uuid>` → `GET /v1/blocks/<uuid>/children`, paged: a `child_page` block is a sub-page, a
 *   `child_database` block is an embedded database — both node kinds arrive from the one call.
 *
 * A `database:<uuid>` id is a leaf (`kind: "file"`, `hasChildren: false`), so — `jira`'s project's
 * reason — the SPA never calls `browse` with one and there is no fifth branch for it.
 *
 * ⚠ **A refused page is thrown, never caught here** [`connect.service.ts`'s browse route, as for
 * Jira and Drive]: the route's own classifier turns a `403`/`404` `HttpResponseError` into
 * `{nodes: [], unresolvable: [nodeId]}`.
 */

/** Notion's own page size ceiling for `search` and `blocks/children`, and the one this picker asks for. */
const NOTION_PAGE_SIZE = 100;

const ROOTS: readonly BrowseNode[] = [
  { id: "pages", name: "Pages", kind: "folder", hasChildren: true },
  { id: "databases", name: "Databases", kind: "folder", hasChildren: true },
];

interface NotionRichTextRun {
  readonly plain_text?: unknown;
}

interface NotionTitleProperty {
  readonly type?: unknown;
  readonly title?: readonly NotionRichTextRun[];
}

interface NotionSearchPage {
  readonly id?: unknown;
  readonly parent?: { readonly type?: unknown };
  readonly properties?: Readonly<Record<string, NotionTitleProperty>>;
}

interface NotionSearchDatabase {
  readonly id?: unknown;
  readonly title?: readonly NotionRichTextRun[];
  readonly parent?: { readonly database_id?: unknown };
}

interface NotionSearchPage200 {
  readonly results?: readonly unknown[];
  readonly has_more?: unknown;
  readonly next_cursor?: unknown;
}

interface NotionBlock {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly child_page?: { readonly title?: unknown };
  readonly child_database?: { readonly title?: unknown };
}

interface NotionBlockChildren {
  readonly results?: readonly NotionBlock[];
  readonly has_more?: unknown;
  readonly next_cursor?: unknown;
}

async function postJson<T>(session: SourceSession, path: string, body: Record<string, unknown>): Promise<T> {
  const response = await session.http().send({
    method: "POST",
    url: `https://${NOTION_API_HOST}${path}`,
    headers: { accept: "application/json", "content-type": "application/json", "notion-version": NOTION_VERSION },
    body: JSON.stringify(body),
  });
  return response.json<T>();
}

async function getJson<T>(session: SourceSession, path: string, query: Readonly<Record<string, string>>): Promise<T> {
  const url = new URL(`https://${NOTION_API_HOST}${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const response = await session.http().send({
    method: "GET",
    url: url.toString(),
    headers: { accept: "application/json", "notion-version": NOTION_VERSION },
  });
  return response.json<T>();
}

/** The rich-text array Notion carries a title in, joined; `""` when there is none. */
function plainTextOf(runs: readonly NotionRichTextRun[] | undefined): string {
  if (!Array.isArray(runs)) return "";
  return runs.map((run) => (typeof run.plain_text === "string" ? run.plain_text : "")).join("");
}

/** `""` becomes `Untitled`  — every node name passes through this. */
function nameOf(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  return trimmed === "" ? "Untitled" : trimmed;
}

/** A page's title lives on whichever property Notion typed `"title"` — not always called `Name`. */
function pageTitleOf(properties: NotionSearchPage["properties"]): string {
  const titled = Object.values(properties ?? {}).find((property) => property?.type === "title");
  return nameOf(plainTextOf(titled?.title));
}

export async function browseNotion(session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> {
  try {
    if (nodeId === null) return { nodes: ROOTS, nextPageToken: undefined };
    if (nodeId === "pages") return await searchGroup(session, "page", pageToken);
    if (nodeId === "databases") return await searchGroup(session, "database", pageToken);
    if (nodeId.startsWith("database:")) return { nodes: [], nextPageToken: undefined };
    if (!nodeId.startsWith("page:")) throw new NotionIncomplete("unknown selection node");
    return await pageChildren(session, nodeId.slice("page:".length), pageToken);
  } catch (error) {
    if (error instanceof HttpResponseError && [403, 404].includes(error.response.status)) {
      await getJson(session, "/v1/users/me", {});
      throw new NotionSelectionUnavailable();
    }
    throw error;
  }
}

async function searchGroup(session: SourceSession, kind: "page" | "database", pageToken: string | undefined): Promise<BrowsePage> {
  const seen = new Set<string>();
  let cursor = pageToken;
  if (kind === "database" && pageToken) {
    const decoded = JSON.parse(Buffer.from(pageToken, "base64url").toString("utf8")) as { cursor: string; seen: string[] };
    cursor = decoded.cursor;
    for (const id of decoded.seen) seen.add(id);
  }
  const body: Record<string, unknown> = { filter: { property: "object", value: kind === "database" ? "data_source" : "page" }, page_size: NOTION_PAGE_SIZE };
  if (cursor !== undefined) body.start_cursor = cursor;
  const page = await postJson<NotionSearchPage200>(session, "/v1/search", body);
  if (!Array.isArray(page.results)) throw new NotionIncomplete("a selection search had no results array");

  const nodes: BrowseNode[] = [];
  for (const raw of page.results ?? []) {
    if (kind === "page") {
      const found = raw as NotionSearchPage;
      // Minus database rows: search still lists a row as a page, and a row is reached only through
      // the database that owns it, never picked on its own.
    if (found.parent?.type === "database_id" || found.parent?.type === "data_source_id") continue;
      if (typeof found.id !== "string") continue;
      nodes.push({ id: `page:${found.id}`, name: pageTitleOf(found.properties), kind: "folder", hasChildren: true });
    } else {
      const found = raw as NotionSearchDatabase;
      const id = found.parent?.database_id;
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      const database = await getJson<NotionSearchDatabase>(session, `/v1/databases/${encodeURIComponent(id)}`, {});
      nodes.push({ id: `database:${id}`, name: nameOf(plainTextOf(database.title)), kind: "file", hasChildren: false });
    }
  }

  const next = nextTokenOf(page);
  return { nodes, nextPageToken: next && kind === "database" ? Buffer.from(JSON.stringify({ cursor: next, seen: [...seen] })).toString("base64url") : next };
}

/** A page's children: its sub-pages and its embedded databases, both from one call. */
async function pageChildren(session: SourceSession, pageId: string, pageToken: string | undefined): Promise<BrowsePage> {
  const query: Record<string, string> = { page_size: String(NOTION_PAGE_SIZE) };
  if (pageToken !== undefined) query.start_cursor = pageToken;
  const page = await getJson<NotionBlockChildren>(session, `/v1/blocks/${pageId}/children`, query);
  if (!Array.isArray(page.results)) throw new NotionIncomplete("a selection's children had no results array");

  const nodes: BrowseNode[] = [];
  for (const block of page.results ?? []) {
    if (typeof block.id !== "string") continue;
    if (block.type === "child_page") {
      nodes.push({ id: `page:${block.id}`, name: nameOf(String(block.child_page?.title ?? "")), kind: "folder", hasChildren: true });
    } else if (block.type === "child_database") {
      nodes.push({ id: `database:${block.id}`, name: nameOf(String(block.child_database?.title ?? "")), kind: "file", hasChildren: false });
    }
  }

  return { nodes, nextPageToken: nextTokenOf(page) };
}

function nextTokenOf(page: { readonly has_more?: unknown; readonly next_cursor?: unknown }): string | undefined {
  if (typeof page.has_more !== "boolean" || (page.has_more && (typeof page.next_cursor !== "string" || !page.next_cursor))) throw new NotionIncomplete("selection pagination did not provide a continuation");
  return page.has_more === true && typeof page.next_cursor === "string" ? page.next_cursor : undefined;
}
