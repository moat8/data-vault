import type { SourceSession } from "../../source-session.js";

/**
 * **Every call this Source makes, in one file, and none of them holds a credential**.
 *
 * It is a thin wrapper over `session.http()` and nothing more: no retry (the runtime's), no budget
 * (the transport's), no error interpretation (`errors.ts`'s). What it *does* own is the shape of a
 * Drive request — the `fields` masks, the shared-drive parameters, and the two hosts — because those
 * are the things that are wrong in a way no type catches and that the research file pins exactly.
 *
 * ## Three parameters that go on **every** call, and why each is not a default
 *
 * - **`supportsAllDrives=true`** — Drive's own Resolve-errors page names its absence as the *first*
 *   suggested cause of a `404 notFound` on a shared-drive file. So omitting it makes a
 *   client bug counterfeit a deleted file perfectly, and `errors.ts`'s `notFound → itemGone` mapping
 *   is only honest because this is always set.
 * - **`trashed = false`, written out**  — stated in the query rather than inherited
 *   from a `files.list` default, so the behaviour is a decision in the code rather than a default
 *   that could change under us. Trashed is absent and *reversibly* so: restoring from the bin brings
 *   the file back at the next full read, because it was readable all along.
 * - **A narrow `fields` mask** — Drive returns a minimal default without one, and the prototype's
 *   own masks are the shape that still works [research, prototype table `:205-208`]. The mask is
 *   also what makes `files.list` sufficient on its own: the prototype re-fetched every file with
 *   `files.get` after listing it, paying `100 + 5N` units for what one page already carried.
 *
 * ## Two hosts, two currencies
 *
 * Drive meters in **quota units** (325 000/min/user) and Sheets in **requests** (60/min/user) — a
 * 5 400× difference in incompatible units, which is why `budget` is keyed by API host. The base URLs are parameters rather than constants for one reason and it is stated plainly. The
 * hosts, the budget keys and these URLs are derived from **one** declaration in `google-drive.ts`,
 * so they cannot be pointed at different places.
 */

export interface DriveEndpoints {
  /** Drive v3, up to but not including `/files`. */
  readonly driveApiBaseUrl: string;
  /** Sheets v4, up to but not including `/spreadsheets`. */
  readonly sheetsApiBaseUrl: string;
}

/** The real ones. `google-drive.ts` derives `apiHosts` and the budget map from this same value. */
export const GOOGLE_DRIVE_ENDPOINTS: DriveEndpoints = {
  driveApiBaseUrl: "https://www.googleapis.com/drive/v3",
  sheetsApiBaseUrl: "https://sheets.googleapis.com/v4",
};

/**
 * **The Drive file resource, narrowed to what this Source reads**.
 *
 * `size` is a **string** and optional, both deliberately: Drive returns it as one, and native Google
 * files carry none at all — which is why `backend-core`'s listed-but-unbuffered shape cannot be
 * reused for the 10 MB export cap.
 */
export interface DriveFile {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly modifiedTime?: string;
  readonly trashed?: boolean;
  /** One id, or absent for an item with no readable parent. */
  readonly parents?: readonly string[];
  /** Present for an item on a shared drive; absent on My Drive. */
  readonly driveId?: string;
  /**
   * ⚠ **`sharedWithMeTime`, a timestamp — there is no boolean `sharedWithMe` field in v3.** See
   * {@link isSharedWithMe}, which is the one place the boolean the rest of this Source reasons in is
   * derived from it.
   */
  readonly sharedWithMeTime?: string;
  readonly shortcutDetails?: { readonly targetId?: string; readonly targetMimeType?: string };
  readonly size?: string;
  readonly webViewLink?: string;
}

export interface DriveFileList {
  readonly files?: readonly DriveFile[];
  readonly nextPageToken?: string;
  /**
   * ⚠ *"Whether the search process was incomplete. If true, then some search results might be
   * missing."* Read on **every** page. The prototype never read it, so an
   * under-enumeration reached the completeness gate looking exactly like a complete answer.
   */
  readonly incompleteSearch?: boolean;
}

export interface DriveShared {
  readonly id: string;
  readonly name: string;
}

