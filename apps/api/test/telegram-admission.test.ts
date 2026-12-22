import { describe, expect, it } from "vitest";
import {
  type Admission,
  type AdmissionReason,
  type GateSignal,
  type GroupGate,
  type Membership,
  admissionSignal,
  groupLock,
  initialAdmission,
  migrationWaitUntil,
  planDelivery,
  storeDecision,
} from "../src/modules/ingestion/sources/telegram/admission.js";

/** Synthetic people: the paired account, a stranger, and Telegram's anonymous-admin placeholder. */
const OWNER = { id: 5_550_000_901, first_name: "Ilse", last_name: "Marchetti", is_bot: false };
const STRANGER = { id: 5_550_000_902, first_name: "Radu", is_bot: false };
const ANONYMOUS_ADMIN_BOT = { id: 1_087_968_824, first_name: "Group", username: "GroupAnonymousBot", is_bot: true };
const PAIRED = { userId: OWNER.id };

const T = (minute: number): Date => new Date(Date.UTC(2026, 2, 4, 9, minute));
const seconds = (date: Date): number => date.getTime() / 1000;

const LEFT: Membership = { status: "left" };
const KICKED: Membership = { status: "kicked" };
const MEMBER: Membership = { status: "member" };
const ADMIN: Membership = { status: "administrator" };

/** A group as the webhook reads it under its lock, its evidence at minute 10 unless a row says otherwise. */
const group = (admission: Admission, reason: AdmissionReason, fields: Partial<GroupGate> = {}): GroupGate => ({
  admission,
  reason,
  admissionAt: T(10),
  gateCheckedAt: null,
  botStatus: "member",
  botStatusAt: T(10),
  ...fields,
});

const botAdded = (performer: typeof OWNER | typeof STRANGER | typeof ANONYMOUS_ADMIN_BOT, at = T(20), old: Membership = LEFT): GateSignal => ({
  kind: "botMembership",
  at,
  performer,
  old,
  now: MEMBER,
});

const EVERY_STATE: readonly GroupGate[] = [
  group("pending", "awaiting_check"),
  group("pending", "check_failed"),
  group("collecting", "paired_account_is_member"),
  group("refused", "paired_account_not_member", { botStatus: "left" }),
  group("stopped", "paired_account_left"),
];

/**
 * **The owner gate's decision tables, row by row**.
 *
 * The functions are pure — a group's admission and a signal in, what to write out — so every row of the
 * spec's tables is a unit row here; the webhook's end-to-end behaviour for the rows with a visible
 * outcome is `integration/telegram-gate.test.ts`'s. Every id and name is synthetic.
 */

describe("what to do with a message, by admission [spec §4.5]", () => {
  it.each<[Admission, "store" | "hold" | "drop"]>([
    ["collecting", "store"],
    ["pending", "hold"],
    ["refused", "drop"],
    ["stopped", "drop"],
  ])("a message in a %s group is %s", (admission, decision) => {
    expect(storeDecision(admission)).toBe(decision);
  });

  // ⚠ The migration wait: a collecting group's messages are held until it ends.
  it.each<[Admission, "store" | "hold" | "drop"]>([
    ["collecting", "hold"],
    ["pending", "hold"],
    ["refused", "drop"],
    ["stopped", "drop"],
  ])("a message in a %s group waiting for its migration link is %s", (admission, decision) => {
    expect(storeDecision(admission, true)).toBe(decision);
  });
});

describe("the migration wait a new group starts with", () => {
  const created = new Date(Date.UTC(2026, 2, 4, 10, 0, 1));

  it("is ten minutes on our clock for a group keyed by a supergroup id", () => {
    expect(migrationWaitUntil(-1_004_012_345_678, created)).toEqual(new Date(Date.UTC(2026, 2, 4, 10, 10, 1)));
    expect(migrationWaitUntil(-1_000_000_000_001, created)).toEqual(new Date(Date.UTC(2026, 2, 4, 10, 10, 1)));
  });

  it("is none for a group keyed by a basic group's id — the link's own group included", () => {
    expect(migrationWaitUntil(-4_012_345_678, created)).toBeNull();
    expect(migrationWaitUntil(-999_999_999_999, created)).toBeNull();
  });
});

