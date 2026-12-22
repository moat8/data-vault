import { createHash } from "node:crypto";

/**
 * **The path rules the Exporter enforces for every Normalizer**.
 *
 * The Exporter is the one place that decides how a file looks on disk, and these are the rules it
 * applies — separators, the Windows-reserved set and C0 controls become `_`, whitespace is
 * collapsed, the segment is trimmed, and **120 bytes** is the cap with a hash suffix on overflow.
 *
 * ## Bytes, not characters, and that is the whole reason this file exists
 *
 * Every filesystem we ship to measures a name in bytes: ext4's limit is 255 **bytes**, APFS's is
 * 255 UTF-8 bytes, NTFS counts UTF-16 code units. A 120-*character* cap passes a test written in
 * English and fails on a Russian email subject, where every character is two bytes — the failure
 * lands on a user, in a sync, as a file that will not write, and it lands only on the users whose
 * language is not the one the test was written in. So the cap is bytes, the truncation respects
 * UTF-8 boundaries, and `test/path-rules.test.ts` asserts it at exactly 120 bytes on a multi-byte
 * name rather than on `"a".repeat(120)`.
 *
 * 120 rather than 255 leaves room for the rest of a path: a Vault folder, a Connection folder, a
 * month bucket and an extension all have to fit inside the same 255, and Windows' legacy `MAX_PATH`
 * of 260 for the *whole* path is still the constraint on a machine where long paths are not enabled.
 *
 * ## The hash suffix makes truncation injective
 *
 * Two long titles sharing their first 111 bytes truncate to the same thing. The suffix is eight hex
 * characters of the SHA-256 of the **original** segment, so the two differ — which matters because
 * the leaf is also where the stable object id lives, and a collision there is two objects claiming
 * one path. `manifest_files`'s `(vault_id, path)` unique index would then reject the second one
 * loudly, so a collision costs a failed file rather than a silent overwrite; the suffix means it
 * costs neither.
 *
 * ## The leaf is cut around the id, not from the end
 *
 * A leaf shaped `<title>__<id>.md` with a long title loses the **id** to a blind tail cut, and
 * `leafCarriesStableId` then throws — an Entity rejected at export for having a long name. The one
 * shape that escapes it for free is an **id-first** leaf, `<id>__<title>.md`: nothing sits in front
 * of the id, so a blind cut eats the title and the id survives.
 *
 * A month folder listed as a column of sixteen hex
 * characters is sorted by something that orders nothing, and one leaf idiom across the whole Vault
 * (`<readable>__<id>.<ext>`) is worth more than a preserved special case. Drive could never have
 * copied id-first anyway. **So the defect is latent for every Source rather than for one
 * of them**, and the id-first branch below is kept — with its tests — for a Source that does not
 * exist yet rather than for one that stopped being an instance of it.
 *
 * So the leaf gets its own rule, `sanitiseLeaf`: the id token is immovable and **the title is what
 * gives way**, whichever side of the id it sits on. It lives here rather than as a budgeting helper
 * every Normalizer must remember to call — that is the class of obligation the fused Normalizer
 * design exists to delete — and it turns a latent runtime rejection into an impossibility, for
 * every Source and not only Drive.
 */

/** The per-segment cap, in bytes. */
export const MAX_SEGMENT_BYTES = 120;

/** The harder cap on the id token inside a leaf, so an id and a title share one segment. */
export const MAX_ID_TOKEN_BYTES = 64;

/** Eight hex characters plus the `-` that separates them from the truncated stem. */
const HASH_SUFFIX_LENGTH = 8;
const SUFFIX_BYTES = HASH_SUFFIX_LENGTH + 1;

/**
 * Names Windows refuses **with or without an extension** — `CON.txt` fails exactly as `CON` does.
 * Checked case-insensitively against the segment's stem.
 */
const WINDOWS_RESERVED = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);

