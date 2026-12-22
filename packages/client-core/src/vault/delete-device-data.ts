import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { LocalVault } from "../types.js";
import { checkContained, guidePath } from "./instructions.js";
import { safeRelativePath, statePath } from "./paths.js";
import { emptyState, saveState } from "./state.js";

async function readJson(root: string, relative: string): Promise<unknown | undefined> {
  await checkContained(root, relative);
  try { return JSON.parse(await fsp.readFile(path.join(root, relative), "utf8")) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Called only for the explicit cleanup refusal, under the Local Vault operation lock. */
export async function deleteDeviceData(vault: LocalVault, signal?: AbortSignal): Promise<void> {
  const raw = await readJson(vault.path, ".moat8/state.json");
  // A corrupt index cannot prove ownership: keep it for repair rather than claiming success.
  const files = raw === undefined ? {} : z.object({files: z.record(z.string(), z.unknown())}).parse(raw).files;
  const owned = await readJson(vault.path, ".moat8/instructions-owned.json");
  const guides = owned === undefined ? [] : z.array(z.string().refine(guidePath)).max(4096).parse(owned);
  const targets = [...new Set([...Object.keys(files), ...guides.map(value => value.split("/").join(path.sep))])];
  for (const relative of targets) {
    signal?.throwIfAborted();
    if (safeRelativePath(relative) !== relative || path.isAbsolute(relative)) throw new Error("Unsafe tracked cleanup path");
    await checkContained(vault.path, relative);
    // Historical nested Local Vaults can still exist; their files belong to a different Device.
    const parts = relative.split(path.sep);
    for (let index = 1; index < parts.length; index++) {
      const claim = path.join(...parts.slice(0, index), ".moat8", "owner.json");
      await checkContained(vault.path, claim);
      try {
        await fsp.lstat(path.join(vault.path, claim));
        throw new Error("Cleanup path enters another Local Vault");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    try { await fsp.unlink(path.join(vault.path, relative)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  // Retain both ownership journals until every unlink succeeds, so a failure/restart is retryable.
  for (const cache of ["instructions.json", "instructions-owned.json", "sync-status.json"]) {
    const relative = `.moat8/${cache}`;
    await checkContained(vault.path, relative);
    await fsp.rm(path.join(vault.path, relative), {force: true});
  }
  await checkContained(vault.path, path.relative(vault.path, statePath(vault.path)));
  await saveState(vault.path, emptyState());
}
