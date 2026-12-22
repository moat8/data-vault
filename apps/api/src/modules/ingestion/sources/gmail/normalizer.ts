import type { VaultFile } from "../../../export/vault-file.js";
import { metadataCode } from "../metadata-code.js";
import type { Entity } from "../../entity.js";
import { gmailAttachmentVaultPath, gmailThreadTitle, gmailVaultPath } from "./paths.js";
import { GMAIL_THREAD_KIND, type GmailMessageRaw, type GmailRaw, type GmailThreadRaw } from "./raw.js";

/**
 * **What a Gmail thread is on disk** — one `.md` per conversation, every rendered message inline,
 * oldest first.
 *
 * Path and content are **fused**: the path comes from `paths.ts` and the bytes come from
 * here, and both are functions of `Entity.raw` alone. **nothing enters a thread's `.md`, or its path, that can change while the
 * Connection lives**. a Gmail message is immutable, so if the digest did
 * not move, these bytes cannot have.
 *
 * Two fields reachable from `raw` are therefore never read here, and each was refused for a reason:
 *
 * - **`labelIds`** — a label is mutable and a relabelling moves no message, so the digest would not
 *   move either; a rendered label set is silently stale from the next relabelling onwards, which is
 *   exactly why `moat8_labels` was deleted. **A file that quietly
 *   disagrees with Gmail is worse than a file that does not claim to know** — and worse precisely
 *   because these files are read by agents, which cannot tell a stale label from a current one.
 * - **Read state** (`UNREAD`, an ordinary label) — rendering it would make *reading an email* rewrite
 *   its Vault file, and a busy mailbox's label churn far exceeds its message arrivals.
 *
 * Two more were refused upstream, in `raw.ts`, and are named here because a reader looking for them
 * looks in the rendered file first: **`snippet`** (a preview presented as a message) and
 * **`historyId`** (mutable, and the mailbox-level one is a quiescence token in `connections.cursor`).
 *
 * ## What the file is *for*, which decides the two hard cases
 *
 * These files are consumed by agents rather than read by people, so **losing a message's text to keep
 * the file pretty is the wrong trade**. An HTML-only message keeps its raw HTML, and
 * the prototype's fallbacks — Gmail's one-line `snippet`, else the literal `_No body_` — are
 * repudiated, because they made *"this message is empty"* and *"we did not read this message"*
 * indistinguishable to whatever consumes the Vault.
 *
 * ## The bill for one reply, since it is this file's shape that sends it
 *
 * A reply rewrites the whole file. The content hash changes, which is
 * the mechanism working; `upsertByIdentity` updates the row **in place**, because the path anchors on
 * the *oldest* message and does not move; the Delivery Buffer gains an object beside the old one,
 * being content-addressed, so an *unchanged* thread re-rendered later costs zero new objects; and a
 * Device re-downloads ~6.6 kB for one new message. File count is what this design has to survive, and
 * a reply does not change it.
 */

/** Where Gmail's own web client opens a thread, and the two values it is a function of. */
const GMAIL_WEB_BASE = "https://mail.google.com/mail/u";

/**
 * **The permalink, keyed on the address rather than on `u/0`**.
 *
 * `u/0` is the account *index* in whichever browser opens the link, so it is wrong for anyone signed
 * into two Google accounts — and it is not a property of anything we hold. The address form is a
 * function of two values that already appear in the front matter above it.
 *
 * Exported because `EntityCore.sourceUrl` is the same string  and one computation is
 * what stops the file and the Entity disagreeing. *"'Open in
 * Gmail' keeps working; the link arrives inside the file instead of out of our database."*
 *  .
 */
export function gmailThreadUrl(mailbox: string, threadId: string): string {
  return `${GMAIL_WEB_BASE}/${mailbox}/#all/${threadId}`;
}

/** Each thread or attachment Entity becomes its own file; normalization only formats typed raw. */
export function normalizeGmailEntity(entity: Entity<GmailRaw>): readonly VaultFile[] {
  if (!("messages" in entity.raw)) {
    const attachment = entity.raw;
    const placement = { ...gmailAttachmentVaultPath(attachment),
      ...(attachment.storedPath === undefined ? {} : { segments: attachment.storedPath.split("/") }) };
    return [typeof attachment.content === "string"
      ? { ...placement, content: new TextEncoder().encode(attachment.content) }
      : attachment.content instanceof Uint8Array ? { ...placement, content: attachment.content }
      : { ...placement, unretrievable: attachment.content }];
  }
  const thread = entity.raw;
  const placement = gmailVaultPath(thread);

  // ⚠ **The withheld arm branches on `contentWithheld` and never on the bodies**. A thread whose `format=full` answer exceeded the transport's 32 MiB ceiling is
  // re-requested at `format=metadata`, so every message is present with its headers and its dates and
  // an `empty` body — and rendering `_(no text or HTML body in this message)_` for each of them would
  // state *this conversation is empty* about the largest conversation in the mailbox.
  //
  // ⚠ **The path is computed identically either way, and that is the point**, exactly as it is for
  // Drive: an object we could name but not render still has a mailbox, a bucket and a subject, so it
  // lands where its content would have — which is what lets the row become deliverable in place the
  // day the conversation stops being oversized, and what lets a `source_version` be stored so the
  // 32 MiB fetch is paid once per change rather than on every pulse forever.
  if (thread.contentWithheld !== undefined) {
    return [{ segments: placement.segments, unretrievable: thread.contentWithheld, kind: placement.kind }];
  }

  return [
    {
      segments: placement.segments,
      // **UTF-8 whatever the parts were**. `VaultFile.content` is bytes, the decode of
      // each part honoured its own `Content-Type` charset one layer up in the Extractor, and a `.md`
      // of mixed charsets is unreadable to everything.
      content: new TextEncoder().encode(renderThread(thread)),
      kind: placement.kind,
    },
  ];
}

