import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import { type CalendarApi, type CalendarListEntry, everyCalendarListEntry } from "./calendar-api.js";
import { offersEventDetails } from "./corpus.js";
import { CalendarNotListed } from "./errors.js";

/**
 * **The calendar picker — one level, every node a root**.
 *
 * `gmail/selection.ts`'s shape transposed, and the transposition is honest rather than symmetric: a
 * `calendarList` is genuinely flat — a person's own calendars, the ones shared with them and the ones
 * they subscribed to, all siblings — so there is no second level to decline and `selectedViaAncestor`
 * is always `false` because there is no parent to inherit from [`connect.service.ts`].
 *
 * ⚠ **Node ids are `CalendarListEntry.id` and never `summary`**. What
 * lands in `config.selection` is `BrowseNode.id`, and a calendar can be renamed at any time while
 * `calendarList`'s own incremental sync **never reports a rename at all**. A selection keyed on names
 * would break against a title the API declines to tell us has changed. The readable string goes in
 * `BrowseNode.name`, which is what it is for.
 *
 * ⚠ **`selected` and `hidden` are never consulted, here or anywhere**. They are
 * display state, and a selection names *which data*, not how it is shown — treating a sidebar tidy-up
 * as a corpus change turns a UI click into a deletion on somebody's disk. A hidden calendar is offered
 * exactly like any other, which is the same direction `calendarList.list`'s `showHidden=true` picks.
 *
 * Rejected: grouping the roots by `accessRole` — the two rules below are the corpus's, and a picker
 * that also carried a taxonomy would be a second place where a calendar's readability is decided.
 */

/**
 * **The browse tree** — the roots, or an existence answer about one calendar.
 *
 * `nodeId === null` asks for the roots; every other call asks *what is under this calendar*, and the
 * answer is **nothing**, because a calendar contains events rather than calendars.
 *
 * *a selected id that no longer resolves is kept and reported, never silently
 * dropped*. The route turns a skipping outcome into `{nodes: [], unresolvable: [nodeId]}`, so a person
 * whose selection names a calendar they since removed sees it flagged instead of watching their Vault
 * quietly change shape.
 *
 * ⚠ **`pageToken` is honoured for the roots and ignored for a calendar**, and the asymmetry is the
 * shape of the tree rather than an oversight: a calendar has no children, so it has no second page,
 * and a token that arrived on one of those calls came from somewhere other than this function. The
 * existence check below therefore always drains from the beginning.
 */
export async function browseCalendars(
  api: CalendarApi,
  nodeId: string | null,
  pageToken: string | undefined,
): Promise<BrowsePage> {
  if (nodeId === null) {
    const page = await api.listCalendars(pageToken);
    return {
      nodes: (page.items ?? []).filter(offersEventDetails).map(rootNode),
      nextPageToken: page.nextPageToken,
    };
  }

  await requireCalendar(api, nodeId);
  return { nodes: [], nextPageToken: undefined };
}

/**
 * The node a calendar becomes: **its id**, its display name, and no children.
 *
 * `summaryOverride ?? summary ?? id` — the person's own rename of somebody else's calendar wins over
 * the owner's title, and a calendar Google returned with neither is a row a person cannot
 * read, so the id is at least the thing they picked. It is never the other way round.
 */
function rootNode(entry: CalendarListEntry): BrowseNode {
  return {
    id: entry.id,
    name: entry.summaryOverride ?? entry.summary ?? entry.id,
    kind: "root",
    hasChildren: false,
  };
}

/**
 * ⚠⚠ **Existence is answered from a *successful* `calendarList.list`, and that is the whole reason
 * this class may exist at all**.
 *
 * Because on the
 * **read** path an `itemGone` is the single change to this plugin that can empty a person's Vault. `itemGone` is the sole `PERMISSIVE_SKIP` (`source-outcome.ts`), so a calendar skipped on a walk lets
 * the read complete, keeps the deletion permit, and removes every event of that calendar from every
 * Device.  The two are
 * about different call sites, and the rule that separates them is `errors.ts`'s, over both `itemGone`
 * classes:
 *
 * > An `itemGone` may be raised only from a call that **succeeded**, whose success is positive
 * > evidence of absence, on a code path that **cannot reach `enumerate`**.
 *
 * Both hold here: the listing returned `200`, and this function has one caller and it is a browse.
 * **Do not "align" this with the read path** — a `404` met while reading is row 17's `fatal`, and it
 * must stay that way.
 *
 * ⚠ **Membership is tested against every entry the listing holds, not against the offered ones.** A
 * selection cannot legitimately contain a `freeBusyReader` calendar — the picker never offered it —
 * but a config that somehow does is naming a calendar that *exists*, and reporting it gone would tell
 * a person their selection is broken when what is true is that we cannot read its events. `corpus.ts`
 * already drops it from the read, silently and on purpose.
 */
async function requireCalendar(api: CalendarApi, calendarId: string): Promise<void> {
  const entries = await everyCalendarListEntry(api);
  if (!entries.some((entry) => entry.id === calendarId)) throw new CalendarNotListed(calendarId);
}
