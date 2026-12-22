import { type Server, createServer } from "node:http";
import type { DriveEndpoints } from "../../src/modules/ingestion/sources/google-drive/drive-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A Google Drive, in memory** — what the Drive plugin's read path is actually driven through.
 *
 * ⚠ **Read this before trusting a green run**, in the same spirit as `fake-source-provider.ts`. This
 * is not Google, and nothing here proves that `www.googleapis.com` behaves the way it does. What it
 * *is* proof of, because the plugin under test does the real work against it:
 *
 * - **the corpus is 1 + N streams** — `corpora=user` excludes shared-drive items and `corpora=drive`
 *   needs a `driveId`, exactly as the real one does, so a census that missed a stream would come back
 *   short here too;
 * - **`modifiedTime` moves when a file is written and does not move when one is filed elsewhere**,
 *   which is the asymmetry Drive's census `version` is built against [`extractor.ts`,
 *   `driveObjectVersion`] — a fake that stamped a fresh time on a move would have made a wrong
 *   version look right;
 * - **the two hosts are two hosts.** Drive and Sheets are served by two listeners, so the plugin's
 *   host-keyed budget is two buckets in the test as well as in the declaration  — one
 *   server would have collapsed them and hidden the whole reason the slot is a map;
 * - **the errors are Drive's legacy envelope**, `{error:{errors:[{reason}],code}}`, which is what
 *   `errors.ts` branches on;
 * - **`incompleteSearch` and `trashed` are real fields on real responses**, not booleans a test
 *   passed to a stub.
 *
 * ## ⚠ There is no change log here any more, and there must not be one
 *
 * This fake held an append-only change log per stream, served `changes.list` and
 * `changes/startPageToken`, and its page tokens were indices into it. All of it is deleted with
 * Drive's change feed: the Source declares
 * `enumeration: { kind: "census" }`, has no `enumerate`, and polls nothing. A fake that still
 * answered those routes would be an invitation to write a Source against them.
 *
 * What remains unproven: Google's real pagination edges, its quota behaviour, whether
 * `files.export` on a multi-tab Doc truncates, and what it answers over the 10 MB cap.
 *
 * ## ⚠ The field masks are checked, and this is the one thing here that is not a convenience
 *
 * A fake that answers a shape we invented cannot know which fields *exist*, and that is not
 * hypothetical: `FILE_FIELDS` asked for `sharedWithMe` — a term in the `q` grammar, never a field on
 * the v3 File resource, whose real name is `sharedWithMeTime` — and every test here passed while
 * **every read against a real Drive died on the first call** with `400 invalidParameter — Invalid
 * field selection sharedWithMe`. A field mask is the part of a request no type checks and no unit
 * test reads, so it was the one part nothing was watching.
 *
 * So {@link FIELDS} lists the fields the real v3 (and Sheets v4) resources have, and every request
 * carrying `fields=` is checked against it, answering an unknown name with Drive's own
 * `400 invalidParameter`. It is a **name** check and nothing more — it does not know which fields the
 * fake then bothers to populate, and it is not a schema. Its whole claim is *this mask could have
 * been sent to Google*. The list is knowledge and not derivation: **extend it from the v3 reference**
 * when a real field is wanted, and never by copying a name out of the code under test, which is
 * exactly how the guard would be talked into agreeing with the bug it exists to catch.
 */

export interface FakeDriveTab {
  readonly sheetId: number;
  readonly title: string;
  readonly rows: readonly (readonly string[])[];
}

