import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { apiCredentials, isDeveloperId, listCertificates } from "./asc-api.mjs";
import {
  buildInstallers,
  buildUnpackedApp,
  buildWindows,
  findAppBundle,
  flavor,
  flavorVersion,
  installers,
  releaseDirFor,
  updateAssets,
} from "./artifacts.mjs";
import { desktopServerConfig, envFilePath, loadEnv } from "./env.mjs";
import {
  assertGatekeeperAccepts,
  collectSubmission,
  notarizeAndStaple,
  notarizeCredentialSource,
  notarizeCredentials,
  submissionHistory,
} from "./notarize.mjs";
import {
  builderIdentity,
  codeDirectoryFlags,
  developerIdIdentities,
  signingIdentity,
  verifySignature,
} from "./sign.mjs";

/**
 * Explicit platform pipelines, one Flavor at a time (MOAT8_FLAVOR=prod|dev).
 * macOS is signed/notarized universal; Windows is currently unsigned x64 NSIS.
 * Publish stages one OS in a shared draft and exposes it only once both OS feeds exist.
 * Commands: pnpm release:macos:all / pnpm release:windows:all (see the release guide).
 */

const platform = process.argv[2];
const releaseDir = ["macos", "windows"].includes(platform) ? releaseDirFor(platform) : null;
const require = createRequire(import.meta.url);
const { platformFlavor } = require("../flavors.cjs");
const { parseUpdateInfo } = require("electron-updater/out/providers/Provider.js");
const { dump } = createRequire(require.resolve("electron-updater/package.json"))("js-yaml");

const STEPS = {
  doctor,
  certificates,
  clean,
  build,
  sign,
  notarize,
  staple,
  installers: makeInstallers,
  "notarize-installers": notarizeInstallers,
  publish,
  finalize,
  status,
  all,
};

const steps = platform === "windows" ? { doctor, clean, build, publish, finalize, status, all } : STEPS;
const step = process.argv[3];
if (!releaseDir || !step || !Object.hasOwn(steps, step) || process.argv.includes("--force")) {
  process.stderr.write(
    (step ? `release: unknown step '${step}'\n\n` : "release: which step?\n\n") +
      "Usage: node scripts/release.mjs <macos|windows> <step>\n" +
      `Steps: ${Object.keys(steps).join(", ")}\n` +
      "Run them in that order; each one explains what it needs.\n",
  );
  process.exit(1);
}

const envFile = loadEnv();

