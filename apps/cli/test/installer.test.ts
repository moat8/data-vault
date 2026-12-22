import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Flavor, selectFlavor } from "../flavors.cjs";
import { INSTALLER_FILE, renderInstaller, writeInstaller } from "../scripts/installer.mjs";
import {
  type Machine,
  hostShells,
  hostTool,
  listTree,
  standInBinary,
  startMachine,
  writeFakeProbes,
} from "./support/installer-machine.js";

const flavors = {
  prod: selectFlavor({ MOAT8_CLI_RELEASES_REPO: "example-org/vault-cli-releases" }),
  dev: selectFlavor({ MOAT8_FLAVOR: "dev", MOAT8_CLI_RELEASES_REPO: "example-org/vault-cli-dev-releases" }),
};

/**
 * The Installer — `install.sh`, generated per Flavor by `scripts/installer.mjs` — from its outside:
 * the generated script run by a real POSIX shell on a machine made of temporary directories, against
 * a stand-in releases repo on `127.0.0.1` (the test-only feed-origin override). What is observed is
 * what a person would see: the files on disk, their shell profiles, what was downloaded, and what the
 * script printed. See `support/installer-machine.ts` for what the machine is, and is not, allowed to
 * touch.
 */

let probes: string;
beforeAll(async () => {
  probes = await writeFakeProbes(await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-installer-probes-")));
});
afterAll(async () => {
  await fsp.rm(probes, { recursive: true, force: true });
});

let scratch: string;
let machine: Machine;
beforeEach(async () => {
  scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-installer-"));
});
afterEach(async () => {
  await machine?.close();
  await fsp.rm(scratch, { recursive: true, force: true });
});

const start = (flavor: Flavor): Promise<Machine> => startMachine(flavor, scratch, probes);

const PROD_FEED = "/example-org/vault-cli-releases/releases/latest/download/latest.json";

describe("the generated Installer", () => {
  /** The value a line `NAME='…'` of the generated script sets. */
  const baked = (script: string, name: string): string | undefined =>
    new RegExp(`^${name}='([^']*)'$`, "m").exec(script)?.[1];

  it("bakes in prod's names and addresses", () => {
    const script = renderInstaller(flavors.prod);
    expect(baked(script, "COMMAND")).toBe("moat8");
    expect(baked(script, "RELEASES_REPO")).toBe("example-org/vault-cli-releases");
    expect(baked(script, "CONFIG_DIR_NAME")).toBe(".moat8");
    expect(baked(script, "INSTALLER_URL")).toBe("https://github.com/example-org/vault-cli-releases/releases/latest/download/install.sh");
    expect(baked(script, "FEED_ORIGIN")).toBe("https://github.com");
    expect(baked(script, "FEED_LATEST_PATH")).toBe(PROD_FEED);
    expect(baked(script, "FEED_PINNED_PATH_HEAD")).toBe("/example-org/vault-cli-releases/releases/download/v");
    expect(baked(script, "FEED_PINNED_PATH_TAIL")).toBe("/latest.json");
    expect(baked(script, "SUPPORTED_SCHEMA_VERSION")).toBe("1");
  });

  it("bakes in dev's, and none of prod's", () => {
    const script = renderInstaller(flavors.dev);
    expect(baked(script, "COMMAND")).toBe("moat8-dev");
    expect(baked(script, "RELEASES_REPO")).toBe("example-org/vault-cli-dev-releases");
    expect(baked(script, "CONFIG_DIR_NAME")).toBe(".moat8-dev");
    expect(baked(script, "INSTALLER_URL")).toBe("https://github.com/example-org/vault-cli-dev-releases/releases/latest/download/install.sh");
    expect(baked(script, "FEED_LATEST_PATH")).toBe("/example-org/vault-cli-dev-releases/releases/latest/download/latest.json");
    expect(script).not.toContain(flavors.prod.releasesRepo);
    expect(script).not.toContain(flavors.prod.installerUrl);
  });

  it("leaves no placeholder unfilled", () => {
    for (const flavor of Object.values(flavors)) expect(renderInstaller(flavor)).not.toMatch(/@[A-Z][A-Z_]*@/);
  });

  it("quotes every value as one shell word, whatever it holds", () => {
    const odd = { ...flavors.prod, command: "it's $(odd) `odder`" };
    const assignments = renderInstaller(odd)
      .split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line));
    const shell = spawnSync("/bin/sh", ["-c", `${assignments.join("\n")}\nprintf '%s' "$COMMAND"`], { encoding: "utf8" });
    expect(shell.stdout).toBe("it's $(odd) `odder`");
  });

  it.each(hostShells().map((shell) => [shell.join(" "), shell] as const))("parses under %s", (_, shell) => {
    for (const flavor of Object.values(flavors)) {
      const file = path.join(scratch, `${flavor.id}-${INSTALLER_FILE}`);
      fs.writeFileSync(file, renderInstaller(flavor));
      const parsed = spawnSync(shell[0]!, [...shell.slice(1), "-n", file], { encoding: "utf8" });
      expect(parsed.stderr).toBe("");
      expect(parsed.status).toBe(0);
    }
  });

  it.skipIf(!hostTool("shellcheck"))("passes shellcheck as POSIX sh", () => {
    for (const flavor of Object.values(flavors)) {
      const file = writeInstaller(flavor, fs.mkdtempSync(path.join(scratch, `${flavor.id}-`)));
      const checked = spawnSync("shellcheck", ["--shell=sh", file], { encoding: "utf8" });
      expect(checked.stdout).toBe("");
      expect(checked.status).toBe(0);
    }
  });
});

