import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The Installer, generated per Flavor: `installer.sh` beside this file is the template — a POSIX `sh`
 * script with `@NAME@` placeholders — and `renderInstaller(flavor)` fills them from the Flavor's row,
 * each as one single-quoted shell word. The build writes the result into `dist/<flavor>/bin/` as
 * `install.sh` (`buildBinaries`), the release script's `doctor` refuses a Release whose `install.sh`
 * differs from what this checkout renders, and `publish` uploads it. `/cli/install` on the Flavor's
 * server redirects to the latest Release's copy.
 *
 * Only the Flavor goes in, never the version: the Installer reads the version from the Update Feed
 * at run time, so the same script installs any Release of its Flavor, a pinned one included.
 *
 * Every name and address comes from the row or from `flavors.cjs`'s helpers — the template spells
 * none of them (`test/flavors.test.ts` holds it to that, with the rest of `apps/cli`).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(here, "installer.sh");

const { UPDATE_FEED_ASSET, UPDATE_FEED_SCHEMA_VERSION, releaseAssetUrl } = createRequire(import.meta.url)(
  "../flavors.cjs",
);

/**
 * The Installer's file name in the build output and on every Release — what the web router's
 * `/cli/install` redirects to (`…/releases/latest/download/install.sh`, the deployment's
 * `CLI_INSTALL_URL`). A Release without it would become `latest`, and `/cli/install` would 404 for
 * every new install until the next Release, so `doctor` refuses one.
 */
export const INSTALLER_FILE = "install.sh";

/** Where a pinned version goes in the pinned Feed's address; never part of a real one. */
const VERSION_SLOT = "{version}";

/**
 * What the template's placeholders stand for, for one Flavor.
 *
 * The Feed is addressed as an origin plus paths, so the test-only origin override
 * (`MOAT8_INSTALLER_TEST_FEED_ORIGIN`) can move it to `127.0.0.1` and keep every path — a wrong path
 * is then a 404 in the test rather than a mistake the test shares. The pinned Feed's path comes from
 * the same `releaseAssetUrl` as the release script's, split around the version.
 */
function installerValues(flavor) {
  const latest = releaseAssetUrl(flavor, UPDATE_FEED_ASSET);
  const pinned = releaseAssetUrl(flavor, UPDATE_FEED_ASSET, VERSION_SLOT);
  const origin = new URL(latest).origin;
  if (!latest.startsWith(`${origin}/`) || !pinned.startsWith(`${origin}/`)) {
    throw new Error(`the latest and the pinned Update Feed must share one origin (${latest}, ${pinned})`);
  }
  const [head, tail, ...rest] = pinned.slice(origin.length).split(VERSION_SLOT);
  if (head === undefined || tail === undefined || rest.length > 0) {
    throw new Error(`cannot find the version in the pinned Update Feed's address ${pinned}`);
  }
  return {
    COMMAND: flavor.command,
    RELEASES_REPO: flavor.releasesRepo,
    CONFIG_DIR_NAME: flavor.configDirName,
    INSTALLER_URL: flavor.installerUrl,
    FEED_ORIGIN: origin,
    FEED_LATEST_PATH: latest.slice(origin.length),
    FEED_PINNED_PATH_HEAD: head,
    FEED_PINNED_PATH_TAIL: tail,
    SUPPORTED_SCHEMA_VERSION: String(UPDATE_FEED_SCHEMA_VERSION),
  };
}

/** The Installer for `flavor`, as the text of a POSIX `sh` script. */
export function renderInstaller(flavor) {
  const values = installerValues(flavor);
  const used = new Set();
  const script = fs.readFileSync(TEMPLATE, "utf8").replace(/@([A-Z][A-Z_]*)@/g, (_, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`installer.sh has a placeholder nothing fills: @${name}@`);
    used.add(name);
    return shellWord(values[name]);
  });
  const unused = Object.keys(values).filter((name) => !used.has(name));
  if (unused.length > 0) throw new Error(`installer.sh never uses ${unused.map((name) => `@${name}@`).join(", ")}`);
  return script;
}

/** Write the Installer for `flavor` into `dir`; returns its path. */
export function writeInstaller(flavor, dir) {
  const file = path.join(dir, INSTALLER_FILE);
  fs.writeFileSync(file, renderInstaller(flavor), { mode: 0o755 });
  return file;
}

/** `value` as one single-quoted shell word: nothing inside is expanded, a `'` included. */
function shellWord(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}
