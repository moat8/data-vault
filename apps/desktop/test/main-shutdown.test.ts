import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ app: undefined as any, windows: [] as any[], updater: undefined as any,
  create: undefined as any, boot: undefined as any, handlers: new Map<string, (...args: any[]) => any>(),
  loadWindow: undefined as any, theme: undefined as any }));
vi.mock("electron", () => {
  runtime.theme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  runtime.app = Object.assign(new EventEmitter(), {
    isPackaged: false, setName: vi.fn(), getName: () => "test", getVersion: () => "0.0.0-test",
    getPath: () => "/tmp/unused-main-test", getLoginItemSettings: () => ({ wasOpenedAtLogin: false }), setAboutPanelOptions: vi.fn(), quit: vi.fn(),
    whenReady: () => ({ then: (ready: () => Promise<void>) => { runtime.boot = ready(); return runtime.boot; } }),
  });
  return { app: runtime.app, ipcMain: { handle: (name: string, handler: any) => runtime.handlers.set(name, handler) },
    nativeTheme: runtime.theme, Menu: { getApplicationMenu: () => undefined, buildFromTemplate: (menu: unknown) => menu },
    nativeImage: { createFromPath: () => ({ setTemplateImage: vi.fn() }) }, Notification: { isSupported: () => false },
    Tray: class extends EventEmitter { setToolTip() {} setContextMenu() {} },
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { send: vi.fn(), setWindowOpenHandler: vi.fn() });
      show = vi.fn(); focus = vi.fn(); setBackgroundColor = vi.fn(); isDestroyed = () => false; isVisible = () => false;
      loadFile = () => runtime.loadWindow();
      constructor() { super(); runtime.windows.push(this); }
    },
  };
});
vi.mock("../src/main/flavor.js", () => ({ FLAVOR: { name: "test", urlScheme: "test", vaultRootDirName: "test" },
  SERVER_CONFIG: { defaultBaseUrl: "https://custom.example", serverConfigurable: false },
  sourceName: () => "test", sourceVaultRootDirName: () => "test", policyUrl: () => "https://unused.invalid" }));
vi.mock("../src/main/desktop-links.js", () => ({ installDesktopLinks: () => true }));
vi.mock("../src/main/log-file.js", () => ({ openLogFile: () => ({ write() {}, path: "/tmp/unused-main-test/log" }) }));
vi.mock("../src/main/secret-crypto.js", () => ({ keyFileCrypto: () => ({}), safeStorageCrypto: () => ({}) }));
vi.mock("../src/main/store.js", () => ({
  configPath: () => "/tmp/unused-main-test/config", devKeyPath: () => "unused", settingsPath: () => "unused", electronSettingsIo: () => ({}),
  DesktopStore: { load: async () => ({ secrets: {}, prefs: () => ({ theme: "system", updateMode: "notify" }), agentPromptCopied: () => false }) },
}));
vi.mock("../src/main/vault-service.js", () => ({ VaultService: { create: (options: unknown) => runtime.create(options) } }));
vi.mock("../src/main/network.js", () => ({ electronNetwork: () => ({ isMetered: () => false }) }));
vi.mock("../src/main/electron-updater-adapter.js", () => ({ ElectronUpdater: class { constructor() { return runtime.updater; } } }));
await import("electron");

