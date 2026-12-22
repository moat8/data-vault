import { MAX_PREPARE_PATHS } from "@moat8/contract";
import type { VaultBackend } from "../backend/port.js";
import { AccountAccessSuspendedError, FatalBackendError } from "../errors.js";
import { type Clock, type EventSink, silentSink, systemClock } from "../runtime.js";
import type { LocalVault, UnretrievableReason } from "../types.js";
import { safeRelativePath } from "../vault/paths.js";
import { type SyncOnceOptions, type SyncResult, stageSyncOnce } from "./sync-once.js";

/**
 * Sync with repair — the loop that makes a Local Vault actually converge.
 *
 * The Manifest is durable but the Delivery Buffer is not, so a pass routinely finds content that is
 * not there. The fix is to **report the paths** and let the server price them. What
 * used to be here — an escalation from an incremental Prepare to a full one, on the last attempt —
 * is gone: the granularity of a read is decided by the party that knows what one costs, which is
 * the server. Should a backend ever want that decision made for it, it belongs in that adapter and
 * not in this loop.
 *
 * So this file no longer chooses anything. It reports, it acts on the three answers, and it sleeps
 * only when the server said contents are pending.
 */

export const DEFAULT_VERIFY_ATTEMPTS = 3;
export const DEFAULT_REPAIR_WAIT_MS = 45_000;
const MAX_REPAIR_WAIT_MS = 600_000;

/**
 * The byte budget for one Prepare body, on top of the server's count cap. A server on Express's
 * default JSON limit refuses anything past 100 kB with a 413, and 1 000 real paths — long, often
 * Cyrillic at two bytes a character — come to ~150 KB, so a count-only chunk failed every time and
 * the Vault looped on it. 64 KiB leaves headroom under that default.
 */
const MAX_PREPARE_BODY_BYTES = 64 * 1024;

export interface SyncWithVerificationOptions extends SyncOnceOptions {
  /** How many Sync passes before giving up. 1 disables repair entirely. */
  attempts?: number;
  /** Fallback wait between a repair request and the next pass, when the server names none. */
  repairWaitMs?: number;
  /** Never ask the server to prepare anything; report what is missing and stop. */
  noRepair?: boolean;
}

export async function syncWithVerification(
  backend: VaultBackend,
  vault: LocalVault,
  options: SyncWithVerificationOptions = {},
): Promise<SyncResult> {
  const emit = options.onEvent ?? silentSink;
  const clock = options.clock ?? systemClock;
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULT_VERIFY_ATTEMPTS));
  const fallbackWaitMs = options.repairWaitMs ?? DEFAULT_REPAIR_WAIT_MS;

  let last: SyncResult | null = null;
  const gone: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const pass = await stageSyncOnce(backend, vault, options);
    last = pass.result;

    if (options.signal?.aborted) return last;
    if (options.noRepair || !needsRepair(last) || attempt === attempts) return pass.complete(gone);

    gone.push(...await repair(backend, {
      missing: last.missing,
      emit,
      clock,
      fallbackWaitMs,
      signal: options.signal,
      repairableFailed: last.repairableFailed,
    }));
  }

  /* c8 ignore next */
  return last as SyncResult;
}

export function needsRepair(result: SyncResult): boolean {
  return result.missing.length > 0 || result.repairableFailed > 0;
}

/**
 * Report the pass's misses and act on what comes back.
 *
 * Four answers, four different things to do — which is the whole of what replaced a policy flag:
 *
 * - **`queued`** — contents are pending; the pass waits the interval the server named.
 * - **`available`** — the content is there after all; the next pass simply retries the download.
 * - **`gone`** — the file is not in this Device's Manifest; commit its removal after the final
 *   permitted pass, unless that listing contains it again.
 * - **`unretrievable`** — the file **exists at the Source** and its content will not be handed
 *   over. ⚠ **Nothing is deleted, and that is the point of the fourth answer.** It arrived as
 *   `gone` until 2026-08-07, so a document too large to export was erased from somebody's disk
 *   while sitting safely in their Drive, and the CLI told them the server no longer had it. The
 *   pass reports it and stops asking: a repeat request would queue an export that fails every time.
 */
