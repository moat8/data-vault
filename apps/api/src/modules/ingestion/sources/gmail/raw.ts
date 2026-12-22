import type { Unretrievable } from "../../../vault/enumeration.js";
import type { TextAttachmentExtension } from "../text-attachments.js";

/**
 * **`Entity.raw` for a Gmail thread — the rendered set, and nothing that is not a property of it**.
 *
 * Two types one layer apart, and the split is the Drive idiom rather than a new one: `GmailThread`
 * (`gmail-api.ts`) is what `threads.get?format=full` returns — **every** message, including the ones
 * the corpus law refuses — and `GmailThreadRaw` is what the Normalizer reads. `DriveFile` versus
 * `DriveObjectRaw`, with Gmail's nouns.
 *
 * ## What is deliberately **not** here, each with the reason it was refused
 *
 * - **The unrendered messages.** `SPAM`, `TRASH` and `DRAFT` messages are dropped by the Extractor
 *   before the Entity exists, exactly as `enumerableClassOf` drops a Drive photo before one exists.
 *   Carrying them and filtering in the Normalizer would put the purity law in a branch instead of in
 *   the population of a field, and {@link GmailThreadRaw.receivedAt}'s `min` is taken over the
 *   rendered set precisely so a trashed message cannot move a path while the digest stands still.
 * - **A thread-level label set.** Derivable as the union of `messages[].labelIds`, and two names for
 *   one fact is a thing somebody has to keep in step.
 * - **Read state.** `UNREAD` is an ordinary label; rendering it would make *reading an email* rewrite
 *   a Vault file, and a busy mailbox's label churn far exceeds its message arrivals.
 * - **`historyId`**, the thread's and the messages'. Mutable, and the mailbox-level one lives in
 *   `connections.cursor` as a quiescence token whose only operation is one equality.
 * - **`snippet`.** Refused at charting: a preview presented as a message.
 * - **`sizeEstimate`.** It lives inside the response we are trying to bound, so Gmail cannot
 *   pre-check and `ResponseTooLarge` after the fact is the only defence. Carrying the field
 *   would advertise a defence that does not exist.
 * - **Attachment ids and bytes.** Attachments are named, never enumerated and never fetched;
 *   an `attachmentId` is the address of a call this Source does not make.
 * - **The `payload` part tree and the raw MIME.** Decoded once by the Extractor into {@link
 *   GmailMessageRaw.body}, honouring the part's own `Content-Type` charset rather than a blanket
 *   `toString("utf8")`. What survives is the decoded text. the tree is a wire shape.
 * - **The message-set digest.** It is the census entry's `version` and the runtime stamps it on
 *   `manifest_files.source_version`.
 */

/**
 * **What a Gmail object *is*** — `EntityCore.kind`, `manifest_files.kind`, and the `kind` of every
 * census entry and every `VaultFile` this Source produces.
 *
 * One constant in the raw pocket's own file, beside {@link GMAIL_NO_SUBJECT}, because three files
 * need it and none of them may own it: the Extractor stamps it on the census entry and on the
 * Entity, `paths.ts` reads it, and the Exporter matches a file to its Manifest row on it. A second
 * spelling anywhere is a census that names `email_thread` against a Manifest holding `thread` —
 * which names nothing the Manifest holds, and reconciliation deletes every row of the Connection.
 *
 * `email_thread` and not `thread`: `kind` is the Source's own vocabulary and this Vault will hold
 * Slack threads too.
 */
export const GMAIL_THREAD_KIND = "email_thread";

/** One message this thread's file renders. Every field is an immutable property of that message. */
export interface GmailMessageRaw {
  readonly messageId: string;
  /** Gmail's own receipt timestamp, never the sender-supplied `Date` header. */
  readonly internalDate: Date;
  /** Header values **verbatim**. No address parsing, no alias expansion — Gmail does neither. */
  readonly from: string;
  readonly to: string | undefined;
  readonly cc: string | undefined;
  readonly subject: string | undefined;
  /**
   * A union, not an optional string, so *"this message is empty"* and *"we did not read this
   * message"* cannot collapse into one absent field — the refusal the owner made at charting, in the
   * type. `vault-file.ts`'s own union-arm argument, one layer down.
   *
   * `html` is an arm rather than a conversion because the map's *no converter* law is not suspended
   * for Gmail: a message with no `text/plain` alternative has only HTML to give, and
   * saying which of the two we hold is the Normalizer's business rather than a fact to lose here.
   */
  readonly body:
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "html"; readonly html: string }
    | { readonly kind: "empty" };
  /** Named, never fetched. `format=full` returns these three with `body.data` empty. */
  readonly attachments: readonly {
    readonly filename: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    /** Exact Exporter leaf names, or an honest current refusal/pending explanation. */
    readonly files?: readonly string[];
    readonly pendingReason?: string;
  }[];
  /**
   * ⚠ **The one field in this pocket the Normalizer may never read**.
   *
   * `EntityCore.breadcrumbs` is a single chain (`entity.ts`) and a thread's labels are a set, so the
   * set lives here — but a label is *mutable*, a relabelling moves no message, and the census version
   * is a digest of the message-id set, so a rendered label would be silently stale from the next
   * relabelling onwards. `moat8_labels` was deleted for exactly this. Read by `threadIsAnObject` and
   * by nothing downstream.
   */
  readonly labelIds: readonly string[];
}

