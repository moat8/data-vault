import { SlackPagerUnbounded } from "./errors.js";
import type { SourceSession } from "../../source-session.js";
import type { HttpResponse } from "../../transport.js";
import { slackApiErrorFrom } from "./errors.js";

/**
 * **Every call this Source makes, in one file, and none of them holds a credential**.
 *
 * A thin wrapper over `session.http()` and nothing more: no retry (the runtime's), no budget (the
 * transport's), no error interpretation (`errors.ts`'s). What it *does* own is the shape of a Slack
 * request — the page sizes, the two `conversations.list` parameters written out rather than
 * inherited, the six-decimal day bounds — because those are the things that are wrong in a way no
 * type catches and that the research files pin exactly.
 *
 * ## ⚠⚠ Slack answers a **failure** with HTTP 200, so this file is where a failure becomes a throw
 *
 * *"All Web API responses contain a JSON object … For failure results, the `error` property will
 * contain a short machine-readable error code"* — and that is true whether the status was 200 or
 * not. `transport.ts` only throws at `status >= 300`, so **nothing upstream of here can see a Slack
 * failure at all**. {@link SlackApi.#call} therefore checks every response for a false `ok`
 * **before anything else** and throws the `SlackApiError` `classifySlackError` reads. Two documented
 * non-200s exist and neither reaches that check — a `429` and the page-size-less `users.list` `500`
 * both escape as `HttpResponseError` — which is why `limit` below is always sent explicitly.
 *
 * ⚠ **A success carrying a `warning` is a success.** `slackApiErrorFrom` looks at `ok` alone and the
 * warning list is open and undocumented, so there is no allowlist here and there must not be one.
 *
 * ## ⚠ The history method returns the **envelope**, not the messages
 *
 *  The
 * free-plan curtain is discriminated by a flag Slack puts on the *envelope* (`is_limited`). A method that yielded messages alone would have thrown that
 * flag away one layer below the only code that can act on it — and there would then be no seam at
 * which to put it back without changing every caller. So {@link SlackHistoryEnvelope} is the return
 * type, `messages` is one of its fields, and the walk does the unwrapping.
 *
 * ## ⚠⚠ Pagination ends on a falsy **or absent** next cursor, and the two methods differ
 *
 * `conversations.list`'s last page
 * carries `response_metadata.next_cursor` as the **empty string**; `conversations.history`'s last
 * page **omits `response_metadata` entirely** — the key is gone, not empty. So
 * `page.response_metadata.next_cursor` **throws** on the last page of a history walk, and any drain
 * must treat *absent* and *empty* as one terminator. {@link nextCursorOf} is that one reading, used
 * by both callers, so the two cannot drift.
 *
 * ## What is deliberately not here
 *
 * - **`team.info`.** Never called and `team:read` never requested: one `auth.test` already answers
 *   the team id, the user id, the workspace name and the granted scopes, and it needs no scope at
 *   all *(measured: `team.info` answers `missing_scope` under this install's grant)*.
 * - **Anything that writes.** The grant is read-only and the whole product is.
 * - **A DM listing.** Direct messages are outside the corpus **by scope** and it is not a knob: the token holds no `im:*`, so listing them would answer `missing_scope` →
 *   `forbidden` → the deletion permit lost on every pass, for ever. There is no branch refusing a DM
 *   id, because there is no call that could return one — and this sentence is where a reader looking
 *   for that branch finds out why it does not exist.
 * - **`chat.getPermalink`.** Never called: a permalink is arithmetic on ids and a `ts`
 *   [`paths.ts`], and the one Slack returns embeds the **mutable** workspace domain. Asking would
 *   be one metered call per object to be told a string we can compute and would not use.
 * - ⚠ **`users.info` and `bots.info`.** Refused rather than pending: a per-id lookup
 *   makes the version depend on whether *this read's* lookup succeeded, which is exactly the failure
 *   a census version may not have, and a census makes no per-object call by construction. The bot
 *   half is refused for a second reason — a bot's name is already on the message.
 * - ⚠ **A delta refresh of the user directory.** There is none to have: the users method takes no
 *   since-parameter and publishes no change token *(measured: its `cache_ts` is wall-clock now,
 *   ticking across calls that returned byte-identical members)*.
 */

export interface SlackEndpoints {
  /** Slack's Web API, up to but not including the method name: `https://slack.com/api`. */
  readonly slackApiBaseUrl: string;
  /** Trusted factory injection only; provider metadata/config never supplies this. */
  readonly slackFileDownloadOrigin?: string;
}

/** The real one. `slack.ts` derives `apiHosts` and every budget key from this same value. */
export const SLACK_ENDPOINTS: SlackEndpoints = {
  slackApiBaseUrl: "https://slack.com/api",
  slackFileDownloadOrigin: "https://files.slack.com",
};

