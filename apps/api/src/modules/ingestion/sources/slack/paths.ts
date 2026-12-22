import { sanitiseLeaf, stableIdToken } from "../../../export/path-rules.js";
// ⚠ The clip is at a space boundary and the budget is in bytes  — shared with Telegram's
// group titles, so the one rule is in one place.
import { clipAtSpace } from "../clip-at-space.js";
import { utcDayOf } from "./horizon.js";
import {
  SLACK_DAY_KIND,
  SLACK_THREAD_KIND,
  SLACK_WORKSPACE_KIND,
  type SlackAccountRaw,
  type SlackFileRaw,
  type SlackDayRaw,
  type SlackMessageRaw,
  type SlackPlacementRaw,
  type SlackThreadRaw,
  type SlackWorkspaceRaw,
} from "./raw.js";

/**
 * **Where a Slack roster, a Slack day and a Slack thread land in the Vault**.
 *
 * ```
 * slack/<workspace name>__<T…>/README__<T…>.md
 * slack/<workspace name>__<T…>/<channel name>__<C…>/days/<yyyy>/<mm>/<C…>_<yyyy-mm-dd>.md
 * slack/<workspace name>__<T…>/<channel name>__<C…>/threads/<yyyy>/<mm>/<yyyy-mm-dd> <HHMM> <first line>__<C…>_<threadTs>.md
 * ```
 *
 * Pure functions over `SlackDayRaw` and nothing else — no `Entity`, no Slack response, no I/O — which
 * is the purity law expressed as a *signature* rather than as a rule somebody has to keep.
 *
 * ## What it does not do, and why each absence is a decision
 *
 * **It does not sanitise.** A channel named with a `/` comes back with the `/` still in it; the
 * Exporter is the one place that decides how a name looks on disk [`vault-file.ts`], and sanitising
 * here would run the rules twice. The one exception is the id token, built with `stableIdToken`
 * because the Exporter *validates* with that same function and the two must not drift.
 *
 * **It has no undated arm, because it has no `undefined` to branch on.** A message's timestamp *is*
 * its identifier, so a dateless day is unreachable rather than handled — *a bucket reachable only by a
 * bug is a bucket nobody debugs*.
 *
 * ## ⚠ A rename splits one channel across two directories, and the archive is correct
 *
 * Only objects whose version moves migrate, so the frozen past keeps the name it had. Nothing is
 * duplicated and nothing is orphaned — the Exporter moves a row and its path in place — and every
 * directory segment ends in the immutable id, so one glob on `*C02H8N4TQ9K*` reads the channel whole.
 * The roster is where that is explained to whoever reads the Vault.
 */

/**
 * **The corpus segment, and it names the corpus rather than the connector**.
 *
 * Deliberately **not** `SLACK_SOURCE_TYPE` re-exported, though today the two strings coincide.
 * `GMAIL_CORPUS_SEGMENT` is the precedent and the reason is visible there: a segment is a statement
 * about the *tree* while a source type is a catalog key, and one constant serving both would silently
 * rename a person's whole Vault the day a catalog key changed.
 */
export const SLACK_CORPUS_SEGMENT = "slack";

/** The `days/` half of the pair. */
export const SLACK_DAYS_SEGMENT = "days";

/**
 * The `threads/` half, a sibling of `days/` at the same level and bucketed the same way.
 *
 * ⚠ **A thread buckets on its *parent's* date, never on its last reply** — see
 * {@link slackThreadVaultPath}. A live thread that bucketed on its newest reply would change path
 * every pass, which is a move of a Manifest row and a Device download for a file that did not
 * change.
 */
export const SLACK_THREADS_SEGMENT = "threads";

/**
 * **The readable half of the roster's leaf** — `README__<T…>.md`.
 *
 * `README` and not the workspace's name, for {@link SlackAccountRaw.workspaceName}'s reason: the name
 * is mutable and is in no version formula. It is also what a person and a reading agent both look for
 * first in a directory they have not seen before, which is the whole job of the file.
 */
