import type { Settings } from "electron";

/** Windows needs the actual installed executable and explicit hidden-start arguments. */
export function loginItemSettings(
  enabled: boolean,
  platform: string,
  executable: string,
  name: string,
): Settings {
  return platform === "win32"
    ? { openAtLogin: enabled, path: executable, args: ["--hidden"], name }
    : { openAtLogin: enabled, openAsHidden: true };
}
