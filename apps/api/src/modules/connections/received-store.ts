import type {
  TelegramAdmission,
  TelegramAdmissionReason,
  TelegramHeldMessages,
  TelegramLeaveOutcome,
  TelegramLinkKind,
  TelegramMemberStatus,
  TelegramMessageKind,
} from "./telegram-store.table.js";

/**
 * **The received-content adapter: what a `pushOnly` Source's Extractor reads its own store through**.
 *
 *  Declared here, in Connections, beside the store it reads,
 * so `source-session.ts` imports the type and Connections imports nothing from Ingestion. The runtime
 * attaches it **only for a plugin whose enumeration is `pushOnly`**, bound to the session's Connection
 * and Vault scope, and never to a route session.
 *
 * ⚠ **A closed list, and adding a member is a reviewed change.** Every member returns plain data —
 * numbers, strings, dates and opened documents as strings — and no repository, transaction, row class
 * or key, so `test/extractor-cannot-reach-a-secret.test.ts`'s type walk passes over it unchanged. Its
 * members, as the spec lists them, arrive with their tickets: recording the bot's health (22), the
 * read's gate pass — its load, its compare-and-set answer, a leave's outcome, a `ChatMigrated` link (30,
 * each through the owner gate's own writes, as the webhook's check writes them) — and ending passed
 * migration waits (38). The free signals (27) are the webhook's, and write through its own store
 * transaction, not through this adapter.
 *
 * Every statement is Vault-scoped and bound to the adapter's Connection: an adapter opened for one
 * Connection reads none of another's rows, in another Vault or in the same one.
 *
 * ## Failures
 *
 * - The database failing is {@link ReceivedStoreUnavailable}, carrying the SQLSTATE only.
 * - The Connection's data key failing to open is `StoreDecryptionError`.
 * - **One row** that will not open is answered as `null` in its place — the rest of the day is fine.
 */
export interface ReceivedStore {
  /**
   * ⚠⚠ **What changed since a cursor, and the horizon to record next — one statement**. One snapshot is the point: a horizon read in a later statement would let a
   * transaction committing in between land below it unseen. `undefined` reads from the beginning.
   * Bounded pages pin the first scan ceiling and safe horizon, retaining the original cursor until every page has landed.
   */
  changes(cursor: string | undefined, page?: ReceivedChangesPage): Promise<ReceivedChangeSet>;
  /**
   * One conversation-day's **unheld** messages, oldest first, opened, with its group's document. `null`
   * if it has none — a day whose every message is held is no day yet.
   */
  day(ref: ReceivedDayRef): Promise<ReceivedDay | null>;
  /** At most 32 current unheld witnesses, looked up without opening unrelated messages. */
  familyWitnesses(familyKey: string, limit: number): Promise<readonly ReceivedFamilyWitness[]>;
  /** The current unheld occurrence and its day, including one whose attachment was removed. */
  occurrenceWitness(chatId: number, messageId: number): Promise<ReceivedFamilyWitness | null>;
  /** The bot as stored: what every path and link is built from, with no call to the provider. */
  botProfile(): Promise<ReceivedBotProfile>;
  /**
   * ⚠⚠ **The roster: every group with at least one message a day file renders**, its document opened
   * and every chat id it has had. What the README maps — so a group
   * the Vault may not know about (refused, or every message still held) is **not in it**, and its
   * title never leaves the store. In no order a caller may rely on: the README orders its own rows.
   */
  roster(): Promise<ReceivedRoster>;
  /**
   * ⚠ **The one write a read makes before it renders: what the health pair learned about the bot**
   *  — `getMe`'s username and two flags,
   * `getWebhookInfo`'s delivery facts, stamped with when. The username is what every path and link is
   * built from, so recording it before the change set is what makes a pass and a later prepare render
   * the same path.
   *
   * One short transaction: the Connection taken **for share** where it may still receive, then the bot
   * row. It writes nothing to a Connection that was disconnected meanwhile, and never the Connection
   * row itself.
   */
  recordBotHealth(health: ReceivedBotHealth): Promise<void>;
  /**
   * ⚠⚠ **The owner gate as a read's gate pass needs it**  — the switch, the pairing
   * (the paired account opened) and every group of the bot with its gate columns, its current chat id and
   * whether it was active since its last attempt and its last check. One read, no lock: every write the
   * pass makes is compare-and-set on what this answered.
   */
  gatePass(): Promise<ReceivedGatePass>;
  /**
   * ⚠⚠ **Writes one answer of the gate pass, compare-and-set**. One short transaction in the house lock order — the
   * Connection for share where it may still receive, the bot row for share, the group for update — that
   * writes the verdict only while the switch and the pairing are still `bot` and the group's gate columns
   * are still `loaded`. When the group moved meanwhile (a signal, the webhook's own check) only
   * `attemptAt`, when given, is recorded — and only where the attempt time is still the loaded one, so a
   * check the webhook claimed meanwhile keeps its claim. When the switch or the pairing moved, nothing is
   * written. Answers whether the verdict was written.
   */
  settleGate(groupId: string, loaded: ReceivedGateSnapshot, bot: GateBotFacts, answer: GateAnswer): Promise<boolean>;
  /**
   * **Records how a refused group's leave went** — the owner gate's own write, as the webhook's check
   * records it (`TelegramGateWriter.recordLeave`): only while the group is still the refusal the leave
   * followed. Answers whether it wrote.
   */
  recordLeave(groupId: string, refusedAt: Date, outcome: TelegramLeaveOutcome, at: Date): Promise<boolean>;
  /**
   * **Records the link a `ChatMigrated` answer names** — the one link method the webhook's service messages
   * and check use too (`TelegramGateWriter.linkMigration`), under the bot row's update lock: an attach, a
   * fold of a new group that never rendered, a split with one that did, or nothing when already
   * linked. Answers whether the new id now names `groupId`, the group the call was about — `false` for a
   * split, and also when the Connection no longer receives.
   */
  linkMigration(groupId: string, link: MigrationLink): Promise<{ readonly sameGroup: boolean }>;
  /**
   * ⚠⚠ **Ends every migration wait whose deadline is at or before `at`**
   * — the read's gate pass, before anything else it does, so each such group is judged normally in the
   * same pass. One short transaction in the house lock order (the Connection for share, the bot row for
   * share — so no link writer runs meanwhile — the groups for update by id): each deadline cleared and, for
   * a `collecting` group, its held messages released, so they render in this read. Answers how many ended.
   */
  endMigrationWaits(at: Date): Promise<number>;
}

