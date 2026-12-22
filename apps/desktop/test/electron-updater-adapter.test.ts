import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { UpdateStatus } from "../src/main/updater.js";
import { updateErrorStatus } from "../src/main/update-error.js";

const vendor = vi.hoisted(() => ({ updater: undefined as unknown as EventEmitter & { checkForUpdates(): Promise<null>; downloadUpdate(): Promise<null>; quitAndInstall(): void } }));
vi.mock("electron", () => ({ app: { isPackaged: true } }));
vi.mock("electron-updater", () => ({ default: { get autoUpdater() { return vendor.updater; } } }));

vendor.updater = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(async () => null), downloadUpdate: vi.fn(async () => null), quitAndInstall: vi.fn() });
const { ElectronUpdater } = await import("../src/main/electron-updater-adapter.js");

describe("vendor update errors stay behind the Electron adapter", () => {
  it.each([
    ["progress", false], ["progress", true],
    ["ready", false], ["ready", true],
    ["error", false], ["error", true],
  ])("a delayed cache lookup cannot supersede %s (cached: %s)", async (phase, cached) => {
    const statuses: UpdateStatus[] = [];
    const lookup = Promise.withResolvers<string>();
    const reading = Promise.withResolvers<void>();
    vi.stubGlobal("process", { ...process, resourcesPath: "/resources" });
    const read = vi.spyOn(fsp, "readFile").mockResolvedValueOnce("updaterCacheDirName: test").mockImplementationOnce(() => {
      reading.resolve();
      return lookup.promise;
    });
    try {
      new ElectronUpdater().start({ onStatus: (status) => statuses.push(status) });
      vendor.updater.emit("update-available", { version: "1.2.3", files: [{ size: 100 }] });
      await reading.promise;
      if (phase === "progress") vendor.updater.emit("download-progress", { percent: 90, transferred: 90, total: 100 });
      if (phase === "ready") vendor.updater.emit("update-downloaded", { version: "1.2.3" });
      if (phase === "error") vendor.updater.emit("error", new Error("download failed"));
      const latest = statuses.at(-1);
      lookup.resolve(cached ? '{"version":"1.2.3"}' : "{}");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(statuses.at(-1)).toEqual(latest);
      expect(vendor.updater.downloadUpdate).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      vendor.updater.removeAllListeners();
      vi.unstubAllGlobals();
    }
  });

  it("keeps real network and integrity failures visible, with short safe messages", () => {
    for (const code of ["ENOTFOUND", "ETIMEDOUT", "ERR_UPDATER_CHECKSUM_MISMATCH", "ERR_UPDATER_LATEST_VERSION_NOT_FOUND"]) {
      const status = updateErrorStatus(Object.assign(new Error("internal URL and stack\nHeaders: sensitive diagnostic data"), { code }), "win32");
      expect(status.phase).toBe("error");
      expect("message" in status && status.message).not.toMatch(/Headers|internal URL|sensitive/);
    }
  });

  it("does not mistake a missing macOS feed or a generic 404 for unpublished Windows updates", () => {
    const missing = Object.assign(new Error("Cannot find latest-mac.yml in the latest release artifacts: 404"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" });
    expect(updateErrorStatus(missing, "win32").phase).toBe("error");
    expect(updateErrorStatus(missing, "darwin").phase).toBe("error");
    expect(updateErrorStatus(Object.assign(new Error("Cannot find latest.yml"), { code: "HTTP_404" }), "win32").phase).toBe("error");
  });
  it("reports the missing Windows feed quietly without leaking a stack/headers into IPC", () => {
    const statuses: UpdateStatus[] = [];
    const updater = new ElectronUpdater();
    updater.start({ onStatus: (status) => statuses.push(status) });
    vendor.updater.emit("error", Object.assign(new Error('Cannot find latest.yml in the latest release artifacts: HttpError: 404. Headers: {"x-request-id":"large"}\n at createHttpError'), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" }));
    const status = statuses.at(-1)!;
    expect(status.phase).toBe(process.platform === "win32" ? "unavailable" : "error");
    expect("message" in status && status.message).not.toMatch(/Headers|createHttpError|HttpError|x-request-id/);
    vendor.updater.removeAllListeners();
  });
});


it.each(["win32", "darwin"])("only treats proven %s preparation failures as safe to resume", platform => {
  vi.stubGlobal("process", { ...process, platform });
  const updater = new ElectronUpdater();
  expect(() => updater.quitAndInstall()).not.toThrow();
  vi.mocked(vendor.updater.quitAndInstall).mockImplementationOnce(() => { vendor.updater.emit("error", new Error("installer preparation failed")); });
  if (platform === "darwin") expect(() => updater.quitAndInstall()).not.toThrow();
  else expect(() => updater.quitAndInstall()).toThrow("installer preparation failed");
  expect(vendor.updater.listenerCount("error")).toBe(0);
  vi.unstubAllGlobals();
});
