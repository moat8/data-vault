import type { UpdateStatus } from "./updater.js";

/** Vendor errors are diagnostic data, never user-facing copy or IPC payloads. */
export function updateErrorStatus(error: Error & { code?: string }, platform = process.platform): UpdateStatus {
  if (platform === "win32" && error.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" &&
      /^Cannot find (?:latest|dev)\.yml in the latest release artifacts/.test(error.message)) {
    return { phase: "unavailable", message: "Windows updates are not published in this release channel yet. You can keep using this version." };
  }
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ERR_(?:INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION)/.test(`${error.code ?? ""} ${error.message}`)) {
    return { phase: "error", message: "Cannot reach the update service. Check your connection and try again. Details are in Logs." };
  }
  return { phase: "error", message: "The update service is unavailable. Try again later. Details are in Logs." };
}
