import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeBackend, LocalVaultClaimError, claimLocalVault, createFakeBackendFactory } from "@moat8/client-core";
import type { CoreEvent, SecretStore } from "@moat8/client-core";
import { VaultService } from "../src/main/vault-service.js";

/**
 * The desktop's own logic, with Electron left out of it.
 *
 * `VaultService` is everything the app *does*; the Electron main process only wires it to
 * windows, a tray and the keychain. These tests exercise the same sync engine as the CLI.
 */

/**
 * Setup codes in the shape the dashboard hands out — `M8-XXXX-XXXX-XXXX`, the display form of the
 * twelve canonical characters. The service passes whatever it is given straight through to the
 * server, so these are opaque to it; they are spelled realistically anyway, because a fixture is
 * also where the next reader learns what a Setup code looks like.
 */
const SETUP_CODE = "M8-4F2K-9QX7-K4TP";
const SETUP_CODE_TWO = "M8-7RQ2-VWXN-3HDB";

let home: string;
let backend: FakeBackend;
let backend2: FakeBackend;
/** Every server the service built a backend factory for, newest last. */
let factoryBaseUrls: string[];

beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-desktop-test-"));
  backend = new FakeBackend({ "a.md": "alpha", "notes/b.md": "beta" });
  backend2 = new FakeBackend({ "c.md": "gamma" });
  factoryBaseUrls = [];
});

afterEach(async () => {
  await fsp.rm(home, { recursive: true, force: true });
});

function memorySecrets(): SecretStore & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    async get(ref) {
      return entries.get(ref) ?? null;
    },
    async set(ref, secret) {
      entries.set(ref, secret);
    },
    async delete(ref) {
      entries.delete(ref);
    },
  };
}

async function makeService(
  secrets = memorySecrets(),
  onEvent?: (label: string, event: CoreEvent) => void,
  options: { defaultBaseUrl?: string; onChanged?: () => void } = {},
): Promise<VaultService> {
  return VaultService.create({
    configFile: path.join(home, "config.json"),
    secrets,
    appVersion: "0.0.0-test",
    vaultRoot: path.join(home, "Moat8Vault"),
    ...(onEvent ? { onEvent } : {}),
    ...(options.onChanged ? { onChanged: options.onChanged } : {}),
    ...(options.defaultBaseUrl ? { defaultBaseUrl: options.defaultBaseUrl } : {}),
    createFactory: (baseUrl) => {
      factoryBaseUrls.push(baseUrl);
      return createFakeBackendFactory({
        backends: { vault_1: backend, vault_2: backend2 },
        setupCodes: {
          [SETUP_CODE]: { vaultId: "vault_1", deviceToken: "moat8_device_secret" },
          [SETUP_CODE_TWO]: { vaultId: "vault_2", deviceToken: "moat8_device_secret_two" },
        },
      });
    },
  });
}

/** Write a config as if an earlier run had pointed the app at a dev server. */
async function writeStoredConfig(baseUrl: string): Promise<void> {
  await fsp.writeFile(
    path.join(home, "config.json"),
    JSON.stringify({ installId: "install_test", clientName: "test · Desktop", baseUrl, vaults: [] }),
  );
}

async function storedBaseUrl(): Promise<string> {
  const raw: unknown = JSON.parse(await fsp.readFile(path.join(home, "config.json"), "utf8"));
  return (raw as { baseUrl: string }).baseUrl;
}

