import { describe, expect, it } from "vitest";
import {
  type Admission,
  type AdmissionReason,
  type MemberStatus,
  type Membership,
  firstVerdict,
  needsFirstVerdict,
} from "../src/modules/ingestion/sources/telegram/admission.js";
import { leaveOutcomeOf, readChatMember } from "../src/modules/ingestion/sources/telegram/membership.js";
import { BotApiError } from "../src/modules/ingestion/sources/telegram/telegram-api.js";

/**
 * **A stranger's group, checked at once: the webhook's claim rule and what a check answer changes**.
 *
 * Pure decisions, row by row. Each row with a visible outcome has its scenario in
 * `integration/telegram-first-check.test.ts`.
 */

const T = (second: number): Date => new Date(Date.UTC(2026, 2, 4, 9, 0, second));

const waiting = (
  admission: Admission,
  reason: AdmissionReason,
  botStatus: MemberStatus | null = "member",
): { readonly admission: Admission; readonly reason: AdmissionReason; readonly botStatus: MemberStatus | null } => ({
  admission,
  reason,
  botStatus,
});

const READY = { gateOn: true, paired: true, connectionActive: true, inMigrationWait: false } as const;

describe("which group needs a first verdict now [spec §4.7 step 1]", () => {
  it("is a pending group waiting for a check, or whose last check failed", () => {
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_check"), ...READY })).toBe(true);
    expect(needsFirstVerdict({ group: waiting("pending", "check_failed"), ...READY })).toBe(true);
  });

  it("is never a group waiting for pairing, nor one with a verdict", () => {
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_pairing"), ...READY })).toBe(false);
    expect(needsFirstVerdict({ group: waiting("collecting", "paired_account_is_member"), ...READY })).toBe(false);
    expect(needsFirstVerdict({ group: waiting("collecting", "gate_off"), ...READY })).toBe(false);
    expect(needsFirstVerdict({ group: waiting("refused", "paired_account_not_member"), ...READY })).toBe(false);
    expect(needsFirstVerdict({ group: waiting("stopped", "paired_account_left"), ...READY })).toBe(false);
  });

  it("needs the switch on, a paired account and an active Connection", () => {
    const group = waiting("pending", "awaiting_check");
    expect(needsFirstVerdict({ group, ...READY, gateOn: false })).toBe(false);
    expect(needsFirstVerdict({ group, ...READY, paired: false })).toBe(false);
    // A `needs_reconnect` Connection stores, and checks nothing.
    expect(needsFirstVerdict({ group, ...READY, connectionActive: false })).toBe(false);
  });

  it("needs the bot present: in the group as far as we know, or not yet told otherwise", () => {
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_check", null), ...READY })).toBe(true);
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_check", "administrator"), ...READY })).toBe(true);
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_check", "restricted"), ...READY })).toBe(true);
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_check", "left"), ...READY })).toBe(false);
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_check", "kicked"), ...READY })).toBe(false);
  });

  it("⚠ is never a group in its migration wait: a migration never produces a first verdict [spec §9]", () => {
    expect(needsFirstVerdict({ group: waiting("pending", "awaiting_check"), ...READY, inMigrationWait: true })).toBe(false);
  });
});

describe("what a first check's answer changes", () => {
  const PAIRED = { userId: 5_550_000_901 };
  const context = { at: T(30), paired: PAIRED, admissionAt: T(0) };
  const answered = (membership: Membership) => firstVerdict({ kind: "answered", membership }, context);

  it.each<[string, Membership]>([
    ["creator", { status: "creator" }],
    ["administrator", { status: "administrator" }],
    ["member", { status: "member" }],
    ["restricted, still a member", { status: "restricted", isMember: true }],
  ])("a member-like answer (%s) collects the group and releases its held messages", (_, membership) => {
    const verdict = answered(membership);
    expect(verdict.change.admission).toEqual({ admission: "collecting", reason: "paired_account_is_member", at: T(30) });
    expect(verdict.change.gateCheckedAt).toEqual(T(30));
    expect(verdict.change.decidedBy).toEqual({
      source: "get_chat_member",
      at: T(30).getTime() / 1000,
      paired_user_id: PAIRED.userId,
      status: membership.status,
    });
    expect(verdict).toMatchObject({ held: "release", leave: false });
  });

  it.each<[string, Membership]>([
    ["left", { status: "left" }],
    ["kicked", { status: "kicked" }],
    ["restricted, no longer a member", { status: "restricted", isMember: false }],
  ])("a not-a-member answer (%s) refuses the group, deletes its held messages, and owes a leave", (_, membership) => {
    const verdict = answered(membership);
    expect(verdict.change.admission).toEqual({ admission: "refused", reason: "paired_account_not_member", at: T(30) });
    expect(verdict.change.gateCheckedAt).toEqual(T(30));
    expect(verdict.change.decidedBy?.source).toBe("get_chat_member");
    expect(verdict).toMatchObject({ held: "delete", leave: true });
  });

  it("a failure leaves the group pending for `check_failed` with its evidence time, never refuses and never leaves", () => {
    const verdict = firstVerdict({ kind: "failed", reason: "Telegram answered getChatMember 500 …" }, context);
    expect(verdict.change).toEqual({
      admission: { admission: "pending", reason: "check_failed", at: T(0) },
      checkFailure: { at: T(30).getTime() / 1000, reason: "Telegram answered getChatMember 500 …" },
    });
    expect(verdict).toMatchObject({ held: "keep", leave: false });
  });
});

describe("what getChatMember's answer says, and only what it says", () => {
  const user = { id: 5_550_000_901, is_bot: false, first_name: "Ilse" };

  it("reads a status Telegram names, and `is_member` beside `restricted`", () => {
    expect(readChatMember({ status: "creator", user })).toEqual({ status: "creator" });
    expect(readChatMember({ status: "member", user })).toEqual({ status: "member" });
    expect(readChatMember({ status: "left", user })).toEqual({ status: "left" });
    expect(readChatMember({ status: "kicked", user, until_date: 0 })).toEqual({ status: "kicked" });
    expect(readChatMember({ status: "restricted", user, is_member: true })).toEqual({ status: "restricted", isMember: true });
    expect(readChatMember({ status: "restricted", user, is_member: false })).toEqual({ status: "restricted", isMember: false });
  });

  it("⚠ an ambiguous answer is no answer: it can never refuse a group", () => {
    // `restricted` without `is_member` says neither; an unknown status or no status says nothing.
    expect(readChatMember({ status: "restricted", user })).toBeNull();
    expect(readChatMember({ status: "banned", user })).toBeNull();
    expect(readChatMember({ user })).toBeNull();
    expect(readChatMember(true)).toBeNull();
    expect(readChatMember(null)).toBeNull();
  });
});

describe("how a leave went", () => {
  const refused = (status: number) => new BotApiError({ method: "leaveChat", status, errorCode: status, description: "scripted" });

  it("is `left` when Telegram said so, and when it answered 403 — the bot is already out", () => {
    expect(leaveOutcomeOf(undefined)).toBe("left");
    expect(leaveOutcomeOf(refused(403))).toBe("left");
  });

  it("is `failed` for anything else, owed again by the read", () => {
    for (const status of [400, 401, 429, 500, 502]) expect(leaveOutcomeOf(refused(status)), String(status)).toBe("failed");
    expect(leaveOutcomeOf(new TypeError("fetch failed"))).toBe("failed");
  });
});
