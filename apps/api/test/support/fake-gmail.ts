import { type Server, createServer } from "node:http";
import type { GmailEndpoints, GmailMessagePart, GmailMessagePartBody, GmailHeader } from "../../src/modules/ingestion/sources/gmail/gmail-api.js";
import { MAX_RESPONSE_BYTES } from "../../src/modules/ingestion/transport.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A Gmail mailbox, in memory** — what the Gmail plugin's read path is actually driven through, in
 * the shape `fake-drive.ts` establishes.
 *
 * ⚠ **Read this before trusting a green run.** This is not Google, and nothing here proves that
 * `gmail.googleapis.com` behaves the way it does. What it *is* proof of, because the plugin under
 * test does the real work against it:
 *
 * - **the mailbox's `historyId` advances when the mailbox changes, and only then.** That token is the
 *   whole of Gmail's quiescence test: a read declines to census when the stored value
 *   still equals `users.getProfile`'s. **A fake whose token never moved could prove nothing** — every
 *   read would decline, and a plugin that never censused would look identical to one that censuses
 *   correctly. Every mutating helper below advances it, and `historyId` is readable so a test can
 *   assert both directions.
 * - **a message's presence in a listing is a property of its `labelIds` and of nothing else**. Which is why the assertion that it *is* sent is over
 *   {@link FakeGmail.requests} rather than over the corpus.
 * - **a listing carries ids and nothing else**. *"each message resource contains only an `id` and a
 *   `threadId`"*. so a census that tried to compute anything from a page would come back empty here
 *   too, and Drive's size pre-check has visibly nothing to read.
 * - **`format=full` and `format=metadata` are served from one store**, because they are one operation
 *   at one price. The metadata answer carries the headers and `internalDate` and no
 *   bodies, which is exactly what an oversized thread's second request needs.
 * - **the errors are Gmail's legacy envelope**, `{error:{errors:[{reason}],code}}` — **and the quota
 *   `403` is served with no `errors[]` at all**, which is the body the whole classifier turns on. See
 *   {@link GMAIL_QUOTA_403_MESSAGE}.
 *
 * ## ⚠ There is no `history.list` here, and there must not be one
 *
 * The plugin never calls it: the stored `historyId` is a quiescence token compared for
 * equality, never replayed as a `startHistoryId`. A fake that answered `/history` would be an
 * invitation to write a Source against a feed whose retention window is *"typically at least a week,
 * in rare circumstances a few hours"* — against a product that reads only when a Device pulses.
 *
 * ## ⚠ `q` is refused rather than ignored
 *
 * This Source sends no `q` anywhere, so the subset of Gmail's search grammar this fake
 * implements is **empty** — the same convention as `fake-drive.ts`'s `UnparseableQuery`, which
 * refuses any `q` term it does not implement with Drive's own `400 badRequest`. Ignoring one would be
 * worse than refusing it: a plugin that started sending `q` would get an unfiltered answer and look
 * right.
 *
 * What remains unproven: Google's real pagination edges, its quota behaviour, whether `drafts.send`
 * preserves a message id, and the two `404` bodies. Those are the effort's booked live captures and
 * no fake can settle them.
 */

/** One attachment, named and never fetched. `body.data` is empty on the wire. */
export interface FakeGmailAttachment {
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly bytes?: Uint8Array;
  readonly partId?: string;
  readonly attachmentId?: string;
  readonly headers?: readonly GmailHeader[];
  readonly body?: GmailMessagePartBody;
  readonly response?: unknown;
  /** HTTP envelope MIME, separate from original MessagePart metadata. */
  readonly responseMime?: string;
}

