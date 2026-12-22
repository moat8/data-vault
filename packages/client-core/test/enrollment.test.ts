import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FakeBackend, SyncSupervisor, createFakeBackendFactory, claimLocalVault, readClaim } from "@moat8/client-core";
import type { ConnectedVault, SecretStore } from "@moat8/client-core";
import { testClient } from "./support/harness.js";

let root: string;
beforeEach(async () => { root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-enrollment-")); });
afterEach(async () => { await fsp.rm(root, { recursive: true, force: true }); });
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
function fixture() {
  const backend = new FakeBackend({ "a.md": "alpha" });
  const factory = createFakeBackendFactory({ backends: { vault_1: backend }, setupCodes: {
    first: { vaultId: "vault_1", deviceToken: "private-device-token" },
    second: { vaultId: "vault_1", deviceToken: "second-device-token" },
  } });
  const values = new Map<string, string>();
  const secrets: SecretStore = {
    get: async ref => values.get(ref) ?? null,
    set: async (ref, value) => { values.set(ref, value); },
    delete: async ref => { values.delete(ref); },
  };
  const vaults: ConnectedVault[] = [];
  const store = { secrets, current: () => vaults, save: async (vault: ConnectedVault) => { vaults.push(vault); } };
  const input = { setupCode: "first", label: "personal", localPath: path.join(root, "personal"), client: testClient, baseUrl: "https://api.test" };
  return { backend, factory, values, secrets, vaults, store, input };
}

it("drains accepted enrollment through persistence without a late cycle or another redeem", async () => {
  const f = fixture();
  const held = deferred();
  const entered = deferred();
  const redeem = f.factory.enroll;
  f.factory.enroll = async (...args) => { entered.resolve(); await held.promise; return redeem(...args); };
  const supervisor = new SyncSupervisor();
  supervisor.start();
  const enrolling = supervisor.enroll(f.factory, f.input, f.store);
  await entered.promise;
  let stopped = false;
  const stopping = supervisor.stop().then(() => { stopped = true; });
  const stoppingAgain = supervisor.stop();
  await Promise.resolve();
  expect(stopped).toBe(false);
  await expect(supervisor.enroll(f.factory, { ...f.input, setupCode: "second", label: "other", localPath: path.join(root, "other") }, f.store)).rejects.toThrow(/stopping|closed/);
  held.resolve();
  const connected = await enrolling;
  await Promise.all([stopping, stoppingAgain]);
  expect(f.values.get(connected.tokenRef)).toBe("private-device-token");
  expect(f.vaults).toEqual([connected]);
  expect(readClaim(connected.localPath)?.vaultId).toBe("vault_1");
  expect(supervisor.labels).toEqual(["personal"]);
  expect(f.backend.pulseCalls).toEqual([]);
  expect(f.factory.enrollments).toHaveLength(1);
  await expect(supervisor.enroll(f.factory, { ...f.input, setupCode: "second" }, f.store)).rejects.toThrow(/closed/);
});

it.each(["token", "claim", "config"])("retains a redeemed result across %s failure, fails drain and retries without redeeming", async phase => {
  const f = fixture();
  const saveToken = f.secrets.set;
  const save = f.store.save;
  if (phase === "token") f.secrets.set = async () => { throw new Error("failed to store private-device-token"); };
  if (phase === "config") f.store.save = async () => { throw new Error("config is read-only"); };
  if (phase === "claim") {
    const redeem = f.factory.enroll;
    f.factory.enroll = async (...args) => {
      const result = await redeem(...args);
      await fsp.writeFile(path.join(f.input.localPath, "user.txt"), "keep this");
      return result;
    };
  }
  const supervisor = new SyncSupervisor();
  const failure = await supervisor.enroll(f.factory, f.input, f.store).catch((error: unknown) => error);
  expect(failure).toMatchObject({ phase, tokenStored: phase !== "token" });
  expect(String(failure)).not.toContain("private-device-token");
  expect(String(failure)).toContain("Setup code was redeemed");
  expect([...f.values.values()]).toEqual(phase === "token" ? [] : ["private-device-token"]);
  await expect(supervisor.stop()).rejects.toThrow(/incomplete enrollment/);
  await expect(supervisor.enroll(f.factory, { ...f.input, baseUrl: "https://other.test" }, f.store)).rejects.toThrow(/another install or server/);
  f.secrets.set = saveToken;
  f.store.save = save;
  const corrected = { ...f.input, label: "corrected", localPath: path.join(root, "corrected") };
  const connected = await supervisor.enroll(f.factory, corrected, f.store);
  expect(connected.label).toBe("corrected");
  expect(f.values.get(connected.tokenRef)).toBe("private-device-token");
  expect(f.factory.enrollments).toHaveLength(1);
  expect(f.vaults).toEqual([connected]);
  await supervisor.stop();
  expect(f.backend.pulseCalls).toEqual([]);
});

it.each(["name", "folder alias"])("reserves the %s before redeem and does not replace the first result", async conflict => {
  const f = fixture();
  await fsp.symlink(root, path.join(root, "alias"));
  const held = deferred();
  const entered = deferred();
  const redeem = f.factory.enroll;
  f.factory.enroll = async (...args) => { entered.resolve(); await held.promise; return redeem(...args); };
  const supervisor = new SyncSupervisor();
  const first = supervisor.enroll(f.factory, f.input, f.store);
  try {
    await entered.promise;
    const second = { ...f.input, setupCode: "second", label: conflict === "name" ? "PERSONAL" : "other",
      localPath: conflict === "name" ? path.join(root, "other") : path.join(root, "alias", "personal") };
    await expect(supervisor.enroll(f.factory, second, f.store)).rejects.toThrow(/already connected|being connected/);
    expect(() => supervisor.connect({ vault: { label: f.input.label, path: path.join(root, "third"), vaultId: "new" }, backend: new FakeBackend() })).toThrow(/being connected/);
    held.resolve();
    expect(await first).toMatchObject({ label: "personal", vaultId: "vault_1" });
    expect(f.factory.enrollments).toHaveLength(1);
    expect(f.vaults).toHaveLength(1);
  } finally {
    held.resolve();
    await first;
    await supervisor.stop();
  }
});

it("refuses an owned folder before redeem and releases a rejected enrollment reservation", async () => {
  const f = fixture();
  await fsp.mkdir(f.input.localPath);
  await fsp.writeFile(path.join(f.input.localPath, "user.txt"), "preserve");
  const supervisor = new SyncSupervisor();
  await expect(supervisor.enroll(f.factory, f.input, f.store)).rejects.toThrow(/already has files/);
  expect(f.factory.enrollments).toEqual([]);
  await fsp.rm(path.join(f.input.localPath, "user.txt"));
  await expect(supervisor.enroll(f.factory, { ...f.input, setupCode: "invalid" }, f.store)).rejects.toThrow(/not accepted/);
  expect(readClaim(f.input.localPath)).toBeNull();
  expect(supervisor.hasPendingEnrollments).toBe(false);
  await supervisor.enroll(f.factory, f.input, f.store);
  expect(f.vaults).toHaveLength(1);
  await supervisor.stop();
});

it("gives a corrected retry its own credential reference before the original name is reused", async () => {
  const f = fixture();
  const save = f.store.save;
  f.store.save = async () => { throw new Error("config unavailable"); };
  const supervisor = new SyncSupervisor();
  await expect(supervisor.enroll(f.factory, f.input, f.store)).rejects.toMatchObject({ phase: "config", tokenStored: true });
  f.store.save = save;
  const corrected = await supervisor.enroll(f.factory, { ...f.input, label: "corrected", localPath: path.join(root, "corrected") }, f.store);
  const replacement = await supervisor.enroll(f.factory, { ...f.input, setupCode: "second" }, f.store);
  expect(corrected.tokenRef).not.toBe(replacement.tokenRef);
  expect(await f.secrets.get(corrected.tokenRef)).toBe("private-device-token");
  expect(await f.secrets.get(replacement.tokenRef)).toBe("second-device-token");
  await f.secrets.delete(replacement.tokenRef);
  expect(await f.secrets.get(corrected.tokenRef)).toBe("private-device-token");
  await supervisor.stop();
});

it("retains separate credentials when the original name is reused before a corrected retry finishes", async () => {
  const f = fixture();
  const supervisor = new SyncSupervisor();
  const save = f.store.save;
  f.store.save = async () => { throw new Error("config unavailable"); };
  const failure = await supervisor.enroll(f.factory, f.input, f.store).catch(error => error);
  expect(failure).toMatchObject({ tokenStored: true });
  const entered = deferred();
  const held = deferred();
  f.store.save = async vault => {
    if (vault.label === "corrected") { entered.resolve(); await held.promise; }
    await save(vault);
  };
  const corrected = { ...f.input, label: "corrected", localPath: path.join(root, "corrected") };
  const retry = supervisor.enroll(f.factory, corrected, f.store);
  try {
    await entered.promise;
    const replacement = await supervisor.enroll(f.factory, { ...f.input, setupCode: "second" }, f.store);
    held.resolve();
    const connected = await retry;
    expect(connected.tokenRef).toBe(failure.tokenRef);
    expect(connected.tokenRef).not.toBe(replacement.tokenRef);
    expect(await f.secrets.get(connected.tokenRef)).toBe("private-device-token");
    expect(await f.secrets.get(replacement.tokenRef)).toBe("second-device-token");
  } finally {
    held.resolve();
    await retry;
    await supervisor.stop();
  }
});


it("does not let a persistence retry enter an already captured shutdown drain", async () => {
  const f = fixture();
  const supervisor = new SyncSupervisor();
  const saveToken = f.secrets.set;
  f.secrets.set = async () => { throw new Error("storage unavailable"); };
  await expect(supervisor.enroll(f.factory, f.input, f.store)).rejects.toThrow(/incomplete/);
  const entered = deferred();
  const held = deferred();
  const other = new FakeBackend();
  const pulse = other.pulse.bind(other);
  other.pulse = async (input, options) => { entered.resolve(); await held.promise; return pulse(input, options); };
  supervisor.add({ vault: { label: "old", path: path.join(root, "old"), vaultId: "old" }, backend: other });
  const cycle = supervisor.syncNow("old");
  await entered.promise;
  const stopping = supervisor.stop().catch(error => error);
  f.secrets.set = saveToken;
  await expect(supervisor.enroll(f.factory, f.input, f.store)).rejects.toThrow(/stopping/);
  held.resolve();
  expect(await stopping).toMatchObject({ message: expect.stringContaining("incomplete enrollment") });
  await cycle;
  await supervisor.enroll(f.factory, f.input, f.store);
  await supervisor.stop();
  expect(f.factory.enrollments).toHaveLength(1);
});


it.each(["child", "parent", "alias", "foreign"])("rejects %s placement before redeem or runtime folder creation", async placement => {
  const f = fixture();
  const existing = path.join(root, "existing");
  claimLocalVault(placement === "parent" ? path.join(existing, "child") : existing, {
    vaultId: "old", installId: placement === "foreign" ? "other-install" : testClient.id, clientKind: "cli",
  });
  await fsp.symlink(existing, path.join(root, "alias"));
  const folder = placement === "parent" ? existing : path.join(placement === "alias" ? path.join(root, "alias") : existing, "new");
  const supervisor = new SyncSupervisor();
  await expect(supervisor.enroll(f.factory, { ...f.input, localPath: folder }, f.store)).rejects.toThrow(/inside|files|nested/);
  expect(f.factory.enrollments).toHaveLength(0);
  expect(f.values.size).toBe(0);
  if (placement !== "parent") await expect(fsp.stat(folder)).rejects.toMatchObject({ code: "ENOENT" });
});
