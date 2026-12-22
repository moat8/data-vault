import { createHash } from "node:crypto";
import type { ObjectRef } from "../../source-plugin.js";
import { NotionIncomplete } from "./errors.js";
import { type NotionValue, notionTitle, record, richText, text, values, requiredId } from "./notion-api.js";

/** ID-only topology and digests may survive in versions; document text never does. */
export interface NotionMetadata {
  readonly id: string;
  readonly kind: "page" | "database";
  readonly title: string;
  readonly updated: string;
  readonly url: string;
  readonly parent: { readonly kind: "page" | "database" | "data_source" | "block"; readonly id: string } | undefined;
  readonly trashed: boolean;
  readonly digest: string;
}

export function canonical(value: unknown): string {
  return JSON.stringify(stable(value));
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const input = value as NotionValue;
    // Notion-hosted files expire. Stable block/page links are rendered instead.
    if (input.type === "file" && input.file) return { type: "file", name: input.name ?? null };
    return Object.fromEntries(Object.keys(input).sort().filter((key) => key !== "request_id").map((key) => [key, stable(input[key])]));
  }
  return value;
}
export const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");

export function project(object: NotionValue, kind: "page" | "database"): NotionMetadata {
  const id = requiredId(object.id);
  if (object.object !== kind) throw new NotionIncomplete(`a ${kind} response had another object type`);
  const title = notionTitle(object);
  const updated = text(object.last_edited_time) || text(object.created_time);
  if (!updated || !Number.isFinite(Date.parse(updated))) throw new NotionIncomplete("a document had no valid edit time");
  const parent = notionParent(object.parent);
  const url = text(object.url) || `https://www.notion.so/${id.replaceAll("-", "")}`;
  const trashed = object.in_trash === true || object.archived === true;
  return { id, kind, title, updated, parent, url, trashed, digest: digest({ title, updated, parent, url, trashed, properties: object.properties ?? null, description: object.description ?? null, sources: object.data_sources ?? null }) };
}

/** Pages and databases can sit inside a toggle or another block, not only a page. */
export function notionParent(value: unknown): NotionMetadata["parent"] {
  const rawParent = value ? record(value) : {};
  const parentKind = text(rawParent.type).replace(/_id$/, "");
  if (value && !["page", "database", "data_source", "block", "workspace"].includes(parentKind)) {
    throw new NotionIncomplete("a document's parent type is unknown; its scope cannot be proved");
  }
  return parentKind === "page" || parentKind === "database" || parentKind === "data_source" || parentKind === "block"
    ? { kind: parentKind, id: requiredId(rawParent[`${parentKind}_id`]) } : undefined;
}

/** Explicit bounded reconciliation for changes without a transitive provider revision. */
export const NOTION_AUDIT_PERIOD_MS = 24 * 60 * 60 * 1000;
export function notionVersion(metadata: NotionMetadata, dependencies: unknown, now: number, children: readonly ObjectRef[] = []): string {
  const offset = Number.parseInt(digest(metadata.id).slice(0, 8), 16) % NOTION_AUDIT_PERIOD_MS;
  return `notion-native-v1:${canonical({ d: digest([metadata.digest, dependencies]), a: Math.floor((now + offset) / NOTION_AUDIT_PERIOD_MS), c: children })}`;
}
export function versionChildren(version: string | undefined): readonly ObjectRef[] | undefined {
  if (!version?.startsWith("notion-native-v1:")) return undefined;
  try {
    const decoded = record(JSON.parse(version.slice("notion-native-v1:".length)));
    if (typeof decoded.d !== "string" || !Number.isFinite(decoded.a) || !Array.isArray(decoded.c) || decoded.c.length > 2000) return undefined;
    return decoded.c.map((value) => { const child = record(value); if (child.kind !== "page" && child.kind !== "database") throw new Error(); return { kind: child.kind, sourceObjectId: requiredId(child.sourceObjectId) }; });
  } catch { return undefined; }
}

export function propertyText(property: NotionValue): string {
  const type = text(property.type);
  const value = property[type];
  if (value === null || value === undefined) return "";
  switch (type) {
    case "title": case "rich_text": return richText(value);
    case "number": case "checkbox": case "url": case "email": case "phone_number": case "created_time": case "last_edited_time": return String(value);
    case "select": case "status": return text(record(value).name);
    case "multi_select": return values(value).map((item) => text(record(item).name)).join(", ");
    case "people": return values(value).map((item) => { const p = record(item); return text(p.name) || text(p.id); }).join(", ");
    case "created_by": case "last_edited_by": return text(record(value).name) || text(record(value).id);
    case "date": { const date = record(value); return [text(date.start), text(date.end)].filter(Boolean).join(" → "); }
    case "relation": return values(value).map((item) => text(record(item).id)).join(", ");
    case "files": return values(value).map((item) => { const file = record(item); const label = text(file.name) || "File (open in Notion)"; return file.type === "external" ? `${label}: ${text(record(file.external).url)}` : label; }).join(", ");
    case "formula": case "rollup": {
      const nested = record(value);
      if (nested.type === "incomplete") throw new NotionIncomplete("a calculated property is incomplete");
      if (nested.type === "unsupported") {
        const underlying = values(nested.underlying_items).map((item) => propertyText(record(item))).join(", ");
        return `[Unsupported calculation${nested.function ? `: ${text(nested.function)}` : ""}]${underlying ? ` Underlying values: ${underlying}` : ""}`;
      }
      return nested.type === "array" ? values(nested.array).map((item) => propertyText(record(item))).join(", ") : propertyText(nested);
    }
    case "string": return text(value);
    case "boolean": return String(value);
    case "unique_id": { const unique = record(value); return `${text(unique.prefix)}${unique.prefix ? "-" : ""}${unique.number ?? ""}`; }
    case "verification": return text(record(value).state);
    default: return `[Unsupported property: ${type || "unknown"}] ${canonical(value)}`;
  }
}