export interface FakeGmailMessage {
  readonly id: string;
  readonly threadId: string;
  /**
   * Left absent, {@link FakeGmail.deliver} gives the message `INBOX` — an ordinary arriving mail.
   * `SPAM`, `TRASH` and `DRAFT` are what take a message out of the corpus, and they are ordinary
   * labels here because they are ordinary labels at Google.
   */
  readonly labelIds?: readonly string[];
  /**
   * Epoch milliseconds, as `internalDate` is. Given explicitly only when a test wants to *pin* it;
   * left absent, `deliver` stamps one from its own clock, one minute per delivery.
   */
  readonly internalDate?: number;
  readonly from?: string;
  readonly to?: string;
  readonly cc?: string;
  readonly subject?: string;
  /** A `text/plain` part. With {@link html}, the two arrive as a `multipart/alternative`. */
  readonly text?: string;
  /**
   * A `text/html` part. ⚠ A message with **only** this is the ordinary marketing mail, and it is the
   * case that has no `text/plain` alternative to fall back on anywhere in the Gmail API  — so a fixture that always set `text` would hide the arm `GmailMessageRaw.body` exists for.
   */
  readonly html?: string;
  readonly attachments?: readonly FakeGmailAttachment[];
  readonly payload?: GmailMessagePart;
}

/**
 * One queued refusal, served once and then forgotten — enough to prove a retry actually retries.
 *
 * ⚠ **`reason` is optional, and that is the point of this type.** Absent, the body carries
 * `{"error":{"code":…,"message":…}}` with **no `errors[]` array** — Gmail's quota `403`, verbatim from
 * production. A fake that could only produce a `reason` would let a classifier keyed on
 * `error.errors[0].reason` pass every test and then lose 226 threads on the first real mailbox.
 */
export interface FakeGmailFailure {
  readonly status: number;
  readonly reason?: string;
  readonly message?: string;
  /** Only refuse requests whose path contains this. Absent means the next request of any kind. */
  readonly whenPathContains?: string;
  /** Serves a `Retry-After` header. **[OBSERVED, not documented]** on a `429` — see `errors.ts`. */
  readonly retryAfterSeconds?: number;
}

export interface FakeGmail {
  readonly endpoints: GmailEndpoints;
  readonly host: string;
  /**
   * Every request path the fake answered, so a test can assert what was **not** called — that no
   * request carried a `q`, that `includeSpamTrash=false` was written out rather than inherited, that
   * a quiet pulse cost exactly one `getProfile`, and that `/history` was never reached.
   */
  readonly requests: string[];
  /** Mutate the provider at an actual request boundary to exercise census/body races. */
  beforeRequest?: (path: string) => void;

  /** `users.getProfile().historyId` — the mailbox's *current* history record. */
  readonly historyId: string;
  omitHistoryId: boolean;
  /** The address `getProfile` answers with — a Connection's identity. */
  account: string;
  /**
   * Caps a listing page below whatever `maxResults` asked for, so pagination is exercised rather than
   * assumed. The plugin asks for the documented maximum of 500, which for any fixture is one page.
   */
  pageSize: number;
  /**
   * ⚠ Gmail documents **no** order for a thread's `messages`, so an Extractor must sort
   * by `internalDate` rather than trust the array. Flip this to make a fake that always answered
   * oldest-first stop excusing an Extractor that never sorts.
   */
  threadMessagesNewestFirst: boolean;
  /**
   * Gmail documents **no** pagination for `labels.list` and no `pageToken` parameter, so the default
   * is one unpaged response. Set it to page anyway: the plugin passes a `nextPageToken` through only
   * if a response ever carries one, and this is the only way to execute that line.
   */
  labelsPageSize: number;
  /** How large an oversized thread's `format=full` answer is. Over the transport's ceiling by default. */
  oversizeBytes: number;

