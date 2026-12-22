import type { SourceSession } from "../../source-session.js";
import { NOTION_API_HOST, NOTION_VERSION } from "./config.js";
import { NotionIncomplete } from "./errors.js";

/** Provider wire values stay behind this reader. No SDK retries or unbudgeted fetches. */
export type NotionValue = Record<string, unknown>;
export const record = (value: unknown): NotionValue => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new NotionIncomplete("an object was missing");
  return value as NotionValue;
};
export const text = (value: unknown): string => typeof value === "string" ? value : "";
export const values = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export function requiredId(value: unknown): string {
  const id = text(value);
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new NotionIncomplete("an object ID was missing or malformed");
  return id;
}
export const richText = (value: unknown): string => values(value).map((run) => {
  const item = record(run);
  if (typeof item.plain_text === "string") return item.plain_text;
  if (item.type === "text") return text(record(item.text).content);
  if (item.type === "equation") return text(record(item.equation).expression);
  return "";
}).join("");

export function notionTitle(object: NotionValue): string {
  if (object.object !== "page") return richText(object.title).trim() || (object.object === "database" ? "Untitled Database" : "Untitled");
  for (const property of Object.values(record(object.properties))) {
    const p = record(property);
    if (p.type === "title") return richText(p.title).trim() || "Untitled";
  }
  throw new NotionIncomplete("a page's title property was absent");
}

export interface NotionList extends NotionValue { results: unknown[]; has_more: boolean; next_cursor: unknown }
export class NotionApi {
  constructor(private readonly session: SourceSession, private readonly origin = `https://${NOTION_API_HOST}`) {}

  async call(path: string, body?: NotionValue): Promise<NotionValue> {
    const response = await this.session.http().send({
      method: body === undefined ? "GET" : "POST", url: `${this.origin}${path}`,
      headers: { accept: "application/json", "notion-version": NOTION_VERSION, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    try { return record(response.json<unknown>()); }
    catch (error) { if (error instanceof NotionIncomplete) throw error; throw new NotionIncomplete("Notion returned unreadable JSON"); }
  }

  /** No silent short lists, missing cursors or cursor cycles. Caller can keep completed portions. */
  async *list(path: string, body?: NotionValue): AsyncIterable<NotionValue> {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let count = 0; count < 10_000; count += 1) {
      const query = new URLSearchParams({ page_size: "100", ...(cursor ? { start_cursor: cursor } : {}) });
      const page = body === undefined
        ? await this.call(`${path}${path.includes("?") ? "&" : "?"}${query}`)
        : await this.call(path, { ...body, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      if (!Array.isArray(page.results) || typeof page.has_more !== "boolean") throw new NotionIncomplete("a paginated response had no results or has_more");
      // A 200 can still report an incomplete, capped data-source query.
      if (page.request_status !== undefined && record(page.request_status).type !== "complete") throw new NotionIncomplete("Notion capped or did not complete a query");
      for (const item of page.results) yield record(item);
      if (!page.has_more) return;
      cursor = text(page.next_cursor);
      if (!cursor || cursors.has(cursor)) throw new NotionIncomplete("pagination did not advance");
      cursors.add(cursor);
    }
    throw new NotionIncomplete("pagination exceeded its safety bound");
  }

  page(id: string): Promise<NotionValue> { return this.call(`/v1/pages/${encodeURIComponent(id)}`); }
  block(id: string): Promise<NotionValue> { return this.call(`/v1/blocks/${encodeURIComponent(id)}`); }
  database(id: string): Promise<NotionValue> { return this.call(`/v1/databases/${encodeURIComponent(id)}`); }
  dataSource(id: string): Promise<NotionValue> { return this.call(`/v1/data_sources/${encodeURIComponent(id)}`); }
  children(id: string): AsyncIterable<NotionValue> { return this.list(`/v1/blocks/${encodeURIComponent(id)}/children`); }
  search(kind: "page" | "data_source"): AsyncIterable<NotionValue> { return this.list("/v1/search", { filter: { property: "object", value: kind } }); }
  /** Inclusive created-time windows cross Notion's query cap without dropping equal-time rows.
   * A cap with >10k rows in one creation minute cannot be partitioned this way: fail incomplete. */
  async *rows(id: string): AsyncIterable<NotionValue> {
    const seen = new Set<string>();
    let boundary: string | undefined;
    for (let window = 0; window < 10_000; window += 1) {
      let cursor: string | undefined, lastCreated: string | undefined, capped = false;
      const cursors = new Set<string>();
      for (let n = 0; n < 10_000; n += 1) {
        const page = await this.call(`/v1/data_sources/${encodeURIComponent(id)}/query`, {
          page_size: 100, sorts: [{ timestamp: "created_time", direction: "ascending" }],
          ...(cursor ? { start_cursor: cursor } : {}),
          ...(boundary ? { filter: { timestamp: "created_time", created_time: { on_or_after: boundary } } } : {}),
        });
        if (!Array.isArray(page.results) || typeof page.has_more !== "boolean") throw new NotionIncomplete("a row query had no results or has_more");
        if (page.request_status !== undefined) {
          const status = record(page.request_status).type;
          if (status === "incomplete") capped = true;
          else if (status !== "complete") throw new NotionIncomplete("a row query's completion status is unknown");
        }
        for (const raw of page.results) {
          const object = record(raw), objectId = requiredId(object.id);
          const created = text(object.created_time);
          if (created && Number.isFinite(Date.parse(created))) lastCreated = created;
          if (!seen.has(objectId)) { seen.add(objectId); yield object; }
        }
        if (!page.has_more) break;
        cursor = text(page.next_cursor);
        if (!cursor || cursors.has(cursor) || n === 9999) throw new NotionIncomplete("row pagination did not advance");
        cursors.add(cursor);
      }
      if (!capped) return;
      if (!lastCreated || (boundary && Date.parse(lastCreated) <= Date.parse(boundary))) throw new NotionIncomplete("a capped query cannot advance its creation-time window; existing rows are preserved");
      boundary = lastCreated;
    }
    throw new NotionIncomplete("row query windows exceeded their safety bound");
  }
}
