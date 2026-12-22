import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import { type GraphApi, pageTokenPath } from "../microsoft-graph/graph-api.js";
import { GraphResponseUnreadable } from "../microsoft-graph/graph-errors.js";
import { CALENDAR_QUERY } from "./extractor.js";
import type { WireCalendar } from "./projection.js";

const CALENDAR_LINK = "the picker's page token is not a Microsoft Graph calendar listing link";

/**
 * **The picker: calendars, one level**. `nodeId !== null` is an empty page; one page per
 * call, one `get` for it: no `waitOutThrottle`, no `pages` — a person's request does not wait out a `429`, as
 * `browseMailFolders`. A page token is the calendar listing's own link: the picker is one level, so nothing below
 * `/me/calendars` and nothing beside it.
 */
export async function browseCalendars(api: GraphApi, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> {
  if (nodeId !== null) return { nodes: [], nextPageToken: undefined };
  const page = await api.get<{ value?: unknown; "@odata.nextLink"?: unknown }>(pageToken === undefined ? `/me/calendars${CALENDAR_QUERY}` : pageTokenPath(pageToken, "/me/calendars", { allowChildren: false, refusal: CALENDAR_LINK }));
  if (!Array.isArray(page.value)) throw new GraphResponseUnreadable("a calendar listing");
  const nodes = (page.value as readonly unknown[]).flatMap((entry): BrowseNode[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const { id, name } = entry as WireCalendar;
    return typeof id === "string" && typeof name === "string" ? [{ id, name, kind: "root", hasChildren: false }] : [];
  });
  const next = page["@odata.nextLink"];
  return { nodes, nextPageToken: typeof next === "string" ? next : undefined };
}
