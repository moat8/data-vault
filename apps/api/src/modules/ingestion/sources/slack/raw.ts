import type { Unretrievable } from "../../../vault/enumeration.js";
import type { SlackTextAttachmentExtension } from "./attachments.js";

/**
 * **`Entity.raw` for one UTC day of one channel — the rendered messages, and nothing that is not a
 * property of them**.
 *
 * Two types one layer apart, the Gmail idiom with Slack's nouns: {@link
 * import("./slack-api.js").SlackMessage} is what a history page returns, and {@link SlackMessageRaw}
 * is what the Normalizer reads.
 *
 * ## ⚠⚠ Everything here is **already rendered**, and that is the law rather than a convenience
 *
 *  A Normalizer is a pure function from an Entity to files — no session, no transport, no
 * awaiting — so it *physically cannot* resolve a user id into a name, and it must not be handed a map
 * either, because then the interpolation would happen somewhere the census cannot reach and the
 * version would be a promise about bytes it never saw. **The law: the raw payload carries no
 * unresolved id and no name map.** So `author` and `text` below are strings the *Extractor* produced,
 * and they are exactly the two strings the day's version digests.
 *
 * So `author` reads `Sarah Chen (U0DANA)` and `text` reads `@Bob Iyer can you look at #deploys?` —
 * **there is no id left in either that a directory could have resolved, and no map anywhere for one
 * to be resolved against**. By composing blocks and
 * attachments into it. and changes nothing about the shape. the digest or this law.
 *
 * ## What is deliberately **not** here, each with the reason it was refused
 *
 * - **`edited`.** Refused as a version input and therefore refused as a field: Slack sets `edited.ts`
 *   from its own language detection as well as from people, and nothing documents that it is always
 *   set [`slack-api.ts`]. The digest covers the rendered text, which cannot miss an edit.
 * - **`last_read`, `subscribed`, `is_locked`.** Per-*user* state on a *user* token. `last_read` moves
 *   when the token's owner opens Slack in their own client *(measured)*, so a file that rendered it
 *   would be rewritten because somebody read it.
 * - **The deleted flag on a person.** Mutable state about who somebody is *now*; rendering it would
 *   make leaving a company rewrite every file that person ever appeared in.
 * - **Message and reply counts, and the day's last-message time.** Derivable by reading the file they
 *   would sit on top of, and each is a second authority for something the messages already say.
 * - **A per-message permalink.** The day's own link is in the front matter and the per-message form
 *   is arithmetic on `ts` that the roster states once.
 * - **A reply count, on the thread pointer or anywhere near it.** {@link SlackMessageRaw.thread} is
 *   an *address* and nothing else, precisely so that a reply to a week-long thread cannot move a
 *   different day's version.
 */

/**
 * **What a Slack day object *is*** — `EntityCore.kind`, `manifest_files.kind`, the `kind` of every
 * census entry and of every `VaultFile` this Source produces, and the `moat8_kind` in the front
 * matter.
 *
 * One constant in the raw pocket's own file, because three modules need it and none of them may own
 * it: the Extractor stamps it on the census entry and on the Entity, `paths.ts` returns it, and the
 * Exporter matches a file to its Manifest row on it. **A second spelling anywhere is a census naming
 * rows the Manifest does not hold** — which names nothing, and reconciliation deletes every row of the
 * Connection.
 *
 * `slackDay` and not `day`: `kind` is the Source's own vocabulary, and this Vault will hold Gmail's
 * `email_thread` and Slack's `slackThread` beside it.
 */
export const SLACK_DAY_KIND = "slackDay";

/**
 * **What a Slack thread object *is*** — {@link SLACK_DAY_KIND}'s sibling, and everything said there
 * about a second spelling holds here word for word.
 *
 * A thread is the census's **second kind** rather than a decoration on a day: it has its own
 * compound id (`<channelId>:<threadTs>`), its own file, its own leaf title and its own version
 * formula over its fully drained replies — see {@link SlackThreadRaw}.
 */
export const SLACK_THREAD_KIND = "slackThread";

