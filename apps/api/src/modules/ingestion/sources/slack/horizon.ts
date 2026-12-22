import { horizonFloorMs } from "../../horizon.js";

/**
 * **How far back a pass reads, and the day boundary it is measured on**.
 *
 * Pure functions over one sampled instant, in their own file because they are the only arithmetic in
 * this Source that is neither a path nor a rendering.
 */

/**
 * ⚠⚠ **The day boundary is UTC** — not the workspace's timezone, and not the token owner's.
 *
 * Either of the alternatives would **move under us**: a workspace admin changing the default
 * timezone, or a person travelling, would re-bucket every message in every channel at once — every
 * day's compound id would change, so every day file in the Connection would be deleted and rewritten
 * under a new name, on a pulse nobody asked for. UTC is the only axis that is a property of the
 * message rather than of somebody's settings. The horizon is measured on the same axis, so the two
 * cannot disagree about which day a floor falls on.
 */
export function utcDayOf(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** The instant a `yyyy-mm-dd` UTC day starts, which is what `slackDayWindow` bounds a re-read with. */
export function utcDayStartMs(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`);
}

/**
 * **The horizon floor: `now` minus N days, snapped to the start of a UTC day**.
 * Named here, computed in `ingestion/horizon.ts`.
 *
 * ⚠ **The arithmetic moved out and this name did not**. The floor is not only the walk's
 * lower bound: it is also what the **card** compares an observed floor against, to decide whether a
 * person's archive is shorter than they asked for. Two copies of the arithmetic would not fail the
 * way a misspelled key does — they would fail by a day, at a snap boundary, and the visible symptom
 * would be a card telling somebody their archive is short when it is exactly as long as they asked
 * for. So the floor lives with the reserved key it is read from, and this Source's own file keeps
 * what is genuinely its own: the UTC day boundary, and the two functions above.
 *
 * ⚠ **Memoised nowhere.** It is computed fresh at the start of every pass from the config and the one
 * sampled clock — no watermark, no per-channel depth marker, no stored floor. That is what makes
 * retirement fall out of ordinary reconciliation: the census simply stops naming what fell out, and
 * because the *producer* floor is the census floor, nothing can resurrect a retired day.
 */
export function slackHorizonFloorMs(nowMs: number, horizonDays: number): number {
  return horizonFloorMs(nowMs, horizonDays);
}