describe("VaultService", () => {
  it("signals automatic completion through onChanged after files and freshness are saved", async () => {
    const completed = Promise.withResolvers<void>();
    let syncFinished = false;
    const service = await makeService(memorySecrets(), (_, event) => {
      if (event.type === "sync:done") syncFinished = true;
    }, { onChanged: () => { if (syncFinished) completed.resolve(); } });
    await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
    await service.start();
    try {
      await completed.promise;
      expect((await service.status())[0]).toMatchObject({ trackedFiles: 2, lastSyncAt: expect.any(String) });
    } finally {
      await service.stop();
    }
  });

  it("connects a Vault and syncs it into the chosen folder", async () => {
    const service = await makeService();
    const folder = path.join(home, "Vault");

    const label = await service.enroll({ setupCode: SETUP_CODE, folder, name: "personal" });
    // The first sync is background work now, so drive it explicitly to assert the files landed.
    await service.syncNow(label);

    expect(label).toBe("personal");
    expect(await fsp.readFile(path.join(folder, "a.md"), "utf8")).toBe("alpha");
    expect(await fsp.readFile(path.join(folder, "notes", "b.md"), "utf8")).toBe("beta");
  });

  it("without a folder, lands the Vault at <vaultRoot>/<name>", async () => {
    const service = await makeService();

    await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
    await service.syncNow("personal");

    const expected = path.join(home, "Moat8Vault", "personal");
    expect((await service.status())[0]?.localPath).toBe(expected);
    expect(await fsp.readFile(path.join(expected, "a.md"), "utf8")).toBe("alpha");
  });

  it("without a name, generates a playful adjective-noun name and folder for the Vault", async () => {
    const service = await makeService();

    const label = await service.enroll({ setupCode: SETUP_CODE });

    expect(label).toMatch(/^[a-z]+-[a-z]+$/);
    expect((await service.status())[0]?.localPath).toBe(path.join(home, "Moat8Vault", label));
  });

  it("with a folder, syncs straight into it — no subfolder", async () => {
    const service = await makeService();
    const folder = path.join(home, "Custom");

    await service.enroll({ setupCode: SETUP_CODE, folder });
    await service.syncNow();

    // The files land directly in the chosen folder, not under <folder>/<name>.
    expect(await fsp.readFile(path.join(folder, "a.md"), "utf8")).toBe("alpha");
    expect((await service.status())[0]?.localPath).toBe(folder);
  });

  it("keeps the Device token in the injected secret store, never in the config", async () => {
    const secrets = memorySecrets();
    const service = await makeService(secrets);

    await service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });

    expect([...secrets.entries.values()]).toEqual(["moat8_device_secret"]);
    expect(await fsp.readFile(path.join(home, "config.json"), "utf8")).not.toContain("moat8_device_secret");
  });

  it("survives a restart: the connected Vault comes back and syncs again", async () => {
    const secrets = memorySecrets();
    const first = await makeService(secrets);
    await first.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });

    // A second service over the same config and secrets is what a relaunch looks like.
    const restarted = await makeService(secrets);
    backend.putFile("a.md", { content: "alpha, revised" });
    await restarted.syncNow();

    expect(await fsp.readFile(path.join(home, "Vault", "a.md"), "utf8")).toBe("alpha, revised");
  });

  it("reports per-Vault status for the window and the tray", async () => {
    const service = await makeService();
    await service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });
    await service.syncNow("personal");

    const [status] = await service.status();

    expect(status).toMatchObject({ label: "personal", trackedFiles: 2, missingFiles: 0 });
    expect(status?.lastSyncAt).not.toBeNull();
    expect(status?.localPath).toBe(path.join(home, "Vault"));
  });

  it("refuses a folder another install already owns", async () => {
    const folder = path.join(home, "Vault");
    claimLocalVault(folder, { vaultId: "vault_9", installId: "someone-else", clientKind: "cli" });
    const service = await makeService();

    await expect(
      service.enroll({ setupCode: SETUP_CODE, folder, name: "personal" }),
    ).rejects.toBeInstanceOf(LocalVaultClaimError);
  });

  it("checkFolder accepts an empty (or not-yet-existing) folder", async () => {
    const service = await makeService();
    expect(service.checkFolder(path.join(home, "fresh"))).toBeNull();
    // Whitespace / nothing picked yet is not an error — the button stays disabled on its own.
    expect(service.checkFolder("   ")).toBeNull();
  });

  it("checkFolder rejects a folder that already has unrelated files", async () => {
    const folder = path.join(home, "busy");
    await fsp.mkdir(folder, { recursive: true });
    await fsp.writeFile(path.join(folder, "keep.txt"), "mine");
    const service = await makeService();

    expect(service.checkFolder(folder)).toMatch(/already has files/);
  });

  it("checkFolder rejects a folder another install already owns", async () => {
    const folder = path.join(home, "theirs");
    claimLocalVault(folder, { vaultId: "vault_9", installId: "someone-else", clientKind: "cli" });
    const service = await makeService();

    expect(service.checkFolder(folder)).toMatch(/another cli install/);
  });

  it("checkFolder rejects a folder already connected as another Vault of this install", async () => {
    const service = await makeService();
    const folder = path.join(home, "Vault");
    await service.enroll({ setupCode: SETUP_CODE, folder, name: "personal" });

    expect(service.checkFolder(folder)).toMatch(/already the Local Vault for "personal"/);
  });

  it("refuses a second Vault under the same name", async () => {
    const service = await makeService();
    await service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "one"), name: "personal" });

    await expect(
      service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "two"), name: "personal" }),
    ).rejects.toThrow(/already connected/);
  });

  it("disconnects a Vault and preserves its folder", async () => {
    const service = await makeService();
    const folder = path.join(home, "Vault");
    await service.enroll({ setupCode: SETUP_CODE, folder, name: "personal" });
    await service.syncNow("personal"); // put a file in the folder so we can prove it survives

    await service.remove("personal");

    expect(await service.status()).toEqual([]);
    expect(await exists(path.join(folder, "a.md"))).toBe(true);
  });

  it("explicitly refuses a stale purge request and preserves membership and files", async () => {
    const service = await makeService();
    const folder = path.join(home, "Vault");
    await service.enroll({ setupCode: SETUP_CODE, folder, name: "personal" });

    await expect(Reflect.apply(service.remove, service, ["personal", { purge: true }])).rejects.toThrow(/purge.*no longer|no longer.*purge/i);
    expect(await exists(folder)).toBe(true);
    expect((await service.status()).map(v => v.label)).toEqual(["personal"]);
  });

  it("will not point at another server while Vaults are connected to this one", async () => {
    const service = await makeService();
    await service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });

    await expect(service.setBaseUrl("https://elsewhere.example")).rejects.toThrow(/Remove the connected Vaults/);
  });

  it("the config's stored baseUrl is the one used", async () => {
    await writeStoredConfig("http://localhost:8787");

    const service = await makeService();

    expect(service.baseUrl).toBe("http://localhost:8787");
    expect(factoryBaseUrls).toEqual(["http://localhost:8787"]);
  });

  it.each(["https://vault.example.test", "https://dev.vault.example.test"])("keeps a chosen server across restarts (Flavor default: %s)", async defaultBaseUrl => {
    await writeStoredConfig("http://localhost:8787");

    const service = await makeService(memorySecrets(), undefined, { defaultBaseUrl });

    expect(service.baseUrl).toBe("http://localhost:8787");
    expect(factoryBaseUrls).toEqual(["http://localhost:8787"]);
    expect(await storedBaseUrl()).toBe("http://localhost:8787");
  });

  it.each(["https://vault.example.test", "https://dev.vault.example.test"])("starts from %s and saves the onboarding server for enrollment and restart", async defaultBaseUrl => {
    const secrets = memorySecrets();
    const service = await makeService(secrets, undefined, { defaultBaseUrl });
    expect(service.baseUrl).toBe(defaultBaseUrl);
    expect(await storedBaseUrl()).toBe(defaultBaseUrl);

    await service.setBaseUrl(" http://localhost:8787/ ");
    await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
    expect(factoryBaseUrls).toEqual([defaultBaseUrl, "http://localhost:8787"]);
    const restarted = await makeService(secrets, undefined, { defaultBaseUrl });
    expect(restarted.baseUrl).toBe("http://localhost:8787");
    expect((await restarted.status()).map(vault => vault.label)).toEqual(["personal"]);
  });

  it.each(["", "not a URL", "file:///tmp/server", "javascript:alert(1)", "ftp://example.test", "https://user:password@example.test", "https://example.test?token=x", "https://example.test#fragment"])("rejects an unusable server URL: %s", async value => {
    const service = await makeService();
    const before = service.baseUrl;
    await expect(service.setBaseUrl(value)).rejects.toThrow();
    expect(service.baseUrl).toBe(before);
    expect(await storedBaseUrl()).toBe(before);
  });

  it("enrolling a second Vault does not interrupt the first's running loop", async () => {
    // A running loop only emits `pulse:stopped` when it is actually torn down. The old
    // stop-the-world aborted every loop on each config write; the targeted path must not.
    const events: string[] = [];
    const service = await makeService(memorySecrets(), (label, event) => events.push(`${label}:${event.type}`));
    await service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "one"), name: "personal" });

    await service.start();
    await waitFor(() => backend.pulseCalls.length > 0); // the first is warm
    events.length = 0;

    // Connect a second Vault while the first is warm.
    await service.enroll({ setupCode: SETUP_CODE_TWO, folder: path.join(home, "two"), name: "work" });

    // The first's loop was never aborted, so it never announced a stop…
    expect(events).not.toContain("personal:pulse:stopped");
    // …and both Vaults are running side by side.
    await waitFor(() => backend2.pulseCalls.length > 0); // the new one pulses too
    const status = await service.status();
    expect(status.find((s) => s.label === "personal")?.running).toBe(true);
    expect(status.find((s) => s.label === "work")?.running).toBe(true);

    await service.stop();
  });

  it("removing one Vault leaves the other pulsing", async () => {
    const events: string[] = [];
    const service = await makeService(memorySecrets(), (label, event) => events.push(`${label}:${event.type}`));
    await service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "one"), name: "personal" });
    await service.enroll({ setupCode: SETUP_CODE_TWO, folder: path.join(home, "two"), name: "work" });

    await service.start();
    await waitFor(() => backend.pulseCalls.length > 0 && backend2.pulseCalls.length > 0);
    events.length = 0;

    await service.remove("personal");

    // Removing "personal" tears down only its loop — "work" is never aborted.
    expect(events).toContain("personal:pulse:stopped");
    expect(events).not.toContain("work:pulse:stopped");
    const status = await service.status();
    expect(status.map((s) => s.label)).toEqual(["work"]);
    expect(status.find((s) => s.label === "work")?.running).toBe(true);

    await service.stop();
  });

  it("runs pulse loops while it is started, and stops them on quit", async () => {
    const service = await makeService();
    await service.enroll({ setupCode: SETUP_CODE, folder: path.join(home, "Vault"), name: "personal" });

    await service.start();
    expect(service.isRunning).toBe(true);
    await waitFor(() => backend.pulseCalls.length > 0);
    await service.stop();

    expect(service.isRunning).toBe(false);
    expect((await service.status()).every((status) => !status.running)).toBe(true);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for the pulse loop");
}

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.stat(target);
    return true;
  } catch {
    return false;
  }
}


