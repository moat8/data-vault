import { excludesHtmlFile } from "../../../../platform/file-content/html-file-policy.js";
import { GmailAttachmentHtmlResponse } from "./errors.js";
import type { SourceSession } from "../../source-session.js";

/**
 * **Every call this Source makes, in one file, and none of them holds a credential**.
 *
 * It is a thin wrapper over `session.http()` and nothing more: no retry (the runtime's), no budget
 * (the transport's), no error interpretation (`errors.ts`'s). What it *does* own is the shape of a
 * Gmail request — the page size, the two parameters written out rather than inherited, and the one
 * `format` — because those are the things that are wrong in a way no type catches and that the
 * research file pins exactly.
 *
 * ## Five calls, and the list is closed
 *
 * `users.getProfile`, `users.labels.list`, `users.messages.list`, `users.drafts.list`,
 * `users.threads.get`. That is the whole surface, and two absences in it are decisions rather than
 * gaps:
 *
 * - ⚠⚠ **`history.list` is never called**. The census took all four of the cursor's jobs,
 *   and the stored `historyId` became a **quiescence token** compared for equality against
 *   `getProfile` — never replayed as a `startHistoryId`. So there is no code path from which a change
 *   feed could be polled, and none is written here. Deleted rather than kept behind a comment for the
 *   reason Drive deleted `changes.list`: a change feed is exactly the sort of thing a later reader
 *   finds, believes is the fast path, and re-wires. What it would buy over the census is not cost —
 *   `history.list` is 2 units, the cheapest read in the API — it is a **retention window** of
 *   *"typically at least a week, in rare circumstances a few hours"*, against a product
 *   whose reads happen only when a Device pulses.
 * - ⚠ **`q` is used nowhere**. It is a search-index predicate with no documented
 *   freshness bound and the census's digest must be exact; its date operators are PST-relative; and it is unavailable under `gmail.metadata` at all. The two predicates this
 *   Source does express — the corpus and the selection — are `includeSpamTrash` and `labelIds`, both
 *   structural.
 * - **`threads.list` is not here either**: it returns *"an id and nothing else"*, not even a
 *   message count, so it cannot produce a digest. The message listing subsumes it at half the price.
 * - ⚠ **`messages.get` is not here, and `errors.ts`'s scope table places it anyway**. **The object is the conversation**, so a per-message fetch is not a cheaper way to
 *   do this job — it is a different job: `threads.get` returns every message of the thread in **one**
 *   response at a flat 40 units, where `messages.get` is 20 units *each*, so any thread past two
 *   messages costs more and every thread costs N round trips. Worse than the arithmetic, the N
 *   responses are read at N different instants, so a reply arriving mid-assembly would produce a file
 *   that matches no census digest — the version's *"a promise about the file the Normalizer would
 *   produce"* broken by construction [`extractor.ts`, `gmailThreadVersion`]. A later reader who adds
 *   the call must find this rather than re-derive it; the classifier already places its `404` and
 *   `403` as one object's, so the seam is safe and the reason it is unused is here.
 * - **`messages.attachments.get` is not here**: attachments are named from the `format=full` payload
 *   and never fetched. It costs 20 units, the same as the message itself, so a mail with five
 *   attachments would cost six times its own price for bytes stage 1 does not ship.
 *
 * ## One host, one currency, and one base URL that is a parameter
 *
 * Every read call is `https://gmail.googleapis.com/gmail/v1/users/{userId}/…`, so unlike Drive this
 * Source does not straddle two APIs and its `budget` is one entry. The base URL is a
 * parameter rather than a constant for the reason `drive-api.ts` states plainly. `gmail.ts` derives
 * `apiHosts` and the budget key from this same value, so the transport's allowlist and the quota
 * bucket cannot be pointed at two places.
 */

export interface GmailEndpoints {
  /** Gmail v1, up to but not including `/users`. */
  readonly gmailApiBaseUrl: string;
}

/** The real one. `gmail.ts` derives `apiHosts` and the budget map from this same value. */
export const GOOGLE_GMAIL_ENDPOINTS: GmailEndpoints = {
  gmailApiBaseUrl: "https://gmail.googleapis.com/gmail/v1",
};

/**
 * ⚠ **`me`, not the address** — Gmail's own documented alias for the authenticated user.
 *
 * A Workspace rename, a primary-alias change. while the
 * credential still names the same mailbox. `me` is the mailbox the token is for, which is the only
 * mailbox this Source ever reads.
 */
const ME = "me";

