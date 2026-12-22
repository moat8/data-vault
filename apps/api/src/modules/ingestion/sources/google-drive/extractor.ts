import { excludesHtmlFile } from "../../../../platform/file-content/html-file-policy.js";
import { processFile, type FileArtifact } from "../../../../platform/file-content/index.js";
import { type Converter, ConverterRefused } from "../../../../platform/converter/index.js";
import { createHash } from "node:crypto";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { DriveConfig } from "./config.js";
import { GOOGLE_DRIVE_SOURCE_TYPE } from "./config.js";
import {
  DriveApi,
  type DriveEndpoints,
  type DriveFile,
  type DriveStream,
  NOT_TRASHED,
  type SheetTab,
  everySharedDrive,
  folderQuery,
  isSharedWithMe,
} from "./drive-api.js";
import { MAX_RESPONSE_BYTES } from "../../transport.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import { DOC_EXPORT_MIME_TYPE, GOOGLE_FOLDER_MIME_TYPE, GOOGLE_SHORTCUT_MIME_TYPE, enumerableClassOf, driveJsonHtmlCompatibility, legacyUploadedClassOf } from "./enumerable.js";
import { DriveTabGone, DriveObjectTooLarge, DriveContentRefused, classifyDriveError } from "./errors.js";
import {
  type DriveContentWithheld,
  type DriveObjectRaw,
  type DrivePlacementFacts,
  driveObjectOf,
} from "./normalizer.js";
import { driveVaultPath } from "./paths.js";
import { type DriveAncestryChain, DriveAncestry } from "./selection.js";

/**
 * **The Extractor** — Drive's endpoints, its pagination, what a census entry means, and an `Entity`
 * with a stable id. And nothing else: it never fetches through a client of its own, never retries,
 * never renews a credential and never decides a Connection is broken.
 *
 * ## ⚠⚠ Drive is a **census** Source, and this file has no `enumerate`
 *
 *  A census names every object the Connection holds with an
 * opaque `version` and fetches **none** of them; the runtime diffs those versions against
 * `manifest_files.source_version` and calls `fetchObject` for what is new or changed
 * [`source-runtime.ts`, `#censusOnce`]. So this Source has exactly two methods, `census` and
 * `fetchObject`, and the declaration is what makes `enumerate` **absent** rather than optional
 * [`source-plugin.ts`, `CensusExtractor`] — an `enumerate` that yielded nothing would be a complete
 * full pass over zero objects, which deletes the whole Connection.
 *
 * What the census *is*, stated once: **the crawl this file already had, minus every call that
 * carries bytes.** The same 1 + N streams, the same folder pass, the same `q: "trashed = false"`, the
 * same `FILE_FIELDS` mask, the same `incompleteSearch` handling, the same `enumerable.ts` law, the
 * same shortcut dedupe, the same ancestry walk and the same selection membership test — and no
 * `files.export`, no `alt=media` and no `spreadsheets.values:batchGet`. Every one of those rules has
 * to hold here, because **the census is now what decides membership for deletion**:
 * an object it fails to name is an object reconciliation removes from somebody's disk.
 *
 * ## The corpus is 1 + N streams, and that outlived the cursor
 *
 * `files.list` cannot be asked for everything at once — `corpora=user` excludes shared-drive items
 * and `corpora=drive` needs a `driveId` — so a complete listing of this corpus **is** the user
 * stream plus one per shared drive. That decomposition used to also be the cursor's; there is no cursor now and it is unchanged, which is the evidence it was always about the
 * corpus rather than about the change feed.
 *
 * ## What is deleted, and what took each job over
 *
 * `cursor.ts` (the `driveId → token` map), `changes.list`, `changes/startPageToken`,
 * `DriveSubtreeMembershipChanged` and `DriveCursorUnreadable` are **gone**, together with the
 * `removed. Under a census declaration there is no
 * `enumerate` for any of them to run in, and each job they did has an owner that is not a stored
 * position:
 *
 * | What the change feed did | What does it now |
 * |---|---|
 * | discovering a new object | the census: an address the Manifest does not hold |
 * | detecting a changed object | the version diff, recomputed from the provider every read |
 * | `removed: true`, deliberately ignored | absence from a completed census, which is evidence |
 * | escalating a folder move to a full read | the path is an input to the version — see `driveObjectVersion` |
 *
 * ## ⚠ One object's failure costs that object, and the read goes on — but only in the *body* half
 *
 * The per-object catch that used to live in the crawl now lives in `one`, which is what the runtime
 * calls per changed address; a failure there costs one object's bytes and the rest of the read
 * proceeds. The **census** half is the opposite by construction: it makes almost no
 * per-object call, so a listing failure is the Connection's and a census that throws produces *no
 * census at all* — which is exactly right, because a census that returned short would hand the
 * deletion permit to a prefix of the corpus. *Presence is completeness*, and
 * the only way this file may say *I did not see everything* is `session.markIncomplete`.
 *
 * ⚠ The one exception is the spreadsheet tab list, and it is argued where it is made — `#tabsOf`
 * below, and `drive-api.ts`'s `spreadsheetTabs`.
 */

/** How a spreadsheet's values become the bytes of a `.csv`. RFC 4180, and nothing cleverer. */
export function toCsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map(csvField).join(",")).join("\r\n");
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * `<fileId>` or `<fileId>~<sheetId>`  — the same string `manifest_files.source_object_id` holds, the same string a census entry addresses, and the same token that
 * appears in the path, which is what `~` was chosen for. Split from the **first** `~`: Drive ids contain none, but an uploaded book
 * uses sheet names as keys and those may themselves contain `~`.
 */
export function splitSourceObjectId(sourceObjectId: string): { readonly fileId: string; readonly sheetId: number | string | undefined } {
  const at = sourceObjectId.indexOf("~");
  if (at < 0) return { fileId: sourceObjectId, sheetId: undefined };
  const key = sourceObjectId.slice(at + 1);
  const sheetId = /^(0|[1-9]\d*)$/.test(key) ? Number(key) : key;
  return { fileId: sourceObjectId.slice(0, at), sheetId };
}

