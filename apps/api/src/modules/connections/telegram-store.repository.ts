import { createHash, randomBytes } from "node:crypto";
import { type AnyColumn, type SQL, and, asc, desc, eq, exists, gt, inArray, isNull, lte, min, not, or, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import type { ConnectionState } from "./connection-state.js";
import { connections } from "./connections.table.js";
import type { CredentialCipher } from "./credential-cipher.js";
import {
  GENERAL_TOPIC_ID,
  type ReceivedBotHealth,
  type ReceivedBotProfile,
  type ReceivedChangeSet,
  type ReceivedChangesPage,
  type ReceivedDay,
  type ReceivedDayChange,
  type ReceivedDayRef,
  type GateAnswer,
  type GateBotFacts,
  type GroupGateWrite,
  type ReceivedGateGroup,
  type ReceivedGatePass,
  type ReceivedGateSnapshot,
  type VerdictWrite,
  type MigrationLink,
  type ReceivedMessage,
  type ReceivedFamilyWitness,
  type ReceivedOccurrence,
  type ReceivedRoster,
  type ReceivedStore,
  StoreDecryptionError,
} from "./received-store.js";
import { type LinkPlan, planLink } from "./telegram-migration-link.js";
import { type StoreRowContext, openStoreRow, sealStoreRow } from "./telegram-store-cipher.js";
import {
  CURRENT_TRANSACTION,
  type TelegramAdmission,
  type TelegramAdmissionReason,
  type TelegramChatType,
  type TelegramHeldMessages,
  type TelegramLeaveOutcome,
  type TelegramLinkKind,
  type TelegramMemberStatus,
  type TelegramMessageKind,
  telegramBots,
  telegramChatIds,
  telegramGroups,
  telegramMessages,
} from "./telegram-store.table.js";

/**
 * ⚠⚠ **The Telegram store's one repository, and its one opener**.
 *
 * Vault-scoped through the Connection join, as `credentials.repository.ts` is, with no Vault id
 * copied onto any row. It is **the only file that opens a sealed row or names the data key's cipher
 * purpose** — `test/telegram-store-opener.test.ts` is the red build that keeps it so — and it hands
 * out opened documents, never the key. Every failure to open is one detail-free
 * `StoreDecryptionError`.
 *
 * It moves documents as **opaque strings**: parsing and the projection into the stored document live
 * in `ingestion/sources/telegram/`, so Connections imports nothing from Ingestion.
 *
 * Its doors, one per caller:
 *
 * - {@link TelegramStoreRepository.insertBot} — the connect transaction mints and seals the data key.
 * - {@link TelegramStoreRepository.openForReceiving} — the webhook's store transaction: the Connection
 *   locked **for share**, the key unwrapped once, then a writer bound to that Connection — which also
 *   burns a pairing code and claims a stranger's group's first check.
 * - {@link TelegramStoreRepository.openForGate} — the owner gate's short transactions after the store
 *   committed: a first check's verdict, the leave's outcome, a `ChatMigrated` link — and the
 *   Owner's *Leave* on the group list: the group's chat id, then the bot's `left`.
 * - {@link TelegramStoreRepository.pairing} and {@link TelegramStoreRepository.storePairingCode} — the
 *   pairing routes: the panel's read, and *Create link*'s hash-only write.
 * - {@link TelegramStoreRepository.admissions} — the group list's read: every group with its row id, its
 *   title opened and its gate columns.
 * - {@link TelegramStoreRepository.setGate} — the pairing `PUT`'s one write: the switch.
 * - {@link TelegramStoreRepository.openForReading} — the read's received-content adapter, bound to one
 *   Connection and its Vault, unwrapping the key once and lazily. Its writes are the bot's health facts, in a short transaction of its own that takes the Connection for share, and the gate
 *   pass's answers, each in its own short transaction through `openForGate`'s writer.
 * - {@link TelegramStoreRepository.purge} — the disconnect's transaction deletes every row, key included.
 *
 * **The lock order is the house's**: Connection → bot → groups by id →
 * chat ids → messages. The webhook's first statement is the Connection **for share**, which conflicts
 * with disconnect's, reconciliation's and the Credential attach's for-update and lets Telegram's
 * parallel deliveries proceed together. **Nothing here writes the Connection row**: two for-share
 * holders that both upgraded would deadlock.
 */

/** The data key's cipher purpose. Named here and in `credential-cipher.ts`'s union, nowhere else. */
const DATA_KEY_PURPOSE = "telegram-store-key";

/** A message's identity: one row, whoever delivers it and however often. */
const MESSAGE_IDENTITY = [telegramMessages.connectionId, telegramMessages.chatId, telegramMessages.messageId];

/**
 * The states a webhook may store under  — and so the only ones the held-messages sweep
 * touches (§4.9, `unscoped/held-messages-sweep.repository.ts`). Pending `connecting` registrations
 * are deliberately excluded: they have not been admitted to receive.
 */
export const RECEIVING_STATES = ["active", "needs_reconnect"] satisfies ConnectionState[];

export interface InsertTelegramBotInput {
  readonly connectionId: string;
  readonly botId: number;
  readonly botUsername: string;
}

/** A chat an update arrived in, as the webhook parsed it. */
export interface ReceivedChat {
  readonly chatId: number;
  readonly chatType: TelegramChatType;
  readonly isForum: boolean;
  /** The group document a group created by this update starts with. Sealed here; never read back here. */
  readonly groupDocument: string;
  /** The admission a group created by this update starts with — the owner gate's to decide. */
  readonly initial: { readonly admission: TelegramAdmission; readonly reason: TelegramAdmissionReason };
  /**
   * ⚠ **The migration wait a group created by this update starts with** — ten minutes ahead for one keyed
   * by a supergroup id, `null` otherwise. The Source's knowledge (`admission.ts`), handed in.
   */
  readonly linkWaitUntil: Date | null;
}

/**
 * What the webhook knows of the bot when its store transaction opens: the switch, whether an account is
 * paired, the bot's id (the budget key of the owner gate's calls) and whether the Connection is `active`
 * — a `needs_reconnect` one stores and checks nothing.
 */
export interface ReceivingGate {
  readonly gateOn: boolean;
  readonly pairedAt: Date | null;
  readonly botId: number;
  readonly connectionActive: boolean;
}

/**
 * **A group's gate columns as a claim left them** — what the verdict's transaction compares against, so
 * a signal that landed in between wins. `gateAttemptAt` is the claim's own time: a
 * re-add clears it and a later claim moves it, so an equal one means no one decided or claimed since.
 */
export interface CheckSnapshot extends ReceivedGateSnapshot {
  readonly gateAttemptAt: Date;
}

/** **What a claim is judged by** — the webhook's clock and the gate's minute. */
export interface CheckClaim {
  readonly at: Date;
  /** No claim while the last attempt is younger than this. */
  readonly spacingMs: number;
}

/** **A claimed first check**: the group, the chat id to ask about, and the columns the claim left. */
export interface ClaimedCheck {
  readonly groupId: string;
  /**
   * **The group's current chat id** — every gate call and leave uses it: its supergroup alias
   * if it has one, else its only alias. That is the smallest of its chat ids, because a supergroup's id
   * is the more negative.
   */
  readonly currentChatId: number;
  readonly snapshot: CheckSnapshot;
}

/**
 * **How the gate's door locks the bot row**: for share — so the switch and the pairing
 * a verdict is judged against cannot change before it commits — or for update, the link serialiser a
 * `ChatMigrated` link needs. Chosen at the door, so no transaction ever upgrades it.
 */
export type GateBotLock = "share" | "update";

/**
 * ⚠⚠ **The owner gate's own writes, after the store committed**  — each in its own short transaction the caller opens, in the house lock order, handed out
 * by {@link TelegramStoreRepository.openForGate} with the Connection already held for share. None writes
 * the Connection row.
 */
export interface TelegramGateWriter {
  /**
   * **Writes a first check's verdict, compare-and-set** on what the claim left: only while the switch is
   * still on, the account that was asked about is still the paired one (`pairedAt`), and the group's gate
   * columns are exactly the claim's {@link CheckSnapshot}. Otherwise a signal (or a pairing, or the switch)
   * landed in between and wins: nothing is written — the claim already wrote the attempt time. Answers
   * whether it wrote the verdict.
   */
  settleFirstCheck(check: ClaimedCheck, pairedAt: Date, verdict: VerdictWrite): Promise<boolean>;
  /**
   * **Writes one answer of the read's gate pass, compare-and-set** — the adapter's
   * `ReceivedStore.settleGate`, which says what it compares and what it writes when it loses.
   */
  settleGate(
    groupId: string,
    loaded: ReceivedGateSnapshot,
    bot: GateBotFacts,
    verdict: GateAnswer,
  ): Promise<boolean>;
  /**
   * **The fallback when the check itself broke** — ours, not Telegram's: the verdict's transaction, the
   * Credential that would not open. The group becomes
   * `pending / check_failed`, compare-and-set on the claim like a verdict, with no evidence sealed: it
   * needs no data key, which may be what broke. Answers whether it wrote.
   */
  markCheckFailed(check: ClaimedCheck): Promise<boolean>;
  /**
   * **Records how a refused group's leave went** — `left` (and the bot's status `left`, when that is newer
   * than the recorded one) or `failed` — with the attempt's time, unless the group was re-added since the
   * refusal (`refusedAt`, its evidence time): a re-add is a new fact, and the leave is not its. A free
   * signal since — the Owner joining between the refusal's commit and the leave — does not stop the
   * record: the bot has left all the same, and the group then shows as *removed*.
   */
  recordLeave(groupId: string, refusedAt: Date, outcome: TelegramLeaveOutcome, at: Date): Promise<boolean>;
  /**
   * **Records the link a `ChatMigrated` answer names**  through the
   * link's one method ({@link linkMigrationIn}): the new id attached to the group the call was about, or
   * the new group folded into it when it never rendered. The bot row is the link serialiser: only a writer
   * the door opened with `botLock: "update"` may link. Answers whether the new id now names **the same
   * group** — `false` for a split or a second supergroup, and then the call is not repeated.
   */
  linkMigration(groupId: string, link: MigrationLink): Promise<{ readonly sameGroup: boolean }>;
  /**
   * **What the Owner's *Leave* calls Telegram with**: the bot's id — the budget key — and
   * the group's current chat id, or `undefined` for a group this Connection does not have.
   */
  leaveTarget(groupId: string): Promise<{ readonly botId: number; readonly chatId: number } | undefined>;
  /**
   * **Records the Owner's *Leave*, once Telegram confirmed it**: the bot's status `left` at
   * `at`, when that is newer than the recorded one — `recordLeave`'s rule — and nothing else. The admission,
   * the leave's outcome and the stored messages stay as they are. Answers whether the group is there.
   */
  recordBotLeft(groupId: string, at: Date): Promise<boolean>;
  /**
   * **Ends every migration wait of the Connection whose deadline is at or before `at`** — the read's gate
   * pass's first step: each group locked for update in id order, its deadline
   * cleared and, when it is collecting, its held messages released. Answers how many ended.
   */
  endMigrationWaits(at: Date): Promise<number>;
}

/** A group's gate columns, read under its lock. */
export interface StoredGroupGate {
  readonly admission: TelegramAdmission;
  readonly reason: TelegramAdmissionReason;
  readonly admissionAt: Date | null;
  readonly gateCheckedAt: Date | null;
  readonly botStatus: TelegramMemberStatus | null;
  readonly botStatusAt: Date | null;
}

/** A group found or created, locked in the mode chosen for it, with its gate columns as the lock saw them. */
export interface LockedGroup {
  readonly id: string;
  readonly lock: GroupLock;
  readonly gate: StoredGroupGate;
  /** `group`, or `supergroup` once it became one — or was first seen as one. */
  readonly chatType: TelegramChatType;
  /** ⚠ The group's migration wait, as the lock saw it: `null` once it does not wait. */
  readonly linkWaitUntil: Date | null;
  /** Whether a migration link attached one of its chat ids — it became a supergroup here. */
  readonly linked: boolean;
}

/** Declared beside the read's adapter, which hands them in too; re-exported for the webhook's side. */
export type { GroupGateWrite, VerdictWrite } from "./received-store.js";

export interface ReceivedMessageInput {
  readonly groupId: string;
  readonly chatId: number;
  readonly messageId: number;
  readonly topicId: number | null;
  readonly inForum: boolean;
  readonly sentAt: Date;
  /** `sentAt`'s UTC date, `yyyy-mm-dd`. */
  readonly day: string;
  readonly kind: TelegramMessageKind;
  /** The whitelisted, versioned message document. Sealed here. */
  readonly document: string;
  /** Non-secret family identity, set or cleared atomically with the sealed document. */
  readonly familyKey?: string | null;
  /** Stored while its group has no verdict: sealed, never rendered until released. */
  readonly held: boolean;
}

/**
 * **The webhook's writer, bound to one Connection whose row it holds for share** — handed out by
 * {@link TelegramStoreRepository.openForReceiving} inside the caller's transaction, and useless
 * outside it. It holds the opened data key and never gives it back.
 */
export interface TelegramStoreWriter {
  /** The owner gate's switch and the pairing time, as the bot row stood when the transaction opened it. */
  gate(): ReceivingGate;
  /**
   * **Finds or creates the chat's group, and locks it** — by insert-on-conflict, never
   * select-then-insert, because a new group's first messages arrive on up to forty connections at
   * once. The chat-id alias decides which group the chat belongs to;
   * a group row this call inserted that the alias does not name is deleted before it returns. A group
   * this call creates starts with `chat.initial` as its admission.
   *
   * The lock is taken **once, in the strongest mode the update needs, never upgraded**.
   * `lockFor` is asked with the group's admission as it stands just before the lock — a new group's
   * initial one — and answers the mode; when the mode also depends on what the group's
   * document already holds — a forum message may name a topic the document has not seen —
   * it answers a function instead, handed the document opened and read without a lock (`null` when it
   * would not open). What either read may be stale by the time the lock is held, so the gate columns
   * are read again under it, and a caller that asks for `update` decides again under it
   * ({@link reviseGroup} does).
   */
  groupFor(
    chat: ReceivedChat,
    lockFor: (admission: TelegramAdmission) => GroupLock | ((opened: string | null) => GroupLock),
  ): Promise<LockedGroup>;
  /**
   * ⚠⚠ **Records a migration link from one of the pair's service messages**  — called **before** the service row is inserted, because which group that row belongs to
   * depends on it: the bot row locked for update (the link serialiser), then the link's one method
   * ({@link linkMigrationIn}). `create` is the group made keyed by the old id when neither id is known.
   * Answers what the link did.
   */
  linkMigration(link: MigrationLink, create: ReceivedChat): Promise<LinkPlan>;
  /**
   * ⚠⚠ **Writes a verdict on a group this transaction locked for update**  — and, with
   * `releaseHeld`, **releases its held messages in the same transaction**: unheld and re-stamped, so
   * they render at the next read. The group row itself is not stamped: no file shows an
   * admission. A release and a delivery serialise on the group row, so no message that read `pending`
   * can commit held after its group's release. Under a share lock it throws rather than upgrade.
   */
  recordGate(groupId: string, write: GroupGateWrite, options: { readonly releaseHeld: boolean }): Promise<void>;
  /**
   * ⚠⚠ **Claims a group's first check** — one conditional write of the attempt time, on a group this
   * transaction locked for update, that succeeds only while the group still waits for a check and the last
   * attempt is empty or at least a minute old. So of forty parallel deliveries to
   * one group, one claims it — and never a group in its **migration wait**, its deadline passed or not. The minute is Telegram's knowledge, which Ingestion owns (`admission.ts`). Answers the claim,
   * or `null` when it was not due.
   */
  claimCheck(groupId: string, claim: CheckClaim): Promise<ClaimedCheck | null>;
  /** A group's sealed document, opened — `null` when it would not open. */
  openGroup(groupId: string): Promise<string | null>;
  /** Inserts a message, or nothing when it is already stored. Answers whether this call inserted it. */
  storeMessage(message: ReceivedMessageInput): Promise<boolean>;
  /**
   * ⚠ **The edit rule**: only the latest text is kept.
   *
   * - An edit whose document equals the stored one writes nothing — no text, no edit time, no stamp —
   *   so it shows no `edited:` line and re-renders no day.
   * - Otherwise it is inserted, or it replaces the stored document, edit time and change marker — only
   *   when the stored edit time is empty or older. So an edit that arrives before its message is kept
   *   (and the late message is then ignored), and an older edit arriving late changes nothing. Two
   *   edits in the same second: the first to land wins.
   * - ⚠ **An edit never changes whether its row is held**: it lands only on a row held as
   *   the edit would be. So a rendered message is never hidden — nor its text changed — by an edit that
   *   arrives while its group waits for a verdict; that edit is not kept.
   *
   * Answers whether this call wrote the row.
   */
  storeEdit(message: ReceivedMessageInput & { readonly editedAt: Date }): Promise<boolean>;
  /**
   * ⚠ **Revises a group's sealed document** — a title change's or a topic's name's side effect, which the caller runs only when the message's own row was written, or the owner gate's
   * evidence. It writes only on a group this writer locked **for update** through
   * {@link groupFor}: under a share lock a revision that would change anything throws rather than
   * upgrade the lock.
   *
   * The document stays opaque here: `revise` is handed it opened — `null` when it would not open — and
   * answers the document to seal. The same value back, or `null`, is *nothing to revise*, and writes
   * nothing; anything else is sealed and — unless `stamp` is `false` — stamps the group row, so the
   * README renders it at the next read. The gate's evidence passes
   * `stamp: false`: verdict writes do not stamp. It stamps no message: a rename marks no
   * day.
   *
   * Answers whether this call wrote the row.
   */
  reviseGroup(
    groupId: string,
    revise: (opened: string | null) => string | null,
    options?: { readonly stamp: boolean },
  ): Promise<boolean>;
  /** The bot's username, as stored — what a `/start@<username>` is matched against. */
  botUsername(): Promise<string>;
  /**
   * ⚠⚠ **The burn: one conditional write that spends the code and records the paired account**. It clears the code and seals the account (only
   * its time is plaintext) **only where the hash matches and the code has not expired** at `at`.
   *
   * Answers whether it matched. `false` is the one refusal for an unknown, an expired, a used and a
   * superseded code alike. **Two correct senders cannot both win**: the second waits on the first's
   * row lock, re-evaluates the condition after it commits, and matches nothing. A re-pairing replaces
   * the account and its time, even for the same person.
   *
   * ⚠ **In the same transaction, every group still `pending` for `awaiting_pairing` moves to
   * `awaiting_check`**, so the list stops saying *waiting for pairing* at once. Its
   * evidence time is left as it is: pairing is not evidence about the group.
   */
  burnPairingCode(input: { readonly codeSha256: string; readonly pairedAccount: string; readonly at: Date }): Promise<boolean>;
  /**
   * The paired account's document, opened — `null` when there is none, or it would not open. Read in a
   * statement of its own, after any burn, so a delivery that waited behind another's burn sees it.
   */
  pairedAccount(): Promise<string | null>;
}

/** What the pairing panel reads. Never the code. */
export interface StoredPairing {
  readonly botUsername: string;
  readonly gateOn: boolean;
  /** The paired account's document, opened — `null` when unpaired, or when it would not open. */
  readonly pairedAccount: string | null;
  readonly pairedAt: Date | null;
}

/**
 * **One group as the group list reads it**: its row id, its document opened
 * (`null` when it would not open), its gate columns, and the newest stored message's time. No chat id:
 * the row id is the one id the list names a group by.
 */
export interface StoredAdmission {
  readonly id: string;
  readonly groupDocument: string | null;
  readonly admission: TelegramAdmission;
  readonly reason: TelegramAdmissionReason;
  readonly admissionAt: Date | null;
  readonly createdAt: Date;
  readonly botStatus: TelegramMemberStatus | null;
  readonly botStatusAt: Date | null;
  readonly leaveOutcome: TelegramLeaveOutcome | null;
  readonly heldDiscardedAt: Date | null;
  /** The newest stored message's `sent_at`, held or not; `null` for a group with none. */
  readonly lastMessageAt: Date | null;
}

/** How a delivery locks its group: for share, or for update when it may change the group's row. */
export type GroupLock = "share" | "update";

export class TelegramStoreRepository {
  readonly #db: DbExecutor;
  readonly #cipher: CredentialCipher;

  constructor(db: DbExecutor, cipher: CredentialCipher) {
    this.#db = db;
    this.#cipher = cipher;
  }

  /** Caller holds the Connection for update through verification and settlement. No key is opened. */
  async daySnapshotRevision(scope: VaultScope, connectionId: string, ref: ReceivedDayRef): Promise<string | null> {
    return dayRevision(await dayRows(this.#db, scope, connectionId, ref));
  }

  /** Caller holds the Connection for update, as for daySnapshotRevision. Absence is never a match. */
  async occurrenceMatches(scope: VaultScope, connectionId: string, occurrence: ReceivedOccurrence): Promise<boolean> {
    const rows = await this.#db.select({ id: telegramMessages.id }).from(telegramMessages)
      .innerJoin(connections, eq(connections.id, telegramMessages.connectionId))
      .where(and(eq(telegramMessages.connectionId, connectionId), ownedByVault(connections, scope),
        eq(telegramMessages.chatId, occurrence.chatId), eq(telegramMessages.messageId, occurrence.messageId),
        eq(telegramMessages.held, false), occurrence.familyKey === null ? isNull(telegramMessages.familyKey) : eq(telegramMessages.familyKey, occurrence.familyKey)))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * **Writes a Connection's bot row with a freshly minted, sealed data key and the owner gate off**,
   * or answers `false` when the Connection is not in this scope. The data key is 32 random bytes,
   * sealed by the Credential cipher under its own purpose and this Connection's id, so it can never
   * be presented as a token nor moved to another Connection's row.
   *
   * A second row for one Connection is the unique index's `23505`, which no caller catches: the
   * connect transaction writes it once, into a Connection it created a statement earlier.
   */
  async insertBot(scope: VaultScope, input: InsertTelegramBotInput): Promise<boolean> {
    if (!(await this.#owns(scope, input.connectionId))) return false;

    const dataKeyEncrypted = await this.#cipher.encrypt(randomBytes(32).toString("base64url"), {
      connectionId: input.connectionId,
      purpose: DATA_KEY_PURPOSE,
    });
    await this.#db.insert(telegramBots).values({
      id: newUuidV7(),
      connectionId: input.connectionId,
      botId: input.botId,
      botUsername: input.botUsername,
      dataKeyEncrypted,
      gateOn: false,
    });
    return true;
  }

  /**
   * ⚠⚠ **The webhook's first two statements**: lock
   * the Connection **for share** where it is `active` or `needs_reconnect`, then unwrap its data key.
   *
   * `undefined` is *no such receiving Connection* — never in this scope, disconnected, or disconnected
   * while this delivery waited on the lock — and the caller answers it `404`. That lock is what stops
   * a write committing after a disconnect's purge. A data key that will not open throws
   * `StoreDecryptionError`, so the delivery fails loudly and Telegram retries.
   */
  async openForReceiving(scope: VaultScope, connectionId: string): Promise<TelegramStoreWriter | undefined> {
    const connection = await this.#lockReceiving(scope, connectionId);
    if (connection === undefined) return undefined;

    // The bot row once: its data key, and the gate facts a new group's initial admission needs.
    const bot = await this.#botGate(connectionId);
    const key = await this.#openKey(bot.sealed, connectionId);
    return new BoundWriter(this.#db, connectionId, key, {
      gateOn: bot.gateOn,
      pairedAt: bot.pairedAt,
      botId: bot.botId,
      connectionActive: connection.state === "active",
    });
  }

  /**
   * ⚠⚠ **The owner gate's door, for its transactions after the store committed**: inside the caller's transaction, the Connection locked **for share** where it may still
   * receive — so a gate write waits behind a disconnect and then writes nothing — then the bot row, in
   * the house lock order, in the mode {@link GateBotLock} says. The data key is opened only when a write
   * seals evidence. `undefined` is *no such receiving Connection*.
   */
  async openForGate(scope: VaultScope, connectionId: string, botLock: GateBotLock): Promise<TelegramGateWriter | undefined> {
    if ((await this.#lockReceiving(scope, connectionId)) === undefined) return undefined;
    const bot = await this.#botGate(connectionId, botLock);
    let key: Promise<Uint8Array> | undefined;
    return new BoundGateWriter(this.#db, connectionId, () => (key ??= this.#openKey(bot.sealed, connectionId)), {
      gateOn: bot.gateOn,
      pairedAt: bot.pairedAt,
      botId: bot.botId,
      lock: botLock,
    });
  }

  /** The Connection, locked for share where it is `active` or `needs_reconnect`. */
  async #lockReceiving(scope: VaultScope, connectionId: string): Promise<{ readonly state: ConnectionState } | undefined> {
    const locked = await this.#db
      .select({ state: connections.state })
      .from(connections)
      .where(
        and(
          ownedByVault(connections, scope),
          eq(connections.id, connectionId),
          inArray(connections.state, RECEIVING_STATES),
        ),
      )
      .limit(1)
      .for("share");
    return locked[0];
  }

  /** The bot row's sealed key and gate facts — read under the Connection's lock, with none of their own. */
  async #botGate(
    connectionId: string,
    lock?: GateBotLock,
  ): Promise<{
    readonly sealed: Uint8Array;
    readonly gateOn: boolean;
    readonly pairedAt: Date | null;
    readonly botId: number;
  }> {
    const read = this.#db
      .select({
        sealed: telegramBots.dataKeyEncrypted,
        gateOn: telegramBots.gateOn,
        pairedAt: telegramBots.pairedAt,
        botId: telegramBots.botId,
      })
      .from(telegramBots)
      .where(eq(telegramBots.connectionId, connectionId))
      .limit(1);
    const rows = await (lock === undefined ? read : read.for(lock));
    const bot = rows[0];
    if (bot === undefined) throw new StoreDecryptionError(connectionId);
    return bot;
  }

  /**
   * **The read's received-content adapter, bound to one Connection and its Vault**. Every
   * statement joins the Connection under the scope, so an adapter opened for one Connection reads none
   * of another's rows. The data key is unwrapped once, on the first member that needs it.
   */
  openForReading(scope: VaultScope, connectionId: string): ReceivedStore {
    return new BoundReader(this.#db, scope, connectionId, {
      unwrap: () => this.#dataKey(scope, connectionId),
      // The gate pass's writes go through the owner gate's own door, each in its own short
      // transaction, exactly as the webhook's check writes its verdict.
      gate: (tx, botLock) => new TelegramStoreRepository(tx, this.#cipher).openForGate(scope, connectionId, botLock),
    });
  }

  /**
   * **The pairing panel's read**: the bot's username, the switch, and
   * the paired account's document opened (or `null` — none, or one that would not open) with its time.
   * **Never the code**: its hash is not even selected. `undefined` is *no bot row in this scope* — any
   * other Source, a disconnected Connection, another Vault's — which the route answers `404`.
   *
   * It writes nothing: a `GET` answers it, and the page polls it every three seconds while a link is
   * live. The data key is unwrapped only when there is a paired account to open.
   */
  async pairing(scope: VaultScope, connectionId: string): Promise<StoredPairing | undefined> {
    const rows = await this.#db
      .select({
        botUsername: telegramBots.botUsername,
        gateOn: telegramBots.gateOn,
        sealed: telegramBots.pairedAccountEncrypted,
        pairedAt: telegramBots.pairedAt,
      })
      .from(telegramBots)
      .innerJoin(connections, eq(connections.id, telegramBots.connectionId))
      .where(and(eq(telegramBots.connectionId, connectionId), ownedByVault(connections, scope)))
      .limit(1);
    const bot = rows[0];
    if (!bot) return undefined;
    const pairedAccount =
      bot.sealed === null
        ? null
        : openOrNull(await this.#dataKey(scope, connectionId), bot.sealed, pairedAccountContext(connectionId));
    return { botUsername: bot.botUsername, gateOn: bot.gateOn, pairedAccount, pairedAt: bot.pairedAt };
  }

  /**
   * ⚠⚠ **Stores a freshly minted pairing code — its SHA-256 and its expiry, never the code**. Minting again overwrites, so at most one code is live per Connection and opening
   * a new link kills the last one. The paired account is untouched: it changes only when a code burns.
   *
   * Answers the bot's username, which the link is built from — or `undefined` when this scope holds no
   * bot row for the Connection (the route's `404`). The scope is proved first, as `insertBot` proves it.
   */
  async storePairingCode(
    scope: VaultScope,
    connectionId: string,
    code: { readonly codeSha256: string; readonly expiresAt: Date },
  ): Promise<{ readonly botUsername: string } | undefined> {
    if (!(await this.#owns(scope, connectionId))) return undefined;
    const updated = await this.#db
      .update(telegramBots)
      .set({ pairingCodeSha256: code.codeSha256, pairingCodeExpiresAt: code.expiresAt, updatedAt: new Date() })
      .where(eq(telegramBots.connectionId, connectionId))
      .returning({ botUsername: telegramBots.botUsername });
    return updated[0];
  }

  /**
   * ⚠ **Writes the owner gate's switch, *Collect only groups I'm in*, and nothing else**  — the pairing `PUT`'s one write. No group moves here: with the switch off, an
   * undecided group is collected at its next update or the next read; with it on, a `gate_off` group is
   * checked at the next read. Answers `false` when this scope holds no bot row for the Connection (the
   * route's `404`); the scope is proved first, as `insertBot` proves it.
   */
  async setGate(scope: VaultScope, connectionId: string, gateOn: boolean): Promise<boolean> {
    if (!(await this.#owns(scope, connectionId))) return false;
    const updated = await this.#db
      .update(telegramBots)
      .set({ gateOn, updatedAt: new Date() })
      .where(eq(telegramBots.connectionId, connectionId))
      .returning({ id: telegramBots.id });
    return updated.length > 0;
  }

  /**
   * **The group list's read**: every group the bot has heard from, its
   * document opened by this, the one opener, beside its gate columns and the newest stored message's
   * time. `undefined` is *no bot row in this scope* — any other Source, a disconnected Connection,
   * another Vault's — which the route answers `404`, as the pairing read does.
   *
   * It writes nothing, and it selects no chat id. The newest message is one correlated lookup per group,
   * down the (group, day) index from its newest day, so the cost is the number of groups, not the size of
   * the archive. The data key is unwrapped only when there is a group to open.
   */
  async admissions(scope: VaultScope, connectionId: string): Promise<readonly StoredAdmission[] | undefined> {
    const bots = await this.#db
      .select({ id: telegramBots.id })
      .from(telegramBots)
      .innerJoin(connections, eq(connections.id, telegramBots.connectionId))
      .where(and(eq(telegramBots.connectionId, connectionId), ownedByVault(connections, scope)))
      .limit(1);
    if (!bots[0]) return undefined;

    const newest = this.#db
      .select({ sentAt: telegramMessages.sentAt })
      .from(telegramMessages)
      .where(and(eq(telegramMessages.connectionId, telegramGroups.connectionId), eq(telegramMessages.groupId, telegramGroups.id)))
      .orderBy(desc(telegramMessages.day), desc(telegramMessages.sentAt))
      .limit(1);
    const groups = await this.#db
      .select({
        id: telegramGroups.id,
        sealed: telegramGroups.documentEncrypted,
        admission: telegramGroups.admission,
        reason: telegramGroups.admissionReason,
        admissionAt: telegramGroups.admissionAt,
        createdAt: telegramGroups.createdAt,
        botStatus: telegramGroups.botStatus,
        botStatusAt: telegramGroups.botStatusAt,
        leaveOutcome: telegramGroups.leaveOutcome,
        heldDiscardedAt: telegramGroups.heldDiscardedAt,
        lastMessageAt: sql<Date | null>`(${newest})`.mapWith(telegramMessages.sentAt),
      })
      .from(telegramGroups)
      .innerJoin(connections, eq(connections.id, telegramGroups.connectionId))
      .where(and(eq(telegramGroups.connectionId, connectionId), ownedByVault(connections, scope)));
    if (groups.length === 0) return [];

    const key = await this.#dataKey(scope, connectionId);
    return groups.map(({ id, sealed, ...columns }) => ({
      ...columns,
      id,
      groupDocument: openOrNull(key, sealed, { connectionId, row: "telegram-group", groupId: id }),
    }));
  }

  /**
   * ⚠⚠ **Deletes every row the store holds for one Connection** — the disconnect's, inside its one
   * transaction and under its for-update lock on the Connection.
   *
   * Children first — messages, chat ids, groups, then the bot row — which is the lock order's tail
   * walked in reverse and needs no cascade to be right. **The data key dies with the bot row**, and so
   * do the live pairing code's hash and the paired account: they are columns of that row,
   * not a table of their own (contradiction C9), so a revived Connection starts unpaired. With the key
   * gone, nothing a backup keeps of the rows above can be opened by this deployment's key alone. A
   * Connection outside this scope, and one that never stored anything, delete nothing. The scope is
   * proved once, first, as `insertBot` proves it — every delete after it is bound to that Connection's id.
   */
  async purge(scope: VaultScope, connectionId: string): Promise<void> {
    if (!(await this.#owns(scope, connectionId))) return;
    for (const table of [telegramMessages, telegramChatIds, telegramGroups, telegramBots] as const) {
      await this.#db.delete(table).where(eq(table.connectionId, connectionId));
    }
  }

  async #owns(scope: VaultScope, connectionId: string): Promise<boolean> {
    const owned = await this.#db
      .select({ id: connections.id })
      .from(connections)
      .where(and(eq(connections.id, connectionId), ownedByVault(connections, scope)))
      .limit(1);
    return owned[0] !== undefined;
  }

  /** The Connection's data key, opened. Any failure — no row, a wrong key, tampering — is one error. */
  async #dataKey(scope: VaultScope, connectionId: string): Promise<Uint8Array> {
    const rows = await this.#db
      .select({ sealed: telegramBots.dataKeyEncrypted })
      .from(telegramBots)
      .innerJoin(connections, eq(connections.id, telegramBots.connectionId))
      .where(and(eq(telegramBots.connectionId, connectionId), ownedByVault(connections, scope)))
      .limit(1);
    const sealed = rows[0]?.sealed;
    if (sealed === undefined) throw new StoreDecryptionError(connectionId);
    return this.#openKey(sealed, connectionId);
  }

  async #openKey(sealed: Uint8Array, connectionId: string): Promise<Uint8Array> {
    let encoded: string;
    try {
      encoded = await this.#cipher.decrypt(sealed, { connectionId, purpose: DATA_KEY_PURPOSE });
    } catch {
      throw new StoreDecryptionError(connectionId);
    }
    const key = Buffer.from(encoded, "base64url");
    if (key.length !== 32) throw new StoreDecryptionError(connectionId);
    return new Uint8Array(key);
  }
}

/**
 * The webhook's writer. Not exported: its only door is `openForReceiving`, whose scoped for-share
 * lock on the Connection is what proves every statement below is inside the caller's Vault — each
 * one is bound to that Connection's id, in the transaction that holds the lock.
 */
class BoundWriter implements TelegramStoreWriter {
  readonly #db: DbExecutor;
  readonly #connectionId: string;
  readonly #key: Uint8Array;
  readonly #gate: ReceivingGate;
  /** The mode each group was locked in by {@link groupFor}, so a write never upgrades a share lock. */
  readonly #locks = new Map<string, GroupLock>();

  constructor(db: DbExecutor, connectionId: string, key: Uint8Array, gate: ReceivingGate) {
    this.#db = db;
    this.#connectionId = connectionId;
    this.#key = key;
    this.#gate = gate;
  }

  gate(): ReceivingGate {
    return this.#gate;
  }

  async groupFor(
    chat: ReceivedChat,
    lockFor: (admission: TelegramAdmission) => GroupLock | ((opened: string | null) => GroupLock),
  ): Promise<LockedGroup> {
    // ⚠ **Resolved at most twice**: a fold
    // deletes the group it folds, and a delivery that resolved its chat id to that group and then waited on
    // its lock finds no row once the fold committed. It resolves again and locks the group the chat id names
    // now. A group is folded only once, so a second miss is a bug of ours: thrown, `500`, Telegram retries.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const found = (await this.#aliasOf(chat.chatId)) ?? (await findOrCreateGroup(this.#db, this.#connectionId, this.#key, chat));

      // The mode is chosen from the admission as it stood a statement ago (and, when asked, the document
      // read without a lock), and the gate columns are read again under the lock: a verdict that committed
      // in between is what the caller decides from.
      const chosen = lockFor(found.admission);
      const lock = typeof chosen === "string" ? chosen : chosen((await this.#groupDocumentIfAny(found.groupId)) ?? null);
      const locked = await this.#db
        .select({
          admission: telegramGroups.admission,
          reason: telegramGroups.admissionReason,
          admissionAt: telegramGroups.admissionAt,
          gateCheckedAt: telegramGroups.gateCheckedAt,
          botStatus: telegramGroups.botStatus,
          botStatusAt: telegramGroups.botStatusAt,
          chatType: telegramGroups.chatType,
          linkWaitUntil: telegramGroups.linkWaitUntil,
          // ⚠ Named in full: in a one-table select drizzle writes a column unqualified, and inside this
          // subquery an unqualified `id` would be the chat id row's own.
          linked: sql<boolean>`exists (select 1 from telegram_chat_ids c
                                       where c.connection_id = telegram_groups.connection_id
                                         and c.group_id = telegram_groups.id
                                         and c.linked_by <> 'first_seen')`,
        })
        .from(telegramGroups)
        .where(and(eq(telegramGroups.connectionId, this.#connectionId), eq(telegramGroups.id, found.groupId)))
        .for(lock);
      const row = locked[0];
      if (!row) continue;
      this.#locks.set(found.groupId, lock);
      const { chatType, linkWaitUntil, linked, ...gate } = row;
      return { id: found.groupId, lock, gate, chatType, linkWaitUntil, linked };
    }
    throw new Error("a group named by its chat id alias was gone twice under the Connection's lock");
  }

  async linkMigration(link: MigrationLink, create: ReceivedChat): Promise<LinkPlan> {
    // Lock order: the Connection (for share, the door), then the bot row **for update** — the link
    // serialiser, so no two link writers run at once — then the groups, by id.
    await this.#db.select({ id: telegramBots.id }).from(telegramBots).where(eq(telegramBots.connectionId, this.#connectionId)).for("update");
    const { plan, locked } = await linkMigrationIn(this.#db, this.#connectionId, async () => this.#key, link, create);
    // Every group the link locked, it locked for update: a later write in this transaction may use it.
    for (const groupId of locked) this.#locks.set(groupId, "update");
    return plan;
  }

  async recordGate(groupId: string, write: GroupGateWrite, options: { readonly releaseHeld: boolean }): Promise<void> {
    // ⚠ A verdict is written only under the update lock this writer took: writing under share would
    // upgrade it, and two share holders that both upgrade deadlock.
    if (this.#locks.get(groupId) !== "update") throw new Error("a group's verdict would be written under a lock taken for share");
    await writeGate(this.#db, this.#connectionId, groupId, write, options.releaseHeld ? "release" : "keep");
  }

  async claimCheck(groupId: string, claim: CheckClaim): Promise<ClaimedCheck | null> {
    // Under the update lock `groupFor` took, like every write of the row.
    if (this.#locks.get(groupId) !== "update") throw new Error("a group's check would be claimed under a lock taken for share");
    const { at } = claim;
    const claimed = await this.#db
      .update(telegramGroups)
      .set({ gateAttemptAt: at, updatedAt: at })
      .where(
        and(
          eq(telegramGroups.connectionId, this.#connectionId),
          eq(telegramGroups.id, groupId),
          eq(telegramGroups.admission, "pending"),
          inArray(telegramGroups.admissionReason, ["awaiting_check", "check_failed"]),
          // No attempt yet, or the last one `spacingMs` old — the webhook's `claimIsDue`, stated in the
          // statement so that the row lock, not a read before it, decides.
          or(isNull(telegramGroups.gateAttemptAt), lte(telegramGroups.gateAttemptAt, new Date(at.getTime() - claim.spacingMs))),
          // ⚠ Never a group in its migration wait, passed or not: only a link, the read's gate pass and the
          // sweep end one  — the webhook's rule, stated here too, so the row lock decides.
          isNull(telegramGroups.linkWaitUntil),
        ),
      )
      .returning({
        admission: telegramGroups.admission,
        reason: telegramGroups.admissionReason,
        admissionAt: telegramGroups.admissionAt,
        gateCheckedAt: telegramGroups.gateCheckedAt,
      });
    const row = claimed[0];
    if (row === undefined) return null;
    return {
      groupId,
      currentChatId: await currentChatIdOf(this.#db, this.#connectionId, groupId),
      snapshot: { ...row, gateAttemptAt: at },
    };
  }

  openGroup(groupId: string): Promise<string | null> {
    return this.#groupDocument(groupId);
  }

  async storeMessage(message: ReceivedMessageInput): Promise<boolean> {
    const inserted = await this.#db
      .insert(telegramMessages)
      .values(this.#messageRow(message, null))
      .onConflictDoNothing({ target: MESSAGE_IDENTITY })
      .returning({ id: telegramMessages.id });
    return inserted.length > 0;
  }

  async storeEdit(message: ReceivedMessageInput & { readonly editedAt: Date }): Promise<boolean> {
    // The stored document, opened here and compared as the string the projection writes key for key.
    // A row that will not open is not "identical": the edit time decides, as for any other.
    const stored = await this.#db
      .select({ sealed: telegramMessages.documentEncrypted })
      .from(telegramMessages)
      .where(
        and(
          eq(telegramMessages.connectionId, this.#connectionId),
          eq(telegramMessages.chatId, message.chatId),
          eq(telegramMessages.messageId, message.messageId),
        ),
      )
      .limit(1);
    if (stored[0] !== undefined && openOrNull(this.#key, stored[0].sealed, this.#messageContext(message)) === message.document) {
      return false;
    }

    const written = await this.#db
      .insert(telegramMessages)
      .values(this.#messageRow(message, message.editedAt))
      .onConflictDoUpdate({
        target: MESSAGE_IDENTITY,
        set: {
          documentEncrypted: sql`excluded.document_encrypted`,
          familyKey: sql`excluded.family_key`,
          editedAt: sql`excluded.edited_at`,
          // An accepted edit changes what its day renders, so it stamps the row again.
          changedXid: CURRENT_TRANSACTION,
          updatedAt: new Date(),
        },
        // Only over an older edit, and only on a row held as this edit would be: an edit never hides a
        // rendered message, nor changes its text while its group waits for a verdict.
        setWhere: sql`(${telegramMessages.editedAt} is null or ${telegramMessages.editedAt} < excluded.edited_at)
                      and ${telegramMessages.held} = excluded.held`,
      })
      .returning({ id: telegramMessages.id });
    return written.length > 0;
  }

  async reviseGroup(
    groupId: string,
    revise: (opened: string | null) => string | null,
    options: { readonly stamp: boolean } = { stamp: true },
  ): Promise<boolean> {
    const opened = await this.#groupDocument(groupId);
    const revised = revise(opened);
    if (revised === null || revised === opened) return false;
    // ⚠ Writing the row under a share lock would upgrade it, and two share holders that both upgrade
    // deadlock. A caller that decided `share` from a read without the lock, and now
    // finds something to write, fails the delivery instead: Telegram retries, and the retry decides
    // again from what is stored then.
    if (this.#locks.get(groupId) !== "update") {
      throw new Error("a group's document would be revised under a lock taken for share");
    }
    await writeGroupDocument(this.#db, this.#key, { connectionId: this.#connectionId, groupId }, revised, options);
    return true;
  }

  async botUsername(): Promise<string> {
    const rows = await this.#db
      .select({ botUsername: telegramBots.botUsername })
      .from(telegramBots)
      .where(eq(telegramBots.connectionId, this.#connectionId))
      .limit(1);
    // The data key was opened from this row a statement ago, under the Connection's lock.
    if (!rows[0]) throw new Error("the bot row is gone under the Connection's lock");
    return rows[0].botUsername;
  }

  async burnPairingCode(input: {
    readonly codeSha256: string;
    readonly pairedAccount: string;
    readonly at: Date;
  }): Promise<boolean> {
    const burned = await this.#db
      .update(telegramBots)
      .set({
        pairingCodeSha256: null,
        pairingCodeExpiresAt: null,
        pairedAccountEncrypted: sealStoreRow(this.#key, input.pairedAccount, pairedAccountContext(this.#connectionId)),
        pairedAt: input.at,
        updatedAt: input.at,
      })
      .where(
        and(
          eq(telegramBots.connectionId, this.#connectionId),
          eq(telegramBots.pairingCodeSha256, input.codeSha256),
          gt(telegramBots.pairingCodeExpiresAt, input.at),
        ),
      )
      .returning({ id: telegramBots.id });
    if (burned.length === 0) return false;
    // Lock order: the Connection (for share), the bot row (the burn above), then its groups.
    await this.#db
      .update(telegramGroups)
      .set({ admissionReason: "awaiting_check", updatedAt: input.at })
      .where(
        and(
          eq(telegramGroups.connectionId, this.#connectionId),
          eq(telegramGroups.admission, "pending"),
          eq(telegramGroups.admissionReason, "awaiting_pairing"),
        ),
      );
    return true;
  }

  async pairedAccount(): Promise<string | null> {
    const rows = await this.#db
      .select({ sealed: telegramBots.pairedAccountEncrypted })
      .from(telegramBots)
      .where(eq(telegramBots.connectionId, this.#connectionId))
      .limit(1);
    const sealed = rows[0]?.sealed ?? null;
    return sealed === null ? null : openOrNull(this.#key, sealed, pairedAccountContext(this.#connectionId));
  }

  #messageRow(message: ReceivedMessageInput, editedAt: Date | null): typeof telegramMessages.$inferInsert {
    return {
      id: newUuidV7(),
      connectionId: this.#connectionId,
      groupId: message.groupId,
      chatId: message.chatId,
      messageId: message.messageId,
      topicId: message.topicId,
      inForum: message.inForum,
      sentAt: message.sentAt,
      day: message.day,
      editedAt,
      kind: message.kind,
      held: message.held,
      familyKey: message.familyKey ?? null,
      documentEncrypted: sealStoreRow(this.#key, message.document, this.#messageContext(message)),
    };
  }

  #messageContext(message: Pick<ReceivedMessageInput, "chatId" | "messageId">): StoreRowContext {
    return { connectionId: this.#connectionId, row: "telegram-message", chatId: message.chatId, messageId: message.messageId };
  }

  /** The group a chat id names, with its admission as it stands — what the lock's mode is chosen from. */
  #aliasOf(chatId: number): Promise<ChatIdAlias | undefined> {
    return aliasOf(this.#db, this.#connectionId, chatId);
  }

  /** A group's document, opened — `null` when it would not open. Read as the statement sees it. */
  async #groupDocument(groupId: string): Promise<string | null> {
    const opened = await this.#groupDocumentIfAny(groupId);
    if (opened === undefined) throw new Error("a group this delivery found is gone under the Connection's lock");
    return opened;
  }

  /**
   * A group's document, opened — `null` when it would not open, `undefined` when the group is gone: read
   * before any lock, a fold may have deleted it meanwhile, which the lock then finds (`groupFor`).
   */
  async #groupDocumentIfAny(groupId: string): Promise<string | null | undefined> {
    const rows = await this.#db
      .select({ sealed: telegramGroups.documentEncrypted })
      .from(telegramGroups)
      .where(and(eq(telegramGroups.connectionId, this.#connectionId), eq(telegramGroups.id, groupId)))
      .limit(1);
    return rows[0] === undefined ? undefined : openOrNull(this.#key, rows[0].sealed, groupContext(this.#connectionId, groupId));
  }
}

/** The group a chat id names, and that group's admission as it stands. */
interface ChatIdAlias {
  readonly groupId: string;
  readonly admission: TelegramAdmission;
}

async function aliasOf(db: DbExecutor, connectionId: string, chatId: number): Promise<ChatIdAlias | undefined> {
  const rows = await db
    .select({ groupId: telegramChatIds.groupId, admission: telegramGroups.admission })
    .from(telegramChatIds)
    .innerJoin(
      telegramGroups,
      and(eq(telegramGroups.connectionId, telegramChatIds.connectionId), eq(telegramGroups.id, telegramChatIds.groupId)),
    )
    .where(and(eq(telegramChatIds.connectionId, connectionId), eq(telegramChatIds.chatId, chatId)))
    .limit(1);
  return rows[0];
}

/**
 * ⚠⚠ **Finds or creates the group keyed by a chat id**  — by insert-on-conflict, never select-then-insert, because a new group's first messages arrive on up
 * to forty connections at once: the group keyed by the chat id, then its `first_seen` alias, each on
 * conflict do nothing — then **the alias decides**. Under a race the loser's insert waits on the unique
 * index and does nothing. A group row this call inserted that no alias names by then — a link attached the
 * chat id to another group first — is deleted before it returns.
 */
async function findOrCreateGroup(db: DbExecutor, connectionId: string, key: Uint8Array, chat: ReceivedChat): Promise<ChatIdAlias> {
  const minted = newUuidV7();
  const inserted = await db
    .insert(telegramGroups)
    .values({
      id: minted,
      connectionId,
      fileKey: chat.chatId,
      chatType: chat.chatType,
      isForum: chat.isForum,
      documentEncrypted: sealStoreRow(key, chat.groupDocument, groupContext(connectionId, minted)),
      admission: chat.initial.admission,
      admissionReason: chat.initial.reason,
      linkWaitUntil: chat.linkWaitUntil,
    })
    .onConflictDoNothing({ target: [telegramGroups.connectionId, telegramGroups.fileKey] })
    .returning({ id: telegramGroups.id });
  const keyed =
    inserted[0]?.id ??
    (
      await db
        .select({ id: telegramGroups.id })
        .from(telegramGroups)
        .where(and(eq(telegramGroups.connectionId, connectionId), eq(telegramGroups.fileKey, chat.chatId)))
        .limit(1)
    )[0]?.id;
  if (keyed === undefined) throw new Error("a group insert did nothing on conflict, and no group holds the key");

  await db
    .insert(telegramChatIds)
    .values({ id: newUuidV7(), connectionId, chatId: chat.chatId, groupId: keyed, linkedBy: "first_seen" })
    .onConflictDoNothing({ target: [telegramChatIds.connectionId, telegramChatIds.chatId] });

  const found = await aliasOf(db, connectionId, chat.chatId);
  if (found === undefined) throw new Error("a chat id alias was inserted and then not found in the same transaction");
  if (inserted[0] !== undefined && found.groupId !== inserted[0].id) {
    // No alias names the group this call created: another delivery, or a link, claimed the chat first.
    await db.delete(telegramGroups).where(and(eq(telegramGroups.connectionId, connectionId), eq(telegramGroups.id, inserted[0].id)));
  }
  return found;
}

/**
 * The owner gate's writer, after the store committed. Not exported: its only door is `openForGate`, whose
 * scoped for-share lock on the Connection proves every statement below is inside the caller's Vault, and
 * whose lock on the bot row — for share, or for update when it links — holds the switch and the pairing
 * still until this transaction ends.
 */
class BoundGateWriter implements TelegramGateWriter {
  readonly #db: DbExecutor;
  readonly #connectionId: string;
  readonly #openKey: () => Promise<Uint8Array>;
  readonly #bot: { readonly gateOn: boolean; readonly pairedAt: Date | null; readonly botId: number; readonly lock: GateBotLock };

  constructor(
    db: DbExecutor,
    connectionId: string,
    openKey: () => Promise<Uint8Array>,
    bot: { readonly gateOn: boolean; readonly pairedAt: Date | null; readonly botId: number; readonly lock: GateBotLock },
  ) {
    this.#db = db;
    this.#connectionId = connectionId;
    this.#openKey = openKey;
    this.#bot = bot;
  }

  async settleFirstCheck(check: ClaimedCheck, pairedAt: Date, verdict: VerdictWrite): Promise<boolean> {
    // The switch turned off, or another account paired, while Telegram was being asked: the answer is
    // about a question nobody asks any more. The bot row is locked for share by the door, so
    // neither can change before this transaction commits.
    if (!this.#bot.gateOn || !sameTime(this.#bot.pairedAt, pairedAt)) return false;

    const now = await this.#lockedGate(check.groupId);
    if (now === undefined || !sameSnapshot(now, check.snapshot)) return false;
    await this.#writeVerdict(check.groupId, now.sealed, verdict);
    return true;
  }

  async settleGate(
    groupId: string,
    loaded: ReceivedGateSnapshot,
    bot: GateBotFacts,
    verdict: GateAnswer,
  ): Promise<boolean> {
    // The switch or the pairing moved since the pass loaded them: its answer is about a question nobody
    // asks any more, and the next read decides. Held still by the door's share lock.
    if (this.#bot.gateOn !== bot.gateOn || !sameTime(this.#bot.pairedAt, bot.pairedAt)) return false;

    const now = await this.#lockedGate(groupId);
    if (now === undefined) return false;
    if (!sameSnapshot(now, loaded)) {
      // A signal, or the webhook's own check, landed in between and wins: only the attempt is recorded
      //  — and not over a claim the webhook made meanwhile, whose verdict must still land.
      if (verdict.attemptAt !== null && sameTime(now.gateAttemptAt, loaded.gateAttemptAt)) {
        await this.#db
          .update(telegramGroups)
          .set({ gateAttemptAt: verdict.attemptAt, updatedAt: new Date() })
          .where(and(eq(telegramGroups.connectionId, this.#connectionId), eq(telegramGroups.id, groupId)));
      }
      return false;
    }
    const write = verdict.attemptAt === null ? verdict.write : { ...verdict.write, gateAttemptAt: verdict.attemptAt };
    await this.#writeVerdict(groupId, now.sealed, { ...verdict, write });
    return true;
  }

  /** A verdict on a group this transaction holds for update: its columns and held messages, then its evidence. */
  async #writeVerdict(groupId: string, sealed: Uint8Array, verdict: VerdictWrite): Promise<void> {
    await writeGate(this.#db, this.#connectionId, groupId, verdict.write, verdict.held);
    const where = { connectionId: this.#connectionId, groupId };
    const key = await this.#openKey();
    const opened = openOrNull(key, sealed, groupContext(where.connectionId, where.groupId));
    const revised = verdict.revise(opened);
    // The evidence stamps nothing: no file shows an admission.
    if (revised !== null && revised !== opened) await writeGroupDocument(this.#db, key, where, revised, { stamp: false });
  }

  async markCheckFailed(check: ClaimedCheck): Promise<boolean> {
    const now = await this.#lockedGate(check.groupId);
    if (now === undefined || !sameSnapshot(now, check.snapshot)) return false;
    await writeGate(
      this.#db,
      this.#connectionId,
      check.groupId,
      { admission: { admission: "pending", reason: "check_failed", at: now.admissionAt } },
      "keep",
    );
    return true;
  }

  async recordLeave(groupId: string, refusedAt: Date, outcome: TelegramLeaveOutcome, at: Date): Promise<boolean> {
    const updated = await this.#db
      .update(telegramGroups)
      .set({
        leaveOutcome: outcome,
        leaveAttemptAt: at,
        // A leave Telegram confirmed is the bot's newest status, unless a newer one is recorded already.
        ...(outcome === "left"
          ? {
              botStatus: sql`case when ${telegramGroups.botStatusAt} is null or ${telegramGroups.botStatusAt} < ${at}
                                  then 'left' else ${telegramGroups.botStatus} end`,
              botStatusAt: sql`greatest(${telegramGroups.botStatusAt}, ${at})`,
            }
          : {}),
        updatedAt: at,
      })
      .where(
        and(
          eq(telegramGroups.connectionId, this.#connectionId),
          eq(telegramGroups.id, groupId),
          // No re-add since the refusal: a re-add clears the attempt time, and a later claim moves it past
          // the refusal. An Owner's join since does neither — the bot is gone all the same, and says so.
          lte(telegramGroups.gateAttemptAt, refusedAt),
        ),
      )
      .returning({ id: telegramGroups.id });
    return updated.length > 0;
  }

  async linkMigration(groupId: string, link: MigrationLink): Promise<{ readonly sameGroup: boolean }> {
    // Lock order: the Connection (for share, the door), the bot row for update — the link serialiser, so
    // no two link writers run at once, taken by the door — then the groups by id.
    if (this.#bot.lock !== "update") throw new Error("a migration link would be written without the bot row's update lock");
    // A call's link has no group to create: the old id is the one the call was made with, its group's.
    await linkMigrationIn(this.#db, this.#connectionId, this.#openKey, link, undefined);
    const named = await aliasOf(this.#db, this.#connectionId, link.newChatId);
    return { sameGroup: named?.groupId === groupId };
  }

  async leaveTarget(groupId: string): Promise<{ readonly botId: number; readonly chatId: number } | undefined> {
    const found = await this.#db
      .select({ id: telegramGroups.id })
      .from(telegramGroups)
      .where(and(eq(telegramGroups.connectionId, this.#connectionId), eq(telegramGroups.id, groupId)))
      .limit(1);
    if (found[0] === undefined) return undefined;
    return { botId: this.#bot.botId, chatId: await currentChatIdOf(this.#db, this.#connectionId, groupId) };
  }

  async recordBotLeft(groupId: string, at: Date): Promise<boolean> {
    const updated = await this.#db
      .update(telegramGroups)
      .set({
        // Our clock dates it: Telegram's own `my_chat_member` for this leave, when it comes, changes nothing.
        botStatus: sql`case when ${telegramGroups.botStatusAt} is null or ${telegramGroups.botStatusAt} < ${at}
                            then 'left' else ${telegramGroups.botStatus} end`,
        botStatusAt: sql`greatest(${telegramGroups.botStatusAt}, ${at})`,
        updatedAt: at,
      })
      .where(and(eq(telegramGroups.connectionId, this.#connectionId), eq(telegramGroups.id, groupId)))
      .returning({ id: telegramGroups.id });
    return updated.length > 0;
  }

  async endMigrationWaits(at: Date): Promise<number> {
    // Lock order: the Connection and the bot row (both for share, the door — so no link writer runs
    // meanwhile), then each passed wait's group for update, by id.
    const passed = await this.#db
      .select({ id: telegramGroups.id })
      .from(telegramGroups)
      .where(and(eq(telegramGroups.connectionId, this.#connectionId), lte(telegramGroups.linkWaitUntil, at)))
      .orderBy(asc(telegramGroups.id))
      .for("update");
    let ended = 0;
    for (const group of passed) if (await endMigrationWait(this.#db, this.#connectionId, group.id, at)) ended += 1;
    return ended;
  }

  /** A group's gate columns and sealed document, locked for update — the verdict's compare-and-set reads these. */
  async #lockedGate(groupId: string) {
    const locked = await this.#db
      .select({
        admission: telegramGroups.admission,
        reason: telegramGroups.admissionReason,
        admissionAt: telegramGroups.admissionAt,
        gateCheckedAt: telegramGroups.gateCheckedAt,
        gateAttemptAt: telegramGroups.gateAttemptAt,
        sealed: telegramGroups.documentEncrypted,
      })
      .from(telegramGroups)
      .where(and(eq(telegramGroups.connectionId, this.#connectionId), eq(telegramGroups.id, groupId)))
      .for("update");
    return locked[0];
  }
}

/** Whether a group's gate columns are still exactly what a claim left — the verdict's compare-and-set. */
function sameSnapshot(now: ReceivedGateSnapshot, claimed: ReceivedGateSnapshot): boolean {
  return (
    now.admission === claimed.admission &&
    now.reason === claimed.reason &&
    sameTime(now.admissionAt, claimed.admissionAt) &&
    sameTime(now.gateCheckedAt, claimed.gateCheckedAt) &&
    sameTime(now.gateAttemptAt, claimed.gateAttemptAt)
  );
}

/** Two times the same to the millisecond — `null` only equal to `null`. */
function sameTime(a: Date | null, b: Date | null): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

/**
 * ⚠⚠ **A verdict's write on a group row the caller holds for update** — its columns, and in the same
 * transaction the group's held messages: **released** (unheld and re-stamped, so every day they fall on
 * renders at the next read) on a move into `collecting`, or **deleted** on a refusal. A
 * held row was never rendered, so deleting one keeps *no rendered row is deleted except by disconnect*.
 * The group row itself is not stamped: no file shows an admission.
 *
 * ⚠⚠ **A release is postponed while the group waits for its migration link**: its
 * held rows stay held, whoever wrote the verdict — the webhook, a check, the read's no-call admissions — and
 * the wait's end releases them. What a waiting group collects must stay foldable into the group it
 * continues, and a fold is allowed only while the group has no row a day file renders.
 */
async function writeGate(
  db: DbExecutor,
  connectionId: string,
  groupId: string,
  write: GroupGateWrite,
  held: TelegramHeldMessages,
): Promise<void> {
  const at = new Date();
  const set: Partial<typeof telegramGroups.$inferInsert> = {
    ...(write.admission === undefined
      ? {}
      : { admission: write.admission.admission, admissionReason: write.admission.reason, admissionAt: write.admission.at }),
    ...(write.gateCheckedAt === undefined ? {} : { gateCheckedAt: write.gateCheckedAt }),
    ...(write.gateAttemptAt === undefined ? {} : { gateAttemptAt: write.gateAttemptAt }),
    ...(write.botStatus === undefined ? {} : { botStatus: write.botStatus.status, botStatusAt: write.botStatus.at }),
    ...(write.clearLeaveAndAttempts === true ? { leaveOutcome: null, leaveAttemptAt: null, gateAttemptAt: null } : {}),
  };
  if (Object.keys(set).length > 0) {
    await db
      .update(telegramGroups)
      .set({ ...set, updatedAt: at })
      .where(and(eq(telegramGroups.connectionId, connectionId), eq(telegramGroups.id, groupId)));
  }
  const heldRows = and(
    eq(telegramMessages.connectionId, connectionId),
    eq(telegramMessages.groupId, groupId),
    eq(telegramMessages.held, true),
  );
  switch (held) {
    case "release":
      await releaseHeld(db, connectionId, groupId, at);
      return;
    case "delete":
      await db.delete(telegramMessages).where(heldRows);
      return;
    case "keep":
      return;
  }
}

/**
 * **Releases a group's held rows — unheld and re-stamped, so every day they fall on renders at the next
 * read — unless the group waits for its migration link** (the statement states the wait, so the row the
 * caller holds decides, never a read before it).
 */
async function releaseHeld(db: DbExecutor, connectionId: string, groupId: string, at: Date): Promise<void> {
  await db
    .update(telegramMessages)
    .set({ held: false, changedXid: CURRENT_TRANSACTION, updatedAt: at })
    .where(
      and(
        eq(telegramMessages.connectionId, connectionId),
        eq(telegramMessages.groupId, groupId),
        eq(telegramMessages.held, true),
        sql`not exists (select 1 from ${telegramGroups} g
                         where g.connection_id = ${connectionId} and g.id = ${groupId} and g.link_wait_until is not null)`,
      ),
    );
}

/**
 * ⚠⚠ **Ends one group's migration wait**  — on a group the
 * caller holds for update: the deadline cleared and, when the group is `collecting` or `stopped`, its held
 * rows released in the same transaction, so they render at the next read. A waiting group that is `stopped`
 * was collected while it waited — `stopped` is reached only from `collecting`, and a wait begins only with
 * the group — so the move into `collecting` owed its held rows the release the wait postponed, and what it
 * held since is what that time kept, the Owner's leave line among them: never to be lost to
 * the sweep. A `pending` group's rows stay held, and a `refused` one holds none. With `passedBy`, only
 * a deadline at or before it ends (the read's gate pass, the sweep); without, any (a link that attaches to the
 * group). Answers whether a wait ended. One of exactly three places a wait ends — the link, the gate pass and
 * the held-messages sweep (`unscoped/held-messages-sweep.repository.ts`) all come here.
 */
export async function endMigrationWait(db: DbExecutor, connectionId: string, groupId: string, passedBy?: Date): Promise<boolean> {
  const at = new Date();
  const ended = await db
    .update(telegramGroups)
    .set({ linkWaitUntil: null, updatedAt: at })
    .where(
      and(
        eq(telegramGroups.connectionId, connectionId),
        eq(telegramGroups.id, groupId),
        passedBy === undefined ? sql`${telegramGroups.linkWaitUntil} is not null` : lte(telegramGroups.linkWaitUntil, passedBy),
      ),
    )
    .returning({ admission: telegramGroups.admission });
  const group = ended[0];
  if (group === undefined) return false;
  if (group.admission === "collecting" || group.admission === "stopped") await releaseHeld(db, connectionId, groupId, at);
  return true;
}

/** One group's columns as the link reads them, under the lock it takes. */
interface LinkedGroupRow {
  readonly id: string;
  /** Its permanent key: a split's documents name each other's. */
  readonly fileKey: number;
  readonly chatType: TelegramChatType;
  readonly admission: TelegramAdmission;
  readonly reason: TelegramAdmissionReason;
  readonly admissionAt: Date | null;
  readonly gateCheckedAt: Date | null;
  readonly gateAttemptAt: Date | null;
  readonly leaveOutcome: TelegramLeaveOutcome | null;
  readonly leaveAttemptAt: Date | null;
  readonly heldDiscardedAt: Date | null;
  readonly botStatus: TelegramMemberStatus | null;
  readonly botStatusAt: Date | null;
  readonly sealed: Uint8Array;
}

/**
 * ⚠⚠ **The migration link's one method**  — for either service message (the webhook, **before** the service row is inserted)
 * and for a `ChatMigrated` answer (the webhook's check and the read's gate pass). The caller holds the
 * Connection for share and **the bot row for update**: the link serialiser, so no two link writers run at
 * once and the two groups below are never locked in opposite orders by two of them. Idempotent by the chat
 * ids, in any order: two ids that already name one group make it a no-op.
 *
 * It reads which group each id names, and carries out {@link planLink}'s plan:
 *
 * - **`create`** — the group keyed by the **old** id (`create`, the service message's chat as the group
 *   would be first seen, never waiting), then the new id attached;
 * - **`attachNew`** / **`attachOld`** — an `insert … on conflict do nothing`, then a re-read: losing that
 *   race to an ordinary delivery that just made the id a group of its own re-plans, and lands on a fold,
 *   since that group's rows are held; attaching the old id to the new group **ends its wait**;
 * - **`fold`** — under both groups' update locks, taken in id order, and only while the new group still has
 *   no unheld row (checked again under its lock, else a split): its messages re-pointed and re-stamped (no
 *   re-seal — a message's sealing never binds its group), its chat ids re-pointed with this link's kind,
 *   the surviving admission written (the old group's, except that a `pending` one takes the new group's
 *   later evidence), the moved held rows following it (`collecting` → released, `pending` → held,
 *   `refused`/`stopped` → deleted — never rendered, so no rendered row is lost), the documents merged by
 *   the Source's rule, and the new group deleted;
 * - **`split`** — decided the same way, under the same two locks, when the new group has an unheld row:
 *   nothing moves, and each document names the other's key;
 * - **`none`**, **`ignore`** — nothing.
 *
 * **When the link is new** — an id attached, a fold, or a split recorded for the first time — the surviving
 * group (in a split, both) becomes a supergroup, its document gains the migration record, it is stamped so
 * the README re-renders, and **the bot's status is carried**: a
 * dated link proves the bot was a member when the group was converted, so the status recorded from the old
 * chat is superseded — the new group's, observed in the current chat, when a fold brings one; else
 * *present* (`null`) at the link's date. A `ChatMigrated` has no date and touches no status.
 *
 * Answers the plan it carried out, and every group it locked for update.
 */
async function linkMigrationIn(
  db: DbExecutor,
  connectionId: string,
  openKey: () => Promise<Uint8Array>,
  link: MigrationLink,
  create: ReceivedChat | undefined,
): Promise<{ readonly plan: LinkPlan; readonly locked: readonly string[] }> {
  const locked: string[] = [];
  // Two passes at most: an attach that loses its race re-plans once, on what the race left.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const o = (await aliasOf(db, connectionId, link.oldChatId))?.groupId ?? null;
    const n = (await aliasOf(db, connectionId, link.newChatId))?.groupId ?? null;
    const plan = planLink({
      o,
      n,
      nHasUnheld: n !== null && (await hasUnheld(db, connectionId, n)),
      oHasAnotherSupergroup: o !== null && o !== n && (await hasAnotherChatId(db, connectionId, o, link)),
    });
    switch (plan) {
      case "none":
      case "ignore":
        return { plan, locked };
      case "create": {
        if (create === undefined) return { plan: "ignore", locked };
        const made = await findOrCreateGroup(db, connectionId, await openKey(), { ...create, chatId: link.oldChatId, linkWaitUntil: null });
        const group = await lockGroup(db, connectionId, made.groupId);
        if (group === undefined) continue;
        locked.push(group.id);
        if (!(await attach(db, connectionId, link.newChatId, group.id, link.linkedBy))) continue;
        await recordNewLink(db, connectionId, openKey, group, link, null);
        return { plan, locked };
      }
      case "attachNew": {
        const group = await lockGroup(db, connectionId, o as string);
        if (group === undefined) continue;
        locked.push(group.id);
        if (!(await attach(db, connectionId, link.newChatId, group.id, link.linkedBy))) continue;
        await recordNewLink(db, connectionId, openKey, group, link, null);
        return { plan, locked };
      }
      case "attachOld": {
        const group = await lockGroup(db, connectionId, n as string);
        if (group === undefined) continue;
        locked.push(group.id);
        if (!(await attach(db, connectionId, link.oldChatId, group.id, link.linkedBy))) continue;
        await endMigrationWait(db, connectionId, group.id);
        // The new group's status was observed in the current chat; no group held the old id to supersede.
        await recordNewLink(db, connectionId, openKey, group, { ...link, at: null }, null);
        return { plan, locked };
      }
      case "fold":
      case "split": {
        const [first, second] = [o as string, n as string].sort();
        const one = await lockGroup(db, connectionId, first as string);
        const other = await lockGroup(db, connectionId, second as string);
        if (one === undefined || other === undefined) continue;
        locked.push(one.id, other.id);
        const [oldGroup, newGroup] = one.id === o ? [one, other] : [other, one];
        // Decided again under both locks: only an unheld row renders, and a row is never held again.
        if (await hasUnheld(db, connectionId, newGroup.id)) {
          await recordSplit(db, connectionId, openKey, oldGroup, newGroup, link);
          return { plan: "split", locked };
        }
        await fold(db, connectionId, openKey, oldGroup, newGroup, link);
        return { plan: "fold", locked };
      }
    }
  }
  throw new Error("a migration link lost its race twice under the bot row's lock");
}

async function lockGroup(db: DbExecutor, connectionId: string, groupId: string): Promise<LinkedGroupRow | undefined> {
  const rows = await db
    .select({
      id: telegramGroups.id,
      fileKey: telegramGroups.fileKey,
      chatType: telegramGroups.chatType,
      admission: telegramGroups.admission,
      reason: telegramGroups.admissionReason,
      admissionAt: telegramGroups.admissionAt,
      gateCheckedAt: telegramGroups.gateCheckedAt,
      gateAttemptAt: telegramGroups.gateAttemptAt,
      leaveOutcome: telegramGroups.leaveOutcome,
      leaveAttemptAt: telegramGroups.leaveAttemptAt,
      heldDiscardedAt: telegramGroups.heldDiscardedAt,
      botStatus: telegramGroups.botStatus,
      botStatusAt: telegramGroups.botStatusAt,
      sealed: telegramGroups.documentEncrypted,
    })
    .from(telegramGroups)
    .where(and(eq(telegramGroups.connectionId, connectionId), eq(telegramGroups.id, groupId)))
    .for("update");
  return rows[0];
}

/** Whether a group has a row a day file renders — *never rendered* is *no unheld row*. */
async function hasUnheld(db: DbExecutor, connectionId: string, groupId: string): Promise<boolean> {
  const rows = await db
    .select({ id: telegramMessages.id })
    .from(telegramMessages)
    .where(and(eq(telegramMessages.connectionId, connectionId), eq(telegramMessages.groupId, groupId), eq(telegramMessages.held, false)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Whether the old id's group already has a chat id other than the link's two — a supergroup it became
 * before: a group is keyed by one id and holds at most one more.
 */
async function hasAnotherChatId(db: DbExecutor, connectionId: string, groupId: string, link: MigrationLink): Promise<boolean> {
  const rows = await db
    .select({ id: telegramChatIds.id })
    .from(telegramChatIds)
    .where(
      and(
        eq(telegramChatIds.connectionId, connectionId),
        eq(telegramChatIds.groupId, groupId),
        not(inArray(telegramChatIds.chatId, [link.oldChatId, link.newChatId])),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Attaches a chat id to a group, on conflict nothing. Answers whether it attached; `false` is a lost race. */
async function attach(db: DbExecutor, connectionId: string, chatId: number, groupId: string, linkedBy: TelegramLinkKind): Promise<boolean> {
  const inserted = await db
    .insert(telegramChatIds)
    .values({ id: newUuidV7(), connectionId, chatId, groupId, linkedBy })
    .onConflictDoNothing({ target: [telegramChatIds.connectionId, telegramChatIds.chatId] })
    .returning({ id: telegramChatIds.id });
  return inserted.length > 0;
}

/**
 * **What a new link writes on the surviving group** (see {@link linkMigrationIn}): a supergroup from now on,
 * stamped so the README re-renders, its document's migration record, and the bot's status carried —
 * `carried`, a folded group's, observed in the current chat, whenever it has one (a `ChatMigrated`'s fold
 * too); else, for a dated link, present at the link's date; else nothing.
 */
async function recordNewLink(
  db: DbExecutor,
  connectionId: string,
  openKey: () => Promise<Uint8Array>,
  group: LinkedGroupRow,
  link: MigrationLink,
  carried: { readonly status: TelegramMemberStatus; readonly at: Date } | null,
  document?: string | null,
): Promise<void> {
  const key = await openKey();
  const context = groupContext(connectionId, group.id);
  const revised = document !== undefined ? document : link.documents.linked(openOrNull(key, group.sealed, context));
  await db
    .update(telegramGroups)
    .set({
      chatType: "supergroup",
      changedXid: CURRENT_TRANSACTION,
      ...(revised === null ? {} : { documentEncrypted: sealStoreRow(key, revised, context) }),
      ...(carried !== null
        ? { botStatus: carried.status, botStatusAt: carried.at }
        : link.at === null
          ? {}
          : { botStatus: null, botStatusAt: link.at }),
      updatedAt: new Date(),
    })
    .where(and(eq(telegramGroups.connectionId, connectionId), eq(telegramGroups.id, group.id)));
}

/**
 * ⚠⚠ **Folds a new group that never rendered into the old one**  — both held for update by the caller. See {@link linkMigrationIn} for what survives.
 */
async function fold(
  db: DbExecutor,
  connectionId: string,
  openKey: () => Promise<Uint8Array>,
  into: LinkedGroupRow,
  from: LinkedGroupRow,
  link: MigrationLink,
): Promise<void> {
  const at = new Date();
  // In the house lock order: the groups are held; then chat ids, then messages.
  // 1. Its chat ids, with this link's kind.
  await db
    .update(telegramChatIds)
    .set({ groupId: into.id, linkedBy: link.linkedBy, updatedAt: at })
    .where(and(eq(telegramChatIds.connectionId, connectionId), eq(telegramChatIds.groupId, from.id)));
  // 2. Its messages, re-pointed and re-stamped. A message's sealing binds its chat and id, never its
  //    group, so nothing is re-sealed.
  await db
    .update(telegramMessages)
    .set({ groupId: into.id, changedXid: CURRENT_TRANSACTION, updatedAt: at })
    .where(and(eq(telegramMessages.connectionId, connectionId), eq(telegramMessages.groupId, from.id)));
  // 3. The surviving admission: the old group's, except that a `pending` one takes the new group's later
  //    evidence about the same chat — its admission, and its gate and leave columns with it.
  const takesNew = into.admission === "pending" && from.admission !== "pending";
  const survivor = takesNew ? from : into;
  await db
    .update(telegramGroups)
    .set({
      admission: survivor.admission,
      admissionReason: survivor.reason,
      admissionAt: survivor.admissionAt,
      gateCheckedAt: survivor.gateCheckedAt,
      gateAttemptAt: survivor.gateAttemptAt,
      leaveOutcome: survivor.leaveOutcome,
      leaveAttemptAt: survivor.leaveAttemptAt,
      heldDiscardedAt: sql`greatest(${telegramGroups.heldDiscardedAt}, ${from.heldDiscardedAt})`,
      updatedAt: at,
    })
    .where(and(eq(telegramGroups.connectionId, connectionId), eq(telegramGroups.id, into.id)));
  // 4. The held rows — the moved ones among them — follow the surviving admission.
  await writeGate(db, connectionId, into.id, {}, heldFor(survivor.admission));
  // 5. The documents, merged by the Source's rule, and the bot's status carried: the new group's, observed
  //    in the current chat, when it has one.
  const key = await openKey();
  const merged = link.documents.folded(
    openOrNull(key, into.sealed, groupContext(connectionId, into.id)),
    openOrNull(key, from.sealed, groupContext(connectionId, from.id)),
  );
  const carried = from.botStatus === null || from.botStatusAt === null ? null : { status: from.botStatus, at: from.botStatusAt };
  await recordNewLink(db, connectionId, openKey, into, link, carried, merged);
  // 6. The new group, gone. It never rendered and was never in the README, so no day loses its rows.
  await db.delete(telegramGroups).where(and(eq(telegramGroups.connectionId, connectionId), eq(telegramGroups.id, from.id)));
}

/**
 * ⚠ **Records a split**  — the new group already
 * rendered, which takes a service message more than ten minutes late, or lost and made up for by a later
 * `ChatMigrated`: its files sit on Devices under its own key and a `pushOnly` Source never retires them, so
 * **nothing moves** — rows, keys, chat ids and admissions stay as they are. Each document records the
 * migration and the other's key (the Source's rule), and when that is new both groups are stamped, so the
 * README shows the pair, and both become supergroups — the old group's old chat is gone, so a membership
 * update from it is noise from now on — with the bot's status carried to the old group as any new link
 * carries it; the new group keeps its own, observed in the current chat. A
 * retry, or the pair's second message, finds it all recorded and writes nothing. Both groups are held for
 * update by the caller.
 */
async function recordSplit(
  db: DbExecutor,
  connectionId: string,
  openKey: () => Promise<Uint8Array>,
  old: LinkedGroupRow,
  continued: LinkedGroupRow,
  link: MigrationLink,
): Promise<void> {
  const key = await openKey();
  const oldDocument = link.documents.split(openOrNull(key, old.sealed, groupContext(connectionId, old.id)), {
    continuedUnderKey: continued.fileKey,
  });
  const newDocument = link.documents.split(openOrNull(key, continued.sealed, groupContext(connectionId, continued.id)), {
    continuesKey: old.fileKey,
  });
  if (old.chatType === "supergroup" && oldDocument === null && newDocument === null) return;
  await recordNewLink(db, connectionId, openKey, old, link, null, oldDocument);
  await recordNewLink(db, connectionId, openKey, continued, { ...link, at: null }, null, newDocument);
}

/** What a fold does with the surviving group's held rows, by its admission. */
function heldFor(admission: TelegramAdmission): TelegramHeldMessages {
  switch (admission) {
    case "collecting":
      return "release";
    case "pending":
      return "keep";
    case "refused":
    case "stopped":
      return "delete";
  }
}

/**
 * **Seals a group's revised document onto its row** — stamping the row, so the README re-renders from it, unless it is only the gate's evidence, which no file shows. The
 * caller holds the row for update.
 */
async function writeGroupDocument(
  db: DbExecutor,
  key: Uint8Array,
  group: { readonly connectionId: string; readonly groupId: string },
  revised: string,
  options: { readonly stamp: boolean },
): Promise<void> {
  await db
    .update(telegramGroups)
    .set({
      documentEncrypted: sealStoreRow(key, revised, groupContext(group.connectionId, group.groupId)),
      ...(options.stamp ? { changedXid: CURRENT_TRANSACTION } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(telegramGroups.connectionId, group.connectionId), eq(telegramGroups.id, group.groupId)));
}

/** A group's current chat id: the smallest of its aliases — its supergroup's, when it has one. */
async function currentChatIdOf(db: DbExecutor, connectionId: string, groupId: string): Promise<number> {
  const rows = await db
    .select({ chatId: min(telegramChatIds.chatId) })
    .from(telegramChatIds)
    .where(and(eq(telegramChatIds.connectionId, connectionId), eq(telegramChatIds.groupId, groupId)));
  const chatId = rows[0]?.chatId;
  if (chatId === undefined || chatId === null) throw new Error("a group this delivery found has no chat id alias");
  return Number(chatId);
}

/** Where a group's document is sealed: bound to its Connection and its own id, never its chat. */
function groupContext(connectionId: string, groupId: string): StoreRowContext {
  return { connectionId, row: "telegram-group", groupId };
}

/** The read's adapter. Not exported: its only door is `openForReading`. */
class BoundReader implements ReceivedStore {
  readonly #db: DbExecutor;
  readonly #scope: VaultScope;
  readonly #connectionId: string;
  readonly #unwrap: () => Promise<Uint8Array>;
  readonly #gate: (tx: DbExecutor, botLock: GateBotLock) => Promise<TelegramGateWriter | undefined>;
  #key: Promise<Uint8Array> | undefined;

  constructor(
    db: DbExecutor,
    scope: VaultScope,
    connectionId: string,
    doors: {
      readonly unwrap: () => Promise<Uint8Array>;
      readonly gate: (tx: DbExecutor, botLock: GateBotLock) => Promise<TelegramGateWriter | undefined>;
    },
  ) {
    this.#db = db;
    this.#scope = scope;
    this.#connectionId = connectionId;
    this.#unwrap = doors.unwrap;
    this.#gate = doors.gate;
  }

  /**
   * ⚠⚠ **The horizon and the changed days, in one statement**. Every CTE of one
   * statement shares one snapshot, which is the whole point: the horizon is the oldest transaction
   * still running *as this snapshot saw it*, so every row below it is visible here. Always one row,
   * so the horizon exists when nothing changed. A row at or above the horizon that was already
   * visible renders again next time with identical bytes, which bump nothing. **Unheld rows only**: a
   * held row changes no day until its release re-stamps it.
   */
  async changes(cursor: string | undefined, page?: ReceivedChangesPage): Promise<ReceivedChangeSet> {
    if (cursor !== undefined && !/^\d+$/.test(cursor)) {
      throw new TypeError("a received-content cursor is a decimal transaction id");
    }
    if (page !== undefined && (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > 500 ||
        (page.horizon !== undefined && !/^\d+$/.test(page.horizon)) ||
        (page.scanCeiling !== undefined && !/^\d+$/.test(page.scanCeiling)) ||
        (page.after !== undefined && (page.horizon === undefined || page.scanCeiling === undefined || !/^\d+$/.test(page.after.firstChange) || !Number.isSafeInteger(page.after.fileKey) ||
          (page.after.topicId !== null && !Number.isSafeInteger(page.after.topicId)) || !/^\d{4}-\d{2}-\d{2}$/.test(page.after.day))))) {
      throw new TypeError("a received-content page requires a limit from 1 to 500 and valid horizon/keyset markers");
    }
    const since = cursor ?? "0";
    const horizon = page?.horizon === undefined ? sql`pg_snapshot_xmin(pg_current_snapshot())` :
      sql`least(${page.horizon}::bigint, pg_snapshot_xmin(pg_current_snapshot())::text::bigint)`;
    const scanCeiling = page?.scanCeiling === undefined ? sql`pg_snapshot_xmax(pg_current_snapshot())` :
      sql`least(${page.scanCeiling}::bigint, pg_snapshot_xmax(pg_current_snapshot())::text::bigint)`;
    const after = page?.after;
    const keyset = after === undefined ? sql`true` : sql`(d.first_change, d.file_key, coalesce(d.topic_id, -1), d.day) >
      (${after.firstChange}::bigint, ${after.fileKey}::bigint, ${after.topicId ?? -1}::integer, ${after.day}::date)`;
    // ⚠ One changed day per *conversation*: a forum's row with no topic is General's, so General's two
    // shapes are one day and never two objects.
    const result = await this.#db.execute<{
      horizon: string;
      scan_ceiling: string;
      file_key: string | null;
      topic_id: number | null;
      day: string | null;
      first_change: string | null;
    }>(sql`
      with h as (select (${horizon})::text as horizon, (${scanCeiling})::text as scan_ceiling),
           days as (
             select g.file_key, ${CONVERSATION_TOPIC} as topic_id, m.day, min(m.changed_xid) as first_change
               from telegram_messages m
               join telegram_groups g on g.connection_id = m.connection_id and g.id = m.group_id
               join connections on connections.id = m.connection_id
              where m.connection_id = ${this.#connectionId}
                and ${ownedByVault(connections, this.#scope)}
                and not m.held
                and m.changed_xid >= ${since}::bigint
                ${page === undefined ? sql`` : sql`and m.changed_xid < (select scan_ceiling::bigint from h)`}
              group by 1, 2, 3),
           selected as (select d.* from days d where ${keyset}
             order by d.first_change, d.file_key, d.topic_id nulls first, d.day
             ${page === undefined ? sql`` : sql`limit ${page.limit + 1}`})
      select h.horizon, h.scan_ceiling, d.file_key::text as file_key, d.topic_id, d.day::text as day, d.first_change::text as first_change
        from h left join selected d on true
       order by d.first_change, d.file_key, d.topic_id nulls first, d.day`);

    const [first] = result.rows;
    if (first === undefined) throw new Error("the change-set statement answered no row, and it always answers one");
    const days: ReceivedDayChange[] = [];
    for (const row of result.rows) {
      if (row.file_key === null || row.day === null || row.first_change === null) continue;
      days.push({ fileKey: Number(row.file_key), topicId: row.topic_id, day: row.day, firstChange: row.first_change });
    }
    const bounds = { horizon: first.horizon, ...(page === undefined ? {} : { scanCeiling: first.scan_ceiling }) };
    if (page !== undefined && days.length > page.limit) {
      days.pop();
      return { ...bounds, days, next: days[days.length - 1]! };
    }
    return { ...bounds, days };
  }

  async day(ref: ReceivedDayRef): Promise<ReceivedDay | null> {
    const rows = await dayRows(this.#db, this.#scope, this.#connectionId, ref);
    const group = rows[0];
    const snapshotRevision = dayRevision(rows);
    if (group === undefined || snapshotRevision === null) return null;
    const key = await this.#dataKey();
    return {
      ...ref,
      snapshotRevision,
      groupDocument: openOrNull(key, group.groupSealed, {
        connectionId: this.#connectionId,
        row: "telegram-group",
        groupId: group.groupId,
      }),
      messages: rows.map((row) => this.#message(key, row)),
    };
  }

  async familyWitnesses(familyKey: string, limit: number): Promise<readonly ReceivedFamilyWitness[]> {
    if (!/^[a-f0-9]{64}$/.test(familyKey) || !Number.isInteger(limit) || limit < 1 || limit > 32) {
      throw new TypeError("a received family lookup requires a SHA-256 key and a limit from 1 to 32");
    }
    return this.#witnesses(and(eq(telegramMessages.familyKey, familyKey), not(isNull(telegramMessages.familyKey)))!, limit);
  }

  async occurrenceWitness(chatId: number, messageId: number): Promise<ReceivedFamilyWitness | null> {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || messageId < 1) {
      throw new TypeError("a received occurrence lookup requires safe integer chat and message ids");
    }
    return (await this.#witnesses(and(eq(telegramMessages.chatId, chatId), eq(telegramMessages.messageId, messageId))!, 1))[0] ?? null;
  }

  async #witnesses(predicate: SQL, limit: number): Promise<readonly ReceivedFamilyWitness[]> {
    const rows = await this.#db
      .select({
        fileKey: telegramGroups.fileKey,
        topicId: conversationTopic(telegramMessages.topicId, telegramMessages.inForum).mapWith(Number),
        day: telegramMessages.day,
        chatId: telegramMessages.chatId,
        messageId: telegramMessages.messageId,
        sentAt: telegramMessages.sentAt,
        editedAt: telegramMessages.editedAt,
        kind: telegramMessages.kind,
        sealed: telegramMessages.documentEncrypted,
      })
      .from(telegramMessages)
      .innerJoin(telegramGroups, and(eq(telegramGroups.id, telegramMessages.groupId), eq(telegramGroups.connectionId, telegramMessages.connectionId)))
      .innerJoin(connections, eq(connections.id, telegramMessages.connectionId))
      .where(and(
        eq(telegramMessages.connectionId, this.#connectionId), ownedByVault(connections, this.#scope),
        predicate, eq(telegramMessages.held, false),
      ))
      .orderBy(asc(telegramMessages.chatId), asc(telegramMessages.messageId))
      .limit(limit);
    if (rows.length === 0) return [];
    const key = await this.#dataKey();
    return rows.map((row) => ({ fileKey: row.fileKey, topicId: row.topicId, day: row.day, message: this.#message(key, row) }));
  }

  #message(key: Uint8Array, row: { chatId: number; messageId: number; sentAt: Date; editedAt: Date | null; kind: TelegramMessageKind; sealed: Uint8Array }): ReceivedMessage {
    return {
      chatId: row.chatId,
      messageId: row.messageId,
      sentAt: row.sentAt,
      editedAt: row.editedAt,
      kind: row.kind,
      document: openOrNull(key, row.sealed, { connectionId: this.#connectionId, row: "telegram-message", chatId: row.chatId, messageId: row.messageId }),
    };
  }

  async botProfile(): Promise<ReceivedBotProfile> {
    const rows = await this.#db
      .select({ botId: telegramBots.botId, botUsername: telegramBots.botUsername })
      .from(telegramBots)
      .innerJoin(connections, eq(connections.id, telegramBots.connectionId))
      .where(and(eq(telegramBots.connectionId, this.#connectionId), ownedByVault(connections, this.#scope)))
      .limit(1);
    const bot = rows[0];
    if (!bot) throw new StoreDecryptionError(this.#connectionId);
    return { botId: bot.botId, botUsername: bot.botUsername };
  }

  /**
   * ⚠⚠ **The groups the README may name, and nothing else**: a group with at
   * least one **unheld** message — one a day file renders. A group the store only *knows* —
   * every message held, or refused and its held messages deleted — is filtered out here, in the
   * statement, so its sealed title is never even opened for a read.
   */
  async roster(): Promise<ReceivedRoster> {
    const groups = await this.#db
      .select({ id: telegramGroups.id, fileKey: telegramGroups.fileKey, sealed: telegramGroups.documentEncrypted })
      .from(telegramGroups)
      .innerJoin(connections, eq(connections.id, telegramGroups.connectionId))
      .where(
        and(
          eq(telegramGroups.connectionId, this.#connectionId),
          ownedByVault(connections, this.#scope),
          exists(
            this.#db
              .select({ one: sql`1` })
              .from(telegramMessages)
              .where(
                and(
                  eq(telegramMessages.connectionId, telegramGroups.connectionId),
                  eq(telegramMessages.groupId, telegramGroups.id),
                  eq(telegramMessages.held, false),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(telegramGroups.fileKey));
    if (groups.length === 0) return { groups: [] };

    const aliases = await this.#db
      .select({ groupId: telegramChatIds.groupId, chatId: telegramChatIds.chatId, linkedBy: telegramChatIds.linkedBy })
      .from(telegramChatIds)
      .innerJoin(connections, eq(connections.id, telegramChatIds.connectionId))
      .where(
        and(
          eq(telegramChatIds.connectionId, this.#connectionId),
          ownedByVault(connections, this.#scope),
          inArray(
            telegramChatIds.groupId,
            groups.map((group) => group.id),
          ),
        ),
      )
      .orderBy(asc(telegramChatIds.chatId));
    // Every forum topic a day file renders, by its conversation — General's for a forum's rows with no
    // topic — from **unheld rows only**, as the group filter above: a topic named only by
    // held messages is in no file yet. ⚠ Its two conditions are written exactly as the partial index
    // `telegram_messages_unheld_topics_idx` states them, so the planner reads the index alone and never
    // scans a group's plain rows [`telegram-store.table.ts`].
    const topics = await this.#db.execute<{ group_id: string; topic_id: number }>(sql`
      select distinct m.group_id, ${CONVERSATION_TOPIC} as topic_id
        from telegram_messages m
        join connections on connections.id = m.connection_id
       where m.connection_id = ${this.#connectionId}
         and ${ownedByVault(connections, this.#scope)}
         and not m.held
         and ${CONVERSATION_TOPIC} is not null
       order by 2`);
    const key = await this.#dataKey();
    return {
      groups: groups.map((group) => ({
        fileKey: group.fileKey,
        groupDocument: openOrNull(key, group.sealed, {
          connectionId: this.#connectionId,
          row: "telegram-group",
          groupId: group.id,
        }),
        chatIds: aliases
          .filter((alias) => alias.groupId === group.id)
          .map((alias) => ({ chatId: alias.chatId, linkedBy: alias.linkedBy })),
        topicIds: topics.rows.filter((topic) => topic.group_id === group.id).map((topic) => topic.topic_id),
      })),
    };
  }

  /**
   * **What the read's health pair learned, on the bot row**. One short
   * transaction in the house lock order — the Connection **for share**, where it may still receive,
   * then the bot row — so it waits behind a disconnect's for-update and then writes nothing, and it
   * never writes the Connection row. Nothing here is sealed: none of it is anything a person wrote.
   */
  async recordBotHealth(health: ReceivedBotHealth): Promise<void> {
    await this.#db.transaction(async (tx) => {
      const locked = await tx
        .select({ id: connections.id })
        .from(connections)
        .where(
          and(
            ownedByVault(connections, this.#scope),
            eq(connections.id, this.#connectionId),
            inArray(connections.state, RECEIVING_STATES),
          ),
        )
        .limit(1)
        .for("share");
      if (!locked[0]) return;

      const at = new Date();
      await tx
        .update(telegramBots)
        .set({
          botUsername: health.botUsername,
          canReadAllGroupMessages: health.canReadAllGroupMessages,
          canJoinGroups: health.canJoinGroups,
          pendingUpdateCount: health.pendingUpdateCount,
          lastWebhookErrorAt: health.lastWebhookErrorAt,
          lastWebhookErrorMessage: health.lastWebhookErrorMessage,
          healthCheckedAt: at,
          updatedAt: at,
        })
        .where(eq(telegramBots.connectionId, this.#connectionId));
    });
  }

  /**
   * ⚠⚠ **The owner gate, loaded for a read's gate pass**: the bot row's switch and
   * pairing, then every group of the bot with its gate columns. Two plain reads, no lock: every write the
   * pass makes compares against what they answered.
   *
   * *Activity* is derived from the store, never bumped per delivery: a message row created
   * after the time — held or not — or a newer bot-status time. It is asked only where a rule reads it (a
   * `pending` group's last attempt, a `collecting` group's last check), down the (group, day) index from
   * two days before the time: a message created after it was sent at most a day earlier, the longest
   * Telegram keeps an update. The paired account and a pending group's document (who added the bot) are
   * opened here, the one opener; nothing else sealed is.
   */
  async gatePass(): Promise<ReceivedGatePass> {
    const bots = await this.#db
      .select({ gateOn: telegramBots.gateOn, pairedAt: telegramBots.pairedAt, sealed: telegramBots.pairedAccountEncrypted })
      .from(telegramBots)
      .innerJoin(connections, eq(connections.id, telegramBots.connectionId))
      .where(and(eq(telegramBots.connectionId, this.#connectionId), ownedByVault(connections, this.#scope)))
      .limit(1);
    const bot = bots[0];
    if (!bot) throw new StoreDecryptionError(this.#connectionId);

    const activeSince = (since: AnyColumn): SQL<boolean> => sql<boolean>`(
      coalesce(${telegramGroups.botStatusAt} > ${since}, false)
      or exists (
        select 1 from ${telegramMessages} m
         where m.connection_id = ${telegramGroups.connectionId}
           and m.group_id = ${telegramGroups.id}
           and m.day >= ((${since} at time zone 'UTC') - interval '2 days')::date
           and m.created_at > ${since}))`;
    const rows = await this.#db
      .select({
        groupId: telegramGroups.id,
        linkWaitUntil: telegramGroups.linkWaitUntil,
        admission: telegramGroups.admission,
        reason: telegramGroups.admissionReason,
        admissionAt: telegramGroups.admissionAt,
        gateCheckedAt: telegramGroups.gateCheckedAt,
        gateAttemptAt: telegramGroups.gateAttemptAt,
        botStatus: telegramGroups.botStatus,
        leaveOutcome: telegramGroups.leaveOutcome,
        leaveAttemptAt: telegramGroups.leaveAttemptAt,
        currentChatId: sql<string>`(select min(c.chat_id) from ${telegramChatIds} c
                                     where c.connection_id = ${telegramGroups.connectionId} and c.group_id = ${telegramGroups.id})::text`,
        activeSinceAttempt: sql<boolean>`case when ${telegramGroups.admission} = 'pending' and ${telegramGroups.gateAttemptAt} is not null
                                              then ${activeSince(telegramGroups.gateAttemptAt)} else false end`,
        activeSinceCheck: sql<boolean>`case when ${telegramGroups.admission} = 'collecting' and ${telegramGroups.gateCheckedAt} is not null
                                            then ${activeSince(telegramGroups.gateCheckedAt)} else false end`,
        pendingDocument: sql<Uint8Array | null>`case when ${telegramGroups.admission} = 'pending' then ${telegramGroups.documentEncrypted} end`,
      })
      .from(telegramGroups)
      .innerJoin(connections, eq(connections.id, telegramGroups.connectionId))
      .where(and(eq(telegramGroups.connectionId, this.#connectionId), ownedByVault(connections, this.#scope)))
      .orderBy(asc(telegramGroups.fileKey));

    const needsKey = bot.sealed !== null || rows.some((row) => row.pendingDocument !== null);
    const key = needsKey ? await this.#dataKey() : undefined;
    const open = (sealed: Uint8Array | null, context: StoreRowContext): string | null =>
      sealed === null || key === undefined ? null : openOrNull(key, sealed, context);
    const groups: ReceivedGateGroup[] = rows.flatMap(({ pendingDocument, currentChatId, ...row }) =>
      // A group has an alias from the statement that created it; one with none is gone mid-read.
      currentChatId === null
        ? []
        : [
            {
              ...row,
              currentChatId: Number(currentChatId),
              groupDocument: open(pendingDocument, groupContext(this.#connectionId, row.groupId)),
            },
          ],
    );
    return {
      gateOn: bot.gateOn,
      pairedAt: bot.pairedAt,
      pairedAccount: open(bot.sealed, pairedAccountContext(this.#connectionId)),
      groups,
    };
  }

  settleGate(
    groupId: string,
    loaded: ReceivedGateSnapshot,
    bot: GateBotFacts,
    verdict: GateAnswer,
  ): Promise<boolean> {
    return this.#inGate("share", false, (gate) => gate.settleGate(groupId, loaded, bot, verdict));
  }

  recordLeave(groupId: string, refusedAt: Date, outcome: TelegramLeaveOutcome, at: Date): Promise<boolean> {
    return this.#inGate("share", false, (gate) => gate.recordLeave(groupId, refusedAt, outcome, at));
  }

  linkMigration(groupId: string, link: MigrationLink): Promise<{ readonly sameGroup: boolean }> {
    return this.#inGate("update", { sameGroup: false }, (gate) => gate.linkMigration(groupId, link));
  }

  endMigrationWaits(at: Date): Promise<number> {
    return this.#inGate("share", 0, (gate) => gate.endMigrationWaits(at));
  }

  /** One short transaction through the owner gate's door; `gone` when the Connection no longer receives. */
  #inGate<T>(botLock: GateBotLock, gone: T, write: (gate: TelegramGateWriter) => Promise<T>): Promise<T> {
    return this.#db.transaction(async (tx) => {
      const gate = await this.#gate(tx, botLock);
      return gate === undefined ? gone : write(gate);
    });
  }

  /** Once per adapter: a read or a prepare job unwraps the key one time, however many days it opens. */
  #dataKey(): Promise<Uint8Array> {
    this.#key ??= this.#unwrap();
    return this.#key;
  }
}

/** Where the paired account is sealed: one per bot row, so bound to the Connection alone. */
function pairedAccountContext(connectionId: string): StoreRowContext {
  return { connectionId, row: "telegram-paired-account" };
}

/**
 * ⚠ **A row's conversation — the one rule**: the
 * row's topic; or General, topic 1, for a forum's row with none; or `null`, the group's plain days — a
 * row with no topic outside a forum, so a group that turned topics on keeps its earlier days where they
 * were. The change set groups by it, a day's read filters by it, and the roster lists its topics by it.
 */
function conversationTopic(topicId: SQL | AnyColumn, inForum: SQL | AnyColumn): SQL {
  return sql`coalesce(${topicId}, case when ${inForum} then ${sql.raw(String(GENERAL_TOPIC_ID))} end)`;
}

/** {@link conversationTopic} in the raw statements, whose messages table is `m`. */
const CONVERSATION_TOPIC = conversationTopic(sql.raw("m.topic_id"), sql.raw("m.in_forum"));

/**
 * **The rows of one conversation** — {@link conversationTopic} as a filter, so **General is topic 1's
 * rows or a forum's rows with no topic** (*To 04*) by the same rule that made the change set's day.
 */
function inConversation(topicId: number | null): SQL {
  return sql`${conversationTopic(telegramMessages.topicId, telegramMessages.inForum)} is not distinct from ${topicId}::integer`;
}

/** **One row that will not open is `null`** — the rest of its day is fine. */
function openOrNull(key: Uint8Array, sealed: Uint8Array, context: StoreRowContext): string | null {
  try {
    return openStoreRow(key, sealed, context);
  } catch (error) {
    if (error instanceof StoreDecryptionError) return null;
    throw error;
  }
}

/** A single statement captures every render input, including group migration/title and bot placement. */
function dayRows(db: DbExecutor, scope: VaultScope, connectionId: string, ref: ReceivedDayRef) {
  return db.select({
    groupId: telegramGroups.id,
    groupSealed: telegramGroups.documentEncrypted,
    botUsername: telegramBots.botUsername,
    chatId: telegramMessages.chatId,
    messageId: telegramMessages.messageId,
    sentAt: telegramMessages.sentAt,
    editedAt: telegramMessages.editedAt,
    kind: telegramMessages.kind,
    sealed: telegramMessages.documentEncrypted,
  }).from(telegramMessages)
    .innerJoin(telegramGroups, and(eq(telegramGroups.id, telegramMessages.groupId), eq(telegramGroups.connectionId, telegramMessages.connectionId)))
    .innerJoin(telegramBots, eq(telegramBots.connectionId, telegramMessages.connectionId))
    .innerJoin(connections, eq(connections.id, telegramMessages.connectionId))
    .where(and(eq(telegramMessages.connectionId, connectionId), ownedByVault(connections, scope),
      eq(telegramGroups.fileKey, ref.fileKey), eq(telegramMessages.day, ref.day), inConversation(ref.topicId), eq(telegramMessages.held, false)))
    .orderBy(asc(telegramMessages.sentAt), asc(telegramMessages.messageId), asc(telegramMessages.chatId));
}

function dayRevision(rows: Awaited<ReturnType<typeof dayRows>>): string | null {
  const first = rows[0];
  if (first === undefined) return null;
  const hash = createHash("sha256").update(JSON.stringify([first.groupId, Buffer.from(first.groupSealed).toString("hex"), first.botUsername]));
  for (const row of rows) hash.update(JSON.stringify([
    row.chatId, row.messageId, row.sentAt.toISOString(), row.editedAt?.toISOString() ?? null,
    row.kind, Buffer.from(row.sealed).toString("hex"),
  ]));
  return hash.digest("hex");
}
