import type {
  TelegramAdmission,
  TelegramAdmissionReason,
  TelegramHeldMessages,
  TelegramMemberStatus,
} from "../../../connections/telegram-store.table.js";

/**
 * ⚠⚠ **The owner gate, as pure decisions**.
 *
 * The gate collects a group only while the **paired account** is in it (the switch *Collect only groups
 * I'm in*, on by default). Every group has an **admission** — `pending`, `collecting`, `refused` or
 * `stopped`, with its reason and the time of its evidence — and nothing from a group renders until it is
 * `collecting`: a `pending` group's messages are **held**, stored sealed and never rendered, and released
 * in the same transaction as the move into `collecting`.
 *
 * Here, with no database and no clock, is what the webhook decides inside its store transaction:
 *
 * - {@link initialAdmission} — a new group's first verdict;
 * - {@link admissionSignal} — the **free signals**: what Telegram told us that decides a group with no
 *   call (the bot added, and by whom; the paired account joining or leaving), only when newer than the
 *   evidence, so a retry or a late delivery changes nothing;
 * - {@link planDelivery} — one delivery's whole outcome: its signal, what a pending group's next update
 *   decides with no call, the release, and whether its message is stored, held or dropped
 *   ({@link storeDecision});
 * - {@link groupLock} — the one lock the webhook takes on the group, in the strongest mode it needs;
 * - {@link needsFirstVerdict} — whether a stranger's group is checked with Telegram at once;
 * - {@link firstVerdict} — what that check's answer changes: the bot leaves only on proof;
 * - {@link recheckVerdict} — what the read's re-check of a group with a verdict changes: the bot never
 *   leaves.
 */

/**
 * A group's verdict and its reason: the store's own words for its columns, imported as types
 * only — Ingestion may read Connections' declarations, never the other way. `removed` is not
 * an admission: it is shown from the bot's status.
 */
export type Admission = TelegramAdmission;
export type AdmissionReason = TelegramAdmissionReason;

/** A `ChatMember`'s status, as Telegram names it [Bot API, *ChatMember*] — the store's `bot_status` words. */
export type MemberStatus = TelegramMemberStatus;

/** What a verdict does with its group's held messages — the store's own words. */
export type HeldMessages = TelegramHeldMessages;

/** Every {@link MemberStatus}, once: what the update reader and the group document parse against. */
export const MEMBER_STATUSES = [
  "creator",
  "administrator",
  "member",
  "restricted",
  "left",
  "kicked",
] as const satisfies readonly MemberStatus[];

/** Which kind of signal decided an admission — the group document's `admission_evidence.source`. */
export const EVIDENCE_SOURCES = ["my_chat_member", "service_message", "chat_member", "switch", "get_chat_member"] as const;

/** The one lock the webhook takes on a group. */
export type GroupLock = "share" | "update";

/** **What the webhook does with a message**, by its group's admission. */
export type StoreDecision = "store" | "hold" | "drop";

/**
 * | Admission | `message` / `edited_message` |
 * |---|---|
 * | `collecting`, not waiting for a migration link | store |
 * | `pending`, or `collecting` while waiting for a migration link | store, **held** |
 * | `refused`, `stopped` | drop |
 *
 * `waiting` is the group's migration wait: a converted group's new supergroup is announced
 * before its link, and whatever it collects must stay foldable into the group it continues — so nothing
 * of it renders until the wait ends.
 */
export function storeDecision(admission: Admission, waiting = false): StoreDecision {
  switch (admission) {
    case "collecting":
      return waiting ? "hold" : "store";
    case "pending":
      return "hold";
    case "refused":
    case "stopped":
      return "drop";
  }
}

/** **A group's admission when it is first created**. */
export function initialAdmission(bot: { readonly gateOn: boolean; readonly paired: boolean }): {
  readonly admission: Admission;
  readonly reason: AdmissionReason;
} {
  if (!bot.gateOn) return { admission: "collecting", reason: "gate_off" };
  return { admission: "pending", reason: pendingReason(bot.paired) };
}

/** The reason a group waits: for pairing while no account is paired, for a check once one is. */
function pendingReason(paired: boolean): AdmissionReason {
  return paired ? "awaiting_check" : "awaiting_pairing";
}