/**
 * ⚠ **The page size the census walks history at** *(the size the live run used; Tier 3 permits it)*.
 *
 * Written out on every call rather than inherited: Slack's own default is 100, which is ten times the
 * pages for the same messages, and at one whole request per call a page is a page whatever it
 * carries. `limit` is **never** omitted — the users listing answers `limit_required` or a `500`
 * without one, and Slack applies a stricter meter to a cursored method called without pagination.
 */
export const SLACK_HISTORY_PAGE_SIZE = 999;

/** The listing's page size — Slack's documented maximum for `conversations.list`. */
export const SLACK_LIST_PAGE_SIZE = 200;

/**
 * The user directory's page size, and Slack's own advice for it: *"no more than 200 results at a
 * time"* — roughly 25 calls on a five-thousand-person workspace.
 *
 * ⚠ **It is never omitted.** *"Providing no `limit` value will result in Slack attempting to deliver
 * you the entire result set. If the collection is too large you may experience `limit_required` or
 * HTTP 500 errors"* — and that `500` is one of exactly two documented non-200s, which means it
 * escapes the `{ok: false}` envelope entirely. Slack also meters a cursored method called without
 * pagination more strictly. *(Measured: omitting it did not fail on a workspace of two, which is far
 * too small to exercise the claim — the rule is unrefuted, not confirmed.)*
 */
export const SLACK_USERS_PAGE_SIZE = 200;

/**
 * ⚠ **The two parameters that are spelled out on every pass, and the reason is a silent deletion.**
 *
 * Slack's default `types` is `public_channel` **alone** *(measured: the destructive default is
 * real)*, so a listing that inherited it would drop every private channel — and absence from the
 * listing is exactly how this Source learns a channel is gone. Inheriting the default would retire
 * every private channel's whole archive on the first pass, with no error anywhere.
 *
 * `exclude_archived=false` is the other half: an archived channel is *more* worth keeping than a live
 * one, because archiving is the moment its history stops changing. Excluding it would delete an
 * archive at the moment it became immutable.
 */
export const SLACK_CHANNEL_TYPES = "public_channel,private_channel";

// Slack wire shapes

/** Slack's `response_metadata`, which is present *only while paginating* on the history method. */
export interface SlackResponseMetadata {
  readonly next_cursor?: string;
}

/**
 * `auth.test` — **one call, four answers, and no scope required**.
 *
 * No `bot_id` on a*
 * *user token, and no `enterprise_id`.)*.
 *
 * The fourth answer is not in the body at all: the granted scopes ride the **response header**
 * `X-OAuth-Scopes`, comma-separated, in grant order. The connect path reads it there;
 * the read path needs only what is below.
 *
 * ⚠ **`bot_id` is the field a bot token dies on.** It is absent on a user token and present on a bot
 * one, which is Slack's *own* answer to the question — as opposed to a `xoxb-` prefix, which is a
 * string we would be reading. The client may keep a prefix hint; the server keeps the refusal, and
 * they are deliberately not the same rule twice.
 */
export interface SlackAuthTest {
  /** The workspace's readable name — the readable half of the Vault's account path segment. */
  readonly team?: string;
  /** `T…`, or `E…` on an org-wide install. Taken **verbatim**, whatever prefix it carries. */
  readonly team_id?: string;
  /**
   * The person this token acts as inside the workspace — the **reconnect guard's** second input, read
   * by `slack.ts`'s `providerAccount` and by nothing else. Never displayed, never logged, never a path
   * segment, never a budget key; `test/credential-owner-is-not-visible.test.ts` holds
   * that, which is also why this comment names the guard rather than the field.
   */
  readonly user_id?: string;
  /** Present iff the token is a bot's. See this interface's own comment. */
  readonly bot_id?: string;
  readonly url?: string;
  readonly user?: string;
  readonly is_enterprise_install?: boolean;
}

/**
 * One channel from `conversations.list`.
 *
 * ⚠ **`is_archived`, `is_private` and `is_member` are read by nothing in this ticket, and that is a
 * decision.** Archived-ness is a field on the conversation object rather than a classifier branch —
 * an archived channel is enumerated, read and offered in the picker — and privateness reaches no
 * client, because a browse node may carry only id, name, kind and whether it has children. They are transcribed because a reader looking for the filter has to find out that there is
 * not one.
 */
export interface SlackConversation {
  readonly id: string;
  readonly name?: string;
  readonly is_archived?: boolean;
  readonly is_private?: boolean;
  readonly is_member?: boolean;
  /** The rename trail, populated on the listing row and free — read by the roster. */
  readonly previous_names?: readonly string[];
}

export interface SlackConversationsList {
  readonly has_more?: boolean;
  readonly channels?: readonly SlackConversation[];
  readonly response_metadata?: SlackResponseMetadata;
}

