import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeBackend, createFakeBackendFactory } from "@moat8/client-core";
import { DesktopApp } from "../src/main/desktop-app.js";
import { DesktopStore } from "../src/main/store.js";
import { VaultService, type VaultSummary } from "../src/main/vault-service.js";
import type { DesktopSettings, SettingsIo, ThemeChoice } from "../src/main/store.js";
import type { SecretCrypto } from "../src/main/secret-crypto.js";
import { createLogger } from "../src/main/logger.js";
import type { LogSink } from "../src/main/logger.js";
import type { Shell } from "../src/main/shell.js";
import type { Updater, UpdateStatus, UpdaterEvents } from "../src/main/updater.js";
import type { Network } from "../src/main/network.js";
import type { UpdatePolicy } from "../src/main/update-policy.js";
import type { DesktopState, UpdateMode } from "../src/shared/ipc.js";

/**
 * The orchestration, proved testable — the whole point of the ports & adapters refactor.
 *
 * `DesktopApp` names no Electron type, so this runs in Node against a recording `FakeShell`,
 * an in-memory `DesktopStore`, and the same fake `VaultService` the engine's own tests use
 * (`createFactory` + `FakeBackend` + injected secrets). The load-bearing behaviour it guards is
 * "notify the user out-of-band only while the window is hidden".
 */

/** A `Shell` that records every call, so an assertion can read back what the app asked the OS to do. */
class FakeShell implements Shell {
  windowVisible = false;
  folderChoice: string | null = null;

  readonly pushed: DesktopState[] = [];
  readonly trayed: DesktopState[] = [];
  readonly notifications: string[] = [];
  readonly readyNotifications: Array<{ label: string; message: string }> = [];
  readonly appliedThemes: ThemeChoice[] = [];
  readonly loginItems: boolean[] = [];
  readonly openedPaths: string[] = [];
  readonly openedUrls: string[] = [];
  readonly copiedTexts: string[] = [];
  shownWindow = 0;
  nudges = 0;

  /** A shared call log lets a test assert quit ordering against service.stop / quitAndInstall. */
  constructor(private readonly log: string[] = []) {}

  /** Callbacks armed via `whenDisengaged`, so a test can prove the app armed one and fire it. */
  readonly disengageCallbacks: Array<() => void> = [];
  /** How many armed one-shots were cancelled without firing (re-arm / supersede). */
  disengageCancels = 0;

  showWindow(): void {
    this.shownWindow += 1;
  }
  isWindowVisible(): boolean {
    return this.windowVisible;
  }
  whenDisengaged(callback: () => void): () => void {
    this.disengageCallbacks.push(callback);
    return () => {
      this.disengageCancels += 1;
    };
  }
  /** Simulate the user disengaging: fire the most recently armed one-shot. */
  fireDisengage(): void {
    const callback = this.disengageCallbacks.at(-1);
    if (!callback) throw new Error("nothing was armed to fire on disengage");
    callback();
  }
  pushState(state: DesktopState): void {
    this.pushed.push(state);
  }
  nudgeSetupCode(): void {
    this.nudges += 1;
  }
  notifyFailure(message: string): void {
    this.notifications.push(message);
  }
  notifyVaultReady(label: string, message: string): void {
    this.readyNotifications.push({ label, message });
  }
  openPath(target: string): void {
    this.openedPaths.push(target);
  }
  openExternal(url: string): void {
    this.openedUrls.push(url);
  }
  copyText(text: string): void {
    this.copiedTexts.push(text);
  }
  async chooseFolder(): Promise<string | null> {
    return this.folderChoice;
  }
  applyTheme(theme: ThemeChoice): void {
    this.appliedThemes.push(theme);
  }
  setLoginItem(enabled: boolean): void {
    this.loginItems.push(enabled);
  }
  updateTray(state: DesktopState): void {
    this.trayed.push(state);
  }
  quit(): void { this.log.push("quit"); }
  cancelQuit(): void { this.log.push("cancelQuit"); }
  prepareForQuit(): void {
    this.log.push("prepareForQuit");
  }

  /** The most recent projection pushed to the renderer. */
  lastState(): DesktopState {
    const state = this.pushed.at(-1);
    if (!state) throw new Error("nothing was ever pushed");
    return state;
  }
}

/**
 * A recording `Updater` fake: it stores the `UpdaterEvents` handed to `start`, replays a status
 * through them on `emit`, and records `quitAndInstall`/`checkNow` calls — so a test can prove the
 * orchestration folds a status and drains before relaunching, without loading electron-updater.
 */
class FakeUpdater implements Updater {
  private events: UpdaterEvents | null = null;
  checks = 0;
  downloads = 0;
  /** Every value passed to `setInstallOnQuit`, so a test can read the last one and the sequence. */
  readonly installOnQuit: boolean[] = [];
  /** A shared call log lets a test assert ordering against other spies (e.g. service.stop). */
  constructor(private readonly log: string[] = []) {}

  start(events: UpdaterEvents): void {
    this.events = events;
  }
  checkNow(): void {
    this.checks += 1;
  }
  startDownload(): void {
    this.downloads += 1;
    this.log.push("startDownload");
  }
  setInstallOnQuit(enabled: boolean): void {
    this.installOnQuit.push(enabled);
  }
  quitAndInstall(): void {
    this.log.push("quitAndInstall");
  }
  emit(status: UpdateStatus): void {
    this.events?.onStatus(status);
  }
}

/** A `Network` fake whose metered answer a test flips to drive the effective-Mode clamp. */
class FakeNetwork implements Network {
  constructor(public metered = false) {}
  isMetered(): boolean {
    return this.metered;
  }
}

/**
 * An in-memory `DesktopStore`: settings live in a variable, secrets are stored with an identity
 * "crypto" (so `secretsUnprotected` stays false, like a real keychain). `saves` records each
 * document actually written, so a test can prove a preference was *persisted*, not just held.
 */
function memoryStore(seed: Partial<DesktopSettings> = {}): {
  io: SettingsIo;
  crypto: SecretCrypto;
  saves: DesktopSettings[];
} {
  const document: DesktopSettings = {
    launchAtLogin: false,
    theme: "system",
    updateMode: "install",
    lastUpdateCheckAt: null,
    agentPromptCopied: [],
    vaultReadyAnnounced: [],
    secrets: {},
    secretsUnprotected: false,
    ...seed,
  };
  const saves: DesktopSettings[] = [];
  const io: SettingsIo = {
    async load() {
      return document;
    },
    async save(settings) {
      saves.push({ ...settings, secrets: { ...settings.secrets } });
    },
  };
  const crypto: SecretCrypto = {
    available: () => true,
    encrypt: (plain) => plain,
    decrypt: (stored) => stored,
  };
  return { io, crypto, saves };
}

let home: string;
let backend: FakeBackend;
/**
 * Every service a test built, so cleanup can stop its pulse loops.
 *
 * `connect` calls `service.start()`, and a started supervisor keeps writing `state.json` into the
 * Vault's `.moat8` for as long as it lives. Removing the temp directory out from under a live
 * loop is a race the loop sometimes wins — an intermittent `ENOTEMPTY` with nothing to do with
 * the assertion that "failed". Draining first is what makes this file deterministic.
 */
let services: VaultService[] = [];

beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-desktop-app-test-"));
  backend = new FakeBackend({ "a.md": "alpha", "notes/b.md": "beta" });
  services = [];
});

afterEach(async () => {
  for (const service of services) await service.stop();
  await fsp.rm(home, { recursive: true, force: true });
});