describe("on a clean Mac", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
  });

  it("installs the verified binary to ~/.local/bin and says what to do next", async () => {
    const run = await machine.run();

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    const installed = path.join(machine.home, ".local", "bin", "moat8");
    expect(fs.readFileSync(installed, "utf8")).toBe(standInBinary(flavors.prod, "1.2.3"));
    expect(fs.statSync(installed).mode & 0o111).not.toBe(0);
    expect(machine.requests).toEqual([
      PROD_FEED,
      "/example-org/vault-cli-releases/releases/download/v1.2.3/moat8-darwin-arm64.gz",
    ]);
    expect(run.stdout).toContain("moat8 1.2.3 installed to");
    expect(run.stdout).toMatch(/moat8 enroll <setup code>[\s\S]*moat8 install\b/);
    // Nothing of the download is left behind: not the staged file beside the target, not the scratch.
    expect(await listTree(machine.tmp)).toEqual([]);
    expect((await listTree(machine.bin)).filter((file) => file.startsWith("."))).toEqual([]);
  });
});

describe.each(hostShells().map((shell) => [shell.join(" "), shell] as const))("under %s", (_, shell) => {
  it("installs, and a second run is the same install", async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
    fs.writeFileSync(path.join(machine.home, ".profile"), "");

    expect(await machine.run({}, { shell })).toMatchObject({ code: 0, stderr: "" });
    expect(await machine.run({}, { shell })).toMatchObject({ code: 0, stderr: "" });

    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.3"));
    expect(fs.readFileSync(path.join(machine.home, ".profile"), "utf8")).toBe('\n. "$HOME/.local/bin/env"\n');
  });
});

describe("the dev Flavor", () => {
  it("installs moat8-dev from the dev releases repo, and names moat8-dev in every next step", async () => {
    machine = await start(flavors.dev);
    machine.publish({ version: "1.2.3-dev.58" });

    const run = await machine.run();

    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(machine.bin, "moat8-dev"), "utf8")).toBe(standInBinary(flavors.dev, "1.2.3-dev.58"));
    expect(machine.requests).toEqual([
      "/example-org/vault-cli-dev-releases/releases/latest/download/latest.json",
      "/example-org/vault-cli-dev-releases/releases/download/v1.2.3-dev.58/moat8-dev-darwin-arm64.gz",
    ]);
    expect(run.stdout).toContain("moat8-dev 1.2.3-dev.58 installed to");
    expect(run.stdout).toMatch(/moat8-dev enroll <setup code>[\s\S]*moat8-dev install\b/);
  });
});