export interface FakeDriveFile {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly parents?: readonly string[];
  readonly driveId?: string;
  /**
   * The fixture's question — *did this reach the account through a share* — which the wire answers
   * with a `sharedWithMeTime` **timestamp** and not a boolean [`drive-api.ts`, `isSharedWithMe`].
   *
   * ⚠ **Ignored when `driveId` is set**, because Drive's own *Shared drive versus My Drive API
   * differences* puts `sharedWithMeDate`/`sharedWithMeTime` under *"only set when the user has been
   * granted file access permissions on an item"* — a shared drive's members get no such time. A fake
   * that emitted one anyway would have made the plugin's ordering of `driveId` before this look
   * exercised when nothing exercises it.
   */
  readonly sharedWithMe?: boolean;
  readonly trashed?: boolean;
  /**
   * Given explicitly only when a test wants to *pin* it. Left absent, {@link FakeDrive.put} stamps a
   * fresh one, because that is what a real Drive does to a file somebody wrote — and it is what makes
   * the census's version diff observable rather than assumed [`extractor.ts`, `driveObjectVersion`].
   */
  readonly modifiedTime?: string;
  readonly webViewLink?: string;
  readonly shortcutDetails?: { readonly targetId: string; readonly targetMimeType: string };
  /** For a Doc (its markdown export) or an uploaded text file (its own bytes). */
  readonly content?: string | Uint8Array;
  readonly responseMime?: string;
  /**
   * Overrides the `size` the file resource reports, so a test can describe a 40 MB file without
   * holding 40 MB — which is what a real Drive does too: `size` arrives on the listing, long before
   * anybody asks for the bytes. It is the field the Extractor's ceiling reads
   * [`extractor.ts`, `MAX_FETCHABLE_BYTES`].
   */
  readonly sizeBytes?: number;
  /** For a spreadsheet. */
  readonly tabs?: readonly FakeDriveTab[];
}

/** One queued refusal, served once and then forgotten — enough to prove a retry actually retries. */
export interface FakeDriveFailure {
  readonly status: number;
  readonly reason: string;
  readonly message?: string;
  /** Only refuse requests whose path contains this. Absent means the next request of any kind. */
  readonly whenPathContains?: string;
}

export interface FakeDrive {
  readonly endpoints: DriveEndpoints;
  readonly driveHost: string;
  readonly sheetsHost: string;
  /**
   * Every request path the fake answered, so a test can assert what was *not* called — first used
   * to prove an unchanged read asks Sheets for no tab list.
   */
  readonly requests: string[];

  /** The email `about.get` answers with — a Connection's identity. */
  account: string;
  /** Forces the next `files.list` page to carry `incompleteSearch: true`. */
  incompleteSearchNext: boolean;
  /** Pages `files.list` this small, so pagination is exercised rather than assumed. */
  pageSize: number;
  /**
   * Pages `drives.list` this small. Its own knob because Drive's own maximum for that call is 100
   * rather than 1 000, and because the two drains over it — the browse tree's roots
   * and the Extractor's stream decomposition — page independently of everything else.
   */
  drivesPageSize: number;
  /**
   * ⚠ **`drives.list` hands back a `nextPageToken` that never advances**, which is the shape the
   * plugin's page bound exists for [`drive-api.ts`, `MAX_DRIVES_PAGES`]. Not a hypothetical: a token
   * that repeats is what a paginating client's infinite loop actually looks like from the wire, and
   * this drain is reachable from the browse route *and* from every read.
   */
  neverEndsDrivesList: boolean;

  /**
   * Creates or replaces a file, stamping a fresh `modifiedTime` unless the caller pinned one — which
   * is what a real Drive does to a file somebody wrote, and what makes *"this object changed"*
   * expressible in a test at all now that a version diff is how the Source finds out.
   */
  put(file: FakeDriveFile): void;
  /**
   * Files a file somewhere else, and ⚠ **deliberately does not touch `modifiedTime`** — a real Drive
   * does not, which is precisely why a census version has to carry the object's path beside the
   * timestamp [`extractor.ts`, `driveObjectVersion`]. Used on a *folder*, it re-paths everything
   * beneath it without changing one of those files.
   */
  move(fileId: string, parentId: string): void;
  /** Renames a file or folder, `modifiedTime` untouched — the other half of the same asymmetry. */
  rename(fileId: string, name: string): void;
  /** `trashed = true`: still readable by us, absent from every listing. */
  trash(fileId: string): void;
  /** Gone at the provider, and indistinguishable from un-shared. */
  remove(fileId: string): void;
  /** A shared drive the account is a member of. */
  addSharedDrive(drive: { readonly id: string; readonly name: string }): void;
  /**
   * The account leaves a shared drive: it stops being listed, and its files stop being reachable
   * through any stream.
   *
   * It was here unused while Drive read incrementally, because proving anything with it needed a
   * `full-connection` read after the departure. Under a census **every** read is that read, so the assertion is one pulse away and `google-drive-read.test.ts` now makes it.
   */
  removeSharedDrive(driveId: string): void;

