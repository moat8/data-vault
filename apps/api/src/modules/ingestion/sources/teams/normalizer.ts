import {stableIdToken} from "../../../export/path-rules.js";
import type {VaultFile} from "../../../export/vault-file.js";
import type {Entity} from "../../entity.js";
import type {TeamsJson} from "./teams-api.js";
import type {TeamsRaw} from "./raw.js";

export function normalizeTeamsEntity(entity: Entity<TeamsRaw>): readonly VaultFile[] {
  return [{segments: ["teams", `${entity.raw.connectionName}__${entity.raw.account}`, entity.kind, `${entity.title}__${stableIdToken(entity.stableId)}.md`],
    kind: entity.kind, content: new TextEncoder().encode(renderTeamsEntity(entity))}];
}
export function renderTeamsEntity(entity: Entity<TeamsRaw>): string {
  const raw = entity.raw;
  const lines = ["---", `moat8_kind: ${entity.kind}`, "moat8_source_type: teams", `moat8_source_object_id: ${JSON.stringify(entity.stableId)}`, `moat8_title: ${JSON.stringify(entity.title)}`];
  if (entity.sourceUrl) lines.push(`moat8_source_url: ${JSON.stringify(entity.sourceUrl)}`);
  if (raw.item.createdAt) lines.push(`moat8_created_at: ${JSON.stringify(raw.item.createdAt)}`);
  if (entity.contentAt) lines.push(`moat8_updated_at: ${JSON.stringify(entity.contentAt.toISOString())}`);
  lines.push("---", "", `# ${literal(entity.title)}`, "");
  if (raw.parents.length) lines.push(`- **Path:** ${raw.parents.map((parent) => literal(parent.title)).join(" / ")}`, "");
  const metadata = {...raw.item.fields, ...(raw.parents.length ? {parents: raw.parents.map((parent) => ({id: parent.id, name: parent.title}))} : {})};
  if (Object.keys(metadata).length) lines.push("## Metadata", "", fence(stableJson(metadata), "json"), "");
  if ("body" in raw.item) lines.push("## Message", "", fence(raw.item.body, raw.item.media), "");
  return lines.join("\n").trimEnd() + "\n";
}
function stableJson(value: TeamsJson): string {
  const ordered = (item: TeamsJson): TeamsJson => Array.isArray(item) ? item.map(ordered)
    : item !== null && typeof item === "object" ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, ordered(child)])) : item;
  return JSON.stringify(ordered(value), null, 2);
}
function literal(value: string): string { return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&"); }
function fence(value: string, language: string): string {
  let length = 3;
  for (const match of value.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const marker = "`".repeat(length);
  return `${marker}${language}\n${value}\n${marker}`;
}
