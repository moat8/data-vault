import { createHash } from "node:crypto";
import { z } from "zod";
import { type AddedBy, type AdmissionEvidence, type CheckFailure, EVIDENCE_SOURCES, MEMBER_STATUSES } from "./admission.js";
import type { MigrationLink, SplitSide } from "../../../connections/received-store.js";
import type { TelegramLinkKind } from "../../../connections/telegram-store.table.js";
import { UNTITLED, telegramKeyOf } from "./paths.js";
import type { TelegramRosterSplit } from "./raw.js";

/**
 * **What the store keeps of a Telegram message, and of a group: whitelisted, versioned documents**.
 *
 * ⚠⚠ **Never the raw update.** Only a direct document keeps sealed download handles; download URLs,
 * tokens, a shared contact's phone number, keyboards, `update_id` — and whatever Telegram adds
 * next, unreviewed. So the document is a **projection** that names every field it keeps; anything a
 * later Bot API version adds is simply not in it.
 *
 * Built here and opened here, in the Source's directory; the store repository moves each document as
 * an opaque string it seals and opens, and never parses one.
 *
 * ## `v: 1`, and what it keeps
 *
 * - the text and its entities, or the caption and its entities — an entity as its type, its UTF-16
 *   offsets, and only a link's URL, a code block's language, a mentioned user's id and a date-time's
 *   instant (styles are kept too: an edit that only restyled a word *was* an edit);
 * - the sender (id, names, username, whether a bot) and a sender chat with its signature;
 * - the forward origin, and whether it was a linked channel's automatic forward;
 * - the reply: the parent's id, its author label and an excerpt already clipped to 80 code points —
 *   or, for a parent with no text, its kind — plus a quote clipped to 200; an external reply's origin,
 *   chat and message id;
 * - one media kind, with a document's file name, a sticker's or a
 *   die's emoji and value, a venue's title and address, coordinates and a live flag, a contact's
 *   **name only**, a poll's type, question and option texts;
 * - the service payloads this version renders: members joining, added, leaving and removed; a new
 *   title; a pin with its excerpt; the auto-delete seconds; a video chat's start date, duration and
 *   invited members; a forum topic's name when it is created or renamed (a rename with no name is an
 *   icon change) — a photo change, a topic closed or reopened, General hidden or shown and the other
 *   payload-free events by their field alone, and any other service field by its name;
 * - `unsupported: <field>` for a content shape it does not know, so no message is stored empty;
 * - a kept part Telegram sent in a shape this version does not know — a forward origin, a reply, a
 *   quote, an entity list, a media or event payload — as a mark in that part's place, the rest of the
 *   message kept (*tolerant parsing*, below).
 *
 * Nothing written under this version has left the branch, so tickets 37 and 38 widen it (topics, the
 * migration pair) under the same `v: 1`.
 *
 * The **group document** is here too: the group's current title and the titles it had before, which
 * a title change delivered to the webhook revises ({@link retitledGroupDocument}); each forum topic's
 * name and the names it had before, which the topic's own messages revise ({@link namedTopicDocument});
 * and the owner gate's evidence — who last added the bot, which signal decided the admission. No file renders the evidence. A group that became a supergroup
 * records when and from what ({@link withMigrationRecord}), and a fold merges the folded group's document into
 * the survivor's.
 */

const int = z.number().int();

// ─── What Telegram sends: each kept part parsed with its own schema, unknown fields ignored ──────────

const incomingUser = z.looseObject({
  id: int,
  is_bot: z.boolean(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});

const incomingChat = z.looseObject({ id: int, type: z.string(), title: z.string().optional() });

const incomingEntity = z.looseObject({
  type: z.string(),
  offset: int,
  length: int,
  url: z.string().optional(),
  language: z.string().optional(),
  user: z.looseObject({ id: int }).optional(),
  unix_time: int.optional(),
});

const incomingOrigin = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("user"), date: int, sender_user: incomingUser }),
  z.looseObject({ type: z.literal("hidden_user"), date: int, sender_user_name: z.string() }),
  z.looseObject({
    type: z.literal("chat"),
    date: int,
    sender_chat: incomingChat,
    author_signature: z.string().optional(),
  }),
  z.looseObject({
    type: z.literal("channel"),
    date: int,
    chat: incomingChat,
    message_id: int,
    author_signature: z.string().optional(),
  }),
]);

/** A message embedded in another — a reply's parent, a pinned message. One level only. */
const incomingParent = z.looseObject({
  message_id: int,
  date: int,
  from: incomingUser.optional(),
  sender_chat: incomingChat.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  forum_topic_created: z.looseObject({}).optional(),
});

const location = { latitude: z.number(), longitude: z.number() };

/**
 * **One kept part, read on its own**: its value, or the fact that Telegram sent it in a shape this
 * version does not know. Absent is `undefined`.
 */
type Part<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/**
 * ⚠ **Tolerant parsing**: a known message whose kept part comes
 * in an unknown shape — a fifth forward-origin type, a malformed entity list, a media payload missing a
 * field — is **kept**, and only that part is marked. So a Bot API change costs one bracket, never the
 * message: a bot cannot fetch a message again. And for a message whose identity or placement (id.
 */
function tolerant<T extends z.ZodType>(schema: T) {
  return z
    .unknown()
    .transform((value): Part<z.output<T>> => {
      const parsed = schema.safeParse(value);
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
    })
    .optional();
}

/**
 * **The parts of a message the projection reads**, beside the envelope `update.ts` parses. Every
 * field is optional and every object loose, and every kept part is {@link tolerant}: a shape Telegram
 * adds later is not an error, it is simply not kept — and it is marked where it was.
 */
export const incomingContentSchema = z.looseObject({
  message_thread_id: int.positive().optional(),
  is_topic_message: z.boolean().optional(),
  from: incomingUser.optional(),
  sender_chat: incomingChat.optional(),
  author_signature: z.string().optional(),
  text: z.string().optional(),
  entities: tolerant(z.array(incomingEntity)),
  caption: z.string().optional(),
  caption_entities: tolerant(z.array(incomingEntity)),
  forward_origin: tolerant(incomingOrigin),
  is_automatic_forward: z.boolean().optional(),
  reply_to_message: tolerant(incomingParent),
  quote: tolerant(z.looseObject({ text: z.string() })),
  external_reply: tolerant(
    z.looseObject({ origin: tolerant(incomingOrigin), chat: tolerant(incomingChat), message_id: tolerant(int) }),
  ),
  document: tolerant(z.looseObject({ file_name: z.string().optional() })),
  sticker: tolerant(z.looseObject({ emoji: z.string().optional() })),
  dice: tolerant(z.looseObject({ emoji: z.string(), value: int })),
  venue: tolerant(z.looseObject({ title: z.string(), address: z.string(), location: z.looseObject(location) })),
  location: tolerant(z.looseObject({ ...location, live_period: int.optional() })),
  contact: tolerant(z.looseObject({ first_name: z.string(), last_name: z.string().optional() })),
  poll: tolerant(
    z.looseObject({ type: z.string(), question: z.string(), options: z.array(z.looseObject({ text: z.string() })) }),
  ),
  new_chat_members: tolerant(z.array(incomingUser)),
  left_chat_member: tolerant(incomingUser),
  new_chat_title: tolerant(z.string()),
  pinned_message: tolerant(incomingParent),
  message_auto_delete_timer_changed: tolerant(z.looseObject({ message_auto_delete_time: int.nonnegative() })),
  video_chat_scheduled: tolerant(z.looseObject({ start_date: int })),
  video_chat_ended: tolerant(z.looseObject({ duration: int.nonnegative() })),
  video_chat_participants_invited: tolerant(z.looseObject({ users: z.array(incomingUser) })),
  forum_topic_created: tolerant(z.looseObject({ name: z.string() })),
  forum_topic_edited: tolerant(z.looseObject({ name: z.string().optional() })),
  // ⚠ Not tolerant: which group a message belongs to depends on them, so the reader range-checks both and
  // refuses a message whose ids do not read.
  migrate_to_chat_id: int.optional(),
  migrate_from_chat_id: int.optional(),
});

