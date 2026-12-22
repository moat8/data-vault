import { loadInstallConfig } from "@moat8/client-core";
import type { CliContext } from "../context.js";
import { reinstallAdvice } from "../flavor.js";
import { configFile, serverRefusalFile, updateLockFile, updateStateFile } from "../paths.js";
import { createApplier, sweepStaleTemps } from "./apply.js";
import {
  type CheckAttempt,
  type UpdateChecker,
  runUpdateCheck,
  selfUpdateTarget,
  startUpdateChecker,
} from "./check.js";
import {
  type NoUpdateInput,
  type UpdateSettings,
  describeSelfUpdate,
  envDisablesUpdates,
  parkReasonFor,
  whyNoUpdate,
} from "./decide.js";
import type { UpdateHost } from "./host.js";
import { type UpdateState, backOff, loadServerRefusal, loadUpdateState } from "./state.js";
import { isBelowFloor, isNewer } from "./version.js";

/**
 * Self-update as the commands see it: the setting as it stands on disk, the park gate
 * the Pulse loop asks every tick, and the checker `watch` runs. The decisions themselves are
 * `decide.ts`; one check is `check.ts`.
 */

/**
 * `updates` and `pinnedVersion` as the config file says **now** — re-read rather than taken from
 * the config loaded at start, so an owner who edits the file is heard on the next tick or check
 * without a restart. An unreadable file falls back to what this process loaded.
 */
export async function readUpdateSettings(context: CliContext): Promise<UpdateSettings> {
  const config = (await loadInstallConfig(configFile(context.build.flavor))) ?? context.config;
  return { updates: config.updates, pinnedVersion: config.pinnedVersion };
}

/**
 * Is this Device parked, and why — from disk alone: the floor and message the last check remembered,
 * the config as it stands, the environment. The Pulse loop asks it every tick, so it is seeded at
 * start by construction (a restarted service is parked from its first tick) and never latched (an
 * edited config or a lowered floor un-parks on the next one). `status` asks the same question.
 */
export async function parkReason(context: CliContext): Promise<string | null> {
  const [state, settings] = await Promise.all([
    loadUpdateState(updateStateFile(context.build.flavor)),
    readUpdateSettings(context),
  ]);
  return parkedBy(context, state, settings);
}

function parkedBy(context: CliContext, state: UpdateState, settings: UpdateSettings): string | null {
  return parkReasonFor({
    ...settings,
    currentVersion: context.build.version,
    minSupportedVersion: state.minSupportedVersion,
    policyMessage: state.policyMessage,
    envDisabled: envDisablesUpdates(),
  });
}

/**
 * Why the server's refusal is not being healed (`whyNoUpdate`), with the setting and the update
 * state as they stand on disk after the check — the same two reads `status` makes.
 */
export async function explainNoUpdate(
  context: CliContext,
  attempt: NoUpdateInput["attempt"],
): Promise<string> {
  const [state, settings] = await Promise.all([
    loadUpdateState(updateStateFile(context.build.flavor)),
    readUpdateSettings(context),
  ]);
  return whyNoUpdate({
    ...settings,
    envDisabled: envDisablesUpdates(),
    attempt,
    currentVersion: context.build.version,
    state,
    flavor: context.build.flavor,
  });
}

/**
 * The update section of `status`, from disk alone — the command's promise is that it works on a
 * plane, and the Background service has already read the Feed and the Policy within the last six
 * hours. The setting, the last check, what is on offer, a remembered failure and when it is retried,
 * and whether the Device is parked and why — said in those words, not as versions to compare.
 */
export async function describeUpdates(context: CliContext): Promise<string[]> {
  const { flavor, version } = context.build;
  const [state, settings, target, refusal] = await Promise.all([
    loadUpdateState(updateStateFile(flavor)),
    readUpdateSettings(context),
    selfUpdateTarget(),
    loadServerRefusal(serverRefusalFile(flavor)),
  ]);
  const parked = parkedBy(context, state, settings);

  const lines = [`updates:     ${describeSelfUpdate({ ...settings, envDisabled: envDisablesUpdates() })}`];
  if (!target.ok) {
    lines.push(
      target.reason === "not-writable"
        ? `  this copy:  cannot update itself — ${target.path} is not writable by this user`
        : "  this copy:  never updates itself — not a single executable (a source run)",
    );
  }
  lines.push(`  last check: ${state.lastCheckedAt === null ? "never" : iso(state.lastCheckedAt)}`);
  if (state.lastCheckedAt !== null) {
    if (state.latestVersion === null) {
      lines.push("  latest:     unknown — the Update Feed could not be read at the last check");
    } else if (isNewer(state.latestVersion, version)) {
      lines.push(`  on offer:   ${state.latestVersion}`);
    } else {
      lines.push(`  latest:     ${state.latestVersion} — this copy is current`);
    }
  }
  if (state.lastError !== null) {
    const retry = backOff(state);
    lines.push(
      `  last error: ${state.lastAttemptedVersion ?? "an update"} — ${state.lastError}` +
        (retry.kind === "waiting"
          ? ` (tried ${state.attempts}×; next try after ${iso(retry.until)})`
          : retry.kind === "abandoned"
            ? ` (tried ${state.attempts}×; given up until a different Release is published)`
            : ""),
    );
  }
  if (parked !== null) {
    lines.push(`  PARKED — not syncing: ${parked}`);
  } else if (state.minSupportedVersion !== null && isBelowFloor(version, state.minSupportedVersion)) {
    // Not parked means self-update is on — but only a copy that can replace itself will act on it.
    lines.push(
      `  below the minimum supported version (${state.minSupportedVersion}) — ` +
        (target.ok
          ? "the next check tries to update this Device"
          : reinstallAdvice(flavor)),
    );
  }
  // A record about another version is stale: whatever refused it, this copy has not been refused yet.
  if (refusal !== null && refusal.version === version) {
    lines.push(
      `  REFUSED by the server since ${iso(refusal.at)} — ` +
        (refusal.minimumVersion === null ? "it needs a newer version" : `it needs ${refusal.minimumVersion} or newer`) +
        "; not syncing",
    );
    lines.push(`  no update:  ${refusal.reason ?? "not known yet — an update check is under way"}`);
  }
  return lines;
}