/**
 * ⚠⚠ **Drive's `version`: `modifiedTime`, and the path the file would land at**.
 *
 * **it may over-report
 * change and it must never under-report it**, because an under-report is silent staleness forever. no read ever fetches the object again and nothing downstream can notice, opacity being the whole
 * point of the value.
 *
 * A version is a promise about **the file the Normalizer would produce**, and a `VaultFile` is a path
 * *and* content. `modifiedTime` covers the content: every enumerated object's bytes are Drive's own,
 * rendered with nothing of ours in front of them [`normalizer.ts`], so bytes cannot move without it
 * moving. It covers the path for **nothing at all**:
 *
 * - a folder renamed or moved re-paths every file beneath it and touches no file's `modifiedTime`;
 * - a shared drive renamed re-paths its whole drive segment;
 * - a file that leaves *Shared with me* for a folder we can resolve moves between two `paths.ts` arms;
 * - a tab renamed changes its leaf — but a tab's version leaves its title out and trusts
 *   `modifiedTime` for it; see `driveTabVersion`.
 *
 * Each of those is a file that must move on somebody's disk and, under `modifiedTime` alone, never
 * would. So the version is `modifiedTime` **beside a digest of the segments `driveVaultPath` just
 * computed** — which costs no call, because the census already computes that path to name the object
 * at all. The tickets' intent is kept exactly: no second request, no field outside `FILE_FIELDS`.
 *
 * The digest and not the path itself: the value is opaque and compared only for inequality, so the
 * only thing a stored version owes is *stability and difference*, and a 16-character digest bounds a
 * column that a 5 000-file Drive writes 5 000 rows of. `modifiedTime` is left in front of it in
 * clear, because a version somebody can partly read is a version somebody can debug.
 *
 * ⚠ **A moved subtree therefore re-fetches its files' bytes to re-write their paths**, which is the
 * accepted cost. It is strictly less than what it replaces — `DriveSubtreeMembershipChanged`
 * re-exported the **whole corpus** for the same event [`errors.ts`] — and the direction is the safe
 * one the law demands.
 */
export function driveObjectVersion(modifiedTime: string | undefined, segments: readonly string[]): string {
  // ⚠ **A NUL separator, written as an escape so this file stays greppable** — a literal one makes
  // every tool treat the source as a binary. A digest of `segments.join(sep)` is a digest of the
  // *list* only if `sep` cannot occur inside a segment, and these segments are **raw**: `paths.ts`
  // deliberately does not sanitise, so a Drive title may legally hold a `/`, a space, or anything
  // else a person can type. NUL is the one byte it cannot, so `["a/b", "c"]` and `["a", "b/c"]`
  // cannot join to one string and compare equal.
  const path = createHash("sha256").update(segments.join("\u0000")).digest("base64url").slice(0, 16);
  return `${modifiedTime ?? "-"}~${path}`;
}

/**
 * ⚠ **A spreadsheet tab's `version`: `<modifiedTime>~<digest of the path up to the spreadsheet>~<every
 * sheetId, sorted>`**.
 *
 * The tab list rides in every tab's version, so any one stored tab row whose `modifiedTime` still
 * matches names the spreadsheet's whole tab set — including tabs that never landed — and the census
 * skips `spreadsheets.get` for it [`DriveRead.#entriesFor`].
 *
 * **The tab's title is not in it**, because the census cannot recompute it without that call. Deleting or renaming a tab moves the spreadsheet's `modifiedTime` (a rename was seen to move it only
 * with the next cell edit. so the title is covered by the
 * timestamp rather than by the digest. The path up to the spreadsheet is still digested, so a moved
 * or renamed spreadsheet or folder is still a change.
 */
export function driveTabVersion(
  modifiedTime: string | undefined,
  spreadsheetSegments: readonly string[],
  sheetIds: readonly number[] | readonly string[],
): string {
  const keys = sheetIds.every((key) => typeof key === "number")
    ? (sheetIds as readonly number[]).slice().sort((a, b) => a - b).join(",")
    : `b:${JSON.stringify((sheetIds as readonly string[]).slice().sort())}`;
  return `${driveObjectVersion(modifiedTime, spreadsheetSegments)}~${keys}`;
}

/** Native numeric ids keep their original encoding; book keys use JSON to preserve commas and tildes. */
function parseTabVersion(version: string): { readonly modifiedTime: string; readonly sheetIds: readonly number[] | readonly string[] } | undefined {
  const first = version.indexOf("~"), second = version.indexOf("~", first + 1);
  if (first < 0 || second < 0) return undefined;
  const modifiedTime = version.slice(0, first), keys = version.slice(second + 1);
  if (modifiedTime === "-") return undefined;
  if (keys.startsWith("b:")) {
    try {
      const sheetIds: unknown = JSON.parse(keys.slice(2));
      if (Array.isArray(sheetIds) && sheetIds.length > 0 && sheetIds.length <= 1024 && sheetIds.every((key) => typeof key === "string")) return { modifiedTime, sheetIds };
    } catch { /* A malformed stored version is a cache miss. */ }
    return undefined;
  }
  return /^\d+(,\d+)*$/.test(keys) ? { modifiedTime, sheetIds: keys.split(",").map(Number) } : undefined;
}

/** Only ordinary uploaded content needs one demand-driven reprocessing; native exports keep their versions. */
function uploadedProcessingTime(file: DriveFile): string | undefined {
  const kind = enumerableClassOf(file);
  return kind === "document" || kind === "spreadsheet" || driveJsonHtmlCompatibility(file)
    ? file.modifiedTime : `${file.modifiedTime ?? "-"}!formats1`;
}

