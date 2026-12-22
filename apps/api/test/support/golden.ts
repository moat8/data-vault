import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExportedFile, Exporter } from "../../src/modules/export/exporter.js";
import type { Normalizer } from "../../src/modules/export/vault-file.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { EnumerationDeclaration } from "../../src/modules/ingestion/source-plugin.js";

/**
 * **Golden files for Normalizers**.
 *
 * One call hands an Entity to its Source's Normalizer **and the real Exporter** — so the sanitiser,
 * the segment cap and the id-carrying leaf all run — and holds one file it lands as against two
 * committed files under `test/golden/<sourceType>/`:
 *
 * - `<case>.<ext>` — the bytes, byte for byte, `<ext>` being the leaf's extension;
 * - `<case>.path` — the Vault path, one line.
 *
 * The path is a file of its own rather than a header inside the golden, because the golden is the
 * exact bytes a Device receives and nothing may be written into it that the Device would not get.
 * The committed path names the committed bytes file, so a renderer change that changes the leaf's
 * extension fails as a changed path, like any other move.
 *
 * ## A case is one file; an Entity may land as several
 *
 * And a PostgreSQL relation lands as its rows and a summary beside
 * them. So a case of such an Entity **names the kind it pins**, and
 * the kind is in its files' names: `t1-orders.postgresRows.csv` + `t1-orders.postgresRows.path`
 * beside `t1-orders.postgresSummary.md` + `t1-orders.postgresSummary.path`, two cases of one Entity.
 * A case of an Entity that lands as one file may name no kind, and its files are `<case>.<ext>` +
 * `<case>.path`. Refused rather than half-compared:
 *
 * - a case that names no kind, of an Entity that lands as several files;
 * - a case that names a kind its Entity did not land;
 * - a case whose file is an unretrievable object, which has no bytes.
 *
 * ## A golden diff is a renderer change
 *
 * Every file already on a Device was rendered by the old code, and for a Source that does not render
 * its whole corpus on every read nothing re-renders it until its cursor is taken away. So a golden
 * diff is never "update the snapshot": it ships with the cursor reset `source-plugin.ts` prescribes
 * for the Source's enumeration (*EnumerationDeclaration*, "the prescription is two statements"), and
 * the failure says so and prints that reset. That is why the harness takes the **Source** — its
 * Normalizer and its declaration together — rather than a bare Normalizer: the right reset depends
 * on the declaration, and a copy of it here would drift. A message that only said *snapshot
 * mismatch* would teach people to update the snapshot.
 *
 * ## The update flag
 *
 * The files are written **only** when `UPDATE_GOLDEN=1` is set (or a test passes `update: true`),
 * and a run without it never writes one — not even a missing one. The rewritten files are then
 * reviewed like code: a golden diff without a stated reason is a review stop.
 */

/** What of a Source a golden case needs: a `SourcePlugin` is one. */
export interface GoldenSource<TRaw> {
  readonly sourceType: string;
  readonly normalizer: Normalizer<TRaw>;
  readonly enumeration: EnumerationDeclaration;
}

export interface GoldenOptions {
  /** Where the case's two files live. `test/golden/<sourceType>/` by default. */
  readonly directory?: string;
  /** Rewrite the files instead of comparing. `UPDATE_GOLDEN=1` by default. */
  readonly update?: boolean;
  /**
   * The kind of the one file this case pins, among the several its Entity lands as; the case's files
   * are then `<case>.<kind>.<ext>` and `<case>.<kind>.path`. Unset, the Entity must land as one file.
   */
  readonly kind?: string;
}

const GOLDEN_ROOT = fileURLToPath(new URL("../golden/", import.meta.url));
const UPDATE_COMMAND = "UPDATE_GOLDEN=1";
/** Unchanged lines printed around a changed run, as a unified diff prints them. */
const CONTEXT_LINES = 3;
/** Changed lines printed per side before the rest is counted rather than shown. */
const MAX_HUNK_LINES = 60;

const exporter = new Exporter();

