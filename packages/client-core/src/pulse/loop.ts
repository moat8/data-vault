import type { VaultBackend } from "../backend/port.js";
import { AccountAccessSuspendedError, DeviceCleanupRequiredError, FatalBackendError, VaultLockBusyError } from "../errors.js";
import { type Clock, type CoreEvent, type EventSink, silentSink, systemClock } from "../runtime.js";
import type { LocalVault } from "../types.js";
import type { SyncResult } from "../sync/sync-once.js";
import { type SyncWithVerificationOptions, syncWithVerification } from "../sync/verify.js";
import { reconcileInstructions } from "../vault/instructions.js";
import { deleteDeviceData } from "../vault/delete-device-data.js";
import { withVaultLock } from "../vault/lock.js";
import { loadState, updateStateStatus } from "../vault/state.js";

/**
 * The freshness driver.
 *
 * A running Device pulses its Vault every ~45s. The pulse does double duty: it is the
 * **demand signal** that keeps the Vault warm — the server refreshes Sources only for warm
 * Vaults — and it is a cheap **change poll** carrying our Manifest version, so the server
 * can answer "behind / up to date" without any push infrastructure.
 *
 * The loop is written pulse-first but must survive a server that has not deployed the
 * endpoint yet: `pulse` then answers `supported: false` and we degrade to a plain interval
 * sync. We keep pulsing anyway, so the client upgrades itself the day the endpoint ships,
 * with no release.
 *
 * **It survives failures by waiting, and refusals by stopping.** Every fault gets a doubling
 * backoff, because most of them heal; a `FatalBackendError` gets none, because none of them do.
 * That distinction is the whole of what a version floor buys — a client that keeps quietly
 * retrying below the floor has been told to update and has told nobody.
 */

/** Interval between full syncs when the server has no pulse endpoint. */
export const DEFAULT_FALLBACK_INTERVAL_SECONDS = 300;
/** Longest we back off after repeated pulse failures. */
const MAX_ERROR_BACKOFF_SECONDS = 300;

export interface PulseLoopOptions {
  onEvent?: EventSink;
  signal?: AbortSignal;
  clock?: Clock;
  fallbackIntervalSeconds?: number;
  /** Options handed to every Sync the loop runs. */
  sync?: Omit<SyncWithVerificationOptions, "onEvent" | "clock" | "signal">;
  /** Called after every completed Sync pass, for status reporting. */
  onSynced?: (result: SyncResult) => void;
  /** After a tick settles and its writes finish, including errors, refusals and aborts. */
  onChanged?: () => void;
  /**
   * The park gate, asked once per tick **after** the pulse: is this Device forbidden from syncing
   * right now, and why? A reason stops the sync half of the loop and nothing else — the pulse still
   * goes out, so the Vault stays warm and the Device's *Last seen* stays current, which is how a
   * parked Device stays visible rather than reading as a dead one.
   *
   * A function rather than a flag so the verdict is re-read every tick and never latched: the
   * owner switches updates back on, or the operator lowers the floor, and the next tick syncs.
   * Its only caller is the CLI, which parks below the Update Policy's floor with self-update off.
   * Absent — how the desktop passes it — is exactly "never parked". A gate that throws is read as
   * "not parked": a broken gate must never be what stops a Device.
   */
  parked?: () => string | null | Promise<string | null>;
}

/** One ordinary cycle, including its state reads and every service write, owns one lock. */
export interface PulseCycleResult {
  waitSeconds: number;
  result: SyncResult | null;
  aborted: boolean;
  skipped: "busy" | "parked" | null;
}

export class PulseCycle {
  private degraded = false;
  private suspended = false;

  constructor(private readonly backend: VaultBackend, private readonly vault: LocalVault) {}

