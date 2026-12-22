import {
  ANONYMOUS_ADMIN,
  type DocumentEntity,
  type DocumentMedia,
  type DocumentOrigin,
  type DocumentParent,
  type DocumentService,
  type DocumentUser,
  type MediaField,
  type MessageDocumentV1,
  type UnsupportedPart,
  NO_FIELD,
  NO_NAME,
  SERVICE_KIND,
  collapse,
  personName,
  titleLabel,
} from "./document.js";

/**
 * **One Telegram message, written out: its sender, its header lines, its body**.
 *
 * Telegram text is plain text plus entities, never markup, so **the renderer owns every markdown
 * character**: what an author typed can never pass for this file's own structure. Two guarantees
 * follow, and a reader of the files relies on both:
 *
 * - an unescaped `---` line outside a code fence is always a separator between two messages;
 * - an unescaped body line starting with `[` is always this copy's own — a media line, a bracket
 *   placeholder, or a rendered link (told apart by `](`).
 *
 * Pure, and a function of the document alone: nothing here reads the group, the clock or the store.
 */

// ─── Senders and labels ──────────────────────────────────────────────────────────────────────────────

/**
 * **A person, as of the message**: `<first>[ <last>] (@<username>, id <id>)`, or without the username;
 * a bot shows `bot <id>`. Names collapsed and trimmed; an empty first name is `(no name)`. The id is
 * in every author position: it is immutable, and it joins one person's messages across their renames.
 */
function userLabel(user: DocumentUser): string {
  const name = personName(user.first_name, user.last_name);
  const id = `${user.is_bot ? "bot" : "id"} ${user.id}`;
  const username = user.username === undefined ? "" : collapse(user.username);
  return username === "" ? `${name} (${id})` : `${name} (@${username}, ${id})`;
}

/**
 * **Who sent a message**: a sender chat wins over `from`, which is then Telegram's
 * placeholder bot — an anonymous admin renders as `anonymous admin`, a channel as `<title> (channel,
 * id <id>)`, either with ` · signed "<signature>"`.
 */
export function senderLabel(document: MessageDocumentV1): string {
  const chat = document.sender_chat;
  if (chat !== undefined) {
    const who = chat.type === "channel" ? `${titleLabel(chat.title)} (channel, id ${chat.id})` : ANONYMOUS_ADMIN;
    return `${who}${signed(document.author_signature)}`;
  }
  return document.from === undefined ? NO_SENDER : userLabel(document.from);
}

/** The heading's sender when the document cannot say — a row that would not open or read. */
export const NO_SENDER = "(sender not rendered)";

function signed(signature: string | undefined): string {
  return signature === undefined || signature === "" ? "" : ` · signed ${JSON.stringify(signature)}`;
}

/**
 * **A kept part Telegram sent in a shape this version does not know**, where that part would read: the
 * spec's bracket for a shape v1 does not keep, naming the Message field it came in.
 */
function unsupportedPart(field: string): string {
  return `[unsupported message: ${field}]`;
}

/**
 * Where a forward or an external reply came from — the four origin kinds, without the date; an origin
 * of a kind this version does not know is marked by the field it came in.
 */
function originLabel(origin: DocumentOrigin, field: "forward_origin" | "external_reply"): string {
  switch (origin.type) {
    case "unsupported":
      return unsupportedPart(field);
    case "user":
      return userLabel(origin.sender_user);
    case "hidden_user":
      return `${collapse(origin.sender_user_name) || NO_NAME} (hidden user)`;
    case "chat":
      return `${titleLabel(origin.sender_chat.title)} (group, id ${origin.sender_chat.id})${signed(origin.author_signature)}`;
    case "channel":
      return (
        `${titleLabel(origin.chat.title)} (channel, id ${origin.chat.id}) · msg ${origin.message_id}` +
        signed(origin.author_signature)
      );
  }
}

// ─── Header lines ────────────────────────────────────────────────────────────────────────────────────

