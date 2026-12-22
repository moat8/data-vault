/**
 * Types for `flavors.cjs` — the CLI's Flavor table. The table is plain CommonJS so the build
 * scripts can load it without a compiler; this file is how the TypeScript sources and the tests see
 * it. Keep the two in step: `test/flavors.test.ts` fails when a row's keys and `Flavor` disagree.
 */

export type FlavorId = "prod" | "dev";

export interface Flavor {
  id: FlavorId;
  /** What the person types, and the binary's file name once installed: `moat8`, `moat8-dev`. */
  command: string;
  /** The default server. `--base-url` and `MOAT8_BASE_URL` still override it. */
  baseUrl: string;
  /** Directory name under the home directory for the config and Device tokens (`MOAT8_CONFIG_DIR` overrides). */
  configDirName: string;
  /** Directory name under the home directory for Local Vaults (`--dir` / `MOAT8_DIR` override). */
  vaultRootDirName: string;
  /** `owner/repo` holding this Flavor's Releases, Update Feed and Update Policy. */
  releasesRepo: string;
  /** `null`: the version is `package.json`'s `X.Y.Z`. A string: `X.Y.Z-<prerelease>.<commit count>`. */
  prerelease: string | null;
  /** `codesign --identifier` for the darwin binaries. */
  codeSigningIdentifier: string;
  /**
   * The designated requirement a darwin update must satisfy (`codesign --verify -R`), dumped from a
   * real signed build of this Flavor. macOS updates require a pinned value.
   */
  codeRequirement: string | null;
  /** The background service's launchd label (macOS). */
  launchdLabel: string;
  /** The background service's systemd user unit (Linux). */
  systemdUnit: string;
  /** Release artifacts are `<artifactStem>-<platform>-<arch>.gz`. */
  artifactStem: string;
  /** `curl -fsSL <installerUrl> | sh`. */
  installerUrl: string;
  /** Derived from `releasesRepo`: the latest Release's Update Feed (`latest.json`). */
  updateFeedUrl: string;
  /** Derived from `releasesRepo`: the Update Policy (`policy.json` on `main`). */
  updatePolicyUrl: string;
}

export interface FlavorTable {
  DEFAULT_FLAVOR: FlavorId;
  /** The Update Feed's file name on every Release. */
  UPDATE_FEED_ASSET: string;
  /** The Update Feed's `schemaVersion`: the one every writer writes and every reader accepts. */
  UPDATE_FEED_SCHEMA_VERSION: 1;
  flavors: Record<FlavorId, Flavor>;
  /** An asset of the latest Release, or — given a version — of Release `v<version>`. */
  releaseAssetUrl(flavor: Pick<Flavor, "releasesRepo">, asset: string, version?: string | null): string;
  /** The row `MOAT8_FLAVOR` names; unset or empty is `prod`, anything unknown throws. */
  selectFlavor(env?: Record<string, string | undefined>): Flavor;
}

export declare const DEFAULT_FLAVOR: FlavorTable["DEFAULT_FLAVOR"];
export declare const UPDATE_FEED_ASSET: FlavorTable["UPDATE_FEED_ASSET"];
export declare const UPDATE_FEED_SCHEMA_VERSION: FlavorTable["UPDATE_FEED_SCHEMA_VERSION"];
export declare const flavors: FlavorTable["flavors"];
export declare const releaseAssetUrl: FlavorTable["releaseAssetUrl"];
export declare const selectFlavor: FlavorTable["selectFlavor"];