/**
 * ⚠⚠ **There is no `changes.list` here, and its absence is the declaration**.
 *
 * This file held `DriveChange`, `DriveChangeList`, `listChanges` and `changes/startPageToken` until
 * Drive declared `enumeration: { kind: "census" }`. A census Source has **no `enumerate`** at all
 * [`source-plugin.ts`, `CensusExtractor`], so there was no longer any code path from which a change
 * log could be polled — and a change feed's whole value was *detecting a changed object cheaply*,
 * which the version diff now does **from the provider on every read, depending on no stored token
 * still being alive**.
 *
 * Deleted rather than kept behind a comment, because a change feed is exactly the sort of thing a
 * later reader finds, believes is the fast path, and re-wires. true` for *"deletion **or**
 * loss of access"* with no way to tell them apart, so the only safe reading of it was to act on none
 * of it. What it bought over a census, at 100 units a `files.list` page, was never the cost; it was
 * the deletion latency, and the census makes that the pulse interval.
 */

/** One tab's identity, from `spreadsheets.get`. `sheetId` is what `<fileId>~<sheetId>` carries. */
export interface SheetTab {
  readonly sheetId: number;
  readonly title: string;
  readonly index: number;
}

/**
 * **Which corpus a listing is over** — the user's own (shared-drive items deliberately excluded) or
 * one shared drive.
 *
 * It used to *mirror the cursor's stream keys*; there is no cursor now, and the
 * decomposition survives it because it was never really the cursor's. `files.list` cannot be asked
 * for *everything* in one query — `corpora=user` excludes shared drives and `corpora=drive` needs a
 * `driveId` — so 1 + N streams is what a complete census of this corpus **is**, and that is why an
 * unenumerable stream fails the read rather than shortening it [`everySharedDrive`].
 */
export type DriveStream = { readonly kind: "user" } | { readonly kind: "shared-drive"; readonly driveId: string };

/**
 * **The deadline for one object's bytes** — an export, a download, a spreadsheet's cells — against
 * the transport's 30 s default. A workbook near Sheets' cell ceiling or a large export can take
 * longer than that and would then time out on every pass, retry or not (e.g. a large export
 * taking over 30 s). The **tab list** takes it too, though it runs in the census:
 * it asks about one workbook like the rest, and its 30 s timeout ended a census 8 minutes in, which
 * a census pays for from the top. Only the corpus-wide listings keep the transport's default.
 */
const CONTENT_TIMEOUT_MS = 120_000;

/** `pageSize`'s documented maximum for `files.list`; the prototype used 100. */
const MAX_PAGE_SIZE = 1000;
/** `drives.list`'s own maximum, which is different and smaller. */
const MAX_DRIVES_PAGE_SIZE = 100;

/**
 * ⚠ **How many pages of `drives.list` either drain will take, and it is a loop guard rather than a
 * policy** — exactly `selection.ts`'s `MAX_ANCESTRY_DEPTH`, one level up.
 *
 * Twenty pages at `MAX_DRIVES_PAGE_SIZE` is **2 000 shared drives** for one account, which is far
 * above any membership a person has and far below a number worth paginating a UI for. Both drains
 * were unbounded: `selection.ts`'s `roots()`, which the browse route reaches, and the Extractor's
 * `#nameDrives`, which **every read** reaches — so a `nextPageToken` that never stopped arriving
 * would have spent a Vault's Drive quota in a loop, and the browse route's twenty-second deadline
 * bounds only the request it is answering, never the read.
 */
export const MAX_DRIVES_PAGES = 20;

/**
 * ⚠ **`sharedWithMeTime`, and the bug that name replaced.**
 *
 * This mask asked for `sharedWithMe`, and against a real Drive **every read of every Connection
 * failed**, identically, from the first pulse: `400 invalidParameter — Invalid field selection
 * sharedWithMe`, which `errors.ts` classifies `fatal` because no `reason` matches. Nothing was
 * partially wrong; the Source never read a byte.
 *
 * The two names are both real and they are different **kinds** of thing, which is exactly how they
 * were confused. On the v3 File resource the field is `sharedWithMeTime`, an RFC 3339 timestamp —
 * *"the time that the file was shared with the requester"* — and v2's spelling of the same field was
 * `sharedWithMeDate`. `sharedWithMe` is a **term in the `q` search grammar** (`sharedWithMe = true`),
 * as used by the selection query.
 *
 * A field mask is the one part of a request no type checks, so the guard is
 * `test/support/fake-drive.ts`, which now refuses a field the v3 resources do not have with Drive's
 * own `400 invalidParameter` — see that file's header.
 */
