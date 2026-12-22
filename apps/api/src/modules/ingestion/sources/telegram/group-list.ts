import type { AdmissionStateWire, SourceAdmissionWordsWire } from "@moat8/contract";
import type { StoredAdmission } from "../../../connections/telegram-store.repository.js";
import { HELD_MESSAGES_EXPIRE_AFTER_MS } from "../../../connections/telegram-store.table.js";
import type { AdmissionReason } from "./admission.js";
import { readableTitle } from "./paths.js";

/**
 * ⚠ **The group list: every group the bot has heard from, as the Owner reads it**.
 *
 * Pure: the store's rows for one bot in — each group's title opened by the store's one opener, its
 * admission and the columns beside it — and the list out, in the order the page draws it, every
 * sentence resolved here on the server so a copy change reaches every group at once and the web client
 * never types a provider word. One control per group, *Leave*, offered by `canLeave`.
 *
 * - **The state** is the admission, or **`removed`** — display only: the bot's own
 *   status is `left` or `kicked` and the group is not `refused`. A refused group's bot left *because*
 *   it was refused, so it stays refused.
 * - **The reason** is the spec's sentence for the state and reason; a refused group whose leave failed
 *   while the bot is still there also carries the **action** — the one thing the Owner has to do by
 *   hand. A failed leave the bot no longer owes (someone removed it since) asks nothing.
 * - **Since** is the time of the admission's evidence — or, for an initial admission no evidence
 *   decided, when the group was first heard from — and, for `removed`, when the bot left.
 * - **The order**: what needs the Owner (a failed leave, a group waiting), then the groups
 *   collected, then stopped, removed and refused; inside each, the newest message first.
 *
 * - **Can leave** while the bot is recorded as present. a refused group whose leave failed included.
 *
 * ⚠ **One id travels: the group's row id**. Nothing in {@link GroupListEntry} can carry a chat id or a user id.
 */

/**
 * {@link HELD_MESSAGES_EXPIRE_AFTER_MS} — how long a held message waits for a verdict before the sweep
 * deletes it — is the store's declaration, the one the sweep deletes by: the list dates what
 * the sweep deleted as everything held from before its stamp less it. In the whole days the Owner is told
 * about — *kept, unread, for up to 3 days*:
 */
const HELD_DAYS = HELD_MESSAGES_EXPIRE_AFTER_MS / (24 * 60 * 60_000);

/**
 * One group as the store keeps it ({@link StoredAdmission}, the store's own read — Ingestion may read
 * Connections' declarations ), its document already opened to a title: `null` when it has none
 * or would not open.
 */
export type GroupListRow = Omit<StoredAdmission, "groupDocument"> & {
  readonly title: string | null;
  /** When the group became a supergroup, from its document's migration record; `null` when it did not. */
  readonly migratedAt: Date | null;
};

/** One group as the list shows it, with its times as instants; the route's service writes them as ISO strings. */
export interface GroupListEntry {
  readonly id: string;
  readonly title: string;
  readonly state: AdmissionStateWire;
  readonly reason: string;
  readonly action: string | null;
  readonly since: Date;
  readonly lastMessageAt: Date | null;
  readonly discardedBefore: Date | null;
  /** When the group became a supergroup — one row still, *Became a supergroup on …*. */
  readonly migratedAt: Date | null;
  readonly canLeave: boolean;
}

/**
 * **The words the catalog serves with the list** (`admissions` on the catalog row): the footnote, the
 * discarded line as a template whose `{date}` the page fills from `discarded_before`, and the migrated line,
 * filled from `migrated_at`. Further Notes'
 * *Copy*, verbatim.
 */
export const TELEGRAM_GROUP_LIST_WORDS: SourceAdmissionWordsWire = {
  footnote:
    "Only groups the bot has heard from are listed. Telegram doesn't tell a bot which groups it's in, so a " +
    "group where it has stayed silent — for example one it joined while privacy mode was on — isn't here.",
  discarded: `Messages from before {date} were deleted unread: no decision was made within ${HELD_DAYS} days.`,
  migrated: "Became a supergroup on {date}. Still collected as one group.",
};