/** An install of 1.2.2 already in place, as an earlier run of the Installer left it. */
async function installedBefore(machine: Machine): Promise<string> {
  machine.publish({ version: "1.2.2" });
  expect((await machine.run()).code).toBe(0);
  return fs.readFileSync(path.join(machine.bin, "moat8"), "utf8");
}

describe("a download that is not what the Release published", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
  });

  it("is refused on a sha256 mismatch, before anything is unpacked or run, and the install in place stays", async () => {
    const before = await installedBefore(machine);
    machine.publish({
      version: "1.2.3",
      feed: (feed) => {
        feed.artifacts["darwin-arm64"]!.sha256 = "0".repeat(64);
        return feed;
      },
    });

    const run = await machine.run();

    expect(run.code).not.toBe(0);
    expect(run.stderr).toMatch(/checksum mismatch for darwin-arm64: expected 0{64}, got [0-9a-f]{64}\. Nothing has been installed\./);
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(before);
    expect(await listTree(machine.tmp)).toEqual([]);
    expect((await listTree(machine.bin)).filter((file) => file.startsWith("."))).toEqual([]);
  });

  it("is refused when it does not run on this machine, and the install in place stays", async () => {
    const before = await installedBefore(machine);
    machine.publish({ version: "1.2.3", binary: () => "#!/bin/sh\necho 'Exec format error' >&2\nexit 126\n" });

    const run = await machine.run();

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("the downloaded moat8 1.2.3 did not run on this machine (darwin-arm64)");
    expect(run.stderr).toContain("Exec format error");
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(before);
    expect((await listTree(machine.bin)).filter((file) => file.startsWith("."))).toEqual([]);
  });

  it("is refused when it runs but is another build — another Flavor's, or another version", async () => {
    const before = await installedBefore(machine);
    machine.publish({ version: "1.2.3", binary: () => standInBinary(flavors.prod, "1.2.3", { says: "moat8-dev 1.2.3" }) });

    const run = await machine.run();

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain('the downloaded file says it is "moat8-dev 1.2.3", not moat8 1.2.3');
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(before);
  });

  it("is refused before any download when the Feed has a shape this Installer does not read", async () => {
    machine.publish({ version: "1.2.3", feed: (feed) => ({ ...feed, schemaVersion: 2 }) });

    const run = await machine.run();

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("the Update Feed is schema version 2, and this installer reads 1");
    expect(run.stderr).toContain("curl -fsSL https://github.com/example-org/vault-cli-releases/releases/latest/download/install.sh | sh");
    expect(machine.requests).toEqual([PROD_FEED]);
  });

  it("is refused when the Release has no build for this machine", async () => {
    machine.publish({
      version: "1.2.3",
      feed: (feed) => {
        delete feed.artifacts["darwin-arm64"];
        return feed;
      },
    });

    const run = await machine.run();

    expect(run.stderr).toContain("moat8 1.2.3 is not published for darwin-arm64");
    expect(machine.requests).toEqual([PROD_FEED]);
    // Not even an empty ~/.local/bin: it is made only once there is something to put in it.
    expect(fs.existsSync(path.join(machine.home, ".local"))).toBe(false);
  });
});

describe("MOAT8_VERSION", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.2", latest: false });
    machine.publish({ version: "1.2.3" });
  });

  it("installs that Release, read from its own Feed, and says how to stay on it", async () => {
    const run = await machine.run({ MOAT8_VERSION: "1.2.2" });

    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.2"));
    expect(machine.requests).toEqual([
      "/example-org/vault-cli-releases/releases/download/v1.2.2/latest.json",
      "/example-org/vault-cli-releases/releases/download/v1.2.2/moat8-darwin-arm64.gz",
    ]);
    expect(run.stdout).toContain(`"pinnedVersion": "1.2.2"\nin ${path.join(machine.home, ".moat8", "config.json")}`);
  });

  it("takes the tag's spelling too", async () => {
    expect((await machine.run({ MOAT8_VERSION: "v1.2.2" })).code).toBe(0);
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.2"));
  });

  it("refuses a version that was never released", async () => {
    const run = await machine.run({ MOAT8_VERSION: "9.9.9" });

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("is 9.9.9 a released version of moat8?");
    expect(await listTree(machine.home)).toEqual([]);
  });

  it("refuses a Release whose Feed names another version", async () => {
    machine.publish({ version: "1.2.1", latest: false, feed: (feed) => ({ ...feed, version: "1.2.0" }) });

    const run = await machine.run({ MOAT8_VERSION: "1.2.1" });

    expect(run.stderr).toContain("asked for 1.2.1, but the Update Feed of that Release says 1.2.0");
    expect(await listTree(machine.home)).toEqual([]);
  });

  it("refuses what is not a version at all, before asking the network", async () => {
    const run = await machine.run({ MOAT8_VERSION: "1.2.2/../../evil" });

    expect(run.stderr).toContain("MOAT8_VERSION=1.2.2/../../evil is not a version");
    expect(machine.requests).toEqual([]);
  });
});

