import { GraphBadDate, GraphIncompleteObject } from "../microsoft-graph/graph-errors.js";
import { type WireAddress, person } from "../microsoft-graph/wire.js";
import type { OutlookAttachmentMeta, OutlookMessageRaw } from "./raw.js";

/** **A message from the wire, checked whole or not at all**  — block A owns this file. */

export interface WireMessage {
  id?: string | null;
  changeKey?: string | null;
  subject?: string | null;
  from?: WireAddress | null;
  sender?: WireAddress | null;
  toRecipients?: readonly WireAddress[] | null;
  ccRecipients?: readonly WireAddress[] | null;
  bccRecipients?: readonly WireAddress[] | null;
  replyTo?: readonly WireAddress[] | null;
  receivedDateTime?: string | null;
  sentDateTime?: string | null;
  conversationId?: string | null;
  internetMessageId?: string | null;
  parentFolderId?: string | null;
  hasAttachments?: boolean | null;
  isDraft?: boolean | null;
  webLink?: string | null;
  body?: { contentType?: string | null; content?: string | null } | null;
}

export interface WireAttachment {
  id?: string | null;
  name?: string | null;
  contentType?: string | null;
  size?: number | null;
  isInline?: boolean | null;
}

export const MESSAGE_SELECT =
  "id,changeKey,subject,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo,receivedDateTime,sentDateTime,conversationId,internetMessageId,parentFolderId,hasAttachments,isDraft,webLink,body";

export const ATTACHMENT_SELECT = "id,name,contentType,size,isInline";

const RECIPIENT_LISTS = ["toRecipients", "ccRecipients", "bccRecipients", "replyTo"] as const;
const NULLABLE_TEXTS = ["subject", "conversationId", "internetMessageId", "webLink"] as const;

type Owner = { readonly account: string; readonly connectionName: string };

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A date with a year in 0–9999 as ISO UTC, else `null`. */
function isoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  const year = date.getUTCFullYear();
  return Number.isNaN(year) || year < 0 || year > 9999 ? null : date.toISOString();
}

function checkAttachment(item: WireAttachment): OutlookAttachmentMeta {
  if (typeof item?.name !== "string") throw new GraphIncompleteObject("attachments.name");
  if (typeof item.size !== "number" || !Number.isInteger(item.size) || item.size < 0) throw new GraphIncompleteObject("attachments.size");
  if (item.contentType !== null && typeof item.contentType !== "string") throw new GraphIncompleteObject("attachments.contentType");
  if (typeof item.isInline !== "boolean") throw new GraphIncompleteObject("attachments.isInline");
  return { name: item.name, contentType: item.contentType ?? "", size: item.size, inline: item.isInline };
}

/** ⚠ The whole response is checked before anything is built: one bad part is `GraphIncompleteObject`, never a partial raw (trap 14). */
export function projectOutlookMessage(
  wire: WireMessage,
  attachments: readonly WireAttachment[] | "unlisted" | undefined,
  folderPath: string,
  owner: Owner,
): OutlookMessageRaw {
  if (typeof wire.id !== "string" || wire.id.trim() === "") throw new GraphIncompleteObject("id");
  for (const field of NULLABLE_TEXTS) {
    const value = wire[field];
    if (value !== null && typeof value !== "string") throw new GraphIncompleteObject(field);
  }
  for (const field of RECIPIENT_LISTS) if (!Array.isArray(wire[field])) throw new GraphIncompleteObject(field);
  const { body } = wire;
  if (typeof body !== "object" || body === null || (body.contentType !== "text" && body.contentType !== "html")) throw new GraphIncompleteObject("body");
  if (typeof body.content !== "string") throw new GraphIncompleteObject("body.content");
  if (typeof wire.hasAttachments !== "boolean") throw new GraphIncompleteObject("hasAttachments");
  const lists = Object.fromEntries(RECIPIENT_LISTS.map((field) => [field, (wire[field] as readonly unknown[]).map((entry) => person(entry, field))]));
  const from = wire.from === null || wire.from === undefined ? null : person(wire.from, "from");
  const items = wire.hasAttachments && Array.isArray(attachments) ? attachments.map(checkAttachment) : [];
  const receivedAt = isoDate(wire.receivedDateTime);
  const sentAt = isoDate(wire.sentDateTime);
  if (receivedAt === null && sentAt === null) throw new GraphBadDate("receivedDateTime");

  return {
    account: owner.account,
    connectionName: owner.connectionName,
    id: wire.id,
    subject: text(wire.subject),
    folderPath,
    conversationId: text(wire.conversationId),
    internetMessageId: text(wire.internetMessageId),
    webLink: text(wire.webLink),
    receivedAt,
    sentAt,
    from,
    to: lists.toRecipients!,
    cc: lists.ccRecipients!,
    bcc: lists.bccRecipients!,
    replyTo: lists.replyTo!,
    body: { kind: body.content === "" ? "none" : body.contentType, content: body.content },
    attachments: { state: !wire.hasAttachments ? "none" : attachments === "unlisted" || attachments === undefined ? "unlisted" : "listed", items },
  };
}
