import { excludesHtmlFile } from "../../../../platform/file-content/html-file-policy.js";
import { ConverterRefused, ConverterUnavailable, type Converter } from "../../../../platform/converter/index.js";
import { fileMedia, processFile } from "../../../../platform/file-content/index.js";
import type { AttachmentArtifacts } from "../text-attachments.js";
import { createHash } from "node:crypto";
import type { Unretrievable } from "../../../vault/enumeration.js";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef, ParentResult } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { GMAIL_SOURCE_TYPE, type GmailConfig } from "./config.js";
import { GmailLabelGone, classifyGmailError } from "./errors.js";
import {
  GmailApi,
  type GmailDraft,
  type GmailEndpoints,
  type GmailMessage,
  type GmailMessagePart,
  type GmailMessageStub,
  type GmailThread,
  gmailHeader,
} from "./gmail-api.js";
import { GMAIL_NO_SUBJECT, GMAIL_THREAD_KIND, type GmailMessageRaw, type GmailThreadRaw, type GmailRaw, type GmailAttachmentRaw } from "./raw.js";
import { GMAIL_MIME_MAX_DEPTH, GMAIL_MIME_MAX_NODES, discoverGmailAttachments, loadGmailAttachment, type GmailAttachment } from "./attachments.js";
import { gmailAttachmentAddress, gmailAttachmentLeaf, gmailAttachmentVaultPath, parseGmailAttachmentAddress } from "./paths.js";
import type { ManifestRelatedFile } from "../../../vault/manifest-files.repository.js";
import { sanitiseSegment, stableIdToken } from "../../../export/path-rules.js";
import { GmailAttachmentInvalid } from "./errors.js";
import { gmailMimeFields } from "./gmail-api.js";
import { everyGmailLabelId } from "./selection.js";

/**
 * **The Extractor** — the census walk and the body fetch, and nothing else: it never fetches through
 * a client of its own, never retries, never renews a credential and never decides a Connection is
 * broken. `sources/google-drive/extractor.ts` is the shape.
 *
 * ## ⚠⚠ Gmail is a **census** Source, and this file has no `enumerate`
 *
 *  A census names every object the Connection holds
 * with an opaque `version` and fetches **none** of them; the runtime diffs those versions against
 * `manifest_files.source_version` and calls `fetchObject` for what is new or changed
 * [`source-runtime.ts`, `#censusOnce`]. The bounded ordinary `fetchParent` stream discovers children;
 * required `fetchObject` remains the addressed read. The declaration makes `enumerate` **absent** [`source-plugin.ts`, `CensusExtractor`]
 * — an `enumerate` that yielded nothing would be a complete full pass over zero objects, which
 * deletes every row of the Connection.
 *
 * ## The two halves, and what each one may say
 *
 * | | the census | `fetchObject` |
 * |---|---|---|
 * | calls | `getProfile`, `labels.list`, `messages.list`, `drafts.list` | `threads.get` |
 * | per-object calls | **none** — which is why a failure here is the Connection's | one |
 * | how it says *I did not finish* | it **throws**, and the runtime constructs no census | it throws, and the runtime skips one thread |
 * | how it says *nothing changed* | it returns `undefined` — never an empty iterator | not its question |
 *
 * The asymmetry is the whole design. A census's absences are **evidence**: reconciliation deletes
 * every Manifest row the census did not name, so a walk that returned short would hand the deletion
 * permit to a prefix of the mailbox. A body fetch's failures cost that thread's bytes and nothing
 * else, because the census already answered *what exists*.
 *
 * ## What is not here, each because something else owns it
 *
 * - **`history.list`.** Never called. The stored `historyId` is a **quiescence token**
 *   compared for equality against `getProfile`, never replayed as a `startHistoryId` — see
 *   `gmail-api.ts` for why a change feed with a *"few hours"* retention window is the wrong tool for
 *   a product that reads when a Device pulses.
 * - **`q`.** Nowhere. The two predicates this Source expresses — the corpus and the
 *   selection — are `includeSpamTrash` and `labelIds`, both structural.
 * - **A `WeakMap` keyed on the session**, which Drive has and this does not. Drive's two halves share
 *   an ancestry cache, a shared-drive name map and a tab list, and without them a 5 000-file census
 *   would pay `drives.list` five thousand times. Gmail's census resolves nothing and caches nothing:
 *   the one fact `fetchObject` needs beyond the thread id is the mailbox address, and that is on the
 *   `ExtractorContext`. A map here would be state with no reader.
 */

// Keep cursor equality and parent versions on the same renderer revision so quiet mailboxes
// discover changed rendering without invalidating reusable attachment versions.
const GMAIL_RENDERER_REVISION = "gmail-renderer-v3";

/**
 * ⚠⚠ **Gmail's `version`: a digest of the thread's rendered message-id set**.
 *
 * A version is a promise about *the file the Normalizer would produce*, and a Gmail thread's file is
 * a function of its renderer and which messages it renders. The revision prefixes the
 * digest; within a revision the digest covers the
 * whole file and nothing outside it: a reply adds an id and moves it; a relabelling moves no message
 * and does not; a read flag is not a message at all. Both refusals are the law's two directions —
 * *a version may over-report change; it must never under-report it* — and the under-report is the
 * expensive one, because nothing downstream can notice a thread that has silently stopped updating.
 *
 * So the order ids arrive in
 * is a property of *this read* rather than of the object. A version computed from an arrival order
 * never compares equal, which turns the census into a full re-fetch of the mailbox on every pulse.
 *
 * **`\n` and not NUL**, unlike `driveObjectVersion`'s separator: Drive joins *raw titles*, which may
 * legally hold any character a person can type, and needed a byte that cannot occur in one. These
 * are Gmail message ids — hexadecimal, and a `\n` is not expressible in one — so the plainer
 * separator is safe and is what §3c writes.
 *
 * The digest is **not truncated**, where Drive's path half is cut to 16 characters. Drive's is one
 * component of a value that also carries a readable `modifiedTime`; this is the whole version, its
 * only operation is one equality, and a shorter one buys a few bytes a row in exchange for a
 * collision that reads as *this thread has not changed*.
 */
export function gmailThreadVersion(messageIds: readonly string[]): string {
  return `${GMAIL_RENDERER_REVISION}:${createHash("sha256")
    .update([...messageIds].sort().join("\n"))
    .digest("base64url")}`;
}

/**
 * **The corpus law, over `labelIds` and over nothing else**.
 *
 * `undefined` = not a message of this corpus. Not *"unreadable"*, not *"skipped"* — **not an
 * object**, which is `enumerable.ts`'s sentence for a Drive photo used again for a third corpus.
 * A message is of the corpus iff its labels hold none of `SPAM`, `TRASH`, `DRAFT`:
 *
 * - `SPAM`/`TRASH` are what Gmail itself hides by default, and trashing *is* a label change and
 *   nothing else — which is why `includeSpamTrash=false` is written out on every listing rather than
 *   inherited.
 * - `DRAFT` is excluded on two grounds: a draft is **unsent**, so rendering it into a file an agent
 *   reads puts words in a person's mouth they never said; and Gmail autosaves, so a live draft would
 *   rewrite its whole thread file on a timer.
 * - `SENT` is **inside, always** — a conversation rendered without its own replies is a
 *   misrepresentation — as are `CHAT`, all five `CATEGORY_*`, and `UNREAD`/`STARRED`/`IMPORTANT`,
 *   which exclude nothing. The promise is *your mailbox*, not *your inbox*; the prototype promised
 *   the second by accident and showed it on no screen.
 *
 * ⚠ **Where this is applied is half the law.** The census's listing is the *optimisation* — it is
 * `includeSpamTrash=false` plus a `drafts.list` subtraction, which is the same set arrived at
 * cheaply — and this predicate is what actually decides, on the thread `threads.get` returned. The
 * two can disagree for the seconds between them, and when they do the law wins.
 */