try {
  await steps[step]();
} catch (error) {
  process.stderr.write(`\nrelease ${platform} ${step}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------- steps

/** Read-only: answer "would a signed release work right now?" without building anything. */
async function doctor() {
  heading("Platform / Flavor");
  line("platform", platform === "windows" ? "Windows x64 — unsigned" : "macOS universal", true);
  line("flavor", `${flavor.id} — ${platformFlavor(flavor, platform === "windows" ? "win32" : "darwin").name}`, true);
  line("server", desktopServerConfig(flavor.baseUrl).defaultBaseUrl, true);
  line("releases repo", flavor.releasesRepo || "set MOAT8_DESKTOP_RELEASES_REPO", Boolean(flavor.releasesRepo));
  line("version", `v${flavorVersion()}`, true);

  heading("Configuration");
  line(".env", envFile ? envFile : `not found at ${envFilePath()} — copy .env.example to it`, Boolean(envFile));

  const gh = spawnSync("gh", ["--version"], { stdio: "ignore" }).status === 0;
  const token = Boolean(process.env["GH_TOKEN"] || process.env["GITHUB_TOKEN"]);
  line("GitHub CLI", gh ? "installed" : "missing — install gh to publish", gh);
  line("GH_TOKEN", token ? "configured" : "missing — required to publish", token);

  if (platform === "windows") {
    line("build host", process.platform, true);
    await status();
    return;
  }

  const identities = developerIdIdentities();
  const chosen = resolveIdentity(identities);
  line(
    "signing identity",
    chosen ?? (identities.length === 0 ? "no Developer ID Application certificate in the keychain" : "ambiguous"),
    Boolean(chosen),
  );
  if (identities.length > 1 && !signingIdentity()) {
    process.stdout.write(
      `  ${identities.length} Developer ID identities found; set MOAT8_SIGN_IDENTITY to pick one:\n` +
        identities.map((name) => `    ${name}\n`).join(""),
    );
  }

  heading("Notarization");
  const source = notarizeCredentialSource();
  line("credentials", source ?? "none — set MOAT8_NOTARY_PROFILE, or APPLE_API_KEY / _ID / _ISSUER", Boolean(source));
  const key = process.env["APPLE_API_KEY"];
  if (key) line("key file", fs.existsSync(key) ? key : `${key} — does not exist`, fs.existsSync(key));

  if (process.env["CSC_LINK"]) {
    process.stdout.write("\n  CSC_LINK is set; the keychain identity is used instead. Unset it to avoid confusion.\n");
  }

  await reportCertificateExpiry();

  heading("Artifacts");
  await status();
}

/**
 * The certificates the account holds. Useful mostly for expiry: a Developer ID that lapses
 * takes the ability to sign anything new with it, and Apple does not warn.
 */
async function certificates() {
  const credentials = apiCredentials();
  if (!credentials) throw new Error("needs APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER in .env");

  const all = await listCertificates(credentials);
  if (all.length === 0) {
    process.stdout.write("  the account holds no certificates\n");
    return;
  }

  process.stdout.write(`\n  ${"TYPE".padEnd(28)} ${"SERIAL".padEnd(34)} ${"EXPIRES".padEnd(12)} NAME\n`);
  for (const certificate of all) {
    process.stdout.write(
      `  ${certificate.type.padEnd(28)} ${certificate.serial.padEnd(34)} ` +
        `${(certificate.expires ?? "").slice(0, 10).padEnd(12)} ${certificate.name}\n`,
    );
  }
  process.stdout.write(
    "\n  Cloud-managed certificates are not listed here — Apple does not expose them to\n" +
      "  key-authenticated callers. This pipeline does not use one.\n",
  );
}

async function build() {
  if (platform === "windows") {
    buildWindows();
    process.stdout.write(`\nUnsigned x64 NSIS installer in ${rel(releaseDir)}\nNext: pnpm release:windows:publish\n`);
    return;
  }
  const appBundle = buildUnpackedApp();
  process.stdout.write(`\nUnsigned ${path.basename(appBundle)} in ${rel(appBundle)}\n`);
  process.stdout.write("Next: pnpm release:macos:sign\n");
}

/**
 * Signing means building again, with an identity this time: electron-builder signs as it
 * lays the bundle out, not as a pass over a finished one. Re-signing in place would mean
 * re-implementing its per-helper entitlements and inside-out ordering.
 */
async function sign() {
  const identity = requireIdentity();
  process.stdout.write(`  • signing as      ${identity}\n`);

  const appBundle = buildUnpackedApp({ identity: builderIdentity(identity) });
  verifySignature(appBundle);

  process.stdout.write(`\nSigned ${rel(appBundle)}\n`);
  process.stdout.write("Not yet notarized — Gatekeeper will refuse it anywhere but this machine.\n");
  process.stdout.write("Next: pnpm release:macos:notarize\n");
}

async function notarize() {
  const appBundle = findAppBundle();

  // Apple takes minutes to reject what codesign rejects instantly.
  requireSigned(appBundle);
  verifySignature(appBundle);
  if (!notarizeCredentials()) {
    throw new Error(
      "notarization needs credentials: either MOAT8_NOTARY_PROFILE (a keychain profile made\n" +
        "with `xcrun notarytool store-credentials`), or APPLE_API_KEY / _ID / _ISSUER in .env",
    );
  }

  notarizeAndStaple(appBundle);
  assertGatekeeperAccepts(appBundle);

  process.stdout.write(`\nNotarized and stapled ${rel(appBundle)}\n`);
  process.stdout.write("Next: pnpm release:macos:installers\n");
}

/**
 * Pick up a submission that is already with Apple, instead of queueing behind a second one.
 *
 * Notarization can take an hour, and a run that dies mid-wait has lost nothing: the
 * submission lives on Apple's side, and `stapler` fetches the ticket by the artifact's code
 * hash. Re-running `notarize` would submit again and wait all over; this waits on what is
 * already in flight.
 *
 *     pnpm release:macos:staple                  the most recent submission for this artifact
 *     pnpm release:macos:staple <submission-id>  a specific one
 *
 * The bundle must not have been rebuilt or re-signed since submitting — a different hash has
 * no ticket.
 */
async function staple() {
  const appBundle = findAppBundle();
  const given = process.argv[4];

  const submissionId = given ?? mostRecentSubmission();
  collectSubmission(appBundle, submissionId);
  assertGatekeeperAccepts(appBundle);

  process.stdout.write(`\nNotarized and stapled ${rel(appBundle)}\n`);
  process.stdout.write("Next: pnpm release:macos:installers\n");
}

function mostRecentSubmission() {
  const history = submissionHistory();
  if (history.length === 0) throw new Error("no submissions on this account — run pnpm release:macos:notarize first");

  const [latest] = history;
  process.stdout.write(`  • found           ${latest.name} — ${latest.status} (${latest.createdDate})\n`);
  if (latest.status === "Invalid" || latest.status === "Rejected") {
    throw new Error(
      `the most recent submission was ${latest.status}. Read why with:\n` +
        `  xcrun notarytool log ${latest.id} --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER"`,
    );
  }
  return latest.id;
}

