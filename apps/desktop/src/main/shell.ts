import type { ThemeChoice } from "./store.js";
import type { DesktopState } from "../shared/ipc.js";

/**
 * The port between the orchestration and the operating system (ports & adapters).
 *
 * This is the whole surface `DesktopApp` is allowed to touch of the outside world: the window,
 * the tray, notifications, the folder dialog, the OS theme, the login item. It is phrased in
 * the app's own language — "show the window", "notify a failure" — and deliberately names NO
 * Electron type. `BrowserWindow`, `Tray`, `Notification`, `NativeImage` and the rest live only
 * behind the adapter that implements this (`electron-shell.ts`); tests implement it with a plain
 * recording fake and never load Electron at all.
 *
 * Native quit requests enter the orchestration's shared drain. The adapter only arms window
 * closure and performs the final quit once that drain is complete.
 */
export interface Shell {
  /** Create the window if it isn't there, then show and focus it. */
  showWindow(): void;
  /** Whether the window is currently on screen — drives "notify only while hidden". */
  isWindowVisible(): boolean;
  /**
   * Arm a one-shot that fires once the user is **disengaged** from the window — the only safe
   * moment to relaunch for an in-session Install. Disengaged means the window is hidden
   * to the tray or minimized (fires immediately), or has been unfocused for ≥ a grace period (a
   * timer reset on every focus); if already disengaged when armed, `callback` runs at once. Fires
   * at most once, then disarms. Returns a cancel fn that disarms without firing (e.g. the user
   * re-engaged, or the offer was superseded). The grace constant and all the focus/blur/hide wiring
   * live in the adapter (`electron-shell.ts`); the orchestration only arms and cancels.
   */
  whenDisengaged(callback: () => void): () => void;
  /** Send a fresh projection to the renderer (a no-op when the window is gone). */
  pushState(state: DesktopState): void;
  /**
   * Tell the renderer a Setup code is waiting (a no-op when the window is gone). No payload: the
   * code crosses only through `DesktopApp.takeSetupCode`, once, and never rides a broadcast.
   */
  nudgeSetupCode(): void;
  /** Surface a failure to the user out-of-band, since a tray app is usually invisible. */
  notifyFailure(message: string): void;
  /**
   * Tell the user a Vault has finished filling up — the one piece of good news worth interrupting
   * for, and the moment the whole onboarding hand-off is built around. Sent at most once per
   * Vault; clicking it brings the window up, where the offer is waiting on the card.
   */
  notifyVaultReady(label: string, message: string): void;
  /** Reveal a Vault's folder in the OS file manager. */
  openPath(path: string): void;
  /** Open an external URL in the user's browser. */
  openExternal(url: string): void;
  /**
   * Put text on the system clipboard. The renderer cannot do this itself: the window is loaded
   * over `file://`, which is not a secure context, so `navigator.clipboard` does not exist there.
   */
  copyText(text: string): void;
  /** Ask the user to pick a folder; resolves to the path, or null if they cancelled. */
  chooseFolder(): Promise<string | null>;
  /** Apply the theme choice to the OS/window (what `prefers-color-scheme` will report). */
  applyTheme(theme: ThemeChoice): void;
  /** Enable or disable launching the app at login. */
  setLoginItem(enabled: boolean): void;
  /** Repaint the tray tooltip and context menu from the current state. */
  updateTray(state: DesktopState): void;
  /**
   * Arm an intentional quit, so hide-on-close yields and the window really closes. Must run
   * before `Updater.quitAndInstall()`: the native updater closes every window *before*
   * `before-quit` fires, so without the quitting flag set first the window only hides, the
   * "all windows closed" condition is never met, and the quit — and the install — stalls.
   */
  prepareForQuit(): void;
  /** Disarm intentional window closure after a proven preparation failure. */
  cancelQuit(): void;
  /** Final ordinary quit, called only after the shared drain. */
  quit(): void;
}