/**
 * **Each reason's sentence** — Further Notes' *Copy*, verbatim, keyed so a reason added to the store is a
 * compile error here. `paired_account_not_member` is the *stopped* sentence (a re-check answered not a
 * member); a refused group says {@link REFUSED} whatever its reason.
 */
const REASON_SENTENCE: { readonly [R in AdmissionReason]: string } = {
  awaiting_pairing: `Waiting for you to link your Telegram account. Its messages are kept, unread, for up to ${HELD_DAYS} days.`,
  awaiting_check:
    "Waiting to check that you're in this group. That happens when the group next has a message, or the next " +
    "time one of your computers syncs.",
  check_failed:
    "Telegram didn't say whether you're in this group; Moat8 will ask again. If this lasts, remove the bot and " +
    "add it again from your own account.",
  added_by_paired_account: "You added the bot.",
  paired_account_is_member: "You're a member of this group.",
  paired_account_joined: "You joined this group.",
  gate_off: "Collected because 'Collect only groups I'm in' is off.",
  paired_account_left:
    "You left this group, so Moat8 stopped collecting it. The bot is still there and resumes if you come back.",
  paired_account_not_member:
    "Telegram says you're no longer in this group, so Moat8 stopped collecting it. It checks again daily.",
};

const REFUSED = "Someone else added the bot, and you're not in this group, so the bot left.";
const REMOVED = "The bot is no longer in this group.";
const LEAVE_FAILED = "The bot could not leave. Remove it in Telegram.";

/** The tiers, in the order the page draws them. `needs_owner` is a pending group or a failed leave. */
const TIERS = ["needs_owner", "collecting", "stopped", "removed", "refused"] as const;

/** **The list, resolved and ordered** — the whole of the route's work between the store and the wire. */
export function groupList(rows: readonly GroupListRow[]): readonly GroupListEntry[] {
  return rows
    .map((row) => ({ entry: entryOf(row), tier: TIERS.indexOf(tierOf(row)) }))
    .sort((left, right) => left.tier - right.tier || byNewest(left.entry, right.entry))
    .map(({ entry }) => entry);
}

/** The bot is gone from the group: it left, or someone removed it. */
function botGone(row: GroupListRow): boolean {
  return row.botStatus === "left" || row.botStatus === "kicked";
}

function stateOf(row: GroupListRow): AdmissionStateWire {
  return row.admission !== "refused" && botGone(row) ? "removed" : row.admission;
}

/** A refused group whose leave failed while the bot is still there: the Owner removes it by hand. */
function owesLeave(row: GroupListRow): boolean {
  return row.admission === "refused" && row.leaveOutcome === "failed" && !botGone(row);
}

function tierOf(row: GroupListRow): (typeof TIERS)[number] {
  const state = stateOf(row);
  return state === "pending" || owesLeave(row) ? "needs_owner" : state;
}

function entryOf(row: GroupListRow): GroupListEntry {
  const state = stateOf(row);
  return {
    id: row.id,
    title: readableTitle(row.title),
    state,
    reason: state === "removed" ? REMOVED : state === "refused" ? REFUSED : REASON_SENTENCE[row.reason],
    action: owesLeave(row) ? LEAVE_FAILED : null,
    since: (state === "removed" ? row.botStatusAt : row.admissionAt) ?? row.createdAt,
    lastMessageAt: row.lastMessageAt,
    discardedBefore:
      row.heldDiscardedAt === null ? null : new Date(row.heldDiscardedAt.getTime() - HELD_MESSAGES_EXPIRE_AFTER_MS),
    migratedAt: row.migratedAt,
    canLeave: !botGone(row),
  };
}

/**
 * Inside a tier: the newest message first, a group with none last; then the newest *since*; then the
 * title — so the same rows always draw in the same order, whatever order the store answered in.
 */
function byNewest(left: GroupListEntry, right: GroupListEntry): number {
  return (
    (right.lastMessageAt?.getTime() ?? Number.NEGATIVE_INFINITY) - (left.lastMessageAt?.getTime() ?? Number.NEGATIVE_INFINITY) ||
    right.since.getTime() - left.since.getTime() ||
    left.title.localeCompare(right.title)
  );
}
