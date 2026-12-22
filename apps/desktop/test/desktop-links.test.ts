import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { installDesktopLinks } from "../src/main/desktop-links.js";

const URL = "moat8vault-dev://enroll?code=M8-AAAA-BBBB-CCCC";
function fixture(platform = "win32", argv: string[] = [], primary = true) {
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: vi.fn(() => primary),
    quit: vi.fn(),
  });
  const receive = vi.fn();
  const activate = vi.fn();
  const started = installDesktopLinks({ app, platform, argv, scheme: "moat8vault-dev", receive, activate });
  return { app, receive, activate, started };
}

describe("Windows browser-to-desktop hand-back", () => {
  it("delivers a cold-start URL with its arrival time", () => {
    const before = Date.now();
    const f = fixture("win32", ["Moat8.exe", URL]);
    expect(f.started).toBe(true);
    expect(f.receive).toHaveBeenCalledWith(URL, expect.any(Number));
    expect(f.receive.mock.calls[0]![1]).toBeGreaterThanOrEqual(before);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledOnce();
  });
  it("hands a second launch to the running app, rather than a second profile writer", () => {
    const f = fixture();
    f.app.emit("second-instance", {}, ["Moat8.exe", URL], "C:/");
    expect(f.receive).toHaveBeenCalledWith(URL, expect.any(Number));
    expect(f.activate).not.toHaveBeenCalled();
  });
  it("brings the existing window back on a normal second launch", () => {
    const f = fixture();
    f.app.emit("second-instance", {}, ["Moat8.exe"], "C:/");
    expect(f.activate).toHaveBeenCalledOnce();
    expect(f.receive).not.toHaveBeenCalled();
  });
  it("quits the secondary instance before it opens configuration or logs", () => {
    const f = fixture("win32", ["Moat8.exe", URL], false);
    expect(f.started).toBe(false);
    expect(f.app.quit).toHaveBeenCalledOnce();
    expect(f.receive).not.toHaveBeenCalled();
    expect(f.app.listenerCount("second-instance")).toBe(0);
  });
  it.each([
    "moat8vault://enroll?code=M8-AAAA-BBBB-CCCC",
    "--moat8vault-dev://enroll?code=M8-AAAA-BBBB-CCCC",
    "moat8vault-dev://enroll?code=invalid",
    "https://example.test/?code=M8-AAAA-BBBB-CCCC",
  ])("does not accept another Flavor, argument, or malformed link: %s", (url) => {
    const f = fixture("win32", ["Moat8.exe", url]);
    expect(f.receive).not.toHaveBeenCalled();
  });
  it("retains macOS open-url delivery without taking a Windows instance lock", () => {
    const f = fixture("darwin");
    const event = { preventDefault: vi.fn() };
    f.app.emit("open-url", event, URL);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(f.receive).toHaveBeenCalledWith(URL, expect.any(Number));
    expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });
});
