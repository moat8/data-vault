import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { DesktopState } from "../src/shared/ipc.js";

const native = vi.hoisted(() => ({
  windows: [] as any[], trays: [] as any[], theme: undefined as any, app: undefined as any,
  menu: undefined as any,
  flavor: { id: "dev", name: "Moat8 Data Vault Dev", displayName: "Moat8 Data Vault Dev" },
}));
vi.mock("../src/main/flavor.js", () => ({ FLAVOR: native.flavor }));
vi.mock("electron", () => {
  native.theme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false, themeSource: "system" });
  native.app = {
    on: vi.fn(), quit: vi.fn(), isPackaged: false, setName: vi.fn(), setAboutPanelOptions: vi.fn(), setLoginItemSettings: vi.fn(),
    getName: () => `${native.flavor.name}${native.app.isPackaged ? "" : " Source"}`,
  };
  return {
    app: native.app,
    Menu: { getApplicationMenu: () => native.menu, buildFromTemplate: (template: unknown) => template },
    nativeTheme: native.theme,
    nativeImage: { createFromPath: () => ({ setTemplateImage: vi.fn() }) },
    Tray: class extends EventEmitter {
      setToolTip = vi.fn();
      setContextMenu = vi.fn();
      constructor() { super(); native.trays.push(this); }
    },
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        setZoomFactor: vi.fn(), setWindowOpenHandler: vi.fn(), setVisualZoomLevelLimits: vi.fn(),
      });
      setMenu = vi.fn();
      loadFile = vi.fn();
      setBackgroundColor = vi.fn();
      setTitleBarOverlay = vi.fn();
      constructor(public options: unknown) { super(); native.windows.push(this); }
    },
  };
});

const { ElectronShell } = await import("../src/main/electron-shell.js");

describe("native window controls inside the app", () => {
  it("hides only the Windows title bar and repaints its controls when the theme changes", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      for (const os of ["win32", "darwin", "linux"]) {
        Object.defineProperty(process, "platform", { value: os });
        native.theme.shouldUseDarkColors = false;
        const shell = new ElectronShell({ smokeTest: true });
        await shell.createWindow();
        const window = native.windows.at(-1);
        expect(window.options.titleBarStyle).toBe(os === "win32" ? "hidden" : os === "darwin" ? "hiddenInset" : "default");
        if (os === "win32") {
          // Let Windows use its system button height, independent of the app's taller drag bar.
          expect(window.options.titleBarOverlay).toEqual({ color: "#f1eeea", symbolColor: "#1b1a18" });
          native.theme.shouldUseDarkColors = true;
          native.theme.emit("updated");
          expect(window.setBackgroundColor).toHaveBeenLastCalledWith("#1a1815");
          expect(window.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: "#1a1815", symbolColor: "#f3efe8" });
          native.theme.shouldUseDarkColors = false;
          shell.applyTheme("light");
          expect(window.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: "#f1eeea", symbolColor: "#1b1a18" });
        } else {
          expect(window.options.titleBarOverlay).toBeUndefined();
          shell.applyTheme("light");
          expect(window.setTitleBarOverlay).not.toHaveBeenCalled();
        }
        native.theme.removeAllListeners();
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it.each([
    ["prod", "Moat8 Data Vault", "Moat8 Data Vault", true],
    ["dev", "Moat8 Data Vault Dev", "Moat8 Data Vault Dev", true],
    ["dev", "Moat8 Data Vault Dev", "Moat8 Data Vault Dev", false],
  ])("displays %s names without renaming its profile", async (id, name, displayName, packaged) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const previousFlavor = { ...native.flavor };
    try {
      Object.assign(native.flavor, { id, name, displayName });
      native.app.isPackaged = packaged;
      const visible = `${displayName}${packaged ? "" : " Source"}`;
      const internal = native.app.getName();
      const about = { role: "about", label: `About ${internal}` };
      const hide = { role: "hide", label: `Hide ${internal}`, accelerator: "Command+H" };
      const quit = { role: "quit", label: `Quit ${internal}`, accelerator: "CommandOrControl+Q" };
      const services = { role: "services", label: "Services" };
      const appMenu = { role: "appmenu", label: internal, submenu: { items: [about, services, hide, quit] } };
      native.menu = { items: [appMenu] };

      for (const os of ["darwin", "win32"]) {
        Object.defineProperty(process, "platform", { value: os });
        const shell = new ElectronShell({ smokeTest: true });
        await shell.createWindow();
        expect(native.windows.at(-1).options.title).toBe(visible);
        shell.updateTray({ vaults: [], running: false, update: { phase: "idle" } } as DesktopState);
        const tray = native.trays.at(-1);
        expect(tray.setToolTip).toHaveBeenCalledWith(`${visible} — no Vaults connected`);
        const menu = tray.setContextMenu.mock.lastCall[0];
        expect(menu.map((item: { label?: string }) => item.label)).toContain(`Open ${visible}…`);
        expect(menu.map((item: { label?: string }) => item.label)).toContain(`Quit ${visible}`);
        if (os === "win32") {
          shell.setLoginItem(true);
          expect(native.app.setLoginItemSettings).toHaveBeenLastCalledWith({
            openAtLogin: true, path: process.execPath, args: ["--hidden"], name: internal,
          });
        }
        native.theme.removeAllListeners();
      }

      expect(appMenu.label).toBe(visible);
      expect(about.label).toBe(`About ${visible}`);
      expect(hide).toEqual({ role: "hide", label: `Hide ${visible}`, accelerator: "Command+H" });
      expect(quit).toEqual({ role: "quit", label: `Quit ${visible}`, accelerator: "CommandOrControl+Q" });
      expect(services.label).toBe("Services");
      expect(native.app.setAboutPanelOptions).toHaveBeenLastCalledWith({ applicationName: visible });
      expect(native.app.getName()).toBe(internal);
      expect(native.app.setName).not.toHaveBeenCalled();
    } finally {
      Object.assign(native.flavor, previousFlavor);
      native.app.isPackaged = false;
      native.menu = undefined;
      Object.defineProperty(process, "platform", platform);
    }
  });
});