it("reports a busy ordinary cycle instead of claiming a manual Sync completed", async () => {
  const service = await makeService();
  const label = await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const pulse = backend.pulse.bind(backend);
  backend.pulse = async (input, options) => { entered.resolve(); await held.promise; return pulse(input, options); };
  const first = service.syncNow(label);
  try {
    await entered.promise;
    expect(await service.syncNow(label)).toMatchObject([{ skipped: true, skipReason: "busy", result: null }]);
  } finally {
    held.resolve();
    await first;
    await service.stop();
  }
});


it("drains accepted token persistence, closes admission and never starts the late Vault", async () => {
  const secrets = memorySecrets();
  const save = secrets.set;
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  secrets.set = async (ref, token) => { entered.resolve(); await held.promise; await save(ref, token); };
  const service = await makeService(secrets);
  await service.start();
  const enrollment = service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  try {
    await entered.promise;
    await expect(service.setBaseUrl("https://other.test")).rejects.toThrow(/Remove the connected Vaults/);
    let stopped = false;
    const stopping = service.stop().then(() => { stopped = true; });
    const repeated = service.stop();
    await Promise.resolve();
    expect(stopped).toBe(false);
    await expect(service.enroll({ setupCode: SETUP_CODE_TWO, name: "other" })).rejects.toThrow(/closed/);
    held.resolve();
    expect(await enrollment).toBe("personal");
    await Promise.all([stopping, repeated]);
    expect(service.isRunning).toBe(false);
    expect(backend.pulseCalls).toEqual([]);
    expect([...secrets.entries.values()]).toEqual(["moat8_device_secret"]);
    const config = JSON.parse(await fsp.readFile(path.join(home, "config.json"), "utf8"));
    expect(config.vaults).toMatchObject([{ label: "personal", vaultId: "vault_1" }]);
  } finally {
    held.resolve();
    await enrollment;
    await service.stop();
  }
});

