import fsp from "node:fs/promises";
import lockfile from "proper-lockfile";
import { VaultLockBusyError } from "../errors.js";
import { lockPath, stateDir } from "./paths.js";

/**
 * The runtime half: one Sync pass at a time per Local Vault folder.
 *
 * The ownership claim stops two *installs* from adopting the same folder; this lock stops
 * two *processes* of the same install (a `moat8 sync` run while `moat8 watch` is up) from
 * writing the tree concurrently. A syncer that cannot get the lock **skips** — waiting
 * would just queue up redundant passes of work another process is already doing.
 *
 * `proper-lockfile` is used rather than a hand-rolled marker because the hard part is
 * staleness: a lock held by a process that was killed must expire. It refreshes the lock's
 * mtime while held, so a long sync is never mistaken for a dead one.
 */

/** Held locks are refreshed every `UPDATE_MS`; unrefreshed for `STALE_MS` means dead. */
const STALE_MS = 30_000;
const UPDATE_MS = 10_000;

export interface FileLockOptions {
  /** Called if the lock is lost while held (disk unmounted, folder deleted under us). */
  onCompromised?: (error: Error) => void;
  staleMs?: number;
}

export type VaultLockOptions = FileLockOptions;

/**
 * Run `fn` holding this Local Vault's exclusive lock.
 *
 * @throws {VaultLockBusyError} when another syncer holds it — the caller should skip.
 */
export async function withVaultLock<T>(
  localPath: string,
  fn: () => Promise<T>,
  options: VaultLockOptions = {},
): Promise<T> {
  for (const target of [stateDir(localPath), lockPath(localPath)]) {
    try {
      if ((await fsp.lstat(target)).isSymbolicLink()) throw new Error("Local Vault private state crosses a symlink");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await fsp.mkdir(stateDir(localPath), { recursive: true });
  const outcome = await withFileLock(lockPath(localPath), fn, options);
  if (!outcome.acquired) throw new VaultLockBusyError(localPath);
  return outcome.value;
}

/**
 * Run `fn` holding an exclusive lock on `file` — the Vault lock's mechanism, for any marker file.
 * The CLI's updater guards its binary swap with one.
 *
 * Same semantics as the Vault lock: never waits (`retries: 0`) — somebody else holding it means
 * "skip this time", which is answered as `{ acquired: false }` rather than thrown — and a lock left
 * by a process that died goes stale and is reclaimed. The marker's directory must exist.
 */
export async function withFileLock<T>(
  file: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  // proper-lockfile locks an existing path, so ensure the marker file is there.
  await fsp.writeFile(file, "", { flag: "a" });

  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(file, {
      stale: options.staleMs ?? STALE_MS,
      update: UPDATE_MS,
      retries: 0,
      realpath: false,
      onCompromised: (error) => {
        // Default behaviour is to throw asynchronously and kill the process; a holder that
        // loses its lock should fail loudly but locally instead.
        options.onCompromised?.(error);
      },
    });
  } catch (error) {
    if (isLockedError(error)) return { acquired: false };
    throw error;
  }

  try {
    return { acquired: true, value: await fn() };
  } finally {
    await release().catch(() => undefined);
  }
}

/** Whether another process currently holds this Local Vault's lock. */
export async function isVaultLocked(localPath: string): Promise<boolean> {
  try {
    return await lockfile.check(lockPath(localPath), { stale: STALE_MS, realpath: false });
  } catch {
    return false;
  }
}

function isLockedError(error: unknown): boolean {
  return Boolean(error) && (error as { code?: string }).code === "ELOCKED";
}
