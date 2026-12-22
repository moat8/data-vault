import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { ConfluenceApi } from "./confluence-api.js";

/**
 * **The picker: sites, then spaces**  — Jira's two levels (`jira/selection.ts`), with spaces
 * for projects. A space is a leaf, so `browse` is only ever asked for the roots (`null`) or a site's
 * `cloudId`; the page token is Confluence's own cursor. A gone site is thrown, never caught here — the
 * browse route's classifier turns it into `unresolvable` [`connect.service.ts`].
 */
export function confluenceBrowse(origin: string) {
  return async (session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> => {
    const api = new ConfluenceApi(session, origin);
    if (nodeId === null) {
      const nodes: BrowseNode[] = (await api.sites()).map((site) => ({ id: site.cloudId, name: site.name, kind: "folder", hasChildren: true }));
      return { nodes, nextPageToken: undefined };
    }
    const page = await api.spacesPage(nodeId, pageToken);
    const nodes: BrowseNode[] = page.items.map((space) => ({ id: `${nodeId}/${space.id}`, name: `${space.key} — ${space.name}`, kind: "file", hasChildren: false }));
    return { nodes, nextPageToken: page.cursor };
  };
}
