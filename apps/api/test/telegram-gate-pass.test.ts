import { describe, expect, it } from "vitest";
import { type Membership, recheckVerdict } from "../src/modules/ingestion/sources/telegram/admission.js";
import {
  GATE_CALLS_PER_READ,
  type PassGroup,
  isDueForCheck,
  owesLeave,
  planGatePass,
} from "../src/modules/ingestion/sources/telegram/gate-pass.js";

/**
 * **The read's gate pass, as decisions: what is due for a check, what a re-check answer changes, and how
 * many calls one read makes**.
 *
 * Pure, row by row. Each row with a visible outcome has its scenario in
 * `integration/telegram-gate-pass.test.ts`.
 */

const NOW = new Date(Date.UTC(2026, 2, 10, 12, 0, 0));
const ago = (minutes: number): Date => new Date(NOW.getTime() - minutes * 60_000);
const HOUR = 60;
const DAY = 24 * HOUR;
/** The paired account linked a week ago — before every evidence time below unless a row says otherwise. */
const PAIRED_AT = ago(7 * DAY);

const group = (overrides: Partial<PassGroup>): PassGroup => ({
  groupId: "g",
  currentChatId: -4_555_000_001,
  linkWaitUntil: null,
  admission: "collecting",
  reason: "paired_account_is_member",
  admissionAt: ago(3 * DAY),
  gateCheckedAt: ago(3 * DAY),
  gateAttemptAt: null,
  botStatus: "member",
  leaveOutcome: null,
  leaveAttemptAt: null,
  activeSinceAttempt: false,
  activeSinceCheck: false,
  addedBy: null,
  ...overrides,
});

const due = (overrides: Partial<PassGroup>, pairedAt: Date = PAIRED_AT): boolean =>
  isDueForCheck(group(overrides), { pairedAt, now: NOW });

describe("which pending group the read asks about [spec §4.8 step 5]", () => {
  const pending = { admission: "pending", reason: "awaiting_check", gateCheckedAt: null } as const;

  it("asks at once about a group never asked about, waiting for a check or after a failed one", () => {
    expect(due({ ...pending, gateAttemptAt: null })).toBe(true);
    expect(due({ ...pending, reason: "check_failed", gateAttemptAt: null })).toBe(true);
  });

  it("asks again ten minutes after the last attempt, only if the group was active since", () => {
    expect(due({ ...pending, reason: "check_failed", gateAttemptAt: ago(10), activeSinceAttempt: true })).toBe(true);
    expect(due({ ...pending, reason: "check_failed", gateAttemptAt: ago(10), activeSinceAttempt: false })).toBe(false);
    expect(due({ ...pending, reason: "check_failed", gateAttemptAt: ago(9), activeSinceAttempt: true })).toBe(false);
  });

  it("never asks about a group waiting for pairing, nor one the bot is no longer in", () => {
    expect(due({ ...pending, reason: "awaiting_pairing" })).toBe(false);
    expect(due({ ...pending, botStatus: "left" })).toBe(false);
    expect(due({ ...pending, botStatus: "kicked" })).toBe(false);
    // No status recorded yet is present: the group wrote to us.
    expect(due({ ...pending, botStatus: null })).toBe(true);
  });
});

describe("a group in its migration wait is never asked about", () => {
  // A converted group's new id, before its link: its deadline is still set. The pass ends passed waits
  // before it plans, so a deadline still set here is one whose ten minutes are not up.
  const waiting = { linkWaitUntil: new Date(NOW.getTime() + 60_000) } as const;

  it("whatever it is, while it waits", () => {
    expect(due({ ...waiting, admission: "pending", reason: "awaiting_check", gateCheckedAt: null })).toBe(false);
    expect(due({ ...waiting, gateCheckedAt: null })).toBe(false);
    expect(due({ ...waiting, admission: "stopped", reason: "paired_account_left", gateCheckedAt: null })).toBe(false);
    // Once its wait ended, it is judged as any group.
    expect(due({ linkWaitUntil: null, admission: "pending", reason: "awaiting_check", gateCheckedAt: null })).toBe(true);
  });

  it("may be collected with no call while it waits — its release is the wait's end's", () => {
    const plan = planGatePass({
      gateOn: false,
      paired: null,
      pairedAt: null,
      groups: [group({ ...waiting, admission: "pending", reason: "awaiting_check", gateCheckedAt: null })],
      now: NOW,
    });
    expect(plan.admit.map(({ change }) => change.admission)).toEqual([{ admission: "collecting", reason: "gate_off", at: NOW }]);
    expect(plan.calls).toEqual([]);
  });
});