/**
 * ⚠ **A migration link, as its one repository method takes it**: a basic group's chat id and the supergroup's it became, how the link was learned, and when.
 */
export interface MigrationLink {
  readonly oldChatId: number;
  readonly newChatId: number;
  readonly linkedBy: Exclude<TelegramLinkKind, "first_seen">;
  /**
   * Or `null` for a `ChatMigrated`, which has none and touches no status.
   */
  readonly at: Date | null;
  /**
   * **What the link writes into the group documents** — the Source's to decide, since the store moves
   * documents as opaque strings: the migration record when the link is new, and the fold's
   * merge. Each answers the document to seal, or `null` for *nothing to write*.
   */
  readonly documents: MigrationDocuments;
}

export interface MigrationDocuments {
  /** The surviving group's document once the link is new: its migration record written in. */
  linked(opened: string | null): string | null;
  /** The old group's document after a fold, taking from the one folded into it (its newer title, its topics). */
  folded(survivor: string | null, folded: string | null): string | null;
  /**
   * One of a **split** pair's documents: the migration record and the other group's file key —
   * `continuedUnderKey` on the old group, `continuesKey` on the new one.
   */
  split(opened: string | null, side: SplitSide): string | null;
}

/**
 * **Which side of a split a group is**: the old group, whose later messages are under the new
 * group's key, or the new group, which continues the old one's key — each naming the other's file key, signed.
 */
export type SplitSide = { readonly continuedUnderKey: number } | { readonly continuesKey: number };

/** The switch and the pairing, as a gate write was judged against them — compared again under the bot row's lock. */
export interface GateBotFacts {
  readonly gateOn: boolean;
  readonly pairedAt: Date | null;
}

/**
 * **A verdict's write on a group row** — each member present only when it changes. `clearLeaveAndAttempts` clears the leave outcome and every attempt time (a re-add is a new
 * fact.
 */
export interface GroupGateWrite {
  readonly admission?: {
    readonly admission: TelegramAdmission;
    readonly reason: TelegramAdmissionReason;
    readonly at: Date | null;
  };
  readonly gateCheckedAt?: Date | null;
  /** The attempt a call made — the read's gate pass records its own; the webhook's claim wrote its. */
  readonly gateAttemptAt?: Date;
  readonly botStatus?: { readonly status: TelegramMemberStatus; readonly at: Date };
  readonly clearLeaveAndAttempts?: true;
}

