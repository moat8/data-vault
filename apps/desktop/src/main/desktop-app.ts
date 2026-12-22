import os from "node:os";
import { EnrollmentPersistenceError, LocalVaultClaimError, needsRepair } from "@moat8/client-core";
import type { CoreEvent } from "@moat8/client-core";
import { APP_BASE_PATH } from "@moat8/contract";
import type { VaultService } from "./vault-service.js";
import { type DesktopStore, asTheme } from "./store.js";
import type { Shell } from "./shell.js";
import type { Updater, UpdateStatus } from "./updater.js";
import type { Network } from "./network.js";
import {
  effectiveMode,
  installsInSession,
  installsOnQuit,
  wantsAutoDownload,
} from "../shared/update-mode.js";
import { type UpdatePolicy, isBelowFloor } from "./update-policy.js";
import { type Logger, describeError, logCoreEvent, silentLogger } from "./logger.js";
import type { DesktopState, Ipc, SetupCodeHandBack, UpdateMode, UpdateState } from "../shared/ipc.js";
import { agentPrompt } from "../shared/agent-prompt.js";
import { parseEnrollLink } from "./enroll-link.js";

/**
 * Where the dashboard's Source catalog lives under any deployment: `APP_BASE_PATH` is the SPA's
 * mount (the landing page owns `/`) and `/sources/new` is the catalog route, the same page the
 * web's own *Add a source* opens. Only the host in front of it varies, and that comes from the
 * configured server.
 */
const DASHBOARD_SOURCE_CATALOG_PATH = `${APP_BASE_PATH}/sources/new`;
/**
 * The dashboard's page for this app: one choice and *Connect*, which hands the code straight back here.
 * Not the setup wizard: for a Vault
 * already set up, that opened on its finished page and left the person three clicks from a code.
 */
const DASHBOARD_CONNECT_APP_PATH = `${APP_BASE_PATH}/connect`;

/** How long after opening the browser for a code its link still counts as the one the app asked for. */
const BROWSER_WAIT_MS = 15 * 60_000;

/**
 * Everything the desktop app decides, with no Electron in sight (ports & adapters).
 *
 * `VaultService` owns the Vaults; the `Shell` owns the window, tray and OS; this deep module
 * is the orchestration between them. It exposes one plain async method per IPC channel — the
 * composition root wires `ipcMain` straight to these — and it owns the one piece of app-level
 * state the shell used to hold as a module global: `lastError`. Because it names no Electron
 * type, its whole job (error shaping, "notify only while hidden", re-project-and-push after
 * every mutation) is testable against a recording `Shell` fake.
 */
