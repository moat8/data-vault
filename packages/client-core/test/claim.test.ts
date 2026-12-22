import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LocalVaultClaimError,
  assertClaimable,
  claimLocalVault,
  ownsLocalVault,
  readClaim,
} from "@moat8/client-core";

/**
 * One folder belongs to one (install, Vault) pair, for its whole life, and there
 * is no takeover path. Every branch below is a decision that ADR made explicit.
 */

let root: string;
let vaultPath: string;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-claim-test-"));
  vaultPath = path.join(root, "personal");
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

const cli = { vaultId: "vault_1", installId: "install-a", clientKind: "cli" } as const;

describe("claimLocalVault", () => {
  it("claims a folder that does not exist yet", () => {
    const claim = claimLocalVault(vaultPath, cli);

    expect(claim.vaultId).toBe("vault_1");
    expect(claim.ownerInstallId).toBe("install-a");
    expect(claim.clientKind).toBe("cli");
    expect(readClaim(vaultPath)).toEqual(claim);
  });

  it("claims an existing empty folder", async () => {
    await fsp.mkdir(vaultPath, { recursive: true });

    expect(() => claimLocalVault(vaultPath, cli)).not.toThrow();
  });

  it("is an idempotent resume for the same install and the same Vault", () => {
    const first = claimLocalVault(vaultPath, cli);
    const second = claimLocalVault(vaultPath, cli);

    expect(second).toEqual(first);
  });

  it("resumes even once the folder is full of synced files", async () => {
    claimLocalVault(vaultPath, cli);
    await fsp.writeFile(path.join(vaultPath, "note.md"), "synced");

    expect(() => claimLocalVault(vaultPath, cli)).not.toThrow();
  });

  it("refuses a folder owned by another install — there is no takeover", () => {
    claimLocalVault(vaultPath, { ...cli, installId: "install-b", clientKind: "desktop" });

    const error = grab(() => claimLocalVault(vaultPath, cli));

    expect(error).toBeInstanceOf(LocalVaultClaimError);
    expect((error as LocalVaultClaimError).reason).toContain("another desktop install");
    expect((error as LocalVaultClaimError).reason).toContain("delete the folder");
  });

  it("refuses to point a second Vault at the same folder", () => {
    claimLocalVault(vaultPath, cli);

    const error = grab(() => claimLocalVault(vaultPath, { ...cli, vaultId: "vault_2" }));

    expect(error).toBeInstanceOf(LocalVaultClaimError);
    expect((error as LocalVaultClaimError).reason).toContain("different vault");
  });

  it("refuses a non-empty folder that is not a Local Vault", async () => {
    await fsp.mkdir(vaultPath, { recursive: true });
    await fsp.writeFile(path.join(vaultPath, "my-thesis.docx"), "years of work");

    const error = grab(() => claimLocalVault(vaultPath, cli));

    expect(error).toBeInstanceOf(LocalVaultClaimError);
    expect((error as LocalVaultClaimError).reason).toContain("already has files");
  });

  it("ignores OS junk when deciding whether a folder is empty", async () => {
    await fsp.mkdir(vaultPath, { recursive: true });
    await fsp.writeFile(path.join(vaultPath, ".DS_Store"), "");

    expect(() => claimLocalVault(vaultPath, cli)).not.toThrow();
  });

  it("keeps a corrupt claim readable as unknown but refuses to overwrite its ownership", async () => {
    await fsp.mkdir(path.join(vaultPath, ".moat8"), { recursive: true });
    await fsp.writeFile(path.join(vaultPath, ".moat8", "owner.json"), "{ this is not json");

    expect(readClaim(vaultPath)).toBeNull();
    expect(() => claimLocalVault(vaultPath, cli)).toThrow(/verify|claim/);
  });
});

describe("ownsLocalVault", () => {
  it("is true only for the exact install and Vault that claimed the folder", () => {
    claimLocalVault(vaultPath, cli);

    expect(ownsLocalVault(vaultPath, { vaultId: "vault_1", installId: "install-a" })).toBe(true);
    expect(ownsLocalVault(vaultPath, { vaultId: "vault_2", installId: "install-a" })).toBe(false);
    expect(ownsLocalVault(vaultPath, { vaultId: "vault_1", installId: "install-b" })).toBe(false);
  });
});

