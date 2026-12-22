import { execFile } from "node:child_process";
import path from "node:path";
import { runningAsSingleExecutable } from "../single-executable.js";

/**
 * The machine as the Background service sees it: which service manager it has, how to start this
 * very program again, and how to run that service manager's commands.
 *
 * This is the seam the tests replace. `launchctl`, `systemctl` and `loginctl` are reached through
 * `exec` and nowhere else, so a test drives `install` and `uninstall` end to end — the config, the
 * Vault, the unit file under a temporary home — with a host that records the commands instead of
 * registering a real service on the machine running the suite.
 */
export interface ServiceHost {
  readonly platform: NodeJS.Platform;
  /** Absolute argv that starts this program again: the single executable, or Node and the script. */
  invocation(): Promise<readonly string[]>;
  /**
   * Run a service-manager command without throwing. Every caller treats a non-zero exit as
   * information rather than an error — `launchctl bootout` of a LaunchAgent that is not loaded is a
   * normal state, not a fault. A command that could not be started at all answers 127, as a shell
   * would.
   */
  exec(command: string, args: readonly string[]): Promise<CommandResult>;
  /** Wait — between polls of a service manager that is still stopping the old service. */
  sleep(ms: number): Promise<void>;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The real machine. */
export const systemServiceHost: ServiceHost = {
  platform: process.platform,
  invocation: async () =>
    selfInvocation({ execPath: process.execPath, argv: process.argv, isSea: runningAsSingleExecutable() }),
  exec: async (command, args) =>
    await new Promise<CommandResult>((resolve) => {
      execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: number | string }) | null;
        let code = 0;
        // A numeric code is the exit status; ENOENT is "no such command"; anything else (a signal) is a failure.
        if (failure) code = typeof failure.code === "number" ? failure.code : failure.code === "ENOENT" ? 127 : 1;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    }),
  sleep: async (ms) => await new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

/**
 * How to invoke this program again from a unit file — pure, so both answers can be tested.
 *
 * A single-executable build is its own entry point; an unbundled run is a script that needs the Node
 * running it. Both resolve to absolute paths, because a service runs with a `PATH` that has nothing
 * to do with the shell that typed `install`.
 */
export function selfInvocation(running: {
  readonly execPath: string;
  readonly argv: readonly string[];
  readonly isSea: boolean;
}): readonly string[] {
  if (running.isSea) return [running.execPath];
  const script = running.argv[1];
  // Where `isSea()` could not be asked (a Node without `process.getBuiltinModule`), a single executable
  // still gives itself away: its `argv[1]` is the binary again, as it was typed (`moat8`), never a
  // script. `[binary, "moat8", "watch"]` would be a unit that runs an unknown command for ever.
  if (!script || !/\.[cm]?js$/.test(script)) return [running.execPath];
  return [running.execPath, path.resolve(script)];
}