export class DesktopApp {
  private readonly service: VaultService;
  private readonly store: DesktopStore;
  private readonly shell: Shell;
  private readonly updater: Updater;
  /** Answers the one metered question that clamps the effective Update Mode. */
  private readonly network: Network;
  private readonly fetchPolicy: () => Promise<UpdatePolicy | null>;
  /** Whether this build offers server selection. */
  private readonly serverConfigurable: boolean;
  /** Every decision this class makes is narrated here; it also knows where "Open Logs Folder" points. */
  private readonly logger: Logger;
  /** The clock, injected so a test's `lastUpdateCheckAt` stamps are stable (same seam as `logger.ts`). */
  private readonly now: () => number;
  /** This Flavor's link scheme: the only one `receiveEnrollLink` reads a Setup code from. */
  private readonly urlScheme: string;
  /**
   * What a dashboard link left for the window to take. Memory only: the code in it is never in
   * `DesktopState`, the log or the store.
   */
  private pendingHandBack: SetupCodeHandBack | null = null;
  /**
   * Since when a link counts as the one this app asked for: set when it opens the browser for a code,
   * spent by the first link that arrives in the next `BROWSER_WAIT_MS`, or by any Vault connected
   * meanwhile. Any other link shows its code in the dialog.
   */
  private awaitingBrowserSince: number | null = null;
  /**
   * The code that link brought, so the page's *Open the app again* still opens the same dialog — until a
   * Connect succeeds, with any code, or fails with this one. Memory only.
   */
  private requestedCode: string | null = null;
  /** The codes this app redeemed this run, so a link repeating one only brings the window up. Memory only. */
  private readonly redeemed = new Set<string>();
  /** The one owner of the last sync failure — the module global is gone. */
  private lastError: string | null = null;
  /** Only display fields: never retain core's file index, missing paths or lastResult. */
  private vaults: (Omit<DesktopState["vaults"][number], "agentPromptCopied"> & { vaultId: string })[] = [];
  private vaultRefresh: Promise<boolean> | null = null;
  private vaultRevision = 0;
  private updateRevision = 0;
  /**
   * Set by the manual `Download & Install` button: it OR-s onto `installsInSession` so
   * that one Release installs on disengage even in `notify`/metered, without changing the Mode.
   */
  private manualInstallRequested = false;
  private shutdown: Promise<void> | null = null;
  private resumeAfterFailedShutdown = false;
  /**
   * Disarms the pending disengaged-install one-shot armed on `ready`, so re-arming (or a superseding
   * offer) never leaks a second `whenDisengaged` subscription. Null when nothing is armed.
   */
  private cancelDisengage: (() => void) | null = null;
  /**
   * Ready announcements waiting for their owner to step away, by Vault label, each with the
   * disarm that cancels it. Keeping them here is what stops every later `sync:done` arming
   * another one-shot for a Vault that is already queued.
   */
  private readonly armedReady = new Map<string, () => void>();
  /** The flattened self-update projection; the updater's status stream folds into this. */
  private updateState: UpdateState = {
    phase: "idle",
    version: null,
    percent: null,
    blocking: false,
    message: null,
    sizeBytes: null,
    transferredBytes: null,
    totalBytes: null,
  };

  constructor(deps: {
    service: VaultService;
    store: DesktopStore;
    shell: Shell;
    updater: Updater;
    network: Network;
    fetchPolicy: () => Promise<UpdatePolicy | null>;
    /** Defaults to false for installed and source builds alike. */
    serverConfigurable?: boolean;
    /** Defaults to the silent logger, so a test that does not care about lines says nothing. */
    logger?: Logger;
    /** Defaults to `Date.now`; injected only so tests can stamp a fixed time. */
    now?: () => number;
    /** The Flavor's `urlScheme`; injected so the tests need no compiled-in Flavor. */
    urlScheme: string;
  }) {
    this.service = deps.service;
    this.store = deps.store;
    this.shell = deps.shell;
    this.updater = deps.updater;
    this.network = deps.network;
    this.fetchPolicy = deps.fetchPolicy;
    this.serverConfigurable = deps.serverConfigurable ?? false;
    this.logger = deps.logger ?? silentLogger;
    this.now = deps.now ?? Date.now;
    this.urlScheme = deps.urlScheme;
  }

  /**
   * The mode actually acted on right now: the user's chosen Mode, clamped to `notify` on a metered
   * link. Recomputed at each decision from the live prefs + `Network`, never cached — the pure
   * `update-mode.ts` ladder is the only place the truth table lives.
   */
  private effectiveMode(): UpdateMode {
    return effectiveMode(this.store.prefs().updateMode, this.network.isMetered());
  }

  /** Stamp a *successful* check's time in `settings.json` (never on `error`). */
  private async stampChecked(): Promise<void> {
    await this.store.setLastUpdateCheckAt(new Date(this.now()).toISOString());
  }

  /** Fresh Vault data, shared with every other status consumer. */
  async state(): Promise<DesktopState> {
    await this.refreshVaults();
    return this.displayState();
  }

  /** One read in flight; changes during it require one more read, never an event-sized queue. */
  private refreshVaults(changed = false): Promise<boolean> {
    if (changed) {
      this.vaultRevision += 1;
      this.vaults = this.vaults.filter((status) => this.service.hasVault(status.label, status.vaultId, status.path));
    }
    if (this.vaultRefresh) return this.vaultRefresh;
    this.vaultRefresh = (async () => {
      let revision: number;
      let successful = false;
      do {
        revision = this.vaultRevision;
        try {
          const statuses = await this.service.status();
          if (revision !== this.vaultRevision) continue;
          this.vaults = statuses.map((status) => ({
            label: status.label,
            vaultId: status.vaultId,
            path: status.localPath,
            activity: status.activity,
            degraded: status.degraded,
            lastSyncAt: status.lastSyncAt,
            manifestVersion: status.manifestVersion,
            trackedFiles: status.trackedFiles,
            missingFiles: status.missingFiles,
            lastError: status.lastError,
            accessSuspension: status.accessSuspension,
          }));
          successful = true;
        } catch (error) {
          successful = false;
          this.logger.error("could not read Vault status", { error: describeError(error) });
        }
      } while (revision !== this.vaultRevision);
      this.vaultRefresh = null;
      this.pushState();
      return successful;
    })();
    return this.vaultRefresh;
  }