type IncomingContent = z.infer<typeof incomingContentSchema>;
type IncomingUser = z.infer<typeof incomingUser>;
type IncomingChat = z.infer<typeof incomingChat>;
type IncomingEntity = z.infer<typeof incomingEntity>;
type IncomingOrigin = z.infer<typeof incomingOrigin>;
type IncomingParent = z.infer<typeof incomingParent>;

// ─── What the store keeps ────────────────────────────────────────────────────────────────────────────

const storedUser = z.object({
  id: int,
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
  is_bot: z.boolean(),
});

const storedChat = z.object({ id: int, type: z.string(), title: z.string().optional() });

const storedEntity = z.object({
  type: z.string(),
  offset: int,
  length: int,
  url: z.string().optional(),
  language: z.string().optional(),
  user_id: int.optional(),
  unix_time: int.optional(),
});

const storedOrigin = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), date: int, sender_user: storedUser }),
  z.object({ type: z.literal("hidden_user"), date: int, sender_user_name: z.string() }),
  z.object({ type: z.literal("chat"), date: int, sender_chat: storedChat, author_signature: z.string().optional() }),
  z.object({
    type: z.literal("channel"),
    date: int,
    chat: storedChat,
    message_id: int,
    author_signature: z.string().optional(),
  }),
  /** An origin of a kind this version does not know: marked where the origin would be. */
  z.object({ type: z.literal("unsupported") }),
]);

/** **A kept part Telegram sent in a shape this version does not know** — marked, never dropped. */
const unsupportedPart = z.object({ unsupported: z.literal(true) });
export const UNSUPPORTED_PART = { unsupported: true } as const;

/**
 * **An embedded message, as the reply and pin lines need it**: its id, its author's name (replies
 * only), and either its excerpt — text or caption, whitespace collapsed, clipped — or, when it has
 * neither, its kind: a media field, `service`, or the field v1 does not keep.
 */
const storedParent = z.object({
  message_id: int,
  author: z.string().optional(),
  excerpt: z.string().optional(),
  kind: z.string().optional(),
});

/**
 * Several come in pairs (a live photo also
 * sets `photo`, an animation `document`, a venue `location`), so the first present wins. The one list
 * of media kinds: the renderer's labels are a record over it, so a kind added here must be named there.
 */
export const MEDIA_FIELDS = [
  "live_photo",
  "photo",
  "animation",
  "video",
  "video_note",
  "audio",
  "voice",
  "document",
  "sticker",
  "story",
  "paid_media",
  "dice",
  "venue",
  "location",
  "contact",
  "poll",
] as const;

export type MediaField = (typeof MEDIA_FIELDS)[number];

/** The media kinds a line names and nothing else: no payload is kept for them. */
const PLAIN_MEDIA_KINDS = [
  "live_photo",
  "photo",
  "animation",
  "video",
  "video_note",
  "audio",
  "voice",
  "story",
  "paid_media",
] as const satisfies readonly MediaField[];

const boundedDescriptorString = (bytes: number) => z.string().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= bytes);

