import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addVault,
  createInstallConfig,
  findVault,
  loadInstallConfig,
  randomVaultName,
  removeVault,
  sanitizeLabel,
  saveInstallConfig,
  uniqueLabel,
  uniqueVaultName,
} from "@moat8/client-core";

let root: string;
let configFile: string;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-config-test-"));
  configFile = path.join(root, "config.json");
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe("install config", () => {
  it("mints an install id once and round-trips through the file", async () => {
    const config = createInstallConfig({ clientName: "laptop · CLI", baseUrl: "https://vault.example.test" });
    await saveInstallConfig(configFile, config);

    expect(await loadInstallConfig(configFile)).toEqual(config);
    expect(config.installId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.skipIf(process.platform === "win32")("writes the config 0600, because for the CLI it also holds the Device token", async () => {
    await saveInstallConfig(configFile, createInstallConfig({ clientName: "cli", baseUrl: "https://vault.example.test" }));

    const mode = (await fsp.stat(configFile)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("reports no config rather than throwing when there is none", async () => {
    expect(await loadInstallConfig(path.join(root, "absent.json"))).toBeNull();
  });

  it("treats a corrupt config as no config", async () => {
    await fsp.writeFile(configFile, "{ half a file");

    expect(await loadInstallConfig(configFile)).toBeNull();
  });

  it("strict reload rejects a damaged Vault list while startup retains its tolerant behavior", async () => {
    const config = createInstallConfig({ clientName: "cli", baseUrl: "https://vault.example.test" });
    for (const vaults of [null, "invalid", [{ label: "incomplete" }]]) {
      await fsp.writeFile(configFile, JSON.stringify({ ...config, vaults }));
      expect((await loadInstallConfig(configFile))?.vaults).toEqual([]);
      expect(await loadInstallConfig(configFile, { strictVaults: true })).toBeNull();
    }
    await saveInstallConfig(configFile, config);
    expect(await loadInstallConfig(configFile, { strictVaults: true })).toEqual(config);
  });

  /**
   * The self-update switch and the pin are set by editing the file, and the CLI
   * re-saves the config on its own — a new base URL, a Vault added. A key the schema did not know
   * would be dropped on that save, switching a Device's updates back on behind its owner's back.
   */
  describe("the self-update setting", () => {
    it("survives a load and a re-save", async () => {
      await fsp.writeFile(
        configFile,
        JSON.stringify({
          installId: "install_1",
          clientName: "cli",
          baseUrl: "https://vault.example.test",
          vaults: [],
          updates: "off",
          pinnedVersion: "0.1.0",
        }),
      );

      const loaded = await loadInstallConfig(configFile);
      expect(loaded).toMatchObject({ updates: "off", pinnedVersion: "0.1.0" });

      await saveInstallConfig(
        configFile,
        addVault(loaded!, { vaultId: "vault_1", label: "personal", localPath: "/a", tokenRef: "ref-1" }),
      );
      expect(JSON.parse(await fsp.readFile(configFile, "utf8"))).toMatchObject({
        updates: "off",
        pinnedVersion: "0.1.0",
      });
    });

    it("is absent from a config that never set it, and stays absent — absent means auto", async () => {
      const config = createInstallConfig({ clientName: "cli", baseUrl: "https://vault.example.test" });
      await saveInstallConfig(configFile, config);

      const text = await fsp.readFile(configFile, "utf8");
      expect(text).not.toContain("updates");
      expect(text).not.toContain("pinnedVersion");
      expect(await loadInstallConfig(configFile)).toEqual(config);
    });

    it("reads a hand-typed \"Off\" as off — case and spacing are not a reason to switch updates on", async () => {
      await fsp.writeFile(
        configFile,
        JSON.stringify({ installId: "i", clientName: "cli", baseUrl: "https://vault.example.test", vaults: [], updates: " Off " }),
      );

      expect((await loadInstallConfig(configFile))?.updates).toBe("off");
    });

    it("ignores a hand-edited value it cannot read, and keeps the rest of the config", async () => {
      // A typo in the switch must not strand the Vaults: the config loads, and the setting reads as
      // unset — which is auto.
      await fsp.writeFile(
        configFile,
        JSON.stringify({
          installId: "install_1",
          clientName: "cli",
          baseUrl: "https://vault.example.test",
          vaults: [{ vaultId: "vault_1", label: "personal", localPath: "/a", tokenRef: "ref-1" }],
          updates: "sometimes",
          pinnedVersion: 7,
        }),
      );

      const loaded = await loadInstallConfig(configFile);
      expect(loaded?.vaults).toHaveLength(1);
      expect(loaded?.updates).toBeUndefined();
      expect(loaded?.pinnedVersion).toBeUndefined();
    });
  });

  it("adds, finds and removes Vaults by label, case-insensitively", () => {
    let config = createInstallConfig({ clientName: "cli", baseUrl: "https://vault.example.test" });
    config = addVault(config, {
      vaultId: "vault_1",
      label: "Personal",
      localPath: "/vaults/personal",
      tokenRef: "ref-1",
    });

    expect(findVault(config, "personal")?.vaultId).toBe("vault_1");
    expect(removeVault(config, "PERSONAL").vaults).toEqual([]);
  });

  it("replaces a Vault rather than duplicating it when re-added", () => {
    let config = createInstallConfig({ clientName: "cli", baseUrl: "https://vault.example.test" });
    const vault = { vaultId: "vault_1", label: "personal", localPath: "/a", tokenRef: "ref-1" };
    config = addVault(config, vault);
    config = addVault(config, { ...vault, localPath: "/b" });

    expect(config.vaults).toHaveLength(1);
    expect(config.vaults[0]?.localPath).toBe("/b");
  });
});

describe("labels", () => {
  it("makes any human string safe to use as a folder name", () => {
    expect(sanitizeLabel("Work / Gmail")).toBe("Work _ Gmail");
    expect(sanitizeLabel("../escape")).toBe("_escape");
    expect(sanitizeLabel("  spaced   out  ")).toBe("spaced out");
    expect(sanitizeLabel("")).toBe("vault");
  });

  it("never hands out a label already in use — two Vaults must not share a folder", () => {
    let config = createInstallConfig({ clientName: "cli", baseUrl: "https://vault.example.test" });
    config = addVault(config, { vaultId: "v1", label: "personal", localPath: "/a", tokenRef: "r1" });

    expect(uniqueLabel(config, "personal")).toBe("personal-2");
    expect(uniqueLabel(config, "work")).toBe("work");
  });

  it("skips a generated name that is already taken", () => {
    let config = createInstallConfig({ clientName: "cli", baseUrl: "https://vault.example.test" });
    const first = randomVaultName(() => 0);
    config = addVault(config, { vaultId: "v1", label: first, localPath: "/a", tokenRef: "r1" });

    // An RNG stuck at 0 would keep drawing `first`; uniqueVaultName must not return it again.
    const next = uniqueVaultName(config, () => 0);
    expect(next).not.toBe(first);
    expect(findVault(config, next)).toBeNull();
  });
});
