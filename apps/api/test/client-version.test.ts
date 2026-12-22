import { describe, expect, it } from "vitest";
import {
  CLIENT_VERSION_HEADER,
  compareClientVersions,
  isDeviceApiPath,
  parseClientVersion,
} from "../src/platform/http/client-version.guard.js";

/**
 * The comparison behind the `426` floor. The guard itself is proved over HTTP in
 * `test/integration/devices.test.ts`; what is worth pinning here is the part that decides *which*
 * requests are below the floor, because every one of its edges is a way to lock out a client.
 */

describe("the client version header", () => {
  it("is the one the shipped client already sends", () => {
    // `moat8-v1.ts` sends it, and so does every install in production today. Renaming
    // it here would silently switch the floor off for every install there is.
    expect(CLIENT_VERSION_HEADER).toBe("x-moat8-client-version");
  });

  it("reads a dotted version, with or without a leading v", () => {
    expect(parseClientVersion("1.2.3")).toEqual([1, 2, 3]);
    expect(parseClientVersion("v0.1.2")).toEqual([0, 1, 2]);
    expect(parseClientVersion(" 2.0 ")).toEqual([2, 0]);
    expect(parseClientVersion(["1.4.0"])).toEqual([1, 4, 0]);
  });

  it("drops a pre-release suffix rather than sorting it below the release", () => {
    // Deliberate: sorting `1.2.3-beta` below `1.2.3` would block a beta of the very build people
    // are being asked to install.
    expect(parseClientVersion("1.2.3-beta.1")).toEqual([1, 2, 3]);
    expect(compareClientVersions(parseClientVersion("1.2.3-beta") ?? [], [1, 2, 3])).toBe(0);
  });

  it("has no opinion about a header it cannot read", () => {
    // Absent or unreadable is *not* "too old": an agent is a Device  and a third-party
    // one never sends this header. The floor is a compatibility control, not a security one.
    expect(parseClientVersion(undefined)).toBeUndefined();
    expect(parseClientVersion("")).toBeUndefined();
    expect(parseClientVersion("nightly")).toBeUndefined();
    expect(parseClientVersion(42)).toBeUndefined();
  });

  it("compares segment by segment, treating a missing segment as zero", () => {
    expect(compareClientVersions([1, 2, 0], [1, 2])).toBe(0);
    expect(compareClientVersions([1, 10], [1, 9])).toBeGreaterThan(0);
    expect(compareClientVersions([0, 9, 9], [1, 0, 0])).toBeLessThan(0);
  });

  it("applies to the Device API surface and to nothing else", () => {
    expect(isDeviceApiPath("/api/device")).toBe(true);
    expect(isDeviceApiPath("/api/device/redeem")).toBe(true);
    // The dashboard is served from our own origin and cannot be out of date; a floor there would
    // lock a person out of the screen that explains the problem.
    expect(isDeviceApiPath("/api/dashboard/setup-codes")).toBe(false);
    expect(isDeviceApiPath("/api/auth/session")).toBe(false);
    expect(isDeviceApiPath("/health")).toBe(false);
    // A longer segment that merely starts the same way — the floor matches segments, not prefixes.
    expect(isDeviceApiPath("/api/devices/manifest")).toBe(false);
  });
});
