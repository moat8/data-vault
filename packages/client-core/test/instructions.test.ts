import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AccountAccessSuspendedError, FakeBackend, FatalBackendError, SyncSupervisor, loadState, runPulseLoop, saveState, withVaultLock } from "@moat8/client-core";
import { FakeClock, makeTempVault, readVaultFile, stopAfterPulses, forwardingTo, hangsUntilAborted, until, within } from "./support/harness.js";

let vault: Awaited<ReturnType<typeof makeTempVault>>;
let clock: FakeClock;
beforeEach(async () => { vault = await makeTempVault(); clock = new FakeClock(); });
afterEach(async () => { await vault.cleanup(); });

const root = (version = "guide-1", extra: Array<{ path: string; content: string }> = []) => ({
  version,
  files: [{ path: "AGENTS.md", content: "The Local Vault guide\n" }, { path: "CLAUDE.md", content: "@AGENTS.md\n" }, ...extra],
});

it("delivers root guides to an empty Local Vault without counting them as provider files", async () => {
  const backend = new FakeBackend();
  backend.instructions = root();
  const controller = new AbortController();
  await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });
  expect(await readVaultFile(vault, "AGENTS.md")).toBe("The Local Vault guide\n");
  expect(await readVaultFile(vault, "CLAUDE.md")).toBe("@AGENTS.md\n");
  expect((await loadState(vault.path)).files).toEqual({});
  expect(backend.instructionsRequests).toBe(1);
});

it("restores deleted and edited guides from cache on idle pulses and manual Sync without refetching", async () => {
  const backend = new FakeBackend({ "gmail/mail/message.md": "hello" });
  backend.instructions = root();
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  expect((await supervisor.syncNow())[0]?.error).toBeNull();
  await fsp.unlink(path.join(vault.path, "AGENTS.md"));
  await fsp.writeFile(path.join(vault.path, "CLAUDE.md"), "local edits");
  backend.pulseCalls.length = 0;
  const controller = new AbortController();
  await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });
  expect(await readVaultFile(vault, "AGENTS.md")).toBe("The Local Vault guide\n");
  expect(await readVaultFile(vault, "CLAUDE.md")).toBe("@AGENTS.md\n");
  await fsp.unlink(path.join(vault.path, "AGENTS.md"));
  expect((await supervisor.syncNow())[0]).toMatchObject({ result: null, skipped: false });
  expect(await readVaultFile(vault, "AGENTS.md")).toBe("The Local Vault guide\n");
  expect(backend.instructionsRequests).toBe(1);
});

it.each([
  { name: "exact duplicate", files: [{ path: "AGENTS.md", content: "duplicate" }] },
  { name: "Windows trailing dot", files: [{ path: "gmail./AGENTS.md", content: "bad" }, { path: "gmail./CLAUDE.md", content: "bad" }] },
  { name: "Windows trailing space", files: [{ path: "gmail /AGENTS.md", content: "bad" }, { path: "gmail /CLAUDE.md", content: "bad" }] },
  { name: "traversal", files: [{ path: "../AGENTS.md", content: "escape" }] },
  { name: "Windows drive", files: [{ path: "C:\\AGENTS.md", content: "escape" }] },
  { name: "UNC", files: [{ path: "\\\\server\\AGENTS.md", content: "escape" }] },
  { name: "private state", files: [{ path: ".moat8/AGENTS.md", content: "state" }] },
  { name: "canonical duplicate", files: [{ path: "GMAIL/AGENTS.md", content: "one" }, { path: "gmail/AGENTS.md", content: "two" }] },
  { name: "incomplete Source pair", files: [{ path: "gmail/AGENTS.md", content: "partial" }] },
  { name: "Windows reserved directory", files: [{ path: "CON/AGENTS.md", content: "bad" }, { path: "CON/CLAUDE.md", content: "@AGENTS.md" }] },
])("rejects $name snapshots before writing any guide", async ({ files }) => {
  const backend = new FakeBackend({ "provider.md": "keep" });
  backend.instructions = root("unsafe", files);
  const events: string[] = [];
  const supervisor = new SyncSupervisor({ clock, onEvent: (_, event) => events.push(event.type) });
  supervisor.add({ vault, backend });
  expect((await supervisor.syncNow())[0]?.error).toBeNull();
  expect(await fsp.readdir(vault.path)).toEqual(expect.not.arrayContaining(["AGENTS.md"]));
  expect(await readVaultFile(vault, "provider.md")).toBe("keep");
  expect(events).toContain("instructions:failed");
});