/**
 * Separators, the Windows-illegal set, and C0 controls plus DEL. All become `_`.
 *
 * **`~` is deliberately absent, and that is load-bearing**. A compound id such as
 * a spreadsheet tab's `<fileId>~<sheetId>` passes through this set unchanged, so the value stored
 * in `manifest_files.source_object_id` and the token appearing in the path are the **same string**
 * — nobody has to know that one is the sanitised form of the other. `:` and `#` were the other
 * candidates, and `:` is in this set. Adding `~` here would break that identity silently, and
 * `test/path-rules.test.ts` asserts it does not.
 */
const ILLEGAL = /[\\/<>:"|?*\u0000-\u001f\u007f]/g;

/** Any run of whitespace — including the tabs and newlines a subject line can carry — collapses to one space. */
const WHITESPACE_RUN = /\s+/g;

/**
 * Sanitises **one** path segment. Not a path: `/` is an illegal character here, not a separator, so
 * a Normalizer cannot smuggle a directory — or a `..` — through a title.
 *
 * Used for every segment but the last. The leaf goes through `sanitiseLeaf`, which knows the id it
 * has to keep.
 */
export function sanitiseSegment(raw: string): string {
  return truncateToBytes(sanitiseCharacters(raw), raw);
}

/**
 * **The leaf's rule: the id survives, the title gives way**.
 *
 * Everything `sanitiseSegment` does, and then — only when the segment overflows — a cut placed
 * around the id token instead of at the end of the name:
 *
 * - **The head gives way first**, so `<title>__<id>.md` loses the title and keeps both the id and
 *   the extension.
 * - **The tail gives way only when the head had nothing left to give** — which is an **id-first**
 *   leaf, `<id>__<title>.md`: nothing sits in front of the id, so the cut lands where it always did
 *   and the output is byte-for-byte what `sanitiseSegment` produced before this function existed.
 *   ⚠ **No shipped Source produces one** — Gmail's is subject-first
 *   — so this arm exists for a Source not yet written, and `test/path-rules.test.ts`, "leaves an
 *   id-first leaf exactly as the plain sanitiser did", is the only thing holding it. That is why
 *   the test stays: it is now the branch's sole caller, not a second opinion about a live one.
 * - **The id token is never touched.** It is already capped at `MAX_ID_TOKEN_BYTES`, which is what
 *   guarantees there is a budget left to spend on the title at all.
 *
 * The hash suffix follows the run that was cut rather than the end of the name, so an extension
 * behind the id stays last and the suffix reads as what it is: the cut title's disambiguator, and
 * the mark of where the cut fell. `…Квартальный планК-903e2617<fileId>.md` — the separator the
 * Normalizer wrote (`__`) is inside the title's run and goes with it, and inventing one back would
 * be the Exporter deciding how a name is punctuated, which is the Normalizer's business.
 *
 * A leaf that does not contain the token is cut blindly, unchanged from before: the Exporter's
 * `leafCarriesStableId` refuses it a line later, and inventing an id here would hand a Normalizer a
 * path it did not design [`exporter.ts`].
 */
export function sanitiseLeaf(raw: string, stableId: string): string {
  const segment = sanitiseCharacters(raw);
  if (Buffer.byteLength(segment, "utf8") <= MAX_SEGMENT_BYTES) return segment;

  const token = stableIdToken(stableId);
  // **`lastIndexOf`, and the direction is load-bearing.** A title may contain the object's own id. Searching forwards would find the *title's* copy, leave an empty
  // head, and send the cut into the tail, taking the extension with it; searching backwards finds the
  // token the Normalizer appended, which is the one that has to survive. For every leaf where the
  // token occurs once — every leaf any built Source produces — the two indexes are the same, so an
  // id-first leaf is untouched whichever direction is searched. `test/path-rules.test.ts`, "cuts
  // around the id the Normalizer appended, not a copy of it inside the title".
  const at = segment.lastIndexOf(token);
  if (at < 0) return truncateToBytes(segment, raw);

  const head = segment.slice(0, at);
  const tail = segment.slice(at + token.length);
  const suffix = hashSuffix(raw);
  const budget = MAX_SEGMENT_BYTES - SUFFIX_BYTES - Buffer.byteLength(token, "utf8");
  const tailBytes = Buffer.byteLength(tail, "utf8");

  if (tailBytes <= budget) return `${clipToBytes(head, budget - tailBytes)}${suffix}${token}${tail}`;
  return `${token}${clipToBytes(tail, budget)}${suffix}`;
}

/** Everything the sanitiser does *except* the length cap, which the two callers apply differently. */
function sanitiseCharacters(raw: string): string {
  let segment = raw.replace(ILLEGAL, "_").replace(WHITESPACE_RUN, " ").trim();

  // Windows strips trailing dots and spaces silently, so a name ending in one is a name that
  // arrives different from how it was written — and a Manifest path that no longer matches the file.
  segment = segment.replace(/[. ]+$/g, "");

  if (segment.length === 0) return "_";

  const stem = segment.split(".")[0] ?? segment;
  if (WINDOWS_RESERVED.has(stem.toLowerCase())) segment = `_${segment}`;

  return segment;
}

/** Eight hex characters of the SHA-256 of the **original**, behind a `-`. */
function hashSuffix(original: string): string {
  return `-${createHash("sha256").update(original, "utf8").digest("hex").slice(0, HASH_SUFFIX_LENGTH)}`;
}

/**
 * Truncates to `MAX_SEGMENT_BYTES` **on a UTF-8 boundary**, appending a hash of the original.
 *
 * A stem that clips to nothing (a segment of one very long grapheme) still gets the suffix, which
 * is a valid, unique, 9-byte name — ugly and addressable beats pretty and colliding.
 */
function truncateToBytes(segment: string, original: string): string {
  if (Buffer.byteLength(segment, "utf8") <= MAX_SEGMENT_BYTES) return segment;
  return `${clipToBytes(segment, MAX_SEGMENT_BYTES - SUFFIX_BYTES)}${hashSuffix(original)}`;
}

/**
 * Keeps as much of `run` as fits in `budget` bytes, **on a UTF-8 boundary**.
 *
 * `Buffer.subarray` on a byte count can land mid-character; decoding that yields U+FFFD, which is a
 * replacement character in a filename and a different one for every truncation point. So the loop
 * drops whole code points until the encoding fits — iterating a string yields code points, so a
 * surrogate pair (an emoji) is never split either. A negative budget keeps nothing, which is why
 * `sanitiseLeaf` needs no guard for an id token wider than the segment.
 */
function clipToBytes(run: string, budget: number): string {
  let bytes = 0;
  let kept = "";
  for (const codePoint of run) {
    const size = Buffer.byteLength(codePoint, "utf8");
    if (bytes + size > budget) break;
    kept += codePoint;
    bytes += size;
  }
  return kept.replace(/[. ]+$/g, "");
}

/**
 * **The leaf must contain the stable object id**.
 *
 * This is what makes a collision *unconstructable* rather than *handled*: two different objects
 * cannot produce the same leaf, because the leaf carries an id that is unique at the provider. The
 * Exporter checks it rather than appending it, so a Normalizer that ignored the rule fails the read
 * instead of silently getting a path it did not design.
 *
 * The token is the id put through the same sanitiser and then capped harder — 64 bytes, so an id and
 * a title can share one 120-byte leaf. A Normalizer builds its leaf with this function, and the
 * Exporter validates with the same one, so the two cannot drift.
 */
export function stableIdToken(stableId: string): string {
  const sanitised = sanitiseSegment(stableId);
  if (Buffer.byteLength(sanitised, "utf8") <= MAX_ID_TOKEN_BYTES) return sanitised;
  return `${clipToBytes(sanitised, MAX_ID_TOKEN_BYTES - SUFFIX_BYTES)}${hashSuffix(stableId)}`;
}

/** Whether a leaf carries the id. The Exporter's rejection, as one function both sides can call. */
export function leafCarriesStableId(leaf: string, stableId: string): boolean {
  return leaf.includes(stableIdToken(stableId));
}
