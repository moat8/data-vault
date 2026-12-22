import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultLockBusyError, isVaultLocked, lockPath, withFileLock, withVaultLock } from "@moat8/client-core";
import { makeTempVault } from "./support/harness.js";

let vault: Awaited<ReturnType<typeof makeTempVault>>;

beforeEach(async () => {
  vault = await makeTempVault();
});

afterEach(async () => {
  await vault.cleanup();
});

describe("withVaultLock", () => {
  it("runs the body and returns its value", async () => {
    await expect(withVaultLock(vault.path, async () => "done")).resolves.toBe("done");
  });

  it("releases the lock afterwards, so the next pass can take it", async () => {
    await withVaultLock(vault.path, async () => undefined);

    expect(await isVaultLocked(vault.path)).toBe(false);
    await expect(withVaultLock(vault.path, async () => "second")).resolves.toBe("second");
  });

  it("releases the lock when the body throws", async () => {
    await expect(
      withVaultLock(vault.path, async () => {
        throw new Error("sync blew up");
      }),
    ).rejects.toThrow("sync blew up");

    expect(await isVaultLocked(vault.path)).toBe(false);
  });

  it("skips rather than waits when another syncer holds the lock", async () => {
    let releaseInner: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseInner = resolve;
    });

    let acquired: () => void = () => {};
    const lockHeld = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const first = withVaultLock(vault.path, async () => {
      acquired();
      await held;
      return "first";
    });

    await lockHeld;
    await expect(withVaultLock(vault.path, async () => "second")).rejects.toBeInstanceOf(VaultLockBusyError);

    releaseInner();
    await expect(first).resolves.toBe("first");
  });

  it("reclaims a lock left behind by a process that died", async () => {
    const marker = lockPath(vault.path);
    await fsp.mkdir(path.dirname(marker), { recursive: true });
    await fsp.writeFile(marker, "");
    // What proper-lockfile leaves behind: a lock dir whose mtime has stopped being refreshed.
    await fsp.mkdir(`${marker}.lock`, { recursive: true });
    const longAgo = new Date(Date.now() - 10 * 60 * 1000);
    await fsp.utimes(`${marker}.lock`, longAgo, longAgo);

    await expect(
      withVaultLock(vault.path, async () => "recovered", { staleMs: 5000 }),
    ).resolves.toBe("recovered");
  });

  it("creates the state directory when it is the vault's first pass", async () => {
    const fresh = path.join(vault.path, "nested-vault");

    await withVaultLock(fresh, async () => undefined);

    await expect(fsp.stat(path.join(fresh, ".moat8"))).resolves.toBeTruthy();
  });
});

describe("withFileLock", () => {
  it("answers with the body's value when it gets the lock, and not-acquired while another holder has it", async () => {
    const marker = path.join(vault.path, "update.lock");
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired: () => void = () => {};
    const lockHeld = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const first = withFileLock(marker, async () => {
      acquired();
      await held;
      return "first";
    });

    await lockHeld;
    await expect(withFileLock(marker, async () => "second")).resolves.toEqual({ acquired: false });

    release();
    await expect(first).resolves.toEqual({ acquired: true, value: "first" });
    await expect(withFileLock(marker, async () => "third")).resolves.toEqual({ acquired: true, value: "third" });
  });
});
