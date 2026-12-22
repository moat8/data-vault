import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./env.mjs";

/**
 * Producing the artifacts, and finding them again afterwards.
 *
 * electron-builder both lays out the bundle and signs it. Signing is opt-in per call: pass
 * an `identity` to sign with it, or omit it and the build is explicitly unsigned —
 * `mac.identity=null` plus `CSC_IDENTITY_AUTO_DISCOVERY=false`, which is stronger than "no
 * certificate found" because it also suppresses the ad-hoc signature electron-builder would
 * otherwise apply.
 *
 * Every build is of one Flavor. `electron-builder.yml` holds the prod literals and is
 * never edited for dev; instead the selected row of `flavors.cjs` is layered over it on the command
 * line — name, bundle id, artifact names, feed repo, icon, output directory, and the version and
 * name written into the packaged `package.json` — so the installer, the `Info.plist` and the code
 * `bundle.mjs` compiled all say the same thing. Each platform builds into
 * `release/<flavor>/<platform>/`, so cleaning or publishing one cannot touch another.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");

const { selectFlavor, platformFlavor } = createRequire(import.meta.url)("../flavors.cjs");
loadEnv();
export const flavor = selectFlavor();

export const releaseDir = path.join(app, "release", flavor.id);

export function releaseDirFor(platform) {
  if (!["macos", "windows", "linux"].includes(platform)) {
    throw new Error(`unknown packaging platform: ${platform}`);
  }
  return path.join(releaseDir, platform);
}

/**
 * The version this build reports, is fed to electron-updater as, and is tagged with.
 *
 * `package.json` carries one version for both Flavors. prod ships it as is. dev ships every merge
 * someone wants to try, without a bump per build, so it appends a prerelease whose number is the
 * commit count of the checkout: monotonic along the branch, climbing again when the base version
 * does, and maintained by nobody. electron-updater compares by semver and — because the *running*
 * dev build is itself a prerelease — accepts prerelease Feeds without a switch.
 */
export function flavorVersion(which = flavor) {
  const base = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).version;
  if (which.id === "prod") return base;

  const count = spawnSync("git", ["rev-list", "--count", "HEAD"], { cwd: app, encoding: "utf8" });
  if (count.status !== 0 || !/^\d+$/.test(count.stdout.trim())) {
    throw new Error(`a ${which.id} build needs a git checkout to number itself: ${count.stderr?.trim() || "git rev-list failed"}`);
  }
  return `${base}-${which.id}.${count.stdout.trim()}`;
}

/** Compile, bundle and lay out the `.app`, signed with `identity` when one is given. */
export function buildUnpackedApp({ identity = null } = {}) {
  buildSources();
  // `--universal` is required on the `--dir` build: without it electron-builder builds only the
  // host arch, and the installers step would then wrap a single-arch app in a "universal" name.
  electronBuilder(["--mac", "--dir", "--universal"], identity);
  return findAppBundle();
}

/**
 * Wrap an already-finished `.app` into `.dmg` and `.zip`.
 *
 * `--prepackaged` is what stops electron-builder rebuilding the bundle — a rebuild would
 * discard the signature and the stapled notarization ticket it has just been given. The
 * identity is still passed so electron-builder signs anything inside it lays down; the `.dmg`
 * wrapper itself is left unsigned (notarized + stapled instead — see `dmg.sign` in the config).
 */
export function buildInstallers(appBundle, { identity = null } = {}) {
  electronBuilder(["--mac", "--prepackaged", appBundle, "--universal"], identity);
  return installers();
}

/** Linux has no signing story to speak of; one pass produces the AppImage. */
export function buildLinux() {
  buildSources();
  electronBuilder(["--linux"]);
}

/** Local Windows builds use committed artwork, without macOS rasterization/signing tools. */
export function buildWindows({ unpacked = false } = {}) {
  buildSources();
  electronBuilder(["--win", "--x64", "-c.win.signExecutable=false", ...(unpacked ? ["--dir"] : [])]);
}

export function buildSources() {
  run(process.execPath, [path.join(here, "bundle.mjs")]);
}

