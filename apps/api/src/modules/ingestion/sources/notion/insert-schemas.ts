import { z } from "zod";
import { validOperationJson } from "../../../../platform/http/source-operation-body.js";
import { notionId } from "./operation-schemas.js";
import { blockObjectRequestSchema } from "./insert-schema.generated.js";
import { writableProperties, icon, cover } from "./write-schemas.js";

export const pageParent = z.union([z.strictObject({page_id: notionId, type: z.literal("page_id").optional()}), z.strictObject({data_source_id: notionId, type: z.literal("data_source_id").optional()})]);
export function blockStats(blocks: readonly unknown[]) {
  let count = 0, depth = 0;
  const walk = (items: readonly unknown[], level: number): void => {
    for (const item of items) {
      count++;
      depth = Math.max(depth, level);
      const block = item as {type: string; [key: string]: unknown};
      const payload = block[block.type] as {children?: unknown[]} | undefined;
      if (payload?.children?.length) walk(payload.children, level + 1);
    }
  };
  walk(blocks, 0);
  return {count, depth};
}
const boundedBlocks = (blocks: readonly unknown[]) => {const {count, depth} = blockStats(blocks); return count <= 1000 && depth <= 2;};
export const appendBody = z.strictObject({children: z.array(blockObjectRequestSchema).min(1).max(100).refine(boundedBlocks, "At most1000 blocks and two child levels"), position: z.union([z.strictObject({type: z.literal("start")}), z.strictObject({type: z.literal("end")}), z.strictObject({type: z.literal("after_block"), after_block: z.strictObject({id: notionId})})]).optional()});
const fields = {properties: writableProperties.optional(), icon: icon.nullable().optional(), cover: cover.nullable().optional()};
const createPageFields = z.strictObject({parent: pageParent, ...fields, children: z.array(blockObjectRequestSchema).max(100).refine(boundedBlocks, "At most1000 blocks and two child levels").optional(), markdown: z.string().optional()})
  .refine(body => body.children === undefined || body.markdown === undefined, "Choose children or markdown");
// Cross-field and byte checks must see raw properties: even an intersection drops __proto__ output.
export const createPageBody = z.intersection(z.unknown().refine(value => {
  if (!validOperationJson(value) || !value || typeof value !== "object" || Array.isArray(value)) return false;
  // This pinned intersection suppresses one-sided unknown-key issues; keep strict validation explicit.
  if (!createPageFields.safeParse(value).success) return false;
  const body = value as z.input<typeof createPageFields>;
  if (body.parent && typeof body.parent === "object" && Object.hasOwn(body.parent, "page_id")) {
    if (body.properties !== undefined && (body.properties === null || typeof body.properties !== "object" || Array.isArray(body.properties))) return false;
    if (!Object.entries(body.properties ?? {}).every(([key, value]) => key === "title" && typeof value === "object" && value !== null && Object.hasOwn(value, "title"))) return false;
  }
  return nativeBodyWithinLimit(createNativeBody(body));
}, "Page parent permits only title; final Notion body must fit500000 UTF-8 bytes"), createPageFields);

export function createNativeBody(body: z.input<typeof createPageFields>) {
  return body.markdown === undefined ? body : {...body, markdown_version: "v2", allow_async: false};
}
export function nativeBodyWithinLimit(body: object) {return new TextEncoder().encode(JSON.stringify(body)).length <= 500_000;}
export const committedEvidence = z.union([
  z.strictObject({object: z.literal("moat8_notion_committed_evidence"), committed_resource_id: notionId, committed_child_ids: z.array(notionId).max(100).optional()}),
  z.strictObject({object: z.literal("moat8_notion_committed_evidence"), committed_child_ids: z.array(notionId).max(100)}),
]).describe("Evidence only: typed committed IDs, not a complete Page or Block response. IDs are never retained in the journal or replay.");