  failNext(failure: FakeDriveFailure): void;
  close(): Promise<void>;
}

/** The id `files.get?fileId=root` resolves to. Real Drives have an opaque one; so does this. */
export const FAKE_MY_DRIVE_ROOT_ID = "0AMyDriveRootFolderIdxxxxxxxx";

// ── The field masks, and the one thing here that is knowledge rather than convenience ────────────

/** A node in {@link FIELDS}: a map of the sub-fields that exist, or `true` for *anything below here*. */
type FieldNode = true | { readonly [name: string]: FieldNode };

const named = (...names: readonly string[]): { [name: string]: FieldNode } =>
  Object.fromEntries(names.map((name) => [name, true as FieldNode]));

/**
 * **The fields the real resources have** — transcribed from the Drive v3 and Sheets v4 references,
 * and from nothing else. See this file's header for why it exists at all.
 *
 * ⚠ The trap it is here to catch, spelled out so nobody "fixes" a refusal by adding a name: `q` terms
 * and File fields are two vocabularies that overlap in spelling. `sharedWithMe`, `visibility`,
 * `owner`, `fullText` and `in parents` are **query terms**; the File resource's own names for the
 * first two are `sharedWithMeTime` and `permissions`, and the last two have no field at all. A name
 * that is legal in a `q` clause is not evidence about this list.
 */
const FILE: FieldNode = {
  ...named(
    "kind", "id", "name", "mimeType", "description", "starred", "trashed", "explicitlyTrashed", "trashedTime",
    "trashingUser", "parents", "properties", "appProperties", "spaces", "version", "webContentLink", "webViewLink",
    "iconLink", "hasThumbnail", "thumbnailLink", "thumbnailVersion", "viewedByMe", "viewedByMeTime", "createdTime",
    "modifiedTime", "modifiedByMeTime", "modifiedByMe", "sharedWithMeTime", "sharingUser", "owners", "teamDriveId",
    "driveId", "lastModifyingUser", "shared", "ownedByMe", "capabilities", "viewersCanCopyContent",
    "copyRequiresWriterPermission", "writersCanShare", "permissions", "permissionIds", "hasAugmentedPermissions",
    "folderColorRgb", "originalFilename", "fullFileExtension", "fileExtension", "md5Checksum", "sha1Checksum",
    "sha256Checksum", "size", "quotaBytesUsed", "headRevisionId", "contentHints", "imageMediaMetadata",
    "videoMediaMetadata", "isAppAuthorized", "exportLinks", "contentRestrictions", "resourceKey", "linkShareMetadata",
    "labelInfo", "inheritedPermissionsDisabled", "downloadRestrictions",
  ),
  shortcutDetails: named("targetId", "targetMimeType", "targetResourceKey"),
};

const DRIVE: FieldNode = named(
  "kind", "id", "name", "themeId", "colorRgb", "backgroundImageFile", "backgroundImageLink", "capabilities",
  "createdTime", "hidden", "restrictions", "orgUnitId",
);

const FIELDS = {
  about: {
    ...named(
      "kind", "storageQuota", "driveThemes", "canCreateDrives", "importFormats", "exportFormats", "appInstalled",
      "folderColorPalette", "maxImportSizes", "maxUploadSize", "teamDriveThemes", "canCreateTeamDrives",
    ),
    user: named("kind", "displayName", "photoLink", "me", "permissionId", "emailAddress"),
  } satisfies FieldNode,
  driveList: { ...named("kind", "nextPageToken"), drives: DRIVE } satisfies FieldNode,
  fileList: { ...named("kind", "nextPageToken", "incompleteSearch"), files: FILE } satisfies FieldNode,
  file: FILE,
  spreadsheet: {
    ...named("spreadsheetId", "namedRanges", "spreadsheetUrl", "developerMetadata", "dataSources", "dataSourceSchedules"),
    properties: true,
    sheets: {
      ...named(
        "data", "merges", "conditionalFormats", "filterViews", "protectedRanges", "basicFilter", "charts",
        "bandedRanges", "developerMetadata", "rowGroups", "columnGroups", "slicers",
      ),
      properties: named(
        "sheetId", "title", "index", "sheetType", "gridProperties", "hidden", "tabColor", "tabColorStyle",
        "rightToLeft", "dataSourceSheetProperties",
      ),
    },
  } satisfies FieldNode,
} as const;

