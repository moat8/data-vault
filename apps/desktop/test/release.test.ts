import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  directory: "",
  flavor: {
    id: "prod", name: "Moat8 Data Vault", releasesRepo: "moat8/prod", artifactStem: "Moat8",
    appId: "space.moat8.desktop", updaterCacheDirName: "moat8-data-vault-updater",
    vaultRootDirName: "Moat8Vault",
  },
  version: "1.2.3",
  spawn: vi.fn(),
  notarize: vi.fn(),
  buildWindows: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawnSync: state.spawn }));
vi.mock("../scripts/artifacts.mjs", () => ({
  flavor: state.flavor,
  flavorVersion: () => state.version,
  releaseDirFor: (platform: string) => path.join(state.directory, platform),
  updateAssets: (platform: string) => fs.readdirSync(path.join(state.directory, platform))
    .filter((name) => /\.(dmg|zip|exe)(\.blockmap)?$/.test(name) || /^latest(-mac)?\.yml$/.test(name))
    .map((name) => path.join(state.directory, platform, name)),
  installers: () => fs.readdirSync(path.join(state.directory, "macos"))
    .filter((name) => name.endsWith(".dmg")).map((name) => path.join(state.directory, "macos", name)),
  buildInstallers: vi.fn(), buildUnpackedApp: vi.fn(), buildWindows: state.buildWindows, findAppBundle: vi.fn(),
}));
vi.mock("../scripts/env.mjs", () => ({ loadEnv: () => null, envFilePath: () => "unused.env" }));
vi.mock("../scripts/notarize.mjs", () => ({
  notarizeCredentials: () => ["mock"], notarizeAndStaple: state.notarize,
  assertGatekeeperAccepts: vi.fn(), collectSubmission: vi.fn(), notarizeCredentialSource: vi.fn(), submissionHistory: vi.fn(),
}));

type Asset = { id: number; name: string; size: number };
type Release = { draft: boolean; assets: Asset[] };
let remote: Release | null;
let remoteBytes: Map<string, string>;
let stderr: string;
let stdout: string;
const originalArgv = process.argv;

beforeEach(() => {
  vi.resetModules();
  state.spawn.mockReset();
  state.notarize.mockReset();
  state.buildWindows.mockReset();
  state.directory = fs.mkdtempSync(path.join(os.tmpdir(), "moat8-release-"));
  fs.mkdirSync(path.join(state.directory, "macos"));
  fs.mkdirSync(path.join(state.directory, "windows"));
  Object.assign(state.flavor, { id: "prod", releasesRepo: "moat8/prod", artifactStem: "Moat8" });
  state.version = "1.2.3";
  remote = null;
  remoteBytes = new Map();
  stderr = "";
  stdout = "";
  vi.stubEnv("GH_TOKEN", "test-only");
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { stdout += text; return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((text) => { stderr += text; return true; });
  vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("exit"); });
  state.spawn.mockImplementation((_command: string, args: string[]) => {
    if (args[0] === "api") {
      if (args.includes("--paginate")) {
        return { status: 0, stdout: remote ? JSON.stringify({ ...remote, tag_name: `v${state.version}` }) : "" };
      }
      if (args[1].includes("/releases/assets/")) {
        const asset = remote!.assets.find((item) => item.id === Number(args[1].split("/").at(-1)))!;
        return { status: 0, stdout: remoteBytes.get(asset.name) };
      }
      return { status: 0, stdout: "{}" };
    }
    if (args[1] === "create") remote = { draft: true, assets: [] };
    if (args[1] === "upload") {
      for (const file of args.slice(3, args.indexOf("--repo"))) {
        remote!.assets.push({ id: remote!.assets.length + 1, name: path.basename(file), size: fs.statSync(file).size });
        if (file.endsWith(".yml")) remoteBytes.set(path.basename(file), fs.readFileSync(file, "utf8"));
      }
    }
    if (args[1] === "edit") remote!.draft = false;
    return { status: 0 };
  });
});
afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(state.directory, { recursive: true, force: true });
});

