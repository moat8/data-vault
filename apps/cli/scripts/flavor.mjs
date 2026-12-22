import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Which build this is: the Flavor row `MOAT8_FLAVOR` selects from `../flavors.cjs`, and the version
 * that build reports. Every build script starts here — the bundle bakes both in, and the binary
 * build and the release script name, sign and tag with them — so none of them re-derives either.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");

const { DEFAULT_FLAVOR, selectFlavor } = createRequire(import.meta.url)("../flavors.cjs");

/**
 * A release step as the maintainer types it for `flavor`: `pnpm --filter @moat8/cli release:<step>`,
 * with `MOAT8_FLAVOR=<id>` in front for any Flavor but the default. Every message that names a step
 * spells it through here.
 */
export function releaseCommand(flavor, step) {
  const prefix = flavor.id === DEFAULT_FLAVOR ? "" : `MOAT8_FLAVOR=${flavor.id} `;
  return `${prefix}pnpm --filter @moat8/cli release:${step}`;
}

/**
 * The version a build of `flavor` reports: in `--version`, in the `x-moat8-client-version` header the
 * server's floor reads, and on the Release it is published as.
 *
 * `apps/cli/package.json` carries one version for both Flavors, and is the only place it is written.
 * A Flavor without a `prerelease` ships it as is. dev ships every merge someone wants to try, without
 * a bump per build, so it appends a prerelease numbered by the commit count of the checkout:
 * monotonic along a branch, climbing again when the base version does, and maintained by nobody —
 * the desktop's rule. With no checkout to count there is no number, and the build fails
 * rather than inventing one.
 */
export function flavorVersion(flavor, { cwd = app } = {}) {
  const base = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).version;
  if (flavor.prerelease === null) return base;

  const count = spawnSync("git", ["rev-list", "--count", "HEAD"], { cwd, encoding: "utf8" });
  if (count.status !== 0 || !/^\d+$/.test(count.stdout.trim())) {
    throw new Error(
      `a ${flavor.id} build needs a git checkout to number itself: ${count.stderr?.trim() || "git rev-list failed"}`,
    );
  }
  return `${base}-${flavor.prerelease}.${count.stdout.trim()}`;
}

/**
 * Where one Flavor's build lands: everything under `dist/<flavor id>/`, so building prod and dev
 * one after the other never overwrites a file of the other's — they once shared the bundle and the
 * SEA config. `bin/` holds the executables, their `.gz` and `build-summary.json`, which is what the
 * release script reads. `dist` moves the whole tree (the tests build into a temporary directory).
 */
export function buildPaths(flavor, { dist = path.join(app, "dist") } = {}) {
  const dir = path.join(dist, flavor.id);
  const bin = path.join(dir, "bin");
  return {
    bundle: path.join(dir, `${flavor.command}.cjs`),
    seaConfig: path.join(dir, "sea-config.json"),
    blob: path.join(dir, "sea-prep.blob"),
    bin,
    summary: path.join(bin, "build-summary.json"),
  };
}

/** The build `env` asks for — `{ flavor, version }`. Throws on an unknown `MOAT8_FLAVOR`. */
export function selectBuild(env = process.env) {
  const flavor = selectFlavor(env);
  return { flavor, version: flavorVersion(flavor) };
}