async function makeInstallers() {
  const appBundle = findAppBundle();

  // The installer is built *around* the finished app, so the app has to be finished. A .dmg
  // wrapping an unstapled app looks fine and fails on a user's machine with no network.
  requireSigned(appBundle);
  requireStapled(appBundle);

  const built = buildInstallers(appBundle, { identity: builderIdentity(requireIdentity()) });

  process.stdout.write(`\nInstallers in ${rel(releaseDir)}\n`);
  for (const artifact of built) process.stdout.write(`  ${path.basename(artifact)}\n`);
  process.stdout.write("Next: pnpm release:macos:notarize-installers\n");
}

async function notarizeInstallers() {
  const built = installers();
  if (built.length === 0) throw new Error(`no .dmg in ${releaseDir} — run the installers step first`);
  if (!notarizeCredentials()) {
    throw new Error(
      "notarization needs credentials: either MOAT8_NOTARY_PROFILE (a keychain profile made\n" +
        "with `xcrun notarytool store-credentials`), or APPLE_API_KEY / _ID / _ISSUER in .env",
    );
  }

  for (const artifact of built) {
    notarizeAndStaple(artifact);
    assertGatekeeperAccepts(artifact);
  }

  // Stapling changes the DMG bytes after electron-builder wrote their feed checksums.
  const feedPath = path.join(releaseDir, "latest-mac.yml");
  const info = parseUpdateInfo(fs.readFileSync(feedPath, "utf8"), "latest-mac.yml", flavor.releasesRepo);
  for (const artifact of built) {
    const name = path.basename(artifact);
    const entry = info.files.find((file) => file.url === name);
    if (!entry) throw new Error(`latest-mac.yml does not reference ${name} — rebuild installers`);
    entry.size = fs.statSync(artifact).size;
    entry.sha512 = createHash("sha512").update(fs.readFileSync(artifact)).digest("base64");
    if (info.path === name) {
      info.sha512 = entry.sha512;
      if (info.size !== undefined) info.size = entry.size;
    }
    // The old standalone DMG blockmap no longer describes the stapled file.
    fs.rmSync(`${artifact}.blockmap`, { force: true });
  }
  fs.writeFileSync(feedPath, dump(info));

  process.stdout.write(`\nNotarized and stapled ${built.length} installer(s) in ${rel(releaseDir)}\n`);
  process.stdout.write("These are the files to distribute.\n");
}

/** Stage this OS; the shared draft becomes public only once both OS feeds are complete. */
async function publish() {
  const version = flavorVersion();
  const tag = `v${version}`;
  const assets = updateAssets(platform);
  requireAssets(assets, version);
  requireGh();
  requireGhToken();

  let release = readRelease(tag);
  if (release && !release.draft) throw new Error(`${tag} is already published — bump the version and rebuild`);
  const duplicate = assets.find((asset) => release?.assets.some((remote) => remote.name === path.basename(asset)));
  if (duplicate) throw new Error(`${path.basename(duplicate)} is already staged — draft assets are never overwritten; remove this OS's draft assets manually before retrying`);

  if (!release) {
    const notes = releaseNotes(version);
    runGh(["release", "create", tag, "--repo", flavor.releasesRepo, "--draft", "--prerelease=false",
      "--title", version, notes.flag, notes.value]);
  }
  runGh(["release", "upload", tag, ...assets, "--repo", flavor.releasesRepo]);
  release = readRelease(tag);
  if (!release?.draft) throw new Error(`${tag} no longer exists as a draft; refusing to finalize`);
  if (!completeRelease(release, version)) {
    process.stdout.write(`\nStaged ${platform} in ${tag}; waiting for the other OS before publication.\n`);
    return;
  }
  publishDraft(version);
}

