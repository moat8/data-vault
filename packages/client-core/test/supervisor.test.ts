import fsp from "node:fs/promises";
import * as clientCore from "@moat8/client-core";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountAccessSuspendedError, FakeBackend, FatalBackendError, SyncSupervisor, createMoat8V1Backend, loadState, systemClock, withVaultLock } from "@moat8/client-core";
import type { CoreEvent, LocalVault } from "@moat8/client-core";
import { FakeClock, readVaultFile, restartingServer, testClient, until, within } from "./support/harness.js";

/**
 * Several Vaults under one install, each in its own folder with its own claim, lock and
 * pulse loop (§8). The supervisor is the object both frontends drive, so what it exposes
 * is what a user ends up seeing.
 */

let root: string;
let clock: FakeClock;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-supervisor-test-"));
  clock = new FakeClock();
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

function vaultAt(label: string, vaultId: string): LocalVault {
  return { label, vaultId, path: path.join(root, label) };
}

/**
 * Waits until `backend` has pulsed **past** `count`, rather than sleeping a fixed span and hoping.
 *
 * The pulse interval itself is injected — `FakeClock.sleep` resolves without elapsing real time —
 * but a pulse still does real filesystem work on a real event loop, so "20 ms is surely enough for
 * a round" was a claim about how busy the machine is rather than about the supervisor. It is the
 * claim that fails first when a whole `pnpm vitest run` has a worker per core on the CPU: this
 * file's `others keep pulsing` assertion was caught red exactly once that way, under a concurrent
 * full run, with `expected 1 to be greater than 1`.
 *
 * Bounded by vitest's own `testTimeout` and nothing else, deliberately — a loop that genuinely
 * stops advancing is a hang, and `vitest.config.ts` says so in as many words.
 *
 * **The count rises when a pulse *starts*** (`FakeBackend.pulse` pushes on entry), and the sync
 * that writes files runs after the pulse returns [`src/pulse/loop.ts`]. So `pulsedPast(b, 0)` means
 * "a round has begun" and `pulsedPast(b, 1)` means "a round has finished" — the second is what a
 * test asserting on bytes on disk has to wait for.
 */
