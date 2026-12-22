import { converterAccepts, ConverterRefused, ConverterUnavailable, type Converter } from "../../../../platform/converter/index.js";
import { classifyFile, processFile } from "../../../../platform/file-content/index.js";
import { excludesHtmlFile } from "../../../../platform/file-content/html-file-policy.js";
import { sanitiseLeaf, sanitiseSegment, stableIdToken } from "../../../export/path-rules.js";
import type { Entity } from "../../entity.js";
import type { SourceSession } from "../../source-session.js";
import { type AttachmentArtifacts, textAttachmentExtension } from "../text-attachments.js";
import { attachmentExtension, attachmentKind, telegramAttachmentId, type AttachmentMode } from "./attachment-codec.js";
import { type TelegramDocumentDescriptor } from "./document.js";
import { downloadTelegramAttachment, TELEGRAM_ATTACHMENT_MAX_BYTES } from "./download.js";
import { readableTitle, telegramDayVaultPath } from "./paths.js";
import type { TelegramAttachmentRaw, TelegramRaw } from "./raw.js";
import type { TelegramEndpoints } from "./telegram-api.js";

function jsonHtmlCompatibility(name: string, mime: string | undefined): boolean {
  return /(?:^|\.)(?:json|html?|xhtml)$/i.test(name) || (mime?.split(";")[0]?.trim().toLowerCase().split("/")[1]?.split(/[+.-]/).some((part) => ["json", "html", "xhtml"].includes(part)) ?? false);
}
export type TelegramAttachmentAdmission = { kind: "admitted"; mode: AttachmentMode; descriptor: TelegramDocumentDescriptor; name: string } |
  { kind: "excluded"; reason: string; descriptor: TelegramDocumentDescriptor; name: string } |
  { kind: "pending"; reason: string } | { kind: "refused"; reason: string; book: boolean };
