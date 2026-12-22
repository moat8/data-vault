import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { TELEGRAM_SOURCE_TYPE } from "./config.js";
import { readMessageDocument } from "./document.js";
import { telegramAttachmentPlacement } from "./attachments.js";
import {
  telegramBotVaultPath,
  telegramDaySourceObjectId,
  telegramDayUrl,
  telegramDayVaultPath,
  telegramKeyOf,
  topicIdOf,
} from "./paths.js";
import { TELEGRAM_DAY_KIND, type TelegramDayRaw, type TelegramRaw, type TelegramStoredMessage } from "./raw.js";
import { renderReadme } from "./readme.js";
import {
  NO_SENDER,
  bodyOf,
  eventText,
  forwardLine,
  replyLine,
  senderLabel,
  utcInstant,
  utcTime,
  metadataControls,
} from "./render.js";

/**
 * **What one conversation's UTC day is on disk: one markdown file, every message oldest first**.
 *
 * ```
 * ---
 * moat8_kind: telegramDay
 * moat8_source_type: telegram
 * moat8_source_object_id: "1001234567890:2026-03-04"
 * moat8_bot_id: "7000000001"
 * moat8_source_url: "https://t.me/c/1234567890/4101"
 * ---
 *
 * # 2026-03-04 · 1001234567890
 *
 * 08:02:40Z  Lena Vogt (@lvogt, id 5550000003) joined
 *
 * ## 08:15:03Z  Tomás Ibarra (id 5550000002)
 * msg: 4104
 *
 * Morning 👋 the runbook is [here](https://wiki.example.com/runbooks/deploy) — run `deploy --dry-run` first.
 * ```
 *
 * A forum topic's day — General's included — is the same file for one topic's messages, its heading
 * ending ` · topic <id>` and its object id and link carrying the topic.
 *
 * ## ⚠⚠ The determinism rule
 *
 * A day's bytes are a pure function of its messages, the key, the topic id and the bot id — **never** the
 * group's title, the topic's name, the bot's username, the read time or a fresh answer from Telegram. So
 * a rename marks no day, a pass and a prepare render the same bytes, and a re-render of an unchanged day
 * bumps nothing. `raw.groupTitle`, the topic's name and `raw.botUsername` reach
 * the path and nothing else.
 *
 * ## What it renders
 *
 * The front matter, the heading, then every stored message oldest first: an entry with its sender and
 * header lines (`msg:`, `reply:`, `forwarded:`, `edited:`) and its body — `render.ts` owns the grammar
 * of one message, its entities and its escaping — or an event's compact line, the migration pair's once
 * per day. Changing any byte this file writes is a renderer change and ships with the cursor reset.
 * The bot's README, the other object this Normalizer writes, is `readme.ts`'s.
 */

export function normalizeTelegramEntity(entity: Entity<TelegramRaw>): readonly VaultFile[] {
  const raw = entity.raw;
  if ("attachment" in raw) {
    const placement = telegramAttachmentPlacement(raw);
    return [typeof raw.content === "string" ? { ...placement, content: new TextEncoder().encode(raw.content) } :
      raw.content instanceof Uint8Array ? { ...placement, content: raw.content } : { ...placement, unretrievable: raw.content }];
  }
  // Legacy roster raw exists only for addressed Buffer repair before guide-catalog backfill succeeds.
  const [placement, bytes] =
    "groups" in raw ? [telegramBotVaultPath(raw), renderReadme(raw)] : [telegramDayVaultPath(raw), renderDay(raw)];
  return [{ segments: "storedPath" in raw && raw.storedPath ? raw.storedPath.split("/") : placement.segments, content: new TextEncoder().encode(bytes), kind: placement.kind }];
}

/** Oldest first by (sent time, message id, chat id): a total order, so delivery order never shows. */
export function messagesOldestFirst(messages: readonly TelegramStoredMessage[]): readonly TelegramStoredMessage[] {
  return [...messages].sort(
    (left, right) =>
      left.sentAt.getTime() - right.sentAt.getTime() || left.messageId - right.messageId || left.chatId - right.chatId,
  );
}

