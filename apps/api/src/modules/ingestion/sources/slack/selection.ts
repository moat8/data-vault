import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import { SLACK_LIST_PAGE_SIZE, type SlackApi, type SlackConversation, nextCursorOf } from "./slack-api.js";

/**
 * **Which channels a pass reads, and the flat tree a person picks them from**. `sources/google-drive/selection.ts` is the shape.
 *
 * ## Everything, until somebody says otherwise
 *
 * `config.selection` is a list of channel **ids** with an empty default, and **empty means every
 * channel the listing returns**. The default is forced rather than chosen: the picker needs an
 * active Connection and a live credential, so it is unreachable before the Connection exists — a
 * Source whose empty selection meant *nothing* would be *connected, and syncing nothing* on the one
 * screen a person reaches first.
 *
 * ## ⚠⚠ What a selection is here, and what it is deliberately not
 *
 * Drive's selection is a set of ids **with inheritance**: a folder means its subtree, now and later.
 * Slack's has none, and that is what makes the tree flat and every node a leaf. A grouping node
 * would be a selectable id whose children are included by belonging to it — which is the *channels
 * I am in* membership mode this Source ruled out, wearing a hat: membership is a property of the
 * token's owner that moves without anybody choosing, and a corpus that moves without a choice is a
 * corpus that retires archives without one.
 *
 * ## ⚠⚠ An explicit selection goes stale, and nothing says so
 *
 * An empty selection means *what the listing returns today*; an explicit list means *these ids*, for
 * ever. A channel created next week is inside the first and outside the second, and there is **no
 * server support for *channels you have never decided about***, because the two states are
 * indistinguishable in the config: an id that was never picked and an id that was deliberately
 * unpicked are both simply absent. Recorded rather than solved, and it is not being built.
 */

/**
 * **The read law, steps 2 and 3**.
 *
 * 1. `listed` is the drained listing, and it is the caller's — it runs on **every** pass whether or
 *    not a selection is set, because absence from it is the only way this Source learns a channel is
 *    gone.
 * 2. `selectedIds` is a non-empty `config.selection`, deduplicated — otherwise every id in `listed`.
 * 3. `toRead` is `selectedIds` **filtered to those present in `listed`**.
 *
 * ⚠⚠ **Step 3 is the exact inverse of Calendar's *absence never suppresses a call*, and the
 * inversion is deliberate.** Calendar has calendars that are readable while absent from a listing,
 * so suppressing a call on absence would lose them. Slack has no such gap: a channel that is not in
 * `conversations.list` is one this token cannot read, and calling it anyway answers
 * `channel_not_found` — a wasted call per stale id per pass. Until 2026-09-23 that slug was
 * `forbidden`, and the call cost **the deletion permit on every pass, for ever**.
 *
 * **Absence retires the files, and the two causes are not distinguished**. Archived stays
 * listed and nothing happens; a rename keeps the id and moves a file; removed-from-a-private-channel,
 * deleted, and an explicitly selected id that has gone all fall out of `listed` and retire at the
 * next complete pass. There is no grace period, no prefix-walking retirement and no `markIncomplete`
 * on absence — the last would be the freeze this law exists to avoid, arriving by the other door.
 *
 * **Deduplicated**, because the config is a `PUT` of whatever a client sent and a repeated id would
 * be a channel walked twice: twice the history calls, and two census entries with one
 * `sourceObjectId`.
 *
 * The order is `listed`'s, so a pass reads channels in the order the workspace listed them however
 * the selection was written.
 */
export function slackChannelsToRead(
  listed: ReadonlyMap<string, SlackConversation>,
  selection: readonly string[],
): readonly SlackConversation[] {
  if (selection.length === 0) return [...listed.values()];
  const wanted = new Set(selection);
  return [...listed.values()].filter((channel) => wanted.has(channel.id));
}

/**
 * **The browse tree: one flat page of channels, or one existence probe**.
 *
 * - `browse(null, pageToken)` is **one** `conversations.list` at a page size of 200 — with the same
 *   two explicit parameters every other listing sends, because `SlackApi` owns them and there is one
 *   spelling of them. Each channel becomes a leaf node and Slack's cursor is passed back verbatim as
 *   the page token.
 * - `browse(channelId, …)` is **one** `conversations.info`, **for existence only**. It resolves to an
 *   empty child list; a `channel_not_found` is not caught here, because the route's own
 *   `errorClassifier` reading is what turns it into the *unresolvable* report that keeps a selected
 *   id that has gone kept-and-reported rather than dropped.
 *
 * ⚠⚠ **A browse node may carry only id, name, kind and whether it has children** [`source-plugin.ts`,
 * `BrowseNode`]. Membership, privateness and archived-ness are all right there on the listing row
 * and **none of them reaches the client**, because adding a field to a node is a port change for
 * every Source. So the picker shows a private channel, an archived one and one the token's owner has
 * never opened **identically**.
 *
 * That is tolerable only if channel names are unique across public and private channels in one
 * workspace — which is **lore, not citation**: nothing measured says so, and the live workspace had
 * one person in it. If it turns out to be false, the repair is a **port field**, not a decorated
 * name: `#eng-alerts (private)` would put a rendering decision inside a provider id's neighbour and
 * every other Source would then want its own decoration.
 *
 * ⚠ **`kind: "file"` for a channel, and `hasChildren: false`.** The port's three kinds are Drive's
 * nouns (`root`, `folder`, `file`); *leaf* is the only one of the three a Slack channel is, and
 * claiming `folder` would put a disclosure caret on a node whose children are always an empty page.
 *
 * **Channel ids are safe as browse node ids by construction** — `C0123ABCD`, short, with no quotes,
 * no whitespace and no control characters — so the route's `FORBIDDEN_IN_A_PROVIDER_ID` check has
 * nothing to refuse. That is why `config.selection` holds ids and never names: a channel *name* is a
 * value a person chose, and the route would refuse one carrying a space before the plugin saw it.
 */
export async function browseSlack(
  api: SlackApi,
  nodeId: string | null,
  pageToken: string | undefined,
): Promise<BrowsePage> {
  if (nodeId !== null) {
    // For existence, and for nothing else. The answer is discarded: a channel has no children, and
    // the two things this call can do for the route are resolve or throw.
    await api.conversationInfo({ channelId: nodeId });
    return { nodes: [], nextPageToken: undefined };
  }

  const page = await api.listConversations({ cursor: pageToken, limit: SLACK_LIST_PAGE_SIZE });
  const nodes: BrowseNode[] = (page.channels ?? []).map(
    (channel): BrowseNode => ({
      id: channel.id,
      // A channel with no name is not a shape Slack produces; the id stands in rather than a blank
      // row, for the same reason the workspace name falls back to the team id.
      name: channel.name ?? channel.id,
      kind: "file",
      hasChildren: false,
    }),
  );

  return { nodes, nextPageToken: nextCursorOf(page) };
}