async function pulsedPast(backend: FakeBackend, count: number): Promise<void> {
  while (backend.pulseCalls.length <= count) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * A deliberate quiet window. The two assertions below that an *absence* of pulses is real cannot
 * wait for a condition — there is none to wait for — so they give the loop room to pulse and check
 * that it did not. Unlike {@link pulsedPast}, a loaded machine only makes this stricter test pass
 * more easily, never less, which is why a fixed span is honest here and was not above.
 */
function quietWindow(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

describe("SyncSupervisor", () => {
  it("forwards automatic completion after Sync has written its counts and freshness", async () => {
    let notify!: () => void;
    const notified = new Promise<void>((resolve) => { notify = resolve; });
    const supervisor = new SyncSupervisor({
      clock,
      onChanged: () => notify(),
    });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: new FakeBackend({ "a.md": "alpha" }) });
    supervisor.start();
    try {
      await notified;
      const statuses = await supervisor.status();
      expect(statuses[0]).toMatchObject({ trackedFiles: 1, missingFiles: 0, lastSyncAt: expect.any(String) });
    } finally {
      await supervisor.stop();
    }
  });

  it("syncs several Vaults side by side, each into its own folder", async () => {
    const personal = new FakeBackend({ "inbox.md": "personal mail" });
    const work = new FakeBackend({ "inbox.md": "work mail" });
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: personal });
    supervisor.add({ vault: vaultAt("work", "vault_2"), backend: work });

    const outcomes = await supervisor.syncNow();

    expect(outcomes.map((outcome) => outcome.label)).toEqual(["personal", "work"]);
    expect(await readVaultFile(vaultAt("personal", "vault_1"), "inbox.md")).toBe("personal mail");
    expect(await readVaultFile(vaultAt("work", "vault_2"), "inbox.md")).toBe("work mail");
  });

  it("syncs just the Vault it was asked for", async () => {
    const personal = new FakeBackend({ "inbox.md": "personal mail" });
    const work = new FakeBackend({ "inbox.md": "work mail" });
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: personal });
    supervisor.add({ vault: vaultAt("work", "vault_2"), backend: work });

    await supervisor.syncNow("personal");

    expect(personal.downloadedPaths).toEqual(["inbox.md"]);
    expect(work.downloadedPaths).toEqual([]);
  });

  it("names the Vaults it knows when asked for one it does not", async () => {
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: new FakeBackend() });

    await expect(supervisor.syncNow("nonexistent")).rejects.toThrow(/no connected Vault/);
  });

  it("reports per-Vault status from what is actually on disk", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta" }).purge("b.md");
    backend.restoreOnPrepare = false;
    const supervisor = new SyncSupervisor({ clock, sync: { attempts: 1 } });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend });

    await supervisor.syncNow();
    const [status] = await supervisor.status();

    expect(status?.label).toBe("personal");
    expect(status?.trackedFiles).toBe(1);
    expect(status?.missingFiles).toBe(1);
    expect(status?.manifestVersion).toBe(backend.manifestVersion);
    expect(status?.lastSyncAt).not.toBeNull();
    expect(status?.running).toBe(false);
  });

  it("skips a Vault another process is already syncing rather than piling on", async () => {
    const vault = vaultAt("personal", "vault_1");
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault, backend: new FakeBackend({ "a.md": "alpha" }) });

    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired: () => void = () => {};
    const lockHeld = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const holder = withVaultLock(vault.path, async () => {
      acquired();
      await held;
    });
    await lockHeld;

    const outcomes = await supervisor.syncNow();

    expect(outcomes[0]?.skipped).toBe(true);
    release();
    await holder;
  });

  it("records a Vault's failure without taking the others down", async () => {
    const healthy = new FakeBackend({ "a.md": "alpha" });
    const broken = new FakeBackend();
    broken.fetchManifest = async () => {
      throw new Error("vault is on fire");
    };
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("broken", "vault_2"), backend: broken });
    supervisor.add({ vault: vaultAt("healthy", "vault_1"), backend: healthy });

    const outcomes = await supervisor.syncNow();

    expect(outcomes.find((o) => o.label === "broken")?.error).toContain("vault is on fire");
    expect(outcomes.find((o) => o.label === "healthy")?.result?.downloaded).toBe(1);
  });

  it("says which refusal ended a Vault's pass, so a frontend can say what to do about it", async () => {
    const refused = new FakeBackend();
    refused.fetchManifest = async () => {
      throw new FatalBackendError("this version is too old", { reason: "client-too-old", minimumVersion: "9.0.0" });
    };
    const broken = new FakeBackend();
    broken.fetchManifest = async () => {
      throw new Error("vault is on fire");
    };
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("refused", "vault_1"), backend: refused });
    supervisor.add({ vault: vaultAt("broken", "vault_2"), backend: broken });

    const outcomes = await supervisor.syncNow();

    expect(outcomes.find((o) => o.label === "refused")).toMatchObject({
      error: "this version is too old",
      refusal: "client-too-old",
    });
    expect(outcomes.find((o) => o.label === "broken")).toMatchObject({ refusal: null });
  });

  it("runs a pulse loop per Vault and stops them all together", async () => {
    const personal = new FakeBackend({ "a.md": "alpha" });
    const work = new FakeBackend({ "b.md": "beta" });
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: personal });
    supervisor.add({ vault: vaultAt("work", "vault_2"), backend: work });

    supervisor.start();
    // Let the loops get *through* their first round — the files below are written by the sync that
    // follows the pulse, so a second pulse starting is the proof the first round completed.
    await pulsedPast(personal, 1);
    await pulsedPast(work, 1);
    await supervisor.stop();

    expect(personal.pulseCalls.length).toBeGreaterThan(0);
    expect(work.pulseCalls.length).toBeGreaterThan(0);
    expect(await readVaultFile(vaultAt("personal", "vault_1"), "a.md")).toBe("alpha");
    expect(await readVaultFile(vaultAt("work", "vault_2"), "b.md")).toBe("beta");
    expect((await supervisor.status()).every((status) => !status.running)).toBe(true);
  });

  it("connect() while running brings the new Vault up without disturbing the others", async () => {
    const personal = new FakeBackend({ "a.md": "alpha" });
    const work = new FakeBackend({ "b.md": "beta" });
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: personal });

    supervisor.start();
    await pulsedPast(personal, 0);
    const personalBefore = personal.pulseCalls.length;
    expect(personalBefore).toBeGreaterThan(0);

    // Connecting a second Vault mid-flight must not touch the first's loop.
    supervisor.connect({ vault: vaultAt("work", "vault_2"), backend: work });
    await pulsedPast(work, 0);
    await pulsedPast(personal, personalBefore);

    expect(work.pulseCalls.length).toBeGreaterThan(0); // the new one is pulsing
    expect(personal.pulseCalls.length).toBeGreaterThan(personalBefore); // the old one never stopped
    expect(supervisor.labels).toEqual(["personal", "work"]);

    await supervisor.stop();
  });

  it("disconnect() stops just that Vault's loop and forgets it, others keep pulsing", async () => {
    const personal = new FakeBackend({ "a.md": "alpha" });
    const work = new FakeBackend({ "b.md": "beta" });
    const supervisor = new SyncSupervisor({ clock });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: personal });
    supervisor.add({ vault: vaultAt("work", "vault_2"), backend: work });

    supervisor.start();
    await pulsedPast(personal, 0);
    await pulsedPast(work, 0);
    expect(personal.pulseCalls.length).toBeGreaterThan(0);
    expect(work.pulseCalls.length).toBeGreaterThan(0);

    await supervisor.disconnect("personal");
    const personalAfter = personal.pulseCalls.length; // frozen: its loop is aborted + awaited
    const workBefore = work.pulseCalls.length;
    expect(supervisor.labels).toEqual(["work"]);

    await quietWindow();
    await pulsedPast(work, workBefore);
    expect(personal.pulseCalls.length).toBe(personalAfter); // no more pulses after disconnect
    expect(work.pulseCalls.length).toBeGreaterThan(workBefore); // the survivor keeps pulsing

    await supervisor.stop();
  });

  it("connect() before start() defers the loop until start()", async () => {
    const work = new FakeBackend({ "b.md": "beta" });
    const supervisor = new SyncSupervisor({ clock });

    supervisor.connect({ vault: vaultAt("work", "vault_2"), backend: work });
    await quietWindow();
    expect(work.pulseCalls.length).toBe(0); // running flag is false → no loop yet

    supervisor.start();
    await pulsedPast(work, 0);
    expect(work.pulseCalls.length).toBeGreaterThan(0); // start() brings it up

    await supervisor.stop();
  });

  it("stops promptly while a file download has stalled, and does not call the stall a failure", async () => {
    // A download whose bytes stopped arriving has no deadline of its own, so before the stop reached
    // the transport `stop()` waited on it for as long as the server kept the socket open — and a
    // service manager's stop timeout is where that ends in a SIGKILL mid-write.
    const backend = new FakeBackend({ "stuck.md": "never arrives" }).stall("stuck.md");
    const seen: string[] = [];
    const supervisor = new SyncSupervisor({ clock, onEvent: (_label, event) => seen.push(event.type) });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend });

    supervisor.start();
    await until(() => backend.downloadedPaths.includes("stuck.md"));
    await within(supervisor.stop());

    // A stop is not a fault: nothing a person reads, and nothing the delivery report counts.
    expect(seen).not.toContain("file:failed");
    expect(seen).not.toContain("error");
    expect((await supervisor.status())[0]?.lastError).toBeNull();
  });

  it("stops promptly while the transport is waiting to retry, even on a two-minute Retry-After", async () => {
    // The real adapter over the real clock: a server mid-deploy answers every pulse `503` with the
    // longest `Retry-After` the transport honours. The stop has to cut that wait short — a drain
    // with a 90 s deadline cannot sit behind a 120 s sleep, let alone six of them.
    const server = restartingServer();
    const retries: CoreEvent[] = [];
    const backend = createMoat8V1Backend({ baseUrl: "https://api.moat8.test", fetch: server.fetch }).connect({
      baseUrl: "https://api.moat8.test",
      token: "moat8_device_secret",
      vaultId: "vault_1",
      client: testClient,
      onEvent: (event) => retries.push(event),
    });
    const seen: string[] = [];
    const supervisor = new SyncSupervisor({ clock, onEvent: (_label, event) => seen.push(event.type) });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend });

    supervisor.start();
    await until(() => retries.length > 0);
    await within(supervisor.stop());

    expect(retries).toEqual([expect.objectContaining({ type: "http:retry", waitMs: 120_000 })]);
    // Not asked again on the way out, and not reported as the server failing: it was a stop.
    expect(server.requests).toBe(1);
    expect(seen).not.toContain("error");
  });

  it("forwards every event labelled with the Vault it came from", async () => {
    const seen: string[] = [];
    const supervisor = new SyncSupervisor({
      clock,
      onEvent: (label, event) => seen.push(`${label}:${event.type}`),
    });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: new FakeBackend({ "a.md": "alpha" }) });

    await supervisor.syncNow();

    expect(seen).toContain("personal:sync:start");
    expect(seen).toContain("personal:file:updated");
    expect(seen).toContain("personal:sync:done");
  });

  it("parks every Vault's loop behind one per-Device gate, and the loops keep pulsing", async () => {
    // Per Device, not per Vault: the gate is about this install's binary, so one answer parks all.
    const personal = new FakeBackend({ "a.md": "alpha" });
    const work = new FakeBackend({ "b.md": "beta" });
    const seen: string[] = [];
    const supervisor = new SyncSupervisor({
      clock,
      parked: () => "below the minimum supported version",
      onEvent: (label, event) => seen.push(`${label}:${event.type}`),
    });
    supervisor.add({ vault: vaultAt("personal", "vault_1"), backend: personal });
    supervisor.add({ vault: vaultAt("work", "vault_2"), backend: work });

    supervisor.start();
    await pulsedPast(personal, 1);
    await pulsedPast(work, 1);
    await supervisor.stop();

    expect(seen).toContain("personal:sync:skipped-parked");
    expect(seen).toContain("work:sync:skipped-parked");
    expect(personal.manifestRequests).toEqual([]);
    expect(work.manifestRequests).toEqual([]);
  });
});


