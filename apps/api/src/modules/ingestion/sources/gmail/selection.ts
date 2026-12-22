import type { BrowseNode, BrowsePage } from "../../source-plugin.js";
import { GmailLabelGone } from "./errors.js";
import type { GmailApi, GmailLabel } from "./gmail-api.js";

/**
 * **The label picker — one level, one call, and every node a root**.
 *
 * Mail is not a tree, which is the prototype's own reason for opting Gmail out of the browse tree
 * (`sourcesWithoutBrowseTree = {"gmail"}`) — and it is an argument against a *tree*, not against a
 * picker. Gmail ships one, because Gmail's quota is the binding constraint on this whole Source
 * (~5.6 hours and 2.5 % of the Cloud project's day for one 100 k mailbox), so narrowing is the only
 * lever a user has that makes it affordable. The case is *stronger* here than it was for Drive.
 *
 * What that costs in structure is nothing: `browse(null)` issues **one** `labels.list` at 1 unit and
 * returns every offered label as `{kind: "root", hasChildren: false}`. There is no second level and no
 * inheritance, so `selectedViaAncestor` is always `false` — the route computes it as *"the parent node
 * is itself selected"*, and with no parent there is nothing to inherit from [`connect.service.ts`].
 *
 * ⚠ **Node ids are label **ids** and never label names.** `INBOX`, `CATEGORY_PROMOTIONS`, `Label_12`
 * all pass `FORBIDDEN_IN_A_PROVIDER_ID` (`connections.controller.ts`); *"Client work"* holds
 * whitespace and would be answered `404` by the browse route before this function ever saw it. The
 * human-readable name goes in `BrowseNode.name`, which is what it is for.
 *
 * Rejected: splitting label names on `/` into a two-level tree — the `/` hierarchy is a
 * UI convention over a flat namespace, a parent label does **not** contain its children's mail, and a
 * tree would import Drive's inheritance rule into a namespace that has none. Rejected: an *exclude
 * these labels* list beside the include list — two fields that both narrow are two ways to say one
 * thing and a first way for them to disagree, and `selectionWidened` reads exactly one key.
 */

/**
 * **Not offered, and the two halves of this set are refused for two different reasons**.
 *
 * - `SPAM`, `TRASH`, `DRAFT` are **outside the corpus**: a Gmail Connection copies the whole mailbox
 *   *minus* spam, trash and unsent drafts, and the connect card promises exactly that.
 *   Offering them would offer to widen past the law — a selection the plugin would then have to refuse
 *   at read time, which is a screen inviting a choice the product does not honour.
 * - `UNREAD`, `STARRED`, `IMPORTANT` are the sharp ones: **a selection names which mail, not its
 *   state.** A Vault scoped to `STARRED` gains and loses files as a by-product of *reading mail*, and
 *   every loss is a deletion at the next complete read  — the same measurable cost that
 *   kept read state out of the thread file itself.
 *
 * Checked **before** `type`, so a label Gmail stopped calling `system` — or one an unfamiliar response
 * left untyped — still cannot be offered. Belt as well as braces, because the failure is a person's
 * mail being deleted rather than a page rendering oddly.
 */
export const GMAIL_UNOFFERED_LABELS: ReadonlySet<string> = new Set([
  "SPAM",
  "TRASH",
  "DRAFT",
  "UNREAD",
  "STARRED",
  "IMPORTANT",
]);

/**
 * **The system labels that *are* offered**: `INBOX`, `SENT`, `CHAT` and the five `CATEGORY_*`.
 *
 * An **allow**-list rather than *everything not refused above*, and the asymmetry is deliberate: a
 * system label Google adds tomorrow is a label nobody here has reasoned about, and the conservative
 * answer for one of those is *not offered yet* — a label absent from a picker is a support question,
 * while a state-shaped label present in one is a deletion.
 */
export const GMAIL_OFFERED_SYSTEM_LABELS: ReadonlySet<string> = new Set([
  "INBOX",
  "SENT",
  "CHAT",
  "CATEGORY_PERSONAL",
  "CATEGORY_SOCIAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES",
  "CATEGORY_FORUMS",
]);

/**
 * A loop guard on a listing Gmail documents as unpaged — see {@link everyGmailLabelId}.
 *
 * `everySharedDrive`'s sentence, with Gmail's numbers: *half a list is exactly as useless whether a
 * client or a loop guard stopped it*, so the drain is bounded and **throws** rather than truncating.
 * A mailbox with 500 pages of labels is a provider behaving in a way nobody has seen, and a loud stop
 * is the right answer to that.
 */
const MAX_LABEL_PAGES = 50;