describe("assertClaimable", () => {
  it("refuses a foreign folder before a Setup code would be burned", () => {
    claimLocalVault(vaultPath, { ...cli, installId: "install-b" });

    expect(() => assertClaimable(vaultPath, { installId: "install-a" })).toThrow(LocalVaultClaimError);
  });

  it("allows a folder this install already owns, whatever Vault it holds", () => {
    claimLocalVault(vaultPath, cli);

    expect(() => assertClaimable(vaultPath, { installId: "install-a" })).not.toThrow();
  });

  it("allows a folder that does not exist yet", () => {
    expect(() => assertClaimable(vaultPath, { installId: "install-a" })).not.toThrow();
  });
});

function grab(fn: () => unknown): unknown {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

it.each(["install-a", "another-install"])("rejects a new nested root beneath %s, including a real-path alias", async installId => {
  claimLocalVault(vaultPath, { ...cli, installId });
  await fsp.symlink(vaultPath, path.join(root, "alias"));
  for (const folder of [path.join(vaultPath, "child"), path.join(root, "alias", "child")]) {
    expect(() => assertClaimable(folder, { installId: cli.installId })).toThrow(/inside|nested/);
    expect(() => claimLocalVault(folder, cli)).toThrow(/inside|nested/);
  }
});

it("rejects a new parent around an existing root and permits ordinary siblings", () => {
  claimLocalVault(path.join(vaultPath, "child"), cli);
  expect(() => assertClaimable(vaultPath, { installId: cli.installId })).toThrow(LocalVaultClaimError);
  expect(() => claimLocalVault(vaultPath, cli)).toThrow(LocalVaultClaimError);
  expect(() => claimLocalVault(path.join(root, "sibling"), cli)).not.toThrow();
});

it("resumes existing own historical nesting while refusing new enrollment into either intersecting root", async () => {
  const child = path.join(vaultPath, "child");
  for (const folder of [vaultPath, child]) {
    await fsp.mkdir(path.join(folder, ".moat8"), { recursive: true });
    await fsp.writeFile(path.join(folder, ".moat8", "owner.json"), JSON.stringify({ vaultId: cli.vaultId, ownerInstallId: cli.installId, clientKind: cli.clientKind }));
  }
  expect(() => claimLocalVault(vaultPath, cli)).not.toThrow();
  expect(() => claimLocalVault(child, cli)).not.toThrow();
  for (const folder of [vaultPath, child]) {
    expect(() => assertClaimable(folder, { installId: cli.installId })).toThrow(/inside|nested/);
    expect(() => claimLocalVault(folder, { ...cli, enrollment: true })).toThrow(/inside|nested/);
  }
});


it("fails closed with a clear error when folder inspection is unavailable", () => {
  const inspect = fs.opendirSync.bind(fs);
  const reading = vi.spyOn(fs, "opendirSync").mockImplementation((...args: Parameters<typeof fs.opendirSync>) => {
    if ([vaultPath, path.join(fs.realpathSync(root), "personal")].includes(String(args[0]))) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return inspect(...args);
  });
  try {
    expect(() => assertClaimable(vaultPath, { installId: cli.installId })).toThrow(/Cannot verify.*permission denied/);
    expect(() => claimLocalVault(vaultPath, cli)).toThrow(/Cannot verify.*permission denied/);
  } finally { reading.mockRestore(); }
});

it.each([".DS_Store", "Thumbs.db", ".localized", ".moat8"])("does not overlook a descendant root named %s", name => {
  claimLocalVault(path.join(vaultPath, name), cli);
  expect(() => assertClaimable(vaultPath, { installId: cli.installId })).toThrow(LocalVaultClaimError);
  expect(() => claimLocalVault(vaultPath, cli)).toThrow(LocalVaultClaimError);
});
