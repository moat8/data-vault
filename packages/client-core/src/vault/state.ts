import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.js";
import { statePath, syncStatusPath } from "./paths.js";

/**
 * Per-Local-Vault sync state, in `<localPath>/.moat8/state.json`, with frequent status
 * updates in `sync-status.json`. Readers see the same combined VaultState.
 *
 * This is a *cache of what we already have*, never a source of truth: deleting it costs a
 * full re-download, nothing more. So it is read defensively — a corrupt or
 * partially-written file degrades to "we have nothing", it never aborts a sync.
 */

export interface TrackedFile {
  contentHash: string | null;
  size: number | null;
}

/**
 * A destructive cleanup this Local Vault has been *asked* for and has not yet been convinced of.
 *
 * It is **not** per-file bookkeeping — that is forbidden  and this is one
 * record per Vault holding two numbers. What it remembers is a claim the server made ("these many
 * of your files are gone") together with the Manifest version that made it, so the next pass can
 * tell a claim repeated at a stable version from a one-off truncated answer.
 */
export interface DeferredCleanup {
  /** How many tracked files the deferred pass would have deleted. */
  stale: number;
  /** The Manifest version that produced that set — the thing being confirmed against. */
  manifestVersion: string;
}

export interface VaultState {
  /** The manifest version this Local Vault is synced to; drives the pulse's change poll. */
  manifestVersion: string | null;
  files: Record<string, TrackedFile>;
  /**
   * What the last pass could not fetch, **for display and nothing else**.
   *
   * There is no signature, no `retryAt` and no `firstSeenAt` here, and there must never be. The record that
   * used to live here was a per-file backoff, and it made the client the party deciding when to ask
   * again — a decision the server now makes once per pass, in `retry_after_seconds`. What is left
   * is a list a person can read in `moat8 status`, rewritten whole by every pass.
   */
  missing: string[];
  /**
   * The one destructive cleanup awaiting confirmation, or `null`. See {@link DeferredCleanup}.
   *
   * Losing it costs one extra pass before a legitimate mass deletion lands, which is why it can
   * live in a file the ADR calls a cache.
   */
  cleanupDeferred: DeferredCleanup | null;
  /**
   * When we last confirmed freshness with the server — stamped at the end of every sync pass
   * *and* on every up-to-date pulse. A liveness signal ("we checked N ago"), not a
   * content-changed marker; `manifestVersion` is what tracks the content version.
   */
  lastSyncAt: string | null;
  /**
   * **The report for the pass just finished, repeated by pulses while current** [T6, server side:
   * `deliveries.table.ts`].
   *
   * Counts, not files. It is one record per Vault, in the shape {@link DeferredCleanup} already
   * established. Pulses repeat it while the Manifest version remains current.
   *
   * Losing it costs one unreported pass, which the board reads as "not confirmed" rather than as a
   * failure — the same price every other field in this cache pays for living in a cache.
   */
  deliveryReport: DeliveryReport | null;
}

/**
 * What a finished pass amounts to, in the seven numbers the server accepts [T6].
 *
 * `written` is what this pass put on disk and `present` what was already there: a file delivered
 * last week and still in place has arrived, and a share that counted only `written` would fall to
 * zero on a Vault that is perfectly in sync.
 */
export interface DeliveryReport {
  manifestVersion: string;
  listed: number;
  written: number;
  present: number;
  missing: number;
  failed: number;
  tooLarge: number;
  finishedAt: string;
}

const trackedFileSchema = z.object({
  contentHash: z.string().nullish().transform((value) => value ?? null),
  size: z.number().nullish().transform((value) => value ?? null),
});

const deferredCleanupSchema = z.object({
  stale: z.number().int().nonnegative(),
  manifestVersion: z.string().min(1),
});

const deliveryReportSchema = z.object({
  manifestVersion: z.string().min(1),
  listed: z.number().int().nonnegative(),
  written: z.number().int().nonnegative(),
  present: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  tooLarge: z.number().int().nonnegative(),
  finishedAt: z.string().min(1),
});

