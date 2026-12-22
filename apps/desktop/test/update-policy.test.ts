import { describe, expect, it } from "vitest";
import { isBelowFloor } from "../src/main/update-policy.js";

/**
 * The kill-switch's semver compare. The load-bearing guarantee is the fail-open one:
 * a malformed version on either side must NEVER read as below the floor, so a broken policy or a
 * garbled app version can't force a blocking prompt.
 */
describe("isBelowFloor", () => {
  it("is true when the current version is strictly below the floor", () => {
    expect(isBelowFloor("1.2.3", "1.2.4")).toBe(true);
    expect(isBelowFloor("1.2.3", "1.3.0")).toBe(true);
    expect(isBelowFloor("0.9.9", "1.0.0")).toBe(true);
  });

  it("is false when the current version equals the floor", () => {
    expect(isBelowFloor("1.2.3", "1.2.3")).toBe(false);
  });

  it("is false when the current version is above the floor", () => {
    expect(isBelowFloor("2.0.0", "1.9.9")).toBe(false);
    expect(isBelowFloor("1.2.4", "1.2.3")).toBe(false);
  });

  it("ignores prerelease/build suffixes on the core triple", () => {
    expect(isBelowFloor("1.2.3-beta", "1.2.3")).toBe(false);
    expect(isBelowFloor("1.2.2-beta", "1.2.3")).toBe(true);
  });

  it("fails open (false) on a malformed version on either side", () => {
    expect(isBelowFloor("not-a-version", "1.0.0")).toBe(false);
    expect(isBelowFloor("1.0.0", "garbage")).toBe(false);
    expect(isBelowFloor("1.2", "1.2.0")).toBe(false);
  });
});