describe("which collected group the read asks about again [spec §4.8 step 5]", () => {
  it("asks about a group never checked, and a group collected only because the switch was off", () => {
    expect(due({ gateCheckedAt: null })).toBe(true);
    // A `gate_off` group has no membership evidence, whatever else is recorded.
    expect(due({ reason: "gate_off", gateCheckedAt: ago(HOUR) })).toBe(true);
  });

  it("asks after a new pairing about a group last checked before it", () => {
    expect(due({ gateCheckedAt: ago(2 * HOUR) }, ago(HOUR))).toBe(true);
    expect(due({ gateCheckedAt: ago(HOUR) }, ago(2 * HOUR))).toBe(false);
  });

  it("asks a day after it last asked or heard, only if the group was active since the last check", () => {
    expect(due({ gateCheckedAt: ago(2 * DAY), gateAttemptAt: ago(DAY), activeSinceCheck: true })).toBe(true);
    expect(due({ gateCheckedAt: ago(2 * DAY), gateAttemptAt: ago(DAY), activeSinceCheck: false })).toBe(false);
    expect(due({ gateCheckedAt: ago(2 * DAY), gateAttemptAt: ago(DAY - 1), activeSinceCheck: true })).toBe(false);
    // ⚠ The day counts from the later of the last attempt and the last evidence: a group a free signal
    // decided an hour ago is not asked about at the next read.
    expect(due({ gateCheckedAt: ago(HOUR), gateAttemptAt: null, activeSinceCheck: true })).toBe(false);
    expect(due({ gateCheckedAt: ago(DAY), gateAttemptAt: null, activeSinceCheck: true })).toBe(true);
  });

  it("waits ten minutes after any attempt, even for a group that is otherwise due", () => {
    expect(due({ gateCheckedAt: null, gateAttemptAt: ago(9) })).toBe(false);
    expect(due({ gateCheckedAt: null, gateAttemptAt: ago(10) })).toBe(true);
    expect(due({ reason: "gate_off", gateCheckedAt: null, gateAttemptAt: ago(9) })).toBe(false);
  });

  it("never asks about a group the bot is no longer in", () => {
    expect(due({ gateCheckedAt: null, botStatus: "left" })).toBe(false);
    expect(due({ gateCheckedAt: null, botStatus: "kicked" })).toBe(false);
  });
});

describe("which stopped group the read asks about again [spec §4.8 step 5]", () => {
  const stopped = { admission: "stopped", reason: "paired_account_not_member" } as const;

  it("asks daily whatever the activity: its messages are dropped, so silence proves nothing", () => {
    expect(due({ ...stopped, gateCheckedAt: ago(2 * DAY), gateAttemptAt: ago(DAY), activeSinceCheck: false })).toBe(true);
    expect(due({ ...stopped, gateCheckedAt: ago(2 * DAY), gateAttemptAt: ago(DAY - 1) })).toBe(false);
    expect(due({ ...stopped, reason: "paired_account_left", gateCheckedAt: ago(DAY), gateAttemptAt: null })).toBe(true);
    expect(due({ ...stopped, reason: "paired_account_left", gateCheckedAt: ago(HOUR), gateAttemptAt: null })).toBe(false);
  });

  it("asks after a new pairing, ten minutes after any attempt", () => {
    expect(due({ ...stopped, gateCheckedAt: ago(2 * HOUR) }, ago(HOUR))).toBe(true);
    expect(due({ ...stopped, gateCheckedAt: ago(2 * HOUR), gateAttemptAt: ago(5) }, ago(HOUR))).toBe(false);
  });

  it("never asks about a group the bot is no longer in", () => {
    expect(due({ ...stopped, gateCheckedAt: ago(2 * DAY), botStatus: "kicked" })).toBe(false);
  });
});