/**
 * `conversations.info` — **one channel, asked about for its existence**.
 *
 * The browse tree's only per-node call, and the tree is flat: a channel has no children, so what
 * this answers is *does this id still resolve*. A `channel_not_found` becomes the browse route's
 * `unresolvable` report, which is what keeps a selected id that has gone **kept and reported**
 * rather than silently dropped.
 *
 * ⚠ **`include_num_members` is not sent**, and neither is anything else optional. The count is not
 * rendered anywhere, a browse node may carry only id, name, kind and whether it has children, and an
 * unused parameter on a metered method is a request that costs the same and buys nothing.
 */
export interface SlackConversationInfo {
  readonly channel?: SlackConversation;
}

/**
 * One member from `users.list`, narrowed to the three fields the name chain reads.
 *
 * ⚠ **`name` is transcribed nowhere, and that is the point.** Slack's own reference says *"Don't use
 * this. It once indicated the preferred username for a user, but that behavior has fundamentally
 * changed since"* — so a reader looking for the field the prototype's chain ended on finds this
 * sentence instead of a field. The `_normalized` variants are absent for their own documented
 * reason: they are the same values *"with any non-Latin characters filtered out"*.
 *
 * ⚠ **`deleted` is absent for a sharper reason than tidiness.** It is mutable state about who
 * somebody is *now*, and a Source that rendered it would make **leaving a company rewrite every file
 * that person ever appeared in**. A deactivated person renders exactly like anyone else,
 * so there is no branch, so there is no field.
 *
 * ⚠ **`cache_ts` is absent because it is not a change token** *(measured: three consecutive calls
 * answered `1788978095`, `1788978096`, `1788978096` over byte-identical members — it is the response
 * time)*. It is the field a delta refresh would be built on and it would be built on wall-clock now.
 */
export interface SlackUser {
  readonly id?: string;
  /** The chain's last rung; the two before it are on the profile. */
  readonly real_name?: string;
  readonly profile?: {
    readonly display_name?: string;
    readonly real_name?: string;
  };
}

export interface SlackUsersList {
  readonly members?: readonly SlackUser[];
  /** ⚠ **Present and empty on the last page** *(measured)*, unlike the history method's. */
  readonly response_metadata?: SlackResponseMetadata;
}

/**
 * One group from `usergroups.list` — an id and the handle a `<!subteam^S0123>` renders as.
 *
 * The handle arrives **without** its `@`; Slack writes the sigil into the embedded label
 * (`<!subteam^S0123|@handle>`) and not into the directory row, which is why `render.ts` adds one on
 * the resolved rung and not on the label rung.
 */
export interface SlackUsergroup {
  readonly id?: string;
  readonly handle?: string;
}

/** ⚠ **No pagination at all** — one call answers the whole set *(documented; no cursor exists)*. */
export interface SlackUsergroupsList {
  readonly usergroups?: readonly SlackUsergroup[];
}

/**
 * **A text object** — `{type, text}` on a `section`, a `header`, a `context` element or an `image`
 * block's title.
 *
 * ⚠ **The `type` is what decides the grammar, and the two answers differ**:
 * a `mrkdwn` object is escaped *and* carries the `<…>` grammar, so it is substituted and unescaped;
 * a `plain_text` object is escaped and carries no grammar, so it is **unescaped only** — an
 * unescaped `<@U…>` there is somebody's literal typing. `render.ts` is the one reader.
 *
 * ⚠ Two undocumented fields ride these objects and are read by nothing — `verbatim` on `mrkdwn` and
 * `emoji` on `plain_text` *(measured)*. `verbatim: true` turns off Slack's own linking, so such an
 * object could carry literal text our substitution would still fire on; **unverified**, and named
 * here rather than guarded against.
 */
export interface SlackTextObject {
  readonly type?: string;
  readonly text?: string;
}

/**
 * **One Block Kit block, narrowed to the seven types the allowlist renders**.
 *
 * ⚠⚠ **`block_id` is deliberately absent.** It is **regenerated on every read** — 20 of 20 app-posted
 * messages returned a different one on three reads seconds apart, with no edits *(measured)* — so it
 * is `CensusEntry`'s forbidden *input belonging to this read rather than to the object*, live today,
 * in the payload we already fetch. A field that is not on the type cannot be rendered by accident,
 * and that is the whole reason the allowlist renders prose and never a serialisation.
 *
 * **The type list is open and Slack says so** — *"expect to encounter other (even undocumented)
 * elements"* — so this interface describes what is read, not what arrives, and every unknown type
 * renders to nothing rather than to an error.
 */
export interface SlackBlock {
  readonly type?: string;
  /**
   * A text object on `section` and `header`; ⚠ a **bare string** on `markdown`, which is Slack's own
   * shape for that block and the reason this field is a union rather than an object.
   */
  readonly text?: SlackTextObject | string;
  /** `section`'s fields, each rendered on its own line. */
  readonly fields?: readonly SlackTextObject[];
  /** `rich_text`'s containers, and `context`'s text and image elements. */
  readonly elements?: readonly SlackBlockElement[];
  /** `image` and `video`. ⚠ **No URL field is transcribed** — see `render.ts`'s allowlist. */
  readonly title?: SlackTextObject;
  readonly alt_text?: string;
  readonly description?: SlackTextObject;
}

