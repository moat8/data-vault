/** Validate before URL normalization can erase traversal or reinterpret an authority. */
export function validatedTelegramFilePath(path: unknown): string {
  if (typeof path !== "string" || path.length > 2048 || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path) ||
      path.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error("Telegram file path is not admitted");
  }
  return path;
}
