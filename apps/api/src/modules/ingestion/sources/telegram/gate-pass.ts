import { Logger } from "@nestjs/common";
import type { GateBotFacts, ReceivedGateGroup } from "../../../connections/received-store.js";
import type { TelegramLeaveOutcome } from "../../../connections/telegram-store.table.js";
import type { SourceOutcome } from "../../source-outcome.js";
import type { SourceSession } from "../../source-session.js";
import {
  type AddedBy,
  type Admission,
  type AdmissionReason,
  type CheckAnswer,
  type GateChange,
  type MemberStatus,
  type PairedRef,
  admissionWithoutCall,
  firstVerdict,
  isBasicGroupId,
  recheckVerdict,
} from "./admission.js";
import { addedByOf, withAdmissionEvidence } from "./document.js";
import { classifyTelegramError } from "./errors.js";
import { type MigratedChat, type TelegramGroupCalls, chatMigratedLink, followingMigration, leaveOutcomeOf } from "./membership.js";
import { readPairedAccount } from "./pairing.js";

/**
 * ⚠⚠ **The read's gate pass: the owner gate's checks that are not the webhook's**.
 *
 * The webhook asks Telegram about a stranger's group at once. Everything else the gate owes
 * is here, run by every read after its health pair: collecting the undecided groups when the switch is
 * off, the free first rule, retrying failed first checks, re-checking collected groups about once a day
 * while they are active and stopped groups daily, and the leaves a refusal still owes — **at most twenty
 * calls a read**, oldest attempt first.
 *
 * Two halves: the decisions, pure — {@link isDueForCheck}, {@link owesLeave}, {@link planGatePass} (seam 3's
 * table, `test/telegram-gate-pass.test.ts`) — and {@link runGatePass}, which carries a plan out through the
 * session's two adapters: Telegram's per-group calls (`membership.ts`, the same two the webhook's check
 * makes) and the store's compare-and-set writes (`ReceivedStore.settleGate`, `recordLeave`,
 * `linkMigration`, the owner gate's own writes). What an answer changes is `admission.ts`'s:
 * `firstVerdict` for a pending group, the one rule that may refuse, and `recheckVerdict` for the rest.
 */

/** **At most this many gate calls in one read**, checks and leaves together; the rest wait for the next read. */
export const GATE_CALLS_PER_READ = 20;
/** A pending group whose check failed is asked again at most this often, and only after activity. */
export const PENDING_RETRY_MS = 10 * 60_000;
/** A collected or stopped group is asked about again at most once a day. */
export const RECHECK_AFTER_MS = 24 * 60 * 60_000;
/** A failed `leaveChat` is tried again at most hourly, while the bot is in the group. */
export const LEAVE_RETRY_MS = 60 * 60_000;
/**
 * A refusal whose leave was never recorded is owed only once it is this old: the webhook's own leave
 * follows its refusal within the gate pair's fifteen seconds, and the read must not race it.
 */
export const LEAVE_IN_FLIGHT_MS = 60_000;

/** **One group as the pass loads it** — its gate columns, where to ask, and what it did since. */
export interface PassGroup {
  /** The store's own id for the group — opaque here, handed back with every write. */
  readonly groupId: string;
  /** The group's current chat id, every call's `chat_id`. */
  readonly currentChatId: number;
  /**
   * ⚠ **The migration wait's deadline, while the group waits for its link** — `null` once it does not. The pass ends every passed one before it loads, so one still set has not passed.
   */
  readonly linkWaitUntil: Date | null;
  readonly admission: Admission;
  readonly reason: AdmissionReason;
  readonly admissionAt: Date | null;
  readonly gateCheckedAt: Date | null;
  readonly gateAttemptAt: Date | null;
  readonly botStatus: MemberStatus | null;
  readonly leaveOutcome: TelegramLeaveOutcome | null;
  readonly leaveAttemptAt: Date | null;
  /** Whether a message arrived, or the bot's status changed, since the last attempt. */
  readonly activeSinceAttempt: boolean;
  /** Whether a message arrived, or the bot's status changed, since the last membership evidence. */
  readonly activeSinceCheck: boolean;
  /** Who last added the bot — read for a pending group only, for the free first rule. */
  readonly addedBy: AddedBy | null;
}

const present = (group: PassGroup): boolean => group.botStatus !== "left" && group.botStatus !== "kicked";