const vaultStateSchema = z.object({
  manifestVersion: z.string().nullish().transform((value) => value ?? null),
  files: z.record(z.string(), trackedFileSchema).catch({}),
  // A state file written by an already-shipped install carries `pending` instead, and it is simply
  // dropped: the folder is a cache, so the worst an unreadable field costs is one honest re-ask.
  missing: z.array(z.string()).catch([]),
  // Absent from every already-shipped state file, and absence is the right answer for them: an
  // unconfirmed deletion starts unconfirmed.
  cleanupDeferred: deferredCleanupSchema.nullish().transform((value) => value ?? null).catch(null),
  lastSyncAt: z.string().nullish().transform((value) => value ?? null),
  // Absent from every already-shipped state file, and absence is right for them: a pass nobody
  // recorded is a pass nobody reports.
  deliveryReport: deliveryReportSchema.nullish().transform((value) => value ?? null).catch(null),
});

// A Manifest version alone cannot bind status to an index: a progress checkpoint can change
// files while retaining the previous version. Every atomic index replacement gets its own ID.
const snapshotSchema = vaultStateSchema.extend({
  snapshotId: z.string().uuid().optional().catch(undefined),
});
// Status accepts exactly what the index accepts for these fields: a stricter check here would
// write a status that is then ignored on every read.
const syncStatusSchema = z.object({
  snapshotId: z.string().uuid(),
  lastSyncAt: z.string().nullable(),
  deliveryReport: deliveryReportSchema.nullable(),
});
const MAX_SYNC_STATUS_BYTES = 16 * 1024;
type StateStatus = Pick<VaultState, "lastSyncAt" | "deliveryReport">;
interface StoredState { state: VaultState; snapshotId: string | null }

export function emptyState(): VaultState {
  return {
    manifestVersion: null,
    files: {},
    missing: [],
    cleanupDeferred: null,
    lastSyncAt: null,
    deliveryReport: null,
  };
}

async function loadSnapshot(localPath: string): Promise<StoredState> {
  try {
    const raw = await fsp.readFile(statePath(localPath), "utf8");
    const { snapshotId, ...state } = snapshotSchema.parse(JSON.parse(raw) as unknown);
    return { state, snapshotId: snapshotId ?? null };
  } catch {
    return { state: emptyState(), snapshotId: null };
  }
}

async function loadStatus(localPath: string): Promise<z.infer<typeof syncStatusSchema> | null> {
  try {
    const file = syncStatusPath(localPath);
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.size > MAX_SYNC_STATUS_BYTES) return null;
    return syncStatusSchema.parse(JSON.parse(await fsp.readFile(file, "utf8")) as unknown);
  } catch {
    // Missing, stale or corrupt status costs freshness/confirmation, never the tracked files.
    return null;
  }
}

/**
 * Status first, index second. Readers hold no lock, and a writer replaces the index before its
 * status: read in this order, a mismatch means the index is the newer of the two, and the
 * status it embeds is at least as fresh as the one just read.
 */
async function loadCombined(localPath: string): Promise<StoredState> {
  const status = await loadStatus(localPath);
  const snapshot = await loadSnapshot(localPath);
  if (status === null || status.snapshotId !== snapshot.snapshotId) return snapshot;
  return {
    snapshotId: snapshot.snapshotId,
    state: { ...snapshot.state, lastSyncAt: status.lastSyncAt, deliveryReport: status.deliveryReport },
  };
}

export async function loadState(localPath: string): Promise<VaultState> {
  return (await loadCombined(localPath)).state;
}

async function saveSnapshot(localPath: string, state: VaultState): Promise<string> {
  const snapshotId = randomUUID();
  await writeFileAtomic(statePath(localPath), `${JSON.stringify({ ...state, snapshotId }, null, 2)}\n`);
  return snapshotId;
}

export async function saveState(localPath: string, state: VaultState): Promise<void> {
  await saveSnapshot(localPath, state);
}

/**
 * Persist only freshness and the delivery report, under the caller's Local Vault lock.
 * A legacy index gets an ID once, without discarding files or triggering a download.
 * The main snapshot retains its own status as a fallback if this small atomic write fails.
 */
export async function updateStateStatus(localPath: string, update: (state: VaultState) => StateStatus): Promise<void> {
  const { state, snapshotId: current } = await loadCombined(localPath);
  const status = update(state);
  const snapshotId = current ?? await saveSnapshot(localPath, state);
  await writeFileAtomic(syncStatusPath(localPath), `${JSON.stringify({ ...status, snapshotId })}\n`);
}
