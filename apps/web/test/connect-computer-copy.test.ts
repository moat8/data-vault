import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.js";
import { connectAppCopy } from "../src/screens/connect-app-copy.js";
describe("shared desktop connect wording", () => {
  it("does not call a Windows computer a Mac at any stage", () => {
    const wording = connectAppCopy("win32", "Win32");
    expect(wording.title).toBe("Connect this computer");
    expect(wording.defaultName).toBe("My computer");
    expect(wording.signInTitle).toBe("Sign in to connect this computer");
    expect(wording.connectedLine).toContain("This computer");
    expect(wording.connectedNoSourceLine).toContain("This computer");
    expect(copy.connectApp.lede).toContain("Each computer needs its own single-use setup code.");
  });
  it("retains Mac wording at each stage on macOS", () => {
    const wording = connectAppCopy("darwin", "Win32");
    expect(wording.title).toBe("Connect this Mac");
    expect(wording.defaultName).toBe("My Mac");
    expect(wording.signInTitle).toBe("Sign in to connect this Mac");
    expect(wording.connectedLine).toContain("This Mac is linked");
    expect(wording.connectedNoSourceLine).toContain("This Mac is linked");
  });
  it("uses the reported Windows OS even if the browser reports Mac", () => {
    expect(connectAppCopy("win32", "MacIntel").title).toBe("Connect this computer");
  });
  it("keeps older Mac links and sign-in returns working without a platform query", () => {
    expect(connectAppCopy(undefined, "MacIntel").title).toBe("Connect this Mac");
    expect(connectAppCopy(undefined, "MacIntel").signInTitle).toBe("Sign in to connect this Mac");
    expect(connectAppCopy(undefined, "Win32").title).toBe("Connect this computer");
  });
});