/** The one `.app` in `release/`. More than one is ambiguous, and none means "not built yet". */
export function findAppBundle({ required = true } = {}) {
  const releaseDir = releaseDirFor("macos");
  if (!fs.existsSync(releaseDir)) return requireOrNull(required, 0);

  // A universal build leaves the per-arch staging dirs (`mac-arm64`, `mac-x64`) behind next to
  // the merged `mac-universal` — the merged one is what we sign, notarize and ship. Prefer it,
  // so those intermediates don't read as "more than one app".
  const dirs = fs.existsSync(path.join(releaseDir, "mac-universal"))
    ? ["mac-universal"]
    : fs
        .readdirSync(releaseDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith("mac"))
        .map((entry) => entry.name);

  const candidates = dirs.flatMap((name) =>
    fs
      .readdirSync(path.join(releaseDir, name))
      .filter((file) => file.endsWith(".app"))
      .map((file) => path.join(releaseDir, name, file)),
  );

  if (candidates.length !== 1) return requireOrNull(required, candidates.length);
  return candidates[0];
}

export function installers() {
  const releaseDir = releaseDirFor("macos");
  if (!fs.existsSync(releaseDir)) return [];
  return fs
    .readdirSync(releaseDir)
    .filter((name) => name.endsWith(".dmg"))
    .map((name) => path.join(releaseDir, name));
}

/**
 * The platform's installers, update package, optional differential-download maps and feed.
 * Wider than `installers()` — that answers
 * "what is there to notarize", this answers "what to upload".
 */
export function updateAssets(platform = "macos") {
  const releaseDir = releaseDirFor(platform);
  if (!fs.existsSync(releaseDir)) return [];
  return fs
    .readdirSync(releaseDir)
    .filter((name) => platform === "windows"
      ? /\.exe(\.blockmap)?$/.test(name) || name === "latest.yml"
      : /\.(dmg|zip)(\.blockmap)?$/.test(name) || name === "latest-mac.yml")
    .map((name) => path.join(releaseDir, name));
}

function requireOrNull(required, found) {
  if (!required) return null;
  throw new Error(
    found === 0
      ? `no .app in ${releaseDirFor("macos")} — run the build step first`
      : `expected exactly one .app in ${releaseDirFor("macos")}, found ${found}`,
  );
}

function electronBuilder(args, identity) {
  const platform = args.includes("--win") ? "windows" : args.includes("--linux") ? "linux" : "macos";
  const signing = identity
    ? { args: [`-c.mac.identity=${identity}`], env: {} }
    : // Belt and braces: with no identity asked for, electron-builder must not go looking in
      // a keychain and find one by accident.
      { args: ["-c.mac.identity=null"], env: { CSC_IDENTITY_AUTO_DISCOVERY: "false" } };

  run(
    process.execPath,
    [createRequire(import.meta.url).resolve("electron-builder/cli.js"),
      "--config", platform === "windows" ? "scripts/windows-builder.cjs" : "electron-builder.yml",
      "--publish", "never", ...args, ...flavorOverrides(platform), ...signing.args],
    signing.env,
  );
}

/**
 * The Flavor's row as electron-builder `-c.` overrides on top of the prod yml.
 *
 * `${version}`, `${arch}` and `${ext}` are electron-builder's own macros, passed through literally
 * (an argv array, nothing for a shell to expand). `extraMetadata` is what reaches the packaged
 * `package.json`, and so `app.getVersion()` and the version in `latest-mac.yml`; `productName`
 * alone reaches the `.app` name and `Info.plist`.
 */
function flavorOverrides(platform) {
  const selected = platformFlavor(flavor, platform === "windows" ? "win32" : platform);
  const [owner, repo] = selected.releasesRepo.split("/");
  return [
    `-c.productName=${selected.name}`,
    `-c.appId=${selected.appId}`,
    `-c.artifactName=${selected.artifactStem}-\${version}-\${arch}.\${ext}`,
    `-c.dmg.artifactName=${selected.artifactStem}-\${version}-\${arch}.dmg`,
    `-c.nsis.artifactName=${selected.artifactStem}-\${version}-\${arch}-setup.\${ext}`,
    `-c.nsis.uninstallDisplayName=${selected.displayName} \${version}`,
    ...(selected.releasesRepo
      ? ["-c.publish.provider=github", `-c.publish.owner=${owner}`, `-c.publish.repo=${repo}`]
      : []),
    `-c.mac.icon=${selected.iconsDir}/icon.icns`,
    `-c.linux.icon=${selected.iconsDir}/icon.png`,
    `-c.win.icon=${selected.iconsDir}/icon.png`,
    `-c.directories.output=${path.relative(app, releaseDirFor(platform))}`,
    `-c.extraMetadata.productName=${selected.name}`,
    `-c.extraMetadata.version=${flavorVersion()}`,
  ];
}

function run(command, args, env = {}) {
  execFileSync(command, args, { cwd: app, stdio: "inherit", env: { ...process.env, ...env } });
}
