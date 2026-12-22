/**
 * The Update Mode ladder policy.
 *
 * This is the single named home of the monotonic `notify → download → install` ladder: which
 * effective mode a metered link clamps to, whether that mode auto-downloads, whether it installs
 * on quit, and whether it installs during a running session. Splitting it out — mirroring
 * `update-policy.ts` — means `DesktopApp` and the tests read the ladder from one pure place and
 * never re-encode the truth table. No Electron, no side effects, no timers.
 *
 * The manual "Download & Install" flag is deliberately NOT folded in here: `DesktopApp` OR-s it in
 * on top of `installsInSession`, so these stay pure functions of the mode alone.
 *
 * Lives in `shared/` (unlike `update-policy.ts`, which is main-only) because BOTH sides consume the
 * ladder: `DesktopApp` decides with it, and the renderer's Settings panel uses `effectiveMode` to show
 * the metered clamp — so the truth stays single-sourced without the renderer reaching into `main/`.
 * It imports only the `UpdateMode` type, so it stays safe for the renderer bundle.
 */

import type { UpdateMode } from "./ipc.js";

/**
 * The mode actually acted on. A metered connection must not trigger an automatic download, so it
 * clamps the effective mode down to `"notify"`; otherwise the user's
 * chosen mode passes through unchanged.
 */
export function effectiveMode(mode: UpdateMode, metered: boolean): UpdateMode {
  return metered ? "notify" : mode;
}

/** Whether the effective mode fetches the package on its own: `download` and `install` do. */
export function wantsAutoDownload(effective: UpdateMode): boolean {
  return effective === "download" || effective === "install";
}

/**
 * Whether a downloaded Release applies on the next quit (`autoInstallOnAppQuit`): `download` and
 * `install` opted into auto-progression; `notify` did not.
 */
export function installsOnQuit(effective: UpdateMode): boolean {
  return effective === "download" || effective === "install";
}

/** Whether the effective mode installs during a running session (once disengaged): only `install`. */
export function installsInSession(effective: UpdateMode): boolean {
  return effective === "install";
}