function excludesUploadedHtml(file: Pick<DriveFile, "name" | "mimeType">): boolean {
  return !file.mimeType.startsWith("application/vnd.google-apps.") && excludesHtmlFile({ name: file.name, mime: file.mimeType });
}

/**
 * **The largest object this Source will ask Drive for**, and it is deliberately the *transport's*
 * ceiling rather than a number of Drive's [`transport.ts`, `MAX_RESPONSE_BYTES`].
 *
 * One constant, so the pre-check and the enforcement cannot drift: a file this Source agrees to
 * fetch is by definition one the transport will carry, and a file over it is refused before a socket
 * opens rather than abandoned 32 MiB into a stream. See `DriveObjectTooLarge` for what the refusal
 * then means, and why it is not `fatal`.
 */
const MAX_FETCHABLE_BYTES = MAX_RESPONSE_BYTES;

/**
 * **One read's worth of state**: the ancestry cache, the shortcut dedupe set, the shared-drive names
 * and the spreadsheet tab lists.
 *
 * ⚠ **One instance serves both halves of a census read**, and that is what `driveExtractor` below
 * keys on the `SourceSession`. The census walks every folder in the corpus to resolve paths; the body
 * pass that follows it fetches the changed objects *through the same object*, so it re-resolves no
 * ancestry, re-lists no shared drives and re-asks for no tab list it already has. Without the
 * sharing, a first read of a 5 000-file Drive would pay `drives.list` **five thousand times** — once
 * per `fetchObject` — for a fact the census established in one call.
 */
class DriveRead {
  readonly #converter: Converter;
  readonly #session: SourceSession;
  readonly #api: DriveApi;
  readonly #ancestry: DriveAncestry;
  readonly #selection: ReadonlySet<string>;
  /** Held across every stream of one read. */
  readonly #seen = new Set<string>();
  readonly #driveNames = new Map<string, string>();
  /** One entry per spreadsheet the read touched — see `#tabsOf` for what it is worth. */
  readonly #bookTitles = new Map<string, ReadonlyMap<string, string>>();
  readonly #bookRefusals = new Map<string, DriveContentWithheld>();
  readonly #tabs = new Map<string, readonly SheetTab[]>();
  /**
   * Per spreadsheet, the `modifiedTime` and sheetIds a stored tab version names — what lets the census
   * skip the tab list of a spreadsheet that has not changed. Filled by
   * `census`, the only call handed `storedVersions`, and empty for an addressed read.
   */
  #censused = false;
  readonly #storedEntries = new Map<string, CensusEntry[]>();
  readonly #storedBookEntries = new Map<string, CensusEntry[]>();
  readonly #storedTabs = new Map<string, { readonly modifiedTime: string; readonly sheetIds: readonly number[] | readonly string[] }>();
  readonly #context: ExtractorContext<DriveConfig>;

  constructor(session: SourceSession, endpoints: DriveEndpoints, context: ExtractorContext<DriveConfig>, converter: Converter) {
    this.#converter = converter;
    this.#session = session;
    this.#api = new DriveApi(session, endpoints);
    this.#ancestry = new DriveAncestry(this.#api);
    this.#selection = new Set(context.config.selection);
    this.#context = context;
  }

  /**
   * **The Connection's Google account, or the read fails**.
   *
   * Every path is rooted at `google_drive/<account>/`, and the account is part of every object's
   * version through the path digest [`driveObjectVersion`]. Absent is a failed read and never a
   * default: a refused read costs a pulse, while a made-up segment would move every file of the
   * Connection twice. `census` and `one` ask before any call and outside `ObjectReadFailure`, so a
   * Connection with no identity is read-wide `fatal` rather than one skip per file.
   */
  #requireAccount(): string {
    const account = this.#context.providerAccountId;
    if (account === undefined || account.trim().length === 0) {
      throw new DriveAccountUnknown(this.#context.connectionId);
    }
    return account;
  }

