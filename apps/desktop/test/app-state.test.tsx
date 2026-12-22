// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.js";
import type { DesktopState } from "../src/shared/ipc.js";

it.each([[false, false], [false, true], [true, false], [true, true]])("initial reply respects newer pushes (push first: %s, server controls: %s)", async (pushFirst, serverConfigurable) => {
  const initial = Promise.withResolvers<DesktopState>();
  let push: (state: DesktopState) => void = () => {};
  const state: DesktopState = {
    version: "1.0.0", baseUrl: "https://vault.example.test", serverConfigurable,
    launchAtLogin: false, theme: "system", secretsUnprotected: false, running: false,
    lastError: null, updateMode: "notify", lastUpdateCheckAt: null, metered: false,
    vaults: [], logsDir: "/logs", defaultVaultRoot: "/vaults",
    update: {
      phase: "ready", version: "2.0.0", percent: null, blocking: false, message: null,
      sizeBytes: null, transferredBytes: null, totalBytes: null,
    },
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(window, { moat8: {
    platform: "darwin", displayName: "Moat8", getState: () => initial.promise,
    onState: (handler: typeof push) => { push = handler; },
    takeSetupCode: async () => null, onSetupCode: () => {},
  } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<App />); });
    if (pushFirst) await act(async () => { push(state); });
    await act(async () => {
      initial.resolve(pushFirst ? { ...state, update: { ...state.update, phase: "idle" } } : state);
    });
    expect(container.textContent).toContain("Update ready — v2.0.0");
    expect(container.querySelector("#onboarding-server-url")).toBeNull();
    expect(container.querySelector("#change-server-empty") !== null).toBe(serverConfigurable);
    await act(async () => {
      container.querySelector<HTMLButtonElement>(serverConfigurable ? "#change-server-empty" : "#open-settings")!.click();
    });
    expect(container.querySelector<HTMLElement>("#screen-settings")!.hidden).toBe(false);
    const server = container.querySelector<HTMLInputElement>('#base-url[aria-label="Data Vault server"]')!;
    if (serverConfigurable) {
      expect(server.value).toBe(state.baseUrl);
      expect(server.disabled).toBe(false);
    } else {
      expect(server).toBeNull();
      expect(container.querySelector("#save-base-url")).toBeNull();
      expect(container.querySelector("#screen-settings")!.textContent).not.toContain("Data Vault server");
    }
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    delete (window as unknown as { moat8?: unknown }).moat8;
    vi.unstubAllGlobals();
  }
});
