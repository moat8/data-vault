/**
 * The Flavor this build was compiled for.
 *
 * `scripts/bundle.mjs` selects a row of `flavors.cjs` from `MOAT8_FLAVOR` and `define`s it into the
 * main bundle as `__MOAT8_FLAVOR__` plus its Windows identity as `__MOAT8_WINDOWS_FLAVOR__`.
 * The running OS selects the identity, so a cross-build carries the target's profile. The update
 * repo and application name stay fixed; the server is a first-run default. The type mirrors the
 * table's row; keep the two in step by hand, the table is plain CommonJS and stays out of the
 * typed tree on purpose.
 *
 * The three derived names are re-declared here rather than imported from the `.cjs`: they are
 * one-liners, and `flavors.cjs` deliberately has no place in `tsc -b`.
 */

export type FlavorId = "prod" | "dev";

export type Flavor = {
  id: FlavorId;
  /** Stable internal name for `app.getName()`, userData, logs and the keychain item. */
  name: string;
  /** User-facing name; changing it must not rename the storage profile. */
  displayName: string;
  appId: string;
  /** The default server for a fresh install. */
  baseUrl: string;
  /** `owner/repo` of the Update Feed and the Update Policy. */
  releasesRepo: string;
  artifactStem: string;
  updaterCacheDirName: string;
  /** Directory name under the home directory the installed app defaults unfoldered Vaults to. */
  vaultRootDirName: string;
  iconsDir: string;
  /** The URL scheme the dashboard uses to hand this app a Setup code (`<scheme>://enroll?code=…`). */
  urlScheme: string;
};

declare const __MOAT8_FLAVOR__: Flavor;
declare const __MOAT8_WINDOWS_FLAVOR__: Flavor;

export const FLAVOR: Flavor = process.platform === "win32" ? __MOAT8_WINDOWS_FLAVOR__ : __MOAT8_FLAVOR__;

declare const __MOAT8_SERVER_CONFIG__: { defaultBaseUrl: string; serverConfigurable: boolean };
export const SERVER_CONFIG = __MOAT8_SERVER_CONFIG__;

/** The Update Policy this Flavor fetches: `policy.json` on `main` of its releases repo. */
export function policyUrl(flavor: Flavor): string {
  return flavor.releasesRepo ? `https://raw.githubusercontent.com/${flavor.releasesRepo}/main/policy.json` : "";
}

/** A run-from-source build is its own app profile. */
export function sourceName(flavor: Flavor): string {
  return `${flavor.name} Source`;
}

/** …and keeps its Vaults next door to the installed app's, never in the same root. */
export function sourceVaultRootDirName(flavor: Flavor): string {
  return `${flavor.vaultRootDirName}-source`;
}
