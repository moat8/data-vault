import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectFlavor, type Flavor } from "../flavors.cjs";
import { TARGETS, artifactName, type BuildSummary } from "../scripts/binary.mjs";
import { buildPaths } from "../scripts/flavor.mjs";
import { renderInstaller } from "../scripts/installer.mjs";
import {
  release,
  type ReleaseContext,
  type RunCommand,
  type RunResult,
} from "../scripts/release-steps.mjs";
import { parseUpdateFeed } from "../src/update/feed.js";

const flavors = {
  prod: selectFlavor({ MOAT8_CLI_RELEASES_REPO: "example-org/vault-cli-releases" }),
  dev: selectFlavor({ MOAT8_FLAVOR: "dev", MOAT8_CLI_RELEASES_REPO: "example-org/vault-cli-dev-releases" }),
};

/**
 * The CLI's release script — `scripts/release.mjs` over `scripts/release-steps.mjs` — held to the one
 * thing every installed CLI depends on: the Update Feed it writes is one the updater accepts, and it
 * writes none for a build it cannot vouch for. The other steps are exercised by a release.
 *
 * Nothing here reaches GitHub, runs `codesign` or `security`, builds anything or executes a binary.
 * The build is a directory of gzipped stand-ins written by the test — by the harness's `build` when a
 * step builds — `gh`, `codesign` and `security` are fakes answering from a script the test controls,
 * and every `git` runs for real, but only ever in repositories this test created in a temporary
 * directory. The real releases clones and the real `apps/cli/flavors.cjs` are never written.
 */

const app = fileURLToPath(new URL("..", import.meta.url));
const TEAM = "AB123CDE45";
const VERSION = "0.4.2";