/**
 * The heading and the Entity's title: the day and the key, then ` · topic <id>` for a forum topic's day
 * — never the group's name or the topic's.
 */
export function telegramDayHeading(day: Pick<TelegramDayRaw, "fileKey" | "date" | "conversation">): string {
  const topicId = topicIdOf(day.conversation);
  return `${day.date} · ${telegramKeyOf(day.fileKey)}${topicId === null ? "" : ` · topic ${topicId}`}`;
}

/** Between two full entries — the one line an author can never forge, since theirs are escaped. */
const MESSAGE_SEPARATOR = "---";

/** One rendered row: an entry with a heading, or an event's compact line. */
interface Rendered {
  readonly service: boolean;
  /** `false` for a `[not rendered: …]` entry. */
  readonly rendered: boolean;
  readonly text: string;
}

function renderDay(day: TelegramDayRaw): string {
  const messages = messagesOldestFirst(day.messages);
  const header = `${frontMatter(day, messages)}\n\n# ${telegramDayHeading(day)}\n`;
  // A day exists exactly when it has a message, so the Extractor never builds an empty one; this arm
  // keeps a degenerate input from ending in a stray separator rather than throwing.
  if (messages.length === 0) return header;
  const rendered = onceADay(messages).map((message) => renderMessage(day, message));
  let body = "";
  for (const [position, entry] of rendered.entries()) {
    const previous = rendered[position - 1];
    if (previous !== undefined) body += separatorBetween(previous, entry);
    body += entry.text;
  }
  return `${header}\n${body}\n`;
}

/**
 * ⚠ **The migration line, once per day**: Telegram says a group became a supergroup twice — the old chat's `migrate_to_chat_id` and the new
 * chat's `migrate_from_chat_id` — and both are stored, each under its own chat id. When a day holds both,
 * the earlier of the two in the day's order renders the line and the other renders nothing; when they
 * fall on two days, each day shows it once. Pure: the day's rows, in the day's order, decide.
 *
 * ⚠ **Once per day file, not once per group per day**: a group that became a
 * supergroup by turning topics on gets its old chat's half in its plain `days/` file and the new chat's in
 * General's, and each file says it once. A day's bytes are its own
 * rows, the key and the bot id. and a prepare of General's day alone could not render it.
 */
function onceADay(ordered: readonly TelegramStoredMessage[]): readonly TelegramStoredMessage[] {
  const seen = new Set<string>();
  return ordered.filter((message) => {
    const opened = readMessageDocument(message.document);
    const service = opened.ok ? opened.document.service : undefined;
    if (service?.kind !== "migrate_to_chat_id" && service?.kind !== "migrate_from_chat_id") return true;
    const pair = `${service.old_chat_id} ${service.new_chat_id}`;
    if (seen.has(pair)) return false;
    seen.add(pair);
    return true;
  });
}

/**
 * ⚠ **Slack's spacing, exactly**: two events run on consecutive
 * lines, an event and an entry are a blank line apart, and two entries are separated by `---`. A
 * `---` around a one-line join would be three lines of furniture around eight words.
 */
function separatorBetween(previous: Rendered, next: Rendered): string {
  if (previous.service && next.service) return "\n";
  if (previous.service || next.service) return "\n\n";
  return `\n\n${MESSAGE_SEPARATOR}\n\n`;
}

/** **Exactly five keys, in this order**. Values quoted with `JSON.stringify`; `null` bare. */
function frontMatter(day: TelegramDayRaw, ordered: readonly TelegramStoredMessage[]): string {
  const topicId = topicIdOf(day.conversation);
  const url = telegramDayUrl(ordered, topicId);
  return [
    "---",
    `moat8_kind: ${TELEGRAM_DAY_KIND}`,
    `moat8_source_type: ${TELEGRAM_SOURCE_TYPE}`,
    `moat8_source_object_id: ${JSON.stringify(telegramDaySourceObjectId(day.fileKey, topicId, day.date))}`,
    `moat8_bot_id: ${JSON.stringify(day.botId)}`,
    `moat8_source_url: ${url === null ? "null" : JSON.stringify(url)}`,
    "---",
  ].join("\n");
}

