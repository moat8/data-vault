import { describe, expect, it } from "vitest";
import {
  type GroupListRow,
  groupList,
} from "../src/modules/ingestion/sources/telegram/group-list.js";

/**
 * **The group list, as the Owner reads it**.
 *
 * Pure: the store's rows for one bot in, the list out — each group's state in the generic words, the
 * plugin's reason and action sentences, since when, and the order the page draws. The sentences are
 * asserted against the spec's *Copy* section word for word, never against the module's own table, so a
 * copy change is a red test until the spec says the same. The route's half — the rows, the ids that
 * are never served, the `404`s — is `integration/telegram-admissions-view.test.ts`.
 */

const T = (day: number, hour = 9): Date => new Date(Date.UTC(2026, 2, day, hour));

/** A group as the store keeps it, created on the 1st and heard from on the 2nd unless a row says otherwise. */
const row = (fields: Partial<GroupListRow> = {}): GroupListRow => ({
  id: "019fcd00-0000-7000-8000-000000000028",
  title: "Northwind Ops",
  admission: "collecting",
  reason: "added_by_paired_account",
  admissionAt: T(2),
  createdAt: T(1),
  botStatus: "member",
  botStatusAt: T(1),
  leaveOutcome: null,
  heldDiscardedAt: null,
  lastMessageAt: T(2, 12),
  migratedAt: null,
  ...fields,
});

/** Every sentence below is Further Notes' *Group list*, verbatim. */
const SENTENCE = {
  awaitingPairing: "Waiting for you to link your Telegram account. Its messages are kept, unread, for up to 3 days.",
  awaitingCheck:
    "Waiting to check that you're in this group. That happens when the group next has a message, or the next time one of your computers syncs.",
  checkFailed:
    "Telegram didn't say whether you're in this group; Moat8 will ask again. If this lasts, remove the bot and add it again from your own account.",
  addedByPairedAccount: "You added the bot.",
  pairedAccountIsMember: "You're a member of this group.",
  pairedAccountJoined: "You joined this group.",
  gateOff: "Collected because 'Collect only groups I'm in' is off.",
  refused: "Someone else added the bot, and you're not in this group, so the bot left.",
  leaveFailed: "The bot could not leave. Remove it in Telegram.",
  pairedAccountLeft:
    "You left this group, so Moat8 stopped collecting it. The bot is still there and resumes if you come back.",
  stoppedNotMember:
    "Telegram says you're no longer in this group, so Moat8 stopped collecting it. It checks again daily.",
  removed: "The bot is no longer in this group.",
} as const;

const only = (fields: Partial<GroupListRow>) => {
  const [entry] = groupList([row(fields)]);
  if (entry === undefined) throw new Error("the list dropped a group the store holds");
  return entry;
};

describe("every state and reason says the spec's sentence", () => {
  it("says the spec's sentence for every state and reason", () => {
    for (const [admission, reason, sentence] of [
      ["pending", "awaiting_pairing", SENTENCE.awaitingPairing],
      ["pending", "awaiting_check", SENTENCE.awaitingCheck],
      ["pending", "check_failed", SENTENCE.checkFailed],
      ["collecting", "added_by_paired_account", SENTENCE.addedByPairedAccount],
      ["collecting", "paired_account_is_member", SENTENCE.pairedAccountIsMember],
      ["collecting", "paired_account_joined", SENTENCE.pairedAccountJoined],
      ["collecting", "gate_off", SENTENCE.gateOff],
      ["refused", "paired_account_not_member", SENTENCE.refused],
      ["stopped", "paired_account_left", SENTENCE.pairedAccountLeft],
      ["stopped", "paired_account_not_member", SENTENCE.stoppedNotMember],
    ] as const) {
      const entry = only({ admission, reason, botStatus: admission === "refused" ? "left" : "member" });
      const name = `${admission} / ${reason}`;
      expect(entry.state, name).toBe(admission);
      expect(entry.reason, name).toBe(sentence);
      expect(entry.action, name).toBeNull();
    }
  });

  it("a refused group whose leave failed, with the bot still there, carries the action sentence", () => {
    const entry = only({ admission: "refused", reason: "paired_account_not_member", leaveOutcome: "failed", botStatus: "member" });
    expect(entry).toMatchObject({ state: "refused", reason: SENTENCE.refused, action: SENTENCE.leaveFailed });
  });

  it("a failed leave the bot no longer owes — someone removed it since — asks nothing of the Owner", () => {
    const entry = only({ admission: "refused", reason: "paired_account_not_member", leaveOutcome: "failed", botStatus: "kicked" });
    expect(entry).toMatchObject({ state: "refused", action: null });
  });
});

describe("removed is display-only: the bot left or was removed, and the group is not refused [spec §4.4, C15]", () => {
  it("shows a kicked bot as removed whatever the group state", () => {
    for (const [admission, reason] of [
      ["pending", "awaiting_check"],
      ["collecting", "paired_account_is_member"],
      ["stopped", "paired_account_left"],
    ] as const) {
      const entry = only({ admission, reason, botStatus: "kicked", botStatusAt: T(5) });
      expect(entry, `${admission} / ${reason}`).toMatchObject({ state: "removed", reason: SENTENCE.removed, action: null, since: T(5) });
    }
  });

  it("the bot that left of its own accord is removed too", () => {
    expect(only({ botStatus: "left", botStatusAt: T(5) }).state).toBe("removed");
  });

  it("a refused group stays refused whatever the bot's status — the bot left because it was refused", () => {
    expect(only({ admission: "refused", reason: "paired_account_not_member", botStatus: "left" }).state).toBe("refused");
  });

  it("treats a creator, administrator, member or restricted bot as present", () => {
    for (const botStatus of ["creator", "administrator", "member", "restricted"] as const) {
      expect(only({ botStatus }).state, botStatus).toBe("collecting");
    }
  });

  it("a group whose bot status was never recorded is present", () => {
    expect(only({ botStatus: null, botStatusAt: null }).state).toBe("collecting");
  });
});

