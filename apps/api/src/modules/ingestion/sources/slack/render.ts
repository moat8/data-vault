import type {
  SlackAttachment,
  SlackBlock,
  SlackBlockElement,
  SlackFile,
  SlackMessage,
  SlackTextObject,
  SlackTextStyle,
  SlackUser,
} from "./slack-api.js";

/**
 * **How a Slack message becomes a sentence** — the name chain, the six mention primitives, the one
 * left-to-right scan that produces them, and the single unescape that follows it.
 *
 * ## ⚠⚠ Why this is a file of its own, and not two functions inside `extractor.ts`
 *
 * There are **two front ends onto one back end**. Both must produce the **same bytes** for the same
 * mention, because a message carries both and Slack decides which one an app populated — so a
 * mention that rendered differently through the two paths would make the corpus's bytes a function
 * of the posting client. **Six shared functions are what makes byte-identity a property of the call
 * graph rather than a habit**.
 *
 * ⚠ It is only possible because **the directory beats the embedded label** — a rich-text `user`
 * element carries an id and *no label field at all* *(measured)*, so a design that preferred the
 * label would have nothing to prefer on half of its inputs.
 *
 * ## ⚠⚠ The order is load-bearing, and it is two steps
 *
 * 1. Substitute every `<…>` in **one left-to-right scan over the escaped text**.
 * 2. *Then* unescape, with **a single alternation** over the three entities Slack escapes.
 *
 * Entities first, or somebody who literally typed `<@U0123>` — delivered as `&lt;@U0123&gt;` — has
 * their sentence turned into a real mention of a real person. One alternation, or three sequential
 * `.replace` calls take a doubly-escaped `&amp;lt;` down to a live `<` that the sender never wrote.
 *
 * The unescape runs over the **whole** substituted string rather than over the gaps between
 * entities, and that is deliberate: an embedded label and a date fallback both come *out of* the
 * escaped text, so they are escaped too and step 2 is the only thing that can fix them.
 *
 * **Substitution runs uniformly, including inside code spans, with no fence tracking.** Slack does
 * not format inside inline code, so a mention typed in backticks arrives **escaped** and step 1
 * cannot see it. The escaping is what makes uniform substitution safe.
 *
 * ## Entities are rewritten; emphasis is not
 *
 * Bold, italic, strike, emoji shortcodes, lists and fences are left exactly as Slack sent them.
 * Slack escapes only `&`, `<` and `>`, so a delimiter and a literal are indistinguishable without a
 * parser Slack does not specify, and a regular expression over underscores corrupts `snake_case`.
 * Accepted, in writing: single-asterisk bold reads as *italic* in a markdown viewer.
 *
 * ## ⚠ The Airweave `_clean_slack_mrkdwn` lift is refused entirely
 *
 *  It keeps the label and **discards the id**, never unescapes, and collapses runs of
 * whitespace — which for us would make the digest a function of a lossy transform. Its one genuinely
 * specific asset strips U+E000/U+E001, and those are documented on `search.messages` under
 * `highlight=true` only *(measured: no private-use character occurs anywhere in the corpus)*; we call
 * no search method, so a stripper for them would be a claim about our data that is not true. **This
 * file takes nothing from it and owes no attribution notice.**
 */

/**
 * **The three directories, resolved to the one string each id renders as** — and a count of the
 * lookups that fell through.
 *
 * A **value object with no transport**: the Extractor sweeps, this holds, and every renderer below
 * reads. That split is what keeps resolution in the Extractor, where the census can see it, and out
 * of the Normalizer, which is a pure function from an Entity to files and therefore *physically
 * cannot* resolve a name.
 *
 * ⚠ **The miss counter is the degraded render's only report.** A permanently missing decoration
 * scope (`users:read`, `usergroups:read`) leaves one of these maps empty on purpose — every lookup
 * then misses, the raw id is what the file says, and the count is **one number on the read's log
 * line** rather than a warning per object. An id that is simply not in a directory —
 * a departed member, a Slack Connect guest — lands on the same counter, which is right: both are
 * *this many things rendered as ids*, which is the number an operator can act on.
 */
export class SlackNames {
  readonly #users: ReadonlyMap<string, string>;
  readonly #channels: ReadonlyMap<string, string>;
  readonly #usergroups: ReadonlyMap<string, string>;
  #misses = 0;

  constructor(input: {
    readonly users: ReadonlyMap<string, string>;
    readonly channels: ReadonlyMap<string, string>;
    readonly usergroups: ReadonlyMap<string, string>;
  }) {
    this.#users = input.users;
    this.#channels = input.channels;
    this.#usergroups = input.usergroups;
  }

  /** How many lookups this read rendered as a raw id. See the class comment for what it is for. */
  get misses(): number {
    return this.#misses;
  }

  /** A person's rendered name — `profile.display_name` → `profile.real_name` → `real_name`. */
  user(userId: string): string | undefined {
    return this.#resolve(this.#users, userId);
  }

  /** A channel's current name, from the listing the census already makes. */
  channel(channelId: string): string | undefined {
    return this.#resolve(this.#channels, channelId);
  }

  /** A user group's handle, without its `@` — `usergroups.list`, including disabled groups. */
  usergroup(usergroupId: string): string | undefined {
    return this.#resolve(this.#usergroups, usergroupId);
  }

  /** One lookup, counted. A blank value is a miss: an empty name would render as a bare sigil. */
  #resolve(from: ReadonlyMap<string, string>, id: string): string | undefined {
    const found = from.get(id);
    if (found === undefined || found.trim().length === 0) {
      this.#misses += 1;
      return undefined;
    }
    return found;
  }
}

/** A directory of nothing, for a caller that renders before or without a sweep. Every lookup misses. */
export const NO_SLACK_NAMES = new SlackNames({ users: new Map(), channels: new Map(), usergroups: new Map() });