  /**
   * **The census**: every object this Connection holds, named and not fetched.
   *
   * *a listing failure kills the census, it never shortens it*. `drives.list` is what
   * decomposes the corpus, so an account whose shared drives we cannot enumerate has a corpus we
   * cannot list; failing before the iterator exists means the runtime never receives a `census` at
   * all, no deletion permit is earned, and nothing is removed. A stream silently missing from a
   * census is a whole shared drive reconciliation would be entitled to delete.
   *
   * It **never declines** (`undefined`). A decline is *the provider told me nothing has changed and I
   * did not enumerate*, and Drive offers no such signal: there is no account-wide quiescence token,
   * and the cheapest thing that could stand in for one is the walk it would save. So Drive censuses
   * on every read, records no cursor, and pays ~5 `files.list` pages for a 5 000-file Drive.
   */
  async census(): Promise<AsyncIterable<CensusEntry>> {
    this.#requireAccount();
    this.#censused = true;
    for (const stored of (await this.#context.storedVersions?.()) ?? []) {
      const fileId = splitSourceObjectId(stored.sourceObjectId).fileId;
      const entries = this.#storedEntries.get(fileId) ?? [];
      entries.push(stored);
      this.#storedEntries.set(fileId, entries);
      if (stored.kind !== "spreadsheet_tab") continue;
      const previous = this.#storedBookEntries.get(fileId) ?? [];
      previous.push(stored);
      this.#storedBookEntries.set(fileId, previous);
      // An unparseable version is a miss, never an error: the census asks Sheets, as it always did.
      const parsed = parseTabVersion(stored.version);
      if (parsed !== undefined) this.#storedTabs.set(fileId, parsed);
    }
    const streams = await this.#streams();
    return this.#censusOf(streams);
  }

  /**
   * **One object by id** — what `prepare: byObject` escalates a Buffer miss to, and
   * what a census read calls for **every address whose version moved**. Under a census
   * this is the ordinary content path rather than the repair path, which is the design and not a side
   * effect.
   *
   * ⚠ **The selection is deliberately not consulted here.** An addressed read serves a file that is
   * already in the Manifest, so it is already inside the selection that put it there; and a selection
   * that has since narrowed removes the row through reconciliation's one gated path  —
   * which under a census is the very next pulse — not by refusing to serve a file a Device is asking
   * for right now.
   *
   * ⚠ **Everything that leaves here as a throw is wrapped in `ObjectReadFailure`**.
   * The wrapper carries no outcome and no reaction — it says only *this failure was about the object
   * I was fetching*, which is the one thing the runtime cannot work out for itself: a `500` on a
   * listing and a `500` on one export classify identically and want opposite reactions. What it buys
   * concretely is the `subject` in the skip log, *"the Drive object 1a2b3c (Q3 plan)"*, which is the
   * difference between a warning somebody can act on and one they cannot.
   *
   * It is safe on **both** paths that reach `fetchObject` only because `classifyDriveError` unwraps
   * it: `#censusOnce` unwraps before classifying, `#fetchObjects` does not, and without the
   * classifier's own line the addressed read would answer `fatal` for every wrapped `404`.
   */
  async one(ref: ObjectRef): Promise<Entity<DriveObjectRaw>> {
    this.#requireAccount();
    const { fileId, sheetId } = splitSourceObjectId(ref.sourceObjectId);
    // Named as well as we can name it *at each point*: before `files.get` answers, the id is all we
    // have, and a skip that says only the id is still a skip somebody can look up.
    let subject = `the Drive object ${fileId}`;

    try {
      const file = await this.#api.getFile(fileId);
      subject = `the Drive object ${file.id} (${file.name})`;
      const kind = enumerableClassOf(file);
      if (excludesUploadedHtml(file)) {
        // Addressed repair records refusal at its saved identity; ordinary reads never recreate it.
        if (this.#context.observeFileExclusion === undefined && (await this.#context.storedFiles?.([ref]))?.length) {
          const tab = sheetId === undefined ? undefined : { sheetId, title: "", index: 0 };
          return this.#entity(ref, file, { folders: [], ancestorIds: [], resolved: false }, tab,
            { withheld: { code: "refused_by_source", detail: "HTML files are excluded" } });
        }
        throw new DriveContentRefused("HTML files are excluded");
      }
      await this.#nameDrives();
      const chain = await this.#ancestry.chainOf(file);

      if (kind === undefined) throw new DriveContentRefused("content is outside the supported format set for this Drive file");
      if (kind === "converted_book") {
        if (sheetId === undefined) {
          const refusal = this.#bookRefusals.get(file.id);
          if (refusal) return this.#entity(ref, file, chain, undefined, refusal);
          return this.#entity(ref, file, chain, undefined, await this.#withheldOnRefusal(async () => {
            await this.#convertedArtifacts(file);
            throw new DriveTabGone(fileId, "file-level refusal");
          }));
        }
        const key = ref.sourceObjectId.slice(fileId.length + 1);
        const knownTitle = this.#bookTitles.get(fileId)?.get(key);
        const sheet = { sheetId: key, title: knownTitle ?? "", index: 0 };
        const fetch = async () => {
          const artifact = (await this.#convertedArtifacts(file)).find((artifact) => artifact.key === key);
          if (!artifact) throw new DriveTabGone(fileId, key);
          sheet.title = artifact.title;
          return new TextEncoder().encode(artifact.text);
        };
        // An addressed refusal has no sheet title to place; keep the existing row rather than invent a path.
        const content = knownTitle === undefined ? await fetch() : await this.#withheldOnRefusal(fetch);
        return this.#entity(ref, file, chain, sheet, content);
      }
      if (sheetId === undefined) {
        return this.#entity(ref, file, chain, undefined, await this.#withheldOnRefusal(() => this.#bytesOf(file)));
      }

