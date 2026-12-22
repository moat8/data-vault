/** Existing copy, with only the OS-specific nouns changed; no new screens or actions. */
export function platformWords(platform: string) {
  return {
    machine: platform === "darwin" ? "Mac" : "computer",
    fileManager: platform === "darwin" ? "Finder" : platform === "win32" ? "File Explorer" : "file manager",
    tray: platform === "darwin" ? "menu bar" : "system tray",
  };
}
