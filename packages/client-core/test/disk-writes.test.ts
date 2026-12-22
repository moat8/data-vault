import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeBackend, emptyState, loadState, saveState, statePath } from "@moat8/client-core";
import { PulseCycle } from "../src/pulse/loop.js";
import { FakeClock, forwardingTo, makeTempVault, readVaultFile } from "./support/harness.js";

let vault: Awaited<ReturnType<typeof makeTempVault>>;
let clock: FakeClock;
beforeEach(async () => { vault = await makeTempVault(); clock = new FakeClock(); });
afterEach(async () => { vi.restoreAllMocks(); await vault.cleanup(); });

it.each([0, 1_000])("idle checks preserve the %i-file index while persisting freshness and delivery confirmation", async (files) => {
  const backend = new FakeBackend().reportsVersion("unchanged");
  const state = emptyState();
  state.manifestVersion = backend.manifestVersion;
  for (let i = 0; i < files; i++) state.files[`mail-${i}.md`] = { contentHash: "a".repeat(64), size: 1 };
  await saveState(vault.path, state);
  await new PulseCycle(backend, vault).run({ clock });
  const index = await fsp.readFile(statePath(vault.path), "utf8");
  const write = vi.spyOn(fsp, "writeFile");
  const rename = vi.spyOn(fsp, "rename");

  for (let i = 0; i < 3; i++) {
    clock.advance(45_000);
    // A new cycle also proves the status survives a process restart, without in-memory state.
    expect((await new PulseCycle(backend, vault).run({ clock })).result).toBeNull();
  }

  expect(rename.mock.calls.filter(([, target]) => String(target) === statePath(vault.path))).toHaveLength(0);
  expect(await fsp.readFile(statePath(vault.path), "utf8")).toBe(index);
  const bytes = write.mock.calls.reduce((sum, [, data]) => sum + Buffer.byteLength(data as string), 0);
  expect(bytes).toBeLessThan(4_096);
  expect(backend.downloadedPaths).toEqual([]);
  expect(backend.manifestRequests).toEqual([]);
  const restored = await loadState(vault.path);
  expect(restored.lastSyncAt).toBe(new Date(clock.now()).toISOString());
  expect(Object.keys(restored.files)).toHaveLength(files);
  expect(backend.pulseCalls.at(-1)?.lastSync).toMatchObject({ listed: files, present: files, written: 0 });
});

it("idle checks do not rewrite an unchanged instruction cache or ownership journal", async () => {
  const backend = new FakeBackend();
  backend.instructions = { version: "guide-1", files: [
    { path: "AGENTS.md", content: "Guide\n".repeat(1_000) },
    { path: "CLAUDE.md", content: "@AGENTS.md\n" },
  ] };
  await new PulseCycle(backend, vault).run({ clock });
  const rename = vi.spyOn(fsp, "rename");
  clock.advance(45_000);
  await new PulseCycle(backend, vault).run({ clock });
  const targets = rename.mock.calls.map(([, target]) => path.basename(String(target)));
  expect(targets).not.toContain("instructions.json");
  expect(targets).not.toContain("instructions-owned.json");
  expect(targets).not.toContain("AGENTS.md");
  expect(targets).not.toContain("CLAUDE.md");
  expect(backend.instructionsRequests).toBe(1);
});

it.skipIf(process.platform === "win32")("replaces an unreadable ownership journal instead of failing the guides", async () => {
  const backend = new FakeBackend();
  backend.instructions = { version: "guide-1", files: [
    { path: "AGENTS.md", content: "Guide\n" },
    { path: "CLAUDE.md", content: "@AGENTS.md\n" },
  ] };
  await new PulseCycle(backend, vault).run({ clock });
  await fsp.chmod(path.join(vault.path, ".moat8", "instructions-owned.json"), 0o000);
  const events: string[] = [];
  await new PulseCycle(backend, vault).run({ clock, onEvent: (event) => { events.push(event.type); } });
  expect(events).not.toContain("instructions:failed");
});

it("upgrades a legacy index once without downloading its files again", async () => {
  const backend = new FakeBackend({ "kept.md": "keep" });
  await new PulseCycle(backend, vault).run({ clock });
  const legacy = await loadState(vault.path);
  await fsp.writeFile(statePath(vault.path), JSON.stringify(legacy));
  backend.downloadedPaths.length = 0;
  const rename = vi.spyOn(fsp, "rename");
  for (let i = 0; i < 3; i++) {
    clock.advance(45_000);
    expect((await new PulseCycle(backend, vault).run({ clock })).result).toBeNull();
  }
  expect(rename.mock.calls.filter(([, target]) => String(target) === statePath(vault.path))).toHaveLength(1);
  expect(backend.downloadedPaths).toEqual([]);
  expect(await readVaultFile(vault, "kept.md")).toBe("keep");
  expect(await loadState(vault.path)).toEqual({ ...legacy, lastSyncAt: new Date(clock.now()).toISOString() });
});

