import fsp from "node:fs/promises";
import path from "node:path";
import type { VaultBackend } from "../backend/port.js";
import { AccountAccessSuspendedError, BackendError, FatalBackendError } from "../errors.js";
import { type Clock, type EventSink, silentSink, systemClock } from "../runtime.js";
import type { LocalVault, ManifestLine, ManifestPage } from "../types.js";
import { writeFileAtomic } from "../vault/atomic.js";
import { safeRelativePath } from "../vault/paths.js";
import { type VaultState, loadState, saveState } from "../vault/state.js";
import { mapWithConcurrency } from "./concurrency.js";

/**
 * One Sync pass: diff the Manifest against local state, download what changed, drop what left.
 *
 * **A pass decides nothing about repair.** It collects the paths whose bytes it could not get and
 * hands them up; `syncWithVerification` reports them to the server, which prices them and answers
 * per path. The client keeps **no per-file bookkeeping at all** — no signatures, no
 * `retryAt`, no timers — which is rule 3 of that section, and the reason the pending record that
 * used to live here is gone rather than renamed.
 *
 * Sync itself never touches a Source.
 */

export const DEFAULT_CONCURRENCY = 12;
export const MAX_CONCURRENCY = 32;

const PROGRESS_INTERVAL_MS = 15 * 1000;
const STATE_FLUSH_INTERVAL_MS = 2000;

/** A cleanup is *destructive* — and so needs confirming — at this many files **and** this share. */
const MASS_DELETION_MIN_FILES = 50;
const MASS_DELETION_SHARE = 0.5;

export interface SyncResult {
  /** Manifest lines the server listed. */
  listed: number;
  downloaded: number;
  deleted: number;
  skipped: number;
  /**
   * The paths whose bytes this pass could not get — absent from the Delivery Buffer, or no longer
   * in the Manifest by the time we asked. This is the list the repair step reports to the server,
   * and it is the only thing a pass remembers about a miss.
   */
  missing: string[];
  /** Files this server will never deliver. Nothing is remembered about them. */
  tooLarge: number;
  failed: number;
  /** Failures that another pass could plausibly fix — a transport fault, not a Buffer miss. */
  repairableFailed: number;
  /** Manifest lines refused as unsafe local paths. */
  rejected: number;
  manifestVersion: string | null;
  /** True when the safety floor held back a destructive cleanup. */
  cleanupSkipped: boolean;
  aborted: boolean;
}

export interface SyncOnceOptions {
  concurrency?: number;
  onEvent?: EventSink;
  clock?: Clock;
  signal?: AbortSignal;
}

interface PlannedDownload {
  line: ManifestLine;
  relative: string;
}

export async function syncOnce(
  backend: VaultBackend,
  vault: LocalVault,
  options: SyncOnceOptions = {},
): Promise<SyncResult> {
  const pass = await stageSyncOnce(backend, vault, options);
  return pass.complete();
}

/** Verification keeps cleanup and completion pending until all protected requests finish. */
export interface StagedSync {
  result: SyncResult;
  complete(gone?: readonly string[]): Promise<SyncResult>;
}

