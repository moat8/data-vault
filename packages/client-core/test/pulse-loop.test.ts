import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountAccessSuspendedError, FakeBackend, FatalBackendError, loadState, runPulseLoop } from "@moat8/client-core";
import type { CoreEvent, PulseResult, VaultBackend } from "@moat8/client-core";
import {
  FakeClock,
  makeTempVault,
  readVaultFile,
  recordEvents,
  stopAfterPulses,
  vaultFileExists,
} from "./support/harness.js";

/**
 * The pulse loop. Two things are being checked throughout: that a Device only
 * does work when the server says it is behind, and that a server without the pulse
 * endpoint still gets a client that syncs.
 */

let vault: Awaited<ReturnType<typeof makeTempVault>>;
let clock: FakeClock;
let controller: AbortController;

beforeEach(async () => {
  vault = await makeTempVault();
  clock = new FakeClock();
  controller = new AbortController();
});

afterEach(async () => {
  controller.abort();
  await vault.cleanup();
});

describe("with a pulse-capable server", () => {
  it.each(["error", "refusal", "abort"])("notifies when a tick ends in %s", async (ending) => {
    const backend = new FakeBackend();
    backend.pulse = async () => {
      if (ending === "abort") controller.abort();
      if (ending === "refusal") throw new FatalBackendError("Device revoked", { reason: "enrollment-rejected" });
      throw new Error("request stopped");
    };
    clock.sleep = async () => { controller.abort(); };
    const events = recordEvents();
    let completed = 0;
    await runPulseLoop(backend, vault, {
      clock, signal: controller.signal, onEvent: events.sink,
      onChanged: () => { completed += 1; },
    });
    expect(completed).toBe(1);
    expect(events.events.map((event) => event.type)).toEqual(
      ending === "abort" ? ["pulse:stopped"] : ending === "refusal" ? ["device:unenrolled", "pulse:stopped"] : ["error", "pulse:stopped"],
    );
  });

  it("notifies after an idle Pulse has saved freshness, while pulse:sent still precedes the save", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });
    const before = (await loadState(vault.path)).lastSyncAt;
    clock.advance(3_600_000);
    const second = new AbortController();
    clock.sleep = async () => { second.abort(); };
    const observed: Array<Promise<string | null>> = [];
    const sent: Array<Promise<string | null>> = [];
    await runPulseLoop(backend, vault, {
      clock,
      signal: second.signal,
      onEvent: (event) => {
        if (event.type === "pulse:sent") sent.push(loadState(vault.path).then((state) => state.lastSyncAt));
      },
      onChanged: () => {
        observed.push(loadState(vault.path).then((state) => state.lastSyncAt));
        second.abort();
      },
    });
    expect(await Promise.all(sent)).toEqual([before]);
    expect(await Promise.all(observed)).toEqual([new Date(clock.now()).toISOString()]);
    expect((await Promise.all(observed))[0]).not.toBe(before);
  });

  it("syncs when the server says it is behind", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, {
      clock,
      signal: controller.signal,
    });

    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
    expect((await loadState(vault.path)).manifestVersion).toBe(backend.manifestVersion);
  });

  it("keeps missing contents through quiet pulses without retry storms, then resumes on the existing version signal", async () => {
    const backend = new FakeBackend({"a.md": "alpha"});
    backend.restoreOnPrepare = false;
    backend.prepareRetryAfterSeconds = 30;
    backend.purge("a.md");
    await runPulseLoop(stopAfterPulses(backend, 4, controller), vault, {clock, signal: controller.signal});
    const waiting = await loadState(vault.path);
    expect(waiting.missing).toEqual(["a.md"]);
    expect(waiting.deliveryReport?.missing).toBe(1);
    expect(backend.prepareCalls).toHaveLength(2);
    expect(backend.manifestRequests).toHaveLength(3);
    expect(clock.sleeps.filter((ms) => ms === 30_000)).toHaveLength(2);
    backend.purged.clear();
    backend.putFile("a.md", {content: "alpha"}); // The same content, with the server's availability wake.
    const resumed = new AbortController();
    backend.pulseCalls.length = 0;
    await runPulseLoop(stopAfterPulses(backend, 1, resumed), vault, {clock, signal: resumed.signal});
    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
    expect((await loadState(vault.path)).missing).toEqual([]);
    expect((await loadState(vault.path)).deliveryReport?.missing).toBe(0);
  });

  it("does no work at all once it is up to date", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, {
      clock,
      signal: controller.signal,
    });

    const second = new AbortController();
    backend.manifestRequests.length = 0;
    backend.downloadedPaths.length = 0;
    backend.pulseCalls.length = 0;
    await runPulseLoop(stopAfterPulses(backend, 1, second), vault, { clock, signal: second.signal });

    expect(backend.pulseCalls).toHaveLength(2);
    expect(backend.manifestRequests).toEqual([]);
    expect(backend.downloadedPaths).toEqual([]);
  });

  it("picks up a change the moment the server reports it", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, {
      clock,
      signal: controller.signal,
    });

    backend.putFile("a.md", { content: "alpha, revised" });
    const second = new AbortController();
    backend.pulseCalls.length = 0;
    await runPulseLoop(stopAfterPulses(backend, 1, second), vault, { clock, signal: second.signal });

    expect(await readVaultFile(vault, "a.md")).toBe("alpha, revised");
  });

  it("records that it checked, even when there is nothing new to fetch", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, {
      clock,
      signal: controller.signal,
    });
    const afterSync = (await loadState(vault.path)).lastSyncAt;
    expect(afterSync).not.toBeNull();

    // An hour passes with the server reporting up-to-date every pulse — no content change.
    clock.advance(3_600_000);
    const second = new AbortController();
    backend.pulseCalls.length = 0;
    await runPulseLoop(stopAfterPulses(backend, 1, second), vault, { clock, signal: second.signal });

    // The freshness stamp still advances: "synced … ago" tracks the last check, not the last change.
    const afterIdlePulse = (await loadState(vault.path)).lastSyncAt;
    expect(Date.parse(afterIdlePulse as string)).toBeGreaterThan(Date.parse(afterSync as string));
  });

  it("paces itself by the interval the server asks for", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.pulseIntervalSeconds = 20;

    await runPulseLoop(stopAfterPulses(backend, 2, controller), vault, {
      clock,
      signal: controller.signal,
    });

    expect(clock.sleeps).toContain(20_000);
  });

  it("waits out a refresh that is already running instead of pulsing over it", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.pulseScript.push(
      pulse({
        status: "up_to_date",
        refresh: { state: "running", reused: true, lastRefreshAt: null },
        retryAfterSeconds: 30,
      }),
    );

    await runPulseLoop(stopAfterPulses(backend, 2, controller), vault, {
      clock,
      signal: controller.signal,
    });

    expect(clock.sleeps[0]).toBe(30_000);
  });
});