const ROSTER_LEAF_NAME = "README";

/** The Normalizer's own punctuation between the readable half of a segment and the id it carries. */
const NAME_ID_SEPARATOR = "__";

/** Every Slack file is markdown, so the extension is a fact rather than a convention. */
const LEAF_EXTENSION = ".md";

/**
 * **The compound id: `<channelId>:<yyyy-mm-dd>`**.
 *
 * Both halves are needed and neither is a second field: a date alone does not say which channel and a
 * channel alone does not say which day, and *"no separate channel id and no separate date"* in the
 * front matter is exactly this — each is a substring of the id that is already there.
 *
 * A function rather than a string built at three call sites, for `gmailSourceObjectId`'s reason: the
 * Extractor builds `Entity.stableId` and every census entry from it and the leaf below carries it, and
 * the Exporter fails the read when the two disagree — one computation is what stops them disagreeing.
 */
export function slackDaySourceObjectId(day: Pick<SlackDayRaw, "channelId" | "date">): string {
  return `${day.channelId}:${day.date}`;
}

/**
 * **The deep link, built from ids only**.
 *
 * ⚠⚠ **Never Slack's own canonical archive permalink**, which is `https://<workspace>.slack.com/…`
 * and embeds the **mutable** workspace domain. A link built on that would be the forbidden staleness
 * arriving through the link field: renaming a workspace would break every link in the corpus, silently
 * and without moving a single version. `app.slack.com/client/<T…>/<C…>` is a function of two immutable
 * ids and of nothing else.
 *
 * ⚠ Whether these resolve **cannot be established by fetching** — the client host answers `200` for
 * deliberately nonsense team and channel ids, because it is a single-page-app shell — so it needs a
 * signed-in click. Recorded in the spec's Further Notes as an open item with an owner.
 */
export function slackChannelUrl(teamId: string, channelId: string): string {
  return `${slackWorkspaceUrl(teamId)}/${channelId}`;
}

/**
 * **The workspace's own deep link, and the root every other Slack link in this Source is built on**.
 *
 * The roster's `moat8_source_url`, and the prefix {@link slackChannelUrl} and {@link slackThreadUrl}
 * extend — one function, so the ids-only rule is stated once and the host cannot be spelled twice.
 * Everything {@link slackChannelUrl} says about refusing `https://<workspace>.slack.com/…` is said
 * about this line: it is a function of one immutable id and of nothing else.
 */
export function slackWorkspaceUrl(teamId: string): string {
  return `https://app.slack.com/client/${teamId}`;
}

/**
 * **The compound id: `<channelId>:<threadTs>`**  — `slackDaySourceObjectId`'s sibling,
 * and the same argument for both halves.
 *
 * ⚠ The two grammars are told apart by their **tails** and never by a position: a date carries two
 * hyphens and a `ts` carries a dot, and `extractor.ts` splits both on the *last* colon. That is why
 * one channel can hold four hundred days and forty threads without either id shape being ambiguous.
 */
export function slackThreadSourceObjectId(thread: Pick<SlackThreadRaw, "channelId" | "threadTs">): string {
  return `${thread.channelId}:${thread.threadTs}`;
}

/**
 * **A thread's deep link — a query string, not a path segment**.
 *
 * ```
 * https://app.slack.com/client/<T…>/<C…>/p<parent ts, dot removed>?thread_ts=<parent ts>&cid=<C…>
 * ```
 *
 * ⚠⚠ **This is the composition of two rulings, and it supersedes the dead `…/<C…>/thread/<C…>-<ts>`
 * grammar** that the layout prototype still carries. Slack's own thread permalink really is a query
 * string *(measured via `chat.getPermalink`)* — and Slack's own host is the mutable
 * `<workspace>.slack.com/archives/…`, which {@link slackChannelUrl} refuses for the whole corpus. So
 * the **host and path** come from the ids-only rule and the **query string** comes from the
 * measurement, and neither half is negotiable on its own.
 *
 * ⚠ **The `p…` half keeps all six fractional digits and only loses the dot** *(measured: no padding,
 * no truncation — `1786890621.080649` → `p1786890621080649`)*. It is the same arithmetic the roster
 * states once for a per-message permalink.
 */
