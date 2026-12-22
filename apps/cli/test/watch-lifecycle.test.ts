import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SyncSupervisor, FatalBackendError, FakeBackend, addVault, createFakeBackendFactory, createInstallConfig, saveInstallConfig, withFileLock } from "@moat8/client-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args.js";
import { BUILD_INFO } from "../src/build-info.js";
import { watchCommand } from "../src/commands/watch.js";
import type { CliContext } from "../src/context.js";
import type { Reporter } from "../src/output.js";
import { systemUpdateHost } from "../src/update/host.js";
import * as apply from "../src/update/apply.js";
import { startSelfUpdate, type SelfUpdateOptions } from "../src/update/index.js";
import { exists } from "./support/files.js";

vi.mock("../src/update/index.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/update/index.js")>(),
  startSelfUpdate: vi.fn(),
}));

let home: string;
let context: CliContext;
let updates: SelfUpdateOptions;
let watching: Promise<number> | undefined;
let terminate: (() => void) | undefined;
let unblock: (() => void) | undefined;
let backend: FakeBackend;
let other: FakeBackend;
const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("watch did not reach the expected lifecycle boundary");
}
beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-watch-lifecycle-"));
  process.env["MOAT8_CONFIG_DIR"] = home;
  delete process.env["MOAT8_TOKEN"];
  watching = undefined;
  terminate = undefined;
  unblock = undefined;
  backend = new FakeBackend({ "a.md": "original" });
  other = new FakeBackend({ "b.md": "new Vault" });
  const config = addVault(createInstallConfig({ clientName: "test", baseUrl: "http://local.invalid" }), {
    label: "a", vaultId: "a", localPath: path.join(home, "vault-a"), tokenRef: "a",
  });
  await saveInstallConfig(path.join(home, "config.json"), config);
  const reporter: Reporter = { line: vi.fn(), detail: vi.fn(), warn: vi.fn(), error: vi.fn(), event: vi.fn() };
  context = {
    config, baseUrl: config.baseUrl, build: BUILD_INFO,
    client: { id: config.installId, name: "test", kind: "cli", version: BUILD_INFO.version, platform: process.platform },
    factory: createFakeBackendFactory({ backends: { a: backend, b: other } }), reporter, args: parseArgs(["watch"]),
    secrets: { get: async ref => ref, set: vi.fn(), delete: vi.fn() },
    save: next => saveInstallConfig(path.join(home, "config.json"), next),
  };
  vi.mocked(startSelfUpdate).mockImplementation(async (_context, options) => {
    updates = options;
    return { stop: vi.fn(), checkNow: vi.fn() };
  });
});
afterEach(async () => {
  unblock?.();
  if (watching) { terminate?.(); await watching; }
  vi.restoreAllMocks();
  delete process.env["MOAT8_CONFIG_DIR"];
  await fsp.rm(home, { recursive: true, force: true });
});
async function start(ready: () => boolean | Promise<boolean> = () => backend.pulseCalls.length > 0 && exists(path.join(home, "vault-a", "a.md"))) {
  const before = process.listeners("SIGTERM");
  watching = watchCommand(context);
  await until(ready);
  // Invoke watch's handler alone; Vitest also handles SIGTERM in this in-process test.
  const handler = process.listeners("SIGTERM").find(listener => !before.includes(listener));
  expect(handler).toBeTypeOf("function");
  terminate = () => handler!("SIGTERM");
}

it.each(["SIGTERM", "update drain"])("blocks new connections during %s in a pending reload", async boundary => {
  await start();
  const entered = deferred();
  const blocked = deferred();
  unblock = blocked.resolve;
  context.secrets.get = async ref => {
    if (ref === "b") { entered.resolve(); await blocked.promise; }
    return ref;
  };
  await context.save(addVault(context.config, { label: "b", vaultId: "b", localPath: path.join(home, "vault-b"), tokenRef: "b" }));
  await entered.promise;
  const drain = boundary === "update drain" ? updates.drain() : (terminate!(), watching!);
  blocked.resolve();
  await drain;
  expect(other.pulseCalls).toHaveLength(0);
  expect(await exists(path.join(home, "vault-b"))).toBe(false);
  if (boundary === "update drain") {
    updates.resume();
    await until(() => other.pulseCalls.length === 1);
    expect(await exists(path.join(home, "vault-b", ".moat8", "owner.json"))).toBe(true);
  } else expect(await watching).toBe(0);
});

it("does not restart unchanged Vaults and drains a changed binding before connecting its replacement", async () => {
  await start();
  await context.save({ ...context.config });
  await new Promise(resolve => setTimeout(resolve, 2200));
  expect(backend.pulseCalls).toHaveLength(1);
  await context.save({ ...context.config, vaults: [{
    label: "a", vaultId: "b", tokenRef: "b", localPath: path.join(home, "vault-b"),
  }] });
  await until(() => other.pulseCalls.length === 1);
  expect(backend.pulseCalls).toHaveLength(1);
  terminate!();
  expect(await watching).toBe(0);
});


