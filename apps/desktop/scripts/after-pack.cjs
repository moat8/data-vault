const { execFileSync } = require("node:child_process");
const { mkdirSync, readdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const { selectFlavor, platformFlavor } = require("../flavors.cjs");

/**
 * Write `app-update.yml` into the packaged app's Resources.
 *
 * electron-updater reads this file at runtime to learn its update feed (the GitHub releases
 * repo). electron-builder normally emits it when it packages an *updatable* target — but our
 * release pipeline builds the `.app` with `--dir` and then wraps it with `--prepackaged` (so
 * notarization can sit between sign and installers), and neither path writes it. Without it the
 * shipped app fails on launch with `ENOENT … app-update.yml`.
 *
 * `afterPack` runs after the bundle is assembled but BEFORE code signing, so the file is sealed
 * inside the signed, notarized `.app`. Its contents are the Flavor's row in `flavors.cjs` — the
 * same row the packaging script passes to electron-builder.
 *
 * It also registers the app's enrollment URL scheme in the macOS Info.plist.
 *
 * CommonJS (`.cjs`) on purpose: electron-builder loads the hook with `require`, and this stays
 * unambiguous regardless of the package's ESM `type`.
 */
module.exports = async function afterPack(context) {
  if (!["darwin", "win32"].includes(context.electronPlatformName)) return;

  // The same row `bundle.mjs` compiled into the main process: electron-builder runs this hook in
  // its own process, and `MOAT8_FLAVOR` reaches it because a child inherits the environment.
  const flavor = platformFlavor(selectFlavor(), context.electronPlatformName);
  const [owner, repo] = flavor.releasesRepo.split("/");

  const app = `${context.packager.appInfo.productFilename}.app`;
  const target = context.electronPlatformName === "darwin"
    ? path.join(context.appOutDir, app, "Contents", "Resources", "app-update.yml")
    : path.join(context.appOutDir, "resources", "app-update.yml");
  if (flavor.releasesRepo) {
    const yml =
      "provider: github\n" +
      `owner: ${owner}\n` +
      `repo: ${repo}\n` +
      `updaterCacheDirName: ${flavor.updaterCacheDirName}\n`;
    writeFileSync(target, yml);
    process.stdout.write(`  • app-update.yml written into ${target} (${flavor.releasesRepo})\n`);
  }

  if (context.electronPlatformName !== "darwin") return;

  const plist = path.join(context.appOutDir, app, "Contents", "Info.plist");
  // Finder requires the raw display name to match the bundle filename before using localized names.
  execFileSync("plutil", ["-replace", "CFBundleDisplayName", "-string", context.packager.appInfo.productFilename, plist]);
  const resources = path.dirname(target);
  mkdirSync(path.join(resources, "en.lproj"), { recursive: true });
  for (const locale of readdirSync(resources, { withFileTypes: true })) {
    if (!locale.isDirectory() || !locale.name.endsWith(".lproj")) continue;
    // Electron resolves helpers from raw CFBundleName; localized keys only change visible names.
    writeFileSync(path.join(resources, locale.name, "InfoPlist.strings"),
      `"CFBundleDisplayName" = "${flavor.displayName}";\n"CFBundleName" = "${flavor.displayName}";\n`);
  }
  const urlTypes = [{ CFBundleURLName: flavor.name, CFBundleURLSchemes: [flavor.urlScheme] }];
  execFileSync("plutil", ["-replace", "CFBundleURLTypes", "-json", JSON.stringify(urlTypes), plist]);
  process.stdout.write(`  • ${flavor.urlScheme}:// claimed in ${app}\n`);
};