const FILE_FIELDS = "id,name,mimeType,modifiedTime,trashed,parents,driveId,sharedWithMeTime,size,webViewLink,shortcutDetails(targetId,targetMimeType)";

/**
 * **"This file reached us through a share", as a boolean, derived in exactly one place.**
 *
 * Below this function the Source reasons in a boolean — `DriveObjectRaw.sharedWithMe`, `paths.ts`'s
 * *Shared with me* residence, `selection.ts`'s `SHARED_WITH_ME_NODE_ID` — and that is the right
 * model: the question every one of them asks is *did this arrive by a share*, not *when*. Drive
 * happens to answer it with a timestamp, so the timestamp is turned into the answer here rather than
 * `!== undefined` being written out at each call site, where the next reader would have to rediscover
 * that an absent time is a `false` and not a missing fact.
 *
 * ⚠ **On a shared drive it is not populated at all** — Drive's own *Shared drive versus My Drive API
 * differences* lists `sharedWithMeDate`/`sharedWithMeTime` under *"only set when the user has been
 * granted file access permissions on an item"*. That costs nothing here because **`driveId` is tested
 * first** by both callers that place a file — `normalizer.ts`'s `residenceOf` and `selection.ts`'s
 * `isSelected` — so a shared-drive item is placed on its drive by a structural fact and never reaches
 * this question. The ordering was already a stated decision for a different reason; it is also what
 * makes this field's absence harmless, so neither may be reordered without the other.
 */
export function isSharedWithMe(file: DriveFile): boolean {
  return file.sharedWithMeTime !== undefined;
}

export class DriveApi {
  readonly #session: SourceSession;
  readonly #endpoints: DriveEndpoints;

  constructor(session: SourceSession, endpoints: DriveEndpoints) {
    this.#session = session;
    this.#endpoints = endpoints;
  }

