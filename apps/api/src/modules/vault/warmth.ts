/**
 * **Warm and cold, as one comparison**.
 *
 * A Vault is warm while a Device is still asking for it. Cold means the server touches no Source at
 * all  — the demand signal *is* the permission, and a Vault nobody is syncing is a
 * Vault whose owner's mailbox we have no business reading.
 *
 * Three properties, and each one is a decision:
 *
 * 1. **It is computed on read**, from `vaults.last_pulse_at`. There is no `cold` column, no flag
 *    and no job that maintains one — a boolean a job flips is a second source of truth for
 *    something one subtraction answers, and it is wrong for as long as the job is behind. Cron
 *    deliberately runs nothing for warmth.
 * 2. **Three intervals, not one**, so a single dropped pulse does not stop the world. At the
 *    default 45 s that is 135 s of grace.
 * 3. **It scales with the interval the server named.** Slowing the fleet down under load also
 *    widens the window before a Vault reads as cold, which is the behaviour you want and is why
 *    `pulseIntervalSeconds` is one number rather than two.
 *
 * Both functions are pure and take `now`, so the passage of time is an argument in every test that
 * cares — which is the only way to prove warmth expires with no job involved.
 */

/** Warmth outlives the last pulse by this many intervals. */
export const WARM_INTERVALS = 3;

export function warmWindowMs(pulseIntervalSeconds: number): number {
  return WARM_INTERVALS * pulseIntervalSeconds * 1000;
}

/**
 * When warmth runs out, or `null` for a Vault that has never been pulsed — which is cold, and is
 * not the same as "cold since a moment ago".
 */
export function warmUntil(lastPulseAt: Date | null, pulseIntervalSeconds: number): Date | null {
  if (lastPulseAt === null) return null;
  return new Date(lastPulseAt.getTime() + warmWindowMs(pulseIntervalSeconds));
}

export function isWarm(lastPulseAt: Date | null, now: Date, pulseIntervalSeconds: number): boolean {
  const until = warmUntil(lastPulseAt, pulseIntervalSeconds);
  // `<=`: the boundary is still warm. A Vault that goes cold exactly on the tick would otherwise
  // depend on which of two clocks rounded first.
  return until !== null && now.getTime() <= until.getTime();
}
