import os from "node:os";
import path from "node:path";
import type { Flavor } from "./flavor.js";

/**
 * Where the CLI keeps its own things. All of it lives under one directory so "start over"
 * is a single `rm -rf` of the Flavor's config dir, and nothing about it is baked into
 * `client-core` — the desktop puts the same information somewhere entirely different.
 *
 * The Flavor supplies the defaults and only the defaults: `MOAT8_CONFIG_DIR` and `MOAT8_DIR` keep
 * their names and win in every Flavor, so a prod and a dev build side by side differ by default
 * and never by what an override means.
 */

export function configDir(flavor: Flavor): string {
  const override = process.env["MOAT8_CONFIG_DIR"];
  if (override) return path.resolve(override);
  return path.join(os.homedir(), flavor.configDirName);
}

export function configFile(flavor: Flavor): string {
  return path.join(configDir(flavor), "config.json");
}

/**
 * Device tokens live beside the config rather than inside it, both 0600. Keeping them in
 * their own file means `list` and `status` read the config without ever loading a secret,
 * and it mirrors the desktop's settings-file/keychain split.
 */
export function tokenFile(flavor: Flavor): string {
  return path.join(configDir(flavor), "tokens.json");
}

/**
 * What the updater last saw and how its attempts fared — in the config dir, so `status` reads it
 * without the network and each Flavor keeps its own.
 */
export function updateStateFile(flavor: Flavor): string {
  return path.join(configDir(flavor), "update-state.json");
}

/** The server's refusal of this version, as `watch` last saw it — for `status`. */
export function serverRefusalFile(flavor: Flavor): string {
  return path.join(configDir(flavor), "server-refusal.json");
}

/**
 * The lock an update holds from download to swap, so two processes never replace one binary at once.
 * In the config dir rather than beside the binary, which usually sits in a directory other programs
 * share (`~/.local/bin`).
 */
export function updateLockFile(flavor: Flavor): string {
  return path.join(configDir(flavor), "update.lock");
}

/** Default parent folder for Local Vaults; each Vault gets its own subfolder. */
export function defaultVaultRoot(flavor: Flavor): string {
  return process.env["MOAT8_DIR"] ?? path.join(os.homedir(), flavor.vaultRootDirName);
}
