import { z } from "zod";
import { defineSourceOperation, type SourceMutationResult } from "../../source-operation.js";
import { HttpResponseError } from "../../transport.js";
import { notionId, markdown } from "./operation-schemas.js";

const command = z.discriminatedUnion("type", [
  z.strictObject({type: z.literal("update_content"), update_content: z.strictObject({content_updates: z.array(z.strictObject({old_str: z.string().min(1), new_str: z.string(), replace_all_matches: z.boolean().optional()})).min(1).max(100)})}),
  z.strictObject({type: z.literal("replace_content"), replace_content: z.strictObject({new_str: z.string()})}),
  z.strictObject({type: z.literal("insert_content"), insert_content: z.union([
    z.strictObject({content: z.string(), after: z.string()}),
    z.strictObject({content: z.string(), position: z.strictObject({type: z.enum(["start", "end"])}).optional()}),
  ])}),
  z.strictObject({type: z.literal("replace_content_range"), replace_content_range: z.strictObject({content: z.string(), content_range: z.string()})}),
]);
const completion = z.object({object: z.literal("page_markdown"), warnings: markdown.shape.warnings}).catchall(z.unknown());
const task = z.strictObject({object: z.literal("async_task"), id: z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/)});
const taskEvidence = task.loose();
const refusal = z.object({object: z.literal("error"), status: z.number().int(), code: z.string()}).catchall(z.json());
const committed = z.strictObject({object: z.literal("moat8_notion_committed_evidence"), committed_resource_id: notionId});
const committedError = refusal.extend({additional_data: z.object({committed_resource_id: notionId}).catchall(z.json())});
const refusals: Readonly<Record<number, string>> = {400: "validation_error", 401: "unauthorized", 403: "restricted_resource", 404: "object_not_found", 429: "rate_limited"};
const writeResult = z.union([markdown, task, committed]).describe("Native Markdown after synchronous processing, or a safe first-response-only task/committed-evidence reference with unknown completion. update_content200 plus typed no_match proves partial/rejected remainder without successful indices/counts. A multi-edit200 with unavailable completion/warnings retains partial/unknown remainder; a single-edit200 proves completion. Truncated describes the result, not partial effect. Replay/status retain no result.");
function nativeBody(body: z.input<typeof command>) {
  const fixed = {markdown_version: "v2", allow_async: false};
  switch (body.type) {
    case "update_content": return {...body, update_content: {...body.update_content, allow_deleting_content: false}, ...fixed};
    case "replace_content": return {...body, replace_content: {...body.replace_content, allow_deleting_content: false}, ...fixed};
    case "replace_content_range": return {...body, replace_content_range: {...body.replace_content_range, allow_deleting_content: false}, ...fixed};
    case "insert_content": return {...body, ...fixed};
  }
}

export const markdownUpdate = defineSourceOperation({
  description: "Execute one synchronous Markdown v2 command. Update content and target sharing are independent requirements. Text/newlines and warnings remain native. update_content200 plus typed no_match is partial without successful edit indices/counts; other warnings and truncation do not imply partial effect. A multi-edit200 without available completion/warnings retains partial with unknown remainder, while a single-edit200 proves completion despite result loss. Unexpected202 and ambiguous503/timeout without completion proof are unknown, with no polling/retry. No async, child-page/database deletion, revision/CAS or immediate Vault publication. Reconcile partial/unknown before another command; replay/status retain no content.",
  effect: "write",
  inputSchema: z.strictObject({page_id: notionId, body: command.refine(value => new TextEncoder().encode(JSON.stringify(nativeBody(value))).length <= 500_000, "Notion body exceeds500000 UTF-8 bytes")}),
  resultSchema: writeResult,
  requirements: {any_of: [{all: [{kind: "provider_capability", value: "Update content"}]}]},
  execute: async (input, context): Promise<SourceMutationResult<z.input<typeof writeResult>>> => {
    const updates = input.body.type === "update_content" ? input.body.update_content.content_updates : undefined;
    const unavailableOutcome = updates && updates.length > 1 ? "partial" : "succeeded";
    let completed200 = false;
    try {
      const response = await context.mutate({method: "PATCH", url: `https://api.notion.com/v1/pages/${input.page_id}/markdown`, headers: {"Notion-Version": "2026-03-11", "content-type": "application/json"}, body: JSON.stringify(nativeBody(input.body))}, evidence => {
        if (evidence.status !== 200) return undefined;
        completed200 = true;
        // All-miss is a validation_error;200 proves applied work before its warnings are available.
        return unavailableOutcome;
      });
      const result = response.json<z.input<typeof markdown>>();
      if (response.status !== 200) {
        const pending = taskEvidence.safeParse(result);
        return pending.success ? {outcome: "unknown", result: {object: "async_task", id: pending.data.id}} : {outcome: "unknown"};
      }
      if (input.body.type === "update_content") {
        // Only typed no_match proves misses plus some applied edits; no successful edit count follows.
        const facts = completion.safeParse(result);
        if (!facts.success) return {outcome: unavailableOutcome, result};
        if (facts.data.warnings?.some(warning => warning.code === "no_match")) return {outcome: "partial", result, details: {remainder: "rejected"}};
      }
      return {outcome: "succeeded", result};
    } catch (error) {
      if (completed200) return {outcome: unavailableOutcome};
      if (error instanceof HttpResponseError) {
        const body = error.response.json();
        if (error.response.status === 503) {
          const facts = committedError.safeParse(body);
          if (facts.success && facts.data.status === 503 && facts.data.code === "service_unavailable" && facts.data.additional_data.committed_resource_id.replaceAll("-", "").toLowerCase() === input.page_id.replaceAll("-", "").toLowerCase()) {
            // Existing-object ID alone does not prove the complete Markdown command.
            return {outcome: "unknown", result: {object: "moat8_notion_committed_evidence", committed_resource_id: facts.data.additional_data.committed_resource_id}};
          }
        }
        const facts = refusal.safeParse(body);
        if (facts.success && facts.data.status === error.response.status && refusals[error.response.status] === facts.data.code) return {outcome: "rejected"};
      }
      throw error;
    }
  },
});
