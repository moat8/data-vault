import path from "node:path";
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  clipboard,
  dialog,
  nativeImage,
  nativeTheme,
  shell,
} from "electron";
import type { ThemeChoice } from "./store.js";
import type { Shell } from "./shell.js";
import { type Logger, silentLogger } from "./logger.js";
import type { DesktopState, StatePush } from "../shared/ipc.js";
import { fleetStatus } from "../shared/vault-status.js";
import { FLAVOR } from "./flavor.js";
import { trayAsset } from "./tray-asset.js";
import { loginItemSettings } from "./login-item.js";

/**
 * The Electron adapter for the `Shell` port — the ONE place Electron's window, tray,
 * notifications, dialog, theme and login-item APIs are used.
 *
 * The main process imports `client-core` and runs the pulse loops in-process; this
 * class is only the OS surface that `DesktopApp` drives. Everything Electron — creating the
 * window, hide-on-close, the quitting flag, the tray image and context-menu template, the
 * folder dialog, `nativeTheme` and the window background — is a private detail here, so
 * `DesktopApp` and its tests stay Electron-free.
 *
 * The app lives in the tray rather than in a window: a hidden window still means running pulse
 * loops, which is what "zero effort" actually requires.
 */

/** The two window colours, kept in step with `--bg` in the renderer's stylesheet. */
const WINDOW_BACKGROUND = { light: "#f1eeea", dark: "#1a1815" };

/**
 * How long the window must stay away before it counts as **disengaged**.
 *
 * Disengaged is the one safe-to-relaunch signal for an in-session Install, and it has to survive a
 * plain app-switch. Electron exposes NO occlusion or Space API, so we cannot tell a window buried
 * under others (or parked on another Space while the user works elsewhere) from a visible one —
 * only *sustained* focus-loss catches that. And the obvious "user closed it" shortcut does not
 * exist here: because the app hides its dock icon (accessory app), macOS fires the window's `hide`
 * event on a mere Cmd+Tab away — with `isVisible()` still true — so `hide`/`minimize` are NOT a
 * reliable "the user is done" signal either. So EVERY leaving transition (`blur`, `hide`,
 * `minimize`) starts this grace; only a genuine return (`focus`/`show`/`restore`) cancels it, and
 * only if the window is STILL away when it elapses do we relaunch. That is what stops a two-second
 * Cmd+Tab from yanking the app out from under the user.
 */
const DISENGAGE_GRACE_MS = 2 * 60 * 1000;

/** The tray/menu actions that call back into the orchestration (wired after construction). */
export interface ShellActions {
  syncNow(): void;
  checkForUpdates(): void;
  installUpdate(): void;
  quit(): void;
}

export interface ElectronShellOptions {
  /** In smoke-test mode the window is created but never held open by hide-on-close. */
  smokeTest: boolean;
  /** Where this adapter's OS-facing actions are recorded; defaults to silence. */
  logger?: Logger;
}

export class ElectronShell implements Shell {
  private readonly smokeTest: boolean;
  private readonly log: Logger;
  private mainWindow: BrowserWindow | null = null;
  private tray: Tray | null = null;
  private quitting = false;
  private pendingQuit = false;
  private readonly readyNotifications = new Set<Notification>();
  private actions: ShellActions = { syncNow: () => {}, checkForUpdates: () => {}, installUpdate: () => {}, quit: () => { this.pendingQuit = true; } };

  constructor(options: ElectronShellOptions) {
    this.smokeTest = options.smokeTest;
    this.log = (options.logger ?? silentLogger).scoped("shell");

    if (process.platform === "darwin") {
      app.setAboutPanelOptions({ applicationName: displayName() });
      // Keep Electron's native roles and shortcuts; only their visible names change.
      const appMenu = Menu.getApplicationMenu()?.items.find((item) => item.role?.toLowerCase() === "appmenu");
      if (appMenu) {
        appMenu.label = displayName();
        for (const item of appMenu.submenu?.items ?? []) {
          item.label = item.label.replace(app.getName(), displayName());
        }
      }
    }

    app.on("before-quit", event => {
      if (this.quitting) return;
      event.preventDefault();
      this.actions.quit();
    });

    // On `system`, the OS can flip while we run; the window background has to follow.
    nativeTheme.on("updated", () => this.paintWindowBackground());

    this.tray = new Tray(trayImage());
    this.tray.on("click", () => void this.showWindow());
  }