/** One side of a membership change: the status, and — for `restricted` only — whether still a member. */
export interface Membership {
  readonly status: MemberStatus;
  readonly isMember?: boolean;
}

/**
 * **Member-like** is `creator`, `administrator`, `member`, or `restricted` with `is_member: true`; **not a
 * member** is `left`, `kicked`, or `restricted` with `is_member: false`.
 */
export function isMemberLike(membership: Membership): boolean {
  switch (membership.status) {
    case "creator":
    case "administrator":
    case "member":
      return true;
    case "restricted":
      return membership.isMember === true;
    case "left":
    case "kicked":
      return false;
  }
}

/** The group's gate columns, as the webhook reads them under the group's lock. */
export interface GroupGate {
  readonly admission: Admission;
  readonly reason: AdmissionReason;
  /**
   * **The time of the evidence** behind the admission — Telegram's `date` for an update, our clock for a
   * call's answer. `null` for a group's initial admission, which no evidence decided: the first signal
   * about it applies whatever its date.
   */
  readonly admissionAt: Date | null;
  /** The latest membership evidence about the paired account, free or paid. */
  readonly gateCheckedAt: Date | null;
  /** The bot's own status in the group and its date, from `my_chat_member`; `null` until one arrives. */
  readonly botStatus: MemberStatus | null;
  readonly botStatusAt: Date | null;
}

/**
 * A person as the group document keeps one — the `my_chat_member` performer, say. Snake case, like
 * {@link AdmissionEvidence}: both are written into the sealed document as they are, in the document's
 * (and Telegram's) own field names.
 */
export interface GatePerson {
  readonly id: number;
  readonly first_name: string;
  readonly last_name?: string;
  readonly username?: string;
  readonly is_bot: boolean;
}

/** **Who added the bot, and when** (Unix seconds) — the latest add, kept sealed in the group document. */
export type AddedBy = GatePerson & { readonly at: number };

/** Which signal decided an admission, kept sealed in the group document. */
export interface AdmissionEvidence {
  readonly source: (typeof EVIDENCE_SOURCES)[number];
  /** Unix seconds. */
  readonly at: number;
  readonly paired_user_id?: number;
  /** The bot's new status, for a `my_chat_member`; the paired account's, for a `get_chat_member` (29). */
  readonly status?: MemberStatus;
}

/**
 * **A free signal** — something Telegram told the webhook that decides an admission with no call: the bot's own membership (`my_chat_member`, with its performer), or members joining or
 * leaving (a service message, or a `chat_member` update about a member).
 */
export type GateSignal =
  | {
      readonly kind: "botMembership";
      readonly at: Date;
      readonly performer: GatePerson;
      readonly old: Membership;
      readonly now: Membership;
    }
  | {
      readonly kind: "memberJoined";
      readonly at: Date;
      readonly userIds: readonly number[];
      readonly via: "service_message" | "chat_member";
    }
  | {
      readonly kind: "memberLeft";
      readonly at: Date;
      readonly userId: number;
      readonly via: "service_message" | "chat_member";
    };

/** The paired account, as far as the gate needs it: its Telegram user id. */
export interface PairedRef {
  readonly userId: number;
}

/**
 * **What a decision changes** — each member present only when it changes. `{}` is *nothing*. The first
 * four are the group row's plaintext columns; the last two go into its sealed document.
 */
export interface GateChange {
  readonly admission?: { readonly admission: Admission; readonly reason: AdmissionReason; readonly at: Date | null };
  /** `null` clears it (a re-add). */
  readonly gateCheckedAt?: Date | null;
  readonly botStatus?: { readonly status: MemberStatus; readonly at: Date };
  /** A re-add is a new fact: the leave outcome and every attempt time are cleared with it. */
  readonly clearLeaveAndAttempts?: true;
  readonly addedBy?: AddedBy;
  readonly decidedBy?: AdmissionEvidence;
  /** Why the last check failed, sealed with the document. */
  readonly checkFailure?: CheckFailure;
}

/** **Why the last check failed, and when** (Unix seconds) — the classifier's reason, kept sealed. */
export interface CheckFailure {
  readonly at: number;
  readonly reason: string;
}

/**
 * **Whether a signal names the paired account** — the only person a member event can decide for. The
 * bot's own membership names no member: its performer is weighed by {@link admissionSignal}.
 */
