import fsp from "node:fs/promises";
import path from "node:path";
import type { BuildInfo } from "../flavor.js";
import { runningAsSingleExecutable } from "../single-executable.js";
import {
  FIRST_CHECK_DELAY_MS,
  type UpdateDecision,
  type UpdateSettings,
  decideUpdate,
  envDisablesUpdates,
  nextCheckDelay,
} from "./decide.js";
import { type FeedArtifact, currentTargetKey, fetchUpdateFeed, fetchUpdatePolicy } from "./feed.js";
import {
  loadUpdateState,
  recordAttempt,
  recordCheck,
  recordFailure,
  recordSuccess,
  saveUpdateState,
  shouldAttempt,
} from "./state.js";

/**
 * One update check, and the timer that runs it. `decide.ts` is the policy; this is
 * the plumbing around it — fetch, remember, decide, and hand an "apply" to whoever can apply it.
 *
 * **Applying is a seam.** A check that decides "apply" calls `apply` with the version and this
 * platform's artifact, and owns the bookkeeping around it: the back-off is consulted first, the
 * attempt is recorded before the call, and the result lands as a success or a counted failure. An
 * `apply` (`apply.ts`) only has to download, verify, drain and swap, and say how it went. Without
 * one, the decision is recorded and the version on offer is logged, and nothing is attempted.
 */

export interface UpdateLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface ApplyRequest {
  version: string;
  artifact: FeedArtifact;
  /** The Device is below the Update Policy's floor — worth saying in the log. */
  belowFloor: boolean;
  signal?: AbortSignal;
}

/**
 * `busy`: another process holds the swap lock — not a failure of this version, so no rung of the
 * back-off is spent on it. Any other failure is counted against the version, with its reason.
 */
export type ApplyResult = { ok: true } | { ok: false; busy: true } | { ok: false; reason: string };

export type ApplyUpdate = (request: ApplyRequest) => Promise<ApplyResult>;

export type CheckOutcome =
  /** The decision was not "apply". */
  | "none"
  /** "Apply", but the caller gave no applier: recorded, logged, nothing attempted. */
  | "not-attempted"
  /** "Apply", but the back-off holds this version off for now (or for good). */
  | "held-off"
  | "busy"
  | "failed"
  | "applied";

export interface UpdateCheckResult {
  decision: UpdateDecision;
  outcome: CheckOutcome;
}

/** How a check ended without a new binary in place: what it decided and how that went, or its failure. */
export type CheckAttempt =
  | ({ kind: "checked" } & UpdateCheckResult)
  | { kind: "check-failed"; message: string };

export interface UpdateCheckOptions {
  /** This build: its version, and its Flavor row, whose `updateFeedUrl`/`updatePolicyUrl` are read. */
  build: BuildInfo;
  /** `update-state.json` in the Flavor's config dir. */
  stateFile: string;
  settings: () => Promise<UpdateSettings>;
  log: UpdateLog;
  env?: NodeJS.ProcessEnv;
  /** This platform's Feed key; probed (Rosetta included) when absent. */
  target?: string;
  now?: () => number;
  signal?: AbortSignal;
  /** The applier (`createApplier`). Absent: an "apply" decision is only recorded. */
  apply?: ApplyUpdate;
  /** The floor the server named while it refuses this version — see `DecisionInput.serverMinimum`. */
  serverMinimum?: string | null;
}

