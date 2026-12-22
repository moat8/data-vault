import { z } from "zod";
import { GENERAL_TOPIC_ID } from "../../../connections/received-store.js";
import type { TelegramLinkKind } from "../../../connections/telegram-store.table.js";
import {
  type GatePerson,
  type GateSignal,
  MEMBER_STATUSES,
  type Membership,
  isBasicGroupId,
  isMemberLike,
  isSupergroupId,
} from "./admission.js";
import { type TopicNaming, groupDocument, incomingContentSchema, projectMessage, topicNamingOf } from "./document.js";
import type { PrivateMessage } from "./pairing.js";

/**
 * **One delivery from Telegram, read and classified**.
 *
 * Pure: bytes in, a verdict out. The webhook route reads the raw body, checks the secret, and hands
 * the bytes here **before** any database work; what comes back says whether to open the store
 * transaction at all.
 *
 * - **`unparseable`** — not JSON, no integer `update_id`, no update field, or a handled update whose
 *   identity or placement (message id, date, chat, sender, topic) does not parse. A kept part in a shape
 *   this version does not know is **not** this: the message is kept and that part marked
 *   (`document.ts`, *tolerant parsing*). Answered `200` with one warning line: retrying the same bytes cannot
 *   succeed, and a stuck non-`2xx` may hold back the bot's whole queue. The issues carry each
 *   validation failure's path and code only — never a message or a received value, which can quote
 *   content.
 * - **`ignored`** — a type or a chat this slice deliberately does not keep. Answered `200`, nothing
 *   written, and that includes types outside the subscribed list: updates queued under a previous
 *   holder's list are still delivered.
 * - **`groupMessage`** — a message in a group or supergroup, or an edit of one, projected into the
 *   document the store seals. An edit carries its `edit_date`; the store's edit rule decides whether
 *   it lands.
 * - **`membership`** — the bot's own membership of a group (`my_chat_member`) or a member's
 *   (`chat_member`), read as the owner gate's free signal. It carries no
 *   content; a `chat_member` about anyone but the paired account is the webhook's to ignore.
 * - **`privateMessage`** — a message someone sent the bot in a private chat: a pairing attempt or not,
 *   it gets the bot's one reply and is never stored. An edited private
 *   message is `ignored`.
 *
 * Channels, message id 0, a membership change outside a group and every other type stay ignored for good.
 */

export interface ParseIssue {
  /** The failing field's path inside the update, dotted. */
  readonly path: string;
  readonly code: string;
}

/** A group message, ready for the store. */
export interface GroupMessage {
  readonly chatId: number;
  readonly chatType: "group" | "supergroup";
  readonly isForum: boolean;
  /** The document a group first named by this message starts with. */
  readonly groupDocument: string;
  readonly messageId: number;
  /** The forum topic, only for a topic message. */
  readonly topicId: number | null;
  readonly sentAt: Date;
  /** `sentAt`'s UTC date, `yyyy-mm-dd`: the day file the message lands in. */
  readonly day: string;
  /** An edit's time — set only for an `edited_message`, whose `date` stays the original send time. */
  readonly editedAt: Date | null;
  /** `service` for an event (a join, a pin, …), rendered as one compact line; `content` otherwise. */
  readonly kind: "content" | "service";
  /** The whitelisted, versioned message document. */
  readonly document: string;
  readonly familyKey: string | null;
  /**
   * The title a title change sets — `null` for every other message. The store revises the group's
   * document with it only when this message's row was newly inserted.
   */
  readonly newTitle: string | null;
  /**
   * **A forum message's topic, and what it says about the topic's name** — `null` outside a forum. The
   * topic is the conversation the message's day belongs to: its own, or General for one with none. The store revises the group's document with it only when this message's
   * row was written.
   */
  readonly topicNaming: { readonly topicId: number; readonly naming: TopicNaming } | null;
  /**
   * **The owner gate's free signal a join or a leave carries** — the members it names, dated by the
   * message; `null` for every other message, and for a join or leave whose members do not
   * read. Whether it names the paired account is the webhook's to ask.
   */
  readonly signal: GateSignal | null;
  /**
   * ⚠⚠ **The migration link a service message carries**: the
   * old chat's `migrate_to_chat_id` (old id = its chat) or the new chat's `migrate_from_chat_id` (new id =
   * its chat), both ids range-checked here. The webhook records it **before** the message's own row is
   * inserted, because which group that row belongs to depends on it. `null` for every other message, and
   * for an edit.
   */
  readonly migration: ServiceMessageLink | null;
}

