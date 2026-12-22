import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundle } from "../scripts/bundle.mjs";
import { PACKAGE_VERSION, exists } from "./support/files.js";

/**
 * The bundle is compiled *for* a Flavor: the row `MOAT8_FLAVOR` selects, and that build's version,
 * are literals inside it, and nothing else of the table is.
 *
 * Each bundle here is the real `scripts/bundle.mjs` output, written to a temporary directory and run
 * with the Node running this suite — a JavaScript file, not a single executable: nothing here builds,
 * signs or runs a binary. Only `--version` and `--help` are asked, which touch neither the network
 * nor the disk.
 */

let scratch: string;
beforeAll(async () => {
  scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-bundle-"));
});
afterAll(async () => {
  await fsp.rm(scratch, { recursive: true, force: true });
});

const runBundle = (file: string, ...argv: string[]): string =>
  execFileSync(process.execPath, [file, ...argv], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "" } });

describe("a dev bundle", () => {
  let file: string;
  let version: string;
  beforeAll(async () => {
    const result = await bundle({ outfile: path.join(scratch, "dev.cjs"), env: { MOAT8_FLAVOR: "dev", MOAT8_DEFAULT_SERVER_URL: "https://dev.example.test", MOAT8_CLI_RELEASES_REPO: "example-org/cli-dev" } });
    file = result.outfile;
    version = result.build.version;
  });

  it("is moat8-dev at a dev version", () => {
    expect(runBundle(file, "--version")).toMatch(
      new RegExp(`^moat8-dev ${PACKAGE_VERSION.replaceAll(".", "\\.")}-dev\\.[1-9]\\d*\\n$`),
    );
  });

  it("reports the build it hands back to its caller", () => {
    // The binary build names its file from this, so the two must be one selection.
    expect(runBundle(file, "--version")).toBe(`moat8-dev ${version}\n`);
  });

  it("documents its own name and defaults", () => {
    // `--help` with a command exits 0 (alone it exits 1, as usage does), and `execFileSync` wants 0.
    const help = runBundle(file, "status", "--help");
    expect(help).toContain("Usage: moat8-dev <command> [options]");
    expect(help).toContain("(default https://dev.example.test)");
  });

  // The Installer depends on this: a binary is this Flavor's when its bytes carry this Flavor's
  // releases repo (`scripts/installer.sh`, `is_ours`), and a single executable holds the bundle as is.
  it("carries its own row and none of prod's", async () => {
    const source = await fsp.readFile(file, "utf8");
    expect(source.includes("example-org/cli-dev")).toBe(true);
    expect(source.includes('releasesRepo: ""')).toBe(false);
  });

  it("does not read the table or package.json at runtime", async () => {
    const source = await fsp.readFile(file, "utf8");
    expect(source).not.toContain("flavors.cjs");
    expect(source).not.toContain("package.json");
  });
});

describe("a prod bundle", () => {
  it("is today's moat8 at package.json's version", async () => {
    const { outfile } = await bundle({ outfile: path.join(scratch, "prod.cjs"), env: {} });
    expect(runBundle(outfile, "--version")).toBe(`moat8 ${PACKAGE_VERSION}\n`);
  });
});

describe("an unknown Flavor", () => {
  it("fails the build and writes nothing", async () => {
    const outfile = path.join(scratch, "staging.cjs");
    await expect(bundle({ outfile, env: { MOAT8_FLAVOR: "staging" } })).rejects.toThrow(/MOAT8_FLAVOR/);
    expect(await exists(outfile)).toBe(false);
  });
});