it("removes only stale owned guides after applying a complete replacement snapshot", async () => {
  const backend = new FakeBackend({ "gmail/mail/message.md": "keep" });
  backend.instructions = root("one", [{ path: "gmail/AGENTS.md", content: "Gmail" }, { path: "gmail/CLAUDE.md", content: "@AGENTS.md" }]);
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  await fsp.writeFile(path.join(vault.path, "gmail/personal.txt"), "unowned");
  backend.instructions = root("two");
  await supervisor.syncNow();
  expect(await fsp.readdir(path.join(vault.path, "gmail"))).toEqual(["mail", "personal.txt"]);
  expect(await readVaultFile(vault, "gmail/mail/message.md")).toBe("keep");
  expect(await readVaultFile(vault, "gmail/personal.txt")).toBe("unowned");
});

it.each(["AGENTS.md", "agents.md", "gmail/agents.md"])("preserves provider files that collide with generated guide %s", async (providerPath) => {
  const backend = new FakeBackend({ [providerPath]: "provider content" });
  backend.instructions = root("collision", [
    { path: "gmail/AGENTS.md", content: "Gmail guide" }, { path: "gmail/CLAUDE.md", content: "@AGENTS.md" },
  ]);
  const events: string[] = [];
  const supervisor = new SyncSupervisor({ clock, onEvent: (_, event) => events.push(event.type) });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  expect(await readVaultFile(vault, providerPath)).toBe("provider content");
  expect(events).toContain("instructions:failed");
});

it("retains ownership through failed replacement writes and retries stale cleanup after cache loss", async () => {
  const backend = new FakeBackend();
  backend.instructions = root("old", [{ path: "gmail/AGENTS.md", content: "old" }, { path: "gmail/CLAUDE.md", content: "@AGENTS.md" }]);
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  await fsp.mkdir(path.join(vault.path, "CLAUDE.md/block"), { recursive: true }).catch(async () => {
    await fsp.unlink(path.join(vault.path, "CLAUDE.md"));
    await fsp.mkdir(path.join(vault.path, "CLAUDE.md/block"), { recursive: true });
  });
  backend.instructions = root("new");
  await supervisor.syncNow();
  expect(await readVaultFile(vault, "gmail/AGENTS.md")).toBe("old");
  await fsp.rm(path.join(vault.path, "CLAUDE.md"), { recursive: true });
  await fsp.writeFile(path.join(vault.path, ".moat8/instructions.json"), "corrupt");
  await supervisor.syncNow();
  expect(await fsp.readdir(path.join(vault.path, "gmail"))).toEqual([]);
  expect(await readVaultFile(vault, "CLAUDE.md")).toBe("@AGENTS.md\n");
});

it.each(["gmail", "AGENTS.md", ".moat8/instructions.json", ".moat8/instructions-owned.json"])("refuses symlinked guide/cache component %s without changing its destination", async (relative) => {
  const outside = await fsp.mkdtemp(path.join(path.dirname(vault.path), "outside-"));
  await fsp.writeFile(path.join(outside, "AGENTS.md"), "outside");
  await fsp.mkdir(path.dirname(path.join(vault.path, relative)), { recursive: true });
  await fsp.symlink(relative === "gmail" ? outside : path.join(outside, "AGENTS.md"), path.join(vault.path, relative));
  const backend = new FakeBackend();
  backend.instructions = root("safe", [{ path: "gmail/AGENTS.md", content: "guide" }, { path: "gmail/CLAUDE.md", content: "@AGENTS.md" }]);
  const events: string[] = [];
  const supervisor = new SyncSupervisor({ clock, onEvent: (_, event) => events.push(event.type) });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  expect(await fsp.readFile(path.join(outside, "AGENTS.md"), "utf8")).toBe("outside");
  expect(events).toContain("instructions:failed");
});

