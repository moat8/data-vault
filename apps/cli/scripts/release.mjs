import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TARGETS } from "./binary.mjs";
import { buildPaths, selectBuild } from "./flavor.mjs";
import { release, releasesClone } from "./release-steps.mjs";

/**
 * Release the CLI — the Flavor `MOAT8_FLAVOR` selects, `prod` when unset — to that Flavor's public
 * releases repo. The steps and why each is as it is: `release-steps.mjs`. The procedure:
 * `guides/client-releases.md`.
 *
 *     pnpm --filter @moat8/cli release:all              the whole Release, the desktop's way: every check
 *                                                       that needs no build → build, signed → doctor →
 *                                                       feed → publish (--force re-uploads an existing tag)
 *     MOAT8_FLAVOR=dev pnpm --filter @moat8/cli release:all
 *
 *     pnpm --filter @moat8/cli release:doctor           every precondition, read-only
 *     pnpm --filter @moat8/cli release:build            all four targets, signed with the keychain's Developer ID
 *     pnpm --filter @moat8/cli release:requirement      pin the Flavor's code requirement off that build; never commits
 *     pnpm --filter @moat8/cli release:feed             write latest.json, the Update Feed
 *     pnpm --filter @moat8/cli release:publish          create v<version> and upload everything
 *     pnpm --filter @moat8/cli release:policy <x.y.z> [message]
 *                                                       stage the Update Policy; never commits
 *
 * Signing: the one Developer ID Application identity in the login keychain; `MOAT8_SIGN_IDENTITY`
 * (a substring of its name) only to choose among several. Only this script looks there — the plain
 * `build:binary` scripts sign with `MOAT8_SIGN_IDENTITY` or ad-hoc. Credentials: `gh auth login`, or
 * `GH_TOKEN` in the environment (read by `gh` itself). The Flavor's local releases clone — only
 * `policy` writes there, and only a staged file — is found beside this repo's main checkout;
 * `MOAT8_CLI_RELEASES_DIR` points it elsewhere.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");

/** The real commands, with their output captured — or shown, for `gh release create/upload`. */
function run(command, args, { cwd = app, inherit = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: inherit ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.error ? null : result.status,
    stdout: result.stdout ?? "",
    stderr: result.error ? String(result.error.message) : (result.stderr ?? ""),
  };
}

try {
  const { flavor, version } = selectBuild();
  await release(process.argv.slice(2), {
    flavor,
    version,
    paths: buildPaths(flavor),
    clone: releasesClone(flavor, { run, cwd: app }),
    source: app,
    platform: process.platform,
    env: process.env,
    flavorsFile: path.join(app, "flavors.cjs"),
    run,
    // Loaded only when a step builds: the build pulls in esbuild and postject, which no other step needs.
    build: async ({ identity }) => {
      const { buildFlavor } = await import("./build-binary.mjs");
      return buildFlavor({ targets: [...TARGETS], identity });
    },
    out: (text) => process.stdout.write(text),
  });
} catch (error) {
  process.stderr.write(`\nrelease: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