  /** Sending update progress never asks core for state, even before the first read completes. */
  private displayState(): DesktopState {
    const prefs = this.store.prefs();
    return {
      version: this.service.version,
      baseUrl: this.service.baseUrl,
      serverConfigurable: this.serverConfigurable,
      defaultVaultRoot: this.service.defaultVaultRoot,
      launchAtLogin: prefs.launchAtLogin,
      theme: prefs.theme,
      secretsUnprotected: prefs.secretsUnprotected,
      running: this.service.isRunning,
      lastError: this.lastError,
      update: this.updateState,
      updateMode: prefs.updateMode,
      lastUpdateCheckAt: prefs.lastUpdateCheckAt,
      metered: this.network.isMetered(),
      logsDir: this.logger.directory,
      vaults: this.vaults
        .filter((status) => this.service.hasVault(status.label, status.vaultId, status.path))
        .map(({ vaultId, ...status }) => ({
          ...status,
          agentPromptCopied: this.store.agentPromptCopied(status.label),
        })),
    };
  }

  /** Connect a Vault: redeem the code, start the loops, clear any prior error. */
  async connect(input: Ipc["app:enroll"]["req"]): Promise<Ipc["app:enroll"]["res"]> {
    try {
      const label = await this.service.enroll(input);
      if (this.resumeAfterFailedShutdown && !this.shutdown) {
        await this.service.start();
        this.resumeAfterFailedShutdown = false;
      }
      // A Vault from this trip, however its code came: a later link is not the one the app asked for.
      this.awaitingBrowserSince = null;
      this.requestedCode = null;
      this.redeemed.add(input.setupCode);
      this.lastError = null;
      await this.refreshVaults(true);
      return { ok: true, label };
    } catch (error) {
      // The asked-for code failed: its next link brings the field back with it, not a hidden one.
      if (input.setupCode === this.requestedCode) this.requestedCode = null;
      const message =
        error instanceof LocalVaultClaimError
          ? error.reason
          : error instanceof Error
            ? error.message
            : String(error);
      return { ok: false, message, ...(error instanceof EnrollmentPersistenceError ? { incompleteEnrollment: true } : {}) };
    }
  }

  async syncNow(label?: string): Promise<Ipc["app:sync-now"]["res"]> {
    try {
      const outcomes = await this.service.syncNow(label);
      const skipped = outcomes.filter(outcome => outcome.skipped || outcome.aborted);
      if (skipped.length > 0) {
        return { ok: false, message: skipped.map(outcome => `${outcome.label}: ${outcome.aborted
          ? "update cancelled" : outcome.skipReason === "stopping" ? "Vault is stopping — skipped"
          : outcome.skipReason === "parked" ? "updates are parked — skipped" : "an update is already running — skipped"}`).join("; ") };
      }
      this.lastError = null;
      await this.refreshVaults(true);
      return { ok: true };
    } catch (error) {
      await this.reportFailure(error);
      return { ok: false, message: this.lastError };
    }
  }

