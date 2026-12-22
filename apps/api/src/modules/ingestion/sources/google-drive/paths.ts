import { stableIdToken } from "../../../export/path-rules.js";

/**
 * **Where a Drive object lands in the Vault**.
 *
 * One pure function over plain data: *what Drive told us about this file* in, the segments it lands
 * at out. No I/O, no Nest, no `Entity`, no Drive API response shape — which is deliberate on both
 * ends. A path is the one part of a
 * read that is worth testing without a provider. and a module that took an `Entity` could not be.
 *
 * ## What it does not do, and why each absence is a decision
 *
 * **It does not sanitise.** The segments below are raw: a title with a `/` in it comes back with the
 * `/` still in it. The Exporter is the one place that decides how a name looks on disk
 * [`vault-file.ts`: *"Sanitised by the Exporter, never by the Normalizer"*], and sanitising here
 * would run the rules twice — a second hash suffix on an already-truncated name, for a title nobody
 * shortened. `test/google-drive-paths.test.ts`, "hands the Exporter raw segments and lets it do the
 * sanitising", is what holds that.
 *
 * **It does not know a mime type.** It takes a `DriveContent` kind instead. and that decision belongs to the plugin. not
 * to the path scheme. Where an object lands, once it has been decided that it lands anywhere, does
 * not depend on its mime type. So the mapping from `mimeType` to a kind stays in the plugin, where
 * the enumeration law already lives.
 *
 * **It does not validate.** Every input yields a path; nothing throws. An id that is empty, blank or
 * control-bearing is refused by `providerObjectId` at the one door that already exists
 * [`provider-object-id.ts`], and a second refusal here would be a second rule to keep in step with
 * the first.
 *
 * ## What the plugin author still has to supply
 *
 * Three classifications, all of them Drive facts rather than path facts: which `DriveContent` an
 * object is; which `DriveResidence` it sits in — *shared with me* is Drive's own statement and the
 * signal for the flat bucket, `driveId` is the signal for a shared drive; and the
 * resolved ancestor chain, roots excluded. Then `providerObjectId(placement.sourceObjectId)` for the
 * Entity, and `placement.kind` for the `VaultFile`.
 */

/**
 * **The top segment names the corpus, not the connector**.
 *
 * Google Docs and Google Sheets are never built as Sources of their own [spec: several Google Drive
 * accounts in one Vault, ruled 2026-09-17], so Drive is the only route any of them reaches a Vault
 * by, and this segment names what a person recognises rather than the plugin that wrote it.
 *
 * Rejected: a display-name prefix (`Google Drive/`). It reads better, it is renameable, and a
 * renamed prefix moves every file in the Vault.
 */
export const GOOGLE_DRIVE_CORPUS_SEGMENT = "google_drive";

/**
 * **Drive's own sidebar is the top of the tree**  — the mental model the user already
 * has and did not have to be taught.
 *
 * **Fixed English constants, never localised and never a display name.** Translating them, or
 * deriving them from a label we might rename, would move every file in the Vault on a locale change,
 * and a move reads on a Device as delete-then-create. That is the whole
 * reason they are `const` strings here rather than anything computed, and
 * `test/google-drive-paths.test.ts`, "names the three sidebar segments in fixed English", asserts
 * the literals so a well-meaning i18n pass has to delete a test to land.
 *
 * My Drive gets a segment of its own; Drive's root folder does not appear twice. Hanging My Drive's
 * files directly under the corpus segment would make the tree asymmetric the moment a shared drive
 * exists, with one root's files a level shallower than another's for no reason a user could infer.
 */
export const MY_DRIVE_SEGMENT = "My Drive";
export const SHARED_DRIVES_SEGMENT = "Shared drives";
export const SHARED_WITH_ME_SEGMENT = "Shared with me";

/** The Normalizer's own punctuation between the readable half of a leaf and the id it must carry. */
const LEAF_ID_SEPARATOR = "__";

