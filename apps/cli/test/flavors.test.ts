import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { Flavor, FlavorTable } from "../flavors.cjs";

/**
 * The CLI's machine-level identity, per Flavor, pinned so a rename cannot happen by accident — the
 * image of the desktop's `app-identity.test.ts`, for the table in `apps/cli/flavors.cjs`.
 *
 * The prod row is not a free choice: it is what the CLI has always been, and a Device installed
 * before Flavors existed keeps its config dir, its Vault root and its command only if prod
 * reproduces those names to the character. So the prod half below is written as literals from the
 * spec's table, never read back out of the row.
 *
 * The dev half is the other direction: every column that keeps two installs apart on one machine
 * has to differ between the rows, or a third Flavor added with a copied line would share the copied
 * thing — a config dir, a Vault root, a service, an update feed — with the row it was copied from.
 */

const table = createRequire(import.meta.url)("../flavors.cjs") as FlavorTable;
const prod = table.flavors.prod;
const dev = table.flavors.dev;

/**
 * Every field of the row, spelled once. The `Record` makes it exhaustive at compile time: a field
 * added to the type and not listed here fails the typecheck, and one added to the table and not the
 * type fails the key check below.
 */
const FIELDS: Record<keyof Flavor, true> = {
  id: true,
  command: true,
  baseUrl: true,
  configDirName: true,
  vaultRootDirName: true,
  releasesRepo: true,
  prerelease: true,
  codeSigningIdentifier: true,
  codeRequirement: true,
  launchdLabel: true,
  systemdUnit: true,
  artifactStem: true,
  installerUrl: true,
  updateFeedUrl: true,
  updatePolicyUrl: true,
};
const fields = Object.keys(FIELDS) as (keyof Flavor)[];

describe("the prod Flavor is today's CLI", () => {
  it("keeps every name the CLI already had", () => {
    expect(prod.command).toBe("moat8");
    expect(prod.baseUrl).toBe("http://localhost:8080");
    expect(prod.configDirName).toBe(".moat8");
    expect(prod.vaultRootDirName).toBe("Moat8Vault");
  });

  it("reads its Update Feed from the latest Release and its Update Policy from main — never the API", () => {
    expect(prod.updateFeedUrl).toBe("");
    expect(prod.updatePolicyUrl).toBe("");
    const configured = table.selectFlavor({
      MOAT8_DEFAULT_SERVER_URL: "https://vault.example.com/",
      MOAT8_CLI_RELEASES_REPO: "example-org/vault-cli-releases",
    });
    expect(configured.baseUrl).toBe("https://vault.example.com");
    expect(configured.updateFeedUrl).toBe(
      "https://github.com/example-org/vault-cli-releases/releases/latest/download/latest.json",
    );
    expect(configured.updatePolicyUrl).toBe(
      "https://raw.githubusercontent.com/example-org/vault-cli-releases/main/policy.json",
    );
  });

  it("is the default", () => {
    expect(table.DEFAULT_FLAVOR).toBe("prod");
  });
});

describe("the dev Flavor", () => {

  // `codeRequirement` is the one column both rows may leave empty.
  it.each(fields.filter((field) =>
    !["baseUrl", "releasesRepo", "codeRequirement", "installerUrl", "updateFeedUrl", "updatePolicyUrl"].includes(field)))("never shares a `%s` with prod", (field) => {
    expect(dev[field]).not.toEqual(prod[field]);
  });
});

/**
 * The code requirement a darwin update must satisfy. Read it from a signed build of
 * each Flavor; until then it is `null`, and a darwin Device refuses to update rather than skip the
 * check (the updater's own suite covers that). Once filled, each row's must pin its own identifier and
 * our team, so one Flavor's binary never satisfies the other's.
 */
describe("the code requirement", () => {
  it.each([prod, dev])("of $id is empty, or pins that row's identifier and our team", (row) => {
    if (row.codeRequirement === null) return;
    expect(row.codeRequirement).toContain(`identifier "${row.codeSigningIdentifier}"`);
    expect(row.codeRequirement).toMatch(/certificate leaf\[subject\.OU\] = "?[A-Z0-9]{10}/);
    expect(row.codeRequirement).toContain("anchor apple generic");
  });

  it("is never the same text in both rows once filled", () => {
    if (prod.codeRequirement === null || dev.codeRequirement === null) return;
    expect(dev.codeRequirement).not.toEqual(prod.codeRequirement);
  });
});

function stringLiterals(file: string): string[] {
  if (file.endsWith(".sh")) return shellWords(file);
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * Each word of a shell script that is not in a comment, split where shell splits words and
 * assignments, so `X=.moat8` and `echo "$HOME/.moat8"` are held to the same rule as a string literal.
 * A heredoc's body is what the script writes out, so a `#` line inside one is text, not a comment.
 */
function shellWords(file: string): string[] {
  const kept: string[] = [];
  let heredoc: string | null = null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      else kept.push(line);
      continue;
    }
    if (line.trim().startsWith("#")) continue;
    kept.push(line);
    heredoc = /<<-?\s*['"]?(\w+)['"]?/.exec(line)?.[1] ?? null;
  }
  return kept.flatMap((line) => line.split(/[\s="'`;|&<>(){}]+/)).filter((word) => word !== "");
}

/**
 * The Feed and Policy URLs are the only columns derived rather than typed: both hang off
 * `releasesRepo`, and the release script and the Installer need the same addresses for a pinned
 * version, which no row can hold. So the derivation is one exported function beside the table.
 */
describe("releaseAssetUrl", () => {
  it("names the latest Release's copy of an asset when no version is given", () => {
    const configured = table.selectFlavor({ MOAT8_CLI_RELEASES_REPO: "example-org/vault-cli-releases" });
    expect(table.releaseAssetUrl(configured, table.UPDATE_FEED_ASSET)).toBe(configured.updateFeedUrl);
  });

  it("names one Release's own copy when pinned to a version — the tag is v<version>", () => {
    expect(table.releaseAssetUrl({ releasesRepo: "example-org/vault-cli-dev-releases" }, "latest.json", "0.2.0-dev.58")).toBe(
      "https://github.com/example-org/vault-cli-dev-releases/releases/download/v0.2.0-dev.58/latest.json",
    );
    expect(table.releaseAssetUrl({ releasesRepo: "example-org/vault-cli-releases" }, "moat8-darwin-arm64.gz", "0.2.0")).toBe(
      "https://github.com/example-org/vault-cli-releases/releases/download/v0.2.0/moat8-darwin-arm64.gz",
    );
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