export function renderableMessageOf(labelIds: readonly string[] | undefined): "message" | undefined {
  const held = labelIds ?? [];
  return held.includes("SPAM") || held.includes("TRASH") || held.includes("DRAFT") ? undefined : "message";
}

/** A thread is an object iff **at least one** of its messages is renderable. */
export function threadIsAnObject(thread: GmailThread): boolean {
  return (thread.messages ?? []).some((message) => renderableMessageOf(message.labelIds) !== undefined);
}

/** One read of one Connection: the walk, and the threads whose versions moved. */
class GmailRead {
  readonly #session: SourceSession;
  readonly #api: GmailApi;
  readonly #context: ExtractorContext<GmailConfig>;
  readonly #converter: Converter | undefined;

  constructor(session: SourceSession, endpoints: GmailEndpoints, context: ExtractorContext<GmailConfig>, converter?: Converter) {
    this.#session = session;
    this.#api = new GmailApi(session, endpoints);
    this.#context = context;
    this.#converter = converter;
  }

  /**
   * Every object this
   * Connection holds, named and not fetched.
   *
   * 1. **`users.getProfile`** — one call, 1 true unit. The mailbox's *current* history record, not
   *    the newest message's, which is the position *as of that message* and would never compare
   *    equal. The same call the `providerAccount` slot makes, so the slot and the read share
   *    one endpoint and one price.
   * 2. **The quiescence test.** `incremental` **and** a stored cursor **and** it equals the profile's
   *    `historyId` with the current renderer revision ⇒ return `undefined`. **One call, one unit, zero writes**, which is exactly what
   *    the token is sold on. A `full` read censuses unconditionally and ignores the token,
   *    and that is what makes a **narrowing** safe: narrowing the selection changes nothing in the
   *    mailbox, so the token would suppress the very census that has to enforce it — `updateConfig`
   *    sets `force_full_next_read` on every Source but a `pushOnly` one, and `#mustReadInFull` reads
   *    that flag first. A **widening** nulls the cursor, so `#initialMode`
   *    answers `full` and this test is not reached at all.
   * 3. **`session.recordCursor` — once, here, before the first page**. Not per page: the
   *    value describes no position *within* the walk, which is the conclusion Drive's Extractor
   *    states from the other side. Capture-**before** and not capture-after, because mail arriving
   *    during the walk would otherwise be certified by a token that skips it — the prototype's scar
   *    exactly. Whether the captured value may become durable is not decided here: the runtime drops
   *    it when this pass did not earn the permit or did not finish fetching what it named, so a census whose bodies were cut off by the
   *    ten-minute bound keeps the *older* token and the next pulse censuses again.
   * 4.–6. **The walk** — see `#walk`, which is steps 4, 5 and 6 as **one iterator** for the reason
   *    §3c rule 1 gives, preceded by the label-existence check the same rule requires
   *    (`#requireEverySelectedLabel`, and it is the wrong-deletion path this file exists to close).
   * 7. The iterator ends on its own terms, the runtime constructs `result.census`, and the deletion
   *    permit is earned.
   * 8. The runtime diffs the versions and calls `fetchObject` over the changed set.
   *
   * ⚠ **The decline is `undefined` and may never be an empty iterator**.
   * An iterator that yields nothing **does** end on its own terms, so it is a *complete census over
   * an empty corpus* — the deletion permit granted over nothing, which empties the Connection. Two
   * sentences, two types, no convention.
   */
  async census(): Promise<AsyncIterable<CensusEntry> | undefined> {
    // ⚠ **Before a single call, because a read may not invent a path**. The census itself needs no address — it names thread ids — but every
    // object it names is fetched into a path rooted at `gmail/<address>/`, so a census run without
    // one is 8 000 declared units spent to produce addresses nothing can land. That fallback keeps
    // the *budget bucket* resolvable, and `gmail/undefined/` is worse than a failed read.
    this.#requireMailbox();

    // Step 1.
    const profile = await this.#api.profile();
    const cursor = profile.historyId === undefined ? undefined : `${GMAIL_RENDERER_REVISION}:${profile.historyId}`;

    // Step 2.
    if (this.#context.mode === "incremental" && cursor !== undefined && this.#context.cursor === cursor) {
      return undefined;
    }

    // Step 3. ⚠ A profile with no `historyId` records **nothing** rather than recording `undefined`:
    // a failed capture is a completed read that costs one extra census next pulse, not a failed read, and `recordCursor(undefined)` would say *this Connection has no position*, which is
    // the sentence that makes the next read `full`.
    if (cursor !== undefined) this.#session.recordCursor(cursor);

    return this.#walk();
  }

