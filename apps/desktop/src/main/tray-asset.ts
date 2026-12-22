import type { FlavorId } from "./flavor.js";

/**
 * Which menu-bar icon a build wears, and whether macOS may tint it.
 *
 * Kept apart from `electron-shell.ts` because the decision is the interesting part and `nativeImage`
 * is not: the four combinations of Flavor × packaging are a table worth a test, and the shell only
 * has to load the file this names.
 *
 * Only the installed prod Flavor wears the **template** glyph. A template image is tinted by macOS,
 * which keeps it legible in a light and a dark menu bar — but tinting repaints the image monochrome,
 * and colour is the one thing that reads as "not the Release" at 18 pixels. So an installed dev
 * Flavor wears the colour mark, and a source build of either Flavor does too.
 * A dev source build and a dev install therefore look alike in the menu bar and are told apart by
 * tooltip and title; both exist only on a developer's Mac.
 */
export function trayAsset(flavor: FlavorId, packaged: boolean, platform = "darwin"): { file: string; template: boolean } {
  const template = platform === "darwin" && packaged && flavor === "prod";
  return { file: template ? "tray.png" : "tray-dev.png", template };
}