/** `Entity.raw` for a Gmail thread — a pure function of the messages the file renders. */
export interface GmailThreadRaw {
  readonly threadId: string;
  /**
   * ⚠⚠ **Set when Gmail would not hand this conversation over, and it has exactly one live trigger**.
   *
   * The trigger is the transport's 32 MiB ceiling on `threads.get?format=full`. **Gmail cannot
   * pre-check it** — a listing carries ids and nothing else, and `sizeEstimate` lives inside the very
   * response we are trying to bound — so `ResponseTooLarge` after the fact is the only defence, and
   * the Extractor answers it by re-requesting the same thread at `format=metadata`: the same method
   * at the same URL at the same 40 units, carrying every message's headers and `internalDate` and no
   * bodies. That second response is what makes this arm *nameable*: `receivedAt`, `subject` and the
   * attachment lines are all present, so the object has a real path, a real Manifest row and a stored
   * `source_version` — and the 32 MiB fetch is paid **once per change** instead of on every pulse
   * forever, which is what it was before finding 4.
   *
   * `undefined` on every ordinary thread. Where it is set, {@link GmailThreadRaw.messages} still
   * carries the whole rendered set with its headers and its attachment lines, and every one of those
   * messages has an `empty` body — **which is why the Normalizer must branch on this field and not on
   * the bodies**: `_(no text or HTML body in this message)_` is the sentence for a message the
   * provider returned with no `text/*` part, and using it here would say *this conversation
   * is empty* about a 32 MiB conversation. The `unretrievable` arm of `VaultFile` is the one that
   * tells the truth, and this field is its only input [`export/vault-file.ts`].
   *
   * A separate field rather than a union over `messages`, because Drive's `content: Uint8Array |
   * DriveContentWithheld` had one thing to make a union of and this has none: the messages, the
   * headers and the dates are all still true. What is missing is the bodies, and the field says so
   * once instead of N times.
   */
  readonly contentWithheld: Unretrievable | undefined;
  /** The Connection's mailbox address, from `ExtractorContext.providerAccountId`. */
  readonly mailbox: string;
  /**
   * `min(internalDate)` over `messages`. **Non-optional**: the type carries the guarantee so the
   * Normalizer has no `undefined` arm in which to invent a bucket, and `undated/` is deleted.
   */
  readonly receivedAt: Date;
  /** `max(internalDate)` over `messages` → `moat8_last_message_at`. */
  readonly lastMessageAt: Date;
  /**
   * `messages[0].subject`, or the fixed English constant **`(no subject)`**. Because the alternative is a leaf of `__<threadId>.md` and a
   * front-matter field that is sometimes absent.
   */
  readonly subject: string;
  /** **The rendered set only**, oldest first by `internalDate`. */
  readonly messages: readonly GmailMessageRaw[];
}

/**
 * The subject a thread whose first rendered message carries no `Subject` header renders — in the
 * front matter, in the `#` heading and in the leaf, so all three agree.
 */
export const GMAIL_NO_SUBJECT = "(no subject)";

/** In-flight attachment content; handles and bytes never survive into Manifest facts. */
export interface GmailAttachmentRaw {
  readonly mailbox: string;
  readonly messageId: string;
  readonly partId: string;
  readonly filename: string;
  readonly extension?: TextAttachmentExtension | "csv";
  readonly key?: string;
  readonly sheetTitle?: string;
  /** Addressed refusal preserves the existing literal path; never persisted as raw content. */
  readonly storedPath?: string;
  readonly content: string | Uint8Array | Unretrievable;
}
export type GmailRaw = GmailThreadRaw | GmailAttachmentRaw;
