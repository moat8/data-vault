import { describe, expect, it } from "vitest";
import { parseConnectionScope } from "../src/platform/db/scope/connection-scope.js";
import { newUuidV7 } from "../src/platform/db/uuid.js";

/**
 * **Empty, unknown or mixed all deny**.
 *
 * The rule is one function, so this is where it is pinned. `devices.test.ts` proves the same three
 * cases end to end against real rows and a real guard — this file exists so that when one of them
 * fails, the diff says *which rule* broke rather than "a request was denied".
 */

describe("a Device's Source scope", () => {
  it("allows the wildcard, spelled exactly", () => {
    expect(parseConnectionScope("all")).toBe("all");
    // Not a general "any truthy string" — the wildcard is one literal.
    expect(parseConnectionScope("ALL")).toBeUndefined();
    expect(parseConnectionScope("*")).toBeUndefined();
    expect(parseConnectionScope(["all"])).toBeUndefined();
  });

  it("allows an explicit list of Connection ids", () => {
    const first = newUuidV7();
    const second = newUuidV7();

    expect(parseConnectionScope([first, second])).toEqual([first, second]);
  });

  it("denies an empty list — no Sources is not every Source", () => {
    expect(parseConnectionScope([])).toBeUndefined();
  });

  it("denies an unknown member — an id we cannot resolve is not a permission", () => {
    expect(parseConnectionScope(["gmail"])).toBeUndefined();
    expect(parseConnectionScope([newUuidV7(), "drive"])).toBeUndefined();
    expect(parseConnectionScope([42])).toBeUndefined();
    expect(parseConnectionScope([null])).toBeUndefined();
  });

  it("denies a mixed list — neither reading of it is safe to guess", () => {
    expect(parseConnectionScope(["all", newUuidV7()])).toBeUndefined();
    expect(parseConnectionScope([newUuidV7(), "all"])).toBeUndefined();
  });

  it("denies everything that is not one of the two shapes", () => {
    expect(parseConnectionScope(undefined)).toBeUndefined();
    expect(parseConnectionScope(null)).toBeUndefined();
    expect(parseConnectionScope({})).toBeUndefined();
    // It denies, which is the only way an
    // "actions" half could ever come back: as a deliberate change to this file.
    expect(parseConnectionScope({ sources: "all", actions: ["manifest:read"] })).toBeUndefined();
  });
});