export function slackThreadUrl(teamId: string, channelId: string, threadTs: string): string {
  const stamp = threadTs.replace(".", "");
  return `${slackChannelUrl(teamId, channelId)}/p${stamp}?thread_ts=${threadTs}&cid=${channelId}`;
}

/**
 * ⚠⚠ **The one call that produces the leaf title, the front-matter title and the heading** — so all
 * three agree by construction rather than by three writers remembering to.
 *
 * The **first non-empty line of the parent as rendered**, clipped to {@link THREAD_TITLE_BYTES}
 * **bytes at a space boundary**. Bytes and not characters, because the Exporter's segment ceiling is
 * a byte ceiling and a title of Cyrillic or CJK would otherwise cost twice or three times what it
 * measures — and the leaf's remaining budget (a date, a time, the `__`, the id token and `.md`) is
 * fixed, so the title's share has to be fixed in the same unit.
 *
 * ⚠ **It does not sanitise, and it must not start.** `/` and `:` survive this function and are
 * turned into `_` by the Exporter's own leaf sanitiser, which is the single place that decides how a
 * name looks on disk [`path-rules.ts`]. Sanitising here would run the rules twice and would put a
 * *disk* spelling into the file's own bytes.
 *
 * A parent whose rendered text has no non-empty line at all yields the fixed English constant
 * {@link NO_FIRST_LINE} — a constant rather than the id, because the id is already in the leaf twice
 * over and a title is for reading.
 */
export function slackThreadTitle(thread: Pick<SlackThreadRaw, "threadTs" | "messages">): string {
  const parent = slackThreadParent(thread);
  const line = (parent?.text ?? "").split("\n").map((one) => one.trim()).find((one) => one.length > 0);
  return line === undefined ? NO_FIRST_LINE : clipAtSpace(line, THREAD_TITLE_BYTES);
}

/**
 * **The parent, found by its `ts` and not by its position**.
 *
 * `conversations.replies` answers the parent first, so `messages[0]` is the same message on every
 * healthy read — and that is exactly why this looks it up instead: the day the two disagree is the
 * day a thread file's title and its heading would describe a *reply*, silently, with the version
 * saying the file is current. The array's own head is the fallback, so a tombstoned or otherwise
 * surprising answer still renders something.
 */
export function slackThreadParent(
  thread: Pick<SlackThreadRaw, "threadTs" | "messages">,
): SlackMessageRaw | undefined {
  return thread.messages.find((message) => message.ts === thread.threadTs) ?? thread.messages[0];
}

/** What a thread with no readable first line is called. English and fixed — see {@link slackThreadTitle}. */
export const NO_FIRST_LINE = "(no first line)";

/**
 * The title's share of the leaf, **in bytes**. Sixty plus the fixed parts — a date, a
 * time, `__`, the id token and `.md` — stays well inside `MAX_SEGMENT_BYTES`, which is what keeps
 * the Exporter's leaf sanitiser from ever having to cut a Slack thread's title.
 */
const THREAD_TITLE_BYTES = 60;

/** Where one object lands, plus the two values that identify it in the Manifest alongside its path. */
export interface SlackVaultPath {
  /** Directory levels then the leaf, **unsanitised** — see the header. */
  readonly segments: readonly string[];
  /** For `providerObjectId`, and the same string the leaf carries. */
  readonly sourceObjectId: string;
  /** For `VaultFile.kind`. One member per census kind, so a new kind widens this rather than a string. */
  readonly kind: typeof SLACK_DAY_KIND | typeof SLACK_THREAD_KIND | typeof SLACK_WORKSPACE_KIND | "uploaded_file" | "spreadsheet_tab";
}