/** A link between a basic group's id and the supergroup it became, and which of the pair said so. */
export interface ServiceMessageLink {
  readonly oldChatId: number;
  readonly newChatId: number;
  readonly linkedBy: Extract<TelegramLinkKind, "migrate_to" | "migrate_from">;
}

/**
 * **A change in someone's membership of a group** — the bot's own (`my_chat_member`, with who performed
 * it) or a member's (`chat_member`, which Telegram sends only to an admin bot). It carries no content: only its signal, and the chat, so a group first heard of this
 * way can be created.
 */
export interface GroupMembership {
  readonly chatId: number;
  readonly chatType: "group" | "supergroup";
  readonly isForum: boolean;
  /** The document a group first named by this update starts with. */
  readonly groupDocument: string;
  readonly at: Date;
  readonly signal: GateSignal;
}

export type TelegramUpdate =
  | { readonly kind: "unparseable"; readonly updateType: string | undefined; readonly issues: readonly ParseIssue[] }
  | { readonly kind: "ignored"; readonly updateType: string }
  | {
      readonly kind: "groupMessage";
      readonly updateType: "message" | "edited_message";
      readonly message: GroupMessage;
    }
  | {
      readonly kind: "membership";
      readonly updateType: "my_chat_member" | "chat_member";
      readonly membership: GroupMembership;
    }
  | { readonly kind: "privateMessage"; readonly updateType: "message"; readonly message: PrivateMessage };

const envelopeSchema = z.looseObject({ update_id: z.number().int() });

const senderSchema = z.object({
  id: z.number().int().positive(),
  is_bot: z.boolean(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});

const messageSchema = incomingContentSchema.extend({
  message_id: z.number().int().nonnegative(),
  date: z.number().int().nonnegative(),
  chat: z.object({
    id: z.number().int(),
    type: z.string(),
    title: z.string().optional(),
    is_forum: z.boolean().optional(),
  }),
  from: senderSchema.optional(),
  edit_date: z.number().int().positive().optional(),
});

/** An edit always carries its time: without it, the store could not order it against the others. */
const editSchema = messageSchema.extend({ edit_date: z.number().int().positive() });

/** Just enough of a message to tell a private chat's from a group's, before the full parse. */
const chatTypeSchema = z.looseObject({ chat: z.looseObject({ type: z.string() }) });

/**
 * **A private message, read for pairing and the bot's one reply only**  — never the
 * group projection, and never stored. A private chat's id is its person's, so it is positive.
 */
const privateMessageSchema = z.looseObject({
  message_id: z.number().int().nonnegative(),
  chat: z.looseObject({ id: z.number().int().positive(), type: z.literal("private") }),
  from: senderSchema.optional(),
  text: z.string().optional(),
  forward_origin: z.unknown().optional(),
  via_bot: z.unknown().optional(),
});

/** A `ChatMember`, as far as the gate reads one: its status, its user, and `is_member` for `restricted`. */
const chatMemberSchema = z.looseObject({
  status: z.enum(MEMBER_STATUSES),
  user: senderSchema,
  is_member: z.boolean().optional(),
});

/** `ChatMemberUpdated` [Bot API]: who changed whose membership, when, from what to what. */
const membershipSchema = z.looseObject({
  chat: z.object({
    id: z.number().int(),
    type: z.string(),
    title: z.string().optional(),
    is_forum: z.boolean().optional(),
  }),
  from: senderSchema,
  date: z.number().int().nonnegative(),
  old_chat_member: chatMemberSchema,
  new_chat_member: chatMemberSchema,
});

/** The update types that carry a group message, and how each is read. */
const MESSAGE_UPDATES = { message: messageSchema, edited_message: editSchema } as const;

const GROUP_CHAT_TYPES: ReadonlySet<string> = new Set(["group", "supergroup"]);

/** Reads one delivery's body. Never throws: a body it cannot read is `unparseable`. */
export function readTelegramUpdate(body: Uint8Array): TelegramUpdate {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return { kind: "unparseable", updateType: undefined, issues: [{ path: "", code: "invalid_json" }] };
  }

  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) return { kind: "unparseable", updateType: undefined, issues: issuesOf(envelope.error) };
  // "At most one of the optional parameters can be present in any given update" [Bot API, *Update*].
  const updateType = Object.keys(envelope.data).find((field) => field !== "update_id");
  if (updateType === undefined) {
    return { kind: "unparseable", updateType: undefined, issues: [{ path: "", code: "no_update_field" }] };
  }
  if (updateType === "my_chat_member" || updateType === "chat_member") return readMembership(updateType, envelope.data[updateType]);
  if (updateType !== "message" && updateType !== "edited_message") return { kind: "ignored", updateType };

  const chat = chatTypeSchema.safeParse(envelope.data[updateType]);
  if (chat.success && chat.data.chat.type === "private") return readPrivate(updateType, envelope.data[updateType]);

  const parsed = MESSAGE_UPDATES[updateType].safeParse(envelope.data[updateType]);
  if (!parsed.success) return { kind: "unparseable", updateType, issues: issuesOf(parsed.error, updateType) };
  const message = parsed.data;

  if (!GROUP_CHAT_TYPES.has(message.chat.type)) return { kind: "ignored", updateType };
  // Telegram's own placeholder for a message it did not really send (a scheduled one, perhaps): no
  // identity, so nothing to store.
  if (message.message_id === 0) return { kind: "ignored", updateType };
  // Every group chat id is negative and fits 52 bits [Bot API, *Chat*]; anything else is not a group.
  if (!Number.isSafeInteger(message.chat.id) || message.chat.id >= 0) {
    return { kind: "unparseable", updateType, issues: [{ path: "message.chat.id", code: "invalid_value" }] };
  }

  const migration = migrationOf(message);
  if (migration === "invalid") {
    const field = message.migrate_to_chat_id === undefined ? "migrate_from_chat_id" : "migrate_to_chat_id";
    return { kind: "unparseable", updateType, issues: [{ path: `${updateType}.${field}`, code: "invalid_value" }] };
  }

  const sentAt = new Date(message.date * 1000);
  const isForum = message.chat.is_forum === true;
  const projected = projectMessage(message, isForum, message.chat.id);
  const topicId = topicOf(message, isForum);
  // In a forum every message has a conversation topic — its own, or General when it carries none.
  const conversationTopic = topicId ?? (isForum ? GENERAL_TOPIC_ID : null);
  return {
    kind: "groupMessage",
    updateType,
    message: {
      chatId: message.chat.id,
      chatType: message.chat.type as "group" | "supergroup",
      isForum,
      groupDocument: groupDocument(message.chat.title ?? "", message.date),
      messageId: message.message_id,
      topicId,
      sentAt,
      day: sentAt.toISOString().slice(0, 10),
      editedAt: updateType === "edited_message" && message.edit_date !== undefined ? new Date(message.edit_date * 1000) : null,
      kind: projected.kind,
      document: projected.document,
      familyKey: projected.familyKey,
      newTitle: projected.newTitle,
      topicNaming:
        conversationTopic === null ? null : { topicId: conversationTopic, naming: topicNamingOf(message, message.date) },
      signal: updateType === "message" ? memberEventOf(message, sentAt) : null,
      migration: updateType === "message" ? migration : null,
    },
  };
}