/**
 * ⚠⚠ **The human name chain: `profile.display_name` → `profile.real_name` → `real_name`**.
 *
 * People decorate it with pronouns, holidays and a joke that lasts a week. and
 * because the rendered name is inside the version, so the field that churns is the field that bills.
 * That was a **cost** argument and not a blocker, the owner's instruction is to follow the prototype
 * absent a concrete blocker, and **the cost is accepted**. If it is ever judged too expensive, the
 * reversal is this function and nothing else.
 *
 * ⚠ **`name` is refused by Slack's own documentation** — *"Don't use this. It once indicated the
 * preferred username for a user, but that behavior has fundamentally changed since"* — which is a
 * documented refusal rather than a preference; the prototype's chain ended on it and ours does not.
 * The `_normalized` variants are refused because they are the same field *"with any non-Latin
 * characters filtered out"*, which is data loss on every non-Latin name in a Vault that is UTF-8
 * throughout.
 *
 * ⚠ **`deleted` is never read.** A deactivated person renders exactly like anyone else: the flag is
 * mutable state about who somebody is *now* rather than a fact about the message, and rendering it
 * would make **somebody leaving the company rewrite every file they ever appeared in**.
 *
 * The blank rung is real rather than defensive: *(measured, the only human in the test workspace has
 * `display_name: ""` while `real_name` is populated)*, and Slack documents that an unsupplied field
 * *"may be null or may contain an empty string"*.
 */
export function slackUserName(member: SlackUser): string | undefined {
  return firstNonBlank(member.profile?.display_name, member.profile?.real_name, member.real_name);
}

/**
 * **The author, as the file's heading says it and as the day's version digests it**.
 *
 * ⚠⚠ **Branch on the message's `user` being *absent*, never on a bot profile or a bot id being
 * *present*** *(measured)*. A message posted through the Web API with a **user** token carries a bot
 * id, an app id and a bot profile **alongside** `user`, with no subtype — so the natural
 * bot-id-first implementation misattributes every one of those messages to the app. All 20 such
 * messages in the test workspace have that shape.
 *
 * ⚠ **The id rides in the author position and only there** — `Sarah Chen (U0DANA)` at the top of a
 * message, `@Sarah Chen` inline. A Slack user id is immutable and therefore contributes
 * no churn to the version, and it is the only stable identity a Slack account has, so an archive
 * without it is unjoinable with anything else. Inline it would wreck the sentence the resolution
 * exists to produce.
 *
 * **A bot's name comes off the message itself** — the bot profile's name, else the username — and
 * **never from a lookup**: it is already in the bytes the census digests, so it costs zero calls and
 * is correct by construction. *(Measured, the hard way: the bot posting 20 messages does not appear
 * in the user directory at all, so a lookup could not have resolved it.)*
 *
 * The unresolved rungs are `@U0123` / `@B0123` **alone**, with no parenthesised id after them: the
 * fallback already *is* the id, and `@U0123` says one thing twice.
 */
export function renderAuthor(message: SlackMessage, names: SlackNames): string {
  if (message.user === undefined) return renderBotAuthor(message);
  const name = names.user(message.user);
  return name === undefined ? `@${message.user}` : `${name} (${message.user})`;
}

/** The bot half of {@link renderAuthor} — off the message, never a lookup, so nothing is counted. */
function renderBotAuthor(message: SlackMessage): string {
  const name = firstNonBlank(message.bot_profile?.name, message.username);
  const botId = firstNonBlank(message.bot_id);
  if (name === undefined) return botId === undefined ? "" : `@${botId}`;
  return botId === undefined ? name : `${name} (${botId})`;
}

/**
 * **A message's rendered text — the composition ladder**.
 *
 * 1. **`text`**, through the scan below, **when it is non-blank** (whitespace-only counts as blank).
 * 2. **Then every allowlisted block, in the array's own order** — minus the rich-text blocks, and
 *    minus them only when step 1 produced something.
 * 3. **Then the non-unfurl attachments**, as a trailing section.
 * 4. **Then the files line.**
 * 5. **If steps 1–4 all produced nothing**, {@link SLACK_EMPTY_MESSAGE}.
 *
 * ⚠⚠ **The ordering confines the risk.** The bytes of essentially the whole human corpus rest on the
 * one field Slack documents, and never on the partially-undocumented block element schema — for which
 * Slack's own changelog says *"expect to encounter other (even undocumented) elements"* and for which
 * several documented types have no reference page at all.
 *
 * ## ⚠⚠ The two suppressions, which cannot both fire
 *
 * **The block-side one is evaluated first**: `text` is dropped when it **equals the allowlisted
 * blocks joined by single spaces**. *(Measured: all six blocks-only posts came back with a populated
 * `text` — **Slack synthesises it**, space-joining the block texts with no newlines and skipping the
 * blocks that carry no text. Duplication is the default for every app that follows Slack's own
 * accessibility guidance, not a rarity.)* When it fires, `text` is dropped, the blocks are the body,
 * and the second suppression has nothing left to suppress.
 *
 * **The second** drops the **rich-text** blocks behind a non-blank `text`, because they restate it —
 * rich text is the only block type Slack itself authors from the same bytes. Every *other* block was
 * written **in addition to** whatever the app put in `text` and the relationship is unspecified, so a
 * first-wins ladder would lose the commonest bot shape: a terse `text` beside a section carrying the
 * report. For every case that is not this exact equality the direction is unchanged — **duplicating a
 * message is recoverable, losing one is not.**
 *
 * ⚠ **A subtype carrying `text` and no blocks falls back to `text`** and does so for free: a join
 * line has a populated `text` and no block array at all *(measured)*, and **a missing block array is
 * not an empty render**. That case is the reason step 1 comes first rather than being a fallback.
 *
 * The rungs all end at the six primitives, so the two front ends emit the same bytes for the same
 * mention. What this may **never** become is a second renderer.
 */
export function renderMessageText(message: SlackMessage, names: SlackNames): string {
  const blocks = renderBlocks(message.blocks, names);
  const spoken = nonBlank(renderSlackMrkdwn(message.text ?? "", names));
  const body = spoken !== undefined && spoken === joinedAsSlackSynthesisesIt(blocks) ? undefined : spoken;
  const kept = body === undefined ? blocks : blocks.filter((block) => !block.isRichText);

  const sections = [
    body,
    ...kept.map((block) => block.text),
    ...renderAttachments(message, names),
    renderFileLines(message.files),
  ].filter((section): section is string => section !== undefined);

  return sections.length === 0 ? SLACK_EMPTY_MESSAGE : sections.join(SECTION_BREAK);
}

