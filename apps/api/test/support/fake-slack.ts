import { type Server, createServer } from "node:http";
import type {
  SlackAttachment,
  SlackBlock,
  SlackBlockElement,
  SlackEndpoints,
  SlackFile,
} from "../../src/modules/ingestion/sources/slack/slack-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A Slack workspace, in memory** — what the Slack plugin's read path is actually driven through, in
 * the shape `fake-gmail.ts` and `fake-drive.ts` establish.
 *
 * ⚠ **Read this before trusting a green run.** This is not Slack, and nothing here proves that
 * `slack.com` behaves the way it does. What it *is* proof of, because the plugin under test does the
 * real work against it:
 *
 * - ⚠⚠ **A failure arrives as an HTTP `200` with `{"ok": false}`.** That is the fact this whole
 *   Source's error handling turns on: `transport.ts` only throws at `status >= 300`, so **nothing
 *   above the Slack client can see a Slack failure at all**. A fake that answered a `4xx` would let a
 *   plugin that never checked `ok` pass every test and then read `{"ok":false}.channels` as an empty
 *   listing on the first real workspace — a complete census over an empty corpus, and a Vault deleted.
 * - ⚠⚠ **`conversations.list` and `conversations.history` terminate differently, and both terminators
 *   are here**. The listing's last page
 *   carries `response_metadata.next_cursor` as the **empty string**; the history method's last page
 *   **omits `response_metadata` entirely**. A fake that ended both the same way would excuse a drain
 *   that reads `page.response_metadata.next_cursor` — which throws on a healthy last page.
 * - ⚠⚠ **Each method meters its own bucket, and each carries its own retry hint** — history and
 *   replies always `10`, the listing always `30` *(measured; 627 of 627 throttles carried one)*.
 *   Without this the whole blast-radius argument for eight budget lanes is untested: **one bucket
 *   would pass**, and the defect it hides is that a `conversations.replies` throttle stops the census
 *   from *listing*, and a census that cannot list earns no deletion permit.
 * - **`types` is honoured rather than ignored.** Slack's default is `public_channel` **alone**
 *   *(measured: the destructive default is real)*, and this fake reproduces it: a listing that did not
 *   spell out `private_channel` gets no private channels back, with no error and no hint. That is what
 *   makes the plugin's explicit parameters an assertion rather than a habit — inheriting the default
 *   would silently retire every private channel's archive.
 * - **An empty window answers `ok: true` with zero messages** *(measured, both shapes)* — a window
 *   before the workspace existed and a single empty UTC day inside it. Never an error, which is what
 *   makes *a day with no messages is not an object* a rule the walk can implement.
 * - **A deleted message is simply absent.** No tombstone, no `deleted` flag: the day's digest moves
 *   because the bytes moved, which is the only signal this design has and the only one it needs.
 *   ⚠ **True of an ordinary message and of a reply, and false of a thread parent whose replies
 *   survive** — see the thread behaviours below, where the exception is served.
 *
 * ## ⚠ What it cannot prove, and this list is the point of the header
 *
 * **Slack's real pagination edges** past the two terminators above; **its real meter** (a drained
 * bucket gives about ten calls before refusing, no header says the bucket is low, and a concurrent
 * neighbour on the same app makes the meter look about twenty times tighter than it is); **the
 * free-plan curtain** under the ninety-day regime — {@link FakeSlack.curtain} serves the *assumption*
 * (the flag on the envelope, an age rather than a count, and a pager that never stops), and nothing
 * about that assumption is measured: whether `is_limited` fires at all, whether it rides on the
 * envelope or on a message, and what pagination really does past the curtain are all open, which is
 * why {@link FakeSlack.curtainWithoutTheFlag} exists beside it; **whether an archived *private*
 * channel stays listed for a former member**, which is the
 * difference between archiving and removal and therefore between keeping an archive and destroying
 * it; and **anything at all about a workspace with more than one person in it** — the joined-versus-
 * visible ratio, channel-name uniqueness, and whether a user id survives a reinstall. Those are the
 * live checks in the spec's Further Notes and no fake settles them.
 *
 * ⚠ **They are not merely unproved. whether an archived *private* channel stays
 * listed (if it does not, the absence rule destroys an archive at the moment it became immutable),
 * and the joined-versus-visible ratio (if it comes back badly, the repair is **a different default,
 * not a better sentence**). A green run of `integration/slack.suite.ts` (the `slack-part-*` files) says nothing about either.
 *
 * ## ⚠⚠ Four thread behaviours, and each one exists because the obvious fake would hide a bug
 *
 * - ⚠⚠ **The signature appears only after the first reply.** A parent is a nine-key ordinary
 *   message until somebody answers, and then it gains `thread_ts`, `reply_count` and `latest_reply`
 *   *(measured)*. A fake that stamped the marker at post time would make *a thread exists only once
 *   somebody answers* untestable and would census a thread per message.
 * - ⚠⚠ **`reply_count` decrements and `latest_reply` rolls *backwards*** when a reply is deleted
 *   *(measured: 2 → 1, and the instant moved down to the survivor's)*. This is the point of the
 *   whole fixture: **a fake whose signature only ever grows makes an ordering comparison pass, and
 *   the ordering comparison is the bug.** Both are computed from the live message set here, so
 *   neither can be forgotten.
 * - ⚠⚠ **A deleted *reply* is simply absent; a deleted *parent with surviving replies* leaves a
 *   transient tombstone** — `subtype: tombstone`, `USLACKBOT`, hidden, the fixed text *"This message
 *   was deleted."*, keeping its signature — **which vanishes with the last reply**, after which the
 *   thread answers `thread_not_found` *(measured)*. So an object can appear and disappear again,
 *   which is a path nothing else in this fake reaches.
 * - ⚠⚠ **A history page never carries a threaded reply except a broadcast.** If it did, the entire
 *   reason threads cost a second method would disappear and a census that read replies off history
 *   would pass here and cost 100 000 calls a pass against Slack.
 *
 * ## ⚠ Three mutators exist because a *scenario* needed them, not because a shape did
 *
 * {@link FakeSlack.editMessage}, {@link FakeSlack.archiveChannel} and {@link FakeSlack.renameMember}
 * were added for the end-to-end suite, and each stands for an **event a
 * workspace has** rather than for a response shape: a message edited long after it was posted, a
 * channel archived rather than deleted, and a person who changed their display name. Every one of
 * them could have been faked by tearing the fixture down and rebuilding it, and every such rebuild
 * would have proved the *rebuild* — that a second read of a different workspace produces different
 * files — instead of the thing under test, which is that **one** workspace changing under a reader
 * moves exactly the files it should. They serve the same rows the reads above serve; nothing about
 * them is a second code path.
 *
 * ⚠ {@link FakeSlack.withholdThreadSignature} is the fifth, and it is the regression rather than the
 * behaviour: the two fields are **undocumented on the history response**, so the whole economy of
 * this Source rests on Slack continuing to send them. Withheld, every thread must look like drift.
 *
 * ## ⚠⚠ Two behaviours around `blocks`, and each one exists to keep a rule reachable
 *
 * - **Every block envelope gets a fresh `block_id` on every read** *(measured: 20 of 20 app-posted
 *   messages returned a different one on three reads seconds apart, with no edits)*. It is the
 *   forbidden *input belonging to this read rather than to the object*, live in the payload we already
 *   fetch — so a fake that served a stable id would let a renderer start using one and still look
 *   correct, right up until every pass became a full re-fetch of the corpus.
 * - ⚠ **A blocks-only post gets a `text` the fake synthesises**, space-joining the block texts with no
 *   newlines *(measured: all six such posts came back with a populated `text`; Slack builds it)*. Or
 *   the ladder's equality suppression — **the commonest bot shape in the world** — never fires in a
 *   test, and the corpus would render every app post twice.
 *
 * ## ⚠⚠ The two directories are here, and so is the one failure that must **not** kill a pass
 *
 * `users.list` and `usergroups.list` arrive with name resolution (27), and two of their behaviours
 * are the point rather than the plumbing:
 *
 * - **The users listing terminates with `next_cursor: ""`, present rather than omitted**
 *   *(measured)* — the opposite of the history method one function above it. A drain written as
 *   `while ("next_cursor" in metadata)` spins for ever against the real Slack and against this.
 * - ⚠⚠ **{@link FakeSlack.denyScope} refuses one method *permanently*, the way a missing scope
 *   really does** — an HTTP `200` carrying `missing_scope`, the exact scope in `needed`, the whole
 *   granted set in `provided`, and `x-accepted-oauth-scopes` on the response *(measured, verbatim)*.
 *   It is not {@link FakeSlack.failNext}: a queued one-shot failure would let a plugin that treats a
 *   missing scope as transient pass, and the defect that hides is a Connection installed before
 *   `usergroups:read` was requested reading **nothing, for ever**.
 */

/**
 * ⚠ **A new one every call** — five of Slack's own base64-ish characters, which is what a real
 * `block_id` looks like. See the header: it is regenerated per *response*, not per edit.
 */
function randomBlockId(): string {
  return Math.random().toString(36).slice(2, 7);
}

/** One channel, as `conversations.list` returns it. */
export interface FakeSlackChannel {
  readonly id: string;
  readonly name: string;
  /** Returned only to a listing that spelled out `private_channel` — see the header. */
  readonly isPrivate?: boolean;
  readonly isArchived?: boolean;
  /** The rename trail, free on the listing row and read by the roster. */
  readonly previousNames?: readonly string[];
  /** Answers `not_in_channel` on `conversations.history` while still appearing in the listing. */
  readonly unreadable?: boolean;
  /**
   * ⚠ **Per-user state on a user token, served so that its refusal is testable.** `last_read` is
   * numerically equal to the channel's last activity and **moves when the token's owner opens Slack in
   * their own client** *(measured)* — so a version that read it would rewrite a person's whole archive
   * because that person looked at it. Same for `is_locked` and `subscribed`.
   */
  readonly perUserState?: { readonly last_read?: string; readonly is_locked?: boolean; readonly subscribed?: boolean };
}

/** One message. `ts` is Slack's own `seconds.microseconds`, and it is the message's identifier. */
export interface FakeSlackMessage {
  readonly channelId: string;
  /** `seconds.microseconds`. Given explicitly, always: a message's instant is what a test is pinning. */
  readonly ts: string;
  readonly user?: string;
  readonly botId?: string;
  readonly username?: string;
  /**
   * ⚠ **Leave it out on a post that carries blocks** and the fake **synthesises** one, exactly as
   * Slack does. See {@link synthesiseText}: that is what makes the ladder's first suppression — the
   * commonest bot shape in the world — reachable from a test at all.
   */
  readonly text?: string;
  readonly subtype?: string;
  readonly appId?: string;
  readonly blocks?: readonly SlackBlock[];
  readonly attachments?: readonly SlackAttachment[];
  readonly files?: readonly SlackFile[];
  /**
   * ⚠ **A reply: the parent's `ts`.** The parent gains its signature the moment the first one of
   * these exists and loses it again when the last one goes, exactly as Slack does — nothing has to
   * be stamped on the parent by hand, which is what makes *the count decrements* impossible to
   * forget.
   */
  readonly threadTs?: string;
  /**
   * ⚠ **A reply the author asked to also show in the channel.** It is the **only** kind of reply a
   * `conversations.history` page carries, it counts towards the parent's `reply_count`, and the same
   * `ts` comes back from both methods *(measured)*.
   */
  readonly broadcast?: boolean;
  /**
   * ⚠ **Slack's edit marker, served so that its *refusal* as a version input is testable.** Slack sets
   * it from its own automatic language detection as well as from people, and nothing documents that it
   * is always set — so a version keyed on it would both over-report and, worse, under-report. A fake
   * that never served it would let a plugin start reading it and still look correct.
   */
  readonly edited?: { readonly user: string; readonly ts: string };
}

/**
 * One member of the workspace, as `users.list` returns it.
 *
 * ⚠ **`name` is served even though nothing may read it**, and that is the assertion: Slack documents
 * it as *"Don't use this"*, the prototype's chain ended on it, and a fake that omitted it would make
 * *we refuse this field* untestable. Same for the `_normalized` variants, which are the same values
 * with non-Latin characters filtered out, and for `deleted`, which a Source that read it would use to
 * rewrite every file a departing colleague ever appeared in.
 */
export interface FakeSlackMember {
  readonly id: string;
  /** The refused field. Present on every member, read by nothing. */
  readonly name?: string;
  readonly realName?: string;
  readonly profileRealName?: string;
  /** ⚠ Empty on the only human in the live workspace *(measured)*, which is why the chain has rungs. */
  readonly displayName?: string;
  readonly deleted?: boolean;
}

/** One user group. `handle` arrives **without** its `@` — Slack puts the sigil in the label instead. */
export interface FakeSlackUsergroup {
  readonly id: string;
  readonly handle: string;
  /** Returned only to a call that asked for disabled groups — a disbanded group is still mentioned. */
  readonly isDisabled?: boolean;
}

/** One queued refusal, served once and then forgotten — enough to prove a retry actually retries. */
export interface FakeSlackFailure {
  /** Slack's own error slug, in an HTTP `200` body. See the header for why the status is `200`. */
  readonly slug: string;
  /** Only refuse this method. Absent means the next call of any kind. */
  readonly whenMethodIs?: string;
  /** Only refuse a call naming this channel. */
  readonly whenChannelIs?: string;
}

export interface FakeSlack {
  readonly endpoints: SlackEndpoints;
  readonly host: string;
  readonly downloadHost: string;
  readonly downloads: { path: string; authorization: string | undefined }[];
  addFile(file: SlackFile & { id: string }, bytes: Uint8Array, status?: number, headers?: Record<string, string>): SlackFile;
  /**
   * Every method and query the fake answered, so a test can assert what was **not** sent — that
   * `types` and `exclude_archived` were spelled out, that `limit` was never omitted, that a day's
   * re-read carried both six-decimal bounds and `inclusive=true`.
   */
  readonly requests: string[];

  /** `auth.test`'s four answers. `botId` set is what refuses the token at the `providerAccount` slot. */
  teamId: string;
  teamName: string;
  userId: string;
  botId: string | undefined;
  /**
   * ⚠ **The fourth answer is not in the body**: the granted set rides `auth.test`'s `X-OAuth-Scopes`
   * header, and the connect path's pre-check is its only reader. Set it
   * short to stand in for an install made from an older manifest — the failure that costs a
   * Connection everything and that the pre-check exists to catch on the connect screen instead.
   */
  grantedScopes: string;

  /** Caps a listing page below whatever `limit` asked for, so pagination is exercised rather than assumed. */
  listPageSize: number;
  /** The same for the users listing, which is the one drain whose terminator is an *empty* cursor. */
  usersPageSize: number;
  /** The same for a history page. The plugin asks for 999, which for any fixture is one page. */
  historyPageSize: number;

  addChannel(channel: FakeSlackChannel): void;
  /** The rename that splits one channel's archive across two directories. */
  renameChannel(channelId: string, name: string): void;
  /** A channel that has left the listing — deleted, or a private one its member was removed from. */
  removeChannel(channelId: string): void;
  /**
   * ⚠⚠ **Archived, which is the opposite of removed**. The channel keeps its row in
   * `conversations.list` — `exclude_archived` defaults to `false` at Slack and the plugin spells it
   * out anyway — so nothing about the corpus changed and nothing may be retired. It is the moment a
   * channel becomes immutable and interesting, and it is exactly the moment a listing filtered the
   * other way would destroy its archive.
   */
  archiveChannel(channelId: string): void;

  addMember(member: FakeSlackMember): void;
  /**
   * ⚠ **A person changed their display name**, which is a change to the **directory** and to no
   * message anywhere. Nothing at Slack moves: no `ts`, no `edited`, no page. It is the
   * author-as-*rendered* term of the day version that has to notice, which is the whole reason that
   * term is in the tuple.
   */
  renameMember(userId: string, displayName: string): void;
  addUsergroup(usergroup: FakeSlackUsergroup): void;

  /**
   * ⚠⚠ **Refuses one method for ever with `missing_scope`** — the permanent failure, not a queued
   * one. See this file's header for what a one-shot failure would let pass.
   */
  denyScope(method: string, scope: string): void;

  post(message: FakeSlackMessage): void;
  /**
   * ⚠ **Edited at Slack: the text changes and `edited` appears, and *nothing else moves*.** The `ts`
   * is the message's identity and does not change, no page boundary moves, and the day is not
   * re-listed. So the only thing that can carry an edit to a reader is the day's digest over the
   * rendered text — which is why {@link FakeSlackMessage.edited} is served here **beside** the
   * change rather than instead of it: a version keyed on `edited.ts` would pass this fixture and
   * still be wrong, because Slack sets that marker from its own language detection too.
   */
  editMessage(channelId: string, ts: string, text: string): void;
  setMessageFiles(channelId: string, ts: string, files: readonly SlackFile[]): void;
  rewriteResponse(method: string, rewrite?: (body: Record<string, unknown>, params: URLSearchParams) => Record<string, unknown> | Promise<Record<string, unknown>>): void;
  /**
   * Deleted at Slack — **and the answer depends on what still points at the `ts`** *(measured)*.
   *
   * An ordinary message and an ordinary reply are simply absent, with no tombstone and no flag: the
   * day's digest moves because the bytes moved. A **parent whose replies survive** is different —
   * it stays in history as a tombstone, keeping its reply count and last-reply time, so the thread
   * stays an object. Delete the last surviving reply and the tombstone goes with it.
   */
  deleteMessage(channelId: string, ts: string): void;

  /**
   * ⚠⚠ **The regression the whole economy of this Source rests on not happening**: the thread
   * signature is undocumented on `conversations.history` and rides there as an incidental
   * behaviour. With this set, parents in this channel keep their `thread_ts` and lose
   * `reply_count` and `latest_reply` — which must read as **drift**, not as *nothing changed*, and
   * must show up on the read's log line as a cost.
   */
  withholdThreadSignature(channelId: string): void;

  /**
   * ⚠⚠ **The free-plan curtain, as far as anything can serve it**.
   *
   * From `beforeTs` down, this channel behaves like a workspace over its plan's limit: the messages
   * are **hidden rather than deleted**, every page of a window that reaches below the curtain carries
   * `is_limited: true`, and — this is the half that matters — **pagination does not stop**. Slack
   * keeps handing back a fresh cursor past the curtain *(the prototype measured exactly that)*, so a
   * walk with no terminator of its own pages for ever against a provider that is behaving normally.
   *
   * ⚠ **None of this is measured.** Nothing in the 52 live captures was behind a curtain, `is_limited`
   * is absent from Slack's own generated response types, and the documented sentence behind it is
   * written in the retired ten-thousand-message language. So this is the design's *assumption*, made
   * executable: it proves the walk terminates and names its floor correctly **given** that shape, and
   * it proves nothing whatever about Slack. {@link FakeSlack.curtainWithoutTheFlag} serves the same
   * shape with the flag withheld, which is the degradation the design has to survive.
   */
  curtain(channelId: string, beforeTs: string): void;
  /** The same curtain with `is_limited` never sent — the case where the documented flag is a myth. */
  curtainWithoutTheFlag(channelId: string, beforeTs: string): void;

  /**
   * ⚠ **A pager that hands back the cursor it was just sent** — the provider-side defect the walk's
   * third terminator exists for, and one the real Slack has never been seen to do *(measured: a clean
   * 31-page walk never repeated a cursor)*. Every page of this channel answers the same cursor, so a
   * walk with no guard of its own re-reads page one for ever.
   *
   * ⚠ It applies to **all three** message reads — the census walk, a day's re-read and a thread's —
   * because the two addressed ones have no terminator to fall back on and would otherwise loop for
   * ever against a provider behaving badly rather than maliciously.
   */
  repeatTheCursor(channelId: string): void;

  /**
   * **Meters one method's bucket**: the next `allowance` calls to it succeed and every call after that
   * answers `429` with **that method's own** retry hint. Buckets never refill — a test that wanted
   * refill would be testing the runtime's pause, which `request-budget.ts` already owns.
   */
  meter(method: string, allowance: number): void;
  /** How many `429`s this method has served. */
  throttles(method: string): number;

  failNext(failure: FakeSlackFailure): void;
  close(): Promise<void>;
}

/**
 * ⚠ **`Retry-After` is a per-method *constant*, not a time-to-refill** *(measured: history and replies
 * always 10, the listing always 30, while the method answers again within 200–800 ms)*.
 *
 * The values are here rather than in a test because they are a fact about Slack, and because the whole
 * point of metering per method is that the three differ. Everything not measured takes the largest of
 * them: an unmeasured lane that waits too long is slow, and one that waits too little is a `429` storm.
 */
const RETRY_AFTER_SECONDS: Readonly<Record<string, number>> = {
  "conversations.history": 10,
  "conversations.replies": 10,
  "conversations.list": 30,
};

const DEFAULT_RETRY_AFTER_SECONDS = 30;

/**
 * The whole granted set, echoed back in a `missing_scope` body's `provided` *(measured: one failed
 * call is a complete scope diagnostic, naming both what was needed and everything that was granted)*.
 */
const GRANTED_SCOPES = "channels:history,channels:read,groups:history,groups:read,users:read,usergroups:read,files:read";

interface StoredChannel {
  readonly id: string;
  name: string;
  readonly isPrivate: boolean;
  /** ⚠ Mutable: archiving is an **event**, and the point is that it is not a removal. */
  isArchived: boolean;
  previousNames: string[];
  readonly unreadable: boolean;
  perUserState: Record<string, unknown>;
}

interface StoredMessage {
  readonly channelId: string;
  readonly ts: string;
  readonly user: string | undefined;
  readonly botId: string | undefined;
  readonly username: string | undefined;
  /** ⚠ Mutable, because an edit is a change to this field and to nothing else — see {@link FakeSlack.editMessage}. */
  text: string | undefined;
  readonly subtype: string | undefined;
  readonly appId: string | undefined;
  readonly blocks: readonly SlackBlock[] | undefined;
  readonly attachments: readonly SlackAttachment[] | undefined;
  files: readonly SlackFile[] | undefined;
  /** ⚠ Mutable for the same reason as `text`, and served **beside** it so its refusal stays testable. */
  edited: { readonly user: string; readonly ts: string } | undefined;
  readonly threadTs: string | undefined;
  readonly broadcast: boolean;
  /** ⚠ Mutable, and the only mutable field here: a tombstone is a *state* a parent passes through. */
  tombstoned: boolean;
}

/** The fixed English sentence Slack puts in a tombstone's `text` *(measured, verbatim)*. */
const TOMBSTONE_TEXT = "This message was deleted.";

export async function startFakeSlack(): Promise<FakeSlack> {
  const files = new Map<string, { file: SlackFile; bytes: Uint8Array; status: number; headers: Record<string, string> }>();
  const downloads: { path: string; authorization: string | undefined }[] = [];
  const channels = new Map<string, StoredChannel>();
  const messages: StoredMessage[] = [];
  const members: FakeSlackMember[] = [];
  const usergroups: FakeSlackUsergroup[] = [];
  /** Method → the scope it is permanently missing. See {@link FakeSlack.denyScope}. */
  const deniedScopes = new Map<string, string>();
  /** Channel id → the instant below which history is hidden. See {@link FakeSlack.curtain}. */
  const curtains = new Map<string, { readonly beforeTs: string; readonly flag: boolean }>();
  /** Channels whose pager repeats itself. See {@link FakeSlack.repeatTheCursor}. */
  const repeatedCursors = new Set<string>();
  /** Channels serving the undocumented-fields regression. See {@link FakeSlack.withholdThreadSignature}. */
  const withheldSignatures = new Set<string>();
  const failures: FakeSlackFailure[] = [];
  const allowances = new Map<string, number>();
  const throttleCounts = new Map<string, number>();
  const requests: string[] = [];

  const state = {
    teamId: "T024BE7LD",
    teamName: "Northwind Labs",
    userId: "U02D4NAQ7",
    botId: undefined as string | undefined,
    grantedScopes: GRANTED_SCOPES,
    listPageSize: 2,
    historyPageSize: 2,
    usersPageSize: 2,
  };

  // ── The wire ───────────────────────────────────────────────────────────────────────────────────

  /**
   * ⚠ **A failure is an HTTP `200`.** The one exception is the `429`, which is one of exactly two
   * documented non-200s and which therefore escapes the envelope as an `HttpResponseError`.
   */
  const failed = (slug: string): { status: number; body: unknown } => ({ status: 200, body: { ok: false, error: slug } });

  const channelRow = (channel: StoredChannel): unknown => ({
    id: channel.id,
    name: channel.name,
    name_normalized: channel.name,
    is_channel: true,
    is_private: channel.isPrivate,
    is_archived: channel.isArchived,
    is_member: true,
    created: 1_785_881_291,
    ...channel.perUserState,
    ...(channel.previousNames.length > 0 ? { previous_names: [...channel.previousNames] } : {}),
  });

  /**
   * ⚠⚠ **A fresh envelope id on every read** — see this file's header. It is stamped here rather than
   * stored, so no fixture can pin one and no renderer can quietly come to depend on it.
   */
  const envelope = (block: SlackBlock): unknown => ({ ...block, block_id: randomBlockId() });

  /**
   * ⚠ **Slack's own synthesis, as far as it was measured**: the text-bearing blocks joined by single
   * spaces, with no newlines, and the blocks that carry no text skipped *(measured on a `header` +
   * `section` + `context` + `divider` post, whose divider was simply gone)*.
   *
   * ⚠ **It is not Slack's serialiser and does not pretend to be.** A `rich_text` block is walked only
   * far enough to cover plain runs and the entity elements — enough for a fixture that pins the
   * equality suppression, and deliberately short of the list, quote and fence serialisations, which
   * are pinned at seam 3 against the measured bytes rather than against a second implementation of
   * the thing under test.
   */
  const synthesiseText = (blocks: readonly SlackBlock[]): string =>
    blocks
      .map(blockText)
      .filter((text) => text.length > 0)
      .join(" ");

  const blockText = (block: SlackBlock): string => {
    switch (block.type) {
      case "rich_text":
        return (block.elements ?? []).map(richTextText).join("\n");
      case "section":
        return [textObjectText(block.text), ...(block.fields ?? []).map(textObjectText)]
          .filter((text) => text.length > 0)
          .join("\n");
      case "header":
        return textObjectText(block.text);
      case "context":
        return (block.elements ?? [])
          .map((element) => (element.type === "image" ? (element.alt_text ?? "") : (element.text ?? "")))
          .filter((text) => text.length > 0)
          .join(" ");
      case "markdown":
        return typeof block.text === "string" ? block.text : "";
      default:
        return "";
    }
  };

  const textObjectText = (object: SlackBlock["text"]): string =>
    object === undefined || typeof object === "string" ? "" : (object.text ?? "");

  /**
   * One rich-text container, back through the `<…>` grammar `message.text` is written in.
   *
   * ⚠ **The element's own text is escaped on the way out and the entities are not**, which is the
   * measured asymmetry: a `text` element arrives **unescaped** while `message.text` arrives escaped.
   * A fake that skipped the escape here would make the two front ends agree for the wrong reason.
   */
  const richTextText = (container: SlackBlockElement): string =>
    (container.elements ?? []).map(richTextElementText).join("");

  const richTextElementText = (element: SlackBlockElement): string => {
    switch (element.type) {
      case "text":
        return escapeLikeSlack(element.text ?? "");
      case "user":
        return `<@${element.user_id ?? ""}>`;
      case "channel":
        return `<#${element.channel_id ?? ""}>`;
      case "usergroup":
        return `<!subteam^${element.usergroup_id ?? ""}>`;
      case "broadcast":
        return `<!${element.range ?? ""}>`;
      case "link":
        return element.text === undefined ? `<${element.url ?? ""}>` : `<${element.url ?? ""}|${element.text}>`;
      case "emoji":
        return element.skin_tone === undefined
          ? `:${element.name ?? ""}:`
          : `:${element.name ?? ""}::skin-tone-${element.skin_tone}:`;
      default:
        return "";
    }
  };

  /** ⚠ **Idempotent**, because Slack's is *(measured: a pre-escaped `&amp;` comes back unchanged)*. */
  const escapeLikeSlack = (text: string): string =>
    text.replace(/&(?!amp;|lt;|gt;)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  /** Every live reply hanging off one parent, oldest first — the set both counters are derived from. */
  const repliesOf = (parent: StoredMessage): readonly StoredMessage[] =>
    messages
      .filter((message) => message.channelId === parent.channelId && message.threadTs === parent.ts)
      .sort((left, right) => Number(left.ts) - Number(right.ts));

  /**
   * ⚠⚠ **The signature, computed from the live set rather than stored** — which is what makes the
   * three behaviours in this file's header impossible to forget.
   *
   * No replies means **no marker and no fields at all**: a parent with nothing hanging off it is
   * indistinguishable from an ordinary message *because it is one*. One reply appears and the whole
   * group arrives; the last one goes and it all leaves again. Deleting the newest of two takes
   * `reply_count` **down** and `latest_reply` **backwards**, with no code here saying so.
   */
  const threadSignature = (message: StoredMessage): Record<string, unknown> => {
    if (message.threadTs !== undefined) {
      // A reply — including a broadcast. It names its parent and carries no counters of its own
      // *(measured: those live only on the parent)*.
      return {
        thread_ts: message.threadTs,
        ...(message.broadcast ? { subtype: "thread_broadcast" } : {}),
        parent_user_id: parentUserIdOf(message),
      };
    }

    const replies = repliesOf(message);
    if (replies.length === 0) return {};
    const latest = replies[replies.length - 1] as StoredMessage;
    const users = [...new Set(replies.map((reply) => reply.user).filter((user): user is string => user !== undefined))];
    return {
      thread_ts: message.ts,
      // ⚠ The two undocumented fields the design reads, withheld on demand — see
      // {@link FakeSlack.withholdThreadSignature}. `thread_ts` stays, because *the marker is there
      // and the counters are not* is the regression; *nothing at all* is an ordinary message.
      ...(withheldSignatures.has(message.channelId)
        ? {}
        : { reply_count: replies.length, latest_reply: latest.ts }),
      reply_users_count: users.length,
      reply_users: users,
    };
  };

  /** ⚠ `USLACKBOT` once the parent is deleted *(measured)* — recorded, and read by nothing. */
  const parentUserIdOf = (reply: StoredMessage): string => {
    const parent = messages.find((one) => one.channelId === reply.channelId && one.ts === reply.threadTs);
    return parent === undefined || parent.tombstoned ? "USLACKBOT" : (parent.user ?? "USLACKBOT");
  };

  const messageRow = (message: StoredMessage): unknown =>
    message.tombstoned
      ? {
          // ⚠⚠ **A tombstone is `text`-only** — no blocks, hidden, `USLACKBOT` as its author, and
          // the parent's whole signature kept *(measured)*. It is a second member of the text-only
          // family alongside `channel_join`.
          type: "message",
          subtype: "tombstone",
          ts: message.ts,
          text: TOMBSTONE_TEXT,
          user: "USLACKBOT",
          hidden: true,
          parent_user_id: "USLACKBOT",
          ...threadSignature(message),
        }
      : {
          type: "message",
          ts: message.ts,
          ...(message.subtype === undefined ? {} : { subtype: message.subtype }),
          ...(message.user === undefined ? {} : { user: message.user }),
          ...(message.botId === undefined ? {} : { bot_id: message.botId }),
          ...(message.appId === undefined ? {} : { app_id: message.appId }),
          ...(message.username === undefined ? {} : { username: message.username }),
          ...(message.text === undefined ? {} : { text: message.text }),
          ...(message.text !== undefined || message.blocks === undefined
            ? {}
            : { text: synthesiseText(message.blocks) }),
          ...(message.blocks === undefined ? {} : { blocks: message.blocks.map(envelope) }),
          ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
          ...(message.files === undefined ? {} : { files: message.files }),
          ...(message.edited === undefined ? {} : { edited: message.edited }),
          ...threadSignature(message),
        };

  const memberRow = (member: FakeSlackMember): unknown => ({
    id: member.id,
    team_id: state.teamId,
    name: member.name ?? member.id.toLowerCase(),
    deleted: member.deleted ?? false,
    real_name: member.realName ?? "",
    is_bot: false,
    profile: {
      real_name: member.profileRealName ?? "",
      display_name: member.displayName ?? "",
      // The rejected variants, *"the same field with any non-Latin characters filtered out"* — served
      // stripped, so a chain that reached for one loses a non-Latin name visibly.
      real_name_normalized: (member.profileRealName ?? "").replace(/[^\u0020-\u007e]/g, ""),
      display_name_normalized: (member.displayName ?? "").replace(/[^\u0020-\u007e]/g, ""),
    },
  });

  const authTest = (): unknown => ({
    ok: true,
    url: `https://${state.teamName.toLowerCase().replaceAll(" ", "-")}.slack.test/`,
    team: state.teamName,
    user: "me",
    team_id: state.teamId,
    user_id: state.userId,
    // ⚠ Present only for a bot token, which is Slack's own answer to *is this a bot* — the fact the
    // `providerAccount` slot refuses on, rather than a `xoxb-` prefix we would be reading ourselves.
    ...(state.botId === undefined ? {} : { bot_id: state.botId }),
    is_enterprise_install: false,
  });

  /**
   * `conversations.list` — **and the destructive default is reproduced.**
   *
   * `types` defaults to `public_channel` alone, so a caller that did not spell out `private_channel`
   * gets a listing with every private channel silently missing. `exclude_archived` defaults to
   * `false` here as it does at Slack; the plugin sends it anyway so the behaviour is a decision in the
   * code rather than a default that could move.
   */
  const conversationsList = (params: URLSearchParams): { status: number; body: unknown } => {
    const types = (params.get("types") ?? "public_channel").split(",");
    const excludeArchived = params.get("exclude_archived") === "true";
    const visible = [...channels.values()].filter((channel) => {
      if (channel.isPrivate && !types.includes("private_channel")) return false;
      if (!channel.isPrivate && !types.includes("public_channel")) return false;
      return !(channel.isArchived && excludeArchived);
    });

    const { slice, next } = page(visible, params, state.listPageSize);
    return {
      status: 200,
      body: {
        ok: true,
        channels: slice.map(channelRow),
        // ⚠ **Present and empty on the last page** — *not* absent. The history method below is the
        // other way round, and the difference is the whole reason `nextCursorOf` exists.
        response_metadata: { next_cursor: next ?? "" },
      },
    };
  };

  /**
   * `conversations.history` — the window, the page, and the terminator that **drops
   * `response_metadata`**.
   *
   * `oldest` and `latest` are compared numerically, and `inclusive` decides whether a message sitting
   * exactly on a bound is in or out — which is what makes the plugin's two six-decimal bounds
   * partition a UTC day rather than merely approximate one.
   */
  const conversationsHistory = (params: URLSearchParams): { status: number; body: unknown } => {
    const channelId = params.get("channel") ?? "";
    const channel = channels.get(channelId);
    // ⚠ The slug Slack answers for *no such channel* **and** for *your token may not see this one*.
    // The classifier reads it as `forbidden` and never as `itemGone`, precisely because this fake
    // cannot tell you which of the two it meant either.
    if (channel === undefined) return failed("channel_not_found");
    if (channel.unreadable) return failed("not_in_channel");

    const oldest = params.get("oldest");
    const latest = params.get("latest");
    const inclusive = params.get("inclusive") === "true";
    const inWindow = (ts: string): boolean => {
      const value = Number(ts);
      if (oldest !== null && (inclusive ? value < Number(oldest) : value <= Number(oldest))) return false;
      if (latest !== null && (inclusive ? value > Number(latest) : value >= Number(latest))) return false;
      return true;
    };

    // ⚠ **Hidden, not deleted** — the curtain takes messages out of every answer while leaving them in
    // the workspace, which is exactly what makes an upgrade need no event on our side.
    const curtain = curtains.get(channelId);
    const visible = (ts: string): boolean => curtain === undefined || Number(ts) >= Number(curtain.beforeTs);
    // Whether *this window* reaches under the curtain. A single-day re-read above it is an ordinary
    // read and says nothing about limits; one below it comes back empty, `ok: true`, which is the
    // shape `fetchObject` has to read as *the day is gone*.
    const behindTheCurtain = curtain !== undefined && (oldest === null || Number(oldest) < Number(curtain.beforeTs));

    // *"listed in reverse chronological order"* — newest first, which is why the walk cannot assume
    // the order it receives is the order it renders.
    //
    // ⚠⚠ **A threaded reply is not here unless it is a broadcast** *(measured: the one reply in the
    // live workspace was absent from the day-bounded page while the parent's row carried the
    // count)*. That absence is the entire reason threads cost a second method — a fake that served
    // replies at channel level would let a census read them off history and pass.
    const found = messages
      .filter(
        (message) =>
          message.channelId === channelId &&
          (message.threadTs === undefined || message.broadcast) &&
          visible(message.ts) &&
          inWindow(message.ts),
      )
      .sort((left, right) => Number(right.ts) - Number(left.ts));

    const { slice, next } = page(found, params, state.historyPageSize);
    // ⚠⚠ **Past the curtain the pager does not stop** — for the walk that is *going* somewhere. The
    // offset walks on past the end of what is visible and every such page is empty, which is the loop
    // nothing but the walk's own terminator can end; a fake that ran out of cursors here would let an
    // unbounded walk pass. ⚠ It applies only to the **open-ended** window the census walks: a window
    // with a `latest` is one UTC day, asked for by name, and it answers what is in it and stops. That
    // is where the plugin's `fetchObject` reads *zero messages* as *the day is gone*.
    const from = Number(params.get("cursor") ?? "0");
    const pagesPastTheCurtain = behindTheCurtain && latest === null;
    const cursorPastTheCurtain = pagesPastTheCurtain && next === undefined ? String(from + state.historyPageSize) : next;
    // The stuck pager: always the same offset, so every page is page one and the cursor never dies.
    const cursor = repeatedCursors.has(channelId) ? "0" : cursorPastTheCurtain;
    return {
      status: 200,
      body: {
        ok: true,
        messages: slice.map(messageRow),
        has_more: cursor !== undefined,
        pin_count: 0,
        channel_actions_ts: null,
        channel_actions_count: 0,
        // The documented flag, on the envelope, on every page of a window that reaches below the
        // curtain — and **absent entirely** otherwise, which is what makes a plugin that read it
        // truthily indistinguishable from one that read it correctly until this line changes.
        ...(behindTheCurtain && curtain.flag ? { is_limited: true } : {}),
        // ⚠⚠ **Omitted entirely on the last page** *(measured)*. Reading the cursor through this
        // object is what throws on a walk that finished perfectly.
        ...(cursor === undefined ? {} : { response_metadata: { next_cursor: cursor } }),
      },
    };
  };

  /**
   * `conversations.replies` — **one thread, whole**, and the two answers a caller must not confuse.
   *
   * ⚠⚠ **A `ts` that is not a thread parent answers `ok: true` with that one message** *(measured)*
   * — an ordinary message, a parent nobody has answered yet, a reply. It is a **success**, and a
   * caller that read a one-element array as a failure would retire a live conversation's file.
   *
   * ⚠⚠ **A `ts` that is not there at all answers `thread_not_found`** *(measured, at the moment a
   * transient tombstone vanished with its last reply)*. That slug is the terminal state
   * reconciliation actually sees, and it is unusually safe to read as *gone*: a thread is visible to
   * anyone who can read its channel, so there is no *"your token may not see this"* reading of it.
   *
   * The parent comes first, then the replies oldest first, and the last page **omits
   * `response_metadata`** the way `conversations.history` does.
   */
  const conversationsReplies = (params: URLSearchParams): { status: number; body: unknown } => {
    const channelId = params.get("channel") ?? "";
    const channel = channels.get(channelId);
    if (channel === undefined) return failed("channel_not_found");
    if (channel.unreadable) return failed("not_in_channel");

    const ts = params.get("ts") ?? "";
    const parent = messages.find((message) => message.channelId === channelId && message.ts === ts);
    if (parent === undefined) return failed("thread_not_found");

    const { slice, next } = page([parent, ...repliesOf(parent)], params, state.historyPageSize);
    // The stuck pager, on this method too: an addressed read of a thread has no census terminator to
    // fall back on, so its own bound is the only thing between it and a loop.
    const cursor = repeatedCursors.has(channelId) ? "0" : next;
    return {
      status: 200,
      body: {
        ok: true,
        messages: slice.map(messageRow),
        has_more: cursor !== undefined,
        ...(cursor === undefined ? {} : { response_metadata: { next_cursor: cursor } }),
      },
    };
  };

  /**
   * `users.list` — **the people directory**, and its terminator is the *other* one.
   *
   * ⚠ The last page carries `response_metadata.next_cursor` as the **empty string, present rather
   * than omitted** *(measured)*, which is `conversations.list`'s shape and not the history method's.
   * Every documented field of a member is served, including the three this Source refuses, so that
   * the refusals are assertions rather than absences [{@link FakeSlackMember}].
   */
  const usersList = (params: URLSearchParams): { status: number; body: unknown } => {
    const { slice, next } = page(members, params, state.usersPageSize);
    return {
      status: 200,
      body: {
        ok: true,
        members: slice.map(memberRow),
        // ⚠ Wall-clock now on every call, over byte-identical members *(measured)* — served so that
        // a plugin tempted to use it as a change token is measurably wrong rather than plausibly.
        cache_ts: Math.floor(Date.now() / 1000),
        response_metadata: { next_cursor: next ?? "" },
      },
    };
  };

  /**
   * `usergroups.list` — **one call, no cursor at all**, and `include_disabled` is honoured.
   *
   * A disbanded group is still mentioned in the messages being rendered, so a caller that inherited
   * the default gets a listing this fake has quietly narrowed — the same shape of trap as the
   * channel listing's `types`.
   */
  const usergroupsList = (params: URLSearchParams): { status: number; body: unknown } => {
    const includeDisabled = params.get("include_disabled") === "true";
    const visible = usergroups.filter((group) => includeDisabled || group.isDisabled !== true);
    return {
      status: 200,
      body: { ok: true, usergroups: visible.map((group) => ({ id: group.id, handle: group.handle, name: group.handle })) },
    };
  };

  /** A cursor that is an offset. Slack's is opaque; ours only has to be passed back verbatim. */
  const page = <T>(all: readonly T[], params: URLSearchParams, size: number): { slice: readonly T[]; next?: string } => {
    const asked = params.get("limit");
    // Slack meters a cursored method called without pagination more strictly, and `users.list` answers
    // `limit_required` outright — so a caller that stopped sending one must fail here rather than be
    // quietly served.
    if (asked === null) throw new UnsupportedRequest("every listing call must send an explicit limit");
    const from = Number(params.get("cursor") ?? "0");
    const slice = all.slice(from, from + Math.min(Number(asked), size));
    const end = from + slice.length;
    return { slice, ...(end < all.length ? { next: String(end) } : {}) };
  };

  /**
   * `conversations.info` — **one channel, and the two answers the browse arm cares about**.
   *
   * ⚠ **An unknown id answers `channel_not_found` in an HTTP `200`**, which is what the browse route
   * turns into its *unresolvable* report — the thing that keeps a selected id that has gone kept and
   * reported rather than silently dropped. A fake that answered a `404` would let a route that never
   * consulted the plugin's classifier pass.
   *
   * ⚠ **A private and an archived channel answer exactly like any other**, because that is the one
   * thing the picker is allowed to know about them: a browse node carries id, name, kind and whether
   * it has children, and nothing else reaches a client.
   */
  const conversationsInfo = (params: URLSearchParams): { status: number; body: unknown } => {
    const channel = channels.get(params.get("channel") ?? "");
    if (channel === undefined) return failed("channel_not_found");
    return { status: 200, body: { ok: true, channel: channelRow(channel) } };
  };

  const handle = (
    method: string,
    params: URLSearchParams,
  ): { status: number; body: unknown; headers?: Record<string, string> } => {
    // ⚠ `auth.test` carries the granted set on a **header**, and the connect path's pre-check is its
    // only reader. A fake that answered the
    // body alone would refuse every install this fake is standing in for.
    if (method === "auth.test") {
      return { status: 200, body: authTest(), headers: { "x-oauth-scopes": state.grantedScopes } };
    }
    if (method === "files.info") {
      const entry = files.get(params.get("file") ?? "");
      return entry ? { status: 200, body: { ok: true, file: entry.file } } : failed("file_not_found");
    }
    if (method === "conversations.info") return conversationsInfo(params);
    if (method === "conversations.list") return conversationsList(params);
    if (method === "conversations.history") return conversationsHistory(params);
    if (method === "conversations.replies") return conversationsReplies(params);
    if (method === "users.list") return usersList(params);
    if (method === "usergroups.list") return usergroupsList(params);
    // Slack's own answer for a method that does not exist, so a plugin that reached for one this fake
    // has not implemented fails loudly rather than reading an empty body as an empty corpus.
    return failed("unknown_method");
  };

  const respond = (
    url: URL,
    authorization: string | undefined,
  ): { status: number; body: unknown; headers?: Record<string, string> } => {
    const method = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    requests.push(`${method}${url.search}`);

    // Slack answers `not_authed` for a missing token and `invalid_auth` for one it refuses — both in a
    // `200` body, both `credentialStale`, and the AuthKind is non-renewable, so the first occurrence
    // ends the Connection at `needs_reconnect`.
    if (!/^Bearer\s+.+$/i.test(authorization ?? "")) return failed("not_authed");

    // ⚠⚠ **Permanent, and it comes before every other refusal.** A missing scope fails identically
    // for ever until somebody reinstalls the app, which is exactly the property that separates it
    // from a queued failure and exactly why the plugin may not treat the two the same.
    const denied = deniedScopes.get(method);
    if (denied !== undefined) {
      return {
        status: 200,
        body: { ok: false, error: "missing_scope", needed: denied, provided: GRANTED_SCOPES },
        headers: { "x-accepted-oauth-scopes": denied, "x-oauth-scopes": GRANTED_SCOPES },
      };
    }

    const queued = failures.findIndex(
      (failure) =>
        (failure.whenMethodIs === undefined || failure.whenMethodIs === method) &&
        (failure.whenChannelIs === undefined || failure.whenChannelIs === url.searchParams.get("channel")),
    );
    if (queued >= 0) return failed((failures.splice(queued, 1)[0] as FakeSlackFailure).slug);

    const allowance = allowances.get(method);
    if (allowance !== undefined) {
      if (allowance <= 0) {
        throttleCounts.set(method, (throttleCounts.get(method) ?? 0) + 1);
        return {
          status: 429,
          body: { ok: false, error: "ratelimited" },
          headers: {
            "retry-after": String(RETRY_AFTER_SECONDS[method] ?? DEFAULT_RETRY_AFTER_SECONDS),
            // ⚠ Two undocumented markers ride every `429` and never a `200`, and **there is no
            // `X-RateLimit-*` family at all** — `Retry-After` is the only pacing signal this provider
            // gives. Reproduced so nobody writes a reader for a header Slack does not send.
            "x-slack-failure": "ratelimited",
            "x-slack-rate-limit-type": "per_method",
          },
        };
      }
      allowances.set(method, allowance - 1);
    }

    try {
      return handle(method, url.searchParams);
    } catch (error) {
      if (error instanceof UnsupportedRequest) return failed("invalid_arguments");
      throw error;
    }
  };

  const responseRewrites = new Map<string, (body: Record<string, unknown>, params: URLSearchParams) => Record<string, unknown> | Promise<Record<string, unknown>>>();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const answer = respond(url, request.headers.authorization);
    response
      .writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) })
      .end(JSON.stringify(answer.status === 200 ? await responseRewrites.get(url.pathname.slice("/api/".length))?.(answer.body as Record<string, unknown>, url.searchParams) ?? answer.body : answer.body));
  });
  const listener = await listenOnEphemeralPort(server, "the fake Slack API");

  const downloadServer = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    downloads.push({ path: url.pathname, authorization: request.headers.authorization });
    const entry = files.get(decodeURIComponent(url.pathname.slice(1)));
    if (!/^Bearer\s+.+$/i.test(request.headers.authorization ?? "")) { response.writeHead(401).end(); return; }
    if (!entry) { response.writeHead(404).end(); return; }
    response.writeHead(entry.status, entry.headers).end(entry.bytes);
  });
  const downloadListener = await listenOnEphemeralPort(downloadServer, "the fake Slack file CDN");

  return {
    endpoints: { slackApiBaseUrl: `${listener.url}/api`, slackFileDownloadOrigin: downloadListener.url },
    downloadHost: `127.0.0.1:${downloadListener.port}`,
    downloads,
    addFile(file, bytes, status = 200, headers = {}) {
      const metadata = { ...file, url_private_download: file.url_private_download ?? `${downloadListener.url}/${encodeURIComponent(file.id)}` };
      files.set(file.id, { file: metadata, bytes, status, headers });
      return metadata;
    },
    host: `127.0.0.1:${listener.port}`,
    requests,

    get teamId() {
      return state.teamId;
    },
    set teamId(value: string) {
      state.teamId = value;
    },
    get teamName() {
      return state.teamName;
    },
    set teamName(value: string) {
      state.teamName = value;
    },
    get userId() {
      return state.userId;
    },
    set userId(value: string) {
      state.userId = value;
    },
    get botId() {
      return state.botId;
    },
    set botId(value: string | undefined) {
      state.botId = value;
    },
    get grantedScopes() {
      return state.grantedScopes;
    },
    set grantedScopes(value: string) {
      state.grantedScopes = value;
    },
    get listPageSize() {
      return state.listPageSize;
    },
    set listPageSize(value: number) {
      state.listPageSize = value;
    },
    get historyPageSize() {
      return state.historyPageSize;
    },
    set historyPageSize(value: number) {
      state.historyPageSize = value;
    },
    get usersPageSize() {
      return state.usersPageSize;
    },
    set usersPageSize(value: number) {
      state.usersPageSize = value;
    },

    addChannel(channel: FakeSlackChannel): void {
      channels.set(channel.id, {
        id: channel.id,
        name: channel.name,
        isPrivate: channel.isPrivate ?? false,
        isArchived: channel.isArchived ?? false,
        previousNames: [...(channel.previousNames ?? [])],
        unreadable: channel.unreadable ?? false,
        perUserState: { ...(channel.perUserState ?? {}) },
      });
    },
    renameChannel(channelId: string, name: string): void {
      const channel = channels.get(channelId);
      if (!channel) throw new Error(`fake-slack: no channel ${channelId} to rename`);
      // The id does not move, which is the whole reason a rename is a *move of files* rather than the
      // loss of an archive — and the previous name rides on the listing row for free.
      channel.previousNames.push(channel.name);
      channel.name = name;
    },
    removeChannel(channelId: string): void {
      channels.delete(channelId);
    },
    archiveChannel(channelId: string): void {
      const channel = channels.get(channelId);
      if (!channel) throw new Error(`fake-slack: no channel ${channelId} to archive`);
      // The row stays, and every other field with it — which is the entire behaviour under test.
      channel.isArchived = true;
    },

    addMember(member: FakeSlackMember): void {
      members.push(member);
    },
    renameMember(userId: string, displayName: string): void {
      const at = members.findIndex((member) => member.id === userId);
      if (at < 0) throw new Error(`fake-slack: no member ${userId} to rename`);
      members[at] = { ...(members[at] as FakeSlackMember), displayName };
    },
    addUsergroup(usergroup: FakeSlackUsergroup): void {
      usergroups.push(usergroup);
    },
    denyScope(method: string, scope: string): void {
      deniedScopes.set(method, scope);
    },

    post(message: FakeSlackMessage): void {
      messages.push({
        channelId: message.channelId,
        ts: message.ts,
        user: message.user,
        botId: message.botId,
        username: message.username,
        text: message.text,
        subtype: message.subtype,
        appId: message.appId,
        blocks: message.blocks,
        attachments: message.attachments,
        files: message.files,
        edited: message.edited,
        threadTs: message.threadTs,
        broadcast: message.broadcast ?? false,
        tombstoned: false,
      });
    },
    rewriteResponse(method, rewrite): void {
      if (rewrite) responseRewrites.set(method, rewrite); else responseRewrites.delete(method);
    },
    setMessageFiles(channelId, ts, files): void {
      const message = messages.find((one) => one.channelId === channelId && one.ts === ts);
      if (!message) throw new Error("fake-slack: message to update files is absent");
      message.files = files;
    },
    editMessage(channelId: string, ts: string, text: string): void {
      const message = messages.find((one) => one.channelId === channelId && one.ts === ts);
      if (!message) throw new Error(`fake-slack: no message ${ts} in ${channelId} to edit`);
      message.text = text;
      // Slack's own marker, and the instant on it is deliberately **not** the message's: an edit is
      // a second event with a time of its own, and this Source refuses to read either.
      message.edited = { user: message.user ?? "USLACKBOT", ts: `${Math.floor(Number(ts)) + 60}.000000` };
    },
    curtain(channelId: string, beforeTs: string): void {
      curtains.set(channelId, { beforeTs, flag: true });
    },

    curtainWithoutTheFlag(channelId: string, beforeTs: string): void {
      curtains.set(channelId, { beforeTs, flag: false });
    },

    repeatTheCursor(channelId: string): void {
      repeatedCursors.add(channelId);
    },

    deleteMessage(channelId: string, ts: string): void {
      const at = messages.findIndex((message) => message.channelId === channelId && message.ts === ts);
      if (at < 0) throw new Error(`fake-slack: no message ${ts} in ${channelId} to delete`);
      const doomed = messages[at] as StoredMessage;

      // ⚠⚠ **A parent with surviving replies leaves a tombstone rather than a hole** — it stays in
      // history, keeps its signature, and `conversations.replies` goes on answering, so the thread
      // stays an object [{@link FakeSlack.deleteMessage}].
      if (doomed.threadTs === undefined && repliesOf(doomed).length > 0) {
        doomed.tombstoned = true;
        return;
      }
      messages.splice(at, 1);

      // ⚠⚠ **And the tombstone is transient.** Deleting the last surviving reply takes the parent
      // with it, after which the thread answers `thread_not_found` — an object that appeared, then
      // disappeared again.
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index] as StoredMessage;
        if (message.tombstoned && repliesOf(message).length === 0) messages.splice(index, 1);
      }
    },

    withholdThreadSignature(channelId: string): void {
      withheldSignatures.add(channelId);
    },

    meter(method: string, allowance: number): void {
      allowances.set(method, allowance);
    },
    throttles(method: string): number {
      return throttleCounts.get(method) ?? 0;
    },

    failNext(failure: FakeSlackFailure): void {
      failures.push(failure);
    },
    close: async (): Promise<void> => {
      await Promise.all([server, downloadServer].map((one) => new Promise<void>((resolve, reject) =>
        one.close((error) => error ? reject(error) : resolve()))));
    },
  };
}

/** What this fake answers a request it does not implement — Slack's own argument-slug shape. */
class UnsupportedRequest extends Error {
  constructor(message: string) {
    super(`fake-slack: ${message}`);
    this.name = "UnsupportedRequest";
  }
}