export async function stageSyncOnce(
  backend: VaultBackend,
  vault: LocalVault,
  options: SyncOnceOptions = {},
): Promise<StagedSync> {
  const emit = options.onEvent ?? silentSink;
  const clock = options.clock ?? systemClock;
  const signal = options.signal;
  const concurrency = clampConcurrency(options.concurrency);

  const { items: manifest, manifestVersion } = await fetchWholeManifest(backend, signal, emit, clock);
  const state = await loadState(vault.path);
  const startedAt = clock.now();

  const result: SyncResult = {
    listed: manifest.length,
    downloaded: 0,
    deleted: 0,
    skipped: 0,
    missing: [],
    tooLarge: 0,
    failed: 0,
    repairableFailed: 0,
    rejected: 0,
    manifestVersion,
    cleanupSkipped: false,
    aborted: false,
  };

  const seen = new Set<string>();
  const downloads: PlannedDownload[] = [];

  for (const line of manifest) {
    const relative = safeRelativePath(line.path);
    if (!relative) {
      result.rejected += 1;
      emit({ type: "file:rejected", path: line.path, reason: "unsafe path" });
      continue;
    }

    seen.add(relative);
    const known = state.files[relative];
    // An empty hash is a server that did not tell us this file's content identity, and a file we
    // cannot identify cannot be assumed unchanged.
    if (known && line.contentHash !== "" && known.contentHash === line.contentHash) {
      result.skipped += 1;
      continue;
    }

    downloads.push({ line, relative });
  }

  emit({
    type: "sync:start",
    listed: manifest.length,
    toCheck: downloads.length,
    unchanged: result.skipped,
  });

  let checked = 0;
  let lastProgressAt = clock.now();
  let lastFlushAt = clock.now();

  const flushState = async (force = false): Promise<void> => {
    if (!force && clock.now() - lastFlushAt < STATE_FLUSH_INTERVAL_MS) return;
    lastFlushAt = clock.now();
    await saveState(vault.path, state);
  };

  // A refusal no retry can fix is not one file's problem — it is the whole Vault's. Recording it
  // and skipping the rest stops a `401` from becoming ten thousand identical failures before the
  // pass is allowed to report the one fact that matters.
  let refusal: FatalBackendError | AccountAccessSuspendedError | null = null;

  await mapWithConcurrency(
    downloads,
    concurrency,
    async ({ line, relative }) => {
      if (refusal) return;
      const startedAt = clock.now();
      try {
        const download = await backend.downloadFile(line.path, { signal });

        if (download.outcome === "missing" || download.outcome === "gone") {
          // Both are "we could not get the bytes", and both are the server's to explain: it is the
          // party that knows whether the object can be prepared or has left the Manifest for good.
          result.missing.push(line.path);
          emit({ type: "file:missing", path: relative });
          return;
        }

        if (download.outcome === "too-large") {
          // Deliberately not remembered and deliberately not reported to `prepare`: preparing it
          // would produce nothing, and the cost of finding out again is one request per pass.
          result.tooLarge += 1;
          emit({
            type: "file:too-large",
            path: relative,
            sizeBytes: line.sizeBytes,
            limitBytes: download.limitBytes,
          });
          return;
        }

        // Count on the way past rather than stat-ing afterwards: one pass, and it is the bytes
        // that actually reached the file, not what the filesystem reports about it later.
        const counter = { bytes: 0 };
        await writeFileAtomic(path.join(vault.path, relative), countBytes(download.stream, counter));
        state.files[relative] = { contentHash: line.contentHash, size: line.sizeBytes };
        result.downloaded += 1;
        emit({
          type: "file:updated",
          path: relative,
          bytes: counter.bytes,
          durationMs: clock.now() - startedAt,
        });
        reportSizeMismatch(emit, relative, counter.bytes, line.sizeBytes, download.contentLength);
        await flushState();
      } catch (error) {
        if (error instanceof FatalBackendError || error instanceof AccountAccessSuspendedError) {
          refusal ??= error;
          return;
        }
        // **A stop is not a failure.** Whatever the download threw once the signal aborted is the
        // stop arriving — counting it would put a failed file in the delivery report and a line in
        // front of a person for a Device that was simply told to stop.
        if (signal?.aborted) return;
        result.failed += 1;
        if (error instanceof BackendError && error.retryable) result.repairableFailed += 1;
        emit({ type: "file:failed", path: relative, message: describe(error) });
      } finally {
        checked += 1;
        if (clock.now() - lastProgressAt >= PROGRESS_INTERVAL_MS) {
          lastProgressAt = clock.now();
          emit({
            type: "sync:progress",
            checked,
            toCheck: downloads.length,
            downloaded: result.downloaded,
            missing: result.missing.length,
            failed: result.failed,
          });
        }
      }
    },
    { signal },
  );

  // A staged pass can still be refused during repair; retain earlier pending work until commit.
  state.missing = [...new Set([...state.missing, ...result.missing])];

  if (refusal) {
    // Nothing is cleaned up on the way out: the pass never finished listing what is real, so its
    // seen-set is not evidence and the floor must not be handed one.
    await saveState(vault.path, state);
    throw refusal;
  }

  if (signal?.aborted) {
    result.aborted = true;
    await saveState(vault.path, state);
    return { result, complete: async () => result };
  }

  await saveState(vault.path, state);
  return {
    result,
    async complete(gone = []) {
      if (signal?.aborted) {
        result.aborted = true;
        return result;
      }
      const removed = new Set<string>();
      for (const serverPath of gone) {
        const relative = safeRelativePath(serverPath);
        if (!relative || seen.has(relative)) continue;
        emit({ type: "file:gone", path: relative });
        await removeLocally(vault, state, relative, result, emit);
        removed.add(serverPath);
      }
      state.missing = result.missing.filter((serverPath) => !removed.has(serverPath));
      await applyCleanup(vault, state, seen, manifest.length, manifestVersion, result, emit);
      state.manifestVersion = manifestVersion;
      state.lastSyncAt = new Date(clock.now()).toISOString();
      await saveState(vault.path, state);
      if (signal?.aborted) result.aborted = true;
      else emit({ type: "sync:done", result, durationMs: clock.now() - startedAt });
      return result;
    },
  };
}