  /** A message arrives. Creates its thread if new, and **advances the mailbox's `historyId`**. */
  deliver(message: FakeGmailMessage): void;
  /** `TRASH` added: still readable by `threads.get`, absent from every default listing. */
  trash(messageId: string): void;
  /** Any label change — the event that moves no message and must move no Vault file. */
  relabel(messageId: string, change: { readonly add?: readonly string[]; readonly remove?: readonly string[] }): void;
  /** An unsent draft: a `DRAFT`-labelled message **plus** a row in `drafts.list`. */
  saveDraft(draftId: string, message: FakeGmailMessage): void;
  /**
   * The
   * id was already in the listing, so subtracting `drafts.list` is what makes the rendered set change
   * observable. A fake that minted a fresh id would quietly test the easy case.
   */
  sendDraft(draftId: string): void;
  /** Permanently deleted — `messages.delete`, not trashing. A later `threads.get` on it is a `404`. */
  purge(messageId: string): void;
  /** A user label the browse tree may offer. System labels are seeded; these are a person's own. */
  addLabel(label: { readonly id: string; readonly name: string; readonly type?: string }): void;
  /** A label a person deleted — the id a stale `config.selection` still names. */
  removeLabel(labelId: string): void;
  /**
   * Makes this thread's `format=full` answer exceed the transport's 32 MiB ceiling, so
   * `ResponseTooLarge` is thrown by the transport rather than faked by a test. `format=metadata`
   * still answers normally, which is the whole of finding 4's repair.
   */
  oversizeThread(threadId: string): void;

  failNext(failure: FakeGmailFailure): void;
  close(): Promise<void>;
}

/**
 * **The production quota `403`'s message, verbatim** — captured 2026-07-31, and the reason
 * `errors.ts` has a message matcher at all.
 *
 * Exported so the classifier test and the read test both assert against the *observed* body rather
 * than a constructed one: the entire defect was a matcher keyed on a field this body does not have,
 * and a test that built its own sentence would have agreed with the bug.
 */
export const GMAIL_QUOTA_403_MESSAGE =
  "Quota exceeded for quota metric 'Queries' and limit 'Previous quota: Units per minute per user' " +
  "of service 'gmail.googleapis.com' for consumer 'project_number:707598577964'";

/**
 * The system labels every mailbox has. Seeded rather than declared by
 * a fixture, because they are Gmail's and not a test's — and because `SPAM`, `TRASH` and `DRAFT`
 * being ordinary labels is the fact the corpus predicate is built on.
 */
const SYSTEM_LABELS: readonly string[] = [
  "INBOX", "SENT", "DRAFT", "SPAM", "TRASH", "UNREAD", "STARRED", "IMPORTANT", "CHAT",
  "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS",
];

/** `maxResults`' documented maximum for the list calls. */
const MAX_RESULTS_CEILING = 500;

interface StoredMessage {
  readonly id: string;
  readonly threadId: string;
  labelIds: string[];
  readonly internalDate: number;
  historyId: number;
  readonly from: string | undefined;
  readonly to: string | undefined;
  readonly cc: string | undefined;
  readonly subject: string | undefined;
  readonly text: string | undefined;
  readonly html: string | undefined;
  readonly attachments: readonly FakeGmailAttachment[];
  readonly payload: GmailMessagePart | undefined;
  /** Delivery order, which is the only order this fake has; `internalDate` is what anybody may sort on. */
  readonly seq: number;
}

const base64url = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

