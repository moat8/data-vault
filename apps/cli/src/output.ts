import type { CoreEvent } from "@moat8/client-core";
import { maskPath, maskWithin, summarizeSync } from "@moat8/client-core";
import { type Flavor, reinstallAdvice } from "./flavor.js";

/**
 * Terminal output. Core emits structured events and knows nothing about a tty; this turns
 * them into lines. Everything informational goes to stdout, everything that is a problem
 * goes to stderr, so `moat8 list | grep` behaves.
 *
 * Under `watch` this output IS the service's journal, and a file's name is the user's private
 * data: every Vault file path is masked the way the desktop's log masks it (`gmail/[a1b2c3d4].pdf`).
 */

export interface Reporter {
  line(message: string): void;
  detail(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  event(label: string | null, event: CoreEvent): void;
}

export interface ReporterOptions {
  /** The command this build goes by (the Flavor's), in error prefixes and in what to run next. */
  command: string;
  /** Only summaries, not per-file lines. */
  quiet?: boolean;
  /** Prefix every line with a timestamp — what you want from a long-running `watch`. */
  timestamps?: boolean;
}

/**
 * What a one-shot command adds when the server refuses this version: it fails fast,
 * and the one useful next step is the Flavor's install line, which puts a current copy in place.
 */
export function updateAdvice(flavor: Pick<Flavor, "command" | "installerUrl">): string {
  return `  to update ${flavor.command}, ${reinstallAdvice(flavor)}`;
}

/** Bytes as a person reads them; the log keeps the exact number in its fields. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function createReporter(options: ReporterOptions): Reporter {
  const { command } = options;
  const stamp = (): string => (options.timestamps ? `[${new Date().toISOString().slice(0, 19).replace("T", " ")}] ` : "");

  const write = (message: string): void => {
    process.stdout.write(`${stamp()}${message}\n`);
  };

  return {
    line: write,
    detail(message) {
      if (!options.quiet) write(message);
    },
    warn(message) {
      process.stderr.write(`${stamp()}${message}\n`);
    },
    error(message) {
      process.stderr.write(`${command}: ${message}\n`);
    },
    event(label, event) {
      const prefix = label ? `[${label}] ` : "";
      switch (event.type) {
        case "sync:start":
          if (event.toCheck > 0) {
            write(
              `${prefix}syncing: ${event.listed} listed, ${event.toCheck} to fetch, ${event.unchanged} unchanged`,
            );
          }
          break;
        case "sync:progress":
          write(`${prefix}  ${event.checked}/${event.toCheck} checked, ${event.downloaded} updated`);
          break;
        case "sync:done":
          write(`${prefix}synced in ${(event.durationMs / 1000).toFixed(1)}s — ${summarizeSync(event.result)}`);
          break;
        case "sync:cleanup-skipped":
          process.stderr.write(
            `${stamp()}${prefix}kept ${event.stale} of ${event.tracked} tracked files the server no longer lists — ` +
              (event.reason === "never-reconciled"
                ? "this server has not finished building this Vault's manifest, so nothing is deleted.\n"
                : "that is a lot to remove at once, so it is confirmed on the next pass before anything goes.\n"),
          );
          break;
        case "sync:skipped-locked":
          if (!options.quiet) write(`${prefix}${event.message} — skipping this pass`);
          break;
        case "sync:skipped-parked":
          // stderr, and never silenced by --quiet: unlike a locked folder this does not resolve by
          // itself — nothing syncs on this Device until a person acts, and this line is how they learn.
          process.stderr.write(`${stamp()}${prefix}parked — not syncing: ${event.message}\n`);
          break;
        case "manifest:page":
          if (!options.quiet && (event.page > 1 || event.hasMore)) {
            write(`${prefix}  manifest page ${event.page}: ${event.items} lines (${event.total} so far)`);
          }
          break;
        case "file:updated":
          if (!options.quiet) write(`${prefix}  updated  ${maskPath(event.path)} (${formatBytes(event.bytes)})`);
          break;
        case "file:size-mismatch":
          process.stderr.write(
            `${stamp()}${prefix}  suspect  ${maskPath(event.path)}: ${event.source} said ` +
              `${formatBytes(event.expectedBytes)}, got ${formatBytes(event.actualBytes)}\n`,
          );
          break;
        case "http:retry":
          process.stderr.write(
            `${stamp()}${prefix}  retrying ${event.method} ${event.path} (attempt ${event.attempt}): ` +
              `${event.message} — waiting ${Math.round(event.waitMs / 1000)}s\n`,
          );
          break;
        case "file:removed":
          if (!options.quiet) write(`${prefix}  removed  ${maskPath(event.path)}`);
          break;
        case "file:remove-failed":
          process.stderr.write(`${stamp()}${prefix}  kept     ${maskPath(event.path)}: ${maskWithin(event.message, event.path)}\n`);
          break;
        case "file:missing":
          if (!options.quiet) write(`${prefix}  waiting  ${maskPath(event.path)} (keeping any local copy; watch retries when contents return)`);
          break;
        case "file:gone":
          // Said out loud, always: the server named this path and the local copy was deleted for
          // it. A removal a person did not ask for is not a `--verbose` detail.
          write(`${prefix}  gone     ${maskPath(event.path)} — no longer in this Vault; removed it locally`);
          break;
        case "file:unretrievable":
          // ⚠ **This line used to be the one above**, and it said *"the server no longer has this
          // file; removed it locally"* about a document sitting safely in somebody's Drive that we
          // had merely failed to export — false in both halves, and the local copy really was
          // deleted. So it says the two things that are true and that a person can act on: the file
          // is still there, and here is what stopped it arriving.
          process.stderr.write(
            `${stamp()}${prefix}  kept     ${maskPath(event.path)} — still in the source, but its contents could not be` +
              (event.reason === "too_large"
                ? " downloaded: the file is too large. Splitting it into smaller files will let it sync.\n"
                : " downloaded: the source would not hand them over. Open it where it lives to see why.\n"),
          );
          break;
        case "file:too-large":
          process.stderr.write(
            `${stamp()}${prefix}  too big  ${maskPath(event.path)}: ${formatBytes(event.sizeBytes)}` +
              (event.limitBytes === null ? "" : `, over this server's ${formatBytes(event.limitBytes)} limit`) +
              " — it will not be downloaded\n",
          );
          break;
        case "file:failed":
          process.stderr.write(`${stamp()}${prefix}  failed   ${maskPath(event.path)}: ${maskWithin(event.message, event.path)}\n`);
          break;
        case "file:rejected":
          process.stderr.write(`${stamp()}${prefix}  refused  ${maskPath(event.path)}: ${event.reason}\n`);
          break;
        case "repair:requested":
          write(
            `${prefix}told the server about ${event.missing} missing file${event.missing === 1 ? "" : "s"}: ` +
              `${event.queued} waiting for the server, ${event.available} ready now, ${event.gone} gone` +
              (event.unretrievable === 0 ? "" : `, ${event.unretrievable} that cannot be downloaded`) +
              (event.waitMs > 0 ? ` — waiting ${Math.round(event.waitMs / 1000)}s` : " — trying again now"),
          );
          break;
        case "instructions:failed":
          process.stderr.write(`${stamp()}${prefix}could not update Vault instructions: ${event.message} — retrying next Sync or pulse\n`);
          break;
        case "repair:failed":
          process.stderr.write(
            `${stamp()}${prefix}could not ask the server to prepare: ${event.message} — ` +
              `retrying in ${Math.round(event.waitMs / 1000)}s\n`,
          );
          break;
        case "pulse:sent":
          if (!options.quiet) {
            write(
              `${prefix}pulse: ${event.status === "behind" ? "behind" : "up to date"}` +
                (event.refresh === "idle" ? "" : `, server refresh ${event.refresh}`) +
                ` (next in ${event.intervalSeconds}s)`,
            );
          }
          break;
        case "pulse:degraded":
          process.stderr.write(`${stamp()}${prefix}${event.message}\n`);
          break;
        case "pulse:restored":
          write(`${prefix}the server now supports pulse — switching back to demand-gated syncing`);
          break;
        case "access:suspended":
          process.stderr.write(`${stamp()}${prefix}Platform access suspended (${event.reason}). Your files are preserved. ${event.settingsUrl}\n`);
          break;
        case "access:restored":
          write(`${prefix}Platform access restored — syncing resumes`);
          break;
        case "pulse:stopped":
          if (!options.quiet) write(`${prefix}stopped`);
          break;
        // The two lines that are never quiet: the server has refused, and syncing has stopped. What
        // happens next about a refused version is `watch`'s to say — it tries to update.
        case "client:too-old":
          process.stderr.write(
            `${stamp()}${prefix}the server refuses this version of ${command}` +
              (event.minimumVersion === null ? "" : ` (it needs ${event.minimumVersion} or newer)`) +
              ", so syncing has stopped.\n",
          );
          break;
        case "device:unenrolled":
          process.stderr.write(
            `${stamp()}${prefix}the server no longer accepts this Device, so syncing has stopped — ` +
              `mint a Setup code in the dashboard and run \`${command} enroll <setup-code>\` again.\n`,
          );
          break;
        case "error":
          process.stderr.write(`${stamp()}${prefix}${event.message}\n`);
          break;
        default:
          break;
      }
    },
  };
}
