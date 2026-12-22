import { stableIdToken } from "../../../export/path-rules.js";
import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { stableJson, type AirtableRaw } from "./raw.js";
import type { AirtableJson } from "./airtable-api.js";

/** The experimental account/kind folders remain byte-identical; paths and bytes are fused. */
export function normalizeAirtableEntity(entity: Entity<AirtableRaw>): readonly VaultFile[] {
  return [{
    segments: ["airtable", `${entity.raw.connectionName}__${entity.raw.account}`, entity.kind, `${entity.title}__${stableIdToken(entity.stableId)}.md`],
    kind: entity.kind, content: new TextEncoder().encode(renderAirtableEntity(entity)),
  }];
}

/** Pure rendering; no API, no clock, no raw response dump or download capability links. */
export function renderAirtableEntity(entity: Entity<AirtableRaw>): string {
  const raw = entity.raw;
  const lines = ["---", `moat8_kind: ${entity.kind}`, "moat8_source_type: airtable",
    `moat8_source_object_id: ${JSON.stringify(entity.stableId)}`, `moat8_title: ${JSON.stringify(entity.title)}`];
  if (entity.sourceUrl !== undefined) lines.push(`moat8_source_url: ${JSON.stringify(entity.sourceUrl)}`);
  if (entity.contentAt !== undefined) lines.push(`moat8_updated_at: ${JSON.stringify(entity.contentAt.toISOString())}`);
  lines.push("---", "", `# ${literal(entity.title)}`, "");
  if (entity.breadcrumbs.length > 0) lines.push(`- **Path:** ${entity.breadcrumbs.map(literal).join(" / ")}`, "");
  switch (raw.kind) {
    case "user":
      if (raw.item.email) lines.push(`- **Email:** ${literal(raw.item.email)}`);
      break;
    case "base":
      if (raw.item.permissionLevel) lines.push(`- **Permission level:** ${literal(raw.item.permissionLevel)}`);
      break;
    case "table":
      lines.push(`- **Views:** ${raw.item.viewCount}`, "");
      if (raw.item.description) lines.push(raw.item.description, "");
      lines.push("## Fields", "");
      for (const field of raw.item.fields) {
        lines.push(`### ${literal(field.name)}`, "", `- **Type:** ${literal(field.type)}`);
        if (field.description) lines.push(`- **Description:** ${literal(field.description)}`);
        if (field.options !== undefined) lines.push("", fence(stableJson(field.options), "json"));
        lines.push("");
      }
      break;
    case "record":
      lines.push("## Fields", "");
      for (const key of Object.keys(raw.item.fields).sort()) {
        const value = raw.item.fields[key]!;
        lines.push(`### ${literal(key)}`, "", fieldText(value), "");
      }
      break;
    case "comment":
      if (raw.item.author) {
        if (raw.item.author.name) lines.push(`- **Author:** ${literal(raw.item.author.name)}`);
        if (raw.item.author.email) lines.push(`- **Author email:** ${literal(raw.item.author.email)}`);
        if (raw.item.author.id) lines.push(`- **Author id:** ${literal(raw.item.author.id)}`);
        lines.push("");
      }
      lines.push(fence(raw.item.text, "text"));
      break;
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function fieldText(value: AirtableJson): string {
  return typeof value === "string" ? fence(value, "text") : fence(stableJson(value), "json");
}
function literal(value: string): string { return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&"); }
function fence(value: string, language: string): string {
  const runs = value.match(/`+/g) ?? [];
  const marker = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return `${marker}${language}\n${value}\n${marker}`;
}