describe("with a server that has no pulse endpoint yet", () => {
  it("degrades to a plain interval sync and still fills the vault", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.pulseSupported = false;
    const events = recordEvents();

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, {
      clock,
      signal: controller.signal,
      onEvent: events.sink,
      fallbackIntervalSeconds: 300,
    });

    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
    const degraded = events.events.find((event) => event.type === "pulse:degraded");
    expect(degraded).toBeDefined();
    expect((degraded as Extract<CoreEvent, { type: "pulse:degraded" }>).intervalSeconds).toBe(300);
  });

  it("says so once, not on every round", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.pulseSupported = false;
    const events = recordEvents();

    await runPulseLoop(stopAfterPulses(backend, 3, controller), vault, {
      clock,
      signal: controller.signal,
      onEvent: events.sink,
    });

    expect(events.events.filter((event) => event.type === "pulse:degraded")).toHaveLength(1);
  });

  it("upgrades itself the moment the endpoint appears — no new release needed", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.pulseSupported = false;
    const events = recordEvents();
    const limited = stopAfterPulses(backend, 3, controller);
    const upgrading = {
      ...limited,
      pulse: async (input: { manifestVersion: string | null }) => {
        // The backend gets deployed between the first and second pulse.
        if (backend.pulseCalls.length >= 1) backend.pulseSupported = true;
        return limited.pulse(input);
      },
    };

    await runPulseLoop(upgrading, vault, { clock, signal: controller.signal, onEvent: events.sink });

    expect(events.events.filter((event) => event.type === "pulse:degraded")).toHaveLength(1);
    expect(events.events.filter((event) => event.type === "pulse:restored")).toHaveLength(1);
  });
});

