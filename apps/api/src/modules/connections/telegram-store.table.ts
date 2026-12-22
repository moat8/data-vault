import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { bytea, idColumn, timestampColumns } from "../../platform/db/columns.js";
import { connections } from "./connections.table.js";

/**
 * **The Telegram store: what a bot received, kept sealed until disconnect**.
 *
 * In the Connections module beside the Credential, because everything here is sealed under a
 * per-Connection data key that the Credential's cipher seals, and **one repository opens it**
 * (`telegram-store.repository.ts`). Four tables: the bot, its groups, every chat id a group has had,
 * and the messages.
 *
 * ## Plaintext versus sealed
 *
 * Plaintext holds only what a query filters, joins, orders or builds a path from — ids, times, the
 * UTC day, kinds and change markers. What that still reveals (who is active when, how much) is
 * accepted: a day has to be found without opening it. **Every word a person wrote, every name and
 * every title is sealed.** A group's title is also in the Manifest's path; the seal stops the store
 * from being a second plaintext copy of it.
 *
 * ## Which days changed
 *
 * `changed_xid` is the id of the transaction that last changed what a row renders, stamped by the
 * column default on insert (and by every later write that changes a day, with the tickets that bring
 * them). A read takes the database's horizon and the changed rows **in one statement**
 * [`telegram-store.repository.ts`]. ⚠ **No rendered row is deleted except by disconnect**, which
 * purges its files anyway: a deleted row leaves nothing to stamp.
 *
 * The pairing code and paired account. and the
 * owner gate's admission. bot-status and held columns (27). and the migration wait and the
 * link kinds (38). The bot-id uniqueness and the webhook secret's hash are **not** here: they are on the
 * Source-agnostic push-endpoint row (`push-endpoints.table.ts`, contradiction C10).
 *
 * No `vault_id` anywhere: the Vault is the Connection's, reached through the one join, as
 * `credentials` does.
 */

/** A group's chat type: only ever `group` → `supergroup`. */
export type TelegramChatType = "group" | "supergroup";

/** A stored message is content, or a service line (a join, a rename, a pin …). */
export type TelegramMessageKind = "content" | "service";

/**
 * **A group's admission and its reason**  — the owner gate's verdict, declared once, here
 * with the columns. The pure decisions in `ingestion/sources/telegram/admission.ts` import these types:
 * Ingestion may read Connections' declarations, and Connections imports nothing from Ingestion.
 */
export type TelegramAdmission = "pending" | "collecting" | "refused" | "stopped";
export type TelegramAdmissionReason =
  | "awaiting_pairing"
  | "awaiting_check"
  | "check_failed"
  | "added_by_paired_account"
  | "paired_account_is_member"
  | "paired_account_joined"
  | "gate_off"
  | "paired_account_not_member"
  | "paired_account_left";

/** The bot's own status in a group, as Telegram's `ChatMember` names it. */
export type TelegramMemberStatus = "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";

/**
 * **What a verdict does with its group's held messages, in its own transaction**: `release`
 * them on a move into `collecting` (unheld and re-stamped), `delete` them on a refusal (29), or `keep`
 * them waiting.
 */
export type TelegramHeldMessages = "release" | "delete" | "keep";

/**
 * **How a chat id came to name its group**:
 * `first_seen` — the group was found or created by it — or the migration link that attached it: the old
 * chat's `migrate_to_chat_id`, the new chat's `migrate_from_chat_id`, or a per-group call answered with a
 * migration id (`api_error`, a `ChatMigrated`).
 */
export type TelegramLinkKind = "first_seen" | "migrate_to" | "migrate_from" | "api_error";

/** How a refused group's leave went: `left` (a `403` counts), or `failed` and owed again. */
export type TelegramLeaveOutcome = "left" | "failed";

/**
 * ⚠ **How long a held message waits for its group's verdict: 72 hours**  — from the row's
 * `created_at` to the moment cron runs the sweep. Declared once, here with the `held` column it governs,
 * because two modules must agree on it to the millisecond: the sweep deletes by it and stamps the time it
 * ran, and the group list dates what was deleted as that
 * stamp less this. Ingestion may read Connections'
 * declarations; Connections imports nothing from Ingestion.
 */
export const HELD_MESSAGES_EXPIRE_AFTER_MS = 72 * 60 * 60_000;

/**
 * Every Telegram row's change marker: the id of the transaction that wrote it, as a 64-bit number —
 * the column default, and what a write that changes what a day renders stamps again (an edit, 35).
 */
export const CURRENT_TRANSACTION = sql`(pg_current_xact_id()::text)::bigint`;

