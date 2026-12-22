/**
 * Everything ambient that core must not reach for itself: time, waiting, and where events
 * go. Frontends inject the real thing; tests inject a fake and run in milliseconds.
 */

export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
  /** Resolves after `ms`, or early (without throwing) when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (ms <= 0 || signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(finish, ms);
      // A pending sleep must never be the reason a CLI refuses to exit.
      timer.unref?.();
      signal?.addEventListener("abort", finish, { once: true });

      function finish(): void {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      }
    }),
};

/** A Local Vault's status as the supervisor reports it to a frontend. */
export type VaultActivity = "idle" | "pulsing" | "syncing" | "suspended" | "error";

export type CoreEvent =
  // Sync
  | { type: "sync:start"; listed: number; toCheck: number; unchanged: number }
  | { type: "sync:progress"; checked: number; toCheck: number; downloaded: number; missing: number; failed: number }
  | { type: "sync:done"; result: import("./sync/sync-once.js").SyncResult; durationMs: number }
  /**
   * A deletion the floor did not carry out, and **which floor** stopped it.
   * `never-reconciled` is a permanent refusal — the server has not said the Manifest means
   * anything yet; `unconfirmed` is a delay of exactly one pass, after which the same claim at the
   * same or a newer version is applied.
   */
  | {
      type: "sync:cleanup-skipped";
      stale: number;
      tracked: number;
      reason: "never-reconciled" | "unconfirmed";
    }
  | { type: "sync:skipped-locked"; message: string }
  /**
   * The pulse went out but the sync did not: the park gate says this Device must not sync — for
   * the CLI, below the Update Policy's floor with self-update off. Emitted on every
   * tick, not once: a Background service's startup log is long gone by the time anybody asks why
   * nothing is syncing. `message` is the reason, the operator's own words when the Policy has some.
   */
  | { type: "sync:skipped-parked"; message: string }
  /** One manifest page landed. Paging is where a "slow sync" often actually is. */
  | { type: "manifest:page"; page: number; items: number; total: number; hasMore: boolean; durationMs: number }
  /**
   * `bytes` is what was actually written to disk and `durationMs` how long the download took —
   * the two numbers that make a per-file anomaly (a stall, a suspiciously small payload)
   * visible at all. Without them a 40-second download and a 3ms one read identically.
   */
  | { type: "file:updated"; path: string; bytes: number; durationMs: number }
  /**
   * What we received disagrees with what we were promised. The file is still accepted — this
   * is a signal, not a verdict — but it is the shape a truncated or placeholder payload takes,
   * and nothing else in the pass would ever mention it.
   */
  | {
      type: "file:size-mismatch";
      path: string;
      expectedBytes: number;
      actualBytes: number;
      source: "manifest" | "content-length";
    }
  | { type: "file:removed"; path: string }
  /** A local file that could not be deleted during cleanup — previously swallowed in silence. */
  | { type: "file:remove-failed"; path: string; message: string }
  /** The Delivery Buffer had no bytes for this file, or the Manifest no longer lists it. */
  | { type: "file:missing"; path: string }
  /**
   * The server named this path and said there is nothing to prepare, so the local copy was
   * deleted. Not an inference from absence — this is the one deletion the safety floor steps aside
   * for, and the person is told about it here.
   */
  | { type: "file:gone"; path: string }
  /**
   * ⚠ **The file exists at the Source and its content will not be handed over**.
   * Nothing was deleted and nothing was written: this is a *statement*, and it is the one event
   * that exists to stop `file:gone` being emitted about a file that is still there. `reason` is the
   * server's closed verdict, never the Source's own words — the sentence a person reads is the
   * client's to write.
   */
  | { type: "file:unretrievable"; path: string; reason: import("./types.js").UnretrievableReason }
  /**
   * Larger than the server delivers. Permanent, and nothing is remembered about it: the file stays
   * in the Manifest with its size, so it remains visible as something that exists and will not
   * arrive.
   */
  | { type: "file:too-large"; path: string; sizeBytes: number; limitBytes: number | null }
  | { type: "file:failed"; path: string; message: string }
  | { type: "file:rejected"; path: string; reason: string }
  /**
   * A request is being retried. Only the FINAL failure used to surface, so a Vault limping
   * along on constant 503s looked exactly like a healthy one — just slower.
   */
  | {
      type: "http:retry";
      method: string;
      path: string;
      attempt: number;
      status: number | null;
      waitMs: number;
      message: string;
    }
  // Repair (Prepare)
  /**
   * A pass reported what it could not fetch and was answered per path. There is no
   * `full` here and no job status: the client no longer picks a granularity, and `waitMs` is `0`
   * unless something was actually queued.
   */
  | {
      type: "repair:requested";
      missing: number;
      repairableFailed: number;
      queued: number;
      available: number;
      gone: number;
      /** Answered `unretrievable`: reported, and deliberately not deleted. */
      unretrievable: number;
      waitMs: number;
    }
  | { type: "repair:failed"; message: string; waitMs: number }
  | { type: "access:suspended"; reason: string; settingsUrl: string }
  | { type: "access:restored" }
  | { type: "instructions:failed"; message: string }
  // Pulse
  | { type: "pulse:sent"; status: "behind" | "up_to_date"; refresh: import("./types.js").RefreshState; intervalSeconds: number }
  | { type: "pulse:degraded"; intervalSeconds: number; message: string }
  | { type: "pulse:restored" }
  | { type: "pulse:stopped" }
  // The two refusals that end a Vault's loop rather than pacing it
  /**
   * The server refused this client's version (`426 client_too_old`). The loop has stopped, and a
   * frontend is expected to say so where a person will see it — for the desktop that is the
   * blocking update prompt, which is the whole reason the server-side floor exists: `policy.json`
   * only nags, and a user who ignores a banner calls the old API forever.
   */
  | { type: "client:too-old"; minimumVersion: string | null; message: string }
  /**
   * The server no longer accepts this Device's token (`401`). Revoked, wrong and unknown are one
   * answer on the wire, so "connect this Vault again" is the only honest thing to report.
   */
  | { type: "device:unenrolled"; message: string }
  // Anything that escaped a loop iteration without killing it
  | { type: "error"; message: string; retryable: boolean };

export type EventSink = (event: CoreEvent) => void;

/** A no-op sink, so every emitter can call `emit(...)` unconditionally. */
export const silentSink: EventSink = () => {};