describe("a refused group is never asked about again [spec §4.8 step 5]", () => {
  it("whatever its times, its pairing or its activity", () => {
    const refused = { admission: "refused", reason: "paired_account_not_member" } as const;
    expect(due({ ...refused, gateCheckedAt: null })).toBe(false);
    expect(due({ ...refused, gateCheckedAt: ago(30 * DAY), activeSinceCheck: true, activeSinceAttempt: true })).toBe(false);
    expect(due({ ...refused, gateCheckedAt: ago(2 * HOUR) }, ago(HOUR))).toBe(false);
  });
});

describe("which leave the read owes [spec §4.8 step 6, §4.7 step 4]", () => {
  const refused = { admission: "refused", reason: "paired_account_not_member", admissionAt: ago(2 * HOUR) } as const;
  const owes = (overrides: Partial<PassGroup>): boolean => owesLeave(group({ ...refused, ...overrides }), NOW);

  it("owes a failed leave again an hour after the last attempt, while the bot is there", () => {
    expect(owes({ leaveOutcome: "failed", leaveAttemptAt: ago(HOUR) })).toBe(true);
    expect(owes({ leaveOutcome: "failed", leaveAttemptAt: ago(HOUR - 1) })).toBe(false);
    expect(owes({ leaveOutcome: "failed", leaveAttemptAt: ago(HOUR), botStatus: "left" })).toBe(false);
    expect(owes({ leaveOutcome: "failed", leaveAttemptAt: ago(HOUR), botStatus: "kicked" })).toBe(false);
  });

  it("owes a leave never recorded — a crash between the refusal and the leave — once the refusal is a minute old", () => {
    expect(owes({ leaveOutcome: null, leaveAttemptAt: null })).toBe(true);
    // The webhook's own leave follows its refusal within seconds: the read does not race it.
    expect(owes({ leaveOutcome: null, leaveAttemptAt: null, admissionAt: new Date(NOW.getTime() - 30_000) })).toBe(false);
  });

  it("owes nothing once the bot left, and nothing for a group that is not refused", () => {
    expect(owes({ leaveOutcome: "left", leaveAttemptAt: ago(3 * HOUR) })).toBe(false);
    expect(owesLeave(group({ leaveOutcome: "failed", leaveAttemptAt: ago(3 * HOUR) }), NOW)).toBe(false);
    expect(owesLeave(group({ admission: "stopped", leaveOutcome: null }), NOW)).toBe(false);
  });
});

