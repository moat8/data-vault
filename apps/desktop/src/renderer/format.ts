import type { DesktopVaultState } from "../shared/ipc.js";

/**
 * The renderer's presentation helpers — pure string formatting, no DOM. `now` is injected into
 * every time-relative helper (rather than read from `Date.now()` inside) so the whole set is
 * table-testable; the components pass `Date.now()` at render time.
 */

/** Thousands separators, so "12480 files" reads as "12,480 files". */
export const count = (value: number): string => value.toLocaleString("en-US");

/**
 * A relative timestamp: "just now" under a minute, then minutes / hours / days, and an absolute
 * date past a month. `iso` is the Vault's `lastSyncAt` (nullable → "never"); `now` is the epoch
 * millisecond clock the caller reads at render time.
 */
export function formatWhen(iso: string | null, now: number): string {
  if (!iso) return "never";
  const when = new Date(iso);
  const seconds = Math.round((now - when.getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
  if (seconds < 2_592_000) return `${Math.round(seconds / 86_400)} d ago`;
  return when.toLocaleDateString();
}

/**
 * The download indicator's weight/progress numbers, in decimal megabytes with one decimal —
 * `bytes / 1_000_000`, so 45_200_000 reads "45.2 MB" (decimal units, without speed or ETA).
 * The raw byte counts cross IPC; this is the only place they become words.
 */
export function formatMegabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/**
 * The Settings panel's "last checked" line: a relative timestamp — "just now" under a minute, then
 * minutes / hours / days with correct singular/plural. `iso` is `lastUpdateCheckAt`;
 * `now` is injected (a `Date`) so every bucket is reachable in a table without mocking the clock.
 */
export function formatRelativeTime(iso: string, now: Date): string {
  const seconds = Math.round((now.getTime() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) {
    const minutes = Math.round(seconds / 60);
    return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  }
  if (seconds < 86_400) {
    const hours = Math.round(seconds / 3600);
    return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  }
  const days = Math.round(seconds / 86_400);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** A card is 300px wide; the tail of a path identifies a folder, its head rarely does. */
export function shortPath(value: string): string {
  if (value.length <= 34) return value;
  const separator = value.includes("\\") ? "\\" : "/";
  const segments = value.split(/[/\\]/).filter(Boolean);
  return `…${separator}${segments.slice(-2).join(separator)}`;
}

/** The one-line facts under a card's sentence: file count, when it last synced, what is still waiting. */
export function factsLine(vault: DesktopVaultState, now: number): string {
  if (vault.trackedFiles === 0 && !vault.lastSyncAt) return "No files yet";
  const parts = [`${count(vault.trackedFiles)} files`];
  if (vault.lastSyncAt) parts.push(`synced ${formatWhen(vault.lastSyncAt, now)}`);
  if (vault.missingFiles > 0) parts.push(`${count(vault.missingFiles)} waiting on the server`);
  return parts.join(" · ");
}
