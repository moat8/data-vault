import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { JIRA_API_HOST } from "./config.js";

/**
 * **The picker: sites, then projects**. `google-drive/selection.ts` and
 * `slack/selection.ts` are the shape; this one is plainer than either because Jira's tree has exactly
 * two levels and no inheritance beyond "a site is all its projects, new ones included" — which the
 * generic browse route already gives for free by re-serving `selected_via_ancestor` for every child
 * of a selected folder [`connect.service.ts`].
 *
 * `sources/jira/jira.ts` has no `-api.ts` wrapper — `providerAccount` already calls `session.http()`
 * directly — so this file does too, rather than inventing a second style for one Source.
 *
 * ## A project is a leaf, and that is why there is no third case
 *
 * A project node is `kind: "file"`, `hasChildren: false`, so the SPA never calls `browse` with a
 * project's own id — `Node` in `source-selection.tsx` only renders the disclosure (and so only ever
 * fetches children) for a node `has_children` says has any. So `browse`'s only two inputs are `null`
 * (the roots) and a site's `cloudId`; a caller that passed a project id anyway would just have it
 * treated as a site id, `project/search` would 404 on it exactly as a gone site does, and the browse
 * route would report it `unresolvable` the same way — one code path, not two.
 *
 * ⚠ **A gone site is thrown, never caught here** [`connect.service.ts:776-779`, as for Drive]. The
 * route's own classifier decides `itemGone`/`forbidden` from the `HttpResponseError` this throws, and
 * turns it into `{nodes: [], unresolvable: [nodeId]}`. A gone *project* is never reported this way —
 * only its parent site's own expansion can refuse, and a removed project simply stops appearing in
 * that listing on the next expand.
 */

/** Atlassian's own page size for `project/search`, and the one the fork's own JQL calls do not use. */
const JIRA_PROJECT_PAGE_SIZE = 50;

interface AccessibleResource {
  readonly id?: unknown;
  readonly name?: unknown;
}

interface JiraProjectSearchResult {
  readonly id?: unknown;
  readonly key?: unknown;
  readonly name?: unknown;
}

interface JiraProjectSearchPage {
  readonly isLast?: unknown;
  readonly values?: readonly JiraProjectSearchResult[];
}

async function getJson<T>(session: SourceSession, path: string, query?: Readonly<Record<string, string>>): Promise<T> {
  const url = new URL(`https://${JIRA_API_HOST}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  const response = await session.http().send({ method: "GET", url: url.toString(), headers: { accept: "application/json" } });
  return response.json<T>();
}

export async function browseJira(session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> {
  if (nodeId === null) return { nodes: await sites(session), nextPageToken: undefined };
  return projectsOf(session, nodeId, pageToken);
}

async function sites(session: SourceSession): Promise<readonly BrowseNode[]> {
  const resources = await getJson<readonly AccessibleResource[]>(session, "/oauth/token/accessible-resources");
  const nodes: BrowseNode[] = [];
  for (const resource of resources) {
    if (typeof resource.id !== "string" || typeof resource.name !== "string") continue;
    nodes.push({ id: resource.id, name: resource.name, kind: "folder", hasChildren: true });
  }
  return nodes;
}

/** `pageToken` is Atlassian's own `startAt`, carried back verbatim as the spec says. */
async function projectsOf(session: SourceSession, cloudId: string, pageToken: string | undefined): Promise<BrowsePage> {
  const startAt = pageToken === undefined ? 0 : Number(pageToken);
  const page = await getJson<JiraProjectSearchPage>(session, `/ex/jira/${cloudId}/rest/api/3/project/search`, {
    startAt: String(startAt),
    maxResults: String(JIRA_PROJECT_PAGE_SIZE),
  });

  const values = page.values ?? [];
  const nodes: BrowseNode[] = [];
  for (const project of values) {
    if (typeof project.id !== "string" || typeof project.key !== "string" || typeof project.name !== "string") continue;
    nodes.push({ id: `${cloudId}/${project.id}`, name: `${project.key} — ${project.name}`, kind: "file", hasChildren: false });
  }

  return { nodes, nextPageToken: page.isLast === true ? undefined : String(startAt + values.length) };
}
