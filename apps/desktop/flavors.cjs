"use strict";

// Build profiles keep their app identity, local Vault directory and URL scheme separate.
const DEFAULT_FLAVOR = "prod";

const flavors = {
  prod: {
    id: "prod",
    name: "Moat8 Data Vault",
    displayName: "Moat8 Data Vault",
    appId: "space.moat8.desktop",
    baseUrl: "http://localhost:8080",
    releasesRepo: "",
    artifactStem: "Moat8-Data-Vault",
    updaterCacheDirName: "moat8-data-vault-updater",
    // A directory name under the home directory, not a path: the consumer resolves it, so the
    // table stays free of `os` and of any one machine's layout.
    vaultRootDirName: "Moat8Vault",
    // Where `scripts/make-icons.mjs` puts this Flavor's Dock icon, relative to `apps/desktop`.
    iconsDir: "build",
    // The scheme the dashboard hands this app a Setup code through (`<scheme>://enroll?code=…`).
    // Two installed Flavors must not share it, or macOS gives dev's code to whichever registered last.
    urlScheme: "moat8vault",
  },
  dev: {
    id: "dev",
    name: "Moat8 Data Vault Dev",
    displayName: "Moat8 Data Vault Dev",
    appId: "space.moat8.desktop.dev",
    baseUrl: "http://localhost:8080",
    releasesRepo: "",
    artifactStem: "Moat8-Data-Vault-Dev",
    updaterCacheDirName: "moat8-data-vault-dev-updater",
    vaultRootDirName: "Moat8Vault-Dev",
    iconsDir: "build/dev",
    urlScheme: "moat8vault-dev",
  },
};

/**
 * The Flavor named by `MOAT8_FLAVOR`, `prod` when it is unset or empty. Anything else is a build
 * error rather than a fallback: a typo that silently produced a prod build aimed at prod's repo is
 * the one outcome worse than no build.
 */
function selectFlavor(env = process.env) {
  const raw = (env["MOAT8_FLAVOR"] ?? "").trim();
  const id = raw === "" ? DEFAULT_FLAVOR : raw;
  const flavor = Object.hasOwn(flavors, id) ? flavors[id] : undefined;
  if (!flavor) {
    throw new Error(`MOAT8_FLAVOR must be one of: ${Object.keys(flavors).join(", ")} (got "${raw}")`);
  }
  const releasesRepo = env["MOAT8_DESKTOP_RELEASES_REPO"]?.trim() || "";
  if (releasesRepo && !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(releasesRepo)) {
    throw new Error("MOAT8_DESKTOP_RELEASES_REPO must be a GitHub owner/repo.");
  }
  return { ...flavor, releasesRepo };
}

/**
 * The identity a Flavor runs under on `platform`. Every platform uses the same one; build scripts
 * still ask per platform, so a platform-specific identity can return here without touching them.
 */
function platformFlavor(flavor, _platform) {
  return flavor;
}

// Derived once, here, so no consumer re-derives them a little differently.

/** The Update Policy the app fetches: `policy.json` on `main` of the Flavor's releases repo. */
function policyUrl(flavor) {
  return flavor.releasesRepo ? `https://raw.githubusercontent.com/${flavor.releasesRepo}/main/policy.json` : "";
}

/** A run-from-source build of this Flavor is its own app profile. */
function sourceName(flavor) {
  return `${flavor.name} Source`;
}

/** …and defaults its Vaults next door, not into the installed app's root. */
function sourceVaultRootDirName(flavor) {
  return `${flavor.vaultRootDirName}-source`;
}

module.exports = { DEFAULT_FLAVOR, flavors, selectFlavor, platformFlavor, policyUrl, sourceName, sourceVaultRootDirName };
