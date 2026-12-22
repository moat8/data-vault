import { createHash, type Hash } from "node:crypto";
import { sanitiseSegment, stableIdToken } from "../../../export/path-rules.js";
import type { ManifestFileFacts, ManifestRelatedFile } from "../../../vault/manifest-files.repository.js";
import { admitSlackFile, slackJsonHtmlCompatibility, type SlackFileAdmission } from "./attachments.js";
import { parseSlackFileAddress, slackFileAddress, slackFileLeaf, slackFileVaultPath } from "./paths.js";
import type { SlackFileRaw, SlackMessageRaw } from "./raw.js";
import type { SlackEndpoints, SlackFile } from "./slack-api.js";

export const SLACK_PARENT_EPOCH = "slack-parents-v1";
export const SLACK_FILE_EPOCH = "slack-files-v1";
// ponytail: bounded in-memory text/descriptors; a larger corpus needs provider traversal resume.
export const SLACK_PARENT_TEXT_BYTES = 8 * 1024 * 1024;
export const SLACK_PARENT_FILE_LIMIT = 4096;

export interface SlackCollectedMessage extends SlackMessageRaw { readonly fileIds: readonly string[] }
export interface SlackAggregate {
  readonly messages: readonly SlackCollectedMessage[];
  readonly digest: string;
  readonly fileIds: readonly string[];
  readonly oversized: boolean;
}
export interface SlackFileSnapshot {
  readonly file: SlackFile;
  readonly admission: SlackFileAdmission;
  readonly signature: string;
}
export function digestField(hash: Hash, field: string): void {
  hash.update(`${Buffer.byteLength(field)}\u0000`).update(field);
}
export function digestSlackMessage(hash: Hash, message: SlackCollectedMessage): void {
  for (const field of [message.ts, message.author, message.text, message.thread ?? "", String(message.system), JSON.stringify(message.fileIds)]) digestField(hash, field);
}
export function slackAggregateDigest(messages: readonly SlackCollectedMessage[]): string {
  const hash = createHash("sha256");
  for (const message of [...messages].sort((a, b) => Number(b.ts) - Number(a.ts) || b.ts.localeCompare(a.ts))) digestSlackMessage(hash, message);
  return hash.digest("base64url");
}
/** A rejected wire hint is never a renderer input. */
export function slackFileName(file: SlackFile | undefined, fileId: string): string {
  return typeof file?.name === "string" && file.name ? file.name : fileId;
}
export function slackFileSnapshot(file: SlackFile, endpoints: SlackEndpoints): SlackFileSnapshot {
  const admission = admitSlackFile(file, endpoints);
  // Download handles are ephemeral; admission verdict and rendered/placement inputs are canonical.
  // common-text-v2 retries saved force-download refusals when their parents are observed again.
  const signature = createHash("sha256").update(JSON.stringify([file.id, file.name, file.mimetype, file.size,
    file.mode, file.is_external, file.external_type, file.editable, file.filetype, file.file_access,
    file.is_hidden_by_limit, file.is_deleted, file.is_tombstoned, file.date_delete, file.restriction_type,
    admission.kind, admission.kind === "admitted" ? admission.shape : admission.code,
    ...(admission.kind === "admitted" && admission.extension && !slackJsonHtmlCompatibility(admission.name, admission.mime) ? ["common-text-v2"] : [])])).digest("base64url");
  return { file, admission, signature };
}
export function slackMetadataDigest(ids: readonly string[], snapshots: ReadonlyMap<string, SlackFileSnapshot>): string {
  return createHash("sha256").update(JSON.stringify([...ids].sort().map((id) => { const snapshot = snapshots.get(id); return [id, snapshot?.signature ?? null, snapshot?.admission.kind ?? null, snapshot && snapshot.admission.kind !== "admitted" ? snapshot.admission.code : null]; }))).digest("base64url");
}
export function slackParentVersion(digest: string, metadata: string, children: readonly ManifestRelatedFile[]): string {
  const facts = children.map((child) => JSON.stringify([child.sourceObjectId, child.kind, child.path.split("/").at(-1), child.sourceVersion, child.unretrievableCode])).sort();
  return `${SLACK_PARENT_EPOCH}:${digest}:${metadata}:${createHash("sha256").update(JSON.stringify(facts)).digest("base64url")}`;
}
export function slackFileDescriptorVersion(snapshot: SlackFileSnapshot, raw: Omit<SlackFileRaw, "content">): string {
  return `${SLACK_FILE_EPOCH}:${createHash("sha256").update(JSON.stringify([snapshot.signature, raw.teamId, raw.workspaceName, raw.filename])).digest("base64url")}`;
}
export function slackFileVersion(descriptor: string, key: string | undefined, keys: readonly string[] = [], leaf?: string): string {
  const set = createHash("sha256").update(JSON.stringify([...keys].sort())).digest("base64url");
  return `${descriptor}:${key === undefined ? "document" : `book:${keys.length}:${set}`}:${createHash("sha256").update(JSON.stringify([key ?? null, leaf ?? null])).digest("base64url")}`;
}
export function slackFilePath(raw: Omit<SlackFileRaw, "content">): string {
  const placement = slackFileVaultPath(raw);
  return [...placement.segments.slice(0, -1).map(sanitiseSegment), slackFileLeaf(raw)].join("/");
}
export function slackFileChildren(children: readonly ManifestRelatedFile[], fileId: string): ManifestRelatedFile[] {
  return children.filter((child) => {
    try { return parseSlackFileAddress(child.sourceObjectId, child.kind).fileId === fileId; } catch { return false; }
  });
}
/** Only a canonically completed parent plus its entire current sheet snapshot can prove reuse. */
export function completedSlackBook(parent: ManifestFileFacts | undefined, metadata: string,
  children: readonly ManifestRelatedFile[], descriptor: string, raw: Omit<SlackFileRaw, "content">): readonly ManifestRelatedFile[] | undefined {
  if (!parent?.sourceVersion?.startsWith(`${SLACK_PARENT_EPOCH}:`) || parent.sourceVersion.split(":")[2] !== metadata) return undefined;
  if (!children.length || children.some((child) => child.kind !== "spreadsheet_tab" || child.sourceVersion === null ||
    child.contentHash === null || child.unretrievableCode !== null)) return undefined;
  const keys = children.map((child) => parseSlackFileAddress(child.sourceObjectId, child.kind).key!);
  const root = slackFileVaultPath({ ...raw, key: "" }).segments.slice(0, -1).map(sanitiseSegment).join("/") + "/";
  return children.every((child, index) => child.sourceVersion === slackFileVersion(descriptor, keys[index]!, keys, child.path.split("/").at(-1)) &&
    child.path.startsWith(root) && !child.path.slice(root.length).includes("/") &&
    child.path.endsWith(`__${stableIdToken(slackFileAddress(raw.fileId, keys[index]!))}.csv`)) ? children : undefined;
}