  /**
   * **One conversation, whole** — what the runtime calls for every address whose version moved, and what a Device's Buffer miss reaches through the addressed `prepare` path.
   *
   * ⚠ **The selection is deliberately not consulted here**, exactly as Drive's is not. An addressed
   * read serves a file that is already in the Manifest, so it is already inside the selection that
   * put it there; and a selection that has since narrowed removes the row through reconciliation's
   * one gated path — which under a census is the very next pulse — rather than by refusing to serve
   * a file a Device is asking for right now. The corpus law is different and *is* applied here: it
   * is not a preference, it is what a thread is.
   *
   * ⚠ **Everything that leaves here as a throw is wrapped in `ObjectReadFailure`**  —
   * except the missing mailbox, which is deliberately raised *outside* the wrapper. The wrapper says
   * only *this failure was about the object I was fetching*, and it is what turns a `retry` into a
   * skip and puts *"the Gmail thread 18f… (Q3 plan)"* in the skip log. A Connection with no account
   * is not a fact about one thread, and wrapping it would turn a broken Connection into 30 000
   * skipped threads and a read that reports success.
   */
  async one(ref: ObjectRef): Promise<Entity<GmailRaw>> {
    const mailbox = this.#requireMailbox();
    const address = ref.kind === GMAIL_THREAD_KIND ? undefined : parseGmailAttachmentAddress(ref.sourceObjectId, ref.kind);
    // Manifest failures belong to the runtime, not the provider classifier below.
    const stored = (await this.#context.storedFiles?.([ref]))?.find((fact) => fact.sourceObjectId === ref.sourceObjectId && fact.kind === ref.kind);
    // Named as well as we can name it *at each point*: before `threads.get` answers, the id is all
    // we have, and a skip that says only the id is still a skip somebody can look up.
    let subject = `the Gmail thread ${ref.sourceObjectId}`;

    try {
      if (address) {
        // Omit unrelated inline bodies; a selected inline part is fetched through the bounded narrow selector.
        const message = await this.#api.getMessage(address.messageId, gmailMimeFields());
        if (!message || typeof message !== "object" || Array.isArray(message) || message.id !== address.messageId ||
          renderableMessageOf(message.labelIds) === undefined || message.internalDate === undefined || !Number.isFinite(Number(message.internalDate))) throw new GmailAttachmentInvalid();
        const discovery = discoverGmailAttachments(message, { dataOmitted: true });
        const attachment = discovery.complete ? [...discovery.attachments, ...(stored ? [...discovery.refused, ...discovery.excluded] : [])].find((part) => part.partId === address.partId) : undefined;
        if (!attachment) throw new GmailAttachmentInvalid();
        subject = attachment.filename;
        let result: AttachmentArtifacts;
        try {
          result = await this.#convertAttachment(attachment);
        } catch (error) {
          const outcome = classifyGmailError(error);
          if (outcome.kind !== "unretrievable" || (address.key !== undefined && !stored)) throw error;
          return gmailAttachmentEntity({ mailbox, messageId: address.messageId, partId: address.partId, filename: attachment.filename, ...(attachment.extension ? { extension: attachment.extension } : {}),
            ...(address.key === undefined ? {} : { key: address.key }), ...(stored ? { storedPath: stored.path } : {}),
            content: { code: outcome.code, detail: outcome.reason } }, new Date(Number(message.internalDate)));
        }
        const artifact = result.artifacts.find((artifact) => artifact.key === (address.key ?? ""));
        if (!artifact || (address.key === undefined ? attachment.shape !== "document" : attachment.shape !== "book")) throw new GmailAttachmentInvalid();
        return gmailAttachmentEntity({ mailbox, messageId: address.messageId, partId: address.partId, filename: attachment.filename, ...(attachment.extension ? { extension: attachment.extension } : {}),
          ...(address.key === undefined ? {} : { key: address.key, sheetTitle: artifact.title }), ...(stored ? { storedPath: stored.path } : {}), content: artifact.text }, new Date(Number(message.internalDate)));
      }
      const { thread, withheld } = await this.#threadOf(ref.sourceObjectId);
      let messages = renderedMessagesOf(thread);
      if (messages.length === 0) throw new GmailThreadOutsideTheCorpus(ref.sourceObjectId);
      if (!withheld) messages = messages.map((message) => {
        const wire = thread.messages!.find((current) => current.id === message.messageId)!;
        const discovery = discoverGmailAttachments(wire);
        const attachments: GmailMessageRaw["attachments"][number][] = discovery.attachments.map((attachment) => {
          const relevant = (stored?.children ?? []).filter((fact) => {
            try { const child = parseGmailAttachmentAddress(fact.sourceObjectId, fact.kind); return child.messageId === attachment.messageId && child.partId === attachment.partId; }
            catch { return false; }
          });
          const version = gmailAttachmentVersion(attachment);
          const document = relevant.find((fact) => fact.kind === "uploaded_file" && fact.sourceVersion === version);
          const book = attachment.shape === "book" ? completeGmailBook(relevant, version, { mailbox, messageId: attachment.messageId, partId: attachment.partId, filename: attachment.filename }) : undefined;
          const names = attachment.shape === "document" ? (document ? [document] : undefined) : book;
          const known = relevant.filter((fact) => fact.kind === (attachment.shape === "document" ? "uploaded_file" : "spreadsheet_tab") && fact.contentHash !== null);
          return { filename: attachment.filename, mimeType: attachment.mimeType, sizeBytes: attachment.body.size ?? 0,
            ...(known.length ? { files: known.map((fact) => fact.path.split("/").at(-1)!).sort() } : {}),
            ...(names?.every((fact) => fact.contentHash !== null && fact.unretrievableCode === null)
              ? {} : { pendingReason: document?.unretrievableCode ?? "waiting for attachment discovery" }) };
        });
        attachments.push(...discovery.excluded.map(excludedAttachmentMetadata));
        attachments.push(...attachmentsOf(wire.payload, [...discovery.attachments, ...discovery.excluded]).map((part) => ({ ...part,
          pendingReason: discovery.complete ? "not an eligible supported attachment" : "waiting for attachment discovery" })));
        return { ...message, attachments };
      });
      const title = messages[0]?.subject ?? GMAIL_NO_SUBJECT;
      subject = `the Gmail thread ${ref.sourceObjectId} (${title})`;
      return entityOf(ref.sourceObjectId, mailbox, messages, withheld);
    } catch (error) {
      throw new ObjectReadFailure(error, subject);
    }
  }

  async #convertAttachment(attachment: GmailAttachment): Promise<AttachmentArtifacts> {
    if (excludesHtmlFile({ name: attachment.filename, mime: attachment.mime })) throw Object.assign(new ConverterRefused("unsupported_content"), { message: "not exported: format excluded" });
    if (attachment.refusal) throw Object.assign(new ConverterRefused(attachment.refusal.reason), { message: attachment.refusal.detail });
    const bytes = await loadGmailAttachment(this.#api, attachment);
    this.#refuseIfAborted("reading an attachment");
    const converter: Converter = { convert: async input => {
      if (!this.#converter) throw new ConverterUnavailable("no_socket");
      this.#refuseIfAborted("converting an attachment");
      await this.#session.admitWork();
      return this.#converter.convert(input);
    } };
    if (attachment.legacy) {
      const result = attachment.extension ? { kind: "converted" as const, artifacts: [{ key: "", title: "", ext: attachment.extension, text: bytes }] }
        : await converter.convert({ bytes, mime: attachment.mimeType, name: attachment.filename });
      if (result.kind === "refused") throw new ConverterRefused(result.reason);
      return result;
    }
    const result = await processFile({ bytes, name: attachment.filename, mime: attachment.mime, responseMime: attachment.contentType }, converter);
    if (result.kind === "refused") throw Object.assign(new ConverterRefused(result.reason), { message: result.detail });
    return result;
  }

  /** Ordinary discovery releases each converted artifact through the existing runtime. */
  async *parent(parent: CensusEntry): AsyncGenerator<ParentResult<GmailRaw>> {
    const mailbox = this.#requireMailbox();
    const { thread, withheld } = await this.#threadOf(parent.sourceObjectId);
    let messages = renderedMessagesOf(thread);
    if (!messages.length) throw new ObjectReadFailure(new GmailAttachmentInvalid(), parent.sourceObjectId);
    let ready = true;
    let complete = true;
    const old = (await this.#context.storedFiles?.([parent]))?.[0]?.children ?? [];
    const metadata = new Map<string, GmailMessageRaw["attachments"][number][]>();
    // Text can land even when a later download stops the read. This also checkpoints before MIME work.
    yield { kind: "entity", entity: entityOf(parent.sourceObjectId, mailbox, messages, withheld), version: null };
    let wire = thread;
    if (withheld) {
      try { wire = await this.#api.getThread(parent.sourceObjectId, "full", `id,messages(${gmailMimeFields()})`); }
      catch (error) {
        yield { kind: "failure", ref: parent, error };
        yield { kind: "awaiting", discoveryUnknown: true };
        return;
      }
    }
    const actualIds = (wire.messages ?? []).filter((message) => renderableMessageOf(message.labelIds) !== undefined).map((message) => message.id);
    if (gmailThreadVersion(messages.map((message) => message.messageId)) !== parent.version ||
        gmailThreadVersion(actualIds) !== parent.version) { complete = false; ready = false; }
    for (const message of wire.messages ?? []) {
      if (renderableMessageOf(message.labelIds) === undefined) continue;
      const discovery = discoverGmailAttachments(message, { dataOmitted: withheld !== undefined });
      complete &&= discovery.complete;
      const names: GmailMessageRaw["attachments"][number][] = [];
      metadata.set(message.id, names);
      const eligible: GmailAttachment[] = [...discovery.excluded];
      for (const attachment of discovery.excluded) {
        names.push(excludedAttachmentMetadata(attachment));
        const ref = { sourceObjectId: gmailAttachmentAddress(attachment.messageId, attachment.partId), kind: "uploaded_file" };
        const facts = new Map<string, ManifestRelatedFile>();
        const remember = (fact: ManifestRelatedFile) => facts.set(`${fact.kind}\n${fact.sourceObjectId}`, fact);
        for (const fact of [...old, ...await this.#context.storedFiles?.([ref]) ?? []]) remember(fact);
        const prefix = `gs${ref.sourceObjectId.slice(2)}~`;
        if (this.#context.storedFilePage) {
          let after: string | undefined;
          for (;;) {
            const page = await this.#context.storedFilePage({ prefix, kinds: ["spreadsheet_tab"], limit: 128, ...(after ? { after } : {}) });
            for (const fact of page.files) remember(fact);
            if (page.next === undefined) break;
            after = page.next;
          }
        }
        const matching = [...facts.values()].filter(fact => {
          try { const decoded = parseGmailAttachmentAddress(fact.sourceObjectId, fact.kind); return decoded.messageId === attachment.messageId && decoded.partId === attachment.partId; }
          catch { return false; }
        });
        const artifacts = provedGmailExclusionArtifacts(attachment.messageId, attachment.partId, matching);
        await this.#context.observeFileExclusion?.({ file: { sourceObjectId: ref.sourceObjectId, name: attachment.filename, ...(attachment.mime === undefined ? {} : { mime: attachment.mime }) }, artifacts,
          proof: { kind: "gmail-attachment", messageId: attachment.messageId, partId: attachment.partId } });
        const proved = new Set(artifacts.map(ref => `${ref.kind}\n${ref.sourceObjectId}`));
        // Unknown saved inventories remain owned, without promising local names in the parent.
        for (const fact of matching) if (!proved.has(`${fact.kind}\n${fact.sourceObjectId}`)) yield { kind: "membership", parent, child: fact };
      }
      for (let attachment of [...discovery.attachments, ...discovery.refused]) {
        const relevant = old.filter((fact) => {
          try { const address = parseGmailAttachmentAddress(fact.sourceObjectId, fact.kind); return address.messageId === attachment.messageId && address.partId === attachment.partId; }
          catch { return false; }
        });
        if (attachment.refusal && relevant.length === 0) continue;
        eligible.push(attachment);
        if (attachment.refusal && relevant.some((fact) => fact.kind === "spreadsheet_tab")) attachment = { ...attachment, shape: "book" };
        this.#refuseIfAborted("reading an attachment");
        const ref = { sourceObjectId: gmailAttachmentAddress(attachment.messageId, attachment.partId), kind: "uploaded_file" };
        if (!Number.isSafeInteger(attachment.body.size) || attachment.body.size! < 0) {
          names.push({ filename: attachment.filename, mimeType: attachment.mimeType, sizeBytes: 0, pendingReason: "invalid attachment size" });
          yield { kind: "membership", parent, child: ref };
          yield { kind: "failure", ref, error: new GmailAttachmentInvalid(), subject: attachment.filename };
          ready = false;
          if (attachment.shape === "book") complete = false;
          continue;
        }
        const entry = { filename: attachment.filename, mimeType: attachment.mimeType, sizeBytes: attachment.body.size! };
        const version = gmailAttachmentVersion(attachment);
        const raw = { mailbox, messageId: attachment.messageId, partId: attachment.partId, filename: attachment.filename, ...(attachment.extension ? { extension: attachment.extension } : {}) };
        const addressed = (await this.#context.storedFiles?.([ref]))?.[0];
        if (addressed && !relevant.some((fact) => fact.sourceObjectId === ref.sourceObjectId && fact.kind === ref.kind)) relevant.push(addressed);
        const document = relevant.find((fact) => fact.kind === "uploaded_file" && fact.sourceVersion === version &&
          fact.path === attachmentPath(raw) && (fact.contentHash !== null || fact.unretrievableCode !== null));
        const book = attachment.shape === "book" ? completeGmailBook(relevant, version, raw) : undefined;
        const reuse = attachment.refusal ? undefined : attachment.shape === "document" ? (document ? [document] : undefined) : book;
        if (reuse) {
          for (const fact of reuse) yield { kind: "membership", parent, child: fact };
          names.push({ ...entry,
            ...(document?.unretrievableCode ? { pendingReason: document.unretrievableCode } : { files: reuse.map((fact) => fact.path.split("/").at(-1)!).sort() }) });
          continue;
        }
        // Membership is a lightweight checkpoint before HTTP/Converter. Repeat after landing so a new endpoint can own its edge.
        if (attachment.shape === "document") yield { kind: "membership", parent, child: ref };
        let result: AttachmentArtifacts;
        try {
          result = await this.#convertAttachment(attachment);
        } catch (error) {
          const outcome = classifyGmailError(error);
          names.push({ ...entry,
            pendingReason: outcome.reason });
          if (outcome.kind === "unretrievable") {
            const previous = relevant.find((fact) => fact.sourceObjectId === ref.sourceObjectId && fact.kind === ref.kind);
            yield { kind: "entity", entity: gmailAttachmentEntity({ ...raw, ...(previous ? { storedPath: previous.path } : {}), content: { code: outcome.code, detail: outcome.reason } }, new Date(Number(message.internalDate))), version };
            yield { kind: "membership", parent, child: ref };
          } else {
            yield { kind: "failure", ref, error, subject: attachment.filename };
            ready = false;
          }
          if (attachment.shape === "book") complete = false;
          // Keep known sheets/paths on refusal; a failure is never absence evidence.
          for (const fact of relevant) yield { kind: "membership", parent, child: fact };
          continue;
        }
        const childVersion = attachment.shape === "book" ? `${version}:${result.artifacts.length}:${gmailKeyDigest(result.artifacts.map((artifact) => artifact.key))}` : version;
        const convertedRefs = result.artifacts.map((artifact) => ({ sourceObjectId: gmailAttachmentAddress(attachment.messageId, attachment.partId, attachment.shape === "book" ? artifact.key : undefined), kind: attachment.shape === "book" ? "spreadsheet_tab" : "uploaded_file" }));
        for (let offset = 0; offset < convertedRefs.length; offset += 128) {
          for (const fact of await this.#context.storedFiles?.(convertedRefs.slice(offset, offset + 128)) ?? []) {
            if (!relevant.some((old) => old.sourceObjectId === fact.sourceObjectId && old.kind === fact.kind)) relevant.push(fact);
          }
        }
        const files: string[] = [];
        for (const artifact of result.artifacts) {
          const childRaw: GmailAttachmentRaw = { ...raw, ...(attachment.shape === "book" ? { key: artifact.key, sheetTitle: artifact.title } : {}), content: artifact.text };
          const entity = gmailAttachmentEntity(childRaw, new Date(Number(message.internalDate)));
          const child = { sourceObjectId: entity.stableId, kind: entity.kind };
          const previous = relevant.find((fact) => fact.sourceObjectId === child.sourceObjectId && fact.kind === child.kind &&
            fact.sourceVersion === childVersion && fact.contentHash !== null && fact.unretrievableCode === null && fact.path === attachmentPath(childRaw));
          if (!previous) yield { kind: "entity", entity, version: childVersion };
          yield { kind: "membership", parent, child };
          files.push(previous?.path.split("/").at(-1)! ?? gmailAttachmentLeaf(childRaw));
        }
        names.push({ ...entry, files: files.sort() });
      }
      // Keep metadata for excluded named formats, without fetching or inventing successful outputs.
      for (const named of attachmentsOf(message.payload, eligible)) {
        names.push({ ...named, pendingReason: "not an eligible supported attachment" });
      }
    }
    messages = messages.map((message) => ({ ...message, attachments: metadata.get(message.messageId) ?? message.attachments }));
    yield { kind: "entity", entity: entityOf(parent.sourceObjectId, mailbox, messages, withheld), version: null };
    if (!complete) { yield { kind: "awaiting", discoveryUnknown: true }; return; }
    yield { kind: "complete", parent, settlement: ready ? { version: parent.version } : null };
  }

  /**
   * ⚠⚠ **Steps 4, 5 and 6 are one iterator, and every listing lands before the first entry is
   * emitted** — which is §3c's rule 1 and §3c's buffer-then-emit requirement at once.
   *
   * **Rule 1: a membership listing that fails must kill the census, not shorten it.** A complete
   * unfiltered walk plus a *partial* label listing is an iterator that ends on its own terms over a
   * **subset** of the corpus — the deletion permit over a prefix, which is the one direction in this
   * design where the failure flips from *refuses to delete* to *deletes wrongly*. ⚠ **The same rule
   * is what puts `#requireEverySelectedLabel` first**, because a membership listing that *succeeds*
   * against a label that no longer exists is the same subset with no failure anywhere to catch —
   * the emptiest subset there is. Because nothing is
   * yielded until every page of every listing has landed, any throw in here reaches the runtime with
   * no entry consumed, `census` stays unset, and **no census is constructed at all**. That is why
   * `#streams()`'s trick from Drive — awaiting the decomposing call *outside* the generator — is not
   * needed: here there is no observable difference between failing before the generator exists and
   * failing before its first `yield`.
   *
   * **Buffer-then-emit, and it is forced rather than chosen.** `messages.list` is documented
   * newest-first *by message*, and **nothing states that a thread's messages are contiguous** in
   * it — so a thread's message set is complete only when the last page has landed, and a version
   * emitted earlier would be a digest of *the part of the thread that happened to be on this page*.
   *
   * ⚠ **What that costs in memory, stated rather than discovered**. `source-plugin.ts` chose
   * `AsyncIterable` over a paged return so the runtime could bound memory over a large mailbox, and
   * this shape spends some of it back: 100 000 message ids at ~16 characters plus their thread ids is
   * **~8 MB** of live map for the length of the walk; a 1 000 000-message mailbox is ~80 MB, which is
   * where the shape stops being free. **The escape, recorded with it**: a per-thread XOR of
   * `sha256(messageId)` is order-independent and constant-size — 32 bytes per thread, ~1.6 MB at
   * 50 000 threads — and it is what to reach for when a mailbox makes 80 MB matter. It is *not* taken
   * now.
   */
  async *#walk(): AsyncGenerator<CensusEntry, void> {
    // Step 4a — **every selected label must still exist before membership is walked at all.**
    // See `#requireEverySelectedLabel`; it is first because it is the cheapest call in the API and
    // because everything below it is spent for nothing if it fails.
    const selection = this.#context.config.selection;
    if (selection.length > 0) await this.#requireEverySelectedLabel(selection);

    // Step 4 — **the unfiltered walk, and it is the digest's only source.** No `labelIds`, no `q`.
    // A label-filtered listing cannot produce a thread's whole message set, so a reply carrying none
    // of the selected labels would not move the digest and the thread would never re-render — the
    // mailbox going stale one conversation at a time, invisibly [16's amendment from 15].
    const byThread = new Map<string, string[]>();
    for await (const stub of this.#messageStubs(undefined, "listing the mailbox")) {
      const held = byThread.get(stub.threadId);
      if (held === undefined) byThread.set(stub.threadId, [stub.id]);
      else held.push(stub.id);
    }

    // ⚠⚠ **The digest is `messages.list` ids *minus* `drafts.list` ids**, and
    // it is what makes the digest set **equal** the rendered set rather than the rendered set plus
    // drafts. `messages.list` cannot exclude `DRAFT` — `labelIds[]` matches *all* the ids given — so
    // without this subtraction three things happen, and the third is the one that cannot be
    // repaired by any later read:
    //
    // - every autosave moves a thread's digest, so the pulse re-fetches the thread for 40 units and
    //   re-upserts a **byte-identical** file, and every Device re-pages the Manifest;
    // - a drafts-only thread — an abandoned compose — is fetched for 40 units and dropped by the
    //   corpus law, writes no Manifest row, therefore stores no `source_version`, and is therefore
    //   re-fetched **on every read forever**, consuming the body-fetch budget ahead of real threads;
    // - ⚠ if `drafts.send` preserves the message id — which is **[UNCONFIRMED]** at Google and which
    //   `fake-gmail.ts` implements in the direction that breaks us — then sending a drafted reply
    //   changes the rendered set **without changing the digest**, and that thread's file never
    //   renders the reply. No read of any kind repairs it.
    //
    // Subtracting closes all three, and it does so whichever way the capture lands: sending removes
    // the draft from `drafts.list`, so the id enters the digest at that moment either way.
    const drafted = new Set<string>();
    for await (const draft of this.#draftStubs()) {
      const messageId = draft.message?.id;
      if (messageId !== undefined) drafted.add(messageId);
    }

    // Step 5 — **the membership walks, only when a selection exists.** One paged listing per selected
    // label, unioned, because `labelIds[]` matches *all* of the ids given and therefore cannot
    // express *any*. ⚠ **Their message ids are discarded on purpose**: these calls carry
    // membership and never content, which is 16's own law — *the query never decides membership* —
    // one layer down. Reading a digest out of them is the staleness the previous paragraph describes.
    let members: Set<string> | undefined;
    if (selection.length > 0) {
      members = new Set<string>();
      for (const labelId of selection) {
        for await (const stub of this.#messageStubs([labelId], `listing the messages labelled ${labelId}`)) {
          members.add(stub.threadId);
        }
      }
    }

    // Step 6 — emit. The intersection is the **cost saving** and not the law: `threadIsAnObject`
    // still decides on the fetched thread, so a thread the intersection lets through and the law
    // refuses is dropped at fetch and simply never reaches the Manifest [16's amendment].
    for (const [threadId, messageIds] of byThread) {
      const rendered = messageIds.filter((messageId) => !drafted.has(messageId));
      // A thread of nothing but drafts is not an object  — and leaving it out here is what
      // keeps it out of the no-row/no-version loop above rather than merely dropping it at fetch.
      if (rendered.length === 0) continue;
      if (members !== undefined && !members.has(threadId)) continue;
      yield { sourceObjectId: threadId, kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(rendered) };
    }
  }

  /**
   * ⚠⚠ **Step 4a: a selected label that no longer exists kills the census, and this is the one
   * wrong-deletion path in this file that no provider behaviour closes for us**.
   *
   * **The hole, stated as the failure it is.** A Gmail `selection` is a flat set of label ids. If a
   * person deletes a selected label at Google, `messages.list?labelIds=<gone>` may well answer
   * `200` with **zero messages** rather than an error — nothing in Gmail's documentation promises
   * otherwise, and it cannot be established without a live account. Then the membership set is
   * empty, the intersection at step 6 is empty, the iterator ends on its own terms, the census is
   * **complete over an empty corpus**, the deletion permit is earned — and reconciliation removes
   * **every thread of that Connection** from the Manifest and from every Device. One deleted label,
   * the whole mailbox off somebody's disk, silently and on the very next pulse.
   *
   * **Why it is closed here rather than by reading the provider's answer.** §3c rule 1's direction
   * is the whole argument: a walk that cannot establish membership must produce **no census**,
   * because a complete walk over a subset is the *deletes wrongly* direction and every other failure
   * in this design is merely *refuses to delete*. An empty `200` is indistinguishable from a label
   * that genuinely holds no mail, so there is no answer to inspect — the question has to be asked
   * *before* membership is walked, of the one endpoint that can answer it. `labels.list` costs **1
   * unit**, which is the cheapest call in the API and 1/8000th of the census it
   * guards, so this is not a trade so much as a rounding error.
   *
   * *the listing did not contain this id*. which `classifyGmailError`
   * answers `itemGone` for. Thrown from inside the generator before any entry is yielded, so
   * `#censusOnce` never sets `census` and **nothing is deleted**; and reaching `read()`'s catch as a
   * skipping outcome it is pushed onto the journal and fails the read, so the label is *named* in
   * `skipped`, `last_read_failed_at` is stamped, the Connection stays `active` and the browse route
   * goes on reporting the same id as `unresolvable`. The same sentence the picker obeys, now obeyed by the read.
   *
   * ⚠ **The accepted cost, so nobody debugs it as a fault**: until the person edits their selection,
   * every pulse of that Connection fails. That is the strict direction on purpose — a Connection
   * that visibly stops reading is recoverable in one config write, and a Vault that has silently
   * deleted itself is not.
   */
  async #requireEverySelectedLabel(selection: readonly string[]): Promise<void> {
    this.#refuseIfAborted("checking that the selected labels still exist");
    const existing = await everyGmailLabelId(this.#api);
    for (const labelId of selection) {
      if (!existing.has(labelId)) throw new GmailLabelGone(labelId);
    }
  }

  /** Every `{id, threadId}` of one listing — the whole mailbox, or one label's membership. */
  async *#messageStubs(labelIds: readonly string[] | undefined, what: string): AsyncGenerator<GmailMessageStub, void> {
    let pageToken: string | undefined;
    do {
      this.#refuseIfAborted(what);
      const page = await this.#api.listMessages({ ...(labelIds === undefined ? {} : { labelIds }), pageToken });
      for (const stub of page.messages ?? []) yield stub;
      // ⚠ `resultSizeEstimate` is deliberately not read. It is *"estimated"* with no documented
      // accuracy bound, and a census is the one caller that would be tempted to use it as a
      // completeness check [`gmail-api.ts`, `GmailMessageList`].
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);
  }

  /** Every draft the mailbox holds, so its underlying message id can leave the digest. */
  async *#draftStubs(): AsyncGenerator<GmailDraft, void> {
    let pageToken: string | undefined;
    do {
      this.#refuseIfAborted("listing the mailbox's drafts");
      const page = await this.#api.listDrafts(pageToken);
      for (const draft of page.drafts ?? []) yield draft;
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);
  }

  /**
   * ⚠⚠ **Rule 2 of §3c: an aborted or throttled walk is a *throw*, never an early return.**
   *
   * Drive's crawl may `return` on `signal.aborted` while it drives `enumerate`, because a walk's
   * truncation is caught by `EnumerationEnding`. **A census's truncation is caught by *absence***,
   * and a census that returns short is indistinguishable from one that walked the whole mailbox — so
   * the runtime would construct a census over a prefix and hand `deleteAbsentFromConnection` a kept
   * set missing every thread past the page we stopped on. Same fact, different carrier, and the
   * difference is a wrong deletion.
   *
   * A throttle needs no clause of its own: the budgeted transport either paces the call or the
   * classifier answers `throttled`, and either way the throw leaves this generator the same way.
   */
  #refuseIfAborted(what: string): void {
    if (this.#session.signal.aborted) {
      throw new SourceReadAborted({ kind: "fatal", reason: `the read was cancelled while ${what}` });
    }
  }

  /**
   * ⚠⚠ **Finding 4's second request — the whole of Gmail's `unretrievable`.**
   *
   * `unretrievable`'s one live Gmail trigger is the transport's 32 MiB ceiling on
   * `threads.get?format=full`, and **Gmail cannot pre-check it**: Drive reads `DriveFile.size` off a
   * listing, Gmail's listings carry ids and nothing else, and `sizeEstimate` lives inside the very
   * response we are trying to bound. So `ResponseTooLarge` after the fact is the only defence.
   *
   * Without the second request that is not merely unperformed, it is **unperformable**: no row is
   * written, so no `source_version` is stored, so every census names the thread, every diff calls it
   * changed, and the 32 MiB transfer is re-attempted **on every pulse forever** — ~80 aborted 32 MiB
   * transfers an hour on a warm Vault, with no `unretrievable_reason` anywhere for a person to read.
   *
   * `format=metadata` is *the same method at the same URL at the same 40 units*, carries
   * every message's headers, labels and `internalDate`, and carries no bodies. That yields a real
   * `receivedAt`, a real subject, the attachment lines, hence a real path, hence one Manifest row
   * whose version is stored — and the thread is fetched again only when its digest moves.
   *
   * ⚠ Row 14's `403` on `threads.get` — the positional `unretrievable` with **no known Gmail
   * trigger** — reaches this branch too and pays one extra call before failing again. That is the
   * right trade in the direction that matters: the branch is keyed on the *outcome* rather than on
   * `ResponseTooLarge` specifically, so the day an undocumented Gmail refusal does start arriving it
   * is named and written down rather than skipped, and until then it costs nothing because it never
   * fires.
   */
  async #threadOf(threadId: string): Promise<{ thread: GmailThread; withheld: Unretrievable | undefined }> {
    try {
      return { thread: await this.#api.getThread(threadId, "full"), withheld: undefined };
    } catch (error) {
      const outcome = classifyGmailError(error);
      // Everything that is not `unretrievable` is rethrown untouched: the runtime decides what an
      // isolated failure costs, and *which call this was inside* is this file's knowledge rather than
      // its policy.
      if (outcome.kind !== "unretrievable") throw error;
      return {
        thread: await this.#api.getThread(threadId, "metadata"),
        withheld: { code: outcome.code, detail: outcome.reason },
      };
    }
  }

  /**
   * **The Connection's mailbox address, or the read fails**.
   *
   * It is `connections.provider_account_id` as `providerAccount` bound it, handed over on the
   * `ExtractorContext` — the stored answer and never a fresh one, so the Connection's identity and
   * the Extractor's cannot disagree, and an addressed read builds the same path the census that
   * named the object would have.
   *
   * ⚠ **Absent is a failed read and never a default.** The column is nullable until the account is
   * bound, so `undefined` is honest rather than a hole. but a Source whose *path* needs the address
   * has exactly two moves, and one of them is permanent.
   */
  #requireMailbox(): string {
    const mailbox = this.#context.providerAccountId;
    if (mailbox === undefined || mailbox.trim().length === 0) {
      throw new GmailMailboxUnknown(this.#context.connectionId);
    }
    return mailbox;
  }
}

/**
 * **The rendered set: the corpus law applied, then sorted oldest first**.
 *
 * ⚠ **The unrendered messages are dropped *before* the Entity exists**, exactly as
 * `enumerableClassOf` drops a Drive photo before one exists. Carrying them and filtering in the
 * Normalizer would put the purity law in a branch instead of in the population of a field — and
 * every aggregate below is taken over this set precisely so a trashed message cannot move a path
 * while the digest stands still.
 *
 * ⚠ **Sorted here rather than trusted from the wire.** Gmail documents **no** order for a thread's
 * `messages` [`gmail-api.ts`, `GmailThread`], and `receivedAt`, `lastMessageAt`, the subject, the
 * `<yyyy>/<mm>` bucket and the leaf all anchor on the ends of this array. `fake-gmail.ts`'s
 * `threadMessagesNewestFirst` exists to stop a fixture that always answered oldest-first from
 * excusing an Extractor that never sorts.
 */
function renderedMessagesOf(thread: GmailThread): readonly GmailMessageRaw[] {
  return (thread.messages ?? [])
    .filter((message) => renderableMessageOf(message.labelIds) !== undefined)
    .map(messageRawOf)
    .sort((left, right) => left.internalDate.getTime() - right.internalDate.getTime());
}

/** One wire `Message` → the immutable properties this thread's file renders. */
function messageRawOf(message: GmailMessage): GmailMessageRaw {
  // ⚠ `internalDate`, **never** the `Date` header — the header is sender-supplied and can say
  // anything, and `fake-gmail.ts` deliberately makes the two disagree so a reader of the wrong one
  // fails rather than passes. It arrives as a **string** of epoch milliseconds.
  const millis = Number(message.internalDate);
  // Unreachable by construction — every Gmail message carries one — and it throws rather than
  // defaulting because `undated/` is deleted: `GmailThreadRaw.receivedAt` is non-optional so
  // that the Normalizer has no `undefined` arm in which to invent a bucket, and a `new Date(NaN)`
  // here would put every such thread in one silently.
  if (message.internalDate === undefined || !Number.isFinite(millis)) throw new GmailMessageUndated(message.id);

  const payload = message.payload;
  const excluded = discoverGmailAttachments(message).excluded;
  return {
    messageId: message.id,
    internalDate: new Date(millis),
    // Header values **verbatim**: no address parsing, no alias expansion, because Gmail does neither.
    // `from` is the one of the four the raw shape types as non-optional — a message always has a
    // sender — so an absent header becomes the empty string rather than widening the type for a case
    // the provider does not produce.
    from: gmailHeader(payload, "From") ?? "",
    to: gmailHeader(payload, "To"),
    cc: gmailHeader(payload, "Cc"),
    subject: gmailHeader(payload, "Subject"),
    body: bodyOf(payload),
    attachments: [...attachmentsOf(payload, excluded), ...excluded.map(excludedAttachmentMetadata)],
    // The one field the Normalizer may never read; it is here for `renderableMessageOf`.
    labelIds: message.labelIds ?? [],
  };
}

/**
 * **One message's body, decoded once**.
 *
 * `text/plain` when the message has one, and **only** it: it is the sender's own plain rendering, it
 * is the honest no-converter answer, and plain text is valid markdown degenerately. `text/html` is
 * the arm for the ordinary marketing mail that has **no** `text/plain` alternative anywhere in the
 * API — kept as HTML rather than converted, because the map's *no converter* law is not suspended
 * for Gmail, and which of the two we hold is a fact the Normalizer needs rather than one to lose
 * here.
 *
 * `empty` is a real state and is its own arm: *"this message is empty"* and *"we did not read this
 * message"* were the prototype's two indistinguishable fallbacks, and the union is that refusal in
 * the type.
 */
function bodyOf(payload: GmailMessagePart | undefined): GmailMessageRaw["body"] {
  const parts = [...bodyPartsOf(payload)];
  const plain = parts.find((part) => mimeOf(part) === "text/plain");
  if (plain !== undefined) return { kind: "text", text: decodePart(plain) };
  const html = parts.find((part) => mimeOf(part) === "text/html");
  if (html !== undefined) return { kind: "html", html: decodePart(html) };
  return { kind: "empty" };
}

/**
 * The leaf parts that could be a body, in tree order.
 *
 * ⚠ **The walk stops at a `message/rfc822` boundary** and shares discovery's local depth/node ceilings.
 * Gmail documents no provider depth bound. The opaque boundary is also the truthful
 * reading: a forwarded mail is an *attached* mail, and the enclosing message's own
 * `multipart/alternative` already carries the quoted forward, so recursing would render the same
 * text twice.
 *
 * A part with a non-empty `filename` is an attachment and never a body — Gmail populates the field
 * *"only if this message part represents an attachment"* — and a part with no `body.data` is not a
 * candidate at all, so a present-but-empty `text/plain` does not shadow a real `text/html`.
 */
function* bodyPartsOf(part: GmailMessagePart | undefined): Generator<GmailMessagePart> {
  for (const leaf of visibleMimeParts(part)) {
    if (!(leaf.filename ?? "") && mimeOf(leaf) !== "message/rfc822" && typeof leaf.body?.data === "string" && leaf.body.data) yield leaf;
  }
}

/**
 * ⚠ **The part's own `Content-Type` charset, never a blanket UTF-8**.
 *
 * A blanket `toString("utf8")` is wrong *invisibly*: a Latin-1 or Shift_JIS part decodes to
 * replacement characters that no test asserting *"the body is a string"* would ever notice, and the
 * damage lands in a file a person keeps. The charset lives on the part's own `Content-Type` header
 * and not on the message's, which is why a single-part message carries the RFC 2822 headers **and**
 * its own `Content-Type` in one header list.
 *
 * `base64url` and never `"base64"`: Gmail sends the URL-safe alphabet, and the plain alphabet
 * corrupts any part containing a `-` or `_` — again invisibly. An unknown charset label falls back
 * to UTF-8 rather than failing the object: the bytes are still the provider's best answer, and
 * refusing a whole conversation over an exotic label a `TextDecoder` has never met is a worse trade
 * than mojibake in one message.
 */
function decodePart(part: GmailMessagePart): string {
  const bytes = Buffer.from(part.body?.data ?? "", "base64url");
  const charset = charsetOf(part);
  if (charset !== undefined) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // An unregistered label. Fall through.
    }
  }
  return new TextDecoder().decode(bytes);
}

