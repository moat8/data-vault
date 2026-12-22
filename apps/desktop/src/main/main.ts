import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, ipcMain } from "electron";
import type { CoreEvent } from "@moat8/client-core";
import { DesktopStore, configPath, devKeyPath, electronSettingsIo, settingsPath } from "./store.js";
import { FLAVOR, SERVER_CONFIG, policyUrl, sourceName, sourceVaultRootDirName } from "./flavor.js";
import { keyFileCrypto, safeStorageCrypto } from "./secret-crypto.js";
import { VaultService } from "./vault-service.js";
import { ElectronShell } from "./electron-shell.js";
import { DesktopApp } from "./desktop-app.js";
import { ElectronUpdater } from "./electron-updater-adapter.js";
import { electronNetwork } from "./network.js";
import { fetchUpdatePolicy } from "./update-policy.js";
import { openLogFile } from "./log-file.js";
import { createLogger, describeError } from "./logger.js";
import type { Logger } from "./logger.js";
import type { Ipc } from "../shared/ipc.js";
import { installDesktopLinks } from "./desktop-links.js";

/**
 * The composition root.
 *
 * This file only wires: it opens the log file, loads the settings store, builds the Electron
 * `Shell`, hands them to `DesktopApp` (all the orchestration lives there, Electron-free), and
 * points `ipcMain` at the app's methods through the typed `handle` helper. The main process runs
 * the pulse loops in-process — the same `client-core` the CLI runs — so nothing here is a sync
 * daemon.
 */

const SMOKE_TEST = process.argv.includes("--smoke-test");

/**
 * The app runs under its Flavor's name, and a run-from-source build under that name plus
 * ` Source`: its own `userData` and `logs`, rather than writing into the installed app's
 * `config.json`, `settings.json` and log file. Set here for every build, not only the source one, so
 * the running name is the Flavor table's and not whatever the packaged `package.json` happens to say.
 *
 * This has to happen at module scope, above the first `app.getPath` below: every per-app
 * directory is derived from the name at the moment it is asked for, so renaming inside
 * `whenReady` is far too late — the log directory has already been resolved against the wrong
 * name, and the change does nothing at all. It claims nothing about the keychain, which is a
 * separate name a source build never opens anyway.
 */
app.setName(app.isPackaged ? FLAVOR.name : sourceName(FLAVOR));
if (process.platform === "win32") {
  app.setAppUserModelId(app.isPackaged ? FLAVOR.appId : `${FLAVOR.appId}.source`);
}

// Buffer cold-start links before configuration is opened. Windows hands a protocol URL in argv,
// then routes subsequent launches through second-instance; macOS uses open-url instead.
let linkTarget: DesktopApp | undefined;
let activateTarget: (() => void) | undefined;
let activationRequested = false;
const earlyLinks: Array<{ url: string; arrivedAt: number }> = [];
const primary = installDesktopLinks({
  app,
  platform: process.platform,
  argv: process.argv,
  scheme: FLAVOR.urlScheme,
  receive: (url, arrivedAt) => {
    if (linkTarget) void linkTarget.receiveEnrollLink(url, arrivedAt);
    else earlyLinks.push({ url, arrivedAt });
  },
  activate: () => {
    if (activateTarget) activateTarget();
    else activationRequested = true;
  },
});
if (!primary) app.exit(0);

/**
 * The log is opened before anything else, at module scope rather than inside `whenReady`, so a
 * crash during startup — the one class of failure a user can never screenshot — still lands in
 * the file. `app.getPath("logs")` is `~/Library/Logs/<app name>` on macOS — the Flavor's
 * name for an installed app, `… Source` for a source build — and needs no ready event.
 */
const logFile = openLogFile({ directory: app.getPath("logs") });
const logger = createLogger({ sink: logFile, directory: app.getPath("logs") });

/**
 * Register one channel against the contract, and log the call.
 *
 * The request and response types are pinned to `Ipc[K]`, so a handler can neither read an
 * argument the renderer doesn't send nor return a shape the preload bridge doesn't expect.
 * `ipcMain.handle` itself is untyped, so this is the seam where the channel map earns its keep —
 * and, because EVERY user action reaches the main process through exactly one of these, it is
 * also the one place that has to log for "what did the user do?" to be answerable. Arguments go
 * through the logger's redaction, so a Setup code is recorded as `[redacted]`, never as itself.
 */
function handle<K extends keyof Ipc>(
  channel: K,
  fn: (req: Ipc[K]["req"]) => Promise<Ipc[K]["res"]>,
): void {
  const log = logger.scoped("ipc");
  ipcMain.handle(channel, async (_event, req: Ipc[K]["req"]) => {
    const started = Date.now();
    log.debug(`${channel} →`, req === undefined ? undefined : { req });
    try {
      const res = await fn(req);
      log.info(`${channel} ✓`, { ms: Date.now() - started, ...outcome(res) });
      return res;
    } catch (error) {
      // A handler that throws crosses the bridge as a rejected invoke and is otherwise silent
      // on this side — this is the only record that the main process was the one that failed.
      log.error(`${channel} ✗ ${describeError(error)}`, { ms: Date.now() - started });
      throw error;
    }
  });
}

