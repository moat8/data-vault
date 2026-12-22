import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import { type GraphApi, pageTokenPath } from "../microsoft-graph/graph-api.js";
import { GraphResponseUnreadable } from "../microsoft-graph/graph-errors.js";
import { FOLDER_QUERY, excludedFolderIds } from "./extractor.js";
import { SEARCH_FOLDER, type WireFolder } from "./folders.js";

/**
 * **The picker: mail folders, a tree**: the root folders, then a folder's `childFolders`.
 * One page per call, one `get` for it: no `waitOutThrottle`, no `pages` — a person's request does not wait out a `429`,
 * the classifier calls it `throttled`. Excluded folders (well-known names, resolved here the same way) and search
 * folders are not offered. A page token is a mail folder listing link: `/me/mailFolders` itself or below it.
 */

const MAIL_FOLDER_LINK = "the picker's page token is not a Microsoft Graph mail folder link";

export async function browseMailFolders(api: GraphApi, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> {
  const listing = pageToken !== undefined ? pageTokenPath(pageToken, "/me/mailFolders", { allowChildren: true, refusal: MAIL_FOLDER_LINK }) : nodeId === null ? `/me/mailFolders${FOLDER_QUERY}` : `/me/mailFolders/${encodeURIComponent(nodeId)}/childFolders${FOLDER_QUERY}`;
  const page = await api.get<{ value?: unknown; "@odata.nextLink"?: unknown }>(listing);
  if (!Array.isArray(page.value)) throw new GraphResponseUnreadable("a mail folder listing");
  const excluded = await excludedFolderIds(api, false);
  const nodes = (page.value as readonly WireFolder[]).flatMap((folder): BrowseNode[] => {
    if (typeof folder !== "object" || folder === null || folder["@odata.type"] === SEARCH_FOLDER) return [];
    if (typeof folder.id !== "string" || typeof folder.displayName !== "string" || excluded.has(folder.id)) return [];
    return [{ id: folder.id, name: folder.displayName, kind: "folder", hasChildren: typeof folder.childFolderCount === "number" && folder.childFolderCount > 0 }];
  });
  const next = page["@odata.nextLink"];
  return { nodes, nextPageToken: typeof next === "string" ? next : undefined };
}