function charsetOf(part: GmailMessagePart): string | undefined {
  const contentType = gmailHeader(part, "Content-Type");
  if (contentType === undefined) return undefined;
  return /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)?.[1];
}

function mimeOf(part: GmailMessagePart): string {
  return (part.mimeType ?? "").toLowerCase();
}

/** Metadata for named parts; eligible files are separately discovered and converted by parent(). */
function attachmentsOf(payload: GmailMessagePart | undefined, eligible: readonly GmailAttachment[] = []): GmailMessageRaw["attachments"] {
  return [...attachmentPartsOf(payload)].filter((part) => !eligible.some((attachment) => attachment.partId === part.partId)).map((part) => ({
    filename: part.filename ?? "",
    mimeType: part.mimeType ?? "application/octet-stream",
    sizeBytes: part.body?.size ?? 0,
  }));
}

function* attachmentPartsOf(part: GmailMessagePart | undefined): Generator<GmailMessagePart> {
  for (const leaf of visibleMimeParts(part)) if (leaf.filename) yield leaf;
}

/** A bounded text/metadata view only; discoverGmailAttachments owns completeness proof. */
function* visibleMimeParts(payload: GmailMessagePart | undefined): Generator<GmailMessagePart> {
  const stack = payload === undefined ? [] : [{ part: payload, depth: 0 }];
  let nodes = 0;
  while (stack.length && nodes++ < GMAIL_MIME_MAX_NODES) {
    const { part, depth } = stack.pop()!;
    if (!part || typeof part !== "object" || Array.isArray(part) || depth > GMAIL_MIME_MAX_DEPTH ||
      (part.mimeType !== undefined && typeof part.mimeType !== "string") ||
      (part.filename !== undefined && typeof part.filename !== "string") ||
      (part.parts !== undefined && !Array.isArray(part.parts))) continue;
    if (part.filename || mimeOf(part) === "message/rfc822" || !part.parts?.length) { yield part; continue; }
    for (let index = part.parts.length - 1; index >= 0; index--) stack.push({ part: part.parts[index]!, depth: depth + 1 });
  }
}

