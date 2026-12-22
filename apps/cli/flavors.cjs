"use strict";

// Each build profile has its own command, local data directories and service names.
// Build settings supply the server URL and optional release repository.
const DEFAULT_FLAVOR = "prod";

/** The Update Feed's file name, as uploaded to every Release. */
const UPDATE_FEED_ASSET = "latest.json";

/**
 * The Update Feed's `schemaVersion` — written by the release script (`scripts/release-steps.mjs`),
 * read by the Installer (`scripts/installer.sh`, baked in by `scripts/installer.mjs`) and by the
 * updater (`src/update/feed.ts`, whose own constant the release test holds equal to this). All of
 * them refuse any other value rather than guess at a shape, so changing it strands every Device in
 * the field until someone reinstalls it by hand. It lives here, beside the Feed's name, rather than in
 * the release script: the Installer's generator is imported by the binary build, which the release
 * script imports, so a constant owned by the release script would close an import cycle.
 */
const UPDATE_FEED_SCHEMA_VERSION = 1;

/**
 * Where one asset of this Flavor's Releases is downloaded from: the latest Release's copy, or — with
 * a `version` — that Release's own, tagged `v<version>`. Both are plain download URLs that GitHub
 * answers with a redirect to its CDN; neither is the Releases **API**, which allows 60
 * unauthenticated requests an hour per IP and runs out first on an unattended runner.
 *
 * The one derivation of a Release address. The rows' `updateFeedUrl` below uses it today; it takes a
 * `version` for the release script (artifact URLs in the Update Feed) and the
 * Installer (the Feed for a pinned install), so neither re-derives the address.
 */
function releaseAssetUrl(flavor, asset, version = null) {
  const releases = `https://github.com/${flavor.releasesRepo}/releases`;
  return version === null ? `${releases}/latest/download/${asset}` : `${releases}/download/v${version}/${asset}`;
}

function withUpdateUrls(row) {
  return {
    ...row,
    updateFeedUrl: row.releasesRepo ? releaseAssetUrl(row, UPDATE_FEED_ASSET) : "",
    updatePolicyUrl: row.releasesRepo
      ? `https://raw.githubusercontent.com/${row.releasesRepo}/main/policy.json`
      : "",
  };
}

const flavors = {
  prod: withUpdateUrls({
    id: "prod",
    /** What the person types, and the binary's file name once installed. */
    command: "moat8",
    /** The default server; `--base-url` / `MOAT8_BASE_URL` still override it. */
    baseUrl: "http://localhost:8080",
    /** Directory names under the home directory, not paths — the consumer resolves them. */
    configDirName: ".moat8",
    vaultRootDirName: "Moat8Vault",
    /** `owner/repo` holding this Flavor's Releases, its Update Feed and its Update Policy. */
    releasesRepo: "",
    /**
     * The version column: `null` ships `package.json`'s `X.Y.Z` as is; a string makes every build
     * `X.Y.Z-<prerelease>.<git rev-list --count HEAD>` (`scripts/flavor.mjs`).
     */
    prerelease: null,
    /** `codesign --identifier` for the darwin binaries. */
    codeSigningIdentifier: "space.moat8.cli",
    /** Pin the designated requirement with release:requirement before publishing macOS builds. */
    codeRequirement: null,
    /** The background service's names — launchd on macOS, a systemd user unit on Linux. */
    launchdLabel: "space.moat8.cli",
    systemdUnit: "moat8.service",
    /** Release artifacts are `<artifactStem>-<platform>-<arch>.gz`. */
    artifactStem: "moat8",
    /** The one-line install a person is told to run: `curl -fsSL <installerUrl> | sh`. */
    installerUrl: "",
  }),
  dev: withUpdateUrls({
    id: "dev",
    command: "moat8-dev",
    baseUrl: "http://localhost:8080",
    configDirName: ".moat8-dev",
    vaultRootDirName: "Moat8Vault-Dev",
    releasesRepo: "",
    prerelease: "dev",
    codeSigningIdentifier: "space.moat8.cli.dev",
    codeRequirement: null,
    launchdLabel: "space.moat8.cli.dev",
    systemdUnit: "moat8-dev.service",
    artifactStem: "moat8-dev",
    installerUrl: "",
  }),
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
  const releasesRepo = env["MOAT8_CLI_RELEASES_REPO"]?.trim() || "";
  if (releasesRepo && !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(releasesRepo)) {
    throw new Error("MOAT8_CLI_RELEASES_REPO must be a GitHub owner/repo.");
  }
  const configuredServer = env["MOAT8_DEFAULT_SERVER_URL"]?.trim();
  const server = new URL(configuredServer || flavor.baseUrl);
  if (!["http:", "https:"].includes(server.protocol) || server.username || server.password || server.search || server.hash) {
    throw new Error("MOAT8_DEFAULT_SERVER_URL must use HTTP or HTTPS without credentials, a query or a fragment.");
  }
  return withUpdateUrls({
    ...flavor,
    baseUrl: server.href.replace(/\/+$/, ""),
    releasesRepo,
    installerUrl: releasesRepo ? releaseAssetUrl({ releasesRepo }, "install.sh") : "",
  });
}

module.exports = { DEFAULT_FLAVOR, UPDATE_FEED_ASSET, UPDATE_FEED_SCHEMA_VERSION, flavors, releaseAssetUrl, selectFlavor };
