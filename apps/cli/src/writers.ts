import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { type ConnectedVault, loadInstallConfig, withFileLock } from "@moat8/client-core";
import type { CliContext } from "./context.js";
import { configDir, configFile } from "./paths.js";

// Outside the disposable tree: deleting a Vault must not delete its writers' coordination.
function writerPaths(context: CliContext, localPath: string) {
  const key = crypto.createHash("sha256").update(path.resolve(localPath)).digest("hex");
  const directory = path.join(configDir(context.build.flavor), "writers", key);
  return { directory, gate: `${directory}.gate` };
}

export function sameVault(a: ConnectedVault, b: ConnectedVault): boolean {
  return a.label === b.label && a.vaultId === b.vaultId && a.localPath === b.localPath && a.tokenRef === b.tokenRef;
}

/** Serialize writer registration with removal; never hold this gate while draining watch. */
export async function withWriterGate<T>(context: CliContext, localPath: string, fn: () => Promise<T>): Promise<T> {
  const { directory, gate } = writerPaths(context, localPath);
  await fsp.mkdir(path.dirname(directory), { recursive: true });
  const result = await withFileLock(gate, fn);
  if (!result.acquired) throw new Error("Vault membership is being changed by another CLI process — try again");
  return result.value;
}

/** A lease covers claims, writes and the gaps between pulses, until awaited disconnect/stop. */
export async function registerWriter(
  context: CliContext,
  localPath: string,
  expected?: ConnectedVault,
): Promise<() => Promise<void>> {
  return withWriterGate(context, localPath, async () => {
    if (expected) {
      const current = await loadInstallConfig(configFile(context.build.flavor), { strictVaults: true });
      if (current?.installId !== context.config.installId || current.baseUrl !== context.config.baseUrl ||
          !current.vaults.some(v => sameVault(v, expected))) {
        throw new Error(`Vault "${expected.label}" is no longer connected — retry with the current config`);
      }
    }
    const { directory } = writerPaths(context, localPath);
    await fsp.mkdir(directory, { recursive: true });
    const marker = path.join(directory, crypto.randomUUID());
    let release = () => {};
    const untilReleased = new Promise<void>(resolve => { release = resolve; });
    let ready = () => {};
    const acquired = new Promise<void>(resolve => { ready = resolve; });
    const held = withFileLock(marker, async () => { ready(); await untilReleased; });
    // A failed registration must not leave a waiter or an unhandled rejection behind.
    await Promise.race([acquired, held.then(() => { throw new Error("Could not register Vault writer"); })]);
    return async () => {
      release();
      await held;
      await fsp.rm(marker, { force: true });
    };
  });
}

/** Called under the registration gate, after publishing removal. A one-shot sync may refuse it. */
export async function waitForWriters(context: CliContext, localPath: string): Promise<void> {
  const { directory } = writerPaths(context, localPath);
  const deadline = Date.now() + 10_000;
  for (;;) {
    let busy = false;
    for (const name of await fsp.readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })) {
      if (name.endsWith(".lock")) continue;
      const marker = path.join(directory, name);
      const result = await withFileLock(marker, async () => undefined);
      if (!result.acquired) busy = true;
      else await fsp.rm(marker, { force: true });
    }
    if (!busy) return;
    if (Date.now() >= deadline) throw new Error("Cannot confirm Vault writers have stopped; no files were deleted. Stop other CLI processes and retry.");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