/**
 * **A verdict, as the owner gate writes it** — the webhook's first check (29) and the read's gate pass (30)
 * alike: the columns, the held messages, the sealed evidence.
 */
export interface VerdictWrite {
  readonly write: GroupGateWrite;
  /**
   * The held messages, in the same transaction: released (unheld and re-stamped) when collected, deleted
   * when refused — never rendered, so no rendered row is lost — kept otherwise.
   */
  readonly held: TelegramHeldMessages;
  /** The evidence into the sealed group document, unstamped — `null` or the same value is nothing to write. */
  readonly revise: (opened: string | null) => string | null;
}

/** **One answer of the read's gate pass**: its verdict, and the attempt its call made — `null` for no call. */
export interface GateAnswer extends VerdictWrite {
  readonly attemptAt: Date | null;
}

/** The gate columns a gate-pass write compares against. */
export interface ReceivedGateSnapshot {
  readonly admission: TelegramAdmission;
  readonly reason: TelegramAdmissionReason;
  readonly admissionAt: Date | null;
  readonly gateCheckedAt: Date | null;
  readonly gateAttemptAt: Date | null;
}

/** What {@link ReceivedStore.gatePass} answers. */
export interface ReceivedGatePass {
  /** The switch *Collect only groups I'm in*. */
  readonly gateOn: boolean;
  readonly pairedAt: Date | null;
  /** The paired account's document, opened — `null` when unpaired, or when it would not open. */
  readonly pairedAccount: string | null;
  readonly groups: readonly ReceivedGateGroup[];
}

/** One group, as the gate pass loads it. */
export interface ReceivedGateGroup extends ReceivedGateSnapshot {
  /** The store's own id for the group, handed back with every write. Never shown, never logged. */
  readonly groupId: string;
  /** The group's current chat id — its supergroup's when it has one. */
  readonly currentChatId: number;
  /**
   * **The group's migration wait**: its deadline while it waits for a link, `null` once it does not. The pass ends passed ones first, so a group loaded with one set still waits.
   */
  readonly linkWaitUntil: Date | null;
  readonly botStatus: TelegramMemberStatus | null;
  readonly leaveOutcome: TelegramLeaveOutcome | null;
  readonly leaveAttemptAt: Date | null;
  /**
   * *Activity* since the last attempt, for a `pending` group with one: a message row created after it (held
   * or not), or a newer bot-status time. `false` for every other group.
   */
  readonly activeSinceAttempt: boolean;
  /** The same since the last membership evidence, for a `collecting` group with one; `false` otherwise. */
  readonly activeSinceCheck: boolean;
  /** The group's document, opened — only for a `pending` group (who added the bot); `null` otherwise. */
  readonly groupDocument: string | null;
}

/** What a read's health pair learned about the bot and its delivery. */
export interface ReceivedBotHealth {
  /** `getMe`'s username: refreshed by every read, so a rename in @BotFather reaches the next paths. */
  readonly botUsername: string;
  /** `getMe.can_read_all_group_messages` — `false` is privacy mode on. `null` when Telegram omitted it. */
  readonly canReadAllGroupMessages: boolean | null;
  /** `getMe.can_join_groups` — *Allow Groups*. `null` when Telegram omitted it. */
  readonly canJoinGroups: boolean | null;
  /** `getWebhookInfo.pending_update_count`. */
  readonly pendingUpdateCount: number | null;
  /** `getWebhookInfo.last_error_date`, as a time. */
  readonly lastWebhookErrorAt: Date | null;
  /** `getWebhookInfo.last_error_message`, Telegram's own sentence, clipped. */
  readonly lastWebhookErrorMessage: string | null;
}

export interface ReceivedRoster {
  readonly groups: readonly ReceivedRosterGroup[];
}

export interface ReceivedRosterGroup {
  /** The group's permanent key: its first chat id, signed. */
  readonly fileKey: number;
  /** The group's sealed document, opened — or `null` when it would not open. */
  readonly groupDocument: string | null;
  /**
   * Every chat id the group has had, signed, its key's included — each with how it came to name the group,
   * so the README can say which became a supergroup.
   */
  readonly chatIds: readonly ReceivedChatId[];
  /**
   * Every forum topic a day file of the group renders, by id — {@link GENERAL_TOPIC_ID} for a forum's
   * messages with no topic too. Empty for a group that never had topics.
   */
  readonly topicIds: readonly number[];
}

