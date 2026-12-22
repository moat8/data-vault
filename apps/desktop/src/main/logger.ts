import { maskPath, maskWithin, summarizeSync } from "@moat8/client-core";
import type { CoreEvent } from "@moat8/client-core";

/**
 * The port between the app and its log file (ports & adapters), plus the pure text work that
 * turns an event into a line.
 *
 * Nothing here names Electron or `node:fs`: a `Logger` is "somewhere lines go", and where they
 * actually land is the sink's business (`log-file.ts` in the app, an array in the tests). That
 * split is what lets the whole logging story — level routing, redaction, how a `CoreEvent`
 * reads — be asserted in Node without a window, a userData directory or a real disk.
 *
 * The app logs at `debug` and keeps everything, because the reason this exists is a packaged
 * Release on somebody else's Mac: when a user says "sync stopped working", the file is the only
 * witness. Volume is not the constraint — rotation handles that (`log-file.ts`).
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Structured context for a line. Values are redacted and shortened before they are written. */
export interface LogFields {
  readonly [key: string]: unknown;
}

export interface Logger {
  /** Where the log files live — what Settings' "Open Logs Folder" reveals. */
  readonly directory: string;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that prefixes every message with `scope`, for one subsystem's lines. */
  scoped(scope: string): Logger;
}

/** Where formatted lines go. One method, so a test sink is three lines long. */
export interface LogSink {
  write(line: string): void;
}

/** A logger that drops everything — the default for code paths that were handed no logger. */
export const silentLogger: Logger = {
  directory: "",
  debug() {},
  info() {},
  warn() {},
  error() {},
  scoped: () => silentLogger,
};

/**
 * Field names whose VALUE must never reach the file. Matched as a case-insensitive substring, so
 * `setupCode`, `deviceToken` and `Authorization` are all caught by one entry each.
 *
 * This is key-based on purpose, and that is its limit: a secret pasted into the middle of a free
 * text message (a server error that quotes the Setup code back, say) is not caught here. Callers
 * pass secrets as named fields — never interpolated into the message — so the rule holds at the
 * one place it can be enforced.
 */
const SECRET_KEYS = ["setupcode", "token", "secret", "password", "authorization", "cookie", "apikey"];

/** Long enough for a path or a server message, short enough that one line stays one line. */
const MAX_STRING = 512;

const LEVEL_LABEL: Record<LogLevel, string> = {
  debug: "debug",
  info: "info ",
  warn: "warn ",
  error: "error",
};

export interface LoggerOptions {
  sink: LogSink;
  /** Reported by the `directory` getter; the sink is what actually writes there. */
  directory: string;
  /** Injected so tests get stable timestamps — same reason `client-core` takes a `Clock`. */
  now?: () => number;
}

export function createLogger(options: LoggerOptions): Logger {
  const now = options.now ?? Date.now;

  const make = (scope: string | null): Logger => {
    const emit = (level: LogLevel, message: string, fields?: LogFields): void => {
      options.sink.write(formatLine({ at: now(), level, scope, message, fields }));
    };
    return {
      directory: options.directory,
      debug: (message, fields) => emit("debug", message, fields),
      info: (message, fields) => emit("info", message, fields),
      warn: (message, fields) => emit("warn", message, fields),
      error: (message, fields) => emit("error", message, fields),
      scoped: (child) => make(scope ? `${scope}:${child}` : child),
    };
  };

  return make(null);
}

export interface LogEntry {
  at: number;
  level: LogLevel;
  scope: string | null;
  message: string;
  fields?: LogFields | undefined;
}

/**
 * One line, meant to be read by a human in Console.app or `tail -f` and still greppable:
 *
 *   2026-07-24 12:33:01.123Z info  [ipc] app:sync-now ✓ {"ms":412}
 *
 * The trailing JSON is omitted entirely when there are no fields, so the common case stays terse.
 *
 * The stamp keeps its `Z`: it is UTC, like the CLI's `--timestamps` (`apps/cli/src/output.ts`),
 * and a log that gets mailed to us from another timezone must say which one it is. And a message
 * is flattened to a single line — a forwarded renderer error arrives with its stack in it, and
 * one entry spilling across newlines is what turns `grep` from useful into misleading.
 */
