import type { UpdateSetting } from "@moat8/client-core";
import { type Flavor, reinstallAdvice } from "../flavor.js";
import type { CheckAttempt } from "./check.js";
import type { FeedArtifact, UpdateFeed, UpdatePolicy } from "./feed.js";
import { type UpdateState, backOff } from "./state.js";
import { isBelowFloor, isNewer } from "./version.js";

/**
 * The updater's decisions, as pure functions — no clock, no filesystem, no network —
 * so the table itself is tested rather than only its consequences.
 *
 * | self-update | below the floor | decision                                         |
 * | ----------- | --------------- | ------------------------------------------------ |
 * | on          | no              | apply, if the Feed offers something newer         |
 * | on          | yes             | apply at the first chance, and say it was below   |
 * | off / pin   | no              | nothing                                           |
 * | off / pin   | **yes**         | **park: stop syncing, keep pulsing, say why**     |
 *
 * One more "nothing", for the server's own floor: while the server refuses this
 * version, a Release that is newer but still below the floor it named is not applied.
 *
 * **The floor never overrides updates being off.** Forcing an update the owner switched off, on a
 * machine nobody is watching, is the one outcome that cannot be undone; a parked Device is undone by
 * reinstalling or flipping the switch. The Google Cloud SDK's `no_update` + `message` is the
 * precedent, and it is why a park prefers the Update Policy's own message.
 *
 * The table is indexed on the switch and the floor, neither of which needs the Feed — so a Device
 * parks on the Policy alone when no Feed can be read. That is not an edge case: a build that must be
 * stopped is exactly when there may be nothing releasable.
 */

/** The environment override, for baked CI images where editing a file inside the image is awkward. */
export const NO_SELF_UPDATE_ENV = "MOAT8_NO_SELF_UPDATE";

/** An hour between checks — the kill-switch is only ever as responsive as this. */
export const CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** ±5 minutes, so a fleet installed from one image does not hit GitHub in lockstep. */
export const CHECK_JITTER_MS = 5 * 60 * 1000;
/** The first check, shortly after start — not at second zero, the busiest moment a service has. */
export const FIRST_CHECK_DELAY_MS = 60_000;

/** Why self-update is off, in order of precedence: the environment wins over the config. */
export type DisabledReason = "env" | "off" | "pinned";

export type UpdateDecision =
  | { action: "apply"; version: string; artifact: FeedArtifact; belowFloor: boolean }
  | {
      action: "none";
      reason: DisabledReason | "no-feed" | "up-to-date" | "no-artifact";
      belowFloor: boolean;
    }
  /** Newer, but still below the floor of the server that refused this version — no use restarting into. */
  | { action: "none"; reason: "below-server-floor"; version: string; serverMinimum: string; belowFloor: boolean }
  | { action: "park"; reason: DisabledReason; floor: string; message: string };

/** The two config fields the decisions read — re-read from disk on every check and every tick. */
export interface UpdateSettings {
  /** Absent in the config means `"auto"`. */
  updates: UpdateSetting | undefined;
  pinnedVersion: string | null | undefined;
}

/** The settings, and whether `MOAT8_NO_SELF_UPDATE` overrides them. */
export interface SelfUpdateSwitch extends UpdateSettings {
  envDisabled: boolean;
}

export interface DecisionInput extends SelfUpdateSwitch {
  /** The version running right now. */
  currentVersion: string;
  /** `null` when the Feed could not be read — offline, non-2xx, or a schema we refuse. */
  feed: UpdateFeed | null;
  /** `null` is no floor: absent, unreachable and unreadable alike. */
  policy: UpdatePolicy | null;
  /** This platform's Feed key, e.g. `darwin-arm64`. */
  target: string;
  /**
   * The floor the server named when it refused this version (`426`) — present only
   * while it is refusing. A Release below it is not applied: the restart would be refused again,
   * and the Device would be no nearer syncing. Unparseable fails open, like every floor here.
   */
  serverMinimum?: string | null;
}

export function decideUpdate(input: DecisionInput): UpdateDecision {
  const { feed, policy } = input;
  const belowFloor = policy !== null && isBelowFloor(input.currentVersion, policy.minSupportedVersion);

  const disabled = disabledReason(input);
  if (disabled) {
    if (belowFloor) {
      return {
        action: "park",
        reason: disabled,
        floor: policy.minSupportedVersion,
        message: parkMessage(input, policy.minSupportedVersion, policy.message, disabled),
      };
    }
    return { action: "none", reason: disabled, belowFloor: false };
  }

  if (!feed) return { action: "none", reason: "no-feed", belowFloor };
  if (!isNewer(feed.version, input.currentVersion)) return { action: "none", reason: "up-to-date", belowFloor };
  const { serverMinimum } = input;
  if (serverMinimum != null && isBelowFloor(feed.version, serverMinimum)) {
    return { action: "none", reason: "below-server-floor", version: feed.version, serverMinimum, belowFloor };
  }
  const artifact = feed.artifacts[input.target];
  if (!artifact) return { action: "none", reason: "no-artifact", belowFloor };
  return { action: "apply", version: feed.version, artifact, belowFloor };
}

export interface ParkInput extends SelfUpdateSwitch {
  currentVersion: string;
  /** The floor as last seen — for the gate and `status`, the one the last check persisted. */
  minSupportedVersion: string | null;
  policyMessage: string | null;
}

/**
 * The park verdict from a remembered floor rather than a fresh fetch: what the gate asks on every
 * tick and what `status` reports. `null` means "sync". Built from the same pieces as the live
 * decision, so the two can never describe one state in two ways.
 */