/** Where the fake logger claims its files live, so `openLogs` has something to assert against. */
const LOGS_DIR = "/tmp/moat8-test-logs";

/**
 * A Setup code in the shape the dashboard hands out — `M8-XXXX-XXXX-XXXX`, the display form of the
 * twelve canonical characters. It arrives at `app.connect` exactly as it was pasted into the
 * Connect dialog: nothing on this side of the wire parses it.
 */
const SETUP_CODE = "M8-4F2K-9QX7-K4TP";
/** Well formed, and simply not a code this server knows — a mistyped paste. */
const UNKNOWN_SETUP_CODE = "M8-ZZZZ-ZZZZ-ZZZZ";

/** A fixed clock, so every `lastUpdateCheckAt` a test stamps is this exact ISO instant. */
const FIXED_NOW = Date.parse("2026-07-27T12:00:00.000Z");
const FIXED_NOW_ISO = new Date(FIXED_NOW).toISOString();

async function makeApp(
  options: {
    fetchPolicy?: () => Promise<UpdatePolicy | null>;
    serverConfigurable?: boolean;
    /** Seed the persisted Update Mode (default `install`, the prod default). */
    updateMode?: UpdateMode;
    /** Whether the fake `Network` reports metered — clamps the effective Mode to `notify`. */
    metered?: boolean;
    /** Where unfoldered Vaults land; a source build points this elsewhere. */
    vaultRoot?: string;
    /** A clock a test can move; defaults to the fixed instant. */
    now?: () => number;
  } = {},
): Promise<{
  app: DesktopApp;
  service: VaultService;
  shell: FakeShell;
  store: DesktopStore;
  saves: DesktopSettings[];
  updater: FakeUpdater;
  network: FakeNetwork;
  log: string[];
  /** Every line the app wrote, so a test can prove a decision was recorded, not just taken. */
  lines: string[];
}> {
  // A shared call log the shell, the service.stop spy and the updater all push to, so a test can
  // assert the drain → arm-quit → relaunch ordering.
  const log: string[] = [];
  const shell = new FakeShell(log);
  const memory = memoryStore(options.updateMode ? { updateMode: options.updateMode } : {});
  const store = await DesktopStore.load(memory.io, memory.crypto);
  const service = await VaultService.create({
    configFile: path.join(home, "config.json"),
    secrets: store.secrets,
    appVersion: "0.0.0-test",
    // Never the real `~/Moat8Vault`: a Vault connected with no folder lands under this root.
    vaultRoot: options.vaultRoot ?? path.join(home, "vaults"),
    createFactory: () =>
      createFakeBackendFactory({
        backends: { vault_1: backend },
        setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", deviceToken: "moat8_device_secret" } },
      }),
  });
  services.push(service);
  const originalStop = service.stop.bind(service);
  service.stop = async () => {
    log.push("service.stop");
    await originalStop();
  };
  const updater = new FakeUpdater(log);
  const network = new FakeNetwork(options.metered ?? false);
  const fetchPolicy = options.fetchPolicy ?? (async () => null);
  const lines: string[] = [];
  const sink: LogSink = { write: (line) => lines.push(line) };
  const app = new DesktopApp({
    service,
    store,
    shell,
    updater,
    network,
    fetchPolicy,
    serverConfigurable: options.serverConfigurable,
    urlScheme: "moat8vault-dev",
    logger: createLogger({ sink, directory: LOGS_DIR }),
    now: options.now ?? (() => FIXED_NOW),
  });
  updater.start({ onStatus: (s) => app.handleUpdateStatus(s) });
  return { app, service, shell, store, saves: memory.saves, updater, network, log, lines };
}

function summary(overrides: Partial<VaultSummary> = {}): VaultSummary {
  return {
    label: "personal", vaultId: "vault_1", path: path.join(home, "Vault"), localPath: path.join(home, "Vault"),
    activity: "idle", running: false, degraded: false, manifestVersion: "1",
    lastSyncAt: "2026-10-26T12:00:00.000Z", lastError: null, accessSuspension: null,
    lastResult: null, trackedFiles: 2, missingFiles: 0, ...overrides,
  };
}