/** Splits on commas that are not inside a sub-selection's parentheses. */
function splitTopLevel(mask: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < mask.length; index += 1) {
    const character = mask[index];
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (character === "," && depth === 0) {
      parts.push(mask.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(mask.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

/**
 * Google's `fields` grammar, as much of it as anything sends: comma-separated selections, `/` or `.`
 * to descend, `(…)` to sub-select, `*` for everything. An unknown name throws.
 */
function checkSelections(mask: string, allowed: FieldNode): void {
  for (const selection of splitTopLevel(mask)) {
    const open = selection.indexOf("(");
    const head = open === -1 ? selection : selection.slice(0, open);
    let node = allowed;

    for (const step of head.split(/[/.]/)) {
      const name = step.trim();
      if (name === "" || name === "*" || node === true) {
        if (name === "*") node = true;
        continue;
      }
      const next = node[name];
      if (next === undefined) throw new InvalidFieldSelection(name);
      node = next;
    }

    if (open !== -1) checkSelections(selection.slice(open + 1, selection.lastIndexOf(")")), node);
  }
}

/**
 * What Drive answers a mask naming a field it does not have — `400 invalidParameter`, and the
 * message is Google's own wording, because that string is what an operator greps for.
 *
 * Served in Drive's legacy envelope on **both** hosts. Sheets' real refusal uses the newer envelope;
 * nothing branches on it (`errors.ts` finds no `reason` and lands on `fatal` either way), and the
 * claim this guard makes is about the field *name*, not about the shape of the complaint.
 */
class InvalidFieldSelection extends Error {
  constructor(readonly field: string) {
    super(`Invalid field selection ${field}`);
    this.name = "InvalidFieldSelection";
  }
}

export async function startFakeDrive(): Promise<FakeDrive> {
  const files = new Map<string, FakeDriveFile>();
  const drives = new Map<string, string>();
  const failures: FakeDriveFailure[] = [];
  const requests: string[] = [];
  /**
   * A clock for `put`, advancing one second per write. Real seconds would make two writes inside one
   * millisecond share a `modifiedTime`, which is a flaky version diff rather than a fast test.
   */
  let writes = 0;
  const nextModifiedTime = (): string => {
    writes += 1;
    return new Date(Date.UTC(2026, 7, 5, 9, 0, writes)).toISOString();
  };

  files.set(FAKE_MY_DRIVE_ROOT_ID, {
    id: FAKE_MY_DRIVE_ROOT_ID,
    name: "My Drive",
    mimeType: "application/vnd.google-apps.folder",
  });

  const state = {
    account: "person@example.test",
    incompleteSearchNext: false,
    pageSize: 2,
    drivesPageSize: 100,
    neverEndsDrivesList: false,
  };

  // ── The wire ───────────────────────────────────────────────────────────────────────────────────

  const googleError = (status: number, reason: string, message: string): unknown => ({
    error: { errors: [{ domain: "global", reason, message }], code: status, message },
  });

  /**
   * Whether a `fields` mask names fields that exist. Sub-selections into a resource nothing here
   * asks for (`capabilities(…)`, `owners(…)`) are accepted whole: the claim is over the names this
   * Source actually sends, and pretending to a complete schema would be a bigger lie than the gap.
   */
  const requireFields = (params: URLSearchParams, allowed: FieldNode): void => {
    const mask = params.get("fields");
    if (mask !== null) checkSelections(mask, allowed);
  };

  const fileResource = (file: FakeDriveFile): Record<string, unknown> => ({
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    modifiedTime: file.modifiedTime ?? "2026-08-05T09:00:00.000Z",
    trashed: file.trashed ?? false,
    ...(file.parents ? { parents: file.parents } : {}),
    ...(file.driveId ? { driveId: file.driveId } : {}),
    // A timestamp, and never on a shared drive — see `FakeDriveFile.sharedWithMe`.
    ...(file.sharedWithMe && !file.driveId ? { sharedWithMeTime: "2026-08-04T11:30:00.000Z" } : {}),
    ...(file.shortcutDetails ? { shortcutDetails: file.shortcutDetails } : {}),
    ...(file.webViewLink ? { webViewLink: file.webViewLink } : {}),
    ...(file.sizeBytes !== undefined
      ? { size: String(file.sizeBytes) }
      : file.content === undefined
        ? {}
        : { size: String(Buffer.byteLength(file.content, "utf8")) }),
  });

  /**
   * The subset of Drive's `q` grammar the plugin actually sends: `trashed = false`,
   * `mimeType = '…'`, `'<id>' in parents`, `sharedWithMe = true`. Anything else is a `badRequest`,
   * which is exactly how a real Drive answers a query it cannot parse.
   *
   * ⚠ **String literals are unescaped**, because the plugin escapes them: `driveQueryLiteral`
   * backslash-escapes `\` and `'` where the value is interpolated [`drive-api.ts`], and a fake that
   * compared the escaped form would answer *no such parent* for any id carrying one — which is a
   * disagreement about the grammar rather than about the corpus, and the fake exists to have neither.
   */
  const unescapeLiteral = (value: string): string => value.replace(/\\(.)/g, "$1");

  const matches = (file: FakeDriveFile, query: string): boolean => {
    for (const term of query.split(" and ").map((one) => one.trim())) {
      if (term === "trashed = false") {
        if (file.trashed === true) return false;
        continue;
      }
      if (term === "sharedWithMe = true") {
        if (file.sharedWithMe !== true) return false;
        continue;
      }
      const mime = /^mimeType = '(.+)'$/.exec(term);
      if (mime) {
        if (file.mimeType !== unescapeLiteral(mime[1] as string)) return false;
        continue;
      }
      const parent = /^'(.+)' in parents$/.exec(term);
      if (parent) {
        // `root` is Drive's own documented folder alias in a `q` clause, which is why the browse
        // tree hands it back as a node id rather than inventing one [`selection.ts`].
        const asked = unescapeLiteral(parent[1] as string);
        const wanted = asked === "root" ? FAKE_MY_DRIVE_ROOT_ID : asked;
        if (!(file.parents ?? []).includes(wanted)) return false;
        continue;
      }
      throw new UnparseableQuery(term);
    }
    return true;
  };

  const inStream = (file: FakeDriveFile, params: URLSearchParams): boolean => {
    if (params.get("includeItemsFromAllDrives") === "true" && params.get("corpora") === null) return true;
    if (params.get("corpora") === "drive") return file.driveId === params.get("driveId");
    return file.driveId === undefined;
  };

  const handle = (url: URL): { status: number; body: unknown } | { status: number; bytes: Buffer; contentType?: string } => {
    const params = url.searchParams;
    const path = url.pathname;

    if (path === "/drive/v3/about") {
      requireFields(params, FIELDS.about);
      return { status: 200, body: { user: { emailAddress: state.account } } };
    }

    if (path === "/drive/v3/drives") {
      requireFields(params, FIELDS.driveList);
      // Paged like everything else here, and for the same reason: both drains over this call — the
      // browse tree's roots and the Extractor's stream decomposition — walk every page, and a fake
      // that answered in one response would have left that walk untested in either direction.
      const all = [...drives].map(([id, name]) => ({ id, name }));
      const from = Number(params.get("pageToken") ?? "0");
      const slice = all.slice(from, from + state.drivesPageSize);
      const next = from + slice.length;
      return {
        status: 200,
        body: {
          drives: slice,
          // A token that repeats rather than advances — an infinite page chain, which is what the
          // plugin's `MAX_DRIVES_PAGES` bound is written against.
          ...(state.neverEndsDrivesList
            ? { nextPageToken: String(from) }
            : next < all.length
              ? { nextPageToken: String(next) }
              : {}),
        },
      };
    }

    if (path === "/drive/v3/files") {
      requireFields(params, FIELDS.fileList);
      const query = params.get("q") ?? "";
      const all = [...files.values()].filter(
        (file) => file.id !== FAKE_MY_DRIVE_ROOT_ID && inStream(file, params) && matches(file, query),
      );
      const from = Number(params.get("pageToken") ?? "0");
      const slice = all.slice(from, from + state.pageSize);
      const next = from + slice.length;
      const incompleteSearch = state.incompleteSearchNext;
      state.incompleteSearchNext = false;
      return {
        status: 200,
        body: {
          files: slice.map(fileResource),
          ...(incompleteSearch ? { incompleteSearch: true } : {}),
          ...(next < all.length ? { nextPageToken: String(next) } : {}),
        },
      };
    }

    const exported = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(path);
    if (exported) {
      const file = files.get(decodeURIComponent(exported[1] as string));
      if (!file) return { status: 404, body: googleError(404, "notFound", "File not found") };
      if (!file.mimeType.startsWith("application/vnd.google-apps.")) {
        return { status: 403, body: googleError(403, "fileNotExportable", "Only Docs Editors files can be exported") };
      }
      return { status: 200, bytes: typeof file.content === "string" ? Buffer.from(file.content, "utf8") : Buffer.from(file.content ?? []), contentType: file.responseMime };
    }

    const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (one) {
      requireFields(params, FIELDS.file);
      const wanted = decodeURIComponent(one[1] as string);
      const file = files.get(wanted === "root" ? FAKE_MY_DRIVE_ROOT_ID : wanted);
      // *"The user doesn't have read access to a file, or the file doesn't exist"*.
      if (!file) return { status: 404, body: googleError(404, "notFound", `File not found: ${wanted}`) };
      if (params.get("alt") !== "media") return { status: 200, body: fileResource(file) };
      if (file.mimeType.startsWith("application/vnd.google-apps.")) {
        return { status: 403, body: googleError(403, "fileNotDownloadable", "Use Export with Docs Editors files") };
      }
      return { status: 200, bytes: typeof file.content === "string" ? Buffer.from(file.content, "utf8") : Buffer.from(file.content ?? []), contentType: file.responseMime };
    }

    const values = /^\/v4\/spreadsheets\/([^/]+)\/values:batchGet$/.exec(path);
    if (values) {
      const file = files.get(decodeURIComponent(values[1] as string));
      if (!file) return { status: 404, body: googleError(404, "notFound", "Requested entity was not found.") };
      const ranges = params.getAll("ranges");
      return {
        status: 200,
        body: {
          valueRanges: ranges.map((range) => {
            const title = range.replace(/^'|'$/g, "").replaceAll("''", "'");
            return { range, values: file.tabs?.find((tab) => tab.title === title)?.rows ?? [] };
          }),
        },
      };
    }

    const sheet = /^\/v4\/spreadsheets\/([^/]+)$/.exec(path);
    if (sheet) {
      requireFields(params, FIELDS.spreadsheet);
      const file = files.get(decodeURIComponent(sheet[1] as string));
      if (!file) return { status: 404, body: googleError(404, "notFound", "Requested entity was not found.") };
      return {
        status: 200,
        body: {
          sheets: (file.tabs ?? []).map((tab, index) => ({
            properties: { sheetId: tab.sheetId, title: tab.title, index },
          })),
        },
      };
    }

    return { status: 404, body: googleError(404, "notFound", `no fake-drive route for ${path}`) };
  };

  const respond = (url: URL, authorization: string | undefined): { status: number; body?: unknown; bytes?: Buffer; contentType?: string } => {
    requests.push(`${url.pathname}${url.search}`);

    if (!/^Bearer\s+.+$/i.test(authorization ?? "")) {
      return { status: 401, body: googleError(401, "authError", "Invalid Credentials") };
    }

    const queued = failures.findIndex(
      (failure) => failure.whenPathContains === undefined || url.pathname.includes(failure.whenPathContains),
    );
    if (queued >= 0) {
      const failure = failures.splice(queued, 1)[0] as FakeDriveFailure;
      return {
        status: failure.status,
        body: googleError(failure.status, failure.reason, failure.message ?? failure.reason),
      };
    }

    try {
      return handle(url);
    } catch (error) {
      if (error instanceof UnparseableQuery) {
        return { status: 400, body: googleError(400, "badRequest", error.message) };
      }
      // The refusal a real Drive gave, word for word, to `fields=…,sharedWithMe,…` — see the header.
      if (error instanceof InvalidFieldSelection) {
        return { status: 400, body: googleError(400, "invalidParameter", error.message) };
      }
      throw error;
    }
  };

  const serve = (): Server =>
    createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const answer = respond(url, request.headers.authorization);
      if (answer.bytes !== undefined) {
        response.writeHead(answer.status, { "content-type": answer.contentType ?? "application/octet-stream" }).end(answer.bytes);
        return;
      }
      response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    });

  // **Two listeners, deliberately** — see the header: one host would collapse the two budgets the
  // plugin declares and hide the reason `budget` is keyed by API host at all.
  const driveServer = serve();
  const sheetsServer = serve();
  const driveListener = await listenOnEphemeralPort(driveServer, "the fake Drive API");
  const sheetsListener = await listenOnEphemeralPort(sheetsServer, "the fake Sheets API");

  return {
    endpoints: {
      driveApiBaseUrl: `${driveListener.url}/drive/v3`,
      sheetsApiBaseUrl: `${sheetsListener.url}/v4`,
    },
    driveHost: `127.0.0.1:${driveListener.port}`,
    sheetsHost: `127.0.0.1:${sheetsListener.port}`,
    requests,

    get account() {
      return state.account;
    },
    set account(value: string) {
      state.account = value;
    },
    get incompleteSearchNext() {
      return state.incompleteSearchNext;
    },
    set incompleteSearchNext(value: boolean) {
      state.incompleteSearchNext = value;
    },
    get pageSize() {
      return state.pageSize;
    },
    set pageSize(value: number) {
      state.pageSize = value;
    },
    get drivesPageSize() {
      return state.drivesPageSize;
    },
    set drivesPageSize(value: number) {
      state.drivesPageSize = value;
    },
    get neverEndsDrivesList() {
      return state.neverEndsDrivesList;
    },
    set neverEndsDrivesList(value: boolean) {
      state.neverEndsDrivesList = value;
    },

    put(file: FakeDriveFile): void {
      files.set(file.id, { ...file, modifiedTime: file.modifiedTime ?? nextModifiedTime() });
    },
    move(fileId: string, parentId: string): void {
      const file = files.get(fileId);
      if (!file) throw new Error(`fake-drive: no file ${fileId} to move`);
      // No `modifiedTime` — see the interface. Filing a file elsewhere is not writing to it.
      files.set(fileId, { ...file, parents: [parentId] });
    },
    rename(fileId: string, name: string): void {
      const file = files.get(fileId);
      if (!file) throw new Error(`fake-drive: no file ${fileId} to rename`);
      files.set(fileId, { ...file, name });
    },
    trash(fileId: string): void {
      const file = files.get(fileId);
      if (!file) throw new Error(`fake-drive: no file ${fileId} to trash`);
      files.set(fileId, { ...file, trashed: true });
    },
    remove(fileId: string): void {
      files.delete(fileId);
    },
    addSharedDrive(drive: { readonly id: string; readonly name: string }): void {
      drives.set(drive.id, drive.name);
    },
    removeSharedDrive(driveId: string): void {
      drives.delete(driveId);
    },
    failNext(failure: FakeDriveFailure): void {
      failures.push(failure);
    },
    close: async (): Promise<void> => {
      await Promise.all(
        [driveServer, sheetsServer].map(
          (server) => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
        ),
      );
    },
  };
}

class UnparseableQuery extends Error {
  constructor(term: string) {
    super(`fake-drive cannot parse the q term ${JSON.stringify(term)}`);
    this.name = "UnparseableQuery";
  }
}