describe("what a re-check's answer changes — the bot never leaves", () => {
  const PAIRED = { userId: 5_550_000_931 };
  const AT = NOW;
  const MEMBER: Membership = { status: "member" };
  const LEFT: Membership = { status: "left" };
  const answered = (admission: "collecting" | "stopped", reason: PassGroup["reason"], membership: Membership) =>
    recheckVerdict({ admission, reason }, { kind: "answered", membership }, { at: AT, paired: PAIRED });
  const evidence = (membership: Membership) => ({
    source: "get_chat_member",
    at: AT.getTime() / 1000,
    paired_user_id: PAIRED.userId,
    status: membership.status,
  });

  it("collecting + member-like → the check time only", () => {
    expect(answered("collecting", "paired_account_is_member", MEMBER)).toEqual({ change: { gateCheckedAt: AT }, held: "keep" });
    expect(answered("collecting", "added_by_paired_account", { status: "restricted", isMember: true })).toEqual({
      change: { gateCheckedAt: AT },
      held: "keep",
    });
  });

  it("⚠ collecting only because the switch was off + member-like → collected because the Owner is a member", () => {
    // Its reason was true only while the switch was off; left as it was, the list would go on saying so.
    expect(answered("collecting", "gate_off", MEMBER)).toEqual({
      change: {
        admission: { admission: "collecting", reason: "paired_account_is_member", at: AT },
        gateCheckedAt: AT,
        decidedBy: evidence(MEMBER),
      },
      held: "keep",
    });
  });

  it.each<[string, Membership]>([
    ["left", LEFT],
    ["kicked", { status: "kicked" }],
    ["restricted, no longer a member", { status: "restricted", isMember: false }],
  ])("collecting + not a member (%s) → stopped, and nothing about a leave", (_, membership) => {
    for (const reason of ["paired_account_is_member", "gate_off"] as const) {
      expect(answered("collecting", reason, membership)).toEqual({
        change: {
          admission: { admission: "stopped", reason: "paired_account_not_member", at: AT },
          gateCheckedAt: AT,
          decidedBy: evidence(membership),
        },
        held: "keep",
      });
    }
  });

  it("stopped + member-like → collected again", () => {
    for (const reason of ["paired_account_not_member", "paired_account_left"] as const) {
      expect(answered("stopped", reason, MEMBER)).toEqual({
        change: {
          admission: { admission: "collecting", reason: "paired_account_is_member", at: AT },
          gateCheckedAt: AT,
          decidedBy: evidence(MEMBER),
        },
        held: "release",
      });
    }
  });

  it("stopped + not a member → the check time only", () => {
    expect(answered("stopped", "paired_account_not_member", LEFT)).toEqual({ change: { gateCheckedAt: AT }, held: "keep" });
  });

  it("any failure → nothing but the attempt the caller records: the verdict stands", () => {
    for (const admission of ["collecting", "stopped"] as const) {
      expect(
        recheckVerdict(
          { admission, reason: "paired_account_is_member" },
          { kind: "failed", reason: "Telegram answered getChatMember 500 …" },
          { at: AT, paired: PAIRED },
        ),
      ).toEqual({ change: {}, held: "keep" });
    }
  });
});