/**
 * `maxResults`' documented maximum for the listing calls; the documented **default is 100**.
 *
 * Written out on every listing rather than inherited, because the default costs five times the pages
 * — 1 000 instead of 200 for a 100 000-message mailbox — and at `costPerCall: 40` a page is a page
 * whatever it carries.
 */
const MAX_LIST_PAGE_SIZE = 500;

// Gmail wire shapes

/** `users.getProfile`. One unit, and the read's quiescence test is this call. */
export interface GmailProfile {
  readonly emailAddress?: string;
  /**
   * *"The ID of the mailbox's current history record"* — **not** the newest message's, which is the
   *  position *as of that message* and would never compare equal.
   */
  readonly historyId?: string;
  readonly messagesTotal?: number;
  readonly threadsTotal?: number;
}

/**
 * One label, from `users.labels.list`.
 *
 * `type` is `"system"` for `INBOX`, `SENT`, `SPAM`, `TRASH`, `DRAFT`, `UNREAD`, `STARRED`,
 * `IMPORTANT`, `CHAT` and the five `CATEGORY_*`, and `"user"` for everything a person made. It is
 * what the browse tree filters on.
 */
export interface GmailLabel {
  readonly id: string;
  readonly name?: string;
  readonly type?: string;
}

/**
 * ⚠ **`nextPageToken` is optional here because nobody has seen one.**
 *
 * The Gmail reference documents **no**
 * pagination for it and the research transcribes no `pageToken` parameter. Corrected in passing rather than inherited: the caller makes one call
 * and passes a token through only if a response ever carries one, which is the honest shape for a
 * field nobody has observed and costs one line.
 */
export interface GmailLabelList {
  readonly labels?: readonly GmailLabel[];
  readonly nextPageToken?: string;
}

/** *"Note that each message resource contains only an `id` and a `threadId`"*. */
export interface GmailMessageStub {
  readonly id: string;
  readonly threadId: string;
}

export interface GmailMessageList {
  readonly messages?: readonly GmailMessageStub[];
  readonly nextPageToken?: string;
  /**
   * ⚠ *"Estimated total number of results"*, and **[UNCONFIRMED]** how estimated — no page states an
   * accuracy bound. Transcribed so a later reader finds it already refused: it must never be used as
   * a completeness check, which is the one thing a census would be tempted to use it for.
   */
  readonly resultSizeEstimate?: number;
}

/**
 * One draft, from `users.drafts.list` — the call the digest subtracts.
 *
 * ⚠ **[UNCONFIRMED] in our record**: `drafts.list`'s exact response shape was never captured, and one
 * live capture is booked against it. What is relied on is that a draft names its underlying message's
 * `id` and `threadId`, which is what makes *the digest is the message ids minus the draft ids* an
 * exact set operation rather than a `q` guess.
 */
export interface GmailDraft {
  readonly id: string;
  readonly message?: { readonly id?: string; readonly threadId?: string };
}

export interface GmailDraftList {
  readonly drafts?: readonly GmailDraft[];
  readonly nextPageToken?: string;
}

/** One header on a MIME part. *"For the top-level message part … `To`, `From`, `Subject`"*. */
export interface GmailHeader {
  readonly name?: string;
  readonly value?: string;
}

/**
 * `MessagePartBody`.
 *
 * `data` is **base64url** — the URL-safe alphabet, so `Buffer.from(data, "base64url")` and never
 * `"base64"`, which corrupts any part containing a `-` or `_` and does so invisibly. `attachmentId`
 * present means `data` is empty and the bytes live behind a call this Source does not make.
 */
export interface GmailMessagePartBody {
  readonly data?: string;
  readonly size?: number;
  readonly attachmentId?: string;
}

/** `MessagePart`, recursive with no documented depth bound — forwarded mail nests whole messages. */
export interface GmailMessagePart {
  readonly partId?: string;
  readonly mimeType?: string;
  /** *"Only present if this message part represents an attachment"*. */
  readonly filename?: string;
  readonly headers?: readonly GmailHeader[];
  readonly body?: GmailMessagePartBody;
  readonly parts?: readonly GmailMessagePart[];
}

/** The Message resource, narrowed to what this Source reads. */
export interface GmailMessage {
  readonly id: string;
  readonly threadId: string;
  /** The corpus predicate is over this and over nothing else. */
  readonly labelIds?: readonly string[];
  /** *"The internal message creation timestamp (epoch ms)"*, as a **string** on the wire. */
  readonly internalDate?: string;
  readonly historyId?: string;
  readonly sizeEstimate?: number;
  /** Absent at `format=metadata`'s child level; present with `headers` and no `body.data`. */
  readonly payload?: GmailMessagePart;
}

