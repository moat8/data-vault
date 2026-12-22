import type { DashboardConnectionsResponseWire } from "@moat8/contract";

/**
 * **The poll's pace, and every part of it is served or bounded**.
 *
 * The interval is `vault.poll_interval_seconds` — **the server names it**, taken from the same
 * config the Device API's `pulse_interval_seconds` comes from, so a fleet and a dashboard slow down
 * together. Nothing here has a default interval to fall back on: until the wire has answered once,
 * there is no pace to keep and this returns `false`.
 *
 * The invariant underneath: **an open dashboard is not a demand signal.** These reads
 * write nothing on the server — above all not `last_pulse_at` — and the data cannot change faster
 * than a Device pulses, which is why polling faster than the served interval buys nothing except in
 * the bounded case below.
 *
 * **There is no manual refresh anywhere**, and that is the same fact from the person's side: the
 * dashboard cannot make a Source be read, so a Refresh button would promise something it cannot do.
 *
 * ## The fast regime, and why its clock lives in a module
 *
 * ~30 s after a write. It is a property of the app
 * rather than of a component — a disconnect is performed on `/sources/:id` and its consequence is
 * read on `/` — so the clock has to survive that navigation.
 * A module-level timestamp is the smallest thing that does. Rejected: React state on the Sources
 * screen, which is unmounted at the moment the write happens and would start its fast window from
 * whenever the person happened to navigate back.
 *
 * There used to be a second one, while any Connection was `connecting`. The wire no longer carries
 * that state, so it had nothing to see.
 */

/** The pace inside the fast regime. Floored by the served interval — never *slower* than normal. */
export const FAST_POLL_MS = 5_000;

export const AFTER_WRITE_MS = 30_000;

let lastWriteAt = 0;

/**
 * Called by every dashboard mutation, on success **and** on failure.
 *
 * On failure too, because a write that failed at the edge may still have landed — the honest next
 * move is to look sooner, not to assume nothing happened. Nothing here patches a cache.
 */
export function noteDashboardWrite(now: number = Date.now()): void {
  lastWriteAt = now;
}

/** The interval to keep, in milliseconds, or `false` while there is nothing to keep. */
export function pollIntervalMs(
  response: DashboardConnectionsResponseWire | undefined,
  now: number = Date.now(),
): number | false {
  if (response === undefined) return false;

  const served = response.vault.poll_interval_seconds * 1_000;
  const fastUntil = lastWriteAt === 0 ? 0 : lastWriteAt + AFTER_WRITE_MS;

  return now < fastUntil ? Math.min(FAST_POLL_MS, served) : served;
}

/** Drops the clock. For tests, and for the sign-out path, which drops everything else too. */
export function resetPollRegime(): void {
  lastWriteAt = 0;
}

/**
 * And it is measured in intervals, not in attempts.**.
 *
 * A failing background poll shows **nothing**: the person did not ask for it, and the data it failed
 * to fetch was by construction at most one interval newer than what is already on screen. Only after
 * several consecutive failures does the screen admit it, in one line, with nothing red and nothing
 * modal.
 *
 * "Several consecutive failures" is read off two timestamps rather than off a counter, and the
 * reason is a property of the cache worth writing down: **`fetchFailureCount` is reset to zero at
 * the start of every fetch** (`query-core`'s `fetchState`), so it counts the attempts inside one
 * poll — never the polls. A threshold on it would either fire after a single failed poll's retries
 * or never fire at all, and the second is the mistake that ships silently. `errorUpdateCount` has
 * the opposite problem: it is cumulative for the life of the cache entry and never resets on
 * success, so it cannot say *consecutive*.
 *
 * `dataUpdatedAt` and `errorUpdatedAt` say both things exactly. The last poll failed when the error
 * is the more recent of the two. and the
 * span since the last good read, measured against **the interval the server named**, is what makes
 * it *several* on a fast deploy and a slow one alike.
 */
export const QUIET_AFTER_INTERVALS = 3;

export function shouldSayNotUpdating(state: {
  readonly hasData: boolean;
  readonly dataUpdatedAt: number;
  readonly errorUpdatedAt: number;
  /** The pace being kept, or `false` when there is none. */
  readonly intervalMs: number | false;
  readonly now: number;
}): boolean {
  // With nothing on screen there is no "last good data" to explain, and that case is the screen's
  // own error state instead.
  if (!state.hasData) return false;
  if (state.intervalMs === false) return false;
  // The last poll landed. Whatever failed before it is history.
  if (state.errorUpdatedAt <= state.dataUpdatedAt) return false;
  return state.now - state.dataUpdatedAt >= QUIET_AFTER_INTERVALS * state.intervalMs;
}