it("routes OS and tray Quit through the shared drain and yields only after preparation", () => {
  const shell = new ElectronShell({ smokeTest: false });
  const quit = vi.fn();
  shell.setActions({ quit, syncNow: vi.fn(), checkForUpdates: vi.fn(), installUpdate: vi.fn() });
  const beforeQuit = native.app.on.mock.calls.filter(([event]: [string]) => event === "before-quit").at(-1)[1];
  const event = { preventDefault: vi.fn() };
  beforeQuit(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(1);
  expect(quit).toHaveBeenCalledTimes(1);
  shell.updateTray({ vaults: [], running: false, update: { phase: "idle" } } as DesktopState);
  const menu = native.trays.at(-1).setContextMenu.mock.lastCall[0];
  menu.find((item: { label?: string }) => item.label?.startsWith("Quit ")).click();
  expect(quit).toHaveBeenCalledTimes(2);
  shell.prepareForQuit();
  beforeQuit(event);
  expect(quit).toHaveBeenCalledTimes(2);
  shell.quit();
  expect(native.app.quit).toHaveBeenCalledTimes(1);
  shell.cancelQuit();
  beforeQuit(event);
  expect(quit).toHaveBeenCalledTimes(3);
});


it("retains repeated startup Quit until shutdown wiring and tells composition to stop boot", () => {
  const shell = new ElectronShell({ smokeTest: false });
  const beforeQuit = native.app.on.mock.calls.filter(([event]: [string]) => event === "before-quit").at(-1)[1];
  const event = { preventDefault: vi.fn() };
  beforeQuit(event);
  beforeQuit(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  const quit = vi.fn();
  expect(shell.setActions({ quit, syncNow: vi.fn(), checkForUpdates: vi.fn(), installUpdate: vi.fn() })).toBe(true);
  expect(quit).toHaveBeenCalledTimes(1);
  expect(shell.setActions({ quit, syncNow: vi.fn(), checkForUpdates: vi.fn(), installUpdate: vi.fn() })).toBe(false);
  expect(quit).toHaveBeenCalledTimes(1);
});
