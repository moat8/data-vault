import { randomBytes } from "node:crypto";

/**
 * The one place a primary key is generated.
 *
 * Why v7 rather than `crypto.randomUUID()`'s v4: the first 48 bits are the Unix millisecond
 * timestamp, so rows sort by creation time on the primary key alone — no second column, no
 * `gen_random_uuid()` and so no database extension, and unlike a `bigserial` the value carries no
 * enumerable sequence to leak in a URL. Node 24 has no built-in v7.
 *
 * Layout (RFC 9562):
 *
 *     0                   1                   2                   3
 *     |  unix_ts_ms (48 bits)         | ver |  rand_a  | var | rand_b (62 bits) |
 *
 * `rand_a` (12 bits) carries a monotonic counter rather than pure randomness: two ids minted in
 * the same millisecond still sort in mint order, which is what makes "sortable by creation time"
 * true rather than nearly-true. And rolls over into the next
 * millisecond if it would exhaust.
 */

const MAX_COUNTER = 0xfff;

let lastTimestampMs = -1;
let counter = 0;

function nextTimestampAndCounter(): { timestampMs: number; counter: number } {
  let now = Date.now();

  if (now === lastTimestampMs) {
    if (counter < MAX_COUNTER) {
      counter += 1;
    } else {
      // 4096 ids inside one millisecond: step into the next millisecond rather than reuse a
      // counter value, so ordering never regresses.
      now = lastTimestampMs + 1;
      lastTimestampMs = now;
      counter = randomBytes(2).readUInt16BE(0) & 0x7ff;
    }
  } else {
    if (now < lastTimestampMs) {
      // The wall clock went backwards (NTP step). Do not mint an id that sorts before ids
      // already handed out — keep the previous millisecond and advance the counter instead.
      now = lastTimestampMs;
      counter = Math.min(counter + 1, MAX_COUNTER);
    } else {
      lastTimestampMs = now;
      // Seed in the low half so a burst inside one millisecond has room to count up.
      counter = randomBytes(2).readUInt16BE(0) & 0x7ff;
    }
  }

  return { timestampMs: now, counter };
}

/** A fresh UUIDv7, lowercase, in the canonical 8-4-4-4-12 hyphenated form. */
export function newUuidV7(): string {
  const { timestampMs, counter: seq } = nextTimestampAndCounter();
  const bytes = randomBytes(16);

  // 48-bit big-endian timestamp.
  bytes.writeUIntBE(timestampMs, 0, 6);

  // Version 7 in the high nibble of byte 6, the counter in the remaining 12 bits.
  bytes[6] = 0x70 | ((seq >>> 8) & 0x0f);
  bytes[7] = seq & 0xff;

  // RFC 9562 variant: top two bits of byte 8 are `10`.
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Shape check only — any RFC 9562 version, since ids that arrive from the wire are not ours to
 * assume were minted here. Used by scope minting to refuse a vault id that cannot be one.
 */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** The millisecond a v7 id was minted at — used by tests to prove the timestamp prefix is real. */
export function uuidV7TimestampMs(value: string): number {
  return Number.parseInt(value.replaceAll("-", "").slice(0, 12), 16);
}
