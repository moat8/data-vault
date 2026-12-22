import { discoverSlackArchiveDay } from "./archive-discovery.js";
import { convertSlackFile, requireSlackFile, admitSlackFile, slackTextAttachmentExtension } from "./attachments.js";
import type { ManifestFileFacts, ManifestRelatedFile } from "../../../vault/manifest-files.repository.js";
import { SLACK_PARENT_TEXT_BYTES, SLACK_PARENT_FILE_LIMIT, completedSlackBook, digestSlackMessage, slackAggregateDigest, slackFileChildren, slackFileDescriptorVersion, slackFilePath, slackFileSnapshot, slackFileName, slackFileVersion, slackMetadataDigest, slackParentVersion, type SlackAggregate, type SlackCollectedMessage, type SlackFileSnapshot } from "./parent.js";
import { converterAccepts, ConverterRefused, type Converter } from "../../../../platform/converter/index.js";
import { type Hash, createHash } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ExactParentGone } from "../../exact-parent-gone.js";
import { ObjectReadFailure, READ_WIDE_OUTCOMES, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef, ParentResult } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { SLACK_SOURCE_TYPE, type SlackConfig } from "./config.js";
import {
  SlackApiError,
  SlackChannelGone,
  SlackPagerUnbounded,
  SlackFileUnavailable,
  SlackCorpusUnknowable,
  SlackDayEmpty,
  SlackThreadEmpty,
  classifySlackError,
  slackMissingScopeOf,
} from "./errors.js";
import { slackHorizonFloorMs, utcDayOf, utcDayStartMs } from "./horizon.js";
import {
  decodeSlackParent,
  slackChannelUrl,
  slackFileAddress,
  slackFileLeaf,
  parseSlackFileAddress,
  slackDaySourceObjectId,
  slackThreadParent,
  slackThreadSourceObjectId,
  slackThreadStartedMs,
  slackThreadTitle,
  slackThreadUrl,
  slackWorkspaceUrl,
} from "./paths.js";
import { slackChannelsToRead } from "./selection.js";
import { SlackNames, isSlackSystemMessage, renderAuthor, renderMessageText, slackUserName } from "./render.js";
import {
  SlackApi,
  type SlackConversation,
  type SlackEndpoints,
  slackDownloadOrigin,
  type SlackHistoryEnvelope,
  type SlackMessage,
  type SlackFile,
  nextCursorOf,
  slackDayWindow,
} from "./slack-api.js";
import {
  SLACK_DAY_KIND,
  SLACK_THREAD_KIND,
  SLACK_WORKSPACE_KIND,
  type SlackDayRaw,
  type SlackFileRaw,
  type SlackMessageRaw,
  type SlackRaw,
  type SlackRosterRow,
  type SlackThreadRaw,
  type SlackWorkspaceRaw,
} from "./raw.js";

/**
 * **The Extractor** — the census walk and the day fetch, and nothing else: it never fetches through a
 * client of its own, never retries, never renews a credential and never decides a Connection is
 * broken. `sources/gmail/extractor.ts` is the shape.
 *
 * ## ⚠⚠ Slack is a **census** Source, and this file has no `enumerate`
 *
 * A census names every object the Connection holds with an opaque `version` and fetches **none** of
 * them; the runtime diffs those versions against `manifest_files.source_version` and calls
 * `fetchObject` for what is new or changed. The declaration is what makes `enumerate` **absent**
 * rather than optional [`source-plugin.ts`, `CensusExtractor`] — an `enumerate` that yielded nothing
 * would be a complete full pass over zero objects, which deletes every row of the Connection.
 *
 * ## ⚠⚠ This census **never declines**, and that is the whole of Slack's quiescence story
 *
 * `undefined` means *the provider says nothing has changed and I did not enumerate*. **Slack has no
 * such probe**: no endpoint answers *has this workspace changed*, so every pass is a full census and
 * this method has no path that returns `undefined`. An **empty iterator** may never be used to say it
 * either — that sentence is *I walked the corpus and it is empty*, which is a complete census, which
 * earns the deletion permit over nothing and empties the Connection. So the one case that looks like a
 * decline — a pass that read **no channel at all** — is `markIncomplete`, and the guard is on
 * *channels read* rather than on *objects emitted*, because a channel that legitimately holds nothing
 * must still earn the permit.
 *
 * ## The two halves, and what each may say
 *
 * | | the census | `fetchObject` |
 * |---|---|---|
 * | calls | `auth.test`, the three directories, one history walk per channel | one bounded history call, or one replies call |
 * | per-object calls | **none** | one, or zero on a live-day cache hit |
 * | *I could not read this channel* | `markIncomplete`, and the walk continues | it throws, and the runtime skips one day |
 * | *the listing was truncated* | it **throws**, and the runtime constructs no census | not its question |
 *
 * ⚠ **That asymmetry is deliberately not Gmail's.** Gmail's label membership *is* its corpus, so a
 * membership listing that fails must kill the census. Slack's corpus is `conversations.list` and
 * nothing else: a channel we could not *read* is a hole in the bytes, which `markIncomplete` states
 * exactly; a *listing* we could not finish is a corpus we cannot claim to have seen, and a census over
 * a guessed corpus is a deletion permit over a guess.
 *
 * ## What is not here, each because something else owns it
 *
 * - **`conversations.replies` in a census.** Never called there: a thread's version rides
 *   on the history response as an incidental behaviour, which is the entire economy of this Source.
 *   It is reached from `fetchObject` alone. and the runtime only asks for a thread whose version
 *   moved.
 * - **The rendering itself.** `render.ts` owns the name chain. the one
 *   left-to-right scan and the single unescape. What is here is the sweep that feeds them and the one place a rendered string is built.
 * - **The read law itself.** `config.selection` is read here, but the three steps that turn a listing
 *   and a selection into the channels a pass walks live in `selection.ts` beside the browse tree
 *   that fills that selection — one file for *which channels*, so the picker and the filter cannot
 *   drift about what an empty selection means.
 */

/**
 * ⚠⚠ **Slack's `version` for a day: a digest of `(ts, author-as-rendered, text-as-rendered)` per
 * message, in `ts` order**.
 *
 * A version is a promise about *the file the Normalizer would produce*, and a day file is a function
 * of exactly those three fields per message. Two halves of that are worth stating separately:
 *
 * - **`author-as-rendered` is in the tuple** because the author is *rendered into the file*. Without
 *   it, renaming a person would move the bytes of every day they posted in while the version compared
 *   equal — **silently stale for ever**, which is the one direction a census version may not fail in.
 *   The rendered author is now a **name**, which a rename genuinely moves — so the day re-renders,
 *   visibly and at a cost, which is the permitted over-report and the only direction this design
 *   allows. The formula did not change when the rendering did, and it does not change.
 * - **`edited.ts` is refused**, and so are `last_read`, `subscribed` and `is_locked` — see
 *   `slack-api.ts`'s `SlackMessage`. The digest is over the bytes, which cannot miss an edit; the
 *   per-user fields would rewrite a person's archive because that person read it.
 *
 * **Ordered by `ts` and not by arrival**, which is the law's third clause: a version computed from the
 * order a page happened to return in is a version that never compares equal, and a census that never
 * compares equal is a full re-fetch of the corpus on every pulse.
 *
 * ⚠ **Each field is length-prefixed**, rather than joined by a separator. Gmail joins hexadecimal
 * message ids with a `\n` and Drive joins raw titles with a NUL, and both work because their inputs
 * cannot contain the byte. **A Slack message can contain any byte a person can type**, including a
 * newline and — through a JSON `\u0000` escape — a NUL. Length prefixes make the encoding unambiguous
 * for every input, so two different days cannot digest the same by construction rather than by luck.
 */
export function slackDayVersion(messages: readonly SlackMessageRaw[]): string {
  const hash = createHash("sha256");
  for (const message of [...messages].sort(byTimestamp)) {
    // ⚠⚠ **The thread pointer is the fourth field, and it has to be**. The spec's
    // formula names three because it was written before the pointer was bytes; the *law* above it is
    // what decides — *a version is a promise about the file the Normalizer would produce*, and a day
    // file renders this line. It is **not** `system`'s case: a subtype is fixed when a message is
    // posted, while **becoming a thread parent happens the moment somebody first answers**, which
    // adds a `thread:` line to a day whose three other fields did not move. Left out, that day would
    // be silently stale for ever — the one direction a census version may not fail in. What keeps
    // the term cheap is that the pointer is an **address**: it is written once when the first reply
    // lands and never again, where a count in it would move on every reply to a week-long thread.
    for (const field of [message.ts, message.author, message.text, message.thread ?? ""]) digestField(hash, field);
  }
  return hash.digest("base64url");
}

/**
 * ⚠ **One field, length-prefixed** — the encoding every version formula on this Source uses, in one
 * function so that two of them cannot drift into two encodings.
 *
 * See {@link slackDayVersion} for why a prefix and not a separator: a Slack message can contain any
 * byte a person can type, a newline and — through a JSON escape — a NUL, so no separator over free
 * prose is unambiguous. A channel name is far tamer and gets the same treatment anyway; the point of
 * one encoding is that nobody has to re-derive which inputs are tame.
 */
function digestField(hash: Hash, field: string): void {
  hash.update(`${Buffer.byteLength(field, "utf8")}\u0000`);
  hash.update(field, "utf8");
}

/** Stable, normalized catalog rows from the ordinary channel listing, before Device projection. */
export function slackRosterRows(channels: ReadonlyMap<string, SlackConversation>): readonly SlackRosterRow[] {
  return [...channels.values()]
    .map(
      (channel): SlackRosterRow => ({
        id: channel.id,
        name: channel.name ?? channel.id,
        // Transcribed rather than interpreted: what Slack calls a previous name is what the column
        // says, in Slack's own order. It rides on a row the census drains anyway, so it is free.
        previousNames: [...(channel.previous_names ?? [])],
      }),
    )
    .sort(byChannelId);
}

/** Ascending by channel id — the roster's one order, shared by the digest and the rendered table. */
function byChannelId(left: SlackRosterRow, right: SlackRosterRow): number {
  return left.id.localeCompare(right.id);
}

/**
 * **The oldest instant on one history page, in Slack's own `ts` seconds** — the walk's own depth
 * gauge, and `undefined` for a page carrying nothing it could place.
 *
 * It reads the raw envelope's messages rather than the collected days, because the question is *did
 * this response take the walk further back*, and a page whose messages all landed in a day the walk
 * already holds still moved it. The same unusable-timestamp rule `#collect` applies is applied here,
 * so the two cannot disagree about whether a page carried a message.
 */
function oldestTimestampOf(messages: readonly SlackMessage[]): number | undefined {
  let oldest: number | undefined;
  for (const message of messages) {
    const ts = Number(message.ts);
    if (message.ts === undefined || !Number.isFinite(ts)) continue;
    if (oldest === undefined || ts < oldest) oldest = ts;
  }
  return oldest;
}

/** Ascending by instant, with the raw string as a tie-break so the ordering is **total**. */
function byTimestamp(left: SlackMessageRaw, right: SlackMessageRaw): number {
  return Number(left.ts) - Number(right.ts) || left.ts.localeCompare(right.ts);
}

/**
 * **What one channel's history walk produced** — both kinds, out of the one walk.
 *
 * Two collections rather than two walks, because they come from the same pages: messages are
 * grouped into UTC days, and every parent carrying the thread marker is also a thread. A second
 * sweep for threads would double the request bill of the entire census to learn something already
 * on the page.
 */
interface SlackChannelWalk {
  providerLimited?: boolean;
  readonly days: Map<string, SlackCollectedMessage[]>;
  readonly dayProofs: Map<string, { hash: Hash; fileIds: Set<string>; bytes: number; oversized: boolean; truncated: boolean }>;
  renderBytes: number;
  previousTs?: string;
  /** By `threadTs`, so a parent seen twice across a page boundary is still one object. */
  readonly threads: Map<string, SlackThreadSighting>;
}

/** One thread, as the census names it: an address, a version, and the instant it sorts on. */
interface SlackThreadSighting {
  readonly threadTs: string;
  /**
   * **The last reply's instant, or the parent's own** — the axis the census interleaves threads and
   * days on, in milliseconds so that a `yyyy-mm-dd` and a `ts` are comparable at all.
   */
  readonly at: number;
}

/** An empty walk. One place, so the two callers cannot disagree about what a fresh one holds. */
function emptyWalk(): SlackChannelWalk {
  return { days: new Map(), dayProofs: new Map(), threads: new Map(), renderBytes: 0 };
}