/**
 * **One element inside a block** — a rich-text container, a rich-text inline element, or a `context`
 * element, all three of which arrive in the same `elements` array position.
 *
 * One flat interface rather than a union, in `SlackMessage`'s idiom: the walk switches on `type` and
 * reads the fields that type carries, and a union would buy a discriminant the wire does not promise
 * — Slack's own reference has no complete field table for these, and several documented element types
 * have no reference page at all.
 *
 * ⚠ **A rich-text `text` element's `text` arrives *unescaped*** *(measured)*, unlike every text
 * object above it. That asymmetry is the one thing about this type worth carrying in your head, and
 * `renderSlackMrkdwn` states it at the function that would corrupt the bytes.
 */
/**
 * A `text` element's emphasis. ⚠ `highlight`, `client_highlight`, `underline` and `unlink` are named
 * in Slack's reference and **never defined**, so they are not here and they render nothing.
 */
export interface SlackTextStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strike?: boolean;
  readonly code?: boolean;
}

export interface SlackBlockElement {
  readonly type?: string;
  /** A container's own elements — a list's items, a quote's or a section's inline run. */
  readonly elements?: readonly SlackBlockElement[];
  /** A `text` element's text, a `link`'s label, and a `context` text object's text. */
  readonly text?: string;
  /**
   * ⚠⚠ **One key, two shapes, and the wire really is like this**: an **object** on a `text` element
   * (`code` among them, documented only in a 2019 changelog and emitted in practice *(measured)*),
   * and a **string** on a `rich_text_list` (`"bullet"` or `"ordered"`). A renderer that read one as
   * the other would silently emit nothing, so the union is written down rather than narrowed away.
   */
  readonly style?: SlackTextStyle | string;
  readonly user_id?: string;
  readonly channel_id?: string;
  readonly usergroup_id?: string;
  readonly range?: string;
  /** ⚠ A **number** here, where the `<!date^…>` form carries the same instant as a string *(measured)*. */
  readonly timestamp?: number;
  /**
   * ⚠⚠ **Never computed, and transcribed only so that the refusal is visible.** The tokens are
   * viewer-relative *by specification* — `{time}` renders differently per reader, and the
   * `{date_pretty}` family would re-render the file every night for ever. See `renderDate`.
   */
  readonly format?: string;
  readonly fallback?: string;
  readonly url?: string;
  /** ⚠ Bare — `"wave"`, never `"wave::skin-tone-2"`. The tone is the separate integer below *(measured)*. */
  readonly name?: string;
  readonly skin_tone?: number;
  /** A `color` element's value, rendered verbatim. */
  readonly value?: string;
  /** A `context` image element's alt text, which is the only thing an image contributes. */
  readonly alt_text?: string;
  /** `rich_text_list` — four spaces of indent per level, and the marker cycles with `indent mod 3`. */
  readonly indent?: number;
  /** ⚠ **Zero-based, and it seeds the marker** rather than the number *(measured)*. */
  readonly offset?: number;
  /** Read by nothing — *(measured: it contributes nothing to Slack's own serialisation either)*. */
  readonly border?: number;
  /**
   * ⚠ `rich_text_preformatted`'s syntax-highlighting hint, **dropped**: `message.text` cannot carry
   * it, and emitting it from one front end only would be the two paths disagreeing in their most
   * visible form *(measured: `"python"` really is stored on the block and really is absent from
   * `text`)*. **The sharpest single thing the ladder's ordering costs.**
   */
  readonly language?: string;
}

/**
 * **One secondary attachment** — legacy, still returned on every message that ever carried one, and
 * read for exactly that reason.
 *
 * Slack's deprecation notice is about what apps should **write**; reading it as retroactive would
 * refuse five years of bot history, so it is not read that way here.
 *
 * ⚠ **Five of these fields exist only to drop the attachment.** `service_name`, `from_url`,
 * `original_url`, `is_msg_unfurl` and `is_app_unfurl` are the link-unfurl markers, and an unfurl's
 * bytes move without an edit — see `render.ts`'s unfurl guard for why that is the byte-stability
 * decision of the whole ticket.
 *
 * **Refused, and therefore not transcribed**: `color` (presentation, and an agent reading *danger* as
 * content is worse than nothing), `image_url` and `thumb_url` (URLs to bytes we do not hold), and the
 * attachment's own `ts` (the message carries one). ⚠ **`mrkdwn_in` is refused too** — optional,
 * inconsistently set, and its member values are nowhere enumerated, so branching on it would make a
 * file's bytes depend on a flag apps forget and on a vocabulary Slack never published.
 */