it("refuses a symlinked private state directory before the operation writes through it", async () => {
  const outside = await fsp.mkdtemp(path.join(path.dirname(vault.path), "outside-state-"));
  await fsp.symlink(outside, path.join(vault.path, ".moat8"));
  const backend = new FakeBackend();
  backend.instructions = root();
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  expect((await supervisor.syncNow())[0]?.error).toMatch(/symlink/);
  expect(await fsp.readdir(outside)).toEqual([]);
});

it("warns and retries transient guide errors while provider Sync completes", async () => {
  const fake = new FakeBackend({ "provider.md": "delivered" });
  fake.instructions = root();
  let fail = true;
  const backend = { ...forwardingTo(fake), fetchInstructions: async () => {
    if (fail) throw new Error("temporary guide fault");
    return fake.fetchInstructions();
  } };
  const events: string[] = [];
  const supervisor = new SyncSupervisor({ clock, onEvent: (_, event) => events.push(event.type) });
  supervisor.add({ vault, backend });
  expect((await supervisor.syncNow())[0]?.result?.downloaded).toBe(1);
  expect(await readVaultFile(vault, "provider.md")).toBe("delivered");
  expect(events).toContain("instructions:failed");
  fail = false;
  await supervisor.syncNow();
  expect(await readVaultFile(vault, "AGENTS.md")).toBe("The Local Vault guide\n");
});

it("continues provider Sync with an older server that omits instruction support", async () => {
  const backend = new FakeBackend({ "provider.md": "delivered" });
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  expect(backend.instructionsRequests).toBe(0);
  expect(await readVaultFile(vault, "provider.md")).toBe("delivered");
});

it("does not fetch or restore instructions while parked", async () => {
  const backend = new FakeBackend();
  backend.instructions = root();
  const controller = new AbortController();
  await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal, parked: () => "parked" });
  expect(backend.instructionsRequests).toBe(0);
  expect((await fsp.readdir(vault.path)).filter(name => name !== ".moat8")).toEqual([]);
});

it("skips locked idle guide reconciliation using the usual lock event", async () => {
  const fake = new FakeBackend();
  fake.instructions = root();
  await saveState(vault.path, { manifestVersion: "0", files: {}, missing: [], cleanupDeferred: null, lastSyncAt: null, deliveryReport: null });
  const controller = new AbortController();
  const events: string[] = [];
  await withVaultLock(vault.path, () => runPulseLoop(stopAfterPulses(fake, 1, controller), vault, {
    clock, signal: controller.signal, onEvent: (event) => events.push(event.type),
    onChanged: () => controller.abort(),
  }));
  expect(fake.instructionsRequests).toBe(0);
  expect(events).toContain("sync:skipped-locked");
  expect(events).not.toContain("error");
});

it("stops on revoked authentication while fetching guides", async () => {
  const fake = new FakeBackend();
  fake.instructions = root();
  const backend = { ...forwardingTo(fake), fetchInstructions: async () => { throw new FatalBackendError("revoked", { reason: "enrollment-rejected", status: 401 }); } };
  const events: string[] = [];
  await runPulseLoop(backend, vault, { clock, onEvent: (event) => events.push(event.type) });
  expect(events).toContain("device:unenrolled");
  expect(events).not.toContain("instructions:failed");
});

it("propagates guide access suspension to the recoverable pulse state", async () => {
  const fake = new FakeBackend();
  fake.instructions = root();
  const controller = new AbortController();
  const backend = { ...forwardingTo(fake), fetchInstructions: async () => {
    throw new AccountAccessSuspendedError("trial_expired", "https://api.test/app/account");
  } };
  const events: string[] = [];
  await runPulseLoop(backend, vault, { clock, signal: controller.signal, onEvent: (event) => {
    events.push(event.type);
    if (event.type === "access:suspended") controller.abort();
  } });
  expect(events).toContain("access:suspended");
  expect(events).not.toContain("instructions:failed");
  expect(events).not.toContain("device:unenrolled");
});

