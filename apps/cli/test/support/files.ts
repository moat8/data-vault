import { readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** `apps/cli/package.json`'s version — the one place the CLI's version is written. */
export const PACKAGE_VERSION = (
  JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as {
    version: string;
  }
).version;

export async function exists(target: string): Promise<boolean> {
  try {
    await fsp.stat(target);
    return true;
  } catch {
    return false;
  }
}