export async function runUpdateCheck(options: UpdateCheckOptions): Promise<UpdateCheckResult> {
  const now = options.now ?? Date.now;
  const { flavor, version } = options.build;

  // Two files, two hosts, fetched side by side. Neither fetch rejects — every failure is `null` —
  // so a Policy that cannot be read never delays or blocks the Feed, nor the other way round.
  const [feed, policy, settings] = await Promise.all([
    flavor.updateFeedUrl ? fetchUpdateFeed(flavor.updateFeedUrl, options.signal) : null,
    flavor.updatePolicyUrl ? fetchUpdatePolicy(flavor.updatePolicyUrl, options.signal) : null,
    options.settings(),
  ]);
  // A stop reaches the fetches as two failures, which would otherwise be remembered as "no Feed, no
  // floor" — and a parked service restarted mid-check would come back un-parked. A stopped check
  // remembers nothing; it rejects like the fetch it cut short.
  options.signal?.throwIfAborted();

  let state = recordCheck(await loadUpdateState(options.stateFile), now(), { feed, policy });
  const decision = decideUpdate({
    ...settings,
    currentVersion: version,
    feed,
    policy,
    envDisabled: envDisablesUpdates(options.env),
    target: options.target ?? currentTargetKey(),
    serverMinimum: options.serverMinimum ?? null,
  });

  // Every check, not once: a Background service's startup log is long gone when someone asks.
  if (decision.action === "park") options.log.warn(`${flavor.command}: parked — not syncing: ${decision.message}`);

  if (decision.action !== "apply") {
    await save(options.stateFile, state);
    return { decision, outcome: "none" };
  }

  if (!options.apply) {
    options.log.info(`${flavor.command}: ${decision.version} is available (this is ${version})`);
    await save(options.stateFile, state);
    return { decision, outcome: "not-attempted" };
  }

  if (!shouldAttempt(state, decision.version, now())) {
    // Silent: this is the back-off working, and `status` already shows the failure it is waiting out.
    await save(options.stateFile, state);
    return { decision, outcome: "held-off" };
  }

  const beforeAttempt = state;
  state = recordAttempt(state, decision.version, now());
  await save(options.stateFile, state);
  options.log.info(
    `${flavor.command}: updating to ${decision.version}` +
      (decision.belowFloor ? " (this Device is below the minimum supported version)" : ""),
  );

  const result = await options.apply({
    version: decision.version,
    artifact: decision.artifact,
    belowFloor: decision.belowFloor,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (result.ok) {
    await save(options.stateFile, recordSuccess(state));
    return { decision, outcome: "applied" };
  }
  if ("busy" in result) {
    // Nothing was attempted after all: put the attempt back, so a version already waiting out a
    // rung keeps its place on the ladder rather than having the wait restarted.
    await save(options.stateFile, beforeAttempt);
    return { decision, outcome: "busy" };
  }
  if (options.signal?.aborted) {
    // Cut short by a stop — the service shutting down — which says nothing about the version: put
    // the attempt back, and reject like a check stopped midway.
    await save(options.stateFile, beforeAttempt);
    options.signal.throwIfAborted();
  }

  options.log.warn(`${flavor.command}: update to ${decision.version} failed — ${result.reason}`);
  await save(options.stateFile, recordFailure(state, result.reason));
  return { decision, outcome: "failed" };
}

/** Best effort: a state file that will not write costs one extra check, never the service. */
async function save(file: string, state: Parameters<typeof saveUpdateState>[1]): Promise<void> {
  await saveUpdateState(file, state).catch(() => undefined);
}

export interface UpdateChecker {
  /**
   * Check now rather than at the next tick — what a server's `426` asks for. The
   * pending check is brought forward and the cadence carries on from this one. While a check is in
   * flight this does nothing: that check is the one asked for. After `stop()`, nothing.
   */
  checkNow(): void;
  /** Cancel the pending check and abort one in flight. Idempotent. */
  stop(): void;
}

/**
 * The timer `watch` drives: a first check shortly after start, then every hour ±5 minutes.
 * **Never on the Pulse** — the Pulse is a per-Vault demand signal every ~45 s; a check is per Device.
 *
 * Chained `setTimeout`, not `setInterval`, so the jitter is redrawn each cycle and the next check is
 * scheduled only once this one has finished. Every timer is `unref`ed: an update check is never the
 * reason a process stays up. A check that throws is logged by its caller and does not end the schedule.
 */
export function startUpdateChecker(options: {
  check: (signal: AbortSignal) => Promise<unknown>;
  random?: () => number;
  /** How long after start the first check runs. */
  firstDelayMs?: number;
}): UpdateChecker {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;

  const schedule = (delay: number): void => {
    if (controller.signal.aborted) return;
    timer = setTimeout(() => {
      timer = null;
      inFlight = true;
      void options
        .check(controller.signal)
        .catch(() => undefined)
        .then(() => {
          inFlight = false;
          schedule(nextCheckDelay(options.random));
        });
    }, delay);
    timer.unref?.();
  };
  schedule(options.firstDelayMs ?? FIRST_CHECK_DELAY_MS);

  return {
    checkNow(): void {
      if (controller.signal.aborted || inFlight) return;
      if (timer) clearTimeout(timer);
      schedule(0);
    },
    stop(): void {
      controller.abort();
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

export type SelfUpdateTarget =
  | { ok: true; path: string }
  | { ok: false; reason: "not-single-executable" }
  | { ok: false; reason: "not-writable"; path: string };

/**
 * The binary a check may replace, or why there is none. Only a single executable owns
 * `process.execPath` — run from a checkout it is Node itself, somebody else's program. And the swap
 * is a rename beside the target, so the directory must be writable by this user as well as the file;
 * a binary in a root-owned directory could never be replaced, so it never checks.
 */
export async function selfUpdateTarget(
  running: { singleExecutable?: boolean; execPath?: string } = {},
): Promise<SelfUpdateTarget> {
  const single = running.singleExecutable ?? runningAsSingleExecutable();
  if (!single) return { ok: false, reason: "not-single-executable" };
  const binary = path.resolve(running.execPath ?? process.execPath);
  try {
    await fsp.access(path.dirname(binary), fsp.constants.W_OK);
    await fsp.access(binary, fsp.constants.W_OK);
  } catch {
    return { ok: false, reason: "not-writable", path: binary };
  }
  return { ok: true, path: binary };
}
