import { createHash } from "node:crypto";
import type { FirefliesMeetingProjection } from "./projection.js";
import type { FirefliesAgeBand } from "./raw.js";

/**
 * **A meeting's census version: `<digest>:<age term>`**. Digest: first 32
 * hex of sha-256 over the canonical JSON of the projection (keys sorted). Age term from the meeting's
 * end (`date + duration × 60 000`, `date` alone without a duration): `b0` < 24 h ≤ `b1` < 7 d, then
 * `m<floor((clock + offset) / 30 d)>`, `offset` = first 8 bytes of sha-256 of the id mod 30 d. No
 * one-hour band: `summary_status` in the digest already says a meeting is ready.
 * Nothing here reads a clock.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** The monthly term's period — also the longest an edited sentence or a regenerated summary stays stale. */
const FIREFLIES_RECHECK_PERIOD_MS = 30 * DAY_MS;

/** The meeting's end in epoch ms. A missing or unusable `duration` counts as zero. */
export function firefliesMeetingEndMs(listing: FirefliesMeetingProjection): number {
  const { date, duration } = listing;
  return duration !== null && Number.isFinite(duration) && duration > 0 ? date + duration * MINUTE_MS : date;
}

/** Which band a meeting is in at `clockMs`. A clock behind its end — a meeting still running — is `b0`. */
export function firefliesAgeBand(listing: FirefliesMeetingProjection, clockMs: number): FirefliesAgeBand {
  const age = clockMs - firefliesMeetingEndMs(listing);
  if (age < DAY_MS) return "b0";
  if (age < 7 * DAY_MS) return "b1";
  return "m";
}

/** The census version for one meeting at one pass clock. */
export function firefliesVersion(id: string, listing: FirefliesMeetingProjection, clockMs: number): string {
  const band = firefliesAgeBand(listing, clockMs);
  const term = band === "m" ? `m${Math.floor((clockMs + staggerOffsetMs(id)) / FIREFLIES_RECHECK_PERIOD_MS)}` : band;
  return `${createHash("sha256").update(canonicalJson(listing), "utf8").digest("hex").slice(0, 32)}:${term}`;
}

/** `(first 8 bytes of sha-256(id), unsigned big-endian) mod 30 d` — where in a cycle this meeting's re-check falls. */
function staggerOffsetMs(id: string): number {
  const first8 = createHash("sha256").update(id, "utf8").digest().readBigUInt64BE(0);
  return Number(first8 % BigInt(FIREFLIES_RECHECK_PERIOD_MS));
}

/** JSON with every object's keys sorted at every depth, arrays in their given order (`sources/tldv/version.ts`). */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