let releases: Array<() => void> = [];
const deferred = () => {
  let resolve!: (value?: any) => void;
  const promise = new Promise<any>(done => { resolve = done; });
  releases.push(() => resolve());
  return { promise, resolve };
};
let previous: Map<string, Function[]>;
beforeEach(() => {
  releases = [];
  vi.resetModules();
  vi.useFakeTimers();
  runtime.app.removeAllListeners(); runtime.app.quit.mockReset(); runtime.windows = []; runtime.handlers.clear();
  runtime.theme.removeAllListeners();
  runtime.updater = { start: vi.fn(), setInstallOnQuit: vi.fn() };
  runtime.loadWindow = async () => {};
  previous = new Map(["uncaughtException", "unhandledRejection"].map(name => [name, process.listeners(name)]));
});
afterEach(async () => {
  for (const release of releases) release();
  await Promise.allSettled([runtime.boot]);
  for (const [name, before] of previous) for (const handler of process.listeners(name)) if (!before.includes(handler)) process.off(name, handler as any);
  vi.clearAllTimers(); vi.useRealTimers();
});
function service() {
  const drain = deferred(); const stopping = deferred();
  const value = { version: "0.0.0-test", baseUrl: "https://unused.invalid", defaultVaultRoot: "unused", isRunning: false,
    status: vi.fn(async () => []), start: vi.fn(async () => { value.isRunning = true; }),
    stop: vi.fn(async () => { value.isRunning = false; stopping.resolve(); await drain.promise; }),
  };
  return { value, drain, stopping };
}

it("passes the compiled server default to the service and hides server configuration", async () => {
  const f = service();
  runtime.create = vi.fn(async () => f.value);
  await import("../src/main/main.js");
  await runtime.boot;
  expect(runtime.create).toHaveBeenCalledWith(expect.objectContaining({ defaultBaseUrl: "https://custom.example" }));
  expect((await runtime.handlers.get("app:state")!({})).serverConfigurable).toBe(false);
  expect(await runtime.handlers.get("app:set-base-url")!({}, "https://other.example")).toMatchObject({ ok: false });
});

it.each([false, true])("preserves startup Quit through composition (preparation fails: %s)", async failed => {
  const f = service(); const creating = deferred(); const created = deferred();
  runtime.create = async () => { creating.resolve(); return created.promise; };
  if (failed) runtime.app.quit.mockImplementationOnce(() => { throw new Error("quit preparation failed"); });
  await import("../src/main/main.js");
  await creating.promise;
  const event = { preventDefault: vi.fn() };
  runtime.app.emit("before-quit", event); runtime.app.emit("before-quit", event);
  created.resolve(f.value);
  await f.stopping.promise;
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(f.value.start).not.toHaveBeenCalled();
  expect(runtime.updater.start).not.toHaveBeenCalled();
  expect(runtime.windows).toHaveLength(0);
  runtime.app.emit("activate");
  expect(runtime.windows).toHaveLength(0);
  f.drain.resolve();
  await runtime.boot;
  expect(runtime.app.quit).toHaveBeenCalledTimes(1);
  expect(f.value.stop).toHaveBeenCalledTimes(1);
  if (failed) {
    expect(f.value.start).toHaveBeenCalled();
    expect(runtime.updater.start).toHaveBeenCalledTimes(1);
    expect(runtime.windows).toHaveLength(1);
    expect((await runtime.handlers.get("app:state")!({})).running).toBe(true);
  } else {
    expect(f.value.start).not.toHaveBeenCalled();
    expect(runtime.updater.start).not.toHaveBeenCalled();
    expect(runtime.windows).toHaveLength(0);
  }
});

it.each(["status", "window"])("does not continue boot after Quit while awaiting %s", async boundary => {
  const f = service(); const entered = deferred(); const held = deferred();
  runtime.create = async () => f.value;
  if (boundary === "status") f.value.status.mockImplementationOnce(async () => { entered.resolve(); await held.promise; return []; });
  else runtime.loadWindow = async () => { entered.resolve(); await held.promise; };
  await import("../src/main/main.js");
  await entered.promise;
  runtime.app.emit("before-quit", { preventDefault: vi.fn() });
  await f.stopping.promise;
  f.drain.resolve(); held.resolve();
  await runtime.boot;
  expect(runtime.app.quit).toHaveBeenCalledTimes(1);
  expect(runtime.updater.start).toHaveBeenCalledTimes(boundary === "status" ? 0 : 1);
  for (const window of runtime.windows) expect(window.show).not.toHaveBeenCalled();
});