export function signalNamesPaired(signal: GateSignal, paired: PairedRef | null): boolean {
  if (paired === null) return false;
  switch (signal.kind) {
    case "botMembership":
      return false;
    case "memberJoined":
      return signal.userIds.includes(paired.userId);
    case "memberLeft":
      return signal.userId === paired.userId;
  }
}

/** Whether `at` is newer than an evidence time — `null` is no evidence, and anything is newer than none. */
const newerThan = (at: Date, evidence: Date | null): boolean => evidence === null || at.getTime() > evidence.getTime();

const unix = (date: Date): number => Math.floor(date.getTime() / 1000);

/**
 * ⚠⚠ **The free signals, applied only when newer than the evidence**.
 *
 * A signal applies only when its date is newer than the admission's evidence — for the bot's own
 * membership, also newer than its recorded status, and for a member event, also newer than the latest
 * membership evidence (`gateCheckedAt`), so the paired account's join and leave decide by their own dates
 * whichever lands first. So a retry, which re-applies the same date, changes nothing, and it may be
 * applied even when its content row is dropped; and a signal Telegram delivers late never overrides
 * newer evidence.
 *
 * | Signal | Group now | Becomes |
 * |---|---|---|
 * | the bot added (left/kicked → member-like), switch off | any | `collecting / gate_off`; a new fact: the leave and the check times are cleared |
 * | the same, by the paired account | any | `collecting / added_by_paired_account` |
 * | the same, by anyone else (the anonymous-admin placeholder too) | any | `pending`; a re-add is a new fact: the leave and the check times are cleared |
 * | the bot left/kicked, promoted, demoted | any | only the bot's status |
 * | the paired account joined | not `collecting` | `collecting / paired_account_joined` |
 * | the same | `collecting` | its membership evidence only |
 * | the paired account left or removed | `collecting` | `stopped / paired_account_left`, and the bot stays |
 * | the same | `pending`, `refused`, `stopped` | admission unchanged; its membership evidence only |
 * | anyone else joining or leaving | — | nothing |
 *
 * As the spec's table has it, the member rows carry no switch condition: with the switch off, the paired
 * account leaving still stops a collected group, and joining collects one.
 */
export function admissionSignal(
  group: GroupGate,
  signal: GateSignal,
  context: {
    readonly paired: PairedRef | null;
    readonly gateOn: boolean;
    /**
     * ⚠ The update came under the supergroup id of a group with a migration link  — where the bot's addition is a new fact only while the bot
     * is recorded as out.
     */
    readonly migrated?: boolean;
  },
): GateChange {
  const { paired, gateOn } = context;
  const newer = newerThan(signal.at, group.admissionAt);
  // A member event is membership evidence: it must also be newer than the latest such evidence.
  const newerMembership = newer && newerThan(signal.at, group.gateCheckedAt);

  switch (signal.kind) {
    case "botMembership": {
      if (!newerThan(signal.at, group.botStatusAt)) return {};
      const botStatus = { status: signal.now.status, at: signal.at };
      const added = !isMemberLike(signal.old) && isMemberLike(signal.now);
      if (!added) return { botStatus };
      // ⚠⚠ Migration noise: in a group that became a supergroup, the bot's addition under the new id is
      // the converter's — not a stranger's re-add — unless the bot is recorded as out. Taken for a re-add,
      // it would reset the verdict to `pending`, then a first verdict, then possibly `leaveChat`: the
      // prototype's D7. The cheap error is chosen: a real kick-then-re-add delivered in reverse order keeps
      // the verdict, and the daily re-check can stop the group, never leave it.
      if (context.migrated === true && !botIsOut(group.botStatus)) return { botStatus };
      const addedBy: AddedBy = { ...signal.performer, at: unix(signal.at) };
      if (!newer) return { botStatus, addedBy };
      const decidedBy: AdmissionEvidence = {
        source: "my_chat_member",
        at: unix(signal.at),
        ...(paired === null ? {} : { paired_user_id: paired.userId }),
        status: signal.now.status,
      };
      if (!gateOn) {
        // A re-add is a new fact whoever performs it; a `gate_off` group has no membership evidence.
        return {
          admission: { admission: "collecting", reason: "gate_off", at: signal.at },
          gateCheckedAt: null,
          clearLeaveAndAttempts: true,
          botStatus,
          addedBy,
          decidedBy,
        };
      }
      if (paired !== null && signal.performer.id === paired.userId) {
        return {
          admission: { admission: "collecting", reason: "added_by_paired_account", at: signal.at },
          gateCheckedAt: signal.at,
          botStatus,
          addedBy,
          decidedBy,
        };
      }
      return {
        admission: { admission: "pending", reason: pendingReason(paired !== null), at: signal.at },
        gateCheckedAt: null,
        clearLeaveAndAttempts: true,
        botStatus,
        addedBy,
        decidedBy,
      };
    }
    case "memberJoined": {
      if (paired === null || !signalNamesPaired(signal, paired) || !newerMembership) return {};
      if (group.admission === "collecting") return { gateCheckedAt: signal.at };
      return {
        admission: { admission: "collecting", reason: "paired_account_joined", at: signal.at },
        gateCheckedAt: signal.at,
        decidedBy: { source: signal.via, at: unix(signal.at), paired_user_id: paired.userId },
      };
    }
    case "memberLeft": {
      if (paired === null || !signalNamesPaired(signal, paired) || !newerMembership) return {};
      // A waiting, refused or stopped group keeps its verdict; the leave is still the newest word on
      // the paired account's membership, so an older join delivered after it cannot admit the group.
      if (group.admission !== "collecting") return { gateCheckedAt: signal.at };
      return {
        admission: { admission: "stopped", reason: "paired_account_left", at: signal.at },
        gateCheckedAt: signal.at,
        decidedBy: { source: signal.via, at: unix(signal.at), paired_user_id: paired.userId },
      };
    }
  }
}

