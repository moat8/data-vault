import type { VaultFile } from "../../../export/vault-file.js";
import { metadataCode } from "../metadata-code.js";
import type { Entity } from "../../entity.js";
import { tableCell } from "../table-cell.js";
import { SLACK_SOURCE_TYPE } from "./config.js";
import {
  type SlackVaultPath,
  slackChannelUrl,
  slackFileVaultPath,
  slackDaySourceObjectId,
  slackDayVaultPath,
  slackThreadSourceObjectId,
  slackThreadStartedMs,
  slackThreadTitle,
  slackThreadUrl,
  slackThreadVaultPath,
  slackWorkspaceUrl,
  slackWorkspaceVaultPath,
} from "./paths.js";
import {
  SLACK_DAY_KIND,
  SLACK_THREAD_KIND,
  SLACK_WORKSPACE_KIND,
  type SlackDayRaw,
  type SlackMessageRaw,
  type SlackRaw,
  type SlackRosterRow,
  type SlackThreadRaw,
  type SlackWorkspaceRaw,
} from "./raw.js";

/**
 * **What one UTC day of one channel, and what one thread, are on disk** — one `.md` each, every
 * message inline, oldest first  — **and the one file that is not messages at all**, the
 * roster.
 *
 * Path and content are **fused**: the path comes from `paths.ts`, the bytes come from
 * here, and both are functions of `Entity.raw` alone. That is what makes the census version *exact*
 * rather than heuristic — the version is a digest over `(ts, author, text, thread pointer)` per
 * message, and those four fields are the whole of what a day file renders, so if the digest did not
 * move these bytes cannot have.
 *
 * Every in-corpus thread is fully discovered on each census. Its version digests the rendered
 * replies and used file metadata plus scoped child facts; query-only download handle rotation is
 * excluded. Renderer changes invalidate stored versions with the Source-scoped reset below.
 *
 * ## ⚠⚠ The channel's name is **not here**, and this is where somebody would put it
 *
 *  `SlackDayRaw.channelName` is reachable from `raw`
 * and is read by `paths.ts` and by nothing else. Rendering it — in the heading, in the front matter,
 * anywhere — would put a **mutable** value in bytes whose **version does not contain it**: a rename
 * would move the file's content while the version compared equal, and every day of that channel would
 * be silently stale for ever. It is the one failure a census version may not have.
 *
 * The immutable channel id is what stands in its place, in the heading and in the front matter, and it
 * is enough: a reader who wants the name reads the directory the file is in, and the roster explains
 * why one channel has two of them.
 *
 * ## Markdown only, and one file per Entity
 *
 * A second machine-readable file per day is refused, and the merge machinery with it: a single-object
 * read re-reads the whole day, so every file is produced whole from the provider on every write and
 * the stored version replaces any read-floor inference. A second file would need a second `kind`
 * [`vault-file.ts`], would double the file count and the Device downloads, and would put Slack's own
 * field names inside our corpus.
 *
 * ⚠ **A thread is not that second file.** It is a second *object* — its own compound id, its own
 * Entity, its own census entry, its own version — which is why the parent appearing in both a day
 * and a thread is a deliberate duplication and not a merge. *Duplicating a message is recoverable,
 * losing one is not.*
 */

/**
 * **The Normalizer** — `Entity<SlackRaw>` → the one file it lands as.
 *
 * One file per Entity, always: the Exporter stamps one `sourceObjectId` per Entity and only `kind`
 * varies between an Entity's files, so a second file would need a second kind — and the second kind
 * this Source has is a **second object**, with its own id and its own Entity, not a second view of
 * a day.
 *
 * ⚠ **The three kinds are told apart by `raw` and never by `entity.kind`.** Narrowing on `"channels"
 * in raw` and then on `"threadTs" in raw` is what makes the compiler check all three arms; reading
 * the kind string would be a second spelling of a value that already exists on the census entry, on
 * the Entity and in the front matter, and the day the four disagree is a census naming rows the
 * Manifest does not hold.
 *
 * ⚠ **Each arm gets its own field, and the roster's is `channels`.** `messages` would not do — a day
 * and a thread both carry one — so the third kind needed a field of its very own rather than a
 * position in the chain. `raw.ts`'s `SlackRaw` is where the choice is argued.
 */
