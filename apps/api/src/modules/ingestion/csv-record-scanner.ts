/**
 * **The whole-record scanner under `copyOut`'s byte ceiling**.
 *
 * `copyOut` stops at `MAX_RESPONSE_BYTES` and keeps **the longest prefix of whole records** that fits.
 * In PostgreSQL's CSV dialect a value holding a newline is quoted, so the last LF before the ceiling
 * may sit inside a value; this tracks quote parity instead — every `"` toggles it, so a doubled `""`
 * toggles twice and leaves it where it was — and only an LF outside quotes ends a record. It is also
 * where the record count comes from after a cut, when the server's `COPY n` tag never arrives.
 *
 * Pure: bytes in, a boundary and a count out. It knows no socket and no statement.
 */
const QUOTE = 0x22;
const LF = 0x0a;

export class CsvRecordScanner {
  readonly #ceiling: number;
  readonly #chunks: Uint8Array[] = [];
  #offset = 0;
  #lastBoundary = 0;
  #records = 0;
  #inQuotes = false;
  #within = true;

  constructor(ceilingBytes: number) {
    this.#ceiling = ceilingBytes;
  }

  /**
   * Feeds one chunk. Answers `false` once the stream has passed the ceiling — the byte that would
   * exceed it is not kept, and nothing pushed afterwards is looked at.
   */
  push(chunk: Uint8Array): boolean {
    if (!this.#within) return false;
    const room = this.#ceiling - this.#offset;
    const scanned = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
    for (let at = 0; at < scanned.byteLength; at++) {
      const byte = scanned[at];
      if (byte === QUOTE) this.#inQuotes = !this.#inQuotes;
      else if (byte === LF && !this.#inQuotes) {
        this.#lastBoundary = this.#offset + at + 1;
        this.#records += 1;
      }
    }
    if (scanned.byteLength > 0) this.#chunks.push(scanned);
    this.#offset += scanned.byteLength;
    if (scanned.byteLength < chunk.byteLength) this.#within = false;
    return this.#within;
  }

  /** Whole records inside what is kept, the header line included. */
  get records(): number {
    return this.#records;
  }

  /** The kept prefix — every byte up to the last record boundary — as chunks, in order. */
  kept(): Uint8Array[] {
    const kept: Uint8Array[] = [];
    let remaining = this.#lastBoundary;
    for (const chunk of this.#chunks) {
      if (remaining <= 0) break;
      kept.push(chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining));
      remaining -= chunk.byteLength;
    }
    return kept;
  }
}