export interface SlackAttachment {
  readonly fallback?: string;
  readonly author_name?: string;
  readonly pretext?: string;
  /** ⚠ Unescaped but **never substituted** — Slack escapes it and it *"cannot contain markup"*. */
  readonly title?: string;
  readonly title_link?: string;
  readonly text?: string;
  /** Each field's title and value on its own line. ⚠ The title takes `title`'s rule, not `text`'s. */
  readonly fields?: readonly { readonly title?: string; readonly value?: string }[];
  readonly footer?: string;
  /** An attachment may carry blocks, and they go through the same allowlist — no new machinery. */
  readonly blocks?: readonly SlackBlock[];
  readonly service_name?: string;
  readonly from_url?: string;
  readonly original_url?: string;
  readonly is_msg_unfurl?: boolean;
  readonly is_app_unfurl?: boolean;
}

/** Only consumed uploaded-file metadata. Unknown wire values are validated before use. */
export interface SlackFile {
  readonly id?: string;
  readonly name?: string | null;
  readonly title?: string;
  readonly mimetype?: string | null;
  readonly size?: number;
  readonly mode?: string;
  readonly is_external?: boolean;
  readonly external_type?: string;
  readonly editable?: boolean;
  readonly filetype?: string;
  readonly file_access?: string;
  readonly is_hidden_by_limit?: number;
  readonly is_deleted?: boolean;
  readonly is_tombstoned?: boolean;
  readonly date_delete?: number;
  readonly restriction_type?: number;
  readonly url_private_download?: string;
  readonly url_private?: string;
}

/**
 * One message off a history page, narrowed to what this Source reads.
 *
 * ⚠ **`edited` is transcribed and is *refused* as a version input**. Slack sets
 * `edited.ts` from its own automatic language detection as well as from people, and nothing documents
 * that it is always set — so a version keyed on it would both over-report (a detection pass we never
 * caused) and, worse, **under-report** (an edit that did not set it), which is the one direction a
 * census version may not fail in. The digest is over the rendered bytes instead, which cannot miss an
 * edit by construction.
 *
 * ⚠ **`last_read`, `subscribed` and `is_locked` are refused for a sharper reason**: they are *per
 * user* state on a *user* token. `last_read` is numerically equal to the last reply time and moves
 * when the token's owner opens Slack in their own client *(measured)* — a version reading it would
 * re-render a person's archive because that person looked at it.
 */
export interface SlackMessage {
  readonly ts?: string;
  readonly type?: string;
  readonly subtype?: string;
  readonly user?: string;
  readonly bot_id?: string;
  readonly username?: string;
  /**
   * ⚠ **A bot's name, and the only place it exists** *(measured: the bot posting 20 messages does
   * not appear in the user directory at all)* — which is why it is read off the message and never
   * looked up. It is present **alongside `user`** on a message posted through the Web
   * API with a *user* token, so it is not a bot marker and `render.ts` does not branch on it.
   */
  readonly bot_profile?: { readonly name?: string };
  /**
   * ⚠ Read by **one** thing — the second unfurl detector, *an attachment on a message with no bot id
   * and no app id is an unfurl by construction*, which needs no undocumented field.
   * ⚠⚠ **Its converse is measurably false and must not be reused as a bot detector**: a person's own
   * message routinely carries `bot_id` *and* `app_id` when it is sent through the Web API.
   */
  readonly app_id?: string;
  readonly text?: string;
  /**
   * **The second front end onto one back end**  — allowlisted, never dumped.
   *
   * ⚠ **Slack synthesises this field's sibling.** All six blocks-only posts came back with a
   * populated `text`, space-joined from the block texts with no newlines *(measured)*, which is why
   * the ladder's first suppression exists at all.
   */
  readonly blocks?: readonly SlackBlock[];
  /** Secondary, additive, and rendered as a trailing section — minus the unfurls. */
  readonly attachments?: readonly SlackAttachment[];
  /**
   * The files this message names.
   *
   * ⚠ **A file shared with no message at its timestamp is not ours to find.** *Every file in a
   * channel* and *every file reachable from the day files* are different sets, and this is the second:
   * the corpus is messages, and a file is named where a message names it.
   */
  readonly files?: readonly SlackFile[];
  /** Refused as a version input — see this interface's own comment. Never read. */
  readonly edited?: { readonly user?: string; readonly ts?: string };
  /**
   * ⚠⚠ **The thread marker, and it is created by the first reply rather than by the post**
   * *(measured: a parent gains `thread_ts`, `reply_count`, `latest_reply` and four more keys the
   * moment somebody answers — before that it is a nine-key ordinary message)*.
   *
   * `thread_ts === ts` is a **parent**; `thread_ts !== ts` on a message that reached a *history*
   * page is a **broadcast** — a reply its author asked to also show in the channel. An ordinary
   * reply carries a `thread_ts` too and never reaches a history page at all, which is the entire
   * reason threads cost a second method [`SlackRepliesEnvelope`].
   */
  readonly thread_ts?: string;
  /**
   * ⚠⚠ **The thread signature, undocumented on this response and load-bearing anyway** — the two
   * fields a thread's version is computed from, riding on the history page the census already makes
   * *(measured: present, and byte-identical to what `conversations.replies` answers, on a settled
   * 24-day-old parent, under a day-bounded window and on a truncated page)*. They are documented
   * **only** on the replies method, which is why `extractor.ts` counts how often they are absent:
   * that counter is what turns a Slack-side regression into a visible cost spike rather than into
   * missing replies.
   *
   * ⚠⚠ **`reply_count` excludes the parent and *decrements*, and `latest_reply` rolls *backwards***
   * *(measured: deleting one of two replies took the count 2 → 1 and the instant back to the
   * survivor's)*. Neither is a high-water mark, and `extractor.ts` compares them for **inequality**
   * only.
   *
   * ⚠ **`reply_users`, `reply_users_count` and the `root` snapshot are deliberately not
   * transcribed.** The first two add nothing to drift detection that these two miss; `root` is a
   * *third* copy of the parent's own signature riding on a broadcast, and two places carrying one
   * number is exactly how they come to disagree — the signature is read off the parent's own row.
   *
   * ⚠ **`parent_user_id` is recorded here and read by nothing**, because the fact is worth knowing
   * and the field is not worth having: it rides on a surviving reply and **flips to `USLACKBOT` when
   * the parent is deleted** *(measured)*. That is a **semantic** field on a message changing with no
   * edit to that message — `CensusEntry`'s third failure mode, live — so anything that digested a
   * reply's raw payload would re-render a whole thread because somebody deleted its parent. This
   * design digests the *rendered* bytes and never reads this, which is why the hazard costs nothing;
   * the sentence exists so that nobody adds the field without meeting the argument.
   */
  readonly reply_count?: number;
  readonly latest_reply?: string;
}