describe("the id and Leave", () => {
  it("carries the group's row id, the one id the list serves", () => {
    expect(only({ id: "019fcd00-0000-7000-8000-0000000000aa" }).id).toBe("019fcd00-0000-7000-8000-0000000000aa");
  });

  it("offers Leave while the bot is creator, administrator, member, restricted or unrecorded", () => {
    for (const botStatus of ["creator", "administrator", "member", "restricted", null] as const) {
      expect(only({ botStatus }).canLeave, String(botStatus)).toBe(true);
    }
  });

  it("offers no Leave once the bot has left or been kicked", () => {
    for (const botStatus of ["left", "kicked"] as const) {
      expect(only({ botStatus }).canLeave, botStatus).toBe(false);
      expect(only({ admission: "refused", reason: "paired_account_not_member", botStatus }).canLeave, botStatus).toBe(false);
    }
  });

  it("offers Leave on a refused group whose leave failed while the bot is still there", () => {
    expect(only({ admission: "refused", reason: "paired_account_not_member", leaveOutcome: "failed", botStatus: "member" }).canLeave).toBe(true);
  });
});

describe("since when, the newest message and the discarded line", () => {
  it("since is the time of the admission's evidence", () => {
    expect(only({ admissionAt: T(3) }).since).toEqual(T(3));
  });

  it("an initial admission, which no evidence decided, is shown since the group was first heard from", () => {
    expect(only({ admission: "pending", reason: "awaiting_pairing", admissionAt: null, createdAt: T(1, 7) }).since).toEqual(T(1, 7));
  });

  it("the newest stored message's time is passed through, and null for a group with none", () => {
    expect(only({ lastMessageAt: T(4, 18) }).lastMessageAt).toEqual(T(4, 18));
    expect(only({ lastMessageAt: null }).lastMessageAt).toBeNull();
  });

  it("messages discarded unread are dated by the cutoff the sweep deleted before: 72 hours before its stamp", () => {
    // The sweep deletes held rows at least 72 hours old and stamps the time it ran, so what it
    // deleted is everything held from before its stamp less 72 hours — younger held rows are still kept.
    expect(only({ heldDiscardedAt: new Date("2026-03-11T10:00:00.000Z") }).discardedBefore).toEqual(
      new Date("2026-03-08T10:00:00.000Z"),
    );
    expect(only({ heldDiscardedAt: null }).discardedBefore).toBeNull();
  });

  it("a group that became a supergroup says when, and stays one row", () => {
    expect(only({ migratedAt: T(4, 10) }).migratedAt).toEqual(T(4, 10));
    expect(only({ migratedAt: null }).migratedAt).toBeNull();
  });

  it("the title is carried as the store opened it, and a document that would not open is (untitled) [C8]", () => {
    expect(only({ title: "Northwind Ops" }).title).toBe("Northwind Ops");
    expect(only({ title: null }).title).toBe("(untitled)");
    expect(only({ title: "  ‮spO dniwhtroN‬  " }).title).toBe("spO dniwhtroN");
  });
});

describe("the order: what needs the Owner, then collecting by newest message, then stopped, removed, refused", () => {
  it("draws the tiers in the spec's order whatever order the store answered in", () => {
    const rows: GroupListRow[] = [
      row({ title: "refused", admission: "refused", reason: "paired_account_not_member", botStatus: "left", lastMessageAt: T(9) }),
      row({ title: "removed", botStatus: "kicked", botStatusAt: T(6), lastMessageAt: T(9) }),
      row({ title: "stopped", admission: "stopped", reason: "paired_account_left", lastMessageAt: T(9) }),
      row({ title: "collecting, older", lastMessageAt: T(3) }),
      row({ title: "collecting, newer", lastMessageAt: T(8) }),
      row({ title: "collecting, silent", lastMessageAt: null }),
      row({ title: "pending", admission: "pending", reason: "awaiting_check", lastMessageAt: T(2) }),
      row({
        title: "leave failed",
        admission: "refused",
        reason: "paired_account_not_member",
        leaveOutcome: "failed",
        lastMessageAt: T(1),
      }),
    ];
    expect(groupList(rows).map((entry) => entry.title)).toEqual([
      "pending",
      "leave failed",
      "collecting, newer",
      "collecting, older",
      "collecting, silent",
      "stopped",
      "removed",
      "refused",
    ]);
    expect(groupList([...rows].reverse()).map((entry) => entry.title)).toEqual(groupList(rows).map((entry) => entry.title));
  });

  it("a pending group whose bot was removed no longer needs the Owner: it is drawn with the removed", () => {
    const titles = groupList([
      row({ title: "stopped", admission: "stopped", reason: "paired_account_left" }),
      row({ title: "gone while waiting", admission: "pending", reason: "awaiting_check", botStatus: "kicked" }),
    ]).map((entry) => entry.title);
    expect(titles).toEqual(["stopped", "gone while waiting"]);
  });
});