export function parkReasonFor(input: ParkInput): string | null {
  const disabled = disabledReason(input);
  if (!disabled || input.minSupportedVersion === null) return null;
  if (!isBelowFloor(input.currentVersion, input.minSupportedVersion)) return null;
  return parkMessage(input, input.minSupportedVersion, input.policyMessage, disabled);
}

/**
 * Is `MOAT8_NO_SELF_UPDATE` set? Anything but empty, `0`, `false` or `no` counts — an operator who
 * wrote `please` meant it, and a kill switch that silently did nothing is the worse failure.
 */
export function envDisablesUpdates(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[NO_SELF_UPDATE_ENV] ?? "").trim().toLowerCase();
  return raw !== "" && raw !== "0" && raw !== "false" && raw !== "no";
}

/** Why self-update is off, or `null` when it is on. A pin is a refusal to move, so it counts as off. */
export function disabledReason(input: SelfUpdateSwitch): DisabledReason | null {
  if (input.envDisabled) return "env";
  if (input.updates === "off") return "off";
  if (input.pinnedVersion) return "pinned";
  return null;
}

/**
 * The switch in words — `on`, or `off (…why)` — the one wording `status` and a park message share,
 * so the two never describe the same setting differently.
 */
export function describeSelfUpdate(input: SelfUpdateSwitch): string {
  const reason = disabledReason(input);
  if (reason === "env") return `off (${NO_SELF_UPDATE_ENV} is set)`;
  if (reason === "off") return 'off ("updates": "off" in config.json)';
  if (reason === "pinned") return `off (pinned to ${input.pinnedVersion ?? "a version"})`;
  return "on";
}

/** The delay before the next check: an hour ±5 minutes, redrawn every cycle. */
export function nextCheckDelay(random: () => number = Math.random): number {
  return CHECK_INTERVAL_MS + (random() * 2 - 1) * CHECK_JITTER_MS;
}

export interface NoUpdateInput extends SelfUpdateSwitch {
  /**
   * What this copy did about the refusal: nothing it could (not a single executable at a writable
   * path, so it never checks), or a check, with what it decided and how the attempt went.
   */
  attempt: { kind: "cannot-update" } | CheckAttempt;
  currentVersion: string;
  /** The update state as that check left it — a failure's reason and its back-off. */
  state: UpdateState;
  flavor: Pick<Flavor, "command" | "installerUrl">;
}

/**
 * Why a Device the server refuses (`426`) is not updating out of it — said after every
 * check that did not replace the binary, and kept for `status`. One clause, ending in what a person
 * can do about it when there is anything: switch self-update back on, reinstall, or wait for a
 * Release — the last is the maintainer's fix, not the owner's, and the line says so by saying
 * nothing newer is published.
 */
export function whyNoUpdate(input: NoUpdateInput): string {
  const reinstall = reinstallAdvice(input.flavor);
  const { attempt } = input;
  if (attempt.kind === "cannot-update") return `this copy does not update itself — ${reinstall}`;
  if (attempt.kind === "check-failed") return `the update check failed (${attempt.message})`;

  const { decision, outcome } = attempt;
  const switchedOff = (reason: DisabledReason): string =>
    `self-update is ${describeSelfUpdate(input)} — ${REMEDY[reason]}, or ${reinstall}`;
  if (decision.action === "park") return switchedOff(decision.reason);
  if (decision.action === "none") {
    switch (decision.reason) {
      case "env":
      case "off":
      case "pinned":
        return switchedOff(decision.reason);
      case "no-feed":
        return "the Update Feed could not be read at the last check";
      case "no-artifact":
        return "the newest Release has no build for this platform";
      case "up-to-date":
        return `nothing newer than ${input.currentVersion} is published yet`;
      case "below-server-floor":
        return (
          `the newest Release, ${decision.version}, is itself below the server's minimum ${decision.serverMinimum} — ` +
          "a newer one has to be published"
        );
    }
  }

  const { version } = decision;
  switch (outcome) {
    case "not-attempted":
      return (
        `${version} is available, but a \`watch\` started by hand does not replace its own binary — ` +
        `${reinstall}, or run \`${input.flavor.command} install\` so the Background service keeps it current`
      );
    case "busy":
      return "another process is updating this copy right now";
    case "failed":
    case "held-off": {
      const { state } = input;
      const why = state.lastError === null ? "" : ` (${state.lastError})`;
      const held = backOff(state);
      if (held.kind === "abandoned") {
        return (
          `the update to ${version} failed ${state.attempts} times${why} and is given up until a different ` +
          `Release is published — ${reinstall}`
        );
      }
      return (
        `the update to ${version} failed${why}` +
        (held.kind === "waiting" ? ` — next try after ${new Date(held.until).toISOString()}` : "")
      );
    }
    default:
      return `${version} is on offer`;
  }
}

/** What undoes each reason — beside the one reinstall that always does. */
const REMEDY: Record<DisabledReason, string> = {
  env: `Unset ${NO_SELF_UPDATE_ENV}`,
  off: 'Set "updates": "auto" in config.json',
  pinned: 'Remove "pinnedVersion" from config.json',
};

function parkMessage(
  input: SelfUpdateSwitch & { currentVersion: string },
  floor: string,
  operatorMessage: string | null,
  reason: DisabledReason,
): string {
  if (operatorMessage) return operatorMessage;
  // The reason only: every surface that shows it — the log, `status`, the skipped-sync line — says
  // "parked, not syncing" in its own words first, so the operator's message reads the same way.
  return (
    `this Device runs ${input.currentVersion}, below the minimum supported ${floor}, and self-update is ` +
    `${describeSelfUpdate(input)}. ${REMEDY[reason]}, or reinstall a supported version.`
  );
}