describe("MOAT8_BIN", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
  });

  it("installs into that directory instead, and puts that directory on PATH", async () => {
    const custom = path.join(scratch, "opt", "bin");
    fs.writeFileSync(path.join(machine.home, ".profile"), "# a profile\n");

    const run = await machine.run({ MOAT8_BIN: `${custom}/` });

    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(custom, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.3"));
    expect(fs.existsSync(path.join(machine.bin, "moat8"))).toBe(false);
    expect(fs.readFileSync(path.join(machine.home, ".profile"), "utf8")).toBe(`# a profile\n\n. "${custom}/env"\n`);
    expect(fs.readFileSync(path.join(custom, "env"), "utf8")).toContain(`export PATH="${custom}:\${PATH}"`);
  });

  it("refuses a directory it cannot write, rather than reaching for sudo", async () => {
    const locked = path.join(scratch, "locked");
    fs.mkdirSync(locked, { mode: 0o555 });

    const run = await machine.run({ MOAT8_BIN: locked });

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain(`the install directory ${locked} is not writable by`);
    expect(run.stderr).toContain("rather than running this under sudo");
    expect(machine.requests).toEqual([PROD_FEED]);
  });
});

/** The line a profile gets, for the default install directory. */
const SOURCE_LINE = '. "$HOME/.local/bin/env"';