/** Only a direct document keeps handles; legacy v1 media has neither descriptor nor issue. */
export const telegramDocumentDescriptorSchema = z.object({
  file_id: boundedDescriptorString(1024),
  file_unique_id: boundedDescriptorString(1024),
  mime_type: boundedDescriptorString(256).optional(),
  file_size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type TelegramDocumentDescriptor = z.infer<typeof telegramDocumentDescriptorSchema>;

/** A non-secret lookup identity; every store lookup additionally binds the Connection and Vault. */
export function familyKeyOf(fileUniqueId: string): string {
  return createHash("sha256").update(fileUniqueId, "utf8").digest("hex");
}

const storedMedia = z.union([
  z.object({ kind: z.enum(PLAIN_MEDIA_KINDS) }),
  z.object({
    kind: z.literal("document"),
    file_name: z.string().optional(),
    descriptor: telegramDocumentDescriptorSchema.optional(),
    descriptor_issue: z.literal("malformed").optional(),
  }),
  z.object({ kind: z.literal("sticker"), emoji: z.string().optional() }),
  z.object({ kind: z.literal("dice"), emoji: z.string(), value: int }),
  z.object({
    kind: z.literal("venue"),
    title: z.string(),
    address: z.string(),
    latitude: z.number(),
    longitude: z.number(),
  }),
  z.object({ kind: z.literal("location"), latitude: z.number(), longitude: z.number(), live: z.boolean() }),
  z.object({ kind: z.literal("contact"), first_name: z.string(), last_name: z.string().optional() }),
  z.object({ kind: z.literal("poll"), quiz: z.boolean(), question: z.string(), options: z.array(z.string()) }),
  /** A known media field whose payload came in a shape this version does not know. */
  z.object({ kind: z.literal("unsupported"), field: z.string() }),
]);

/**
 * The events whose field is the whole of what the line says: no payload is kept for them — a new
 * group photo's file ids least of all.
 */
const PLAIN_SERVICE_KINDS = [
  "new_chat_photo",
  "delete_chat_photo",
  "group_chat_created",
  "video_chat_started",
  "forum_topic_closed",
  "forum_topic_reopened",
  "general_forum_topic_hidden",
  "general_forum_topic_unhidden",
] as const;

type PlainServiceKind = (typeof PLAIN_SERVICE_KINDS)[number];

function isPlainServiceKind(field: string): field is PlainServiceKind {
  return (PLAIN_SERVICE_KINDS as readonly string[]).includes(field);
}

const storedService = z.union([
  z.object({ kind: z.literal("new_chat_members"), members: z.array(storedUser) }),
  z.object({ kind: z.literal("left_chat_member"), member: storedUser }),
  z.object({ kind: z.literal("new_chat_title"), title: z.string() }),
  z.object({ kind: z.enum(PLAIN_SERVICE_KINDS) }),
  z.object({ kind: z.literal("pinned_message"), message: storedParent, inaccessible: z.boolean() }),
  z.object({ kind: z.literal("message_auto_delete_timer_changed"), seconds: int }),
  z.object({ kind: z.literal("video_chat_scheduled"), start_date: int }),
  z.object({ kind: z.literal("video_chat_ended"), duration: int }),
  z.object({ kind: z.literal("video_chat_participants_invited"), users: z.array(storedUser) }),
  z.object({ kind: z.literal("forum_topic_created"), name: z.string() }),
  /** A topic renamed — or, with no name, its icon changed: Telegram names only what was edited. */
  z.object({ kind: z.literal("forum_topic_edited"), name: z.string().optional() }),
  /**
   * **The group became a supergroup** — the old chat's `migrate_to_chat_id` or the new chat's
   * `migrate_from_chat_id`, each kept with both ids: the message's own chat and the one its field names. The pair renders one line per day.
   */
  z.object({ kind: z.enum(["migrate_to_chat_id", "migrate_from_chat_id"]), old_chat_id: int, new_chat_id: int }),
  /** A service field this version names but does not render, or a known one whose payload did not read. */
  z.object({ kind: z.literal("unsupported"), field: z.string() }),
]);

const messageDocumentV1Schema = z.object({
  v: z.literal(1),
  from: storedUser.optional(),
  sender_chat: storedChat.optional(),
  author_signature: z.string().optional(),
  text: z.string().optional(),
  entities: z.union([z.array(storedEntity), unsupportedPart]).optional(),
  caption: z.string().optional(),
  caption_entities: z.union([z.array(storedEntity), unsupportedPart]).optional(),
  forward_origin: storedOrigin.optional(),
  is_automatic_forward: z.literal(true).optional(),
  reply: z.union([storedParent, unsupportedPart]).optional(),
  external_reply: z
    .object({ origin: storedOrigin, chat: storedChat.optional(), message_id: int.optional() })
    .optional(),
  quote: z.union([z.string(), unsupportedPart]).optional(),
  media: storedMedia.optional(),
  service: storedService.optional(),
  /** The Telegram field of a content shape v1 does not keep, so the gap is marked rather than hidden. */
  unsupported: z.string().optional(),
});

export type MessageDocumentV1 = z.infer<typeof messageDocumentV1Schema>;
export type DocumentUser = z.infer<typeof storedUser>;
type DocumentChat = z.infer<typeof storedChat>;
export type DocumentEntity = z.infer<typeof storedEntity>;
export type UnsupportedPart = z.infer<typeof unsupportedPart>;
export type DocumentOrigin = z.infer<typeof storedOrigin>;
export type DocumentParent = z.infer<typeof storedParent>;
export type DocumentMedia = z.infer<typeof storedMedia>;
export type DocumentService = z.infer<typeof storedService>;

/**
 * **A forum topic in its group's document**: its current name —
 * `null` while its messages have arrived with none known — the date of the message it was learned
 * from, and the names it had before, each a folder its older days may still sit in. A `null` among
 * them is the time its days were written as `(name unknown)` (or `General`, for topic 1).
 */
const groupTopicV1Schema = z.object({
  name: z.string().nullable(),
  name_date: int.optional(),
  former_names: z.array(z.string().nullable()).optional(),
});

type GroupTopicV1 = z.infer<typeof groupTopicV1Schema>;

/**
 * **The group document, `v: 1`**: the current title, the date of the
 * message it was learned from, and the titles the group had before — each a folder its older days may
 * still sit in — and each forum topic seen, by its id. Loose, so a field a later ticket adds (the
 * migration record) survives a revision written by this one.
 */
const groupDocumentV1Schema = z.looseObject({
  v: z.literal(1),
  /** The group's current title. */
  title: z.string(),
  /**
   * The Unix time of the message `title` was learned from — the one the group was first seen in, then
   * each newer title change — so a title change older than it cannot displace it.
   */
  title_date: int.optional(),
  /** Every title the group had before `title`, in the order they were learned; absent when none. */
  former_titles: z.array(z.string()).optional(),
  /** Every forum topic a message was stored in, by its id as a decimal; absent when none. */
  topics: z.record(z.string(), groupTopicV1Schema).optional(),
  /**
   * ⚠ **Who last added the bot, and when** (Unix seconds) — the owner gate's evidence: an add queued before pairing is admitted at the group's next update when this is the paired
   * account. Sealed, like every name here.
   */
  added_by: storedUser.extend({ at: int }).optional(),
  /** Which signal decided the current admission, when, and about which paired account. */
  admission_evidence: z
    .object({
      source: z.enum(EVIDENCE_SOURCES),
      at: int,
      paired_user_id: int.optional(),
      status: z.enum(MEMBER_STATUSES).optional(),
    })
    .optional(),
  /**
   * **Why the group's last first check failed, and when** (Unix seconds) — the classifier's reason, for
   * a group left `pending / check_failed`. Sealed: it quotes Telegram.
   */
  last_check_failure: z.object({ at: int, reason: z.string() }).optional(),
  /**
   * ⚠ **The group became a supergroup**: when its migration
   * link was learned — the service message's date, or our clock for a per-group call's `ChatMigrated`
   * (Unix seconds) — and from what. Written once, by the link that was new. The group list says *Became a
   * supergroup on …* from it. A split adds which key the pair continues under.
   */
  migration: z
    .looseObject({
      at: int,
      linked_by: z.enum(["migrate_to", "migrate_from", "api_error"]),
      continued_under_key: z.string().optional(),
      continues_key: z.string().optional(),
    })
    .optional(),
});

type GroupDocumentV1 = z.infer<typeof groupDocumentV1Schema>;

// ─── The projection ──────────────────────────────────────────────────────────────────────────────────

/**
 * The fields of a Telegram `Message` that are about *where and how* it was sent rather than *what* it
 * is — skipped when naming an unsupported shape, so `[unsupported message: checklist]` names the
 * checklist and not, say, `has_protected_content`.
 */
const ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  "message_id",
  "message_thread_id",
  "direct_messages_topic",
  "from",
  "sender_chat",
  "sender_boost_count",
  "sender_business_bot",
  "sender_tag",
  "date",
  "business_connection_id",
  "chat",
  "forward_origin",
  "is_topic_message",
  "is_automatic_forward",
  "reply_to_message",
  "external_reply",
  "quote",
  "reply_to_story",
  "reply_to_checklist_task_id",
  "via_bot",
  "edit_date",
  "has_protected_content",
  "is_from_offline",
  "is_paid_post",
  "media_group_id",
  "author_signature",
  "paid_star_count",
  "text",
  "entities",
  "caption",
  "caption_entities",
  "show_caption_above_media",
  "has_media_spoiler",
  "link_preview_options",
  "suggested_post_info",
  "effect_id",
  "reply_markup",
]);

/**
 * **The service fields** — a message carrying one of these is an event, rendered as one compact line
 * rather than an entry. The ones this version renders are read by
 * {@link serviceOf}; the rest are named, and render as `[unsupported service message: <field>]` for good.
 */