export function normalizeSlackEntity(entity: Entity<SlackRaw>): readonly VaultFile[] {
  const raw = entity.raw;
  if ("fileId" in raw) {
    const placement = { ...slackFileVaultPath(raw), ...(raw.storedPath === undefined ? {} : { segments: raw.storedPath.split("/") }) };
    return [typeof raw.content === "string"
      ? { ...placement, content: new TextEncoder().encode(raw.content) }
      : raw.content instanceof Uint8Array ? { ...placement, content: raw.content }
      : { ...placement, unretrievable: raw.content }];
  }
  const placement = pathOf(raw);

  return [
    {
      segments: "storedPath" in raw && raw.storedPath !== undefined ? raw.storedPath.split("/") : placement.segments,
      ...("withheld" in raw && raw.withheld ? { unretrievable: raw.withheld } : { content: new TextEncoder().encode(bytesOf(raw)) }),
      kind: placement.kind,
    },
  ];
}

/** Where the object lands. Three arms, in the order the fields discriminate. */
function pathOf(raw: Exclude<SlackRaw, { fileId: string }>): SlackVaultPath {
  // Legacy roster raw exists only for pending catalog backfill and addressed Buffer repair.
  if ("channels" in raw) return slackWorkspaceVaultPath(raw);
  return "threadTs" in raw ? slackThreadVaultPath(raw) : slackDayVaultPath(raw);
}

/** What it says. The same three arms in the same order, because path and content are one decision. */
function bytesOf(raw: Exclude<SlackRaw, { fileId: string }>): string {
  if ("channels" in raw) return renderWorkspace(raw);
  return "threadTs" in raw ? renderThread(raw) : renderDay(raw);
}

/** Legacy rendering retained only for addressed Buffer repair before guide-catalog backfill succeeds. */
function renderWorkspace(workspace: SlackWorkspaceRaw): string {
  return [
    workspaceFrontMatter(workspace),
    "",
    `# Slack · ${workspace.teamId}`,
    "",
    ...ROSTER_OPENING,
    "",
    ...rosterTable(workspace.channels),
    "",
    ...ROSTER_INSTRUCTIONS,
    "",
  ].join("\n");
}

/**
 * **The same five keys, with the team id as the object id**.
 *
 * `moat8_team_id` and `moat8_source_object_id` therefore carry the same string, which is not a
 * duplication to remove: one of them says *which workspace this file is about* and the other says
 * *which object the Manifest holds*, and they coincide only for this kind.
 *
 * The link is the workspace's own, built from the one immutable id [`paths.ts`].
 */
function workspaceFrontMatter(workspace: SlackWorkspaceRaw): string {
  return fenced([
    `moat8_kind: ${SLACK_WORKSPACE_KIND}`,
    `moat8_source_type: ${SLACK_SOURCE_TYPE}`,
    `moat8_source_object_id: ${quoted(workspace.teamId)}`,
    `moat8_team_id: ${quoted(workspace.teamId)}`,
    `moat8_source_url: ${quoted(slackWorkspaceUrl(workspace.teamId))}`,
  ]);
}

/**
 * **One row per channel: its current name, its id, and the directories its older files still sit
 * under** — the three fields of the version's own tuple, in the version's own order.
 *
 * ⚠ **No floor column and no date of any kind**, however cheap one would look here — see
 * {@link renderWorkspace}.
 *
 * ⚠ **Ordered by id here as well as in the Extractor**, for {@link messagesOldestFirst}'s reason one
 * kind along: the invariant is *given the same channels, the same bytes*, so the order has to be a
 * function of the set rather than of the care whoever built the payload took. It is also the order
 * retained catalog payloads use; sorting here also keeps pending repair deterministic.
 */