describe("PATH", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
  });

  const profile = (name: string): string => path.join(machine.home, name);
  const read = (name: string): string => fs.readFileSync(profile(name), "utf8");

  it("adds one line sourcing an env file of ours to every profile that exists, and says how to fix this shell", async () => {
    for (const name of [".profile", ".bashrc", ".zshrc"]) fs.writeFileSync(profile(name), `# ${name}\n`);
    fs.mkdirSync(path.join(machine.home, ".config", "fish"), { recursive: true });

    const run = await machine.run();

    expect(run.code).toBe(0);
    for (const name of [".profile", ".bashrc", ".zshrc"]) expect(read(name)).toBe(`# ${name}\n\n${SOURCE_LINE}\n`);
    expect(read(".config/fish/conf.d/moat8.fish")).toBe(`\nsource "$HOME/.local/bin/env.fish"\n`);
    // Only what exists is edited: no bash login profile, no .zshenv appeared.
    expect(fs.existsSync(profile(".bash_profile"))).toBe(false);
    expect(fs.existsSync(profile(".zshenv"))).toBe(false);
    expect(run.stdout).toContain(`\n  . "${machine.bin}/env"\n`);
  });

  it("writes an env file that puts the directory first on PATH once, however often it is sourced", async () => {
    fs.writeFileSync(profile(".profile"), "");
    expect((await machine.run()).code).toBe(0);

    const env = path.join(machine.bin, "env");
    const shell = spawnSync("/bin/sh", ["-c", `. "${env}"; . "${env}"; printf '%s' "$PATH"`], {
      env: { HOME: machine.home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(shell.stdout).toBe(`${machine.bin}:/usr/bin:/bin`);
  });

  it("is idempotent: running the Installer again changes no profile and installs the same file", async () => {
    const edited = [".profile", ".bash_profile", ".bashrc", ".zshrc", ".config/fish/conf.d/moat8.fish"];
    for (const name of [".profile", ".bash_profile", ".bashrc", ".zshrc"]) fs.writeFileSync(profile(name), "");
    fs.mkdirSync(path.join(machine.home, ".config", "fish"), { recursive: true });

    expect((await machine.run()).code).toBe(0);
    const once = edited.map(read);
    expect(once.every((text) => text.includes("/.local/bin/env"))).toBe(true);
    const again = await machine.run();

    expect(again.code).toBe(0);
    expect(edited.map(read)).toEqual(once);
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.3"));
  });

  it("counts a line uv already wrote for the same directory as its own", async () => {
    fs.writeFileSync(profile(".zshrc"), `export FOO=1\n${SOURCE_LINE}\n`);

    expect((await machine.run()).code).toBe(0);

    expect(read(".zshrc")).toBe(`export FOO=1\n${SOURCE_LINE}\n`);
  });

  it("creates .zshrc for a zsh login shell that has none — a new Mac account", async () => {
    const run = await machine.run({ SHELL: "/bin/zsh" });

    expect(run.code).toBe(0);
    expect(read(".zshrc")).toBe(`\n${SOURCE_LINE}\n`);
  });

  it("says so, and still names the fix for this shell, when there is no profile to add the line to", async () => {
    const run = await machine.run({ SHELL: "/bin/bash" });

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("there was no shell profile here to add it to");
    expect(run.stdout).toContain(`. "${machine.bin}/env"`);
  });

  it("gives a fish user fish's own command for this shell", async () => {
    fs.mkdirSync(path.join(machine.home, ".config", "fish"), { recursive: true });

    const run = await machine.run({ SHELL: "/usr/local/bin/fish" });

    expect(run.stdout).toContain(`source "${machine.bin}/env.fish"`);
  });

  it("changes nothing when the directory is already on PATH", async () => {
    fs.writeFileSync(profile(".zshrc"), "# mine\n");
    machine.path = `${machine.bin}:${machine.tools}`;

    const run = await machine.run();

    expect(run.code).toBe(0);
    expect(read(".zshrc")).toBe("# mine\n");
    expect(fs.existsSync(path.join(machine.bin, "env"))).toBe(false);
    expect(run.stdout).not.toContain("This shell will not see it");
  });

  it("knows the directory is on PATH when PATH spells it with a trailing slash, or through a link", async () => {
    fs.writeFileSync(profile(".zshrc"), "# mine\n");
    fs.mkdirSync(machine.bin, { recursive: true });
    const link = path.join(scratch, "linked-bin");
    fs.symlinkSync(machine.bin, link);

    for (const spelled of [`${machine.bin}/`, link]) {
      machine.path = `${spelled}:${machine.tools}`;
      const run = await machine.run();
      expect(run.code).toBe(0);
      expect(run.stdout).not.toContain("This shell will not see it");
    }
    expect(read(".zshrc")).toBe("# mine\n");
  });

  it("touches no profile under MOAT8_NO_MODIFY_PATH, and says how to run the command anyway", async () => {
    fs.writeFileSync(profile(".zshrc"), "# mine\n");
    fs.mkdirSync(path.join(machine.home, ".config", "fish"), { recursive: true });

    const run = await machine.run({ MOAT8_NO_MODIFY_PATH: "1", SHELL: "/bin/zsh" });

    expect(run.code).toBe(0);
    expect(await listTree(machine.home)).toEqual([".local/bin/moat8", ".zshrc"]);
    expect(read(".zshrc")).toBe("# mine\n");
    expect(run.stdout).toContain(`"${path.join(machine.bin, "moat8")}" --version`);
  });
});

/**
 * An existing CLI from another repository with the same command, install path and config directory.
 */
const FOREIGN_BINARY = "#!/bin/sh\n# example/legacy-cli-releases\necho 'moat8 0.3.0'\n";
const FOREIGN_CONFIG = JSON.stringify({
  installId: "foreign-install-id",
  clientName: "laptop · CLI",
  baseUrl: "https://vault.example.test",
  vaults: [],
});

describe("another client's install", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
  });

  it("is refused at the install path, left exactly as it was, and the message says how to remove it", async () => {
    fs.mkdirSync(machine.bin, { recursive: true });
    const target = path.join(machine.bin, "moat8");
    fs.writeFileSync(target, FOREIGN_BINARY, { mode: 0o755 });

    const run = await machine.run();

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain(`${target} is not this client's moat8.`);
    expect(run.stderr).toContain(`"${target}" uninstall`);
    expect(run.stderr).toContain(`rm "${target}"`);
    expect(fs.readFileSync(target, "utf8")).toBe(FOREIGN_BINARY);
    expect(machine.requests).toEqual([]);
  });

  it("is refused in the config dir when no binary of ours is there to vouch for it, and the dir is left alone", async () => {
    const config = path.join(machine.home, ".moat8");
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, "config.json"), FOREIGN_CONFIG);

    const run = await machine.run();

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain(`${config} already holds a configuration, and no moat8 of this client is installed`);
    expect(run.stderr).toContain(`mv "${config}" "${config}.old"`);
    expect(await listTree(machine.home)).toEqual([".moat8/config.json"]);
    expect(machine.requests).toEqual([]);
  });

  it("is refused when only its Device tokens are left", async () => {
    fs.mkdirSync(path.join(machine.home, ".moat8"));
    fs.writeFileSync(path.join(machine.home, ".moat8", "tokens.json"), "{}");

    expect((await machine.run()).stderr).toContain("already holds a configuration");
  });

  it("is not the other Flavor's: a foreign ~/.moat8 does not stop moat8-dev", async () => {
    await machine.close();
    machine = await start(flavors.dev);
    machine.publish({ version: "1.2.3-dev.58" });
    fs.mkdirSync(path.join(machine.home, ".moat8"));
    fs.writeFileSync(path.join(machine.home, ".moat8", "config.json"), FOREIGN_CONFIG);
    fs.mkdirSync(machine.bin, { recursive: true });
    fs.writeFileSync(path.join(machine.bin, "moat8"), FOREIGN_BINARY, { mode: 0o755 });

    const run = await machine.run();

    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(FOREIGN_BINARY);
  });

  it("is not this client's own config dir, which a re-run keeps using alongside the binary it installed", async () => {
    await installedBefore(machine);
    const config = path.join(machine.home, ".moat8");
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, "config.json"), '{"ours":true}');
    machine.publish({ version: "1.2.3" });

    const run = await machine.run();

    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.3"));
    expect(fs.readFileSync(path.join(config, "config.json"), "utf8")).toBe('{"ours":true}');
  });
});