/**
 * The whole file: front matter, the `#` heading, then every message with `---` between them.
 *
 * A quoted plain-text body can contain any line we
 * could pick, so no separator is unforgeable. Buying forgery-resistance would mean fencing plain prose
 * too, which puts an entire mailbox in monospace to serve a consumer that does not exist. HTML is
 * fenced because *its* failure mode is different — a renderer swallowing the rest of the file — and
 * has a cheap fix.
 *
 * **The `#` heading repeats `moat8_title`**, which is the prototype's shape and is kept for its
 * reason: a consumer that strips front matter still gets the subject. It is the same call as the leaf
 * and the front-matter field, so all three agree by construction [`paths.ts`, `gmailThreadTitle`].
 *
 * A thread with **no** rendered messages is unreachable — one that reaches the Normalizer has at least
 * one message the corpus law kept, which is also what makes `receivedAt` total — and it
 * renders as the header alone rather than as a file ending in a stray separator. Answering the
 * degenerate case in one line beats a `throw` nothing can trigger.
 */
function renderThread(thread: GmailThreadRaw): string {
  const header = `${frontMatter(thread)}\n\n# ${gmailThreadTitle(thread)}\n`;
  const blocks = messagesOldestFirst(thread.messages).map(renderMessage);
  if (blocks.length === 0) return header;
  return `${header}\n${blocks.join("\n\n---\n\n")}\n`;
}

/**
 * ⚠ **Oldest first, and sorted here even though `raw.messages` is documented as already sorted.**
 *
 * So the order has to be a function of the set rather than of the care the Extractor
 * took. Gmail documents **no** order for a thread's `messages` [`gmail-api.ts`], which is the reason
 * the Extractor sorts at all, and a second sort costs nothing on a conversation's worth of messages.
 *
 * The tie-break is the message id, and it exists so the ordering is **total**: two messages sharing an
 * `internalDate` to the millisecond would otherwise keep whatever order they arrived in, which is a
 * property of the response rather than of the messages, and the file's bytes would depend on it.
 */
function messagesOldestFirst(messages: readonly GmailMessageRaw[]): readonly GmailMessageRaw[] {
  return [...messages].sort(
    (left, right) =>
      left.internalDate.getTime() - right.internalDate.getTime() || left.messageId.localeCompare(right.messageId),
  );
}

/**
 * **Eight fields, and the two that left are the interesting part**.
 *
 * - `moat8_source_object_id` is the thread id and nothing else — the Exporter refuses an id that is
 *   not provider-derived, and stamps one per Entity, so there is nothing else it could be. The
 *   prototype's `moat8_thread_id` is **deleted**: it was the same value under a second name.
 * - `moat8_started_at` is the `min` the path buckets on and `moat8_last_message_at` is the `max`, so
 *   **the file states its own path's input**. The prototype's `moat8_updated_at_source` is deleted
 *   with the reason it was wrong: it advanced on any modification, including a label flip.
 * - `moat8_mailbox` is new and earns its place — with two mailboxes permitted in one Vault, a file
 *   lifted out of its directory must still say which account it came from.
 * - `moat8_labels` and read state are **absent**; see this file's header.
 * - `moat8_message_count` was refused as derivable by reading the file it would sit at the top of.
 *
 * All of
 * which arrive in real mail and any of which produces YAML that will not parse if quoted naïvely.
 * JSON strings are valid YAML 1.2 double-quoted scalars (YAML 1.2 is a JSON superset), so one call
 * covers every escape without this file growing an escaper of its own. The two fixed constants are
 * left bare, matching the worked file exactly.
 */