describe("a new group's initial admission [spec §4.4]", () => {
  it("is collecting / gate_off with the switch off, whether or not an account is paired", () => {
    expect(initialAdmission({ gateOn: false, paired: false })).toEqual({ admission: "collecting", reason: "gate_off" });
    expect(initialAdmission({ gateOn: false, paired: true })).toEqual({ admission: "collecting", reason: "gate_off" });
  });

  it("waits for pairing with the switch on and no paired account, and for a check with one", () => {
    expect(initialAdmission({ gateOn: true, paired: false })).toEqual({ admission: "pending", reason: "awaiting_pairing" });
    expect(initialAdmission({ gateOn: true, paired: true })).toEqual({ admission: "pending", reason: "awaiting_check" });
  });
});

describe("the free signals [spec §4.6]", () => {
  const on = { paired: PAIRED, gateOn: true };

  describe("the bot added (old status left or kicked → member-like)", () => {
    it.each(EVERY_STATE.map((state) => [`${state.admission} / ${state.reason}`, state] as const))(
      "by the paired account: %s → collecting / added_by_paired_account, membership evidence at the add",
      (_, state) => {
        expect(admissionSignal(state, botAdded(OWNER), on)).toEqual({
          admission: { admission: "collecting", reason: "added_by_paired_account", at: T(20) },
          gateCheckedAt: T(20),
          botStatus: { status: "member", at: T(20) },
          addedBy: { ...OWNER, at: seconds(T(20)) },
          decidedBy: { source: "my_chat_member", at: seconds(T(20)), paired_user_id: OWNER.id, status: "member" },
        });
      },
    );

    it.each(EVERY_STATE.map((state) => [`${state.admission} / ${state.reason}`, state] as const))(
      "by anyone else: %s → pending / awaiting_check, a new fact that clears the leave and the check times",
      (_, state) => {
        expect(admissionSignal({ ...state, gateCheckedAt: T(5) }, botAdded(STRANGER), on)).toEqual({
          admission: { admission: "pending", reason: "awaiting_check", at: T(20) },
          gateCheckedAt: null,
          clearLeaveAndAttempts: true,
          botStatus: { status: "member", at: T(20) },
          addedBy: { ...STRANGER, at: seconds(T(20)) },
          decidedBy: { source: "my_chat_member", at: seconds(T(20)), paired_user_id: OWNER.id, status: "member" },
        });
      },
    );

    it("by anyone else with no paired account → pending / awaiting_pairing", () => {
      expect(admissionSignal(group("pending", "awaiting_pairing", { admissionAt: null }), botAdded(OWNER), { paired: null, gateOn: true }))
        .toMatchObject({ admission: { admission: "pending", reason: "awaiting_pairing", at: T(20) }, addedBy: { id: OWNER.id } });
    });

    it("by Telegram's anonymous-admin placeholder → pending, never the paired account's add", () => {
      expect(admissionSignal(group("collecting", "paired_account_is_member"), botAdded(ANONYMOUS_ADMIN_BOT), on)).toMatchObject({
        admission: { admission: "pending", reason: "awaiting_check" },
      });
    });

    it("with the switch off, by anyone, in any state → collecting / gate_off, a new fact that clears the leave and the check times", () => {
      for (const state of EVERY_STATE) {
        for (const performer of [OWNER, STRANGER]) {
          expect(admissionSignal({ ...state, gateCheckedAt: T(5) }, botAdded(performer), { paired: PAIRED, gateOn: false })).toMatchObject({
            admission: { admission: "collecting", reason: "gate_off", at: T(20) },
            gateCheckedAt: null,
            clearLeaveAndAttempts: true,
          });
        }
      }
    });

    it("from kicked, and from restricted and not a member, counts as an add; restricted and a member does not", () => {
      const state = group("stopped", "paired_account_left");
      expect(admissionSignal(state, botAdded(OWNER, T(20), KICKED), on).admission?.admission).toBe("collecting");
      expect(admissionSignal(state, botAdded(OWNER, T(20), { status: "restricted", isMember: false }), on).admission?.admission).toBe("collecting");
      expect(admissionSignal(state, botAdded(OWNER, T(20), { status: "restricted", isMember: true }), on)).toEqual({
        botStatus: { status: "member", at: T(20) },
      });
    });

    it("the first add a new group ever hears of applies whatever its initial admission", () => {
      expect(admissionSignal(group("pending", "awaiting_check", { admissionAt: null, botStatus: null, botStatusAt: null }), botAdded(OWNER), on))
        .toMatchObject({ admission: { admission: "collecting", reason: "added_by_paired_account" } });
    });
  });

  describe("the bot's own removal, promotion and demotion", () => {
    it.each<[string, Membership, Membership]>([
      ["left", MEMBER, LEFT],
      ["kicked", ADMIN, KICKED],
      ["promoted", MEMBER, ADMIN],
      ["demoted", ADMIN, MEMBER],
    ])("%s: only the bot's status, whatever the group's admission", (_, old, now) => {
      for (const state of EVERY_STATE) {
        expect(admissionSignal(state, { kind: "botMembership", at: T(20), performer: STRANGER, old, now }, on)).toEqual({
          botStatus: { status: now.status, at: T(20) },
        });
      }
    });
  });

  describe("the paired account joining", () => {
    const joined = (userIds: readonly number[], at = T(20)): GateSignal => ({ kind: "memberJoined", at, userIds, via: "service_message" });

    it.each(EVERY_STATE.filter((state) => state.admission !== "collecting").map((state) => [state.admission, state] as const))(
      "%s → collecting / paired_account_joined",
      (_, state) => {
        expect(admissionSignal(state, joined([STRANGER.id, OWNER.id]), on)).toEqual({
          admission: { admission: "collecting", reason: "paired_account_joined", at: T(20) },
          gateCheckedAt: T(20),
          decidedBy: { source: "service_message", at: seconds(T(20)), paired_user_id: OWNER.id },
        });
      },
    );

    it("collecting → only its membership evidence", () => {
      expect(admissionSignal(group("collecting", "added_by_paired_account"), joined([OWNER.id]), on)).toEqual({ gateCheckedAt: T(20) });
    });

    it("a member update naming the paired account counts the same", () => {
      expect(
        admissionSignal(group("stopped", "paired_account_left"), { kind: "memberJoined", at: T(20), userIds: [OWNER.id], via: "chat_member" }, on),
      ).toMatchObject({ admission: { admission: "collecting", reason: "paired_account_joined" }, decidedBy: { source: "chat_member" } });
    });

    it("anyone else joining changes nothing", () => {
      for (const state of EVERY_STATE) expect(admissionSignal(state, joined([STRANGER.id]), on)).toEqual({});
    });
  });

  describe("the paired account leaving or removed", () => {
    const left = (userId: number, at = T(20)): GateSignal => ({ kind: "memberLeft", at, userId, via: "service_message" });

    it("collecting → stopped / paired_account_left, and the bot stays", () => {
      expect(admissionSignal(group("collecting", "paired_account_joined"), left(OWNER.id), on)).toEqual({
        admission: { admission: "stopped", reason: "paired_account_left", at: T(20) },
        gateCheckedAt: T(20),
        decidedBy: { source: "service_message", at: seconds(T(20)), paired_user_id: OWNER.id },
      });
    });

    it.each(EVERY_STATE.filter((state) => state.admission !== "collecting").map((state) => [state.admission, state] as const))(
      "%s → admission unchanged; the leave is kept as the latest membership evidence",
      (_, state) => {
        expect(admissionSignal(state, left(OWNER.id), on)).toEqual({ gateCheckedAt: T(20) });
      },
    );

    it("anyone else leaving changes nothing", () => {
      expect(admissionSignal(group("collecting", "paired_account_joined"), left(STRANGER.id), on)).toEqual({});
    });

    it("with the switch off too: the table has no switch condition for it", () => {
      expect(admissionSignal(group("collecting", "gate_off"), left(OWNER.id), { paired: PAIRED, gateOn: false })).toMatchObject({
        admission: { admission: "stopped", reason: "paired_account_left", at: T(20) },
      });
    });
  });

  describe("no paired account", () => {
    it("names nobody: no member event changes anything", () => {
      const state = group("pending", "awaiting_pairing");
      expect(admissionSignal(state, { kind: "memberJoined", at: T(20), userIds: [OWNER.id], via: "service_message" }, { paired: null, gateOn: true })).toEqual({});
      expect(admissionSignal(state, { kind: "memberLeft", at: T(20), userId: OWNER.id, via: "chat_member" }, { paired: null, gateOn: true })).toEqual({});
    });
  });

  describe("only when newer than the evidence", () => {
    it("a retry re-applies the same date and changes nothing", () => {
      const added = group("collecting", "added_by_paired_account", { admissionAt: T(20), botStatusAt: T(20), gateCheckedAt: T(20) });
      expect(admissionSignal(added, botAdded(OWNER), on)).toEqual({});
      const stopped = group("stopped", "paired_account_left", { admissionAt: T(20) });
      expect(admissionSignal(stopped, { kind: "memberLeft", at: T(20), userId: OWNER.id, via: "service_message" }, on)).toEqual({});
      const back = group("collecting", "paired_account_joined", { admissionAt: T(20), gateCheckedAt: T(20) });
      expect(admissionSignal(back, { kind: "memberJoined", at: T(20), userIds: [OWNER.id], via: "service_message" }, on)).toEqual({});
    });

    it("an older signal never overrides newer evidence", () => {
      // The paired account left at minute 30; its join from minute 25 arrives late.
      const stopped = group("stopped", "paired_account_left", { admissionAt: T(30) });
      expect(admissionSignal(stopped, { kind: "memberJoined", at: T(25), userIds: [OWNER.id], via: "service_message" }, on)).toEqual({});
      // A stranger's re-add older than the paired account's own add.
      const added = group("collecting", "added_by_paired_account", { admissionAt: T(30), botStatusAt: T(30) });
      expect(admissionSignal(added, botAdded(STRANGER, T(25)), on)).toEqual({});
    });

    it("a member event older than the latest membership evidence changes nothing, in either order", () => {
      // A stranger's group waits; the Owner's leave at 30 lands first, then their join from 25.
      const waiting = admissionSignal(group("pending", "awaiting_check", { admissionAt: T(10) }), { kind: "memberLeft", at: T(30), userId: OWNER.id, via: "service_message" }, on);
      expect(waiting).toEqual({ gateCheckedAt: T(30) });
      const afterLeave = group("pending", "awaiting_check", { admissionAt: T(10), gateCheckedAt: T(30) });
      expect(admissionSignal(afterLeave, { kind: "memberJoined", at: T(25), userIds: [OWNER.id], via: "service_message" }, on)).toEqual({});
      // A collected group: the Owner's join at 30 is the newest word; their leave from 25 lands after it.
      const afterJoin = group("collecting", "added_by_paired_account", { admissionAt: T(10), gateCheckedAt: T(30) });
      expect(admissionSignal(afterJoin, { kind: "memberLeft", at: T(25), userId: OWNER.id, via: "service_message" }, on)).toEqual({});
    });

    it("the bot's leave delivered before its join: the older join never re-admits", () => {
      const out = group("pending", "awaiting_check", { admissionAt: null, botStatus: "left", botStatusAt: T(30) });
      expect(admissionSignal(out, botAdded(OWNER, T(25)), on)).toEqual({});
    });

    it("an add older than the admission's evidence but newer than the bot's status records the status and the adder only", () => {
      const joined = group("collecting", "paired_account_joined", { admissionAt: T(30), botStatus: null, botStatusAt: null });
      expect(admissionSignal(joined, botAdded(STRANGER, T(25)), on)).toEqual({
        botStatus: { status: "member", at: T(25) },
        addedBy: { ...STRANGER, at: seconds(T(25)) },
      });
    });
  });
});

