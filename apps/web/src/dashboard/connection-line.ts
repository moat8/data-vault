import type { ArchiveStatusWire, DashboardConnectionState, DashboardConnectionWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { calendarDay, count, relativeTime } from "../format/intl.js";
import type { BadgeTone } from "../ui/Badge.js";

/**
 * And this is that function. Everything a card says about a Connection is
 * decided here from four fields — `state`, the two timestamps, and the file count — and a component
 * only places the results.
 *
 * **Never derived here, because it is never rendered anywhere**: provider error
 * text, an HTTP status, a SQLSTATE, any id, the internal state strings, a `Technical details` block,
 * or the Source Runtime's eight-outcome vocabulary. None of them is on this wire either — the
 * schema is the enforcement point — so this file has nothing to filter, which is the shape a closed
 * vocabulary should have.
 */

/**
 * The comparison is the whole rule: `last_read_failed_at > last_read_at` means the most recent thing
 * that happened to this Connection was a failure. One failed read is enough — there is no
 * consecutive-failure counter, because the Source Runtime has already spent its own backoff before
 * returning `failed`, and the next pulse clears the line within the pulse interval if it was
 * transient.
 *
 * A discriminated union rather than a string, so a test can assert *which* branch a pair of
 * timestamps takes without asserting the English that branch happens to say today.
 */
export type ReadLine =
  | { readonly kind: "failed" }
  | {
      readonly kind: "reading";
      /** Source objects this read has got through. `null` while the listing has counted none. */
      readonly done: number | null;
      /** The corpus this read counted, when it counted one. `null` for every listing pass. */
      readonly of: number | null;
      /** Provider responses completed — the listing phase's only evidence of life. */
      readonly requests: number;
      /** When any of the three above last moved. Rendered as recency, never as a verdict. */
      readonly movedAt: string;
    }
  | { readonly kind: "read"; readonly at: string }
  | { readonly kind: "never" };

/**
 * **Ranking: `failed` > `reading` > `read` > `never`**.
 *
 * `reading` outranks `read` because a read in flight is newer information than the last one that
 * landed. It deliberately does **not** outrank `failed`: the failed line is the only line on this
 * screen that asks a person to keep an eye on something, and a progress line that appeared for
 * thirty minutes and vanished for forty-five seconds would make a persistently failing Source
 * hardest to see exactly when it is failing most often. When disclosure and reassurance conflict. The failed line's
 * own promise — *we keep trying* — is not contradicted by the read that is the trying.
 *
 * The `read_progress` object is **already gated on the server**: it is `null` unless a refresh job
 * exists for the Vault *and* its own moved-at is recent. So there is nothing to re-decide here, and
 * a `reading: true` card with no progress is a Connection waiting its turn in the Vault's loop —
 * which is the truth, and is rendered as the line it would have had anyway.
 */
export function readLineFor(
  connection: Pick<DashboardConnectionWire, "last_read_at" | "last_read_failed_at" | "read_progress">,
): ReadLine {
  const { last_read_at: read, last_read_failed_at: failed, read_progress: progress } = connection;

  // Comparing the ISO strings would be *almost* right and wrong at an offset boundary; both are
  // instants and instants compare as numbers.
  if (failed !== null && (read === null || Date.parse(failed) > Date.parse(read))) return { kind: "failed" };
  if (progress !== null) {
    return { kind: "reading", done: progress.done, of: progress.of, requests: progress.requests, movedAt: progress.moved_at };
  }
  if (read !== null) return { kind: "read", at: read };
  return { kind: "never" };
}

/**
 * **One bar that never changes shape**.
 *
 * Indeterminate until a denominator exists, determinate the moment one does — Apple's HIG permits
 * switching a bar from indeterminate to determinate and forbids switching *style*, and Carbon and
 * Material 3 say the same. **Never a spinner**, because a spinner cannot become a bar.
 *
 * Two rules the number obeys and one it does not:
 *
 * - **The bar never reads zero.** A read that has started has started, and a bar at zero says
 *   nothing is happening while something is.
 * - **It may fall**, because the coverage number behind it may: a hundred conversations changing
 *   upstream genuinely drops it, and clamping to a high-water mark would hide a real regression.
 * - **It is never a percentage on screen.** This function answers a fraction for a CSS width and for
 *   `aria-valuenow`, and no branch of `readLineSentence` renders one.
 */
export function readingBar(line: Extract<ReadLine, { kind: "reading" }>): { readonly fraction: number | null } {
  if (line.of === null || line.done === null || line.of <= 0) return { fraction: null };
  const FLOOR = 0.04;
  return { fraction: Math.min(1, Math.max(FLOOR, line.done / line.of)) };
}

/**
 * **The pair the wire serves, as one string**  — `source_name`
 * always, `account_label` joined on after it only when there is one. The card renders the two fields
 * on two lines and does not call this; it is for the surfaces with room for only one — the
 * read-failure sentence below, and `/devices`, `/account` and the setup-code list, which call this
 * rather than `copy.devices.sourceName` directly. Delegating here
 * rather than a second copy of the join keeps its wording — the separator, the omission when there is
 * nothing to add — decided once.
 */
export function connectionLabel(sourceName: string, accountLabel: string | null): string {
  return copy.devices.sourceName(sourceName, accountLabel);
}

/** The sentence for a line. `now` is an argument so the test does not have to mock a clock. */
export function readLineSentence(line: ReadLine, sourceName: string, now: number = Date.now()): string {
  switch (line.kind) {
    case "failed":
      return copy.sources.readFailed(sourceName);
    case "reading":
      // The three sentences are the three honestly different things there are to say; which one is
      // chosen is decided by which numbers exist, never by which phase the server named. A phase is
      // a discriminator the server uses to keep `of` and `done` consistent — putting it on screen
      // would be rendering an internal word, which `copy.ts` bans.
      if (line.done === null) return copy.sources.readingRequests(count(line.requests));
      if (line.of === null) return copy.sources.readingCount(count(line.done));
      return copy.sources.readingCoverage(count(line.done), count(line.of));
    case "read":
      return copy.sources.lastRead(relativeTime(line.at, now));
    case "never":
      return copy.sources.neverRead;
  }
}

/**
 * **The one facts line** — the Connection's file count, from `count(manifest_files)` by
 * `connection_id`. Zero is its own sentence rather than `0 files`, because a Connection that has
 * legitimately synced nothing and one that has not been read yet look identical as a number.
 */
export function fileCountLine(files: number): string {
  return files === 0 ? copy.sources.noFiles : copy.sources.fileCount(count(files), files);
}

/**
 * ⚠⚠ **The one sentence that says a source holds less than was asked for**.
 *
 * `null` is the ordinary answer and it is silence, not a blank: the server sends the pair only where
 * a source can measure how far back it reaches, a read has measured it, the source declares a
 * horizon to compare against, **and** the two dates differ by more than a day. So there is nothing to
 * re-decide here and deliberately no threshold of this file's own — a client that applied its own
 * tolerance would be a second copy of the rule, disagreeing with the server the first time either
 * moved.
 *
 * ⚠ **Both dates are formatted the same way**, from the same generator, because the sentence's whole
 * point is that the reader compares them. One rendered as a calendar day and the other as a relative
 * time would be two facts rather than one comparison.
 */
export function coverageLine(connection: Pick<DashboardConnectionWire, "coverage" | "archive_reach">): string | null {
  if (connection.archive_reach !== undefined) return connection.archive_reach === null ? null : copy.sources.oldestRetainedDay(calendarDay(connection.archive_reach));
  const { coverage } = connection;
  if (coverage === null) return null;
  return copy.sources.archiveReachesBack(calendarDay(coverage.from), calendarDay(coverage.requested));
}

/** Lifecycle is server-owned and separate from the latest recent read. */
export function archiveStateLine(status: ArchiveStatusWire | undefined): string | null {
  if (status === undefined || status.kind === null || status.state === "idle") return null;
  const reread = status.kind === "reread";
  if (status.waiting_for_device) return reread ? copy.sources.rereadCold : copy.sources.archiveCold;
  switch (status.state) {
    case "queued": return reread ? copy.sources.rereadQueued : copy.sources.archiveQueued;
    case "reading": return reread ? copy.sources.rereadReading : copy.sources.archiveReading;
    case "paused": return reread ? copy.sources.rereadPaused : copy.sources.archivePaused;
    case "completed": return reread ? copy.sources.rereadCompleted : copy.sources.archiveCompleted;
  }
}

/**
 * **The badge's tone: tariff pause and `needs_reconnect` use the warning tone.**
 *
 * The mapping lives here rather than in `Badge`, which does not know what a Connection is, and there
 * is no `danger` tone in it.
 */
export function stateTone(state: DashboardConnectionState, tariffPaused = false): BadgeTone {
  if (tariffPaused) return "warning";
  switch (state) {
    case "active":
      return "success";
    case "needs_reconnect":
      return "warning";
  }
}
