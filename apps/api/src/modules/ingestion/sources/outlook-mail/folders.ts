import { GraphReadRefused } from "../microsoft-graph/graph-errors.js";

/** **The folder tree**. Pure: no Graph calls. */

export interface WireFolder {
  id?: unknown;
  displayName?: unknown;
  parentFolderId?: unknown;
  childFolderCount?: unknown;
  "@odata.type"?: unknown;
}

export interface MailFolder {
  readonly id: string;
  /** `displayName` from the root, joined with `/`. */
  readonly path: string;
}

/** A non-empty selection none of whose ids is in the tree: a refused read, classified as one. */
export class OutlookSelectionGone extends GraphReadRefused {}

export const SEARCH_FOLDER = "#microsoft.graph.mailSearchFolder";

/** Runtime guard: a Graph array can hold `null` or a scalar where the type says an object. */
const isEntry = (folder: unknown): folder is WireFolder => typeof folder === "object" && folder !== null;

const isSearchFolder = (folder: WireFolder): boolean => folder["@odata.type"] === SEARCH_FOLDER;

interface Node { readonly id: string; readonly name: string; readonly parent: string | undefined }

/** The usable folders by id; a parent absent from them makes its child a root. */
function nodesOf(wire: readonly WireFolder[]): Map<string, Node> {
  const nodes = new Map<string, Node>();
  for (const folder of wire) {
    if (!isEntry(folder) || isSearchFolder(folder) || typeof folder.id !== "string" || typeof folder.displayName !== "string") continue;
    nodes.set(folder.id, { id: folder.id, name: folder.displayName, parent: typeof folder.parentFolderId === "string" ? folder.parentFolderId : undefined });
  }
  return nodes;
}

/** The node and its ancestors, nearest first. A parent loop ends at the first repeat. */
function lineage(nodes: ReadonlyMap<string, Node>, node: Node): readonly Node[] {
  const chain: Node[] = [];
  for (let at: Node | undefined = node; at !== undefined && !chain.includes(at); at = at.parent === undefined ? undefined : nodes.get(at.parent)) chain.push(at);
  return chain;
}

/** `id -> parentFolderId` for every non-search object entry with a string id, damaged or not. */
function parentsOf(wire: readonly WireFolder[]): Map<string, string | undefined> {
  const parents = new Map<string, string | undefined>();
  for (const f of wire) if (isEntry(f) && !isSearchFolder(f) && typeof f.id === "string") parents.set(f.id, typeof f.parentFolderId === "string" ? f.parentFolderId : undefined);
  return parents;
}

/**
 * The id and every ancestor id, through damaged entries too; the last id not in the map still counts. Names nothing —
 * what sits under an excluded or picked folder is decided by id. A parent loop ends at the first repeat.
 */
function ancestorIds(parents: ReadonlyMap<string, string | undefined>, id: string): readonly string[] {
  const ids: string[] = [];
  for (let at: string | undefined = id; at !== undefined && !ids.includes(at); at = parents.get(at)) ids.push(at);
  return ids;
}

const pathOf = (chain: readonly Node[]): string => chain.map((n) => n.name).reverse().join("/");

export function foldersToRead(wire: readonly WireFolder[], excludedIds: ReadonlySet<string>, selection: readonly string[]): readonly MailFolder[] {
  const nodes = nodesOf(wire);
  const parents = parentsOf(wire);
  if (selection.length > 0 && !selection.some((id) => parents.has(id))) throw new OutlookSelectionGone("none of the picked mail folders exists any more");
  const picked = new Set(selection);
  const result: MailFolder[] = [];
  for (const node of nodes.values()) {
    const chain = lineage(nodes, node);
    const ids = ancestorIds(parents, node.id);
    if (ids.some((id) => excludedIds.has(id))) continue;
    if (picked.size > 0 && !ids.some((id) => picked.has(id))) continue;
    result.push({ id: node.id, path: pathOf(chain) });
  }
  return result;
}

/** A folder entry with no usable `id`, `displayName` or `childFolderCount`: the tree is incomplete. */
export function hasDamagedFolder(wire: readonly WireFolder[]): boolean {
  return wire.some((folder) => !isEntry(folder) || !isSearchFolder(folder) && (
    typeof folder.id !== "string" || typeof folder.displayName !== "string" ||
    !Number.isInteger(folder.childFolderCount) || (folder.childFolderCount as number) < 0));
}

/** Every usable folder's path by id; an id the tree does not have is absent. Never throws. */
export function folderPaths(wire: readonly WireFolder[]): ReadonlyMap<string, string> {
  const nodes = nodesOf(wire);
  return new Map([...nodes.values()].map((node) => [node.id, pathOf(lineage(nodes, node))]));
}