/**
 * **The migration link a message carries, its ids range-checked**: the old chat is
 * a basic group (`-999999999999..-1`, chat type `group`) and the new one a supergroup (`-100…`, chat type
 * `supergroup`). Telegram cannot send anything else, and which group a row belongs to hangs on them, so a
 * pair that does not read is `invalid` — the message unparseable — never a guess.
 */
function migrationOf(message: z.infer<typeof messageSchema>): ServiceMessageLink | null | "invalid" {
  const { chat } = message;
  if (message.migrate_to_chat_id !== undefined) {
    const ok = chat.type === "group" && isBasicGroupId(chat.id) && isSupergroupId(message.migrate_to_chat_id);
    return ok ? { oldChatId: chat.id, newChatId: message.migrate_to_chat_id, linkedBy: "migrate_to" } : "invalid";
  }
  if (message.migrate_from_chat_id !== undefined) {
    const ok = chat.type === "supergroup" && isSupergroupId(chat.id) && isBasicGroupId(message.migrate_from_chat_id);
    return ok ? { oldChatId: message.migrate_from_chat_id, newChatId: chat.id, linkedBy: "migrate_from" } : "invalid";
  }
  return null;
}

/**
 * **A join or a leave, as the gate's signal**: every member a `new_chat_members` names, or the
 * one a `left_chat_member` names. A payload that does not read names nobody — its line is marked, and it
 * decides nothing.
 */
function memberEventOf(message: z.infer<typeof messageSchema>, at: Date): GateSignal | null {
  if (message.new_chat_members?.ok) {
    return { kind: "memberJoined", at, userIds: message.new_chat_members.value.map((member) => member.id), via: "service_message" };
  }
  if (message.left_chat_member?.ok) {
    return { kind: "memberLeft", at, userId: message.left_chat_member.value.id, via: "service_message" };
  }
  return null;
}

