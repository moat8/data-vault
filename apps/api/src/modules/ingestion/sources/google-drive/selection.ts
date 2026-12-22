import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import { type DriveApi, type DriveFile, childrenQuery, everySharedDrive, isSharedWithMe } from "./drive-api.js";
import { enumerableClassOf, isFolder } from "./enumerable.js";
import { classifyDriveError } from "./errors.js";
import { MY_DRIVE_SEGMENT, SHARED_WITH_ME_SEGMENT } from "./paths.js";

/**
 * **A selection is a set of Drive ids with inheritance, tested through an ancestry cache held for
 * one read**.
 *
 * A folder id means that folder and everything beneath it, *now and later* — which is what makes a
 * rename, a move, a deletion and an un-share answerable without a case each, and what makes a file
 * added to a selected folder next week arrive with no user action. By **id and never by path**.
 *
 * ## What the cache costs, and why it is not state
 *
 * One entry per folder the read actually touches, `fileId → the folder resource`, discarded when the
 * read ends. A thousand changes inside one folder resolve that folder's chain **once**; a chain is
 * shallow, because a file has exactly one parent  so there is one chain rather than a
 * graph. It dies with the read rather than becoming state that can go stale, which is the whole
 * reason it is a field on an object the Extractor creates per call.
 *
 * Its cost in quota differs between the two modes, and the difference is the point:
 *
 * - **A full crawl pre-fills it** with one `files.list` pass over folders — 100 units per 1 000
 *   folders — so resolving every path in a 5 000-file Drive makes **no** `files.get` at all.
 * - **An incremental read fills it lazily**, one `files.get` (5 units) per distinct folder on the
 *   chains it walks. A read that saw three changed files in one folder pays 5 units for the folder
 *   and nothing for the second and third file.
 *
 * ## Where the walk stops
 *
 * At the shared drive's own id (a shared drive's files have exactly one parent and it is the drive
 * itself, at the top), or at My Drive's root folder, whose real id is learned once per read with
 * `files.get?fileId=root`. The root is **excluded** from the chain, because `paths.ts` already names
 * the arm and including it would put `My Drive/My Drive/` in every path.
 *
 * A walk that cannot complete returns `resolved: false`, and the object then lands **flat** under
 * *Shared with me* rather than at a guessed location. Only `itemGone` — gone, or access
 * lost [`errors.ts`, `LOST_ACCESS`] — produces that; a throttle or a `500` is rethrown, because *"I could not read this folder right
 * now"* and *"this folder is not visible to us"* are different facts and only the second one is a
 * placement.
 */

/**
 * **Drive's own alias for My Drive's root**, which the browse tree hands back as a pickable node id.
 *
 * A real Drive vocabulary word — it is valid in a `q` clause — rather than an envelope of our own.
 * The prototype base64url-JSON-encoded a `moat8_gdrive:` wrapper around every id; that is dropped,
 * because a Drive id is already opaque and wrapping it invents a structure a client can decode and
 * will eventually depend on.
 */
export const MY_DRIVE_NODE_ID = "root";

/**
 * ⚠ **The fourth root, where two tickets disagreed and this file had to choose.**
 *
 * So it is a root, and its id is `sharedWithMe` — Drive's own `files.list` query term, chosen for
 * the same reason `root` was: it is a word Drive already uses, so nothing here invents an id
 * namespace. Recorded as a decision rather than a transcription, because it is one.
 */
export const SHARED_WITH_ME_NODE_ID = "sharedWithMe";

/** Drive's own My Drive hierarchy has a depth limit; this is a loop guard, not a policy. */
const MAX_ANCESTRY_DEPTH = 64;

/** What one walk learned: the directory names for the path, and the ids the selection is tested against. */
export interface DriveAncestryChain {
  /** Outermost first, root excluded — exactly `DriveResidence`'s `folders`. */
  readonly folders: readonly string[];
  /** Every ancestor's id, for inheritance. Excludes the file itself and the root. */
  readonly ancestorIds: readonly string[];
  /** `false` when the chain could not be walked; the object lands flat rather than at a guess. */
  readonly resolved: boolean;
}

const UNRESOLVED: DriveAncestryChain = { folders: [], ancestorIds: [], resolved: false };

export class DriveAncestry {
  readonly #api: DriveApi;
  /** `null` marks a parent Drive told us we cannot see — cached so one un-shared folder is asked about once. */
  readonly #folders = new Map<string, DriveFile | null>();
  #rootId: string | undefined;

  constructor(api: DriveApi) {
    this.#api = api;
  }

  /**
   * Feeds a folder the caller already has into the cache. The full crawl's folder pass calls this
   * for every folder in the stream, which is why the crawl that follows makes no lookup of its own.
   */
  remember(file: DriveFile): void {
    if (isFolder(file.mimeType)) this.#folders.set(file.id, file);
  }

