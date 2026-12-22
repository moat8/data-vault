import { describe, expect, it } from "vitest";
import { loginItemSettings } from "../src/main/login-item.js";
import { trayAsset } from "../src/main/tray-asset.js";
import { platformWords } from "../src/renderer/platform-words.js";
import { cardText } from "../src/renderer/vaults/card-text.js";
import { shortPath } from "../src/renderer/format.js";

describe("Windows uses the same shell with OS-specific configuration", () => {
  it("registers the installed executable, including spaces, with a hidden login start", () => {
    expect(loginItemSettings(true, "win32", "C:\\Users\\QA\\AppData\\Local\\Moat8\\Moat8.exe", "Moat8 Data Vault Dev"))
      .toEqual({ openAtLogin: true, path: "C:\\Users\\QA\\AppData\\Local\\Moat8\\Moat8.exe", args: ["--hidden"], name: "Moat8 Data Vault Dev" });
  });

  it("disables the same login entry instead of using a different path or arguments", () => {
    const enabled = loginItemSettings(true, "win32", "C:\\App\\Moat8.exe", "Moat8");
    expect(loginItemSettings(false, "win32", "C:\\App\\Moat8.exe", "Moat8"))
      .toEqual({ ...enabled, openAtLogin: false });
  });

  it("leaves macOS login settings unchanged", () => {
    expect(loginItemSettings(true, "darwin", "/Applications/Moat8.app/Contents/MacOS/Moat8", "Moat8"))
      .toEqual({ openAtLogin: true, openAsHidden: true });
  });

  it("never asks Windows to tint a macOS template tray icon", () => {
    expect(trayAsset("prod", true, "win32")).toEqual({ file: "tray-dev.png", template: false });
    expect(trayAsset("dev", true, "win32")).toEqual({ file: "tray-dev.png", template: false });
    expect(trayAsset("prod", true, "darwin")).toEqual({ file: "tray.png", template: true });
  });

  it("uses Explorer and system tray nouns without changing macOS copy", () => {
    expect(platformWords("win32")).toEqual({ machine: "computer", fileManager: "File Explorer", tray: "system tray" });
    expect(platformWords("darwin")).toEqual({ machine: "Mac", fileManager: "Finder", tray: "menu bar" });
    expect(cardText("degraded", "win32").sentence).toBe("This server can't push updates, so this computer checks on a timer.");
    expect(cardText("degraded", "darwin").sentence).toBe("This server can't push updates, so this Mac checks on a timer.");
  });

  it("shortens a Windows path to its final two folders using backslashes", () => {
    expect(shortPath("C:\\Users\\qa\\Documents\\Moat8Vault-Dev\\personal"))
      .toBe("…\\Moat8Vault-Dev\\personal");
  });

});
