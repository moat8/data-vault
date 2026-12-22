import { createHash } from "node:crypto";
import { stableIdToken } from "../../../export/path-rules.js";
import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { adfToMarkdown } from "../jira/adf.js";
import { CONFLUENCE_SOURCE_TYPE } from "./config.js";
import { CONFLUENCE_PAGE_KIND, type ConfluenceContent, type ConfluenceKind, type ConfluenceListed, type ConfluenceSite, type ConfluenceSpace, NUMERIC_ID } from "./confluence-api.js";

/**
 * **The file, its path and its id**. One Markdown file per page or blog post, Notion's shape
 * with Jira's account folder:
 *
 * ```
 * confluence/<Connection name>__<accountId>/<site name>/<SPACE KEY>/pages/<title>__<cloudId_pageId>.md
 * confluence/<Connection name>__<accountId>/<site name>/<SPACE KEY>/blog/<title>__<cloudId_blogpostId>.md
 * ```
 *
 * Flat per space: a page's ancestors are not in the path or the file (v2 names them only by id, and a
 * parent's rename would move every descendant); its parent's id is in the front matter, which is what
 * an agent joins on. The body is the page's ADF through Jira's converter. Sanitising and byte caps are
 * the Exporter's.
 */

const CLOUD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A fixed English constant: a locale change would otherwise move every such file. */
const CONFLUENCE_UNTITLED = "Untitled";

export interface ConfluenceRaw {
  readonly account: string;
  readonly connectionName: string;
  readonly site: ConfluenceSite;
  readonly space: ConfluenceSpace;
  readonly kind: ConfluenceKind;
  readonly content: ConfluenceContent;
}

/** A page or blog post this Source cannot address: no usable cloud id or numeric id. */
export class ConfluenceObjectUnaddressable extends Error {
  constructor(reason: string) {
    super(`a Confluence object cannot be placed: ${reason}`);
    this.name = "ConfluenceObjectUnaddressable";
  }
}

/** `<cloudId>:<id>` — Confluence mints content ids per site, so the site is part of the id. */
export function confluenceObjectId(cloudId: string, id: string): string {
  if (!CLOUD_ID.test(cloudId) || !NUMERIC_ID.test(id)) throw new ConfluenceObjectUnaddressable(`${JSON.stringify(cloudId)}:${JSON.stringify(id)} is not <cloudId>:<id>`);
  return `${cloudId}:${id}`;
}

export function parseConfluenceObjectId(objectId: string): { readonly cloudId: string; readonly id: string } | undefined {
  const at = objectId.indexOf(":");
  const cloudId = objectId.slice(0, at);
  const id = objectId.slice(at + 1);
  return at > 0 && CLOUD_ID.test(cloudId) && NUMERIC_ID.test(id) ? { cloudId, id } : undefined;
}

/**
 * **The census version**: 32 hex of sha-256 over what the file shows that a listing can see — the
 * version number (every body or title edit moves it), the title, the parent, the space and the site.
 * JSON, so a `|` in a title cannot blur two fields.
 */
export function confluenceVersion(listed: Omit<ConfluenceListed, "id">, space: ConfluenceSpace, site: ConfluenceSite): string {
  const canonical = JSON.stringify([listed.version, listed.title, listed.parentId, space.key, space.name, site.name]);
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32);
}

export function confluenceTitle(content: Pick<ConfluenceContent, "title">): string {
  return content.title.trim() || CONFLUENCE_UNTITLED;
}

export function confluenceUrl(raw: Pick<ConfluenceRaw, "site" | "content">): string | undefined {
  return raw.content.webui === null ? undefined : `${raw.site.url}/wiki${raw.content.webui}`;
}

function confluencePath(raw: ConfluenceRaw): readonly string[] {
  const id = confluenceObjectId(raw.site.cloudId, raw.content.id);
  return [
    CONFLUENCE_SOURCE_TYPE,
    `${raw.connectionName}__${raw.account}`,
    raw.site.name,
    raw.space.key,
    raw.kind === CONFLUENCE_PAGE_KIND ? "pages" : "blog",
    `${confluenceTitle(raw.content)}__${stableIdToken(id)}.md`,
  ];
}

export function normalizeConfluenceEntity(entity: Entity<ConfluenceRaw>): readonly VaultFile[] {
  return [{ segments: confluencePath(entity.raw), kind: entity.raw.kind, content: new TextEncoder().encode(renderConfluence(entity.raw)) }];
}

function renderConfluence(raw: ConfluenceRaw): string {
  const { content, space, site } = raw;
  const title = confluenceTitle(content);
  const url = confluenceUrl(raw);
  const fields: readonly (readonly [string, string | null | undefined])[] = [
    ["moat8_kind", raw.kind],
    ["moat8_source_type", CONFLUENCE_SOURCE_TYPE],
    ["moat8_source_object_id", confluenceObjectId(site.cloudId, content.id)],
    ["moat8_title", title],
    ["moat8_source_url", url],
    ["moat8_confluence_site", site.name],
    ["moat8_confluence_space_key", space.key],
    ["moat8_confluence_space_name", space.name],
    ["moat8_confluence_parent_id", content.parentId],
    ["moat8_confluence_version", String(content.version)],
    ["moat8_created_at", content.createdAt],
    ["moat8_updated_at", content.updatedAt],
  ];
  const front = fields.flatMap(([key, value]) => (value === undefined || value === null || value === "" ? [] : [`${key}: ${JSON.stringify(value)}`]));
  const details = [`- **Space:** ${space.key} · ${space.name}`, ...(url === undefined ? [] : [`- **Confluence:** ${url}`])];
  const body = adfToMarkdown(content.adf);
  return `---\n${front.join("\n")}\n---\n\n# ${title}\n\n${details.join("\n")}${body === "" ? "" : `\n\n${body}`}\n`;
}