/**
 * **What the roster *is*** — the census's **third** kind, one object per Connection, and everything
 * {@link SLACK_DAY_KIND} says about a second spelling holds here too.
 *
 * `slackWorkspace` and not `slackRoster`, because the object is the workspace: its `sourceObjectId`
 * is the bare team id, it is the only object on this Source whose id carries no colon, and it is the
 * only one that is not messages. It is **emitted first and costs no extra call** — its whole payload
 * is the channel listing the census drains anyway.
 */
export const SLACK_WORKSPACE_KIND = "slackWorkspace";

/** One message, as the day's file renders it and as the day's version digests it. */
export interface SlackMessageRaw {
  /**
   * **Slack's own timestamp, verbatim, with every fractional digit** — the message's identifier as
   * well as its instant, which is why there is no undated bucket anywhere in this Source: the case is
   * unreachable rather than handled.
   */
  readonly ts: string;
  /**
   * **The author as rendered**, and it is in the version's tuple for a reason worth keeping in front
   * of whoever next edits the formula: the author is *rendered into the file*, so a version that did
   * not cover it would leave every day a renamed person posted in **silently stale for ever** — the
   * one failure a census version may not have.
   *
   * It is `Sarah Chen (U0DANA)` — the name chain's answer with the id after it — and **the id rides
   * in the author position and only there**: a user id is immutable and contributes no churn, and
   * inline it would wreck the sentence the resolution exists to produce. A bot's name comes off the
   * message rather than from a directory, and an id the directory does not hold renders `@U0123`
   * alone [`render.ts`, `renderAuthor`].
   */
  readonly author: string;
  /**
   * **The text as rendered** — §7.4's composition ladder, whole: the message's `text` with its
   * mentions resolved and Slack's three entities unescaped exactly once, then the allowlisted blocks,
   * then the non-unfurl attachments, then the files line, then one fixed sentence if all of those
   * produced nothing.
   *
   * The field did not change shape when the ladder landed, and neither did the digest: **it is still
   * one string per message, and the version is still a digest over `(ts, author, text)`**. That is the
   * property that let blocks and attachments be added without a migration to either version formula.
   */
  readonly text: string;
  /** Exact Exporter leaves, or an explained waiting/refusal with retained names. */
  readonly files?: readonly { readonly filename: string; readonly files?: readonly string[]; readonly pendingReason?: string }[];
  /**
   * ⚠⚠ **The one field here that is not text, and the only one the digest does not cover** — so it
   * owes an argument, and the argument is that it **cannot move**.
   *
   * It marks the three subtypes that render as **one compact line** — a join, a leave and a channel
   * rename — where the full shape is a `##` heading, a timestamp line, the body and a `---`. So it is
   * a **rendering input outside the version**, which is exactly the failure a census version may not
   * have… unless the input is immutable, and this one is: a message's subtype is fixed when it is
   * posted, and the two events that could rewrite one — `message_changed` and `message_deleted` — are
   * hidden and **never return in history**. There is no read that could see a message
   * change from a join into an ordinary message, so there is no read whose file could go stale.
   *
   * ⚠ It is a **decision** and not a transcription, which is why it is a boolean and not the subtype:
   * `raw` carries nothing Slack said that a renderer would have to interpret, and the closed list of
   * three lives in `render.ts` beside the reason it is closed.
   */
  readonly system: boolean;
  /**
   * ⚠⚠ **The thread pointer: an address, and no path** — `<channelId>:<threadTs>`, on **parents and
   * broadcasts only, and in a day's messages only**.
   *
   * Set where a day is collected and left `undefined` where a thread is: inside a thread's own file
   * every message is already in the thread the file *is*, so a pointer there would say the file's
   * own name once per message.
   *
   * **A rendered relative path is what this is not.** `../threads/2026/03/…` would contain the
   * **mutable** channel directory and copy the layout itself into the bytes — a rename would move
   * every day file's content while every day's version compared equal, which is the one failure a
   * census version may not have. The address is two immutable ids, and the roster is where a reader
   * is told how to resolve one.
   *
   * ⚠⚠ **No count, no last-reply time, ever.** Either would make a reply to a week-long thread move
   * the version of a file about a *different* day's messages — the day file would be re-fetched and
   * re-delivered for something that did not happen in it.
   *
   * ⚠ **It is in the day's digest, and {@link SlackMessageRaw.system} is not** — see
   * `extractor.ts`'s `slackDayVersion`. The two look alike and are not: a subtype is fixed when a
   * message is posted, while *becoming a thread parent* happens the moment somebody first answers,
   * which adds this line to a day file that is otherwise byte-for-byte what it was.
   */
  readonly thread?: string;
}

