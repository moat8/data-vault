import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";

/**
 * The app's machine-level identity, pinned so a rename cannot happen by accident.
 *
 * `productName` and `appId` are not cosmetic: `app.getName()` derives `userData`, the logs
 * directory and the macOS keychain item from the product name, and Gatekeeper and the login item
 * are keyed on the bundle id. Changing either orphans every existing user's Device tokens — they
 * stay in the old keychain item, under the old name, and the renamed app looks freshly installed.
 *
 * The identity is a row in the Flavor table (`flavors.cjs`), and the literals in
 * package.json and electron-builder.yml are the **prod** row written out for electron-builder, which
 * reads both and silently prefers the .yml. The dev row is layered over them on the command line
 * (`scripts/artifacts.mjs`), so there is nothing of dev's to pin here — but the prod row and the two
 * files must agree, or `pnpm start` runs one app and the installer ships another.
 *
 * The second half is the Flavors against each other: every field that keeps two installs apart on
 * one Mac has to differ between rows, or a third Flavor added with a copied line would share the
 * copied thing — a `config.json`, a keychain item, a Vault root, an update feed — with the row it
 * was copied from. The `after-pack.cjs` text scrape this file used to do is gone: the hook imports
 * the table now, so the owner/repo pair has one source and cannot drift from it.
 */

type Flavor = {
  id: string;
  name: string;
  displayName: string;
  appId: string;
  baseUrl: string;
  releasesRepo: string;
  artifactStem: string;
  updaterCacheDirName: string;
  vaultRootDirName: string;
  iconsDir: string;
  urlScheme: string;
};

const require = createRequire(import.meta.url);
const table = require("../flavors.cjs") as {
  DEFAULT_FLAVOR: string;
  flavors: Record<string, Flavor>;
  selectFlavor: (env?: Record<string, string | undefined>) => Flavor;
  platformFlavor: (flavor: Flavor, platform: string) => Flavor;
  policyUrl: (flavor: Flavor) => string;
  sourceName: (flavor: Flavor) => string;
  sourceVaultRootDirName: (flavor: Flavor) => string;
};

const packageJson = read("../package.json");
const builderYml = read("../electron-builder.yml");

function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

/** The value of a top-level `key: value` line, read as text — no YAML parser is a dependency here. */
function yamlField(source: string, key: string): string {
  const match = new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(source);
  if (!match?.[1]) throw new Error(`no \`${key}\` in electron-builder.yml`);
  return match[1].trim();
}

const prod = table.flavors["prod"]!;
const dev = table.flavors["dev"]!;

describe("platform identities", () => {
  it.each(["prod", "dev"])("uses one %s identity on every platform", (id) => {
    const flavor = table.flavors[id]!;
    const suffix = id === "dev" ? "-dev" : "";
    expect(flavor).toMatchObject({
      name: `Moat8 Data Vault${id === "dev" ? " Dev" : ""}`,
      appId: `space.moat8.desktop${id === "dev" ? ".dev" : ""}`,
      artifactStem: `Moat8-Data-Vault${id === "dev" ? "-Dev" : ""}`,
      updaterCacheDirName: `moat8-data-vault${suffix}-updater`,
      vaultRootDirName: `Moat8Vault${id === "dev" ? "-Dev" : ""}`,
    });
    for (const platform of ["darwin", "win32", "linux"]) expect(table.platformFlavor(flavor, platform)).toBe(flavor);
    expect(table.sourceName(flavor)).toBe(`${flavor.name} Source`);
    expect(table.sourceVaultRootDirName(flavor)).toBe(`Moat8Vault${id === "dev" ? "-Dev" : ""}-source`);
  });

  it.each(["prod", "dev"])("selects the %s runtime identity on the running OS, independently of the build host", (id) => {
    const legacy = table.flavors[id]!;
    const compiled = buildSync({
      stdin: { contents: read("../src/main/flavor.ts"), loader: "ts" },
      format: "cjs",
      write: false,
      define: {
        __MOAT8_FLAVOR__: JSON.stringify(legacy),
        __MOAT8_WINDOWS_FLAVOR__: JSON.stringify(table.platformFlavor(legacy, "win32")),
        __MOAT8_SERVER_CONFIG__: JSON.stringify({ defaultBaseUrl: "https://custom.example", serverConfigurable: false }),
      },
    });
    for (const platform of ["darwin", "win32", "linux"]) {
      const module = { exports: {} as Record<string, Flavor> };
      runInNewContext(compiled.outputFiles[0]!.text, { module, process: { platform } });
      expect(module.exports["FLAVOR"]).toEqual(table.platformFlavor(legacy, platform));
      expect(module.exports["SERVER_CONFIG"]).toEqual({ defaultBaseUrl: "https://custom.example", serverConfigurable: false });
    }
  });
});