/**
 * **Where the roster lands: one file per Connection, beside the channel directories it explains**.
 *
 * ```
 * slack/Northwind Labs__T024BE7LD/README__T024BE7LD.md
 * ```
 *
 * Two segments and a leaf, which is one level shallower than everything else this Source writes —
 * the roster is a fact about the whole Connection and belongs where a reader opening the directory
 * meets it first, above the channels rather than inside one.
 *
 * ⚠ **Its `sourceObjectId` is the bare team id** — the only id on this Source with no colon in it,
 * which is why `extractor.ts` branches on the census's `kind` **before** it parses one.
 * The leaf is the Vault's ordinary `<readable>__<id>.<ext>` idiom with a fixed readable half; a day
 * is the one deliberate exception to that idiom and the roster is not a second one.
 */
export function slackWorkspaceVaultPath(workspace: SlackWorkspaceRaw): SlackVaultPath {
  const sourceObjectId = workspace.teamId;

  return {
    segments: [
      ...accountSegments(workspace),
      `${ROSTER_LEAF_NAME}${NAME_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`,
    ],
    sourceObjectId,
    kind: SLACK_WORKSPACE_KIND,
  };
}

/**
 * **The path.**
 *
 * ```
 * slack/Northwind Labs__T024BE7LD/eng-alerts__C02H8N4TQ9K/days/2026/03/C02H8N4TQ9K_2026-03-04.md
 * ```
 *
 * | Segment | Value | Fixed? |
 * |---|---|---|
 * | 1 | `slack` | fixed English constant, lowercase |
 * | 2 | `<workspace name>__<T…>` — the id half is `connections.provider_account_id` | per Connection |
 * | 3 | `<channel name>__<C…>` — the id half is immutable, the name half is not | per channel |
 * | 4 | `days` | fixed; `threads` is its sibling  |
 * | 5–6 | `<yyyy>/<mm>` of the object's **own** UTC date | per object |
 * | leaf | the object's id and nothing else | see {@link leafFor} |
 */
export function slackDayVaultPath(day: SlackDayRaw): SlackVaultPath {
  const sourceObjectId = slackDaySourceObjectId(day);

  return {
    segments: [...channelSegments(day), SLACK_DAYS_SEGMENT, ...monthBuckets(day.date), leafFor(sourceObjectId)],
    sourceObjectId,
    kind: SLACK_DAY_KIND,
  };
}

/**
 * **A thread's path.**
 *
 * ```
 * slack/Northwind Labs__T024BE7LD/eng-alerts__C02H8N4TQ9K/threads/2026/03/2026-03-04 0943 Prod checkout latency is spiking — p99 is 4.2s since the__C02H8N4TQ9K_1772617412.918329.md
 * ```
 *
 * The first three segments are a day's, `threads` stands where `days` does, and the two differences
 * are both about the **parent's own instant**:
 *
 * - ⚠ **`<yyyy>/<mm>` is the parent's UTC month, never the last reply's.** A thread that bucketed on
 *   its newest reply would change directory the first time somebody answered it in a new month, and
 *   a week-long thread would move every pass.
 * - ⚠ **The leaf leads with the parent's UTC date and time**, `<yyyy-mm-dd> <HHMM>`, in that order
 *   so that the directory sorts chronologically in any listing — which is the whole reason a thread
 *   gets a readable leaf where a day does not.
 */
export function slackThreadVaultPath(thread: SlackThreadRaw): SlackVaultPath {
  const sourceObjectId = slackThreadSourceObjectId(thread);
  const startedMs = slackThreadStartedMs(thread);
  const date = utcDayOf(startedMs);

  return {
    segments: [
      ...channelSegments(thread),
      SLACK_THREADS_SEGMENT,
      ...monthBuckets(date),
      // ⚠ `<readable>__<id>.<ext>`, the Vault's one leaf idiom — a day is the deliberate exception
      // and a thread is not one. The `:` inside the id becomes `_` through the Exporter's own
      // `stableIdToken`, which is also the function the Exporter validates the leaf with.
      `${date} ${utcHourMinuteOf(startedMs)} ${slackThreadTitle(thread)}${NAME_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`,
    ],
    sourceObjectId,
    kind: SLACK_THREAD_KIND,
  };
}