/**
 * The prototype's own extension recogniser (`exporter.js:190`), used the other way up.
 *
 * It matched a trailing extension in order to **replace** it with `.md`. and the settled scope is *no converter*. so nothing is
 * converted and nothing is renamed. Same regex, opposite conclusion: what it matches is kept.
 */
const OWN_EXTENSION = /\.[A-Za-z0-9]{1,8}$/;

/**
 * **What kind of thing landed**, which is also the `VaultFile.kind` and half of Manifest identity.
 *
 * `spreadsheet_tab` is fixed. A native Google Doc, and an uploaded text file taken as bytes. They
 * are the Source's own vocabulary [`entity.ts`] and nothing outside this corpus reads them.
 *
 * Binaries, Slides, Forms and Drawings have no member here **because they are not enumerated at
 * all**  — not skipped, not `forbidden`, not files we failed to read. An object with
 * no reading has no path, so it has no kind either.
 */
export type DriveContent =
  /** A native Google Doc. `files.export` → `text/markdown`, so the leaf ends `.md`. */
  | { readonly kind: "document" }
  | { readonly kind: "converted_document" }
  | { readonly kind: "converted_book" }
  /**
   * An uploaded text file, fetched as bytes. Its extension is **its own**, taken off its Drive name.
   */
  | { readonly kind: "uploaded_file" }
  /**
   * **One tab of a spreadsheet, which is its own object**.
   *
   * Not one Entity landing as twelve `.csv`s: the Exporter stamps one `sourceObjectId` per Entity
   * and only `kind` varies between its files, so twelve tabs would be twelve rows with one identity
   * [`vault-file.ts`]. Each tab therefore carries `<fileId>~<sheetId>` for an id, and a removed tab
   * behaves correctly for free — it stops being named by the census, and the next read removes it
   * through the one gated path. ⚠ That is also why Drive's census asks the
   * Sheets API for a tab list per spreadsheet: an id this file invented is an id no census could
   * produce, so the objects the Manifest holds have to be the objects the listing names
   * [`extractor.ts`, `#tabsOf`].
   */
  | { readonly kind: "spreadsheet_tab"; readonly sheetId: number | string; readonly tabTitle: string };

export type DriveObjectKind = Exclude<DriveContent["kind"], "converted_document" | "converted_book">;

/**
 * **Which of Drive's three roots the object sits under, and the folder chain beneath it**.
 *
 * `folders` is the resolved ancestor chain, outermost first, **excluding the root** — the arm
 * already names it, and including it would put `My Drive/My Drive/` in every path. The names carry
 * **no id**, which item 2 justifies rather than assumes: uniqueness is guaranteed one level down,
 * because every leaf carries its object's id, so no two objects can ever claim one path however
 * their directories collapse. What a name collision costs is *merging* — two same-named sibling
 * folders' contents appear in one Vault directory — which is a fidelity loss and not a correctness
 * one. `google_drive/<account>/My Drive/Work__1Ab…/Q3__1Cd…/notes__1Ef….md` was the alternative, and an
 * unreadable Vault is the one thing this Vault must not be.
 *
 * Rejected: **ids on the drive segment only** — stable there and unstable everywhere else, which is
 * an inconsistency a reader has to memorise rather than derive.
 */
export type DriveResidence =
  | { readonly kind: "my-drive"; readonly folders: readonly string[] }
  /**
   * A shared drive: one segment per drive, named and carrying no id. Drive permits two shared drives
   * with the same name, and two of them merge — see above, and
   * `test/google-drive-paths.test.ts`, "merges two shared drives that share a name, and still gives
   * their files distinct paths".
   */
  | { readonly kind: "shared-drive"; readonly driveName: string; readonly folders: readonly string[] }
  /**
   * **A file with no readable ancestry, and it is flat**  — which is why this arm has
   * no `folders` at all rather than an empty one a caller could fill.
   *
   * The ancestry is by definition not visible, so there is nothing to nest under, and inventing a
   * placeholder chain would put folder names in a path that no folder we can see corresponds to.
   * The signal is Drive's own `sharedWithMeTime` on the file resource. *"the time that the file was
   * shared with the requester"*, read as a boolean by `drive-api.ts`'s `isSharedWithMe`. and **not a
   * failed parent walk**. failing into a
   * flat, honest location beats failing into a guessed path.
   *
   * *"Shared with me"* is a Drive view rather than a folder, and that is exactly why it is a fixed
   * constant here alongside the other two rather than something derived from the corpus.
   */
  | { readonly kind: "shared-with-me" };

