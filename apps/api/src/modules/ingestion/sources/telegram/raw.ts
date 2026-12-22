import type { TelegramLinkKind } from "../../../connections/telegram-store.table.js";
import type { Unretrievable } from "../../../vault/enumeration.js";
import type { TelegramAttachmentAddress } from "./attachment-codec.js";

/**
 * **What a Telegram Entity carries to its Normalizer: plain values, documents already opened**.
 *
 * The Normalizer is pure. The store's one opener opened every document before the Extractor built
 * this, and nothing here can reach the store, a key or a provider.
 *
 * ⚠⚠ **A day's `groupTitle` and `botUsername` are for the path and for nothing else.** A day's bytes
 * are a function of its message rows, the key and the bot id — never the group's current title, never
 * the bot's current username — so a rename marks no day and a day renders byte-identical under two
 * titles. Only re-rendered days move to the new folder. The README is the one
 * file whose bytes carry them, and it is rendered on every read for that reason.
 *
 * Three shapes: a conversation's day, an occurrence artifact, and the bot's README — told apart by the README's
 * `groups`, as Slack tells its roster by `channels`. A day's conversation is its group's plain days, or
 * one of a forum's topics.
 */

/** **What a Telegram day object is** — the Manifest's `kind`, and the front matter's `moat8_kind`. */
export const TELEGRAM_DAY_KIND = "telegramDay";

/** **What the bot's README is** — one per Connection, its object id the bot id. */
export const TELEGRAM_BOT_KIND = "telegramBot";

export interface TelegramDayRaw {
  readonly storedPath?: string;
  readonly attachments?: Readonly<Record<string, TelegramAttachmentResult>>;
  /** The bot's Telegram id, decimal. In the path and the front matter. */
  readonly botId: string;
  /** The bot's stored username — the path only. */
  readonly botUsername: string;
  /** The group's permanent key, signed as stored: its first chat id. */
  readonly fileKey: number;
  /** The group's current title — the path only; `null` when its document would not open. */
  readonly groupTitle: string | null;
  /** Which of the group's conversations this day is: its plain days, or one forum topic's. */
  readonly conversation: TelegramConversation;
  /** The UTC day, `yyyy-mm-dd`. */
  readonly date: string;
  /** Every stored message of the day, in any order: the renderer orders them itself. */
  readonly messages: readonly TelegramStoredMessage[];
}

/**
 * **One conversation of a group**: a group without
 * topics is one, and in a forum each topic is one — General, topic 1, included, which also holds a
 * forum's messages that carry no topic. A group that turned topics on later keeps its earlier days as
 * its plain conversation.
 *
 * ⚠ A topic's `topicName` is the path's and nothing else's, as a group's title is: a rename moves only
 * the days that render again, and a day renders byte-identical under two names. `null` is a name never
 * seen.
 */
export type TelegramConversation =
  | { readonly kind: "plain" }
  | { readonly kind: "topic"; readonly topicId: number; readonly topicName: string | null };

export interface TelegramStoredMessage {
  /** The chat id the message arrived under, signed. */
  readonly chatId: number;
  readonly messageId: number;
  readonly sentAt: Date;
  readonly editedAt: Date | null;
  /** `content` or `service`. */
  readonly kind: "content" | "service";
  /** The opened message document, or `null` when this one row would not open. */
  readonly document: string | null;
}

/**
 * **The README's input: the bot, and every group with at least one message a day file renders**.
 *
 * ⚠⚠ **Only groups the Vault may know about.** The store hands over exactly the groups with an unheld
 * message, so a group that was refused, or whose every message is still held, never reaches this
 * value — its title must never reach the Vault. Nothing here carries admission state either: it
 * changes often, and the dashboard's group list shows it.
 *
 * Unlike a day's, the README's bytes **do** carry the bot's username (its `t.me` link) and the groups'
 * current titles, which is why it is rendered on every read rather than when a day changed: identical
 * bytes bump nothing, and a rename or a new username re-renders it at the next read.
 *
 * Each group carries how each of its chat ids was linked (38).
 */
export interface TelegramRosterRaw {
  /** The bot's Telegram id, decimal: the object id, the heading, the path. */
  readonly botId: string;
  /** The bot's stored username: the path and the front matter's `t.me` link. */
  readonly botUsername: string;
  /** In any order: the renderer orders them itself, so the bytes are a function of the set. */
  readonly groups: readonly TelegramRosterGroup[];
}

export interface TelegramRosterGroup {
  /** The group's permanent key, signed as stored: its first chat id. */
  readonly fileKey: number;
  /** The group's current title, or `null` when its document would not open. */
  readonly title: string | null;
  /**
   * Every title the group had before `title`, in the order the store learned them — the folders its
   * older days may still sit in, since a rename moves only the days that render again.
   */
  readonly formerTitles: readonly string[];
  /**
   * Every chat id the group has had, signed, the file key's included, in any order — each with how it came
   * to name the group, so a group that became a supergroup says so.
   */
  readonly chatIds: readonly TelegramRosterChatId[];
  /** Every forum topic a day file of the group renders — General's included — in any order. */
  readonly topics: readonly TelegramRosterTopic[];
  /**
   * ⚠ **A split pair's cross-reference**  — absent for a group never split.
   */
  readonly split?: TelegramRosterSplit;
}

/**
 * **Which half of a split pair a group is**: a converted group whose new supergroup had already rendered as a
 * group of its own before the link came keeps both folders — the old group names the key its later messages
 * are under, the new one the key it continues. Keys as a folder ends in them.
 */
export type TelegramRosterSplit = { readonly continuedUnderKey: string } | { readonly continuesKey: string };

/**
 * **One chat id of a group, and how it came to name it** — `first_seen`, or the migration link that
 * attached it (`migrate_to`, `migrate_from`, `api_error`) — the store's own words, imported as a type.
 */
export interface TelegramRosterChatId {
  readonly chatId: number;
  readonly linkedBy: TelegramLinkKind;
}

/**
 * **A forum topic, as the README's topics table names it**: its
 * id, its current name (`null` when never seen) and the names it had before, in the order they were
 * learned — each a folder its older days may still sit in. A `null` among them is the time the topic's
 * days were written with no name known, as `(name unknown)` (or `General` for topic 1).
 */
export interface TelegramRosterTopic {
  readonly id: number;
  readonly name: string | null;
  readonly formerNames: readonly (string | null)[];
}

export interface TelegramAttachmentResult { readonly name: string; readonly leaves: readonly string[]; readonly reason?: string; readonly proof?: string }
export interface TelegramAttachmentRaw {
  readonly attachment: true;
  readonly address: TelegramAttachmentAddress;
  readonly placement: Pick<TelegramDayRaw, "botId" | "botUsername" | "groupTitle" | "fileKey" | "conversation" | "date">;
  readonly filename: string;
  readonly sheetTitle: string;
  readonly storedPath?: string;
  readonly content: string | Uint8Array | Unretrievable;
}
export type TelegramRaw = TelegramDayRaw | TelegramRosterRaw | TelegramAttachmentRaw;
