import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeBackend, loadState, runPulseLoop, saveState } from "@moat8/client-core";
import { FakeClock, makeTempVault, stopAfterPulses, until, within } from "./support/harness.js";

/**
 * **T6 — the Device's account of what it wrote**.
 *
 * The client half is deliberately small: one record per Vault in the cache, carried by the next
 * pulse, cleared once carried. It is **not** per-file bookkeeping and must never become it.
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

describe("what a finished pass leaves behind", () => {
  it("reports counts — and no file identity — for the pass it has just finished", async () => {
    const backend = new FakeBackend({ "a.md": "alpha", "b.md": "beta" });

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });

    // The first pulse has nothing to say; the one after the sync carries the pass.
    const carried = backend.pulseCalls.filter((call) => call.lastSync !== undefined);
    expect(carried).toHaveLength(1);
    const report = carried[0]?.lastSync;
    expect(report).toMatchObject({ manifestVersion: backend.manifestVersion, listed: 2, written: 2, present: 0 });
    // The whole point of counts over a list: nothing here names a file.
    expect(JSON.stringify(report)).not.toContain("a.md");
    expect(JSON.stringify(report)).not.toContain("b.md");
  });

  it("⚠ keeps reporting while nothing changes — a synced Device must not fall silent", async () => {
    // A report used to be created only after a sync pass, which only runs when `behind`. A Device
    // that already had everything never synced and stayed silent, making the dashboard show
    // "unconfirmed" precisely when everything was in place.
    const backend = new FakeBackend({ "a.md": "alpha" });

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });

    // The report stays cached: it remains valid while the server replies "up_to_date", and
    // repeating it is harmless because the server keys on (device, manifestVersion) and upserts.
    const report = (await loadState(vault.path)).deliveryReport;
    expect(report).toMatchObject({ manifestVersion: backend.manifestVersion });
    expect(backend.pulseCalls.filter((call) => call.lastSync !== undefined).length).toBeGreaterThanOrEqual(1);
  });

  it("⚠ reports even when there was nothing to sync from the start", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    // The Device is already on the current version: no sync pass will run.
    const state = await loadState(vault.path);
    await saveState(vault.path, { ...state, manifestVersion: backend.manifestVersion });

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });

    const carried = backend.pulseCalls.filter((call) => call.lastSync !== undefined);
    expect(carried.length).toBeGreaterThanOrEqual(1);
    // Nothing was written on this pulse, but the files are on disk — that counts as delivered.
    expect(carried[0]?.lastSync).toMatchObject({ manifestVersion: backend.manifestVersion, written: 0 });
  });

  it("⚠ leaves no report for a pass that was stopped — a stop is not a finished pass", async () => {
    // Stopped mid-pass, the counts describe how far it got, not what the Vault holds: "listed 2,
    // written 1" would read on the board as half a Vault missing on a Device that was only told to
    // stop — by a person, a shutdown, or a self-update's restart.
    const backend = new FakeBackend({ "a.md": "alpha", "stuck.md": "never arrives" }).stall("stuck.md");

    const loop = runPulseLoop(backend, vault, { clock, signal: controller.signal });
    await until(() => backend.downloadedPaths.includes("stuck.md"));
    controller.abort();
    await within(loop);

    expect((await loadState(vault.path)).deliveryReport).toBeNull();
  });

  it("⚠ sends nothing before the first pass — silence is not a report of zero", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });

    // The very first pulse happens before anything has been synced, so it carries no report at all.
    // A Vault that is simply empty is a different thing: it does report, with zeroes, because the
    // Device did finish a pass — and the board must tell "nobody told us" from "nothing to deliver".
    expect(backend.pulseCalls[0]?.lastSync).toBeUndefined();
  });

  it("an empty Vault still reports, with zeroes — the pass happened", async () => {
    const backend = new FakeBackend({});

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });

    const carried = backend.pulseCalls.filter((call) => call.lastSync !== undefined);
    expect(carried[0]?.lastSync).toMatchObject({ listed: 0, written: 0, present: 0 });
  });

  it("⚠ survives a restart: a report written before a crash rides the pulse after it", async () => {
    const backend = new FakeBackend({ "a.md": "alpha" });
    const state = await loadState(vault.path);
    await saveState(vault.path, {
      ...state,
      deliveryReport: {
        manifestVersion: "7",
        listed: 9,
        written: 4,
        present: 5,
        missing: 0,
        failed: 0,
        tooLarge: 0,
        finishedAt: "2026-09-09T09:00:00.000Z",
      },
    });

    await runPulseLoop(stopAfterPulses(backend, 1, controller), vault, { clock, signal: controller.signal });

    expect(backend.pulseCalls[0]?.lastSync).toMatchObject({ manifestVersion: "7", written: 4, present: 5 });
  });
});
