import { GENERAL_TOPIC_ID } from "../../../connections/received-store.js";
import { sanitiseSegment, stableIdToken } from "../../../export/path-rules.js";
import { clipAtSpace } from "../clip-at-space.js";
import {
  TELEGRAM_BOT_KIND,
  TELEGRAM_DAY_KIND,
  type TelegramConversation,
  type TelegramDayRaw,
  type TelegramRosterRaw,
  type TelegramStoredMessage,
} from "./raw.js";

/**
 * **Where a Telegram day and the bot's README land in the Vault**.
 *
 * ```
 * telegram/<bot username>__<bot id>/README__<bot id>.md
 * telegram/<bot username>__<bot id>/<group title>__<key>/days/<yyyy>/<mm>/<key>_<yyyy-mm-dd>.md
 * telegram/<bot username>__<bot id>/<group title>__<key>/topics/<topic name>__<topic id>/days/<yyyy>/<mm>/<key>_<topic id>_<yyyy-mm-dd>.md
 * ```
 *
 * Pure functions over plain values, in Slack's shape (`sources/slack/paths.ts`). It does not sanitise:
 * `/`, `:` and the other characters the Exporter refuses are the Exporter's to replace. The two
 * exceptions use the Exporter's own rules rather than copies of them: the id token (`stableIdToken`),
 * and a group's or topic's folder name as the README writes it (`sanitiseSegment`), which must be the
 * name on disk.
 *
 * ⚠ **Every group folder ends in the group's key, and every topic folder in the topic's id**, so one glob
 * — `telegram/*\/*__1001234567890/**` — reads a group whole whatever it or its topics were called when
 * each day rendered.
 */

/** The corpus segment — a statement about the tree, not the catalog key (Slack's reason). */
export const TELEGRAM_CORPUS_SEGMENT = "telegram";

const DAYS_SEGMENT = "days";
const TOPICS_SEGMENT = "topics";
/** The readable half of the README's leaf: what a person and an agent look for first in a folder. */
const README_LEAF_NAME = "README";
const NAME_ID_SEPARATOR = "__";
const LEAF_EXTENSION = ".md";

/**
 * The title half's share of its segment, **in bytes**: 60 + `__` + a 13-digit key is 75, well inside
 * the Exporter's 120-byte blind cut, so the key always survives it.
 */
const TITLE_HALF_BYTES = 60;

/** What a group whose title is empty — or whose document would not open — is called on disk. */
export const UNTITLED = "(untitled)";

/** What a forum topic whose name this store never saw is called. */
export const TOPIC_NAME_UNKNOWN = "(name unknown)";

/** What a forum's topic 1 is called until a name is seen for it — Telegram's own name for it. */
export const GENERAL = "General";

/**
 * **The key: the file key without its minus sign.** Basic-group keys have at most 12 digits,
 * supergroup keys exactly 13 starting with `1`, so the two cannot collide, and no segment starts with
 * `-`. Inside a file's lines chat ids stay signed, as Telegram sends them.
 */
export function telegramKeyOf(fileKey: number): string {
  return String(-fileKey);
}

/**
 * **A day's object id**: `<key>:<yyyy-mm-dd>` for a group's plain
 * days — two colon-separated parts — and `<key>:<topic id>:<yyyy-mm-dd>` for a forum topic's, General
 * (topic 1) included — three. `topicId` is `null` for the plain conversation.
 */
export function telegramDaySourceObjectId(fileKey: number, topicId: number | null, date: string): string {
  return topicId === null ? `${telegramKeyOf(fileKey)}:${date}` : `${telegramKeyOf(fileKey)}:${topicId}:${date}`;
}

/** The topic id a conversation is, or `null` for a group's plain days. */
export function topicIdOf(conversation: TelegramConversation): number | null {
  return conversation.kind === "topic" ? conversation.topicId : null;
}

/** A Telegram id inside an object id — a key or a bot id: positive, no leading zero, at most 16 digits. */
const ID_DIGITS = String.raw`[1-9]\d{0,15}`;
/** A topic id: positive, no leading zero, and within the store's `integer` column (below). */
const TOPIC_DIGITS = String.raw`[1-9]\d{0,9}`;
const DAY_ID = new RegExp(String.raw`^(${ID_DIGITS}):(?:(${TOPIC_DIGITS}):)?(\d{4}-\d{2}-\d{2})$`);
const BOT_ID = new RegExp(`^${ID_DIGITS}$`);
/** The largest topic id the store's `integer` column holds; a longer one is no id it can have written. */
const LARGEST_TOPIC_ID = 2_147_483_647;

