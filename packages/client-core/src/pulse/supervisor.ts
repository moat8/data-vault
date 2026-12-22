import path from "node:path";
import type { VaultBackend, VaultBackendFactory } from "../backend/port.js";
import { AccountAccessSuspendedError, FatalBackendError, type FatalBackendReason } from "../errors.js";
import { type Clock, type CoreEvent, type VaultActivity, systemClock } from "../runtime.js";
import { LocalVaultEnrollment, type EnrollmentStore, type EnrollLocalVaultInput } from "../enroll.js";
import { type ConnectedVault, sanitizeLabel } from "../config.js";
import { resolveLocalPath } from "../vault/paths.js";
import type { LocalVault } from "../types.js";
import type { SyncResult } from "../sync/sync-once.js";
import type { SyncWithVerificationOptions } from "../sync/verify.js";
import { loadState } from "../vault/state.js";
import { PulseCycle, type PulseCycleResult, type PulseLoopOptions, runPulseLoop } from "./loop.js";

/**
 * Runs one pulse loop per connected Vault and exposes what each is doing.
 *
 * This is the object both frontends drive: `moat8 watch` starts it and prints its events;
 * the desktop starts it in the Electron main process and paints the tray from its status.
 * Everything below the supervisor is identical between them.
 */

export interface SupervisedVault {
  vault: LocalVault;
  backend: VaultBackend;
}

export interface VaultStatus {
  label: string;
  vaultId: string;
  path: string;
  activity: VaultActivity;
  /** True while this Vault's loop is running (i.e. the Vault is warm server-side). */
  running: boolean;
  /** True when the server has no pulse endpoint and we are on the interval fallback. */
  degraded: boolean;
  manifestVersion: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  accessSuspension: { reason: string; settingsUrl: string } | null;
  lastResult: SyncResult | null;
  trackedFiles: number;
  /** What the last pass could not fetch — display only, never a per-file record. */
  missingFiles: number;
}

export interface SyncSupervisorOptions {
  onEvent?: (label: string, event: CoreEvent) => void;
  /** Automatic operation finished; status can now read its completed writes. */
  onChanged?: () => void;
  clock?: Clock;
  fallbackIntervalSeconds?: number;
  sync?: Omit<SyncWithVerificationOptions, "onEvent" | "clock" | "signal">;
  /**
   * The park gate, per Device and handed to every loop unchanged — see `PulseLoopOptions.parked`.
   * Omitted (the desktop) means never parked. Every admitted cycle asks the same gate.
   */
  parked?: PulseLoopOptions["parked"];
}

/** What one `syncNow` pass of one Vault came to. */
export interface SyncNowOutcome {
  label: string;
  result: SyncResult | null;
  aborted: boolean;
  /** Admission was refused; no cycle was queued or joined. */
  skipped: boolean;
  skipReason: "busy" | "stopping" | "parked" | null;
  error: string | null;
  /**
   * When the pass failed because the server refused this caller outright — too old, or no longer
   * enrolled — which one: the sentence a person needs next differs (install a current copy, enroll
   * again) and a frontend should not have to find it in `error`'s prose.
   */
  refusal: FatalBackendReason | null;
}

interface Entry extends SupervisedVault {
  activity: VaultActivity;
  degraded: boolean;
  lastError: string | null;
  accessSuspension: { reason: string; settingsUrl: string } | null;
  lastResult: SyncResult | null;
  loop: Promise<void> | null;
  controller: AbortController | null;
  cycle: PulseCycle;
  active: Promise<PulseCycleResult> | null;
  operationController: AbortController | null;
  stopping: Promise<void> | null;
  disconnecting: boolean;
  disconnectTask: Promise<void> | null;
}

interface PendingEnrollment {
  input: EnrollLocalVaultInput;
  folder: string;
  operation: LocalVaultEnrollment;
  task: Promise<ConnectedVault> | null;
}

export class SyncSupervisor {
  private readonly entries = new Map<string, Entry>();
  private readonly options: SyncSupervisorOptions;
  private readonly clock: Clock;
  /** True between `start()` and `stop()`. Governs whether `connect()` starts a loop. */
  private running = false;
  private stopping: Promise<void> | null = null;
  private accepting = true;
  private readonly enrollments = new Map<string, PendingEnrollment>();