export async function startFakeGmail(): Promise<FakeGmail> {
  const messages = new Map<string, StoredMessage>();
  const drafts = new Map<string, string>();
  const labels = new Map<string, { id: string; name: string; type: string }>();
  const oversized = new Set<string>();
  const failures: FakeGmailFailure[] = [];
  const requests: string[] = [];

  for (const id of SYSTEM_LABELS) labels.set(id, { id, name: id, type: "system" });

  const state = {
    account: "person@example.test",
    /** Opaque and monotonic at Google; a counter here, because equality is its only operation. */
    historyId: 1000,
    omitHistoryId: false,
    pageSize: 2,
    threadMessagesNewestFirst: false,
    labelsPageSize: 0,
    oversizeBytes: MAX_RESPONSE_BYTES + 4096,
    seq: 0,
    /** A clock for `deliver`, one minute per message, so two deliveries never share an instant. */
    delivered: 0,
    beforeRequest: undefined as ((path: string) => void) | undefined,
  };

  /** Every mutation moves the mailbox's position. See this file's header for why that is the point. */
  const advance = (): number => {
    state.historyId += 1;
    return state.historyId;
  };

  const nextInternalDate = (): number => {
    state.delivered += 1;
    return Date.UTC(2026, 7, 5, 9, 0) + state.delivered * 60_000;
  };

  // ── The wire ───────────────────────────────────────────────────────────────────────────────────

  const googleError = (status: number, reason: string, message: string): unknown => ({
    error: { errors: [{ domain: "global", reason, message }], code: status, message },
  });

  /**
   * ⚠ **The envelope with no `errors[]`** — Gmail's quota `403`, as production sent it. Kept beside
   * the ordinary one so the difference between them is visible in one screen.
   */
  const reasonlessError = (status: number, message: string): unknown => ({ error: { code: status, message } });

  const headersOf = (message: StoredMessage): { name: string; value: string }[] => {
    const built: { name: string; value: string }[] = [];
    if (message.from !== undefined) built.push({ name: "From", value: message.from });
    if (message.to !== undefined) built.push({ name: "To", value: message.to });
    if (message.cc !== undefined) built.push({ name: "Cc", value: message.cc });
    if (message.subject !== undefined) built.push({ name: "Subject", value: message.subject });
    // ⚠ Present and **deliberately not** `internalDate`. A fixture whose two agreed
    // would let a normalizer read the wrong one and still pass.
    built.push({ name: "Date", value: new Date(message.internalDate - 3_600_000).toUTCString() });
    return built;
  };

  const attachmentPart = (attachment: FakeGmailAttachment, index: number, messageId: string): unknown => ({
    partId: attachment.partId ?? String(index + 1),
    mimeType: attachment.mimeType,
    filename: attachment.filename,
    headers: attachment.headers ?? [{ name: "Content-Disposition", value: `attachment; filename="${attachment.filename}"` }],
    // *"An attachment ID is present if the body data is contained in a separate attachment"* — so
    // `data` is absent and the bytes cost a call this Source never makes.
    body: attachment.body ?? { attachmentId: attachment.attachmentId ?? `att-${messageId}-${attachment.partId ?? index + 1}`, size: attachment.sizeBytes },
  });

  const bodyPart = (mimeType: string, content: string, partId: string): unknown => ({
    partId,
    mimeType,
    filename: "",
    headers: [{ name: "Content-Type", value: `${mimeType}; charset="UTF-8"` }],
    body: { size: Buffer.byteLength(content, "utf8"), data: base64url(content) },
  });

  /** `format=full`'s payload: the recursive `MessagePart` tree. */
  const fullPayload = (message: StoredMessage, padding: string | undefined): unknown => {
    if (message.payload !== undefined) return message.payload;
    const bodies: unknown[] = [];
    if (message.text !== undefined) bodies.push(bodyPart("text/plain", message.text + (padding ?? ""), "0"));
    if (message.html !== undefined) bodies.push(bodyPart("text/html", message.html, String(bodies.length)));
    const headers = headersOf(message);

    const alternative =
      bodies.length === 0
        ? undefined
        : bodies.length === 1
          ? bodies[0]
          : { partId: "0", mimeType: "multipart/alternative", filename: "", headers: [], body: { size: 0 }, parts: bodies };

    if (message.attachments.length > 0) {
      return {
        partId: "",
        mimeType: "multipart/mixed",
        filename: "",
        headers: [...headers, { name: "Content-Type", value: 'multipart/mixed; boundary="b"' }],
        // *"may be empty for container MIME message parts"*.
        body: { size: 0 },
        parts: [...(alternative === undefined ? [] : [alternative]), ...message.attachments.map((a, i) => attachmentPart(a, i, message.id))],
      };
    }
    if (alternative === undefined) {
      // An empty message. It is a real thing, and the arm `GmailMessageRaw.body`'s `empty` exists for.
      return { partId: "", mimeType: "text/plain", filename: "", headers, body: { size: 0 } };
    }
    // ⚠ The two header sets are **merged, not replaced**. A single-part message's top-level part
    // carries the RFC 2822 headers *and* its own `Content-Type` — and the charset lives in that
    // second one, so a fake that dropped it would let a blanket
    // `toString("utf8")` decode look correct for every message that is not multipart.
    const part = alternative as Record<string, unknown>;
    return { ...part, partId: "", headers: [...headers, ...((part.headers as { name: string; value: string }[] | undefined) ?? [])] };
  };

  /** `format=metadata`: *"only email message IDs, labels, and email headers"*. No parts, no data. */
  const metadataPayload = (message: StoredMessage): unknown => ({
    partId: "",
    mimeType: message.attachments.length > 0 ? "multipart/mixed" : "text/plain",
    headers: headersOf(message),
  });

  const messageResource = (message: StoredMessage, format: string, padding: string | undefined): unknown => ({
    id: message.id,
    threadId: message.threadId,
    labelIds: [...message.labelIds],
    // ⚠ A **string** on the wire, as Gmail sends it. A fake that emitted a number would let an
    // Extractor's `new Date(value)` work by accident.
    internalDate: String(message.internalDate),
    historyId: String(message.historyId),
    sizeEstimate: Buffer.byteLength(message.text ?? "", "utf8") + Buffer.byteLength(message.html ?? "", "utf8"),
    payload: format === "metadata" ? metadataPayload(message) : fullPayload(message, padding),
  });

  const threadMessages = (threadId: string): StoredMessage[] => {
    const found = [...messages.values()].filter((message) => message.threadId === threadId);
    found.sort((left, right) => left.seq - right.seq);
    return state.threadMessagesNewestFirst ? found.reverse() : found;
  };

  /** The default corpus: everything except `SPAM` and `TRASH`. */
  const inCorpus = (message: StoredMessage, params: URLSearchParams): boolean => {
    if (params.get("includeSpamTrash") === "true") return true;
    return !message.labelIds.includes("SPAM") && !message.labelIds.includes("TRASH");
  };

  const pageOf = <T>(all: readonly T[], params: URLSearchParams): { slice: readonly T[]; nextPageToken?: string } => {
    const asked = Number(params.get("maxResults") ?? "100");
    if (asked > MAX_RESULTS_CEILING) throw new UnsupportedRequest(`maxResults ${asked} is over the documented maximum of 500`);
    const size = Math.min(asked, state.pageSize);
    const from = Number(params.get("pageToken") ?? "0");
    const slice = all.slice(from, from + size);
    const next = from + slice.length;
    return { slice, ...(next < all.length ? { nextPageToken: String(next) } : {}) };
  };

  const handle = (url: URL): { status: number; body?: unknown; text?: string } => {
    const params = url.searchParams;
    const path = url.pathname;

    // ⚠ See the header: the plugin sends no `q` anywhere, so this fake implements none of Gmail's
    // search grammar and says so rather than answering an unfiltered listing to a filtered request.
    if (params.has("q")) throw new UnsupportedRequest("this Source sends no `q`, so fake-gmail implements none of it");

    const users = /^\/gmail\/v1\/users\/([^/]+)(\/.*)?$/.exec(path);
    if (!users) return { status: 404, body: googleError(404, "notFound", `no fake-gmail route for ${path}`) };
    const rest = users[2] ?? "";

    if (rest === "/profile") {
      return {
        status: 200,
        body: {
          emailAddress: state.account,
          messagesTotal: messages.size,
          threadsTotal: new Set([...messages.values()].map((message) => message.threadId)).size,
          ...(state.omitHistoryId ? {} : { historyId: String(state.historyId) }),
        },
      };
    }

    if (rest === "/labels") {
      const all = [...labels.values()];
      if (state.labelsPageSize <= 0) return { status: 200, body: { labels: all } };
      const from = Number(params.get("pageToken") ?? "0");
      const slice = all.slice(from, from + state.labelsPageSize);
      const next = from + slice.length;
      return { status: 200, body: { labels: slice, ...(next < all.length ? { nextPageToken: String(next) } : {}) } };
    }

    if (rest === "/messages") {
      // *"Only return messages with labels that match **all** of the specified label IDs"* — which is
      // why a selection is a union of one call per label rather than one call listing them.
      const wanted = params.getAll("labelIds");
      const all = [...messages.values()]
        .filter((message) => inCorpus(message, params) && wanted.every((label) => message.labelIds.includes(label)))
        // *"listed in reverse chronological order (newest first)"*. Documented, so it is
        // implemented — and it is why a thread's messages are not contiguous in a listing, which is
        // what makes the census buffer-then-emit rather than stream.
        .sort((left, right) => right.internalDate - left.internalDate);
      const { slice, nextPageToken } = pageOf(all, params);
      return {
        status: 200,
        body: {
          // *"each message resource contains only an `id` and a `threadId`"* — and nothing else, ever.
          messages: slice.map((message) => ({ id: message.id, threadId: message.threadId })),
          resultSizeEstimate: all.length,
          ...(nextPageToken === undefined ? {} : { nextPageToken }),
        },
      };
    }

    if (rest === "/drafts") {
      const all = [...drafts.entries()].flatMap(([draftId, messageId]) => {
        const message = messages.get(messageId);
        return message === undefined ? [] : [{ id: draftId, message: { id: message.id, threadId: message.threadId } }];
      });
      const { slice, nextPageToken } = pageOf(all, params);
      return {
        status: 200,
        body: { drafts: slice, resultSizeEstimate: all.length, ...(nextPageToken === undefined ? {} : { nextPageToken }) },
      };
    }

    const attachmentRoute = /^\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(rest);
    if (attachmentRoute) {
      const message = messages.get(decodeURIComponent(attachmentRoute[1]!));
      const handle = decodeURIComponent(attachmentRoute[2]!);
      const attachment = message?.attachments.find((a, i) =>
        (a.attachmentId ?? `att-${message.id}-${a.partId ?? i + 1}`) === handle);
      if (!attachment) return { status: 404, body: googleError(404, "notFound", "Attachment handle not found") };
      return { status: 200, ...(attachment.responseMime ? { headers: { "content-type": attachment.responseMime } } : {}), body: attachment.response ?? {
        size: attachment.sizeBytes, data: Buffer.from(attachment.bytes ?? Buffer.alloc(attachment.sizeBytes)).toString("base64url"),
      } };
    }
    const messageRoute = /^\/messages\/([^/]+)$/.exec(rest);
    if (messageRoute) {
      const message = messages.get(decodeURIComponent(messageRoute[1]!));
      if (!message) return { status: 404, body: googleError(404, "notFound", "Message not found") };
      const body = messageResource(message, params.get("format") ?? "full", undefined);
      return { status: 200, body: params.has("fields") ? projectFields(body, params.get("fields")!) : body };
    }

    const thread = /^\/threads\/([^/]+)$/.exec(rest);
    if (thread) {
      const threadId = decodeURIComponent(thread[1] as string);
      const held = threadMessages(threadId);
      if (held.length === 0) return { status: 404, body: googleError(404, "notFound", "Requested entity was not found.") };

      // Gmail's own default is `full`; the two the plugin sends are `full` and `metadata`, and
      // anything else is refused rather than quietly served — the same convention as the `q` guard.
      const format = params.get("format") ?? "full";
      if (format !== "full" && format !== "metadata") {
        throw new UnsupportedRequest(`fake-gmail serves format=full and format=metadata, not ${format}`);
      }

      const newest = held.reduce((left, right) => (right.historyId > left.historyId ? right : left));
      const body = {
        id: threadId,
        historyId: String(newest.historyId),
        messages: held.map((message) => messageResource(message, format, undefined)),
      };
      if (format === "metadata" || !oversized.has(threadId) || params.has("fields")) return { status: 200, body: params.has("fields") ? projectFields(body, params.get("fields")!) : body };

      // ⚠ **A real oversized thread, not a faked error.** The padding goes into the first message's
      // base64url body — which is what a 32 MiB conversation actually is — so the ceiling that fires
      // is the **transport's**, streaming, and `ResponseTooLarge` reaches the classifier the way it
      // would from Google. `"A"` is valid base64url, so the response is still a decodable message.
      const serialised = JSON.stringify(body);
      const pad = "A".repeat(Math.max(0, state.oversizeBytes - serialised.length + 1));
      const padded = { ...body, messages: held.map((message, index) => messageResource(message, format, index === 0 ? pad : undefined)) };
      return { status: 200, text: JSON.stringify(padded) };
    }

    return { status: 404, body: googleError(404, "notFound", `no fake-gmail route for ${path}`) };
  };

  const respond = (url: URL, authorization: string | undefined): { status: number; body?: unknown; text?: string; headers?: Record<string, string> } => {
    requests.push(`${url.pathname}${url.search}`);
    state.beforeRequest?.(`${url.pathname}${url.search}`);

    if (!/^Bearer\s+.+$/i.test(authorization ?? "")) {
      return { status: 401, body: googleError(401, "authError", "Invalid Credentials") };
    }

    const queued = failures.findIndex(
      (failure) => failure.whenPathContains === undefined || url.pathname.includes(failure.whenPathContains),
    );
    if (queued >= 0) {
      const failure = failures.splice(queued, 1)[0] as FakeGmailFailure;
      const message = failure.message ?? failure.reason ?? "refused";
      return {
        status: failure.status,
        body: failure.reason === undefined ? reasonlessError(failure.status, message) : googleError(failure.status, failure.reason, message),
        ...(failure.retryAfterSeconds === undefined ? {} : { headers: { "retry-after": String(failure.retryAfterSeconds) } }),
      };
    }

    try {
      return handle(url);
    } catch (error) {
      if (error instanceof UnsupportedRequest) {
        return { status: 400, body: googleError(400, "badRequest", error.message) };
      }
      throw error;
    }
  };

  // ── The mailbox's mutations ────────────────────────────────────────────────────────────────────
  //
  // Closures rather than methods on the returned object, so `trash`, `saveDraft` and `sendDraft` can
  // compose the primitives without going through `this` — three of them are the same two operations
  // in different clothes, and a helper that re-implemented `relabel` could drift from it.

  const deliver = (message: FakeGmailMessage): void => {
    state.seq += 1;
    messages.set(message.id, {
      id: message.id,
      threadId: message.threadId,
      labelIds: [...(message.labelIds ?? ["INBOX"])],
      internalDate: message.internalDate ?? nextInternalDate(),
      historyId: advance(),
      from: message.from,
      to: message.to,
      cc: message.cc,
      subject: message.subject,
      text: message.text,
      html: message.html,
      attachments: message.attachments ?? [],
      payload: message.payload,
      seq: state.seq,
    });
  };

  const relabel = (messageId: string, change: { readonly add?: readonly string[]; readonly remove?: readonly string[] }): void => {
    const message = messages.get(messageId);
    if (!message) throw new Error(`fake-gmail: no message ${messageId} to relabel`);
    const kept = message.labelIds.filter((label) => !(change.remove ?? []).includes(label));
    for (const label of change.add ?? []) if (!kept.includes(label)) kept.push(label);
    message.labelIds = kept;
    message.historyId = advance();
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const answer = respond(url, request.headers.authorization);
    const payload = answer.text ?? JSON.stringify(answer.body);
    response.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) }).end(payload);
  });
  const listener = await listenOnEphemeralPort(server, "the fake Gmail API");

  return {
    endpoints: { gmailApiBaseUrl: `${listener.url}/gmail/v1` },
    host: `127.0.0.1:${listener.port}`,
    requests,
    get beforeRequest() { return state.beforeRequest; },
    set beforeRequest(value: ((path: string) => void) | undefined) { state.beforeRequest = value; },

    get historyId() {
      return String(state.historyId);
    },
    get omitHistoryId() { return state.omitHistoryId; },
    set omitHistoryId(value: boolean) { state.omitHistoryId = value; },
    get account() {
      return state.account;
    },
    set account(value: string) {
      state.account = value;
    },
    get pageSize() {
      return state.pageSize;
    },
    set pageSize(value: number) {
      state.pageSize = value;
    },
    get threadMessagesNewestFirst() {
      return state.threadMessagesNewestFirst;
    },
    set threadMessagesNewestFirst(value: boolean) {
      state.threadMessagesNewestFirst = value;
    },
    get labelsPageSize() {
      return state.labelsPageSize;
    },
    set labelsPageSize(value: number) {
      state.labelsPageSize = value;
    },
    get oversizeBytes() {
      return state.oversizeBytes;
    },
    set oversizeBytes(value: number) {
      state.oversizeBytes = value;
    },

    deliver,
    relabel,
    trash(messageId: string): void {
      relabel(messageId, { add: ["TRASH"], remove: ["INBOX"] });
    },
    saveDraft(draftId: string, message: FakeGmailMessage): void {
      deliver({ ...message, labelIds: [...(message.labelIds ?? []), "DRAFT"] });
      drafts.set(draftId, message.id);
    },
    sendDraft(draftId: string): void {
      const messageId = drafts.get(draftId);
      if (messageId === undefined) throw new Error(`fake-gmail: no draft ${draftId} to send`);
      drafts.delete(draftId);
      relabel(messageId, { remove: ["DRAFT"], add: ["SENT"] });
    },
    purge(messageId: string): void {
      messages.delete(messageId);
      for (const [draftId, held] of drafts) if (held === messageId) drafts.delete(draftId);
      advance();
    },
    addLabel(label: { readonly id: string; readonly name: string; readonly type?: string }): void {
      labels.set(label.id, { id: label.id, name: label.name, type: label.type ?? "user" });
      advance();
    },
    removeLabel(labelId: string): void {
      labels.delete(labelId);
      advance();
    },
    oversizeThread(threadId: string): void {
      oversized.add(threadId);
    },

    failNext(failure: FakeGmailFailure): void {
      failures.push(failure);
    },
    close: (): Promise<void> =>
      new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/** What this fake answers a request it does not implement — Gmail's own `400 badRequest` shape. */
class UnsupportedRequest extends Error {
  constructor(message: string) {
    super(`fake-gmail: ${message}`);
    this.name = "UnsupportedRequest";
  }
}

// The fake applies Google's nested selector shape rather than silently returning an unprojected tree.
function projectFields(value: unknown, fields: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => projectFields(entry, fields));
  if (value === null || typeof value !== "object") return value;
  const selectors: string[] = [];
  let depth = 0, start = 0;
  for (let index = 0; index <= fields.length; index++) {
    const char = fields[index];
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (index === fields.length || (char === "," && depth === 0)) { selectors.push(fields.slice(start, index)); start = index + 1; }
  }
  const result: Record<string, unknown> = {};
  const source = value as Record<string, unknown>;
  for (const selector of selectors) {
    const opening = selector.indexOf("(");
    const key = opening < 0 ? selector : selector.slice(0, opening);
    if (Object.hasOwn(source, key)) result[key] = opening < 0 ? source[key] : projectFields(source[key], selector.slice(opening + 1, -1));
  }
  return result;
}