export function expectGoldenFile<TRaw>(
  name: string,
  source: GoldenSource<TRaw>,
  entity: Entity<TRaw>,
  options: GoldenOptions = {},
): void {
  if (entity.sourceType !== source.sourceType) {
    throw new Error(
      `golden case "${name}" hands a ${entity.sourceType} Entity to the ${source.sourceType} Source's Normalizer`,
    );
  }
  const rendered = render(name, entity, source.normalizer, options.kind);
  const directory = options.directory ?? join(GOLDEN_ROOT, source.sourceType);
  const update = options.update ?? process.env.UPDATE_GOLDEN === "1";
  const stem = options.kind === undefined ? name : `${name}.${options.kind}`;
  const pathFile = join(directory, `${stem}.path`);
  const bytesFileOf = (path: string): string => join(directory, `${stem}${extname(path)}`);
  const bytesFile = bytesFileOf(rendered.path);
  // The committed path names its own bytes file, so a renderer change that changes the extension is held
  // as a changed path — with its cursor reset — rather than read as a golden nobody has written yet.
  const committedPath = existsSync(pathFile) ? readFileSync(pathFile, "utf8").replace(/\n$/, "") : undefined;
  const committedBytesFile = committedPath === undefined ? bytesFile : bytesFileOf(committedPath);

  if (update) {
    mkdirSync(directory, { recursive: true });
    if (committedBytesFile !== bytesFile) rmSync(committedBytesFile, { force: true });
    writeIfChanged(bytesFile, rendered.content);
    writeIfChanged(pathFile, Buffer.from(`${rendered.path}\n`, "utf8"));
    return;
  }

  if (committedPath === undefined || !existsSync(committedBytesFile)) {
    const missing = [committedBytesFile, pathFile].filter((file) => !existsSync(file));
    throw new Error(
      `golden case "${name}" has no committed ${missing.join(" or ")}. ` +
        `Run the test with ${UPDATE_COMMAND} to write it, read it, and commit it.`,
    );
  }

  const committedBytes = readFileSync(committedBytesFile);
  const pathChanged = committedPath !== rendered.path;
  const bytesChanged = !committedBytes.equals(rendered.content);
  if (!pathChanged && !bytesChanged) return;

  const sections = [
    `golden case "${name}" (${source.sourceType}) no longer renders what is committed. This is a renderer change.`,
    "",
    ...cursorReset(source),
    "",
    `If the change is meant, rerun with ${UPDATE_COMMAND} and commit the golden diff with its reason` +
      (source.enumeration.kind === "alwaysFull" ? "." : " and the reset."),
  ];
  if (pathChanged) {
    // Quoted, so a stray `\r` or a trailing space is visible rather than two identical-looking lines.
    sections.push(
      "",
      `The path changed (${pathFile}):`,
      `-${JSON.stringify(committedPath)}`,
      `+${JSON.stringify(rendered.path)}`,
    );
  }
  if (bytesChanged) {
    sections.push(
      "",
      `The bytes changed (${committedBytesFile}), ${firstDifference(committedBytes, rendered.content)}:`,
    );
    const committedText = committedBytes.toString("utf8");
    const renderedText = rendered.content.toString("utf8");
    sections.push(
      committedText === renderedText
        ? "(the two differ only in bytes that are not valid UTF-8, so the text reads the same)"
        : lineDiff(committedText, renderedText),
    );
  }
  throw new Error(sections.join("\n"));
}

/**
 * The reset `source-plugin.ts` prescribes for a renderer change, by the Source's declaration.
 *
 * - `census`: both statements — the versions are what the diff compares, the cursor is whether the
 *   diff runs at all. No `cursor_reset`: a census Source's cursor is a quiescence token, not a
 *   position, and the view answers `census` whatever the column says.
 * - `incremental` and `pushOnly`: the cursor, with `cursor_reset` stamped in the same statement, or
 *   the dashboard says `never_read` about a Connection read for months. The reason is the migration
 *   author's sentence, so it is left as a placeholder rather than worded here.
 * - `alwaysFull`: nothing — every read renders every file, so the next one repairs them all.
 */
function cursorReset(source: Omit<GoldenSource<unknown>, "normalizer">): string[] {
  const where = `where source_type = '${source.sourceType}'`;
  const intro = [
    `Every ${source.sourceType} file already on a Device was rendered by the old code, so a renderer change ships`,
    `with the cursor reset source-plugin.ts prescribes for a ${source.enumeration.kind} Source, in the migration that carries it:`,
    "",
  ];
  switch (source.enumeration.kind) {
    case "census":
      return [
        ...intro,
        `  update manifest_files set source_version = null ${where};`,
        `  update connections set cursor = null ${where};`,
      ];
    case "incremental":
    case "pushOnly":
      return [
        ...intro,
        "  update connections set cursor = null,",
        "    cursor_reset = jsonb_build_object('at', now(), 'reason', '<what changed in the renderer>')",
        `    ${where} and cursor is not null;`,
      ];
    case "alwaysFull":
      return [
        `A ${source.sourceType} Source reads in full on every read (alwaysFull), so its next read re-renders every`,
        "file already on a Device: it ships with no cursor reset.",
      ];
  }
}

