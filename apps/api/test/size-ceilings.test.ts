import { describe, expect, it } from "vitest";
import { MAX_RESPONSE_BYTES } from "../src/modules/ingestion/transport.js";
import {
  MAX_DOWNLOADABLE_BYTES,
  SizeCeilingsDisagree,
  assertFetchCeilingFitsInsideDelivery,
} from "../src/modules/vault/file-delivery.service.js";

/**
 * **The two size ceilings are a pair, and `fetch ≤ deliver` is the invariant between them**
 * [`ingestion/transport.ts`, `vault/file-delivery.service.ts`].
 *
 * A file this system can fetch but cannot buffer is a Manifest row **no Device can ever satisfy**: a
 * permanent `file_too_large` on content a provider's quota already paid for, which no `POST
 * /api/device/prepare` can clear because there is nothing to prepare. Today 32 MiB < 100 MiB and the
 * invariant holds — it held before anything stated it, which is exactly the problem: two constants
 * in two modules, either tunable alone, agreeing by coincidence.
 *
 * ⚠ **The falsifiable half is the inverted pair, and that is deliberate.** A test asserting
 * `32 < 100` cannot fail while it is true, so it proves nothing about the guard; what can fail is
 * the guard's own behaviour when handed a pair that breaks the invariant. The true pair is asserted
 * at *import* rather than here — `file-delivery.service.ts` calls the same function at module scope,
 * so a deploy that inverts the numbers does not boot and this file does not even load.
 */

describe("the fetch and deliver ceilings", () => {
  it("refuses a pair that would list a file no Device could ever be handed", () => {
    // The shape of the real failure: a Source allowed to assemble more than the Buffer will hold.
    expect(() => assertFetchCeilingFitsInsideDelivery(200 * 1024 * 1024, MAX_DOWNLOADABLE_BYTES)).toThrow(
      SizeCeilingsDisagree,
    );
    // The message names both numbers, because an operator reading a failed boot needs to know which
    // of the two moved.
    expect(() => assertFetchCeilingFitsInsideDelivery(101, 100)).toThrow(/101 bytes.*handed 100/);
  });

  it("allows equality, because a file exactly at the ceiling is still deliverable", () => {
    // `>` and not `>=`: `MAX_RESPONSE_BYTES` is what a response *may* reach and
    // `MAX_DOWNLOADABLE_BYTES` is what a Device *may* be handed, so the two touching is a system
    // that can deliver everything it can fetch. Tightening this to `>=` would refuse a coherent
    // deploy.
    expect(() => assertFetchCeilingFitsInsideDelivery(100, 100)).not.toThrow();
  });

  it("holds for the pair this build actually ships", () => {
    // Cannot fail today. It is here as the *statement* the system was missing — the numbers, in one
    // place, in the order the invariant reads — and it becomes the failing test the moment somebody
    // raises the transport's ceiling without raising the Buffer's.
    expect(MAX_RESPONSE_BYTES).toBeLessThanOrEqual(MAX_DOWNLOADABLE_BYTES);
    expect(() => assertFetchCeilingFitsInsideDelivery(MAX_RESPONSE_BYTES, MAX_DOWNLOADABLE_BYTES)).not.toThrow();
  });
});