function rosterTable(unordered: readonly SlackRosterRow[]): readonly string[] {
  const channels = [...unordered].sort((left, right) => left.id.localeCompare(right.id));

  return [
    "| channel | id | older directories |",
    "|---|---|---|",
    ...channels.map(
      (channel) =>
        `| ${tableCell(channel.name)} | ${tableCell(channel.id)} | ${
          channel.previousNames.length === 0
            ? NO_OLDER_DIRECTORIES
            : channel.previousNames.map((name) => tableCell(`${name}__${channel.id}`)).join(", ")
        } |`,
    ),
  ];
}

/** What a channel that has never been renamed gets, so the column is never blank. */
const NO_OLDER_DIRECTORIES = "—";

/**
 * **The fixed prose above the table** — see {@link renderWorkspace} for why editing it is a renderer
 * change.
 *
 * Lines rather than one template literal, so that markdown's own punctuation — backticks, fences,
 * pipes — needs no escaping to survive being TypeScript.
 */
const ROSTER_OPENING: readonly string[] = [
  "This directory is one Slack workspace, copied as markdown files. Every other file under it is",
  "messages. This one is the map: which channels are here, and the conventions the message files are",
  "written in. The examples below use made-up ids; the real ones are in each file's front matter.",
  "",
  "## The channels",
];

/**
 * **The fixed prose below the table** — the five conventions the spec says this file owes, once each,
 * and nothing else.
 *
 * The refresh section describes the bounded current corpus and full reply discovery. It promises
 * neither archive extension nor a fixed freshness interval.
 */
const ROSTER_INSTRUCTIONS: readonly string[] = [
  "Every channel this connection can see is listed, including any that were not chosen to be copied.",
  "",
  "## Why one channel can have two directories",
  "",
  "A channel's directory is named `<name>__<id>`, and the name half is the name the channel had when",
  "the files inside it were written. Renaming a channel does not rewrite the archive, so a renamed",
  "channel ends up with one directory per name it has had: the newer days under the newer name, the",
  "older days under the older one. The `older directories` column above names them.",
  "",
  "Nothing is duplicated and nothing is lost. The id half never changes, so one glob on the id —",
  "`*C02H8N4TQ9K*` — reads a channel whole, whatever it has been called.",
  "",
  "## Where the files are",
  "",
  "```",
  "<channel>__<id>/days/<yyyy>/<mm>/<id>_<yyyy-mm-dd>.md",
  "<channel>__<id>/threads/<yyyy>/<mm>/<yyyy-mm-dd> <HHMM> <first line>__<id>_<threadTs>.md",
  "```",
  "",
  "One file per channel per UTC day, and one file per thread. Every date and every time in this",
  "corpus is UTC. A thread file holds its parent message and every reply as one document, and it is",
  "filed under the month its parent was posted in rather than its newest reply's, so a thread does",
  "not move when somebody answers it. The message that starts a thread is in both files: in the day",
  "it was posted, and again at the top of its thread.",
  "",
  "A day with no messages is not written at all, so a missing date is a quiet day.",
  "",
  "## Reading an object id",
  "",
  "`moat8_source_object_id` in the front matter names the object. For a day and for a thread it is",
  "`<channel id>:<tail>`, and the tail says which of the two it is:",
  "",
  "```",
  "C02H8N4TQ9K:2026-03-04           a day — the tail is a UTC date, and carries hyphens",
  "C02H8N4TQ9K:1772617412.918329    a thread — the tail is a Slack timestamp, and carries a dot",
  "```",
  "",
  "Split on the last colon: everything before it is the channel id. This file's own id is the bare",
  "workspace id, with no colon in it at all.",
  "",
  "## Thread pointers",
  "",
  "A message in a day file that started a thread carries a `thread:` line under its timestamp, and so",
  "does a reply that was sent to the channel as well as to its thread:",
  "",
  "```",
  "thread: C02H8N4TQ9K:1772617412.918329",
  "```",
  "",
  "That is the thread's object id and not a path. The file it names is the one whose leaf ends in",
  "`__C02H8N4TQ9K_1772617412.918329.md`. It is an address rather than a relative path on purpose: a",
  "path would contain the channel's current directory name, so renaming the channel would rewrite",
  "every day file that pointed at one of its threads. A pointer may name a thread whose parent is in",
  "an earlier month.",
  "",
  "## Linking to one message",
  "",
  "The front matter links to the channel or to the thread. There is no per-message link in the files,",
  "because it is arithmetic on the `ts:` line the message already carries: take the timestamp, remove",
  "the dot, put a `p` in front, and append that to the channel's link.",
  "",
  "```",
  "ts: 1772617412.918329",
  "https://app.slack.com/client/T024BE7LD/C02H8N4TQ9K/p1772617412918329",
  "```",
  "",
  "All six fractional digits are kept. Nothing is padded, rounded or truncated.",
  "",
  "## Threads and uploaded files",
  "",
  "Every thread whose root is inside the selected accessible history is checked in full on each",
  "refresh, including quiet threads. Reply edits and file shares can therefore change its copy.",
  "A broadcast whose root is outside the configured history stays in its day; it does not extend",
  "the archive. Provider history limits can further reduce what this connection can see.",
  "",
  "Each message lists its uploaded files and the final Markdown or CSV names in the attachments",
  "directory. Repeated shares of one file use one artifact family with several owning days or",
  "threads. Waiting or retained results are labelled when current discovery cannot finish.",
  "",
  "Large workspaces take longer to refresh because every reply page spends provider quota. The",
  "configured minimum interval is a scheduling floor, not a promise of fifteen-minute freshness.",
];