/**
 * **The parent's instant, in milliseconds** — the thread's bucket, its leaf's date and time, and the
 * `moat8_started_at` the file states about its own path.
 *
 * Taken from the compound id's own tail rather than from the parent message, so the path and the id
 * cannot disagree even about a thread whose parent came back in some shape nobody expected.
 */
export function slackThreadStartedMs(thread: Pick<SlackThreadRaw, "threadTs">): number {
  return Math.floor(Number(thread.threadTs)) * 1000;
}

/**
 * The three segments above `days/` and `threads/`, identical for both kinds — one computation,
 * because two would be two chances for a thread and its own channel's days to land in two different
 * directories.
 */
function channelSegments(placement: SlackPlacementRaw): readonly string[] {
  return [
    ...accountSegments(placement),
    // The channel segment, and the **only** place a channel name appears in a *path*. See `raw.ts`'s
    // `channelName` for why it may not appear in a day's or a thread's bytes, and the roster for the
    // one file whose own version formula lets it say the name out loud.
    `${placement.channelName}${NAME_ID_SEPARATOR}${placement.channelId}`,
  ];
}

/**
 * The two segments **every** Slack object sits under, the roster included — one computation, because
 * a roster that landed beside a different account segment than the channels it describes would be a
 * file explaining a directory it is not in.
 */
function accountSegments(account: SlackAccountRaw): readonly string[] {
  return [
    SLACK_CORPUS_SEGMENT,
    // The account segment. The id half is exactly the value `(vault_id, source_type,
    // provider_account_id)` is taken on and that a reconnect to a different workspace refuses rather
    // than overwrites — so it cannot change under a Connection's feet, which is the only property a
    // durable path segment needs. The readable half comes from `auth.test`, which needs no scope.
    //
    // ⚠ Two Slack Connections in one Vault over two workspaces are **structurally permitted**, so
    // this segment is what keeps two workspaces' channel ids from colliding on
    // `manifest_files_vault_id_path_key`.
    `${account.workspaceName}${NAME_ID_SEPARATOR}${account.teamId}`,
  ];
}

/**
 * `<yyyy>/<mm>` from a `yyyy-mm-dd`, as **substrings** rather than as a second date computation that
 * could disagree with the one the id already carries.
 */
function monthBuckets(date: string): readonly string[] {
  const [year = "", month = ""] = date.split("-");
  return [year, month];
}

/** `HHMM` in **UTC**, for `utcDayOf`'s reason: a workspace's timezone would move under us. */
function utcHourMinuteOf(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(11, 16).replace(":", "");
}

/**
 * ⚠ **A day's leaf is the object's id and nothing else**.
 *
 * Every other leaf in this Vault is `<readable>__<id>.<ext>`, and a day is the deliberate exception:
 * the id's own tail *is* the date, so a readable half would be a copy of it — `2026-03-04__C02H…_2026-03-04.md`
 * — and the directory it sits in already sorts chronologically without one.
 *
 * The token is `stableIdToken` and not the id, because the Exporter validates the leaf with that same
 * function [`path-rules.ts`, `leafCarriesStableId`]. That is also why the `:` in the compound id
 * appears as `_` on disk: `:` is an illegal path character, the sanitiser replaces it, and building
 * the leaf through the Exporter's own function is what keeps the two spellings in step.
 */
function leafFor(sourceObjectId: string): string {
  return `${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`;
}


