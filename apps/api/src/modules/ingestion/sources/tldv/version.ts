import { createHash } from "node:crypto";
import { type TldvMeetingBounds, type TldvMeetingProjection, tldvEndedOrStartedAtMs } from "./projection.js";

/**
 * **A meeting's census version: `<digest>:<age term>`**.
 *
 * ```
 * digest   = first 32 hex chars of sha-256( canonical JSON of the projection, keys sorted )
 * age      = pass clock − (happenedAt + duration)          — from the meeting's END
 * age term = "b0" < 1 h ≤ "b1" < 24 h ≤ "b2" < 7 d
 *            "m" + floor((pass clock + offset) / 30 d)     from 7 d
 * offset   = (first 8 bytes of sha-256(<24-hex id>), unsigned big-endian) mod 30 d, in ms
 * ```
 *
 * - **The digest** covers every meeting field the file renders, because its input is the projection
 *   and the Normalizer sees nothing else of the meeting (`projection.ts`). A rename or a re-invite is
 *   caught by one light call.
 * - **Three bands, not Fathom's five.** tl;dv lists only finished meetings — stage saw every one
 *   enter the listing 2–40 minutes after its end with transcript and notes already complete. The
 *   bands cover only what is unproven: a transcript that finishes after listing, and `/transcript`'s
 *   `204`, which cannot tell "not yet" from "never".
 * - **From the end, not the start.** A meeting may run three hours and is listed after it ends; bands
 *   from the start would be half-spent before the first fetch. A missing or unusable `duration`
 *   counts as zero, so the age then runs from the start.
 * - **The 30-day term is staggered by meeting id**, so a large corpus is re-checked about 1/30 a day
 *   rather than all at once. Nothing rendered is stale for longer than 30 days.
 * - **Transcript and notes are outside the version by design**, bounded by the age term — the version
 *   law's warned-against case, taken deliberately and bounded, as Fathom took it.
 *
 * The clock is always the caller's: the census samples one per pass, `fetchObject` one per fetch.
 * Nothing here reads a clock.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The monthly term's period — also the longest a transcript or a set of notes can stay stale. */
const TLDV_RECHECK_PERIOD_MS = 30 * DAY_MS;

/**
 * The age band: the first week in three steps, then `m` — the monthly term, whose count only the
 * version needs. The renderer reads the band to word a not-ready part (`b…` has not finished yet, `m`
 * did not provide), which is why the 7-day flip is a version change too.
 */
export type TldvAgeBand = "b0" | "b1" | "b2" | "m";

/** Upper bounds, exclusive: an age below a bound is in that band. */
const BANDS: readonly (readonly [Exclude<TldvAgeBand, "m">, number])[] = [
  ["b0", HOUR_MS],
  ["b1", DAY_MS],
  ["b2", 7 * DAY_MS],
];

/**
 * The census version for one meeting at one pass clock (epoch ms).
 *
 * ⚠ `meetingId` must be one `tldvSourceObjectId` accepted — the stagger hashes the 24-hex string
 * itself, so a differently spelled id would stagger to a different day. The caller
 * validates before it ever reaches here: a listing item this Source cannot address voids the census
 * rather than getting a version.
 */
export function tldvVersion(meetingId: string, projection: TldvMeetingProjection, passClockMs: number): string {
  return `${tldvDigest(projection)}:${tldvAgeTerm(meetingId, projection, passClockMs)}`;
}

/** The projection's digest: 32 hex characters, a function of the projection alone. */
export function tldvDigest(projection: TldvMeetingProjection): string {
  return createHash("sha256").update(canonicalJson(projection), "utf8").digest("hex").slice(0, 32);
}

/** Which band a meeting is in at `clockMs`. A clock behind its end — a meeting still running — is `b0`. */
export function tldvAgeBand(meeting: TldvMeetingBounds, clockMs: number): TldvAgeBand {
  const age = clockMs - tldvEndedOrStartedAtMs(meeting);
  for (const [band, below] of BANDS) {
    if (age < below) return band;
  }
  return "m";
}

/** The version's second half: the band, or past the week `m<count>`, staggered by meeting id. */
export function tldvAgeTerm(meetingId: string, meeting: TldvMeetingBounds, clockMs: number): string {
  const band = tldvAgeBand(meeting, clockMs);
  if (band !== "m") return band;
  return `m${Math.floor((clockMs + staggerOffsetMs(meetingId)) / TLDV_RECHECK_PERIOD_MS)}`;
}

/**
 * `(first 8 bytes of sha-256(<24-hex id>), unsigned) mod 30 d` — the bytes read big-endian, as they
 * sit in the digest. Where in a 30-day cycle this meeting's re-check falls.
 */
function staggerOffsetMs(meetingId: string): number {
  const first8 = createHash("sha256").update(meetingId, "utf8").digest().readBigUInt64BE(0);
  return Number(first8 % BigInt(TLDV_RECHECK_PERIOD_MS));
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