  constructor(options: SyncSupervisorOptions = {}) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
  }

  /** Check before synchronous adapter preparation (such as reclaiming an existing folder). */
  assertAccepting(): void {
    if (!this.accepting || this.stopping) throw new Error("Vault supervisor is stopping");
  }

  add(entry: SupervisedVault): void {
    this.assertAccepting();
    this.assertAvailable(entry.vault.label, entry.vault.path);
    this.addEntry(entry);
  }

  private addEntry(entry: SupervisedVault): void {
    this.entries.set(entry.vault.label, {
      ...entry,
      activity: "idle",
      degraded: false,
      lastError: null,
      accessSuspension: null,
      lastResult: null,
      loop: null,
      controller: null,
      cycle: new PulseCycle(entry.backend, entry.vault),
      active: null,
      operationController: null,
      stopping: null,
      disconnecting: false,
      disconnectTask: null,
    });
  }

  get hasPendingEnrollments(): boolean { return this.enrollments.size > 0; }

  /** Reserve before redeem; accepted enrollment persists even after stop closes admission. */
  async enroll(factory: VaultBackendFactory, input: EnrollLocalVaultInput, store: EnrollmentStore): Promise<ConnectedVault> {
    const previous = this.enrollments.get(input.setupCode);
    if (this.stopping || (!this.accepting && !previous)) throw new Error("Enrollment admission is closed: Vault supervisor is stopping");
    if (previous?.task) throw new Error("This Vault is already being connected");
    const target = { ...input, label: sanitizeLabel(input.label), localPath: path.resolve(input.localPath) };
    if (previous && (previous.input.client.id !== input.client.id || previous.input.baseUrl !== input.baseUrl)) {
      throw new Error("This accepted enrollment belongs to another install or server");
    }
    this.assertAvailable(target.label, target.localPath, previous);
    for (const vault of store.current()) this.assertDifferent(target.label, target.localPath, vault.label, vault.localPath);
    const pending: PendingEnrollment = previous ?? { input: target, folder: resolveLocalPath(target.localPath), operation: new LocalVaultEnrollment(factory, store), task: null };
    pending.input = target;
    pending.folder = resolveLocalPath(target.localPath);
    this.enrollments.set(input.setupCode, pending);
    pending.task = pending.operation.run(target, pending.folder).then(result => {
      const { deviceToken, ...connection } = result;
      this.addEntry({
        vault: { label: connection.label, path: connection.localPath, vaultId: connection.vaultId },
        backend: pending.operation.factory.connect({ baseUrl: target.baseUrl, token: deviceToken, vaultId: connection.vaultId,
          client: target.client, onEvent: event => this.options.onEvent?.(connection.label, event) }),
      });
      this.enrollments.delete(input.setupCode);
      if (this.running && this.accepting) this.startEntry(this.require(connection.label));
      return connection;
    }).catch((error: unknown) => {
      pending.operation.error = error instanceof Error ? error : new Error(String(error));
      if (!pending.operation.redeemed) this.enrollments.delete(input.setupCode);
      throw error;
    }).finally(() => { pending.task = null; });
    return pending.task;
  }

  private assertDifferent(label: string, localPath: string, otherLabel: string, otherPath: string): void {
    if (label.toLowerCase() === otherLabel.toLowerCase()) throw new Error(`A Vault called "${label}" is already connected or being connected.`);
    if (resolveLocalPath(localPath) === resolveLocalPath(otherPath)) throw new Error("This folder is already connected or being connected to a Vault.");
  }

  private assertAvailable(label: string, localPath: string, own?: PendingEnrollment): void {
    for (const entry of this.entries.values()) this.assertDifferent(label, localPath, entry.vault.label, entry.vault.path);
    for (const pending of this.enrollments.values()) {
      if (pending === own) continue;
      this.assertDifferent(label, localPath, pending.input.label, pending.folder);
    }
  }

  /**
   * Add a Vault and, if the supervisor is already running, bring just its loop up — without
   * touching any other Vault's loop. Before `start()` this behaves exactly like `add()`;
   * the later `start()` brings it up with the rest.
   */
  connect(entry: SupervisedVault): void {
    this.add(entry);
    if (this.running) {
      const added = this.entries.get(entry.vault.label);
      if (added) this.startEntry(added);
    }
  }

  /**
   * Drain just this Vault and its credential/config cleanup before releasing its reservation.
   * Repeated disconnect and global stop join that lifetime; other Vaults keep running.
   */
  disconnect(label: string, cleanup?: () => Promise<void>): Promise<void> {
    const entry = this.entries.get(label);
    if (!entry) return Promise.resolve();
    if (entry.disconnectTask) return entry.disconnectTask;
    if (cleanup && (this.stopping || (!this.accepting && !entry.disconnecting))) return Promise.reject(new Error("Vault supervisor is stopping"));
    entry.disconnecting = true;
    entry.disconnectTask = this.stopEntry(entry).then(async () => {
      await cleanup?.();
      if (this.entries.get(label) === entry) this.entries.delete(label);
    }).finally(() => { entry.disconnectTask = null; });
    return entry.disconnectTask;
  }

  get labels(): string[] {
    return [...this.entries.keys()];
  }

  /** Start every Vault's pulse loop. Returns immediately; loops run until `stop()`. */
  start(): void {
    if (this.stopping) throw new Error("Vault supervisor is stopping");
    if (this.enrollments.size > 0 && !this.accepting) throw new Error("Enrollment is incomplete; retry saving it before restarting");
    this.accepting = true;
    this.running = true;
    for (const entry of this.entries.values()) {
      this.startEntry(entry);
    }
  }

  /**
   * Resolves once every running loop has ended **on its own**.
   *
   * A pulse loop normally never ends, so this settles only when the server has refused every Vault
   * outright — a version floor, a Device that is no longer enrolled. It is what lets a foreground
   * `watch` exit instead of holding a terminal open over supervision that will never do anything
   * again. It never resolves for a healthy install, which is why callers race it
   * against their own stop signal rather than awaiting it alone.
   */
  async settled(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => entry.disconnectTask ?? entry.stopping ?? entry.loop ?? entry.active ?? Promise.resolve()));
  }

  /** Ask every loop to stop and wait for them to finish their current step. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.running = false;
    this.accepting = false;
    this.stopping = Promise.allSettled([
      ...[...this.entries.values()].map((entry) => entry.disconnectTask ?? this.stopEntry(entry)),
      ...[...this.enrollments.values()].map(pending => pending.task?.catch(() => undefined)),
    ]).then(results => {
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      const incomplete = [...this.enrollments.values()].find(pending => pending.operation.redeemed);
      if (incomplete) throw new Error(`Cannot stop with incomplete enrollment: ${incomplete.operation.error?.message ?? "credentials have not been saved"}`);
    }).finally(() => { this.stopping = null; });
    return this.stopping;
  }

  /** Bring one entry's loop up. No-op if it already has a loop (keeps `start()` idempotent). */
  private startEntry(entry: Entry): void {
    if (entry.loop || entry.stopping || entry.disconnecting) return;
    const controller = new AbortController();
    entry.controller = controller;
    entry.activity = "pulsing";

    const loopOptions: PulseLoopOptions = {
      ...(this.options.onChanged ? { onChanged: this.options.onChanged } : {}),
      signal: controller.signal,
      clock: this.clock,
      onEvent: (event) => this.handleEvent(entry, event),
      onSynced: (result) => {
        entry.lastResult = result;
      },
    };
    if (this.options.fallbackIntervalSeconds !== undefined) {
      loopOptions.fallbackIntervalSeconds = this.options.fallbackIntervalSeconds;
    }
    if (this.options.sync !== undefined) loopOptions.sync = this.options.sync;
    if (this.options.parked !== undefined) loopOptions.parked = this.options.parked;

    entry.loop = runPulseLoop(entry.backend, entry.vault, loopOptions, (options) => this.runEntryCycle(entry, options)).catch((error: unknown) => {
      // A loop must not be able to take the whole supervisor down with it.
      entry.activity = "error";
      entry.lastError = describe(error);
      this.options.onEvent?.(entry.vault.label, {
        type: "error",
        message: entry.lastError,
        retryable: false,
      });
    });
  }

  /** Ask one entry's loop to stop and wait for it to finish its current step. */
  private stopEntry(entry: Entry): Promise<void> {
    if (entry.stopping) return entry.stopping;
    entry.controller?.abort();
    entry.operationController?.abort();
    entry.stopping = Promise.allSettled([entry.loop, entry.active]).then(() => {
      entry.loop = null;
      entry.controller = null;
      entry.activity = "idle";
    }).finally(() => { entry.stopping = null; });
    return entry.stopping;
  }

  /** The active promise covers admission, lock acquisition, requests and completed atomic writes. */
  private runEntryCycle(entry: Entry, options: PulseLoopOptions): Promise<PulseCycleResult> {
    if (!this.accepting || this.stopping || entry.stopping || entry.disconnecting || entry.active) {
      return Promise.resolve({
        result: null, aborted: false, skipped: "busy",
        waitSeconds: this.options.fallbackIntervalSeconds ?? 300,
      });
    }
    const controller = new AbortController();
    entry.operationController = controller;
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const active = entry.cycle.run({ ...options, signal }).finally(() => {
      if (entry.active === active) {
        entry.active = null;
        entry.operationController = null;
      }
    });
    entry.active = active;
    return active;
  }

  /**
   * Request the ordinary pulse/update cycle now, without joining or queuing busy work.
   */
  async syncNow(
    selector?: string | undefined,
    overrides: Omit<SyncWithVerificationOptions, "onEvent" | "clock"> = {},
  ): Promise<SyncNowOutcome[]> {
    const targets = selector ? [this.require(selector)] : [...this.entries.values()];
    return Promise.all(targets.map(async (entry): Promise<SyncNowOutcome> => {
      if (!this.accepting || this.stopping || entry.stopping || entry.disconnecting || entry.active) {
        return { label: entry.vault.label, result: null, aborted: false, skipped: true,
          skipReason: !this.accepting || this.stopping || entry.stopping || entry.disconnecting ? "stopping" : "busy",
          error: null, refusal: null };
      }
      try {
        const outcome = await this.runEntryCycle(entry, {
          sync: { ...this.options.sync, ...overrides },
          ...(overrides.signal ? { signal: overrides.signal } : {}),
          clock: this.clock,
          onEvent: (event) => this.handleEvent(entry, event),
          ...(this.options.parked ? { parked: this.options.parked } : {}),
          ...(this.options.fallbackIntervalSeconds !== undefined ? { fallbackIntervalSeconds: this.options.fallbackIntervalSeconds } : {}),
        });
        if (outcome.result) entry.lastResult = outcome.result;
        if (!outcome.skipped && !outcome.aborted) {
          entry.lastError = null;
          entry.accessSuspension = null;
        }
        return { label: entry.vault.label, result: outcome.result, aborted: outcome.aborted, skipped: outcome.skipped !== null,
          skipReason: outcome.skipped, error: null, refusal: null };
      } catch (error) {
        if (entry.stopping || entry.disconnecting || overrides.signal?.aborted) {
          return { label: entry.vault.label, result: null, aborted: true, skipped: false, skipReason: null, error: null, refusal: null };
        } else if (error instanceof AccountAccessSuspendedError) {
          this.handleEvent(entry, { type: "access:suspended", reason: error.reason, settingsUrl: error.settingsUrl });
          return { label: entry.vault.label, result: null, aborted: false, skipped: false, skipReason: null, error: error.message, refusal: null };
        } else {
          entry.accessSuspension = null;
          entry.lastError = describe(error);
          return {
            label: entry.vault.label,
            result: null,
            aborted: false,
            skipped: false,
            skipReason: null,
            error: entry.lastError,
            refusal: error instanceof FatalBackendError ? error.reason : null,
          };
        }
      } finally {
        entry.activity = entry.stopping || entry.disconnecting ? "idle" : entry.accessSuspension ? "suspended" : entry.lastError ? "error" : entry.loop ? "pulsing" : "idle";
        this.options.onChanged?.();
      }
    }));
  }

  /** Per-Vault status, including counts read back from each Local Vault's state file. */
  async status(): Promise<VaultStatus[]> {
    const statuses: VaultStatus[] = [];
    for (const entry of this.entries.values()) {
      const state = await loadState(entry.vault.path);
      statuses.push({
        label: entry.vault.label,
        vaultId: entry.vault.vaultId,
        path: entry.vault.path,
        activity: entry.activity,
        running: Boolean(entry.loop),
        degraded: entry.degraded,
        manifestVersion: state.manifestVersion,
        lastSyncAt: state.lastSyncAt,
        lastError: entry.lastError,
        accessSuspension: entry.accessSuspension,
        lastResult: entry.lastResult,
        trackedFiles: Object.keys(state.files).length,
        missingFiles: state.missing.length,
      });
    }
    return statuses;
  }

  private require(label: string): Entry {
    const entry = this.entries.get(label);
    if (!entry) {
      throw new Error(`no connected Vault called "${label}" — see \`moat8 list\``);
    }
    return entry;
  }

  private handleEvent(entry: Entry, event: CoreEvent): void {
    switch (event.type) {
      case "access:suspended":
        entry.activity = "suspended";
        entry.accessSuspension = { reason: event.reason, settingsUrl: event.settingsUrl };
        entry.lastError = null;
        break;
      case "access:restored":
        entry.activity = "pulsing";
        entry.accessSuspension = null;
        break;
      case "sync:start":
        entry.activity = "syncing";
        break;
      case "sync:done":
        entry.activity = entry.loop ? "pulsing" : "idle";
        entry.accessSuspension = null;
        entry.lastResult = event.result;
        entry.lastError = null;
        break;
      case "pulse:sent":
        entry.activity = "pulsing";
        break;
      case "pulse:degraded":
        entry.degraded = true;
        break;
      case "pulse:restored":
        entry.degraded = false;
        break;
      case "pulse:stopped":
        // A refusal already set `error`, and it outranks "the loop is no longer running".
        if (entry.activity !== "error" && entry.activity !== "suspended") entry.activity = "idle";
        break;
      case "client:too-old":
      case "device:unenrolled":
        // The loop is over, not resting. `idle` would be a lie a tray icon tells for days, so
        // these land as the Vault's standing error and the reason is what a frontend paints.
        entry.activity = "error";
        entry.accessSuspension = null;
        entry.lastError = event.message;
        break;
      case "error":
        entry.activity = "error";
        entry.accessSuspension = null;
        entry.lastError = event.message;
        break;
      default:
        break;
    }
    this.options.onEvent?.(entry.vault.label, event);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