/**
 * Delete local files that are no longer in the Manifest — behind two floors of different kinds.
 *
 * The vault folder is fully managed, so "the manifest no longer lists it" means "delete it". That
 * makes a truncated or empty manifest catastrophic: it would read as an instruction to
 * wipe the user's data. **Deletion now flows entirely through here** — the prototype announced a
 * removal with a tombstone, the new server has none, and absence from the listing is the only
 * signal there is. That is what turns this from a backstop into the thing standing
 * between a bad manifest and somebody's folder.
 *
 * 1. `"0"` is a Vault the server has not finished
 *    writing yet, and `null` is a server that names no version. Neither is evidence of anything,
 *    and no number of passes turns them into evidence.
 * 2. **A destructive cleanup is confirmed once.** An empty listing, or a mass deletion (at least
 *    {@link MASS_DELETION_MIN_FILES} files and half the Vault), is recorded and applied on the next
 *    pass that repeats it at the same or a newer version. This used to be a *permanent* refusal,
 *    which the new server turns into a bug: disconnecting a Connection legitimately deletes 100 %
 *    of a single-Connection Vault, and the old rule would never let that converge. A truncated
 *    Manifest does not survive two passes at a stable version; a real disconnect converges in two.
 */
async function applyCleanup(
  vault: LocalVault,
  state: VaultState,
  seen: Set<string>,
  listed: number,
  manifestVersion: string | null,
  result: SyncResult,
  emit: EventSink,
): Promise<void> {
  const tracked = Object.keys(state.files);
  const stale = tracked.filter((relative) => !seen.has(relative));
  if (stale.length === 0) {
    // Nothing is owed any more, so a deferral left over from an earlier pass must not survive to
    // wave the *next* deletion through unconfirmed.
    state.cleanupDeferred = null;
    return;
  }

  const refuse = (reason: "never-reconciled" | "unconfirmed"): void => {
    result.cleanupSkipped = true;
    emit({ type: "sync:cleanup-skipped", stale: stale.length, tracked: tracked.length, reason });
  };

  if (manifestVersion === null || manifestVersion.trim() === "" || manifestVersion.trim() === "0") {
    state.cleanupDeferred = null;
    refuse("never-reconciled");
    return;
  }

  const destructive =
    listed === 0 ||
    (stale.length >= MASS_DELETION_MIN_FILES && stale.length >= tracked.length * MASS_DELETION_SHARE);
  if (destructive && !confirms(state.cleanupDeferred, stale.length, manifestVersion)) {
    state.cleanupDeferred = { stale: stale.length, manifestVersion };
    refuse("unconfirmed");
    return;
  }

  state.cleanupDeferred = null;
  for (const relative of stale) {
    await removeLocally(vault, state, relative, result, emit);
  }
}