/**
 * **The browse tree**  — the roots, or an existence answer about one label.
 *
 * `nodeId === null` asks for the roots and is the only call a client makes twice; every other call
 * asks *what is under this label*, and the answer is **nothing**, because a label contains mail rather
 * than labels.
 *
 * *"a selected id that no longer resolves is kept and reported, never silently dropped."* The
 * route turns a skipping outcome into `{nodes. [nodeId]}`, so a person whose
 * selection names a label they since deleted sees it flagged instead of watching their Vault quietly
 * widen to the whole mailbox at the next read.
 *
 * ⚠ **`pageToken` is honoured for the roots and ignored for a label**, and the asymmetry is the shape
 * of the tree rather than an oversight: a label has no children, so it has no second page, and a token
 * that arrived on one of those calls came from somewhere other than this function. The existence walk
 * below therefore always starts at the beginning.
 *
 * It says the plugin *"pages
 * `labels.list`"*. Gmail's reference documents **no** pagination for it and the research transcribes
 * no `pageToken` parameter, so this makes one call and passes a `nextPageToken` back only if a
 * response ever carries one — the honest shape for a field nobody has observed, at the cost of one
 * line.
 */
export async function browseGmailLabels(
  api: GmailApi,
  nodeId: string | null,
  pageToken: string | undefined,
): Promise<BrowsePage> {
  if (nodeId === null) {
    const page = await api.listLabels(pageToken);
    return {
      nodes: (page.labels ?? []).filter(isOffered).map(rootNode),
      nextPageToken: page.nextPageToken,
    };
  }

  await requireLabel(api, nodeId);
  return { nodes: [], nextPageToken: undefined };
}

/**
 * Whether a label may be picked. `type` is `"system"` for Gmail's own and `"user"` for a person's.
 *
 * The refused set is consulted first (see it for why), then a system label must be in the allow-list.
 * Anything else — every `type: "user"` label, and a label Gmail returned with no `type` at all — is
 * offered: a mailbox's own labels are the whole point of the picker, and refusing one because a field
 * was missing would hide a person's mail from them with no way to ask for it.
 */
function isOffered(label: GmailLabel): boolean {
  if (GMAIL_UNOFFERED_LABELS.has(label.id)) return false;
  if (label.type === "system") return GMAIL_OFFERED_SYSTEM_LABELS.has(label.id);
  return true;
}

/**
 * The node a label becomes: **its id**, its display name, and no children.
 *
 * `name ?? id` because `GmailLabel.name` is optional on the wire and a node with no name is a row a
 * person cannot read; the id is at least the thing they picked. It is never the other way round —
 * `BrowseNode.id` is what lands in `config.selection` and is matched against `message.labelIds`.
 */
function rootNode(label: GmailLabel): BrowseNode {
  return { id: label.id, name: label.name ?? label.id, kind: "root", hasChildren: false };
}

/**
 * ⚠ **Existence is answered from `labels.list`, because there is no per-label call to 404 with.**
 *
 * The obvious implementation is `users.labels.get`, and it is the wrong one twice over: it is a second
 * endpoint for a fact the first one already carries, and — decisively — `errors.ts`'s scope table
 * places every `/users/{id}/labels…` path at `connection`, so its `404` classifies **`fatal`** and
 * would fail the whole browse request instead of reporting one unresolvable id. That is the built
 * classifier's rule and it is right: *a `404` is placed by call site alone*, and a labels call is a
 * listing. So the missing-label fact is raised as {@link GmailLabelGone}, which `classifyGmailError`
 * answers `itemGone` for by an arm of its own.
 *
 * Membership is tested against **every** label the mailbox has, not against the offered ones. A
 * selection cannot legitimately contain `SPAM` — the picker never offered it — but a config that
 * somehow does is holding an id that *exists*, and reporting it as gone would tell a person their
 * selection is broken when what is true is that it is not offered.
 */
async function requireLabel(api: GmailApi, labelId: string): Promise<void> {
  if (!(await everyGmailLabelId(api)).has(labelId)) throw new GmailLabelGone(labelId);
}

/**
 * **Every label id the mailbox has**, drained across however many pages arrive — one call at 1 unit
 * in practice, because Gmail documents no pagination for `labels.list` at all.
 *
 * Two callers, and the second is why this is a set rather than a search: {@link requireLabel} asks
 * *does this one id exist* for the browse route, and the **census** asks *do all of these exist*
 * before it walks membership [`extractor.ts`, `#requireEverySelectedLabel`]. One drain answers both,
 * so there is one loop, one page guard and one place where the *listing did not contain this id*
 * fact is turned into a {@link GmailLabelGone}.
 *
 * ⚠ It costs the browse path a short-circuit it used to have — it stopped on the page that held the
 * label rather than draining. That buys at most a page or two on an endpoint that documents no
 * pagination, and it buys back the thing worth having: the census cannot answer *all of them exist*
 * from a search that returns early on the first one.
 */
export async function everyGmailLabelId(api: GmailApi): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  let token: string | undefined;

  for (let page = 0; page < MAX_LABEL_PAGES; page += 1) {
    const answer = await api.listLabels(token);
    for (const label of answer.labels ?? []) ids.add(label.id);
    token = answer.nextPageToken;
    if (token === undefined) return ids;
  }

  throw new Error(`refusing to page users.labels.list past ${MAX_LABEL_PAGES} pages`);
}