/**
 * **The `reply:` line**, or none: built from the parent Telegram embedded, never from our
 * store, so it reads the same whether or not we hold the parent. Every quoted value is
 * `JSON.stringify`'d, so a header line can never break into two.
 */
export function replyLine(document: MessageDocumentV1): string | undefined {
  const quote = document.quote;
  const quoting =
    quote === undefined
      ? undefined
      : `quoting ${typeof quote === "string" ? JSON.stringify(quote) : unsupportedPart("quote")}`;
  if (document.reply !== undefined) {
    const parent = document.reply;
    if ("unsupported" in parent) return `reply: ${unsupportedPart("reply_to_message")}`;
    return `reply: msg ${parent.message_id} · ${parent.author ?? NO_NAME} · ${quoting ?? excerptOf(parent)}`;
  }
  const external = document.external_reply;
  if (external === undefined) return undefined;
  const where =
    external.chat === undefined || external.message_id === undefined
      ? ""
      : ` · msg ${external.message_id} in ${titleLabel(external.chat.title)} (id ${external.chat.id})`;
  const origin = originLabel(external.origin, "external_reply");
  return `reply: another chat · ${origin}${where}${quoting === undefined ? "" : ` · ${quoting}`}`;
}

/** **The `forwarded:` line**, or none: its origin and when that was written. */
export function forwardLine(document: MessageDocumentV1): string | undefined {
  const origin = document.forward_origin;
  if (origin === undefined) return undefined;
  // An origin of an unknown kind has no date this version can trust: the line ends at its mark.
  if (origin.type === "unsupported") return `forwarded: ${originLabel(origin, "forward_origin")}`;
  const automatic = document.is_automatic_forward ? " · automatic" : "";
  return `forwarded: ${originLabel(origin, "forward_origin")} · ${utcInstant(origin.date)}${automatic}`;
}

/**
 * **An embedded message in one quoted phrase** — its excerpt, already clipped when it was stored, or
 * for a message with no text its bracket kind: `[photo]`, `[service message]`.
 */
function excerptOf(parent: DocumentParent): string {
  if (parent.excerpt !== undefined) return JSON.stringify(parent.excerpt);
  const kind = parent.kind ?? NO_FIELD;
  if (kind === SERVICE_KIND) return "[service message]";
  const label = (MEDIA_LABELS as Readonly<Record<string, string | undefined>>)[kind];
  return label === undefined ? `[unsupported message: ${kind}]` : `[${label}]`;
}

// ─── Events ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * **An event's text**, after its time on its compact line: `<actor>` is the sender grammar, and so is every member it names; a quoted title is
 * `JSON.stringify`'d, so it stays on its line. What this version does not render is named, never
 * dropped.
 *
 * A new title is the event's own content — the title it set then, not the group's current one — so the
 * line never goes stale, and a rename rewrites no earlier day.
 */