/**
 * The Thread resource. ⚠ **The messages' order is [UNCONFIRMED]** — no Google page states one — so
 * every consumer sorts by `internalDate` rather than trusting the array.
 */
export interface GmailThread {
  readonly id: string;
  readonly historyId?: string;
  readonly messages?: readonly GmailMessage[];
}

/**
 * ⚠⚠ **One method, two formats, and that is the finding rather than a convenience**.
 *
 * Drive's `object-content`/`object-metadata` split exists because `files.get` and
 * `files.get?alt=media` are two requests to two URLs for the same object. Gmail's `format` is *the
 * same method at the same URL* with a query parameter, and Google prices it identically — 40 units
 * whichever value is sent. **A provider that charges one price for one call is telling us it is one
 * operation**, which is why `gmailRequestScope` has no metadata place and why `forbidden` is dead
 * vocabulary here [`errors.ts`].
 *
 * - **`full`** — *"the full email message data with body content parsed in the `payload` field"*.
 *   Every message of the conversation with every parsed body, in one response.
 * - **`metadata`** — *"only email message IDs, labels, and email headers"*. Its one caller is the
 *   re-request an oversized thread earns: `ResponseTooLarge` from `full` leaves the Extractor unable
 *   to *name* the object — the Subject and `internalDate` an `UnretrievableObject`'s path needs were
 *   inside the response that just failed — so with no row written, no `source_version` is stored and
 *   the 32 MiB fetch repeats on every pulse forever. `metadata` costs the same 40 units, carries the
 *   headers and no bodies, and turns that loop into one Manifest row.
 */
export type GmailThreadFormat = "full" | "metadata";

export class GmailApi {
  readonly #session: SourceSession;
  readonly #endpoints: GmailEndpoints;

  constructor(session: SourceSession, endpoints: GmailEndpoints) {
    this.#session = session;
    this.#endpoints = endpoints;
  }

  /**
   * **The Connection's identity at the provider, and the read's quiescence test, in one call**.
   *
   * `emailAddress` is the one identity all three Google Sources produce under their own minimal scope,
   * and `historyId` is *the mailbox's current history record* — which is why this call and not the
   * newest message's `historyId`, a value that is the position *as of that message* and therefore
   * never compares equal to anything a later read asks for. One unit, so the `providerAccount` slot
   * and the read share an endpoint and a price.
   */
  profile(): Promise<GmailProfile> {
    return this.#getJson(`${this.#endpoints.gmailApiBaseUrl}/users/${ME}/profile`, {});
  }