/** Retry the final public transition without rebuilding or uploading existing draft assets. */
async function finalize() {
  requireGh();
  requireGhToken();
  const version = flavorVersion();
  const release = readRelease(`v${version}`);
  if (!release?.draft) throw new Error(`v${version} does not exist as a draft`);
  if (!completeRelease(release, version)) throw new Error(`v${version} is incomplete — stage both OS builds before finalizing`);
  publishDraft(version);
}

function publishDraft(version) {
  const tag = `v${version}`;
  runGh(["release", "edit", tag, "--repo", flavor.releasesRepo, "--draft=false", "--prerelease=false", "--latest"]);
  process.stdout.write(`\nPublished ${tag}: https://github.com/${flavor.releasesRepo}/releases/tag/${tag}\n`);
}

/** What is in `release/`, and how far along each artifact is. */
async function status() {
  if (platform === "windows") {
    for (const asset of updateAssets(platform)) process.stdout.write(`  ${path.basename(asset)}\n`);
    if (updateAssets(platform).length === 0) process.stdout.write(`  nothing built yet in ${rel(releaseDir)}\n`);
    process.stdout.write(`  v${flavorVersion()} ${publishState(flavorVersion())}\n`);
    return;
  }
  const appBundle = findAppBundle({ required: false });
  const artifacts = [...(appBundle ? [appBundle] : []), ...installers()];

  if (artifacts.length === 0) {
    process.stdout.write(`  nothing built yet in ${rel(releaseDir)}\n`);
  } else {
    for (const artifact of artifacts) {
      const signed = isSigned(artifact);
      const runtime = signed && codeDirectoryFlags(displayReport(artifact)).includes("runtime");
      const state = [
        signed ? "signed" : "unsigned",
        ...(signed && artifact.endsWith(".app") ? [runtime ? "hardened" : "NO hardened runtime"] : []),
        isStapled(artifact) ? "stapled" : "not notarized",
      ].join(", ");
      process.stdout.write(`  ${path.basename(artifact).padEnd(34)} ${state}\n`);
    }
  }

  const version = flavorVersion();
  const feed = path.join(releaseDir, "latest-mac.yml");
  process.stdout.write(
    `  ${"latest-mac.yml".padEnd(34)} ${fs.existsSync(feed) ? "present" : "missing — run installers to generate it"}\n`,
  );
  process.stdout.write(`  ${`v${version}`.padEnd(34)} ${publishState(version)}\n`);
}

/** Wipe `release/` so a build starts from nothing — no stale artifacts left to sign or upload. */
async function clean() {
  fs.rmSync(releaseDir, { recursive: true, force: true });
  process.stdout.write(`  cleaned ${rel(releaseDir)}\n`);
}

/**
 * The whole pipeline in order, from a clean slate to a published GitHub Release. Every step
 * still runs its own precondition checks, so `all` fails exactly where the matching hand-run
 * step would, and you can resume from that step by name. Cleans first so nothing stale from a
 * previous version is signed, notarized or uploaded.
 *
 * Bump `version` in package.json before running — public tags are immutable and must climb.
 *
 *     pnpm release:macos:all
 */
async function all() {
  if (platform === "macos" && process.platform !== "darwin") throw new Error("macOS release builds must run on macOS");
  requireGh();
  requireGhToken();
  await clean();
  if (platform === "windows") {
    await build();
    await publish();
    return;
  }
  // No `build()` here: `sign()` lays the bundle out again with the identity (electron-builder signs
  // as it packages, not as a pass over a finished app), so an unsigned build first would only be
  // thrown away. `release:macos:build` stays as its own step for looking at an unsigned app.
  await sign();
  await notarize();
  await makeInstallers();
  await notarizeInstallers();
  await publish();
}

// ---------------------------------------------------------------------- guardrails

/**
 * Which certificate to sign with. Left to the keychain when there is exactly one, because
 * naming it in `.env` is only useful when there is a choice to make — and a wrong guess
 * between two identities is worse than being asked.
 */
function resolveIdentity(identities = developerIdIdentities()) {
  const configured = signingIdentity();
  if (configured) return identities.find((name) => name.includes(configured)) ?? null;
  return identities.length === 1 ? identities[0] : null;
}