/**
 * ⚠⚠ **The bound on an addressed read's pagination, and it throws rather than returning short**.
 *
 * The census walk has three endings of its own — Slack's terminator, the curtain, and a repeated
 * cursor — because it is *looking for a floor*. An addressed read is not: it asked for one day or
 * one thread by name and it either has the whole of it or it has nothing worth writing. So the two
 * guards here are the same two the walk uses and the reaction is the opposite one.
 *
 * - **A cursor identical to the one just sent** is a pager that is not a pager *(measured: a clean
 *   31-page walk never repeats a cursor, and the fake serves the defect on demand)*.
 * - **A page ceiling** catches the shape a repeated-cursor guard cannot: a provider that keeps
 *   handing back *fresh* cursors past the end of what it will serve, which is what the free-plan
 *   curtain does to the census walk. At {@link ADDRESSED_PAGE_CEILING} pages of 999 it is far above
 *   any real day or thread and far below for ever.
 *
 * ⚠ **Throwing is the safe direction and returning short is not.** Both callers are inside
 * `ObjectReadFailure`, so a throw costs one object — the runtime skips it, nothing is deleted, and
 * the next pass retries — while a silent truncation writes a **partial file under a version that
 * says it is current**, which is the one failure this Source is built to make unreachable.
 */
function nextAddressedCursor(input: {
  readonly sent: string | undefined;
  readonly received: string | undefined;
  readonly pages: number;
  readonly subject: string;
  readonly hasMore?: boolean;
  readonly seen?: Set<string>;
}): string | undefined {
  if (input.hasMore !== undefined && typeof input.hasMore !== "boolean") throw new SlackPagerUnbounded(input.subject, "has_more was malformed");
  if (input.received === undefined) {
    if (input.hasMore === true) throw new SlackPagerUnbounded(input.subject, "has_more carried no continuation cursor");
    return undefined;
  }
  if (input.received === input.sent) throw new SlackPagerUnbounded(input.subject, "it handed back the cursor it was sent");
  if (typeof input.received !== "string" || input.seen?.has(input.received)) throw new SlackPagerUnbounded(input.subject, "the cursor was malformed or repeated");
  input.seen?.add(input.received);
  if (input.pages >= ADDRESSED_PAGE_CEILING) {
    throw new SlackPagerUnbounded(input.subject, `it is still paginating after ${input.pages} pages`);
  }
  return input.received;
}

/** See {@link nextAddressedCursor}. Pages, not messages — at 999 a page this is roughly 100 000. */
const ADDRESSED_PAGE_CEILING = 100;

/**
 * **Every day's messages, oldest first** — which is what `SlackDayRaw.messages` promises and what the
 * file renders.
 *
 * Slack answers a history page *newest first*, so this is a real reordering and not a formality. It is
 * done once, where the pages are joined, so the array the digest sees, the array the live-day cache
 * holds and the array the Normalizer renders are **the same array** — `slackDayVersion` sorts again on
 * its own copy, which is what keeps the promise true even for a caller that built its own list.
 */
function sortedOldestFirst(days: Map<string, SlackCollectedMessage[]>): ReadonlyMap<string, readonly SlackCollectedMessage[]> {
  for (const messages of days.values()) messages.sort(byTimestamp);
  return days;
}

/**
 * ⚠ **The live-day cache's ceiling, in bytes held rather than in messages**.
 *
 * The runtime drains the whole census into an array before it diffs, so at the moment a day's text is
 * in hand nobody yet knows whether the day is wanted — which is why the census can offer the body but
 * cannot hand it over. A message-count ceiling was the first shape written and it is the wrong bound:
 * a message used to mean a text field, and once blocks and attachments are read one message can be
 * hundreds of kilobytes. Eight mebibytes is roughly a busy channel's live days and is an order of
 * magnitude under the transport's own response ceiling, so a full cache costs less than one page did.
 *
 * **A miss is one call, never an error**, so the ceiling can be crossed with no consequence beyond a
 * request.
 */
const LIVE_DAY_CACHE_BYTES = 8 * 1024 * 1024;

/** **The read's one log line** — see {@link SlackRead.#reportOnce} for what rides on it and why. */
const logger = new Logger("SlackExtractor");

/**
 * **`auth.test` and the channel listing — who this is, and what exists**.
 *
 * ⚠⚠ **The half a roster read needs, and it is a half on purpose**. The roster renders
 * channel names and ids and no message text, so the two *decoration* directories buy it nothing —
 * and they are the expensive half, roughly 25 calls on a five-thousand-person workspace. Splitting
 * the sweep is what makes *a single-object read of the roster is the channel listing walk alone* true
 * rather than aspirational.
 *
 * {@link SlackDirectories} extends it rather than repeating it, and is built by awaiting it, so the
 * two can never hold two different answers about which workspace this is or what it contains.
 */
interface SlackCorpus {
  readonly teamId: string;
  readonly workspaceName: string;
  /** Every channel the token can see, by id. **The one authority on what exists**. */
  readonly channels: ReadonlyMap<string, SlackConversation>;
}

/**
 * `auth.test` and the **three directories**, sampled once per pass and frozen for it.
 *
 * ⚠⚠ **Frozen is the load-bearing word.** A large workspace's walk is longer than a rename, so a
 * census that digested names read at 10:00 while an addressed read rendered names read at 10:20
 * would store a version that does not describe the bytes it stored — and *that* is the failure a
 * census version may not have. Sampled once, used by everything, and dead with the session.
 */
interface SlackDirectories extends SlackCorpus {
  /** The three directories resolved to the strings they render as [`render.ts`, {@link SlackNames}]. */
  readonly names: SlackNames;
  /**
   * Which **decoration** scopes this pass found missing, if any — `users:read`, `usergroups:read`.
   * Empty on every healthy pass; one entry means that directory is empty on purpose and its ids
   * render raw. Read by the log line and by nothing else.
   */
  readonly degraded: readonly string[];
}

/** One read of one Connection: the census walk, and the days and threads whose versions moved. */
class SlackRead {
  readonly #converter: Converter | undefined;
  readonly #endpoints: SlackEndpoints;
  readonly #session: SourceSession;
  readonly #api: SlackApi;
  readonly #context: ExtractorContext<SlackConfig>;

  /**
   * ⚠⚠ **One clock, sampled at the start of the pass and never re-sampled**.
   *
   * It derives the horizon floor, the UTC day a message belongs to, and which days count as *live*
   * for the cache below — and a clock re-sampled per channel or per entry would put a walk that
   * crossed midnight on two different horizons and two different day boundaries, so the same message
   * could land in two days within one pass. A `SlackRead` is built once per `SourceSession` and a
   * session is exactly one attempt, so the constructor **is** the start of the pass.
   */
  readonly #nowMs: number;

  /** Memoised for the pass. Built by whichever of the census or an addressed read reaches it first. */
  #directories: Promise<SlackDirectories> | undefined;

  /**
   * The cheap half, memoised separately — see {@link SlackCorpus}. Two slots and not two sweeps:
   * {@link SlackRead.#directoriesOnce} awaits **this** promise, so a pass that reads the roster and
   * then a day makes the identity call and the listing walk exactly once between them.
   */
  #corpus: Promise<SlackCorpus> | undefined;

  /**
   * **Live days only — today and yesterday, UTC — under a byte ceiling**.
   *
   * Sealed days are never cached: they are the overwhelming majority of a horizon and the ones whose
   * version will not move, so caching them would hold a workspace's whole horizon to save calls
   * nobody makes. Keyed by the same compound id the census emits, so a hit is exact.
   */
  readonly #liveDays = new Map<string, readonly SlackCollectedMessage[]>();
  readonly #files = new Map<string, SlackFileSnapshot>();
  readonly #conflicts = new Set<string>();
  readonly #resolved = new Set<string>();
  readonly #authoritative = new Map<string, SlackFileSnapshot>();
  readonly #observations = new Map<string, Set<string>>();
  readonly #proofs = new Map<string, { digest: string; fileIds: readonly string[]; metadata: string }>();
  #descriptorBytes = 0;
  #liveDayBytes = 0;

  /**
   * ⚠ **How many messages carried no thread signature — an operator-facing count with no reader yet**.
   *
   * It is declared here rather than with the code that will move it because **the log line it rides
   * on is this ticket's** and a counter reported nowhere is a counter nobody adds later. Until then it is honestly zero. See {@link SlackRead.#reportOnce} for what a non-zero value means.
   */
  #threadSignaturesAbsent = 0;

  /**
   * ⚠ **How many history pages carried the limited flag, and how many channels ended walled off**
   *  — the operator-facing half of the thinnest evidence in this design, and the only
   * reader `is_limited` has.
   *
   * They are two numbers rather than one because they answer two different questions and the pair is
   * the whole diagnostic. **Walled-off channels with no limited page** is what the degraded
   * terminator looks like — either the flag does not fire under the ninety-day regime, or those
   * channels are simply empty below the point the walk reached. **Limited pages with no walled-off
   * channel** is the opposite and is the shape that says the flag fires and the walk still ends on
   * Slack's own cursor, which is a workspace under the curtain but inside the horizon.
   *
   * Neither is an event: a curtained workspace produces one walled-off channel per channel per pass,
   * for ever, and a warning per channel would bury the line it rides on. See
   * {@link SlackRead.#reportOnce}.
   */
  #curtainedPages = 0;
  #channelsWalledOff = 0;

  /**
   * **The oldest UTC day this pass named anywhere in the Connection** — the minimum across the
   * channels it walked, and what the Connection's coverage date is written from.
   *
   * ⚠ **Per channel is how the number is *derived*, not a second column.** The oldest day named in a
   * channel is that channel's coverage; the card has room for one sentence and a minimum is the
   * honest summary of a set of dates. Per-channel dates have no home on disk in v1 — the roster is
   * where they would belong if the curtain turns out to be non-uniform, and that question is open.
   *
   * `undefined` for a pass that named no day at all, which is *there is no such quantity here* rather
   * than *we forgot* — and is exactly why the session's hint is a call the Extractor may not make.
   */
  #oldestDayNamed: string | undefined;

  constructor(
    session: SourceSession,
    endpoints: SlackEndpoints,
    context: ExtractorContext<SlackConfig>,
    nowMs: number,
    converter?: Converter,
  ) {
    this.#session = session;
    this.#endpoints = endpoints;
    this.#api = new SlackApi(session, endpoints);
    this.#context = context;
    this.#nowMs = nowMs;
    this.#converter = converter;
  }