it("reports direct Sync suspension separately while preserving enrollment", async () => {
  const backend = new FakeBackend();
  backend.fetchManifest = async () => { throw new AccountAccessSuspendedError("trial_expired", "https://sandbox.example.test/app/account"); };
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault: vaultAt("personal", "vault_1"), backend });
  expect(await supervisor.syncNow()).toMatchObject([{ result: null, skipped: false, refusal: null, error: expect.stringContaining("https://sandbox.example.test/app/account") }]);
  expect(await supervisor.status()).toMatchObject([{ activity: "suspended", lastError: null, accessSuspension: { reason: "trial_expired", settingsUrl: "https://sandbox.example.test/app/account" } }]);
});


it("uses the ordinary pulse-first cycle for one-shot requests, including reports and quiet checks", async () => {
  const vault = vaultAt("personal", "vault_1");
  const backend = new FakeBackend({ "a.md": "alpha" });
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  const [first] = await supervisor.syncNow();
  expect(first?.result?.downloaded).toBe(1);
  expect(backend.pulseCalls).toEqual([{ manifestVersion: null }]);
  expect((await loadState(vault.path)).deliveryReport).toMatchObject({ written: 1, listed: 1 });
  backend.manifestRequests.length = 0;
  clock.advance(1000);
  const [quiet] = await supervisor.syncNow();
  expect(quiet).toMatchObject({ result: null, skipped: false, error: null });
  expect(backend.manifestRequests).toEqual([]);
  expect(backend.pulseCalls[1]?.lastSync).toMatchObject({ written: 1, listed: 1 });
  expect((await supervisor.status())[0]?.lastSyncAt).toBe(new Date(clock.now()).toISOString());
});


