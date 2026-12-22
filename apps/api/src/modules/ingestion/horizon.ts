/**
 * **The history horizon, as the three things outside a plugin need to know about it** — the reserved
 * config key, how to read it, and the day arithmetic that turns it into a floor.
 *
 * ⚠ **`horizonDays` is a convention. not a port slot.** A Source declares it in its own
 * `configSchema`. What makes the convention enforceable rather than hopeful is
 * `SourceRegistry.#assertHorizonIsBounded`, which refuses at boot any schema that spells this key as
 * anything but a bounded integer beside an enumeration that can retire what falls out of the horizon.
 *
 * ⚠ **Days, not months, since 2026-09-10**. Every Slack pass re-reads the whole horizon, so the horizon *is* the pass's cost, and the
 * owner ruled that a fresh Vault beats a deep one. The key was renamed rather than re-scaled, so no
 * stored number can silently change its meaning from months to days.
 *
 * ## Why every reader takes the key from here
 *
 * Three places outside the plugin read the key, each for its own question — the registry (*is it
 * declared safely*), the connect path (*did this config write widen or narrow it*), and the dashboard
 * (*is the archive shorter than the person asked for*). All three import it from this file, which
 * imports nothing, so no reader can spell the key differently from another. They once kept their own
 * copies, on the argument that a shared constant was a dependency in the wrong direction; this file
 * depends on nothing, so the argument did not hold, and the copies went with the rename.
 *
 * ⚠ **The floor has one home for a sharper reason than tidiness.** A second copy of the arithmetic
 * would not fail loudly the way a misspelled key does: it would fail by a day, at a snap boundary, and
 * the visible symptom would be a card telling somebody their archive is short when it is exactly as
 * long as they asked for. `sources/slack/horizon.ts` keeps the day-boundary rules that are genuinely
 * its own and takes the floor from here.
 */

/** The key a Source's own config schema declares a horizon under, read by every generic path. */
export const HORIZON_DAYS_KEY = "horizonDays";

/**
 * **A horizon a floor can be computed from, or `undefined`.**
 *
 * `undefined` for a config that declares no horizon — which is every Source but Slack — and for one
 * whose value is not a finite number, which the boot tooth makes a stored-config bug rather than a
 * user input. Both absences answer the same way, because both mean *there is no floor to compare
 * against*, and every caller treats that as *no horizon here*.
 *
 * No deployment holds such a row (Slack never shipped), and
 * a local development row reads as having no horizon here while the plugin's own schema parse strips
 * the stale key and supplies the default.
 */
export function horizonDaysOf(config: unknown): number | undefined {
  if (config === null || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[HORIZON_DAYS_KEY];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * **`now` minus N days, snapped to the start of that UTC day** — the day the person asked their
 * archive to reach back to.
 *
 * - **Plain day arithmetic.** A UTC day is always 86 400 seconds — there is no daylight saving on
 *   this axis — so there is nothing to clamp. `Date.UTC` rolls a day index below 1 back through
 *   months and years, leap days included, which is why this is one expression and not a table. A
 *   half-visible oldest day would lose its early messages every 24 hours, and its file would be
 *   rewritten daily with one fewer message in it until it emptied. So a horizon of N days holds the
 *   N whole days before today, and today.
 * - **It moves at UTC midnight and at no other instant**, on the same axis `utcDayOf` buckets
 *   messages on, so the floor and the day files cannot disagree about which day was just retired.
 *
 * ⚠ **Memoised nowhere.** Every caller computes it fresh from the config and one sampled clock. No
 * watermark, no stored floor, no per-channel depth marker — which is what makes retirement fall out
 * of ordinary reconciliation, and what makes a workspace's plan changing need no event at all.
 */
export function horizonFloorMs(nowMs: number, horizonDays: number): number {
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - horizonDays);
}
