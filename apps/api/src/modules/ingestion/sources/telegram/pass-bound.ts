import type { ReceivedChangeSet, ReceivedDayChange } from "../../../connections/received-store.js";

/**
 * **At most this many changed days render in one read**.
 *
 * Why a bound at all: a walk holds every rendered file in memory until the read lands, and
 * reconciliation upserts them one by one under the Connection's lock. A renderer change nulls every
 * Telegram cursor, and two years of twenty groups is about 7 300 days; bounded, it lands over about
 * fifteen passes, five minutes apart, while the old files stay valid.
 */
export const DAYS_PER_PASS = 500;

/** What one read renders, and the cursor it records once those days have landed. */
export interface BoundedPass {
  /** The days to render, in the cut's order: first change marker, then key, then topic, then date. */
  readonly days: readonly ReceivedDayChange[];
  /** A decimal transaction id: every change below it is in `days` or was below the read's own cursor. */
  readonly cursor: string;
}

/**
 * ⚠⚠ **Cuts a change set to one bounded pass**  — a pure
 * function, so the rule is a property test rather than a scenario (`test/telegram-cut-pass.test.ts`).
 *
 * 1. Order the days by first change marker, then key, then topic (a group's plain days first), then
 *    date.
 * 2. Within the bound, take them all and record the horizon.
 * 3. Otherwise take the first `bound`, **extended to every day sharing the last one's marker**, so one
 *    transaction's days — a release of held messages, a fold — are never split, and record the lower
 *    of the horizon and the first left-out day's marker.
 * 4. If that would not move the cursor past `since`. take the whole set and record the horizon. **a bound must
 *    never stop progress**.
 *
 * **Why it is exact.** A row below the new cursor was either below `since` already, or sits in a day
 * whose first marker is below the first left-out day's, and that day was taken. A left-out day's rows
 * are all at or above its first marker, so at or above the cursor: the next read's change set holds
 * it. Rows taken and at or above the cursor render again next time with identical bytes, which bump
 * nothing. The cursor only moves up, so a bounded re-render always finishes.
 *
 * `since` is the cursor the read started from (`undefined` reads from the beginning). The Extractor's
 * guard has already refused one that is not a decimal or is above the horizon; every marker here is a
 * decimal the store answered.
 */
export function cutPass(changes: ReceivedChangeSet, since: string | undefined, bound: number = DAYS_PER_PASS): BoundedPass {
  const ordered = [...changes.days].sort(inCutOrder);
  const whole: BoundedPass = { days: ordered, cursor: changes.horizon };
  if (ordered.length <= bound) return whole;

  const last = ordered[bound - 1];
  if (last === undefined) return whole;
  let end = bound;
  while (end < ordered.length && ordered[end]?.firstChange === last.firstChange) end += 1;
  const firstLeftOut = ordered[end];
  if (firstLeftOut === undefined) return whole;

  const horizon = BigInt(changes.horizon);
  const leftOutAt = BigInt(firstLeftOut.firstChange);
  const cursor = horizon < leftOutAt ? horizon : leftOutAt;
  if (cursor <= BigInt(since ?? "0")) return whole;
  return { days: ordered.slice(0, end), cursor: String(cursor) };
}

/**
 * Markers compare as numbers (they are 64-bit transaction ids, past 2^53, so as `bigint`), keys as
 * numbers, then the conversation — a group's plain days first, then its topics by id — then dates as
 * `yyyy-mm-dd` text: a total order over the conversation-days a change set can hold.
 */
function inCutOrder(a: ReceivedDayChange, b: ReceivedDayChange): number {
  const byMarker = compare(BigInt(a.firstChange), BigInt(b.firstChange));
  if (byMarker !== 0) return byMarker;
  const byKey = compare(a.fileKey, b.fileKey);
  if (byKey !== 0) return byKey;
  const byTopic = compare(a.topicId ?? 0, b.topicId ?? 0);
  if (byTopic !== 0) return byTopic;
  return compare(a.day, b.day);
}

function compare<T extends bigint | number | string>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