const SERVICE_FIELDS: readonly string[] = [
  "new_chat_members",
  "left_chat_member",
  "new_chat_title",
  "new_chat_photo",
  "delete_chat_photo",
  "group_chat_created",
  "supergroup_chat_created",
  "channel_chat_created",
  "pinned_message",
  "message_auto_delete_timer_changed",
  "migrate_to_chat_id",
  "migrate_from_chat_id",
  "forum_topic_created",
  "forum_topic_edited",
  "forum_topic_closed",
  "forum_topic_reopened",
  "general_forum_topic_hidden",
  "general_forum_topic_unhidden",
  "video_chat_scheduled",
  "video_chat_started",
  "video_chat_ended",
  "video_chat_participants_invited",
  "users_shared",
  "chat_shared",
  "write_access_allowed",
  "proximity_alert_triggered",
  "boost_added",
  "chat_background_set",
  "checklist_tasks_done",
  "checklist_tasks_added",
  "giveaway_created",
  "giveaway_completed",
  "successful_payment",
  "refunded_payment",
  "gift",
  "unique_gift",
  "web_app_data",
];

/** An excerpt's length and a quote's, in code points. */
const EXCERPT_CODE_POINTS = 80;
const QUOTE_CODE_POINTS = 200;

/** A message projected for the store: the document, and whether it is an event or content. */
export interface ProjectedMessage {
  readonly document: string;
  readonly familyKey: string | null;
  readonly kind: "content" | "service";
  /**
   * The title a title change sets, for the group's document — `null` for every other message. A
   * change whose payload did not read sets none: its line is marked, and the title stays as it was.
   */
  readonly newTitle: string | null;
}

/**
 * **The projection** — a parsed message's kept fields and nothing else, as the string the store
 * seals. Deterministic, key for key, so an edit that changed nothing kept compares equal to what is
 * stored and writes nothing.
 *
 * `inForum` is the chat's forum flag: in a forum, the reply every topic message carries to its topic's
 * root is not a reply, and is not kept. `chatId` is the chat the message
 * was sent in: the migration pair keeps it beside the id its field names.
 */
export function projectMessage(message: IncomingContent, inForum: boolean, chatId: number): ProjectedMessage {
  const service = serviceOf(message, chatId);
  const reply = isTopicRoot(message, inForum) ? undefined : message.reply_to_message;
  // In a topic, a reply to another chat also carries the topic root: the root is dropped, the reply kept.
  const external = reply === undefined ? message.external_reply : undefined;
  const text = nonEmpty(message.text);
  const caption = text === undefined ? nonEmpty(message.caption) : undefined;
  const media = text === undefined && service === undefined ? mediaOf(message) : undefined;

  const document: MessageDocumentV1 = {
    v: 1,
    ...(message.from === undefined ? {} : { from: userOf(message.from) }),
    ...(message.sender_chat === undefined ? {} : { sender_chat: chatOf(message.sender_chat) }),
    ...(message.author_signature === undefined ? {} : { author_signature: message.author_signature }),
    ...(text === undefined ? {} : { text, ...entitiesOf("entities", message.entities) }),
    ...(caption === undefined ? {} : { caption, ...entitiesOf("caption_entities", message.caption_entities) }),
    ...(message.forward_origin === undefined ? {} : { forward_origin: originOf(message.forward_origin) }),
    ...(message.forward_origin !== undefined && message.is_automatic_forward === true
      ? { is_automatic_forward: true as const }
      : {}),
    ...(reply === undefined
      ? {}
      : { reply: reply.ok ? parentOf(reply.value, { withAuthor: true }) : UNSUPPORTED_PART }),
    ...(external === undefined ? {} : { external_reply: externalReplyOf(external) }),
    ...((reply !== undefined || external !== undefined) && message.quote !== undefined
      ? { quote: message.quote.ok ? clip(message.quote.value.text, QUOTE_CODE_POINTS, "") : UNSUPPORTED_PART }
      : {}),
    ...(media === undefined ? {} : { media }),
    ...(service === undefined ? {} : { service }),
    ...(text === undefined && caption === undefined && media === undefined && service === undefined
      ? { unsupported: unsupportedFieldOf(message) }
      : {}),
  };
  return {
    document: JSON.stringify(document),
    familyKey: media?.kind === "document" && media.descriptor !== undefined ? familyKeyOf(media.descriptor.file_unique_id) : null,
    kind: service === undefined ? "content" : "service",
    newTitle: service?.kind === "new_chat_title" ? service.title : null,
  };
}

/**
 * **The reply every topic message carries to its topic's root** — its id is the topic's, or it is the
 * topic's creation. A real reply to a topic's first message cannot be told from it; accepted.
 */
function isTopicRoot(message: IncomingContent, inForum: boolean): boolean {
  return topicRootOf(message, inForum) !== undefined;
}

function topicRootOf(message: IncomingContent, inForum: boolean): IncomingParent | undefined {
  const parent = message.reply_to_message?.ok ? message.reply_to_message.value : undefined;
  if (!inForum || parent === undefined) return undefined;
  const topicId = message.is_topic_message === true ? message.message_thread_id : undefined;
  return parent.message_id === topicId || parent.forum_topic_created !== undefined ? parent : undefined;
}

/**
 * **What a message in a forum topic teaches its group's document about the topic's name**:
 *
 * - `named` — the topic's creation, or a rename that names it: the name as of the message's `date`,
 *   ordered among the others by that date, as a group's titles are;
 * - `root` — the topic's creation, as Telegram embeds it in every topic message as the root it replies
 *   to: it fills a name **never seen** and nothing else, dated by the creation;
 * - `seen` — the topic had a message and names nothing: the document records the topic with no name, so
 *   that the `(name unknown)` folder its days are written to is remembered once a name is learned.
 */
export type TopicNaming =
  | { readonly kind: "named"; readonly name: string; readonly date: number }
  | { readonly kind: "root"; readonly name: string; readonly date: number }
  | { readonly kind: "seen" };

/**
 * **What a forum message says about its topic's name** — see {@link TopicNaming}. `date` is the message's
 * own, in Unix seconds. Only a forum's messages have a topic; the caller asks only for those.
 */
export function topicNamingOf(message: IncomingContent, date: number): TopicNaming {
  const service = serviceOf(message);
  if (service?.kind === "forum_topic_created") return { kind: "named", name: service.name, date };
  if (service?.kind === "forum_topic_edited" && service.name !== undefined) return { kind: "named", name: service.name, date };
  const root = topicRootOf(message, true);
  const created = root?.forum_topic_created?.name;
  if (root !== undefined && typeof created === "string") return { kind: "root", name: created, date: root.date };
  return { kind: "seen" };
}

function userOf(user: IncomingUser): DocumentUser {
  return {
    id: user.id,
    first_name: user.first_name,
    ...(user.last_name === undefined ? {} : { last_name: user.last_name }),
    ...(user.username === undefined ? {} : { username: user.username }),
    is_bot: user.is_bot,
  };
}

