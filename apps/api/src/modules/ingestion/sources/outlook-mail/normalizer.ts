import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { metadataCode } from "../metadata-code.js";
import { subjectOf } from "../microsoft-graph/graph-read.js";
import { byCodeUnit, fenced, oneLine, printedAddress, quoted } from "../microsoft-graph/render.js";
import type { OutlookAddress } from "../microsoft-graph/wire.js";
import { outlookMessagePath } from "./paths.js";
import { OUTLOOK_MESSAGE_KIND, type OutlookMessageRaw } from "./raw.js";

/** **The file**: one file per message. */
export function normalizeOutlookMessageEntity(entity: Entity<OutlookMessageRaw>): readonly VaultFile[] {
  const { raw } = entity;
  return [{ segments: outlookMessagePath(raw), content: new TextEncoder().encode(renderOutlookMessage(raw)), kind: OUTLOOK_MESSAGE_KIND }];
}

/** No clock, no locale: the same raw gives the same bytes. */
export function renderOutlookMessage(raw: OutlookMessageRaw): string {
  const subject = subjectOf(raw.subject);
  const date = isoOrEmpty(raw.receivedAt ?? raw.sentAt);
  const headers = [
    raw.from === null ? undefined : `From: ${printedAddress(raw.from)}`,
    recipients("To", raw.to),
    recipients("Cc", raw.cc),
    recipients("Bcc", raw.bcc),
    recipients("Reply-To", raw.replyTo),
    `Date: ${date}`,
  ].filter((line) => line !== undefined);
  const parts = [frontMatter(raw, subject), `# ${oneLine(subject)}`, headers.join("\n"), body(raw)];
  const attachments = attachmentsLine(raw);
  if (attachments !== undefined) parts.push(attachments);
  return `${parts.join("\n\n")}\n`;
}

/** `Date#toISOString` so every instant prints as `….000Z`, whatever offset Graph gave. */
const isoOrEmpty = (instant: string | null): string => (instant === null ? "" : new Date(instant).toISOString());

function frontMatter(raw: OutlookMessageRaw, subject: string): string {
  return [
    "---",
    "moat8_kind: email_message",
    "moat8_source_type: outlook_mail",
    `moat8_source_object_id: ${quoted(raw.id)}`,
    `moat8_account: ${quoted(raw.connectionName)}`,
    `moat8_title: ${quoted(subject)}`,
    `moat8_source_url: ${quoted(raw.webLink)}`,
    `moat8_folder: ${quoted(raw.folderPath)}`,
    `moat8_conversation_id: ${quoted(raw.conversationId)}`,
    `moat8_internet_message_id: ${quoted(raw.internetMessageId)}`,
    `moat8_received_at: ${quoted(isoOrEmpty(raw.receivedAt))}`,
    `moat8_sent_at: ${quoted(isoOrEmpty(raw.sentAt))}`,
    "---",
  ].join("\n");
}

/** Sorted by the printed form, on a copy; an empty list prints no line. */
function recipients(label: string, list: readonly OutlookAddress[]): string | undefined {
  return list.length === 0 ? undefined : `${label}: ${list.map(printedAddress).sort(byCodeUnit).join(", ")}`;
}

function body({ body: { kind, content } }: OutlookMessageRaw): string {
  switch (kind) {
    case "text":
      return content;
    case "html":
      return fenced(content, "html");
    case "none":
      return "_(this message has no body)_";
  }
}

const ATTACHMENTS = "Attachments (content is not saved):";

function attachmentsLine({ attachments }: OutlookMessageRaw): string | undefined {
  if (attachments.state === "none" || (attachments.state === "listed" && attachments.items.length === 0)) return undefined;
  if (attachments.state === "unlisted") return `${ATTACHMENTS} this message has attachments that are not listed`;
  const named = attachments.items.map((item) => `${metadataCode(item.name)} (${metadataCode(item.contentType)}, ${item.size} bytes)`).sort(byCodeUnit);
  return `${ATTACHMENTS} ${named.join(", ")}`;
}