      // ⚠ The tab list is **`object-metadata`** and is fetched outside the refusal catch on purpose
      // [`errors.ts`, `driveRequestScope`]: a `403` on it is not a statement about one tab's bytes —
      // the commonest cause is the Sheets API being disabled in the Cloud project — and filing that
      // as *this tab is permanently undeliverable* would put a project-wide fault on a person's file.
      const tabs = await this.#tabsOf(fileId);
      const wanted = tabs.find((tab) => tab.sheetId === sheetId);
      if (!wanted) throw new DriveTabGone(fileId, sheetId);
      return this.#entity(
        ref,
        file,
        chain,
        wanted,
        await this.#withheldOnRefusal(async () =>
          csvBytes((await this.#api.spreadsheetValues(fileId, [wanted])).get(wanted.sheetId) ?? []),
        ),
      );
    } catch (error) {
      throw new ObjectReadFailure(error, subject);
    }
  }

  /** The streams, in a fixed order: the user's own first, then each shared drive by id. */
  async #streams(): Promise<readonly DriveStream[]> {
    await this.#nameDrives();
    return [
      { kind: "user" },
      ...[...this.#driveNames.keys()].sort().map((driveId): DriveStream => ({ kind: "shared-drive", driveId })),
    ];
  }

  /**
   * The account's shared drives, once per read — the same bounded drain the browse tree's roots use,
   * so the page bound and what happens when it is hit are decided in one place [`drive-api.ts`,
   * `everySharedDrive`]. A read that cannot enumerate the drives cannot decompose the corpus into
   * streams, so a throw here is a failed read rather than a partial one, which is the answer a
   * missing stream needs: an absent stream in a census is a set of files reconciliation would
   * otherwise delete.
   */
  async #nameDrives(): Promise<void> {
    if (this.#driveNames.size > 0) return;
    for (const drive of await everySharedDrive(this.#api)) this.#driveNames.set(drive.id, drive.name);
  }

  /**
   * **The walk**, stream by stream: a folder pass to fill the ancestry cache, then an object pass
   * over everything.
   *
   * The folder pass is what makes the object pass free of `files.get`: 100 quota units per 1 000
   * folders, against 5 units per folder resolved one at a time. It matters more under a census than
   * it did under a crawl, because every read now resolves every object's path — the path is half the
   * version [`driveObjectVersion`] — where before only a full read did. The prototype did the
   * opposite: recursion folder by folder plus one `files.get` per file it had already listed, at
   * `100 + 5N` units for what one page carried.
   */
  async *#censusOf(streams: readonly DriveStream[]): AsyncGenerator<CensusEntry, void> {
    for (const stream of streams) {
      for await (const folder of this.#pages(stream, folderQuery(GOOGLE_FOLDER_MIME_TYPE))) {
        this.#ancestry.remember(folder);
      }
      for await (const file of this.#pages(stream, NOT_TRASHED)) {
        this.#ancestry.remember(file);
        yield* this.#entriesFor(file);
      }
    }
  }

  /** Every file matching one query on one stream, with `incompleteSearch` read on **every** page. */
  async *#pages(stream: DriveStream, query: string): AsyncGenerator<DriveFile, void> {
    let pageToken: string | undefined;
    do {
      // ⚠ **A cancelled census throws; it does not return short**. This loop
      // used to `return` on an aborted signal, which was right while it drove `enumerate` —
      // `EnumerationEnding` catches a truncated walk. A census's truncation is caught by **absence**
      // instead, so a generator that returns early is indistinguishable from one that walked the
      // whole corpus, and the runtime would hand the deletion permit to a prefix of the Drive.
      if (this.#session.signal.aborted) {
        throw new SourceReadAborted({ kind: "fatal", reason: `the read was cancelled while listing ${describe(stream)}` });
      }
      const page = await this.#api.listFiles({ stream, query, pageToken });
      if (page.incompleteSearch === true) {
        // ⚠ **The one input reconciliation's completeness gate must never be given**. Drive could not search every corpus it was asked about, so this read's *absences*
        // are not evidence and it may not delete. Under a census that is enforced upstream of
        // coverage: the runtime refuses to construct a `census` at all when the journal holds an
        // incompleteness [`source-runtime.ts`, `#censusOnce`], so the permit is withheld for the
        // right reason and the bodies that did change are still fetched. `markIncomplete` and **not**
        // a synthetic `forbidden` skip: that would put a lie in the skip list — an operator reading
        // *"no access to this item"* about no item at all.
        this.#session.markIncomplete(
          `Drive answered incompleteSearch: true while listing ${describe(stream)} — some results may be missing`,
        );
      }
      for (const file of page.files ?? []) yield file;
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);
  }

  /**
   * **One Drive file → the census entries it produces: none, one, or one per tab.**
   *
   * Every test in here decides *membership*, and under a census membership decides deletion — so
   * this method and the walk that produced the old `Entity` stream have to agree object for object,
   * and the way they are kept agreeing is that this is the only place either question is asked.
   */
  async *#entriesFor(file: DriveFile): AsyncGenerator<CensusEntry, void> {
    const kind = enumerableClassOf(file);
    if (file.mimeType === GOOGLE_SHORTCUT_MIME_TYPE) return;
    const excluded = excludesUploadedHtml(file);
    // **Not enumerated at all** — not skipped, not `forbidden`, not a file we failed to read. It has no Manifest row to keep, so leaving it out of the
    // census removes nothing.
    if (kind === undefined && !this.#storedEntries.has(file.id) && !excluded) return;
    // Restating the `q` rather than trusting it, exactly as the crawl did. A trashed file is absent
    // and *reversibly* so: restoring it from the bin puts it back in the next census.
    if (file.trashed === true) return;

    const dedupe = file.shortcutDetails?.targetId ?? file.id;
    if (this.#seen.has(dedupe)) return;

    const chain = await this.#ancestry.chainOf(file);
    if (!this.#ancestry.isSelected(file, chain, this.#selection)) return;
    this.#seen.add(dedupe);

    if (excluded) {
      const saved: import("../../source-plugin.js").CensusEntry[] = [];
      const exact: ObjectRef[] = [];
      let after: string | undefined;
      if (this.#context.storedFilePage !== undefined) for (;;) {
        const page = await this.#context.storedFilePage({ prefix: file.id, limit: 128, ...(after ? { after } : {}) });
        for (const fact of page.files) {
          const decoded = splitSourceObjectId(fact.sourceObjectId);
          if (decoded.fileId !== file.id) continue;
          saved.push({ sourceObjectId: fact.sourceObjectId, kind: fact.kind, version: fact.sourceVersion ?? "!html-retained" });
          const inventory = fact.sourceVersion === null ? undefined : parseTabVersion(fact.sourceVersion);
          if (decoded.sheetId === undefined && ["uploaded_file", "document"].includes(fact.kind) ||
              fact.kind === "spreadsheet_tab" && inventory?.sheetIds.some(key => String(key) === String(decoded.sheetId))) {
            exact.push({ sourceObjectId: fact.sourceObjectId, kind: fact.kind });
          }
        }
        if (page.next === undefined) break;
        after = page.next;
      } else {
        saved.push(...this.#storedEntries.get(file.id) ?? []);
        exact.push(...saved.filter(ref => splitSourceObjectId(ref.sourceObjectId).sheetId === undefined && ["uploaded_file", "document"].includes(ref.kind)));
      }
      await this.#context.observeFileExclusion?.({ file: { sourceObjectId: file.id, name: file.name, mime: file.mimeType }, artifacts: exact });
      // Presence preserves every historical identity when final exclusion proof is withheld.
      yield* saved;
      return;
    }

    if (kind === undefined) {
      // A changed MIME is a refusal, never authoritative evidence that a saved identity disappeared.
      for (const stored of this.#storedEntries.get(file.id) ?? []) yield { ...stored, version: `${stored.version}!refused` };
      return;
    }
    if (kind === "converted_book") {
      const stored = this.#storedTabs.get(file.id);
      let sheetIds: readonly string[];
      if (stored && stored.modifiedTime === uploadedProcessingTime(file) && stored.sheetIds.every((key) => typeof key === "string")) {
        sheetIds = stored.sheetIds as readonly string[];
      } else {
        try {
          const artifacts = await this.#convertedArtifacts(file);
          this.#bookTitles.set(file.id, new Map(artifacts.map((artifact) => [artifact.key, artifact.title])));
          sheetIds = artifacts.map((artifact) => artifact.key);
        } catch (error) {
          const outcome = classifyDriveError(error);
          if (outcome.kind === "itemGone") return;
          if (outcome.kind !== "unretrievable") throw error;
          this.#bookRefusals.set(file.id, { withheld: { code: outcome.code, detail: outcome.reason } });
          // A refusal proves no sheet absent: retain its previous addresses without re-fetching them.
          yield* this.#storedBookEntries.get(file.id) ?? [];
          yield this.#entryFor(file, chain, undefined);
          return;
        }
      }
      for (const sheetId of sheetIds) yield this.#entryFor(file, chain, { sheetId, sheetIds });
      return;
    }
    if (kind !== "spreadsheet") {
      yield this.#entryFor(file, chain, undefined);
      return;
    }
    // ⚠ **One census entry per tab, because a tab is the object**. A census naming
    // `sheet-budget` where the Manifest holds `sheet-budget~0` names nothing the Manifest holds, and
    // reconciliation would delete every tab of every workbook. This is the one per-object call the
    // census makes and `#tabsOf` is where its failure modes are decided — unless a stored tab version
    // at this same `modifiedTime` already names the tabs.
    const stored = this.#storedTabs.get(file.id);
    const sheetIds =
      stored !== undefined && stored.modifiedTime === file.modifiedTime && stored.sheetIds.every((key) => typeof key === "number")
        ? stored.sheetIds
        : (await this.#tabsOf(file.id, file)).map((tab) => tab.sheetId);
    for (const sheetId of sheetIds) yield this.#entryFor(file, chain, { sheetId, sheetIds });
  }

  /** One census line: the address `fetchObject` consumes, and the version the runtime diffs. */
  #entryFor(
    file: DriveFile,
    chain: DriveAncestryChain,
    tab: { readonly sheetId: number | string; readonly sheetIds: readonly number[] | readonly string[] } | undefined,
  ): CensusEntry {
    // The **same** call the Normalizer makes, so a census entry and the Manifest row its fetch
    // produces cannot disagree about either half of identity — and so the version's path digest is a
    // digest of the path this object really lands at [`driveObjectVersion`]. A tab's title is not
    // known here and not needed: it is only in the leaf, which a tab's version leaves out.
    const sheet = tab === undefined ? undefined : { sheetId: tab.sheetId, title: "", index: 0 };
    const placement = driveVaultPath(driveObjectOf(this.#placementFacts(file, chain, sheet), chain.folders));
    return {
      sourceObjectId: placement.sourceObjectId,
      kind: placement.kind,
      version:
        tab === undefined
          ? driveObjectVersion(uploadedProcessingTime(file), placement.segments)
          : driveTabVersion(uploadedProcessingTime(file), placement.segments.slice(0, -1), tab.sheetIds),
    };
  }

  /**
   * **A spreadsheet's tabs, once per read** — and ⚠ the one place Drive's census departs from *"a
   * census makes no per-object call"*.
   *
   * The departure is forced and is argued at `drive-api.ts`'s `spreadsheetTabs`: the sheet ids that
   * make up `<fileId>~<sheetId>` exist only behind the Sheets API, so a census that did not ask could
   * not name the objects the Manifest actually holds. What that costs is stated in
   * `google-drive.ts`'s `enumeration` slot, in the units a person feels it in.
   *
   * Because it *is* a per-object call, it needs the per-object failure rule the rest of the census
   * does not — and it is `DriveAncestry.#folder`'s rule, applied one level up, because it is the same
   * distinction:
   *
   * - **`itemGone`** — the spreadsheet is not there, or we lost access to it. Yielding no tabs for it is *the truth*, and the deletion that follows is correct
   *   rather than tolerated: its rows should go.
   * - **`unretrievable`** — Sheets will not open this file as a spreadsheet [`SHEETS_REFUSALS`]. It
   *   holds no tab this Source can deliver, so it yields none, like a file `enumerable.ts` never
   *   enumerates. Not `markIncomplete`: the refusal is permanent, and an incompleteness here would
   *   withhold the deletion permit on every pulse for ever.
   * - **anything else** — a throttle, a `500`, a dead credential, the Sheets API disabled in the
   *   project. Those are statements about the *read*, and the runtime has a reaction for each.
   *
   * `file` is optional so `one` can reuse the cache without the census's rules: an addressed read has
   * no corpus to be incomplete about, and its caller classifies what this throws. `one` still calls
   * this for a tab the census named from a stored version, because only Sheets knows the tab's title.
   */
  async #tabsOf(fileId: string, file?: DriveFile): Promise<readonly SheetTab[]> {
    const cached = this.#tabs.get(fileId);
    if (cached !== undefined) return cached;

    let tabs: readonly SheetTab[];
    try {
      tabs = await this.#api.spreadsheetTabs(fileId);
    } catch (error) {
      if (file === undefined) throw error;
      const outcome = classifyDriveError(error);
      if (outcome.kind !== "itemGone" && outcome.kind !== "unretrievable") throw error;
      return [];
    }
    this.#tabs.set(fileId, tabs);
    return tabs;
  }

  /**
   * ⚠⚠ **The ninth outcome, and this is the half only an Extractor can perform**.
   *
   * The classifier has said *the object exists and Drive will never hand over its content*; the
   * runtime's reaction is **keep the object, drop the body**, and it needs an identity, a kind and a
   * path to do it — three things nobody upstream of here knows. So the fetch's refusal becomes a
   * `DriveContentWithheld` and the object is *returned*, not thrown: it reaches the Manifest with
   * everything except a content hash, and its row carries Drive's own sentence for why.
   *
   * ⚠ **Under a census this is strictly cheaper than it was, and it now covers a case it did not.**
   * Cheaper, because the export that produces the `403` is attempted only when the version says the
   * file changed, instead of on every full read. Wider, because the crawl's version of
   * this could not list a *spreadsheet tab* — it had no tab list, having failed to fetch one — and
   * fell through to a skip; an addressed fetch is handed the tab id, so a refused
   * `values:batchGet` now lists that tab undeliverable like any other object.
   *
   * Everything that is **not** `unretrievable` is rethrown untouched. The runtime decides what an
   * isolated failure costs — it refuses to isolate a dead credential, a throttle or anything it
   * cannot understand — and *which call this was inside* is this file's knowledge, not its policy.
   */
  async #withheldOnRefusal(fetch: () => Promise<Uint8Array>): Promise<Uint8Array | DriveContentWithheld> {
    try {
      return await fetch();
    } catch (error) {
      const outcome = classifyDriveError(error);
      if (outcome.kind !== "unretrievable") throw error;
      return { withheld: { code: outcome.code, detail: outcome.reason } };
    }
  }

  /**
   * A native Doc exports; an uploaded text file is its own bytes. Nothing else reaches here.
   *
   * ⚠ **The size Drive already told us, finally read**.
   * `size` has been in `FILE_FIELDS` and on `DriveObjectRaw` since the plugin was written, with a
   * comment explaining why, and nothing consulted it — so a 40 MB `.jsonl`, or any oversized
   * `text/plain` a stranger shares at the account's address, reached the transport's 32 MiB ceiling
   * as a `ResponseTooLarge`, was classified `fatal`, and ended every read of the Connection from
   * then on. Refusing here costs one comparison and turns a dead Connection into one listed file.
   *
   * Native Google files carry **no** `size` at all, so this check is silent for every Doc and Sheet;
   * their ceiling is Drive's prose-only 10 MB export cap, whose refusal is `errors.ts`'s to classify
   * and `ResponseTooLarge`'s to catch when it is not.
   */
  async #convertedArtifacts(file: DriveFile): Promise<readonly FileArtifact[]> {
    this.#checkSize(file);
    const response = await this.#api.downloadFile(file.id);
    return this.#processUploaded(file, response);
  }

  async #processUploaded(file: DriveFile, response: { readonly bytes: Uint8Array; readonly mime: string | undefined }): Promise<readonly FileArtifact[]> {
    await this.#session.admitWork();
    if (excludesHtmlFile({ name: "", mime: response.mime })) throw new DriveContentRefused("HTML content response is refused");
    if (driveJsonHtmlCompatibility(file, response.mime)) {
      const shape = legacyUploadedClassOf(file);
      if (!shape) throw new DriveContentRefused("content is outside Drive's existing JSON/HTML support");
      const result = await this.#converter.convert({ bytes: response.bytes, mime: file.mimeType, name: file.name });
      if (result.kind === "refused") throw new ConverterRefused(result.reason);
      return result.artifacts;
    }
    const result = await processFile({ bytes: response.bytes, name: file.name, mime: file.mimeType, responseMime: response.mime }, this.#converter);
    if (result.kind === "refused") throw new DriveContentRefused(result.detail);
    if (enumerableClassOf(file) === "converted_book" && (result.format.kind !== "binary" || result.format.shape !== "book")) {
      throw new DriveContentRefused("content response is not a workbook");
    }
    return result.artifacts;
  }

  #checkSize(file: DriveFile): void {
    const declared = Number(file.size);
    if (Number.isFinite(declared) && declared > MAX_FETCHABLE_BYTES) {
      throw new DriveObjectTooLarge(file.id, file.name, declared, MAX_FETCHABLE_BYTES);
    }
  }

  async #bytesOf(file: DriveFile): Promise<Uint8Array> {
    this.#checkSize(file);
    const nativeDocument = enumerableClassOf(file) === "document";
    const response = nativeDocument ? await this.#api.exportFile(file.id, DOC_EXPORT_MIME_TYPE) : await this.#api.downloadFile(file.id);
    if (excludesHtmlFile({ name: "", mime: response.mime })) throw new DriveContentRefused("HTML content response is refused");
    if (nativeDocument) return response.bytes;
    if (driveJsonHtmlCompatibility(file, response.mime) && legacyUploadedClassOf(file) === "uploaded_file") return response.bytes;
    return new TextEncoder().encode((await this.#processUploaded(file, response))[0]!.text);
  }

  /**
   * **Everything a path is a function of** [`normalizer.ts`, `DrivePlacementFacts`] — built here for
   * the census, which has no bytes, and reused by `#entity`, which has.
   *
   * One builder rather than two, because the census's whole claim is that the address it names and
   * the address the fetched Entity lands at are the same address. Two constructions of the same
   * facts is exactly where they would drift apart.
   */
  #placementFacts(file: DriveFile, chain: DriveAncestryChain, tab: DriveObjectRaw["tab"]): DrivePlacementFacts {
    return {
      account: this.#requireAccount(),
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      driveId: file.driveId,
      driveName: file.driveId === undefined ? undefined : this.#driveNames.get(file.driveId),
      // The wire carries `sharedWithMeTime`; the raw pocket carries the boolean everything below it
      // reasons in, derived once [`drive-api.ts`, `isSharedWithMe`].
      sharedWithMe: isSharedWithMe(file),
      ancestryResolved: chain.resolved,
      tab: tab === undefined ? undefined : { sheetId: tab.sheetId, title: tab.title, index: tab.index },
    };
  }

  async #entity(
    ref: ObjectRef,
    file: DriveFile,
    chain: DriveAncestryChain,
    tab: DriveObjectRaw["tab"],
    content: Uint8Array | DriveContentWithheld,
  ): Promise<Entity<DriveObjectRaw>> {
    const saved = !(content instanceof Uint8Array) || !this.#censused
      ? (await this.#context.storedFiles?.([ref]))?.[0] : undefined;
    const raw: DriveObjectRaw = {
      ...this.#placementFacts(file, chain, tab),
      ...(saved ? { storedPath: saved.path } : {}),
      modifiedTime: file.modifiedTime,
      trashed: file.trashed ?? false,
      parents: file.parents,
      shortcutDetails: file.shortcutDetails,
      size: file.size,
      webViewLink: file.webViewLink,
      content,
    };

    return {
      stableId: providerObjectId(ref.sourceObjectId),
      sourceType: GOOGLE_DRIVE_SOURCE_TYPE,
      title: file.name,
      kind: ref.kind,
      contentAt: file.modifiedTime === undefined ? undefined : new Date(file.modifiedTime),
      breadcrumbs: chain.folders,
      sourceUrl: file.webViewLink,
      // Every object this Source enumerates is text by construction, so a body
      // exists wherever bytes do; the bytes on `raw` are what actually lands, for the reason
      // `normalizer.ts` gives. `undefined` is `EntityCore`'s own word for *this object's content is
      // not prose we hold* — which is the literal truth of an object Drive would not export, and is
      // why nothing here invents an empty string.
      body: content instanceof Uint8Array ? new TextDecoder().decode(content) : undefined,
      raw,
    };
  }
}

/**
 * Thrown when a read needs the Connection's Google account and the column is null. Raised outside
 * `ObjectReadFailure`, so `classifyDriveError` answers `fatal` and the read stops [Calendar's
 * `CalendarAccountUnknown`]. Distinct from `DriveAccountUnidentifiable`, which is the
 * `providerAccount` slot's *Google would not tell us who this is*.
 */
export class DriveAccountUnknown extends Error {
  constructor(connectionId: string) {
    super(
      `connection ${connectionId} has no provider account id, so this read cannot say whose Drive it is ` +
        "reading — a Drive path is rooted at google_drive/<account>/ and a read may not invent one",
    );
    this.name = "DriveAccountUnknown";
  }
}

/** Thrown when an addressed read names a tab the spreadsheet no longer has. `itemGone` would be a lie about the file. */
export { DriveTabGone } from "./errors.js";

function csvBytes(rows: readonly (readonly string[])[]): Uint8Array {
  return new TextEncoder().encode(toCsv(rows));
}

function describe(stream: DriveStream): string {
  return stream.kind === "user" ? "My Drive and the items shared with this account" : `the shared drive ${stream.driveId}`;
}

/**
 * **The slot: two methods, and one `DriveRead` behind both of them.**
 *
 * `census` and `fetchObject`, because the declaration is `{ kind: "census" }` — there is no
 * `enumerate` and the type refuses one [`source-plugin.ts`, `CensusExtractor`]. Neither method
 * branches on `context.mode`: a census read is the same read whatever the runtime calls the mode, and
 * an Extractor that second-guessed the runtime would be the place the two could disagree.
 *
 * ⚠ **The `WeakMap` is keyed on the `SourceSession`, which is exactly one read's scope.** The runtime
 * builds one session per attempt and hands it to the census and to every `fetchObject` of that
 * attempt [`source-runtime.ts`, `#censusOnce`], so this is *"the state of the read I am inside"* with
 * no lifetime of its own to leak: the entry dies with the session, a retry gets a fresh one — which
 * it must, because a retried census re-walks from the top and needs an empty `#seen` — and two
 * Connections never meet, because they never share a session.
 *
 * What it buys is the whole reason the body pass is affordable: the census fills the ancestry cache
 * with every folder in the corpus and the tab list of every spreadsheet it asked Sheets about, and the
 * fetches that follow read them out of memory instead of re-asking Drive per object. A spreadsheet
 * the census named from a stored tab version has no cached tab list, so fetching one of its tabs
 * asks Sheets once for the titles. A miss is not a bug — the addressed
 * `prepare` path arrives with a session this map has never seen — it is simply a cold read.
 */
export function driveExtractor(endpoints: DriveEndpoints, converter: Converter): CensusExtractor<DriveConfig, DriveObjectRaw> {
  const reads = new WeakMap<SourceSession, DriveRead>();

  const readFor = (session: SourceSession, context: ExtractorContext<DriveConfig>): DriveRead => {
    const existing = reads.get(session);
    if (existing !== undefined) return existing;
    const created = new DriveRead(session, endpoints, context, converter);
    reads.set(session, created);
    return created;
  };

  return {
    verifyFileExclusion: (observation, facts) => {
      const fileId = observation.file.sourceObjectId;
      return excludesUploadedHtml({ name: observation.file.name, mimeType: observation.file.mime ?? "" }) && !fileId.includes("~") && observation.artifacts.every(ref => {
        const decoded = splitSourceObjectId(ref.sourceObjectId);
        if (decoded.fileId !== fileId) return false;
        if (decoded.sheetId === undefined) return ["uploaded_file", "document"].includes(ref.kind);
        const fact = facts.find(fact => fact.sourceObjectId === ref.sourceObjectId && fact.kind === ref.kind);
        const inventory = fact?.sourceVersion ? parseTabVersion(fact.sourceVersion) : undefined;
        return ref.kind === "spreadsheet_tab" && inventory?.sheetIds.some(key => String(key) === String(decoded.sheetId)) === true;
      });
    },
    census: (session: SourceSession, context: ExtractorContext<DriveConfig>) => readFor(session, context).census(),

    fetchObject: (session: SourceSession, context: ExtractorContext<DriveConfig>, ref: ObjectRef) =>
      readFor(session, context).one(ref),
  };
}
