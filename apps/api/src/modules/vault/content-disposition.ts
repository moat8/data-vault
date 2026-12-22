/**
 * **`content-disposition: attachment`, with a filename a stranger chose**.
 *
 * The name comes from the Manifest path, which comes from a Source, which is somebody's mailbox —
 * so it is attacker-influenced text going into a header. Two rules, and the ADR asks for both
 * spellings:
 *
 * - `filename="…"` — the ASCII fallback every client understands, quoted, with anything that could
 *   end the quoted string or start a new header removed rather than escaped.
 * - `filename*=UTF-8''…` — RFC 5987, percent-encoded, which is what actually carries a name with
 *   Cyrillic or an emoji in it. A client that understands both prefers this one.
 *
 * `attachment` is not decoration either: with `x-content-type-options: nosniff` and an
 * `application/octet-stream` type it is the third statement that this response is a file to save
 * and never a document to render.
 */

/** What a name collapses to when sanitisation leaves nothing usable. */
const FALLBACK_FILENAME = "download";

/**
 * The last segment of a Vault path, made safe to put in a header.
 *
 * Path separators go first — a `filename` is a name, and `../` in one is the prototype's
 * `app.js:1291` sanitisation earning its keep on a client that writes what it is told. Then control
 * characters (a `\r\n` here is header injection), then the quoting characters, then leading dots so
 * a name cannot address a dotfile.
 */
export function downloadFilename(path: string): string {
  const lastSegment = path.split("/").at(-1) ?? "";
  const cleaned = lastSegment
    // Control characters, deliberately: a `\r\n` inside a filename is header injection.
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/["\\]/g, "")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : FALLBACK_FILENAME;
}

/** Everything outside printable ASCII becomes `_` — the fallback is a name, not a transliteration. */
function asciiFallback(filename: string): string {
  const ascii = filename.replace(/[^\u0020-\u007e]/g, "_").replace(/^[_\s]+$/, "");
  return ascii.length > 0 ? ascii : FALLBACK_FILENAME;
}

/** RFC 5987's `ext-value`: percent-encode everything that is not an unreserved attr-char. */
function rfc5987(filename: string): string {
  return encodeURIComponent(filename).replace(/['()*]/g, (character) => {
    return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

export function contentDispositionFor(path: string): string {
  const filename = downloadFilename(path);
  return `attachment; filename="${asciiFallback(filename)}"; filename*=UTF-8''${rfc5987(filename)}`;
}
