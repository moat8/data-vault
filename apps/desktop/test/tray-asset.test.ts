import { describe, expect, it } from "vitest";
import { trayAsset } from "../src/main/tray-asset.js";

/**
 * Which menu-bar icon a build wears, and whether macOS may tint it.
 *
 * Only the installed prod Flavor wears the template glyph: a template image is tinted by macOS
 * and so stays legible in a light and a dark menu bar, but tinting also erases colour — and colour
 * is the whole difference the other three builds exist to show. An installed dev Flavor and a source
 * build of either both wear the colour mark, so they are never mistaken for the Release next to them.
 */
describe("trayAsset", () => {
  it("gives the installed prod Flavor the template glyph", () => {
    expect(trayAsset("prod", true)).toEqual({ file: "tray.png", template: true });
  });

  it("gives the installed dev Flavor the colour mark, untinted", () => {
    expect(trayAsset("dev", true)).toEqual({ file: "tray-dev.png", template: false });
  });

  it("gives a source build of either Flavor the colour mark, untinted", () => {
    expect(trayAsset("prod", false)).toEqual({ file: "tray-dev.png", template: false });
    expect(trayAsset("dev", false)).toEqual({ file: "tray-dev.png", template: false });
  });
});
