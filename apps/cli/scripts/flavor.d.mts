// Types for `flavor.mjs`, so the TypeScript tests can import it. Keep in step with the script.
import type { Flavor } from "../flavors.cjs";
import type { BuildInfo } from "../src/flavor.js";

export declare function flavorVersion(flavor: Flavor, options?: { cwd?: string }): string;
/** `pnpm --filter @moat8/cli release:<step>`, with `MOAT8_FLAVOR=<id>` in front for a non-default Flavor. */
export declare function releaseCommand(flavor: Flavor, step: string): string;

export interface BuildPaths {
  /** The bundled CommonJS entry the SEA blob is generated from. */
  bundle: string;
  /** The SEA config handed to `node --experimental-sea-config`, written per build. */
  seaConfig: string;
  /** The SEA blob injected into every target's runtime. */
  blob: string;
  /** The executables, their `.gz`, and the build summary. */
  bin: string;
  /** `bin/build-summary.json`. */
  summary: string;
}

export declare function buildPaths(flavor: Flavor, options?: { dist?: string }): BuildPaths;
export declare function selectBuild(env?: Record<string, string | undefined>): BuildInfo;
