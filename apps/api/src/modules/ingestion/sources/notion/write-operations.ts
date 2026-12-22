import { z } from "zod";
import { defineSourceOperation } from "../../source-operation.js";
import { HttpResponseError, type HttpRequest } from "../../transport.js";
import { notionId as id, page, block } from "./operation-schemas.js";
import { committedEvidence, updatePageBody, updateBlockBody } from "./write-schemas.js";

const root = "https://api.notion.com/v1";
const requirements = {any_of: [{all: [{kind: "provider_capability" as const, value: "Update content"}]}]};
const permissionUpgrade = {
  family: "notion-update", description: "Change Notion page properties and blocks, trash and restore", flow: "oauth" as const,
  instructions: "Ask the integration maintainer to enable Update content in the same public Notion integration, then authorize again with the same workspace and person. Read, Insert and Update content are independent capabilities; sharing the target or its parent is also required. Capability may remain unknown after sign-in. Expired or revoked access requires owner sign-in again and cannot renew automatically. Writes can overwrite concurrent edits; reconcile an unknown outcome before another command. The Vault updates through normal sync.",
  profiles: [{id: "update", description: "Update content and target access; preserve the same workspace and owner", requested_scopes: [], requirements}],
};
function write<I extends z.ZodType, R extends z.ZodType>(inputSchema: I, nativeResult: R, description: string, request: (input: z.input<I>) => HttpRequest) {
  const resultSchema = z.union([nativeResult, committedEvidence]);
  return defineSourceOperation({description: `${description} Update content and target sharing are independent. One command; last-write-wins with provider concurrency, no general revision/ETag or read-and-compare CAS. Unknown requires reconciliation, never automatic retry.`, effect: "write", inputSchema,
    resultSchema, requirements, permissionUpgrade,
    execute: async (input, context) => {
      const nativeRequest = request(input);
      try {
        const response = await context.mutate({...nativeRequest, headers: {"Notion-Version": "2026-03-11", "content-type": "application/json"}}, response => response.status === 200 ? "succeeded" : undefined);
        return response.status === 200 ? {outcome: "succeeded" as const, result: response.json<z.input<typeof resultSchema>>()} : {outcome: "unknown" as const};
      } catch (error) {
        if (error instanceof HttpResponseError) {
          const refusal = z.object({object: z.literal("error"), status: z.number().int(), code: z.string(), additional_data: z.object({committed_resource_id: id}).catchall(z.json()).optional()}).catchall(z.json()).safeParse(error.response.json());
          if (refusal.success && refusal.data.status === error.response.status) {
            // Existing-object ID alone proves neither complete update nor the requested trash state.
            const committed = refusal.data.additional_data?.committed_resource_id;
            const target = new URL(nativeRequest.url).pathname.split("/").at(-1)!;
            if (error.response.status === 503 && refusal.data.code === "service_unavailable" && committed && committed.replaceAll("-", "").toLowerCase() === target.replaceAll("-", "").toLowerCase()) return {outcome: "unknown" as const, result: {object: "moat8_notion_committed_evidence" as const, committed_resource_id: committed}};
            if ([[400, "validation_error"], [400, "invalid_json"], [401, "unauthorized"], [403, "restricted_resource"], [404, "object_not_found"], [429, "rate_limited"]].some(([status, code]) => status === refusal.data.status && code === refusal.data.code)) return {outcome: "rejected" as const};
            if (error.response.status === 409 && refusal.data.code === "conflict_error") return {outcome: "conflict" as const};
          }
        }
        throw error;
      }
    },
  });
}
export const notionWriteOperations = {
  "pages.update": write(z.strictObject({page_id: id, body: updatePageBody}), page,
    "Replace supplied page properties/icon/cover; omitted fields keep values, arrays replace and native null clears. No parent/schema/template/erase_content/lock/archive or trash fields.", input => ({method: "PATCH", url: `${root}/pages/${input.page_id}`, body: JSON.stringify(input.body)})),
  "blocks.update": write(z.strictObject({block_id: id, body: updateBlockBody}), block,
    "Replace fields of one existing matching block type. Omitted fields keep values; no type change, children, read-only block, column_list or upload. A legacy template block payload edits text only, never applies a page template.", input => ({method: "PATCH", url: `${root}/blocks/${input.block_id}`, body: JSON.stringify(input.body)})),
  "pages.set_trash": write(z.strictObject({page_id: id, in_trash: z.boolean()}), page,
    "Trash or restore one page with native in_trash; no permanent delete.", input => ({method: "PATCH", url: `${root}/pages/${input.page_id}`, body: JSON.stringify({in_trash: input.in_trash})})),
  "blocks.set_trash": write(z.strictObject({block_id: id, in_trash: z.boolean()}), block,
    "Trash one block with DELETE or restore with PATCH in_trash:false. Both are semantic writes, never permanent delete; an ambiguous DELETE is not success.", input => ({method: input.in_trash ? "DELETE" : "PATCH", url: `${root}/blocks/${input.block_id}`, ...(input.in_trash ? {} : {body: JSON.stringify({in_trash: false})})})),
};
