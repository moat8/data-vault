// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VaultDialog } from "../src/renderer/dialogs/VaultDialog.js";
import type { DesktopVaultState } from "../src/shared/ipc.js";

let container: HTMLDivElement;
let root: Root;
let remove: ReturnType<typeof vi.fn>;
const vault: DesktopVaultState = { label: "personal", path: "/vaults/personal", activity: "idle", degraded: false,
  trackedFiles: 2, missingFiles: 0, lastSyncAt: null, manifestVersion: null, lastError: null, agentPromptCopied: false };
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function () { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function () { this.open = false; } });
  remove = vi.fn(async () => ({ ok: true }));
  Object.assign(window, { moat8: { platform: "darwin", remove } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => { root.render(<VaultDialog openVault="personal" vaults={[vault]} running={false} onClose={() => {}} />); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); }); container.remove();
  delete (window as unknown as { moat8?: unknown }).moat8;
  delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
  delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
  vi.unstubAllGlobals();
});
it("offers only file-preserving disconnect and sends no purge option", async () => {
  expect(container.textContent).toContain("all its files stay where they are, including your edits");
  expect(container.querySelector('input[name="purge"]')).toBeNull();
  expect(container.textContent).not.toContain("Also delete");
  await act(async () => { container.querySelector<HTMLButtonElement>("#vault-dialog-remove")!.click(); });
  expect(remove).toHaveBeenCalledWith({ label: "personal" });
  expect(container.querySelector("dialog")!.open).toBe(false);
});
it("keeps a confirmed disconnect error visible without promising file cleanup", async () => {
  remove.mockResolvedValueOnce({ ok: false, message: "Vault is stopping" });
  await act(async () => { container.querySelector<HTMLButtonElement>("#vault-dialog-remove")!.click(); });
  expect(container.querySelector("dialog")!.open).toBe(true);
  expect(container.textContent).toContain("Vault is stopping");
});