/** Whether `at` is at least `ms` before `now`; `null` is no time at all, and counts as old enough. */
const atLeast = (at: Date | null, ms: number, now: Date): boolean => at === null || now.getTime() - at.getTime() >= ms;

/** The later of two times, `null` only when both are. */
const later = (a: Date | null, b: Date | null): Date | null => {
  if (a === null) return b;
  if (b === null) return a;
  return a.getTime() >= b.getTime() ? a : b;
};

/**
 * ⚠⚠ **Whether the read asks Telegram about a group**.
 *
 * | Group | Asked when |
 * |---|---|
 * | `pending` (`awaiting_check`, `check_failed`) | the bot present; never asked, or asked ten minutes ago **and** active since |
 * | `collecting` | the bot present, not asked in ten minutes; never checked (a `gate_off` group never was), or checked before the current pairing, or asked or heard a day ago **and** active since the last check |
 * | `stopped` | the bot present, not asked in ten minutes; checked before the current pairing, or asked or heard a day ago, **whatever the activity** — its messages are dropped, so silence proves nothing |
 * | `refused` | never |
 *
 * And never a group in its **migration wait** — its deadline still set (the webhook's rule too): a converted
 * group's new supergroup, before its link, must not be judged a stranger's. The pass ends passed
 * waits first ({@link runGatePass}), so a group whose ten minutes are up is judged in that same pass.
 *
 * ⚠ **Two readings of the spec, decided here**: the day counts from the later of the last
 * attempt and the last membership evidence — so a group a free signal decided an hour ago is not asked
 * about at the next read; and a stopped group, like a collected one, waits ten minutes after any attempt —
 * so one whose calls keep failing is not asked on every read.
 */
export function isDueForCheck(group: PassGroup, context: { readonly pairedAt: Date; readonly now: Date }): boolean {
  const { pairedAt, now } = context;
  if (!present(group) || group.linkWaitUntil !== null) return false;
  const beforePairing = group.gateCheckedAt !== null && group.gateCheckedAt.getTime() < pairedAt.getTime();
  const aDayOld = atLeast(later(group.gateAttemptAt, group.gateCheckedAt), RECHECK_AFTER_MS, now);
  const spaced = atLeast(group.gateAttemptAt, PENDING_RETRY_MS, now);
  switch (group.admission) {
    case "pending":
      if (group.reason !== "awaiting_check" && group.reason !== "check_failed") return false;
      return group.gateAttemptAt === null || (spaced && group.activeSinceAttempt);
    case "collecting": {
      if (!spaced) return false;
      const neverChecked = group.gateCheckedAt === null || group.reason === "gate_off";
      return neverChecked || beforePairing || (aDayOld && group.activeSinceCheck);
    }
    case "stopped":
      return spaced && (group.gateCheckedAt === null || beforePairing || aDayOld);
    case "refused":
      return false;
  }
}

/**
 * ⚠ **Whether the read owes a refused group its leave**: the leave was
 * never recorded, or it failed; the bot is still there; and the last attempt is an hour old. A leave never
 * recorded is owed only once the refusal is a minute old ({@link LEAVE_IN_FLIGHT_MS}).
 */
export function owesLeave(group: PassGroup, now: Date): boolean {
  if (group.admission !== "refused" || group.leaveOutcome === "left" || !present(group)) return false;
  if (group.leaveOutcome === null && !atLeast(group.admissionAt, LEAVE_IN_FLIGHT_MS, now)) return false;
  return atLeast(group.leaveAttemptAt, LEAVE_RETRY_MS, now);
}

/** A call the read makes for one group: ask whether the paired account is in it, or leave it. */
export type PassCall = { readonly kind: "check"; readonly group: PassGroup } | { readonly kind: "leave"; readonly group: PassGroup };

/** **What one read's gate pass does**: the groups it decides with no call, then the calls, in order. */
export interface GatePassPlan {
  /** Pending groups decided with no call — released in the same write when they are collected. */
  readonly admit: readonly { readonly group: PassGroup; readonly change: GateChange }[];
  /** At most {@link GATE_CALLS_PER_READ}, oldest attempt first. */
  readonly calls: readonly PassCall[];
}

