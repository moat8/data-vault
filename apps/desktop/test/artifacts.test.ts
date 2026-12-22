import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  spawnSync: vi.fn(() => ({ status: 0, stdout: "123\n", stderr: "" })),
}));
vi.mock("node:child_process", () => commands);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

describe("desktop packaging artifacts", () => {
  it.each(["prod", "dev"])("builds unsigned Windows x64 in its own %s directory", async (flavor) => {
    const repo = `vault-desktop-${flavor}`;
    vi.stubEnv("MOAT8_FLAVOR", flavor);
    vi.stubEnv("MOAT8_DESKTOP_RELEASES_REPO", `example-org/${repo}`);
    vi.resetModules();
    const artifacts = await import("../scripts/artifacts.mjs");
    artifacts.buildWindows();

    const [bundle, builder] = commands.execFileSync.mock.calls;
    expect(commands.execFileSync).toHaveBeenCalledTimes(2);
    expect(bundle[1][0]).toMatch(/bundle\.mjs$/);
    expect(builder[0]).toBe(process.execPath);
    expect(builder[1]).toEqual(expect.arrayContaining([
      "--config", "scripts/windows-builder.cjs",
      "--win", "--x64", "--publish", "never", "-c.win.signExecutable=false",
      `-c.directories.output=${path.join("release", flavor, "windows")}`,
      "-c.publish.provider=github", "-c.publish.owner=example-org", `-c.publish.repo=${repo}`,
      `-c.productName=Moat8 Data Vault${flavor === "dev" ? " Dev" : ""}`,
      `-c.extraMetadata.productName=Moat8 Data Vault${flavor === "dev" ? " Dev" : ""}`,
      `-c.appId=space.moat8.desktop${flavor === "dev" ? ".dev" : ""}`,
      `-c.nsis.artifactName=Moat8-Data-Vault${flavor === "dev" ? "-Dev" : ""}-\${version}-\${arch}-setup.\${ext}`,
      `-c.nsis.uninstallDisplayName=Moat8 Data Vault${flavor === "dev" ? " Dev" : ""} \${version}`,
    ]));
    expect(builder[1].some((arg: string) => arg.startsWith("-c.nsis.shortcutName="))).toBe(false);
    expect(builder[1].some((arg: string) => /next/i.test(arg))).toBe(false);
    expect(builder[2].env.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    expect(artifacts.releaseDirFor("windows")).not.toBe(artifacts.releaseDirFor("macos"));
    expect(artifacts.releaseDirFor("macos")).toBe(path.join(artifacts.releaseDir, "macos"));
  });

  it.each(["prod", "dev"])("preserves the %s macOS packaging identity", async (flavor) => {
    vi.stubEnv("MOAT8_FLAVOR", flavor);
    const artifacts = await import("../scripts/artifacts.mjs");
    artifacts.buildInstallers("/tmp/app.app");
    expect(commands.execFileSync.mock.calls[0][1]).toEqual(expect.arrayContaining([
      "--mac",
      `-c.productName=Moat8 Data Vault${flavor === "dev" ? " Dev" : ""}`,
      `-c.extraMetadata.productName=Moat8 Data Vault${flavor === "dev" ? " Dev" : ""}`,
      `-c.appId=space.moat8.desktop${flavor === "dev" ? ".dev" : ""}`,
      `-c.artifactName=Moat8-Data-Vault${flavor === "dev" ? "-Dev" : ""}-\${version}-\${arch}.\${ext}`,
    ]));
  });

  it("keeps unpacked Windows builds available without an installer", async () => {
    const { buildWindows } = await import("../scripts/artifacts.mjs");
    buildWindows({ unpacked: true });
    expect(commands.execFileSync.mock.calls.at(-1)?.[1]).toContain("--dir");
  });

  it.each(["macos", "windows"])("selects only the %s upload set", async (platform) => {
    const { releaseDirFor, updateAssets } = await import("../scripts/artifacts.mjs");
    const directory = releaseDirFor(platform);
    const names = ["app.dmg", "app.zip", "app.zip.blockmap", "app.exe", "app.exe.blockmap",
      "latest-mac.yml", "latest.yml", "builder-debug.yml", "RELEASE_NOTES.md"];
    vi.spyOn(fs, "existsSync").mockReturnValue(true);
    vi.spyOn(fs, "readdirSync").mockReturnValue(names as never);
    const selected = platform === "macos"
      ? ["app.dmg", "app.zip", "app.zip.blockmap", "latest-mac.yml"]
      : ["app.exe", "app.exe.blockmap", "latest.yml"];
    expect(updateAssets(platform)).toEqual(selected.map((name) => path.join(directory, name)));
    expect(fs.readdirSync).toHaveBeenCalledWith(directory);
  });

  it("does not allow a platform name to escape the Flavor directory", async () => {
    const { releaseDirFor } = await import("../scripts/artifacts.mjs");
    expect(() => releaseDirFor("../dev")).toThrow("unknown packaging platform");
  });
});
