import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { stableIdToken } from "../../../export/path-rules.js";
import type { NotionRaw } from "./raw.js";

/** Preserve the pre-native identity, flat layout, front matter and frozen workspace folder. */
export function normalizeNotionEntity(entity: Entity<NotionRaw>): readonly VaultFile[] {
  const quote = (value: string): string => JSON.stringify(value);
  const front = [`moat8_kind: ${entity.kind}`, "moat8_source_type: notion", `moat8_source_object_id: ${quote(entity.stableId)}`, `moat8_title: ${quote(entity.title)}`];
  if (entity.sourceUrl) front.push(`moat8_source_url: ${quote(entity.sourceUrl)}`);
  if (entity.contentAt) front.push(`moat8_updated_at: ${quote(entity.contentAt.toISOString())}`);
  const details: string[] = [];
  if (entity.breadcrumbs.length) details.push(`- **Path:** ${entity.breadcrumbs.join(" / ")}`);
  for (const p of entity.raw.properties) if (p.value) details.push(`- **${p.name.replaceAll("\n", " ")}:** ${p.value.replaceAll("\n", "\n  ")}`);
  if (entity.raw.schema) details.push(`## Data sources\n\n\`\`\`json\n${entity.raw.schema}\n\`\`\``);
  const sections = [`---\n${front.join("\n")}\n---`, `# ${entity.title}`, details.join("\n"), entity.body?.trim()].filter(Boolean);
  return [{ segments: ["notion", `${entity.raw.connectionName}__${entity.raw.providerAccountId}`, entity.kind, `${entity.title}__${stableIdToken(entity.stableId)}.md`], kind: entity.kind, content: new TextEncoder().encode(`${sections.join("\n\n")}\n`) }];
}