it("fails an update deadline and keeps writer leases until the stopped loop actually ends", async () => {
  const pending = deferred();
  unblock = pending.resolve;
  let entered = false;
  const pulse = backend.pulse.bind(backend);
  vi.spyOn(backend, "pulse").mockImplementationOnce(async (input, options) => {
    entered = true;
    await pending.promise; // Simulate an operation that cannot promptly honor abort.
    return pulse(input, options);
  });
  await start(() => entered);
  const writers = path.join(home, "writers");
  const directory = (await fsp.readdir(writers, { withFileTypes: true })).find(entry => entry.isDirectory())!.name;
  const folder = path.join(writers, directory);
  const marker = path.join(folder, (await fsp.readdir(folder)).find(name => !name.endsWith(".lock"))!);
  const drain = apply.drainWithDeadline;
  vi.spyOn(apply, "drainWithDeadline").mockImplementationOnce((stop, onLapse) => drain(stop, onLapse, 1));
  await expect(updates.drain()).rejects.toThrow(/drain|stop/i);
  updates.resume();
  terminate!();
  let returned = false;
  void watching!.then(() => { returned = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(returned).toBe(false);
  expect(await withFileLock(marker, async () => undefined)).toEqual({ acquired: false });
  pending.resolve();
  expect(await watching).toBe(0);
  await until(async () => !await exists(marker));
});

it.each(["resume", "SIGTERM"])("bounds a pending reload disconnect during update %s without releasing its writer early", async boundary => {
  const pending = deferred();
  unblock = pending.resolve;
  let signal: AbortSignal | undefined;
  const pulse = backend.pulse.bind(backend);
  vi.spyOn(backend, "pulse").mockImplementationOnce(async (input, options) => {
    signal = options?.signal;
    await pending.promise;
    return pulse(input, options);
  });
  await start(() => signal !== undefined);
  const writers = path.join(home, "writers");
  const directory = (await fsp.readdir(writers, { withFileTypes: true })).find(entry => entry.isDirectory())!.name;
  const folder = path.join(writers, directory);
  const marker = path.join(folder, (await fsp.readdir(folder)).find(name => !name.endsWith(".lock"))!);
  await context.save({ ...context.config, vaults: [{
    label: "a", vaultId: "b", tokenRef: "b", localPath: path.join(home, "vault-b"),
  }] });
  await until(() => signal!.aborted); // Reload has entered disconnect, which has cleared entry.loop.
  const drain = apply.drainWithDeadline;
  vi.spyOn(apply, "drainWithDeadline").mockImplementationOnce((stop, onLapse) => drain(stop, onLapse, 1));
  await expect(updates.drain()).rejects.toThrow(/drain|stop/i);
  expect(context.reporter.warn).toHaveBeenCalledWith(expect.stringContaining("did not stop within"));
  expect(await withFileLock(marker, async () => undefined)).toEqual({ acquired: false });
  expect(other.pulseCalls).toHaveLength(0);
  updates.resume();
  if (boundary === "SIGTERM") terminate!();
  await new Promise(resolve => setTimeout(resolve, 1100));
  expect(other.pulseCalls).toHaveLength(0);
  expect(await withFileLock(marker, async () => undefined)).toEqual({ acquired: false });
  pending.resolve();
  await until(async () => !await exists(marker));
  if (boundary === "resume") {
    await until(() => other.pulseCalls.length === 1 && exists(path.join(home, "vault-b", "b.md")));
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(other.pulseCalls).toHaveLength(1);
    expect(backend.pulseCalls).toHaveLength(1);
  } else {
    if (boundary === "SIGTERM") expect(await watching).toBe(0);
    expect(other.pulseCalls).toHaveLength(0);
  }
});


it("forgets a removed Vault's 426 when the next enrollment ends on 401", async () => {
  vi.spyOn(backend, "pulse").mockRejectedValue(new FatalBackendError("too old", {
    reason: "client-too-old", status: 426, minimumVersion: "0.2.0",
  }));
  await start(() => vi.mocked(context.reporter.event).mock.calls.some(([, event]) => event.type === "client:too-old"));
  await context.save({ ...context.config, vaults: [] });
  const writers = path.join(home, "writers");
  const directory = (await fsp.readdir(writers, { withFileTypes: true })).find(entry => entry.isDirectory())!.name;
  await until(async () => (await fsp.readdir(path.join(writers, directory))).length === 0);
  vi.spyOn(other, "pulse").mockRejectedValue(new FatalBackendError("revoked", { reason: "enrollment-rejected", status: 401 }));
  await context.save({ ...context.config, vaults: [{ label: "b", vaultId: "b", localPath: path.join(home, "vault-b"), tokenRef: "b" }] });
  let ended = false;
  void watching!.then(() => { ended = true; });
  await until(() => ended);
  expect(await watching).toBe(0);
});


it("does not let reload observe a refusal-retry drain as a healthy run ending", async () => {
  vi.spyOn(systemUpdateHost, "refusalRetryDelayMs").mockReturnValue(1);
  vi.spyOn(backend, "pulse").mockRejectedValueOnce(new FatalBackendError("too old", {
    reason: "client-too-old", status: 426, minimumVersion: "0.2.0",
  }));
  const entered = deferred();
  const held = deferred();
  unblock = held.resolve;
  const stop = SyncSupervisor.prototype.stop;
  vi.spyOn(SyncSupervisor.prototype, "stop").mockImplementationOnce(async function (this: SyncSupervisor) {
    await stop.call(this);
    entered.resolve();
    await held.promise;
  });
  await start(() => vi.mocked(context.reporter.event).mock.calls.some(([, event]) => event.type === "client:too-old"));
  await entered.promise;
  let returned = false;
  void watching!.then(() => { returned = true; });
  await new Promise(resolve => setTimeout(resolve, 1100)); // Reload observes the supervisor between stop and restart.
  expect(returned).toBe(false);
  held.resolve();
  await until(() => exists(path.join(home, "vault-a", "a.md")));
  expect(returned).toBe(false);
  terminate!();
  expect(await watching).toBe(0);
});