/**
 * **The history envelope, carried through to the walk** — see this file's header for why the
 * messages do not travel alone.
 *
 * ⚠ **`is_limited` must be tested for exact equality with `true`, never for truthiness.** It is
 * absent from all 52 live captures and absent from Slack's own generated response types *(though
 * nothing captured was behind a curtain)*, so a possibly-absent field read truthily would make
 * *"this field does not exist"* and *"the curtain is not down"* the same answer.
 */
export interface SlackHistoryEnvelope {
  readonly messages?: readonly SlackMessage[];
  readonly has_more?: boolean;
  /** The free-plan curtain's discriminator. */
  readonly is_limited?: boolean;
  /** ⚠ **Absent on the last page** — not `{next_cursor: ""}`, the key is gone *(measured)*. */
  readonly response_metadata?: SlackResponseMetadata;
}

/**
 * **One thread, whole** — the parent as `messages[0]` and then every reply, oldest first.
 *
 * ⚠⚠ **A one-message answer is a success and not a failure** *(measured: calling this on a `ts`
 * that is not a thread parent answers `ok: true` with that single message and nothing else)*. A
 * caller that read a length of one as *"the thread is gone"* would retire a live conversation's file
 * on a race; the answer for a thread that really has gone is the slug `thread_not_found`, which
 * `errors.ts` classifies `itemGone` — and unusually for Slack that slug is honest, because a thread
 * is visible to anyone who can read its channel.
 *
 * ⚠ **A tombstoned parent still answers.** A parent deleted while its replies survive comes back
 * with `subtype: tombstone`, `USLACKBOT` as its user and the text *"This message was deleted."*,
 * keeping its whole signature *(measured)* — so the thread stays an object. Delete the last
 * surviving reply and the tombstone vanishes with it, after which this method answers
 * `thread_not_found`: an object can appear and disappear again.
 */
export interface SlackRepliesEnvelope {
  readonly messages?: readonly SlackMessage[];
  readonly has_more?: boolean;
  readonly response_metadata?: SlackResponseMetadata;
}

/**
 * **The one reading of a next cursor, for both methods**.
 *
 * *Absent* and *empty* are one terminator, and they are not the same shape on the wire: the listing
 * ends with `{next_cursor: ""}` and the history method ends by dropping `response_metadata`
 * altogether. Two callers reading two shapes is two chances to write
 * `page.response_metadata.next_cursor` and throw on a last page that is behaving perfectly.
 */
