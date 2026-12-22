import { excludesHtmlFile } from "../../../../platform/file-content/html-file-policy.js";
import { classifyFile, fileMedia, type FileRefusal } from "../../../../platform/file-content/index.js";
import { converterAccepts, type ConverterShape } from "../../../../platform/converter/index.js";
import { textAttachmentExtension, type TextAttachmentExtension } from "../text-attachments.js";
import { GmailAttachmentInvalid, GmailAttachmentTooLarge } from "./errors.js";
import { GmailApi, gmailInlineDataFields, type GmailMessage, type GmailMessagePart, type GmailMessagePartBody } from "./gmail-api.js";
import { gmailAttachmentAddress } from "./paths.js";

export const GMAIL_ATTACHMENT_MAX_BYTES = 23 * 1024 * 1024;
export const GMAIL_ATTACHMENT_MAX_BASE64_BYTES = 4 * Math.ceil(GMAIL_ATTACHMENT_MAX_BYTES / 3);
export const GMAIL_MIME_MAX_DEPTH = 32;
export const GMAIL_MIME_MAX_NODES = 4096;

export interface GmailAttachment {
  readonly messageId: string;
  readonly partId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly shape: ConverterShape;
  readonly extension?: TextAttachmentExtension | "csv";
  readonly mime?: string;
  readonly contentType?: string;
  readonly legacy?: boolean;
  readonly refusal?: FileRefusal;
  readonly body: GmailMessagePartBody;
  readonly depth: number;
  readonly dataOmitted?: boolean;
}

/** An excluded opaque subtree owes no discovery. Ambiguous wire identities never prove empty. */
export function discoverGmailAttachments(message: GmailMessage, options: { dataOmitted?: boolean } = {}): { attachments: GmailAttachment[]; refused: GmailAttachment[]; excluded: GmailAttachment[]; complete: boolean } {
  const attachments: GmailAttachment[] = [];
  const refused: GmailAttachment[] = [];
  const excluded: GmailAttachment[] = [];
  try { gmailAttachmentAddress(message.id, ""); }
  catch { return { attachments, refused, excluded, complete: false }; }
  let complete = true;
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const stack: { part: GmailMessagePart; depth: number }[] = message.payload === undefined ? [] : [{ part: message.payload, depth: 0 }];
  let nodes = 0;
  if (!message.payload) complete = false;
  while (stack.length) {
    const { part, depth } = stack.pop()!;
    if (++nodes > GMAIL_MIME_MAX_NODES) { complete = false; break; }
    if (!part || typeof part !== "object" || Array.isArray(part) || depth > GMAIL_MIME_MAX_DEPTH ||
        (part.mimeType !== undefined && typeof part.mimeType !== "string") ||
        (part.filename !== undefined && typeof part.filename !== "string") ||
        (part.headers !== undefined && (!Array.isArray(part.headers) || part.headers.some((h) =>
          !h || typeof h.name !== "string" || typeof h.value !== "string")))) { complete = false; continue; }
    const mimeType = (part.mimeType ?? "").trim().toLowerCase();
    const headers = part.headers ?? [];
    const dispositions = headers.filter((h) => h.name!.toLowerCase() === "content-disposition")
      .map((h) => h.value!.split(";")[0]!.trim().toLowerCase());
    const opaque = mimeType === "message/rfc822" || mimeType === "multipart/related" ||
      (dispositions[0] !== "attachment" && headers.some((h) => h.name!.toLowerCase() === "content-id")) ||
      dispositions.includes("inline") || dispositions.length > 1;
    if (opaque) continue;
    if (mimeType.startsWith("multipart/") && ((part.filename ?? "") !== "" || dispositions.length)) continue;
    if (part.parts !== undefined && !Array.isArray(part.parts)) { complete = false; continue; }
    if (part.parts?.length) {
      if (!mimeType.startsWith("multipart/")) continue;
      for (let index = part.parts.length - 1; index >= 0; index--) stack.push({ part: part.parts[index]!, depth: depth + 1 });
      continue;
    }
    if (mimeType.startsWith("multipart/") || dispositions[0] !== "attachment") continue;
    const filename = part.filename || "attachment";
    const contentType = headers.find((header) => header.name!.toLowerCase() === "content-type")?.value;
    const exclusionMime = excludesHtmlFile({ name: "", mime: part.mimeType }) ? part.mimeType
      : excludesHtmlFile({ name: "", mime: contentType }) ? contentType : part.mimeType;
    if (excludesHtmlFile({ name: filename, mime: exclusionMime })) {
      let address: string;
      try { address = gmailAttachmentAddress(message.id, part.partId as string); }
      catch { complete = false; continue; }
      if (seen.has(address)) { duplicates.add(address); complete = false; continue; }
      seen.add(address);
      excluded.push({ messageId: message.id, partId: part.partId!, filename, mimeType, mime: exclusionMime,
        contentType, shape: "document", body: part.body ?? {}, depth, ...options });
      continue;
    }
    const legacy = gmailJsonHtml(filename, part.mimeType) || gmailJsonHtml(filename, contentType);
    const previousExtension = textAttachmentExtension({ mime: mimeType, name: filename });
    const media = fileMedia(part.mimeType);
    const format = legacy ? undefined : classifyFile({ name: filename,
      mime: !media.invalid && (!media.media || media.media === "application/octet-stream") ? contentType ?? part.mimeType : part.mimeType });
    const extension = legacy ? previousExtension : format?.kind === "text" ? previousExtension ?? format.ext : undefined;
    const shape = legacy ? previousExtension ? "document" : converterAccepts({ mime: mimeType, name: filename })
      : format?.kind === "text" ? "document" : format?.kind === "binary" ? format.shape : undefined;
    let address: string;
    try { address = gmailAttachmentAddress(message.id, part.partId as string); }
    catch { if (shape) complete = false; continue; }
    if (seen.has(address)) { duplicates.add(address); complete = false; continue; }
    seen.add(address);
    (shape ? attachments : refused).push({
      messageId: message.id, partId: part.partId!, filename, mimeType, mime: part.mimeType, contentType, legacy,
      shape: shape ?? "document", ...(extension ? { extension } : {}), body: part.body ?? {}, depth, ...options,
      ...(!shape ? { refusal: format?.kind === "refused" ? format
        : { kind: "refused" as const, reason: "unsupported_content" as const, detail: "not an eligible supported attachment" } } : {}),
    });
  }
  return { attachments: attachments.filter((a) => !duplicates.has(gmailAttachmentAddress(a.messageId, a.partId))),
    refused: refused.filter((a) => !duplicates.has(gmailAttachmentAddress(a.messageId, a.partId))),
    excluded: excluded.filter((a) => !duplicates.has(gmailAttachmentAddress(a.messageId, a.partId))), complete };
}