  /**
   * **The Connection's identity at the provider**  — the primary email, lowercased by
   * the caller.
   *
   * `about.get?fields=user(emailAddress)` and not `permissionId` from the same resource: the
   * `permissionId` is stable and opaque and **Drive-only**, and a rule that held for one of three
   * Google Sources is not a rule. Not `sub` from an `id_token` either — that needs `openid`, which
   * is Limited Use surface bought for our own bookkeeping.
   */
  async primaryEmail(): Promise<string | undefined> {
    const body = await this.#getJson<{ readonly user?: { readonly emailAddress?: string } }>(
      `${this.#endpoints.driveApiBaseUrl}/about`,
      { fields: "user(emailAddress)" },
    );
    return body.user?.emailAddress;
  }

  /**
   * The shared drives the account is a member of — one page.
   *
   * ⚠ **`hidden` drives are kept.** The prototype filtered them out (`:429-443`), and hiding is a
   * per-user *UI* preference: dropping those drives would silently exclude drives the person is a
   * member of and whose files they can open. And the selection is where a user says which drives they want.
   */
  listDrives(pageToken: string | undefined): Promise<{ readonly drives?: readonly DriveShared[]; readonly nextPageToken?: string }> {
    return this.#getJson(`${this.#endpoints.driveApiBaseUrl}/drives`, {
      pageSize: String(MAX_DRIVES_PAGE_SIZE),
      fields: "nextPageToken,drives(id,name)",
      ...(pageToken === undefined ? {} : { pageToken }),
    });
  }

  /**
   * One page of `files.list`, scoped to one stream.
   *
   * The corpus parameters are the one piece of the prototype that transfers unchanged: `corpora=drive` + `driveId` on a shared drive, `corpora=user` otherwise, with
   * `includeItemsFromAllDrives` mirroring it. **The user stream deliberately excludes shared-drive
   * items** so that the 1 + N streams partition the corpus rather than overlapping it — which is
   * what makes one full crawl per stream, and one cursor per stream, the same decomposition.
   */
  listFiles(input: {
    readonly stream: DriveStream;
    readonly query: string;
    readonly pageToken: string | undefined;
  }): Promise<DriveFileList> {
    const shared = input.stream.kind === "shared-drive";
    return this.#getJson(`${this.#endpoints.driveApiBaseUrl}/files`, {
      q: input.query,
      pageSize: String(MAX_PAGE_SIZE),
      fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
      supportsAllDrives: "true",
      includeItemsFromAllDrives: shared ? "true" : "false",
      corpora: shared ? "drive" : "user",
      ...(shared ? { driveId: input.stream.driveId } : {}),
      // `modifiedTime` rather than `createdTime`, which the search guide warns against on large
      // collections. Order buys nothing on a full crawl; it costs nothing either, and a stable order
      // makes two reads of an unchanged Drive produce the same log.
      orderBy: "modifiedTime",
      ...(input.pageToken === undefined ? {} : { pageToken: input.pageToken }),
    });
  }

  /** One page of children, for the browse tree. Corpus-agnostic: `'<id>' in parents` addresses both. */
  listChildren(input: { readonly query: string; readonly pageToken: string | undefined }): Promise<DriveFileList> {
    return this.#getJson(`${this.#endpoints.driveApiBaseUrl}/files`, {
      q: input.query,
      pageSize: String(MAX_PAGE_SIZE),
      fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      orderBy: "folder,name",
      ...(input.pageToken === undefined ? {} : { pageToken: input.pageToken }),
    });
  }

  /** One file by id — the ancestry walk's fallback, and `prepare: byObject`'s only lookup. */
  getFile(fileId: string): Promise<DriveFile> {
    return this.#getJson(`${this.#endpoints.driveApiBaseUrl}/files/${encodeURIComponent(fileId)}`, {
      fields: FILE_FIELDS,
      supportsAllDrives: "true",
    });
  }

  /**
   * **A native Doc's bytes** — `files.export?mimeType=text/markdown`, native, single-call, no
   * converter.
   *
   * ⚠ Capped at **10 MB**, in prose only: there is no `maxExportSize` anywhere in the API, and the
   * error returned on exceeding it is **documented nowhere**. Whatever it turns out to be, it lands on `fatal`
   * unless it is one of `errors.ts`'s known reasons — which is the honest failure, and the reason
   * `fileNotExportable` is in the `forbidden` set rather than a guessed `exportSizeLimitExceeded`
   * string nobody has ever seen on the wire.
   */
  exportFile(fileId: string, mimeType: string): Promise<{ readonly bytes: Uint8Array; readonly mime: string | undefined }> {
    return this.#getContent(`${this.#endpoints.driveApiBaseUrl}/files/${encodeURIComponent(fileId)}/export`, {
      mimeType,
      supportsAllDrives: "true",
    });
  }

  /** An uploaded text file's own bytes. Not available for editor files — that is `fileNotDownloadable`. */
  async downloadFile(fileId: string): Promise<{ readonly bytes: Uint8Array; readonly mime: string | undefined }> {
    const url = new URL(`${this.#endpoints.driveApiBaseUrl}/files/${encodeURIComponent(fileId)}`);
    url.searchParams.set("alt", "media");
    url.searchParams.set("supportsAllDrives", "true");
    const response = await this.#session.http().send({ method: "GET", url: url.toString(), timeoutMs: CONTENT_TIMEOUT_MS });
    return { bytes: response.body, mime: response.headers["content-type"] };
  }

  /**
   * **A spreadsheet's tabs** — the second host, and the tightest quota in the system.
   *
   * `drive.readonly` is itself accepted by `spreadsheets.get`, so the tab list costs no
   * extra scope. What it costs is *requests*: 60 per user per minute, against which a Drive holding
   * 600 spreadsheets is paced at ten minutes of wall clock for this call alone. And it is a
   * visible product fact rather than a discovered one.
   *
   * ⚠⚠ **A census calls this only for a spreadsheet whose `modifiedTime` moved**; an unchanged one is named from the tab list its stored tab version carries
   * [`extractor.ts`, `driveTabVersion`]. The cost is argued in full in `google-drive.ts`'s
   * `enumeration` slot.
   *
   * The reason is identity, not effort. A spreadsheet is not an object here — **its tabs are**,
   * `<fileId>~<sheetId>` each  — and a census is what decides membership for
   * deletion, so a census that named the spreadsheet and not its tabs would name
   * nothing the Manifest holds, and reconciliation would remove every tab of every workbook in the
   * Vault. There is no Drive call that answers *which tabs does this spreadsheet have*: the sheet ids
   * live behind the Sheets API and nowhere else. So the tab list is the one per-object call Drive's
   * census must make, once per changed spreadsheet per read, and it is bounded by the number of
   * **spreadsheets** rather than of tabs.
   *
   * The values are *not* fetched by the census, which is the saving that pays for it: an unchanged
   * workbook costs one request here and none at `spreadsheetValues`, where it used to cost both.
   */
  async spreadsheetTabs(fileId: string): Promise<readonly SheetTab[]> {
    const body = await this.#getJson<{
      readonly sheets?: readonly { readonly properties?: Partial<SheetTab> }[];
    }>(
      `${this.#endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(fileId)}`,
      { fields: "sheets.properties(sheetId,title,index)" },
      CONTENT_TIMEOUT_MS,
    );
    const tabs: SheetTab[] = [];
    for (const sheet of body.sheets ?? []) {
      const properties = sheet.properties;
      if (properties?.sheetId === undefined || properties.title === undefined) continue;
      tabs.push({ sheetId: properties.sheetId, title: properties.title, index: properties.index ?? tabs.length });
    }
    return tabs;
  }

  /**
   * **Every tab's values in one request** — `spreadsheets.values.batchGet`, ranges named in A1
   * notation, which is the documented cure for `text/csv`'s first-sheet-only export.
   *
   * The tab list"*, and a tab list without values is a set
   * of empty files. Reading the values is a second request, so 600 spreadsheets is **twenty** minutes
   * of wall clock per full read rather than ten. Batched to keep it at two: `batchGet` takes every
   * range at once, so the count is per *spreadsheet* and not per tab, which is what stops a
   * twelve-tab workbook costing thirteen requests against a ceiling of sixty a minute.
   */
  async spreadsheetValues(fileId: string, tabs: readonly SheetTab[]): Promise<ReadonlyMap<number, readonly (readonly string[])[]>> {
    const values = new Map<number, readonly (readonly string[])[]>();
    if (tabs.length === 0) return values;

    const url = new URL(`${this.#endpoints.sheetsApiBaseUrl}/spreadsheets/${encodeURIComponent(fileId)}/values:batchGet`);
    for (const tab of tabs) url.searchParams.append("ranges", a1Range(tab.title));
    // `FORMATTED_VALUE` is the default and is what a person sees in the sheet; `UNFORMATTED_VALUE`
    // would put raw serial numbers where the user has dates. A Vault mirrors what they see.
    url.searchParams.set("valueRenderOption", "FORMATTED_VALUE");
    url.searchParams.set("majorDimension", "ROWS");

    const body = await this.#json<{ readonly valueRanges?: readonly { readonly values?: readonly (readonly string[])[] }[] }>(
      url.toString(),
      CONTENT_TIMEOUT_MS,
    );
    // `batchGet` answers in the order it was asked, which is the only thing that pairs a range back
    // to its tab: the response's `range` is Drive's own normalisation of ours and is not comparable.
    tabs.forEach((tab, index) => values.set(tab.sheetId, body.valueRanges?.[index]?.values ?? []));
    return values;
  }

  async #getJson<T>(base: string, params: Readonly<Record<string, string>>, timeoutMs?: number): Promise<T> {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return this.#json<T>(url.toString(), timeoutMs);
  }

  async #json<T>(url: string, timeoutMs?: number): Promise<T> {
    const response = await this.#session.http().send({ method: "GET", url, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    return response.json<T>();
  }

  async #getContent(base: string, params: Readonly<Record<string, string>>): Promise<{ readonly bytes: Uint8Array; readonly mime: string | undefined }> {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await this.#session.http().send({ method: "GET", url: url.toString(), timeoutMs: CONTENT_TIMEOUT_MS });
    return { bytes: response.body, mime: response.headers["content-type"] };
  }
}