/** The whole day file: front matter, the `#` heading, then every message with `---` between them. */
function renderDay(day: SlackDayRaw): string {
  return renderFile(`${dayFrontMatter(day)}\n\n# ${headingOf(day)}\n`, day.messages);
}

/**
 * **The whole thread file, and it is a day file with two differences**.
 *
 * The heading is the thread's own clipped title where a day's is its date and channel id, and the
 * front matter carries two extra keys. **The message shape is byte-for-byte the same** — the same
 * `##` heading, the same `ts:` line, the same `---`, the same compact line for a join — because a
 * reader who has learned to read one file has learned to read both, and because a second renderer is
 * a second thing to keep in step with the digest.
 *
 * ⚠ **No `thread:` pointer anywhere in here**, and that is not an omission: inside a thread's own
 * file every message is already in the thread the file *is*, so a pointer would repeat the file's
 * own name once per message. `extractor.ts` is where the field is left unset — see
 * {@link renderMessage}.
 */
function renderThread(thread: SlackThreadRaw): string {
  return renderFile(`${threadFrontMatter(thread)}\n\n# ${slackThreadTitle(thread)}\n`, thread.messages);
}

/** The header, then every message oldest first with {@link separatorBetween} deciding the joins. */
function renderFile(header: string, unordered: readonly SlackMessageRaw[]): string {
  const messages = messagesOldestFirst(unordered);
  // A day with no messages is **not an object** and no empty file is written, and
  // neither is a thread that answered nothing — so the Extractor never builds one. This arm answers
  // the degenerate case in one line rather than with a `throw` nothing can trigger, and keeps the
  // file from ending in a stray separator.
  if (messages.length === 0) return header;

  let body = "";
  for (const [position, message] of messages.entries()) {
    const previous = messages[position - 1];
    if (previous !== undefined) body += separatorBetween(previous, message);
    body += renderMessage(message);
  }
  return `${header}\n${body}\n`;
}

/**
 * ⚠ **The separator resumes between full messages, and consecutive system lines run together**.
 *
 * A `---` around a one-line join would be three lines of furniture around eight words, which is the
 * whole reason the compact shape exists; a blank line is what a system line gets on the side that
 * faces a full message, so the two shapes do not collide.
 */
function separatorBetween(previous: SlackMessageRaw, next: SlackMessageRaw): string {
  if (previous.system && next.system) return "\n";
  if (previous.system || next.system) return "\n\n";
  return `\n\n${MESSAGE_SEPARATOR}\n\n`;
}

/** **The day's heading is the date and the channel id**  — never the channel's name. */
function headingOf(day: SlackDayRaw): string {
  return `${day.date} · ${day.channelId}`;
}