/**
 * **One row of the day**:
 *
 * ```
 * ## <HH:MM:SSZ>  <sender>
 * msg: <message id>[ · chat <signed chat id>]
 * [reply: …]
 * [forwarded: …]
 * [edited: <yyyy-mm-ddTHH:MM:SSZ>]
 *
 * <body>
 * ```
 *
 * or, for an event, one compact line `<HH:MM:SSZ>  <text>`. A document that cannot be read is still an
 * entry, its heading from the plaintext columns and its body `[not rendered: <reason>]`: whether a
 * message shows never depends on whether it renders.
 */
function renderMessage(day: TelegramDayRaw, message: TelegramStoredMessage): Rendered {
  const opened = readMessageDocument(message.document);
  if (!opened.ok) return notRendered(day, message, opened.reason);
  // ⚠ Inside its own guard: a document that parsed but still cannot be written out — a date no
  // calendar holds, say — costs its own entry, never its day.
  try {
    const document = opened.document;
    const time = utcTime(message.sentAt);
    if (document.service !== undefined) {
      return { service: true, rendered: true, text: `${time}  ${eventText(document, document.service)}` };
    }
    const header = [
      `## ${time}  ${senderLabel(document)}`,
      msgLine(day, message),
      replyLine(document),
      forwardLine(document),
      message.editedAt === null ? undefined : `edited: ${utcInstant(message.editedAt)}`,
    ];
    return {
      service: false,
      rendered: true,
      text: [...header.filter((line) => line !== undefined), "", bodyOf(document), ...attachmentLines(day, message)].join("\n"),
    };
  } catch {
    return notRendered(day, message, "malformed document");
  }
}

function attachmentLines(day: TelegramDayRaw, message: TelegramStoredMessage): string[] {
  const result = day.attachments?.[`${message.chatId}:${message.messageId}`];
  if (!result) return [];
  const literal = (value: string) => JSON.stringify(metadataControls(value)).replace(/([\\`*_{}\[\]<>#|])/g, "\\$1");
  const leafLiteral = (leaf: string) => {
    const fence = "`".repeat(Math.max(0, ...[...leaf.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
    return `${fence} ${leaf} ${fence}`;
  };
  return ["", ...result.leaves.map((leaf) => `Attachment file: ${leafLiteral(leaf)}`), ...(result.reason ? [`Attachment ${literal(result.name)}: ${literal(result.reason)}`] : [])];
}

/** A row kept but not written out: its heading from the plaintext columns, its reason in brackets. */
function notRendered(day: TelegramDayRaw, message: TelegramStoredMessage, reason: string): Rendered {
  const text = [`## ${utcTime(message.sentAt)}  ${NO_SENDER}`, msgLine(day, message), "", `[not rendered: ${reason}]`];
  return { service: false, rendered: false, text: text.join("\n") };
}

/**
 * `msg: <id>`, and ` · chat <id>` only when the message arrived under another chat id than the key's —
 * after a migration, when the two chats' message numbers can coincide.
 */
function msgLine(day: TelegramDayRaw, message: TelegramStoredMessage): string {
  return `msg: ${message.messageId}${message.chatId === day.fileKey ? "" : ` · chat ${message.chatId}`}`;
}

/**
 * **How many of a day's messages render as `[not rendered: …]` entries** — the count a read puts on
 * its log line, so a renderer gap is never silent. It renders the day's rows to know.
 */
export function unrenderedCount(day: TelegramDayRaw): number {
  return day.messages.filter((message) => !renderMessage(day, message).rendered).length;
}