/**
 * **A message that renders to nothing, and it keeps its author and its timestamp**.
 *
 * One sentence, not a family: a history page returns the **whole** message, so there is no second
 * fetch that could fail and *"we did not read this"* is unreachable and cannot be confused with
 * *"this message is empty"*. It is a constant, which is what a digested string has to be — not a
 * count, not a list of the block types we declined, not the subtype, each of which would be a second
 * thing to keep stable for a reader who does not exist.
 *
 * ⚠ **This is a rendering, never an enumeration.** A day is an object if and only if the history call
 * returned at least one message in it, and **a day whose every message renders to this sentence is an
 * object**. If renderability decided enumeration, a bug in the block allowlist would
 * become a **deletion**.
 */
export const SLACK_EMPTY_MESSAGE = "_(no renderable text in this message)_";

/**
 * ⚠ **Exactly three subtypes render as one compact line**, and the list is closed.
 *
 * Each is a fact about membership or naming whose `text` **already names the actor** — `@Priya Raman
 * has joined the channel` — which is why dropping the author heading loses nothing and why no fourth
 * subtype may join them. Every other subtype keeps the full shape, including the four
 * administrative-looking ones that carry authored content.
 *
 * ⚠ **The rename is unverified**: `channel_name` was never observed in the one workspace measured.
 * Its text is Slack's, it rides in `text` like the other two, and it is digested like the other two —
 * so if the wording is not what the spec's example says, the file says whatever Slack said and no
 * version goes stale.
 *
 * ⚠ It reads the **subtype** and nothing else, which is what makes it safe to carry on a raw pocket
 * the digest does not cover: a message's subtype is fixed when it is posted, and the two events that
 * could rewrite one — `message_changed` and `message_deleted` — are hidden and never return in
 * history. See `raw.ts`'s `system` field, which is where that argument has to hold.
 */
export function isSlackSystemMessage(message: SlackMessage): boolean {
  return message.subtype !== undefined && SLACK_SYSTEM_SUBTYPES.has(message.subtype);
}

const SLACK_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set(["channel_join", "channel_leave", "channel_name"]);

/**
 * **A blank line between the ladder's sections** — the body, then each block, then each attachment,
 * then the files line.
 *
 * A single newline is a *soft* break in the language these files are written in, so a header block
 * and the section under it would run into one line in every reader that renders the markdown. The
 * separator inside a section is the newline, and that is where a list's items and an attachment's
 * rows live.
 */
const SECTION_BREAK = "\n\n";

/**
 * ⚠ **Slack's own synthesis, reproduced exactly**: the text-bearing blocks joined by **single
 * spaces**, with no newlines and with the blocks that render nothing skipped *(measured: a `header` +
 * `section` + `context` + `divider` post came back with the three texts space-joined and the divider
 * gone)*.
 *
 * It compares against the **rendered** block texts rather than the raw ones, and that is what makes
 * the equality survive a mention: both sides ran through the same substitution, so `<@U0…>` on the
 * `text` side and a `user` element on the block side land on the same bytes.
 *
 * `undefined` when there are no blocks, so that a message with a `text` and no blocks can never match
 * — the empty join would otherwise equal a blank `text`, and blank was already excluded.
 */
function joinedAsSlackSynthesisesIt(blocks: readonly RenderedBlock[]): string | undefined {
  return blocks.length === 0 ? undefined : blocks.map((block) => block.text).join(" ");
}

/**
 * **One left-to-right scan over the escaped text, then one unescape** — the two steps, in the one
 * order that is safe. See this file's header for what each of them prevents.
 *
 * ⚠ **This is a lexer and not a parser, and Slack's own escaping is what makes that legal**: it
 * escapes `&`, `<` and `>` and *nothing else*, so an **unescaped** `<` in message text **is** the
 * start of an entity, entities cannot nest, and nothing has to be tracked across the string.
 *
 * ⚠ It runs on a message's `text` and on a block's mrkdwn or plain-text object — every source that
 * arrives **escaped**. It must **not** run on a rich-text `text` element, which arrives *unescaped*
 * *(measured)*: unescaping there would corrupt a literal `&amp;` somebody typed.
 */
export function renderSlackMrkdwn(text: string, names: SlackNames): string {
  return unescapeSlackText(text.replace(SLACK_ENTITY, (whole, inner: string) => substituteEntity(whole, inner, names)));
}

/**
 * **Slack's three entities, undone exactly once, in a single alternation**.
 *
 * Three sequential replaces in the wrong order take `&amp;lt;` to `&lt;` to `<` and manufacture an
 * entity the sender never wrote; one alternation cannot, because each match is consumed and the
 * replacement is never re-scanned. Slack's escaping is **idempotent**, which is what makes this safe
 * to run unconditionally on the escaped path.
 */
export function unescapeSlackText(text: string): string {
  return text.replace(SLACK_ESCAPE, (_whole, entity: string) => SLACK_ESCAPES[entity] ?? _whole);
}

// ── The six primitives ────────────────────────────────────────────────────────────────────────────

/**
 * `<@U0123>` and `<@U0123|label>` → `@Sarah Chen`.
 *
 * ⚠ **The embedded label loses to the directory.** It is a copy Slack froze at post time, so
 * honouring it would put one person under two names inside one file — the defect the whole design
 * exists to avoid — and for users it is additionally deprecated: *"Slack will use the display name
 * when rendering all mentions. Use the user ID-only form."* The label survives as **one fallback
 * rung**, and the inconsistency it can introduce is confined to ids the directory does not contain,
 * which are things this Connection does not ingest.
 */
export function renderUserMention(names: SlackNames, userId: string, label?: string): string | undefined {
  if (userId.length === 0) return undefined;
  return `@${names.user(userId) ?? nonBlank(label) ?? userId}`;
}