describe("DesktopApp", () => {
  it("reuses a real Vault summary for progress without reading its state file", async () => {
    const { app, service, shell, updater } = await makeApp();
    await service.enroll({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
    await service.syncNow("personal");
    await app.refresh();
    const status = vi.spyOn(service, "status");
    const read = vi.spyOn(fsp, "readFile");
    try {
      for (let percent = 1; percent <= 100; percent += 1) {
        updater.emit({ phase: "downloading", version: "1.2.3", percent, transferredBytes: percent, totalBytes: 100 });
      }
      expect(status).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(shell.lastState()).toMatchObject({ vaults: [{ trackedFiles: 2 }], update: { percent: 100 } });
    } finally {
      read.mockRestore();
    }
  });

  it("coalesces real changes, discards replaced Vaults and paints with current settings and updates", async () => {
    const { app, service, shell, updater } = await makeApp();
    await service.enroll({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
    const first = Promise.withResolvers<VaultSummary[]>();
    const second = Promise.withResolvers<VaultSummary[]>();
    const started = Promise.withResolvers<void>();
    const status = vi.spyOn(service, "status").mockReturnValueOnce(first.promise).mockImplementationOnce(() => {
      started.resolve();
      return second.promise;
    });
    const initial = app.state();
    const anotherReader = app.state();
    for (let change = 0; change < 100; change += 1) app.handleChanged();
    expect(status).toHaveBeenCalledTimes(1);
    await app.setTheme("dark");
    updater.emit({ phase: "error", message: "download failed" });
    first.resolve([summary({ label: "disconnected" })]);
    await started.promise;
    expect(status).toHaveBeenCalledTimes(2);
    expect(shell.pushed.every((state) => state.vaults.length === 0)).toBe(true);
    second.resolve([summary({ trackedFiles: 7 })]);
    const state = await initial;
    await anotherReader;
    expect(state).toMatchObject({ theme: "dark", update: { phase: "error" }, vaults: [{ label: "personal", trackedFiles: 7 }] });
    expect(shell.lastState()).toEqual(state);
    expect(status).toHaveBeenCalledTimes(2);
    expect(state.vaults[0]).not.toHaveProperty("lastResult");
  });

  it("keeps the successful summary on read failure and retries on the next real change", async () => {
    const { app, service, updater, shell, lines } = await makeApp();
    await service.enroll({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
    const status = vi.spyOn(service, "status").mockResolvedValueOnce([summary()]);
    await app.refresh();
    status.mockRejectedValueOnce(new Error("unreadable state"));
    await app.refresh();
    expect(shell.lastState().vaults[0]?.trackedFiles).toBe(2);
    expect(lines.some((line) => line.includes("unreadable state"))).toBe(true);
    updater.emit({ phase: "checking" });
    expect(status).toHaveBeenCalledTimes(2);
    status.mockResolvedValueOnce([summary({ trackedFiles: 8, activity: "syncing" })]);
    app.handleCoreEvent("personal", { type: "sync:start", listed: 8, toCheck: 8, unchanged: 0 });
    await app.state();
    expect(shell.lastState().vaults[0]).toMatchObject({ trackedFiles: 8, activity: "syncing" });
    expect(status).toHaveBeenCalledTimes(3);
  });

  it("does not preserve a disconnected card when the membership refresh fails", async () => {
    const { app, service, shell, updater } = await makeApp();
    await service.enroll({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
    await service.syncNow("personal");
    await app.refresh();
    vi.spyOn(service, "status").mockRejectedValue(new Error("unreadable state"));
    await app.disconnect({ label: "personal" });
    updater.emit({ phase: "checking" });
    expect(shell.lastState().vaults).toEqual([]);
    await service.enroll({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
    app.handleChanged();
    await app.state();
    expect(shell.lastState().vaults).toEqual([]);
  });

  it("a delayed policy fetch cannot replace a newer error or arm an obsolete install", async () => {
    const policy = Promise.withResolvers<UpdatePolicy | null>();
    const { app, updater, shell } = await makeApp({ fetchPolicy: () => policy.promise });
    updater.emit({ phase: "ready", version: "1.2.3" });
    updater.emit({ phase: "error", message: "newer update failed" });
    policy.resolve(null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(shell.lastState().update).toMatchObject({ phase: "error", message: "newer update failed" });
    expect(shell.disengageCallbacks).toHaveLength(0);
    expect((await app.state()).update.phase).toBe("error");
  });

  it("does not lose a change queued as a status read completes", async () => {
    const { app, service } = await makeApp();
    const pending = Promise.withResolvers<Awaited<ReturnType<VaultService["status"]>>>();
    const status = vi.spyOn(service, "status").mockReturnValueOnce(pending.promise).mockResolvedValue([]);
    const initial = app.state();
    pending.resolve([]);
    queueMicrotask(() => app.handleChanged());
    await initial;
    expect(status).toHaveBeenCalledTimes(2);
  });

  it("a delayed check stamp cannot replace newer progress or start a stale download", async () => {
    const { app, store, updater, shell } = await makeApp();
    const stamp = Promise.withResolvers<void>();
    vi.spyOn(store, "setLastUpdateCheckAt").mockReturnValue(stamp.promise);
    updater.emit({ phase: "available", version: "1.2.3", sizeBytes: 100 });
    updater.emit({ phase: "downloading", version: "1.2.3", percent: 90, transferredBytes: 90, totalBytes: 100 });
    stamp.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(shell.lastState().update).toMatchObject({ phase: "downloading", percent: 90 });
    expect(updater.downloads).toBe(0);
  });

  it("pushes progress bursts without reading Vault status, including during initial load", async () => {
    const { app, service, shell, updater } = await makeApp();
    const pending = Promise.withResolvers<Awaited<ReturnType<VaultService["status"]>>>();
    const status = vi.spyOn(service, "status").mockReturnValue(pending.promise);
    const initial = app.state();
    const burst = () => {
      for (let percent = 1; percent <= 100; percent += 1) {
        updater.emit({ phase: "downloading", version: "1.2.3", percent, transferredBytes: percent, totalBytes: 100 });
      }
    };
    burst();
    expect(status).toHaveBeenCalledTimes(1);
    expect(shell.lastState().update.percent).toBe(100);
    pending.resolve([]);
    await initial;
    burst();
    expect(status).toHaveBeenCalledTimes(1);
    expect(shell.lastState().update.percent).toBe(100);
    expect(shell.trayed.at(-1)?.update.percent).toBe(100);
  });

  it("connects a Vault: the result is the success shape and the pushed state carries it", async () => {
    const { app, shell } = await makeApp();

    const result = await app.connect({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });

    expect(result).toEqual({ ok: true, label: "personal" });
    const state = shell.lastState();
    expect(state.vaults.map((vault) => vault.label)).toEqual(["personal"]);
    expect(state.lastError).toBeNull();
  });

  it("connect with a bad Setup code returns the failure shape and never notifies while visible", async () => {
    const { app, shell } = await makeApp();
    shell.windowVisible = true;

    const result = await app.connect({ setupCode: UNKNOWN_SETUP_CODE, folder: path.join(home, "Vault") });

    expect(result).toMatchObject({ ok: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/not accepted/);
    // A rejected enrollment is reported through the return value, not an OS notification.
    expect(shell.notifications).toEqual([]);
  });

  it("a sync failure while the window is HIDDEN notifies the user and records lastError", async () => {
    const { app, shell } = await makeApp();
    shell.windowVisible = false;

    const result = await app.syncNow("ghost");

    expect(result.ok).toBe(false);
    // The failure reached the user out-of-band...
    expect(shell.notifications).toHaveLength(1);
    expect(shell.notifications[0]).toMatch(/ghost/);
    // ...and the same message is carried in the freshly pushed state.
    expect(shell.lastState().lastError).toBe(shell.notifications[0]);
  });

  it("a sync failure while the window is VISIBLE does NOT notify, but still records lastError", async () => {
    const { app, shell } = await makeApp();
    shell.windowVisible = true;

    const result = await app.syncNow("ghost");

    expect(result.ok).toBe(false);
    expect(shell.notifications).toEqual([]);
    expect(shell.lastState().lastError).toMatch(/ghost/);
  });

  it("setTheme persists the choice AND applies it to the shell, then repaints", async () => {
    const { app, shell, store, saves } = await makeApp();
    const pushesBefore = shell.pushed.length;

    const result = await app.setTheme("dark");

    expect(result).toEqual({ ok: true });
    expect(store.prefs().theme).toBe("dark");
    expect(saves.at(-1)?.theme).toBe("dark");
    expect(shell.appliedThemes).toContain("dark");
    expect(shell.pushed.length).toBe(pushesBefore + 1);
  });

  it("setLaunchAtLogin persists the flag AND sets the OS login item", async () => {
    const { app, shell, store, saves } = await makeApp();

    const result = await app.setLaunchAtLogin(true);

    expect(result).toEqual({ ok: true });
    expect(store.prefs().launchAtLogin).toBe(true);
    expect(saves.at(-1)?.launchAtLogin).toBe(true);
    expect(shell.loginItems).toEqual([true]);
  });

  it("every mutation pushes a fresh projection to both the renderer and the tray", async () => {
    const { app, shell } = await makeApp();

    await app.connect({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });
    await app.setTheme("light");
    await app.setLaunchAtLogin(true);

    // Each mutation pushed once, to the window and the tray alike.
    expect(shell.pushed.length).toBe(shell.trayed.length);
    expect(shell.pushed.length).toBeGreaterThanOrEqual(3);
    const latest = shell.lastState();
    expect(latest.theme).toBe("light");
    expect(latest.launchAtLogin).toBe(true);
    expect(latest.vaults).toHaveLength(1);
  });

  it("a ready update BELOW the policy floor is blocking; at or above it is not", async () => {
    const below = await makeApp({ fetchPolicy: async () => ({ minSupportedVersion: "9.9.9" }) });
    below.updater.emit({ phase: "ready", version: "9.9.9" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // service.version is "0.0.0-test", which is below the 9.9.9 floor.
    expect((await below.app.state()).update.blocking).toBe(true);

    const above = await makeApp({ fetchPolicy: async () => ({ minSupportedVersion: "0.0.0" }) });
    above.updater.emit({ phase: "ready", version: "9.9.9" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await above.app.state()).update.blocking).toBe(false);
  });

  /**
   * The server's `426` is the *enforcement* half of the version floor, and `policy.json` is only
   * the nag. The kill-switch below the floor shows a banner, disables auto-install
   * and lets Sync keep running, so a user who never clicks calls the old API forever. This does
   * not: the engine has already stopped, and the prompt says why.
   */
  it("raises the blocking update prompt when the server refuses this client's version", async () => {
    const { app, shell, lines } = await makeApp();

    app.handleCoreEvent("personal", {
      type: "client:too-old",
      minimumVersion: "1.5.0",
      message: "this version is too old for this server",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const state = shell.lastState();
    expect(state.update.blocking).toBe(true);
    expect(state.update.message).toContain("too old");
    // …and it asks for the Release that would fix it, rather than waiting for the next poll.
    expect(lines.join("\n")).toContain("1.5.0");
  });

  it("shows a Device the server no longer accepts as an error, not an update", async () => {
    const { app, shell } = await makeApp();

    app.handleCoreEvent("personal", { type: "device:unenrolled", message: "connect the Vault again" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(shell.lastState().lastError).toContain("connect the Vault again");
    expect(shell.lastState().update.blocking).toBe(false);
  });

  it("installUpdate drains Sync (service.stop) BEFORE it relaunches (quitAndInstall)", async () => {
    const { app, log } = await makeApp();

    await app.installUpdate();

    expect(log).toEqual(["service.stop", "prepareForQuit", "quitAndInstall"]);
  });

  it.each([undefined, false])("refuses a server change unless configuration is enabled (%s)", async serverConfigurable => {
    const { app } = await makeApp({ serverConfigurable });

    expect((await app.state()).serverConfigurable).toBe(false);

    const before = (await app.state()).baseUrl;
    const result = await app.setBaseUrl("https://elsewhere.example");

    expect(result).toMatchObject({ ok: false });
    // The server was left untouched — the guard never reached the service.
    expect((await app.state()).baseUrl).toBe(before);
  });

});

/**
 * The Setup code the dashboard hands back by link.
 * Main only holds it for the window to take once; nothing here redeems anything.
 */
describe("a Setup code from the browser", () => {
  const LINKED_CODE = "M8-9XKP-2MQT-7RVW";
  const link = (code: string) => `moat8vault-dev://enroll?code=${code}`;
  const handBack = (code: string, requested = false) => ({ code, requested });

  it("an unasked-for link shows its code in the dialog: shown, nudged, handed over exactly once", async () => {
    const { app, shell } = await makeApp();

    await app.receiveEnrollLink(link(LINKED_CODE));

    expect(shell.shownWindow).toBe(1);
    expect(shell.nudges).toBe(1);
    expect(app.takeSetupCode()).toEqual(handBack(LINKED_CODE));
    expect(app.takeSetupCode()).toBeNull();
    expect((await app.state()).vaults).toEqual([]);
  });

  it("the link the app opened the browser for asks only for the name and folder, and redeems nothing", async () => {
    const { app, shell } = await makeApp();

    await app.openSetupCodePage();
    await app.receiveEnrollLink(link(SETUP_CODE));

    expect(shell.shownWindow).toBe(1);
    expect(shell.nudges).toBe(1);
    expect(app.takeSetupCode()).toEqual(handBack(SETUP_CODE, true));
    expect((await app.state()).vaults).toEqual([]);
  });

  it("waits for its own link fifteen minutes and no longer", async () => {
    let now = FIXED_NOW;
    const { app } = await makeApp({ now: () => now });

    await app.openSetupCodePage();
    now += 15 * 60_000 + 1;
    await app.receiveEnrollLink(link(SETUP_CODE));

    expect(app.takeSetupCode()).toEqual(handBack(SETUP_CODE));
  });

  it("one browser trip asks once: another code after it is shown, the same code again is not", async () => {
    const { app } = await makeApp();

    await app.openSetupCodePage();
    await app.receiveEnrollLink(link(SETUP_CODE));
    app.takeSetupCode();
    await app.receiveEnrollLink(link(LINKED_CODE));
    expect(app.takeSetupCode()).toEqual(handBack(LINKED_CODE));

    // The page's *Open the app again* sends the same code: the same dialog.
    await app.receiveEnrollLink(link(SETUP_CODE));
    expect(app.takeSetupCode()).toEqual(handBack(SETUP_CODE, true));
  });

  it("a link that came before the app asked shows its code, and leaves the wait for its own", async () => {
    let now = FIXED_NOW;
    const { app } = await makeApp({ now: () => now });
    const arrivedAt = now;
    now += 1_000;

    await app.openSetupCodePage();
    await app.receiveEnrollLink(link(LINKED_CODE), arrivedAt);
    expect(app.takeSetupCode()).toEqual(handBack(LINKED_CODE));

    await app.receiveEnrollLink(link(SETUP_CODE));
    expect(app.takeSetupCode()).toEqual(handBack(SETUP_CODE, true));
  });

  it("connecting from the dialog ends the wait: a later link shows its code", async () => {
    const { app } = await makeApp();

    await app.openSetupCodePage();
    await app.connect({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });
    await app.receiveEnrollLink(link(LINKED_CODE));

    expect(app.takeSetupCode()).toEqual(handBack(LINKED_CODE));
  });

  it("a Connect from the dialog that fails keeps the wait", async () => {
    const { app } = await makeApp();

    await app.openSetupCodePage();
    await app.connect({ setupCode: UNKNOWN_SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });
    await app.receiveEnrollLink(link(SETUP_CODE));

    expect(app.takeSetupCode()).toEqual(handBack(SETUP_CODE, true));
  });

  it("a Vault connected with a pasted code ends the asked-for one: it shows when it comes again", async () => {
    const { app } = await makeApp();

    await app.openSetupCodePage();
    await app.receiveEnrollLink(link(LINKED_CODE));
    app.takeSetupCode();
    await app.connect({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });
    await app.receiveEnrollLink(link(LINKED_CODE));

    expect(app.takeSetupCode()).toEqual(handBack(LINKED_CODE));
  });

  it("a Connect that fails with the asked-for code stops hiding it; one with another code does not", async () => {
    const { app } = await makeApp();
    const folder = path.join(home, "Vault");

    await app.openSetupCodePage();
    await app.receiveEnrollLink(link(UNKNOWN_SETUP_CODE));
    app.takeSetupCode();
    await app.connect({ setupCode: "M8-AAAA-BBBB-CCCC", folder, name: "personal" });
    await app.receiveEnrollLink(link(UNKNOWN_SETUP_CODE));
    expect(app.takeSetupCode()).toEqual(handBack(UNKNOWN_SETUP_CODE, true));

    // Expired or used: the page's *Open the app again* must not hide a dead code from the person.
    await app.connect({ setupCode: UNKNOWN_SETUP_CODE, folder, name: "personal" });
    await app.receiveEnrollLink(link(UNKNOWN_SETUP_CODE));
    expect(app.takeSetupCode()).toEqual(handBack(UNKNOWN_SETUP_CODE));
  });

  it("a link with a code this app already redeemed only brings the window up", async () => {
    const { app, shell } = await makeApp();

    await app.openSetupCodePage();
    await app.receiveEnrollLink(link(SETUP_CODE));
    app.takeSetupCode();
    await app.connect({ setupCode: SETUP_CODE, name: "", folder: "" });
    await app.receiveEnrollLink(link(SETUP_CODE));

    expect(shell.shownWindow).toBe(2);
    expect(shell.nudges).toBe(1);
    expect(app.takeSetupCode()).toBeNull();
    expect((await app.state()).vaults).toHaveLength(1);
  });

  it("a newer link replaces a code nobody took", async () => {
    const { app } = await makeApp();

    await app.receiveEnrollLink(link("M8-AAAA-BBBB-CCCC"));
    await app.receiveEnrollLink(link(LINKED_CODE));

    expect(app.takeSetupCode()).toEqual(handBack(LINKED_CODE));
  });

  it("ignores a link it cannot read, and says so without repeating it", async () => {
    const { app, shell, lines } = await makeApp();
    const before = lines.length;

    await app.receiveEnrollLink(`moat8vault://enroll?code=${LINKED_CODE}`);

    expect(shell.shownWindow).toBe(0);
    expect(shell.nudges).toBe(0);
    expect(app.takeSetupCode()).toBeNull();
    const written = lines.slice(before);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/ignored a link/);
  });

  it("an unreadable link leaves a waiting code alone", async () => {
    const { app } = await makeApp();

    await app.receiveEnrollLink(link(LINKED_CODE));
    await app.receiveEnrollLink("moat8vault-dev://enroll?code=garbage");

    expect(app.takeSetupCode()).toEqual(handBack(LINKED_CODE));
  });

  it("never writes the code or the link to the log", async () => {
    const { app, lines } = await makeApp();

    await app.receiveEnrollLink(link(LINKED_CODE));
    await app.receiveEnrollLink(`moat8vault-dev://enroll?code=${LINKED_CODE}&x=1`);
    await app.openSetupCodePage();
    await app.receiveEnrollLink(link(SETUP_CODE));
    await app.connect({ setupCode: SETUP_CODE, name: "", folder: "" });
    await app.receiveEnrollLink(link(SETUP_CODE));
    app.takeSetupCode();

    const log = lines.join("\n");
    expect(log).not.toContain("9XKP-2MQT-7RVW");
    expect(log).not.toContain("4F2K-9QX7-K4TP");
    expect(log).not.toContain("://enroll");
  });

  it("nothing pushed to the renderer carries the code", async () => {
    const { app, shell } = await makeApp();
    await app.refresh();

    await app.receiveEnrollLink(link(LINKED_CODE));
    await app.refresh();

    expect(shell.pushed.length).toBeGreaterThan(0);
    expect(JSON.stringify(shell.pushed)).not.toContain("9XKP-2MQT-7RVW");
  });
});

/**
 * The two offers on a Vault card. Both are one-line orchestrations, and both are here rather than
 * in the renderer for the same reason: what reaches the clipboard and what reaches the browser are
 * composed from main's own config, never from anything the window holds.
 */
describe("DesktopApp card offers", () => {
  const connect = async (app: DesktopApp, folder: string) => {
    const result = await app.connect({ setupCode: SETUP_CODE, folder, name: "personal" });
    await app.syncNow("personal");
    return result;
  };

  it("copies the prompt stamped with this Vault's folder, and the state stops inviting", async () => {
    const { app, shell, saves } = await makeApp();
    const folder = path.join(home, "Vault");
    await connect(app, folder);

    expect(shell.lastState().vaults[0]?.agentPromptCopied).toBe(false);

    const result = await app.copyAgentPrompt("personal");

    expect(result).toEqual({ ok: true });
    // The path is the whole substitution: an agent pointed at the wrong folder finds nothing.
    expect(shell.copiedTexts).toEqual([expect.stringContaining(folder)]);
    expect(shell.lastState().vaults[0]?.agentPromptCopied).toBe(true);
    expect(saves.at(-1)?.agentPromptCopied).toEqual(["personal"]);
  });

  it("copying again still copies, but does not write the same label twice", async () => {
    const { app, shell, saves } = await makeApp();
    await connect(app, path.join(home, "Vault"));
    await app.copyAgentPrompt("personal");
    const writes = saves.length;

    await app.copyAgentPrompt("personal");

    // The clipboard is the point of the button, so it always runs; the document is already right.
    expect(shell.copiedTexts).toHaveLength(2);
    expect(saves.length).toBe(writes);
    expect(saves.at(-1)?.agentPromptCopied).toEqual(["personal"]);
  });

  it("an unknown label copies nothing and says so", async () => {
    const { app, shell } = await makeApp();

    const result = await app.copyAgentPrompt("ghost");

    expect(result).toMatchObject({ ok: false });
    expect(shell.copiedTexts).toEqual([]);
  });

  it("disconnecting forgets the label, so a Vault reconnected under it is invited again", async () => {
    const { app, saves } = await makeApp();
    const folder = path.join(home, "Vault");
    await connect(app, folder);
    await app.copyAgentPrompt("personal");

    await app.disconnect({ label: "personal" });

    expect(saves.at(-1)?.agentPromptCopied).toEqual([]);
    expect(saves.at(-1)?.vaultReadyAnnounced).toEqual([]);
  });

  /**
   * "Everything has arrived" is a standing condition, not an event: once a Vault is complete every
   * later `sync:done` satisfies it too. These pin the three things that turn it back into a single
   * moment — remembered once, never over an empty folder, and never re-announced later because the
   * user happened to be looking the first time.
   */
  const syncDone = (missing: number) => ({
    type: "sync:done" as const,
    durationMs: 12,
    result: {
      listed: 2,
      downloaded: 2,
      deleted: 0,
      skipped: 0,
      missing: Array.from({ length: missing }, (_, index) => `mail/${index}.md`),
      tooLarge: 0,
      failed: 0,
      repairableFailed: 0,
      rejected: 0,
      manifestVersion: "1",
      cleanupSkipped: false,
      aborted: false,
    },
  });

  /**
   * Files arrive on the pulse loop `connect` starts, not on the call that returns — and a manual
   * `syncNow` racing that loop takes the Vault lock second and is skipped. Waiting for the folder
   * to actually fill is what keeps these deterministic.
   */
  const untilFilled = async (app: DesktopApp): Promise<void> => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const state = await app.state();
      if ((state.vaults[0]?.trackedFiles ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the Vault never filled");
  };

  it("announces a filled Vault once, with its name and file count", async () => {
    const { app, shell, saves } = await makeApp();
    await connect(app, path.join(home, "Vault"));
    await untilFilled(app);

    app.handleCoreEvent("personal", syncDone(0));
    await drain();
    app.handleCoreEvent("personal", syncDone(0));
    await drain();

    expect(shell.readyNotifications).toEqual([
      { label: "personal", message: "2 files are in your folder. Open Moat8 to point an agent at them." },
    ]);
    expect(saves.at(-1)?.vaultReadyAnnounced).toEqual(["personal"]);
  });

  it("two passes finishing at once still announce once", async () => {
    const { app, shell } = await makeApp();
    await connect(app, path.join(home, "Vault"));
    await untilFilled(app);

    // No drain between them: the second arrives while the first is still reading the status.
    app.handleCoreEvent("personal", syncDone(0));
    app.handleCoreEvent("personal", syncDone(0));
    await drain();

    expect(shell.readyNotifications).toHaveLength(1);
  });

  it("says nothing over an empty folder, and still announces once files land", async () => {
    // A Vault whose Sources have not been connected yet: it syncs to completion with nothing in it.
    backend.lines.clear();
    backend.contents.clear();
    const { app, shell, saves } = await makeApp();
    await connect(app, path.join(home, "Vault"));

    app.handleCoreEvent("personal", syncDone(0));
    await drain();
    expect(shell.readyNotifications).toEqual([]);
    // And not marked, or the real arrival later would have nothing left to announce.
    expect(saves.at(-1)?.vaultReadyAnnounced ?? []).toEqual([]);

    backend.putFile("a.md", { content: "alpha" });
    // The loop is idle between pulses here, so the lock is free and this pass does the work.
    await app.syncNow("personal");
    await untilFilled(app);
    app.handleCoreEvent("personal", syncDone(0));
    await drain();
    expect(shell.readyNotifications).toHaveLength(1);
  });

  it("a sync with files still outstanding is not an arrival", async () => {
    const { app, shell } = await makeApp();
    await connect(app, path.join(home, "Vault"));
    await untilFilled(app);

    app.handleCoreEvent("personal", syncDone(3));
    await drain();

    expect(shell.readyNotifications).toEqual([]);
  });

  it("an aborted pass is not an arrival, however little it was missing", async () => {
    const { app, shell } = await makeApp();
    await connect(app, path.join(home, "Vault"));
    await untilFilled(app);

    const aborted = syncDone(0);
    app.handleCoreEvent("personal", { ...aborted, result: { ...aborted.result, aborted: true } });
    await drain();

    expect(shell.readyNotifications).toEqual([]);
  });

  it("a Vault that fills in plain sight waits for its owner to step away", async () => {
    const { app, shell, saves } = await makeApp();
    shell.windowVisible = true;
    await connect(app, path.join(home, "Vault"));
    await untilFilled(app);

    app.handleCoreEvent("personal", syncDone(0));
    await drain();

    // Nothing sent, and nothing recorded — an announcement that never fires must survive a quit.
    expect(shell.readyNotifications).toEqual([]);
    expect(saves.at(-1)?.vaultReadyAnnounced ?? []).toEqual([]);
    expect(shell.disengageCallbacks).toHaveLength(1);

    // Every later sync satisfies the same condition; none of them may arm a second one-shot.
    app.handleCoreEvent("personal", syncDone(0));
    await drain();
    expect(shell.disengageCallbacks).toHaveLength(1);

    // The user wanders off — a browser in front of the window is enough.
    shell.fireDisengage();
    await drain();

    expect(shell.readyNotifications).toEqual([
      { label: "personal", message: "2 files are in your folder. Open Moat8 to point an agent at them." },
    ]);
    expect(saves.at(-1)?.vaultReadyAnnounced).toEqual(["personal"]);
  });

  it("disconnecting disarms a waiting announcement, so it cannot arrive about a Vault that is gone", async () => {
    const { app, shell } = await makeApp();
    shell.windowVisible = true;
    await connect(app, path.join(home, "Vault"));
    await untilFilled(app);
    app.handleCoreEvent("personal", syncDone(0));
    await drain();

    await app.disconnect({ label: "personal" });
    expect(shell.disengageCancels).toBe(1);

    shell.fireDisengage();
    await drain();
    expect(shell.readyNotifications).toEqual([]);
  });

  it("sends readiness before persisting its marker and never sends again after disconnect", async () => {
    const { app, service, shell, store } = await makeApp();
    await service.enroll({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
    await service.syncNow("personal");
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    vi.spyOn(store, "rememberVaultReadyAnnounced").mockImplementation(() => {
      saving.resolve();
      return saved.promise;
    });
    app.handleCoreEvent("personal", syncDone(0));
    await saving.promise;
    expect(shell.readyNotifications).toHaveLength(1);
    await app.disconnect({ label: "personal" });
    saved.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(shell.readyNotifications).toHaveLength(1);
  });

  it("rechecks ready counts at delivery without waiting for marker persistence", async () => {
    const { app, service, shell, store } = await makeApp();
    shell.windowVisible = true;
    await service.enroll({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
    const status = vi.spyOn(service, "status").mockResolvedValue([summary()]);
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    vi.spyOn(store, "rememberVaultReadyAnnounced").mockImplementation(() => {
      saving.resolve();
      return saved.promise;
    });
    app.handleCoreEvent("personal", syncDone(0));
    await drain();
    status.mockResolvedValue([summary({ trackedFiles: 7 })]);
    shell.fireDisengage();
    await saving.promise;
    expect(shell.readyNotifications).toEqual([
      { label: "personal", message: "7 files are in your folder. Open Moat8 to point an agent at them." },
    ]);
    saved.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("opens subscription recovery on the configured server", async () => {
    const { app, shell } = await makeApp({ serverConfigurable: true });
    await app.setBaseUrl("https://dev.vault.example.test");
    await app.openAccountSettings();
    expect(shell.openedUrls).toEqual(["https://dev.vault.example.test/app/account"]);
  });

  it("opens the Source catalog on whichever server this build is attached to", async () => {
    const { app, shell } = await makeApp({ serverConfigurable: true });
    await app.setBaseUrl("https://elsewhere.example");

    await app.openSourceCatalog();

    // No literal host anywhere: a custom build follows its own default with nothing changed here.
    expect(shell.openedUrls).toEqual(["https://elsewhere.example/app/sources/new"]);
  });

  it("opens the app's connect page in the browser, on the same server", async () => {
    const { app, shell } = await makeApp({ serverConfigurable: true });
    await app.setBaseUrl("https://elsewhere.example/");

    await app.openSetupCodePage();

    // The app's own page, carrying this computer's name so the person does not have to type one.
    const name = os.hostname().replace(/\.local$/i, "");
    expect(shell.openedUrls).toEqual([`https://elsewhere.example/app/connect?name=${encodeURIComponent(name)}&platform=${process.platform}`]);
  });
});

/** Let the fire-and-forget `handleUpdateStatus` inner async (policy fetch, stamp) settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** Let a disengaged install actually drain `service.stop()` before asserting the ordering. */
const drain = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * The Update Mode ladder, from the orchestration's side. `update-mode.test.ts` owns the pure truth
 * table; these prove `DesktopApp` reads it at each decision and drives the `Updater`/`Shell` ports
 * accordingly — auto-download gating, the metered clamp, disengaged install, and the last-checked
 * stamp — all against recording fakes with no Electron loaded.
 */
describe("DesktopApp update mode", () => {
  it("projects updateMode, metered and lastUpdateCheckAt onto the state", async () => {
    const { app } = await makeApp({ updateMode: "download", metered: true });

    const state = await app.state();
    expect(state.updateMode).toBe("download");
    expect(state.metered).toBe(true);
    expect(state.lastUpdateCheckAt).toBeNull();
  });

  it("an available Release under `notify` surfaces the offer but starts NO download", async () => {
    const { app, updater } = await makeApp({ updateMode: "notify" });

    updater.emit({ phase: "available", version: "9.9.9", sizeBytes: 92_000_000 });
    await settle();

    expect(updater.downloads).toBe(0);
    const state = await app.state();
    expect(state.update.phase).toBe("available");
    expect(state.update.version).toBe("9.9.9");
    // The package weight is carried through for the renderer's "· 92 MB" line.
    expect(state.update.sizeBytes).toBe(92_000_000);
  });

  it("an available Release under `download` or `install` starts the download itself", async () => {
    for (const mode of ["download", "install"] as const) {
      const { updater } = await makeApp({ updateMode: mode });
      updater.emit({ phase: "available", version: "9.9.9", sizeBytes: 1 });
      await settle();
      expect(updater.downloads).toBe(1);
    }
  });

  it("a metered link clamps `install` down to `notify`: no auto-download", async () => {
    const { updater } = await makeApp({ updateMode: "install", metered: true });

    updater.emit({ phase: "available", version: "9.9.9", sizeBytes: 1 });
    await settle();

    expect(updater.downloads).toBe(0);
  });

  it("`ready` under `install` arms whenDisengaged; firing it drains then relaunches", async () => {
    const { shell, updater, log } = await makeApp({ updateMode: "install" });

    updater.emit({ phase: "ready", version: "9.9.9" });
    await settle();
    // The one-shot is armed, but nothing installs until the user actually disengages.
    expect(shell.disengageCallbacks).toHaveLength(1);
    expect(log).not.toContain("quitAndInstall");

    shell.fireDisengage();
    await drain();

    // Draining Sync first, then arming the quit, then relaunching.
    expect(log.filter((entry) => ["service.stop", "prepareForQuit", "quitAndInstall"].includes(entry))).toEqual([
      "service.stop",
      "prepareForQuit",
      "quitAndInstall",
    ]);
  });

  it("`ready` under `download` does NOT arm an install — it only shows Restart", async () => {
    const { app, shell, updater } = await makeApp({ updateMode: "download" });

    updater.emit({ phase: "ready", version: "9.9.9" });
    await settle();

    expect(shell.disengageCallbacks).toHaveLength(0);
    expect((await app.state()).update.phase).toBe("ready");
  });

  it("a blocking (kill-switch) ready never arms an install, even under `install`", async () => {
    const { shell, updater } = await makeApp({
      updateMode: "install",
      fetchPolicy: async () => ({ minSupportedVersion: "9.9.9" }),
    });

    updater.emit({ phase: "ready", version: "9.9.9" });
    await settle();

    // service.version "0.0.0-test" is below the floor → blocking overrides the Mode entirely.
    expect(shell.disengageCallbacks).toHaveLength(0);
  });

  it("manual startDownload forces install-on-quit and arms disengage on the following ready", async () => {
    // `notify` normally never installs in-session; the manual button opts THIS Release in anyway.
    const { app, shell, updater, log } = await makeApp({ updateMode: "notify" });

    app.startDownload();
    expect(updater.installOnQuit.at(-1)).toBe(true);
    expect(updater.downloads).toBe(1);

    updater.emit({ phase: "ready", version: "9.9.9" });
    await settle();
    expect(shell.disengageCallbacks).toHaveLength(1);

    shell.fireDisengage();
    await drain();
    expect(log).toContain("quitAndInstall");
  });

  it("stamps lastUpdateCheckAt on `available` and `up-to-date`, never on `error`", async () => {
    const available = await makeApp({ updateMode: "notify" });
    available.updater.emit({ phase: "available", version: "9.9.9", sizeBytes: 1 });
    await settle();
    expect(available.store.prefs().lastUpdateCheckAt).toBe(FIXED_NOW_ISO);
    expect((await available.app.state()).lastUpdateCheckAt).toBe(FIXED_NOW_ISO);

    const upToDate = await makeApp();
    upToDate.updater.emit({ phase: "up-to-date" });
    await settle();
    expect(upToDate.store.prefs().lastUpdateCheckAt).toBe(FIXED_NOW_ISO);
    expect((await upToDate.app.state()).update.phase).toBe("up-to-date");

    const errored = await makeApp();
    errored.updater.emit({ phase: "error", message: "feed unreachable" });
    await settle();
    // A failed check must not read as a fresh one.
    expect(errored.store.prefs().lastUpdateCheckAt).toBeNull();
  });

  it("setUpdateMode flips install-on-quit and kicks a download when already available", async () => {
    const { app, updater, store, saves } = await makeApp({ updateMode: "notify" });

    // A Release is sitting available (notify surfaced it, no download yet).
    updater.emit({ phase: "available", version: "9.9.9", sizeBytes: 1 });
    await settle();
    expect(updater.downloads).toBe(0);

    const result = await app.setUpdateMode("install");

    expect(result).toEqual({ ok: true });
    expect(store.prefs().updateMode).toBe("install");
    expect(saves.at(-1)?.updateMode).toBe("install");
    // Install opts into auto-install-on-quit, and the already-available Release now downloads.
    expect(updater.installOnQuit.at(-1)).toBe(true);
    expect(updater.downloads).toBe(1);
  });

  it("setUpdateMode to notify turns install-on-quit back off and does not download", async () => {
    const { app, updater } = await makeApp({ updateMode: "install" });

    await app.setUpdateMode("notify");

    expect(updater.installOnQuit.at(-1)).toBe(false);
    expect(updater.downloads).toBe(0);
  });

  it("refresh applies the boot-time install-on-quit for the effective Mode", async () => {
    const on = await makeApp({ updateMode: "install" });
    await on.app.refresh();
    expect(on.updater.installOnQuit.at(-1)).toBe(true);

    // A metered link clamps install → notify, so even `install` boots with install-on-quit off.
    const clamped = await makeApp({ updateMode: "install", metered: true });
    await clamped.app.refresh();
    expect(clamped.updater.installOnQuit.at(-1)).toBe(false);
  });

  it("folds live download bytes (transferred/total/percent) into the projection", async () => {
    const { app, updater } = await makeApp({ updateMode: "install" });

    updater.emit({ phase: "downloading", version: "9.9.9", percent: 49, transferredBytes: 45_200_000, totalBytes: 92_000_000 });
    await settle();

    const state = await app.state();
    expect(state.update.phase).toBe("downloading");
    expect(state.update.percent).toBe(49);
    expect(state.update.transferredBytes).toBe(45_200_000);
    expect(state.update.totalBytes).toBe(92_000_000);
  });
});

/**
 * Logging, from the orchestration's side. `logger.test.ts` owns what a line says; these prove the
 * app actually reaches for it — and that "Open Logs Folder" points somewhere real.
 */
describe("DesktopApp logging", () => {
  it("records whether a failure actually reached the user", async () => {
    const { app, lines } = await makeApp();
    // Hidden window: the app's job is to notify out-of-band, and to say that it did.
    const failed = await app.syncNow("nope");

    expect(failed.ok).toBe(false);
    expect(lines.some((line) => line.includes("error") && line.includes('"notified":true'))).toBe(true);
  });

  it("does not claim the user was notified when the window was visible", async () => {
    const { app, shell, lines } = await makeApp();
    shell.windowVisible = true;

    await app.syncNow("nope");

    expect(shell.notifications).toEqual([]);
    expect(lines.some((line) => line.includes('"notified":false'))).toBe(true);
  });

  it("narrates the engine's events under the Vault they came from", async () => {
    const { app, lines } = await makeApp();

    app.logCoreEvent("personal", { type: "error", message: "the server is unreachable", retryable: true });

    expect(lines.at(-1)).toContain("[vault:personal] the server is unreachable");
  });

  it("forwards a renderer error into the same file, at the level the window asked for", async () => {
    const { app, lines } = await makeApp();

    app.logFromUi({ level: "error", message: "Cannot read properties of null", fields: { line: 42 } });

    expect(lines.at(-1)).toContain("error [ui] Cannot read properties of null");
    expect(lines.at(-1)).toContain('{"line":42}');
  });

  it("records the kill-switch verdict, since the policy lives in another repo", async () => {
    const { updater, lines } = await makeApp({
      fetchPolicy: async () => ({ minSupportedVersion: "9.9.9" }),
    });

    updater.emit({ phase: "ready", version: "1.2.3" });
    await new Promise((resolve) => setImmediate(resolve));

    const line = lines.find((entry) => entry.includes("update ready"));
    expect(line).toBeDefined();
    expect(line).toContain('"minSupportedVersion":"9.9.9"');
    expect(line).toContain('"blocking":true');
  });
});


it("returns a skipped manual update without a success or failure notification while the ordinary cycle is busy", async () => {
  const { app, service, shell } = await makeApp();
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const pulse = backend.pulse.bind(backend);
  backend.pulse = async (input, options) => { entered.resolve(); await held.promise; return pulse(input, options); };
  try {
    await service.start();
    await app.connect({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });
    await entered.promise;
    expect(await app.syncNow("personal")).toEqual({ ok: false, message: "personal: an update is already running — skipped" });
    expect(shell.notifications).toEqual([]);
  } finally {
    held.resolve();
  }
});

it("keeps an enrollment token durable when an older preference write finishes later", async () => {
  const memory = memoryStore();
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let saved: DesktopSettings | null = null;
  let writes = 0;
  memory.io.save = async value => {
    const snapshot = structuredClone(value);
    if (++writes === 1) { entered.resolve(); await held.promise; }
    saved = snapshot;
  };
  const store = await DesktopStore.load(memory.io, memory.crypto);
  const preference = store.setTheme("dark");
  await entered.promise;
  const credential = store.secrets.set("personal:vault_1", "secret");
  await Promise.resolve();
  held.resolve();
  await Promise.all([preference, credential]);
  expect(saved).toMatchObject({ theme: "dark", secrets: { "personal:vault_1": "secret" } });
});


it("does not restart the service when Connect persists after stop began", async () => {
  const { app, service, store } = await makeApp();
  const save = store.secrets.set;
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  store.secrets.set = async (ref, token) => { entered.resolve(); await held.promise; await save(ref, token); };
  await service.start();
  const connection = app.connect({ setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") });
  await entered.promise;
  const stopping = service.stop();
  held.resolve();
  expect(await connection).toEqual({ ok: true, label: "personal" });
  await stopping;
  expect(service.isRunning).toBe(false);
  expect(backend.pulseCalls).toEqual([]);
});

it("returns typed incomplete enrollment status and retries the retained response after stop refuses", async () => {
  const { app, service, store, shell } = await makeApp();
  const save = store.secrets.set;
  store.secrets.set = async () => { throw new Error("secure storage unavailable"); };
  const input = { setupCode: SETUP_CODE, name: "personal", folder: path.join(home, "Vault") };
  expect(await app.connect(input)).toMatchObject({ ok: false, incompleteEnrollment: true });
  await expect(service.stop()).rejects.toThrow(/incomplete enrollment/);
  store.secrets.set = save;
  expect(await app.connect(input)).toEqual({ ok: true, label: "personal" });
  expect(backend.pulseCalls).toEqual([]);
  expect(shell.notifications).toEqual([]);
});


it.each(["quit", "install"])("shares %s shutdown across requests and waits accepted enrollment", async action => {
  const { app, service, store, log } = await makeApp();
  await service.start();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const set = store.secrets.set.bind(store.secrets);
  vi.spyOn(store.secrets, "set").mockImplementation(async (ref, token) => { entered.resolve(); await release.promise; await set(ref, token); });
  const connecting = app.connect({ setupCode: SETUP_CODE, name: "personal" });
  await entered.promise;
  const first = action === "quit" ? app.quit() : app.installUpdate();
  const second = app.installUpdate();
  const third = app.quit();
  expect(log).toEqual(["service.stop"]);
  release.resolve();
  expect(await connecting).toMatchObject({ ok: true });
  await Promise.all([first, second, third]);
  expect(log).toEqual(["service.stop", "prepareForQuit", action === "quit" ? "quit" : "quitAndInstall"]);
  expect(backend.pulseCalls).toHaveLength(0);
  expect(await service.syncNow()).toMatchObject([{ skipReason: "stopping" }]);
  await app.quit();
  expect(log).toHaveLength(3);
});

it("keeps admission closed after a normal void updater handoff, but resumes after a proven preparation failure", async () => {
  const { app, service, updater, log } = await makeApp();
  await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  await service.start();
  vi.spyOn(updater, "quitAndInstall").mockImplementationOnce(() => { throw new Error("installer could not start"); });
  await app.installUpdate();
  expect(log).toContain("cancelQuit");
  expect((await service.status())[0]?.running).toBe(true);
  await app.installUpdate();
  expect(await service.syncNow()).toMatchObject([{ skipReason: "stopping" }]);
});

it("lets incomplete enrollment recover after failed quit and then restarts previously running Vaults", async () => {
  const { app, service, store, log } = await makeApp();
  await service.start();
  const set = vi.spyOn(store.secrets, "set").mockRejectedValueOnce(new Error("storage unavailable"));
  expect(await app.connect({ setupCode: SETUP_CODE, name: "personal" })).toMatchObject({ incompleteEnrollment: true });
  await app.quit();
  expect(log).not.toContain("prepareForQuit");
  set.mockRestore();
  expect(await app.connect({ setupCode: SETUP_CODE, name: "personal" })).toMatchObject({ ok: true });
  expect((await service.status())[0]?.running).toBe(true);
});


it("does not resume on enrollment failure before another Vault's held Sync has fully drained", async () => {
  const { app, service, store, log } = await makeApp();
  await service.enroll({ setupCode: SETUP_CODE, name: "old" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pulse = backend.pulse.bind(backend);
  vi.spyOn(backend, "pulse").mockImplementationOnce(async (input, options) => { entered.resolve(); await release.promise; return pulse(input, options); });
  await service.start();
  await entered.promise;
  const set = vi.spyOn(store.secrets, "set").mockRejectedValueOnce(new Error("storage unavailable"));
  expect(await app.connect({ setupCode: SETUP_CODE, name: "new" })).toMatchObject({ incompleteEnrollment: true });
  let returned = false;
  const quit = app.quit().then(() => { returned = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(returned).toBe(false);
  expect(log).toEqual(["service.stop"]);
  release.resolve();
  await quit;
  expect(log).not.toContain("prepareForQuit");
  expect((await app.state()).running).toBe(false);
  expect((await app.state()).vaults.find(v => v.label === "old")?.activity).toBe("idle");
  set.mockRestore();
  expect(await app.connect({ setupCode: SETUP_CODE, name: "new" })).toMatchObject({ ok: true });
  expect((await service.status()).every(v => v.running)).toBe(true);
});

it.each(["quit", "install"])("waits a held Sync before the final %s action", async action => {
  const { app, service, log } = await makeApp();
  await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pulse = backend.pulse.bind(backend);
  vi.spyOn(backend, "pulse").mockImplementationOnce(async (input, options) => { entered.resolve(); await release.promise; return pulse(input, options); });
  const sync = service.syncNow();
  await entered.promise;
  const stop = action === "quit" ? app.quit() : app.installUpdate();
  const repeated = app.quit();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(log).toEqual(["service.stop"]);
  release.resolve();
  await Promise.all([sync, stop, repeated]);
  expect(log).toEqual(["service.stop", "prepareForQuit", action === "quit" ? "quit" : "quitAndInstall"]);
});


it("download and ready do not drain Vault work before a managed quit request", async () => {
  const { app, service, updater, log } = await makeApp({ updateMode: "download" });
  await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const pulse = backend.pulse.bind(backend);
  vi.spyOn(backend, "pulse").mockImplementationOnce(async (input, options) => { signal = options?.signal; entered.resolve(); await release.promise; return pulse(input, options); });
  await service.start();
  await entered.promise;
  updater.emit({ phase: "downloading", version: "1.2.3", percent: 50, transferredBytes: 50, totalBytes: 100 });
  updater.emit({ phase: "ready", version: "1.2.3" });
  await drain();
  expect(log).toEqual([]);
  expect(signal?.aborted).toBe(false);
  const quitting = app.quit();
  expect(signal?.aborted).toBe(true);
  release.resolve();
  await quitting;
  expect(log).toEqual(["service.stop", "prepareForQuit", "quitAndInstall"]);
});


it.each([true, false])("explicitly rejects legacy purge=%s over the old IPC request without disconnecting", async purge => {
  const { app, service } = await makeApp();
  await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  const result = await Reflect.apply(app.disconnect, app, [{ label: "personal", purge }]);
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining("purge is no longer supported") });
  expect((await service.status()).map(v => v.label)).toEqual(["personal"]);
  expect(backend.revokeSelfCalls).toBe(0);
});
