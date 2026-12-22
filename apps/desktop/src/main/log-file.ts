import fs from "node:fs";
import path from "node:path";
import type { LogSink } from "./logger.js";

/**
 * The file adapter for the `LogSink` port: an append-only text file with size-based rotation.
 *
 * Writes are **synchronous**, against one long-lived descriptor. That is the deliberate choice
 * here: the whole reason this file exists is the crash nobody was watching, and a buffered
 * stream loses exactly the last few lines — the ones that say why. A line is a few hundred bytes
 * into the page cache, and the app's volume is a pulse every ~45s plus a burst per sync, so the
 * main process never notices the cost.
 *
 * No Electron: the directory is passed in (`app.getPath("logs")` at the composition root), so
 * this runs under vitest against a temp dir like any other module.
 */

/** 5 MB per file × 4 files: days of `debug` on a busy install, bounded at ~20 MB. */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP = 3;

export interface LogFileOptions {
  /** Where the files live. Created if missing. */
  directory: string;
  /** The active file's name; archives get `.1`, `.2`, … before the extension. */
  fileName?: string;
  /** Rotate once the active file passes this size. */
  maxBytes?: number;
  /** How many rotated archives to keep besides the active file. */
  keep?: number;
}

export interface LogFile extends LogSink {
  /** The active file's absolute path — logged at boot so a support request can name it. */
  readonly path: string;
  close(): void;
}

export function openLogFile(options: LogFileOptions): LogFile {
  const fileName = options.fileName ?? "main.log";
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const keep = options.keep ?? DEFAULT_KEEP;
  const active = path.join(options.directory, fileName);

  fs.mkdirSync(options.directory, { recursive: true });

  let fd: number | null = null;
  let bytes = 0;
  /** Set after a write fails, so a full or read-only disk degrades to silence, never to a crash. */
  let broken = false;

  const open = (): void => {
    fd = fs.openSync(active, "a");
    bytes = fs.fstatSync(fd).size;
  };

  /**
   * Shift the archives up and start a fresh active file. `keep` is the number of archives, so
   * `main.3.log` is unlinked before `main.2.log` takes its place.
   */
  const rotate = (): void => {
    if (fd !== null) {
      fs.closeSync(fd);
      fd = null;
    }
    for (let index = keep; index >= 1; index -= 1) {
      const from = index === 1 ? active : archiveName(active, index - 1);
      const to = archiveName(active, index);
      if (!fs.existsSync(from)) continue;
      fs.rmSync(to, { force: true });
      fs.renameSync(from, to);
    }
    open();
  };

  open();

  return {
    path: active,
    write(line) {
      if (broken) return;
      try {
        if (fd === null) open();
        const payload = `${line}\n`;
        fs.writeSync(fd!, payload);
        bytes += Buffer.byteLength(payload);
        if (bytes >= maxBytes) rotate();
      } catch {
        // Losing the log must never take the app with it. Stop trying rather than throw on
        // every subsequent line — one broken write means the disk, not this line.
        broken = true;
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // already gone
          }
          fd = null;
        }
      }
    },
    close() {
      if (fd === null) return;
      try {
        fs.closeSync(fd);
      } catch {
        // already gone
      }
      fd = null;
    },
  };
}

/** `main.log` + 2 → `main.2.log`, so the archives sort next to the active file. */
function archiveName(active: string, index: number): string {
  const extension = path.extname(active);
  return `${active.slice(0, active.length - extension.length)}.${index}${extension}`;
}