  async run(options: PulseLoopOptions): Promise<PulseCycleResult> {
    const { backend, vault } = this;
    const emit = options.onEvent ?? silentSink;
    const clock = options.clock ?? systemClock;
    const signal = options.signal;
    const fallbackSeconds = options.fallbackIntervalSeconds ?? DEFAULT_FALLBACK_INTERVAL_SECONDS;
    try {
      return await withVaultLock(vault.path, async () => {
        try {
          let waitSeconds = fallbackSeconds;
          let result: SyncResult | null = null;
          signal?.throwIfAborted();
          const state = await loadState(vault.path);
          // The confirmation for the last pass, if one is waiting. Repeating it is harmless: the server
          // keys on (Device, Manifest version) and updates rather than inserting a second row [T6].
          const pulse = await backend.pulse(
            {
              manifestVersion: state.manifestVersion,
              ...(state.deliveryReport ? { lastSync: state.deliveryReport } : {}),
            },
            { signal },
          );
          if (this.suspended) {
            this.suspended = false;
            emit({ type: "access:restored" });
          }

          signal?.throwIfAborted();
          // After the pulse, never before: the pulse is what keeps a parked Device visible.
          const parked = await askGate(options.parked);
          signal?.throwIfAborted();

          if (!pulse.supported) {
            if (!this.degraded) {
              this.degraded = true;
              emit({
                type: "pulse:degraded",
                intervalSeconds: fallbackSeconds,
                message: `this server has no pulse endpoint yet — syncing every ${fallbackSeconds}s instead`,
              });
            }
            if (parked !== null) emit({ type: "sync:skipped-parked", message: parked });
            else result = await runSync(backend, vault, { emit, clock, signal, options });
            waitSeconds = fallbackSeconds;
          } else {
            if (this.degraded) {
              this.degraded = false;
              emit({ type: "pulse:restored" });
            }
            emit({
              type: "pulse:sent",
              status: pulse.status,
              refresh: pulse.refresh.state,
              intervalSeconds: pulse.pulseIntervalSeconds,
            });

            if (parked !== null) {
              // A parked Device must not claim freshness without acting on this pulse.
              emit({ type: "sync:skipped-parked", message: parked });
            } else if (pulse.status === "behind" || state.cleanupDeferred !== null) {
              // A current server version does not discharge the retained local cleanup confirmation.
              result = await runSync(backend, vault, { emit, clock, signal, options }, pulse.instructionsVersion);
            } else {
              await reconcileInstructions(backend, vault, pulse.instructionsVersion, emit, signal);
              signal?.throwIfAborted();
              await recordIdleReport(vault.path, pulse.manifestVersion, clock);
            }

            waitSeconds =
              pulse.refresh.state === "running" && pulse.retryAfterSeconds !== null
                ? // A refresh is in flight: there is nothing new to fetch until it lands, and
                  // the server told us when to look again.
                  Math.max(pulse.retryAfterSeconds, 1)
                : pulse.pulseIntervalSeconds;
          }

          return { waitSeconds, result, aborted: Boolean(signal?.aborted || result?.aborted), skipped: parked === null ? null : "parked" };
        } catch (error) {
          if (!(error instanceof DeviceCleanupRequiredError)) throw error;
          signal?.throwIfAborted();
          await deleteDeviceData(vault, signal);
          throw new FatalBackendError("This Device was disconnected and its synced local data was deleted", {reason: "enrollment-rejected"});
        }
      });
    } catch (error) {
      if (error instanceof AccountAccessSuspendedError) this.suspended = true;
      if (!(error instanceof VaultLockBusyError)) throw error;
      emit({ type: "sync:skipped-locked", message: error.message });
      return { waitSeconds: fallbackSeconds, result: null, aborted: false, skipped: "busy" };
    }
  }
}

export async function runPulseLoop(
  backend: VaultBackend,
  vault: LocalVault,
  options: PulseLoopOptions = {},
  runCycle?: (options: PulseLoopOptions) => Promise<PulseCycleResult>,
): Promise<void> {
  const emit = options.onEvent ?? silentSink;
  const clock = options.clock ?? systemClock;
  const signal = options.signal;
  const fallbackSeconds = options.fallbackIntervalSeconds ?? DEFAULT_FALLBACK_INTERVAL_SECONDS;
  const cycle = new PulseCycle(backend, vault);
  let consecutiveErrors = 0;
  while (!signal?.aborted) {
    let waitSeconds = fallbackSeconds;
    try {
      const outcome = await (runCycle ? runCycle(options) : cycle.run(options));
      waitSeconds = outcome.waitSeconds;
      consecutiveErrors = 0;
    } catch (error) {
      if (signal?.aborted) break;
      if (error instanceof FatalBackendError) {
        emit(refusalEvent(error));
        break;
      }
      if (error instanceof AccountAccessSuspendedError) {
        consecutiveErrors = 0;
        emit({ type: "access:suspended", reason: error.reason, settingsUrl: error.settingsUrl });
        waitSeconds = error.retryAfterSeconds;
      } else {
        consecutiveErrors += 1;
        emit({ type: "error", message: describe(error), retryable: true });
        waitSeconds = errorBackoffSeconds(consecutiveErrors, fallbackSeconds);
      }
    } finally {
      options.onChanged?.();
    }
    if (signal?.aborted) break;
    await clock.sleep(waitSeconds * 1000, signal);
  }
  emit({ type: "pulse:stopped" });
}