/** Separate canonical components preserve the exact Converter key, including the empty key. */
export function slackFileAddress(fileId: string, key?: string): string {
  const encode = (value: string, max: number): string => {
    if (typeof value !== "string" || Buffer.byteLength(value) > max ||
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(value)) !== value) {
      throw new Error("Invalid Slack file address component");
    }
    return Buffer.from(value).toString("base64url");
  };
  if (!fileId || !fileId.trim() || /[\u0000-\u001f\u007f]/.test(fileId)) throw new Error("Invalid Slack file id");
  const address = `file:${encode(fileId, 2048)}${key === undefined ? "" : `.${encode(key, 1024)}`}`;
  if (Buffer.byteLength(address) > 2048) throw new Error("Slack file address exceeds identity limit");
  return address;
}

export function parseSlackFileAddress(address: string, kind: string): { fileId: string; key?: string } {
  const parts = address.slice(5).split(".");
  const count = kind === "uploaded_file" ? 1 : kind === "spreadsheet_tab" ? 2 : 0;
  if (!address.startsWith("file:") || !count || parts.length !== count || address.length > 2048) {
    throw new Error("Invalid Slack file address kind or arity");
  }
  const [fileId, key] = parts.map((part) => {
    if (!/^[A-Za-z0-9_-]*$/.test(part) || part.length % 4 === 1) throw new Error("Invalid Slack file address encoding");
    const bytes = Buffer.from(part, "base64url");
    if (bytes.toString("base64url") !== part) throw new Error("Noncanonical Slack file address encoding");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  });
  if (slackFileAddress(fileId!, key) !== address) throw new Error("Invalid Slack file address");
  return { fileId: fileId!, ...(key === undefined ? {} : { key }) };
}

export function slackFileVaultPath(raw: Omit<SlackFileRaw, "content">): SlackVaultPath {
  const id = slackFileAddress(raw.fileId, raw.key);
  const name = raw.filename || raw.fileId;
  const stem = raw.extension ? name.replace(/\.[^.]*$/, "") || "attachment" : name;
  const base = [...accountSegments(raw), "attachments"];
  return raw.key === undefined
    ? { sourceObjectId: id, segments: [...base, `${stem}__${stableIdToken(id)}.${raw.extension ?? "md"}`], kind: "uploaded_file" }
    : { sourceObjectId: id, segments: [...base, `${name}__${stableIdToken(slackFileAddress(raw.fileId))}`,
        `${raw.sheetTitle || raw.key || "sheet"}__${stableIdToken(id)}.csv`], kind: "spreadsheet_tab" };
}

/** Identical leaf input to the Exporter; parent rendering uses this rather than guessing. */
export function slackFileLeaf(raw: Omit<SlackFileRaw, "content">): string {
  return sanitiseLeaf(slackFileVaultPath(raw).segments.at(-1)!, slackFileAddress(raw.fileId, raw.key));
}

/** Decode only canonical message parents; malformed legacy ids never widen authority. */
export function decodeSlackParent(ref: { readonly sourceObjectId: string; readonly kind: string }): { containerId: string; day: string; retainedDay?: string } | undefined {
  if (ref.kind !== SLACK_DAY_KIND && ref.kind !== SLACK_THREAD_KIND) return undefined;
  const invalid = (): never => { throw new Error("Malformed Slack message-parent identity"); };
  const match = /^([^:]+):(.+)$/.exec(ref.sourceObjectId);
  if (!match) return invalid();
  let day: string;
  if (ref.kind === SLACK_DAY_KIND) {
    day = match[2]!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return invalid();
    const epoch = Date.parse(`${day}T00:00:00.000Z`);
    if (!Number.isFinite(epoch) || utcDayOf(epoch) !== day) return invalid();
  } else {
    if (!/^\d+\.\d{6}$/.test(match[2]!)) return invalid();
    const epoch = Number(match[2]) * 1000;
    if (!Number.isFinite(epoch) || epoch < 0 || epoch > 8.64e15) return invalid();
    day = utcDayOf(epoch);
  }
  return { containerId: match[1]!, day, ...(ref.kind === SLACK_DAY_KIND ? { retainedDay: day } : {}) };
}