/**
 * **The Entity, field by field, and half of it is the canon already carrying Gmail**.
 *
 * - `stableId` is the **bare thread id, never compounded**: Drive's `~` exists because one API object
 *   yields several Vault objects, and a thread yields one.
 * - `contentAt` is `receivedAt` — `min(internalDate)` over the **rendered** set — because the oldest
 *   message is the only aggregate that survives an append: a reply must not move the file, and
 *   `entity.ts`'s own *"Drives month folders"* is the `<yyyy>/<mm>` bucket anticipated.
 * - ⚠ `breadcrumbs` is **`[]`, always.** `EntityCore.breadcrumbs` is a single chain and a thread's
 *   labels are a *set*; Gmail's intermediate segments are date buckets computed from `contentAt`,
 *   not a hierarchy. Gmail is the first Source that uses the field by declining it.
 * - ⚠ `body` is **`undefined`.** `EntityCore.body` is *"for Sources whose object is prose"*, and a
 *   thread is a **composition** of N bodies rather than one. And `entity.ts` names this exact
 *   case as the reason `raw` is typed at all.
 * - `sourceUrl` is keyed on the **address** rather than `u/0`, because the account index is a
 *   property of whichever browser opens the link. Neither input is escaped and neither needs to be:
 *   one is an email address and the other is a hexadecimal thread id, and no character either can
 *   hold changes the URL's structure.
 */
