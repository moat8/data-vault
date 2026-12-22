import { converterAccepts } from "../../../../platform/converter/index.js";
import { classifyFile } from "../../../../platform/file-content/index.js";
import type { DriveContent } from "./paths.js";

/**
 * **What Drive holds that this Source can land, and what it cannot**.
 *
 * The law is one function, `enumerableClassOf`, and everything else in the plugin defers to it. That
 * is deliberate: the query sent to `files.list` asks only for `trashed = false` and does **not**
 * narrow by `mimeType`, so this file is the single place that decides what an object
 * is. A `q` clause listing mime types would be the same rule in a second dialect, and a mistake in
 * that dialect is a **silent under-enumeration**.
 *
 * The price of not narrowing is list pages, and it is small: a page is 1 000 files for 100 quota
 * units, so a 50 000-file Drive costs 5 000 units of the 325 000 a user has per minute. Listing a
 * photo is cheap.
 *
 * ## Not enumerated is not skipped
 *
 * Unsupported binaries, Slides, Forms and Drawings return `undefined` below, and the Extractor then does nothing
 * at all with them — no Entity, no `forbidden` outcome, no entry in the skip list. A `forbidden` skip downgrades a full read's coverage, so one photo in a
 * person's Drive would disable deletion for their whole Connection, forever and invisibly. *They
 * are not files we failed to read; they are objects that have no reading.*
 */

/** The three native types this corpus's law has an opinion about, plus the two structural ones. */
export const GOOGLE_DOC_MIME_TYPE = "application/vnd.google-apps.document";
export const GOOGLE_SHEET_MIME_TYPE = "application/vnd.google-apps.spreadsheet";
export const GOOGLE_FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
/**
 * **A shortcut is never enumerated**.
 *
 * Not because it has no content — it points at content — but because *a shortcut is not an
 * independent grant*. Following one would let a link inside a selected folder smuggle in a document
 * from a folder the user did not select. The target, if it is itself in the corpus and in the
 * selection, arrives on its own: `files.list` returns every file the account can see, so the target
 * is enumerated at its own location whether a shortcut exists or not.
 *
 * It costs one `Set` and it is the backstop for the duplicate the rule above did not
 * anticipate.
 */
export const GOOGLE_SHORTCUT_MIME_TYPE = "application/vnd.google-apps.shortcut";

/** The export target for a native Doc — live, and the reason no converter is needed. */
export const DOC_EXPORT_MIME_TYPE = "text/markdown";

/**
 * What kind of Drive object this is, from the Source's point of view rather than Drive's.
 *
 * A `spreadsheet` is one *thing* here and several objects in the Vault — one per tab  — which is why this union is not `DriveContent`: `DriveContent` names what lands, and a
 * spreadsheet does not land, its tabs do.
 */
export type DriveObjectClass = "document" | "spreadsheet" | "uploaded_file" | "converted_document" | "converted_book";

/**
 * **The law.** `undefined` means *not an object of this corpus*, which is a stronger statement than
 * *not readable* — see the header.
 *
 * Ordinary uploads use the common format policy. Only excluded JSON/HTML retain Drive's original
 * `text/*` / exact `application/json` and Converter admission. Native resources stay separate.
 */
export function enumerableClassOf(file: { readonly mimeType: string; readonly name: string }): DriveObjectClass | undefined {
  const { mimeType, name } = file;
  if (mimeType === GOOGLE_DOC_MIME_TYPE) return "document";
  if (mimeType === GOOGLE_SHEET_MIME_TYPE) return "spreadsheet";
  if (mimeType.startsWith("application/vnd.google-apps.")) return undefined;
  if (driveJsonHtmlCompatibility(file)) return legacyUploadedClassOf(file);
  const format = classifyFile({ name, mime: mimeType });
  return format.kind === "refused" ? undefined : format.kind === "text" ? "uploaded_file"
    : format.shape === "document" ? "converted_document" : "converted_book";
}

/** Excluded JSON/HTML retain Drive's exact old MIME/name admission and byte handling. */
export function driveJsonHtmlCompatibility(file: { readonly name: string; readonly mimeType: string }, responseMime?: string): boolean {
  return /\.(json|html|htm|xhtml)$/i.test(file.name) || [file.mimeType, responseMime].some((mime) =>
    mime?.split(";")[0]?.trim().toLowerCase().split("/")[1]?.split(/[+.-]/).some((part) => ["json", "html", "xhtml"].includes(part)));
}

export function legacyUploadedClassOf(file: { readonly name: string; readonly mimeType: string }): DriveObjectClass | undefined {
  if (file.mimeType.startsWith("text/") || file.mimeType === "application/json") return "uploaded_file";
  const shape = converterAccepts({ name: file.name, mime: file.mimeType });
  return shape === "document" ? "converted_document" : shape === "book" ? "converted_book" : undefined;
}

/** Whether Drive says this object is a folder — a *consequence* of a path, never an object. */
export function isFolder(mimeType: string): boolean {
  return mimeType === GOOGLE_FOLDER_MIME_TYPE;
}

/**
 * **The same law, restated for the Normalizer's `DriveContent`** — and it is the same function
 * underneath rather than a second table.
 *
 * The Extractor asks `enumerableClassOf` whether an object exists at all; the Normalizer asks this
 * where the object lands. Two callers, two questions, one classification — because a Normalizer that
 * carried its own mime-type table would drift from the Extractor's the first time a type moved.
 *
 * A tab arrives as a `tab` on the raw pocket rather than as a mime type, because Drive has no mime
 * type for *one sheet of a spreadsheet*: the tab is our object, not Drive's.
 */
export function driveContentOf(input: {
  readonly mimeType: string;
  readonly name: string;
  readonly tab: { readonly sheetId: number | string; readonly title: string } | undefined;
}): DriveContent {
  if (input.tab) return { kind: "spreadsheet_tab", sheetId: input.tab.sheetId, tabTitle: input.tab.title };
  const kind = enumerableClassOf(input);
  return { kind: kind === "document" || kind === "converted_document" || kind === "converted_book" ? kind : "uploaded_file" };
}
