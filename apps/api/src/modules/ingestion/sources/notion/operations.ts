import { z } from "zod";
import { defineSourceOperation } from "../../source-operation.js";
import { HttpResponseError, type HttpRequest } from "../../transport.js";
import { ApiError } from "../../../../platform/http/api-error.js";
import { markdownUpdate } from "./markdown-write.js";
import { notionWriteOperations } from "./write-operations.js";
import { notionId as id, page, block, database, dataSource, propertyResult, list, boundedBody, searchBody, queryBody, filterProperties, searchResult, pageArgs, propertyId, markdown } from "./operation-schemas.js";
import { notionInsertOperations } from "./insert-operations.js";

const root = "https://api.notion.com/v1";
const requirements = {any_of: [{all: [{kind: "provider_capability" as const, value: "Read content"}]}]};
function read<I extends z.ZodType, R extends z.ZodType>(inputSchema: I, resultSchema: R, description: string, request: (input: z.input<I>) => HttpRequest) {
  return defineSourceOperation({description: `${description} Read content and target sharing are independent requirements.`, effect: "read", inputSchema, resultSchema, requirements,
    execute: async (input, context) => {
      try {
        return (await context.read({...request(input), headers: {"Notion-Version": "2026-03-11", "content-type": "application/json"}})).json<z.input<R>>();
      } catch (error) {
        if (error instanceof HttpResponseError) {
          // A target refusal says nothing about workspace-wide capabilities; never parse its prose.
          if (error.response.status === 404) throw new ApiError(404, "not_found", "Not found");
          if (error.response.status === 403) throw new ApiError(403, "forbidden", "Notion refused access to this target");
          if (error.response.status === 429) throw new ApiError(429, "rate_limited", "Notion request budget is paused");
        }
        throw error;
      }
    },
  });
}
function url(path: string, input: {filter_properties?: string[]; start_cursor?: string; page_size?: number}, paginate = false) {
  const target = new URL(`${root}/${path}`);
  for (const property of input.filter_properties ?? []) target.searchParams.append("filter_properties", property);
  if (paginate) {
    target.searchParams.set("page_size", String(input.page_size ?? 100));
    if (input.start_cursor !== undefined) target.searchParams.set("start_cursor", input.start_cursor);
  }
  return target.toString();
}
function post(path: string, input: {body?: object & {page_size?: number}; filter_properties?: string[]}): HttpRequest {
  return {method: "POST", url: url(path, input), body: JSON.stringify({...input.body, page_size: input.body?.page_size ?? 100})};
}
// Direct operations pin2026-03-11; reader and picker retain2022-06-28.
export const notionOperations = {
  ...notionInsertOperations,
  ...notionWriteOperations,
  "pages.markdown.update": markdownUpdate,
  "pages.markdown.get": read(z.strictObject({page_id: id, include_transcript: z.boolean().optional()}), markdown,
    "Read Markdown v2, including documented non-navigable block UUIDs from unknown_block_ids only on this endpoint. include_transcript defaults false. Preserve warnings, truncated and unknown_block_ids; a complete mirror or lossless round-trip is not promised.", input => {
      const target = new URL(`${root}/pages/${input.page_id}/markdown`);
      target.searchParams.set("markdown_version", "v2");
      target.searchParams.set("include_transcript", String(input.include_transcript ?? false));
      return {method: "GET", url: target.href};
    }),
  search: read(z.strictObject({body: boundedBody(searchBody).optional(), filter_properties: filterProperties}), searchResult,
    "Search one native page of titles; search is not full text and its index may lag. Preserve request_status, has_more and cursor without a completeness claim.", input => post("search", input)),
  "pages.get": read(z.strictObject({page_id: id, filter_properties: filterProperties}), page,
    "Read one original page without children or draining paginated properties.", input => ({method: "GET", url: url(`pages/${input.page_id}`, input)})),
  "pages.properties.get": read(z.strictObject({page_id: id, property_id: propertyId, ...pageArgs}), propertyResult,
    "Read one property value or property-item page. Rollup incomplete metadata remains native; no final rollup is inferred.", input => ({method: "GET", url: url(`pages/${input.page_id}/properties/${input.property_id}`, input, true)})),
  "blocks.get": read(z.strictObject({block_id: id}), block,
    "Read one original block. Unknown read block types remain data; they are not writable variants.", input => ({method: "GET", url: `${root}/blocks/${input.block_id}`})),
  "blocks.children.list": read(z.strictObject({block_id: id, ...pageArgs}), list(block),
    "Read one direct children page without traversing the block tree.", input => ({method: "GET", url: url(`blocks/${input.block_id}/children`, input, true)})),
  "databases.get": read(z.strictObject({database_id: id}), database,
    "Read a database container. Explicitly choose a returned data_sources[].id for data_sources.get/query; database ID is not a data-source ID.", input => ({method: "GET", url: `${root}/databases/${input.database_id}`})),
  "data_sources.get": read(z.strictObject({data_source_id: id}), dataSource,
    "Read a data-source schema with native property names; this is distinct from its database container.", input => ({method: "GET", url: `${root}/data_sources/${input.data_source_id}`})),
  "data_sources.query": read(z.strictObject({data_source_id: id, body: boundedBody(queryBody).optional(), filter_properties: filterProperties}), searchResult,
    "Read one data-source query page. Choose data_source_id explicitly from databases.get. request_status may be incomplete even when has_more is false; no snapshot or complete corpus is promised.", input => post(`data_sources/${input.data_source_id}/query`, input)),
};