  async disconnect(input: Ipc["app:remove"]["req"]): Promise<Ipc["app:remove"]["res"]> {
    try {
      if ("purge" in input) throw new Error("Folder purge is no longer supported. Disconnect keeps all files; retry without the old option.");
      await this.service.remove(input.label);
      // An announcement waiting for a quiet moment must not arrive about a Vault that is gone.
      this.armedReady.get(input.label)?.();
      this.armedReady.delete(input.label);
      // A label can be reused by the next Vault connected into the same folder. Leaving the old
      // one's history behind would greet a brand-new Vault with a grey button and no word when
      // its files land.
      await this.store.forgetVault(input.label);
      await this.refreshVaults(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  chooseFolder(): Promise<string | null> {
    return this.shell.chooseFolder();
  }

  /** Validate a picked folder so the dialog can warn before the Setup code is spent. */
  async checkFolder(folder: string): Promise<Ipc["app:check-folder"]["res"]> {
    return { message: this.service.checkFolder(folder) };
  }

  async openFolder(label: string): Promise<void> {
    const folder = this.service.folderFor(label);
    if (folder) this.shell.openPath(folder);
    else this.logger.warn("open folder: no such Vault", { label });
  }

  /** Reveal the log directory — the Settings button, and the first thing to ask a user for. */
  async openLogs(): Promise<void> {
    this.shell.openPath(this.logger.directory);
  }

  /**
   * The `+ Agent` sheet's Copy button: put this Vault's prompt on the clipboard and remember it.
   *
   * The renderer sends a label, never the text. Main looks the folder up in its own config and
   * builds the prompt here, so nothing the page holds can decide what the user pastes into an
   * assistant. Remembering is what drops the button's accent, and it is pushed, not returned —
   * the card repaints from the next state like everything else.
   */
  async copyAgentPrompt(label: string): Promise<Ipc["app:copy-agent-prompt"]["res"]> {
    const folder = this.service.folderFor(label);
    if (!folder) {
      this.logger.warn("copy agent prompt: no such Vault", { label });
      return { ok: false, message: `That Vault is not connected on this ${process.platform === "darwin" ? "Mac" : "computer"}.` };
    }
    this.shell.copyText(agentPrompt(folder));
    await this.store.rememberAgentPromptCopied(label);
    this.pushState();
    return { ok: true };
  }

  /**
   * The `+ Source` button: the dashboard's Source catalog, in the user's browser.
   *
   * Composed from the server the app is actually attached to, never a literal — each Flavor
   * sends its users to its own deployment's dashboard with nothing to change here.
   */
  async openAccountSettings(): Promise<void> {
    this.shell.openExternal(new URL("/app/account", this.service.baseUrl).toString());
  }

  async openSourceCatalog(): Promise<void> {
    const base = this.service.baseUrl.replace(/\/+$/, "");
    this.shell.openExternal(`${base}${DASHBOARD_SOURCE_CATALOG_PATH}`);
  }

  /**
   * The first-run screen's way to a Setup code. It used to say
   * "create a Setup code in the Moat8 dashboard" and link nowhere, so a person who installed the app
   * first had to find the dashboard on their own. It also starts the wait: the first link to arrive in
   * the next `BROWSER_WAIT_MS` is the one it asked for, unless a Vault is connected first.
   */
  async openSetupCodePage(): Promise<void> {
    const base = this.service.baseUrl.replace(/\/+$/, "");
    // The name the page fills in for the new Device; editable there, display only.
    const name = os.hostname().replace(/\.local$/i, "");
    this.awaitingBrowserSince = this.now();
    this.shell.openExternal(`${base}${DASHBOARD_CONNECT_APP_PATH}?name=${encodeURIComponent(name)}&platform=${process.platform}`);
  }

  /**
   * A link arrived on this app's scheme, and the Connect dialog opens for its code; nothing is redeemed
   * until the person presses *Connect*. When the link arrived — `arrivedAt`, which an early link
   * buffered before the app was ready carries from then — within `BROWSER_WAIT_MS` after this app opened
   * the browser, and it is the first to, the code is the one the app asked for: the dialog asks only for
   * the name and the folder. So does the same code arriving again, until a Connect succeeds or fails with
   * it. Any other link — one nobody here asked for, one that came before the app asked or too late, or
   * one after a Vault was connected — shows its code in the field. A code this app already redeemed only brings the window up. Anything
   * that is not our link is ignored, and the link is never logged.
   */
  async receiveEnrollLink(url: string, arrivedAt = this.now()): Promise<void> {
    const log = this.logger.scoped("link");
    const code = parseEnrollLink(url, this.urlScheme);
    if (code === null) {
      log.warn("ignored a link");
      return;
    }
    if (this.redeemed.has(code)) {
      log.info("a Setup code this app already used arrived again");
      this.shell.showWindow();
      return;
    }
    const since = this.awaitingBrowserSince;
    if (since !== null && since <= arrivedAt && arrivedAt < since + BROWSER_WAIT_MS) {
      this.awaitingBrowserSince = null;
      this.requestedCode = code;
    }
    const requested = code === this.requestedCode;
    log.info(requested ? "the Setup code this app asked for arrived" : "a Setup code arrived from the browser");
    this.pendingHandBack = { code, requested };
    this.shell.showWindow();
    this.shell.nudgeSetupCode();
  }

  /** What the link left, handed over once: a second take is `null`. */
  takeSetupCode(): SetupCodeHandBack | null {
    const handBack = this.pendingHandBack;
    this.pendingHandBack = null;
    return handBack;
  }

  /** The renderer's uncaught errors, forwarded so the window's console is not the only witness. */
  logFromUi(entry: Ipc["app:ui-log"]["req"]): void {
    this.logger.scoped("ui")[entry.level](entry.message, entry.fields);
  }

  /** Narrate one `CoreEvent`; the composition root hands the engine's whole stream here. */
  logCoreEvent(label: string, event: CoreEvent): void {
    logCoreEvent(this.logger, label, event);
  }

  async setBaseUrl(baseUrl: string): Promise<Ipc["app:set-base-url"]["res"]> {
    if (!this.serverConfigurable) {
      return { ok: false, message: "The server can't be changed in this build." };
    }
    try {
      await this.service.setBaseUrl(baseUrl);
      await this.refreshVaults(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Persist the theme AND tell the OS/window about it — the orchestration is the point. */
  async setTheme(theme: unknown): Promise<{ ok: true }> {
    const choice = asTheme(theme);
    await this.store.setTheme(choice);
    this.shell.applyTheme(choice);
    this.pushState();
    return { ok: true };
  }

  async setLaunchAtLogin(enabled: boolean): Promise<{ ok: true }> {
    const value = Boolean(enabled);
    await this.store.setLaunchAtLogin(value);
    this.shell.setLoginItem(value);
    this.pushState();
    return { ok: true };
  }

  /**
   * A core event repaints the surfaces; an error also becomes the app's `lastError`, and a sync
   * that leaves nothing outstanding is the moment a Vault becomes worth telling the user about.
   *
   * The label used to be dropped here even though the composition root has it, which is exactly
   * the piece a per-Vault announcement needs.
   *
   * Two of them do more than repaint, because they mean a Vault has **stopped** and will not
   * resume on its own:
   *
   * - `client:too-old` raises the blocking update prompt. The `policy.json` floor only nags — below `minSupportedVersion` the banner
   *   waits for a click and Sync keeps running — so the *server's* refusal is what enforces. The
   *   updater is asked to look now rather than at its next poll, since the thing the person is
   *   being told to do is exactly what a check would offer them.
   * - `device:unenrolled` is not an update at all; it is the app's standing error, and the Vault's
   *   own card carries the same sentence from the supervisor.
   */
  handleCoreEvent(label: string, event: CoreEvent): void {
    if (event.type === "client:too-old") {
      this.updateRevision += 1;
      this.logger.scoped("update").error("the server refused this client's version", {
        current: this.service.version,
        minimumVersion: event.minimumVersion,
      });
      this.updateState = { ...this.updateState, blocking: true, message: event.message };
      this.updater.checkNow();
      this.handleChanged();
      return;
    }
    if (event.type === "device:unenrolled") this.lastError = event.message;
    if (event.type === "error") this.lastError = event.message;
    if (
      event.type === "access:suspended" ||
      event.type === "access:restored" ||
      event.type === "sync:done" ||
      event.type === "sync:start" ||
      event.type === "pulse:sent" ||
      event.type === "pulse:stopped" ||
      event.type === "pulse:degraded" ||
      event.type === "pulse:restored" ||
      event.type === "device:unenrolled" ||
      event.type === "error"
    ) {
      this.handleChanged();
    }
    // Nothing outstanding is the verification loop's own test, not a second one kept here: no path
    // the Buffer could not hand over and no fault another pass would fix. An aborted
    // pass says nothing about the folder either way.
    if (event.type === "sync:done" && !event.result.aborted && !needsRepair(event.result)) {
      void this.announceReady(label);
    }
  }

  /**
   * "Everything has arrived" — once per Vault, ever, and delivered when the user is not there.
   *
   * The condition itself is not an event: the pulse loop syncs forever, so from the first
   * complete pass onwards every `sync:done` satisfies it. The stored label is what makes this
   * happen once, and `armedReady` is what stops a second `sync:done` arming a second one.
   *
   * "Not there" is `whenDisengaged`, not "the window is closed". On macOS a window sitting behind
   * a browser — or merely minimized — is still `isVisible()`, so the strict reading withheld the
   * announcement from exactly the person it is for: someone who wandered off mid-sync. The one
   * case `whenDisengaged` cannot serve is a tray-only app with no window at all, where there is
   * nothing to disengage *from*; that is already as away as it gets, so it is sent at once.
   *
   * Emptiness is not readiness: a Vault with no Sources yet syncs to completion with nothing in
   * it, and "your folder is ready" over an empty folder is a lie the very first notification
   * cannot afford.
   */
  private async announceReady(label: string): Promise<void> {
    if (this.store.vaultReadyAnnounced(label) || this.armedReady.has(label)) return;
    // Claimed before the first await: a second `sync:done` landing while this one reads the status
    // must find the slot taken, or both go on to notify.
    const claim = (): void => {};
    this.armedReady.set(label, claim);
    const status = await this.readyStatus(label);
    // A disconnect during that await has already released the claim; the Vault is gone.
    if (this.armedReady.get(label) !== claim) return;
    if (!status) {
      this.armedReady.delete(label);
      return;
    }
    if (!this.shell.isWindowVisible()) {
      await this.deliverReady(label);
      return;
    }
    this.logger.info("vault ready — holding until the user steps away", {
      label,
      files: status.trackedFiles,
    });
    let fired = false;
    const cancel = this.shell.whenDisengaged(() => {
      fired = true;
      void this.deliverReady(label);
    });
    // A minimized window fires at once, inside the call: the delivery already owns the slot.
    if (!fired) this.armedReady.set(label, cancel);
  }

  /**
   * Send it, and only then record that it was sent — an announcement armed but never fired (the
   * app quit while its owner sat there) is one the next run should still make.
   *
   * The count is re-read here rather than captured at arming: this can fire hours later, and a
   * number from before lunch is a small lie in the one message that has to be trustworthy. It
   * also re-checks the Vault still exists, since it can be disconnected while armed.
   */
  private async deliverReady(label: string): Promise<void> {
    const claim = this.armedReady.get(label);
    if (!claim) return;
    try {
      if (this.store.vaultReadyAnnounced(label)) return;
      const status = await this.readyStatus(label);
      if (!status || this.armedReady.get(label) !== claim) return;
      const files = status.trackedFiles;
      this.logger.info("vault ready", { label, files });
      this.shell.notifyVaultReady(
        label,
        `${files.toLocaleString("en-US")} ${files === 1 ? "file is" : "files are"} in your folder. ` +
          "Open Moat8 to point an agent at them.",
      );
      await this.store.rememberVaultReadyAnnounced(label);
    } finally {
      // Sent or not, the slot is free again: a delivery that found nothing to announce must not
      // block the next arrival for the rest of the session.
      if (this.armedReady.get(label) === claim) this.armedReady.delete(label);
    }
  }

  /** This Vault's status when it has files to announce; null when it is gone or still empty. */
  private async readyStatus(label: string) {
    if (!(await this.refreshVaults())) return null;
    const status = this.vaults.find((candidate) => candidate.label === label &&
      this.service.hasVault(candidate.label, candidate.vaultId, candidate.path));
    return status && status.trackedFiles > 0 ? status : null;
  }

  /** The config or run-state changed (add/remove, start/stop): just repaint. */
  handleChanged(): void {
    void this.refreshVaults(true);
  }

  /**
   * Fold one updater status transition into `this.updateState` and repaint. The composition root
   * hands this straight to the updater as its `onStatus` callback, so it must be fire-and-forget —
   * hence the inner `async` we `void`: the `ready` branch has to await the Update Policy fetch to
   * decide whether the offer is blocking (below `minSupportedVersion`), but the caller
   * cannot await an event callback.
   */
  handleUpdateStatus(status: UpdateStatus): void {
    const revision = ++this.updateRevision;
    this.cancelDisengage?.();
    this.cancelDisengage = null;
    void (async () => {
      switch (status.phase) {
        case "idle":
        case "checking":
          this.updateState = blankUpdate(status.phase);
          break;
        case "up-to-date":
          // A successful check that found nothing newer: stamp the time and let the
          // Settings panel say "Up to date · checked just now".
          await this.stampChecked();
          if (revision !== this.updateRevision) return;
          this.updateState = blankUpdate("up-to-date");
          break;
        case "available": {
          // A newer Release exists: the check succeeded, so stamp it. The projection always tells
          // the truth (an update IS available, carrying its weight for the "· 92 MB" line); whether
          // we *also* fetch it is the orthogonal question the effective Mode answers. In `notify`
          // (or when metered clamps to it) we surface the button and wait for a manual click.
          await this.stampChecked();
          if (revision !== this.updateRevision) return;
          this.updateState = {
            phase: "available",
            version: status.version,
            percent: null,
            blocking: false,
            message: null,
            sizeBytes: status.sizeBytes,
            transferredBytes: null,
            totalBytes: null,
          };
          if (wantsAutoDownload(this.effectiveMode())) this.updater.startDownload();
          break;
        }
        case "downloading":
          this.updateState = {
            phase: "downloading",
            version: status.version,
            percent: status.percent,
            blocking: false,
            message: null,
            sizeBytes: null,
            transferredBytes: status.transferredBytes,
            totalBytes: status.totalBytes,
          };
          break;
        case "ready": {
          const policy = await this.fetchPolicy();
          if (revision !== this.updateRevision) return;
          const blocking = policy ? isBelowFloor(this.service.version, policy.minSupportedVersion) : false;
          // The kill-switch verdict is the one update decision with no other trace: the policy
          // lives in another repo and can change under us, so record what we actually read.
          this.logger.scoped("update").info("update ready", {
            version: status.version,
            current: this.service.version,
            minSupportedVersion: policy?.minSupportedVersion ?? null,
            blocking,
          });
          this.updateState = {
            phase: "ready",
            version: status.version,
            percent: null,
            blocking,
            message: policy?.message ?? null,
            sizeBytes: null,
            transferredBytes: null,
            totalBytes: null,
          };
          // Below the floor, the kill-switch overrides the Mode entirely:
          // no auto-install, only the blocking notice. Otherwise, `install` (or a one-off manual
          // request) applies the Release the moment the user is safely disengaged from the window —
          // the timer and the focus/blur/hide wiring stay inside the Shell adapter (architecture
          // rule 3). `download` just shows the Restart button and waits.
          if (!blocking && (installsInSession(this.effectiveMode()) || this.manualInstallRequested)) {
            this.cancelDisengage?.();
            this.cancelDisengage = this.shell.whenDisengaged(() => void this.installUpdate());
          }
          break;
        }
        case "unavailable":
          this.updateState = { ...blankUpdate("unavailable"), message: status.message };
          break;
        case "error":
          // Do NOT stamp last-checked: a failed check must not read as a fresh one.
          this.logger.scoped("update").error(status.message);
          this.updateState = {
            phase: "error",
            version: null,
            percent: null,
            blocking: false,
            message: status.message,
            sizeBytes: null,
            transferredBytes: null,
            totalBytes: null,
          };
          break;
      }
      this.pushState();
    })().catch((error: unknown) => {
      this.logger.scoped("update").error("could not update display", { error: describeError(error) });
    });
  }

  /** The tray item and the periodic re-check ask the updater to poll the Feed now. */
  checkForUpdates(): void {
    this.updater.checkNow();
  }

  /**
   * The Settings Mode picker changed. Persist it, then reconcile the updater to the new effective
   * Mode: set `autoInstallOnAppQuit` for it, and if a Release is already sitting `available` and the
   * new Mode wants to auto-download, kick the download now rather than wait for the next check.
   */
  async setUpdateMode(mode: UpdateMode): Promise<Ipc["app:set-update-mode"]["res"]> {
    await this.store.setUpdateMode(mode);
    const effective = this.effectiveMode();
    this.updater.setInstallOnQuit(installsOnQuit(effective));
    if (this.updateState.phase === "available" && wantsAutoDownload(effective)) {
      this.updater.startDownload();
    }
    this.pushState();
    return { ok: true };
  }

  /**
   * The manual `Download & Install` button: one click that runs the full Install flow for
   * the one available Release, regardless of Mode or a metered clamp. It opts this Release into
   * install-on-quit and install-on-disengage (via `manualInstallRequested`, OR-ed onto the Mode's
   * `installsInSession` when `ready` arrives), then starts the download.
   */
  startDownload(): void {
    this.manualInstallRequested = true;
    this.updater.setInstallOnQuit(true);
    this.updater.startDownload();
  }

  /**
   * Install the downloaded Release. First gracefully drain Sync, then relaunch: `service.stop()`
   * awaits `SyncSupervisor.stop()`, which aborts each pulse loop and awaits its `runPulseLoop`
   * promise — so an in-flight Sync's promise is awaited to settle (the abort signal is forwarded
   * into it) before we swap files, and an update can never tear a sync in half.
   */
  installUpdate(): Promise<void> { return this.shutdownFor("install"); }

  quit(): Promise<void> { return this.shutdownFor("quit"); }

  /** A normal or uncertain OS handoff stays owned until proven preparation failure. */
  get isShuttingDown(): boolean { return this.shutdown !== null; }

  private shutdownFor(action: "quit" | "install"): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.cancelDisengage?.();
    this.cancelDisengage = null;
    this.logger.info("quitting — draining Vault work first", { action });
    this.shutdown = this.service.stop().then(() => {
      this.shell.prepareForQuit();
      if (action === "install" || (this.updateState.phase === "ready" &&
          (this.manualInstallRequested || installsOnQuit(this.effectiveMode())))) this.updater.quitAndInstall();
      else this.shell.quit();
    }).catch(async error => {
      // stop() only rejects after every accepted operation has settled.
      this.shell.cancelQuit();
      this.shutdown = null;
      this.resumeAfterFailedShutdown = true;
      try {
        await this.service.start();
        this.resumeAfterFailedShutdown = false;
      } catch { /* Incomplete enrollment stays recoverable through Connect. */ }
      await this.refreshVaults(true);
      await this.reportFailure(error);
    });
    return this.shutdown;
  }

  /**
   * Reconcile the updater to the current effective Mode, then project and push.
   *
   * The composition root (`main.ts`) already calls this once at boot, which is where the boot-time
   * `autoInstallOnAppQuit` (mode-scoped) gets applied — so no new boot call is needed;
   * `refresh()` is the single "apply the Update Mode" entry point. It is also safe to call again
   * after anything that changes the effective Mode (a mode change routes through `setUpdateMode`).
   */
  async refresh(): Promise<void> {
    this.updater.setInstallOnQuit(installsOnQuit(this.effectiveMode()));
    await this.refreshVaults();
  }

  /**
   * Record a failure and, because a tray app is usually invisible, reach the user out-of-band —
   * but only while the window is hidden, so a visible window never double-reports. Then repaint.
   */
  private async reportFailure(error: unknown): Promise<void> {
    this.lastError = describeError(error);
    const hidden = !this.shell.isWindowVisible();
    // `notified` records the branch, not just the failure: "the user was never told" is its own
    // bug, and from the log alone it is otherwise indistinguishable from "no failure happened".
    this.logger.error(this.lastError, { notified: hidden });
    if (hidden) this.shell.notifyFailure(this.lastError);
    this.pushState();
  }

  private pushState(): void {
    const state = this.displayState();
    this.shell.pushState(state);
    this.shell.updateTray(state);
  }
}

/** An `UpdateState` carrying nothing but its phase — the idle/checking/up-to-date placeholders. */
function blankUpdate(phase: "idle" | "checking" | "up-to-date" | "unavailable"): UpdateState {
  return {
    phase,
    version: null,
    percent: null,
    blocking: false,
    message: null,
    sizeBytes: null,
    transferredBytes: null,
    totalBytes: null,
  };
}