  /** Wire actions; a retained startup Quit enters shutdown and tells composition to stop boot. */
  setActions(actions: ShellActions): boolean {
    this.actions = actions;
    const pending = this.pendingQuit;
    this.pendingQuit = false;
    if (pending) actions.quit();
    return pending;
  }

  /** Boot helper: create and load the window without showing it (used for smoke + login). */
  async createWindow(): Promise<void> {
    await this.ensureWindow();
  }

  /** Boot helper: on macOS, drop out of the Dock when we start hidden at login. */
  hideDock(): void {
    if (process.platform === "darwin") app.dock?.hide();
  }

  // ----- Shell -----

  showWindow(): void {
    void this.reveal();
  }

  isWindowVisible(): boolean {
    return this.mainWindow?.isVisible() ?? false;
  }

  /**
   * Arm the one-shot the orchestration waits on before an in-session Install (see the port doc and
   * `DISENGAGE_GRACE_MS` above). All the focus/blur/hide machinery lives here so the brain only
   * arms and cancels — it never names an Electron event or holds the grace constant.
   *
   * Two immediate outs, each returning an already-inert cancel:
   *  - **No window yet / destroyed** — nothing to disengage from. Treated as not-disengaged; a
   *    safety net only, since the app arms this after a window exists and a download is in hand.
   *  - **Already parked** (`!isVisible()` or minimized at arm time) — the window is truly in the
   *    tray, not just backgrounded (a Cmd+Tab leaves `isVisible()` true), so `callback` runs at once.
   *
   * Otherwise we watch the live window: every leaving transition — `blur`, `hide`, `minimize` —
   * starts (or restarts) the grace timer; `focus`/`show`/`restore` clear it (the user came back).
   * `hide` cannot fire immediately here because macOS emits it on a plain Cmd+Tab (see
   * `DISENGAGE_GRACE_MS`). The timer elapsing while still away fires. Firing is one-shot — it strips
   * every listener and the timer, and the `fired` guard blocks a second call — and the returned
   * cancel does the same teardown *without* firing, for when the offer is superseded or the user
   * re-engages for good.
   */
  whenDisengaged(callback: () => void): () => void {
    const window = this.mainWindow;
    if (!window || window.isDestroyed()) return () => {};
    if (!window.isVisible() || window.isMinimized()) {
      this.log.debug("disengaged already — firing at once");
      callback();
      return () => {};
    }

    let fired = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const clearGrace = (): void => {
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    };

    // Strip every listener and the timer. Run on fire AND on cancel, so arming leaves nothing behind.
    const disarm = (): void => {
      clearGrace();
      window.off("blur", onLeave);
      window.off("hide", onLeave);
      window.off("minimize", onLeave);
      window.off("focus", onEngage);
      window.off("show", onEngage);
      window.off("restore", onEngage);
    };

    // One-shot: disarm before handing over, so we can never re-enter or leak.
    const fire = (): void => {
      if (fired) return;
      fired = true;
      disarm();
      this.log.debug("disengaged — firing");
      callback();
    };

    const onEngage = (): void => clearGrace(); // focus / show / restore: the user is back — reset
    // blur / hide / minimize: a leaving transition. (Re)start the grace rather than fire — macOS
    // emits `hide` on a plain Cmd+Tab for this dock-hidden app, so none of these means "done".
    const onLeave = (): void => {
      clearGrace();
      graceTimer = setTimeout(fire, DISENGAGE_GRACE_MS);
    };

    window.on("blur", onLeave);
    window.on("hide", onLeave);
    window.on("minimize", onLeave);
    window.on("focus", onEngage);
    window.on("show", onEngage);
    window.on("restore", onEngage);

    // Cancel: tear down the arming without firing. Idempotent, and inert once fired (`fired` blocks
    // a re-fire and `disarm` already ran).
    return (): void => {
      if (fired) return;
      this.log.debug("disengage watch cancelled");
      disarm();
    };
  }