export function formatLine(entry: LogEntry): string {
  const stamp = new Date(entry.at).toISOString().replace("T", " ");
  const scope = entry.scope ? `[${entry.scope}] ` : "";
  const fields = entry.fields ? redact(entry.fields) : {};
  const tail = Object.keys(fields).length > 0 ? ` ${safeJson(fields)}` : "";
  return `${stamp} ${LEVEL_LABEL[entry.level]} ${scope}${oneLine(entry.message)}${tail}`;
}

/** Collapse newlines and tabs so one entry is always exactly one line. */
function oneLine(message: string): string {
  return message.replace(/\s*[\r\n]+\s*/g, " ⏎ ").replace(/\t/g, " ");
}

/**
 * Replace every secret-looking value with `[redacted]` and shorten what is left, recursively.
 *
 * A Setup code or a Device token in a plaintext log file is a real credential leak — the file is
 * world-readable to anything running as the user, and users mail it to support. Redaction is
 * therefore not a formatting nicety: it is the reason logging a whole IPC request is safe at all.
 */
export function redact(value: LogFields): LogFields {
  return redactValue(value, 0) as LogFields;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 6) return "[deep]";
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…(${value.length})` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (Array.isArray(value)) {
    const head = value.slice(0, 20).map((item) => redactValue(item, depth + 1));
    return value.length > 20 ? [...head, `…(${value.length} total)`] : head;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKey(key) ? "[redacted]" : redactValue(item, depth + 1);
  }
  return out;
}

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEYS.some((secret) => lower.includes(secret));
}

/** A cyclic or unserializable object must never be the reason a log call throws. */
function safeJson(value: unknown): string {
  try {
    const seen = new WeakSet<object>();
    return JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return item.toString();
      if (typeof item === "object" && item !== null) {
        if (seen.has(item)) return "[circular]";
        seen.add(item);
      }
      return item;
    }) ?? "null";
  } catch {
    return '"[unserializable]"';
  }
}

/** The message text of any thrown value, without assuming it is an `Error`. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Write one `CoreEvent` to the log — the engine's whole story, per Vault.
 *
 * `client-core` already narrates everything it does as structured events (the CLI turns the same
 * stream into terminal lines, `apps/cli/src/output.ts`), so the desktop needs no logger threaded
 * through the engine: subscribing to the sink it already has IS the engine's log. Levels are
 * chosen so that reading the file at `info` tells the story and `debug` adds the per-file and
 * per-pulse detail.
 */
export function logCoreEvent(logger: Logger, label: string, event: CoreEvent): void {
  const log = logger.scoped(`vault:${label}`);
  switch (event.type) {
    case "sync:start":
      log.info("sync started", {
        listed: event.listed,
        toCheck: event.toCheck,
        unchanged: event.unchanged,
      });
      break;
    case "sync:progress":
      log.debug("sync progress", {
        checked: event.checked,
        toCheck: event.toCheck,
        downloaded: event.downloaded,
        missing: event.missing,
        failed: event.failed,
      });
      break;
    case "sync:done":
      log.info(`sync done — ${summarizeSync(event.result)}`, { durationMs: event.durationMs });
      break;
    case "sync:cleanup-skipped":
      // `reason` is the whole of what a reader needs afterwards: one of these is permanent and one
      // resolves by itself on the next pass.
      log.warn("kept files the manifest no longer lists", {
        stale: event.stale,
        tracked: event.tracked,
        reason: event.reason,
      });
      break;
    case "sync:skipped-locked":
      log.debug("sync skipped — the folder is locked by another process", { message: event.message });
      break;
    case "sync:skipped-parked":
      // The desktop never passes a park gate, so this is the CLI's event reaching a shared union;
      // logged at warn all the same, because a Device that stops syncing is never a detail.
      log.warn("sync skipped — this Device is parked", { message: event.message });
      break;
    case "manifest:page":
      log.debug("manifest page", {
        page: event.page,
        items: event.items,
        total: event.total,
        hasMore: event.hasMore,
        durationMs: event.durationMs,
      });
      break;
    case "file:updated":
      // `bytes` and `durationMs` are the whole point: they are what makes a stalled or
      // suspiciously small download visible when you read the file back afterwards.
      log.debug("file updated", { path: maskPath(event.path), bytes: event.bytes, durationMs: event.durationMs });
      break;
    case "file:size-mismatch":
      log.warn("downloaded size disagrees with what the server promised", {
        path: maskPath(event.path),
        source: event.source,
        expectedBytes: event.expectedBytes,
        actualBytes: event.actualBytes,
      });
      break;
    case "http:retry":
      // A Vault limping along on constant 503s used to look exactly like a healthy one.
      log.warn(`retrying ${event.method} ${event.path}`, {
        attempt: event.attempt,
        status: event.status,
        waitMs: event.waitMs,
        message: event.message,
      });
      break;
    case "file:removed":
      log.debug("file removed", { path: maskPath(event.path) });
      break;
    case "file:remove-failed":
      log.warn("could not remove a file the manifest dropped", {
        path: maskPath(event.path),
        message: event.message,
      });
      break;
    case "file:missing":
      log.debug("file missing — the server does not have its content yet", { path: maskPath(event.path) });
      break;
    case "file:gone":
      // `info`, not `debug`: this is a deletion the person did not ask for, and the activity log is
      // where they get told about it.
      log.info("file gone — it is no longer in this Vault, so the local copy was removed", {
        path: maskPath(event.path),
      });
      break;
    case "file:too-large":
      log.warn("file too large for this server to deliver — it stays listed and will not arrive", {
        path: maskPath(event.path),
        sizeBytes: event.sizeBytes,
        limitBytes: event.limitBytes,
      });
      break;
    case "file:failed":
      // The message is the server's own words and may quote the path back at us.
      log.warn("file failed", {
        path: maskPath(event.path),
        message: maskWithin(event.message, event.path),
      });
      break;
    case "file:rejected":
      log.warn("file refused", { path: maskPath(event.path), reason: event.reason });
      break;
    case "repair:requested":
      log.info("reported the missing files to the server", {
        missing: event.missing,
        repairableFailed: event.repairableFailed,
        queued: event.queued,
        available: event.available,
        gone: event.gone,
        unretrievable: event.unretrievable,
        waitMs: event.waitMs,
      });
      break;
    case "instructions:failed":
      log.warn("could not update Vault instructions", { message: event.message });
      break;
    case "repair:failed":
      log.warn("could not ask the server to prepare", { message: event.message, waitMs: event.waitMs });
      break;
    case "pulse:sent":
      log.debug("pulse sent", {
        status: event.status,
        refresh: event.refresh,
        intervalSeconds: event.intervalSeconds,
      });
      break;
    case "pulse:degraded":
      log.warn("pulse degraded — falling back to a local timer", {
        intervalSeconds: event.intervalSeconds,
        message: event.message,
      });
      break;
    case "pulse:restored":
      log.info("pulse restored — back to demand-gated syncing");
      break;
    case "access:suspended":
      log.info("Platform access suspended; control polling continues", { reason: event.reason, settingsUrl: event.settingsUrl });
      break;
    case "access:restored":
      log.info("Platform access restored; syncing resumes");
      break;
    case "pulse:stopped":
      log.info("pulse stopped");
      break;
    case "client:too-old":
      // `error`, and the floor is a field rather than prose: this is the one log line that
      // explains a Vault that has simply stopped, and the number is what a support reply needs.
      log.error("this client is below the server's version floor — syncing stopped", {
        minimumVersion: event.minimumVersion,
        message: event.message,
      });
      break;
    case "device:unenrolled":
      log.error("the server no longer accepts this Device — syncing stopped", {
        message: event.message,
      });
      break;
    case "file:unretrievable":
      // ⚠ A `warn` and not an `info`, and the words matter more than the level: this is the log
      // line somebody reads when a file never appears in their Vault folder. It must not read like
      // a deletion — nothing was deleted, and the file is still in the source.
      log.warn("a file is still in the source but its contents could not be downloaded", {
        path: maskPath(event.path),
        reason: event.reason === "too_large" ? "the file is too large to download" : "the source would not hand them over",
      });
      break;
    case "error":
      log.error(event.message, { retryable: event.retryable });
      break;
    default:
      assertHandled(event, log);
  }
}

/**
 * Make "full logging" a compile-time guarantee rather than a promise.
 *
 * A `void` switch lets a missing case fall through in silence, so adding a `CoreEvent` to the
 * engine would quietly leave a hole in the log — the one failure this whole file exists to
 * prevent. Narrowing to `never` here means TypeScript refuses to build instead. The runtime
 * body still writes the event: if it ever *is* reached, losing it would be worse.
 */
function assertHandled(event: never, log: Logger): void {
  const unhandled = event as { type?: unknown };
  log.warn(`unhandled engine event: ${String(unhandled.type ?? "unknown")}`, { event: unhandled });
}