it("cancels an in-flight guide fetch without warning or stale cleanup", async () => {
  const fake = new FakeBackend();
  fake.instructions = root();
  let fetching = false;
  const backend = { ...forwardingTo(fake), fetchInstructions: async (options?: { signal?: AbortSignal | undefined }) => {
    fetching = true;
    return hangsUntilAborted(options?.signal);
  } };
  const events: string[] = [];
  const controller = new AbortController();
  const running = runPulseLoop(backend, vault, { clock, signal: controller.signal, onEvent: (event) => events.push(event.type) });
  await until(() => fetching);
  controller.abort();
  await within(running);
  expect(events).not.toContain("instructions:failed");
  expect(events).not.toContain("error");
});

it("accepts the completed snapshot version when a newer revision races the pulse", async () => {
  const fake = new FakeBackend();
  fake.instructions = root("newer");
  let first = true;
  const backend = { ...forwardingTo(fake), pulse: async (input: { manifestVersion: string | null }) => {
    const pulse = await fake.pulse(input);
    if (first) { first = false; return { ...pulse, instructionsVersion: "older" }; }
    return pulse;
  } };
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  await supervisor.syncNow();
  expect(fake.instructionsRequests).toBe(1);
  expect(await readVaultFile(vault, "AGENTS.md")).toBe("The Local Vault guide\n");
});

it.each(["missing", "corrupt"])("refetches a %s snapshot cache without forgetting previously owned stale guides", async (mode) => {
  const backend = new FakeBackend();
  backend.instructions = root("one", [{ path: "gmail/AGENTS.md", content: "old" }, { path: "gmail/CLAUDE.md", content: "@AGENTS.md" }]);
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  const cache = path.join(vault.path, ".moat8/instructions.json");
  if (mode === "missing") await fsp.unlink(cache);
  else await fsp.writeFile(cache, "corrupt");
  backend.instructions = root("one");
  await supervisor.syncNow();
  expect(backend.instructionsRequests).toBe(2);
  expect(await fsp.readdir(path.join(vault.path, "gmail"))).toEqual([]);
});

it("keeps old guides when the next complete snapshot is malformed", async () => {
  const backend = new FakeBackend();
  backend.instructions = root("one", [{ path: "gmail/AGENTS.md", content: "old" }, { path: "gmail/CLAUDE.md", content: "@AGENTS.md" }]);
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  backend.instructions = { version: "broken", files: [{ path: "AGENTS.md", content: "partial" }] };
  await supervisor.syncNow();
  expect(await readVaultFile(vault, "AGENTS.md")).toBe("The Local Vault guide\n");
  expect(await readVaultFile(vault, "gmail/AGENTS.md")).toBe("old");
  backend.instructions = root("two");
  await supervisor.syncNow();
  expect(await fsp.readdir(path.join(vault.path, "gmail"))).toEqual([]);
});

it.each(["missing", "corrupt"])("recovers %s ownership metadata from the last complete cache before replacing guides", async (mode) => {
  const backend = new FakeBackend();
  backend.instructions = root("one", [{ path: "gmail/AGENTS.md", content: "old" }, { path: "gmail/CLAUDE.md", content: "@AGENTS.md" }]);
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  const owned = path.join(vault.path, ".moat8/instructions-owned.json");
  if (mode === "missing") await fsp.unlink(owned);
  else await fsp.writeFile(owned, "corrupt");
  backend.instructions = root("two");
  await supervisor.syncNow();
  expect(await fsp.readdir(path.join(vault.path, "gmail"))).toEqual([]);
});

it("leaves unchanged guide timestamps alone during active idle pulses", async () => {
  const backend = new FakeBackend();
  backend.instructions = root();
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  await supervisor.syncNow();
  const guide = path.join(vault.path, "AGENTS.md");
  const previousTime = new Date("2020-01-01T00:00:00.000Z");
  await fsp.utimes(guide, previousTime, previousTime);
  backend.pulseCalls.length = 0;
  const controller = new AbortController();
  await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });
  expect((await fsp.stat(guide)).mtime.toISOString()).toBe("2020-01-01T00:00:00.000Z");
  expect(backend.instructionsRequests).toBe(1);
});
