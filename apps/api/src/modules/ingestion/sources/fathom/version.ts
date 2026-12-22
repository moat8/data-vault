import { createHash } from "node:crypto";
import { FathomMeetingUnaddressable } from "./paths.js";
import type { FathomMeetingProjection } from "./projection.js";

/**
 * **A meeting's census version: `<digest>:<age term>`**.
 *
 * ```
 * digest   = first 32 hex chars of sha-256( canonical JSON of the projection, keys sorted )
 * age      = pass clock − created_at
 * age term = "b0" < 20 min ≤ "b1" < 1 h ≤ "b2" < 6 h ≤ "b3" < 24 h ≤ "b4" < 7 d
 *            "m" + floor((pass clock + offset) / 30 d)     from 7 d
 * offset   = (first 8 bytes of sha-256(decimal recording_id), unsigned) mod 30 d, in ms
 * ```
 *
 * - **The digest** covers every listing field the file renders, because its input is the projection
 *   and the Normalizer sees nothing else of the listing (`projection.ts`). A rename, a re-invite or a
 *   checked action item is caught by one light call.
 * - **The age term** covers what the census cannot see. Transcript and summary are rendered and are not
 *   in the listing — the version law's warned-against case, taken deliberately and bounded: a meeting
 *   is re-fetched once per band it enters, then once every 30 days, so nothing is stale for longer.
 *   The 30-day term is staggered by recording id so a large corpus is re-checked about 1/30 a day
 *   rather than all at once.
 *
 * The clock is always the caller's: the census samples one per pass, `fetchObject` one per fetch.
 * Nothing here reads a clock.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The monthly term's period — also the longest a transcript or summary can stay stale. */
const FATHOM_RECHECK_PERIOD_MS = 30 * DAY_MS;

/**
 * The age band: the first week in five steps, then `m` — the monthly term, whose count only the
 * version needs. The renderer reads the band to word a not-ready part (`b…` has not finished yet, `m`
 * did not provide), which is why the 7-day flip is a version change too.
 */
export type FathomAgeBand = "b0" | "b1" | "b2" | "b3" | "b4" | "m";

/** Upper bounds, exclusive: an age below a bound is in that band. */
const BANDS: readonly (readonly [Exclude<FathomAgeBand, "m">, number])[] = [
  ["b0", 20 * MINUTE_MS],
  ["b1", HOUR_MS],
  ["b2", 6 * HOUR_MS],
  ["b3", DAY_MS],
  ["b4", 7 * DAY_MS],
];

/** The census version for one meeting at one pass clock (epoch ms). */
export function fathomVersion(
  recordingId: number,
  projection: FathomMeetingProjection,
  passClockMs: number,
): string {
  return `${fathomDigest(projection)}:${fathomAgeTerm(recordingId, projection.created_at, passClockMs)}`;
}

/** The projection's digest: 32 hex characters, a function of the projection alone. */
export function fathomDigest(projection: FathomMeetingProjection): string {
  return createHash("sha256").update(canonicalJson(projection), "utf8").digest("hex").slice(0, 32);
}

/** Which band a meeting created at `createdAt` is in at `clockMs`. A clock behind `created_at` is `b0`. */
export function fathomAgeBand(createdAt: string, clockMs: number): FathomAgeBand {
  const age = clockMs - createdAtMs(createdAt);
  for (const [band, below] of BANDS) {
    if (age < below) return band;
  }
  return "m";
}

/** The version's second half: the band, or past the week `m<count>`, staggered by recording id. */
export function fathomAgeTerm(recordingId: number, createdAt: string, clockMs: number): string {
  const band = fathomAgeBand(createdAt, clockMs);
  if (band !== "m") return band;
  return `m${Math.floor((clockMs + staggerOffsetMs(recordingId)) / FATHOM_RECHECK_PERIOD_MS)}`;
}

/**
 * `(first 8 bytes of sha-256(decimal recording_id), unsigned) mod 30 d` — the bytes read big-endian,
 * as they sit in the digest. Where in a 30-day cycle this recording's re-check falls.
 */
function staggerOffsetMs(recordingId: number): number {
  const first8 = createHash("sha256").update(String(recordingId), "utf8").digest().readBigUInt64BE(0);
  return Number(first8 % BigInt(FATHOM_RECHECK_PERIOD_MS));
}

/** `created_at` in epoch ms, or the same refusal the object id gives — never a `NaN` band. */
function createdAtMs(createdAt: string): number {
  const ms = Date.parse(createdAt);
  if (Number.isNaN(ms)) {
    throw new FathomMeetingUnaddressable(`its created_at ${JSON.stringify(createdAt)} is not an instant`);
  }
  return ms;
}

/**
 * JSON with every object's keys sorted, at every depth, and arrays in their given order — the order
 * the file prints them in. `JSON.stringify` does the escaping, so two different projections cannot
 * serialise alike.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