/**
 * **Every shared drive the account belongs to, in one bounded drain**.
 *
 * One function for the two callers that need the whole list — the browse tree's roots and the
 * Extractor's stream decomposition — so there is one page bound and one behaviour when it is hit,
 * rather than two loops that agree by inspection.
 *
 * **When the bound is hit it throws**, and the alternative was considered and refused: stopping and
 * returning what we have is a *silent truncation*, which is the thing `selection.ts` already refuses
 * in so many words — *"a client that had to page the roots would show a user half their drives and
 * no way to know it"* — and on the read path it would be worse, because a stream that is absent from
 * a full read is a stream whose files reconciliation may then delete. `classifyDriveError` does not
 * recognise this error, so it lands on `fatal`: the read fails loudly and the browse route answers a
 * `500`. That is the right loudness for a condition no real account can reach — 2 000 shared drives
 * — and which therefore means either Drive or this client is misbehaving.
 */
export async function everySharedDrive(api: DriveApi): Promise<readonly DriveShared[]> {
  const found: DriveShared[] = [];
  let pageToken: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_DRIVES_PAGES) throw new DriveSharedDrivesUnbounded(MAX_DRIVES_PAGES, found.length);
    const answered = await api.listDrives(pageToken);
    for (const drive of answered.drives ?? []) found.push(drive);
    pageToken = answered.nextPageToken;
    if (pageToken === undefined) return found;
  }
}