function iso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/** What `watch` lends self-update: the machine, and its own safe boundary. */
export interface SelfUpdateOptions {
  host: UpdateHost;
  /** Bring the service to its safe boundary — every Vault stopped, state saved, locks released. */
  drain: () => Promise<void>;
  /** The drain happened but no swap followed: start syncing again. */
  resume: () => void;
  /** A new binary is in place: the service exits so its manager starts it. */
  applied: (version: string) => void;
  /** A check finished and no new binary is in place — what it decided and how that went, or why it failed. */
  checked?: (attempt: CheckAttempt) => void;
  /**
   * The floor the server named, while it is refusing this version — asked at each
   * check, so a Release still below it is not applied only to be refused again.
   */
  serverMinimum?: () => string | null;
}

/**
 * Start checking for updates, and applying them, if this copy may: a single executable at a path it
 * can write (`selfUpdateTarget`). A source run says nothing — it is how the tests and a developer run
 * the CLI, and it never updates itself; a real install in a directory it cannot write says so once,
 * since that one is a mistake someone can fix. Returns `null` when nothing was started.
 *
 * A copy that may update first sweeps its own stale temps from beside the binary. Only the Background
 * service applies (`host.underService()`): a `watch` typed by hand still checks, parks
 * and says what is on offer, but after exit 11 nothing would start it again. There a check that
 * decides "apply" hands it to the applier (`apply.ts`), which drains through `options.drain` only
 * once the new binary is verified; a swap that then fails hands syncing back through `resume`, and
 * one that lands is `applied`.
 */
export async function startSelfUpdate(context: CliContext, options: SelfUpdateOptions): Promise<UpdateChecker | null> {
  const { flavor } = context.build;
  const { host } = options;
  const target = await selfUpdateTarget({ singleExecutable: host.singleExecutable(), execPath: host.execPath });
  if (!target.ok) {
    if (target.reason === "not-writable") {
      context.reporter.warn(
        `${flavor.command}: self-update is off — ${target.path} is not writable by this user. ` +
          `To put it where it can update itself, ${reinstallAdvice(flavor)}.`,
      );
    }
    return null;
  }

  const log = {
    info: (message: string) => context.reporter.line(message),
    warn: (message: string) => context.reporter.warn(message),
  };
  const swept = await sweepStaleTemps(target.path);
  if (swept.length > 0) log.info(`${flavor.command}: removed ${swept.length} stale update temp file(s)`);
  const applies = host.underService();

  return startUpdateChecker({
    firstDelayMs: host.firstCheckDelayMs,
    check: async (signal) => {
      let drained = false;
      let attempt: CheckAttempt;
      const apply = createApplier({
        flavor,
        target: target.path,
        lockFile: updateLockFile(flavor),
        host,
        log,
        drain: async () => {
          drained = true;
          await options.drain();
        },
      });
      try {
        const result = await runUpdateCheck({
          build: context.build,
          stateFile: updateStateFile(flavor),
          settings: () => readUpdateSettings(context),
          log,
          signal,
          target: host.targetKey(),
          serverMinimum: options.serverMinimum?.() ?? null,
          ...(applies ? { apply } : {}),
        });
        if (result.outcome === "applied" && result.decision.action === "apply") {
          options.applied(result.decision.version);
          return;
        }
        attempt = { kind: "checked", ...result };
      } catch (error) {
        // Everything below already degrades rather than throwing; a check must never take the service down.
        const message = error instanceof Error ? error.message : String(error);
        if (!signal.aborted) log.warn(`${flavor.command}: update check failed — ${message}`);
        attempt = { kind: "check-failed", message };
      }
      // A stop is the service shutting down — it stops the Vaults itself, and says nothing more.
      if (signal.aborted) return;
      // Drained, and no swap followed: hand syncing back.
      if (drained) options.resume();
      options.checked?.(attempt);
    },
  });
}
