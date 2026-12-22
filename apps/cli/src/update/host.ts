import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import { SERVICE_ENV } from "../service/plan.js";
import { runningAsSingleExecutable } from "../single-executable.js";
import { FIRST_CHECK_DELAY_MS, nextCheckDelay } from "./decide.js";
import { currentTargetKey } from "./feed.js";

/**
 * The machine as self-update sees it — the seam the tests replace, handed to `run()` through
 * `RunOptions.updateHost` the way `install` gets its `ServiceHost`.
 *
 * Everything here either touches something a test must never touch or answers a question a test
 * needs a different answer to: which binary this process is, the real `codesign`, the network, the
 * swap's renames. A test hands in a stand-in script's path as the running binary, a verifier that
 * never shells out, and a download that reaches a local stub; the Feed and the Policy are already
 * aimed at a stub through the Flavor row. Production never passes one.
 */
export interface UpdateHost {
  /** Decides whether the darwin signature check applies — injected so both paths run on any machine. */
  readonly platform: NodeJS.Platform;
  /** Is this process a single executable — so `execPath` is our binary, not Node? */
  singleExecutable(): boolean;
  /** The running binary, when `singleExecutable()` says it is ours. */
  readonly execPath: string;
  /**
   * Was this process started by its unit — the Background service? Only then does an update apply:
   * a `watch` typed by hand that swapped its binary and exited 11 would have nobody to start it again.
   */
  underService(): boolean;
  /** This platform's key in the Update Feed (`darwin-arm64`, `linux-x64`), Rosetta probed. */
  targetKey(): string;
  /** How a Release's artifact is downloaded. */
  fetch: typeof fetch;
  /**
   * darwin only: does `file` satisfy `requirement`? `null` when it does, otherwise why not, in one
   * line. The real one is `/usr/bin/codesign --verify --strict -R`.
   */
  verifySignature(file: string, requirement: string, signal?: AbortSignal): Promise<string | null>;
  /** The swap's two renames (and the rollback's third). */
  rename(from: string, to: string): Promise<void>;
  /** How long after start the first check runs. */
  readonly firstCheckDelayMs: number;
  /**
   * After the server refused this version (`426`) and no update got past it, how long until `watch`
   * asks the server again — the check's own cadence, an hour ±5 minutes, drawn afresh each time.
   */
  refusalRetryDelayMs(): number;
}

/** A `codesign` or smoke test that has not answered in this long is not an answer. */
export const EXEC_TIMEOUT_MS = 30_000;

/** The real machine. */
export const systemUpdateHost: UpdateHost = {
  platform: process.platform,
  singleExecutable: runningAsSingleExecutable,
  execPath: process.execPath,
  underService: () => process.env[SERVICE_ENV] === "1",
  targetKey: currentTargetKey,
  fetch: (input, init) => fetch(input, init),
  verifySignature: verifyWithCodesign,
  rename: (from, to) => fsp.rename(from, to),
  firstCheckDelayMs: FIRST_CHECK_DELAY_MS,
  refusalRetryDelayMs: () => nextCheckDelay(),
};

/**
 * `codesign --verify --strict -R =<requirement> <file>`: the staged binary's signature is valid and
 * satisfies the Flavor's designated requirement — our Developer ID, this Flavor's identifier.
 *
 * `/usr/bin/codesign` ships with macOS, command line tools or not, and verifies a bare Mach-O as
 * well as a bundle. The leading `=` makes the argument requirement *text* rather than a file name,
 * so the Flavor row holds exactly what `codesign -d -r-` printed. Reading and checking a signature
 * runs none of the binary's code. Never called by a test.
 */
async function verifyWithCodesign(file: string, requirement: string, signal?: AbortSignal): Promise<string | null> {
  const text = requirement.startsWith("=") ? requirement : `=${requirement}`;
  const result = await execBounded("/usr/bin/codesign", ["--verify", "--strict", "-R", text, file], signal);
  return result.code === 0 ? null : result.detail;
}

export interface BoundedResult {
  /** The exit status; a string when there is none (`ENOENT`, `EACCES`, or `killed` by the timeout). */
  code: number | string;
  stdout: string;
  /** The first line worth quoting when it failed: stderr, else stdout, else the error. */
  detail: string;
}

/**
 * Run `file` once, bounded by `EXEC_TIMEOUT_MS` and `signal`, and never throw — the shape both the
 * signature check and the smoke test want from a program they do not trust to answer.
 */
export async function execBounded(file: string, args: readonly string[], signal?: AbortSignal): Promise<BoundedResult> {
  return await new Promise<BoundedResult>((resolve) => {
    execFile(
      file,
      [...args],
      { encoding: "utf8", timeout: EXEC_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: number | string | null }) | null;
        const code = failure ? (failure.code ?? "killed") : 0;
        const detail = `${stderr}`.trim() || `${stdout}`.trim() || (failure ? failure.message : "no output");
        resolve({ code, stdout: `${stdout}`, detail: detail.split("\n")[0] ?? detail });
      },
    );
  });
}
