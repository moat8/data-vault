import { describe, expect, it } from "vitest";
import type { DesktopState, UpdateMode, UpdateState } from "../src/shared/ipc.js";
import {
  METERED_NOTICE,
  NEVER_CHECKED,
  decideUpdatesPanel,
} from "../src/renderer/updates-panel.js";

/**
 * The Settings Updates panel's decision layer, guarded as a table — pure, no jsdom, no Electron.
 * Every branch of the panel contract is pinned here: the picker's Mode, the metered clamp
 * and its notice, the inline status for each `phase`, and the relative "last checked" line (with
 * `now` injected so every bucket, and the never-checked null, is reachable without mocking the clock).
 */

const NOW = new Date("2026-07-24T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

function update(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    phase: "idle",
    version: null,
    percent: null,
    blocking: false,
    message: null,
    sizeBytes: null,
    transferredBytes: null,
    totalBytes: null,
    ...overrides,
  };
}

function state(overrides: Partial<DesktopState> = {}): DesktopState {
  return {
    version: "0.1.1",
    baseUrl: "https://example.test",
    serverConfigurable: false,
    launchAtLogin: false,
    theme: "system",
    secretsUnprotected: false,
    running: true,
    lastError: null,
    update: update(),
    updateMode: "install",
    lastUpdateCheckAt: null,
    metered: false,
    vaults: [],
    logsDir: "/tmp/logs",
    ...overrides,
  };
}

describe("decideUpdatesPanel — Mode picker + metered clamp", () => {
  it("shows an unavailable platform feed honestly, without marking it as a successful check", () => {
    const view = decideUpdatesPanel(state({ update: update({ phase: "unavailable", message: "Windows updates are not published yet" }) }), NOW);
    expect(view.status).toEqual({ kind: "unavailable", message: "Windows updates are not published yet" });
    expect(view.lastChecked).toBe(NEVER_CHECKED);
  });
  const modes: UpdateMode[] = ["notify", "download", "install"];

  it("unmetered: every mode passes through to effectiveMode, no notice", () => {
    for (const mode of modes) {
      const view = decideUpdatesPanel(state({ updateMode: mode, metered: false }), NOW);
      expect({ mode: view.mode, effective: view.effectiveMode, metered: view.metered, notice: view.meteredNotice }, `mode=${mode}`)
        .toEqual({ mode, effective: mode, metered: false, notice: null });
    }
  });

  it("metered: every mode clamps effectiveMode to notify + shows the notice", () => {
    for (const mode of modes) {
      const view = decideUpdatesPanel(state({ updateMode: mode, metered: true }), NOW);
      expect({ mode: view.mode, effective: view.effectiveMode, metered: view.metered, notice: view.meteredNotice }, `mode=${mode}`)
        .toEqual({ mode, effective: "notify", metered: true, notice: METERED_NOTICE });
    }
  });
});

describe("decideUpdatesPanel — inline status per phase", () => {
  it("idle → idle", () => {
    expect(decideUpdatesPanel(state({ update: update({ phase: "idle" }) }), NOW).status).toEqual({
      kind: "idle",
    });
  });

  it("checking → checking", () => {
    expect(decideUpdatesPanel(state({ update: update({ phase: "checking" }) }), NOW).status).toEqual({
      kind: "checking",
    });
  });

  it("available → carries version + the Release weight for the button", () => {
    const view = decideUpdatesPanel(
      state({ update: update({ phase: "available", version: "2.1.0", sizeBytes: 92_000_000 }) }),
      NOW,
    );
    expect(view.status).toEqual({ kind: "available", version: "2.1.0", sizeBytes: 92_000_000 });
  });

  it("downloading → carries the raw transferred/total bytes for the MB line + bar", () => {
    const view = decideUpdatesPanel(
      state({
        update: update({
          phase: "downloading",
          version: "2.1.0",
          transferredBytes: 45_200_000,
          totalBytes: 92_000_000,
        }),
      }),
      NOW,
    );
    expect(view.status).toEqual({
      kind: "downloading",
      version: "2.1.0",
      transferredBytes: 45_200_000,
      totalBytes: 92_000_000,
    });
  });

  it("ready → carries version for the Restart button", () => {
    const view = decideUpdatesPanel(state({ update: update({ phase: "ready", version: "2.1.0" }) }), NOW);
    expect(view.status).toEqual({ kind: "ready", version: "2.1.0" });
  });

  it("up-to-date → shown here (unlike the banner)", () => {
    expect(decideUpdatesPanel(state({ update: update({ phase: "up-to-date" }) }), NOW).status).toEqual({
      kind: "up-to-date",
    });
  });

  it("error → carries the message", () => {
    const view = decideUpdatesPanel(state({ update: update({ phase: "error", message: "boom" }) }), NOW);
    expect(view.status).toEqual({ kind: "error", message: "boom" });
  });
});

describe("decideUpdatesPanel — last checked", () => {
  it("null → 'Not checked yet'", () => {
    expect(decideUpdatesPanel(state({ lastUpdateCheckAt: null }), NOW).lastChecked).toBe(NEVER_CHECKED);
  });

  it("recent → relative time", () => {
    const view = decideUpdatesPanel(state({ lastUpdateCheckAt: ago(5 * 60 * 1000) }), NOW);
    expect(view.lastChecked).toBe("5 minutes ago");
  });

  it("just now under a minute", () => {
    const view = decideUpdatesPanel(state({ lastUpdateCheckAt: ago(30 * 1000) }), NOW);
    expect(view.lastChecked).toBe("just now");
  });
});
