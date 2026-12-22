import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ⚠⚠ **A Vault's SSH key has one opener**.
 *
 * The key logs us into every bastion the Vault's databases sit behind, and exactly one file may seal
 * or open it: `modules/connections/vault-ssh-key-opener.ts`. The tunnel (`ingestion/ssh-tunnel.ts`) calls it
 * when it dials and holds the key only inside that dial's closure. This file is the red build that keeps the
 * rule a fact rather than a habit, as `telegram-store-opener.test.ts` does for the Telegram store.
 * That the sealed key opens only under its own Vault is `credential-cipher.test.ts`'s and
 * `integration/vault-ssh-key.test.ts`'s.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const OPENER = "modules/connections/vault-ssh-key-opener.ts";

function sourceFiles(): { readonly path: string; readonly text: string }[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) found.push(full);
    }
  };
  walk(SRC);
  return found.sort().map((file) => ({
    path: relative(SRC, file).replaceAll("\\", "/"),
    // Comments stripped: a docblock may name the file or the purpose; only code may use them.
    text: readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, ""),
  }));
}

const FILES = sourceFiles();

describe("a Vault's SSH key's one opener", () => {
  it("is the only file under src/ that names the key's cipher purpose, beside the purpose's own union", () => {
    const naming = FILES.filter((file) => file.text.includes('"vault-ssh-key"')).map((file) => file.path);
    expect(naming).toEqual(["modules/connections/credential-cipher.ts", OPENER]);
  });

  it("is the only file under src/ that reads the sealed private halves out of the table", () => {
    const reading = FILES.filter((file) => /\.sealed\(/.test(file.text)).map((file) => file.path);
    expect(reading).toEqual([OPENER]);
  });

  it("is where the Vault arm of the Credential context is built, and nowhere else", () => {
    const building = FILES.filter((file) => /\bVaultCredentialContext\b/.test(file.text)).map((file) => file.path);
    expect(building).toEqual(["modules/connections/credential-cipher.ts", OPENER]);
  });

  it("is imported only by its module, the service that seals new keys through it, and the tunnel that opens them", () => {
    // ⚠ The tunnel (`ingestion/ssh-tunnel.ts`) is on this list, and it is the only other file that may be:
    // it is the one caller of `open`. Adding any other importer is a decision about who holds a plaintext key.
    const importers = FILES.filter((file) => /from "[^"]*\/vault-ssh-key-opener\.js"/.test(file.text)).map(
      (file) => file.path,
    );
    expect(importers).toEqual([
      "modules/connections/connections.module.ts",
      "modules/connections/vault-ssh-key.service.ts",
      "modules/ingestion/ssh-tunnel.ts",
    ]);
  });

  it("is the only reader of the table besides its repository — no raw select of the sealed column elsewhere", () => {
    const touching = FILES.filter((file) => /\bvaultSshKeys\b/.test(file.text)).map((file) => file.path);
    expect(touching).toEqual([
      "modules/connections/vault-ssh-keys.repository.ts",
      "modules/connections/vault-ssh-keys.table.ts",
    ]);
  });
});