function prepare(platform: "macos" | "windows") {
  fs.mkdirSync(path.join(state.directory, platform), { recursive: true });
  const artifactStem = platform === "windows"
    ? `Moat8-Data-Vault${state.flavor.id === "dev" ? "-Dev" : ""}`
    : state.flavor.artifactStem;
  const stem = `${artifactStem}-${state.version}`;
  const names = platform === "macos" ? [`${stem}-universal.dmg`, `${stem}-universal.zip`] : [`${stem}-x64-setup.exe`];
  const files = names.map((name) => {
    const bytes = Buffer.from(`artifact ${name}`);
    fs.writeFileSync(path.join(state.directory, platform, name), bytes);
    return { url: name, size: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") };
  });
  const feedName = platform === "macos" ? "latest-mac.yml" : "latest.yml";
  fs.writeFileSync(path.join(state.directory, platform, feedName), JSON.stringify({
    version: state.version, files, path: files.at(-1)!.url, sha512: files.at(-1)!.sha512,
  }));
  return { names, feedName };
}

async function run(platform = "macos", step = "publish") {
  process.argv = ["node", "release.mjs", platform, step];
  try {
    await import("../scripts/release.mjs");
    return true;
  } catch (error) {
    if ((error as Error).message !== "exit") throw error;
    return false;
  }
}
function commands(operation: string) {
  return state.spawn.mock.calls.filter(([, args]) => args[0] === "release" && args[1] === operation).map(([, args]) => args);
}
function stageOther(platform: "macos" | "windows") {
  prepare(platform);
  remote = { draft: true, assets: fs.readdirSync(path.join(state.directory, platform)).map((name, index) => {
    const file = path.join(state.directory, platform, name);
    if (name.endsWith(".yml")) remoteBytes.set(name, fs.readFileSync(file, "utf8"));
    return { id: index + 1, name, size: fs.statSync(file).size };
  }) };
}

describe("platform release publishing", () => {

  it.each(["gh: Bad credentials (HTTP 401)", "network timeout", "gh: Forbidden (HTTP 403)"])("never creates a draft after lookup failure: %s", async (message) => {
    prepare("macos");
    state.spawn.mockImplementation((_command: string, args: string[]) => args[0] === "api" ? { status: 1, stderr: message } : { status: 0 });
    expect(await run()).toBe(false);
    expect(commands("create")).toHaveLength(0);
    expect(commands("upload")).toHaveLength(0);
  });

  it.each(["version", "filename", "size", "checksum"])("rejects the other OS feed with mismatched %s", async (problem) => {
    prepare("windows"); stageOther("macos");
    const info = JSON.parse(remoteBytes.get("latest-mac.yml")!);
    if (problem === "version") info.version = "1.2.2";
    if (problem === "filename") info.files[0].url = "foreign.dmg";
    if (problem === "size") info.files[0].size++;
    if (problem === "checksum") info.files[0].sha512 = "abc";
    remoteBytes.set("latest-mac.yml", JSON.stringify(info));
    expect(await run("windows")).toBe(false);
    expect(commands("edit")).toHaveLength(0);
  });

  it.each(["dmg", "zip"])("refreshes DMG metadata after stapling while keeping legacy %s metadata aligned", async (legacy) => {
    const { names } = prepare("macos");
    const dmg = path.join(state.directory, "macos", names[0]);
    const feed = path.join(state.directory, "macos", "latest-mac.yml");
    const original = JSON.parse(fs.readFileSync(feed, "utf8"));
    const picked = original.files[legacy === "dmg" ? 0 : 1];
    Object.assign(original, { path: picked.url, sha512: picked.sha512, size: picked.size });
    fs.writeFileSync(feed, JSON.stringify(original));
    fs.writeFileSync(`${dmg}.blockmap`, "old blockmap");
    state.notarize.mockImplementation((file: string) => fs.appendFileSync(file, "staple ticket"));
    expect(await run("macos", "notarize-installers")).toBe(true);
    expect(fs.existsSync(`${dmg}.blockmap`)).toBe(false);
    vi.resetModules();
    expect(await run()).toBe(true);
    expect(remoteBytes.get("latest-mac.yml")).toContain(original.files[1].sha512);
  });
});
