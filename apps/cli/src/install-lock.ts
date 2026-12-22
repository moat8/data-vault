import fsp from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "@moat8/client-core";
import type { Flavor } from "./flavor.js";
import { configDir } from "./paths.js";

/** Config and token read/modify/write operations share one install-wide lock. */
export async function withInstallLock<T>(flavor: Flavor, fn: () => Promise<T>): Promise<T> {
  const directory = configDir(flavor);
  await fsp.mkdir(directory, { recursive: true });
  const result = await withFileLock(path.join(directory, "install.lock"), fn);
  if (!result.acquired) throw new Error("another CLI process is changing this install — try again");
  return result.value;
}