/**
 * **What a pending group's next update — or the next read — decides with no call**. The webhook asks it with the update's date, the read's gate pass with its own clock:
 *
 * - the switch off → `collecting / gate_off`;
 * - a recorded adder who is the paired account — an add queued before pairing → `collecting /
 *   added_by_paired_account`, dated by the add itself;
 * - still `awaiting_pairing` although an account is paired (the group was created while the account
 *   paired, so the burn's own move did not see it) → `awaiting_check`.
 */
export function admissionWithoutCall(
  group: Pick<GroupGate, "admission" | "reason" | "admissionAt">,
  context: {
    readonly addedBy: AddedBy | null;
    readonly paired: PairedRef | null;
    readonly gateOn: boolean;
    readonly at: Date;
  },
): GateChange {
  if (group.admission !== "pending") return {};
  const { addedBy, paired, gateOn, at } = context;
  if (!gateOn) {
    const since = newerThan(at, group.admissionAt) ? at : (group.admissionAt ?? at);
    return {
      admission: { admission: "collecting", reason: "gate_off", at: since },
      decidedBy: { source: "switch", at: unix(since) },
    };
  }
  if (paired === null) return {};
  if (addedBy !== null && addedBy.id === paired.userId) {
    const added = new Date(addedBy.at * 1000);
    return {
      admission: { admission: "collecting", reason: "added_by_paired_account", at: added },
      gateCheckedAt: added,
      decidedBy: { source: "my_chat_member", at: addedBy.at, paired_user_id: paired.userId },
    };
  }
  if (group.reason === "awaiting_pairing") {
    return { admission: { admission: "pending", reason: "awaiting_check", at: group.admissionAt } };
  }
  return {};
}

/** What the webhook knows about one delivery to a group, under the group's lock. */
export interface DeliveryInput {
  /** The group's gate columns, read under its lock. */
  readonly group: GroupGate;
  /** The lock the webhook holds on the group — only `update` may write its row. */
  readonly lock: GroupLock;
  readonly gateOn: boolean;
  /** `null` when no account is paired, or its document would not open. */
  readonly paired: PairedRef | null;
  /** The recorded adder, from the group document — read for a pending group under `update`, else `null`. */
  readonly addedBy: AddedBy | null;
  /** The free signal the update carries, if any. */
  readonly signal: GateSignal | null;
  /** The update's own date: a message's, an edit's, a membership change's. */
  readonly at: Date;
  /**
   * ⚠ **The group waits for its migration link**: a `collecting` group's messages are held
   * and its releases postponed until the wait ends.
   */
  readonly waiting: boolean;
  /** The update came under the supergroup id of a group with a migration link ({@link admissionSignal}). */
  readonly migrated: boolean;
}