describe("another moat8 on PATH", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
  });

  /** A directory holding some other `moat8` — an npm global, a hand-copied build. */
  function elsewhere(): string {
    const dir = path.join(scratch, "usr-local-bin");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "moat8"), FOREIGN_BINARY, { mode: 0o755 });
    return dir;
  }

  it("is refused when it comes before the install directory, naming it, before anything is downloaded", async () => {
    const dir = elsewhere();
    machine.path = `${dir}:${machine.bin}:${machine.tools}`;

    const run = await machine.run();

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("a different moat8 comes first on PATH:");
    expect(run.stderr).toContain(`    ${path.join(dir, "moat8")}\n`);
    expect(run.stderr).toContain(`"${path.join(dir, "moat8")}" uninstall`);
    expect(machine.requests).toEqual([]);
    expect(await listTree(machine.home)).toEqual([]);
  });

  it("is refused when the install directory is not on PATH at all — the other one is what runs", async () => {
    machine.path = `${machine.tools}:${elsewhere()}`;

    expect((await machine.run()).stderr).toContain("a different moat8 comes first on PATH:");
  });

  it("is no obstacle when the install directory comes first", async () => {
    machine.path = `${machine.bin}:${elsewhere()}:${machine.tools}`;

    const run = await machine.run();

    expect(run.code).toBe(0);
  });

  it("is no obstacle when it is a link to this very install", async () => {
    await installedBefore(machine);
    const dir = path.join(scratch, "usr-local-bin");
    fs.mkdirSync(dir);
    fs.symlinkSync(path.join(machine.bin, "moat8"), path.join(dir, "moat8"));
    machine.path = `${dir}:${machine.bin}:${machine.tools}`;
    machine.publish({ version: "1.2.3" });

    const run = await machine.run();

    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.3"));
  });

  it("is no obstacle when it is this very install, reached through a link to its directory", async () => {
    await installedBefore(machine);
    const link = path.join(scratch, "linked-bin");
    fs.symlinkSync(machine.bin, link);
    machine.path = `${link}:${machine.tools}`;

    expect((await machine.run()).code).toBe(0);
  });
});

