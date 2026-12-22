import { contextBridge, ipcRenderer } from "electron";
import type { Ipc, StatePush } from "./shared/ipc.js";
import { FLAVOR } from "./main/flavor.js";

/**
 * The only surface the renderer gets. Everything is an explicit, named call — no `ipcRenderer`
 * and no Node in the page — so a bug in the UI cannot reach the filesystem or the Device
 * tokens.
 *
 * `call` pins each invoke to the channel map: the request and response of every method below
 * are checked against `Ipc`, but the list stays spelled out by name (not a generic loop) so
 * the whole surface the renderer sees is readable in one place.
 */
const call = <K extends keyof Ipc>(channel: K, req: Ipc[K]["req"]): Promise<Ipc[K]["res"]> =>
  ipcRenderer.invoke(channel, req);

contextBridge.exposeInMainWorld("moat8", {
  /** The window chrome differs per OS — on macOS the traffic lights sit inside our top bar. */
  platform: process.platform,
  displayName: FLAVOR.displayName,
  getState: () => call("app:state", undefined),
  chooseFolder: () => call("app:choose-folder", undefined),
  checkFolder: (folder: string) => call("app:check-folder", folder),
  enroll: (input: Ipc["app:enroll"]["req"]) => call("app:enroll", input),
  syncNow: (label?: string) => call("app:sync-now", label),
  // Preserve legacy fields so main can explicitly reject unsupported requests.
  remove: (input: Ipc["app:remove"]["req"]) => call("app:remove", input),
  openFolder: (label: string) => call("app:open-folder", label),
  openLogs: () => call("app:open-logs", undefined),
  copyAgentPrompt: (label: string) => call("app:copy-agent-prompt", label),
  openAccountSettings: () => call("app:open-account-settings", undefined),
  openSourceCatalog: () => call("app:open-source-catalog", undefined),
  openSetupCodePage: () => call("app:open-setup-code-page", undefined),
  takeSetupCode: () => call("app:take-setup-code", undefined),
  logUi: (entry: Ipc["app:ui-log"]["req"]) => call("app:ui-log", entry),
  setBaseUrl: (baseUrl: string) => call("app:set-base-url", baseUrl),
  setTheme: (theme: "system" | "light" | "dark") => call("app:set-theme", theme),
  setLaunchAtLogin: (enabled: boolean) => call("app:set-launch-at-login", enabled),
  installUpdate: () => call("app:install-update", undefined),
  checkForUpdates: () => call("app:check-update", undefined),
  setUpdateMode: (mode: Ipc["app:set-update-mode"]["req"]) => call("app:set-update-mode", mode),
  downloadUpdate: () => call("app:download-update", undefined),
  onState: (handler: (state: StatePush) => void) => {
    ipcRenderer.on("app:state", (_event, state: StatePush) => handler(state));
  },
  onSetupCode: (handler: () => void) => {
    ipcRenderer.on("app:setup-code-arrived", () => handler());
  },
});