describe("what one delivery comes to [spec §4.5, §4.6]", () => {
  const message = { signal: null, at: T(40), lock: "update" as const, addedBy: null, waiting: false, migrated: false };

  describe("a pending group's next update", () => {
    it("admits a group the paired account added before pairing, with no call, from the add's own evidence", () => {
      const queued = group("pending", "awaiting_check", { admissionAt: T(20), botStatusAt: T(20) });
      const plan = planDelivery({ ...message, group: queued, paired: PAIRED, gateOn: true, addedBy: { ...OWNER, at: seconds(T(20)) } });
      expect(plan).toEqual({
        change: {
          admission: { admission: "collecting", reason: "added_by_paired_account", at: T(20) },
          gateCheckedAt: T(20),
          decidedBy: { source: "my_chat_member", at: seconds(T(20)), paired_user_id: OWNER.id },
        },
        release: true,
        message: "store",
        migrationNoise: false,
      });
    });

    it("does the same when the group still says awaiting_pairing because it was created as the account paired", () => {
      const racing = group("pending", "awaiting_pairing", { admissionAt: T(20) });
      const plan = planDelivery({ ...message, group: racing, paired: PAIRED, gateOn: true, addedBy: { ...OWNER, at: seconds(T(20)) } });
      expect(plan.change.admission).toEqual({ admission: "collecting", reason: "added_by_paired_account", at: T(20) });
    });

    it("moves a group still waiting for pairing to awaiting_check once an account is paired, and holds the message", () => {
      const racing = group("pending", "awaiting_pairing", { admissionAt: null });
      expect(planDelivery({ ...message, group: racing, paired: PAIRED, gateOn: true, addedBy: { ...STRANGER, at: seconds(T(5)) } })).toEqual({
        change: { admission: { admission: "pending", reason: "awaiting_check", at: null } },
        release: false,
        message: "hold",
        migrationNoise: false,
      });
    });

    it("leaves a stranger's group waiting for its check, and holds the message", () => {
      const waiting = group("pending", "awaiting_check");
      expect(planDelivery({ ...message, group: waiting, paired: PAIRED, gateOn: true, addedBy: { ...STRANGER, at: seconds(T(10)) } })).toEqual({
        change: {},
        release: false,
        message: "hold",
        migrationNoise: false,
      });
    });

    it("with no paired account, holds the message and changes nothing", () => {
      const waiting = group("pending", "awaiting_pairing", { admissionAt: null });
      expect(planDelivery({ ...message, group: waiting, paired: null, gateOn: true, addedBy: { ...OWNER, at: seconds(T(5)) } })).toEqual({
        change: {},
        release: false,
        message: "hold",
        migrationNoise: false,
      });
    });

    it("with the switch off, collects it as gate_off and releases what it held", () => {
      const waiting = group("pending", "check_failed");
      expect(planDelivery({ ...message, group: waiting, paired: PAIRED, gateOn: false })).toEqual({
        change: {
          admission: { admission: "collecting", reason: "gate_off", at: T(40) },
          decidedBy: { source: "switch", at: seconds(T(40)) },
        },
        release: true,
        message: "store",
        migrationNoise: false,
      });
    });

    it("decides nothing under a share lock: the next update or read will", () => {
      const queued = group("pending", "awaiting_check");
      expect(
        planDelivery({ ...message, lock: "share", group: queued, paired: PAIRED, gateOn: true, addedBy: { ...OWNER, at: seconds(T(10)) } }),
      ).toEqual({ change: {}, release: false, message: "hold", migrationNoise: false });
    });
  });

  describe("a message, by the admission it meets", () => {
    it.each<[Admission, AdmissionReason, "store" | "drop"]>([
      ["collecting", "paired_account_is_member", "store"],
      ["refused", "paired_account_not_member", "drop"],
      ["stopped", "paired_account_left", "drop"],
    ])("in a %s group (%s): %s", (admission, reason, decision) => {
      expect(planDelivery({ ...message, group: group(admission, reason), paired: PAIRED, gateOn: true })).toEqual({
        change: {},
        release: false,
        message: decision,
        migrationNoise: false,
      });
    });
  });

  describe("a membership event that changes the admission is kept if collecting before or after it", () => {
    const service = (signal: GateSignal, state: GroupGate) =>
      planDelivery({ ...message, signal, at: signal.at, group: state, paired: PAIRED, gateOn: true });

    it("the paired account leaving a collected group: the line is stored, the group stopped", () => {
      const plan = service({ kind: "memberLeft", at: T(20), userId: OWNER.id, via: "service_message" }, group("collecting", "paired_account_joined"));
      expect(plan).toMatchObject({ change: { admission: { admission: "stopped" } }, release: false, message: "store" });
    });

    it("the paired account joining a stopped group: collected, and the line is stored", () => {
      const plan = service({ kind: "memberJoined", at: T(20), userIds: [OWNER.id], via: "service_message" }, group("stopped", "paired_account_left"));
      expect(plan).toMatchObject({ change: { admission: { admission: "collecting" } }, release: true, message: "store" });
    });

    it("the paired account joining a waiting group releases what it held", () => {
      const plan = service({ kind: "memberJoined", at: T(20), userIds: [OWNER.id], via: "service_message" }, group("pending", "check_failed"));
      expect(plan).toMatchObject({ change: { admission: { admission: "collecting", reason: "paired_account_joined" } }, release: true, message: "store" });
    });

    it("the paired account's leave from a stopped group is dropped like any of its messages; only its evidence is kept", () => {
      const plan = service({ kind: "memberLeft", at: T(20), userId: OWNER.id, via: "service_message" }, group("stopped", "paired_account_left"));
      expect(plan).toEqual({ change: { gateCheckedAt: T(20) }, release: false, message: "drop", migrationNoise: false });
    });

    it("a stranger's re-add of a collected group: pending, and nothing to release", () => {
      const plan = service(botAdded(STRANGER), group("collecting", "paired_account_is_member"));
      expect(plan).toMatchObject({ change: { admission: { admission: "pending", reason: "awaiting_check" } }, release: false });
    });

    it("the paired account's add of a group that held a stranger's messages releases them", () => {
      const plan = service(botAdded(OWNER), group("pending", "awaiting_check"));
      expect(plan).toMatchObject({ change: { admission: { admission: "collecting" } }, release: true });
    });
  });

  describe("⚠ a group waiting for its migration link", () => {
    const waitingFor = (state: GroupGate, signal: GateSignal | null = null) =>
      planDelivery({ ...message, waiting: true, signal, at: signal?.at ?? message.at, group: state, paired: PAIRED, gateOn: true });

    it("holds a collected group's messages", () => {
      expect(waitingFor(group("collecting", "added_by_paired_account"))).toEqual({
        change: {},
        release: false,
        message: "hold",
        migrationNoise: false,
      });
    });

    it("writes a verdict as usual, and postpones its release: the wait's end releases", () => {
      const plan = waitingFor(group("pending", "awaiting_check"), botAdded(OWNER));
      expect(plan).toMatchObject({ change: { admission: { admission: "collecting", reason: "added_by_paired_account" } }, release: false });
      expect(waitingFor(group("pending", "check_failed"), { kind: "memberJoined", at: T(20), userIds: [OWNER.id], via: "service_message" }))
        .toMatchObject({ release: false, message: "hold" });
    });

    it("still drops a stopped or refused group's messages", () => {
      expect(waitingFor(group("stopped", "paired_account_left")).message).toBe("drop");
      expect(waitingFor(group("refused", "paired_account_not_member")).message).toBe("drop");
    });
  });

  describe("⚠ migration noise: the bot's addition under a linked group's supergroup id", () => {
    const underTheNewId = (state: GroupGate, signal: GateSignal) =>
      planDelivery({ ...message, migrated: true, signal, at: signal.at, group: state, paired: PAIRED, gateOn: true });
    const converterAdds = (by: typeof OWNER | typeof STRANGER): GateSignal => ({ kind: "botMembership", at: T(20), performer: by, old: LEFT, now: ADMIN });

    it.each<[string, GroupGate]>([
      ["a collected group", group("collecting", "paired_account_is_member")],
      ["a group collected with the switch off", group("collecting", "gate_off")],
      ["a stopped group", group("stopped", "paired_account_left")],
      ["a pending group", group("pending", "check_failed")],
      ["a group whose bot has no status recorded", group("collecting", "added_by_paired_account", { botStatus: null, botStatusAt: T(10) })],
    ])("with the bot present, in %s: the bot's status and nothing else — no reset, no claim", (_, state) => {
      expect(underTheNewId(state, converterAdds(STRANGER))).toEqual({
        change: { botStatus: { status: "administrator", at: T(20) } },
        release: false,
        message: storeDecision(state.admission),
        migrationNoise: true,
      });
    });

    it("with the bot recorded out, a re-add is the new fact it always is", () => {
      const kicked = group("collecting", "paired_account_is_member", { botStatus: "kicked" });
      expect(underTheNewId(kicked, converterAdds(STRANGER))).toMatchObject({
        change: { admission: { admission: "pending", reason: "awaiting_check" }, clearLeaveAndAttempts: true },
        migrationNoise: false,
      });
    });

    it("outside a linked group's supergroup id, the same add is 06's re-add", () => {
      const plan = planDelivery({ ...message, signal: converterAdds(STRANGER), at: T(20), group: group("collecting", "paired_account_is_member"), paired: PAIRED, gateOn: true });
      expect(plan).toMatchObject({ change: { admission: { admission: "pending" } }, migrationNoise: false });
    });

    it("a removal or promotion is only the bot's status anyway, and no noise", () => {
      const removed: GateSignal = { kind: "botMembership", at: T(20), performer: STRANGER, old: MEMBER, now: KICKED };
      expect(underTheNewId(group("collecting", "paired_account_is_member"), removed)).toMatchObject({
        change: { botStatus: { status: "kicked", at: T(20) } },
        migrationNoise: false,
      });
    });
  });
});

describe("the group's lock, taken once in the strongest mode the update needs [spec §5 step 6.4]", () => {
  it.each<[string, Parameters<typeof groupLock>[0], "share" | "update"]>([
    ["an ordinary message in a collected group", { changesGroupRow: false, admission: "collecting", gateOn: true, paired: true }, "share"],
    ["a title change, a bot membership, a member event naming the paired account", { changesGroupRow: true, admission: "collecting", gateOn: true, paired: true }, "update"],
    ["a message in a pending group, an account paired: its next update may decide it", { changesGroupRow: false, admission: "pending", gateOn: true, paired: true }, "update"],
    ["a message in a pending group, the switch off", { changesGroupRow: false, admission: "pending", gateOn: false, paired: false }, "update"],
    ["a message in a pending group with no paired account: nothing can decide it", { changesGroupRow: false, admission: "pending", gateOn: true, paired: false }, "share"],
    ["a message in a stopped group", { changesGroupRow: false, admission: "stopped", gateOn: true, paired: true }, "share"],
  ])("%s → %s", (_, input, lock) => {
    expect(groupLock(input)).toBe(lock);
  });
});