/** **The bot row — one per Telegram Connection**, holding the data key everything else is sealed under. */
export const telegramBots = pgTable(
  "telegram_bots",
  {
    id: idColumn(),
    /** One bot row per Connection; it dies with the Connection, and disconnect deletes it. */
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    /** The bot's Telegram id — at most 52 bits, so a JavaScript number holds it exactly. */
    botId: bigint("bot_id", { mode: "number" }).notNull(),
    /** Plaintext on purpose: it is in every Vault path and every `t.me` link, and a read refreshes it. */
    botUsername: text("bot_username").notNull(),
    /**
     * ⚠ **The per-Connection data key, sealed** — 32 random bytes, sealed by the Credential cipher
     * under its own purpose (`telegram-store-key`) and this Connection's id. Minted at connect and
     * again when a disconnected Connection is revived; a token replacement never touches it, so the
     * archive survives the swap.
     */
    dataKeyEncrypted: bytea("data_key_encrypted").notNull(),
    /**
     * **The owner gate's switch, on by default**. Not config: written only by the pairing
     * route, which is step-up gated both ways.
     */
    gateOn: boolean("gate_on").notNull().default(true),
    /**
     * ⚠⚠ **The live pairing code — its SHA-256 only, never the code**. Written by *Create link* (minting again overwrites, so at most one code is
     * live per Connection) and cleared by the one conditional write in the webhook that burns it. Hex,
     * as every hash here is. Both `null` or both set, by the check below; an expired pair is inert and
     * simply overwritten by the next mint, so no sweep exists for it.
     */
    pairingCodeSha256: text("pairing_code_sha256"),
    /** When the live code stops working: fifteen minutes after it was minted. */
    pairingCodeExpiresAt: timestamp("pairing_code_expires_at", { withTimezone: true }),
    /**
     * ⚠ **The paired account, sealed** under the data key, bound to (Connection,
     * `telegram-paired-account`): the Telegram user id, first and last name and username of whoever
     * burned the last code. Nothing queries it, so nothing of it is plaintext.
     */
    pairedAccountEncrypted: bytea("paired_account_encrypted"),
    /** When that account paired — the one plaintext fact about it; a re-check keys on it. */
    pairedAt: timestamp("paired_at", { withTimezone: true }),
    /**
     * ⚠ **The read's health facts**: what the
     * health pair that opens every read learned — `getMe`'s two flags and `getWebhookInfo`'s three
     * delivery facts — and when. All `null` until the first read; each read overwrites all of them,
     * with the username, in one short write (`recordBotHealth`). Plaintext: they are Telegram's
     * statements about the bot and its delivery, never anything a person wrote — Telegram's own
     * delivery-error sentence is clipped like any description a reason may quote.
     *
     * **Privacy mode on is `can_read_all_group_messages = false`**, and its notice is the Connection's
     * (`connections.notices`), raised by the same read; this column is the fact, that one the warning.
     */
    canReadAllGroupMessages: boolean("can_read_all_group_messages"),
    /** *Allow Groups*: whether the bot can be added to groups. The connect refuses it off; a read only records it. */
    canJoinGroups: boolean("can_join_groups"),
    /** How many updates Telegram is holding for this bot — a backlog our webhook has not acknowledged. */
    pendingUpdateCount: integer("pending_update_count"),
    /** When Telegram last failed to deliver to the webhook, and what it said, as `getWebhookInfo` reports them. */
    lastWebhookErrorAt: timestamp("last_webhook_error_at", { withTimezone: true }),
    lastWebhookErrorMessage: text("last_webhook_error_message"),
    /** When a read last recorded the facts above. */
    healthCheckedAt: timestamp("health_checked_at", { withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("telegram_bots_connection_id_key").on(table.connectionId),
    check(
      "telegram_bots_pairing_code_pair",
      sql`(${table.pairingCodeSha256} is null) = (${table.pairingCodeExpiresAt} is null)`,
    ),
    check(
      "telegram_bots_paired_account_pair",
      sql`(${table.pairedAccountEncrypted} is null) = (${table.pairedAt} is null)`,
    ),
  ],
);

export type TelegramBotRow = typeof telegramBots.$inferSelect;

/**
 * **A group chat the bot has heard from**.
 *
 * ⚠⚠ **`file_key` is the first chat id seen, and no method ever updates it.** It is the permanent
 * key every path of the group ends in, so a group that later becomes a supergroup keeps its folder.
 */
export const telegramGroups = pgTable(
  "telegram_groups",
  {
    id: idColumn(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    /** The first chat id seen, signed as Telegram sends it. Never updated. */
    fileKey: bigint("file_key", { mode: "number" }).notNull(),
    /** `group` or `supergroup` — only ever `group` → `supergroup`. */
    chatType: text("chat_type").$type<TelegramChatType>().notNull(),
    /** Whether the group has forum topics turned on, as last seen. */
    isForum: boolean("is_forum").notNull().default(false),
    /**
     * ⚠ **The sealed group document** — its current and former titles, who last added the bot and
     * which signal decided its admission and, with later tickets, topic names and the
     * migration record. Opened only by the store repository.
     */
    documentEncrypted: bytea("document_encrypted").notNull(),
    /**
     * ⚠⚠ **The owner gate's verdict on this group, and its reason**. Plaintext
     * because the webhook's store decision and the read's gate pass filter on it. Set when the group is
     * first created (`collecting / gate_off` with the switch off, else `pending / awaiting_pairing` with
     * no paired account, else `pending / awaiting_check`) and moved only by a verdict. A `pending`
     * group's messages are held. **A verdict write does not stamp `changed_xid`**: no file shows it.
     */
    admission: text("admission").$type<TelegramAdmission>().notNull(),
    admissionReason: text("admission_reason").$type<TelegramAdmissionReason>().notNull(),
    /**
     * **The time of the evidence behind the admission** — Telegram's `date` for an update, our clock for
     * a check's answer; *since* on screen. `null` for the initial admission, which no evidence decided:
     * a free signal applies only when newer than this.
     */
    admissionAt: timestamp("admission_at", { withTimezone: true }),
    /** The latest membership evidence about the paired account, free or paid (a re-check keys on it, 30). */
    gateCheckedAt: timestamp("gate_checked_at", { withTimezone: true }),
    /** The latest `getChatMember` attempt, answered or failed — claimed by the webhook (29) and the read (30). */
    gateAttemptAt: timestamp("gate_attempt_at", { withTimezone: true }),
    /** A refused group's `leaveChat` outcome, and when it was last attempted (29, 30). */
    leaveOutcome: text("leave_outcome").$type<TelegramLeaveOutcome>(),
    leaveAttemptAt: timestamp("leave_attempt_at", { withTimezone: true }),
    /** When the held-messages sweep last deleted this group's expired held rows (31). */
    heldDiscardedAt: timestamp("held_discarded_at", { withTimezone: true }),
    /**
     * **The bot's own status in the group and its date**, from `my_chat_member` only when newer than
     * what is recorded — so a leave delivered before its join is never undone by it. `null` until one
     * arrives. A group whose bot is `left`/`kicked` and that is not `refused` shows as *removed* (28).
     */
    botStatus: text("bot_status").$type<TelegramMemberStatus>(),
    botStatusAt: timestamp("bot_status_at", { withTimezone: true }),
    /**
     * ⚠⚠ **The migration wait's deadline**. Telegram
     * announces the bot in a converted group's new supergroup **before** the link, so a group created
     * keyed by a supergroup id waits ten minutes on our clock for a link to fold it into the group it
     * continues. While it is set — whether or not the deadline has passed — the group's messages are held
     * even if it is collecting, its releases are postponed, and no gate call is made for it. It is cleared
     * in exactly three places, under the group's lock: a link that attaches to the group (a fold deletes
     * it instead), the read's gate pass once the deadline passed, and the held-messages sweep before it
     * deletes anything. `null` for every other group.
     */
    linkWaitUntil: timestamp("link_wait_until", { withTimezone: true }),
    /** The transaction that last changed the document — what a README re-render keys on. */
    changedXid: bigint("changed_xid", { mode: "bigint" }).notNull().default(CURRENT_TRANSACTION),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("telegram_groups_connection_id_file_key_key").on(table.connectionId, table.fileKey),
    // The target of the composite foreign keys below: a chat id or a message can never hang off
    // another Connection's group.
    uniqueIndex("telegram_groups_connection_id_id_key").on(table.connectionId, table.id),
  ],
);

export type TelegramGroupRow = typeof telegramGroups.$inferSelect;

/**
 * **Every chat id a group has had → its group**  — one indexed lookup per delivery, and the
 * row that decides which group an update belongs to when two deliveries race to create it.
 */
export const telegramChatIds = pgTable(
  "telegram_chat_ids",
  {
    id: idColumn(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    groupId: uuid("group_id").notNull(),
    /**
     * **How the chat id came to name its group** — `first_seen`, or the migration link that attached it. The README marks a linked group's supergroup id *became a supergroup* from it. A fold
     * re-points the folded group's ids with the link's own kind.
     */
    linkedBy: text("linked_by").$type<TelegramLinkKind>().notNull(),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("telegram_chat_ids_connection_id_chat_id_key").on(table.connectionId, table.chatId),
    index("telegram_chat_ids_connection_id_group_id_idx").on(table.connectionId, table.groupId),
    foreignKey({
      name: "telegram_chat_ids_group_fk",
      columns: [table.connectionId, table.groupId],
      foreignColumns: [telegramGroups.connectionId, telegramGroups.id],
    }).onDelete("cascade"),
  ],
);

/**
 * **One message a group received**  — its identity and placement in plaintext, everything
 * a person wrote in the sealed document.
 *
 * The document is a **whitelisted projection** of Telegram's message, versioned `v: 1`, built in
 * `ingestion/sources/telegram/` — never the raw update, which carries file ids, phone numbers and
 * whatever Telegram adds next.
 */
export const telegramMessages = pgTable(
  "telegram_messages",
  {
    id: idColumn(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    groupId: uuid("group_id").notNull(),
    /** The chat id the message **arrived under** — not necessarily the group's key. */
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    messageId: integer("message_id").notNull(),
    /** The forum topic, kept only for a topic message. */
    topicId: integer("topic_id"),
    /** Whether the chat was a forum when this message was sent. */
    inForum: boolean("in_forum").notNull().default(false),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    /** `sent_at`'s UTC date, written by the application: the day file the message belongs to. */
    day: date("day", { mode: "string" }).notNull(),
    /** The latest edit's time, when the stored text is an edit's. */
    editedAt: timestamp("edited_at", { withTimezone: true }),
    /** `content` or `service`. */
    kind: text("kind").$type<TelegramMessageKind>().notNull(),
    /**
     * ⚠⚠ **Held: stored while its group had no verdict, and never rendered**.
     * Every read path filters it out — the change set, a day, the roster. **Released** (unheld and
     * re-stamped, so it renders at the next read) in the same transaction as any move into `collecting`;
     * deleted with a refusal (29) or after 72 hours (31). A held row was never rendered, so deleting
     * one keeps *no rendered row is deleted except by disconnect*.
     */
    held: boolean("held").notNull().default(false),
    /** The transaction that last changed what this row renders. */
    changedXid: bigint("changed_xid", { mode: "bigint" }).notNull().default(CURRENT_TRANSACTION),
    /** Non-secret family lookup identity; absent in legacy messages, never backfilled. */
    familyKey: text("family_key"),
    /** ⚠ **The sealed message document.** Opened only by the store repository. */
    documentEncrypted: bytea("document_encrypted").notNull(),
    ...timestampColumns(),
  },
  (table) => [
    // A message is one row, whoever delivers it and however often.
    uniqueIndex("telegram_messages_connection_id_chat_id_message_id_key").on(
      table.connectionId,
      table.chatId,
      table.messageId,
    ),
    index("telegram_messages_connection_id_family_key_idx")
      .on(table.connectionId, table.familyKey, table.chatId, table.messageId)
      .where(sql`not held and family_key is not null`),
    index("telegram_messages_connection_id_changed_xid_idx").on(table.connectionId, table.changedXid),
    index("telegram_messages_group_id_day_idx").on(table.groupId, table.day),
    // Only held rows, by group and age: what the release and the 72-hour sweep (31) scan.
    index("telegram_messages_held_group_id_created_at_idx").on(table.groupId, table.createdAt).where(sql`held`),
    // ⚠ **The README's topic list, read on every read**: each group's conversations
    // among the unheld forum rows. Only those rows are in it — never a plain group's, never a held one —
    // and it holds all three columns the list selects, so the list is read from the index alone. The
    // expression and the predicate are the repository's `conversationTopic` rule and its topic
    // statement's conditions, word for word: the planner uses a partial index only when the query
    // states its predicate. A change to that rule changes this index too.
    index("telegram_messages_unheld_topics_idx")
      .on(table.connectionId, table.groupId, sql`coalesce(${table.topicId}, case when ${table.inForum} then 1 end)`)
      .where(sql`not ${table.held} and coalesce(${table.topicId}, case when ${table.inForum} then 1 end) is not null`),
    foreignKey({
      name: "telegram_messages_group_fk",
      columns: [table.connectionId, table.groupId],
      foreignColumns: [telegramGroups.connectionId, telegramGroups.id],
    }).onDelete("cascade"),
    check("telegram_messages_message_id_positive", sql`${table.messageId} > 0`),
  ],
);

export type TelegramMessageRow = typeof telegramMessages.$inferSelect;
