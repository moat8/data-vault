import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import type { AirtableBase, AirtableComment, AirtableField, AirtableJson, AirtableRecord, AirtableTable, AirtableUser } from "./airtable-api.js";

interface Placement { readonly account: string; readonly connectionName: string }
export type AirtableRaw = Placement & (
  | { readonly kind: "user"; readonly item: AirtableUser }
  | { readonly kind: "base"; readonly item: AirtableBase }
  | { readonly kind: "table"; readonly item: AirtableTable; readonly base: AirtableBase }
  | { readonly kind: "record"; readonly item: AirtableRecord; readonly base: AirtableBase; readonly table: AirtableTable }
  | { readonly kind: "comment"; readonly item: AirtableComment; readonly base: AirtableBase; readonly table: AirtableTable; readonly record: string }
);

export function airtableEntity(raw: AirtableRaw): Entity<AirtableRaw> {
  const item = raw.item;
  const title = titleOf(raw);
  const sourceUrl = raw.kind === "user" ? "https://airtable.com/account" : raw.kind === "base" ? `https://airtable.com/${item.id}`
    : raw.kind === "table" ? `https://airtable.com/${raw.base.id}/${item.id}`
    : raw.kind === "record" ? `https://airtable.com/${raw.base.id}/${raw.table.id}/${item.id}`
    : `https://airtable.com/${raw.base.id}/${raw.table.id}/${raw.record}`;
  const date = "lastUpdatedTime" in item ? item.lastUpdatedTime ?? item.createdTime : "createdTime" in item ? item.createdTime : undefined;
  return {
    stableId: providerObjectId(item.id), sourceType: "airtable", kind: raw.kind, title,
    sourceUrl, contentAt: date === undefined ? undefined : new Date(date),
    breadcrumbs: "table" in raw ? [raw.base.name, raw.table.name] : "base" in raw ? [raw.base.name] : [],
    body: raw.kind === "comment" ? raw.item.text : undefined, raw,
  };
}

function titleOf(raw: AirtableRaw): string {
  let title: string;
  switch (raw.kind) {
    case "user": title = raw.item.email || raw.item.id; break;
    case "base": case "table": title = raw.item.name; break;
    case "comment": title = raw.item.text.length > 50 ? `${raw.item.text.slice(0, 50)}...` : raw.item.text || `Comment ${raw.item.id}`; break;
    case "record": {
      // Preserve the fork's first nonempty scalar name, not a new primary-field naming policy.
      const value = Object.values(raw.item.fields).find((value) => typeof value === "string" ? value.trim() !== "" : (typeof value === "number" && value !== 0) || value === true);
      title = value === undefined ? raw.item.id : (typeof value === "boolean" ? "True" : String(value).trim()).slice(0, 100);
      break;
    }
  }
  return title.trim() === "" ? raw.item.id : title.replace(/[\r\n]+/g, " ");
}

export function stableJson(value: AirtableJson): string {
  const ordered = (input: AirtableJson): AirtableJson => Array.isArray(input) ? input.map(ordered)
    : input !== null && typeof input === "object" ? Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => [key, ordered(value)])) : input;
  return JSON.stringify(ordered(value));
}

/** Attachment capabilities expire; keep their metadata but never fetch/render transient URLs. */
export function projectRecord(record: AirtableRecord, table: AirtableTable): AirtableRecord {
  const attachmentFields = new Set(table.fields.filter(attachmentField).map((field) => field.name));
  const removeUrls = (value: AirtableJson): AirtableJson => Array.isArray(value) ? value.map(removeUrls)
    : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "url").map(([key, value]) => [key, removeUrls(value)])) : value;
  return { ...record, fields: Object.fromEntries(Object.entries(record.fields).map(([key, value]) => [key, attachmentFields.has(key) ? removeUrls(value) : value])) };
}

/** Airtable field-model: computed options.result carries the underlying field type/options. */
function attachmentField(field: AirtableField): boolean {
  let config: AirtableJson = { type: field.type, options: field.options ?? null };
  while (config !== null && typeof config === "object" && !Array.isArray(config)) {
    const row = config as Record<string, AirtableJson>;
    if (row.type === "multipleAttachments") return true;
    if (row.type !== "multipleLookupValues" && row.type !== "rollup" && row.type !== "formula") return false;
    const options = row.options;
    config = options !== null && typeof options === "object" && !Array.isArray(options)
      ? (options as Record<string, AirtableJson>).result ?? null : null;
  }
  return false;
}