  pushState(state: DesktopState): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("app:state", state satisfies StatePush);
    }
  }

  nudgeSetupCode(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("app:setup-code-arrived");
    }
  }

  notifyFailure(message: string): void {
    const supported = Notification.isSupported();
    // Whether the OS actually showed it matters: "the user was never told" reads as our bug
    // but is usually a system that suppresses notifications.
    this.log.info("notifying failure", { supported, message });
    if (supported) {
      // No product name in the title: the OS already puts it above every notification it shows.
      this.show(new Notification({ title: "Sync failed", body: message }), "failure");
    }
  }

  notifyVaultReady(label: string, message: string): void {
    const supported = Notification.isSupported();
    this.log.info("notifying vault ready", { supported, label });
    if (!supported) return;
    const notification = new Notification({ title: `${label} is ready`, body: message });
    // A notification with nowhere to go is a dead end: the point of this one is the offer on the
    // card, so clicking it puts the window in front of the user rather than merely dismissing.
    // Held until clicked or closed: nothing else references it once this returns, and a collected
    // Notification takes its click handler with it — the banner stays up and the click goes nowhere.
    // ponytail: one per Vault ever, so a `close` the OS never sends leaks a handful at most.
    this.readyNotifications.add(notification);
    const release = (): void => void this.readyNotifications.delete(notification);
    notification.on("close", release);
    notification.on("click", () => {
      release();
      this.showWindow();
    });
    this.show(notification, `vault ready: ${label}`);
  }

  /**
   * Show a notification and say so when the OS refuses it.
   *
   * `isSupported()` answers "does this platform have notifications", not "may we post one", so a
   * rejected notification used to leave a log claiming we had notified and a user who saw
   * nothing — an hour of looking in the wrong place. The commonest cause is not a bug at all: a
   * run-from-source build posts as the ad-hoc-signed `com.github.Electron`, which macOS never
   * registers, and every attempt comes back `UNErrorDomain error 1` (not allowed). A signed
   * Release posting as `space.moat8.desktop` is a different app to the OS and is allowed.
   */
  private show(notification: Notification, what: string): void {
    notification.on("failed", (_event, error) => {
      this.log.warn("the OS refused a notification", { what, error: String(error) });
    });
    notification.show();
  }

  openPath(target: string): void {
    this.log.debug("opening path", { path: target });
    void shell.openPath(target);
  }

  openExternal(url: string): void {
    this.log.debug("opening external url", { url });
    void shell.openExternal(url);
  }

  copyText(text: string): void {
    this.log.debug("copying to clipboard", { length: text.length });
    clipboard.writeText(text);
  }

  async chooseFolder(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      title: "Choose a folder for this Vault",
      buttonLabel: "Use this folder",
      properties: ["openDirectory", "createDirectory"],
    });
    const chosen = result.canceled ? null : (result.filePaths[0] ?? null);
    this.log.debug("folder dialog closed", { canceled: result.canceled, chosen });
    return chosen;
  }

  /**
   * One switch for the whole app: `themeSource` decides what `prefers-color-scheme` reports to
   * the renderer, so the stylesheet needs no theme class of its own — and `system` really is
   * the OS, tracked live.
   */
  applyTheme(theme: ThemeChoice): void {
    this.log.debug("applying theme", { theme, dark: nativeTheme.shouldUseDarkColors });
    nativeTheme.themeSource = theme;
    this.paintWindowBackground();
  }

  setLoginItem(enabled: boolean): void {
    try {
      app.setLoginItemSettings(loginItemSettings(enabled, process.platform, process.execPath, app.getName()));
      this.log.info("login item set", { enabled });
    } catch (error) {
      // unsupported platform — the preference is still remembered by the store
      this.log.warn("could not set the login item", {
        enabled,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  prepareForQuit(): void {
    // Native quitAndInstall closes windows before `before-quit` sets this, so set it now — else
    // the window's close handler hides instead of closing and the quit never completes.
    this.quitting = true;
  }

  cancelQuit(): void { this.quitting = false; }

  quit(): void { app.quit(); }

  updateTray(state: DesktopState): void {
    if (!this.tray) return;
    this.tray.setToolTip(summaryTitle(state));
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: summaryTitle(state), enabled: false },
        // A ready update is easy to miss in a hidden window, so surface it in the tray too. One
        // click drains Sync and relaunches into the new version — same as the banner.
        ...(state.update.phase === "ready"
          ? [{ label: `Restart to Update to v${state.update.version}`, click: () => this.actions.installUpdate() }]
          : []),
        { type: "separator" },
        { label: `Open ${displayName()}…`, click: () => void this.reveal() },
        {
          label: "Sync now",
          enabled: state.vaults.length > 0,
          click: () => this.actions.syncNow(),
        },
        { label: "Check for Updates…", click: () => this.actions.checkForUpdates() },
        {
          label: "Open folder",
          enabled: state.vaults.length > 0,
          submenu: state.vaults.map((vault) => ({
            label: vault.label,
            click: () => this.openPath(vault.path),
          })),
        },
        { type: "separator" },
        {
          label: `Quit ${displayName()}`,
          click: () => this.actions.quit(),
        },
      ]),
    );
  }

  // ----- private window lifecycle -----

  private async reveal(): Promise<void> {
    await this.ensureWindow();
    if (process.platform === "win32" && this.mainWindow?.isMinimized()) this.mainWindow.restore();
    this.mainWindow?.show();
    this.mainWindow?.focus();
  }

  private async ensureWindow(): Promise<void> {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) return;

    const window = new BrowserWindow({
      width: 920,
      height: 680,
      minWidth: 680,
      minHeight: 520,
      title: displayName(),
      ...(process.platform === "win32"
        ? { icon: path.join(__dirname, "../assets/app.png"), autoHideMenuBar: true }
        : {}),
      show: false,
      // Native window controls sit inside the renderer's drag bar on macOS and Windows.
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : process.platform === "win32" ? "hidden" : "default",
      ...(process.platform === "win32"
        ? {
            titleBarOverlay: {
              color: nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light,
              symbolColor: nativeTheme.shouldUseDarkColors ? "#f3efe8" : "#1b1a18",
            },
          }
        : {}),
      backgroundColor: nativeTheme.shouldUseDarkColors
        ? WINDOW_BACKGROUND.dark
        : WINDOW_BACKGROUND.light,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        ...(process.platform === "win32" ? { devTools: false } : {}),
      },
    });
    this.mainWindow = window;

    if (process.platform === "win32") {
      // Hide is not enough: Alt can reveal Electron's default View menu and its shortcuts.
      // Only remove the window menu; the app's separate tray menu remains available.
      window.setMenu(null);
      window.webContents.setZoomFactor(1);
      window.webContents.on("before-input-event", (event, input) => {
        const control = input.control && !input.alt && !input.meta;
        const zoom = control && (
          ["+", "=", "-", "_", "0"].includes(input.key) ||
          ["Equal", "Minus", "Digit0", "NumpadAdd", "NumpadSubtract", "Numpad0"].includes(input.code)
        );
        const devTools = input.key === "F12" || input.code === "F12" || (
          control && input.shift && ["KeyI", "KeyJ", "KeyC"].includes(input.code)
        );
        if (zoom || devTools) event.preventDefault();
      });
      window.webContents.on("before-mouse-event", (event, input) => {
        if (input.type === "mouseWheel" && input.modifiers?.includes("control")) event.preventDefault();
      });
      window.webContents.on("zoom-changed", () => window.webContents.setZoomFactor(1));
    }

    window.on("close", (event) => {
      // Closing the window must not stop the pulse loops — that is the whole point of a tray
      // app. Quitting is an explicit choice from the tray menu.
      if (this.quitting || this.smokeTest) return;
      this.log.debug("window closed — hiding, loops keep running");
      event.preventDefault();
      window.hide();
    });
    window.on("closed", () => {
      this.mainWindow = null;
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
      const external = /^https?:\/\//i.test(url);
      this.log.debug("window open request denied", { url, openedExternally: external });
      if (external) void shell.openExternal(url);
      return { action: "deny" };
    });

    /**
     * Forward the renderer's console into the same file as everything else. The window is a
     * separate process whose DevTools nobody has open in a packaged Release, so a React warning
     * or a failed `fetch` would otherwise be invisible — and those are exactly the breadcrumbs
     * that explain a UI that "just stopped updating".
     */
    window.webContents.on("console-message", (details) => {
      const fields = { source: details.sourceId, line: details.lineNumber };
      if (details.level === "error") this.log.error(`console: ${details.message}`, fields);
      else if (details.level === "warning") this.log.warn(`console: ${details.message}`, fields);
      else this.log.debug(`console: ${details.message}`, fields);
    });
    window.webContents.on("did-fail-load", (_event, code, description, url) => {
      this.log.error("the window failed to load", { code, description, url });
    });
    window.webContents.on("unresponsive", () => this.log.warn("the window is unresponsive"));
    window.webContents.on("responsive", () => this.log.info("the window is responsive again"));

    this.log.info("creating the window");
    await window.loadFile(path.join(__dirname, "../renderer/index.html"));
    if (process.platform === "win32") await window.webContents.setVisualZoomLevelLimits(1, 1);
    this.log.info("the window loaded");
  }

  private paintWindowBackground(): void {
    this.mainWindow?.setBackgroundColor(
      nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light,
    );
    if (process.platform === "win32") {
      this.mainWindow?.setTitleBarOverlay({
        color: nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light,
        symbolColor: nativeTheme.shouldUseDarkColors ? "#f3efe8" : "#1b1a18",
      });
    }
  }
}