function chatOf(chat: IncomingChat): DocumentChat {
  return { id: chat.id, type: chat.type, ...(chat.title === undefined ? {} : { title: chat.title }) };
}

function entitiesOf<K extends "entities" | "caption_entities">(
  key: K,
  entities: Part<readonly IncomingEntity[]> | undefined,
): Partial<Record<K, DocumentEntity[] | UnsupportedPart>> {
  if (entities === undefined) return {};
  // An entity list that does not read is marked: the text renders plain with `[formatting not applied]`.
  if (!entities.ok) return { [key]: UNSUPPORTED_PART } as Partial<Record<K, UnsupportedPart>>;
  if (entities.value.length === 0) return {};
  return {
    [key]: entities.value.map((entity) => ({
      type: entity.type,
      offset: entity.offset,
      length: entity.length,
      ...(entity.type === "text_link" && entity.url !== undefined ? { url: entity.url } : {}),
      ...(entity.type === "pre" && entity.language !== undefined ? { language: entity.language } : {}),
      ...(entity.type === "text_mention" && entity.user !== undefined ? { user_id: entity.user.id } : {}),
      ...(entity.type === "date_time" && entity.unix_time !== undefined ? { unix_time: entity.unix_time } : {}),
    })),
  } as Partial<Record<K, DocumentEntity[]>>;
}

function originOf(part: Part<IncomingOrigin>): DocumentOrigin {
  if (!part.ok) return { type: "unsupported" };
  const origin = part.value;
  switch (origin.type) {
    case "user":
      return { type: "user", date: origin.date, sender_user: userOf(origin.sender_user) };
    case "hidden_user":
      return { type: "hidden_user", date: origin.date, sender_user_name: origin.sender_user_name };
    case "chat":
      return {
        type: "chat",
        date: origin.date,
        sender_chat: chatOf(origin.sender_chat),
        ...(origin.author_signature === undefined ? {} : { author_signature: origin.author_signature }),
      };
    case "channel":
      return {
        type: "channel",
        date: origin.date,
        chat: chatOf(origin.chat),
        message_id: origin.message_id,
        ...(origin.author_signature === undefined ? {} : { author_signature: origin.author_signature }),
      };
  }
}

/**
 * **A reply to a message in another chat**: its origin, and the chat and message id where Telegram
 * sends them. Each part reads on its own; a whole that does not read keeps only the fact of the reply.
 */
function externalReplyOf(
  part: NonNullable<IncomingContent["external_reply"]>,
): NonNullable<MessageDocumentV1["external_reply"]> {
  if (!part.ok) return { origin: { type: "unsupported" } };
  const { origin, chat, message_id: messageId } = part.value;
  return {
    origin: origin === undefined ? { type: "unsupported" } : originOf(origin),
    ...(chat?.ok ? { chat: chatOf(chat.value) } : {}),
    ...(messageId?.ok ? { message_id: messageId.value } : {}),
  };
}

/**
 * **An embedded message, summarised** — built from what Telegram embedded, never from our store, so
 * it reads the same whether or not we hold the parent. Only a reply names its author: the
 * name alone, since the parent's own heading carries the id when we hold it.
 */
function parentOf(parent: IncomingParent, { withAuthor }: { readonly withAuthor: boolean }): DocumentParent {
  const body = nonEmpty(parent.text) ?? nonEmpty(parent.caption);
  return {
    message_id: parent.message_id,
    ...(withAuthor ? { author: authorLabelOf(parent) } : {}),
    ...(body === undefined ? { kind: kindOf(parent) } : { excerpt: clip(body, EXCERPT_CODE_POINTS, "…") }),
  };
}

/** A parent's author, name only: its first and last name, `anonymous admin`, or a channel's title. */
function authorLabelOf(parent: IncomingParent): string {
  if (parent.sender_chat !== undefined) {
    return parent.sender_chat.type === "channel" ? titleLabel(parent.sender_chat.title) : ANONYMOUS_ADMIN;
  }
  return parent.from === undefined ? NO_NAME : personName(parent.from.first_name, parent.from.last_name);
}

/** A parent that is an event rather than content: its reply and pin excerpts say `[service message]`. */
export const SERVICE_KIND = "service";

/** What a message with no text or caption is: its media field, {@link SERVICE_KIND}, or its unkept field. */
function kindOf(message: Readonly<Record<string, unknown>>): string {
  const media = MEDIA_FIELDS.find((field) => message[field] !== undefined);
  if (media !== undefined) return media;
  if (SERVICE_FIELDS.some((field) => message[field] !== undefined)) return SERVICE_KIND;
  return unsupportedFieldOf(message);
}

function mediaOf(message: IncomingContent): DocumentMedia | undefined {
  const field = MEDIA_FIELDS.find((candidate) => message[candidate] !== undefined);
  switch (field) {
    case undefined:
      return undefined;
    case "document":
      return withPayload(field, message.document, (document) => {
        const descriptor = telegramDocumentDescriptorSchema.safeParse(document);
        return {
          kind: "document",
          ...(document.file_name === undefined ? {} : { file_name: document.file_name }),
          ...(descriptor.success ? { descriptor: descriptor.data } : { descriptor_issue: "malformed" as const }),
        };
      });
    case "sticker":
      return withPayload(field, message.sticker, (sticker) => ({
        kind: "sticker",
        ...(sticker.emoji === undefined ? {} : { emoji: sticker.emoji }),
      }));
    case "dice":
      return withPayload(field, message.dice, (dice) => ({ kind: "dice", emoji: dice.emoji, value: dice.value }));
    case "venue":
      return withPayload(field, message.venue, (venue) => ({
        kind: "venue",
        title: venue.title,
        address: venue.address,
        latitude: venue.location.latitude,
        longitude: venue.location.longitude,
      }));
    case "location":
      return withPayload(field, message.location, (point) => ({
        kind: "location",
        latitude: point.latitude,
        longitude: point.longitude,
        live: point.live_period !== undefined,
      }));
    case "contact":
      // ⚠⚠ The name only: a shared contact's phone number is never kept.
      return withPayload(field, message.contact, (contact) => ({
        kind: "contact",
        first_name: contact.first_name,
        ...(contact.last_name === undefined ? {} : { last_name: contact.last_name }),
      }));
    case "poll":
      return withPayload(field, message.poll, (poll) => ({
        kind: "poll",
        quiz: poll.type === "quiz",
        question: poll.question,
        options: poll.options.map((option) => option.text),
      }));
    default:
      // A kind a line names and nothing more — and never its file ids or thumbnails.
      return { kind: field };
  }
}

/**
 * A kept payload, or its field marked when the payload does not read — for a media line and an event
 * alike: a known shape Telegram changed costs its bracket, never the message.
 */
function withPayload<T, R>(
  field: string,
  part: Part<T> | undefined,
  build: (payload: T) => R,
): R | { readonly kind: "unsupported"; readonly field: string } {
  return part?.ok ? build(part.value) : { kind: "unsupported", field };
}