/**
 * A loop that cannot succeed must **stop**, not settle into a quiet exponential backoff.
 *
 * The old `catch` treated everything alike: it counted the failure, emitted `error`, doubled the
 * wait to five minutes and went round again — forever, against a server that had already given its
 * final answer. For a Device below the version floor that is the difference between "the app told
 * me to update" and "syncing has felt slow for a week".
 */
describe("a refusal no retry can fix", () => {
  const refusing = (error: Error): VaultBackend => ({
    ...new FakeBackend({ "a.md": "alpha" }),
    pulse: () => Promise.reject(error),
    fetchManifest: () => Promise.reject(error),
    prepare: () => Promise.reject(error),
    downloadFile: () => Promise.reject(error),
    revokeSelf: () => Promise.resolve(),
  });

  it("stops on a client too old for this server, saying which floor it missed", async () => {
    const events = recordEvents();
    const backend = refusing(
      new FatalBackendError("this version is too old", {
        reason: "client-too-old",
        minimumVersion: "1.5.0",
      }),
    );

    // No abort, no `stopAfterPulses`: nothing stops this loop but the loop itself. If it backed
    // off instead, this test would run until vitest killed it.
    await runPulseLoop(backend, vault, { clock, onEvent: events.sink });

    expect(events.events).toContainEqual({
      type: "client:too-old",
      minimumVersion: "1.5.0",
      message: "this version is too old",
    });
    expect(events.events).toContainEqual({ type: "pulse:stopped" });
    // And it did not sleep on the way out — a backoff before stopping is still a backoff.
    expect(clock.sleeps).toEqual([]);
  });

  it("stops when the Device's enrollment is no longer accepted", async () => {
    const events = recordEvents();
    const backend = refusing(
      new FatalBackendError("this Device is no longer enrolled", { reason: "enrollment-rejected" }),
    );

    await runPulseLoop(backend, vault, { clock, onEvent: events.sink });

    expect(events.events).toContainEqual({
      type: "device:unenrolled",
      message: "this Device is no longer enrolled",
    });
  });

  it("still backs off and keeps going on a failure that might heal", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    let calls = 0;
    const flaky = {
      ...stopAfterPulses(backend, 3, controller),
      pulse: async () => {
        calls += 1;
        // The stop lands on the fourth call. What a call throws once the loop is stopping is the
        // stop, not a fault, and goes unreported — so the three failures before it are the count.
        if (calls > 3) controller.abort();
        throw new Error("network down");
      },
    };
    const events = recordEvents();

    await runPulseLoop(flaky, vault, { clock, signal: controller.signal, onEvent: events.sink });

    expect(events.events.filter((event) => event.type === "error")).toHaveLength(3);
    expect(events.events.filter((event) => event.type === "client:too-old")).toEqual([]);
  });
});

/**
 * The park gate: a CLI below the Update Policy's floor with self-update switched off
 * stops syncing, keeps pulsing, and says why. The pulse keeps the Device's *Last seen* current, so
 * a parked Device never reads as a dead one; the sync is what stops.
 */