let scratch: string;
beforeEach(async () => {
  scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-release-"));
});
afterEach(async () => {
  await fsp.rm(scratch, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** Our Developer ID, as `security find-identity` names it. */
const DEVELOPER_ID = `Developer ID Application: Example Operator (${TEAM})`;

/** What the fake `codesign` reports for a darwin stand-in: the stand-in's bytes say it. */
interface SignedAs {
  identifier: string;
  team: string | null;
  authority: string | null;
  adHoc?: boolean;
  intact?: boolean;
  /** What `codesign -d -r-` prints after `designated =>` — by default, what this signature implies. */
  requirement?: string;
  /** Printed as `# designated => …`, the way `codesign` shows an implicit requirement. */
  implicit?: boolean;
}

function developerId(flavor: Flavor): SignedAs {
  return { identifier: flavor.codeSigningIdentifier, team: TEAM, authority: DEVELOPER_ID };
}

/** The designated requirement `codesign -d -r-` shows for a signature: pinned to its identifier and team. */
function impliedRequirement(signedAs: SignedAs): string {
  if (signedAs.requirement !== undefined) return signedAs.requirement;
  if (signedAs.adHoc) return `cdhash H"${"ab".repeat(20)}"`;
  return (
    `identifier "${signedAs.identifier}" and anchor apple generic and ` +
    "certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and " +
    `certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = ${signedAs.team ?? ""}`
  );
}

/**
 * A designated requirement as `codesign -d -r-` prints it for a Developer ID build of `flavor` — the
 * text pinned in the Flavor row.
 */
function designated(flavor: Flavor): string {
  return impliedRequirement(developerId(flavor));
}

/**
 * Writes a finished `--all` build of `flavor` into `bin`: four `.gz`, the executables beside them,
 * the Installer, and a summary that tells the truth about them — `requirement` is the code
 * requirement the build baked in, the row's unless a test says otherwise.
 */
function writeBuild(
  flavor: Flavor,
  bin: string,
  {
    version = VERSION,
    signedAs = developerId(flavor),
    identity = signedAs.authority ?? "-",
    requirement = flavor.codeRequirement,
  }: {
    version?: string;
    signedAs?: SignedAs;
    identity?: string;
    requirement?: string | null;
  } = {},
): BuildSummary {
  fs.mkdirSync(bin, { recursive: true });
  const artifacts: BuildSummary["artifacts"] = {};
  for (const target of TARGETS) {
    const name = artifactName(flavor, target);
    const raw = target.startsWith("darwin-")
      ? JSON.stringify({ standIn: target, signedAs })
      : `a stand-in for ${name}, never run\n`;
    const gz = gzipSync(raw);
    fs.writeFileSync(path.join(bin, name), raw);
    fs.writeFileSync(path.join(bin, `${name}.gz`), gz);
    artifacts[target] = { file: name, gzFile: `${name}.gz`, sha256: sha256(gz), size: gz.length, rawSize: raw.length };
  }
  fs.writeFileSync(path.join(bin, "install.sh"), renderInstaller(flavor));
  const summary: BuildSummary = {
    flavor: flavor.id,
    version,
    node: "v22.20.0",
    builtAt: "2026-09-10T12:00:00.000Z",
    signing: { identity, identifier: flavor.codeSigningIdentifier },
    codeRequirement: requirement,
    artifacts,
  };
  writeSummary(bin, summary);
  return summary;
}

function writeSummary(bin: string, summary: BuildSummary): void {
  fs.writeFileSync(path.join(bin, "build-summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** The steps' command runner for `git`, for real — and for nothing else. */
const gitOnly: RunCommand = (command, args, options = {}) => {
  if (command !== "git") throw new Error(`only git may run here, not ${command}`);
  const result = spawnSync("git", args, { cwd: options.cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

/**
 * A stand-in for a Flavor's releases clone: a fresh repository on `main` whose `origin` names the
 * Flavor's repo, with the seeded `policy.json` committed. Its push URL goes nowhere, so even a
 * mistaken push could not leave this machine.
 */
function makeClone(flavor: Flavor, { dir = fs.mkdtempSync(path.join(scratch, "clone-")), origin = `git@github.com:${flavor.releasesRepo}.git` } = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "remote", "add", "origin", origin);
  git(dir, "remote", "set-url", "--push", "origin", path.join(scratch, "no-such-remote"));
  fs.writeFileSync(path.join(dir, "policy.json"), `${JSON.stringify({ minSupportedVersion: "0.0.0" }, null, 2)}\n`);
  git(dir, "add", "policy.json");
  git(dir, "commit", "--quiet", "-m", "seed");
  return dir;
}

/**
 * A stand-in source checkout on `branch`, with both Flavors’ `codeRequirement` set to null.
 * The path is real (`os.tmpdir()` is
 * behind a symlink on macOS), as `git rev-parse --show-toplevel` reports it.
 */
function makeSource(branch: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(scratch), "source-"));
  git(dir, "init", "--quiet", `--initial-branch=${branch}`);
  fs.mkdirSync(path.join(dir, "apps", "cli"), { recursive: true });
  const table = fs.readFileSync(path.join(app, "flavors.cjs"), "utf8").replace(/^(\s*codeRequirement:).*,$/gm, "$1 null,");
  fs.writeFileSync(path.join(dir, "apps", "cli", "flavors.cjs"), table);
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "a commit");
  return dir;
}

/**
 * GitHub, as `gh` would report it. `tag` is whether `v<version>` exists as a Release and as a ref;
 * `permission` is the viewer's on the releases repo.
 */
interface FakeGitHub {
  installed: boolean;
  authenticated: boolean;
  permission: string | null;
  tag: "free" | "release" | "ref-only" | "unreachable";
  createStatus: number;
}

/** The SHA-1 the fake `security` lists for the keychain's `index`-th identity — one per certificate. */
function keychainHash(index: number, name: string): string {
  return sha256(`${index}:${name}`).slice(0, 40).toUpperCase();
}

/** What the fake build makes of the identity it is given, unless a test says otherwise. */
type BuildOptions = NonNullable<Parameters<typeof writeBuild>[2]>;

interface Harness {
  context: ReleaseContext;
  output: string[];
  /** Every command run, in order — and `["<build>", identity]` where the build ran among them. */
  calls: string[][];
  github: FakeGitHub;
  /** The names `security find-identity -v -p codesigning` lists, in order; `null` fails the command. */
  keychain: string[] | null;
  /** Overrides for what the next build writes; `buildError` makes it throw instead. */
  nextBuild: Partial<BuildOptions>;
  buildError: string | null;
  summary: BuildSummary;
  bin: string;
  text(): string;
}

function harness(
  row: Flavor = flavors.prod,
  { build = {}, branch = row.id === "dev" ? "dev" : "main", platform = "darwin", requirement = designated(row) }: {
    build?: BuildOptions | false;
    branch?: string;
    platform?: string;
    /** The row's `codeRequirement`: pinned unless a test says otherwise. */
    requirement?: string | null;
  } = {},
): Harness {
  // `doctor` refuses an unpinned requirement, so the harness releases
  // the row as it will be once pinned, and the tests of the refusal ask for `null` by name.
  const flavor: Flavor = { ...row, codeRequirement: requirement };
  const paths = buildPaths(flavor, { dist: fs.mkdtempSync(path.join(scratch, "dist-")) });
  const summary = build === false ? (undefined as unknown as BuildSummary) : writeBuild(flavor, paths.bin, build);
  const output: string[] = [];
  const calls: string[][] = [];
  const github: FakeGitHub = { installed: true, authenticated: true, permission: "WRITE", tag: "free", createStatus: 0 };
  const tag = `v${build === false ? VERSION : summary.version}`;

  const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "" });
  const fail = (stderr: string, status = 1): RunResult => ({ status, stdout: "", stderr });

  const gh = (args: string[]): RunResult => {
    if (!github.installed) return { status: null, stdout: "", stderr: "spawn gh ENOENT" };
    const [command, sub] = args;
    if (command === "--version") return ok("gh version 2.96.0\n");
    if (command === "auth" && sub === "status") return github.authenticated ? ok() : fail("You are not logged into any GitHub hosts.");
    if (command === "repo" && sub === "view") {
      if (github.permission === null) return fail("GraphQL: Could not resolve to a Repository");
      return ok(JSON.stringify({ nameWithOwner: flavor.releasesRepo, viewerPermission: github.permission }));
    }
    if (command === "release" && sub === "view") {
      if (github.tag === "unreachable") return fail("error connecting to api.github.com");
      return github.tag === "release" ? ok(`title:\t${tag}\n`) : fail("release not found");
    }
    if (command === "api") {
      if (github.tag === "unreachable") return fail("error connecting to api.github.com");
      return github.tag === "free" ? fail("gh: Not Found (HTTP 404)") : ok(JSON.stringify({ ref: `refs/tags/${tag}` }));
    }
    if (command === "release" && (sub === "create" || sub === "upload")) return { status: github.createStatus, stdout: "", stderr: "" };
    if (command === "release" && sub === "edit") return ok();
    return fail(`fake gh does not know: ${args.join(" ")}`);
  };

  const codesign = (args: string[]): RunResult => {
    const file = args[args.length - 1] ?? "";
    let signedAs: SignedAs;
    try {
      signedAs = (JSON.parse(fs.readFileSync(file, "utf8")) as { signedAs: SignedAs }).signedAs;
    } catch {
      return fail(`${file}: code object is not signed at all`);
    }
    if (args[0] === "--verify") return signedAs.intact === false ? fail(`${file}: invalid signature`) : ok();
    if (args[0] === "-d" && args[1] === "-r-") {
      const prefix = signedAs.adHoc || signedAs.implicit ? "# designated => " : "designated => ";
      return { status: 0, stdout: `${prefix}${impliedRequirement(signedAs)}\n`, stderr: `Executable=${file}\n` };
    }
    const report = [
      `Executable=${file}`,
      `Identifier=${signedAs.identifier}`,
      "Format=Mach-O thin (arm64)",
      "CodeDirectory v=20500 size=1000 flags=0x10000(runtime) hashes=20+7 location=embedded",
      ...(signedAs.adHoc ? ["Signature=adhoc"] : ["Signature size=9000"]),
      ...(signedAs.authority ? [`Authority=${signedAs.authority}`, "Authority=Developer ID Certification Authority", "Authority=Apple Root CA"] : []),
      `TeamIdentifier=${signedAs.team ?? "not set"}`,
    ].join("\n");
    return { status: 0, stdout: "", stderr: `${report}\n` };
  };

  const security = (args: string[]): RunResult => {
    if (args.join(" ") !== "find-identity -v -p codesigning") return fail(`fake security does not know: ${args.join(" ")}`);
    if (h.keychain === null) return fail("security: SecKeychainCopySearchList: The specified keychain could not be found.");
    const listed = h.keychain.map((name, index) => `  ${index + 1}) ${keychainHash(index, name)} "${name}"`);
    return ok(`${[...listed, `     ${h.keychain.length} valid identities found`].join("\n")}\n`);
  };

  const source = makeSource(branch);
  const context: ReleaseContext = {
    flavor,
    version: build === false ? VERSION : summary.version,
    paths,
    clone: makeClone(flavor),
    source,
    platform,
    env: { MOAT8_SIGN_TEAM_ID: TEAM },
    flavorsFile: path.join(source, "apps", "cli", "flavors.cjs"),
    out: (text) => output.push(text),
    run: (command, args, options = {}) => {
      calls.push([command, ...args]);
      if (command === "git") return gitOnly(command, args, options);
      if (command === "gh") return gh(args);
      if (command === "codesign") return codesign(args);
      if (command === "security") return security(args);
      return { status: null, stdout: "", stderr: `spawn ${command} ENOENT` };
    },
    // As `buildFlavor` does: `bin/` replaced whole, the darwin binaries signed with `identity`, and
    // the requirement the row holds *now* baked in — a new process would load the row afresh.
    build: async ({ identity }) => {
      calls.push(["<build>", identity]);
      if (h.buildError !== null) throw new Error(h.buildError);
      fs.rmSync(paths.bin, { recursive: true, force: true });
      const ours = identity.includes(`(${TEAM})`);
      return writeBuild(context.flavor, paths.bin, {
        version: context.version,
        identity,
        signedAs: { identifier: context.flavor.codeSigningIdentifier, team: ours ? TEAM : "ZZZZZZZZZZ", authority: identity },
        requirement: context.flavor.codeRequirement,
        ...h.nextBuild,
      });
    },
  };
  const h: Harness = {
    context,
    output,
    calls,
    github,
    keychain: [DEVELOPER_ID, "Apple Development: A Developer (ABCDE12345)"],
    nextBuild: {},
    buildError: null,
    summary,
    bin: paths.bin,
    text: () => output.join(""),
  };
  return h;
}

function readFeed(bin: string): {
  schemaVersion: number;
  version: string;
  artifacts: Record<string, { url: string; sha256: string; size: number }>;
} {
  return JSON.parse(fs.readFileSync(path.join(bin, "latest.json"), "utf8"));
}

describe("feed — the Update Feed", () => {
  it("writes latest.json beside the build: schema 1, the version, and one entry per target", async () => {
    const h = harness(flavors.prod);
    await release(["feed"], h.context);

    const feed = readFeed(h.bin);
    expect(feed.schemaVersion).toBe(1);
    expect(feed.version).toBe(VERSION);
    expect(Object.keys(feed.artifacts)).toEqual(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);
    expect(feed.artifacts["linux-x64"]).toEqual({
      url: "https://github.com/example-org/vault-cli-releases/releases/download/v0.4.2/moat8-linux-x64.gz",
      sha256: sha256(fs.readFileSync(path.join(h.bin, "moat8-linux-x64.gz"))),
      size: fs.statSync(path.join(h.bin, "moat8-linux-x64.gz")).size,
    });
  });

  it("is a Feed the CLI's own updater accepts, every target included", async () => {
    const h = harness(flavors.dev, { build: { version: "0.4.2-dev.311" } });
    await release(["feed"], h.context);

    const parsed = parseUpdateFeed(readFeed(h.bin));
    expect(parsed?.version).toBe("0.4.2-dev.311");
    expect(Object.keys(parsed?.artifacts ?? {})).toEqual([...TARGETS]);
    expect(parsed?.artifacts["darwin-arm64"]?.url).toBe(
      "https://github.com/example-org/vault-cli-dev-releases/releases/download/v0.4.2-dev.311/moat8-dev-darwin-arm64.gz",
    );
  });
});

describe("feed refuses a build it cannot vouch for, and writes nothing", () => {
  it("refuses a .gz that no longer matches the summary", async () => {
    const h = harness(flavors.prod);
    fs.appendFileSync(path.join(h.bin, "moat8-darwin-x64.gz"), "tampered");

    await expect(release(["feed"], h.context)).rejects.toThrow(/darwin-x64/);
    expect(fs.existsSync(path.join(h.bin, "latest.json"))).toBe(false);
  });

  it("refuses a build that is missing a target", async () => {
    const h = harness(flavors.prod);
    const { "linux-arm64": _dropped, ...three } = h.summary.artifacts;
    writeSummary(h.bin, { ...h.summary, artifacts: three });

    await expect(release(["feed"], h.context)).rejects.toThrow(/targets/);
    expect(h.text()).toMatch(/missing linux-arm64/);
    expect(fs.existsSync(path.join(h.bin, "latest.json"))).toBe(false);
  });

  it("refuses a build of another version, or of the other Flavor", async () => {
    const stale = harness(flavors.prod, { build: { version: "0.4.1" } });
    stale.context.version = VERSION;
    await expect(release(["feed"], stale.context)).rejects.toThrow(/summary version/);

    const other = harness(flavors.dev, { build: { version: VERSION } });
    writeSummary(other.bin, { ...other.summary, flavor: "prod" });
    await expect(release(["feed"], other.context)).rejects.toThrow(/summary flavor/);
  });

  it("refuses when there is no build at all, naming how to make one", async () => {
    const h = harness(flavors.dev, { build: false });
    await expect(release(["feed"], h.context)).rejects.toThrow(/build summary/);
    expect(h.text()).toContain("rebuild: MOAT8_FLAVOR=dev pnpm --filter @moat8/cli release:build");
  });
});