/** Through the real Exporter, and one file with bytes — the Entity's only one, or the one of `kind`. */
function render<TRaw>(
  name: string,
  entity: Entity<TRaw>,
  normalizer: Normalizer<TRaw>,
  kind: string | undefined,
): { readonly path: string; readonly content: Buffer } {
  const files = exporter.export(entity, normalizer);
  const kinds = files.map((landed) => JSON.stringify(landed.object.kind)).join(", ");
  let file: ExportedFile | undefined;
  if (kind === undefined) {
    if (files.length > 1) {
      throw new Error(
        `golden case "${name}" landed as ${files.length} files (kinds ${kinds}); a case of an Entity that lands ` +
          "as several files names the kind it pins",
      );
    }
    file = files[0];
  } else {
    // At most one: the Exporter refuses two files of one kind [`exporter.ts` refusal 4].
    file = files.find((landed) => landed.object.kind === kind);
    if (file === undefined) {
      throw new Error(
        `golden case "${name}" pins the kind ${JSON.stringify(kind)}, but its Entity landed as kinds ${kinds}`,
      );
    }
  }
  if (file === undefined) {
    // Unreachable through the Exporter, which refuses a Normalizer that produced nothing [refusal 3].
    throw new Error(`golden case "${name}" landed as no file`);
  }
  if (file.content === undefined) {
    throw new Error(`golden case "${name}" landed as an unretrievable object, which has no bytes to hold`);
  }
  return { path: file.object.path, content: Buffer.from(file.content) };
}

function writeIfChanged(file: string, bytes: Buffer): void {
  if (existsSync(file) && readFileSync(file).equals(bytes)) return;
  writeFileSync(file, bytes);
}

/**
 * Where the first differing character is, and what it is on each side — because the one changed byte
 * a golden exists to catch is as often a no-break space or a stray `\r` as a letter, and a line diff
 * alone prints two lines that look the same. The offset is the start of the character the first
 * differing byte belongs to, so the offset and the character it names agree.
 */
function firstDifference(committed: Buffer, rendered: Buffer): string {
  let offset = 0;
  while (offset < committed.length && offset < rendered.length && committed[offset] === rendered[offset]) offset++;
  // A differing continuation byte belongs to a character whose first bytes both sides share: start
  // there instead, at most three bytes back (a UTF-8 character is four bytes at most).
  for (let back = 0; back < 3 && offset > 0 && isContinuation(committed[offset] ?? rendered[offset]); back++) offset--;
  const line = committed.subarray(0, offset).toString("utf8").split("\n").length;
  return (
    `first at byte ${offset} (line ${line}): committed ${describeCharAt(committed, offset)}, ` +
    `rendered ${describeCharAt(rendered, offset)}`
  );
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function describeCharAt(bytes: Buffer, offset: number): string {
  if (offset >= bytes.length) return "end of file";
  const codePoint = bytes.subarray(offset, offset + 4).toString("utf8").codePointAt(0) ?? 0;
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")} ${JSON.stringify(String.fromCodePoint(codePoint))}`;
}

/**
 * A unified-style diff of the one changed run: the common head and tail are trimmed, the lines between
 * are printed as `-` (committed) and `+` (rendered), with a little unchanged context either side.
 */
function lineDiff(committed: string, rendered: string): string {
  const before = committed.split("\n");
  const after = rendered.split("\n");
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }

  const out = [`@@ changed from line ${start + 1} @@`];
  for (const line of before.slice(Math.max(0, start - CONTEXT_LINES), start)) out.push(` ${line}`);
  out.push(...diffLines(before.slice(start, endBefore), "-"));
  out.push(...diffLines(after.slice(start, endAfter), "+"));
  for (const line of before.slice(endBefore, endBefore + CONTEXT_LINES)) out.push(` ${line}`);
  return out.join("\n");
}

/** One side of the changed run, each line marked, and cut off at `MAX_HUNK_LINES` with a count. */
function diffLines(lines: readonly string[], marker: "-" | "+"): string[] {
  const shown = lines.slice(0, MAX_HUNK_LINES).map((line) => `${marker}${line}`);
  if (lines.length > MAX_HUNK_LINES) shown.push(`${marker}… ${lines.length - MAX_HUNK_LINES} more lines`);
  return shown;
}
