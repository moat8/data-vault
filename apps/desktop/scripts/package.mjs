import path from "node:path";
import { buildInstallers, buildLinux, buildUnpackedApp, buildWindows, releaseDirFor } from "./artifacts.mjs";

/**
 * Unsigned builds, for local testing.
 *
 * These are explicitly unsigned: `mac.identity=null`, so a Developer ID sitting in the
 * keychain is never picked up by accident. Anything destined for another machine goes
 * through `release.mjs` instead, one reviewable step at a time — signing and notarization
 * are slow, credentialed and easy to get subtly wrong, which is exactly the combination that
 * should not hide inside a single command.
 *
 *   node scripts/package.mjs           unsigned .dmg / .zip
 *   node scripts/package.mjs --dir     unsigned .app only (fast)
 *   node scripts/package.mjs --linux   AppImage (nothing to sign)
 *   node scripts/package.mjs --win     unsigned Windows x64 installer
 *   node scripts/package.mjs --win --dir  unpacked Windows app
 */

const flags = new Set(process.argv.slice(2));

if (["--win", "--mac", "--linux"].filter((flag) => flags.has(flag)).length > 1) {
  throw new Error("Build one platform at a time: --win, --mac or --linux.");
}
const windows = flags.has("--win") ||
  (process.platform === "win32" && !flags.has("--mac") && !flags.has("--linux"));
const platform = windows ? "windows" : flags.has("--linux") ? "linux" : "macos";
const releaseDir = releaseDirFor(platform);

if (windows) {
  buildWindows({ unpacked: flags.has("--dir") });
} else if (flags.has("--linux") && !flags.has("--mac")) {
  buildLinux();
} else {
  const appBundle = buildUnpackedApp();
  if (!flags.has("--dir")) buildInstallers(appBundle);
}

process.stdout.write(
  `\nUnsigned build in ${path.relative(process.cwd(), releaseDir) || "."}\n` +
    (windows
      ? "For local testing only: unsigned Windows build. SmartScreen may warn. No release was published.\n"
      : "For local testing only. Right-click → Open to run it; it will not pass Gatekeeper\n" +
        "elsewhere. Use `pnpm release:macos:*` for a build other people can run.\n"),
);
