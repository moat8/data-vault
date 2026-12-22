import { describe, expect, it } from "vitest";
import { supportsDeviceScopeEditing } from "../src/modules/identity/device-scope-compatibility.js";

describe("verified Device scope-edit builds", () => {
  it.each([
    "0.1.7-dev.2120", "0.1.7-dev.2121", "0.1.8-dev.1",
  ])("admits the verified desktop dev build and newer dev builds (%s)", (version) => {
    expect(supportsDeviceScopeEditing("desktop", version)).toBe(true);
  });

  it.each([
    "0.1.5-dev.1366", "0.1.7-dev.1682", "0.1.7-dev.2119", "0.1.6-dev.9999",
    "0.1.7", "99.0.0", "0.1.7-beta.2120", "v0.1.7-dev.2120",
    "0.1.7-dev.02120", "0.1.7-dev.2120junk", "0.1.7-dev.2120+local",
    "0.1.7-dev.2120 ", "", null, undefined, 2120,
  ])("keeps older, unverified and malformed desktop builds closed (%s)", (version) => {
    expect(supportsDeviceScopeEditing("desktop", version)).toBe(false);
  });

  it.each(["cli", "application", "Desktop", null, undefined])(
    "does not enable another or unknown client kind (%s)", (kind) => {
      expect(supportsDeviceScopeEditing(kind, "0.1.7-dev.2120")).toBe(false);
      expect(supportsDeviceScopeEditing(kind, "99.0.0")).toBe(false);
    },
  );
});
