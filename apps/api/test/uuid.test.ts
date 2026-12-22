import { describe, expect, it } from "vitest";
import { isUuid, newUuidV7, uuidV7TimestampMs } from "../src/platform/db/uuid.js";

/**
 * The primary-key convention. The properties
 * worth testing are the two the convention was chosen for: it is a well-formed v7, and ids sort
 * by creation time — including inside one millisecond, which is where a naive implementation
 * quietly stops being sortable.
 */
describe("newUuidV7", () => {
  it("is a well-formed version 7 uuid", () => {
    const id = newUuidV7();

    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isUuid(id)).toBe(true);
  });

  it("carries the mint time in its first 48 bits", () => {
    const before = Date.now();
    const id = newUuidV7();
    const after = Date.now();

    expect(uuidV7TimestampMs(id)).toBeGreaterThanOrEqual(before);
    expect(uuidV7TimestampMs(id)).toBeLessThanOrEqual(after + 1);
  });

  it("sorts lexicographically in mint order, including within one millisecond", () => {
    // 5000 ids is well past the 4096 counter values one millisecond holds, so this also covers
    // the rollover branch rather than only the happy path.
    const ids = Array.from({ length: 5000 }, () => newUuidV7());

    expect([...ids].sort()).toEqual(ids);
  });

  it("never repeats", () => {
    const ids = new Set(Array.from({ length: 5000 }, () => newUuidV7()));

    expect(ids.size).toBe(5000);
  });
});

describe("isUuid", () => {
  it("rejects anything that is not a uuid", () => {
    expect(isUuid("")).toBe(false);
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(isUuid("018f5b3c-0000-7000-0000-000000000000")).toBe(false); // bad variant nibble
    expect(isUuid(undefined)).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid(42)).toBe(false);
  });

  it("accepts other uuid versions, since ids from elsewhere are not ours to assume", () => {
    expect(isUuid("3f2504e0-4f89-41d3-9a0c-0305e82c3301")).toBe(true);
  });
});