/**
 * ⚠ **Oldest first, and sorted here even though `raw.messages` is documented as already sorted.**
 *
 * The invariant is *given the same set of messages, the same bytes* — so the order has to be a
 * function of the set rather than of the care the Extractor took. It is also the *reading* order and
 * deliberately not the census's: the census sorts newest-first across the whole Connection so a fresh
 * Connection fills from the most recent days outward, and that is an **emission** order, not a
 * rendering one.
 *
 * The tie-break is the timestamp string itself, so the ordering is **total**: Slack timestamps are
 * unique within a channel, but a numeric comparison alone would leave two equal instants in whatever
 * order the response happened to carry them — a property of the read rather than of the day.
 */
function messagesOldestFirst(messages: readonly SlackMessageRaw[]): readonly SlackMessageRaw[] {
  return [...messages].sort((left, right) => Number(left.ts) - Number(right.ts) || left.ts.localeCompare(right.ts));
}

/**
 * **Five keys, and every absence is a decision**.
 *
 * - **No separate channel id, thread timestamp or date.** Each is a substring of the compound
 *   `moat8_source_object_id`, and two names for one fact is a thing somebody has to keep in step.
 * - ⚠ **No channel name.** See this file's header; it is the one rule here that a rename turns into
 *   silent staleness rather than into a visible cost.
 * - **No message count.** Derivable by reading the file it would sit on top of — and a count in a day
 *   file is a count the version would have to carry.
 * - **No per-message permalink line.** The formula is arithmetic on `ts` that the roster states once,
 *   and a line per message would be a line per message.
 *
 * ⚠ Quoting is `JSON.stringify`: a JSON string is a valid YAML 1.2 double-quoted scalar, so one call
 * covers every escape without this file growing an escaper of its own. The two fixed constants are
 * left bare, matching the spec's worked front matter exactly.
 */
function dayFrontMatter(day: SlackDayRaw): string {
  return fenced([
    `moat8_kind: ${SLACK_DAY_KIND}`,
    `moat8_source_type: ${SLACK_SOURCE_TYPE}`,
    `moat8_source_object_id: ${quoted(slackDaySourceObjectId(day))}`,
    `moat8_team_id: ${quoted(day.teamId)}`,
    `moat8_source_url: ${quoted(slackChannelUrl(day.teamId, day.channelId))}`,
  ]);
}

/**
 * **The same five keys, plus two — and both extras are about the parent**.
 *
 * - **`moat8_title`** is {@link slackThreadTitle}'s one answer, the same string as the heading below
 *   it and the same string the leaf carries.
 * - **`moat8_started_at`** is the parent's instant, so **the file states its own path's input**: the
 *   `<yyyy>/<mm>` buckets and the leaf's date and time are all this value, and a reader who wonders
 *   why a thread with replies in May sits under `03/` has the answer inside the file.
 *
 * ⚠ **Still no reply count, no last-reply time and no sealed flag**, for the reasons `raw.ts` gives
 * at {@link SlackThreadRaw}: the first two are the version's job and would re-deliver the file on
 * every reply, and the third is a fact about our reading cadence that the roster states in prose.
 */
function threadFrontMatter(thread: SlackThreadRaw): string {
  return fenced([
    `moat8_kind: ${SLACK_THREAD_KIND}`,
    `moat8_source_type: ${SLACK_SOURCE_TYPE}`,
    `moat8_source_object_id: ${quoted(slackThreadSourceObjectId(thread))}`,
    `moat8_team_id: ${quoted(thread.teamId)}`,
    `moat8_title: ${quoted(slackThreadTitle(thread))}`,
    `moat8_started_at: ${quoted(startedAtOf(thread))}`,
    `moat8_source_url: ${quoted(slackThreadUrl(thread.teamId, thread.channelId, thread.threadTs))}`,
  ]);
}

/** The parent's instant to the second with a trailing `Z`, on the same UTC axis as everything else. */
function startedAtOf(thread: SlackThreadRaw): string {
  return `${new Date(slackThreadStartedMs(thread)).toISOString().slice(0, 19)}Z`;
}

/** The `---` fence both front matters sit inside. */
function fenced(keys: readonly string[]): string {
  return ["---", ...keys, "---"].join("\n");
}

