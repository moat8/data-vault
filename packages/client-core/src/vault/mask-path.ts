import crypto from "node:crypto";

/** How much of the digest to keep: enough that two different files practically never collide. */
const MASK_TOKEN_LENGTH = 8;
/** Anything longer is not really a file type, so it is dropped rather than echoed. */
const MAX_EXTENSION_LENGTH = 10;

/**
 * Reduce a Vault file path to its **service** and a stable token: `gmail/2026/07/Invoice.pdf`
 * becomes `gmail/[a1b2c3d4].pdf`.
 *
 * A synced file's name IS the user's private data — "Divorce papers.docx", "Offer — Acme.pdf".
 * A log written to catch sync anomalies must never be the thing that publishes their document
 * titles the moment they mail it to support. What diagnosis actually needs is which connector
 * misbehaves, how big the file was and how long it took — never what it was called.
 *
 * Everything after the first segment is collapsed, not just the basename: an intermediate
 * directory (`notion/Personal/Therapy notes/…`) is exactly as revealing as the filename.
 *
 * The token is a plain unsalted digest, so the same file reads the same across sessions and
 * installs — "this one file has failed 40 times" is a question the log must still answer.
 * That is a deliberate trade: someone holding a guess-list could confirm a name. Salting per
 * install would close that and destroy the correlation the log exists for.
 */
export function maskPath(relative: string): string {
  const segments = relative.split(/[/\\]+/).filter((segment) => segment && segment !== ".");
  if (segments.length === 0) return "[empty]";

  // With a single segment there is no service to keep — the whole thing is the file.
  const service = segments.length > 1 ? segments[0] : null;
  const rest = segments.slice(service === null ? 0 : 1).join("/");
  const token = crypto.createHash("sha1").update(rest).digest("hex").slice(0, MASK_TOKEN_LENGTH);
  const masked = `[${token}]${extensionOf(segments[segments.length - 1] ?? "")}`;
  return service === null ? masked : `${service}/${masked}`;
}

/**
 * Mask any mention of `raw` (or just its filename) inside a free-text message.
 *
 * `file:failed` carries up to 200 characters of the server's own error body, and a server is
 * perfectly likely to quote the path it could not serve — which would put the name straight
 * back into the log the `path` field just masked. This is the one case where free text CAN be
 * scrubbed reliably, because the event hands us the exact string to look for.
 */
export function maskWithin(message: string, raw: string): string {
  const masked = maskPath(raw);
  let out = replaceAll(message, raw, masked);
  // Servers often name only the file, not the whole path.
  const basename = raw.split(/[/\\]+/).filter(Boolean).pop();
  if (basename && basename !== raw) out = replaceAll(out, basename, masked);
  return out;
}

/** Literal (non-regex) replacement of every occurrence, safe for arbitrary filenames. */
function replaceAll(haystack: string, needle: string, replacement: string): string {
  if (!needle) return haystack;
  return haystack.split(needle).join(replacement);
}

/**
 * The file's extension, kept because it is a type rather than a name — "every PDF is failing"
 * is a real diagnosis, and `.pdf` identifies nobody. A leading-dot name (`.env`) has none.
 */
function extensionOf(segment: string): string {
  const dot = segment.lastIndexOf(".");
  if (dot <= 0) return "";
  const extension = segment.slice(dot);
  return extension.length <= MAX_EXTENSION_LENGTH ? extension : "";
}
