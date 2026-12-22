import { describe, expect, it } from "vitest";
import type { ReceivedChangeSet, ReceivedDayChange } from "../src/modules/connections/received-store.js";
import { cutPass } from "../src/modules/ingestion/sources/telegram/pass-bound.js";

/**
 * **The pass bound**.
 *
 * A read renders at most 500 changed days. The cut is taken in order of each day's first change marker,
 * never splits one transaction's days, and records as the cursor the lower of the store's horizon and
 * the first left-out day's marker — unless that would not move the cursor, when it takes the whole set.
 *
 * The worked rows pin the rule with literal answers; the property holds it over generated change sets,
 * where the only oracle is what the spec promises: the cursor never passes a day that was not taken,
 * no tie is split, and the cursor moves unless the whole set was taken.
 */

const day = (firstChange: string | number, fileKey: number, date: string, topicId: number | null = null): ReceivedDayChange => ({
  fileKey,
  topicId,
  day: date,
  firstChange: String(firstChange),
});

/** Days on one group, one per date from 2026-01-01, their first change markers as given. */
const daysWith = (markers: readonly (string | number)[]): ReceivedDayChange[] =>
  markers.map((marker, index) =>
    day(marker, 4_012_345_678, new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10)),
  );

const names = (days: readonly ReceivedDayChange[]): string[] => days.map((d) => `${d.firstChange}/${d.fileKey}/${d.day}`);

describe("the pass bound, worked", () => {

  it("takes a set within the bound whole, and records the horizon", () => {
    const changes: ReceivedChangeSet = { horizon: "900", days: daysWith([12, 10, 11]) };

    const pass = cutPass(changes, "5", 3);

    expect(names(pass.days)).toEqual(["10/4012345678/2026-01-02", "11/4012345678/2026-01-03", "12/4012345678/2026-01-01"]);
    expect(pass.cursor).toBe("900");
  });

  it("takes the first days by first change marker, and records the first left-out day's marker", () => {
    const changes: ReceivedChangeSet = { horizon: "900", days: daysWith([16, 15, 14, 13, 12, 11, 10]) };

    const pass = cutPass(changes, "5", 3);

    expect(pass.days.map((d) => d.firstChange)).toEqual(["10", "11", "12"]);
    expect(pass.cursor).toBe("13");
  });

  it("extends the cut to every day sharing the last taken day's marker — one transaction is never split", () => {
    const changes: ReceivedChangeSet = { horizon: "900", days: daysWith([10, 11, 12, 12, 12, 13, 14]) };

    const pass = cutPass(changes, "5", 3);

    expect(pass.days.map((d) => d.firstChange)).toEqual(["10", "11", "12", "12", "12"]);
    expect(pass.cursor).toBe("13");
  });

  it("records the horizon when it is lower than the first left-out day's marker", () => {
    // A transaction still running at 12 holds the horizon there; days at or above it render again
    // next time with identical bytes, which bump nothing.
    const changes: ReceivedChangeSet = { horizon: "12", days: daysWith([10, 11, 12, 13, 14, 15, 16]) };

    const pass = cutPass(changes, "5", 3);

    expect(pass.days.map((d) => d.firstChange)).toEqual(["10", "11", "12"]);
    expect(pass.cursor).toBe("12");
  });

  it("takes the whole set when the cut would not move the cursor — a bound must never stop progress", () => {
    // The horizon is held back at the cursor the read started from: cutting
    // would record the same cursor, and the next read would cut the same days for ever.
    const changes: ReceivedChangeSet = { horizon: "10", days: daysWith([10, 11, 12, 13, 14, 15, 16]) };

    const pass = cutPass(changes, "10", 3);

    expect(pass.days).toHaveLength(7);
    expect(pass.cursor).toBe("10");
  });

  it("orders markers as numbers, beyond 2^53 too, then by key, then by date", () => {
    const changes: ReceivedChangeSet = {
      horizon: "99999999999999999999",
      days: [
        day("9007199254740993", 5, "2026-01-01"),
        day("10", 9, "2026-01-02"),
        day("9", 7, "2026-01-03"),
        day("9007199254740992", 5, "2026-01-04"),
        day("10", 3, "2026-01-05"),
        day("10", 3, "2026-01-01"),
      ],
    };

    const pass = cutPass(changes, undefined, 2);

    // The second day's marker, 10, is shared by three: all three are taken.
    expect(names(pass.days)).toEqual(["9/7/2026-01-03", "10/3/2026-01-01", "10/3/2026-01-05", "10/9/2026-01-02"]);
    expect(pass.cursor).toBe("9007199254740992");
  });

  it("orders one key's conversations between the key and the date — its plain days first, then its topics by id", () => {
    // One transaction touched a group's plain day, General and two topics on two dates: a total order,
    // so the same set always cuts the same way, whatever order the statement answered it in.
    const days = [
      day(10, 5, "2026-01-02", 27),
      day(10, 5, "2026-01-01", 27),
      day(10, 5, "2026-01-03", 1),
      day(10, 5, "2026-01-01", 3),
      day(10, 5, "2026-01-02", null),
      day(9, 7, "2026-01-01", 27),
    ];
    const byTopic = (pass: ReturnType<typeof cutPass>) => pass.days.map((d) => `${d.firstChange}/${d.fileKey}/${d.topicId}/${d.day}`);
    const expected = [
      "9/7/27/2026-01-01",
      "10/5/null/2026-01-02",
      "10/5/1/2026-01-03",
      "10/5/3/2026-01-01",
      "10/5/27/2026-01-01",
      "10/5/27/2026-01-02",
    ];

    expect(byTopic(cutPass({ horizon: "900", days }, undefined, 10))).toEqual(expected);
    expect(byTopic(cutPass({ horizon: "900", days: [...days].reverse() }, undefined, 10))).toEqual(expected);
  });

  it("answers the horizon and no day for an empty change set", () => {
    expect(cutPass({ horizon: "4242", days: [] }, "4000")).toEqual({ days: [], cursor: "4242" });
  });
});