export function nextCursorOf(envelope: {
  readonly response_metadata?: SlackResponseMetadata;
  readonly has_more?: boolean;
}): string | undefined {
  const metadata = envelope.response_metadata;
  if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) throw new SlackPagerUnbounded("Slack pagination", "pagination metadata was malformed");
  if (envelope.has_more !== undefined && typeof envelope.has_more !== "boolean") throw new SlackPagerUnbounded("Slack pagination", "has_more was malformed");
  const cursor = metadata?.next_cursor;
  if (cursor !== undefined && typeof cursor !== "string") throw new SlackPagerUnbounded("Slack pagination", "the cursor was malformed");
  if ((cursor === undefined || cursor === "") && envelope.has_more === true) throw new SlackPagerUnbounded("Slack pagination", "has_more carried no continuation cursor");
  return cursor === undefined || cursor === "" ? undefined : cursor;
}

/**
 * ⚠⚠ **A UTC day's two bounds, at six decimal places, both inclusive**.
 *
 * A Slack timestamp carries **exactly six** fractional digits, so `00:00:00.000000` and
 * `23:59:59.999999` **partition a UTC day exactly**: no message can fall between two days and none
 * can belong to both. The census assigns a message to a day by the same rule (`utcDayOf` in
 * `extractor.ts` floors the same instant), so a single-object re-read of a day returns exactly the
 * set the census counted — the two agree by construction rather than by care.
 *
 * `inclusive=true` is what makes the bounds bounds: Slack ignores the parameter unless a timestamp is
 * supplied, and without it a message landing exactly on midnight would belong to neither day.
 */
export function slackDayWindow(dayStartMs: number): { readonly oldest: string; readonly latest: string } {
  const startSeconds = Math.floor(dayStartMs / 1000);
  return {
    oldest: `${startSeconds}.000000`,
    latest: `${startSeconds + 86_399}.999999`,
  };
}

export class SlackApi {
  readonly #session: SourceSession;
  readonly #endpoints: SlackEndpoints;

  constructor(session: SourceSession, endpoints: SlackEndpoints) {
    this.#session = session;
    this.#endpoints = endpoints;
  }

  /**
   * **Who this token is, and which workspace it reads** — the `providerAccount` slot's whole call,
   * and the first call of every pass.
   *
   * It needs no scope, which is what lets the connect path make it before a Connection exists, and it
   * answers four questions at once. The pass needs two of them: the team id that roots every Vault
   * path, and the workspace name that makes that segment readable.
   */
  authTest(): Promise<SlackAuthTest> {
    return this.#call<SlackAuthTest>("auth.test", {});
  }

  /**
   * `auth.test`, **plus the fourth answer** — the granted scopes, which are not in the body at all.
   *
   * The connect path's pre-check needs them and the read path does not, which is why this is a second
   * method rather than a wider return on the one above: a pass would otherwise carry a header it
   * never looks at into every call site.
   *
   * `x-oauth-scopes` is comma-separated in grant order; `toHttpResponse` has already lower-cased
   * every header name, so no case handling is needed here. `undefined` when Slack sent none —
   * `missingSlackScopes` reads that as *nothing was granted*, which is the honest answer.
   */
  async authTestWithGrant(): Promise<{
    readonly identity: SlackAuthTest;
    readonly grantedScopes: string | undefined;
  }> {
    const { body, response } = await this.#send<SlackAuthTest>("auth.test", {});
    return { identity: body, grantedScopes: response.headers["x-oauth-scopes"] };
  }

  /**
   * One page of `conversations.list` — **the corpus, and the only authority on what exists**.
   *
   * Both filters are written out on every call; see {@link SLACK_CHANNEL_TYPES} for the silent
   * deletion the defaults would cause. The cursor is Slack's own, passed back verbatim.
   */
  listConversations(input: { readonly cursor: string | undefined; readonly limit?: number }): Promise<SlackConversationsList> {
    return this.#call<SlackConversationsList>("conversations.list", {
      types: SLACK_CHANNEL_TYPES,
      exclude_archived: "false",
      limit: String(input.limit ?? SLACK_LIST_PAGE_SIZE),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  }

  /**
   * **One channel, for existence** — the browse tree's per-node call.
   *
   * The tree Slack offers is flat and every node is a leaf, so this never asks for children: it asks
   * whether the id a person already has selected still resolves. Its whole answer to the route is
   * either *yes, here is a name* or a `channel_not_found` the route reads as `unresolvable`.
   */
  conversationInfo(input: { readonly channelId: string }): Promise<SlackConversationInfo> {
    return this.#call<SlackConversationInfo>("conversations.info", { channel: input.channelId });
  }

  /**
   * One page of `users.list` — **the people directory**, swept once at the head of every pass.
   *
   * `limit` is spelled out for {@link SLACK_USERS_PAGE_SIZE}'s reasons, and there is deliberately no
   * since-parameter to pass: this method has none, so every pass reads the whole directory.
   */
  listUsers(input: { readonly cursor: string | undefined; readonly limit?: number }): Promise<SlackUsersList> {
    return this.#call<SlackUsersList>("users.list", {
      limit: String(input.limit ?? SLACK_USERS_PAGE_SIZE),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  }

