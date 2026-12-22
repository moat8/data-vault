import { describe, expect, it } from "vitest";
import type { DesktopVaultState } from "../src/shared/ipc.js";
import type { VaultActivity } from "@moat8/client-core";
import { fleetStatus, vaultStatus } from "../src/shared/vault-status.js";
import type { FleetStatus, VaultStatus } from "../src/shared/vault-status.js";

/**
 * The verdict layer, tested where it lives — pure tables, no jsdom, no Electron.
 *
 * These cases cover every per-Vault verdict the window's card can
 * show, and every composed fleet verdict the tray reads. The load-bearing case is the
 * anti-divergence one — a Vault whose last sync failed while a retry is in flight
 * (`lastError` set AND `activity === "syncing"`) reads as `"error"`, and drags the fleet to
 * `"attention"`, so a card that says "Error" and the tray tooltip can never disagree.
 */

function vault(overrides: Partial<DesktopVaultState> = {}): DesktopVaultState {
  return {
    label: "personal",
    path: "/Users/me/Vault",
    activity: "idle",
    degraded: false,
    lastSyncAt: "2026-07-24T10:00:00.000Z",
    manifestVersion: "42",
    trackedFiles: 2,
    missingFiles: 0,
    lastError: null,
    ...overrides,
  };
}

describe("vaultStatus", () => {
  const cases: Array<{
    name: string;
    vault: Partial<DesktopVaultState>;
    running: boolean;
    expected: VaultStatus;
  }> = [
    // error wins first — over every other signal, running or not.
    { name: "lastError set, idle", vault: { lastError: "boom", activity: "idle" }, running: true, expected: "error" },
    { name: "lastError set while not running", vault: { lastError: "boom" }, running: false, expected: "error" },
    // The anti-divergence case: a retry (activity syncing) does NOT clear a real failure.
    { name: "lastError set AND syncing (retry)", vault: { lastError: "boom", activity: "syncing" }, running: true, expected: "error" },
    { name: "lastError set AND pulsing", vault: { lastError: "boom", activity: "pulsing" }, running: true, expected: "error" },
    { name: "lastError set AND activity error", vault: { lastError: "boom", activity: "error" }, running: true, expected: "error" },

    // syncing is next, and beats the paused check even when not running.
    { name: "syncing, running", vault: { activity: "syncing" }, running: true, expected: "syncing" },
    { name: "syncing while not running", vault: { activity: "syncing" }, running: false, expected: "syncing" },

    // paused: app not running, or the Vault's activity is idle.
    { name: "not running, pulsing", vault: { activity: "pulsing" }, running: false, expected: "paused" },
    { name: "running but activity idle", vault: { activity: "idle" }, running: true, expected: "paused" },
    { name: "not running, idle", vault: { activity: "idle" }, running: false, expected: "paused" },

    // waiting: running, active, but never synced yet.
    { name: "running, pulsing, no first sync", vault: { activity: "pulsing", lastSyncAt: null }, running: true, expected: "waiting" },

    // degraded: running, active, synced once, on a timer.
    { name: "running, pulsing, degraded", vault: { activity: "pulsing", degraded: true }, running: true, expected: "degraded" },

    // synced: the healthy steady state.
    { name: "running, pulsing, synced", vault: { activity: "pulsing" }, running: true, expected: "synced" },

    // precedence guards: waiting beats degraded (no first sync yet, even if degraded).
    { name: "no first sync outranks degraded", vault: { activity: "pulsing", lastSyncAt: null, degraded: true }, running: true, expected: "waiting" },
  ];

  it("gives every case its verdict", () => {
    for (const testCase of cases) {
      expect(vaultStatus(vault(testCase.vault), { running: testCase.running }), `${testCase.name} → ${testCase.expected}`).toBe(testCase.expected);
    }
  });

  it("covers every activity value under a durable error", () => {
    const activities: VaultActivity[] = ["idle", "pulsing", "syncing", "error"];
    for (const activity of activities) {
      expect(vaultStatus(vault({ lastError: "x", activity }), { running: true })).toBe("error");
    }
  });
});

describe("fleetStatus", () => {
  const synced = vault({ activity: "pulsing" });
  const syncing = vault({ label: "work", activity: "syncing" });
  const errored = vault({ label: "photos", lastError: "boom" });

  const cases: Array<{
    name: string;
    vaults: DesktopVaultState[];
    running: boolean;
    expected: FleetStatus;
  }> = [
    { name: "no Vaults", vaults: [], running: true, expected: "empty" },
    { name: "no Vaults, not running", vaults: [], running: false, expected: "empty" },
    { name: "one error among synced", vaults: [synced, errored, synced], running: true, expected: "attention" },
    { name: "error outranks syncing", vaults: [syncing, errored], running: true, expected: "attention" },
    { name: "one syncing among synced", vaults: [synced, syncing], running: true, expected: "syncing" },
    { name: "all synced, running", vaults: [synced, synced], running: true, expected: "synced" },
    { name: "all synced, not running", vaults: [synced, synced], running: false, expected: "idle" },
  ];

  for (const testCase of cases) {
    it(`${testCase.name} → ${testCase.expected}`, () => {
      expect(fleetStatus(testCase.vaults, { running: testCase.running })).toBe(testCase.expected);
    });
  }

  it("is composed from per-Vault verdicts: a retrying-but-failed Vault makes the fleet attention", () => {
    // The proof that the tray and the cards cannot diverge: this Vault's activity is "syncing",
    // yet because its lastError is set the per-Vault verdict is "error" — so the fleet is
    // "attention", not "syncing", exactly as the card would show "Error".
    const retrying = vault({ label: "retrying", lastError: "boom", activity: "syncing" });
    expect(vaultStatus(retrying, { running: true })).toBe("error");
    expect(fleetStatus([synced, retrying], { running: true })).toBe("attention");
  });
});


it("shows access suspension independently of freshness and keeps the fleet needing attention", () => {
  const suspended = vault({ activity: "suspended" });
  expect(vaultStatus(suspended, { running: true })).toBe("suspended");
  expect(fleetStatus([suspended], { running: true })).toBe("attention");
});

it("shows waiting contents after a successful listing without calling the Vault synced", () => {
  const pending = vault({activity: "pulsing", missingFiles: 2});
  expect(vaultStatus(pending, {running: true})).toBe("waiting-contents");
  expect(fleetStatus([pending], {running: true})).toBe("waiting-contents");
});