function frontMatter(thread: GmailThreadRaw): string {
  return [
    "---",
    `moat8_kind: ${GMAIL_THREAD_KIND}`,
    "moat8_source_type: gmail",
    `moat8_source_object_id: ${quoted(thread.threadId)}`,
    `moat8_mailbox: ${quoted(thread.mailbox)}`,
    `moat8_title: ${quoted(gmailThreadTitle(thread))}`,
    `moat8_source_url: ${quoted(gmailThreadUrl(thread.mailbox, thread.threadId))}`,
    `moat8_started_at: ${quoted(thread.receivedAt.toISOString())}`,
    `moat8_last_message_at: ${quoted(thread.lastMessageAt.toISOString())}`,
    "---",
  ].join("\n");
}

/**
 * One message: its headers, its body, and the attachments it names but that we do not hold.
 *
 * `From`/`To`/`Cc` are the message's **own headers, verbatim** — they are the correspondence itself
 * and there is no honest alternative — and an absent `To` or `Cc` is **omitted rather than rendered
 * empty**. `Date:` is `internalDate` in ISO 8601 UTC and **not** the sender's `Date`
 * header: it is the same field the path buckets on, so the header and the path cannot disagree, and
 * the sender's header can say anything at all.
 */
function renderMessage(message: GmailMessageRaw): string {
  const lines = [`## From: ${message.from}`, `Date: ${message.internalDate.toISOString()}`];
  if (message.to !== undefined) lines.push(`To: ${message.to}`);
  if (message.cc !== undefined) lines.push(`Cc: ${message.cc}`);

  const parts = [lines.join("\n"), renderBody(message)];
  if (message.attachments.length > 0) parts.push(attachmentsLine(message));
  return parts.join("\n\n");
}

/**
 * **The body, in the three shapes there are**.
 *
 * - **`text`** — verbatim. When a message carried both `text/plain` and `text/html`, the Extractor
 *   kept the plain part and only it: it is the sender's own plain rendering, it is the honest
 *   no-converter answer, and plain text is degenerately valid markdown.
 * - **`html`** — the raw HTML, **fenced** (below).
 * - **`empty`** — one line, and it is unambiguous because under the thread ruling there is exactly one
 *   negative state left to name: a thread is rendered from one `threads.get?format=full` that returns
 *   every message with every parsed body or fails the object outright, so *"we did not read this
 *   message"* is unreachable. The sentence therefore describes what the provider returned — no
 *   `text/*` part existed — and means only that. (Omitting the message entirely was rejected: it
 *   removes the evidence that a message exists, and puts the file out of step with the digest that
 *   counts it.)
 */
function renderBody(message: GmailMessageRaw): string {
  switch (message.body.kind) {
    case "text":
      return message.body.text;
    case "html":
      return fencedHtml(message.body.html);
    case "empty":
      return EMPTY_BODY;
  }
}

/** The one sentence an actually-empty message renders as. */
const EMPTY_BODY = "_(no text or HTML body in this message)_";

/** The shortest legal markdown fence, which is also the floor for the one below. */
const MIN_FENCE = 3;

/**
 * ⚠ **HTML is fenced, and the fence is one backtick longer than the longest backtick run inside it.**
 *
 * The ruling settles that raw HTML is *kept*; fencing is what makes keeping it safe inside a
 * **multi-message** file, which is the thread ruling's own consequence — an unclosed tag or an
 * unterminated `<!--` in one message would otherwise swallow every message below it in any renderer,
 * and a thread's later messages are the ones a reader most wants. The `html` info string is also the
 * *mark* the ruling asks for: a consumer knows exactly what it is holding rather than inferring it.
 *
 * The run-counting is not decoration. Marketing HTML carries `<code>` blocks and pasted markdown, so a
 * body containing ```` ``` ```` closes a three-backtick fence early and puts the rest of the mail —
 * and every message after it — outside the block. Counting is the standard CommonMark escape and it
 * costs one scan.
 */
function fencedHtml(html: string): string {
  const longestRun = Math.max(0, ...[...html.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(MIN_FENCE, longestRun + 1));
  return `${fence}html\n${html}\n${fence}`;
}

/** Exact artifact leaves or explained source metadata, formatted as literal data. */
function attachmentsLine(message: GmailMessageRaw): string {
  const named = message.attachments
    .flatMap((attachment) => attachment.files !== undefined
      ? attachment.files.map((file) => attachment.pendingReason === undefined ? metadataCode(file) : `${metadataCode(file)} (${metadataCode(attachment.pendingReason)})`)
      : attachment.pendingReason !== undefined
        ? [`${metadataCode(attachment.filename)} (${metadataCode(attachment.pendingReason)})`]
        : [`${metadataCode(attachment.filename)} (${metadataCode(attachment.mimeType)}, ${attachment.sizeBytes} bytes)`])
    .join(", ");
  return `Attachments: ${named}`;
}

/** A YAML double-quoted scalar, via the one escape set that is already correct — see {@link frontMatter}. */
function quoted(value: string): string {
  return JSON.stringify(value);
}