/**
 * ⚠⚠ **One read's gate pass, planned**:
 *
 * 2. **the switch off**: every `pending` group is collected (`gate_off`) and released — **no call at all**,
 *    so no check and no leave: *off* is *no check, no leave, collect*; `refused` and `stopped` stay;
 * 3. **the switch on and no account paired**: nothing is asked — an owed leave still runs;
 * 4. **free first**: a `pending` group whose recorded adder is the paired account is collected with no
 *    call ({@link admissionWithoutCall}, the rule the webhook's next update applies);
 * 5. **due checks** ({@link isDueForCheck}) and 6. **owed leaves** ({@link owesLeave}), **oldest attempt
 *    first** — never attempted first of all — 7. **at most twenty calls**; the rest wait for the next read.
 *
 * ⚠ **Basic groups' calls before supergroups'**: a basic group's chat id is the only kind that can
 * answer with the supergroup it became, and that answer's link folds the new group — which never rendered —
 * into it. Asked after, the new group's first verdict could refuse it and leave the chat the old group now
 * lives in: a migration ending in a leave. So every call on a basic group's id comes
 * first, then those on supergroups' ids, each oldest attempt first.
 *
 * A group decided with no call is not also asked about in the same read: the next read decides from what
 * that write left. A group still in its migration wait may be decided with no call, but its release waits
 * for the wait's end. (Step 1, ending passed migration waits, runs before the plan's load:
 * {@link runGatePass}.)
 */
export function planGatePass(input: {
  readonly gateOn: boolean;
  readonly paired: PairedRef | null;
  readonly pairedAt: Date | null;
  readonly groups: readonly PassGroup[];
  readonly now: Date;
}): GatePassPlan {
  const { gateOn, paired, pairedAt, now } = input;
  const admit = input.groups.flatMap((group) => {
    const change = admissionWithoutCall(group, { addedBy: group.addedBy, paired, gateOn, at: now });
    return change.admission === undefined ? [] : [{ group, change }];
  });
  if (!gateOn) return { admit, calls: [] };
  // Nothing to ask about with no account paired; a refusal's leave needs none, and stays owed.
  const asking = paired === null || pairedAt === null ? null : { pairedAt, now };

  const decided = new Set(admit.map(({ group }) => group.groupId));
  const due: { readonly call: PassCall; readonly attemptAt: Date | null }[] = [];
  for (const group of input.groups) {
    if (decided.has(group.groupId)) continue;
    if (asking !== null && isDueForCheck(group, asking)) due.push({ call: { kind: "check", group }, attemptAt: group.gateAttemptAt });
    else if (owesLeave(group, now)) due.push({ call: { kind: "leave", group }, attemptAt: group.leaveAttemptAt });
  }
  // ⚠ Basic groups' chat ids first — each can still answer with the supergroup it became, whose link folds
  // a new group that never rendered into it before that group's first verdict could refuse and leave it — then oldest attempt first, never attempted first of all. The sort is stable, so ties keep
  // the load's order.
  const order = (attemptAt: Date | null): number => attemptAt?.getTime() ?? -1;
  const migrationRank = (call: PassCall): number => (isBasicGroupId(call.group.currentChatId) ? 0 : 1);
  due.sort((a, b) => migrationRank(a.call) - migrationRank(b.call) || order(a.attemptAt) - order(b.attemptAt));
  return { admit, calls: due.slice(0, GATE_CALLS_PER_READ).map(({ call }) => call) };
}

/** The classifier's outcomes that are one group's, handled here; every other one ends the read. */
const PER_GROUP_OUTCOMES: ReadonlySet<SourceOutcome["kind"]> = new Set(["forbidden", "retry"]);

/**
 * ⚠⚠ **The read's gate pass**  — inside `enumerate`, after the health pair and before
 * the change set, so every release it makes renders in the same read. It loads the gate, plans the pass
 * ({@link planGatePass}), writes the admissions that need no call, then makes the calls in the plan's order:
 *
 * - **a check** — `getChatMember` for the group's current chat id and the paired account, following a
 *   `ChatMigrated` once as the webhook's check does (the link recorded, the call repeated on the new id
 *   when it names the same group). A `pending` group's answer is a **first verdict** (`firstVerdict`) —
 *   the only one that can refuse; a group with a verdict gets a **re-check** (`recheckVerdict`), which
 *   never leaves;
 * - **a leave** — `leaveChat`, only after a refusal committed: one this pass just wrote (a first verdict
 *   that *answered* "not a member"), or one owed from before; its outcome recorded as the webhook records
 *   its own (`left`, a `403` too, or `failed`).
 *
 * ⚠ **A group a link in this pass folded away is not asked about**: its chat id is the surviving
 * group's now, and its planned first verdict or leave would be about that group.
 *
 * Each answer is its own short compare-and-set write through the store: a signal that landed meanwhile
 * wins, and only the attempt is recorded. **One group's error is that group's** — a `400`/`403` or a
 * `5xx` leaves a pending group `check_failed` and any other group as it was, with the attempt recorded —
 * while a **read-wide outcome** (a throttle, a dead token, anything `fatal`) is rethrown with nothing
 * written for that group, and every verdict this pass already committed stays. **Never more than
 * {@link GATE_CALLS_PER_READ} calls**, a `ChatMigrated`'s repeat and a refusal's leave included.
 *
 * ⚠ **Leave only on proof**: nothing but a first verdict's answered "not a member", or a refusal already
 * recorded, reaches `leaveChat` — never an error, never a free signal, never a group on its way from
 * `collecting` to `stopped`.
 *
 * It logs no id, no name and nothing Telegram wrote: one warning per read that met one group's errors,
 * with the Connection and the outcomes' kinds; a pending group's failure reason is sealed with it.
 */