function summaryTitle(state: DesktopState): string {
  // The decision is not made here any more: it comes from the shared verdict so the tray and
  // the window can never disagree. Note the behaviour change candidate 2 brought — the tray now
  // treats a Vault as a problem by its durable `lastError` (via `fleetStatus`), not by the
  // transient `activity === "error"`, so an in-flight retry no longer downgrades a real failure
  // to "syncing". Only the tray's own terse words stay local.
  const name = displayName();
  switch (fleetStatus(state.vaults, { running: state.running })) {
    case "empty":
      return `${name} — no Vaults connected`;
    case "attention":
      return `${name} — sync problem`;
    case "syncing":
      return `${name} — syncing`;
    case "waiting-contents":
      return `${name} — waiting for contents`;
    case "synced":
      return `${name} — keeping up to date`;
    case "idle":
      return `${name} — idle`;
  }
}

function displayName(): string {
  return `${FLAVOR.displayName}${app.isPackaged ? "" : " Source"}`;
}

function trayImage(): Electron.NativeImage {
  // PNG, not SVG: `nativeImage` has no SVG decoder and silently returns an empty image,
  // which reads as "the tray icon is missing" rather than as an error. `scripts/make-icons`
  // generates these, and `createFromPath` picks up `tray@2x.png` beside it for Retina.
  // Which of the two a build wears, and whether macOS may tint it, is `trayAsset`'s table:
  // only the installed prod Flavor gets the template glyph; an installed dev Flavor and any
  // source build wear the colour mark so they are not mistaken for the Release next to them.
  const asset = trayAsset(FLAVOR.id, app.isPackaged, process.platform);
  const image = nativeImage.createFromPath(path.join(__dirname, `../assets/${asset.file}`));
  if (process.platform === "darwin" && asset.template) image.setTemplateImage(true);
  return image;
}