function entityOf(
  threadId: string,
  mailbox: string,
  messages: readonly GmailMessageRaw[],
  contentWithheld: Unretrievable | undefined,
): Entity<GmailThreadRaw> {
  // Both ordinary and addressed readers check the rendered set is nonempty.
  const first = messages[0] as GmailMessageRaw;
  const last = messages[messages.length - 1] as GmailMessageRaw;
  const subject = first.subject ?? GMAIL_NO_SUBJECT;

  const raw: GmailThreadRaw = {
    threadId,
    contentWithheld,
    mailbox,
    receivedAt: first.internalDate,
    lastMessageAt: last.internalDate,
    subject,
    messages,
  };

  return {
    stableId: providerObjectId(threadId),
    sourceType: GMAIL_SOURCE_TYPE,
    title: subject,
    kind: GMAIL_THREAD_KIND,
    contentAt: raw.receivedAt,
    breadcrumbs: [],
    sourceUrl: `https://mail.google.com/mail/u/${mailbox}/#all/${threadId}`,
    body: undefined,
    raw,
  };
}

/**
 * Thrown when a read needs the Connection's mailbox address and the column is null. **Read-wide on
 * purpose**: it is raised outside `ObjectReadFailure`, so `classifyGmailError` answers `fatal` and
 * the read stops instead of filing one skip per thread.
 */