it.each(["scheduled", "one-shot"])("rejects busy work immediately and retains %s ownership through repeated stop and disconnect", async mode => {
  const backend = new FakeBackend({ "a.md": "alpha" });
  const vault = vaultAt("personal", "vault_1");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  let signal: AbortSignal | undefined;
  const pulse = backend.pulse.bind(backend);
  backend.pulse = async (input, options) => { entered = true; signal = options?.signal; await held; return pulse(input, options); };
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  const work = mode === "one-shot" ? supervisor.syncNow() : (supervisor.start(), supervisor.settled());
  await until(() => entered);
  expect(await within(supervisor.syncNow())).toMatchObject([{ skipped: true, result: null }]);
  let stops = 0;
  const first = supervisor.stop().then(() => { stops += 1; });
  const second = supervisor.stop().then(() => { stops += 1; });
  const disconnect = supervisor.disconnect(vault.label);
  const disconnectAgain = supervisor.disconnect(vault.label);
  await Promise.resolve();
  expect(signal?.aborted).toBe(true);
  expect(stops).toBe(0);
  expect(supervisor.labels).toEqual([vault.label]);
  expect(() => supervisor.start()).toThrow(/stopping/);
  expect(() => supervisor.connect({ vault, backend: new FakeBackend() })).toThrow();
  expect(await within(supervisor.syncNow())).toMatchObject([{ skipped: true, result: null }]);
  release();
  await Promise.all([first, second, disconnect, disconnectAgain, work]);
  expect(stops).toBe(2);
  expect(backend.pulseCalls).toHaveLength(1);
  expect(supervisor.labels).toEqual([]);
  expect(() => supervisor.connect({ vault, backend: new FakeBackend() })).toThrow(/stopping/);
  supervisor.start();
  const replacement = new FakeBackend({ "b.md": "replacement" });
  supervisor.connect({ vault, backend: replacement });
  await pulsedPast(replacement, 1);
  await supervisor.stop();
  expect(await readVaultFile(vault, "b.md")).toBe("replacement");
  expect((await supervisor.status())[0]?.lastError).toBeNull();
});