function checkedSize(body: GmailMessagePartBody): number {
  if (!body || typeof body !== "object" || typeof body.size !== "number" || !Number.isSafeInteger(body.size) || body.size < 0) {
    throw new GmailAttachmentInvalid();
  }
  if (body.size > GMAIL_ATTACHMENT_MAX_BYTES) throw new GmailAttachmentTooLarge();
  return body.size;
}

/** Check estimated decoded length before allocation, then canonical pad bits after decoding. */
export function decodeGmailAttachmentBody(body: GmailMessagePartBody, expectedSize?: number): Uint8Array {
  const size = checkedSize(body);
  if (expectedSize !== undefined && size !== expectedSize) throw new GmailAttachmentInvalid();
  const data = body.data === undefined && size === 0 ? "" : body.data;
  if (typeof data !== "string") throw new GmailAttachmentInvalid();
  if (data.length > GMAIL_ATTACHMENT_MAX_BASE64_BYTES) throw new GmailAttachmentTooLarge();
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(data)) throw new GmailAttachmentInvalid();
  const bare = data.replace(/=+$/, "");
  const padding = data.length - bare.length;
  if (bare.length % 4 === 1 || (padding && (data.length % 4 !== 0 || padding !== (4 - bare.length % 4) % 4)) ||
      Math.floor(bare.length * 3 / 4) !== size) throw new GmailAttachmentInvalid();
  const bytes = Buffer.from(bare, "base64url");
  if (bytes.length !== size || bytes.toString("base64url") !== bare) throw new GmailAttachmentInvalid();
  return bytes;
}

export async function loadGmailAttachment(api: GmailApi, attachment: GmailAttachment): Promise<Uint8Array> {
  const size = checkedSize(attachment.body);
  if (attachment.dataOmitted && size > 0 && attachment.body.data === undefined && attachment.body.attachmentId === undefined) {
    const message = await api.getMessage(attachment.messageId, gmailInlineDataFields(attachment.depth));
    if (!message || typeof message !== "object" || message.id !== attachment.messageId) throw new GmailAttachmentInvalid();
    let parts = message.payload === undefined ? [] : [message.payload];
    for (let depth = 0; depth <= attachment.depth; depth++) {
      if (parts.length > GMAIL_MIME_MAX_NODES || parts.some((part) => !part || typeof part !== "object" || Array.isArray(part) ||
          (part.parts !== undefined && !Array.isArray(part.parts)))) throw new GmailAttachmentInvalid();
      if (depth < attachment.depth) parts = parts.flatMap((part) => part.parts ?? []);
    }
    const matching = parts.filter((part) => part.partId === attachment.partId);
    if (matching.length !== 1 || matching[0]!.body?.size !== size) throw new GmailAttachmentInvalid();
    return loadGmailAttachment(api, { ...attachment, body: matching[0]!.body!, dataOmitted: false });
  }
  const { attachmentId, data } = attachment.body;
  if ((attachmentId !== undefined && (typeof attachmentId !== "string" || !attachmentId.length)) ||
      (data !== undefined && typeof data !== "string") || (attachmentId !== undefined && data !== undefined && data !== "")) {
    throw new GmailAttachmentInvalid();
  }
  const body = attachmentId === undefined ? attachment.body : await api.getAttachment(attachment.messageId, attachmentId);
  if (body?.attachmentId !== undefined && attachmentId !== undefined) throw new GmailAttachmentInvalid();
  return decodeGmailAttachmentBody(body, size);
}

/** Excluded names or MIME keep Gmail's original admission and byte handling. */
function gmailJsonHtml(name: string, mime?: string): boolean {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const subtype = mime?.split(";")[0]?.trim().toLowerCase().split("/")[1];
  return ["json", "html", "htm", "xhtml"].includes(extension) || (subtype?.split(/[+.-]/).some((part) => ["json", "html", "xhtml"].includes(part)) ?? false);
}