export function eventText(document: MessageDocumentV1, service: DocumentService): string {
  const actor = senderLabel(document);
  switch (service.kind) {
    case "new_chat_members": {
      const [only, ...others] = service.members;
      if (only !== undefined && others.length === 0 && only.id === document.from?.id) return `${actor} joined`;
      return `${actor} added ${service.members.map(userLabel).join(", ")}`;
    }
    case "left_chat_member":
      return service.member.id === document.from?.id ? `${actor} left` : `${actor} removed ${userLabel(service.member)}`;
    case "new_chat_title":
      return `${actor} renamed the group to ${JSON.stringify(service.title)}`;
    case "new_chat_photo":
      return `${actor} changed the group photo`;
    case "delete_chat_photo":
      return `${actor} removed the group photo`;
    case "group_chat_created":
      return `${actor} created the group`;
    case "pinned_message":
      return service.inaccessible
        ? `${actor} pinned msg ${service.message.message_id}`
        : `${actor} pinned msg ${service.message.message_id}: ${excerptOf(service.message)}`;
    case "message_auto_delete_timer_changed":
      return service.seconds === 0
        ? `${actor} turned off auto-delete`
        : `${actor} set messages to auto-delete after ${duration(service.seconds)}`;
    case "video_chat_scheduled":
      return `${actor} scheduled a video chat for ${utcInstant(service.start_date)}`;
    case "video_chat_started":
      return `${actor} started a video chat`;
    case "video_chat_ended":
      return `${actor} ended the video chat after ${duration(service.duration)}`;
    case "video_chat_participants_invited":
      return `${actor} invited ${service.users.map(userLabel).join(", ")} to the video chat`;
    // A topic's events land in its own file, General's in General's. A
    // name is the event's own — the one it set then — so the line never goes stale.
    case "forum_topic_created":
      return `${actor} created topic ${JSON.stringify(service.name)}`;
    case "forum_topic_edited":
      return service.name === undefined
        ? `${actor} changed the topic icon`
        : `${actor} renamed the topic to ${JSON.stringify(service.name)}`;
    case "forum_topic_closed":
      return `${actor} closed the topic`;
    case "forum_topic_reopened":
      return `${actor} reopened the topic`;
    case "general_forum_topic_hidden":
      return `${actor} hid the General topic`;
    case "general_forum_topic_unhidden":
      return `${actor} unhid the General topic`;
    // The group's own event, not a person's: no actor. The pair renders once a day (`normalizer.ts`).
    case "migrate_to_chat_id":
    case "migrate_from_chat_id":
      return migrationLine(service);
    case "unsupported":
      return `${actor} [unsupported service message: ${service.field}]`;
  }
}

/**
 * **The group became a supergroup**:
 * both chat ids, signed as Telegram sends them — the same line whichever of the pair carries it.
 */
function migrationLine(service: { readonly old_chat_id: number; readonly new_chat_id: number }): string {
  return `the group became a supergroup (chat id ${service.old_chat_id} → ${service.new_chat_id})`;
}

/** The units a duration is said in, largest first. */
const DURATION_UNITS: readonly (readonly [string, number])[] = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
  ["second", 1],
];

/**
 * **A number of seconds in the largest unit that divides it exactly** — `1 day`, `90 minutes`,
 * `45 seconds` — so the line says exactly what Telegram sent, never a rounded figure.
 */