it.each(["network", "repair wait", "file write", "state commit"])("drains one-shot cancellation during %s without claiming completion", async stage => {
  const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta" });
  const vault = vaultAt("personal", "vault_1");
  const seen: CoreEvent[] = [];
  const reached = deferred();
  const held = deferred();
  const supervisor = new SyncSupervisor({
    clock: stage === "repair wait" ? { now: systemClock.now, sleep: async (_ms, signal) => {
      reached.resolve();
      await systemClock.sleep(60_000, signal);
    } } : clock,
    sync: { concurrency: 1 },
    onEvent: (_label, event) => seen.push(event),
  });
  supervisor.add({ vault, backend });
  if (stage === "network") {
    backend.stall("b.md");
  } else if (stage === "repair wait") {
    backend.purge("b.md");
    backend.restoreOnPrepare = false;
    backend.prepareRetryAfterSeconds = 60;
  } else {
    const rename = fsp.rename.bind(fsp);
    let stateWrites = 0;
    vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      const target = path.basename(String(to));
      if (target === "state.json") stateWrites += 1;
      if (stage === "file write" ? target === "b.md" : target === "state.json" && stateWrites === 2) {
        reached.resolve();
        await held.promise;
      }
      return rename(from, to);
    });
  }
  const work = supervisor.syncNow();
  try {
    if (stage === "network") await until(() => backend.downloadedPaths.includes("b.md"));
    else await reached.promise;
    let drained = false;
    const stopping = supervisor.stop().then(() => { drained = true; });
    await Promise.resolve();
    if (stage === "file write" || stage === "state commit") {
      expect(drained).toBe(false);
      expect(await supervisor.syncNow()).toMatchObject([{ skipped: true }]);
    }
    held.resolve();
    await within(stopping);
    const [outcome] = await work;
    expect(outcome?.aborted).toBe(true);
    expect(seen.map(event => event.type)).not.toContain("sync:done");
    expect(seen.map(event => event.type)).not.toContain("error");
    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
    expect((await supervisor.status())[0]?.trackedFiles).toBeGreaterThanOrEqual(1);
  } finally {
    held.resolve();
    await supervisor.stop();
    await work;
    vi.restoreAllMocks();
  }
});


it("runs a manual request between scheduled cycles without waking or queuing an extra cycle", async () => {
  const backend = new FakeBackend({ "a.md": "alpha" });
  const notified = deferred();
  const supervisor = new SyncSupervisor({ onChanged: () => notified.resolve() });
  supervisor.add({ vault: vaultAt("personal", "vault_1"), backend });
  supervisor.start();
  try {
    await notified.promise;
    backend.putFile("a.md", { content: "updated" });
    expect(await supervisor.syncNow()).toMatchObject([{ skipped: false, result: { downloaded: 1 } }]);
    expect(backend.pulseCalls).toHaveLength(2);
    expect(await readVaultFile(vaultAt("personal", "vault_1"), "a.md")).toBe("updated");
  } finally {
    await supervisor.stop();
  }
  expect(backend.pulseCalls).toHaveLength(2);
});

