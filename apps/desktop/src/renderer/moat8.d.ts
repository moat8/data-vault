import type { DesktopState, Ipc, StatePush, UpdateMode } from "../shared/ipc.js";

/**
 * The typed shape of `window.moat8` — the only I/O the renderer gets, mirroring `preload.ts`
 * name-for-name. Request/response types are pulled from the shared `Ipc` contract so this
 * declaration and the bridge cannot drift.
 */
export interface Moat8Api {
  /** `process.platform` from the main process; "darwin" flips the mac chrome. */
  platform: string;
  /** User-facing product name, independent of the storage profile's internal name. */
  displayName: string;
  getState(): Promise<DesktopState>;
  chooseFolder(): Promise<string | null>;
  checkFolder(folder: string): Promise<Ipc["app:check-folder"]["res"]>;
  enroll(input: Ipc["app:enroll"]["req"]): Promise<Ipc["app:enroll"]["res"]>;
  syncNow(label?: string): Promise<Ipc["app:sync-now"]["res"]>;
  remove(input: Ipc["app:remove"]["req"]): Promise<Ipc["app:remove"]["res"]>;
  openFolder(label: string): Promise<void>;
  /** Reveal the log directory in Finder — Settings' "Open Logs Folder". */
  openLogs(): Promise<void>;
  /** Copy this Vault's agent prompt; main composes it, so the page passes only the label. */
  copyAgentPrompt(label: string): Promise<Ipc["app:copy-agent-prompt"]["res"]>;
  /** Open the dashboard's Source catalog in the browser — the `+ Source` button. */
  openAccountSettings(): Promise<void>;
  openSourceCatalog(): Promise<void>;
  openSetupCodePage(): Promise<void>;
  /** The Setup code a dashboard link handed back, once; `null` when none is waiting. */
  takeSetupCode(): Promise<Ipc["app:take-setup-code"]["res"]>;
  /** Write one line into the main log; the window's own console reaches nobody. */
  logUi(entry: Ipc["app:ui-log"]["req"]): Promise<void>;
  setBaseUrl(baseUrl: string): Promise<Ipc["app:set-base-url"]["res"]>;
  setTheme(theme: "system" | "light" | "dark"): Promise<Ipc["app:set-theme"]["res"]>;
  setLaunchAtLogin(enabled: boolean): Promise<Ipc["app:set-launch-at-login"]["res"]>;
  installUpdate(): Promise<void>;
  checkForUpdates(): Promise<void>;
  setUpdateMode(mode: UpdateMode): Promise<{ ok: true }>;
  downloadUpdate(): Promise<void>;
  onState(handler: (state: StatePush) => void): void;
  /** Fires when main is holding a Setup code; take it with `takeSetupCode`. */
  onSetupCode(handler: () => void): void;
}

declare global {
  interface Window {
    moat8: Moat8Api;
  }
}
