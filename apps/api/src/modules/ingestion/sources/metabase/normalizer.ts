import type { VaultFile } from "../../../export/vault-file.js";
import { stableIdToken } from "../../../export/path-rules.js";
import type { Entity } from "../../entity.js";
import { METABASE_SOURCE_TYPE } from "./config.js";
import { type MetabaseRaw, metabaseItem, requiredParameters } from "./raw.js";

/** A question's definition and its current rows are different Manifest objects. */
export function normalizeMetabaseEntity(entity: Entity<MetabaseRaw>): readonly VaultFile[] {
  const raw = entity.raw;
  const { item, route } = metabaseItem(raw);
  const folder = route === "dashboard" ? "dashboards" : "questions";
  const extension = raw.kind === "question_result" ? ".csv" : ".md";
  const segments = ["metabase", new URL(raw.origin).host, folder, ...raw.collections, `${item.name}__${stableIdToken(String(item.id))}${extension}`];
  if (raw.kind !== "question_result") return [{ segments, kind: raw.kind, content: new TextEncoder().encode(renderDocument(raw)) }];
  if (!(raw.csv instanceof Uint8Array)) return [{ segments, kind: raw.kind, unretrievable: raw.csv }];
  return [{ segments, kind: raw.kind, content: raw.csv }];
}

export function renderDocument(raw: Exclude<MetabaseRaw, { readonly kind: "question_result" }>): string {
  const { item, route } = metabaseItem(raw);
  const lines = [
    "---",
    `moat8_kind: ${raw.kind}`,
    `moat8_source_type: ${METABASE_SOURCE_TYPE}`,
    `moat8_source_object_id: ${JSON.stringify(String(item.id))}`,
    `moat8_title: ${JSON.stringify(item.name)}`,
    `moat8_source_url: ${JSON.stringify(`${raw.origin}/${route}/${item.id}`)}`,
    "---",
    "",
    `# ${oneLine(item.name)}`,
    "",
  ];
  if (item.description) lines.push(item.description.trim(), "");
  if (raw.collections.length) lines.push(`Collection: ${raw.collections.map(oneLine).join(" / ")}`, "");
  if (raw.kind === "question") {
    if (raw.card.display) lines.push(`Visualization: ${oneLine(raw.card.display)}`, "");
    const needed = requiredParameters(raw.card);
    if (needed.length) {
      lines.push("## Result", "", "No CSV: this question's result needs parameters.", "");
      lines.push("Required parameters:", "", ...needed.map((name) => `- ${oneLine(name)}`), "");
    }
    const query = raw.card.dataset_query;
    if (query !== undefined) {
      lines.push("## Query", "");
      const native = nativeSql(query);
      // A query-builder question's JSON names tables and fields by Metabase's internal ids: noise in a Vault.
      if (native === undefined) lines.push("Built in the query builder; open the question in Metabase to see its query.", "");
      else lines.push("```sql", native, "```", "");
    }
  } else {
    lines.push("## Dashboard", "");
    if (raw.dashboard.tabs) lines.push("Tabs:", "", ...raw.dashboard.tabs.map((tab) => `- ${oneLine(labelOf(tab))}`), "");
    if (raw.dashboard.dashcards) lines.push("Cards:", "", ...raw.dashboard.dashcards.map((card) => `- ${oneLine(labelOf(card))}`), "");
    if (raw.dashboard.parameters?.length) lines.push("Parameters:", "", "```json", JSON.stringify(raw.dashboard.parameters, null, 2), "```", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** Legacy `native.query`, or v0.63's one native stage; a stage built on top would make the SQL half the story. */
function nativeSql(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const query = value as Record<string, unknown>;
  const native = query.native;
  if (native !== null && typeof native === "object") {
    const sql = (native as Record<string, unknown>).query;
    return typeof sql === "string" ? sql : undefined;
  }
  const stages = query.stages;
  if (!Array.isArray(stages) || stages.length !== 1) return undefined;
  const stage = stages[0] as Record<string, unknown> | null;
  return stage?.["lib/type"] === "mbql.stage/native" && typeof stage.native === "string" ? stage.native : undefined;
}

function labelOf(value: unknown): string {
  if (value === null || typeof value !== "object") return "Untitled item";
  const item = value as Record<string, unknown>;
  if (typeof item.name === "string") return item.name;
  const card = item.card;
  if (card && typeof card === "object" && typeof (card as Record<string, unknown>).name === "string") {
    return (card as Record<string, unknown>).name as string;
  }
  // A text or heading card has no card of its own: its text is in the dashcard's visualization settings.
  const settings = item.visualization_settings;
  const text = settings && typeof settings === "object" ? (settings as Record<string, unknown>).text : undefined;
  const words = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (words) return `Text: "${words}"`;
  return typeof item.id === "number" ? `Item ${item.id}` : "Untitled item";
}