  /**
   * `usergroups.list` — **the whole user-group directory in one call**, disabled groups included.
   *
   * ⚠ `include_disabled` is sent on every pass rather than left to its default: **a disbanded group
   * is still mentioned in the messages we are rendering**, and its handle is the only thing that
   * turns `<!subteam^S0123>` into a sentence. There is no cursor — the method paginates not at all.
   */
  listUsergroups(): Promise<SlackUsergroupsList> {
    return this.#call<SlackUsergroupsList>("usergroups.list", { include_disabled: "true" });
  }

  /**
   * One page of `conversations.history`, **as its envelope** — see the header.
   *
   * `oldest` bounds the walk below at the horizon floor; `oldest` **and** `latest` together bound a
   * single-object read to one UTC day. `inclusive` is sent whenever either bound is, because Slack
   * ignores it otherwise and a message exactly on a bound would otherwise fall out of both days.
   */
  conversationHistory(input: {
    readonly channelId: string;
    readonly oldest?: string;
    readonly latest?: string;
    readonly cursor: string | undefined;
    readonly limit?: number;
  }): Promise<SlackHistoryEnvelope> {
    const bounded = input.oldest !== undefined || input.latest !== undefined;
    return this.#call<SlackHistoryEnvelope>("conversations.history", {
      channel: input.channelId,
      limit: String(input.limit ?? SLACK_HISTORY_PAGE_SIZE),
      ...(input.oldest === undefined ? {} : { oldest: input.oldest }),
      ...(input.latest === undefined ? {} : { latest: input.latest }),
      ...(bounded ? { inclusive: "true" } : {}),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  }

  /**
   * One page of `conversations.replies` — **the only per-object call this Source makes, and it is
   * never made by a census**.
   *
   * The whole economy of this Source is that a thread's *version* rides on the history page as an
   * incidental behaviour [{@link SlackMessage.reply_count}], so this method is reached only from an
   * addressed read, and only for a thread whose version actually moved. A census that called it
   * would be roughly 100 000 calls a pass on a large workspace instead of roughly 20.
   *
   * `limit` is spelled out for {@link SLACK_HISTORY_PAGE_SIZE}'s reasons, and no window is sent: a
   * thread is asked for by its parent's `ts` and it answers whole. The cursor is Slack's own.
   */
  conversationReplies(input: {
    readonly channelId: string;
    readonly threadTs: string;
    readonly cursor: string | undefined;
    readonly limit?: number;
  }): Promise<SlackRepliesEnvelope> {
    return this.#call<SlackRepliesEnvelope>("conversations.replies", {
      channel: input.channelId,
      ts: input.threadTs,
      limit: String(input.limit ?? SLACK_HISTORY_PAGE_SIZE),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  }

  /** Fresh metadata for an addressed uploaded-file read; files:read is already requested. */
  fileInfo(fileId: string): Promise<{ readonly file?: SlackFile }> {
    return this.#call("files.info", { file: fileId });
  }

  /**
   * ⚠⚠ **Every response is checked for a false `ok` before anything else.**
   *
   * The transport hands back a `200` for almost every Slack failure there is, so a caller that read
   * `body.channels` off a `{"ok":false,"error":"missing_scope"}` would get `undefined`, treat it as an
   * empty listing, and hand a **complete census over an empty corpus** to reconciliation. That is the
   * one shape this whole Source is built to make unreachable, and this is the line that does it.
   *
   * The method name — not the URL — travels into the error, because that is what a person greps for
   * in Slack's own documentation. `slackApiErrorFrom` decides whether a body is a failure at all; a
   * body it cannot read is not this file's to interpret.
   */
  async #call<T>(method: string, params: Readonly<Record<string, string>>): Promise<T> {
    return (await this.#send<T>(method, params)).body;
  }

  /**
   * The same call, **keeping the response** — for the one caller that needs a header rather than a
   * body ({@link authTestWithGrant}). `#call` is this with the envelope dropped, so there is one
   * place that builds a Slack URL and one place that turns a Slack failure into an error.
   */
  async #send<T>(
    method: string,
    params: Readonly<Record<string, string>>,
  ): Promise<{ readonly body: T; readonly response: HttpResponse }> {
    const url = new URL(`${this.#endpoints.slackApiBaseUrl}/${method}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

    const response = await this.#session.http().send({ method: "GET", url: url.toString() });
    const body = response.json<unknown>();
    const failure = slackApiErrorFrom(method, response.status, body);
    if (failure !== undefined) throw failure;
    return { body: body as T, response };
  }
}

/** One trusted value feeds admission, classifier, allowlist and budget. */
export function slackDownloadOrigin(endpoints: SlackEndpoints): string {
  const url = new URL(endpoints.slackFileDownloadOrigin ?? "https://files.slack.com");
  if (url.username || url.password || url.hash || url.search || url.pathname !== "/" ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Invalid trusted Slack file download origin");
  }
  return url.origin;
}