function requireIdentity() {
  const identities = developerIdIdentities();
  const chosen = resolveIdentity(identities);
  if (chosen) return chosen;

  throw new Error(
    identities.length === 0
      ? "no Developer ID Application certificate in the login keychain.\n" +
        "Create one at https://developer.apple.com/account/resources/certificates (choose the\n" +
        "G2 Sub-CA profile type) and install it, then run doctor again."
      : `MOAT8_SIGN_IDENTITY does not match any of:\n${identities.map((name) => `  ${name}\n`).join("")}`,
  );
}

/** Warn while there is still time to renew, since Apple sends no notice. */
async function reportCertificateExpiry() {
  const credentials = apiCredentials();
  if (!credentials) {
    // A keychain profile is opaque to everything but notarytool, so with the .p8 gone there
    // is no way to sign the JWT this check needs. Not a problem — just not available.
    heading("Certificate");
    line("expiry check", "unavailable — needs APPLE_API_KEY / _ID / _ISSUER, not a keychain profile", true);
    return;
  }

  heading("Certificate");
  let all;
  try {
    all = await listCertificates(credentials);
  } catch (error) {
    line("App Store Connect", `unreachable — ${error instanceof Error ? error.message : String(error)}`, false);
    return;
  }

  const developerIds = all.filter(isDeveloperId);
  if (developerIds.length === 0) {
    line("Developer ID", "none on the account", false);
    return;
  }

  for (const certificate of developerIds) {
    const days = Math.round((new Date(certificate.expires).getTime() - Date.now()) / 86_400_000);
    line(certificate.serial.slice(-8), `expires ${certificate.expires?.slice(0, 10)} (${days} days)`, days > 45);
  }
}

function requireSigned(artifact) {
  if (isSigned(artifact)) return;
  throw new Error(`${path.basename(artifact)} is not signed — run pnpm release:macos:sign first`);
}

function requireStapled(artifact) {
  if (isStapled(artifact)) return;
  throw new Error(`${path.basename(artifact)} has no notarization ticket — run pnpm release:macos:notarize first`);
}

function isSigned(artifact) {
  return spawnSync("codesign", ["--verify", "--deep", "--strict", artifact], { stdio: "ignore" }).status === 0;
}

function isStapled(artifact) {
  return spawnSync("xcrun", ["stapler", "validate", artifact], { stdio: "ignore" }).status === 0;
}