  /**
   * Every label the mailbox has, at 1 unit — the cheapest call in the API, and it has **two**
   * callers.
   *
   * The selection tree is the obvious one. The other is the census: before it walks membership it
   * establishes that every selected label still exists, because a listing filtered by a **deleted**
   * label may answer `200` with no messages, which would be a complete census over an empty corpus
   * and would delete the whole Connection [`extractor.ts`, `#requireEverySelectedLabel`].
   *
   * The token parameter exists for {@link GmailLabelList.nextPageToken}: Gmail documents no
   * pagination here, so it is passed only when a response actually offered one.
   */
  listLabels(pageToken: string | undefined): Promise<GmailLabelList> {
    return this.#getJson(`${this.#endpoints.gmailApiBaseUrl}/users/${ME}/labels`, {
      ...(pageToken === undefined ? {} : { pageToken }),
    });
  }

  /**
   * One page of `users.messages.list` — 5 true units, and the census's whole enumeration.
   *
   * ⚠ **`includeSpamTrash=false` is written out rather than inherited**. And the reason to state
   * it anyway is the same. the behaviour is then a decision in the code rather than a default that
   * could change under us. It is also the only thing standing between a trashed message and the
   * corpus, since trashing is a label change and nothing else.
   *
   * ⚠ **`labelIds` is a membership filter and never the digest's listing**.
   * `labelIds[]` matches *all* of the ids given, so a union across a selection is one call per label;
   * and a label-filtered listing cannot produce a thread's whole message set, so the digest is
   * computed from the **unfiltered** walk alone. A reply carrying none of the selected labels would
   * otherwise not move the digest, and the thread would never re-render — the mailbox going stale one
   * conversation at a time, invisibly.
   */
  listMessages(input: {
    readonly labelIds?: readonly string[];
    readonly pageToken: string | undefined;
  }): Promise<GmailMessageList> {
    const url = new URL(`${this.#endpoints.gmailApiBaseUrl}/users/${ME}/messages`);
    url.searchParams.set("maxResults", String(MAX_LIST_PAGE_SIZE));
    url.searchParams.set("includeSpamTrash", "false");
    for (const labelId of input.labelIds ?? []) url.searchParams.append("labelIds", labelId);
    if (input.pageToken !== undefined) url.searchParams.set("pageToken", input.pageToken);
    return this.#json(url.toString());
  }

  /**
   * One page of `users.drafts.list` — 5 units, the same shelf as `messages.list`, and what makes the
   * census's digest equal the **rendered** set.
   *
   * `messages.list` cannot exclude `DRAFT`, so the digest was *the rendered set plus drafts*: an
   * autosave moved a thread's digest and re-fetched a byte-identical file on every pulse, an
   * abandoned compose was fetched for 40 units and dropped by the corpus law on every read forever,
   * and — the silent one — if `drafts.send` preserves the message id, sending a drafted reply changes
   * the rendered set **without** changing the digest and the file never renders it. Subtracting these
   * ids closes all three, and it does so whichever way the `drafts.send` capture lands.
   *
   * ⚠ `includeSpamTrash` is deliberately **not** sent here: it is the corpus filter for a listing of
   * the corpus, and this listing is a *subtraction*. A draft in the bin is still a draft whose id must
   * not enter the digest.
   */
  listDrafts(pageToken: string | undefined): Promise<GmailDraftList> {
    return this.#getJson(`${this.#endpoints.gmailApiBaseUrl}/users/${ME}/drafts`, {
      maxResults: String(MAX_LIST_PAGE_SIZE),
      ...(pageToken === undefined ? {} : { pageToken }),
    });
  }

  /**
   * **One conversation, whole** — 40 flat units however many messages it holds, which is the
   * arithmetic the thread-shaped Entity was chosen on.
   *
   * See {@link GmailThreadFormat} for why `metadata` is the same method at the same price and for the
   * one caller that needs it.
   */
  getThread(threadId: string, format: GmailThreadFormat, fields?: string): Promise<GmailThread> {
    return this.#getJson(`${this.#endpoints.gmailApiBaseUrl}/users/${ME}/threads/${encodeURIComponent(threadId)}`, {
      format,
      ...(fields === undefined ? {} : { fields }),
    });
  }

  getMessage(messageId: string, fields?: string): Promise<GmailMessage> {
    return this.#getJson(`${this.#endpoints.gmailApiBaseUrl}/users/${ME}/messages/${encodeURIComponent(messageId)}`, {
      format: "full", ...(fields === undefined ? {} : { fields }),
    });
  }

  async getAttachment(messageId: string, attachmentId: string): Promise<GmailMessagePartBody> {
    const response = await this.#session.http().send({ method: "GET",
      url: `${this.#endpoints.gmailApiBaseUrl}/users/${ME}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}` });
    if (excludesHtmlFile({ name: "", mime: response.headers["content-type"] })) throw new GmailAttachmentHtmlResponse();
    return response.json<GmailMessagePartBody>();
  }

  async #getJson<T>(base: string, params: Readonly<Record<string, string>>): Promise<T> {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return this.#json<T>(url.toString());
  }

  async #json<T>(url: string): Promise<T> {
    const response = await this.#session.http().send({ method: "GET", url });
    return response.json<T>();
  }
}

/**
 * The header a message's `From`, `To`, `Cc` and `Subject` are read out of, case-insensitively.
 *
 * RFC 2822 field names are case-insensitive and Gmail returns whatever the sender sent — `FROM:` and
 * `From:` are both legal on the wire — so a lookup keyed on the exact string would drop a header on
 * mail from a client nobody here has met. It lives beside the wire types rather than in the Extractor
 * because it is a fact about the response shape.
 */
export function gmailHeader(part: GmailMessagePart | undefined, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const header of Array.isArray(part?.headers) ? part.headers : []) {
    if (typeof header?.name === "string" && header.name.toLowerCase() === wanted && typeof header.value === "string") return header.value;
  }
  return undefined;
}

/** Root0..depth32 descriptors; depth33 partId sentinel reveals an unproven tail. */
export function gmailMimeFields(): string {
  let part = "partId";
  for (let depth = 32; depth >= 0; depth--) {
    part = `partId,mimeType,filename,headers(name,value),body(size,attachmentId),parts(${part})`;
  }
  return `id,threadId,labelIds,internalDate,payload(${part})`;
}

/** Array selectors also return siblings; retain identities to find the exact requested part. */
export function gmailInlineDataFields(depth: number): string {
  if (!Number.isInteger(depth) || depth < 0 || depth > 32) throw new Error("Invalid Gmail MIME depth");
  let part = "partId,body(size,data,attachmentId)";
  for (let level = 0; level < depth; level++) part = `partId,parts(${part})`;
  return `id,threadId,payload(${part})`;
}