/**
 * **The account segment's two inputs — `slack/<workspace name>__<T…>/`** — carried by all three
 * kinds, because all three sit under it.
 */
export interface SlackAccountRaw {
  /** `T…` verbatim, whatever prefix it carries. The Vault's account segment and the deep link's root. */
  readonly teamId: string;
  /**
   * The workspace's readable name, from `auth.test`.
   *
   * ⚠ **A path segment and never a byte of any file**, for {@link SlackPlacementRaw.channelName}'s
   * reason one level up: **no** version formula contains it, the roster's included — so a workspace
   * rename would move the bytes of any file that rendered it while every version compared equal.
   * `normalizer.ts` repeats the warning at the one place somebody would render it: the roster's own
   * heading, which is the team id for exactly this reason.
   */
  readonly workspaceName: string;
}

/**
 * **Where in the Vault a day or a thread sits** — the three path segments above `days/` and
 * `threads/`, shared because both kinds carry exactly them and a second copy is a second thing to
 * keep in step.
 */
export interface SlackPlacementRaw extends SlackAccountRaw {
  readonly channelId: string;
  /**
   * ⚠⚠ **The channel's name is in the path and in **no file's bytes**, and this is the one place the
   * layout prototype is deliberately not followed**.
   *
   * Neither version formula contains a channel name. So a name rendered *into a file* would move the
   * bytes while the version compared **equal** — the file silently stale from the next rename onwards,
   * which is precisely the failure a census version may not have. Making it legal would cost a term on
   * **both** formulas plus a full-horizon re-fetch per rename, which is hours on a busy channel.
   *
   * The prototype's intent — that a reader can tell which channel a file is from — is honoured
   * instead by the **immutable channel id**, which is in the front matter, in the day's heading and in
   * every directory segment. A rename therefore splits a channel's archive across two directories and
   * a single glob on the id still reads it whole; the roster explains that in prose.
   *
   * `normalizer.ts` repeats this warning at the point where somebody would add the field.
   */
  readonly channelName: string;
  readonly withheld?: Unretrievable;
  readonly storedPath?: string;
}

/** `Entity.raw` for one UTC day of one channel — a pure function of the messages the file renders. */
export interface SlackDayRaw extends SlackPlacementRaw {
  /** The UTC calendar day, `yyyy-mm-dd`. Half of the compound `sourceObjectId`; the file's heading. */
  readonly date: string;
  /**
   * **Oldest first** — chronological reading order. The census's newest-first sort is an emission
   *  order and not a rendering one.
   */
  readonly messages: readonly SlackMessageRaw[];
}

/**
 * `Entity.raw` for one thread — the parent and every reply, as one document.
 *
 * ## ⚠⚠ What is **not** here, and each absence is the same decision twice
 *
 * - **No reply count and no last-reply time.** They guide census ordering, and
 *   they are deliberately absent from its *bytes*: both move on every reply, and rendering them
 *   would mean re-delivering the file to every Device each time somebody answers — which is what
 *   the version is for and what a file is not.
 * - **No freshness flag.** Every in-corpus thread is discovered on each pass. Scheduling and
 *   provider pacing are not message content; the roster explains the bounded corpus once.
 * - **No title field.** The leaf title, the front-matter title and the heading are **one call** on
 *   the parent's rendered text [`paths.ts`, `slackThreadTitle`], so all three agree by construction
 *   rather than by three writers remembering to.
 */