/** A conversation-day, as its object id names it: the signed file key, the topic or `null`, the UTC date. */
export interface TelegramDayAddress {
  readonly fileKey: number;
  readonly topicId: number | null;
  readonly day: string;
}

/**
 * Reads a day's object id back — a plain day's or a topic's — or `undefined` for anything that is not
 * one. Two values Postgres would refuse are refused here instead, since the store would report such a
 * refusal as unreachable, a retry for ever instead of a loud `fatal`. a date no calendar has
 * (`2026-02-30`, `22008`), and a topic id past the `integer` column (`22003`).
 */
export function parseTelegramDaySourceObjectId(id: string): TelegramDayAddress | undefined {
  const match = DAY_ID.exec(id);
  if (!match) return undefined;
  const fileKey = -Number(match[1]);
  const topicId = match[2] === undefined ? null : Number(match[2]);
  const day = match[3] as string;
  if (!Number.isSafeInteger(fileKey) || !isCalendarDate(day)) return undefined;
  if (topicId !== null && topicId > LARGEST_TOPIC_ID) return undefined;
  return { fileKey, topicId, day };
}

/** Whether `yyyy-mm-dd` names a real UTC day: it survives a round trip through `Date` unchanged. */
function isCalendarDate(day: string): boolean {
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

/** One of the two things a Telegram object id can address: a conversation-day, or the bot's README. */
export type TelegramObjectAddress =
  | ({ readonly kind: "day" } & TelegramDayAddress)
  | { readonly kind: "readme"; readonly botId: string };

/**
 * **What prepare's address names, read by its shape**: a `telegramDay` whose id is `<key>:<yyyy-mm-dd>` or `<key>:<topic id>:<yyyy-mm-dd>`, or a
 * `telegramBot` whose id is a bare bot id with no colon. Anything else — a kind and an id that do not
 * belong together, another Source's object — is `undefined`.
 */
export function telegramObjectAddress(ref: {
  readonly kind: string;
  readonly sourceObjectId: string;
}): TelegramObjectAddress | undefined {
  if (ref.kind === TELEGRAM_DAY_KIND) {
    const day = parseTelegramDaySourceObjectId(ref.sourceObjectId);
    return day === undefined ? undefined : { kind: "day", ...day };
  }
  if (ref.kind === TELEGRAM_BOT_KIND && BOT_ID.test(ref.sourceObjectId)) {
    return { kind: "readme", botId: ref.sourceObjectId };
  }
  return undefined;
}

/**
 * Bidi controls and invisible separators: a right-to-left override is how a folder name lies about
 * itself, and a group's title is chosen by whoever can add the bot. ZWJ and ZWNJ stay — emoji
 * sequences and Persian need them.
 */
const INVISIBLES = /[\u061C\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * **The title half of a group segment**: invisibles removed, whitespace collapsed and
 * trimmed, leading dots stripped (so no folder is hidden), clipped to 60 UTF-8 bytes at a space
 * boundary, and `(untitled)` when nothing is left.
 */
export function titleHalf(title: string | null): string {
  const cleaned = withoutInvisibles(title).replace(/^\.+/, "").trim();
  return cleaned === "" ? UNTITLED : clipAtSpace(cleaned, TITLE_HALF_BYTES);
}

/**
 * **The name half of a forum topic's folder**: a topic's name through the same rule as a group's title — `(untitled)` when nothing is left
 * of it — and, for a name never seen, `(name unknown)`, or `General` for topic 1.
 */
export function topicHalf(topicId: number, name: string | null): string {
  if (name !== null) return titleHalf(name);
  return topicId === GENERAL_TOPIC_ID ? GENERAL : TOPIC_NAME_UNKNOWN;
}

/**
 * **A title as the README shows it**: the whole current title, with the title
 * half's first two steps — invisibles and bidi controls removed, whitespace collapsed and trimmed — so
 * a title chosen by whoever added the bot cannot make a line lie about itself or break it; and
 * `(untitled)` when nothing is left. Not clipped and not stripped of leading dots, which are the
 * folder's needs: the README is the one file an agent can read a long title from in full.
 */
export function readableTitle(title: string | null): string {
  const cleaned = withoutInvisibles(title);
  return cleaned === "" ? UNTITLED : cleaned;
}

function withoutInvisibles(title: string | null): string {
  return title === null ? "" : title.replace(INVISIBLES, "").replace(/\s+/gu, " ").trim();
}

export interface TelegramVaultPath {
  /** Directory levels then the leaf, **unsanitised**. */
  readonly segments: readonly string[];
  readonly sourceObjectId: string;
  readonly kind: typeof TELEGRAM_DAY_KIND | typeof TELEGRAM_BOT_KIND;
}

/**
 * **A group's folder, `<title half>__<key>`**, unsanitised, as a path segment the Exporter sanitises —
 * under the title the group has now, or had when a day last rendered.
 */
function groupSegment(title: string | null, fileKey: number): string {
  return `${titleHalf(title)}${NAME_ID_SEPARATOR}${telegramKeyOf(fileKey)}`;
}

/**
 * **A group's folder as it is on disk under a given title** — the segment after the Exporter's own
 * sanitiser, so the README names a folder exactly as an agent will find it, `/` and `:` included.
 */
export function telegramGroupDirectory(title: string | null, fileKey: number): string {
  return sanitiseSegment(groupSegment(title, fileKey));
}

/** **A forum topic's folder, `<topic half>__<topic id>`**, unsanitised, inside its group's `topics/`. */
function topicSegment(topicId: number, name: string | null): string {
  return `${topicHalf(topicId, name)}${NAME_ID_SEPARATOR}${topicId}`;
}

/** **A topic's folder as it is on disk under a given name** — the README names it exactly so. */
export function telegramTopicDirectory(topicId: number, name: string | null): string {
  return sanitiseSegment(topicSegment(topicId, name));
}

/** The bot's folder, `<bot username>__<bot id>`: every Telegram file of one Connection is under it. */
function botSegment(bot: { readonly botUsername: string; readonly botId: string }): string {
  return `${bot.botUsername}${NAME_ID_SEPARATOR}${bot.botId}`;
}

/**
 * **The README's path: `telegram/<bot username>__<bot id>/README__<bot id>.md`**. Its object id is the bare bot id — no colon, which is how `fetchObject` tells it
 * from a day — and its leaf is `README` and that id, as Slack's roster's is.
 */
export function telegramBotVaultPath(bot: Pick<TelegramRosterRaw, "botUsername" | "botId">): TelegramVaultPath {
  return {
    segments: [
      TELEGRAM_CORPUS_SEGMENT,
      botSegment(bot),
      `${README_LEAF_NAME}${NAME_ID_SEPARATOR}${stableIdToken(bot.botId)}${LEAF_EXTENSION}`,
    ],
    sourceObjectId: bot.botId,
    kind: TELEGRAM_BOT_KIND,
  };
}

/** **The README's link: the bot's own `t.me` address**, from its stored username. */
export function telegramBotUrl(botUsername: string): string {
  return `https://t.me/${botUsername}`;
}

/**
 * **A day's path**: under its group's `days/`, or under `topics/<topic half>__<topic id>/days/` for a
 * forum topic's. The leaf is the object's id and nothing else — the directory already sorts by date —
 * through `stableIdToken`, so the id's `:` is `_` on disk exactly as the Exporter checks it.
 */
export function telegramDayVaultPath(day: Pick<TelegramDayRaw, "botId" | "botUsername" | "groupTitle" | "fileKey" | "conversation" | "date">): TelegramVaultPath {
  const conversation = day.conversation;
  const sourceObjectId = telegramDaySourceObjectId(day.fileKey, topicIdOf(conversation), day.date);
  const [year = "", month = ""] = day.date.split("-");
  const topic = conversation.kind === "topic" ? [TOPICS_SEGMENT, topicSegment(conversation.topicId, conversation.topicName)] : [];
  return {
    segments: [
      TELEGRAM_CORPUS_SEGMENT,
      botSegment(day),
      groupSegment(day.groupTitle, day.fileKey),
      ...topic,
      DAYS_SEGMENT,
      year,
      month,
      `${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`,
    ],
    sourceObjectId,
    kind: TELEGRAM_DAY_KIND,
  };
}

/** Chat ids at or below this are supergroups. */
const LAST_SUPERGROUP_ID = -1_000_000_000_001;
const SUPERGROUP_OFFSET = 1_000_000_000_000;

/**
 * **The day's link: the private `t.me/c/` address of its first message that has one** — the first, in
 * the day's own order, whose chat id is a supergroup's (`-chat id − 10¹²` is the link id). A forum
 * topic's day adds its topic (`t.me/c/<L>/<topic id>/<m>`); General keeps the plain form. A basic group has no such link, and the front matter then says `null` rather than
 * leaving the key out, so an absent link never reads as a forgotten one.
 */
export function telegramDayUrl(ordered: readonly TelegramStoredMessage[], topicId: number | null): string | null {
  const first = ordered.find((message) => message.chatId <= LAST_SUPERGROUP_ID);
  if (first === undefined) return null;
  const topic = topicId === null || topicId === GENERAL_TOPIC_ID ? "" : `${topicId}/`;
  return `https://t.me/c/${-first.chatId - SUPERGROUP_OFFSET}/${topic}${first.messageId}`;
}
