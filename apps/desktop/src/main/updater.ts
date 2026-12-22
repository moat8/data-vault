/**
 * The port between the orchestration and the self-update machinery (ports & adapters).
 *
 * This is the whole surface `DesktopApp` is allowed to touch of the auto-updater: check for a
 * newer Release, learn how the download is going, and — only on an explicit choice — relaunch
 * into it. It is phrased in the app's own language and names NO Electron and NO electron-updater
 * type. Squirrel.Mac, `autoUpdater`, the GitHub feed and the `app-update.yml` lookup all live
 * behind the adapter that implements this (`electron-updater-adapter.ts`); tests implement it
 * with a plain recording fake and never load Electron or electron-updater at all.
 *
 * Progress arrives as a stream of `UpdateStatus` through the `events` handed to `start`, not as
 * return values: the underlying updater is event-driven (checking → available → downloading →
 * ready, or error), so the orchestration subscribes once and reacts to each transition.
 */

/** Where the update currently is, as a discriminated union the orchestration flattens for the UI. */
export type UpdateStatus =
  | { phase: "idle" }
  | { phase: "checking" }
  /** No newer Release — the manual Check's "up to date" reply. */
  | { phase: "up-to-date" }
  /** This platform has no published feed; not a successful check and not an ambient alarm. */
  | { phase: "unavailable"; message: string }
  /** A newer Release exists; `sizeBytes` is its whole-package weight (`info.files[0].size`), or null. */
  | { phase: "available"; version: string; sizeBytes: number | null }
  /** Live download progress; `transferredBytes` of `totalBytes` (may differ on a differential download). */
  | { phase: "downloading"; version: string; percent: number; transferredBytes: number; totalBytes: number }
  | { phase: "ready"; version: string }
  | { phase: "error"; message: string };

/** The one callback the adapter fires as the update advances through its phases. */
export interface UpdaterEvents {
  onStatus(status: UpdateStatus): void;
}

export interface Updater {
  /** Subscribe to status transitions and kick off the first check. Called once at boot. */
  start(events: UpdaterEvents): void;
  /** Check the feed for a newer Release now (the tray item and the periodic re-check). */
  checkNow(): void;
  /**
   * Start downloading the available Release. Downloads are driven by us, never implicitly on check
   * (`autoDownload = false`): the orchestration calls this from the effective Mode or a
   * manual `Download & Install` click.
   */
  startDownload(): void;
  /**
   * Set `autoInstallOnAppQuit` — whether a downloaded Release applies on the next natural quit.
   * Mode-scoped: `true` for `download`/`install`, `false` for `notify`. Set at boot,
   * on every Mode change, and forced `true` for a manual download made while in `notify`.
   */
  setInstallOnQuit(enabled: boolean): void;
  /**
   * Relaunch into the downloaded Release now. Serves both the explicit `Restart & Update` click
   * and a disengaged auto-install: the orchestration calls it once the user is safely
   * disengaged from the window, not only on a button press. Throws only when preparation failed
   * before handoff; a normal void return or an uncertain native failure never authorizes resume.
   */
  quitAndInstall(): void;
}
