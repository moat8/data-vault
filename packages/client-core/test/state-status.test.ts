import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyState, loadState, saveState, statePath, withVaultLock } from "@moat8/client-core";
import { syncStatusPath } from "../src/vault/paths.js";
import { updateStateStatus } from "../src/vault/state.js";
import { makeTempVault } from "./support/harness.js";

let vault: Awaited<ReturnType<typeof makeTempVault>>;
const earlier = "2026-11-17T12:00:00.000Z";
const later = "2026-11-18T12:00:00.000Z";
const initial = () => ({
  ...emptyState(), manifestVersion: "1", lastSyncAt: earlier,
  files: { "kept.md": { contentHash: "hash", size: 4 } },
  missing: ["waiting.md"], cleanupDeferred: { stale: 1, manifestVersion: "2" },
});
const report = () => ({
  manifestVersion: "1", listed: 2, written: 1, present: 0,
  missing: 1, failed: 0, tooLarge: 0, finishedAt: later,
});
const update = () => withVaultLock(vault.path, () => updateStateStatus(vault.path, () => ({
  lastSyncAt: later, deliveryReport: report(),
})));

beforeEach(async () => { vault = await makeTempVault(); await saveState(vault.path, initial()); });
afterEach(async () => { vi.restoreAllMocks(); await vault.cleanup(); });

it("persists freshness and counts without replacing files, missing work or deferred cleanup", async () => {
  const index = await fsp.readFile(statePath(vault.path), "utf8");
  await update();
  expect(await fsp.readFile(statePath(vault.path), "utf8")).toBe(index);
  expect(await loadState(vault.path)).toEqual({ ...initial(), lastSyncAt: later, deliveryReport: report() });
});

it("never applies an old report to a newer checkpoint, even with the same Manifest version", async () => {
  await update();
  const oldStatus = await fsp.readFile(syncStatusPath(vault.path), "utf8");
  const checkpoint = { ...initial(), files: { "new.md": { contentHash: "new", size: 3 } } };
  await saveState(vault.path, checkpoint);
  await fsp.writeFile(syncStatusPath(vault.path), oldStatus);
  expect(await loadState(vault.path)).toEqual(checkpoint);
});

it("ignores another Local Vault's status", async () => {
  const other = await makeTempVault("other");
  try {
    await saveState(other.path, initial());
    await update();
    await fsp.copyFile(syncStatusPath(vault.path), syncStatusPath(other.path));
    expect(await loadState(other.path)).toEqual(initial());
  } finally { await other.cleanup(); }
});

it.each(["missing", "invalid JSON", "invalid counts", "oversized", "directory"])(
  "falls back to the intact index when status is %s", async (fault) => {
    await update();
    const file = syncStatusPath(vault.path);
    const status = JSON.parse(await fsp.readFile(file, "utf8"));
    if (fault === "missing" || fault === "directory") {
      await fsp.unlink(file);
      if (fault === "directory") await fsp.mkdir(file);
    } else {
      const content = fault === "invalid JSON" ? "{truncated"
        : fault === "oversized" ? " ".repeat(16 * 1024) + JSON.stringify(status)
        : JSON.stringify({ ...status, deliveryReport: { ...report(), written: -1 } });
      await fsp.writeFile(file, content);
    }
    expect(await loadState(vault.path)).toEqual(initial());
  },
);

it("does not follow a status symlink", async () => {
  await update();
  const target = path.join(vault.path, "external-status.json");
  await fsp.rename(syncStatusPath(vault.path), target);
  await fsp.symlink(target, syncStatusPath(vault.path), "file");
  expect(await loadState(vault.path)).toEqual(initial());
});

it.each(["missing", "corrupt"])("cannot resurrect status when the main index is %s", async (fault) => {
  await update();
  if (fault === "missing") await fsp.unlink(statePath(vault.path));
  else await fsp.writeFile(statePath(vault.path), "{truncated");
  expect(await loadState(vault.path)).toEqual(emptyState());
});

it("keeps a valid legacy index and ignores a malformed auxiliary snapshot ID", async () => {
  await fsp.writeFile(statePath(vault.path), JSON.stringify({ ...initial(), snapshotId: 7 }));
  expect(await loadState(vault.path)).toEqual(initial());
  await update();
  expect(await loadState(vault.path)).toEqual({ ...initial(), lastSyncAt: later, deliveryReport: report() });
  expect(JSON.parse(await fsp.readFile(statePath(vault.path), "utf8")).snapshotId).toEqual(expect.any(String));
});

it.each(["state.json", "sync-status.json"])("preserves the last committed state when atomic replacement of %s fails", async (target) => {
  if (target === "state.json") await fsp.writeFile(statePath(vault.path), JSON.stringify(initial()));
  const rename = fsp.rename.bind(fsp);
  vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === target) throw new Error("simulated disk failure");
    await rename(from, to);
  });
  await expect(update()).rejects.toThrow("simulated disk failure");
  expect(await loadState(vault.path)).toEqual(initial());
  expect((await fsp.readdir(path.dirname(statePath(vault.path)))).filter((file) => file.endsWith(".moat8-tmp"))).toEqual([]);
});

it("accepts in status every time the index itself accepts", async () => {
  const legacy = { ...initial(), lastSyncAt: "Tue Nov 17 2026", deliveryReport: { ...report(), finishedAt: "Tue Nov 17 2026" } };
  await saveState(vault.path, legacy);
  await withVaultLock(vault.path, () => updateStateStatus(vault.path, (state) => ({ lastSyncAt: later, deliveryReport: state.deliveryReport })));
  expect(await loadState(vault.path)).toEqual({ ...legacy, lastSyncAt: later });
});

it("a reader racing a checkpoint never reports freshness older than both sides of it", async () => {
  await update();
  const readFile = fsp.readFile.bind(fsp);
  let raced = false;
  vi.spyOn(fsp, "readFile").mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    const content = await readFile(...args);
    if (!raced) {
      raced = true;
      // A sync pass checkpoints the index, then writes the status that belongs to it.
      await saveState(vault.path, await loadState(vault.path));
      await update();
    }
    return content;
  }) as typeof fsp.readFile);
  expect((await loadState(vault.path)).lastSyncAt).toBe(later);
});
