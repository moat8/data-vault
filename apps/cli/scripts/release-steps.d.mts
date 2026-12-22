// Types for `release-steps.mjs`, so the TypeScript tests can import it. Keep in step with the script.
import type { Flavor } from "../flavors.cjs";
import type { BuildSummary } from "./binary.mjs";
import type { BuildPaths } from "./flavor.mjs";

export interface RunResult {
  /** `null` when the command could not be started (not installed) or died of a signal. */
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs `command` with `args` — `gh`, `git`, `codesign` or `security`. `inherit` shows its output as
 * it runs (only `gh release create/upload`); otherwise the output is captured and returned.
 */
export type RunCommand = (command: string, args: string[], options?: { cwd?: string; inherit?: boolean }) => RunResult;

/**
 * Builds all four targets of the context's Flavor into `paths.bin`, signing the darwin ones with
 * `identity` — a Developer ID the release resolved from the keychain. `release.mjs`: `buildFlavor`.
 */
export type BuildFlavor = (options: { identity: string }) => Promise<BuildSummary>;

/** Which build is being released, and how the steps reach the machine. */
export interface ReleaseContext {
  flavor: Flavor;
  /** The version this checkout builds — `flavorVersion(flavor)`; the build summary must agree. */
  version: string;
  /** The Flavor's build output; the steps read `bin/` and write the Update Feed there. */
  paths: BuildPaths;
  /** The Flavor's local releases clone — `releasesClone(...)`. */
  clone: string;
  /** A directory inside this source checkout, for its branch. */
  source: string;
  /** `process.platform`: signatures can only be made and checked on `darwin`. */
  platform: string;
  /** The environment: `MOAT8_SIGN_IDENTITY` picks among several Developer IDs in the keychain. */
  env: Record<string, string | undefined>;
  /** `apps/cli/flavors.cjs` — where `requirement` pins the Flavor's `codeRequirement`. */
  flavorsFile: string;
  run: RunCommand;
  build: BuildFlavor;
  /** Where the report goes. */
  out: (text: string) => void;
}

export declare const STEPS: string[];
export declare const FEED_SCHEMA_VERSION: 1;

/** Run one step from `argv` (`<step> [args…] [--force]`); throws with the reason on any failure. */
export declare function release(argv: string[], context: ReleaseContext): Promise<void>;
export declare function usage(context: Pick<ReleaseContext, "flavor" | "clone">): string;

export interface Signature {
  identifier: string | null;
  teamIdentifier: string | null;
  /** `Authority=` lines, leaf first. */
  authorities: string[];
  adHoc: boolean;
}

/** The fields of `codesign --display --verbose=2`'s report that decide whether a Release may ship. */
export declare function parseSignature(report: string): Signature;
/** Why `signature` is not a Release's for `flavor`, or `null` when it is. */
export declare function signatureProblem(signature: Signature, flavor: Flavor, teamId: string): string | null;

/**
 * `flavors.cjs`'s source with `id`'s `codeRequirement` line set to `requirement`, every other byte
 * kept; throws when that would change anything but the one cell.
 */
export declare function pinRequirement(source: string, id: string, requirement: string): string;

/** `MOAT8_CLI_RELEASES_DIR`, else the sibling of this repo's main checkout named after the Flavor's repo. */
export declare function releasesClone(
  flavor: Flavor,
  options: { env?: Record<string, string | undefined>; run: RunCommand; cwd: string },
): string;