/**
 * **One message shape**: the heading, the timestamp line, then the body.
 *
 * The heading is `## `, the UTC time to the second with a trailing `Z`, **two spaces**, then the
 * author as the Extractor rendered it. The timestamp line is what makes the digest's tuple visible in
 * the file — Slack's raw value with all its fractional digits, which is also the message's identifier
 * and the input to the per-message permalink formula.
 *
 * ⚠ The body is `SlackMessageRaw.text`, **verbatim and already rendered** — the Extractor resolved
 * every mention against the directories it swept, walked the blocks and the attachments, named the
 * files and unescaped Slack's three entities before the census digested the result [`raw.ts`'s law].
 * This function must never grow a substitution of its own: a Normalizer that rewrote anything would
 * be rewriting bytes the version was already computed from.
 *
 * ## ⚠ Joins, leaves and renames are **one line each**
 *
 *  The UTC time, two spaces, and the message's own rendered `text` — **no `##` heading,
 * no timestamp line, and no `---` around it**:
 *
 * ```
 * 08:12:04Z  @Priya Raman has joined the channel
 * ```
 *
 * The audience decides it: a reading agent gets nothing from three lines per join, and compact is
 * exactly as stable as full, so **the version is unaffected**. Dropping the author heading loses
 * nothing because each of the three subtypes is a fact about membership or naming whose text
 * **already names the actor** — which is also why the list is closed at three, and why every other
 * subtype keeps the full shape, including the four administrative-looking ones that carry authored
 * content. `render.ts` holds the list; `raw.ts` holds the argument for carrying the flag at all.
 */
function renderMessage(message: SlackMessageRaw): string {
  // ⚠ **A system line has no pointer**, and it cannot need one: the three subtypes that render
  // compactly are a join, a leave and a rename, and none of them is a thread parent or a broadcast.
  // The pointer therefore lives in the **full** arm only, which is also the only arm with a
  // timestamp line for it to sit under.
  if (message.system) return `${utcTimeOf(message.ts)}  ${message.text}`;
  return [
    `## ${utcTimeOf(message.ts)}  ${message.author}`,
    `ts: ${message.ts}`,
    // ⚠⚠ **The thread pointer: directly under the timestamp, on parents and broadcasts only, and an
    // address with no path**. The Extractor decided which messages carry one and what it
    // says [`raw.ts`, `SlackMessageRaw.thread`]; this line renders it and adds nothing — no count,
    // no last-reply time, no rendered path — because every one of those would move a *different*
    // day's version each time somebody answered a week-old thread.
    ...(message.thread === undefined ? [] : [`thread: ${message.thread}`]),
    "",
    message.text,
    ...(message.files ?? []).map((file) => `File: ${metadataCode(file.filename)}${file.files?.length ? ` — ${file.files.map((leaf) => metadataCode(leaf)).join(", ")}` : ""}${file.pendingReason ? ` (${metadataCode(file.pendingReason)})` : ""}`),
  ].join("\n");
}

/**
 * `HH:MM:SSZ` in **UTC**, from Slack's seconds-with-six-decimals timestamp.
 *
 * UTC and not the workspace's timezone and not the owner's, for the same reason the day boundary is:
 * either would move under us, and a timezone change would redraw every heading in every file at once.
 */
function utcTimeOf(ts: string): string {
  return `${new Date(Math.floor(Number(ts)) * 1000).toISOString().slice(11, 19)}Z`;
}

/**
 * ⚠ **The separator is a convenience, not a guarantee**.
 *
 * A Slack message can contain three hyphens — somebody types a horizontal rule, or pastes one — and
 * **no separator over free prose is unforgeable**. Buying forgery-resistance would mean fencing every
 * message body, which puts an entire workspace in monospace to serve a consumer that does not exist,
 * and it would still lose to a message containing the fence. So this is stated rather than left for a
 * parser to be built on: a reader that splits a day file on `---` is doing something this file does
 * not promise, and a `divider` block deliberately renders to nothing rather than forging one.
 */
const MESSAGE_SEPARATOR = "---";

/** A YAML double-quoted scalar, via the one escape set that is already correct — see {@link frontMatter}. */
function quoted(value: string): string {
  return JSON.stringify(value);
}