async function repair(
  backend: VaultBackend,
  context: {
    missing: readonly string[];
    emit: EventSink;
    clock: Clock;
    fallbackWaitMs: number;
    signal: AbortSignal | undefined;
    repairableFailed: number;
  },
): Promise<string[]> {
  const gone: string[] = [];
  const unretrievable: { path: string; reason: UnretrievableReason }[] = [];
  let queued = 0;
  let available = 0;
  let longestSeconds: number | null = null;

  try {
    // Chunked at the server's own cap, and by body size: a first sync of a Vault whose Buffer went
    // cold can miss thousands of files, and a list past either limit is refused, not truncated.
    for (const chunk of chunksOf(context.missing, MAX_PREPARE_PATHS, MAX_PREPARE_BODY_BYTES)) {
      const report = await backend.prepare({ paths: chunk }, { signal: context.signal });
      for (const result of report.results) {
        // ⚠ The deletion hangs off **one** outcome, by construction. Anything the server did not
        // name `gone` leaves the disk alone, so a new outcome can never quietly inherit a deletion.
        if (result.outcome === "gone") gone.push(result.path);
        else if (result.outcome === "unretrievable") {
          unretrievable.push({ path: result.path, reason: result.unretrievableReason ?? "refused_by_source" });
        } else if (result.outcome === "available") available += 1;
        else queued += 1;
      }
      if (report.retryAfterSeconds !== null) {
        longestSeconds = Math.max(longestSeconds ?? 0, report.retryAfterSeconds);
      }
    }
  } catch (error) {
    // …with one exception, and it is the exception this whole clause is named after: a refusal no
    // retry can fix must not be turned into a wait. Sleeping on it is how a Device below the
    // version floor ends up looking merely slow.
    if (error instanceof FatalBackendError || error instanceof AccountAccessSuspendedError) throw error;
    // A stop is not a failed repair: nothing to report, and no fallback wait to sit through.
    if (context.signal?.aborted) return [];
    // A failed repair request is otherwise not fatal: the next pass may still succeed, and the
    // caller (the pulse loop) will come back around regardless.
    const waitMs = context.fallbackWaitMs;
    context.emit({ type: "repair:failed", message: describe(error), waitMs });
    if (waitMs > 0) await context.clock.sleep(waitMs, context.signal);
    return [];
  }
  // Told, not acted on. The file stays wherever it is — on the Source, and on this disk if an
  // earlier pass ever managed to fetch it — and the person gets a sentence they can do something
  // with. `state.missing` is deliberately left carrying these paths: they *are* still missing, and
  // a later pass will report them again and be told the same thing, which costs one line in a
  // request body and is how the Vault notices the day the document is shrunk and starts working.
  for (const file of unretrievable) {
    const relative = safeRelativePath(file.path);
    if (relative) context.emit({ type: "file:unretrievable", path: relative, reason: file.reason });
  }

  // **Only a queued path is something to wait for.** If every answer was `available` or `gone`
  // there is no pending content, and honouring an interval would be sleeping on nobody's
  // behalf — the next pass can start immediately and will find the content or the absence.
  const waitMs = queued > 0 ? repairWaitMs(longestSeconds, context.fallbackWaitMs) : 0;
  context.emit({
    type: "repair:requested",
    missing: context.missing.length,
    repairableFailed: context.repairableFailed,
    queued,
    available,
    gone: gone.length,
    unretrievable: unretrievable.length,
    waitMs,
  });
  if (waitMs > 0) await context.clock.sleep(waitMs, context.signal);
  return gone;
}

/** Chunks whose `JSON.stringify({ paths })` stays within `maxBytes`; one path always fits. */
function* chunksOf(paths: readonly string[], maxCount: number, maxBytes: number): Generator<string[]> {
  const envelope = Buffer.byteLength(JSON.stringify({ paths: [] }), "utf8");
  let chunk: string[] = [];
  let bytes = envelope;
  for (const path of paths) {
    // The path's JSON form, plus the comma before it; the first path in a chunk always goes in.
    const cost = Buffer.byteLength(JSON.stringify(path), "utf8") + 1;
    if (chunk.length > 0 && (chunk.length >= maxCount || bytes + cost > maxBytes)) {
      yield chunk;
      chunk = [];
      bytes = envelope;
    }
    chunk.push(path);
    bytes += cost;
  }
  if (chunk.length > 0) yield chunk;
}

function repairWaitMs(retryAfterSeconds: number | null, fallbackMs: number): number {
  if (retryAfterSeconds === null || !Number.isFinite(retryAfterSeconds)) return fallbackMs;
  return Math.max(0, Math.min(Math.floor(retryAfterSeconds) * 1000, MAX_REPAIR_WAIT_MS));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