export interface DeliveryPlan {
  /** What to write on the group row and into its document; `{}` is nothing. */
  readonly change: GateChange;
  /**
   * ⚠ **Release its held messages** — unheld and re-stamped, so they render at the next read — in the
   * same transaction as this move into `collecting`.
   */
  readonly release: boolean;
  /** What becomes of the update's own message, if it carries one. */
  readonly message: StoreDecision;
  /**
   * ⚠ **The delivery was migration noise** — the converter's addition of the bot under a linked group's
   * supergroup id, taken as the bot's status and nothing else. Noise never reaches the gate: it
   * claims no check.
   */
  readonly migrationNoise: boolean;
}

/**
 * ⚠⚠ **What one delivery to a group comes to**: its free signal first,
 * then — only under an `update` lock — what a pending group's next update decides with no call, then
 * what becomes of its message.
 *
 * - A move into `collecting` **releases** the group's held messages in the same transaction.
 * - The message follows its group's admission after the decision ({@link storeDecision}) — except that
 *   **a membership event which itself changes the admission is stored if the admission before or after
 *   it is `collecting`**, so the archive shows the Owner leaving and coming back.
 * - **Under a `share` lock nothing is decided** — the row cannot be written — and the message follows
 *   the admission as it stands; the next update (or read) decides. {@link groupLock} takes `update` for
 *   every update whose signal can change the row, so a signal is never lost to this.
 */
export function planDelivery(input: DeliveryInput): DeliveryPlan {
  const { group, paired, gateOn, waiting } = input;
  if (input.lock === "share") {
    return { change: {}, release: false, message: storeDecision(group.admission, waiting), migrationNoise: false };
  }
  const fromSignal =
    input.signal === null ? {} : admissionSignal(group, input.signal, { paired, gateOn, migrated: input.migrated });
  const atNextUpdate = admissionWithoutCall(withAdmission(group, fromSignal), {
    addedBy: fromSignal.addedBy ?? input.addedBy,
    paired,
    gateOn,
    at: input.at,
  });
  const change: GateChange = { ...fromSignal, ...atNextUpdate };

  const before = group.admission;
  const after = change.admission?.admission ?? before;
  const changed = after !== before;
  const kept = changed && (before === "collecting" || after === "collecting") ? "store" : storeDecision(after);
  return {
    change,
    // ⚠ Postponed while the group waits for its migration link: the wait's end releases.
    release: !waiting && before !== "collecting" && after === "collecting",
    message: waiting && kept === "store" ? "hold" : kept,
    migrationNoise: isMigrationNoise(input, fromSignal),
  };
}

/** The bot's addition under a linked group's supergroup id, which {@link admissionSignal} took as its status alone. */
function isMigrationNoise(input: DeliveryInput, change: GateChange): boolean {
  const signal = input.signal;
  if (!input.migrated || signal === null || signal.kind !== "botMembership") return false;
  return !isMemberLike(signal.old) && isMemberLike(signal.now) && change.admission === undefined && change.addedBy === undefined;
}

/** The bot is recorded as out of the group: it left, or it was removed. */
function botIsOut(status: MemberStatus | null): boolean {
  return status === "left" || status === "kicked";
}

function withAdmission(group: GroupGate, change: GateChange): GroupGate {
  if (change.admission === undefined) return group;
  return { ...group, admission: change.admission.admission, reason: change.admission.reason, admissionAt: change.admission.at };
}

/**
 * ⚠⚠ **Whether a group needs a first verdict now** — the webhook's half of premise 14. Asked in the store transaction, under the group's update lock,
 * after the delivery's own decision is applied — so a free signal that already decided the group is
 * never checked:
 *
 * - `pending` for `awaiting_check` or `check_failed` (never `awaiting_pairing`: no account to ask about);
 * - the switch on, an account paired, the Connection `active` (a `needs_reconnect` one stores and checks
 *   nothing);
 * - the bot present: not recorded as `left` or `kicked` (no status yet is present — the group just wrote
 *   to us);
 * - ⚠ **not in its migration wait** — its stored deadline set ({@link migrationWaitUntil}), passed or not:
 *   a migration can never produce a first verdict, and never a `leaveChat`.
 *
 * The claim's spacing, {@link CHECK_CLAIM_SPACING_MS}, and the wait again are decided by the claim's own
 * conditional write under the row lock (`TelegramStoreWriter.claimCheck`), never by a read before it.
 */