export async function runGatePass(session: SourceSession, calls: TelegramGroupCalls): Promise<void> {
  const store = session.received();
  const now = new Date();
  // ⚠⚠ Step 1: every migration wait whose ten minutes are up ends first — a collected
  // group's held messages released — so the group is judged normally below, and renders in this read.
  await store.endMigrationWaits(now);
  const loaded = await store.gatePass();
  const account = readPairedAccount(loaded.pairedAccount);
  const paired: PairedRef | null = account === null ? null : { userId: account.userId };
  const bot = { gateOn: loaded.gateOn, pairedAt: loaded.pairedAt };
  const plan = planGatePass({
    gateOn: loaded.gateOn,
    paired,
    pairedAt: loaded.pairedAt,
    groups: loaded.groups.map(passGroupOf),
    now,
  });

  for (const { group, change } of plan.admit) {
    await store.settleGate(group.groupId, group, bot, {
      write: change,
      // ⚠ A move into `collecting` always asks for the release, in the same write. Whether the
      // group still waits for its migration link is the row's to say, under the lock — the store postpones
      // the release then, and the wait's end makes it  — never this load's, which a link or the
      // sweep may have made stale before the write: a verdict written as "keep" on a wait already ended
      // would leave its messages held for good, and the sweep would delete them.
      held: change.admission?.admission === "collecting" ? "release" : "keep",
      revise: (opened) => withAdmissionEvidence(opened, change),
      attemptAt: null,
    });
  }
  if (plan.calls.length === 0) return;

  const pass = new Pass(session, calls, bot);
  try {
    for (const call of plan.calls) {
      if (!pass.canCall()) break;
      // ⚠ A group a link in this pass folded into another is gone, and its chat id is the other's now:
      // no call is made about it — its first verdict could otherwise leave the group it continues.
      if (pass.foldedAway(call.group)) continue;
      // The plan asks only with an account paired.
      if (call.kind === "check") {
        if (paired !== null) await pass.check(call.group, paired);
      } else if (call.group.admissionAt !== null) await pass.leave(call.group.groupId, call.group.currentChatId, call.group.admissionAt);
    }
  } finally {
    pass.warn(session.connectionId);
  }
}

/** One read's calls: the cap, the switch and pairing they are judged against, and the per-group errors met. */
class Pass {
  readonly #session: SourceSession;
  readonly #calls: TelegramGroupCalls;
  readonly #bot: GateBotFacts;
  #left = GATE_CALLS_PER_READ;
  readonly #failures: SourceOutcome["kind"][] = [];
  /** Each supergroup's chat id a `ChatMigrated` link in this pass gave to a group, and that group. */
  readonly #linked = new Map<number, string>();

  constructor(
    session: SourceSession,
    calls: TelegramGroupCalls,
    bot: GateBotFacts,
  ) {
    this.#session = session;
    this.#calls = calls;
    this.#bot = bot;
  }

  canCall(): boolean {
    return this.#left > 0;
  }

  /**
   * Whether a link this pass recorded gave the group's current chat id to another group — so it was the new
   * supergroup of a group asked about earlier in the pass, and the link folded it into that one.
   */
  foldedAway(group: PassGroup): boolean {
    const into = this.#linked.get(group.currentChatId);
    return into !== undefined && into !== group.groupId;
  }

