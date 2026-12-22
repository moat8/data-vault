import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBinaries, flagValue, nodeRuntime, resolveTargets } from "./binary.mjs";
import { bundle } from "./bundle.mjs";
import { buildPaths } from "./flavor.mjs";

/**
 * Build the CLI — the Flavor `MOAT8_FLAVOR` selects — as single self-contained executables, using
 * Node's SEA format: the bundled script is injected into a copy of a Node binary.
 *
 * This is the fix for the old CLI, which shipped as a `.js` and demanded a system Node ≥ 20
 * — an install step that failed for exactly the non-developer users the client is for.
 *
 *     node scripts/build-binary.mjs                     the host target
 *     node scripts/build-binary.mjs --target linux-x64  one named target
 *     node scripts/build-binary.mjs --all               all four
 *     MOAT8_FLAVOR=dev node scripts/build-binary.mjs --all
 *
 * **All four targets — darwin arm64/x64, linux x64/arm64 — cross-build from one arm64 Mac.** The
 * blob does not have to be injected into the Node running this script: every target's runtime,
 * the host's included, is the official one from nodejs.org at this Node's exact version, checked
 * against its `SHASUMS256.txt` and cached in `apps/cli/.node-cache/` (gitignored). No per-platform
 * CI job and no container is needed. The host's own `node` is not used even for the host target: a
 * package manager's build (Homebrew's, say) links libraries from its own prefix, and a binary built
 * on it would not start on a Mac without them.
 *
 * The output is `dist/<flavor>/bin/`: `<artifactStem>-<platform>-<arch>`, its `.gz` — what a Release
 * carries — the Flavor's Installer, `install.sh`, and `build-summary.json`, which the release script
 * reads. Each build replaces that
 * directory whole, so a host-only build after an `--all` one leaves only the host's binary. Darwin
 * binaries are signed with `MOAT8_SIGN_IDENTITY` (a Developer ID) and the Flavor's identifier;
 * without it, ad-hoc and a loud warning — never with an identity this script looks up itself. A
 * Release is built by the release script instead (`release:all`, `release:build`), which resolves the
 * Developer ID from the login keychain and calls `buildFlavor` below with it. Why each step is as it
 * is: `buildBinaries` in `binary.mjs`.
 *
 * `--node <path>` injects into a runtime this script would not fetch itself (a nightly, an
 * unreleased build, the local `node` when offline). It names one binary, so it builds one target,
 * and it skips the checksum — the blob must still come from the same Node version, or the binary is
 * a silent no-op.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");
const cacheDir = path.join(app, ".node-cache");

const { inject: postjectInject } = createRequire(import.meta.url)("postject");

/**
 * Bundle the Flavor `env` selects and build `targets` of it, with the real tools. `identity` is the
 * release script's resolved Developer ID; without one, `buildBinaries` falls back to
 * `MOAT8_SIGN_IDENTITY` and then to ad-hoc.
 */
export async function buildFlavor({ targets, identity, nodeOverride, env = process.env }) {
  // Named by the Flavor the bundle was baked for, so the files and what they report cannot disagree.
  const { build } = await bundle({ env });
  return buildBinaries({
    build,
    targets,
    paths: buildPaths(build.flavor),
    env,
    identity,
    tools: machineTools(nodeOverride),
  });
}

// Run as a command, not imported by the release script. Real paths on both sides: a checkout under a
// symlinked directory would otherwise make this false, and the build would silently do nothing.
if (process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const targets = resolveTargets(argv);
    const nodeOverride = flagValue(argv, "--node");
    if (nodeOverride !== undefined && targets.length > 1) {
      throw new Error("--node names a single runtime, so it cannot be combined with --all.");
    }
    if (nodeOverride !== undefined) {
      process.stderr.write(
        `\n! --node: injecting into ${nodeOverride}, unverified. The summary still records ${process.version},\n` +
          "  the Node that generates the blob — true only if that runtime is the same version. Not for a Release.\n",
      );
    }

    // No `identity`: the plain build signs with MOAT8_SIGN_IDENTITY or ad-hoc, and never asks the keychain.
    await buildFlavor({ targets, nodeOverride });
  } catch (error) {
    process.stderr.write(`\n${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

/** The real tools: nodejs.org, Node's SEA generator, `postject` and `codesign`. */
function machineTools(nodeOverride) {
  return {
    async runtime(target) {
      if (nodeOverride !== undefined) return nodeOverride;
      return nodeRuntime({ target, version: process.version, cacheDir });
    },
    async generateBlob(seaConfig) {
      // This Node, and so `process.version` — the version every runtime above is fetched at.
      run(process.execPath, ["--experimental-sea-config", seaConfig]);
    },
    async removeSignature(file) {
      run("codesign", ["--remove-signature", file]);
    },
    async inject(file, blob, options) {
      await postjectInject(file, "NODE_SEA_BLOB", fs.readFileSync(blob), options);
    },
    async sign(file, { identity, identifier }) {
      run("codesign", ["--force", "--sign", identity, "--identifier", identifier, file]);
    },
  };
}

function run(command, args) {
  execFileSync(command, args, { cwd: app, stdio: "inherit" });
}
