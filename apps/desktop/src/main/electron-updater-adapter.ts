import fsp from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { app } from "electron";
import electronUpdater from "electron-updater";
import type { Updater, UpdaterEvents } from "./updater.js";
import type { Logger } from "./logger.js";
import { updateErrorStatus } from "./update-error.js";

const { autoUpdater } = electronUpdater;

/**
 * The OS cache root electron-updater downloads Releases into — a faithful copy of its own
 * `getAppCacheDir()` (which it does not export from a stable path). We replicate the three lines
 * rather than reach into `electron-updater/out/AppAdapter` so an internal move can't break us; the
 * values are OS conventions that do not drift.
 */
function appCacheDir(): string {
  const home = homedir();
  if (process.platform === "win32") return process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  if (process.platform === "darwin") return path.join(home, "Library", "Caches");
  return process.env.XDG_CACHE_HOME || path.join(home, ".cache");
}

/**
 * The electron-updater adapter for the `Updater` port — the ONE place `autoUpdater`, Squirrel.Mac
 * and the GitHub Release feed are touched.
 *
 * `DesktopApp` drives this through the port and stays free of both Electron and electron-updater;
 * everything vendor-specific — the CommonJS default-import dance, the `app.isPackaged` guard, the
 * event names, holding the last-known version so `download-progress` can carry it — is a private
 * detail here.
 */
export class ElectronUpdater implements Updater {
  /** electron-updater's `download-progress` omits the version, so we remember it from `available`. */
  private pendingVersion: string | null = null;
  private readonly log?: Logger;

  private readonly enabled: boolean;

  constructor(options: { logger?: Logger; enabled?: boolean } = {}) {
    this.enabled = options.enabled ?? true;
    // Never download implicitly on check: the download is driven by us from the effective Update
    // Mode or a manual `Download & Install` click (`startDownload`), so Notify and a Metered link
    // burn no bandwidth.
    autoUpdater.autoDownload = false;
    // Start with quit-time install off; it is mode-scoped and the app sets it per Update Mode via
    // `setInstallOnQuit` (`true` for download/install, `false` for notify).
    autoUpdater.autoInstallOnAppQuit = false;

    // Surface electron-updater's own install/download logs into our log file — otherwise they
    // go to a console nothing reads in a packaged app, and a stalled install has no trace.
    const log = options.logger?.scoped("electron-updater");
    this.log = log;
    if (log) {
      autoUpdater.logger = {
        info: (m) => log.info(String(m)),
        warn: (m) => log.warn(String(m)),
        error: (m) => log.error(String(m)),
        debug: (m) => log.debug(String(m)),
      };
    }
  }

  start(events: UpdaterEvents): void {
    // In dev/smoke the app is unpackaged: there is no `app-update.yml`, and touching the checks
    // throws. Report idle and stop before any autoUpdater call.
    if (!app.isPackaged) {
      events.onStatus({ phase: "idle" });
      return;
    }

    if (!this.enabled) {
      events.onStatus({ phase: "unavailable", message: "No update repository is configured for this build." });
      return;
    }

    let revision = 0;
    const onStatus: UpdaterEvents["onStatus"] = (status) => {
      revision += 1;
      events.onStatus(status);
    };
    autoUpdater.on("checking-for-update", () => {
      onStatus({ phase: "checking" });
    });
    autoUpdater.on("update-not-available", () => {
      onStatus({ phase: "up-to-date" });
    });
    autoUpdater.on("update-available", (info) => {
      const current = ++revision;
      this.pendingVersion = info.version;
      // The whole-package weight for the UI's "· 92 MB" — the first file's `size`.
      // electron-updater types `files` as optional and `size` as unknown-ish; guard both so a
      // feed without it degrades to null rather than an NaN.
      const first = Array.isArray(info.files) ? info.files[0] : undefined;
      const sizeBytes = typeof first?.size === "number" ? first.size : null;
      // If this exact Release is already fully downloaded from a prior session (its package sits in
      // the updater cache), don't offer "Download & Install" for bytes we already have. Hand it to
      // `downloadUpdate`, which validates the cached file and short-circuits to `update-downloaded`
      // with NO network — that both flips the UI straight to the "Restart & Update" (ready) offer AND
      // loads the in-memory state `quitAndInstall` needs. If not cached, offer normally.
      void this.isDownloaded(info.version).then((downloaded) => {
        if (current !== revision) return;
        if (downloaded) autoUpdater.downloadUpdate().catch(() => {});
        else onStatus({ phase: "available", version: info.version, sizeBytes });
      });
    });
    autoUpdater.on("download-progress", (progress) => {
      onStatus({
        phase: "downloading",
        version: this.pendingVersion ?? "",
        percent: progress.percent,
        transferredBytes: progress.transferred,
        totalBytes: progress.total,
      });
    });
    autoUpdater.on("update-downloaded", (info) => {
      this.pendingVersion = info.version;
      onStatus({ phase: "ready", version: info.version });
    });
    autoUpdater.on("error", (error) => {
      this.log?.error(error.message, { code: (error as Error & { code?: string }).code });
      onStatus(updateErrorStatus(error));
    });

    this.check();
  }

