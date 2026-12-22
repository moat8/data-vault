import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The per-Local-Vault state directory: claim, sync state and lock live here. */
export const STATE_DIR = ".moat8";
export const STATE_FILE = "state.json";
export const SYNC_STATUS_FILE = "sync-status.json";
export const OWNER_FILE = "owner.json";
export const LOCK_FILE = "lock";

/** Longest single path segment we will create, in UTF-8 bytes (ENAMETOOLONG guard). */
const MAX_SEGMENT_BYTES = 120;

export function stateDir(localPath: string): string {
  return path.join(localPath, STATE_DIR);
}

export function statePath(localPath: string): string {
  return path.join(localPath, STATE_DIR, STATE_FILE);
}

export function syncStatusPath(localPath: string): string {
  return path.join(localPath, STATE_DIR, SYNC_STATUS_FILE);
}

export function ownerPath(localPath: string): string {
  return path.join(localPath, STATE_DIR, OWNER_FILE);
}

export function lockPath(localPath: string): string {
  return path.join(localPath, STATE_DIR, LOCK_FILE);
}

/**
 * Cap one path segment at 120 UTF-8 bytes, keeping the extension and appending a stable
 * hash, so long remote names never trip ENAMETOOLONG locally.
 */
export function capSegment(segment: string): string {
  if (Buffer.byteLength(segment, "utf8") <= MAX_SEGMENT_BYTES) return segment;
  const ext = path.extname(segment);
  const base = segment.slice(0, segment.length - ext.length);
  const hash = crypto.createHash("sha1").update(segment).digest("hex").slice(0, 8);
  let trimmed = base;
  while (trimmed && Buffer.byteLength(`${trimmed}-${hash}${ext}`, "utf8") > MAX_SEGMENT_BYTES) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed}-${hash}${ext}`;
}

const NUL = String.fromCharCode(0);

/**
 * Turn a server-supplied manifest path into a relative path safe to write under the Local
 * Vault, or `null` if it cannot be made safe.
 *
 * The server is not trusted with the local filesystem: `..` is refused outright, and a
 * remote path that would land inside `.moat8/` is redirected, because writing there would
 * let the server overwrite this client's own state.
 */
export function safeRelativePath(value: string): string | null {
  const segments = String(value ?? "")
    .split(NUL)
    .join("")
    .split(/[/\\]+/)
    .filter((segment) => segment && segment !== ".");

  if (!segments.length) return null;
  if (segments.includes("..")) return null;
  // A Windows drive prefix ("C:") would escape the vault just as surely as "..".
  if (segments.some((segment) => /^[A-Za-z]:$/.test(segment))) return null;
  if (segments[0] === STATE_DIR) segments[0] = "_moat8-source";

  return segments.map(capSegment).join(path.sep);
}

/** Resolve existing ancestors too, so two not-yet-created folders behind symlinks share one identity. */
export function resolveLocalPath(folder: string): string {
  const absolute = path.resolve(folder);
  try { return fs.realpathSync(absolute); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(resolveLocalPath(parent), path.basename(absolute));
  }
}