/**
 * **Which event a message is, and what of it is kept**. A known event
 * whose payload does not read is named, as an event this version does not render is. `chatId`, the
 * message's own chat, is what the migration pair keeps beside the id its field names; a caller that
 * reads only topic names passes none.
 */
function serviceOf(message: IncomingContent, chatId?: number): DocumentService | undefined {
  const field = SERVICE_FIELDS.find((candidate) => message[candidate] !== undefined);
  if (field === undefined) return undefined;
  if (isPlainServiceKind(field)) return { kind: field };
  switch (field) {
    // The old chat says where it went; the new chat says where it came from.
    case "migrate_to_chat_id":
      return message.migrate_to_chat_id === undefined || chatId === undefined
        ? { kind: "unsupported", field }
        : { kind: field, old_chat_id: chatId, new_chat_id: message.migrate_to_chat_id };
    case "migrate_from_chat_id":
      return message.migrate_from_chat_id === undefined || chatId === undefined
        ? { kind: "unsupported", field }
        : { kind: field, old_chat_id: message.migrate_from_chat_id, new_chat_id: chatId };
    case "new_chat_members":
      return withPayload(field, message.new_chat_members, (members) => ({ kind: field, members: members.map(userOf) }));
    case "left_chat_member":
      return withPayload(field, message.left_chat_member, (member) => ({ kind: field, member: userOf(member) }));
    case "new_chat_title":
      return withPayload(field, message.new_chat_title, (title) => ({ kind: field, title }));
    case "pinned_message":
      // An inaccessible message is Telegram's `date` 0: its id and nothing else.
      return withPayload(field, message.pinned_message, (pinned) =>
        pinned.date === 0
          ? { kind: field, message: { message_id: pinned.message_id }, inaccessible: true }
          : { kind: field, message: parentOf(pinned, { withAuthor: false }), inaccessible: false },
      );
    case "message_auto_delete_timer_changed":
      return withPayload(field, message.message_auto_delete_timer_changed, (timer) => ({
        kind: field,
        seconds: timer.message_auto_delete_time,
      }));
    case "video_chat_scheduled":
      return withPayload(field, message.video_chat_scheduled, (scheduled) => ({ kind: field, start_date: scheduled.start_date }));
    case "video_chat_ended":
      return withPayload(field, message.video_chat_ended, (ended) => ({ kind: field, duration: ended.duration }));
    case "video_chat_participants_invited":
      return withPayload(field, message.video_chat_participants_invited, (invited) => ({
        kind: field,
        users: invited.users.map(userOf),
      }));
    case "forum_topic_created":
      return withPayload(field, message.forum_topic_created, (created) => ({ kind: field, name: created.name }));
    case "forum_topic_edited":
      return withPayload(field, message.forum_topic_edited, (edited) => ({
        kind: field,
        ...(edited.name === undefined ? {} : { name: edited.name }),
      }));
    default:
      return { kind: "unsupported", field };
  }
}