/** One chat id of a group, and how it came to name it: `first_seen`, or the migration link that attached it. */
export interface ReceivedChatId {
  readonly chatId: number;
  readonly linkedBy: TelegramLinkKind;
}

/** A bounded scan pins its initial safe horizon until every page has landed durably. */
export interface ReceivedChangesPage {
  readonly limit: number;
  readonly horizon?: string;
  /** Finite visible scan ceiling, distinct from the safe advancement horizon. */
  readonly scanCeiling?: string;
  readonly after?: ReceivedDayChange;
}

export interface ReceivedChangeSet {
  /** Paged scans include the fixed visibility ceiling to resume, never an advancement cursor. */
  readonly scanCeiling?: string;
  /** Last returned key when more days remain; keep cursor and horizon pinned while resuming. */
  readonly next?: ReceivedDayChange;
  /**
   * The oldest transaction still running when a scan started, as a decimal. A paged scan keeps this
   * horizon fixed; it is safe to record as cursor only after every page has landed durably.
   */
  readonly horizon: string;
  /**
   * Every conversation-day with a changed message, ordered by its first change marker, then key, then
   * topic (a group's plain days first), then date.
   */
  readonly days: readonly ReceivedDayChange[];
}

/**
 * **General: the forum topic a forum's messages with no topic belong to**. A
 * row's conversation is its `topic_id`, or this one for a forum row that has none, or the group's plain
 * days for a row that is neither.
 */
export const GENERAL_TOPIC_ID = 1;

/** One conversation-day: a group's plain days, or one of a forum's topics, on one UTC date. */
export interface ReceivedDayRef {
  /** The group's permanent key: its first chat id, signed. */
  readonly fileKey: number;
  /**
   * The conversation: `null` for a group's plain days (a group without topics, or before it turned
   * them on), a topic id for a forum topic's — {@link GENERAL_TOPIC_ID} holding a forum's rows with no
   * topic as well as topic 1's.
   */
  readonly topicId: number | null;
  /** The UTC date, `yyyy-mm-dd`. */
  readonly day: string;
}

export interface ReceivedDayChange extends ReceivedDayRef {
  /** The lowest change marker among the day's changed rows, as a decimal. What a bounded pass cuts on. */
  readonly firstChange: string;
}

/** An exact receiving occurrence, used only by Runtime's transaction-bound validators. */
export interface ReceivedOccurrence {
  readonly chatId: number;
  readonly messageId: number;
  readonly familyKey: string | null;
}

export interface ReceivedFamilyWitness extends ReceivedDayRef {
  readonly message: ReceivedMessage;
}

export interface ReceivedDay extends ReceivedDayRef {
  /** Digest of the exact sealed render inputs, checked under the receiving Connection lock. */
  readonly snapshotRevision: string;
  /** The group's sealed document, opened — or `null` when it would not open. */
  readonly groupDocument: string | null;
  /** Oldest first by (sent time, message id, chat id): a total order, so arrival order never shows. */
  readonly messages: readonly ReceivedMessage[];
}

export interface ReceivedMessage {
  /** The chat id the message arrived under. */
  readonly chatId: number;
  readonly messageId: number;
  readonly sentAt: Date;
  readonly editedAt: Date | null;
  readonly kind: TelegramMessageKind;
  /** The message's document, opened — or `null` when this one row would not open. */
  readonly document: string | null;
}

export interface ReceivedBotProfile {
  readonly botId: number;
  readonly botUsername: string;
}

/**
 * **The store could not be read** — the database, not the data. Carries the SQLSTATE and nothing
 * else: a driver's own message quotes the statement's values, and a classifier's reason is logged
 * and stored.
 */
export class ReceivedStoreUnavailable extends Error {
  readonly sqlState: string | undefined;

  constructor(sqlState: string | undefined) {
    super(`the received-content store could not be read (SQLSTATE ${sqlState ?? "unknown"})`);
    this.name = "ReceivedStoreUnavailable";
    this.sqlState = sqlState;
  }
}

/**
 * **Every failure to open anything in the store is this one error, with no detail** — which check
 * failed is a padding oracle in prose form, exactly as for `CredentialDecryptionError`. The operator
 * gets the Connection id, which is what an incident needs.
 */
export class StoreDecryptionError extends Error {
  constructor(connectionId: string) {
    super(`the stored archive of connection ${connectionId} could not be opened`);
    this.name = "StoreDecryptionError";
  }
}