/**
 * **A membership change in a group**: the bot's own, read with its performer
 * as admission evidence; or a member's, read as that member joining (a member-like status) or leaving.
 * One outside a group — a channel's, or a person blocking the bot in private — is ignored. One whose
 * identity (chat, date, performer, statuses) does not read is `unparseable`: without them it decides
 * nothing that can be trusted.
 */
function readMembership(updateType: "my_chat_member" | "chat_member", value: unknown): TelegramUpdate {
  const chat = chatTypeSchema.safeParse(value);
  if (chat.success && !GROUP_CHAT_TYPES.has(chat.data.chat.type)) return { kind: "ignored", updateType };
  const parsed = membershipSchema.safeParse(value);
  if (!parsed.success) return { kind: "unparseable", updateType, issues: issuesOf(parsed.error, updateType) };
  const change = parsed.data;
  if (!Number.isSafeInteger(change.chat.id) || change.chat.id >= 0) {
    return { kind: "unparseable", updateType, issues: [{ path: `${updateType}.chat.id`, code: "invalid_value" }] };
  }

  const at = new Date(change.date * 1000);
  const old = membershipOf(change.old_chat_member);
  const now = membershipOf(change.new_chat_member);
  const signal: GateSignal =
    updateType === "my_chat_member"
      ? { kind: "botMembership", at, performer: personOf(change.from), old, now }
      : isMemberLike(now)
        ? { kind: "memberJoined", at, userIds: [change.new_chat_member.user.id], via: "chat_member" }
        : { kind: "memberLeft", at, userId: change.new_chat_member.user.id, via: "chat_member" };
  return {
    kind: "membership",
    updateType,
    membership: {
      chatId: change.chat.id,
      chatType: change.chat.type as "group" | "supergroup",
      isForum: change.chat.is_forum === true,
      groupDocument: groupDocument(change.chat.title ?? "", change.date),
      at,
      signal,
    },
  };
}

function membershipOf(member: z.infer<typeof chatMemberSchema>): Membership {
  return member.status === "restricted" ? { status: "restricted", isMember: member.is_member === true } : { status: member.status };
}

/** A person as the group document keeps one: id, names, username, whether a bot — nothing else. */
function personOf(user: z.infer<typeof senderSchema>): GatePerson {
  return {
    id: user.id,
    first_name: user.first_name,
    ...(user.last_name === undefined ? {} : { last_name: user.last_name }),
    ...(user.username === undefined ? {} : { username: user.username }),
    is_bot: user.is_bot,
  };
}

/**
 * **A message in a private chat**: pairing and the bot's one reply, nothing
 * else. An edit is ignored — it gets no second reply — and so is Telegram's message id 0.
 */
function readPrivate(updateType: "message" | "edited_message", value: unknown): TelegramUpdate {
  if (updateType === "edited_message") return { kind: "ignored", updateType };
  const parsed = privateMessageSchema.safeParse(value);
  if (!parsed.success) return { kind: "unparseable", updateType, issues: issuesOf(parsed.error, updateType) };
  const message = parsed.data;
  if (message.message_id === 0) return { kind: "ignored", updateType };
  if (!Number.isSafeInteger(message.chat.id)) {
    return { kind: "unparseable", updateType, issues: [{ path: "message.chat.id", code: "invalid_value" }] };
  }
  return {
    kind: "privateMessage",
    updateType,
    message: {
      chatId: message.chat.id,
      from:
        message.from === undefined
          ? null
          : {
              id: message.from.id,
              isBot: message.from.is_bot,
              firstName: message.from.first_name,
              lastName: message.from.last_name ?? null,
              username: message.from.username ?? null,
            },
      text: message.text ?? null,
      forwarded: message.forward_origin !== undefined,
      viaBot: message.via_bot !== undefined,
    },
  };
}

/**
 * **The forum topic a message was sent in**, kept only for a topic message: in an ordinary
 * supergroup a thread id names a reply thread, and those stay in the group's days. A topic's own
 * creation is in that topic whether or not Telegram marks it so — the topic's id is the creating
 * message's — so its line lands in the topic's file.
 */
function topicOf(message: z.infer<typeof messageSchema>, isForum: boolean): number | null {
  if (message.is_topic_message === true) return message.message_thread_id ?? null;
  return isForum && message.forum_topic_created !== undefined ? message.message_id : null;
}

function issuesOf(error: z.ZodError, prefix?: string): ParseIssue[] {
  return error.issues.map((issue) => ({
    path: [...(prefix === undefined ? [] : [prefix]), ...issue.path.map(String)].join("."),
    code: issue.code,
  }));
}
