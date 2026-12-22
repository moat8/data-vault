// Types for `binary.mjs`, so the TypeScript tests can
// import it. Keep in step with the script.
import type { Flavor, FlavorId } from "../flavors.cjs";
import type { BuildInfo } from "../src/flavor.js";
import type { BuildPaths } from "./flavor.mjs";

export type Target = "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64";
export type Log = (line: string) => void;

export declare const TARGETS: Target[];
/** `codesign --sign`'s identity for an ad-hoc signature, as recorded in `BuildSummary.signing`. */
export declare const AD_HOC: "-";

/** How a darwin binary is signed: `identity` is a Developer ID, or `AD_HOC`. */
export interface Signing {
  identity: string;
  /** The Flavor's `codeSigningIdentifier`, passed to `codesign --identifier`. */
  identifier: string;
}

export declare function hostTarget(platform?: string, arch?: string): string;
export declare function resolveTargets(argv: string[], host?: string): Target[];
export declare function artifactName(flavor: Flavor, target: Target): string;
export declare function flagValue(argv: string[], flag: string): string | undefined;

/** One target's entry in the build summary. File names are relative to `BuildPaths.bin`. */
export interface BuiltArtifact {
  /** The executable, as built and signed. */
  file: string;
  /** What a Release carries: `file`, gzipped at level 9. */
  gzFile: string;
  /** Lowercase hex sha256 over `gzFile` — the bytes as downloaded. */
  sha256: string;
  /** Bytes of `gzFile`. */
  size: number;
  /** Bytes of `file`. */
  rawSize: number;
}

/** `bin/build-summary.json`: what one build of one Flavor produced. Rewritten whole each build. */
export interface BuildSummary {
  flavor: FlavorId;
  version: string;
  /** The Node version every artifact runs — `process.version` of the build. */
  node: string;
  builtAt: string;
  /** How the darwin artifacts were signed; `null` when the build made no darwin target. */
  signing: Signing | null;
  /**
   * The row's `codeRequirement` the bundle baked in — what a darwin binary of this build checks its
   * updates against. The release script's `doctor` requires it to equal the row's, pinned. Absent
   * from a summary written before builds recorded it, which `doctor` reads as `null`.
   */
  codeRequirement?: string | null;
  /** Only the targets this build made; a Release needs all of `TARGETS`. */
  artifacts: Partial<Record<Target, BuiltArtifact>>;
}

/** The tools that touch the machine, which `build-binary.mjs` supplies for real and tests fake. */
export interface BuildTools {
  /** The Node binary to inject `target`'s blob into, at the build's Node version. */
  runtime(target: Target): Promise<string>;
  /** Run Node's SEA generator over the config at `seaConfig`, writing the blob it names. */
  generateBlob(seaConfig: string): Promise<void>;
  /** Strip a Mach-O's existing signature. */
  removeSignature(file: string): Promise<void>;
  /** Inject the blob at `blob` into `file` as Node's SEA resource. */
  inject(file: string, blob: string, options: { sentinelFuse: string; machoSegmentName?: string }): Promise<void>;
  /** Sign a Mach-O with `identity` (a Developer ID, or `AD_HOC`) and an explicit identifier. */
  sign(file: string, signing: Signing): Promise<void>;
}

export declare function buildBinaries(options: {
  build: BuildInfo;
  targets: Target[];
  paths: BuildPaths;
  env?: Record<string, string | undefined>;
  /**
   * The Developer ID to sign the darwin binaries with — the release script's, resolved from the
   * keychain. Absent: `MOAT8_SIGN_IDENTITY` in `env`, else ad-hoc. The keychain is never consulted here.
   */
  identity?: string;
  node?: string;
  platform?: string;
  tools: BuildTools;
  log?: Log;
  warn?: Log;
}): Promise<BuildSummary>;

export declare function nodeRuntime(options: {
  target: Target;
  version: string;
  cacheDir: string;
  distUrl?: string;
  log?: Log;
}): Promise<string>;
/** Lowercase hex sha256 of a file's bytes — what the summary records for each `.gz`. */
export declare function sha256File(file: string): Promise<string>;
