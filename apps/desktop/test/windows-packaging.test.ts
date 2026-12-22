import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const afterPack = createRequire(import.meta.url)("../scripts/after-pack.cjs");
let directory: string;
beforeEach(async () => { directory = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-packaging-")); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await fsp.rm(directory, { recursive: true, force: true });
});

describe("packaged update configuration", () => {
  it("does not write an update feed without a configured repository", async () => {
    vi.stubEnv("MOAT8_DESKTOP_RELEASES_REPO", "");
    const resources = path.join(directory, "resources");
    await fsp.mkdir(resources);
    await afterPack({ electronPlatformName: "win32", appOutDir: directory, packager: { appInfo: { productFilename: "Moat8" } } });
    expect(await fsp.readdir(resources)).toEqual([]);
  });

  it.each([
    ["prod", "vault-desktop-releases", "moat8-data-vault-updater"],
    ["dev", "vault-desktop-dev-releases", "moat8-data-vault-dev-updater"],
  ])("keeps the %s Windows feed and cache isolated", async (flavor, repo, cache) => {
    vi.stubEnv("MOAT8_FLAVOR", flavor);
    vi.stubEnv("MOAT8_DESKTOP_RELEASES_REPO", `example-org/${repo}`);
    await fsp.mkdir(path.join(directory, "resources"));
    await afterPack({ electronPlatformName: "win32", appOutDir: directory, packager: { appInfo: { productFilename: "Moat8" } } });
    expect(await fsp.readFile(path.join(directory, "resources/app-update.yml"), "utf8"))
      .toBe(`provider: github\nowner: example-org\nrepo: ${repo}\nupdaterCacheDirName: ${cache}\n`);
  });

  it.skipIf(process.platform !== "darwin").each([
    ["prod", "vault-desktop-releases", "moat8-data-vault-updater", "Moat8 Data Vault", "Moat8 Data Vault", "moat8vault"],
    ["dev", "vault-desktop-dev-releases", "moat8-data-vault-dev-updater", "Moat8 Data Vault Dev", "Moat8 Data Vault Dev", "moat8vault-dev"],
  ])("retains macOS identity, %s feed and URL scheme while renaming the display", async (flavor, repo, cache, name, displayName, scheme) => {
    vi.stubEnv("MOAT8_FLAVOR", flavor);
    vi.stubEnv("MOAT8_DESKTOP_RELEASES_REPO", `example-org/${repo}`);
    const resources = path.join(directory, `${name}.app/Contents/Resources`);
    await fsp.mkdir(path.join(resources, "ru.lproj"), { recursive: true });
    const plist = path.join(resources, "../Info.plist");
    await fsp.writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${name}</string><key>CFBundleIdentifier</key><string>space.moat8.desktop${flavor === "dev" ? ".dev" : ""}</string></dict></plist>`);
    await afterPack({ electronPlatformName: "darwin", appOutDir: directory, packager: { appInfo: { productFilename: name } } });
    expect(await fsp.readFile(path.join(resources, "app-update.yml"), "utf8"))
      .toBe(`provider: github\nowner: example-org\nrepo: ${repo}\nupdaterCacheDirName: ${cache}\n`);
    expect(JSON.parse(execFileSync("plutil", ["-extract", "CFBundleURLTypes", "json", "-o", "-", plist], { encoding: "utf8" })))
      .toEqual([{ CFBundleURLName: name, CFBundleURLSchemes: [scheme] }]);
    const info = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }));
    expect(info.CFBundleDisplayName).toBe(name);
    expect(info.CFBundleName).toBe(name);
    expect(info.CFBundleExecutable).toBe(name);
    expect(info.CFBundleIdentifier).toBe(`space.moat8.desktop${flavor === "dev" ? ".dev" : ""}`);
    for (const locale of ["en", "ru"]) {
      const localized = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", path.join(resources, `${locale}.lproj/InfoPlist.strings`)], { encoding: "utf8" }));
      expect(localized).toEqual({ CFBundleDisplayName: displayName, CFBundleName: displayName });
    }
  });
});