  /** Asks about one group and writes what the answer changes; a refusal it writes is left at once. */
  async check(group: PassGroup, paired: PairedRef): Promise<void> {
    const at = new Date();
    // A link that folds a waiting new group names this one, and the call is repeated on it; one naming
    // another group. is not proof of anything, so a failure.
    const asked = await followingMigration(
      group.currentChatId,
      (chatId) => this.#spend(() => this.#calls.getChatMember(this.#session, chatId, paired.userId)),
      (migrated) => this.#link(group.groupId, migrated),
    );
    const answer: CheckAnswer =
      asked.kind === "answered"
        ? { kind: "answered", membership: asked.value }
        : { kind: "failed", reason: this.#perGroup(asked.error) };
    const { change, held, leave } =
      group.admission === "pending"
        ? firstVerdict(answer, { at, paired, admissionAt: group.admissionAt })
        : {
            ...recheckVerdict({ admission: group.admission === "stopped" ? "stopped" : "collecting", reason: group.reason }, answer, {
              at,
              paired,
            }),
            leave: false,
          };
    const settled = await this.#session.received().settleGate(group.groupId, group, this.#bot, {
      write: change,
      held,
      revise: (opened) => withAdmissionEvidence(opened, change),
      attemptAt: at,
    });
    // ⚠⚠ Leave only on proof: this first verdict answered "not a member", and its refusal is committed.
    if (settled && leave && asked.kind === "answered" && change.admission !== undefined && change.admission.at !== null) {
      if (this.canCall()) await this.leave(group.groupId, asked.chatId, change.admission.at);
    }
  }

  /**
   * Leaves a refused group and records how it went, only while it is still that refusal — as the webhook's
   * check does: `left` when Telegram said so, answered `403`, or named a supergroup that is another group's
   * (the old chat no longer exists); else `failed`, owed again in an hour.
   */
  async leave(groupId: string, chatId: number, refusedAt: Date): Promise<void> {
    const left = await followingMigration(
      chatId,
      (id) => this.#spend(() => this.#calls.leaveChat(this.#session, id)),
      (migrated) => this.#link(groupId, migrated),
    );
    const outcome = left.kind === "failed" ? leaveOutcomeOf(left.error) : "left";
    // A read-wide outcome ends the pass here, recording nothing; a `403` is `left`, never an error.
    if (left.kind === "failed" && outcome === "failed") this.#perGroup(left.error);
    await this.#session.received().recordLeave(groupId, refusedAt, outcome, new Date());
  }

  /** One warning for the read, when it met one group's errors: the Connection and the outcomes' kinds. */
  warn(connectionId: string): void {
    if (this.#failures.length === 0) return;
    const kinds = [...new Set(this.#failures)].sort().join(", ");
    logger.warn(
      `connection ${connectionId}: the gate pass met ${this.#failures.length} error(s) of one group each (${kinds}); ` +
        "those groups are asked again later",
    );
  }

  /**
   * Records the link a `ChatMigrated` names — always: it is a fact, and it costs no call — and answers it
   * only when a call is left to repeat on it; `undefined` otherwise, so the call is not repeated and the
   * group is asked on its new id by a later read (`followingMigration`'s rule, the webhook's too).
   */
  async #link(groupId: string, migrated: MigratedChat): Promise<{ readonly sameGroup: boolean } | undefined> {
    const linked = await this.#session.received().linkMigration(groupId, chatMigratedLink(migrated));
    if (linked.sameGroup) this.#linked.set(migrated.newChatId, groupId);
    return this.canCall() ? linked : undefined;
  }

  /** Counts one call against the read's twenty, then makes it. */
  #spend<T>(call: () => Promise<T>): Promise<T> {
    this.#left -= 1;
    return call();
  }

  /**
   * ⚠ **One group's error, or the read's**: a per-group outcome is counted and its reason answered; any
   * other is rethrown — the read ends, and what this pass committed stays.
   */
  #perGroup(error: unknown): string {
    const outcome = classifyTelegramError(error);
    if (!PER_GROUP_OUTCOMES.has(outcome.kind)) throw error;
    this.#failures.push(outcome.kind);
    return outcome.reason;
  }
}

/** A loaded group as the plan reads it: who added the bot, from a pending group's document. */
function passGroupOf(group: ReceivedGateGroup): PassGroup {
  const { groupDocument, ...columns } = group;
  return { ...columns, addedBy: groupDocument === null ? null : addedByOf(groupDocument) };
}

const logger = new Logger("TelegramGatePass");
