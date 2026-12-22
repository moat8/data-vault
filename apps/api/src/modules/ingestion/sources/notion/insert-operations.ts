import { z } from "zod";
import { defineSourceOperation, type SourceMutationResult, type SourceWriteOperationContext } from "../../source-operation.js";
import { HttpResponseError, type HttpRequest } from "../../transport.js";
import { notionId, page, block, list } from "./operation-schemas.js";
import { createPageBody, createNativeBody, nativeBodyWithinLimit, appendBody, committedEvidence, blockStats } from "./insert-schemas.js";

const insertRequirements = {any_of: [{all: [{kind: "provider_capability" as const, value: "Insert content"}]}]};
const permissionUpgrade = {
  family: "insert-content", description: "Create Notion pages and append blocks", flow: "oauth" as const,
  instructions: "Ask the integration maintainer to enable Insert content in the same public Notion integration while keeping Read content for synchronization. Read content, Insert content and Update content are independent capabilities, not alternatives. Then reauthorize this same Connection with the same workspace and person, and share the destination page or data source parent with the integration. Sharing does not enable Insert content. Capabilities may remain unknown after reauthorization; empty OAuth scopes do not prove access. Expired or revoked access requires sign-in again; it cannot renew automatically.",
  profiles: [{id: "insert-content", description: "Reauthorize after maintainer enables Insert content and parent sharing", requested_scopes: [], requirements: insertRequirements}],
};
const headers = {"Notion-Version": "2026-03-11", "content-type": "application/json"};
const appendResult = list(block);
const createResult = z.union([page, committedEvidence]);
const appendWriteResult = z.union([appendResult, committedEvidence]);
const committedError = z.object({object: z.literal("error"), status: z.literal(503).optional(), code: z.literal("service_unavailable"), additional_data: z.object({committed_resource_id: notionId, committed_child_ids: z.array(notionId).max(100).optional()})});
const refusal = z.object({object: z.literal("error"), status: z.number().int(), code: z.string()});
const sameId = (a: string, b: string) => a.replaceAll("-", "").toLowerCase() === b.replaceAll("-", "").toLowerCase();

async function insert<R>(context: SourceWriteOperationContext, request: HttpRequest, command: {kind: "create"; parent: string; content: boolean} | {kind: "append"; parent: string; children: number; nested: boolean}): Promise<SourceMutationResult<R | z.input<typeof committedEvidence>>> {
  try {
    const response = await context.mutate(request, response => response.status === 200 ? "succeeded" : undefined);
    return {outcome: response.status === 200 ? "succeeded" : "unknown", result: response.status === 200 ? response.json<R>() : undefined};
  } catch (error) {
    if (!(error instanceof HttpResponseError)) throw error;
    let body: unknown;
    try {body = error.response.json();} catch {throw error;}
    const rejected = refusal.safeParse(body);
    if (rejected.success && rejected.data.status === error.response.status && ((rejected.data.status === 400 && rejected.data.code === "validation_error") || (rejected.data.status === 403 && rejected.data.code === "restricted_resource") || (rejected.data.status === 404 && rejected.data.code === "object_not_found"))) return {outcome: "rejected"};
    if (error.response.status !== 503) throw error;
    const parsed = committedError.safeParse(body);
    if (!parsed.success) throw error;
    const facts = parsed.data.additional_data;
    const result = {object: "moat8_notion_committed_evidence" as const, ...facts};
    if (command.kind === "create") {
      if (facts.committed_child_ids !== undefined || sameId(facts.committed_resource_id, command.parent)) throw error;
      return {outcome: command.content ? "partial" : "succeeded", result, ...(command.content ? {details: {remainder: "unknown" as const}} : {})};
    }
    if (!sameId(facts.committed_resource_id, command.parent)) throw error;
    const ids = facts.committed_child_ids;
    if (ids === undefined || ids.length === 0) return {outcome: "unknown", result};
    if (ids.length > command.children || ids.some(id => sameId(id, command.parent)) || new Set(ids.map(id => id.replaceAll("-", "").toLowerCase())).size !== ids.length) throw error;
    const complete = ids.length === command.children && !command.nested;
    return {outcome: complete ? "succeeded" : "partial", result, ...(!complete ? {details: {remainder: "unknown" as const, confirmed_stages: ids.length}} : {})};
  }
}

export const notionInsertOperations = {
  "pages.create": defineSourceOperation({
    description: "Create a page under an explicitly selected shared page or data source, independently of Manifest. Insert content and parent access are independent requirements. Reconcile unknown before another command; same-key replay never creates again.",
    effect: "write",
    inputSchema: z.strictObject({body: createPageBody}),
    resultSchema: createResult,
    requirements: insertRequirements,
    permissionUpgrade,
    execute: async (input, context) => {
      const parent = "page_id" in input.body.parent ? input.body.parent.page_id : input.body.parent.data_source_id;
      return insert<z.input<typeof page>>(context, {method: "POST", url: "https://api.notion.com/v1/pages", headers, body: JSON.stringify(createNativeBody(input.body))}, {kind: "create", parent, content: !!input.body.children?.length || input.body.markdown !== undefined});
    },
  }),
  "blocks.children.append": defineSourceOperation({
    description: "Append 1–100 new direct children in request order using modern position, with at most1000 total blocks and two nested child levels. No move, chunking or fetching external references. Insert content and target sharing are independent; reconcile partial/unknown before another command.",
    effect: "write",
    inputSchema: z.strictObject({block_id: notionId, body: appendBody.refine(nativeBodyWithinLimit, "Notion body exceeds500000 UTF-8 bytes")}),
    resultSchema: appendWriteResult,
    requirements: insertRequirements,
    permissionUpgrade,
    execute: async (input, context) => {
      return insert<z.input<typeof appendResult>>(context, {method: "PATCH", url: `https://api.notion.com/v1/blocks/${input.block_id}/children`, headers, body: JSON.stringify(input.body)}, {kind: "append", parent: input.block_id, children: input.body.children.length, nested: blockStats(input.body.children).depth > 0});
    },
  }),
};