  /**
   * Every day this Connection holds, named and not
   * fetched.
   *
   * 1. **Sample one clock.** Done in the constructor; see {@link SlackRead.#nowMs}.
   * 2. **`auth.test`** — the workspace name for the path segment.
   * 3. **The three directories, drained** — `conversations.list` (the corpus, and the only authority
   *    on what exists, with both filters spelled out on every pass), then `users.list`, then the one
   *    `usergroups.list` call. Frozen for the whole pass; see {@link SlackRead.#sweepDirectories}.
   * 4. **Per channel, one history walk** bounded below by the **configured** horizon floor — always
   *    the configured one, never an observed curtain floor, which is discovered *during* a walk and
   *    memoised nowhere. A walk that ends at Slack's own retention curtain is a **completed** walk;
   *    see {@link SlackRead.#walkChannel} for the three endings and the day the curtain costs.
   * 5. **Group into UTC days.** A day is an object **iff** the history call returned at least one
   *    message in it; a day with no messages is not an object and no empty file is written.
   * 6. **Sort every entry descending by recency across the whole Connection**, then yield — with the
   *    **guide catalog observed from the same listing**, at zero extra calls.
   * 7. **One log line for the whole read** — see {@link SlackRead.#reportOnce}.
   *
   * ⚠ **Nothing is yielded until every channel has landed**, which is forced rather than chosen: step
   * 6 sorts across the whole Connection, so the last channel can produce the first entry. It also
   * means any throw in here reaches the runtime with no entry consumed, `census` stays unset, and
   * **no census is constructed at all** — which is what a truncated listing has to cause.
   */
  async census(): Promise<AsyncIterable<CensusEntry> | undefined> {
    // ⚠ Before a single call, because a read may not invent a path. Every object this census names is
    // fetched into a path rooted at `slack/<workspace>__<T…>/`, so a census run without the stored
    // team id would spend a whole workspace's worth of calls producing addresses nothing can land.
    this.#requireTeamId();

    const directories = await this.#directoriesOnce();
    let floorMs = slackHorizonFloorMs(this.#nowMs, this.#context.config.horizonDays);
    const slice = this.#context.archiveSlice;
    const completedScopes: { containerId: string; fromDay: string; throughDay: string }[] = [];
    const inaccessible = new Set<string>();
    let discovered: Awaited<ReturnType<typeof discoverSlackArchiveDay>> | undefined;

    // **The read law, and the listing is step 1**. It has already run, above,
    // and it runs on **every** pass whether or not a selection is set: it is the only authority on
    // what exists, and absence from it is the only way this Source learns a channel is gone.
    //
    // ⚠⚠ **Step 3 filters the selection to what the listing returned, which is the exact inverse of
    // Calendar's *absence never suppresses a call*** [`sources/slack/selection.ts`]. Slack has no
    // de-listed-but-readable gap: calling an absent channel only answers `channel_not_found`.
    const included = slackChannelsToRead(directories.channels, this.#context.config.selection);
    const toRead = slice === undefined ? included : included.filter((channel) => channel.id === slice.channelId);

    /** Every entry, with the axis it is sorted on beside it — see the sort below for why not the id. */
    const named: { readonly at: number; readonly entry: CensusEntry }[] = [];
    let channelsRead = 0;

    for (const channel of toRead) {
      this.#refuseIfAborted(`walking the channel ${channel.id}`);
      let walk: SlackChannelWalk;
      try {
        if (slice !== undefined) {
          discovered = await discoverSlackArchiveDay(this.#api, { ...slice, channelId: channel.id });
          if (discovered.day === undefined) {
            completedScopes.push({ containerId: channel.id, fromDay: discovered.fromDay, throughDay: discovered.throughDay });
            channelsRead += 1;
            continue;
          }
          floorMs = utcDayStartMs(discovered.day);
        }
        const latest = slice === undefined ? undefined : slackDayWindow(floorMs).latest;
        walk = await this.#walkChannel(channel.id, floorMs, directories.names, latest);
        if (slice !== undefined && walk.providerLimited === true) discovered = { fromDay: slice.fromDay, throughDay: slice.throughDay, nextThroughDay: null, providerLimited: true };
      } catch (error) {
        // ⚠⚠ **An unreadable channel is a hole in the bytes, not a corpus we cannot name** — so it
        // costs this read its deletion permit and the walk continues. `markIncomplete` is exactly
        // that sentence [`source-session.ts`], and it is the door this Source deliberately leaves
        // open where Gmail's is shut.
        //
        // **`READ_WIDE_OUTCOMES` is not ours to swallow**: a dead credential, a throttle, a cursor
        // that is no longer a position and *we do not understand this* are statements about the
        // **read**, and they arrive at a channel's call site only because that is where the next
        // request happened to be made. Filing a `throttled` as one channel's problem would answer a
        // provider's *stop* by walking the next four hundred channels.
        //
        // ⚠⚠ **And a missing scope is the same shape wearing a per-channel slug**. A Slack scope is granted on the
        // **token**, not on a channel, so a missing `channels:history` fails *every* channel,
        // identically, permanently — until somebody reinstalls the app. Left to the classifier's
        // per-channel `forbidden` row it would become four hundred skips and a `markIncomplete`, and
        // the read would then **complete**: `last_read_at` stamped, the card green, the Vault frozen
        // at whatever it held, for ever. That is the silently-dead sync this product exists to
        // prevent, and it is the failure `READ_WIDE_OUTCOMES`'s own header warns about — *a refusal
        // that reaches every channel is a fact about the Connection*. Wrapped, it is `fatal`: the
        // read fails, the failure timestamp is stamped, **nothing is deleted**, and the person is
        // told. The classifier's `missing_scope` → `forbidden` row keeps standing for what it was
        // written for: the browse probe, and any method added later under a genuinely per-object scope.
        const scope = slackMissingScopeOf(error);
        if (scope !== undefined) throw new SlackCorpusUnknowable(scope || "channels:history / groups:history");

        if (error instanceof SlackPagerUnbounded) { this.#session.markIncomplete(`Slack history traversal was incomplete for ${channel.id}`); continue; }
        const outcome = classifySlackError(error);
        if (READ_WIDE_OUTCOMES.includes(outcome.kind)) throw error;
        // Access to the channel is lost [`errors.ts`, `LOST_ACCESS_SLUGS`]: it names no day, so its
        // days retire, and the read keeps its permit.
        if (outcome.kind === "itemGone") { inaccessible.add(channel.id); continue; }
        this.#session.markIncomplete(`could not read the Slack channel ${channel.id}: ${outcome.reason}`);
        continue;
      }

      channelsRead += 1;
      completedScopes.push({ containerId: channel.id, fromDay: discovered?.fromDay ?? utcDayOf(floorMs), throughDay: discovered?.throughDay ?? utcDayOf(this.#nowMs) });
      for (const [date, messages] of walk.days) {
        const sourceObjectId = slackDaySourceObjectId({ channelId: channel.id, date });
        named.push({
          at: utcDayStartMs(date),
          entry: { sourceObjectId, kind: SLACK_DAY_KIND, version: "pending" },
        });
        const day = walk.dayProofs.get(date)!;
        this.#proofs.set(sourceObjectId, { digest: day.hash.digest("base64url"), fileIds: [...day.fileIds], metadata: "" });
        if (!day.truncated && !day.oversized) this.#offerLiveDay(sourceObjectId, date, messages);
        // The effective floor, accumulated as it is discovered: whichever of the two floors this
        // channel's walk actually stopped on is already in these keys, so the minimum over them is
        // **the later of the horizon floor and the curtain floor** without either being named
        // anywhere. `yyyy-mm-dd` sorts as it dates, which is the whole reason the day id is that shape.
        if (this.#oldestDayNamed === undefined || date < this.#oldestDayNamed) this.#oldestDayNamed = date;
      }
      // Every in-corpus thread is page-drained, including formerly sealed threads. No body cache.
      for (const thread of walk.threads.values()) {
        if (this.#context.boundedCensus !== undefined && Number(thread.threadTs) * 1000 < floorMs) continue;
        const sourceObjectId = slackThreadSourceObjectId({ channelId: channel.id, threadTs: thread.threadTs });
        let digest = "pending";
        let fileIds: readonly string[] = [];
        try {
          const aggregate = await this.#readReplies(channel.id, thread.threadTs, directories.names, false);
          digest = aggregate.digest;
          fileIds = aggregate.fileIds;
        } catch (error) {
          const outcome = classifySlackError(error, slackDownloadOrigin(this.#endpoints));
          if (!(error instanceof SlackPagerUnbounded) && READ_WIDE_OUTCOMES.includes(outcome.kind)) throw error;
          this.#session.markIncomplete("a Slack thread could not be fully discovered");
        }
        this.#proofs.set(sourceObjectId, { digest, fileIds, metadata: "" });
        named.push({ at: thread.at, entry: { sourceObjectId, kind: SLACK_THREAD_KIND, version: "pending" } });
      }
    }

    // ⚠⚠ **The guard is on channels *read*, never on objects *emitted***. A workspace
    // whose channels are all genuinely empty is a complete census over an empty corpus and its
    // Connection *should* hold nothing; a pass that read no channel at all has established nothing,
    // and letting it end on its own terms would hand `deleteAbsentFromConnection` a kept set of
    // nothing. The two cases are indistinguishable by the entry count alone, which is why the counter
    // exists.
    if (channelsRead === 0 && this.#context.boundedCensus === undefined) {
      this.#session.markIncomplete("this pass read no Slack channel at all, so it names no corpus");
      // Empty channel listing is authoritative guide metadata even though existing data stays protected.
      if (directories.channels.size === 0) this.#session.observeInstructionCatalog({ teamId: this.#requireTeamId(), channels: [] });
    }

    // ⚠ **The coverage date, offered once and only when this pass has one**. It is a
    // hint on the session beside `recordCursor` and `markIncomplete`, and it spends **no port slot**:
    // absence means *no such quantity exists here*, which is the true answer for every Source that
    // does not measure how far back it can see, and the true answer for a Slack pass that named no
    // day. Recomputed every pass and memoised nowhere.
    if (this.#oldestDayNamed !== undefined) this.#session.observeWatermark(this.#oldestDayNamed);

    // ⚠ **Descending by recency across the whole Connection**. Census order **is**
    // delivery order — the runtime preserves it and the body pass consumes it head-first under its
    // time budget — so a fresh Connection fills from the most recent days outward instead of from
    // whichever channel the listing happened to return first. The compound id is the tie-break, so
    // the order is total and two passes over one workspace emit in the same order.
    //
    // ⚠⚠ **Days and threads are interleaved on *one* axis, and the axis is an instant**. A day's date and a thread's last-reply time are not comparable as strings — one is a
    // `yyyy-mm-dd` and the other is `seconds.microseconds` — so each entry carries the millisecond
    // it sorts on: a day's own UTC midnight, and a thread's last reply, or its parent's instant when
    // it has none. Two collections sorted separately and concatenated would be two orders, and a
    // fresh Connection would fill every day before it fetched a single conversation.
    //
    // The sort key is carried beside the entry rather than sliced back out of the compound id: an id
    // is a Manifest address and reading a field out of one by offset is how a later id shape
    // silently changes an emission order. The compound id is the tie-break, so the ordering is total
    // and two passes over one workspace emit in the same order.
    await this.#resolveFiles();
    const facts = new Map<string, ManifestFileFacts>();
    for (let offset = 0; offset < named.length; offset += 128) {
      for (const fact of await this.#context.storedFiles?.(named.slice(offset, offset + 128).map((item) => item.entry)) ?? []) facts.set(fact.sourceObjectId, fact);
    }
    for (const item of named) {
      const proof = this.#proofs.get(item.entry.sourceObjectId)!;
      proof.metadata = slackMetadataDigest(proof.fileIds, this.#files);
      if (proof.fileIds.some((id) => this.#files.get(id)?.admission.kind === "pending")) this.#session.markIncomplete("Slack file metadata is unresolved");
      (item as { entry: CensusEntry }).entry = { ...item.entry, version: slackParentVersion(proof.digest, proof.metadata, facts.get(item.entry.sourceObjectId)?.children ?? []) };
    }

    named.sort((left, right) => right.at - left.at ||
      left.entry.sourceObjectId.localeCompare(right.entry.sourceObjectId));

    const entries = named.map((one) => one.entry);

    if (this.#context.boundedCensus !== undefined) {
      this.#context.boundedCensus.observeCatalog(included.filter((channel) => !inaccessible.has(channel.id)).map((channel) => channel.id));
      for (const scope of completedScopes) this.#context.boundedCensus.observeScope({ ...scope, parents: entries.filter((entry) => entry.sourceObjectId.startsWith(`${scope.containerId}:`)) });
    }
    if (slice !== undefined && discovered !== undefined) slice.onDiscovered(discovered);
    this.#reportOnce(directories, entries, channelsRead);
    return arrayAsAsyncIterable(entries);
  }

  /**
   * **One day, whole** — what the runtime calls for every address whose version moved, and what a
   * Device's Buffer miss reaches through the addressed `prepare` path.
   *
   * ⚠ **Everything that leaves here as a throw is wrapped in `ObjectReadFailure`**  —
   * except the missing team id, which is deliberately raised *outside* the wrapper. The wrapper says
   * only *this failure was about the object I was fetching*; a Connection with no provider account is
   * not a fact about one day, and wrapping it would turn a broken Connection into thousands of skipped
   * days and a read that reports success.
   */
  async one(ref: ObjectRef): Promise<Entity<SlackRaw>> {
    const teamId = this.#requireTeamId();
    if (ref.kind === "uploaded_file" || ref.kind === "spreadsheet_tab") return this.#fileEntity(ref, teamId);
    // Repair a retained legacy row until its complete replacement has been verified.
    if (ref.kind === SLACK_WORKSPACE_KIND) {
      if (ref.sourceObjectId !== teamId || (this.#context.instructionsCatalogMissing === false &&
        !(await this.#context.storedFiles?.([ref]) ?? []).some((file) => file.kind === ref.kind && file.sourceObjectId === ref.sourceObjectId))) {
        throw new SlackObjectIdUnreadable(ref.sourceObjectId);
      }
      return this.#rosterEntity(ref, teamId);
    }

    // ⚠ **The dispatch is on the census's own `kind` and never on the shape of the id.** Both ids
    // are `<channelId>:<tail>` and their tails are told apart by punctuation — a date carries
    // hyphens, a `ts` carries a dot — so a sniffing branch would work today and would silently route
    // an object to the wrong reader the day a third kind arrived. `kind` is one third of the
    // Manifest's routing triple and is exactly what it is for.
    try { if (decodeSlackParent(ref) === undefined) throw new Error("not a message parent"); }
    catch { throw new SlackObjectIdUnreadable(ref.sourceObjectId); }
    const thread = ref.kind === SLACK_THREAD_KIND;
    const { channelId, tail } = parseSlackObjectId(ref.sourceObjectId);
    const subject = `${thread ? "the Slack thread" : "the Slack day"} ${ref.sourceObjectId}`;

    const stored = (await this.#context.storedFiles?.([ref]))?.[0];
    const known = stored?.children ?? [];
    try {
      const directories = await this.#directoriesOnce();
      // A channel absent from the listing is gone for this read [`errors.ts`, `SlackChannelGone`]; a
      // `channel_not_found` on the history call below says the same, as `itemGone`.
      const channel = directories.channels.get(channelId);
      if (channel === undefined || !slackChannelsToRead(directories.channels, this.#context.config.selection).some((entry) => entry.id === channelId)) {
        throw new SlackChannelGone(channelId);
      }

      const placement = {
        teamId,
        workspaceName: directories.workspaceName,
        channelId,
        channelName: channel.name ?? channelId,
      };

      const cached = this.#liveDays.get(ref.sourceObjectId);
      let aggregate: SlackAggregate;
      try {
        aggregate = thread ? await this.#readReplies(channelId, tail, directories.names, true) :
          cached ? { messages: cached, digest: slackAggregateDigest(cached), fileIds: [...new Set(cached.flatMap((message) => message.fileIds))], oversized: false } :
          await this.#readOneDay(channelId, tail, directories.names);
      } catch (error) {
        if (thread && error instanceof SlackApiError && error.slug === "thread_not_found") {
          // Corroborate the refusal with complete discovery; an access error alone grants no deletion.
          const day = await this.#readOneDay(channelId, utcDayOf(slackThreadStartedMs({ threadTs: tail })), directories.names, tail);
          if (!day.requestedRootPresent) throw new ExactParentGone(ref);
        }
        if (error instanceof SlackThreadEmpty) throw new ExactParentGone(ref);
        throw error;
      }
      if (!aggregate.messages.length && !aggregate.oversized) throw new ExactParentGone(ref);
      await this.#resolveFiles();
      const named = aggregate.oversized ? undefined : this.#namedMessages(aggregate.messages, known, undefined, stored?.sourceVersion ? {
        parent: stored, teamId, workspaceName: placement.workspaceName, metadata: slackMetadataDigest(aggregate.fileIds, this.#files),
      } : undefined);
      const raw = { ...placement, messages: named ?? aggregate.messages.slice(0, 1).map(({ fileIds: _ids, ...message }) => ({ ...message, text: "" })),
        ...(aggregate.oversized || named === undefined ? { withheld: { code: "too_large" as const, detail: "Slack parent exceeds the bounded 8 MiB render limit" }, storedPath: stored?.path } : {}) };
      return thread ? threadEntityOf({ ...raw, threadTs: tail }) : dayEntityOf({ ...raw, date: tail });
    } catch (error) {
      throw new ObjectReadFailure(error, subject);
    }
  }

  #messageBytes(message: SlackCollectedMessage): number {
    return Buffer.byteLength(JSON.stringify(message));
  }

  #observeFile(wire: SlackFile): string {
    if (!wire || typeof wire !== "object" || Array.isArray(wire)) throw new SlackPagerUnbounded("Slack files", "metadata was malformed");
    try { slackFileAddress(wire.id!); } catch { throw new SlackPagerUnbounded("Slack files", "identity was malformed"); }
    // Keep only used metadata and the current bounded download handle, never an arbitrary provider object.
    const file: SlackFile = { id: wire.id, name: wire.name, mimetype: wire.mimetype, size: wire.size,
      mode: wire.mode, is_external: wire.is_external, external_type: wire.external_type, editable: wire.editable,
      filetype: wire.filetype, file_access: wire.file_access, is_hidden_by_limit: wire.is_hidden_by_limit,
      is_deleted: wire.is_deleted, is_tombstoned: wire.is_tombstoned, date_delete: wire.date_delete,
      restriction_type: wire.restriction_type, url_private_download: wire.url_private_download, url_private: wire.url_private };
    const bytes = Buffer.byteLength(JSON.stringify(file));
    if (bytes > 8192) throw new SlackPagerUnbounded("Slack files", "metadata exceeded the per-file bound");
    const snapshot = slackFileSnapshot(file, this.#endpoints);
    const authoritative = this.#authoritative.get(file.id!);
    if (authoritative) {
      const unchanged = this.#observations.get(file.id!)?.has(snapshot.signature);
      this.#files.set(file.id!, unchanged && this.#files.get(file.id!)?.admission.kind !== "pending" ? authoritative : { ...authoritative,
        admission: { kind: "pending", code: "metadata_unavailable", reason: "Slack file metadata changed after discovery" } });
      return file.id!;
    }
    const observations = this.#observations.get(file.id!) ?? new Set<string>();
    if (!observations.has(snapshot.signature)) this.#descriptorBytes += Buffer.byteLength(snapshot.signature);
    observations.add(snapshot.signature);
    if (observations.size > 32) throw new SlackPagerUnbounded("Slack files", "conflicting metadata exceeded the observation bound");
    this.#observations.set(file.id!, observations);
    const previous = this.#files.get(file.id!);
    if (previous && previous.signature !== snapshot.signature) this.#conflicts.add(file.id!);
    this.#descriptorBytes += bytes - (previous ? Buffer.byteLength(JSON.stringify(previous.file)) : 0);
    if (this.#descriptorBytes > LIVE_DAY_CACHE_BYTES) throw new SlackPagerUnbounded("Slack files", "metadata exceeded the pass bound");
    this.#files.set(file.id!, snapshot);
    return file.id!;
  }

  async #resolveFiles(): Promise<void> {
    for (const [id, snapshot] of this.#files) {
      if (snapshot.admission.kind !== "pending" && !this.#conflicts.has(id)) continue;
      if (this.#resolved.has(id)) continue;
      this.#resolved.add(id);
      try {
        const file = (await this.#api.fileInfo(id)).file;
        if (!file || file.id !== id) throw new SlackFileUnavailable();
        this.#observeFile(file);
        this.#authoritative.set(id, this.#files.get(id)!);
        this.#conflicts.delete(id);
      } catch (error) {
        const outcome = classifySlackError(error, slackDownloadOrigin(this.#endpoints));
        if (!(error instanceof SlackPagerUnbounded) && READ_WIDE_OUTCOMES.includes(outcome.kind)) throw error;
        this.#files.set(id, { ...snapshot, admission: { kind: "pending", code: "metadata_unavailable", reason: "Slack file metadata is unresolved" } });
      }
    }
    for (const id of this.#conflicts) {
      const snapshot = this.#files.get(id)!;
      this.#files.set(id, { ...snapshot, admission: { kind: "pending", code: "metadata_unavailable", reason: "Slack file observations disagree" } });
    }
  }

  /** Replies are oldest-first; digest each page and discard its provider arrays before the next GET. */
  async #readReplies(channelId: string, threadTs: string, names: SlackNames, retain: boolean): Promise<SlackAggregate> {
    const hash = createHash("sha256");
    const collected: SlackCollectedMessage[] = [];
    const fileIds = new Set<string>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let previous: string | undefined;
    let bytes = 0;
    let oversized = false;
    let pages = 0;
    do {
      this.#refuseIfAborted("reading Slack replies");
      const sent = cursor;
      {
        const page = await this.#api.conversationReplies({ channelId, threadTs, cursor });
        if (!Array.isArray(page.messages)) throw new SlackPagerUnbounded("Slack replies", "messages were absent or malformed");
        if (page.response_metadata !== undefined && (page.response_metadata === null || typeof page.response_metadata !== "object" || Array.isArray(page.response_metadata))) {
          throw new SlackPagerUnbounded("Slack replies", "pagination metadata was malformed");
        }
        for (const message of page.messages) {
          if (!validSlackTimestamp(message?.ts) || (previous !== undefined && Number(message.ts) <= Number(previous))) throw new SlackPagerUnbounded("Slack replies", "timestamps were malformed or repeated");
          if (previous === undefined && message.ts !== threadTs) throw new SlackPagerUnbounded("Slack replies", "the root was absent");
          previous = message.ts;
          const walk = emptyWalk();
          this.#collect(walk, channelId, [message], names, { pointers: false, bounded: false });
          const rendered = [...walk.days.values()][0]![0]!;
          digestSlackMessage(hash, rendered);
          for (const id of rendered.fileIds) fileIds.add(id);
          if (fileIds.size > SLACK_PARENT_FILE_LIMIT) throw new SlackPagerUnbounded("Slack replies", "attachment descriptors exceeded the bound");
          if (retain) {
            bytes += this.#messageBytes(rendered);
            oversized ||= bytes > SLACK_PARENT_TEXT_BYTES;
            if (oversized) {
              if (collected.length === 0) collected.push({ ...rendered, text: "" });
              else collected.splice(1);
              collected[0] = { ...collected[0]!, text: "" };
              if (this.#messageBytes(collected[0]) > SLACK_PARENT_TEXT_BYTES) collected[0] = { ...collected[0], author: "", fileIds: [] };
            } else collected.push(rendered);
          }
        }
        pages++;
        cursor = nextAddressedCursor({ sent, received: nextCursorOf(page), hasMore: page.has_more, pages, subject: "Slack replies", seen });
      }
    } while (cursor !== undefined);
    if (previous === undefined) throw new SlackThreadEmpty(`${channelId}:${threadTs}`);
    return { messages: collected, digest: hash.digest("base64url"), fileIds: [...fileIds], oversized };
  }

  #namedMessages(messages: readonly SlackCollectedMessage[], known: readonly ManifestRelatedFile[],
    results?: ReadonlyMap<string, NonNullable<SlackMessageRaw["files"]>[number]>,
    current?: { parent: ManifestFileFacts; teamId: string; workspaceName: string; metadata: string }): readonly SlackMessageRaw[] | undefined {
    const output: SlackMessageRaw[] = [];
    let metadataBytes = 0;
    for (const { fileIds, ...message } of messages) {
      const files: NonNullable<SlackMessageRaw["files"]>[number][] = [];
      for (const id of fileIds) {
        const snapshot = this.#files.get(id);
        const excluded = snapshot?.admission.kind === "excluded" ? { filename: snapshot.admission.name, pendingReason: snapshot.admission.reason } : undefined;
        const children = excluded || results?.has(id) ? [] : slackFileChildren(known, id);
        let canonical: readonly ManifestRelatedFile[] | undefined;
        if (current && snapshot?.admission.kind === "admitted") {
          const raw = { teamId: current.teamId, workspaceName: current.workspaceName, fileId: id, filename: slackFileName(snapshot.file, id),
            ...(snapshot.admission.extension ? { extension: snapshot.admission.extension } : {}) };
          const descriptor = slackFileDescriptorVersion(snapshot, raw);
          if (snapshot.admission.shape === "book") canonical = completedSlackBook(current.parent, current.metadata, children, descriptor, raw);
          else {
            const document = children.find((child) => child.kind === "uploaded_file" && child.sourceVersion === slackFileVersion(descriptor, undefined) &&
              child.path === slackFilePath(raw) && child.contentHash !== null && child.unretrievableCode === null);
            if (document) canonical = [document];
          }
        }
        const result = excluded ?? results?.get(id) ?? { filename: slackFileName(snapshot?.file, id),
          files: (canonical ?? children).map((child) => child.path.split("/").at(-1)!).sort(),
          ...(canonical ? {} : { pendingReason: snapshot?.admission.kind === "refused" ? snapshot.admission.reason :
            children.length ? "retained result; waiting for ordinary discovery" : "waiting for ordinary discovery" }) };
        metadataBytes += Buffer.byteLength(JSON.stringify(result));
        if (metadataBytes > SLACK_PARENT_TEXT_BYTES) return undefined;
        files.push(result);
      }
      output.push({ ...message, files });
    }
    return output;
  }

  /** Ordinary stream: one bounded file result at a time; all storage facts remain outside provider catches. */
  async *parent(parent: CensusEntry): AsyncGenerator<ParentResult<SlackRaw>> {
    const stored = (await this.#context.storedFiles?.([parent]))?.[0];
    const old = stored?.children ?? [];
    const { channelId, tail } = parseSlackObjectId(parent.sourceObjectId);
    let directories: SlackDirectories;
    let aggregate: SlackAggregate;
    try {
      directories = await this.#directoriesOnce();
      if (!directories.channels.has(channelId)) throw new SlackChannelGone(channelId);
      if (parent.kind === SLACK_THREAD_KIND) aggregate = await this.#readReplies(channelId, tail, directories.names, true);
      else {
        const cached = this.#liveDays.get(parent.sourceObjectId);
        aggregate = cached ? { messages: cached, digest: slackAggregateDigest(cached), fileIds: [...new Set(cached.flatMap((message) => message.fileIds))], oversized: false } :
          await this.#readOneDay(channelId, tail, directories.names);
        if (!aggregate.messages.length) throw new SlackDayEmpty(parent.sourceObjectId);
      }
      await this.#resolveFiles();
    } catch (error) {
      if (!(error instanceof SlackPagerUnbounded)) yield { kind: "failure", ref: parent, error };
      yield { kind: "awaiting", discoveryUnknown: true };
      return;
    }
    const placement = { teamId: this.#requireTeamId(), workspaceName: directories.workspaceName, channelId,
      channelName: directories.channels.get(channelId)!.name ?? channelId };
    const names = new Map<string, NonNullable<SlackMessageRaw["files"]>[number]>();
    let nameBytes = 0;
    let descriptorOverflow = false;
    const nameResult = (id: string, value: NonNullable<SlackMessageRaw["files"]>[number]): void => {
      const previous = names.get(id);
      nameBytes += Buffer.byteLength(JSON.stringify(value)) - (previous ? Buffer.byteLength(JSON.stringify(previous)) : 0);
      if (nameBytes > SLACK_PARENT_TEXT_BYTES) { descriptorOverflow = true; names.clear(); aggregate = { ...aggregate, oversized: true }; }
      else names.set(id, value);
    };
    const entity = (): Entity<SlackRaw> => {
      const named = aggregate.oversized ? undefined : this.#namedMessages(aggregate.messages, [], names);
      if (!aggregate.oversized && named === undefined) descriptorOverflow = true;
      const raw = { ...placement, messages: named ?? aggregate.messages.slice(0, 1).map(({ fileIds: _ids, ...message }) => ({ ...message, text: "" })),
        ...(aggregate.oversized || named === undefined ? { withheld: { code: "too_large" as const, detail: "Slack parent exceeds the bounded 8 MiB render limit" }, storedPath: stored?.path } : {}) };
      return parent.kind === SLACK_THREAD_KIND ? threadEntityOf({ ...raw, threadTs: tail }) : dayEntityOf({ ...raw, date: tail });
    };
    yield { kind: "entity", entity: entity(), version: null };
    const metadata = slackMetadataDigest(aggregate.fileIds, this.#files);
    const proof = this.#proofs.get(parent.sourceObjectId);
    let ready = proof !== undefined && proof.digest === aggregate.digest && proof.metadata === metadata;
    let complete = true;
    const emitted = new Set<string>();
    const membership = (child: ObjectRef): ParentResult<SlackRaw>[] => {
      const key = JSON.stringify([child.sourceObjectId, child.kind]);
      if (emitted.has(key)) return [];
      emitted.add(key);
      return [{ kind: "membership", parent, child }];
    };
    for (const fileId of aggregate.fileIds) {
      if (descriptorOverflow) break;
      const snapshot = this.#files.get(fileId)!;
      const relevant = slackFileChildren(old, fileId);
      const ref = { sourceObjectId: slackFileAddress(fileId), kind: "uploaded_file" };
      const addressed = (await this.#context.storedFiles?.([ref]))?.[0];
      if (addressed && !relevant.some((child) => child.kind === ref.kind && child.sourceObjectId === ref.sourceObjectId)) relevant.push(addressed);
      const filename = slackFileName(snapshot.file, fileId);
      const admission = snapshot.admission;
      if (admission.kind === "excluded") {
        const observe = async (artifacts: readonly ObjectRef[]): Promise<void> => this.#context.observeFileExclusion?.({
          file: { sourceObjectId: fileId, name: admission.name, mime: admission.mime }, artifacts, proof: snapshot.file });
        for (let offset = 0; offset < Math.max(relevant.length, 1); offset += 128) {
          await observe(relevant.slice(offset, offset + 128).map(({ sourceObjectId, kind }) => ({ sourceObjectId, kind })));
        }
        // A frozen owner may retain older sheets absent from this parent's current child set.
        if (this.#context.observeFileExclusion && this.#context.storedFilePage) {
          let after: string | undefined;
          do {
            const page = await this.#context.storedFilePage({ prefix: `${ref.sourceObjectId}.`, kinds: ["spreadsheet_tab"], limit: 128, after });
            const exact = slackFileChildren(page.files, fileId).filter((file) => !relevant.some((child) => child.sourceObjectId === file.sourceObjectId && child.kind === file.kind));
            if (exact.length) await observe(exact.map(({ sourceObjectId, kind }) => ({ sourceObjectId, kind })));
            after = page.next;
          } while (after !== undefined);
        }
        continue;
      }
      const extension = slackTextAttachmentExtension({ name: filename, mime: typeof snapshot.file.mimetype === "string" ? snapshot.file.mimetype : "" });
      const raw = { teamId: placement.teamId, workspaceName: placement.workspaceName, fileId, filename,
        ...(extension ? { extension } : {}) };
      const descriptor = slackFileDescriptorVersion(snapshot, raw);
      if (admission.kind !== "admitted") {
        nameResult(fileId, { filename, files: relevant.map((child) => child.path.split("/").at(-1)!), pendingReason: admission.reason });
        for (const child of relevant) for (const event of membership(child)) yield event;
        if (admission.kind === "pending" || converterAccepts({ name: filename, mime: snapshot.file.mimetype ?? "" }) === "book" || relevant.some((child) => child.kind === "spreadsheet_tab")) { complete = false; ready = false; }
        else {
          nameResult(fileId, { filename, files: relevant.length ? relevant.map((child) => child.path.split("/").at(-1)!) : [slackFileLeaf(raw)], pendingReason: admission.reason });
          for (const child of relevant.length ? relevant : [ref]) {
            yield { kind: "entity", entity: slackFileEntity({ ...raw, ...("path" in child ? { storedPath: child.path } : {}), content: { code: admission.code === "too_large" ? "too_large" : "refused_by_source", detail: admission.reason } }), version: slackFileVersion(descriptor, undefined) };
            for (const event of membership(child)) yield event;
          }
        }
        continue;
      }
      const version = slackFileVersion(descriptor, undefined);
      const document = relevant.find((child) => child.kind === "uploaded_file" && child.sourceVersion === version &&
        child.path === slackFilePath(raw) && (child.contentHash !== null || child.unretrievableCode !== null));
      const book = admission.shape === "book" ? completedSlackBook(stored, metadata, relevant, descriptor, raw) : undefined;
      const reuse = admission.shape === "document" ? (document ? [document] : undefined) : book;
      if (reuse) {
        nameResult(fileId, { filename, files: reuse.map((child) => child.path.split("/").at(-1)!).sort(),
          ...(document?.unretrievableCode ? { pendingReason: document.unretrievableCode } : {}) });
        for (const child of reuse) for (const event of membership(child)) yield event;
        continue;
      }
      // Initial parent and each yielded artifact/membership are runtime checkpoints.
      let converted;
      try {
        converted = await convertSlackFile(this.#session, this.#converter, admission);
        if (admission.shape === "document" ? converted.artifacts.length !== 1 || converted.artifacts[0]?.key !== "" || converted.artifacts[0]?.ext !== (admission.extension ?? "md") :
          converted.artifacts.some((artifact) => artifact.ext !== "csv") || new Set(converted.artifacts.map((artifact) => artifact.key)).size !== converted.artifacts.length) {
          throw new SlackFileUnavailable("Converted file output kind is unavailable");
        }
      }
      catch (error) {
        const outcome = classifySlackError(error, slackDownloadOrigin(this.#endpoints));
        nameResult(fileId, { filename, files: relevant.map((child) => child.path.split("/").at(-1)!), pendingReason: outcome.reason });
        if (outcome.kind === "unretrievable" && admission.shape === "document" &&
          (error instanceof ConverterRefused || error instanceof SlackFileUnavailable)) {
          if (!relevant.length) nameResult(fileId, { filename, files: [slackFileLeaf(raw)], pendingReason: outcome.reason });
          yield { kind: "entity", entity: slackFileEntity({ ...raw, ...(relevant.find((child) => child.kind === "uploaded_file") ? { storedPath: relevant.find((child) => child.kind === "uploaded_file")!.path } : {}), content: { code: outcome.code, detail: outcome.reason } }), version };
          for (const event of membership(ref)) yield event;
        } else {
          yield { kind: "failure", ref, error };
          ready = false;
        }
        if (admission.shape === "book") complete = false;
        for (const child of relevant) for (const event of membership(child)) yield event;
        continue;
      }
      const keys = converted.artifacts.map((artifact) => artifact.key);
      const refs = converted.artifacts.map((artifact) => ({ sourceObjectId: slackFileAddress(fileId, admission.shape === "book" ? artifact.key : undefined), kind: admission.shape === "book" ? "spreadsheet_tab" : "uploaded_file" }));
      for (let offset = 0; offset < refs.length; offset += 128) {
        for (const fact of await this.#context.storedFiles?.(refs.slice(offset, offset + 128)) ?? []) {
          if (!relevant.some((child) => child.sourceObjectId === fact.sourceObjectId && child.kind === fact.kind)) relevant.push(fact);
        }
      }
      const leaves: string[] = [];
      for (const artifact of converted.artifacts) {
        const childRaw: SlackFileRaw = { ...raw, ...(admission.shape === "book" ? { key: artifact.key, sheetTitle: artifact.title } : {}), content: artifact.text };
        const child = { sourceObjectId: slackFileAddress(fileId, childRaw.key), kind: childRaw.key === undefined ? "uploaded_file" : "spreadsheet_tab" };
        const childVersion = slackFileVersion(descriptor, childRaw.key, keys, childRaw.key === undefined ? undefined : slackFileLeaf(childRaw));
        const previous = relevant.find((fact) => fact.sourceObjectId === child.sourceObjectId && fact.kind === child.kind &&
          fact.sourceVersion === childVersion && fact.path === slackFilePath(childRaw) && fact.contentHash !== null && fact.unretrievableCode === null);
        if (!previous) yield { kind: "entity", entity: slackFileEntity(childRaw), version: childVersion };
        for (const event of membership(child)) yield event;
        leaves.push(slackFileLeaf(childRaw));
      }
      nameResult(fileId, { filename, files: leaves.sort() });
    }
    if (aggregate.fileIds.length) yield { kind: "entity", entity: entity(), version: null };
    if (!complete || descriptorOverflow) { yield { kind: "awaiting", discoveryUnknown: true }; return; }
    yield { kind: "complete", parent, settlement: ready ? { version: parent.version } : null };
  }

  async #fileEntity(ref: ObjectRef, teamId: string): Promise<Entity<SlackRaw>> {
    const address = parseSlackFileAddress(ref.sourceObjectId, ref.kind);
    // Manifest loader failures must bypass the provider catch/classifier.
    const stored = (await this.#context.storedFiles?.([ref]))?.find((fact) => fact.sourceObjectId === ref.sourceObjectId && fact.kind === ref.kind);
    let raw: Omit<SlackFileRaw, "content"> = { teamId, workspaceName: teamId, fileId: address.fileId,
      filename: address.fileId, ...(address.key === undefined ? {} : { key: address.key }) };
    const entity = (content: SlackFileRaw["content"]): Entity<SlackRaw> => ({
      stableId: providerObjectId(slackFileAddress(address.fileId, address.key)), sourceType: SLACK_SOURCE_TYPE,
      title: raw.filename, kind: ref.kind, contentAt: undefined, breadcrumbs: [], sourceUrl: undefined,
      body: undefined, raw: { ...raw, content },
    });
    try {
      const file = (await this.#api.fileInfo(address.fileId)).file;
      if (!file || file.id !== address.fileId) throw new SlackFileUnavailable();
      raw = { ...raw, filename: typeof file.name === "string" && file.name ? file.name : address.fileId };
      const extension = slackTextAttachmentExtension({ name: raw.filename, mime: typeof file.mimetype === "string" ? file.mimetype : "" });
      if (extension) raw = { ...raw, extension };
      const admission = requireSlackFile(admitSlackFile(file, this.#endpoints));
      if ((address.key === undefined ? "document" : "book") !== admission.shape) throw new SlackFileUnavailable("Slack file output kind changed");
      const identity = await this.#api.authTest();
      raw = { ...raw, workspaceName: identity.team?.trim() || teamId };
      const result = await convertSlackFile(this.#session, this.#converter, admission);
      const artifact = result.artifacts.find((one) => one.key === (address.key ?? "") && one.ext === (address.key === undefined ? admission.extension ?? "md" : "csv"));
      if (!artifact) throw new SlackFileUnavailable("Requested converted artifact is unavailable");
      raw = { ...raw, sheetTitle: artifact.title, ...(stored ? { storedPath: stored.path } : {}) };
      return entity(artifact.text);
    } catch (error) {
      const outcome = classifySlackError(error, slackDownloadOrigin(this.#endpoints));
      if (outcome.kind === "unretrievable" && (stored || address.key === undefined)) {
        if (stored) raw = { ...raw, storedPath: stored.path };
        return entity({ code: outcome.code, detail: outcome.reason });
      }
      throw new ObjectReadFailure(error, "the requested Slack uploaded file");
    }
  }

  /**
   * **The roster, fetched — and the fetch is the channel listing walk and nothing else**.
   *
   * A cold read of this object costs `auth.test` plus the listing drain: one call each on a small
   * workspace, and on a large one still the cheapest object this Source has. It reads
   * {@link SlackRead.#corpusOnce} rather than {@link SlackRead.#directoriesOnce} because there is no
   * mention anywhere in its bytes for the people and user-group directories to resolve.
   *
   * ⚠ **Nothing is asserted about the listing being non-empty.** A workspace whose listing came back
   * with no channels is a roster with no rows, which is a true statement about a workspace the token
   * can see nothing in — where a day with no messages is *not an object at all*. The two are
   * different questions and only one of them is about a file that would otherwise be a lie.
   *
   * The wrapper is `ObjectReadFailure` for every other object's reason: a listing that fails costs
   * this one object, the runtime skips it, and the next pass tries again.
   */
  async #rosterEntity(ref: ObjectRef, teamId: string): Promise<Entity<SlackWorkspaceRaw>> {
    try {
      const corpus = await this.#corpusOnce();
      return workspaceEntityOf({
        teamId,
        workspaceName: corpus.workspaceName,
        channels: slackRosterRows(corpus.channels),
      });
    } catch (error) {
      throw new ObjectReadFailure(error, `the Slack workspace roster ${ref.sourceObjectId}`);
    }
  }

  /**
   * **`auth.test`, then the three directories** — swept once at the head of the pass.
   *
   * Memoised on the promise rather than on its value, so two concurrent addressed reads inside one
   * session share one sweep instead of racing to build two. **Never persisted and never refreshed
   * mid-pass**: a stored map would be a second source of truth for values the digest depends on, and
   * the day it and a sweep disagreed is the day we would ship exactly the silent staleness this whole
   * design forbids. It is also zero edits to the runtime.
   *
   * ⚠⚠ **A truncated listing throws, and that is the one door out of this file that kills the
   * census**. Nothing here catches it: a listing that stopped early is a corpus we
   * cannot claim to have seen, and a census over a guessed corpus is a deletion permit over a guess.
   */
  #directoriesOnce(): Promise<SlackDirectories> {
    this.#directories ??= this.#sweepDirectories();
    return this.#directories;
  }

  /**
   * **`auth.test` and the listing, and nothing else** — what the roster needs and all it needs.
   *
   * Memoised on its own promise for {@link SlackRead.#directoriesOnce}'s reason, and awaited *by*
   * that method, so the identity call and the listing walk happen once per session however the two
   * are reached and in whichever order.
   */
  #corpusOnce(): Promise<SlackCorpus> {
    this.#corpus ??= this.#sweepCorpus();
    return this.#corpus;
  }

  /**
   * **The identity and the corpus, in the order that fails cheapest**.
   *
   * The channel listing goes **before** the two decoration sweeps {@link SlackRead.#sweepDirectories}
   * adds, which are roughly 25 calls on a five-thousand-person workspace: it is the corpus, it is the
   * one sweep that can declare the pass unknowable, and a pass that is going to die should die before
   * it spends.
   */
  async #sweepCorpus(): Promise<SlackCorpus> {
    this.#refuseIfAborted("asking Slack which workspace this token reads");
    const identity = await this.#api.authTest();

    const channels = await this.#sweepChannels();
    // Only the fully drained listing may replace durable guide metadata; ordinary reads already pay it.
    this.#session.observeInstructionCatalog({ teamId: this.#requireTeamId(), channels: slackRosterRows(channels) });
    return {
      teamId: this.#requireTeamId(),
      workspaceName: identity.team?.trim() || this.#requireTeamId(),
      channels,
    };
  }

  /**
   * **The corpus, then the two decoration sweeps**.
   *
   * ⚠⚠ **A sweep that cannot finish throws before the first census entry.** `census` yields nothing
   * until every channel has landed, so a throw in here reaches the runtime with `census` unset, the
   * deletion permit unearned and **nothing deleted** — and the read simply fails. The alternative was
   * `markIncomplete`, which withholds the permit but lets the walk continue, and continuing *is* the
   * flap: one transient failure on the user directory would re-render a whole workspace as raw ids,
   * and the next pass would re-render it back. A corpus-sized flap, twice, on a blip.
   *
   * ⚠ **`fetchObject` pays this too, and that is deliberate**: a cold addressed read on a
   * large workspace spends the whole sweep — roughly 26 calls — before it reads its day. An object
   * whose read *fails* is retried; an object rendered from ids is a wrong file the version calls
   * current.
   *
   * ⚠ **The roster is the one addressed read that does not pay it**. It renders channel
   * names and ids and no message text, so there is no mention in it for a directory to resolve — it
   * reads {@link SlackRead.#corpusOnce} and stops there, which is what makes a cold single-object read
   * of it the channel listing walk alone.
   */
  async #sweepDirectories(): Promise<SlackDirectories> {
    const corpus = await this.#corpusOnce();
    const channels = corpus.channels;
    const degraded: string[] = [];
    const users = await this.#decorationSweep("users:read", degraded, () => this.#sweepUsers());
    const usergroups = await this.#decorationSweep("usergroups:read", degraded, () => this.#sweepUsergroups());

    return {
      ...corpus,
      names: new SlackNames({
        users,
        // ⚠ **The channel directory is the listing the census already makes**, not a fourth call:
        // `<#C0123>` resolves out of the same rows that decide what exists, so a mention and the
        // corpus can never disagree about a channel's name inside one pass.
        channels: new Map([...channels].map(([id, channel]) => [id, channel.name ?? ""])),
        usergroups,
      }),
      degraded,
    };
  }

  /**
   * **The corpus, drained** — and the one sweep whose missing scope is not a decoration.
   *
   * ⚠⚠ A missing `channels:read` / `groups:read` is wrapped into {@link SlackCorpusUnknowable}
   * **here, before it can be classified**. The classifier's own row answers
   * `missing_scope` with `forbidden`, which is right for a per-channel refusal and catastrophic for
   * this one: `forbidden` on the listing would let the pass carry on to a census over whatever
   * subset came back, which is a deletion permit over a guess. Wrapping is what keeps that row
   * defensible everywhere else in `errors.ts`.
   */
  async #sweepChannels(): Promise<ReadonlyMap<string, SlackConversation>> {
    const channels = new Map<string, SlackConversation>();
    const seen = new Set<string>();
    let pages = 0;
    let cursor: string | undefined;
    try {
      do {
        this.#refuseIfAborted("listing the workspace's channels");
        const page = await this.#api.listConversations({ cursor });
        if (!Array.isArray(page.channels) || page.channels.some((channel) => !channel || typeof channel.id !== "string" || channel.id.length === 0)) throw new SlackPagerUnbounded("Slack channels", "channels were absent or malformed");
        for (const channel of page.channels) channels.set(channel.id, channel);
        const sent = cursor;
        cursor = nextCursorOf(page);
        if (cursor === undefined && page.has_more === true) throw new SlackPagerUnbounded("Slack channels", "has_more carried no cursor");
        if (cursor !== undefined && (cursor === sent || seen.has(cursor) || ++pages >= ADDRESSED_PAGE_CEILING)) throw new SlackPagerUnbounded("Slack channels", "pagination did not complete");
        if (cursor !== undefined) seen.add(cursor);
      } while (cursor !== undefined);
    } catch (error) {
      const scope = slackMissingScopeOf(error);
      if (scope === undefined) throw error;
      throw new SlackCorpusUnknowable(scope || "channels:read / groups:read");
    }
    return channels;
  }

  /**
   * ⚠⚠ **The one exception to *a sweep that cannot finish throws*: a permanently missing scope
   * degrades**.
   *
   * A missing scope is not a failure that a retry can cure — it fails identically for ever until
   * somebody reinstalls the app — so treating it like a transient one would mean **a Connection
   * installed before `usergroups:read` was requested reads nothing, for ever**. It is caught here,
   * the directory stays empty, its ids render raw, and the misses are counted. **It never reaches the
   * classifier**, which is what the `missing_scope` → `forbidden` row in `errors.ts` depends on.
   *
   * **A degraded render is not a version input beyond the bytes it produces**: the raw id is what the
   * file says, so the file's own digest covers it, and the corpus re-renders exactly **once** when
   * the scope is finally granted — the permitted over-report, flipping in the direction of becoming
   * correct.
   *
   * ⚠ **Every other failure still throws**, including a throttle on the user directory. The
   * narrowness is the safety: this arm is a scope diagnostic and nothing else.
   */
  async #decorationSweep(
    scope: string,
    degraded: string[],
    sweep: () => Promise<Map<string, string>>,
  ): Promise<Map<string, string>> {
    try {
      return await sweep();
    } catch (error) {
      if (slackMissingScopeOf(error) === undefined) throw error;
      degraded.push(scope);
      return new Map();
    }
  }

  /** The people directory, drained at 200 a page — id to the one string the name chain answers. */
  async #sweepUsers(): Promise<Map<string, string>> {
    const users = new Map<string, string>();
    let cursor: string | undefined;
    do {
      this.#refuseIfAborted("sweeping the workspace's people");
      const page = await this.#api.listUsers({ cursor });
      for (const member of page.members ?? []) {
        const name = slackUserName(member);
        // A member with no id is not a shape Slack produces, and one whose whole chain is blank is a
        // miss rather than an empty name — both are simply absent from the map, which is the one
        // place *unresolvable* is expressed.
        if (member.id !== undefined && name !== undefined) users.set(member.id, name);
      }
      cursor = nextCursorOf(page);
    } while (cursor !== undefined);
    return users;
  }

  /** The user-group directory — **one call, disabled groups included** [`slack-api.ts`]. */
  async #sweepUsergroups(): Promise<Map<string, string>> {
    this.#refuseIfAborted("sweeping the workspace's user groups");
    const page = await this.#api.listUsergroups();
    const usergroups = new Map<string, string>();
    for (const group of page.usergroups ?? []) {
      if (group.id !== undefined && group.handle !== undefined) usergroups.set(group.id, group.handle);
    }
    return usergroups;
  }

  /**
   * **One channel's history, bounded below by the horizon floor, grouped into UTC days.**
   *
   * Slack's empty/absent next cursor proves exhaustion only when has_more is not true.
   * Repeated/missing pagination and the page ceiling are unknown traversal, so their guards
   * run before the two-page curtain check. A healthy pager with two
   * consecutive pages that advance no further back ends walled off: its oldest partial day
   * is omitted, while the remaining complete days retain the deletion permit.
   *
   * ## ⚠⚠ Why the limited flag is *read* and is *not* in the predicate
   *
   *  `is_limited` is the discriminator between a curtained channel and an empty one, and
   * it is read off the **envelope** — which is why {@link SlackHistoryEnvelope} is what the client
   * returns — and tested for **exact equality with `true`**, never for the truthiness of a
   * possibly-absent field, so that *"this field does not exist"* and *"the curtain is not down"* stay
   * two different answers.
   *
   * But it does not gate the terminator, because **the evidence for it is the thinnest in this
   * design**: one documented sentence, written in the retired ten-thousand-message language, sitting
   * beside a per-message field, absent from Slack's own generated response types, and absent from all
   * 52 live captures. If it never fires, the terminator simply **drops its first condition** — two
   * consecutive empty pages that advance no further back — and the ending is still walled off and
   * still complete. A predicate that required the flag would, on that day, page a curtained channel
   * for ever against a provider that keeps handing back cursors past the curtain *(the prototype
   * measured exactly that)*. So the flag is counted for the operator's line and the loop bound holds
   * without it.
   *
   * ## The floor, and the one day it costs
   *
   * **The walk is bounded below by the *configured* floor, always** — never by an observed curtain
   * floor, which is discovered *during* the walk and memoised nowhere. When a walk ends walled off,
   * **the oldest UTC day it reached is not named**: Slack stopped serving somewhere inside it, so the
   * day is partial, and a partial day rendered whole is a file that quietly loses its early messages.
   * The channel's floor is therefore the next whole day above it. **Accepted loss**: on a fresh
   * Connection the oldest visible day is dropped the first time it is seen — one day per channel,
   * once, and the curtain takes it for real a day later.
   */
  async #walkChannel(channelId: string, floorMs: number, names: SlackNames, latest?: string): Promise<SlackChannelWalk> {
    const walk = emptyWalk();
    const floor = slackDayWindow(floorMs);
    let cursor: string | undefined;
    /** The oldest instant this walk has reached, in Slack's own `ts` seconds. */
    let deepest: number | undefined;
    /** Consecutive pages that took the walk no further back than it already reached. Stored nowhere. */
    let stalledPages = 0;
    let walledOff = false;
    let pages = 0;
    const seen = new Set<string>();

    while (true) {
      this.#refuseIfAborted(`reading the history of the Slack channel ${channelId}`);
      const sent = cursor;
      const page: SlackHistoryEnvelope = await this.#api.conversationHistory({
        channelId,
        oldest: floor.oldest,
        latest,
        cursor,
      });
      if (!Array.isArray(page.messages)) throw new SlackPagerUnbounded("Slack history", "messages were absent or malformed");
      const messages = page.messages;
      if (messages.some((message) => !validSlackTimestamp(message?.ts) || Number(message.ts) < Number(floor.oldest) || (latest !== undefined && Number(message.ts) > Number(latest)))) throw new SlackPagerUnbounded("Slack history", "messages were outside the requested interval");
      pages++;
      this.#collect(walk, channelId, messages, names);

      // ⚠ **Exact equality with `true`** — see this method's own comment. Counted for the read's one
      // log line and read by nothing else; it is not a condition of the terminator below.
      if (page.is_limited === true) this.#curtainedPages += 1;

      // ⚠ **The counter is over *the walk not moving*, not over the page being empty**, and the two
      // differ in exactly one shape. **Any page carrying a message resets it**  — Slack
      // pages strictly newest-first, so a page with a message in it always takes the walk further
      // back — and the counter is per channel, per pass, and stored nowhere. A page whose messages
      // all lack a usable timestamp is *not* carrying a message the walk can place (a timestamp **is**
      // a message's identifier — see {@link SlackRead.#collect}), and reading that as a reset is how a
      // loop bound stops bounding: this walk's whole job past the curtain is to notice that it is no
      // longer going anywhere.
      const reached = oldestTimestampOf(messages);
      const advanced = reached !== undefined && (deepest === undefined || reached < deepest);
      if (advanced) deepest = reached;
      stalledPages = advanced ? 0 : stalledPages + 1;

      cursor = nextCursorOf(page);
      // 1. Slack's own terminator, checked first so that a last page which is also empty ends the
      //    walk *exhausted* — its oldest day is whole and stays named.
      if (cursor === undefined) { if (page.has_more === true) throw new SlackPagerUnbounded("Slack history", "has_more carried no cursor"); break; }
      // A broken pager cannot prove a curtain, even when two pages made no progress.
      if (cursor === sent || seen.has(cursor) || pages >= ADDRESSED_PAGE_CEILING) throw new SlackPagerUnbounded("Slack history", "pagination did not complete");
      if (stalledPages >= 2) {
        walledOff = true;
        break;
      }
      seen.add(cursor);
    }

    // The partial day at the bottom of a walled-off walk. Dropped rather than named, so that no
    // Manifest row promises a day Slack served half of — and so that the channel's floor is a whole
    // UTC day, which is what makes the census floor and the horizon floor comparable at all.
    if (walledOff) {
      walk.providerLimited = true;
      this.#channelsWalledOff += 1;
      const oldestDay = [...walk.days.keys()].sort()[0];
      if (oldestDay !== undefined) {
        walk.days.delete(oldestDay);
        for (const [key, thread] of walk.threads) if (utcDayOf(Number(thread.threadTs) * 1000) === oldestDay) walk.threads.delete(key);
      }
    }

    sortedOldestFirst(walk.days);
    return walk;
  }

  /**
   * One UTC day of one channel, re-read whole — the addressed path's only provider call.
   *
   * ⚠ **The drain is bounded**, and by two things rather than by Slack's goodwill; see
   * {@link nextAddressedCursor} for what each of them is worth.
   */
  async #readOneDay(channelId: string, date: string, names: SlackNames, requestedRoot?: string): Promise<SlackAggregate & { requestedRootPresent: boolean }> {
    const window = slackDayWindow(utcDayStartMs(date));
    const walk = emptyWalk();
    const subject = `the Slack day ${channelId}:${date}`;
    let cursor: string | undefined;
    let pages = 0;
    let requestedRootPresent = false;
    const seen = new Set<string>();

    do {
      this.#refuseIfAborted(`re-reading ${date} in the Slack channel ${channelId}`);
      const sent = cursor;
      const page = await this.#api.conversationHistory({
        channelId,
        oldest: window.oldest,
        latest: window.latest,
        cursor,
      });
      // ⚠ The day's own messages get their pointers; the threads this collects are a by-product of
      // sharing one renderer and are discarded with the walk. A thread is named by the **census**,
      // off the census's own pages, and never off an addressed read of some day it happens to start in.
      if (!Array.isArray(page.messages)) throw new SlackPagerUnbounded(subject, "messages were absent or malformed");
      if (page.response_metadata !== undefined && (page.response_metadata === null || typeof page.response_metadata !== "object" || Array.isArray(page.response_metadata))) {
        throw new SlackPagerUnbounded(subject, "pagination metadata was malformed");
      }
      if (page.messages.some((message) => !validSlackTimestamp(message?.ts) || utcDayOf(Number(message.ts) * 1000) !== date)) {
        throw new SlackPagerUnbounded(subject, "a message was outside the requested day");
      }
      requestedRootPresent ||= page.messages.some((message) => message.ts === requestedRoot);
      this.#collect(walk, channelId, page.messages, names);
      pages += 1;
      cursor = nextAddressedCursor({ sent, received: nextCursorOf(page), pages, subject, hasMore: page.has_more, seen });
    } while (cursor !== undefined);

    // The window is the day, so every message the call returned belongs to this date by construction —
    // and reading the bucket back through the same grouping is what keeps that true rather than
    // assumed. A message whose `ts` is unusable is dropped by `#collect` and is the one way this can
    // come back short.
    const proof = walk.dayProofs.get(date);
    return { messages: sortedOldestFirst(walk.days).get(date) ?? [], digest: proof?.hash.digest("base64url") ?? "",
      fileIds: [...proof?.fileIds ?? []], oversized: proof?.oversized ?? false, requestedRootPresent };
  }

  /**
   * Groups one page's messages into their UTC days, rendering each as the digest will see it — and,
   * when the caller is the census walk, names the threads on the same pass.
   *
   * ⚠ **Both kinds come out of one traversal**. Rendering is the expensive part
   * of a census — the whole mention scan, the block walk and the attachment ladder, per message —
   * and a second pass to find the parents would pay it twice for a fact that is already on the page.
   */
  #collect(
    walk: SlackChannelWalk,
    channelId: string,
    messages: readonly SlackMessage[],
    names: SlackNames,
    options: { readonly pointers?: boolean; readonly bounded?: boolean } = {},
  ): void {
    const pointers = options.pointers ?? true;
    for (const message of messages) {
      if (!message || typeof message !== "object" || Array.isArray(message)) throw new SlackPagerUnbounded("Slack messages", "a message was malformed");
      const ts = message.ts;
      // ⚠ **No message is filtered out of the corpus**: Slack's subtype list is open, four
      // administrative-looking subtypes carry authored content, and joins and leaves stay. The only
      // rejection here is a message with no usable timestamp, which is not a message Slack produces —
      // a timestamp *is* a message's identifier — and which has nowhere to be placed if it arrives.
      //
      // ⚠ **An unrecognised message shape lands in the day** for the same reason: *duplicating a
      // message is recoverable, losing one is not.* A message whose thread fields are a shape nobody
      // has seen is an ordinary message here and is rendered like one.
      if (!validSlackTimestamp(ts) || (message.thread_ts !== undefined && !validSlackTimestamp(message.thread_ts))) throw new SlackPagerUnbounded("Slack messages", "a timestamp was malformed");
      if (walk.previousTs !== undefined && Number(ts) >= Number(walk.previousTs)) throw new SlackPagerUnbounded("Slack history", "timestamps were malformed or repeated");
      walk.previousTs = ts;
      const date = utcDayOf(Math.floor(Number(ts)) * 1000);
      const held = walk.days.get(date);
      // **The pointer is the thread's address**, on a parent and on a broadcast and on nothing else
      // — never a rendered path, and never a count. `thread_ts` is the marker for both: it equals
      // `ts` on a parent and names an *older* parent on a broadcast, which is why a broadcast's
      // pointer may reach into an earlier month.
      const thread = pointers ? message.thread_ts : undefined;
      if (message.files !== undefined && !Array.isArray(message.files)) throw new SlackPagerUnbounded("Slack messages", "file metadata was malformed");
      const fileIds = [...new Set((message.files ?? []).map((file) => this.#observeFile(file)))];
      const rendered: SlackCollectedMessage = {
        fileIds,
        ts,
        author: renderAuthor(message, names),
        text: renderMessageText({ ...message, files: undefined }, names),
        // The compact one-line shape, decided here because `raw` carries decisions and not subtypes.
        system: isSlackSystemMessage(message),
        ...(thread === undefined ? {} : { thread: `${channelId}:${thread}` }),
      };
      let proof = walk.dayProofs.get(date);
      if (!proof) { proof = { hash: createHash("sha256"), fileIds: new Set(), bytes: 0, oversized: false, truncated: false }; walk.dayProofs.set(date, proof); }
      digestSlackMessage(proof.hash, rendered);
      for (const id of fileIds) proof.fileIds.add(id);
      if (proof.fileIds.size > SLACK_PARENT_FILE_LIMIT) throw new SlackPagerUnbounded("Slack messages", "attachment descriptors exceeded the bound");
      const bytes = this.#messageBytes(rendered);
      proof.bytes += bytes;
      const wasOversized = proof.oversized;
      proof.oversized ||= proof.bytes > SLACK_PARENT_TEXT_BYTES;
      const retain = options.bounded === false || (!proof.oversized && walk.renderBytes + bytes <= SLACK_PARENT_TEXT_BYTES);
      proof.truncated ||= !retain;
      if (retain) {
        walk.renderBytes += bytes;
        if (held === undefined) walk.days.set(date, [rendered]); else held.push(rendered);
      } else if (held === undefined) {
        let placeholder = { ...rendered, text: "" };
        const remaining = SLACK_PARENT_TEXT_BYTES - walk.renderBytes;
        if (this.#messageBytes(placeholder) > remaining) placeholder = { ...placeholder, author: "", fileIds: [] };
        const placeholderBytes = this.#messageBytes(placeholder);
        // The day proof keeps its digest/file identities even when no render bytes remain.
        walk.days.set(date, placeholderBytes <= remaining ? [placeholder] : []);
        if (placeholderBytes <= remaining) walk.renderBytes += placeholderBytes;
      }
      if (options.bounded !== false && proof.oversized && !wasOversized && held?.length) {
        const previousBytes = held.reduce((sum, message) => sum + this.#messageBytes(message), 0);
        held.splice(1);
        held[0] = { ...held[0]!, text: "" };
        walk.renderBytes += this.#messageBytes(held[0]) - previousBytes;
      }

      // ⚠ **Only a parent becomes a thread.** A broadcast names one and does not create one: if its
      // parent is inside the horizon the walk meets the parent too, and if it is not, **a thread
      // whose parent has fallen outside the horizon is not followed** — the horizon working, not
      // data loss.
      if (pointers && message.thread_ts === ts) this.#sightThread(walk, message, rendered);
    }
  }

  /** History identifies roots and their ordering instant; replies, never counters, prove content. */
  #sightThread(walk: SlackChannelWalk, message: SlackMessage, parent: SlackMessageRaw): void {
    const replyCount = typeof message.reply_count === "number" ? message.reply_count : undefined;
    const latestReply =
      message.latest_reply !== undefined && Number.isFinite(Number(message.latest_reply))
        ? message.latest_reply
        : undefined;
    if (replyCount === undefined || latestReply === undefined) this.#threadSignaturesAbsent += 1;

    const lastActivityMs = Math.floor(Number(latestReply ?? parent.ts)) * 1000;
    walk.threads.set(parent.ts, { threadTs: parent.ts, at: lastActivityMs });
  }

  /** Offers today/yesterday to the live cache; older days and a full cache are both declined silently. */
  #offerLiveDay(sourceObjectId: string, date: string, messages: readonly SlackCollectedMessage[]): void {
    if (!this.#isLive(date)) return;
    const bytes = messages.reduce(
      (total, message) => total + Buffer.byteLength(message.ts) + Buffer.byteLength(message.author) + Buffer.byteLength(message.text) + Buffer.byteLength(JSON.stringify(message.fileIds)),
      0,
    );
    if (this.#liveDayBytes + bytes > LIVE_DAY_CACHE_BYTES) return;
    this.#liveDayBytes += bytes;
    this.#liveDays.set(sourceObjectId, messages);
  }

  /** Today and yesterday, UTC, against the one sampled clock — see {@link SlackRead.#liveDays}. */
  #isLive(date: string): boolean {
    return date === utcDayOf(this.#nowMs) || date === utcDayOf(this.#nowMs - 86_400_000);
  }

  /**
   * ⚠⚠ **One line for the whole read, and never a warning per object**.
   *
   * Two of the numbers on it are the operator-facing half of decisions made elsewhere, and both are
   * **counts rather than events** on purpose: a degraded directory and a provider-side regression are
   * *rates*, and a line per affected object would bury the thing it is reporting.
   *
   * - **How many ids this pass rendered raw.** A permanently missing decoration scope makes every
   *   lookup in one directory miss, which is the degraded render working as designed; a handful of
   *   misses on a healthy pass is departed members and Slack Connect guests. What separates the two
   *   is the degraded list beside it, which names the scope.
   * - **How often history omitted a thread ordering signature.** Discovery still drains replies;
   *   absence falls back to the root instant for ordering rather than certifying quiet content.
   * - ⚠ **Where the archive reaches back to, and how the walks ended**  — the date
   *   the card is written from, beside the two numbers that say what produced it. It is the only
   *   place `is_limited` is reported at all, and the pair is the diagnostic: see
   *   {@link SlackRead.#curtainedPages}.
   *
   * It is emitted from the census and from nowhere else. An addressed `fetchObject` renders too and
   * moves the same counters, but a line per repaired object is exactly the per-object warning this
   * rule exists to refuse.
   */
  #reportOnce(directories: SlackDirectories, named: readonly CensusEntry[], channelsRead: number): void {
    const threads = named.filter((entry) => entry.kind === SLACK_THREAD_KIND).length;
    const days = named.length - threads;
    const degraded =
      directories.degraded.length === 0
        ? ""
        : ` — the token is missing ${directories.degraded.join(" and ")}, so that directory is empty for this pass ` +
          "and its ids render raw until the scope is granted";
    // ⚠ **The floor is stated as a date and never as a diagnosis**, here as much as on the card: this
    // line says where the archive reaches back to and how the walks ended, and it does not say why.
    // We cannot read the workspace's plan — `team.info` needs a scope this install does not request —
    // and an operator line that guessed at one would be the same wrong claim, one surface along.
    const floor =
      this.#oldestDayNamed === undefined
        ? "; it named no day, so it reports no floor"
        : `; the oldest day it named anywhere is ${this.#oldestDayNamed}, on ${this.#channelsWalledOff} ` +
          `walled-off channel(s) and ${this.#curtainedPages} page(s) that said history was limited`;
    logger.log(
      `connection ${this.#context.connectionId}: the Slack census named ${days} day(s), ${threads} thread(s) ` +
        `across ${channelsRead} channel(s); ${directories.names.misses} id(s) rendered raw, ` +
        `${this.#threadSignaturesAbsent} message(s) carried no thread signature${floor}${degraded}`,
    );
  }

  /**
   * ⚠⚠ **An aborted walk is a *throw*, never an early return.**
   *
   * A census's truncation is caught by **absence**, and a census that returned short is
   * indistinguishable from one that walked the whole workspace — so the runtime would construct a
   * census over a prefix and hand `deleteAbsentFromConnection` a kept set missing every channel past
   * the one we stopped on.
   */
  #refuseIfAborted(what: string): void {
    if (this.#session.signal.aborted) {
      throw new SourceReadAborted({ kind: "fatal", reason: `the read was cancelled while ${what}` });
    }
  }

  /**
   * **The Connection's team id, or the read fails**.
   *
   * It is `connections.provider_account_id` as `providerAccount` bound it, handed over on the
   * `ExtractorContext` — the stored answer and never a fresh one, so an addressed read builds the same
   * path the census that named the object would have.
   *
   * ⚠ **Absent is a failed read and never a default.** The column is nullable until the account is
   * bound, so `undefined` is honest rather than a hole — but a Source whose *path* needs it has
   * exactly two moves and one of them is permanent: **a refused read costs a pulse; a made-up path
   * segment costs a person's folder layout for good.**
   */
  #requireTeamId(): string {
    const teamId = this.#context.providerAccountId;
    if (teamId === undefined || teamId.trim().length === 0) {
      throw new SlackWorkspaceUnknown(this.#context.connectionId);
    }
    return teamId;
  }
}

/**
 * **The compound id taken apart** — `<channelId>:<yyyy-mm-dd>` or `<channelId>:<threadTs>`.
 *
 * Split on the **last** colon: a Slack channel id carries none, and neither a date nor a `ts`
 * carries one, so for every id this Source produces the two readings agree — and the last-colon rule
 * is the one that stays correct if a provider id ever grows one.
 *
 * ⚠ **It does not say which kind it just read, and it must not start.** The two tails are
 * distinguishable by eye — hyphens against a dot — and a parser that guessed would be a second
 * authority on a routing decision `ObjectRef.kind` already carries. This function answers *where the
 * channel ends*; the caller already knows what it asked for.
 */
export function parseSlackObjectId(sourceObjectId: string): { readonly channelId: string; readonly tail: string } {
  const separator = sourceObjectId.lastIndexOf(":");
  if (separator <= 0) throw new SlackObjectIdUnreadable(sourceObjectId);
  return { channelId: sourceObjectId.slice(0, separator), tail: sourceObjectId.slice(separator + 1) };
}

/**
 * **The Entity, field by field**.
 *
 * - `stableId` is the **compound id**, because one Slack channel yields one Vault object per day and
 *   a bare channel id would name four hundred of them.
 * - `contentAt` is the day's own UTC midnight — the instant the `<yyyy>/<mm>` buckets are taken from,
 *   so the file and its path cannot disagree about which month it is in.
 * - `breadcrumbs` is the single chain `EntityCore` asks for: workspace → channel → this day.
 * - ⚠ `body` is **`undefined`.** `EntityCore.body` is *"for Sources whose object is prose"*, and a day
 *   is a **composition** of N messages rather than one. Never Slack's canonical archive permalink, which embeds the
 *   **mutable** workspace domain [`paths.ts`, `slackChannelUrl`].
 */
function dayEntityOf(raw: SlackDayRaw): Entity<SlackDayRaw> {
  const sourceObjectId = slackDaySourceObjectId(raw);
  return {
    stableId: providerObjectId(sourceObjectId),
    sourceType: SLACK_SOURCE_TYPE,
    // `title` never reaches the Manifest  and never reaches this Source's leaf either,
    // which is the id alone — so it is the heading's own sentence and nothing rests on it.
    title: `${raw.date} · ${raw.channelId}`,
    kind: SLACK_DAY_KIND,
    contentAt: new Date(utcDayStartMs(raw.date)),
    breadcrumbs: [raw.workspaceName, raw.channelName],
    sourceUrl: slackChannelUrl(raw.teamId, raw.channelId),
    body: undefined,
    raw,
  };
}

/**
 * **A thread's Entity** — {@link dayEntityOf} with three fields that differ, each for its own reason.
 *
 * - ⚠ `contentAt` is the **parent's** instant and not the last reply's, because it is the same
 *   instant `threads/<yyyy>/<mm>` buckets on: a thread that dated itself by its newest reply would
 *   move directory every time somebody answered it.
 * - `title` is the clipped first line — the one string the leaf, the front matter and the heading
 *   all take, so it is the honest thing to put here too even though `title` reaches no Manifest.
 * - `sourceUrl` is the thread form: a query string, built from ids only [`paths.ts`,
 *   `slackThreadUrl`].
 *
 * `body` stays `undefined` for the day's reason, one step further along: a thread is a composition
 * of N messages *and* of its own parent, which makes it even less one piece of prose than a day is.
 */
function threadEntityOf(raw: SlackThreadRaw): Entity<SlackThreadRaw> {
  const sourceObjectId = slackThreadSourceObjectId(raw);
  return {
    stableId: providerObjectId(sourceObjectId),
    sourceType: SLACK_SOURCE_TYPE,
    title: slackThreadTitle(raw),
    kind: SLACK_THREAD_KIND,
    contentAt: new Date(slackThreadStartedMs(raw)),
    breadcrumbs: [raw.workspaceName, raw.channelName],
    sourceUrl: slackThreadUrl(raw.teamId, raw.channelId, raw.threadTs),
    body: undefined,
    raw,
  };
}

/**
 * **The roster's Entity** — {@link dayEntityOf} with four fields that differ.
 *
 * - `stableId` is the **bare team id**, the only id on this Source that is not compound: there is one
 *   roster per Connection, so there is nothing for a second half to disambiguate.
 * - ⚠ `contentAt` is **`undefined`**, and that is the honest answer rather than a hole. The other two
 *   kinds date themselves because their path buckets on a month; the roster's path has no month
 *   bucket, and the pass's own clock would be *when we read it*, which is the one thing `contentAt`
 *   is documented not to be. A date here would also be the coverage date arriving by the back door.
 * - `breadcrumbs` is the workspace alone — this object sits under no channel, which is exactly what
 *   makes it the file that can explain them all.
 * - `title` is the heading's own sentence, the id and not the workspace's name, for
 *   `normalizer.ts`'s reason. Nothing rests on it: `title` reaches no Manifest and this leaf is fixed.
 *
 * `body` stays `undefined` for the day's reason. The roster genuinely *is* prose, but it is prose the
 * Normalizer composes from the channel rows plus its own fixed text.
 */
function workspaceEntityOf(raw: SlackWorkspaceRaw): Entity<SlackWorkspaceRaw> {
  return {
    stableId: providerObjectId(raw.teamId),
    sourceType: SLACK_SOURCE_TYPE,
    title: `Slack · ${raw.teamId}`,
    kind: SLACK_WORKSPACE_KIND,
    contentAt: undefined,
    breadcrumbs: [raw.workspaceName],
    sourceUrl: slackWorkspaceUrl(raw.teamId),
    body: undefined,
    raw,
  };
}

/** An array as the bare `AsyncIterable` a census returns — never a `Resumable`, see `CensusExtractor`. */
function arrayAsAsyncIterable(entries: readonly CensusEntry[]): AsyncIterable<CensusEntry> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const entry of entries) yield entry;
    },
  };
}

/**
 * Thrown when a read needs the Connection's team id and the column is null. **Read-wide on purpose**:
 * it is raised outside `ObjectReadFailure`, so `classifySlackError` answers `fatal` and the read stops
 * instead of filing one skip per day.
 */
export class SlackWorkspaceUnknown extends Error {
  constructor(connectionId: string) {
    super(
      `connection ${connectionId} has no provider account id, so this read cannot say which workspace it is ` +
        "reading — a Slack path is rooted at slack/<workspace>__<team id>/ and a read may not invent one",
    );
    this.name = "SlackWorkspaceUnknown";
  }
}

/** Thrown when an addressed read is handed something that is not a `<channelId>:<tail>`. */
export class SlackObjectIdUnreadable extends Error {
  constructor(sourceObjectId: string) {
    super(
      `the Slack object id ${JSON.stringify(sourceObjectId)} is not a <channel id>:<yyyy-mm-dd> or a ` +
        "<channel id>:<thread ts>",
    );
    this.name = "SlackObjectIdUnreadable";
  }
}

/**
 * **Thrown when an addressed read's pagination will not end** — see {@link nextAddressedCursor}.
 *
 * It is raised **inside** `ObjectReadFailure`, deliberately: this is a statement about the one
 * object being fetched and not about the Connection, so it costs one skipped day or thread and the
 * next pass tries again. The census walk's own equivalent is `markIncomplete`, which withholds the
 * deletion permit instead — the difference is that a census is *looking* for the end of history
 * while an addressed read already knows what it asked for.
 */
export { SlackPagerUnbounded } from "./errors.js";

/**
 * **The slot: two methods, `census` and `fetchObject`** — because the declaration is
 * `{ kind: "census" }`, there is no `enumerate` and the type refuses one [`source-plugin.ts`].
 *
 * ⚠ **The `WeakMap` is keyed on the `SourceSession`, which is exactly one read's scope.** The runtime
 * builds one session per attempt and hands it to the census and to every `fetchObject` of that
 * attempt, so this is *"the state of the read I am inside"* with no lifetime of its own to leak: the
 * clock, the swept directories and the live-day cache all die with the session, and a retry gets a
 * fresh one — which it must, because a retried census re-samples the clock and re-walks from the top.
 * Two Connections never meet, because they never share a session.
 *
 * The `endpoints` and `now` parameters are what make this Source drivable without a live workspace: a
 * read path that has never executed is the thing this build refuses to ship, and **the horizon floor
 * and the day boundary are both functions of one clock** — so a clock nailed to `Date.now` would make
 * the horizon a branch no test could reach.
 */
export function slackExtractor(
  endpoints: SlackEndpoints,
  now: (() => number) | undefined,
  converter?: Converter,
): CensusExtractor<SlackConfig, SlackRaw> {
  const reads = new WeakMap<SourceSession, SlackRead>();

  const readFor = (session: SourceSession, context: ExtractorContext<SlackConfig>): SlackRead => {
    const existing = reads.get(session);
    if (existing !== undefined) return existing;
    const created = new SlackRead(session, endpoints, context, now?.() ?? context.nowMs ?? Date.now(), converter);
    reads.set(session, created);
    return created;
  };

  return {
    verifyFileExclusion: (observation) => {
      const file = observation.proof as SlackFile | undefined;
      if (!file || file.id !== observation.file.sourceObjectId) return false;
      const admission = admitSlackFile(file, endpoints);
      return admission.kind === "excluded" && admission.name === observation.file.name && admission.mime === observation.file.mime &&
        observation.artifacts.every((ref) => parseSlackFileAddress(ref.sourceObjectId, ref.kind).fileId === file.id);
    },
    census: (session: SourceSession, context: ExtractorContext<SlackConfig>) => readFor(session, context).census(),

    fetchParent: (session, context, parent) => readFor(session, context).parent(parent),

    fetchObject: (session: SourceSession, context: ExtractorContext<SlackConfig>, ref: ObjectRef) =>
      readFor(session, context).one(ref),
  };
}

function validSlackTimestamp(ts: unknown): ts is string {
  return typeof ts === "string" && /^\d{1,13}\.\d{6}$/.test(ts) && Number.isFinite(new Date(Number(ts) * 1000).getTime());
}
function slackFileEntity(raw: SlackFileRaw): Entity<SlackRaw> {
  return { stableId: providerObjectId(slackFileAddress(raw.fileId, raw.key)), sourceType: SLACK_SOURCE_TYPE,
    kind: raw.key === undefined ? "uploaded_file" : "spreadsheet_tab", title: raw.filename,
    contentAt: undefined, breadcrumbs: [], sourceUrl: undefined, body: undefined, raw };
}