/** `<#C0123>` and `<#C0123|general>` → `#general`, from the listing the census already makes. */
export function renderChannelMention(names: SlackNames, channelId: string, label?: string): string | undefined {
  if (channelId.length === 0) return undefined;
  return `#${names.channel(channelId) ?? nonBlank(label) ?? channelId}`;
}

/**
 * `<!subteam^S0123>` and `<!subteam^S0123|@handle>` → `@admins`.
 *
 * ⚠ **The label keeps its own sigil and the handle does not have one.** Slack writes the labelled
 * form as `<!subteam^S0123|@handle>` — the `@` is *inside* the label — while `usergroups.list`
 * answers a bare `handle`. So the resolved rung prepends `@` and the label rung does not, which is
 * the one place the three mention primitives do not share a shape.
 */
export function renderUsergroupMention(names: SlackNames, usergroupId: string, label?: string): string | undefined {
  if (usergroupId.length === 0) return undefined;
  const handle = names.usergroup(usergroupId);
  if (handle !== undefined) return `@${handle.startsWith("@") ? handle.slice(1) : handle}`;
  return nonBlank(label) ?? `@${usergroupId}`;
}

/**
 * `<!here>`, `<!channel>`, `<!everyone>`, labelled or not → `@here`, `@channel`, `@everyone`.
 *
 * `undefined` for anything else, which is what keeps the *anything else inside `<…>` is left
 * verbatim* row reachable: Slack's bang forms are an open family and a renderer that answered
 * `@whatever` for one it had never heard of would invent a mention.
 */
export function renderBroadcast(range: string): string | undefined {
  return BROADCAST_RANGES.has(range) ? `@${range}` : undefined;
}

/**
 * `<!date^ts^tokens^link|fallback>` → **the fallback, verbatim**; with no fallback, the instant as
 * ISO 8601 UTC.
 *
 * ⚠⚠ **The tokens are never computed**. They are viewer-relative *by specification* —
 * `{time}` renders as `6:39 AM` or `06:39` depending on the reader's own clock preference, and
 * `{date}` omits the year when the date is within six months of **now** — so computing them would
 * put a per-viewer, per-read, moving value into a file **and into its version**. The
 * `{date_pretty}` family (*"yesterday"*, *"today"*, *"tomorrow"*) would additionally re-render the
 * file every night, for ever. Slack's own fallback is a fixed string already inside the payload the
 * census digests, so it is both free and stable.
 *
 * The ISO rung is second-precision rather than millisecond, because a Slack date token carries
 * whole seconds and `.000Z` would be three digits of false precision in a person's sentence.
 */