it("rejects duplicate names and folder aliases in core before starting another owner", async () => {
  const vault = vaultAt("personal", "vault_1");
  await fsp.mkdir(vault.path);
  await fsp.symlink(vault.path, path.join(root, "alias"));
  const supervisor = new SyncSupervisor();
  supervisor.add({ vault, backend: new FakeBackend() });
  expect(() => supervisor.connect({ vault: { ...vault, label: "PERSONAL", path: path.join(root, "other") }, backend: new FakeBackend() })).toThrow(/already connected/);
  expect(() => supervisor.connect({ vault: { ...vault, label: "other", path: path.join(root, "alias") }, backend: new FakeBackend() })).toThrow(/already connected/);
  expect(supervisor.labels).toEqual(["personal"]);
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}


it("owns repeated disconnect cleanup, reservations and failure through the full global drain", async () => {
  const supervisor = new SyncSupervisor({ clock });
  const vault = vaultAt("personal", "vault_1");
  supervisor.add({ vault, backend: new FakeBackend() });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const cleanup = vi.fn(async () => { await held; });
  const removing = supervisor.disconnect(vault.label, cleanup);
  const again = supervisor.disconnect(vault.label, cleanup);
  await Promise.resolve();
  let drained = false;
  const stopping = supervisor.stop().then(() => { drained = true; });
  await quietWindow();
  expect(drained).toBe(false);
  expect(supervisor.labels).toEqual([vault.label]);
  expect(await supervisor.syncNow()).toMatchObject([{ skipReason: "stopping" }]);
  release();
  await Promise.all([removing, again, stopping]);
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(supervisor.labels).toEqual([]);
  expect(() => supervisor.add({ vault, backend: new FakeBackend() })).toThrow(/stopping/);
  supervisor.start();
  supervisor.add({ vault, backend: new FakeBackend() });
  await supervisor.stop();
});

it("keeps admission closed after drain until explicitly restarted", async () => {
  const backend = new FakeBackend();
  const supervisor = new SyncSupervisor();
  supervisor.add({ vault: vaultAt("personal", "vault_1"), backend });
  await supervisor.stop();
  expect(await supervisor.syncNow()).toMatchObject([{ skipped: true, skipReason: "stopping" }]);
  expect(backend.pulseCalls).toHaveLength(0);
});


it("waits every drain before reporting cleanup failure and keeps failed removal reserved for retry", async () => {
  const supervisor = new SyncSupervisor();
  const personal = vaultAt("personal", "vault_1");
  const other = vaultAt("work", "vault_2");
  const backend = new FakeBackend();
  let enteredResolve!: () => void;
  let releaseResolve!: () => void;
  const entered = { promise: new Promise<void>(resolve => { enteredResolve = resolve; }), resolve: () => enteredResolve() };
  const release = { promise: new Promise<void>(resolve => { releaseResolve = resolve; }), resolve: () => releaseResolve() };
  const pulse = backend.pulse.bind(backend);
  backend.pulse = async (input, options) => { entered.resolve(); await release.promise; return pulse(input, options); };
  supervisor.add({ vault: personal, backend: new FakeBackend() });
  supervisor.add({ vault: other, backend });
  const work = supervisor.syncNow("work");
  await entered.promise;
  const removing = supervisor.disconnect("personal", async () => { throw new Error("cleanup failed"); }).catch(error => error);
  let stopped = false;
  const stopping = supervisor.stop().catch(error => { stopped = true; return error; });
  expect(await removing).toBeInstanceOf(Error);
  await expect(supervisor.disconnect("personal", async () => {})).rejects.toThrow(/stopping/);
  await quietWindow();
  expect(stopped).toBe(false);
  expect(supervisor.labels).toContain("personal");
  release.resolve();
  expect(await stopping).toMatchObject({ message: "cleanup failed" });
  await work;
  await supervisor.disconnect("personal", async () => {});
  expect(supervisor.labels).toEqual(["work"]);
});


it("exposes the lifecycle rather than unlocked high-level Sync entrypoints", () => {
  expect(clientCore.SyncSupervisor).toBe(SyncSupervisor);
  expect(clientCore).not.toHaveProperty("syncOnce");
  expect(clientCore).not.toHaveProperty("syncWithVerification");
});

it("finishes deferred cleanup through ordinary cycles even when the server version is unchanged", async () => {
  const vault = vaultAt("personal", "vault_1");
  const backend = new FakeBackend({ "a.md": "alpha" });
  const supervisor = new SyncSupervisor({ clock });
  supervisor.add({ vault, backend });
  try {
    expect((await supervisor.syncNow())[0]?.result?.downloaded).toBe(1);
    backend.forget("a.md");
    expect((await supervisor.syncNow())[0]?.result).toMatchObject({ deleted: 0, cleanupSkipped: true });
    expect(await fsp.readFile(path.join(vault.path, "a.md"), "utf8")).toBe("alpha");
    expect((await supervisor.syncNow())[0]?.result).toMatchObject({ deleted: 1, cleanupSkipped: false });
    expect((await loadState(vault.path)).cleanupDeferred).toBeNull();
    expect((await supervisor.syncNow())[0]?.result).toBeNull();
  } finally { await supervisor.stop(); }
});