  async chainOf(file: DriveFile): Promise<DriveAncestryChain> {
    const folders: string[] = [];
    const ancestorIds: string[] = [];
    let current = file.parents?.[0];

    for (let depth = 0; current !== undefined; depth += 1) {
      if (depth >= MAX_ANCESTRY_DEPTH) return UNRESOLVED;
      if (file.driveId !== undefined && current === file.driveId) break;
      if (file.driveId === undefined && current === (await this.#rootIdOf())) break;

      const folder = await this.#folder(current);
      if (folder === undefined) return UNRESOLVED;
      ancestorIds.push(folder.id);
      folders.unshift(folder.name);
      current = folder.parents?.[0];
    }

    return { folders, ancestorIds, resolved: true };
  }

  /**
   * **Membership** — the file itself, any ancestor, its whole shared drive, or a root picked whole.
   * An **empty selection is the whole corpus**, which is the only default that does
   * not make a freshly connected Drive read as *connected, and syncing nothing*.
   */
  isSelected(file: DriveFile, chain: DriveAncestryChain, selection: ReadonlySet<string>): boolean {
    if (selection.size === 0) return true;
    if (selection.has(file.id)) return true;
    if (file.driveId !== undefined) return selection.has(file.driveId) || chain.ancestorIds.some((id) => selection.has(id));
    // `driveId` above and `isSharedWithMe` here, in that order — the same ordering `residenceOf`
    // states, and for a second reason: Drive does not populate `sharedWithMeTime` on a shared drive
    // at all, so this test is only ever asked about an item that has no drive [`drive-api.ts`].
    if (isSharedWithMe(file)) return selection.has(SHARED_WITH_ME_NODE_ID);
    if (selection.has(MY_DRIVE_NODE_ID)) return true;
    if (this.#rootId !== undefined && selection.has(this.#rootId)) return true;
    return chain.ancestorIds.some((id) => selection.has(id));
  }

  async #rootIdOf(): Promise<string | undefined> {
    if (this.#rootId !== undefined) return this.#rootId;
    // One call per read, and it is the alternative to inferring the root from *a folder with no
    // parents* — which would be right but would cost a `files.get` on the root anyway, arrived at by
    // a rule a reader has to reconstruct.
    const root = await this.#folder(MY_DRIVE_NODE_ID);
    this.#rootId = root?.id;
    return this.#rootId;
  }

  async #folder(fileId: string): Promise<DriveFile | undefined> {
    const cached = this.#folders.get(fileId);
    if (cached !== undefined) return cached ?? undefined;

    try {
      const folder = await this.#api.getFile(fileId);
      this.#folders.set(fileId, folder);
      return folder;
    } catch (error) {
      const outcome = classifyDriveError(error);
      // *"No access **or** gone"* is a placement; *"not right now"* is a failure, and both of the
      // first are `itemGone` [`errors.ts`, `LOST_ACCESS`]. Rethrowing the rest is what stops a
      // throttled read from silently relocating a person's whole Drive to `Shared with me/`.
      if (outcome.kind !== "itemGone") throw error;
      this.#folders.set(fileId, null);
      return undefined;
    }
  }
}

/**
 * **The browse tree**  — one node's children per call, lazily, exactly as the
 * prototype's was.
 *
 * It answers *what is under this node* and nothing else. It is handed a `SourceSession` and **not**
 * the Connection's config, so it cannot say whether a node is selected; `selected` and
 * `selected_via_ancestor` are the route's overlay on top of this [`source-plugin.ts`].
 *
 * **What it offers to pick is what this Source can actually land**: folders, plus
 * files `enumerableClassOf` recognises. Offering a photo would invite a user to select something
 * that will never appear in their Vault, and the honest tree is the one whose leaves are files. The
 * filter runs in code over a full page rather than as a `q` clause, for the reason `enumerable.ts`
 * gives — so a page can come back with three nodes on it, and `nextPageToken` is still the way
 * forward.
 */
export async function browseDrive(
  api: DriveApi,
  nodeId: string | null,
  pageToken: string | undefined,
): Promise<BrowsePage> {
  if (nodeId === null) return { nodes: await roots(api), nextPageToken: undefined };

  const query =
    nodeId === SHARED_WITH_ME_NODE_ID ? `sharedWithMe = true and trashed = false` : childrenQuery(nodeId);
  const page = await api.listChildren({ query, pageToken });

  const nodes: BrowseNode[] = [];
  for (const file of page.files ?? []) {
    if (isFolder(file.mimeType)) {
      // `hasChildren` without a second listing per folder: a folder is offered as expandable, and an
      // empty one answers with an empty page. The alternative is one extra `files.list` for every
      // row of every page, which is a page of 1 000 folders costing 1 000 calls to decorate a
      // chevron.
      nodes.push({ id: file.id, name: file.name, kind: "folder", hasChildren: true });
      continue;
    }
    if (enumerableClassOf(file) === undefined) continue;
    nodes.push({ id: file.id, name: file.name, kind: "file", hasChildren: false });
  }

  return { nodes, nextPageToken: page.nextPageToken };
}

/**
 * The roots: My Drive, *Shared with me*, and one node per shared drive the account belongs to.
 *
 * The roots arrive in one response rather than paged: `drives.list` pages at 100 and this walks them
 * all, because a client that had to page the *roots* would show a user half their drives and no way
 * to know it. **Walking them all is not walking them forever** — `everySharedDrive` bounds the drain
 * at `MAX_DRIVES_PAGES` and throws rather than truncating, which is the same sentence read the other
 * way round: half a list is exactly as useless whether a client or a loop guard stopped it
 * [`drive-api.ts`]. The browse route's deadline bounds the *request* and would leave the loop
 * running behind it, so the bound has to be here.
 */
async function roots(api: DriveApi): Promise<readonly BrowseNode[]> {
  const nodes: BrowseNode[] = [
    { id: MY_DRIVE_NODE_ID, name: MY_DRIVE_SEGMENT, kind: "root", hasChildren: true },
    { id: SHARED_WITH_ME_NODE_ID, name: SHARED_WITH_ME_SEGMENT, kind: "root", hasChildren: true },
  ];

  for (const drive of await everySharedDrive(api)) {
    nodes.push({ id: drive.id, name: drive.name, kind: "root", hasChildren: true });
  }

  return nodes;
}