function displayReport(artifact) {
  const result = spawnSync("codesign", ["--display", "--verbose=2", artifact], { encoding: "utf8" });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

// -------------------------------------------------------------------------- output

function heading(text) {
  process.stdout.write(`\n${text}\n`);
}

function line(name, value, ok) {
  process.stdout.write(`  ${ok ? "✓" : "✗"} ${name.padEnd(20)} ${value}\n`);
}

function rel(target) {
  return path.relative(process.cwd(), target) || ".";
}

// -------------------------------------------------------------------- publish helpers

/** `gh` must be on PATH — it is what uploads the release, and its absence is a one-line fix. */
function requireGh() {
  if (!flavor.releasesRepo) throw new Error("Set MOAT8_DESKTOP_RELEASES_REPO to your GitHub owner/repo.");
  if (spawnSync("gh", ["--version"], { stdio: "ignore" }).status !== 0) {
    throw new Error("the GitHub CLI `gh` is not installed — see https://cli.github.com, then `gh auth login`");
  }
}

/** A repo-scoped token, from the environment or `.env`. Never the signing keychain's business. */
function requireGhToken() {
  if (process.env["GH_TOKEN"] || process.env["GITHUB_TOKEN"]) return;
  throw new Error(
    `no GH_TOKEN found — set one scoped to ${flavor.releasesRepo} alone (contents: read and write),\n` +
      `in ${envFilePath()} or the environment. It uploads the release and must reach nothing else.`,
  );
}

/** Exact Flavor/version names prevent stale builds or unrelated assets making a draft ready. */
function expectedAssets(which, version) {
  const selected = platformFlavor(flavor, which === "windows" ? "win32" : "darwin");
  const stem = `${selected.artifactStem}-${version}`;
  return which === "macos"
    ? [`${stem}-universal.dmg`, `${stem}-universal.zip`, "latest-mac.yml"]
    : [`${stem}-x64-setup.exe`, "latest.yml"];
}

function validateFeed(raw, which, version, files, readBytes) {
  const feedName = which === "macos" ? "latest-mac.yml" : "latest.yml";
  const info = parseUpdateInfo(raw, feedName, `https://github.com/${flavor.releasesRepo}`);
  const expected = expectedAssets(which, version).filter((name) => /\.(dmg|zip|exe)$/.test(name));
  if (info.version !== version || !Array.isArray(info.files) || info.files.length !== expected.length) {
    throw new Error(`${feedName} must describe exactly version ${version} and its ${which} artifacts`);
  }
  for (const name of expected) {
    const entry = info.files.find((item) => item.url === name);
    const file = files.find((item) => item.name === name);
    if (!entry || !file || typeof entry.sha512 !== "string" || !/^[A-Za-z0-9+/]{85}[AQgw]==$/.test(entry.sha512) || entry.size !== file.size) throw new Error(`${feedName}: invalid or missing ${name}`);
    if (readBytes && createHash("sha512").update(readBytes(name)).digest("base64") !== entry.sha512) {
      throw new Error(`${feedName}: SHA-512 mismatch for ${name} — rebuild installers`);
    }
  }
  if (info.path && !expected.includes(info.path)) throw new Error(`${feedName}: unexpected update path ${info.path}`);
  if (info.path && (info.sha512 !== info.files.find((item) => item.url === info.path)?.sha512 ||
    (info.size !== undefined && info.size !== info.files.find((item) => item.url === info.path)?.size))) {
    throw new Error(`${feedName}: legacy metadata does not match its file`);
  }
}

function requireAssets(assets, version) {
  const expected = expectedAssets(platform, version);
  const names = assets.map((file) => path.basename(file));
  if (expected.some((name) => !names.includes(name)) || names.some((name) => !expected.includes(name) && !expected.includes(name.replace(/\.blockmap$/, "")))) {
    throw new Error(`incomplete or stale ${platform} artifacts in ${rel(releaseDir)}; expected ${expected.join(", ")} — rebuild`);
  }
  const files = assets.map((file) => ({ name: path.basename(file), size: fs.statSync(file).size }));
  const readBytes = (name) => fs.readFileSync(path.join(releaseDir, name));
  validateFeed(readBytes(expected.at(-1)).toString("utf8"), platform, version, files, readBytes);
}

function readRelease(tag) {
  // The tag endpoint returns published releases only; this list includes authenticated drafts.
  const result = spawnSync("gh", ["api", "--paginate",
    `repos/${flavor.releasesRepo}/releases?per_page=100`,
    "--jq", `.[] | select(.tag_name == ${JSON.stringify(tag)})`], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`cannot inspect ${tag}: ${result.stderr?.trim() || result.error?.message || "gh api failed"}`);
  }
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

function completeRelease(release, version) {
  for (const which of ["macos", "windows"]) {
    const expected = expectedAssets(which, version);
    if (expected.some((name) => !release.assets.some((asset) => asset.name === name))) return false;
    const feed = release.assets.find((asset) => asset.name === expected.at(-1));
    const result = spawnSync("gh", ["api", `repos/${flavor.releasesRepo}/releases/assets/${feed.id}`,
      "-H", "Accept: application/octet-stream"], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`cannot inspect ${feed.name}: ${result.stderr?.trim() || "gh api failed"}`);
    validateFeed(result.stdout, which, version, release.assets);
  }
  return true;
}

/** Run `gh` with its output shown, and fail loudly if it does. */
function runGh(args) {
  const result = spawnSync("gh", args, { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`gh ${args[0]} ${args[1]} exited with ${result.status ?? "a signal"}`);
}

/** Release notes: a `release/RELEASE_NOTES.md` if the releaser wrote one, else a plain default. */
function releaseNotes(version) {
  const file = path.join(releaseDir, "RELEASE_NOTES.md");
  if (fs.existsSync(file)) return { flag: "--notes-file", value: file };
  return { flag: "--notes", value: `${flavor.name} ${version}` };
}

/** Best-effort publish state for `status` — must never throw, even with no gh and no token. */
function publishState(version) {
  if (!flavor.releasesRepo) return "no update repository configured";
  if (spawnSync("gh", ["--version"], { stdio: "ignore" }).status !== 0) return "unknown (gh not installed)";
  if (!(process.env["GH_TOKEN"] || process.env["GITHUB_TOKEN"])) return "unknown (no GH_TOKEN)";
  try {
    const release = readRelease(`v${version}`);
    return release ? (release.draft ? "draft — waiting for both OS builds" : "published") : "not yet published";
  } catch (error) {
    return `unknown (${error.message})`;
  }
}
