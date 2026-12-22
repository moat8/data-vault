// Types for `bundle.mjs`, so the TypeScript tests can import it. Keep in step with the script.
import type { BuildInfo } from "../src/flavor.js";

/** `outfile` defaults to the selected Flavor's `buildPaths(flavor).bundle`. */
export declare function bundle(options?: {
  outfile?: string;
  env?: Record<string, string | undefined>;
}): Promise<{ outfile: string; build: BuildInfo }>;