/**
 * Does this pass confirm the deletion the last one deferred?
 *
 * Only if it is the **same claim** — the same number of stale files — made at a version that has
 * not gone backwards. A different count is a different claim and gets its own pass; a version that
 * moved *forward* still confirms, because a Manifest that keeps changing while saying the same
 * files are gone is a Manifest that means it.
 */
function confirms(
  deferred: VaultState["cleanupDeferred"],
  stale: number,
  manifestVersion: string,
): boolean {
  if (!deferred || deferred.stale !== stale) return false;
  const now = asCounter(manifestVersion);
  const then = asCounter(deferred.manifestVersion);
  if (now === null || then === null) return manifestVersion === deferred.manifestVersion;
  return now >= then;
}

/** A Manifest version as the counter it is, or `null` for a server that spells one some other way. */
function asCounter(value: string): bigint | null {
  return /^\d+$/.test(value.trim()) ? BigInt(value.trim()) : null;
}

/**
 * Take one file off the disk and out of local state.
 *
 * Shared by cleanup and by the repair step's `gone`, so a deletion looks the same however it was
 * decided — and so there is exactly one place that can fail to keep the two in step.
 */
export async function removeLocally(
  vault: LocalVault,
  state: VaultState,
  relative: string,
  result: SyncResult,
  emit: EventSink,
): Promise<void> {
  try {
    await fsp.unlink(path.join(vault.path, relative));
    result.deleted += 1;
    emit({ type: "file:removed", path: relative });
  } catch (error) {
    // Usually already gone — the local tree just agrees with the manifest sooner. But a
    // permission error looks identical from here and leaves a file the Vault thinks it
    // deleted, so the reason is worth saying out loud rather than swallowing.
    emit({ type: "file:remove-failed", path: relative, message: describe(error) });
  }
  delete state.files[relative];
  await removeEmptyParents(vault.path, relative, emit);
}

/**
 * Walk up from a removed file's folder, removing each one the removal left empty, up to (never
 * including) the Vault root.
 *
 * No listing: `rmdir` on a non-empty folder is refused by the filesystem itself, so a folder
 * holding a person's own file, `.DS_Store`, or a Vault state file simply stops the climb there —
 * and so does every folder above it.
 *
 * `relative` always comes from {@link safeRelativePath}, which already strips `..` and any
 * leading separator — so walking up with `path.dirname` can only ever bottom out at `"."`, one
 * step below the Vault root, and never needs to check for stepping outside it.
 */
async function removeEmptyParents(vaultPath: string, relative: string, emit: EventSink): Promise<void> {
  let dir = path.dirname(relative);
  while (dir !== ".") {
    try {
      await fsp.rmdir(path.join(vaultPath, dir));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOTEMPTY: not empty. ENOENT: someone already took it away. EEXIST: the same "not
      // empty" refusal, spelled the way `rmdir` reports it on some Windows/libuv versions.
      // Either way the climb ends here, quietly.
      if (code === "ENOTEMPTY" || code === "ENOENT" || code === "EEXIST") return;
      emit({ type: "file:remove-failed", path: dir, message: describe(error) });
      return;
    }
    dir = path.dirname(dir);
  }
}

/**
 * Read the whole Manifest, page by page, **without naming a page size.**
 *
 * The client used to ask for exactly the server's maximum, and the server refuses an over-large
 * `limit` rather than clamping it — so one lowered ceiling would have bricked every shipped
 * install. Taking the server's default costs a request or two and cannot be wrong.
 */