function duration(seconds: number): string {
  const [unit, size] = DURATION_UNITS.find(([, candidate]) => seconds !== 0 && seconds % candidate === 0) ?? ["second", 1];
  const count = seconds / size;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

// ─── Media and bodies ────────────────────────────────────────────────────────────────────────────────

/** What a media kind is called in its bracket line  — one per kind the document keeps. */
const MEDIA_LABELS: Readonly<Record<MediaField, string>> = {
  live_photo: "live photo",
  photo: "photo",
  animation: "animation",
  video: "video",
  video_note: "video note",
  audio: "audio",
  voice: "voice message",
  document: "document",
  sticker: "sticker",
  story: "story",
  paid_media: "paid media",
  dice: "dice",
  venue: "venue",
  location: "location",
  contact: "contact",
  poll: "poll",
};

/**
 * **A media message's line** — what was posted, never its bytes, file id or thumbnail; a contact's
 * name and never its number; a poll's question with one `- <option>` line each.
 */
/** Invisible direction/format controls are display data, never active rendering instructions. */
export function metadataControls(value: string): string {
  return value.replace(/[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function mediaLines(media: DocumentMedia): string {
  switch (media.kind) {
    case "document": {
      const name = metadataControls(collapse(media.file_name ?? "")).replace(/([\\`*_{}\[\]<>#|])/g, "\\$1");
      return name === "" ? "[document]" : `[document: ${name}]`;
    }
    case "sticker": {
      const emoji = collapse(media.emoji ?? "");
      return emoji === "" ? "[sticker]" : `[sticker ${emoji}]`;
    }
    case "dice":
      return `[dice ${collapse(media.emoji)} ${media.value}]`;
    case "venue":
      return `[venue: ${collapse(media.title)} — ${collapse(media.address)} (${media.latitude}, ${media.longitude})]`;
    case "location":
      return `[${media.live ? "live location" : "location"}: ${media.latitude}, ${media.longitude}]`;
    case "contact":
      return `[contact: ${personName(media.first_name, media.last_name)} — phone number not copied]`;
    case "poll":
      return [
        `[${media.quiz ? "quiz" : "poll"}] ${collapse(media.question)}`,
        ...media.options.map((option) => `- ${collapse(option)}`),
      ].join("\n");
    case "unsupported":
      return unsupportedPart(media.field);
    default:
      return `[${MEDIA_LABELS[media.kind]}]`;
  }
}

/**
 * **A message's body** — the media line first, then the text or caption through {@link renderText};
 * a shape v1 does not keep is `[unsupported message: <field>]`. Never empty.
 */
export function bodyOf(document: MessageDocumentV1): string {
  const lines: string[] = [];
  if (document.media !== undefined) lines.push(mediaLines(document.media));
  if (document.text !== undefined && document.text !== "") {
    lines.push(renderText(document.text, document.entities));
  } else if (document.caption !== undefined && document.caption !== "") {
    lines.push(renderText(document.caption, document.caption_entities));
  }
  if (lines.length === 0) lines.push(`[unsupported message: ${document.unsupported ?? NO_FIELD}]`);
  return lines.join("\n");
}

// ─── Times ───────────────────────────────────────────────────────────────────────────────────────────

/** `HH:MM:SSZ` in UTC: a file never shifts when someone's timezone does. */
export function utcTime(instant: Date): string {
  return `${instant.toISOString().slice(11, 19)}Z`;
}

/** `yyyy-mm-ddTHH:MM:SSZ` in UTC, from a `Date` or from Telegram's Unix seconds. */
export function utcInstant(instant: Date | number): string {
  const date = typeof instant === "number" ? new Date(instant * 1000) : instant;
  return `${date.toISOString().slice(0, 19)}Z`;
}

// ─── Text and entities ───────────────────────────────────────────────────────────────────────────────

/** The last body line when entities could not be applied: the text above it is complete. */
const FORMATTING_NOT_APPLIED = "[formatting not applied]";

/**
 * The entities that carry something the text lacks. Every other type — the plain URL, email, mention,
 * hashtag, cashtag, command and phone number that already read as they are, and the bold, italic,
 * underline, strikethrough, spoiler and custom emoji that are dropped — leaves its text plain.
 */
const RENDERED = new Set(["text_link", "text_mention", "code", "pre", "blockquote", "expandable_blockquote", "date_time"]);
const BLOCKQUOTES = new Set(["blockquote", "expandable_blockquote"]);

/** A code block's language becomes its info string only when it is a safe token. */
const SAFE_LANGUAGE = /^[A-Za-z0-9_+.#-]{1,32}$/;

interface EntityNode {
  readonly entity: DocumentEntity;
  readonly start: number;
  readonly end: number;
  readonly children: EntityNode[];
}

/**
 * **A piece of the rendered body**: `author` text is what someone typed, and a line whose first
 * non-space character is theirs is checked for structure it could forge; everything else is ours.
 * A `block` piece (a fenced code block, a quote) sits on lines of its own.
 */
interface Piece {
  readonly text: string;
  readonly author: boolean;
  readonly block?: true;
}

/**
 * **Text plus entities, as markdown**. Offsets are UTF-16 code units,
 * which is what a JS string indexes, so every slice is `String.prototype.slice` on the original text —
 * never a code-point index. Any invalid, overlapping or illegally nested rendered entity renders the
 * whole text plain, followed by `[formatting not applied]`: all or nothing, never a half-applied link.
 */
function renderText(text: string, entities: readonly DocumentEntity[] | UnsupportedPart | undefined): string {
  // An entity list that did not read is formatting this copy cannot apply, as a broken one is.
  const tree =
    entities !== undefined && "unsupported" in entities
      ? undefined
      : entityTree(text, (entities ?? []).filter((entity) => RENDERED.has(entity.type)));
  if (tree === undefined) return `${joined(escapeLines([authorRun(text)]))}\n${FORMATTING_NOT_APPLIED}`;
  return joined(escapeLines(withBlockEdges(renderRange(text, 0, text.length, tree))));
}

/**
 * **The rendered entities as a tree, or `undefined` when any is invalid** — every one inside the
 * text, not splitting a surrogate pair, and any two either disjoint or legally nested: Telegram lets a
 * quote hold the others and nothing else hold anything [Bot API, *MessageEntity*].
 */
function entityTree(text: string, entities: readonly DocumentEntity[]): EntityNode[] | undefined {
  for (const entity of entities) if (!isValid(text, entity)) return undefined;
  const sorted = [...entities].sort(
    (left, right) =>
      left.offset - right.offset ||
      right.length - left.length ||
      Number(BLOCKQUOTES.has(right.type)) - Number(BLOCKQUOTES.has(left.type)),
  );
  const roots: EntityNode[] = [];
  const open: EntityNode[] = [];
  for (const entity of sorted) {
    const node: EntityNode = { entity, start: entity.offset, end: entity.offset + entity.length, children: [] };
    while (open.length > 0 && (open.at(-1) as EntityNode).end <= node.start) open.pop();
    const parent = open.at(-1);
    if (parent === undefined) {
      roots.push(node);
    } else {
      if (node.end > parent.end) return undefined; // a partial overlap
      if (!BLOCKQUOTES.has(parent.entity.type) || BLOCKQUOTES.has(entity.type)) return undefined; // illegal nesting
      parent.children.push(node);
    }
    open.push(node);
  }
  return roots;
}

function isValid(text: string, entity: DocumentEntity): boolean {
  const end = entity.offset + entity.length;
  if (entity.offset < 0 || entity.length <= 0 || end > text.length) return false;
  if (splitsSurrogatePair(text, entity.offset) || splitsSurrogatePair(text, end)) return false;
  switch (entity.type) {
    case "text_link":
      return entity.url !== undefined && entity.url !== "";
    case "text_mention":
      return entity.user_id !== undefined;
    case "date_time":
      return entity.unix_time !== undefined && Number.isFinite(new Date(entity.unix_time * 1000).getTime());
    default:
      return true;
  }
}

/** An offset between a high and a low surrogate cuts one character in half. */
function splitsSurrogatePair(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function renderRange(text: string, from: number, to: number, nodes: readonly EntityNode[]): Piece[] {
  const pieces: Piece[] = [];
  let at = from;
  for (const node of nodes) {
    if (node.start > at) pieces.push(authorRun(text.slice(at, node.start)));
    pieces.push(...renderNode(text, node));
    at = node.end;
  }
  if (at < to) pieces.push(authorRun(text.slice(at, to)));
  return pieces;
}

function renderNode(text: string, node: EntityNode): Piece[] {
  const inner = text.slice(node.start, node.end);
  const entity = node.entity;
  switch (entity.type) {
    case "text_link": {
      const url = entity.url ?? "";
      // Bare when the text already is the link: `[x](x)` would say it twice.
      if (inner === url) return [authorRun(inner)];
      return [ours("["), { text: normalised(inner).replace(/[[\]\\]/g, "\\$&"), author: true }, ours(`](${linkTarget(url)})`)];
    }
    case "text_mention":
      return [authorRun(inner), ours(` (id ${entity.user_id})`)];
    case "date_time":
      return [authorRun(inner), ours(` (${utcInstant(entity.unix_time ?? 0)})`)];
    case "code": {
      const content = normalised(inner);
      if (content.includes("\n")) return [codeBlock(content, undefined)];
      const fence = "`".repeat(longestBacktickRun(content) + 1);
      const pad = content.startsWith("`") || content.endsWith("`") ? " " : "";
      return [ours(`${fence}${pad}${content}${pad}${fence}`)];
    }
    case "pre":
      return [codeBlock(normalised(inner), entity.language)];
    default: {
      // A quote: its own lines, escaped before the prefix is added, each prefixed `> `.
      const quoted = joined(escapeLines(withBlockEdges(renderRange(text, node.start, node.end, node.children))));
      const lines = quoted.split("\n").map((line) => (line === "" ? ">" : `> ${line}`));
      return [{ text: lines.join("\n"), author: false, block: true }];
    }
  }
}

/** A fenced block: `max(3, longest backtick run + 1)` backticks, so no line inside can close it. */
function codeBlock(content: string, language: string | undefined): Piece {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(content) + 1));
  const info = language !== undefined && SAFE_LANGUAGE.test(language) ? language : "";
  return { text: `${fence}${info}\n${content}\n${fence}`, author: false, block: true };
}

function longestBacktickRun(content: string): number {
  return Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
}

/** A link's target on one line: spaces, parentheses, angle brackets and controls percent-encoded. */
function linkTarget(url: string): string {
  return url.replace(/[\x00-\x20()<>\x7f]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** A block starts and ends a line: a newline goes in wherever it would not. */
function withBlockEdges(pieces: readonly Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const [index, piece] of pieces.entries()) {
    if (piece.block) {
      const before = joined(out);
      if (before !== "" && !before.endsWith("\n")) out.push(ours("\n"));
      out.push(piece);
      const next = pieces.slice(index + 1).find((candidate) => candidate.text !== "");
      if (next !== undefined && !next.text.startsWith("\n")) out.push(ours("\n"));
    } else {
      out.push(piece);
    }
  }
  return out;
}

/**
 * **A line that would read as this file's own structure** — a heading, a quote or a bracket line; a
 * code fence; a thematic break or setext underline; a compact event line's time — checked on the
 * whole line, from its first non-space character.
 */
const FORGERIES: readonly RegExp[] = [
  /^[ \t]*[#>[]/,
  /^[ \t]*(```|~~~)/,
  /^[ \t]*([-=*_])(?:[ \t]*\1){2,}[ \t]*$/,
  /^[ \t]*\d{2}:\d{2}:\d{2}Z/,
];

/**
 * **Escapes what an author typed that would forge structure**, with a backslash before the line's first
 * non-space character — only when that character is the author's. Our own `[`, `>` and fences stay as
 * they are: that is what makes them ours.
 */
function escapeLines(pieces: readonly Piece[]): Piece[] {
  const lines: Piece[][] = [[]];
  for (const piece of pieces) {
    piece.text.split("\n").forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part !== "") (lines.at(-1) as Piece[]).push({ ...piece, text: part });
    });
  }
  return lines.flatMap((line, index) => [...(index > 0 ? [ours("\n")] : []), ...escapedLine(line)]);
}

function escapedLine(line: readonly Piece[]): Piece[] {
  const whole = joined(line);
  if (!FORGERIES.some((forgery) => forgery.test(whole))) return [...line];
  const first = whole.search(/[^ \t]/);
  let offset = 0;
  return line.map((piece) => {
    const start = offset;
    offset += piece.text.length;
    if (first < start || first >= offset || !piece.author) return piece;
    const at = first - start;
    return { ...piece, text: `${piece.text.slice(0, at)}\\${piece.text.slice(at)}` };
  });
}

/** An author's run: sliced first, then line endings normalised and control characters removed. */
function authorRun(slice: string): Piece {
  return { text: normalised(slice), author: true };
}

function ours(text: string): Piece {
  return { text, author: false };
}

function normalised(slice: string): string {
  return slice.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f]/g, "");
}

function joined(pieces: readonly Piece[]): string {
  return pieces.map((piece) => piece.text).join("");
}