/** The first field outside the whitelist and the envelope, or `(none)`. */
function unsupportedFieldOf(message: Readonly<Record<string, unknown>>): string {
  return Object.keys(message).find((field) => !ENVELOPE_FIELDS.has(field)) ?? NO_FIELD;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/** Whitespace collapsed to single spaces and trimmed, C0 controls removed: a name or title on one line. */
export function collapse(value: string): string {
  return value.replace(/[\x00-\x08\x0e-\x1f]/g, "").replace(/\s+/gu, " ").trim();
}

/** What an unsupported message names when it carried no field at all. */
export const NO_FIELD = "(none)";

/** A person with an empty first name. */
export const NO_NAME = "(no name)";

/** Who an anonymous admin is, wherever an author is named: never Telegram's placeholder bot. */
export const ANONYMOUS_ADMIN = "anonymous admin";

/** A person's name: first and last, each collapsed; an empty first name is {@link NO_NAME}. */
export function personName(first: string, last: string | undefined): string {
  const given = collapse(first) || NO_NAME;
  const family = last === undefined ? "" : collapse(last);
  return family === "" ? given : `${given} ${family}`;
}

/** A chat title for a label: collapsed, `(untitled)` when nothing is left. */
export function titleLabel(title: string | undefined): string {
  return collapse(title ?? "") || UNTITLED;
}

/** Collapsed, then clipped to `codePoints` code points — never between a surrogate pair. */
function clip(value: string, codePoints: number, marker: string): string {
  const points = Array.from(collapse(value));
  return points.length <= codePoints ? points.join("") : `${points.slice(0, codePoints).join("")}${marker}`;
}

/**
 * **The document a group starts with when an update first names it**: the chat's title as that message
 * carried it, dated by the message (`date`, Unix seconds) — so a title change sent before it and
 * delivered after it only adds a former title.
 */
export function groupDocument(title: string, date: number): string {
  const document: GroupDocumentV1 = { v: 1, title, title_date: date };
  return JSON.stringify(document);
}

/**
 * ⚠ **A group's document after a title change**  —
 * the webhook applies it only when the title change's own row was newly inserted, so a change
 * delivered twice revises the document once.
 *
 * Titles are ordered by the service message's date, never by arrival:
 *
 * - a change **newer** than the message the current title was learned from makes its title current,
 *   and the title it replaces a former one;
 * - a change as old or older (Telegram delivers a backlog out of order) only adds its title to the
 *   former ones — two changes in one second: the first to land wins, as for edits;
 * - the current title is never also a former one, and no former title is kept twice.
 *
 * Answers the document unchanged, byte for byte, when there is nothing to revise, so the caller writes
 * nothing. Two documents it cannot revise:
 *
 * - one that **would not open** starts again from this title — nothing in it is readable by any
 *   version, and a readable title is what the group's folder needs;
 * - one that opens but is **not a `v: 1` group document** (a later version's, say) is answered
 *   unchanged: this version must not overwrite what it cannot read, and the title change still lands
 *   as its day's line.
 *
 * `date` is the title change's `date`, in Unix seconds.
 */
export function retitledGroupDocument(opened: string | null, title: string, date: number): string {
  if (opened === null) return groupDocument(title, date);
  const current = readGroupDocument(opened);
  if (current === null) return opened;
  const former = current.former_titles ?? [];
  if (current.title_date !== undefined && date <= current.title_date) {
    if (title === current.title || former.includes(title)) return opened;
    return withTitles(current, current.title, current.title_date, [...former, title]);
  }
  const kept = current.title === title || former.includes(current.title) ? former : [...former, current.title];
  return withTitles(
    current,
    title,
    date,
    kept.filter((candidate) => candidate !== title),
  );
}

/**
 * ⚠ **A group's document with the owner gate's evidence written in**  — who
 * added the bot, which signal decided the admission, why the last check failed — every other field where
 * it was. `null` is *nothing to
 * write*: the document would not open or read, and this version must not overwrite what it cannot read;
 * or it already says exactly this. The admission itself is plaintext on the group row; this is only its
 * evidence, which no file renders.
 */
export function withAdmissionEvidence(
  opened: string | null,
  evidence: { readonly addedBy?: AddedBy; readonly decidedBy?: AdmissionEvidence; readonly checkFailure?: CheckFailure },
): string | null {
  const current = readGroupDocument(opened);
  if (current === null) return null;
  const revised = JSON.stringify({
    ...current,
    ...(evidence.addedBy === undefined ? {} : { added_by: evidence.addedBy }),
    ...(evidence.decidedBy === undefined ? {} : { admission_evidence: evidence.decidedBy }),
    ...(evidence.checkFailure === undefined ? {} : { last_check_failure: evidence.checkFailure }),
  });
  return revised === opened ? null : revised;
}

/** **Who last added the bot to a group**, from its opened document — `null` when unknown or unreadable. */
export function addedByOf(opened: string | null): AddedBy | null {
  return readGroupDocument(opened)?.added_by ?? null;
}

/** **How a group's migration link was learned** — the group document's `migration` record. */
export interface MigrationRecord {
  /** The service message's date, or when a `ChatMigrated` answer was recorded; Unix seconds. */
  readonly at: number;
  /** How the link was learned — the store's own words for a chat id a link attached. */
  readonly linked_by: Exclude<TelegramLinkKind, "first_seen">;
}

/** The record as the document keeps it: its two fields and nothing else. */
function recordOf(record: MigrationRecord): MigrationRecord {
  return { at: record.at, linked_by: record.linked_by };
}

/**
 * ⚠ **A group's document once its migration link is new**  — the record written in, every other field where it was. A group becomes a supergroup once, so a
 * record already there stays as it is. `null` is *nothing to write*: already recorded, or a document that
 * would not open or read, which this version must not overwrite.
 */
export function withMigrationRecord(opened: string | null, record: MigrationRecord): string | null {
  const current = readGroupDocument(opened);
  if (current === null || current.migration !== undefined) return null;
  return JSON.stringify({ ...current, migration: recordOf(record) });
}

/**
 * ⚠⚠ **The surviving group's document after a fold**  — the old group's, taking from the group folded into it:
 *
 * - its **title when it is newer** — by the dates the two titles were learned from, never arrival — the
 *   survivor's then becoming a former title ({@link retitledGroupDocument}'s rule); its former titles join
 *   the survivor's;
 * - its **topic names**, each merged with the survivor's topic of that id by the same date rule
 *   ({@link namedTopicDocument}'s), so a topic first named under the new id keeps its name;
 * - and **not its admission evidence**: who added the bot and which signal decided were the converter's
 *   add, not a stranger's.
 *
 * The migration record is written in too. A survivor's document that would not open or read starts from
 * the folded one's, its evidence dropped; a folded one that would not open adds nothing.
 */
export function foldedGroupDocument(survivor: string | null, folded: string | null, record: MigrationRecord): string | null {
  const into = readGroupDocument(survivor);
  const from = readGroupDocument(folded);
  if (into === null && from === null) return null;
  if (into === null) {
    const { added_by: _added, admission_evidence: _decided, last_check_failure: _failed, ...kept } = from as GroupDocumentV1;
    return JSON.stringify({ ...kept, migration: recordOf(record) });
  }
  let merged: GroupDocumentV1 = into;
  if (from !== null) {
    const retitled = readGroupDocument(retitledGroupDocument(JSON.stringify(into), from.title, from.title_date ?? 0)) ?? into;
    const former = [...(retitled.former_titles ?? [])];
    for (const title of from.former_titles ?? []) if (title !== retitled.title && !former.includes(title)) former.push(title);
    const topics: Record<string, GroupTopicV1> = { ...(retitled.topics ?? {}) };
    for (const [id, other] of Object.entries(from.topics ?? {})) {
      const known = topics[id];
      topics[id] = known === undefined ? other : mergedTopic(known, other);
    }
    const { former_titles: _former, topics: _topics, ...rest } = retitled;
    merged = {
      ...rest,
      ...(former.length === 0 ? {} : { former_titles: former }),
      ...(Object.keys(topics).length === 0 ? {} : { topics }),
    };
  }
  return JSON.stringify(merged.migration === undefined ? { ...merged, migration: recordOf(record) } : merged);
}

/**
 * ⚠ **A group's document once a split is recorded**
 * — the new group already rendered, so nothing moved, and each of the pair records the migration and the
 * other's key: the old group `continued_under_key`, the new one `continues_key` — the key as a folder ends
 * in it, no minus sign. A record already there keeps its date and source, and gains the key. `null` is
 * *nothing to write*: the key already recorded (a group holds one supergroup, so a second split changes
 * nothing either), or a document that would not open or read, which this version must not overwrite.
 */
export function splitGroupDocument(opened: string | null, record: MigrationRecord, side: SplitSide): string | null {
  const current = readGroupDocument(opened);
  if (current === null) return null;
  const [field, otherKey] =
    "continuedUnderKey" in side ? (["continued_under_key", side.continuedUnderKey] as const) : (["continues_key", side.continuesKey] as const);
  const migration: NonNullable<GroupDocumentV1["migration"]> = current.migration ?? { ...recordOf(record) };
  if (migration[field] !== undefined) return null;
  return JSON.stringify({ ...current, migration: { ...migration, [field]: telegramKeyOf(otherKey) } });
}

/**
 * **A split pair's cross-reference, from a group's opened document** — the key its later messages are under
 * (the old group) or the key it continues (the new group); `null` when not recorded, unreadable, or not a
 * key's digits: the README writes it into a table cell.
 */
export function migrationSplitOf(opened: string | null): TelegramRosterSplit | null {
  const migration = readGroupDocument(opened)?.migration;
  const isKey = (key: string | undefined): key is string => key !== undefined && KEY_DIGITS.test(key);
  if (isKey(migration?.continued_under_key)) return { continuedUnderKey: migration.continued_under_key };
  if (isKey(migration?.continues_key)) return { continuesKey: migration.continues_key };
  return null;
}

/** A file key as a folder ends in it: a chat id's digits, without its minus sign. */
const KEY_DIGITS = /^[1-9][0-9]{0,15}$/;

/**
 * One topic seen under both ids: the survivor's entry, renamed by the other's name when that is newer
 * ({@link renamedTopic}'s date rule — a name never seen then joins the former names as the folder its
 * days were written to), with the other's former names joining its own.
 */
function mergedTopic(known: GroupTopicV1, other: GroupTopicV1): GroupTopicV1 {
  const renamed = other.name === null ? known : renamedTopic(known, other.name, other.name_date ?? 0);
  const former = [...(renamed.former_names ?? [])];
  for (const name of other.former_names ?? []) if (name !== renamed.name && !former.includes(name)) former.push(name);
  return topicEntry(renamed.name, renamed.name_date, former);
}

/**
 * ⚠ **A migration link as the store's one link method takes it**  — the ids, how it was
 * learned, the date the bot's status is carried at (`null` for a `ChatMigrated`, which touches none), and
 * the Source's rule for the documents: the record, dated by the service message or — for a `ChatMigrated`,
 * which has no date — by `recordedAt`, our clock, so the group list can still say when.
 */
export function migrationLink(
  link: {
    readonly oldChatId: number;
    readonly newChatId: number;
    readonly linkedBy: MigrationRecord["linked_by"];
    readonly at: Date | null;
  },
  recordedAt: Date,
): MigrationLink {
  const record: MigrationRecord = { at: Math.floor((link.at ?? recordedAt).getTime() / 1000), linked_by: link.linkedBy };
  return {
    ...link,
    documents: {
      linked: (opened) => withMigrationRecord(opened, record),
      folded: (survivor, folded) => foldedGroupDocument(survivor, folded, record),
      split: (opened, side) => splitGroupDocument(opened, record, side),
    },
  };
}

/** **When a group became a supergroup**, from its opened document — `null` when it did not, or unreadable. */
export function migratedAtOf(opened: string | null): Date | null {
  const at = readGroupDocument(opened)?.migration?.at;
  return at === undefined ? null : new Date(at * 1000);
}

/** The document with its titles set and every other field where it was, so the bytes stay stable. */
function withTitles(current: GroupDocumentV1, title: string, titleDate: number, former: readonly string[]): string {
  const { former_titles: _replaced, ...rest } = current;
  return JSON.stringify({
    ...rest,
    title,
    title_date: titleDate,
    ...(former.length === 0 ? {} : { former_titles: former }),
  });
}

/**
 * ⚠ **A group's document after a message in one of its forum topics**  — the webhook applies it only when that message's row was written, so a message
 * delivered twice revises the document once. See {@link TopicNaming} for what each message teaches.
 *
 * Names are ordered by the date of the message they were learned from, never by arrival, exactly as a
 * group's titles are ({@link retitledGroupDocument}): a newer name becomes current and the one it
 * replaces a former one; an older one only joins the former names; the current name is never also a
 * former one. A topic recorded with no name that learns one keeps `null` among its former names — the
 * folder its earlier days were written to.
 *
 * Answers the document unchanged, byte for byte, when there is nothing to revise — the caller then
 * writes nothing, and the webhook takes its group's lock for share — and also for a document it
 * cannot read: one that would not open (`null`) has no title to keep, and one of a later version is
 * not this version's to overwrite.
 */
export function namedTopicDocument(opened: string | null, topicId: number, naming: TopicNaming): string | null {
  const current = readGroupDocument(opened);
  if (current === null) return opened;
  const topics = current.topics ?? {};
  const known = topics[String(topicId)];
  const revised = revisedTopic(known, naming);
  if (revised === known) return opened;
  return JSON.stringify({ ...current, topics: { ...topics, [String(topicId)]: revised } });
}

/** One topic's entry after a naming, or the same entry — the same object — when nothing changes. */
function revisedTopic(known: GroupTopicV1 | undefined, naming: TopicNaming): GroupTopicV1 | undefined {
  switch (naming.kind) {
    case "seen":
      return known ?? { name: null };
    case "root":
      // Fills a name never seen, and nothing else: a rename since the creation outranks it.
      if (known === undefined) return topicEntry(naming.name, naming.date, []);
      return known.name === null ? renamedTopic(known, naming.name, naming.date) : known;
    case "named":
      return known === undefined ? topicEntry(naming.name, naming.date, []) : renamedTopic(known, naming.name, naming.date);
  }
}

function renamedTopic(known: GroupTopicV1, name: string, date: number): GroupTopicV1 {
  const former = known.former_names ?? [];
  if (known.name_date !== undefined && date <= known.name_date) {
    if (name === known.name || former.includes(name)) return known;
    return topicEntry(known.name, known.name_date, [...former, name]);
  }
  const kept = known.name === name || former.includes(known.name) ? former : [...former, known.name];
  return topicEntry(
    name,
    date,
    kept.filter((candidate) => candidate !== name),
  );
}

function topicEntry(name: string | null, date: number | undefined, former: readonly (string | null)[]): GroupTopicV1 {
  return {
    name,
    ...(date === undefined ? {} : { name_date: date }),
    ...(former.length === 0 ? {} : { former_names: [...former] }),
  };
}

/**
 * **A group's forum topics from its opened document**, by id: each one's current name — `null` when
 * never seen — and the names it had before, in the order they were learned. Empty for a document that
 * would not open or read, and for a group with no topic.
 */
export function groupTopicsOf(opened: string | null): ReadonlyMap<
  number,
  { readonly name: string | null; readonly formerNames: readonly (string | null)[] }
> {
  const topics = readGroupDocument(opened)?.topics ?? {};
  return new Map(
    Object.entries(topics).map(([id, topic]) => [Number(id), { name: topic.name, formerNames: topic.former_names ?? [] }]),
  );
}

function readGroupDocument(opened: string | null): GroupDocumentV1 | null {
  if (opened === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(opened);
  } catch {
    return null;
  }
  const parsed = groupDocumentV1Schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** What opening a stored document can answer — the document, or why it cannot be rendered. */
export type OpenedMessageDocument =
  | { readonly ok: true; readonly document: MessageDocumentV1 }
  | { readonly ok: false; readonly reason: string };

/**
 * **Reads a stored message document**. one message at a time. the `[not rendered: …]` family]. The reasons are the spec's closed list.
 */
export function readMessageDocument(opened: string | null): OpenedMessageDocument {
  if (opened === null) return { ok: false, reason: "could not be opened" };
  let value: unknown;
  try {
    value = JSON.parse(opened);
  } catch {
    return { ok: false, reason: "malformed document" };
  }
  const version = (value as { v?: unknown } | null)?.v;
  if (version !== 1) {
    return typeof version === "number" && Number.isInteger(version)
      ? { ok: false, reason: `unknown document version ${version}` }
      : { ok: false, reason: "malformed document" };
  }
  if (typeof value === "object" && value !== null && "media" in value) {
    const media = value.media;
    if (typeof media === "object" && media !== null && "kind" in media && media.kind === "document" &&
        "descriptor" in media && !telegramDocumentDescriptorSchema.safeParse(media.descriptor).success) {
      const { descriptor: _invalid, ...kept } = media;
      value = { ...value, media: { ...kept, descriptor_issue: "malformed" } };
    }
  }
  const parsed = messageDocumentV1Schema.safeParse(value);
  return parsed.success ? { ok: true, document: parsed.data } : { ok: false, reason: "malformed document" };
}

/**
 * **A group's titles from its opened document**: the current one — `null` when the document would not
 * open or read — and every former one, in the order they were learned.
 */
export function groupTitlesOf(opened: string | null): {
  readonly title: string | null;
  readonly formerTitles: readonly string[];
} {
  const document = readGroupDocument(opened);
  return { title: document?.title ?? null, formerTitles: document?.former_titles ?? [] };
}
