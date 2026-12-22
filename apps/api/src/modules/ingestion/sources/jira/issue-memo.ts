import type { SourceSession } from "../../source-session.js";

/**
 * **One fetch for the two kinds of one issue**. `issue`
 * and `issue_data` are two census entries, so `fetchObject` is asked twice; what they share is the
 * finished record, built once (the `GET`, the overflow pages, the completeness check, the dates).
 *
 * Not `SingleFlight`: that forgets a promise the moment it settles, while the body pass is a sliding
 * window of four workers over the census order, so the second ref arrives after the first has finished.
 *
 * - **Key** `ref.sourceObjectId`, without the kind. **Lifetime** the `SourceSession` — one Connection's
 *   pass — so no connection id and no timer. An entry leaves when its second kind has taken it.
 * - **Ceiling** {@link ISSUE_MEMO_MAX}, oldest evicted first. What stays is issues only one kind asked
 *   for (an addressed read of one file) or whose second ask has not come.
 * - **A rejected promise stays** until taken, so both kinds of an issue fail together, once.
 */

export const ISSUE_MEMO_MAX = 8;

interface Entry<T> {
  readonly promise: Promise<T>;
  readonly kinds: Set<string>;
}

const MEMOS = new WeakMap<SourceSession, Map<string, Entry<unknown>>>();

export function memoizedPerPass<T>(session: SourceSession, key: string, kind: string, load: () => Promise<T>): Promise<T> {
  let memo = MEMOS.get(session);
  if (memo === undefined) {
    memo = new Map();
    MEMOS.set(session, memo);
  }
  let entry = memo.get(key) as Entry<T> | undefined;
  if (entry === undefined) {
    entry = { promise: load(), kinds: new Set() };
    memo.set(key, entry);
    while (memo.size > ISSUE_MEMO_MAX) memo.delete(memo.keys().next().value as string);
  }
  entry.kinds.add(kind);
  if (entry.kinds.size > 1) memo.delete(key);
  return entry.promise;
}

/** How many issues the pass holds right now — for a test. */
export function issueMemoSize(session: SourceSession): number {
  return MEMOS.get(session)?.size ?? 0;
}