describe("a parked Device", () => {
  const REASON = "this Device runs 0.1.0, below the minimum supported 0.2.0";

  it("keeps pulsing and syncs nothing, saying why on every tick", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    const events = recordEvents();

    await runPulseLoop(stopAfterPulses(backend, 2, controller), vault, {
      clock,
      signal: controller.signal,
      onEvent: events.sink,
      parked: () => REASON,
    });

    expect(backend.pulseCalls.length).toBeGreaterThanOrEqual(2);
    expect(backend.manifestRequests).toEqual([]);
    expect(await vaultFileExists(vault, "a.md")).toBe(false);
    const skipped = events.events.filter((event) => event.type === "sync:skipped-parked");
    expect(skipped.length).toBeGreaterThanOrEqual(2);
    expect(skipped[0]).toEqual({ type: "sync:skipped-parked", message: REASON });
  });

  it("does not stamp itself fresh while it does no work", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });
    const synced = (await loadState(vault.path)).lastSyncAt;

    clock.advance(3_600_000);
    const second = new AbortController();
    await runPulseLoop(stopAfterPulses(backend, 1, second), vault, {
      clock,
      signal: second.signal,
      parked: () => REASON,
    });

    // An up-to-date pulse normally advances `lastSyncAt`; a parked one must not claim a check it
    // did not act on.
    expect((await loadState(vault.path)).lastSyncAt).toBe(synced);
  });

  it("asks the gate on every tick, so un-parking needs no restart", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    let asked = 0;

    await runPulseLoop(stopAfterPulses(backend, 3, controller), vault, {
      clock,
      signal: controller.signal,
      // Parked for the first tick only — the owner switched updates back on in between.
      parked: async () => (asked++ === 0 ? REASON : null),
    });

    expect(asked).toBeGreaterThanOrEqual(2);
    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
  });

  it("parks on a server with no pulse endpoint too, and still calls it", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    backend.pulseSupported = false;
    const events = recordEvents();

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, {
      clock,
      signal: controller.signal,
      onEvent: events.sink,
      parked: () => REASON,
    });

    expect(backend.pulseCalls.length).toBeGreaterThanOrEqual(1);
    expect(await vaultFileExists(vault, "a.md")).toBe(false);
    expect(events.events).toContainEqual({ type: "sync:skipped-parked", message: REASON });
  });

  it("syncs as usual when a gate cannot answer — a broken gate never stops a Device", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, {
      clock,
      signal: controller.signal,
      parked: () => Promise.reject(new Error("disk on fire")),
    });

    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
  });
});

describe("resilience", () => {
  it("keeps pulsing after a failure, backing off as failures repeat", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    let calls = 0;
    const flaky = {
      ...stopAfterPulses(backend, 3, controller),
      pulse: async (input: { manifestVersion: string | null }) => {
        calls += 1;
        // The stop lands on the fourth call. What a call throws once the loop is stopping is the
        // stop, not a fault, and goes unreported — so the three failures before it are the count.
        if (calls > 3) controller.abort();
        throw new Error("network down");
      },
    };
    const events = recordEvents();

    await runPulseLoop(flaky, vault, { clock, signal: controller.signal, onEvent: events.sink });

    expect(events.events.filter((event) => event.type === "error")).toHaveLength(3);
    expect(clock.sleeps[1]).toBeGreaterThan(clock.sleeps[0] as number);
  });

  it("stops cleanly when aborted, and says so", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    const events = recordEvents();
    controller.abort();

    await runPulseLoop(backend, vault, { clock, signal: controller.signal, onEvent: events.sink });

    expect(backend.pulseCalls).toEqual([]);
    expect(events.events).toContainEqual({ type: "pulse:stopped" });
  });
});

function pulse(overrides: Partial<PulseResult>): PulseResult {
  return {
    supported: true,
    status: "up_to_date",
    manifestVersion: null,
    refresh: { state: "idle", reused: false, lastRefreshAt: null },
    pulseIntervalSeconds: 45,
    retryAfterSeconds: null,
    ...overrides,
  };
}


describe("recoverable Account suspension", () => {
  it("keeps control polling without freshness writes and syncs after restoration", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    const pulse = backend.pulse.bind(backend);
    let calls = 0;
    const events = recordEvents();
    backend.pulse = async (input, options) => {
      calls += 1;
      if (calls === 1) throw new AccountAccessSuspendedError("trial_expired", "https://sandbox.example.test/app/account");
      if (calls === 2) {
        expect(await loadState(vault.path)).toMatchObject({ manifestVersion: null, lastSyncAt: null, deliveryReport: null });
        return pulse(input, options);
      }
      controller.abort();
      return pulse(input, options);
    };
    const synced: unknown[] = [];
    await runPulseLoop(backend, vault, { clock, signal: controller.signal, onEvent: events.sink, onSynced: (result) => synced.push(result) });
    expect(clock.sleeps[0]).toBe(60_000);
    expect(events.events).toContainEqual({ type: "access:suspended", reason: "trial_expired", settingsUrl: "https://sandbox.example.test/app/account" });
    expect(events.events).toContainEqual({ type: "access:restored" });
    expect(events.events.some((event) => event.type === "error")).toBe(false);
    expect(await readVaultFile(vault, "a.md")).toBe("alpha");
    expect(synced).toHaveLength(1);
  });
});
