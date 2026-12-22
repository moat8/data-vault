import os from "node:os";
import path from "node:path";
import type { Flavor } from "../flavor.js";
import { configDir } from "../paths.js";

/**
 * What the Background service runs — the part of `install` that is the same on every service
 * manager, kept as plain data so both unit renderers can be held to it.
 */
export interface ServicePlan {
  /** Absolute argv that re-runs *this* program as `… watch`. */
  readonly exec: readonly string[];
  /**
   * Pinned into the unit explicitly rather than left to the service's environment. A service and an
   * interactive `status` that disagree about where state lives is the one failure that looks like
   * "nothing is syncing" while everything is fine.
   */
  readonly configDir: string;
  /** Where launchd writes the service's output. systemd has the journal and needs none. */
  readonly logDir: string;
  readonly workingDir: string;
}

/**
 * "I replaced my own binary, start me again" — how `watch` exits after a self-update swap (following cloudflared's convention). Both units restart on it, and systemd counts it as a success.
 */
export const UPDATED_EXIT_CODE = 11;

/**
 * How long an update attempt waits for drain before postponing the swap. Actual work stays owned
 * until it finishes; this deadline never authorizes replacement or release.
 */
export const DRAIN_DEADLINE_MS = 90_000;

/**
 * Set by both units, and only by them: this process is the Background service. Self-update applies
 * only there — a `watch` typed by hand never replaces its own binary, because nothing
 * would start it again after exit 11.
 */
export const SERVICE_ENV = "MOAT8_SERVICE";

/**
 * How long either service manager waits between SIGTERM and SIGKILL. This is an external hard
 * limit, not drain proof: the CLI itself waits actual completion even after its update deadline.
 * Leave headroom beyond that deadline; launchd's 20 s and systemd's 90 s defaults do not.
 */
export const STOP_TIMEOUT_SECONDS = 120;

/**
 * The gap before a service that exited is started again. Both managers respawn it for ever by
 * design — a Vault that quietly stopped syncing is the failure nobody notices — and this is what
 * keeps a broken install from spinning.
 */
export const RESTART_SPACING_SECONDS = 10;

/**
 * The plan for this Flavor: re-run `invocation` — this very program, by absolute path — as `watch`,
 * with the Flavor's config dir (or the `MOAT8_CONFIG_DIR` this `install` ran under) pinned.
 */
export function buildServicePlan(flavor: Flavor, invocation: readonly string[]): ServicePlan {
  const dir = configDir(flavor);
  return {
    exec: [...invocation, "watch"],
    configDir: dir,
    logDir: path.join(dir, "logs"),
    workingDir: os.homedir(),
  };
}

/**
 * Runtimes that another tool replaces on its own schedule: the version managers, and Homebrew's
 * Cellar — `process.execPath` is the resolved path, and `brew upgrade` deletes the old keg.
 */
const VOLATILE_RUNTIME_MARKERS = [
  "/.nvm/",
  "/.volta/",
  "/.asdf/",
  "/.fnm/",
  "/.nodenv/",
  "/.n/",
  "/.local/share/mise/",
  "/Cellar/node",
];

/**
 * A service is a promise that something keeps running for months. A Node owned by a version manager
 * is not that: install a new release, prune the old one, and the unit points at a path that no longer
 * exists — silently, because a service nobody watches is exactly what this is. Only an unbundled run
 * can hit this; the single executable is its own runtime.
 */
export function volatileRuntimeWarning(plan: ServicePlan): string | null {
  const runtime = plan.exec[0] ?? "";
  if (!VOLATILE_RUNTIME_MARKERS.some((marker) => runtime.includes(marker))) return null;
  return (
    `the service will run ${runtime}, which a Node version manager (or Homebrew) owns — upgrading or ` +
    "removing that Node later breaks the service silently. The single-executable build survives it."
  );
}
