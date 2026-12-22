import type { Flavor } from "../flavors.cjs";

/**
 * The Flavor, as the CLI's sources see it. The table itself is `apps/cli/flavors.cjs` (typed by
 * `flavors.d.cts`), the one place every identity value — command, server, config dir, Vault root,
 * releases repo, version rule, signing identifier, service names, artifacts, Installer URL — is
 * spelled out. Code here never retypes one of those: it reads the row it was handed.
 */

export type { Flavor, FlavorId } from "../flavors.cjs";

/**
 * What one build of the CLI *is*: its Flavor's row and the version it reports. Baked into the bundle
 * at build time (`scripts/bundle.mjs`), read from the table and `package.json` in an unbundled run
 * (`build-info.ts`), and handed to `run()` — so a test can run the dev build without building it.
 */
export interface BuildInfo {
  flavor: Flavor;
  version: string;
}

/**
 * The one line that installs — or reinstalls, the manual way to update — this Flavor's CLI:
 * `curl -fsSL <installerUrl> | sh`. Every "reinstall with …" a person is told is built here.
 */
export function reinstallAdvice(flavor: Pick<Flavor, "installerUrl">): string {
  return flavor.installerUrl
    ? `reinstall with \`curl -fsSL ${flavor.installerUrl} | sh\``
    : "install a newer binary from your operator";
}