  checkNow(): void {
    if (!app.isPackaged || !this.enabled) return;
    this.check();
  }

  /**
   * Start pulling the available Release. A rejection here (feed gone, transfer failed) already
   * arrives as an `error` status through the listener in `start`, so swallow the promise like
   * `check` does — otherwise it doubles as an unhandled rejection filling the log.
   */
  startDownload(): void {
    autoUpdater.downloadUpdate().catch(() => {});
  }

  /** Mode-scoped quit-time install; the app toggles this per Update Mode. */
  setInstallOnQuit(enabled: boolean): void {
    autoUpdater.autoInstallOnAppQuit = enabled;
  }

  /** Memoized `updaterCacheDirName` from the bundled `app-update.yml`, or null if unreadable. */
  private cacheDirName: string | null | undefined;

  /**
   * Whether `version` is already sitting fully downloaded in the updater cache. electron-updater
   * writes `pending/update-info.json` only after a completed, validated download, so a matching
   * `version` there means the package is on disk. Any
   * failure — no cache, unreadable, malformed, or a mismatched version — safely reads as "not
   * downloaded", so we simply offer the normal download.
   */
  private async isDownloaded(version: string): Promise<boolean> {
    try {
      if (this.cacheDirName === undefined) {
        const yml = await fsp.readFile(path.join(process.resourcesPath, "app-update.yml"), "utf8");
        this.cacheDirName = /^updaterCacheDirName:\s*(\S+)/m.exec(yml)?.[1] ?? null;
      }
      if (!this.cacheDirName) return false;
      const infoPath = path.join(appCacheDir(), this.cacheDirName, "pending", "update-info.json");
      const info = JSON.parse(await fsp.readFile(infoPath, "utf8")) as { version?: unknown };
      return info.version === version;
    } catch {
      return false;
    }
  }

  /**
   * A rejected check (no feed, GitHub unreachable, a bad `app-update.yml`) already arrives as an
   * `error` status through the listener above, so swallow the promise rejection here — otherwise
   * it also surfaces as an unhandled rejection, crashing nothing but filling the log with noise.
   */
  private check(): void {
    autoUpdater.checkForUpdates().catch(() => {});
  }

  quitAndInstall(): void {
    // BaseUpdater emits a synchronous error when installer preparation fails, then returns void.
    let failure: Error | undefined;
    const failed = (error: Error): void => { failure = error; };
    autoUpdater.on("error", failed);
    try {
      autoUpdater.quitAndInstall();
      if (failure) throw failure;
    } catch (error) {
      // Squirrel may still own a late update-downloaded callback after reporting an error.
      if (process.platform !== "darwin") throw error;
      this.log?.error("Update handoff failed without proof that Squirrel has stopped", { message: error instanceof Error ? error.message : String(error) });
    } finally {
      autoUpdater.removeListener("error", failed);
    }
  }
}