it("persists concurrent independent connections without replacing either config entry", async () => {
  const service = await makeService();
  await Promise.all([
    service.enroll({ setupCode: SETUP_CODE, name: "personal" }),
    service.enroll({ setupCode: SETUP_CODE_TWO, name: "work" }),
  ]);
  expect((await service.status()).map(vault => vault.label).sort()).toEqual(["personal", "work"]);
  const config = JSON.parse(await fsp.readFile(path.join(home, "config.json"), "utf8"));
  expect(config.vaults.map((vault: { label: string }) => vault.label).sort()).toEqual(["personal", "work"]);
  await service.stop();
});


it.each([false, true])("keeps server transition and enrollment admission coherent (another queued change: %s)", async queued => {
  const redeemedOn: string[] = [];
  const configFile = path.join(home, "config.json");
  const service = await VaultService.create({
    configFile, appVersion: "1", vaultRoot: path.join(home, "vaults"), secrets: memorySecrets(),
    createFactory: baseUrl => {
      const factory = createFakeBackendFactory({ backends: { vault_1: backend }, setupCodes: {
        [SETUP_CODE]: { vaultId: "vault_1", deviceToken: "secret" },
      } });
      const enroll = factory.enroll;
      factory.enroll = (...args) => { redeemedOn.push(baseUrl); return enroll(...args); };
      return factory;
    },
  });
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const rename = fsp.rename.bind(fsp);
  let first = true;
  vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
    if (first && String(to) === configFile) { first = false; entered.resolve(); await held.promise; }
    return rename(from, to);
  });
  try {
    const changing = service.setBaseUrl("https://changed.test");
    await entered.promise;
    const enrolling = service.enroll({ setupCode: SETUP_CODE, name: "personal" });
    const another = queued ? service.setBaseUrl("https://another.test").catch(error => error) : Promise.resolve(null);
    held.resolve();
    await Promise.all([changing, enrolling]);
    if (queued) expect(await another).toBeInstanceOf(Error);
    expect(redeemedOn).toEqual(["https://changed.test"]);
    expect(JSON.parse(await fsp.readFile(configFile, "utf8"))).toMatchObject({ baseUrl: "https://changed.test", vaults: [{ label: "personal" }] });
  } finally {
    held.resolve();
    vi.restoreAllMocks();
    await service.stop();
  }
});