describe("the target", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
  });

  const downloaded = (): string | undefined => machine.requests.find((request) => request.endsWith(".gz"));

  it.each([
    ["an Apple Silicon Mac", "darwin-arm64", "Darwin", "arm64", "1"],
    ["a Rosetta shell on an Apple Silicon Mac", "darwin-arm64", "Darwin", "x86_64", "1"],
    ["an Intel Mac", "darwin-x64", "Darwin", "x86_64", "0"],
    ["an Intel Mac too old to know the question", "darwin-x64", "Darwin", "x86_64", null],
    ["Linux on x86_64", "linux-x64", "Linux", "x86_64", null],
    ["Linux on arm64", "linux-arm64", "Linux", "aarch64", null],
  ] as const)("on %s is %s", async (_, target, os, arch, arm64Hardware) => {
    machine.target(os, arch, arm64Hardware);

    const run = await machine.run();

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`  target:  ${target}\n`);
    expect(downloaded()).toBe(`/example-org/vault-cli-releases/releases/download/v1.2.3/moat8-${target}.gz`);
  });

  it("refuses a system it does not ship for, before asking the network", async () => {
    machine.target("FreeBSD", "amd64");

    const run = await machine.run();

    expect(run.stderr).toContain("unsupported operating system: FreeBSD");
    expect(machine.requests).toEqual([]);
  });

  it("refuses an architecture it does not ship for", async () => {
    machine.target("Linux", "armv7l");

    expect((await machine.run()).stderr).toContain("unsupported architecture: armv7l");
  });
});

describe("tools", () => {
  beforeEach(async () => {
    machine = await start(flavors.prod);
    machine.publish({ version: "1.2.3" });
  });

  it.skipIf(!hostTool("wget"))("downloads with wget when there is no curl", async () => {
    machine.unlink("curl");
    machine.link("wget");

    const run = await machine.run();

    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(machine.bin, "moat8"), "utf8")).toBe(standInBinary(flavors.prod, "1.2.3"));
  });

  it.skipIf(!hostTool("sha256sum"))("verifies with sha256sum when there is no shasum", async () => {
    machine.unlink("shasum");
    machine.link("sha256sum");

    expect((await machine.run()).code).toBe(0);
  });

  it("refuses without a downloader, or without a way to check a sha256", async () => {
    machine.unlink("curl");
    expect((await machine.run()).stderr).toContain("neither curl nor wget is installed");

    machine.link("curl");
    machine.unlink("shasum");
    machine.unlink("sha256sum");
    expect((await machine.run()).stderr).toContain("no sha256 tool found");
    expect(machine.requests).toEqual([]);
  });
});

describe("the test-only feed origin", () => {
  it("takes nothing but a loopback HTTP origin", async () => {
    machine = await start(flavors.prod);

    const run = await machine.run({ MOAT8_INSTALLER_TEST_FEED_ORIGIN: "http://example.com" });

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("MOAT8_INSTALLER_TEST_FEED_ORIGIN is for this installer's own tests");
  });

  it("moves only the Feed: an artifact URL elsewhere is refused, never fetched", async () => {
    machine = await start(flavors.prod);
    machine.publish({
      version: "1.2.3",
      feed: (feed) => {
        feed.artifacts["darwin-arm64"]!.url = "http://203.0.113.9/moat8-darwin-arm64.gz";
        return feed;
      },
    });

    const run = await machine.run();

    expect(run.stderr).toContain("the Update Feed's entry for darwin-arm64 has no usable URL (http://203.0.113.9/");
    expect(machine.requests).toEqual([PROD_FEED]);
  });
});