describe("the prod Flavor is what package.json and electron-builder.yml declare", () => {

  it("carries the Next bundle id, so macOS keeps the older installation separate", () => {
    expect(prod.appId).toBe("space.moat8.desktop");
    expect(yamlField(builderYml, "appId")).toBe(prod.appId);
  });

  it("leaves auto-updates off by default", () => {
    expect(yamlField(builderYml, "publish")).toBe("null");
    expect(prod.releasesRepo).toBe("");
    expect(table.policyUrl(prod)).toBe("");
  });
});

describe("the Flavors against each other", () => {
  const rows = Object.values(table.flavors);
  const separating: (keyof Flavor)[] = [
    "id",
    "name",
    "appId",
    "artifactStem",
    "updaterCacheDirName",
    "vaultRootDirName",
    "iconsDir",
    "urlScheme",
  ];

  it.each(separating)("never share a `%s`", (field) => {
    const values = rows.map((row) => row[field]);
    expect(new Set(values).size).toBe(values.length);
  });

  it.each(separating)("never share a Windows `%s`", (field) => {
    const values = rows.map((row) => table.platformFlavor(row, "win32")[field]);
    expect(new Set(values).size).toBe(values.length);
  });

  it("each Flavor claims its own link scheme", () => {
    expect(prod.urlScheme).toBe("moat8vault");
    expect(dev.urlScheme).toBe("moat8vault-dev");
  });

  it("derives the Update Policy URL from the operator's repository", () => {
    const configured = table.selectFlavor({ MOAT8_DESKTOP_RELEASES_REPO: "example-org/vault-desktop" });
    expect(table.policyUrl(configured)).toBe("https://raw.githubusercontent.com/example-org/vault-desktop/main/policy.json");
  });
});

describe("a source build of either Flavor", () => {
  // The source build's suffix is `Source`, precisely so that the *installed*
  // dev Flavor and a developer's source build never resolve to one `userData` or one Vault root.
  it("has a name and a Vault root that no installed Flavor uses", () => {
    const installedNames = Object.values(table.flavors).map((row) => row.name);
    const installedRoots = Object.values(table.flavors).map((row) => row.vaultRootDirName);
    for (const row of Object.values(table.flavors)) {
      expect(table.sourceName(row)).toBe(`${row.name} Source`);
      expect(installedNames).not.toContain(table.sourceName(row));
      expect(installedRoots).not.toContain(table.sourceVaultRootDirName(row));
    }
  });

  it("does not collide with the other Flavor's source build either", () => {
    expect(table.sourceName(prod)).not.toBe(table.sourceName(dev));
    expect(table.sourceVaultRootDirName(prod)).not.toBe(table.sourceVaultRootDirName(dev));
  });
});

describe("selectFlavor", () => {
  it("is prod when MOAT8_FLAVOR is unset or empty", () => {
    expect(table.selectFlavor({}).id).toBe("prod");
    expect(table.selectFlavor({ MOAT8_FLAVOR: "" }).id).toBe("prod");
    expect(table.selectFlavor({ MOAT8_FLAVOR: "  " }).id).toBe("prod");
  });

  it("is dev when asked", () => {
    expect(table.selectFlavor({ MOAT8_FLAVOR: "dev" }).id).toBe("dev");
  });

  it("refuses anything else, naming what it would accept", () => {
    expect(() => table.selectFlavor({ MOAT8_FLAVOR: "staging" })).toThrow(/prod, dev/);
    expect(() => table.selectFlavor({ MOAT8_FLAVOR: "staging" })).toThrow(/"staging"/);
  });
});