export interface SlackThreadRaw extends SlackPlacementRaw {
  /**
   * **The parent's own `ts`, verbatim** — half of the compound `sourceObjectId`, the `thread_ts`
   * every reply carries, and the input to the deep link's `p…` half.
   *
   * ⚠ It is the **parent's** instant and never the last reply's: `threads/<yyyy>/<mm>` buckets on
   * it, and a live thread that bucketed on its newest reply would change path every pass.
   */
  readonly threadTs: string;
  /**
   * **Parent first, then every reply, oldest first** — which is the order `conversations.replies`
   * answers in and the order the file reads in.
   *
   * ⚠ A **tombstoned** parent is still a parent and still the first element: Slack returns it with
   * `subtype: tombstone` and the text *"This message was deleted."*, keeping the thread an object
   * for as long as one reply survives *(measured)*. Nothing here branches on that — it is a
   * message like any other and it renders whatever text Slack supplied.
   */
  readonly messages: readonly SlackMessageRaw[];
}

/**
 * **One channel, as the roster lists it** — the whole of what a listing row is worth to this Source
 * once the corpus has been walked.
 *
 * The three fields are exactly the roster's version tuple, in the roster's own order, which is what
 * makes the file and its version one statement rather than two: if the digest did not move, none of
 * these strings did, and the rendered table is a function of these strings alone.
 */
export interface SlackRosterRow {
  /** `C…`, immutable — the half of every directory name that a rename cannot touch. */
  readonly id: string;
  /**
   * The channel's name **now**, as `conversations.list` answered it this pass — and the one place a
   * channel name is legally in a file's bytes, because it is in *this* object's version formula.
   * `SlackPlacementRaw.channelName` is where the general prohibition and its reason are written.
   */
  readonly name: string;
  /**
   * **The rename trail, and it is free** — `SlackConversation.previous_names`, transcribed, oldest
   * first as Slack orders it *(measured: populated)*.
   *
   * It rides on the listing row the census already drains and nothing else in this Source reads it,
   * so the column that explains why `alerts__C0…` sits beside `eng-alerts__C0…` costs no call. Empty
   * for a channel that has never been renamed, which is most of them.
   */
  readonly previousNames: readonly string[];
}

/**
 * **`Entity.raw` for the roster** — the channel listing, and nothing that is not a property of it.
 *
 * ⚠ **It is the *listing*, never the selection.** The version formula is *"for each channel in the
 * listing, ordered by id"*, and a payload narrowed to `config.selection` would make the bytes a
 * function of a value the version does not contain — narrowing a selection would rewrite this file
 * while its version compared equal, which is the one failure a census version may not have. So the
 * roster names every channel the token can see, and says so in its own prose.
 *
 * ⚠ **No coverage date and no per-channel floor column**. This kind was added,
 * withdrawn and restored, and the coverage section is what left: it implied a cold single-object read
 * that walks the whole horizon, where this payload is rebuildable from `conversations.list` alone.
 * The coverage sentence lives on the Connection card; the per-channel column waits on
 * whether the curtain is uniform across channels, which is an open question with an owner.
 */
export interface SlackWorkspaceRaw extends SlackAccountRaw {
  /**
   * **Every channel the listing returned, ordered by id** — the version's order, so the digest and
   * the rendered table walk the same array in the same direction.
   */
  readonly channels: readonly SlackRosterRow[];
}

/** Original text, a converted document or exact sheet; refusals retain an existing Manifest placement. */
export interface SlackFileRaw extends SlackAccountRaw {
  readonly fileId: string;
  readonly filename: string;
  readonly extension?: SlackTextAttachmentExtension;
  readonly key?: string;
  readonly sheetTitle?: string;
  readonly storedPath?: string;
  readonly content: string | Uint8Array | Unretrievable;
}

/** Each raw arm has its own discriminant; normalization reads no network or Manifest state. */
export type SlackRaw = SlackDayRaw | SlackThreadRaw | SlackWorkspaceRaw | SlackFileRaw;
