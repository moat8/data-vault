// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectDialog } from "../src/renderer/dialogs/ConnectDialog.js";
import type { Ipc, SetupCodeHandBack } from "../src/shared/ipc.js";

let container: HTMLDivElement;
let root: Root;
let enroll: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn>;
let reply: ReturnType<typeof Promise.withResolvers<Ipc["app:enroll"]["res"]>>;
const code = "M8-4F2K-9QX7-K4TP";
const dialog = () => container.querySelector("dialog")!;
const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector)!;
const render = (open = true, incomingCode: SetupCodeHandBack | null = { code, requested: false }) => act(async () => {
  root.render(<ConnectDialog open={open} incomingCode={incomingCode} defaultVaultRoot="/vaults" onClose={onClose} />);
});
const click = (selector: string) => act(async () => { button(selector).click(); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => { fn(); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function () { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  } });
  reply = Promise.withResolvers<Ipc["app:enroll"]["res"]>();
  enroll = vi.fn(() => reply.promise);
  onClose = vi.fn();
  Object.assign(window, { moat8: { platform: "darwin", enroll, chooseFolder: async () => "/chosen", checkFolder: async () => ({ message: null }) } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await render();
});

afterEach(async () => {
  await act(async () => { reply.resolve({ ok: false, message: "ended" }); });
  await act(async () => { root.unmount(); });
  container.remove();
  delete (window as unknown as { moat8?: unknown }).moat8;
  delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
  delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps every close path and repeated submission blocked until enrollment is saved", async () => {
  await click("#connect");
  await click(".close");
  await click(".sheet-foot button");
  await act(async () => {
    const cancel = new Event("cancel", { cancelable: true });
    if (dialog().dispatchEvent(cancel)) dialog().close();
    dialog().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await render(false);
  await render(true, { code: "M8-ZZZZ-ZZZZ-ZZZZ", requested: true });
  await click("#connect");
  expect(dialog().open).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
  expect(enroll).toHaveBeenCalledTimes(1);
  expect(button("#connect").disabled).toBe(true);
  expect(container.querySelector<HTMLInputElement>("#setup-code")?.value).toBe(code);
  await act(async () => { reply.resolve({ ok: true, label: "personal" }); });
  expect(dialog().open).toBe(false);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it.each(["response", "rejection", "throw"])("allows correction, retry and close after a confirmed error (%s)", async failure => {
  if (failure === "throw") enroll.mockImplementationOnce(() => { throw new Error("could not save"); });
  await click("#connect");
  await act(async () => {
    if (failure === "rejection") reply.reject(new Error("could not save"));
    else if (failure === "response") reply.resolve({ ok: false, message: "could not save" });
  });
  expect(dialog().open).toBe(true);
  expect(container.textContent).toContain("could not save");
  expect(button("#connect").disabled).toBe(false);
  expect(container.querySelector<HTMLInputElement>("#name")?.disabled).toBe(false);
  reply = Promise.withResolvers<Ipc["app:enroll"]["res"]>();
  enroll.mockImplementation(() => reply.promise);
  await click("#connect");
  expect(enroll).toHaveBeenCalledTimes(2);
  await act(async () => { reply.resolve({ ok: false, message: "retry failed" }); });
  await click(".close");
  expect(dialog().open).toBe(false);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("keeps incomplete enrollment discoverable across close/reopen and another incoming code", async () => {
  await render(true, { code, requested: true });
  await act(async () => {
    const name = container.querySelector<HTMLInputElement>("#name")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "personal");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("#choose-folder");
  await click("#connect");
  await act(async () => { reply.resolve({ ok: false, message: "Token received; saving failed", incompleteEnrollment: true }); });
  await click(".close");
  await render(false, null);
  await render(true, { code: "M8-ZZZZ-ZZZZ-ZZZZ", requested: false });
  expect(dialog().open).toBe(true);
  expect(container.textContent).toContain("Token received; saving failed");
  expect(container.querySelector<HTMLInputElement>("#setup-code")?.value).toBe(code);
  expect(container.querySelector<HTMLInputElement>("#setup-code")?.disabled).toBe(true);
  expect(button("#get-code-in-browser").disabled).toBe(true);
  reply = Promise.withResolvers<Ipc["app:enroll"]["res"]>();
  enroll.mockImplementation(() => reply.promise);
  await click("#connect");
  expect(enroll.mock.calls[1][0]).toEqual({ setupCode: code, name: "personal", folder: "/chosen" });
  await act(async () => { reply.resolve({ ok: true, label: "personal" }); });
  expect(dialog().open).toBe(false);
  await render(false, null);
  await render(true, { code: "M8-ZZZZ-ZZZZ-ZZZZ", requested: false });
  expect(container.querySelector<HTMLInputElement>("#setup-code")?.value).toBe("M8-ZZZZ-ZZZZ-ZZZZ");
  expect(container.querySelector<HTMLInputElement>("#setup-code")?.disabled).toBe(false);
});

it("focuses an editable field when a hidden-code enrollment needs saving", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => { frames.push(frame); return frames.length; });
  await render(true, { code, requested: true });
  frames.splice(0).forEach(frame => frame(0));
  button("#connect").focus();
  await click("#connect");
  await act(async () => { reply.resolve({ ok: false, message: "Save failed", incompleteEnrollment: true }); });
  frames.splice(0).forEach(frame => frame(0));
  expect(document.activeElement).toBe(container.querySelector("#name"));
});
