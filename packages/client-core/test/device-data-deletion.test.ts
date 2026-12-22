import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createMoat8V1Backend, emptyState, loadState, saveState, FakeBackend, DeviceCleanupRequiredError, FatalBackendError } from "@moat8/client-core";
import { PulseCycle } from "../src/pulse/loop.js";
import { makeTempVault, testClient } from "./support/harness.js";

let vault: Awaited<ReturnType<typeof makeTempVault>>;
beforeEach(async () => { vault = await makeTempVault(); });
afterEach(async () => { await vault.cleanup(); });
async function put(relative: string, content = "data") {
  const target = path.join(vault.path, relative);
  await fsp.mkdir(path.dirname(target), {recursive: true});
  await fsp.writeFile(target, content);
}
async function track(...paths: string[]) {
  const state = emptyState();
  for (const relative of paths) { await put(relative); state.files[relative] = {contentHash: null, size: null}; }
  await saveState(vault.path, state);
}
function cleanupCycle() {
  const backend = new FakeBackend();
  backend.pulse = async () => { throw new DeviceCleanupRequiredError(); };
  return new PulseCycle(backend, vault);
}

it("uses the explicit HTTP command to delete managed files and guides while preserving user files and ownership", async () => {
  await track("source/a.md", "source/edited.md");
  await put("source/notes.txt");
  await put("AGENTS.md");
  await put(".moat8/owner.json", "retained claim");
  await put(".moat8/instructions-owned.json", JSON.stringify(["AGENTS.md"]));
  await put(".moat8/instructions.json", JSON.stringify({files: [{content: "private guide"}]}));
  const backend = createMoat8V1Backend({fetch: async (_url, init) => {
    expect(init?.headers).toMatchObject({"x-moat8-client-data-deletion": "1"});
    return new Response(JSON.stringify({error: "device_cleanup_required", message: "cleanup"}), {status: 401});
  }}).connect({baseUrl: "https://moat8.test", token: "device", vaultId: vault.vaultId, client: testClient});
  await expect(new PulseCycle(backend, vault).run({})).rejects.toMatchObject({reason: "enrollment-rejected", message: expect.stringContaining("was deleted")});
  await expect(fsp.stat(path.join(vault.path, "source/a.md"))).rejects.toMatchObject({code: "ENOENT"});
  await expect(fsp.stat(path.join(vault.path, "AGENTS.md"))).rejects.toMatchObject({code: "ENOENT"});
  await expect(fsp.stat(path.join(vault.path, ".moat8/instructions.json"))).rejects.toMatchObject({code: "ENOENT"});
  expect(await fsp.readFile(path.join(vault.path, "source/notes.txt"), "utf8")).toBe("data");
  expect(await fsp.readFile(path.join(vault.path, ".moat8/owner.json"), "utf8")).toBe("retained claim");
  expect((await loadState(vault.path)).files).toEqual({});
});

it("never deletes for an ordinary 401", async () => {
  await track("a.md");
  const backend = createMoat8V1Backend({fetch: async () => new Response(JSON.stringify({error: "unauthorized", message: "denied"}), {status: 401})})
    .connect({baseUrl: "https://moat8.test", token: "device", vaultId: vault.vaultId, client: testClient});
  await expect(new PulseCycle(backend, vault).run({})).rejects.toBeInstanceOf(FatalBackendError);
  expect(await fsp.readFile(path.join(vault.path, "a.md"), "utf8")).toBe("data");
});

it("retains ownership journals after a deletion failure and safely retries partial cleanup", async () => {
  await track("a.md", "b.md");
  await fsp.unlink(path.join(vault.path, "b.md"));
  await fsp.mkdir(path.join(vault.path, "b.md"));
  await expect(cleanupCycle().run({})).rejects.not.toBeInstanceOf(FatalBackendError);
  expect(Object.keys((await loadState(vault.path)).files)).toEqual(["a.md", "b.md"]);
  await fsp.rmdir(path.join(vault.path, "b.md"));
  await expect(cleanupCycle().run({})).rejects.toBeInstanceOf(FatalBackendError);
  expect((await loadState(vault.path)).files).toEqual({});
});

it.each(["symlink", "nested Vault"])("refuses to cross a %s", async kind => {
  await track("nested/a.md");
  if (kind === "symlink") {
    await put("outside/a.md", "keep");
    await fsp.rm(path.join(vault.path, "nested"), {recursive: true});
    await fsp.symlink(path.join(vault.path, "outside"), path.join(vault.path, "nested"));
  } else await put("nested/.moat8/owner.json", "other Device");
  await expect(cleanupCycle().run({})).rejects.not.toBeInstanceOf(FatalBackendError);
  expect(Object.keys((await loadState(vault.path)).files)).toEqual(["nested/a.md"]);
  expect(await fsp.readFile(path.join(vault.path, "nested/a.md"), "utf8")).toBe(kind === "symlink" ? "keep" : "data");
});

it("fails closed for a corrupt ownership index and unsafe paths", async () => {
  await put(".moat8/state.json", "corrupt");
  await expect(cleanupCycle().run({})).rejects.not.toBeInstanceOf(FatalBackendError);
  await put(".moat8/state.json", JSON.stringify({files: {"../outside": {}}}));
  await expect(cleanupCycle().run({})).rejects.toThrow("Unsafe tracked cleanup path");
});

it("waits for parallel downloads and their checkpoint before deleting", async () => {
  await track("old.md");
  const backend = new FakeBackend({"a.md": "alpha", "b.md": "beta"});
  const original = backend.downloadFile.bind(backend);
  let release!: () => void;
  const downloading = new Promise<void>(resolve => { release = resolve; });
  backend.downloadFile = async (file, options) => {
    if (file === "a.md") { release(); throw new DeviceCleanupRequiredError(); }
    await downloading;
    return original(file, options);
  };
  const written: string[] = [];
  await expect(new PulseCycle(backend, vault).run({sync: {concurrency: 2}, onEvent: event => {
    if (event.type === "file:updated") written.push(event.path);
  }})).rejects.toBeInstanceOf(FatalBackendError);
  expect(written).toContain("b.md");
  expect((await loadState(vault.path)).files).toEqual({});
  await expect(fsp.stat(path.join(vault.path, "b.md"))).rejects.toMatchObject({code: "ENOENT"});
});