/**
 * **Just what a path needs to know about a Drive object.** Not a Drive API resource and not an
 * `Entity`.
 */
export interface DriveObject {
  /**
   * **The Connection's Google account, and the path's second segment**. Exactly `connections.provider_account_id` — an identity, not a display name, so the
   * fixed-English rule for our own segments does not reach it, and it cannot change under a
   * Connection because a reconnect onto another account is refused. It is what keeps two accounts'
   * `My Drive` apart, and what lets one file shared into both land twice without a path collision.
   */
  readonly account: string;
  /** Drive's `id` for the file. For a tab, the **spreadsheet's** id — the tab's is in `content`. */
  readonly fileId: string;
  /**
   * Drive's `name` for the file. For a spreadsheet tab this is the spreadsheet's name, which becomes
   * a directory; the tab's own name is `content.tabTitle` and becomes the leaf.
   */
  readonly title: string;
  readonly content: DriveContent;
  readonly residence: DriveResidence;
}

/**
 * Where one object lands, and the two values that identify it in the Manifest alongside its path.
 *
 * Identity is the pair, and a Normalizer that took the path from here and invented the other two
 * could reintroduce exactly the collision that ticket found.
 */
export interface DriveVaultPath {
  /** Directory levels then the leaf, **unsanitised** — see the header. */
  readonly segments: readonly string[];
  /** For `providerObjectId`, and the same string that appears in the leaf. */
  readonly sourceObjectId: string;
  /** For `VaultFile.kind`. */
  readonly kind: DriveObjectKind;
}

/**
 * **The stable object id: the bare `fileId`, or `<fileId>~<sheetId>` for a tab**.
 *
 * Exported separately because the Extractor needs it to build `Entity.stableId` and the Normalizer
 * needs it to build the leaf, and the Exporter fails the read if the two disagree. One computation
 * is what stops them disagreeing — the same argument `stableIdToken` makes for itself.
 *
 * `~` rather than `:` or `#`, and it is load-bearing: it is legal on every filesystem *and* the only
 * compound separator absent from `path-rules.ts`'s `ILLEGAL` set, so the value stored in
 * `manifest_files.source_object_id` and the token appearing in the path are the **same string**.
 * Nobody has to know that one is the sanitised form of the other.
 */
export function driveSourceObjectId(object: DriveObject): string {
  if (object.content.kind === "spreadsheet_tab") return `${object.fileId}~${object.content.sheetId}`;
  return object.fileId;
}

/**
 * **The path.**
 *
 * ```
 * google_drive/<account>/My Drive/<folders…>/<title>__<fileId>.<ext>
 * google_drive/<account>/Shared drives/<drive name>/<folders…>/<title>__<fileId>.<ext>
 * google_drive/<account>/Shared with me/<title>__<fileId>.<ext>
 * google_drive/<account>/My Drive/<folders…>/<spreadsheet>/<tab>__<fileId>~<sheetId>.csv
 * ```
 */