/** A seeded generator, so a failure names a change set that can be rebuilt. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A change set as the one statement can answer it: a cursor, a horizon at or above it (the guard has
 * already refused one below), and conversation-days — a group's plain days and its forum topics' —
 * whose first markers are at or above the cursor: below the horizon, at it, and above it (a
 * transaction that committed while an older one still ran). Markers are drawn from a narrow range so
 * ties are common, and sometimes offset past 2^53.
 */
function aChangeSet(random: () => number): { changes: ReceivedChangeSet; since: string | undefined; bound: number } {
  const int = (below: number): number => Math.floor(random() * below);
  const big = random() < 0.3 ? 9_007_199_254_740_000n : 0n;
  const since = BigInt(int(50)) + big;
  const horizon = since + BigInt(int(40));
  const count = int(60);
  const seen = new Set<string>();
  const days: ReceivedDayChange[] = [];
  while (days.length < count) {
    const fileKey = 1 + int(4);
    const topicId = random() < 0.4 ? null : 1 + int(3);
    const date = `2026-03-${String(1 + int(28)).padStart(2, "0")}`;
    if (seen.has(`${fileKey}/${topicId}/${date}`)) continue;
    seen.add(`${fileKey}/${topicId}/${date}`);
    days.push(day(String(since + BigInt(int(60))), fileKey, date, topicId));
  }
  return {
    changes: { horizon: String(horizon), days },
    since: since === 0n && random() < 0.5 ? undefined : String(since),
    bound: 1 + int(20),
  };
}

describe("the pass bound, as a property over 2 000 generated change sets", () => {
  it("never passes a day it did not take, never splits a tie, and always moves unless it took the whole set", () => {
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const { changes, since, bound } = aChangeSet(generator(seed));
      const pass = cutPass(changes, since, bound);
      const context = `seed ${seed}: since ${since}, horizon ${changes.horizon}, bound ${bound}, ${changes.days.length} days`;

      const taken = new Set(pass.days);
      const leftOut = changes.days.filter((d) => !taken.has(d));
      const cursor = BigInt(pass.cursor);
      const whole = leftOut.length === 0;

      // Nothing lost, nothing doubled: every day of the set is taken once or left out.
      expect(pass.days.length + leftOut.length, context).toBe(changes.days.length);
      expect(taken.size, context).toBe(pass.days.length);
      expect(pass.days.every((d) => changes.days.includes(d)), context).toBe(true);

      // The cursor is never above the horizon: every change below it is in this set.
      expect(cursor <= BigInt(changes.horizon), context).toBe(true);
      // ⚠⚠ It never passes a day that was left out: that day's rows are all at or above it, so the next
      // read's change set holds it.
      for (const d of leftOut) expect(cursor <= BigInt(d.firstChange), `${context}: left out ${d.firstChange}`).toBe(true);
      // One transaction's days are taken together or not at all.
      for (const d of pass.days) {
        expect(leftOut.some((other) => other.firstChange === d.firstChange), `${context}: split tie ${d.firstChange}`).toBe(false);
      }
      // A bounded pass moves the cursor; only the whole set may leave it where the read began.
      if (!whole) expect(cursor > BigInt(since ?? "0"), context).toBe(true);
      else expect(pass.cursor, context).toBe(changes.horizon);
      // The bound holds, except for the tie at the cut or the whole-set fallback.
      // (The days come back in the cut's order, so the bound-th is the cut's last.)
      if (pass.days.length > bound && !whole) {
        for (const d of pass.days.slice(bound)) expect(d.firstChange, context).toBe(pass.days[bound - 1]?.firstChange);
      }
      // ⚠ And the whole set, past the bound, only when nothing smaller would do: the bound-th day's
      // transaction runs to the end, or cutting after it would leave the cursor where the read began.
      if (whole && changes.days.length > bound) {
        const markers = changes.days.map((d) => BigInt(d.firstChange)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const cutAt = markers[bound - 1] ?? -1n;
        const next = markers.find((marker) => marker > cutAt);
        const horizon = BigInt(changes.horizon);
        if (next !== undefined) {
          expect((horizon < next ? horizon : next) <= BigInt(since ?? "0"), `${context}: took the whole set needlessly`).toBe(true);
        }
      }
      // Taken in order: no taken day's marker is above a left-out day's.
      const highestTaken = pass.days.reduce((max, d) => (BigInt(d.firstChange) > max ? BigInt(d.firstChange) : max), -1n);
      for (const d of leftOut) expect(BigInt(d.firstChange) > highestTaken, context).toBe(true);
      // ⚠ A total order over conversation-days: the same set in reverse cuts the same days in the same
      // order — two topics' days of one group on one date never swap with the statement's order.
      const again = cutPass({ ...changes, days: [...changes.days].reverse() }, since, bound);
      expect(again.days.map(nameOf), context).toEqual(pass.days.map(nameOf));
      expect(again.cursor, context).toBe(pass.cursor);
    }
  });
});

const nameOf = (d: ReceivedDayChange): string => `${d.firstChange}/${d.fileKey}/${d.topicId}/${d.day}`;