/**
 * What is worth keeping from a response. `Result`-shaped replies carry the verdict that matters
 * (`ok`, and why not); everything else is either void or the whole `DesktopState`, which is far
 * too big to repeat on every call and is already visible through the events that changed it.
 */
function outcome(res: unknown): Record<string, unknown> {
  if (typeof res !== "object" || res === null || !("ok" in res)) return {};
  const result = res as { ok: unknown; message?: unknown };
  return result.ok === true ? { ok: true } : { ok: false, message: result.message ?? null };
}

/**
 * Catch what would otherwise leave no trace at all.
 *
 * The app deliberately stays alive after an uncaught exception: it is a tray app whose job is to
 * keep syncing, and a background process that vanishes silently is strictly worse for the user
 * than one that logged the fault and kept its other Vaults warm. That is the same call the rest
 * of the codebase makes (a Vault whose token went missing is skipped, not fatal) — and it is only
 * defensible *because* the fault is now written down.
 */
function installCrashHandlers(log: Logger): void {
  process.on("uncaughtException", (error) => {
    log.error(`uncaught exception: ${describeError(error)}`, { stack: error.stack ?? null });
  });
  process.on("unhandledRejection", (reason) => {
    log.error(`unhandled rejection: ${describeError(reason)}`);
  });
  app.on("render-process-gone", (_event, _contents, details) => {
    log.error("the window's renderer died", { reason: details.reason, exitCode: details.exitCode });
  });
  app.on("child-process-gone", (_event, details) => {
    log.error("a child process died", {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });
}

installCrashHandlers(logger);

app.whenReady().then(async () => {
  // The name, not the product name: the boot line has to say which of the two profiles this log
  // belongs to, since they sit next door to each other.
  logger.info(`${app.getName()} ${app.getVersion()} starting`, {
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    node: process.versions.node,
    packaged: app.isPackaged,
    flavor: FLAVOR.id,
    userData: app.getPath("userData"),
    log: logFile.path,
  });

  // Only a Release opens the keychain. A source build is stock `Electron.app`, which macOS cannot
  // recognize as the app that created the item, so it encrypts under a key file in its own
  // `userData` instead. It still encrypts, so the store takes the very same branch.
  // No `settings.json` yet means this install has never run — asked before the load, which
  // creates nothing.
  const firstRun = !fs.existsSync(settingsPath());
  const store = await DesktopStore.load(
    electronSettingsIo(),
    app.isPackaged ? safeStorageCrypto() : keyFileCrypto(devKeyPath(), { onWarn: logger.warn }),
  );
  const shell = new ElectronShell({ smokeTest: SMOKE_TEST, logger });
  shell.applyTheme(store.prefs().theme);

  // The core-event closures reach `app` the moment the service exists; core events only fire
  // once the loops start, well after this block has run.
  let bootstrapping: DesktopApp | undefined;
  const service = await VaultService.create({
    configFile: configPath(),
    secrets: store.secrets,
    appVersion: app.getVersion(),
    defaultBaseUrl: SERVER_CONFIG.defaultBaseUrl,
    // The Vault folders have to be apart too, and for a harder reason than tidiness:
    // `claimLocalVault` takes ownership of a folder, so two profiles defaulting to the same
    // `<root>/<name>` would fight over it the moment both enroll a Vault under the same name
    //. Four roots, none shared: one per Flavor, and `-source` beside each for a source
    // build. Passed for every build, because `VaultService`'s own fallback is the prod literal. The
    // default is a *suggestion* — a folder the user picks by hand is untouched either way.
    vaultRoot: path.join(os.homedir(), app.isPackaged ? FLAVOR.vaultRootDirName : sourceVaultRootDirName(FLAVOR)),
    onEvent: (label: string, event: CoreEvent) => {
      // The engine narrates itself as structured events; writing that stream down IS the
      // engine's log, which is why `client-core` needs no logger of its own.
      bootstrapping?.logCoreEvent(label, event);
      bootstrapping?.handleCoreEvent(label, event);
    },
    onChanged: () => bootstrapping?.handleChanged(),
  });
  const updater = new ElectronUpdater({ logger, enabled: Boolean(FLAVOR.releasesRepo) });
  const network = electronNetwork();
  const desktop = new DesktopApp({
    service,
    store,
    shell,
    updater,
    network,
    serverConfigurable: SERVER_CONFIG.serverConfigurable,
    logger,
    fetchPolicy: () =>
      FLAVOR.releasesRepo ? fetchUpdatePolicy(policyUrl(FLAVOR)) : Promise.resolve(null),
    urlScheme: FLAVOR.urlScheme,
  });
  bootstrapping = desktop;
  // Launch at login is on by default: Vaults stay fresh only while the app runs. Turned on once,
  // on the first run, so a later "off" — here or in the OS's Login Items — sticks. Only a Release:
  // a source build is stock `Electron.app`, which has no business opening at login.
  if (firstRun && app.isPackaged && !SMOKE_TEST) await desktop.setLaunchAtLogin(true);

  handle("app:state", () => desktop.state());
  handle("app:choose-folder", () => desktop.chooseFolder());
  handle("app:check-folder", (folder) => desktop.checkFolder(folder));
  handle("app:enroll", (input) => desktop.connect(input));
  handle("app:sync-now", (label) => desktop.syncNow(label));
  handle("app:remove", (input) => desktop.disconnect(input));
  handle("app:open-folder", (label) => desktop.openFolder(label));
  handle("app:open-logs", () => desktop.openLogs());
  handle("app:copy-agent-prompt", (label) => desktop.copyAgentPrompt(label));
  handle("app:open-account-settings", () => desktop.openAccountSettings());
  handle("app:open-source-catalog", () => desktop.openSourceCatalog());
  handle("app:open-setup-code-page", () => desktop.openSetupCodePage());
  handle("app:take-setup-code", async () => desktop.takeSetupCode());
  handle("app:set-base-url", (url) => desktop.setBaseUrl(url));
  handle("app:set-theme", (theme) => desktop.setTheme(theme));
  handle("app:set-launch-at-login", (enabled) => desktop.setLaunchAtLogin(enabled));
  handle("app:install-update", () => desktop.installUpdate());
  handle("app:check-update", async () => {
    desktop.checkForUpdates();
  });
  handle("app:set-update-mode", async (mode) => desktop.setUpdateMode(mode));
  handle("app:download-update", async () => {
    desktop.startDownload();
  });

  // Registered straight on `ipcMain`, deliberately outside `handle`: this channel's whole job is
  // to write a line, so routing it through the wrapper would log every renderer error twice.
  ipcMain.handle("app:ui-log", (_event, req: Ipc["app:ui-log"]["req"]) => {
    desktop.logFromUi(req);
  });

  app.on("activate", () => {
    logger.debug("activate — reopening the window");
    if (!desktop.isShuttingDown) shell.showWindow();
  });
  app.on("before-quit", () => logger.info("quitting"));

  if (shell.setActions({
    syncNow: () => void desktop.syncNow(),
    checkForUpdates: () => desktop.checkForUpdates(),
    installUpdate: () => void desktop.installUpdate(),
    quit: () => void desktop.quit(),
  })) {
    await desktop.quit();
    if (desktop.isShuttingDown) return;
  }

  await service.start();
  if (desktop.isShuttingDown) return;
  logger.info("pulse loops started", { vaults: (await desktop.state()).vaults.length });
  if (desktop.isShuttingDown) return;

  // Subscribe to update-status transitions and kick off the first check on the boot pulse.
  if (!SMOKE_TEST) updater.start({
    onStatus: (s) => {
      // Every transition, not just the two `DesktopApp` reasons about: "checked, found nothing"
      // is the answer to "why did it never offer me the update?".
      logger.scoped("update").debug(`status: ${s.phase}`, { ...s });
      desktop.handleUpdateStatus(s);
    },
  });
  // Re-poll the Feed on a slow cadence so a long-lived tray app still notices Releases.
  if (!SMOKE_TEST) setInterval(() => desktop.checkForUpdates(), 1 * 60 * 60 * 1000);

  const openedAtLogin =
    (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin) || process.argv.includes("--hidden");
  logger.info(openedAtLogin ? "started hidden at login" : "started with a window", { openedAtLogin });
  if (!openedAtLogin || SMOKE_TEST) {
    await shell.createWindow();
    if (desktop.isShuttingDown) return;
    if (!SMOKE_TEST) shell.showWindow();
  } else {
    shell.hideDock();
  }

  await desktop.refresh();
  if (desktop.isShuttingDown) return;

  for (const { url, arrivedAt } of earlyLinks) void desktop.receiveEnrollLink(url, arrivedAt);
  earlyLinks.length = 0;
  linkTarget = desktop;
  activateTarget = () => { if (!desktop.isShuttingDown) shell.showWindow(); };
  if (activationRequested) activateTarget();

  if (SMOKE_TEST) {
    // A headless boot proves the shell, the core and the IPC surface all load together.
    process.stdout.write(`desktop smoke ok — ${(await desktop.state()).vaults.length} vault(s)\n`);
    await desktop.quit();
  }
});

app.on("window-all-closed", () => {
  // Deliberately does nothing: closing the last window leaves the app running in the tray
  // so its Vaults stay warm.
});