it("still delivers additions, edits and safe removals after idle status updates", async () => {
  const backend = new FakeBackend({ "kept.md": "keep", "edited.md": "before", "removed.md": "gone" });
  const cycle = new PulseCycle(backend, vault);
  await cycle.run({ clock });
  clock.advance(45_000);
  await cycle.run({ clock });
  backend.downloadedPaths.length = 0;
  backend.putFile("edited.md", { content: "after" });
  backend.putFile("added.md", { content: "new" });
  backend.forget("removed.md");
  const rename = vi.spyOn(fsp, "rename");
  const synced = await cycle.run({ clock });
  expect(synced.result).toMatchObject({ downloaded: 2, skipped: 1, deleted: 1 });
  // Both recovery checkpoints remain; the completed delivery report no longer rewrites the index.
  expect(rename.mock.calls.filter(([, target]) => String(target) === statePath(vault.path))).toHaveLength(2);
  expect(backend.downloadedPaths.sort()).toEqual(["added.md", "edited.md"]);
  expect(await readVaultFile(vault, "kept.md")).toBe("keep");
  expect(await readVaultFile(vault, "edited.md")).toBe("after");
  expect(await readVaultFile(vault, "added.md")).toBe("new");
  await expect(fsp.stat(path.join(vault.path, "removed.md"))).rejects.toMatchObject({ code: "ENOENT" });
  const final = await loadState(vault.path);
  expect(final.deliveryReport).toMatchObject({ manifestVersion: backend.manifestVersion, listed: 3, written: 2, present: 1 });
  const index = await fsp.readFile(statePath(vault.path), "utf8");
  clock.advance(45_000);
  await new PulseCycle(backend, vault).run({ clock });
  expect(await fsp.readFile(statePath(vault.path), "utf8")).toBe(index);
  expect((await loadState(vault.path)).deliveryReport).toEqual(final.deliveryReport);
});

it("resumes an interrupted download from its checkpoint without losing the prior delivery status", async () => {
  const backend = new FakeBackend({ "existing.md": "keep" });
  await new PulseCycle(backend, vault).run({ clock });
  clock.advance(45_000);
  await new PulseCycle(backend, vault).run({ clock });
  const previous = await loadState(vault.path);
  backend.putFile("a.md", { content: "alpha" });
  backend.putFile("b.md", { content: "beta" });
  backend.downloadedPaths.length = 0;
  const controller = new AbortController();
  const interrupted = await new PulseCycle(forwardingTo(backend), vault).run({
    clock, signal: controller.signal, sync: { concurrency: 1 },
    onEvent: (event) => {
      if (event.type === "file:updated" && event.path === "a.md") {
        clock.advance(3_000); // Exercise the real progress checkpoint before aborting the pass.
        controller.abort();
      }
    },
  });
  expect(interrupted.aborted).toBe(true);
  const checkpoint = await loadState(vault.path);
  expect(checkpoint.files["a.md"]).toBeDefined();
  expect(checkpoint.manifestVersion).toBe(previous.manifestVersion);
  expect(checkpoint.lastSyncAt).toBe(previous.lastSyncAt);
  expect(checkpoint.deliveryReport).toEqual(previous.deliveryReport);
  backend.downloadedPaths.length = 0;
  const resumed = await new PulseCycle(backend, vault).run({ clock });
  expect(resumed.result).toMatchObject({ downloaded: 1, skipped: 2, aborted: false });
  expect(backend.downloadedPaths).toEqual(["b.md"]);
  expect(await readVaultFile(vault, "a.md")).toBe("alpha");
  expect(await readVaultFile(vault, "b.md")).toBe("beta");
  expect((await loadState(vault.path)).deliveryReport).toMatchObject({ manifestVersion: backend.manifestVersion, written: 1, present: 2 });
});

it("a failed status write does not turn a successful file sync into a failure", async () => {
  const backend = new FakeBackend({ "a.md": "alpha" });
  const rename = fsp.rename.bind(fsp);
  vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === "sync-status.json") throw new Error("simulated status failure");
    await rename(from, to);
  });
  const outcome = await new PulseCycle(backend, vault).run({ clock });
  expect(outcome.result).toMatchObject({ downloaded: 1, failed: 0, aborted: false });
  expect(await readVaultFile(vault, "a.md")).toBe("alpha");
  expect(await loadState(vault.path)).toMatchObject({ manifestVersion: backend.manifestVersion, lastSyncAt: new Date(clock.now()).toISOString() });
  vi.restoreAllMocks();
  await new PulseCycle(backend, vault).run({ clock });
  expect((await loadState(vault.path)).deliveryReport).toMatchObject({ listed: 1, present: 1 });
});