export class GmailMailboxUnknown extends Error {
  constructor(connectionId: string) {
    super(
      `connection ${connectionId} has no provider account id, so this read cannot say which mailbox it is ` +
        "reading — a Gmail path is rooted at gmail/<address>/ and a read may not invent one",
    );
    this.name = "GmailMailboxUnknown";
  }
}

/**
 * Thrown when a fetched thread turns out to hold no message the corpus law renders — the race where
 * every message of a thread is trashed between the listing that named it and the fetch.
 *
 * ⚠ **It classifies `fatal` today, which is louder than it should be, and that is a considered
 * trade rather than an oversight.** The honest outcome is `itemGone` — the object has left this
 * corpus, and its Manifest row *should* go — but `classifyGmailError` places a `404` by call site
 * and has no arm for a plugin-raised error, so every synthetic throw from this file lands on `fatal`
 * (Drive's `DriveTabGone` has exactly the same property). What that costs is one failed read in a
 * race window of seconds; what it buys is that nothing here can quietly invent a skip. It is
 * self-healing on the next pulse, and by construction rather than by luck: **the trashing is itself
 * the mailbox event that moved `historyId`**, so the quiescence token cannot suppress the next
 * census, which simply does not name the thread. The cheap upgrade, if the race is ever observed, is
 * one classifier arm — not a change here.
 */