export function renderDate(timestamp: string, fallback?: string): string | undefined {
  const supplied = nonBlank(fallback);
  if (supplied !== undefined) return supplied;
  const seconds = Number(timestamp);
  if (timestamp.trim().length === 0 || !Number.isFinite(seconds)) return undefined;
  return new Date(Math.floor(seconds) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * `<url|label>` → `[label](url)`; `<url|url>` and `<url>` → `<url>`, a bare autolink.
 *
 * ⚠⚠ **A pipe does not mean "there is a label"**. Slack returns a **typed** URL as the
 * bare angle form and a **pasted** one with the URL repeated as its own label — so without the
 * equality row a Vault full of pasted links renders as `[https://…](https://…)` throughout, which is
 * every one of them.
 *
 * The two escapes are CommonMark's and are the reason a label is not simply interpolated: a `[` or a
 * `]` inside one would close the link early, and a trailing backslash would escape the closing
 * bracket itself — so the backslash is escaped as well, which is more than the ticket's own wording
 * asks for and is the difference between a correct link and a broken one. A destination carrying a
 * space, a parenthesis or a control character takes the angle-bracket form. **No percent-encoding is
 * invented anywhere — the URL is Slack's.**
 */
export function renderLink(url: string, label?: string): string | undefined {
  if (url.length === 0) return undefined;
  const text = nonBlank(label);
  if (text === undefined || text === url) return `<${url}>`;
  return `[${escapeLinkLabel(text)}](${escapeLinkDestination(url)})`;
}

// ── The scan ──────────────────────────────────────────────────────────────────────────────────────

/**
 * **Entities do not nest**, so one non-greedy-by-construction character class is the whole grammar:
 * an unescaped `<` opens one and the next unescaped `>` closes it. Anything Slack did not produce
 * arrived escaped and cannot match.
 */
const SLACK_ENTITY = /<([^<>]*)>/g;

/** ⚠ **One alternation over the three entities Slack escapes** — see {@link unescapeSlackText}. */
const SLACK_ESCAPE = /&(amp|lt|gt);/g;

const SLACK_ESCAPES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">" };

const BROADCAST_RANGES = new Set(["here", "channel", "everyone"]);

/**
 * **A scheme is what makes an entity a link** — `https:`, `mailto:`, `tel:`, and whatever Slack
 * linkifies next.
 *
 * Without it the *anything else inside `<…>` is left verbatim* row would be unreachable: every
 * unrecognised entity would be rendered as a URL, and `<not a link>` would become an autolink to
 * nothing. Slack only ever emits the angle form around something it linkified, so requiring the
 * scheme costs nothing real and keeps the last row of the table honest.
 */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * **One entity, substituted** — the `<…>` table, top to bottom.
 *
 * The label is split at the **first** pipe, which is Slack's own rule: everything after it belongs to
 * the label, including a second pipe a person typed inside it.
 *
 * ⚠ **Every arm may decline**, and a declining arm leaves the entity *verbatim, brackets and all*.
 * That is the table's last row, and it is what an unknown bang form, an empty id and an unparseable
 * date all fall through to — because a renderer that guessed here would put a mention of somebody in
 * a file that never contained one.
 */
function substituteEntity(whole: string, inner: string, names: SlackNames): string {
  const bar = inner.indexOf("|");
  const target = bar < 0 ? inner : inner.slice(0, bar);
  const label = bar < 0 ? undefined : inner.slice(bar + 1);

  if (target.startsWith("@")) return renderUserMention(names, target.slice(1), label) ?? whole;
  if (target.startsWith("#")) return renderChannelMention(names, target.slice(1), label) ?? whole;
  if (target.startsWith("!")) return substituteBang(target.slice(1), label, names) ?? whole;
  if (URL_SCHEME.test(target)) return renderLink(target, label) ?? whole;
  return whole;
}

/** The three bang forms this Source understands. Everything else declines and stays verbatim. */
function substituteBang(bang: string, label: string | undefined, names: SlackNames): string | undefined {
  if (bang.startsWith(SUBTEAM_PREFIX)) return renderUsergroupMention(names, bang.slice(SUBTEAM_PREFIX.length), label);
  if (bang === DATE_BANG || bang.startsWith(`${DATE_BANG}^`)) {
    // `<!date^ts^tokens^link>` — the timestamp is the first field after the bang and the tokens and
    // the optional link are read by nothing, deliberately. See {@link renderDate}.
    return renderDate(bang.split("^")[1] ?? "", label);
  }
  return renderBroadcast(bang);
}

const SUBTEAM_PREFIX = "subteam^";
const DATE_BANG = "date";

// ── The block allowlist ───────────────────────────────────────────────────────────────────────────

/** One block that rendered to something, and whether it is the one type the second suppression drops. */
interface RenderedBlock {
  readonly text: string;
  readonly isRichText: boolean;
}

/** Every block that rendered to something, in the array's own order. A blank render is not a block. */
function renderBlocks(blocks: readonly SlackBlock[] | undefined, names: SlackNames): readonly RenderedBlock[] {
  const rendered: RenderedBlock[] = [];
  for (const block of blocks ?? []) {
    const text = nonBlank(renderBlock(block, names));
    if (text !== undefined) rendered.push({ text, isRichText: block.type === "rich_text" });
  }
  return rendered;
}

/**
 * **The allowlist, and it is closed**.
 *
 * ⚠⚠ **A block type not on this table renders to nothing and is not an error.** Slack's reference
 * lists twenty-one block types today where the Block Kit this design was first written against had
 * about ten, and its own changelog says to expect undocumented ones. A **denylist** — *render
 * everything except buttons* — would admit every type Slack ships next, sight unseen, into files an
 * agent reads and into a digest, and a new type appearing in a workspace would re-render its channel
 * with content nobody specified. An allowlist degrades a new type to nothing: visible, cheap, and
 * wrong in the recoverable direction.
 *
 * **Renders nothing, deliberately**: `divider` — ⚠ it must **not** forge the `---` the Normalizer
 * puts between messages, which would be *"no separator is unforgeable"* made worse by forging it
 * ourselves; `file` — two fields and no prose at all, and the evidence a file exists is the message's
 * own files array; `actions`, `input`, `context_actions` and a `section`'s accessory — **interactive
 * furniture renders to nothing on principle**: a button is an affordance and not a statement, its
 * label is the least stable text in Block Kit, and an app re-renders its own buttons on every
 * interaction, so a message whose buttons changed state would move a day's digest; and the nine
 * app-only types (`alert`, `card`, `carousel`, `container`, `data_table`, `data_visualization`,
 * `plan`, `table`, `task_card`), none of which is documented well enough to render deterministically.
 *
 * ⚠ **No URL is rendered from `image` or `video`** — a Slack-hosted URL is authenticated and
 * expiring, so it is bytes that move between passes for a file we do not hold.
 */
function renderBlock(block: SlackBlock, names: SlackNames): string | undefined {
  switch (block.type) {
    case "rich_text":
      return joinLines(renderRichTextContainers(block.elements, names));
    case "section":
      // The text object, then each field on its own line. The accessory is furniture.
      return joinLines([
        renderTextObject(block.text, names),
        ...(block.fields ?? []).map((field) => renderTextObject(field, names)),
      ]);
    case "header":
      // ⚠ **As a line of prose, never a markdown heading** — a `#` inside a day file would compete
      // with the file's own structure, where `#` is the day and `##` is a message.
      return renderTextObject(block.text, names);
    case "context":
      return joinWithSpaces((block.elements ?? []).map((element) => renderContextElement(element, names)));
    case "markdown":
      // ⚠ **Verbatim.** It is already the target language, so running a mrkdwn lexer over it would
      // apply the wrong grammar — and it is Slack's one block whose text is a bare string.
      return typeof block.text === "string" ? nonBlank(block.text) : undefined;
    case "image":
    case "video":
      return joinLines([
        renderTextObject(block.title, names),
        nonBlank(block.alt_text),
        renderTextObject(block.description, names),
      ]);
    default:
      return undefined;
  }
}

/**
 * ⚠ **A text object's `type` decides its grammar, and the two answers differ**.
 *
 * A `mrkdwn` object arrives escaped **and** carries the same `<…>` grammar as a message's `text`, so
 * it takes the whole scan. A `plain_text` object arrives escaped and carries **no** grammar — Slack
 * does not link mentions inside one — so it is **unescaped only**, and an unescaped `<@U…>` there is
 * a person's literal typing rather than a mention. Anything else takes the safer of the two.
 */
function renderTextObject(object: SlackTextObject | string | undefined, names: SlackNames): string | undefined {
  // A bare string is the `markdown` block's shape, and that block renders verbatim through its own arm.
  if (object === undefined || typeof object === "string") return undefined;
  const text = nonBlank(object.text);
  if (text === undefined) return undefined;
  return object.type === "mrkdwn" ? renderSlackMrkdwn(text, names) : unescapeSlackText(text);
}

/** A `context` element: a text object, or an image contributing **its alt text and nothing else**. */
function renderContextElement(element: SlackBlockElement, names: SlackNames): string | undefined {
  return element.type === "image" ? nonBlank(element.alt_text) : renderTextObject(element, names);
}

// ── The rich-text walk ────────────────────────────────────────────────────────────────────────────

/**
 * **The four containers, joined by single newlines** *(measured: adjacent containers are separated by
 * exactly one `\n`, and no trailing newline follows the last one)*.
 */
function renderRichTextContainers(
  containers: readonly SlackBlockElement[] | undefined,
  names: SlackNames,
): readonly (string | undefined)[] {
  return (containers ?? []).map((container) => renderRichTextContainer(container, names));
}

/**
 * ⚠⚠ **The walk emits mrkdwn delimiters, not markdown**.
 *
 * `style.bold` renders `*text*` and not `**text**`, and this looks wrong for about ten seconds.
 * A message's `text` reaches the Vault with `*bold*` in it untouched, because Slack escapes only three
 * characters and a delimiter is therefore indistinguishable from a literal without a parser Slack does
 * not specify. So if this walk emitted markdown, **the same message would produce different bytes
 * depending on which field the posting client happened to populate** — and a Slack-side flip in which
 * field it fills would re-render the corpus. The walk reconstructs Slack's own serialisation
 * *(measured, exactly: `*b*`, `_i_`, `~s~`, `` `c` ``)*.
 *
 * It emits **already-substituted** output — it calls the six primitives directly and never re-lexes —
 * so there is no re-escaping step and none of the *"somebody literally typed `<@U0123>`"* hazard.
 */
function renderRichTextContainer(container: SlackBlockElement, names: SlackNames): string | undefined {
  switch (container.type) {
    case "rich_text_section":
      return nonBlank(renderRichTextElements(container.elements, names));
    case "rich_text_quote":
      return renderRichTextQuote(container, names);
    case "rich_text_preformatted":
      return renderRichTextPreformatted(container, names);
    case "rich_text_list":
      return renderRichTextList(container, names);
    default:
      return undefined;
  }
}

/**
 * ⚠ **`> ` with a space, once per line — and byte-identity is unreachable here**.
 *
 * Slack's own serialiser emits the marker **with** a space, while a human who typed `>quoted` has that
 * preserved space-less in `text`, and the leading whitespace **is not recoverable from the block** —
 * the element carries `"quoted"` in both cases. So the target is Slack's serialiser, because that is
 * what fills `text` in the only case this front end ever runs: an app that omitted `text`.
 * **A known, recorded divergence of one space, and it is the only one of its kind.**
 */
function renderRichTextQuote(container: SlackBlockElement, names: SlackNames): string | undefined {
  const quoted = nonBlank(renderRichTextElements(container.elements, names));
  return quoted === undefined ? undefined : quoted.split("\n").map((line) => `> ${line}`).join("\n");
}

/**
 * ⚠ **An inline fence — three backticks, the content, three backticks, with no newlines anywhere**
 * *(measured: Slack's own serialiser emits ` ```def f():\n    return 1``` ` on one logical run)*.
 *
 * Gmail's run-counting — open a longer fence when the content holds backticks — is deliberately not
 * used, and the `language` hint is deliberately dropped. Both are the same symmetry argument: a
 * message's `text` carries fences **verbatim**, so a path that fenced defensively or emitted
 * ` ```python ` would disagree with the other path in the one place the disagreement is loud.
 * **The dropped language is the sharpest single thing the ladder's ordering costs**, and it is named
 * here so nobody rediscovers it as a bug.
 */
function renderRichTextPreformatted(container: SlackBlockElement, names: SlackNames): string | undefined {
  const code = nonBlank(renderRichTextElements(container.elements, names));
  return code === undefined ? undefined : `\`\`\`${code}\`\`\``;
}

/**
 * ⚠⚠ **The markers cycle with `indent mod 3`, and flat markers disagree with `text` on every nested
 * list** *(measured at levels 0–5)*: a bullet, a hollow bullet, a small filled square; or `1.`, `a.`,
 * `i.`. Four spaces of indent per level, one space after the marker, items joined by newlines, and
 * `border` read by nothing *(measured: it contributes nothing to Slack's serialisation either)*.
 *
 * ⚠ **`offset` is zero-based and seeds the marker rather than the number** *(measured: `offset: 3` at
 * indent 0 gave `4.` then `5.`, and `offset: 2` at indent 1 gave `c.`)*. A list does not continue an
 * earlier list's numbering on its own.
 */
function renderRichTextList(list: SlackBlockElement, names: SlackNames): string | undefined {
  const indent = Math.max(0, Math.trunc(list.indent ?? 0));
  const offset = Math.max(0, Math.trunc(list.offset ?? 0));
  const padding = LIST_INDENT.repeat(indent);
  const lines = (list.elements ?? []).map((item, position) => {
    const marker = listMarker(list, indent, offset + position + 1);
    const text = nonBlank(renderRichTextElements(item.elements, names));
    return text === undefined ? `${padding}${marker}` : `${padding}${marker} ${text}`;
  });
  return lines.length === 0 ? undefined : lines.join("\n");
}

const LIST_INDENT = "    ";

/**
 * ⚠ **The small filled square is two codepoints** — U+25AA followed by the text-presentation selector
 * U+FE0E. Emitting the bare U+25AA disagrees by one invisible character, which is the worst kind of
 * disagreement to debug.
 */
const LIST_BULLETS: readonly string[] = ["•", "◦", "▪︎"];

/** The three ordered alphabets, in the same `indent mod 3` cycle as the bullets. */
const LIST_ORDINALS: readonly ((ordinal: number) => string)[] = [String, lowerAlpha, lowerRoman];

function listMarker(list: SlackBlockElement, indent: number, ordinal: number): string {
  const rung = indent % LIST_BULLETS.length;
  if (list.style !== "ordered") return LIST_BULLETS[rung] ?? LIST_BULLETS[0] ?? "";
  return `${(LIST_ORDINALS[rung] ?? String)(ordinal)}.`;
}

/** `a`, `b`, … `z`, `aa` — bijective base 26, which is what a lettered list counts in. */
function lowerAlpha(ordinal: number): string {
  let remaining = Math.max(1, ordinal);
  let letters = "";
  while (remaining > 0) {
    const digit = (remaining - 1) % 26;
    letters = String.fromCharCode(97 + digit) + letters;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return letters;
}

/** `i`, `ii`, `iii`, `iv` — lowercase, and the only place this Source does arithmetic on a marker. */
function lowerRoman(ordinal: number): string {
  let remaining = Math.max(1, ordinal);
  let numeral = "";
  for (const [value, letters] of ROMAN_NUMERALS) {
    while (remaining >= value) {
      numeral += letters;
      remaining -= value;
    }
  }
  return numeral;
}

const ROMAN_NUMERALS: readonly (readonly [number, string])[] = [
  [1000, "m"],
  [900, "cm"],
  [500, "d"],
  [400, "cd"],
  [100, "c"],
  [90, "xc"],
  [50, "l"],
  [40, "xl"],
  [10, "x"],
  [9, "ix"],
  [5, "v"],
  [4, "iv"],
  [1, "i"],
];

/** A container's inline run, **concatenated with no separator** — Slack's own shape. */
function renderRichTextElements(elements: readonly SlackBlockElement[] | undefined, names: SlackNames): string {
  let run = "";
  for (const element of elements ?? []) run += renderRichTextElement(element, names) ?? "";
  return run;
}

/**
 * **One inline element**  — and six of the nine arms are the shared primitives, which is
 * what makes byte-identity between the two front ends a property of the call graph.
 *
 * ⚠ It is only possible because **the directory beats the embedded label**: a `user` element carries
 * an id and *no label field at all* *(measured)*, so a design that preferred the label would have
 * nothing to prefer here and the two paths would have been structurally incapable of agreeing.
 *
 * ⚠ **Anything else renders to nothing**, by the blocks table's own rule. The reference lists
 * twenty-three inner element types and several have no reference page at all, so a denylist here
 * would be a denylist against a provider that tells you to expect undocumented members.
 */
function renderRichTextElement(element: SlackBlockElement, names: SlackNames): string | undefined {
  switch (element.type) {
    case "text":
      return renderStyledText(element);
    case "user":
      return renderUserMention(names, element.user_id ?? "");
    case "channel":
      return renderChannelMention(names, element.channel_id ?? "");
    case "usergroup":
      return renderUsergroupMention(names, element.usergroup_id ?? "");
    case "broadcast":
      return renderBroadcast(element.range ?? "");
    case "date":
      // ⚠ The element carries the instant as a **number** where the `<!date^…>` form carries a string.
      return renderDate(element.timestamp === undefined ? "" : String(element.timestamp), element.fallback);
    case "link":
      return renderLink(element.url ?? "", element.text);
    case "emoji":
      return renderEmoji(element);
    case "color":
      return nonBlank(element.value);
    default:
      return undefined;
  }
}

/**
 * ⚠⚠ **A rich-text `text` element is never unescaped** *(measured: it arrives unescaped, unlike every
 * text object above it)*. Unescaping here would corrupt a literal `&amp;` somebody typed.
 *
 * The four styles wrap outwards in the table's own order, so bold is outermost. `highlight`,
 * `client_highlight`, `underline` and `unlink` are named in Slack's reference and **never defined**,
 * so they emit nothing rather than a delimiter this Source invented.
 */
function renderStyledText(element: SlackBlockElement): string | undefined {
  const text = element.text;
  if (text === undefined || text.length === 0) return undefined;
  // The same key carries a list's `"bullet"` — see `SlackBlockElement.style`.
  const style: SlackTextStyle = typeof element.style === "object" ? element.style : {};
  let styled = text;
  if (style.code === true) styled = `\`${styled}\``;
  if (style.strike === true) styled = `~${styled}~`;
  if (style.italic === true) styled = `_${styled}_`;
  if (style.bold === true) styled = `*${styled}*`;
  return styled;
}

/**
 * ⚠ **`:name:`, plus `::skin-tone-N:` when the tone is present** *(measured:
 * `{"name":"wave","unicode":"1f44b-1f3fb","skin_tone":2}` — the name is **bare** and the tone is a
 * separate integer, where `text` carries `:wave::skin-tone-2:`)*.
 *
 * ⚠ `unicode` stays ignored. It is the one field that looks like the easy answer and it is a
 * different alphabet entirely: emitting it would put a codepoint where both front ends carry a
 * shortcode.
 */
function renderEmoji(element: SlackBlockElement): string | undefined {
  const name = nonBlank(element.name);
  if (name === undefined) return undefined;
  return element.skin_tone === undefined ? `:${name}:` : `:${name}::skin-tone-${element.skin_tone}:`;
}

// ── Attachments ───────────────────────────────────────────────────────────────────────────────────

/**
 * **In, secondary, additive — and the unfurls are dropped**.
 *
 * ⚠⚠ **Two detectors run together, and the second needs no undocumented field**: a message with no
 * bot id **and** no app id cannot have authored an attachment — no Slack client lets a person write
 * one — so every attachment on it is an unfurl by construction. That covers the overwhelming majority
 * of unfurls, which are on human messages, using only fields the message documents.
 *
 * ⚠⚠ **Its converse is measurably false and must not be reused as a bot detector**: a person's own
 * message routinely carries both ids when it is sent through the Web API.
 */
function renderAttachments(message: SlackMessage, names: SlackNames): readonly string[] {
  const authored = message.bot_id !== undefined || message.app_id !== undefined;
  const rendered: string[] = [];
  for (const attachment of message.attachments ?? []) {
    if (!authored || hasUnfurlMarker(attachment)) continue;
    const section = renderAttachment(attachment, names);
    if (section !== undefined) rendered.push(section);
  }
  return rendered;
}

/**
 * ⚠ **The marker union, deliberately over-eager**.
 *
 * Slack publishes **no schema** for a Slack-generated unfurl attachment; there is one worked example
 * and three of its seven fields appear in the attachment reference at all. So the rule unions the one
 * marker that example shows with the four that are universal in the wild and documented nowhere.
 *
 * The reason it drops rather than renders: an unfurl lands **seconds to minutes after** the post and
 * Slack regenerates it when the target page's metadata changes — so rendering it would move a day's
 * digest and re-render a file because somebody else's marketing team changed a page title a year
 * later. Over-dropping costs a bot some decoration. Under-dropping is the one input the census cannot
 * see. It also adds nothing: the unfurl exists *because* the URL is in the text we already render.
 */
function hasUnfurlMarker(attachment: SlackAttachment): boolean {
  if (attachment.is_msg_unfurl === true || attachment.is_app_unfurl === true) return true;
  return [attachment.service_name, attachment.from_url, attachment.original_url].some(
    (marker) => nonBlank(marker) !== undefined,
  );
}

/**
 * **One attachment, as a trailing section**  — author name, pretext, title with its link,
 * text, each field's title and value on its own line, footer, then its nested blocks through the same
 * allowlist.
 *
 * ⚠ **`fallback` renders only if every other row is empty.** It is the attachment's own plain-text
 * summary, so it is the last rung, exactly parallel to the ladder's own last rung.
 */
function renderAttachment(attachment: SlackAttachment, names: SlackNames): string | undefined {
  const rows = [
    substituted(attachment.author_name, names),
    substituted(attachment.pretext, names),
    renderAttachmentTitle(attachment),
    substituted(attachment.text, names),
    ...(attachment.fields ?? []).flatMap((field) => [unescapedOnly(field.title), substituted(field.value, names)]),
    substituted(attachment.footer, names),
    ...renderBlocks(attachment.blocks, names).map((block) => block.text),
  ].filter((row): row is string => row !== undefined);

  return rows.length > 0 ? rows.join("\n") : substituted(attachment.fallback, names);
}

/** The title through the link primitive, so a `title_link` renders identically on either front end. */
function renderAttachmentTitle(attachment: SlackAttachment): string | undefined {
  const title = unescapedOnly(attachment.title);
  const link = nonBlank(attachment.title_link);
  return link === undefined ? title : renderLink(link, title);
}

/**
 * A text-bearing attachment field, through the whole scan.
 *
 * ⚠ **`mrkdwn_in` is ignored**: it is optional, inconsistently set, and its member values
 * are nowhere enumerated, so branching on it would make a file's bytes depend both on a flag apps
 * forget and on a vocabulary Slack never published. Substitution is safe on non-mrkdwn text **by
 * construction** — the `<…>` table leaves anything it does not recognise verbatim, brackets and all.
 */
function substituted(text: string | undefined, names: SlackNames): string | undefined {
  return text === undefined ? undefined : nonBlank(renderSlackMrkdwn(text, names));
}

/**
 * ⚠ **The two title fields are unescaped but never substituted**. Slack escapes
 * them and they *"cannot contain markup"*, so an unescaped `<…>` in one is a person's literal typing.
 */
function unescapedOnly(text: string | undefined): string | undefined {
  return text === undefined ? undefined : nonBlank(unescapeSlackText(text));
}

// ── Files, and how they are named ─────────────────────────────────────────────────────────────────

/**
 * **A message's files are named, never held**  — one line each, in the array's own order.
 *
 * The wording is the prototype's: a held file reads `File: <name> — <path>`, and one that is not held
 * says so and why. ⚠⚠ **Since v1 holds no bytes, every line takes the not-exported form**, and the
 * link half of that form is unreachable here for a reason worth stating: the only link Slack gives is
 * the file's **private URL**, which is authenticated and expiring, so it is refused outright. The
 * shape with a link is therefore what this function grows when bytes or a public link arrive, and not
 * a branch nothing can reach today.
 *
 * ⚠ No bytes, no object storage, no dedup, no ceiling, and **no enumeration**: an attachment has no
 * reading, so it is not an object, and a file nothing points at is not ours to find.
 */
function renderFileLines(files: readonly SlackFile[] | undefined): string | undefined {
  const lines: string[] = [];
  for (const file of files ?? []) {
    const name = firstNonBlank(file.name ?? undefined, file.title, file.id);
    if (name !== undefined) lines.push(`File: ${name} (not exported: ${fileReason(file)})`);
  }
  return lines.length === 0 ? undefined : lines.join("\n");
}

/**
 * ⚠ **A file Slack has hidden behind the free plan's limit is one more reason string, not a second
 * shape**. The reason names the cause rather than our policy.
 */
function fileReason(file: SlackFile): string {
  return file.mode === "hidden_by_limit" ? FILE_HIDDEN_BY_LIMIT : FILE_NOT_HELD;
}

const FILE_NOT_HELD = "file contents are not held in this version";
const FILE_HIDDEN_BY_LIMIT = "hidden by the workspace's file limit";

// ── Small shared readings ─────────────────────────────────────────────────────────────────────────

/** The parts that survived, one per line — a block's fields, a list's items, an attachment's rows. */
function joinLines(parts: readonly (string | undefined)[]): string | undefined {
  return nonBlank(parts.filter((part): part is string => part !== undefined).join("\n"));
}

/** A `context` block's elements, which are inline annotation and read as one line. */
function joinWithSpaces(parts: readonly (string | undefined)[]): string | undefined {
  return nonBlank(parts.filter((part): part is string => part !== undefined).join(" "));
}

/** CommonMark's link-text escapes. The backslash is in the set for {@link renderLink}'s reason. */
function escapeLinkLabel(label: string): string {
  return label.replace(/[\\[\]]/g, (character) => `\\${character}`);
}

/** A destination that cannot sit bare inside `(…)` takes CommonMark's angle-bracket form. */
function escapeLinkDestination(url: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character is one of the three things that forces the angle form.
  return /[\s()\u0000-\u001f\u007f]/.test(url) ? `<${url}>` : url;
}

/**
 * The first value that is neither absent nor blank, **trimmed** — the shape every *name* chain in
 * this file has. A name is trimmed and a label is not: a label is Slack's own bytes and a date
 * fallback is rendered *verbatim*, while `" Sarah "` in a profile field would render as a sigil, a
 * space and a name.
 */
function firstNonBlank(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    const kept = nonBlank(value);
    if (kept !== undefined) return kept.trim();
  }
  return undefined;
}

/** A value, or `undefined` where it is absent or blank. Slack's own *"may contain an empty string"*. */
function nonBlank(value: string | undefined): string | undefined {
  return value === undefined || value.trim().length === 0 ? undefined : value;
}