describe("what one read does, in what order, and how many calls it makes [spec §4.8 steps 2–7]", () => {
  const PAIRED = { userId: 5_550_000_941 };
  const STRANGER = { id: 5_550_000_942, is_bot: false, first_name: "Radu", at: ago(3 * DAY).getTime() / 1000 };
  const byOwner = { ...STRANGER, id: PAIRED.userId, first_name: "Ilse" };
  const named = (groupId: string, overrides: Partial<PassGroup>): PassGroup => group({ groupId, ...overrides });
  const pendingCheck = { admission: "pending", reason: "awaiting_check", gateCheckedAt: null } as const;
  const owedLeave = {
    admission: "refused",
    reason: "paired_account_not_member",
    admissionAt: ago(2 * DAY),
    leaveOutcome: "failed",
  } as const;
  const plan = (groups: readonly PassGroup[], bot: { gateOn: boolean; paired: boolean } = { gateOn: true, paired: true }) =>
    planGatePass({
      gateOn: bot.gateOn,
      paired: bot.paired ? PAIRED : null,
      pairedAt: bot.paired ? PAIRED_AT : null,
      groups,
      now: NOW,
    });
  const called = (groups: readonly PassGroup[]) => plan(groups).calls.map((call) => `${call.kind} ${call.group.groupId}`);

  it("with the switch off, collects every undecided group with no call, and leaves every verdict as it is", () => {
    const result = plan(
      [
        named("waiting-for-pairing", { admission: "pending", reason: "awaiting_pairing", admissionAt: null }),
        named("waiting-for-a-check", { ...pendingCheck, admissionAt: ago(HOUR) }),
        named("check-failed", { ...pendingCheck, reason: "check_failed", admissionAt: ago(2 * HOUR), gateAttemptAt: ago(HOUR) }),
        named("collected", { gateCheckedAt: null }),
        named("refused", owedLeave),
        named("stopped", { admission: "stopped", reason: "paired_account_left", gateCheckedAt: ago(2 * DAY) }),
      ],
      { gateOn: false, paired: true },
    );
    expect(result.calls).toEqual([]);
    expect(result.admit.map(({ group, change }) => [group.groupId, change.admission])).toEqual([
      ["waiting-for-pairing", { admission: "collecting", reason: "gate_off", at: NOW }],
      ["waiting-for-a-check", { admission: "collecting", reason: "gate_off", at: NOW }],
      ["check-failed", { admission: "collecting", reason: "gate_off", at: NOW }],
    ]);
    expect(result.admit.every(({ change }) => change.decidedBy?.source === "switch")).toBe(true);
  });

  it("with the switch on and no account paired, asks nothing and decides nothing — a leave still owed is still made", () => {
    const result = plan(
      [
        named("waiting", { admission: "pending", reason: "awaiting_pairing", gateCheckedAt: null }),
        named("gate-off", { reason: "gate_off" }),
        named("refused", { ...owedLeave, leaveAttemptAt: ago(2 * HOUR) }),
      ],
      { gateOn: true, paired: false },
    );
    expect(result.admit).toEqual([]);
    expect(result.calls.map((call) => `${call.kind} ${call.group.groupId}`)).toEqual(["leave refused"]);
  });

  it("admits with no call a pending group the paired account added, and asks about a stranger's", () => {
    const result = plan([
      named("added-by-owner", { ...pendingCheck, addedBy: byOwner }),
      named("added-by-stranger", { ...pendingCheck, addedBy: STRANGER }),
    ]);
    expect(result.admit).toEqual([
      {
        group: expect.objectContaining({ groupId: "added-by-owner" }),
        change: expect.objectContaining({
          admission: { admission: "collecting", reason: "added_by_paired_account", at: new Date(byOwner.at * 1000) },
        }),
      },
    ]);
    expect(result.calls.map((call) => `${call.kind} ${call.group.groupId}`)).toEqual(["check added-by-stranger"]);
  });

  it("asks about due groups and owes due leaves, oldest attempt first, never-attempted first of all", () => {
    expect(
      called([
        named("checked-an-hour-ago", { ...pendingCheck, reason: "check_failed", gateAttemptAt: ago(HOUR), activeSinceAttempt: true }),
        named("leave-two-hours-ago", { ...owedLeave, leaveAttemptAt: ago(2 * HOUR) }),
        named("never-asked", { gateCheckedAt: null }),
        named("not-due", { gateCheckedAt: ago(HOUR) }),
        named("stopped-two-days-ago", { admission: "stopped", reason: "paired_account_not_member", gateCheckedAt: ago(2 * DAY), gateAttemptAt: ago(2 * DAY) }),
      ]),
    ).toEqual(["check never-asked", "check stopped-two-days-ago", "leave leave-two-hours-ago", "check checked-an-hour-ago"]);
  });

  it("⚠ asks first on every basic group's chat id — one that can still answer with a migration — then on supergroups'", () => {
    // A basic group converted with its link lost answers any call with the supergroup it became, and that
    // link folds the new group into it — so it is asked before a supergroup's first verdict could refuse
    // and leave the group it continues. Oldest attempt first within each.
    const supergroup = (n: number) => -1_004_555_000_000 - n;
    expect(
      called([
        named("new-supergroup", { ...pendingCheck, currentChatId: supergroup(1) }),
        named("leave-in-supergroup", { ...owedLeave, currentChatId: supergroup(2), leaveAttemptAt: ago(2 * DAY) }),
        named("stopped-basic", { admission: "stopped", reason: "paired_account_left", gateCheckedAt: null, gateAttemptAt: ago(2 * DAY) }),
        named("collected-supergroup", { currentChatId: supergroup(3), gateCheckedAt: null }),
        named("leave-in-basic", { ...owedLeave, leaveAttemptAt: ago(3 * DAY) }),
      ]),
    ).toEqual([
      "leave leave-in-basic",
      "check stopped-basic",
      "check new-supergroup",
      "check collected-supergroup",
      "leave leave-in-supergroup",
    ]);
  });

  it("makes at most twenty calls: of twenty-five due groups, the five asked most recently wait for the next read", () => {
    const groups = Array.from({ length: 25 }, (_, index) =>
      named(`g${index}`, { gateCheckedAt: null, gateAttemptAt: ago(DAY + 25 - index) }),
    );
    expect(GATE_CALLS_PER_READ).toBe(20);
    expect(called(groups)).toEqual(Array.from({ length: 20 }, (_, index) => `check g${index}`));
  });
});
