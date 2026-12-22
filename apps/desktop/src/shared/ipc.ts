import type { VaultActivity } from "@moat8/client-core";
import type { ThemeChoice } from "../main/store.js";
import type { LogLevel } from "../main/logger.js";

/**
 * The one typed contract between the Electron shell and the UI.
 *
 * The interface used to be hand-declared in three places and typed in none: the main
 * process' handlers, the preload bridge, and the renderer's state literal. This file is the
 * single source of truth — main and preload both check themselves against it.
 *
 * Types only, on purpose. Preload runs in a `sandbox: true` context, so nothing here may
 * enter its bundle at runtime: no zod, no enums-as-values, no runtime constants. Every import
 * of this module is an `import type`, which `verbatimModuleSyntax` erases entirely.
 */

/** The two-armed reply almost every mutating call returns: it worked, or it didn't and says why. */
export type Result<T = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; message: string };

/** One connected Vault, flattened to exactly what the renderer paints. */
export interface DesktopVaultState {
  label: string;
  path: string;
  activity: VaultActivity;
  degraded: boolean;
  lastSyncAt: string | null;
  manifestVersion: string | null;
  trackedFiles: number;
  /** What the last pass could not fetch. Display only — no per-file record survives a pass. */
  missingFiles: number;
  lastError: string | null;
  accessSuspension?: { reason: string; settingsUrl: string } | null;
  /**
   * Whether the agent prompt for this Vault has ever been copied. Drives one thing: the `+ Agent`
   * button is accented until it has, then plain — an invitation that stops shouting once taken.
   *
   * Pushed rather than kept in the renderer so it survives a restart and has one owner
   * (`settings.json`). It is per-Vault, not per-install: a second folder connected months later
   * deserves the same nudge the first one got.
   */
  agentPromptCopied: boolean;
}

/**
 * How far the app acts on a newer Release on its own — a per-Device preference in `settings.json`,
 * a monotonic ladder with default `install`. `notify` only checks and tells; `download`
 * also fetches but never installs while running; `install` also applies in-session once the user is
 * disengaged. Defined here, once, so `main` and `renderer` share one source; `store.ts` imports it.
 */
export type UpdateMode = "notify" | "download" | "install";

/**
 * The self-update surface, flattened from the updater's `UpdateStatus` discriminated union into
 * the one shape the UI paints. `blocking` is the kill-switch verdict (below `minSupportedVersion`);
 * `message` carries the policy's optional note when blocking, or an error's text on `phase: "error"`.
 *
 * `up-to-date` is the manual Check's "no newer Release" reply — shown only inline in the
 * Settings panel, never as an ambient banner. The three byte counts carry the download indicator's
 * raw numbers across IPC (formatting lives in `renderer/format.ts`): `sizeBytes` is the whole
 * Release package's weight on `available` (from `info.files[0].size`); `transferredBytes` /
 * `totalBytes` are the live download progress. All null when there is nothing to weigh.
 */
export interface UpdateState {
  phase: "idle" | "checking" | "available" | "downloading" | "ready" | "up-to-date" | "unavailable" | "error";
  version: string | null;
  percent: number | null;
  blocking: boolean;
  message: string | null;
  sizeBytes: number | null;
  transferredBytes: number | null;
  totalBytes: number | null;
}

/** The whole of what the UI knows: app-wide settings plus one entry per Vault. */
export interface DesktopState {
  version: string;
  baseUrl: string;
  /**
   * Whether the UI may offer server selection. The service separately refuses changes while
   * Vaults are connected or an enrollment still needs saving.
   */
  serverConfigurable: boolean;
  /**
   * Absolute root a Vault lands under when the user names one instead of picking a folder —
   * `~/Moat8Vault` for prod and `~/Moat8Vault-Dev` for dev on macOS; Windows omits
   * `-next`. Source builds append `-source`. Pushed
   * rather than hardcoded in the renderer because the Connect sheet shows the user where their
   * files will be: a literal that guessed wrong would send them looking in the wrong place.
   */
  defaultVaultRoot: string;
  launchAtLogin: boolean;
  theme: ThemeChoice;
  secretsUnprotected: boolean;
  running: boolean;
  lastError: string | null;
  update: UpdateState;
  /** How far the app acts on a newer Release on its own — the Settings Mode picker's current value. */
  updateMode: UpdateMode;
  /**
   * When the last *successful* update check completed (ISO 8601), or null if none has yet. Stamped
   * only on `update-available` / `update-not-available`, never on error; the Settings
   * panel renders it relative ("5 minutes ago") with the absolute time in the title.
   */
  lastUpdateCheckAt: string | null;
  /**
   * Whether the connection is metered, which clamps the effective Mode down to `notify` and asks
   * the UI to explain why. Detection is deferred behind `Network.isMetered()`, whose
   * prod stub returns `false`, so today this is always false — the whole clamp UI is dormant.
   */
  metered: boolean;
  vaults: DesktopVaultState[];
  /**
   * Where the log files are. Shown in Settings and revealed by `app:open-logs`, so a user filing
   * a support request can find the one artifact that says what actually happened.
   */
  logsDir: string;
}