export function driveVaultPath(object: DriveObject): DriveVaultPath {
  const sourceObjectId = driveSourceObjectId(object);

  return {
    segments: [
      GOOGLE_DRIVE_CORPUS_SEGMENT,
      object.account,
      ...residenceSegments(object.residence),
      // **A spreadsheet is a directory, and it is not a Drive folder**. Twelve tabs
      // as twelve siblings would bury whatever else lives in that folder, and the tab's name — the
      // readable part — would be trapped behind the spreadsheet's. Grouping them is also what a
      // spreadsheet *is*. A Vault directory exists because a file's path creates it, always and
      // for every Source, so a directory matching no Drive folder is that same mechanism rather than
      // an exception to it. Like every other non-leaf segment, it carries no id.
      ...(object.content.kind === "spreadsheet_tab" ? [typeof object.content.sheetId === "string" ? `${object.title}__${object.fileId}` : object.title] : []),
      leafFor(object, sourceObjectId),
    ],
    sourceObjectId,
    kind: object.content.kind === "converted_document" || object.content.kind === "converted_book" ? "uploaded_file" : object.content.kind,
  };
}

function residenceSegments(residence: DriveResidence): readonly string[] {
  switch (residence.kind) {
    case "my-drive":
      return [MY_DRIVE_SEGMENT, ...residence.folders];
    case "shared-drive":
      return [SHARED_DRIVES_SEGMENT, residence.driveName, ...residence.folders];
    case "shared-with-me":
      return [SHARED_WITH_ME_SEGMENT];
  }
}

/**
 * An **id-first** leaf, `<id>__<title>.<ext>`, survives a blind tail truncation for nothing: the cut
 * eats the title and spares the id. In a Vault
 * whose entire purpose is being read. So `sanitiseLeaf` cuts around the id instead, and this file is
 * the reason it exists.
 *
 * So **every Source in this build is
 * title-first** and every one of them depends on that cut rather than on an ordering that happened
 * to be safe.
 *
 * The token is built with `stableIdToken`, the same function the Exporter validates with, so the two
 * cannot drift [`path-rules.ts`]. For every real Drive id it is the id unchanged, and the call is
 * what keeps that true rather than an observation about today's ids.
 *
 * **One characterised case, and it was a loss until it was fixed where it belonged**: a *long* title
 * that opens with the file's own id — a person pasting a Drive link into the document's own name —
 * puts the token in the leaf twice. A forward search would match the title's copy at position 0,
 * leave an empty head, send the cut into the tail and take the extension with it. `sanitiseLeaf`
 * searches **backwards** (`path-rules.ts`, `lastIndexOf`) and so spares the token the Normalizer
 * appended. This module deliberately did not reorder its own leaf to dodge the case. `test/google-drive-paths.test.ts`, "keeps both the id and the extension when a
 * long title opens with the object's own id", pins the behaviour.
 */
function leafFor(object: DriveObject, sourceObjectId: string): string {
  const { stem, extension } = readableNameOf(object);
  return `${stem}${LEAF_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${extension}`;
}

/**
 * The readable half of the leaf, and the extension behind the id.
 *
 * `.md` for a Doc and `.csv` for a tab are the export targets themselves, so they
 * are facts about what the bytes are rather than a naming convention. An uploaded file keeps its own
 * extension, and one it does not have is **not invented**: a name with no recognisable extension
 * lands with none, because appending `.md` to it is the same lie as renaming a `.txt`.
 *
 * A native Google object's title is used **whole**, so a Doc titled `notes.md` lands as
 * `notes.md__<id>.md`. Rejected: stripping a trailing extension from a native title too. A native
 * file has no file extension in Drive's model, so a `.md` in its name is part of the name a person
 * chose, and treating it as a type marker would be us inventing a fact about their document.
 */
function readableNameOf(object: DriveObject): { readonly stem: string; readonly extension: string } {
  switch (object.content.kind) {
    case "converted_document":
    case "document":
      return { stem: object.title, extension: ".md" };
    case "converted_book":
      return { stem: object.title, extension: ".csv" };
    case "spreadsheet_tab":
      return { stem: object.content.tabTitle, extension: ".csv" };
    case "uploaded_file": {
      const own = OWN_EXTENSION.exec(object.title);
      if (own === null) return { stem: object.title, extension: "" };
      return { stem: object.title.slice(0, own.index), extension: own[0] };
    }
  }
}