/** Thrown when `drives.list` keeps offering a next page past {@link MAX_DRIVES_PAGES}. */
export class DriveSharedDrivesUnbounded extends Error {
  constructor(pages: number, seen: number) {
    super(
      `drives.list still offered a next page after ${pages} of them (${seen} shared drives so far) — either the ` +
        "account is in more shared drives than this client will page through, or the page tokens are not advancing",
    );
    this.name = "DriveSharedDrivesUnbounded";
  }
}

/**
 * A whole sheet, named in A1 notation. Quoted always and doubled inside, because a tab called
 * `Q3 'draft'` or `Sheet!1` is legal in Sheets and would otherwise change what range was asked for.
 */
export function a1Range(tabTitle: string): string {
  return `'${tabTitle.replaceAll("'", "''")}'`;
}

/**
 * **`q` for a whole stream** — `trashed = false` and nothing else.
 *
 * No mime-type clause: the enumeration law lives in `enumerable.ts` and a `q` that restated it would
 * be a second dialect of the same rule, whose mistakes are silent under-enumerations. See that
 * file's header for what the extra list pages cost, which is almost nothing.
 */
export const NOT_TRASHED = "trashed = false";

/**
 * ⚠ **A string literal in Drive's `q` grammar** — single-quoted, with `\` and `'` backslash-escaped,
 * which is what Drive's *Search for files and folders* documents.
 *
 * It exists because the comment it replaces argued from the wrong premise. That comment read *"Drive
 * ids contain no `'`, so no escaping is owed"*, and the first clause is true while the second does
 * not follow from it: `childrenQuery` is not handed a Drive id, it is handed **whatever arrived in
 * `?node`**, and the two are the same string only when the caller is honest. `connections
 * .controller.ts` now refuses quotes, backslashes, whitespace, control characters and anything over
 * 512 bytes at the edge, so there is no live hole today — this is defence in depth, and it is here
 * because a value is escaped where it is *interpolated*, by a function that knows the grammar, and
 * not by a validator two modules away that a later route could forget to reuse.
 *
 * What escaping buys and what it does not: a quote in the value can no longer end the literal and
 * open a new `q` clause. It is not injection into SQL — `q` selects among files the credential can
 * already read — but a term appended to somebody's own listing is still a listing they did not ask
 * for, and the honest form of *"this cannot happen"* is *"this cannot be expressed"*.
 *
 * `test/google-drive-plugin.test.ts`'s *"escapes a quote rather than trusting the caller"* fails
 * without it.
 */
export function driveQueryLiteral(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/** Folders only, for the pass that fills the ancestry cache before a crawl resolves a single path. */
export function folderQuery(folderMimeType: string): string {
  return `mimeType = ${driveQueryLiteral(folderMimeType)} and ${NOT_TRASHED}`;
}

/** One node's children, for the browse tree. The id is escaped where it is interpolated — see above. */
export function childrenQuery(nodeId: string): string {
  return `${driveQueryLiteral(nodeId)} in parents and ${NOT_TRASHED}`;
}