/**
 * Every IPC channel, keyed by name, each with the request it takes and the response it gives.
 * `req` is `void` for calls that pass no argument. Main's `handle` helper and preload's `call`
 * helper are both generic over `keyof Ipc`, so a channel can only be answered or invoked with
 * the shapes named here.
 */
export interface Ipc {
  "app:state": { req: void; res: DesktopState };
  "app:choose-folder": { req: void; res: string | null };
  /** Validate a picked folder before enrolling; `message` is the error to show, or null if fine. */
  "app:check-folder": { req: string; res: { message: string | null } };
  "app:enroll": {
    /**
     * `name` labels the Vault and, when no `folder` is given, becomes its folder under the
     * default root (`DesktopState.defaultVaultRoot`); blank `name` gets a generated one. A `folder`
     * overrides the location and the Vault syncs straight into it.
     */
    req: { setupCode: string; name?: string; folder?: string };
    res: { ok: true; label: string } | { ok: false; message: string; incompleteEnrollment?: boolean };
  };
  "app:sync-now": { req: string | undefined; res: { ok: true } | { ok: false; message: string | null } };
  "app:remove": { req: { label: string }; res: Result };
  "app:open-folder": { req: string; res: void };
  /** Reveal the log directory in the OS file manager — Settings' "Open Logs Folder". */
  "app:open-logs": { req: void; res: void };
  /**
   * Put this Vault's agent prompt on the clipboard and remember that it was taken.
   *
   * The request is the Vault's label, never the text: main composes the prompt from the path in
   * its own config, so what reaches the clipboard cannot be shaped by the page. The renderer
   * shows the same string only because both call `agentPrompt()`.
   */
  "app:copy-agent-prompt": { req: string; res: Result };
  /**
   * Open the dashboard's Source catalog in the browser — the `+ Source` button. Takes no
   * argument: the address is `baseUrl` + the dashboard's own path, and both are main's to know.
   */
  "app:open-account-settings": { req: void; res: void };
  "app:open-source-catalog": { req: void; res: void };
  "app:open-setup-code-page": { req: void; res: void };
  /**
   * The Setup code a dashboard link handed back, taken once: a second take is `null`. Asked for on
   * mount and on every `app:setup-code-arrived` nudge (a push with no payload). Never part of
   * `DesktopState`, which is broadcast on every change.
   */
  "app:take-setup-code": { req: void; res: SetupCodeHandBack | null };
  /**
   * The renderer's own line in the main log. The window is a separate process with its own
   * console that nobody sees, so its uncaught errors would otherwise leave no trace at all;
   * this is how they reach the same file as everything else.
   */
  "app:ui-log": {
    req: { level: LogLevel; message: string; fields?: Record<string, unknown> };
    res: void;
  };
  "app:set-base-url": { req: string; res: Result };
  "app:set-theme": { req: unknown; res: { ok: true } };
  "app:set-launch-at-login": { req: boolean; res: { ok: true } };
  "app:install-update": { req: void; res: void };
  "app:check-update": { req: void; res: void };
  /** Set the per-Device Update Mode from the Settings picker; persists to `settings.json`. */
  "app:set-update-mode": { req: UpdateMode; res: { ok: true } };
  /**
   * Manually start the full Install flow for the currently-available Release — the `Download &
   * Install` button shown in `notify` (and whenever a metered link clamps the effective mode down
   * to `notify`). One click: download, then install on disengage.
   */
  "app:download-update": { req: undefined; res: void };
}

/**
 * The main→renderer push: `webContents.send("app:state", …)` fires a fresh `DesktopState` on
 * every pulse, and preload's `onState` handler receives exactly this.
 */
export type StatePush = DesktopState;

/**
 * What a dashboard link left for the Connect dialog. `requested` when this app opened the browser for it: the dialog then asks only for
 * the name and the folder, with no code to edit and no way to ask for another. Otherwise the code fills
 * the field, in sight.
 */
export type SetupCodeHandBack = { readonly code: string; readonly requested: boolean };