export const ATTACHMENT_WAITING = "Waiting for attachment processing";
export const ATTACHMENT_REFUSED = "Attachment conversion refused";
export const ATTACHMENT_TOO_LARGE = "Attachment exceeds the 20 MiB download limit";
export function admitTelegramAttachment(media: { file_name?: string; descriptor?: TelegramDocumentDescriptor; descriptor_issue?: "malformed" }): TelegramAttachmentAdmission {
  if (media.descriptor_issue) return { kind: "pending", reason: "Attachment descriptor is malformed" };
  const descriptor = media.descriptor;
  if (!descriptor) return { kind: "refused", reason: "Download identifiers were not retained for this historical attachment", book: false };
  const name = media.file_name || "attachment";
  if (excludesHtmlFile({ name, mime: descriptor.mime_type })) return { kind: "excluded", reason: "Not exported: format excluded", descriptor, name };
  if (Buffer.byteLength(name) > 1024) return { kind: "pending", reason: "Attachment metadata exceeds the processing limit" };
  const mime = (descriptor.mime_type ?? "").split(";")[0]!.trim().toLowerCase().replace(/^application\/x-msexcel$/, "application/vnd.ms-excel");
  const extension = textAttachmentExtension({ name, mime });
  const legacy = jsonHtmlCompatibility(name, descriptor.mime_type);
  const format = classifyFile({ name, mime: legacy ? mime : descriptor.mime_type });
  const mode: AttachmentMode | undefined = legacy && !extension && !converterAccepts({ name, mime }) ? undefined
    : format.kind === "binary" ? format.extension as AttachmentMode : format.kind === "text" ? extension ?? (format.ext === "csv" ? "csv" : "text") : undefined;
  const book = mode ? attachmentKind(mode) === "spreadsheet_tab" : /\.(xlsx|xls|ods)$/i.test(name);
  if ((descriptor.file_size ?? 0) > TELEGRAM_ATTACHMENT_MAX_BYTES) return { kind: "refused", reason: ATTACHMENT_TOO_LARGE, book };
  return mode ? { kind: "admitted", mode, descriptor, name } : { kind: "refused", reason: "Unsupported attachment format", book };
}
export async function convertTelegramAttachment(session: SourceSession, endpoints: TelegramEndpoints, converter: Converter | undefined,
  descriptor: TelegramDocumentDescriptor, mode: AttachmentMode, name = `attachment.${mode}`, savedMode = false): Promise<AttachmentArtifacts> {
  if (excludesHtmlFile({ name, mime: descriptor.mime_type })) throw new ConverterRefused("unsupported_content");
  const downloaded = await downloadTelegramAttachment(session, endpoints, descriptor);
  if (excludesHtmlFile({ name: "", mime: downloaded.mime })) throw new ConverterRefused("unsupported_content");
  const compatibility = jsonHtmlCompatibility(name, descriptor.mime_type) || jsonHtmlCompatibility(name, downloaded.mime);
  const legacyMime = (descriptor.mime_type ?? "").split(";")[0]!.trim().toLowerCase();
  const legacyText = textAttachmentExtension({ name, mime: legacyMime });
  if (compatibility && (mode === "txt" || mode === "md") && (savedMode || legacyText === mode)) return { artifacts: [{ key: "", title: "", ext: mode, text: downloaded.bytes }] };
  if (compatibility && (mode === "text" || mode === "csv")) throw new ConverterRefused("unsupported_content");
  const modeFormat = classifyFile({ name: `attachment.${mode === "text" ? "txt" : mode}` });
  const genericMime = !legacyMime || legacyMime === "application/octet-stream";
  const mime = modeFormat.kind === "binary" && (compatibility || savedMode && (modeFormat.shape === "book" || !genericMime)) ? modeFormat.mime : descriptor.mime_type;
  const guarded: Converter = { async convert(input) {
    if (!converter) throw new ConverterUnavailable("no_socket");
    await session.admitWork();
    return converter.convert(input);
  } };
  const result = await processFile({ bytes: downloaded.bytes, name: savedMode ? `attachment.${mode === "text" ? "txt" : mode}` : name, mime, ...(compatibility ? {} : { responseMime: downloaded.mime }) }, guarded);
  session.signal.throwIfAborted();
  if (result.kind === "refused") throw new ConverterRefused(result.reason);
  // Response-selected text still repairs the same Markdown document address.
  const textDocument = modeFormat.kind === "binary" && modeFormat.shape === "document" && result.format.kind === "text";
  if (!textDocument && ((modeFormat.kind === "binary") !== (result.format.kind === "binary") || result.format.kind === "binary" && modeFormat.kind === "binary" && result.format.code !== modeFormat.code)) throw new ConverterRefused("unsupported_content");
  return { artifacts: result.artifacts.map((artifact) => ({ ...artifact, ext: attachmentExtension(mode) })) };
}
export function telegramAttachmentPlacement(raw: Omit<TelegramAttachmentRaw, "content">): { sourceObjectId: string; kind: string; segments: readonly string[] } {
  const id = telegramAttachmentId(raw.address);
  const base = [...telegramDayVaultPath(raw.placement).segments.slice(0, -1), "attachments", raw.placement.date];
  const book = !raw.address.original && attachmentKind(raw.address.mode) === "spreadsheet_tab";
  const name = readableTitle(book ? raw.sheetTitle || raw.address.key || "sheet" : raw.filename.replace(/\.[^.]*$/, "") || "attachment");
  const folder = book ? [`${readableTitle(raw.filename)}__${stableIdToken(telegramAttachmentId({ ...raw.address, key: "" }))}`] : [];
  return { sourceObjectId: id, kind: raw.address.original ? "uploaded_file" : attachmentKind(raw.address.mode), segments: raw.storedPath?.split("/") ??
    [...base, ...folder, `${name}__${stableIdToken(id)}.${raw.address.original ? "md" : attachmentExtension(raw.address.mode)}`] };
}
export function telegramAttachmentLeaf(raw: Omit<TelegramAttachmentRaw, "content">): string {
  const placement = telegramAttachmentPlacement(raw);
  return sanitiseLeaf(placement.segments.at(-1)!, placement.sourceObjectId);
}
export function telegramAttachmentPath(raw: Omit<TelegramAttachmentRaw, "content">): string {
  const placement = telegramAttachmentPlacement(raw);
  return placement.segments.map((segment, index) => index === placement.segments.length - 1 ? telegramAttachmentLeaf(raw) : sanitiseSegment(segment)).join("/");
}
export function telegramAttachmentEntity(raw: TelegramAttachmentRaw): Entity<TelegramRaw> {
  return { stableId: telegramAttachmentId(raw.address), sourceType: "telegram", title: raw.filename,
    kind: raw.address.original ? "uploaded_file" : attachmentKind(raw.address.mode), contentAt: new Date(`${raw.placement.date}T00:00:00.000Z`),
    breadcrumbs: [], sourceUrl: undefined, body: undefined, raw };
}