export class GmailThreadOutsideTheCorpus extends Error {
  constructor(threadId: string) {
    super(
      `the Gmail thread ${threadId} holds no message this Source renders — every message is spam, trashed or an ` +
        "unsent draft, so it is not an object",
    );
    this.name = "GmailThreadOutsideTheCorpus";
  }
}

/** Thrown when a message carries no usable `internalDate`. See `messageRawOf` for why it is not a default. */
export class GmailMessageUndated extends Error {
  constructor(messageId: string) {
    super(`the Gmail message ${messageId} carries no usable internalDate, so its thread cannot be dated`);
    this.name = "GmailMessageUndated";
  }
}

/**
 * **The slot: two methods, `census` and `fetchObject`** — because the declaration is
 * `{ kind: "census" }`, there is no `enumerate` and the type refuses one [`source-plugin.ts`,
 * `CensusExtractor`].
 *
 * Neither method branches on `context.mode` beyond the one place the quiescence test requires it: a
 * census read is the same read whatever the runtime calls the mode, and an Extractor that
 * second-guessed the runtime would be the place the two could disagree. The `endpoints` parameter is
 * what makes this Source drivable without a live account — a read path that has never executed is
 * the thing this build refuses to ship — and `gmail.ts` derives `apiHosts` and the budget key from
 * the same value, so the transport's allowlist and the quota bucket cannot be pointed at two places.
 */
export function gmailExtractor(endpoints: GmailEndpoints, converter?: Converter): CensusExtractor<GmailConfig, GmailRaw> {
  return {
    verifyFileExclusion: (observation, facts) => {
      const proof = observation.proof as { kind?: unknown; messageId?: unknown; partId?: unknown } | undefined;
      if (proof?.kind !== "gmail-attachment" || typeof proof.messageId !== "string" || typeof proof.partId !== "string") return false;
      try {
        const address = gmailAttachmentAddress(proof.messageId, proof.partId);
        const proved = new Set(provedGmailExclusionArtifacts(proof.messageId, proof.partId, facts).map(ref => `${ref.kind}\n${ref.sourceObjectId}`));
        return observation.file.sourceObjectId === address && observation.artifacts.length === proved.size &&
          observation.artifacts.every(ref => proved.has(`${ref.kind}\n${ref.sourceObjectId}`));
      } catch { return false; }
    },
    census: (session: SourceSession, context: ExtractorContext<GmailConfig>) =>
      new GmailRead(session, endpoints, context, converter).census(),

    fetchParent: (session, context, parent) => new GmailRead(session, endpoints, context, converter).parent(parent),

    fetchObject: (session: SourceSession, context: ExtractorContext<GmailConfig>, ref: ObjectRef) =>
      new GmailRead(session, endpoints, context, converter).one(ref),
  };
}

/** Saved count/key digests certify a complete historical group independently of today's descriptor. */
function provedGmailExclusionArtifacts(messageId: string, partId: string, facts: readonly ManifestRelatedFile[]): ObjectRef[] {
  const artifacts: ObjectRef[] = [{ sourceObjectId: gmailAttachmentAddress(messageId, partId), kind: "uploaded_file" }];
  const groups = new Map<string, { ref: ObjectRef; key: string }[]>();
  for (const fact of facts) {
    let decoded;
    try { decoded = parseGmailAttachmentAddress(fact.sourceObjectId, fact.kind); } catch { continue; }
    if (fact.kind !== "spreadsheet_tab" || decoded.messageId !== messageId || decoded.partId !== partId || decoded.key === undefined || !fact.sourceVersion) continue;
    const group = groups.get(fact.sourceVersion) ?? [];
    group.push({ ref: { sourceObjectId: fact.sourceObjectId, kind: fact.kind }, key: decoded.key });
    groups.set(fact.sourceVersion, group);
  }
  for (const [version, group] of groups) {
    const match = /^gmail-files-v[12]:[A-Za-z0-9_-]{43}:([1-9][0-9]{0,3}):([A-Za-z0-9_-]{43})$/.exec(version);
    if (match && Number(match[1]) <= 1024 && Number(match[1]) === group.length && new Set(group.map(row => row.key)).size === group.length &&
        gmailKeyDigest(group.map(row => row.key)) === match[2]) artifacts.push(...group.map(row => row.ref));
  }
  return artifacts;
}

function excludedAttachmentMetadata(attachment: GmailAttachment): GmailMessageRaw["attachments"][number] {
  return { filename: attachment.filename, mimeType: attachment.mimeType, sizeBytes: attachment.body.size ?? 0,
    pendingReason: "not exported: format excluded" };
}

/** Immutable descriptor version; retrieval handles and the parent digest deliberately stay out. */
export function gmailAttachmentVersion(attachment: GmailAttachment): string {
  const response = fileMedia(attachment.contentType);
  const revised = !attachment.legacy && (attachment.extension || response.invalid ||
    response.media && response.media !== "application/octet-stream" && response.media !== attachment.mimeType);
  return `${revised ? "gmail-files-v2" : "gmail-files-v1"}:${createHash("sha256").update(JSON.stringify([
    attachment.messageId, attachment.partId, attachment.mimeType, attachment.filename, attachment.body.size,
    ...(revised ? [attachment.mime, attachment.contentType] : []),
  ])).digest("base64url")}`;
}
function gmailKeyDigest(keys: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...keys].sort())).digest("base64url");
}
function attachmentPath(raw: Omit<GmailAttachmentRaw, "content">): string {
  const placement = gmailAttachmentVaultPath(raw);
  return [...placement.segments.slice(0, -1).map(sanitiseSegment), gmailAttachmentLeaf(raw)].join("/");
}
function completeGmailBook(facts: readonly ManifestRelatedFile[], descriptorVersion: string, raw: Omit<GmailAttachmentRaw, "content">): readonly ManifestRelatedFile[] | undefined {
  const sheets = facts.filter((fact) => fact.kind === "spreadsheet_tab");
  const root = gmailAttachmentVaultPath(raw).segments.slice(0, -1).map(sanitiseSegment).join("/") + "/";
  if (!sheets.length || sheets.some((fact) => fact.contentHash === null || fact.unretrievableCode !== null || !fact.sourceVersion ||
    !fact.path.startsWith(root) || fact.path.slice(root.length).includes("/") || !fact.path.endsWith(`__${stableIdToken(fact.sourceObjectId)}.csv`))) return undefined;
  const keys = sheets.map((fact) => parseGmailAttachmentAddress(fact.sourceObjectId, fact.kind).key!);
  const expected = `${descriptorVersion}:${sheets.length}:${gmailKeyDigest(keys)}`;
  return sheets.every((fact) => fact.sourceVersion === expected) ? sheets : undefined;
}
function gmailAttachmentEntity(raw: GmailAttachmentRaw, contentAt: Date): Entity<GmailRaw> {
  const placement = gmailAttachmentVaultPath(raw);
  return { stableId: providerObjectId(placement.sourceObjectId), sourceType: GMAIL_SOURCE_TYPE, kind: placement.kind,
    title: raw.filename, contentAt, breadcrumbs: [], sourceUrl: undefined, body: undefined, raw };
}