it.each([["personal", "personal"], [" PERSONAL ", "personal"], ["personal", " PERSONAL "]])("joins %s then %s removal cleanup without a stale replacement", async (selector, repeatedSelector) => {
  const service = await makeService();
  await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const revoke = vi.spyOn(backend, "revokeSelf").mockImplementation(async () => { entered.resolve(); await release.promise; });
  const first = service.remove(selector);
  await Promise.race([entered.promise, first]);
  const repeated = service.remove(repeatedSelector).catch(error => error);
  let stopped = false;
  const stop = service.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(stopped).toBe(false);
  await expect(service.enroll({ setupCode: SETUP_CODE_TWO, name: "personal" })).rejects.toThrow();
  release.resolve();
  await Promise.all([first, stop]);
  expect(await repeated).toBeUndefined();
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(await service.status()).toEqual([]);
  await service.start();
  await service.enroll({ setupCode: SETUP_CODE_TWO, name: "personal", folder: path.join(home, "replacement") });
  await service.stop();
  expect((await service.status()).map(v => v.vaultId)).toEqual(["vault_2"]);
});


it("removes persisted membership after a missing credential skipped its startup loop", async () => {
  const secrets = memorySecrets();
  const original = await makeService(secrets);
  await original.enroll({ setupCode: SETUP_CODE, name: "personal" });
  secrets.entries.clear();
  const restarted = await makeService(secrets);
  expect(await restarted.status()).toEqual([]);
  await restarted.remove("personal");
  expect(JSON.parse(await fsp.readFile(path.join(home, "config.json"), "utf8")).vaults).toEqual([]);
});


