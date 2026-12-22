import { z } from "zod";
import { validOperationJson } from "../../../../platform/http/source-operation-body.js";

// Materialized from Notion2026-03-11 references linked in contracts/notion.md; no remote schemas.
export const notionId = z.string().regex(/^(?:[0-9A-Fa-f]{32}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$/);
const name = z.string().min(1).max(4096);
const cursor = z.string().min(1).max(4096);
const pageSize = z.number().int().min(1).max(100);
export const pageArgs = {start_cursor: cursor.optional(), page_size: pageSize.optional()};
export const filterProperties = z.array(name).min(1).max(100).optional();
export const propertyId = z.string().min(1).max(4096).regex(/^(?!(?:\.|%2[eE]){1,2}$)(?:[A-Za-z0-9_~.-]|%[0-9A-Fa-f]{2})+$/, "Property ID must be one encoded segment without dot traversal");
const direction = z.enum(["ascending", "descending"]);
export const searchBody = z.strictObject({
  query: z.string().optional(), ...pageArgs,
  sort: z.union([z.strictObject({timestamp: z.literal("last_edited_time"), direction}), z.strictObject({property: z.literal("relevance")})]).optional(),
  filter: z.union([z.strictObject({property: z.literal("object"), value: z.enum(["page", "data_source"]), in_trash: z.boolean().optional()}), z.strictObject({in_trash: z.boolean()})]).optional(),
});
// Structural unions preserve single-operator requirements in discovery and generated JSON Schema.
const oneCondition = (fields: Record<string, z.ZodType>) => z.union(Object.entries(fields).map(([key, value]) => z.strictObject({[key]: value})));
const empty = {is_empty: z.literal(true), is_not_empty: z.literal(true)};
const text = z.string().max(2000);
const textCondition = oneCondition({...empty, equals: text, does_not_equal: text, contains: text, does_not_contain: text, starts_with: text, ends_with: text});
const numberCondition = oneCondition({...empty, equals: z.number(), does_not_equal: z.number(), greater_than: z.number(), less_than: z.number(), greater_than_or_equal_to: z.number(), less_than_or_equal_to: z.number()});
const checkboxCondition = oneCondition({equals: z.boolean(), does_not_equal: z.boolean()});
const dateCondition = oneCondition({...empty,
  equals: text, before: text, after: text, on_or_before: text, on_or_after: text,
  past_week: z.strictObject({}), past_month: z.strictObject({}), past_year: z.strictObject({}),
  next_week: z.strictObject({}), next_month: z.strictObject({}), next_year: z.strictObject({}), this_week: z.strictObject({}),
});
const values = z.union([text, z.array(text).min(1).max(100)]);
const selectCondition = oneCondition({...empty, equals: values, does_not_equal: values});
const containsCondition = (value: z.ZodType) => oneCondition({...empty, contains: value, does_not_contain: value});
const peopleCondition = containsCondition(z.union([notionId, z.literal("me")]));
const conditions = {
  title: textCondition, rich_text: textCondition, url: textCondition, email: textCondition, phone_number: textCondition,
  number: numberCondition, checkbox: checkboxCondition, date: dateCondition,
  select: selectCondition, status: selectCondition, multi_select: containsCondition(values),
  people: peopleCondition, relation: containsCondition(notionId), files: oneCondition(empty),
  verification: oneCondition({status: z.enum(["verified", "expired", "none"]), does_not_equal: z.enum(["verified", "expired", "none"])}),
  unique_id: numberCondition, created_by: peopleCondition, last_edited_by: peopleCondition,
  created_time: dateCondition, last_edited_time: dateCondition,
};
const {rich_text, number, checkbox, select, multi_select, relation, date, people, files, status} = conditions;
const rollupCondition = oneCondition({rich_text, number, checkbox, select, multi_select, relation, date, people, files, status});
const formula = oneCondition({string: textCondition, checkbox: checkboxCondition, number: numberCondition, date: dateCondition});
const rollup = oneCondition({any: rollupCondition, every: rollupCondition, none: rollupCondition, number: numberCondition, date: dateCondition});
const propertyFilter = z.union(Object.entries({...conditions, formula, rollup}).map(([key, value]) => z.strictObject({property: name, [key]: value, type: z.literal(key).optional()})));
const leaf = z.union([propertyFilter, z.strictObject({timestamp: z.literal("created_time"), created_time: dateCondition}), z.strictObject({timestamp: z.literal("last_edited_time"), last_edited_time: dateCondition})]);
// Notion permits at most two levels of compound conditions.
const inner = z.union([leaf, z.strictObject({and: z.array(leaf).min(1).max(100)}), z.strictObject({or: z.array(leaf).min(1).max(100)})]);
const filter = z.union([leaf, z.strictObject({and: z.array(inner).min(1).max(100)}), z.strictObject({or: z.array(inner).min(1).max(100)})]);
export const queryBody = z.strictObject({...pageArgs, filter: filter.optional(),
  sorts: z.array(z.union([z.strictObject({property: name, direction}), z.strictObject({timestamp: z.enum(["created_time", "last_edited_time"]), direction})])).max(100).optional(),
  is_archived: z.boolean().optional(), result_type: z.enum(["page", "data_source"]).optional(),
});
export function boundedBody<T extends z.ZodType>(schema: T) {
  return schema.refine(body => new TextEncoder().encode(JSON.stringify({...body as object, page_size: (body as {page_size?: number}).page_size ?? 100})).length <= 500_000, "Notion body exceeds500000 UTF-8 bytes");
}
// Check original JSON too: reconstructed catchalls skip native __proto__ values.
const rawJson = z.unknown().refine(validOperationJson, "Bounded native JSON required");
export const page = z.intersection(rawJson, z.object({object: z.literal("page"), id: notionId}).catchall(z.json()));
export const block = z.intersection(rawJson, z.object({object: z.literal("block"), id: notionId}).catchall(z.json()));
export const database = z.object({object: z.literal("database"), id: notionId,
  data_sources: z.array(z.object({id: notionId, name: z.string()}).catchall(z.json())).optional(),
}).catchall(z.json());
export const dataSource = z.object({object: z.literal("data_source"), id: notionId}).catchall(z.json());
const propertyItem = z.object({object: z.literal("property_item"), id: z.string(), type: z.string()}).catchall(z.json());
export function list<T extends z.ZodType>(item: T) {
  return z.object({object: z.literal("list"), type: z.string(), results: z.array(item), has_more: z.boolean(), next_cursor: z.string().nullable()}).catchall(z.json());
}
export const propertyResult = z.union([propertyItem, list(propertyItem)]);
export const searchResult = list(z.union([page, dataSource]));
export const markdown = z.object({object: z.literal("page_markdown"), id: notionId, markdown: z.string(), truncated: z.boolean(),
  unknown_block_ids: z.array(notionId).max(100),
  warnings: z.array(z.object({code: z.string(), message: z.string()}).catchall(z.json())).max(100).optional(),
}).catchall(z.json());