export function needsFirstVerdict(input: {
  readonly group: { readonly admission: Admission; readonly reason: AdmissionReason; readonly botStatus: MemberStatus | null };
  readonly gateOn: boolean;
  readonly paired: boolean;
  readonly connectionActive: boolean;
  readonly inMigrationWait: boolean;
}): boolean {
  const { group } = input;
  if (group.admission !== "pending" || (group.reason !== "awaiting_check" && group.reason !== "check_failed")) return false;
  if (!input.gateOn || !input.paired || !input.connectionActive || input.inMigrationWait) return false;
  return !botIsOut(group.botStatus);
}

/**
 * **Telegram's supergroup ids** are `-100…`: at or below this one. A basic group's id is above it.
 */
export const SUPERGROUP_IDS_AT_OR_BELOW = -1_000_000_000_001;

/** **A basic group's ids** run from `-999999999999` to `-1`. */
const BASIC_GROUP_IDS_AT_OR_ABOVE = -999_999_999_999;

/** Whether a chat id is a supergroup's. */
export function isSupergroupId(chatId: number): boolean {
  return chatId <= SUPERGROUP_IDS_AT_OR_BELOW;
}

/** Whether a chat id is a basic group's. */
export function isBasicGroupId(chatId: number): boolean {
  return chatId >= BASIC_GROUP_IDS_AT_OR_ABOVE && chatId <= -1;
}

/**
 * **How long a group first heard from under a supergroup id waits for its migration link** — ten minutes
 * on our clock. So a converted group's new id arrives as a group of its own. added by whoever converted it. the bot could leave a group the Owner collects.
 */
export const MIGRATION_WAIT_MS = 10 * 60_000;

/**
 * ⚠⚠ **The migration wait a group starts with**: a group
 * created keyed by a **supergroup** id waits until {@link MIGRATION_WAIT_MS} after `at` — our clock, not
 * Telegram's `date`, so an outage's catch-up burst does not eat it; one created keyed by a basic group's id
 * (the link's own included) never waits: `null`. A link that attaches to it, the read's gate pass once it
 * passed, the held-messages sweep. so **while a group waits, whether or not its deadline has passed**, no
 * gate call runs for it, its messages are held and its releases postponed.
 */
export function migrationWaitUntil(chatId: number, at: Date): Date | null {
  return isSupergroupId(chatId) ? new Date(at.getTime() + MIGRATION_WAIT_MS) : null;
}

/**
 * **How far apart two claims of one group's check are**: forty parallel
 * deliveries, or a backlog after an outage, must not cost a call per message.
 */
export const CHECK_CLAIM_SPACING_MS = 60_000;

/** **What a first check came to**: Telegram answered with the paired account's membership, or it did not. */
export type CheckAnswer =
  | { readonly kind: "answered"; readonly membership: Membership }
  /** Any failure — a `429`, a `5xx`, a `400`/`403`, the network, a timeout, an empty budget — with its reason. */
  | { readonly kind: "failed"; readonly reason: string };

/** What a first check's answer writes, and what follows it. */
export interface FirstVerdict {
  readonly change: GateChange;
  /**
   * What becomes of the group's held messages in the verdict's transaction: released when it
   * is collected, deleted when it is refused, kept otherwise.
   */
  readonly held: HeldMessages;
  /** ⚠ Refused on proof: the bot leaves, after the verdict commits. */
  readonly leave: boolean;
}

/**
 * ⚠⚠ **What a first check's answer changes — the bot leaves only on proof**.
 *
 * | Answer | Becomes | Then |
 * |---|---|---|
 * | member-like | `collecting / paired_account_is_member` | the held messages are released |
 * | not a member | `refused / paired_account_not_member` | the held messages are deleted; the bot leaves |
 * | any failure | `pending / check_failed`, its evidence time unchanged, the reason sealed | nothing: never refused, never left |
 *
 * **Proof is an answered status** ({@link isMemberLike}): `restricted` counts only with `is_member: true`,
 * and nothing but an answer that the paired account is not a member ever refuses. The answer's time is
 * our clock (`at`), the evidence behind the verdict.
 */