it("joins an alternate-case remove after config cleanup while the core reservation is still retained", async () => {
  let repeat = false;
  let repeated: Promise<unknown> | undefined;
  const service = await makeService(memorySecrets(), undefined, { onChanged: () => {
    if (!repeat) return;
    repeat = false;
    repeated = service.remove(" PERSONAL ").catch(error => error);
  } });
  await service.enroll({ setupCode: SETUP_CODE, name: "personal" });
  const revoke = vi.spyOn(backend, "revokeSelf");
  repeat = true;
  await service.remove("personal");
  expect(repeated).toBeDefined();
  expect(await repeated).toBeUndefined();
  expect(revoke).toHaveBeenCalledTimes(1);
});

it.each(["parent", "child"])("resumes historical own nesting and disconnects %s without changing any Vault files", async removed => {
  const secrets = memorySecrets();
  const initial = await makeService(secrets);
  const parent = path.join(home, "parent");
  const oldChild = path.join(home, "child");
  const child = path.join(parent, "child");
  await initial.enroll({ setupCode: SETUP_CODE, name: "parent", folder: parent });
  await initial.enroll({ setupCode: SETUP_CODE_TWO, name: "child", folder: oldChild });
  await initial.syncNow();
  await initial.stop();
  await fsp.rename(oldChild, child);
  const configFile = path.join(home, "config.json");
  const config = JSON.parse(await fsp.readFile(configFile, "utf8"));
  config.vaults.find((v: { label: string }) => v.label === "child").localPath = child;
  await fsp.writeFile(configFile, JSON.stringify(config));
  await fsp.writeFile(path.join(parent, "a.md"), "user edit");
  await fsp.writeFile(path.join(child, "private.txt"), "user file");
  const snapshot = async () => Object.fromEntries(await Promise.all((await fsp.readdir(parent, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(async entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(parent, file), (await fsp.readFile(file)).toString("hex")];
    })));
  const before = await snapshot();
  const restarted = await makeService(secrets);
  expect((await restarted.status()).map(v => v.label)).toEqual(["parent", "child"]);
  await expect(Reflect.apply(restarted.remove, restarted, [removed, { purge: true }])).rejects.toThrow(/purge is no longer supported/);
  expect(await snapshot()).toEqual(before);
  await restarted.remove(removed);
  expect(await snapshot()).toEqual(before);
  expect((await restarted.status()).map(v => v.label)).toEqual([removed === "parent" ? "child" : "parent"]);
  expect(secrets.entries.size).toBe(1);
  await restarted.stop();
});