/**
 * Keeps what the pass amounts to, for the next pulse to carry [T6].
 *
 * Skipped when the pass never learned a Manifest version — an aborted first sync has nothing to
 * report *about*, and the server keys the confirmation on that version.
 *
 * ⚠ **Best effort, and deliberately so.** The state file is a cache: a report that cannot be
 * written costs one unreported pass, which the board reads as "not confirmed". Failing the sync
 * over bookkeeping would cost the person their files.
 */
async function recordDeliveryReport(localPath: string, result: SyncResult, clock: Clock): Promise<void> {
  const manifestVersion = result.manifestVersion;
  if (manifestVersion === null) return;
  try {
    await updateStateStatus(localPath, (state) => ({
      lastSyncAt: state.lastSyncAt,
      deliveryReport: {
        manifestVersion,
        listed: result.listed,
        // What this pass put on disk, and what was already there. A file delivered last week and
        // still in place has arrived: a share counting only `written` would read zero on a Vault
        // that is perfectly in sync.
        written: result.downloaded,
        present: result.skipped,
        missing: result.missing.length,
        failed: result.failed,
        tooLarge: result.tooLarge,
        finishedAt: new Date(clock.now()).toISOString(),
      },
    }));
  } catch {
    // See above: a cache that will not write is not a reason to fail a sync.
  }
}


/**
 * The report for a Device that has nothing to sync [T6].
 *
 * Built from what this Vault already tracks rather than from a pass, because there is no pass: the
 * server has just said the Manifest version is ours. Best effort for the same reason as
 * {@link recordDeliveryReport} — a cache that will not write costs one unreported pulse, not a sync.
 */
async function recordIdleReport(localPath: string, manifestVersion: string | null, clock: Clock): Promise<void> {
  try {
    await updateStateStatus(localPath, (state) => {
      // Preserve the report's counts and finish time until the Manifest changes; only freshness
      // advances on an idle check. The small status write must not serialize the file index.
      const lastSyncAt = new Date(clock.now()).toISOString();
      if (manifestVersion === null || state.deliveryReport?.manifestVersion === manifestVersion) {
        return { lastSyncAt, deliveryReport: state.deliveryReport };
      }
      const tracked = Object.keys(state.files).length;
      return {
        lastSyncAt,
        deliveryReport: {
          manifestVersion,
          listed: tracked,
          written: 0,
          present: tracked,
          missing: state.missing.length,
          failed: 0,
          tooLarge: 0,
          finishedAt: lastSyncAt,
        },
      };
    });
  } catch {
    // See recordDeliveryReport.
  }
}

async function runSync(
  backend: VaultBackend,
  vault: LocalVault,
  context: {
    emit: EventSink;
    clock: Clock;
    signal: AbortSignal | undefined;
    options: PulseLoopOptions;
  },
  instructionsVersion?: string,
): Promise<SyncResult> {
  const outcome = await syncWithVerification(backend, vault, {
    ...context.options.sync,
    onEvent: context.emit,
    clock: context.clock,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (!outcome.aborted && !context.signal?.aborted) {
    await reconcileInstructions(backend, vault, instructionsVersion, context.emit, context.signal);
    context.signal?.throwIfAborted();
    await recordDeliveryReport(vault.path, outcome, context.clock);
  }
  context.options.onSynced?.(outcome);
  return outcome;
}

/**
 * The one event that says why this Vault stopped. Total over `FatalBackendReason`, so a third
 * reason cannot be added without deciding what a person is told about it.
 */
function refusalEvent(error: FatalBackendError): CoreEvent {
  return error.reason === "client-too-old"
    ? { type: "client:too-old", minimumVersion: error.minimumVersion, message: error.message }
    : { type: "device:unenrolled", message: error.message };
}

/** The park gate's answer for this tick. No gate, or one that fails, is "not parked". */
async function askGate(gate: PulseLoopOptions["parked"]): Promise<string | null> {
  if (!gate) return null;
  try {
    return await gate();
  } catch {
    return null;
  }
}

function errorBackoffSeconds(consecutiveErrors: number, baseSeconds: number): number {
  const base = Math.max(5, Math.min(baseSeconds, 60));
  return Math.min(base * 2 ** (consecutiveErrors - 1), MAX_ERROR_BACKOFF_SECONDS);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