export function firstVerdict(
  answer: CheckAnswer,
  context: { readonly at: Date; readonly paired: PairedRef; readonly admissionAt: Date | null },
): FirstVerdict {
  const { at, paired } = context;
  if (answer.kind === "failed") {
    return {
      change: {
        admission: { admission: "pending", reason: "check_failed", at: context.admissionAt },
        checkFailure: { at: unix(at), reason: answer.reason },
      },
      held: "keep",
      leave: false,
    };
  }
  const member = isMemberLike(answer.membership);
  const decidedBy: AdmissionEvidence = {
    source: "get_chat_member",
    at: unix(at),
    paired_user_id: paired.userId,
    status: answer.membership.status,
  };
  return {
    change: {
      admission: member
        ? { admission: "collecting", reason: "paired_account_is_member", at }
        : { admission: "refused", reason: "paired_account_not_member", at },
      gateCheckedAt: at,
      decidedBy,
    },
    held: member ? "release" : "delete",
    leave: !member,
  };
}

/** What a re-check's answer writes: the change, and the held messages — released only on a move into `collecting`. */
export interface Recheck {
  readonly change: GateChange;
  readonly held: HeldMessages;
}

/**
 * ⚠⚠ **What a re-check's answer changes — a group with a verdict, asked about again by the read; the bot
 * never leaves**.
 *
 * | Before | Member-like | Not a member | Any failure |
 * |---|---|---|---|
 * | `collecting` | the check time only | `stopped / paired_account_not_member` | nothing |
 * | `stopped` | `collecting / paired_account_is_member` | the check time only | nothing |
 *
 * **Leave only on proof, and proof is a *first* verdict** ({@link firstVerdict}): a group on its way from
 * `collecting` to `stopped` keeps the bot, and a false "left" Telegram gives for a hidden member costs a
 * day of collecting, never the group. *Nothing* on a failure is the verdict standing; the caller records
 * the attempt.
 *
 * ⚠ **One row refined here**: a group collected only because the switch was off (`gate_off`)
 * that is answered member-like becomes `collecting / paired_account_is_member` — its reason was true only
 * while the switch was off, and the group list would otherwise go on saying so.
 */
export function recheckVerdict(
  group: { readonly admission: "collecting" | "stopped"; readonly reason: AdmissionReason },
  answer: CheckAnswer,
  context: { readonly at: Date; readonly paired: PairedRef },
): Recheck {
  if (answer.kind === "failed") return { change: {}, held: "keep" };
  const { at, paired } = context;
  const member = isMemberLike(answer.membership);
  const decidedBy: AdmissionEvidence = {
    source: "get_chat_member",
    at: unix(at),
    paired_user_id: paired.userId,
    status: answer.membership.status,
  };
  const moveTo = (admission: Admission, reason: AdmissionReason, held: HeldMessages): Recheck => ({
    change: { admission: { admission, reason, at }, gateCheckedAt: at, decidedBy },
    held,
  });
  if (group.admission === "collecting") {
    if (!member) return moveTo("stopped", "paired_account_not_member", "keep");
    if (group.reason === "gate_off") return moveTo("collecting", "paired_account_is_member", "keep");
    return { change: { gateCheckedAt: at }, held: "keep" };
  }
  if (member) return moveTo("collecting", "paired_account_is_member", "release");
  return { change: { gateCheckedAt: at }, held: "keep" };
}

/**
 * **The group's lock, taken once, in the strongest mode the update needs, never upgraded**: `update` when the update changes the group's row (the bot's membership, a title change, a member
 * event naming the paired account) — and, decided, **for a pending group whose next update
 * can decide it** (the switch off, or an account paired), since deciding writes the row. `share`
 * otherwise, so Telegram's parallel deliveries of one group's ordinary messages proceed together — a
 * pending group with no paired account included, since nothing can decide it until pairing.
 */
export function groupLock(input: {
  readonly changesGroupRow: boolean;
  /** The admission as read just before the lock — a new group's initial one. */
  readonly admission: Admission;
  readonly gateOn: boolean;
  readonly paired: boolean;
}): GroupLock {
  if (input.changesGroupRow) return "update";
  return input.admission === "pending" && (!input.gateOn || input.paired) ? "update" : "share";
}