async function fetchWholeManifest(
  backend: VaultBackend,
  signal: AbortSignal | undefined,
  emit: EventSink,
  clock: Clock,
): Promise<{ items: ManifestLine[]; manifestVersion: string | null }> {
  const items: ManifestLine[] = [];
  let cursor: string | undefined;
  // Take the version from the *first* page: if the Vault changes mid-pagination we would
  // rather record the older version and be told "behind" again than claim to be current.
  let manifestVersion: string | null = null;
  let firstPage = true;
  let page = 0;

  while (!signal?.aborted) {
    const startedAt = clock.now();
    let result: ManifestPage;
    try {
      result = await backend.fetchManifest({ cursor }, { signal });
    } catch (error) {
      // A stop that lands on a page ends the listing exactly as one landing between pages does:
      // the pass comes back `aborted`, and an aborted pass never hands its partial listing to
      // the deletion floor.
      if (signal?.aborted) break;
      throw error;
    }
    if (firstPage) {
      manifestVersion = result.manifestVersion;
      firstPage = false;
    }
    items.push(...result.items);
    page += 1;
    // Paging happens before `sync:start`, so without this a slow or enormous manifest looks
    // like a sync that simply never began.
    emit({
      type: "manifest:page",
      page,
      items: result.items.length,
      total: items.length,
      hasMore: Boolean(result.nextCursor),
      durationMs: clock.now() - startedAt,
    });
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }

  return { items, manifestVersion };
}

function clampConcurrency(value: number | undefined): number {
  if (!value || !Number.isFinite(value)) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(Math.floor(value), MAX_CONCURRENCY));
}

/** Pass a download through unchanged while tallying what went by. */
async function* countBytes(
  stream: AsyncIterable<Uint8Array>,
  counter: { bytes: number },
): AsyncIterable<Uint8Array> {
  for await (const chunk of stream) {
    counter.bytes += chunk.byteLength;
    yield chunk;
  }
}

/**
 * Say so when the bytes we wrote disagree with what we were promised.
 *
 * `content-length` is checked first because it describes *this* response; the manifest's
 * `sizeBytes` describes what the Vault believes and can legitimately lag a re-export. Either
 * way the file is still accepted — the local tree already matches what the server served, and
 * refusing it would strand the Vault. This is the signal that something upstream is wrong
 * (a truncated payload, an error page served as content, a half-materialized export), and it
 * is the only place in a pass that would ever mention it.
 */
function reportSizeMismatch(
  emit: EventSink,
  relative: string,
  actualBytes: number,
  manifestBytes: number,
  contentLength: number | null,
): void {
  if (contentLength !== null && contentLength !== actualBytes) {
    emit({
      type: "file:size-mismatch",
      path: relative,
      expectedBytes: contentLength,
      actualBytes,
      source: "content-length",
    });
    return;
  }
  // A zero in the manifest is not a promise of an empty file — it is what a server that does not
  // report sizes translates down to, and flagging every one of its files would be noise.
  if (manifestBytes > 0 && manifestBytes !== actualBytes) {
    emit({
      type: "file:size-mismatch",
      path: relative,
      expectedBytes: manifestBytes,
      actualBytes,
      source: "manifest",
    });
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A one-line summary fit for a terminal or a tray tooltip. */
export function summarizeSync(result: SyncResult): string {
  const parts = [
    `${result.downloaded} updated`,
    `${result.skipped} unchanged`,
    `${result.deleted} removed`,
  ];
  if (result.missing.length) parts.push(`${result.missing.length} waiting on the server`);
  if (result.tooLarge) parts.push(`${result.tooLarge} too large`);
  if (result.failed) parts.push(`${result.failed} failed`);
  if (result.rejected) parts.push(`${result.rejected} rejected`);
  return parts.join(", ");
}
