import { normalizeGmailEntity } from "../src/modules/ingestion/sources/gmail/normalizer.js";
import { commonFileContract } from "./support/common-file-contract.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { gmailSource } from "../src/modules/ingestion/sources/gmail/gmail.js";
import type { CensusEntry, CensusExtractor, ExtractorContext } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { GMAIL_SOURCE_TYPE, type GmailConfig, gmailConfigSchema } from "../src/modules/ingestion/sources/gmail/config.js";
import { GmailLabelGone, classifyGmailError } from "../src/modules/ingestion/sources/gmail/errors.js";
import {
  GmailMailboxUnknown,
  gmailExtractor,
  gmailThreadVersion,
} from "../src/modules/ingestion/sources/gmail/extractor.js";
import { GMAIL_THREAD_KIND, type GmailThreadRaw } from "../src/modules/ingestion/sources/gmail/raw.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { GMAIL_QUOTA_403_MESSAGE, type FakeGmail, startFakeGmail } from "./support/fake-gmail.js";

/**
 * **The Gmail read path — the census walk and the body fetch — driven against a fake mailbox.**
 *
 * The Extractor is constructed **directly** rather than through `SourceRuntime`, and that is now a
 * choice rather than a necessity: `gmail.ts` exists, the plugin is registered, and
 * `gmail-source.test.ts` drives the registered Source end to end through the runtime. The two files
 * split on purpose — this one owns the questions that are the *Extractor's* and would be answered
 * only indirectly through a read: which calls the walk makes and in which order, what a page boundary
 * does to a digest, what a decline returns, and what one thread's `Entity` holds field by field. The
 * **version diff**, the deletion permit and the body pass are the runtime's, and they are proved next
 * door against the registered plugin.
 *
 * What is real here is everything below the port: the real `FetchHttpTransport` with its host
 * allowlist and its 32 MiB streaming ceiling, the real classifier, the real `GmailApi`, and a fake
 * whose `historyId` moves when and only when the mailbox does.
 *
 * ⚠ Read `support/fake-gmail.ts`'s header for what a fake mailbox can and cannot prove. The two
 * properties this file leans on hardest are its two deliberate cruelties.
 */

const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000d31f";
const MAILBOX = "person@example.test";

let gmail: FakeGmail;
let extractor: ReturnType<typeof gmailExtractor>;
let selection: string[];

beforeEach(async () => {
  gmail = await startFakeGmail();
  extractor = gmailExtractor(gmail.endpoints);
  selection = [];
  seedMailbox();
});

afterEach(async () => {
  await gmail?.close();
});

/**
 * The mailbox every test starts from: two threads that are objects, one that is spam and one in the
 * bin — and the two exclusions are seeded as ordinary labels because that is what they are at Google.
 */
function seedMailbox(): void {
  gmail.deliver({ id: "m-1", threadId: "t-alpha", from: "ann@example.test", to: MAILBOX, subject: "Q3 plan", text: "the plan\n" });
  gmail.deliver({ id: "m-2", threadId: "t-alpha", from: MAILBOX, to: "ann@example.test", subject: "Re: Q3 plan", text: "agreed\n" });
  // ⚠ HTML and no `text/plain` — the ordinary marketing mail, and the only case that has no plain
  // alternative anywhere in the Gmail API. A fixture that always set `text` would hide the arm.
  gmail.deliver({
    id: "m-3",
    threadId: "t-beta",
    labelIds: ["INBOX", "CATEGORY_PROMOTIONS"],
    from: "news@example.test",
    subject: "Sale",
    html: "<p>50% off</p>",
  });
  gmail.deliver({ id: "m-spam", threadId: "t-spam", labelIds: ["SPAM"], from: "bad@example.test", subject: "You won" });
  gmail.deliver({ id: "m-binned", threadId: "t-binned", labelIds: ["TRASH"], from: "old@example.test", subject: "Old" });
}

function session(options: { readonly signal?: AbortSignal; readonly maxResponseBytes?: number } = {}): RuntimeSourceSession {
  return new RuntimeSourceSession({
    sourceType: GMAIL_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: options.signal ?? new AbortController().signal,
    http: new FetchHttpTransport({
      allowedHosts: [gmail.host],
      authorize: tokenAuthorizer(gmailSource.authKind, "an-access-token"),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
    }),
  });
}

function context(overrides: Partial<ExtractorContext<GmailConfig>> = {}): ExtractorContext<GmailConfig> {
  return {
    config: gmailConfigSchema.parse({ selection }),
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: null,
    mode: "full",
    providerAccountId: MAILBOX,
    ...overrides,
  };
}

/** Drains one census. `undefined` is the decline and is never confused with an empty walk. */
async function runCensus(
  overrides: Partial<ExtractorContext<GmailConfig>> = {},
  options: { readonly signal?: AbortSignal } = {},
): Promise<{ readonly entries: CensusEntry[] | undefined; readonly session: RuntimeSourceSession }> {
  const opened = session(options);
  const walk = await extractor.census(opened, context(overrides));
  if (walk === undefined) return { entries: undefined, session: opened };
  const entries: CensusEntry[] = [];
  for await (const entry of walk) entries.push(entry);
  return { entries, session: opened };
}

const named = (entries: readonly CensusEntry[]): string[] => entries.map((entry) => entry.sourceObjectId).sort();

const versionOf = (entries: readonly CensusEntry[], threadId: string): string | undefined =>
  entries.find((entry) => entry.sourceObjectId === threadId)?.version;

const fetchThread = (threadId: string, options: { readonly maxResponseBytes?: number } = {}) =>
  extractor.fetchObject(session(options), context(), { sourceObjectId: threadId, kind: GMAIL_THREAD_KIND }) as Promise<import("../src/modules/ingestion/entity.js").Entity<GmailThreadRaw>>;

describe("the census walk", () => {
  it("names every thread of the corpus, and nothing that is spam, in the bin, or an unsent draft", async () => {
    const { entries } = await runCensus();

    expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta"]);
    expect(entries?.every((entry) => entry.kind === GMAIL_THREAD_KIND)).toBe(true);
  });

  it("computes a thread's version over its whole message set, even though a listing interleaves threads", async () => {
    // ⚠ **The buffer-then-emit requirement, made observable**. `messages.list` is
    // newest-first *by message*, so with a reply on `t-alpha` the mailbox lists m-4, m-3 (t-beta),
    // m-2, m-1 — and `t-alpha`'s three ids are not contiguous. One page at a time, so a Extractor
    // that emitted a thread as its last page arrived would name it with a fraction of its ids.
    gmail.pageSize = 1;
    gmail.deliver({ id: "m-4", threadId: "t-alpha", from: "ann@example.test", subject: "Re: Q3 plan", text: "one more thing\n" });

    const { entries } = await runCensus();

    expect(versionOf(entries ?? [], "t-alpha")).toBe(gmailThreadVersion(["m-1", "m-2", "m-4"]));
    expect(versionOf(entries ?? [], "t-beta")).toBe(gmailThreadVersion(["m-3"]));
  });

  it("moves exactly one thread's version when a reply arrives", async () => {
    const before = (await runCensus()).entries ?? [];
    gmail.deliver({ id: "m-4", threadId: "t-alpha", from: "ann@example.test", subject: "Re: Q3 plan", text: "one more\n" });
    const after = (await runCensus()).entries ?? [];

    expect(versionOf(after, "t-alpha")).not.toBe(versionOf(before, "t-alpha"));
    expect(versionOf(after, "t-beta")).toBe(versionOf(before, "t-beta"));
  });

  it("does not move a version when a label changes, because a relabelling moves no message", async () => {
    const before = (await runCensus()).entries ?? [];
    gmail.relabel("m-1", { add: ["STARRED", "IMPORTANT"], remove: ["INBOX"] });
    const after = (await runCensus()).entries ?? [];

    expect(after).toEqual(before);
  });

  it("writes includeSpamTrash out explicitly and sends no q anywhere", async () => {
    await runCensus();

    const listings = gmail.requests.filter((request) => request.includes("/messages"));
    expect(listings.length).toBeGreaterThan(0);
    expect(listings.every((request) => request.includes("includeSpamTrash=false"))).toBe(true);
    expect(gmail.requests.some((request) => request.includes("q="))).toBe(false);
    // The census took all four of the cursor's jobs, so there is no change feed to poll.
    expect(gmail.requests.some((request) => request.includes("/history"))).toBe(false);
  });
});

describe("excluding draft messages", () => {
  it("does not move a thread's digest while a reply is only a draft", async () => {
    const before = (await runCensus()).entries ?? [];
    gmail.saveDraft("d-1", { id: "m-draft", threadId: "t-alpha", from: MAILBOX, subject: "Re: Q3 plan", text: "half writ" });
    const after = (await runCensus()).entries ?? [];

    // The draft *is* in `messages.list` — Gmail cannot exclude `DRAFT` — and `drafts.list` is what
    // takes it back out. Without the subtraction every autosave would re-fetch the thread for 40
    // units and re-upsert a byte-identical file.
    expect(versionOf(after, "t-alpha")).toBe(versionOf(before, "t-alpha"));
  });

  it("moves the digest when the draft is sent, even though sending keeps the message id", async () => {
    gmail.saveDraft("d-1", { id: "m-draft", threadId: "t-alpha", from: MAILBOX, subject: "Re: Q3 plan", text: "sent now" });
    const before = (await runCensus()).entries ?? [];

    gmail.sendDraft("d-1");
    const after = (await runCensus()).entries ?? [];

    // ⚠ **This is the hard direction.** `sendDraft` keeps `m-draft`'s id, so `messages.list` answers
    // the identical set before and after — a digest built from that listing alone would not move,
    // and the thread's file would never render the reply, for ever, with no read able to repair it.
    // The digest moves because the id left `drafts.list`.
    expect(versionOf(after, "t-alpha")).not.toBe(versionOf(before, "t-alpha"));
    expect(versionOf(after, "t-alpha")).toBe(gmailThreadVersion(["m-1", "m-2", "m-draft"]));
  });

  it("never names a thread that is nothing but an abandoned compose", async () => {
    gmail.saveDraft("d-2", { id: "m-lonely", threadId: "t-compose", from: MAILBOX, subject: "(unfinished)", text: "..." });

    const { entries } = await runCensus();

    // Not merely dropped at fetch: a thread with no Manifest row stores no `source_version`, so a
    // census that named it would re-fetch it for 40 units on every read for ever.
    expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta"]);
  });
});

describe("the quiescence token", () => {
  it.each([false, true])("censuses without recording a token when historyId is absent (stored cursor: %s)", async (stored) => {
    gmail.omitHistoryId = true;
    const { entries, session: opened } = await runCensus({ mode: "incremental", cursor: stored ? `gmail-renderer-v3:${gmail.historyId}` : undefined });

    expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta"]);
    expect(opened.recordedCursor.recorded).toBe(false);
  });

  it("revisits a legacy raw history token even when the mailbox has not changed", async () => {
    const { entries, session: opened } = await runCensus({ mode: "incremental", cursor: gmail.historyId });

    expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta"]);
    expect(opened.recordedCursor.cursor).toBe(`gmail-renderer-v3:${gmail.historyId}`);
    expect(versionOf(entries ?? [], "t-alpha")).toBe("gmail-renderer-v3:QiH10Ewm0A-HY50-F4T5HjYKperN5EaJrLfaQNZC4xk");
  });

  it("declines — one call, no listing, no census — when the stored token still equals the mailbox's", async () => {
    const { entries, session: opened } = await runCensus({ mode: "incremental", cursor: `gmail-renderer-v3:${gmail.historyId}` });

    // ⚠ `undefined` and **never** an empty iterator: an iterator that yields nothing ends on its own
    // terms, which is a *complete census over an empty corpus* — the deletion permit granted over
    // nothing [`CensusExtractor`].
    expect(entries).toBeUndefined();
    expect(gmail.requests).toEqual(["/gmail/v1/users/me/profile"]);
    expect(opened.recordedCursor.recorded).toBe(false);
  });

  it("censuses when the mailbox has moved, and records the new token once, before the first page", async () => {
    const stale = `gmail-renderer-v3:${gmail.historyId}`;
    gmail.deliver({ id: "m-4", threadId: "t-gamma", from: "ann@example.test", subject: "New", text: "hello" });

    const { entries, session: opened } = await runCensus({ mode: "incremental", cursor: stale });

    expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta", "t-gamma"]);
    expect(opened.recordedCursor.cursor).toBe(`gmail-renderer-v3:${gmail.historyId}`);
    // Captured **before** the walk rather than after it: mail arriving during the walk would
    // otherwise be certified by a token that skips it, which is the prototype's scar exactly.
    const profileAt = gmail.requests.findIndex((request) => request.includes("/profile"));
    const firstListingAt = gmail.requests.findIndex((request) => request.includes("/messages"));
    expect(profileAt).toBeLessThan(firstListingAt);
  });

  it("ignores the token in full mode, which is what makes a narrowed selection enforceable", async () => {
    // A narrowing changes nothing in the mailbox, so the token would suppress the very census that
    // has to enforce it. `force_full_next_read` is what puts the read in full mode.
    const { entries } = await runCensus({ mode: "full", cursor: `gmail-renderer-v3:${gmail.historyId}` });

    expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta"]);
  });
});

describe("the selection", () => {
  it("intersects the corpus with the labels a person picked, and takes the digest from neither", async () => {
    gmail.addLabel({ id: "Label_work", name: "Work" });
    gmail.relabel("m-1", { add: ["Label_work"] });
    selection = ["Label_work"];

    const { entries } = await runCensus();

    expect(named(entries ?? [])).toEqual(["t-alpha"]);
    // ⚠ The membership listing carries `m-1` alone, and the version still covers the whole thread.
    // A digest taken from the filtered listing would leave a reply carrying none of the selected
    // labels invisible, and the mailbox would go stale one conversation at a time.
    expect(versionOf(entries ?? [], "t-alpha")).toBe(gmailThreadVersion(["m-1", "m-2"]));
  });

  it("unions across labels, because labelIds matches all of the ids given and cannot express any", async () => {
    gmail.addLabel({ id: "Label_work", name: "Work" });
    gmail.addLabel({ id: "Label_news", name: "News" });
    gmail.relabel("m-1", { add: ["Label_work"] });
    gmail.relabel("m-3", { add: ["Label_news"] });
    selection = ["Label_work", "Label_news"];

    const { entries } = await runCensus();

    expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta"]);
    const membership = gmail.requests.filter((request) => request.includes("labelIds="));
    expect(membership.some((request) => request.includes("labelIds=Label_work"))).toBe(true);
    expect(membership.some((request) => request.includes("labelIds=Label_news"))).toBe(true);
    // One call per label, never one call listing both: `labelIds[]` is an intersection at Google.
    expect(membership.every((request) => request.split("labelIds=").length === 2)).toBe(true);
  });

  it("makes no membership call at all when the selection is empty", async () => {
    await runCensus();

    expect(gmail.requests.some((request) => request.includes("labelIds="))).toBe(false);
    // ⚠ And no `labels.list` either: with nothing selected there is no membership to establish, so
    // the existence check below is not a call every read pays [`#requireEverySelectedLabel`].
    expect(gmail.requests.some((request) => request.includes("/labels"))).toBe(false);
  });

  it("⚠⚠ produces no census at all when a selected label has been deleted at Google", async () => {
    // **The wrong-deletion path nothing else in this file closes.** `messages.list?labelIds=<gone>`
    // may answer `200` with zero messages rather than an error — nothing in Gmail's documentation
    // promises otherwise and no offline test can settle it — and then the intersection is empty, the
    // iterator ends on its own terms, the census is *complete over an empty corpus*, the deletion
    // permit is earned, and **every thread of the Connection leaves the Manifest and every Device**.
    //
    // So the census does not bet on the provider: `labels.list` costs 1 unit and settles it before
    // membership is walked at all, which is §3c rule 1 in its own words — a walk that cannot
    // establish membership must produce no census, because a complete walk over a subset is the
    // *deletes wrongly* direction.
    gmail.addLabel({ id: "Label_work", name: "Work" });
    gmail.relabel("m-1", { add: ["Label_work"] });
    selection = ["Label_work"];
    expect(named((await runCensus()).entries ?? [])).toEqual(["t-alpha"]);

    const marker = gmail.requests.length;
    gmail.removeLabel("Label_work");

    const entries: CensusEntry[] = [];
    const walk = await extractor.census(session(), context());
    const thrown = await (async () => {
      try {
        for await (const entry of walk ?? []) entries.push(entry);
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    // Not one entry, so `#censusOnce` never sets `census` and reconciliation is handed no kept set.
    expect(entries).toEqual([]);
    // ⚠ **Reported, not silently dropped**  — the same answer the browse
    // route gives for the same id, and the reason names the label a person has to go and fix.
    expect(classifyGmailError(thrown)).toMatchObject({ kind: "itemGone" });
    expect(thrown).toBeInstanceOf(GmailLabelGone);
    expect((thrown as Error).message).toContain("Label_work");
    // And it is settled **before** the mailbox is walked, so a stale selection costs one 1-unit call
    // rather than the ~8 000 declared units of a full listing pass.
    const spent = gmail.requests.slice(marker);
    expect(spent.filter((request) => request.includes("/messages"))).toEqual([]);
    expect(spent.some((request) => request.includes("/labels"))).toBe(true);
  });

  it("finds a selected label that only appears on a later page of labels.list", async () => {
    // Gmail documents no pagination for `labels.list`, so the drain is a guard rather than a path —
    // but a guard that stopped at page one would call a label gone and fail every read of a Vault
    // that had done nothing wrong. `fake-gmail` pages it on request precisely so this line executes.
    gmail.addLabel({ id: "Label_work", name: "Work" });
    gmail.relabel("m-1", { add: ["Label_work"] });
    gmail.labelsPageSize = 2;
    selection = ["Label_work"];

    expect(named((await runCensus()).entries ?? [])).toEqual(["t-alpha"]);
  });
});

describe("the three failure rules — the difference between a refusal and a wrong deletion", () => {
  it("produces no census when a listing after the digest walk fails, rather than a census of a prefix", async () => {
    // ⚠ **Rule 1**, driven through `drafts.list` because it is the one listing `fake-gmail`'s
    // path-matching failure queue can single out *after* the unfiltered walk has completed — the
    // membership walk shares `/messages` with the digest walk, and a queued failure is served to the
    // first request that matches. The property is the same one and the code path is literally the
    // same generator: steps 4–6 emit nothing until every page of every listing has landed, so a
    // complete walk plus one failed listing is **absent**, never a shorter census.
    gmail.failNext({ status: 500, reason: "backendError", whenPathContains: "/drafts" });

    const entries: CensusEntry[] = [];
    const walk = await extractor.census(session(), context());
    await expect(
      (async () => {
        for await (const entry of walk ?? []) entries.push(entry);
      })(),
    ).rejects.toThrow();

    expect(gmail.requests.some((request) => request.includes("/messages"))).toBe(true);
    // A complete unfiltered walk, and **not one entry emitted**. An iterator that had yielded
    // `t-alpha` and then thrown would be a census over a prefix if anything ever consumed it.
    expect(entries).toEqual([]);
  });

  it("produces no census when a membership listing fails", async () => {
    gmail.addLabel({ id: "Label_work", name: "Work" });
    gmail.relabel("m-1", { add: ["Label_work"] });
    selection = ["Label_work"];
    gmail.failNext({ status: 500, reason: "backendError", whenPathContains: "/messages" });

    const entries: CensusEntry[] = [];
    const walk = await extractor.census(session(), context());
    await expect(
      (async () => {
        for await (const entry of walk ?? []) entries.push(entry);
      })(),
    ).rejects.toThrow();

    expect(entries).toEqual([]);
  });

  it("throws on an aborted walk rather than returning short", async () => {
    // ⚠ **Rule 2.** Drive's crawl may `return` on an aborted signal because `EnumerationEnding`
    // catches a truncated walk; a census's truncation is caught by **absence**, and a census that
    // returned short would be indistinguishable from one that walked the whole mailbox — so the
    // runtime would hand the deletion permit to a kept set missing every thread past this page.
    const controller = new AbortController();
    const walk = await extractor.census(session({ signal: controller.signal }), context());
    controller.abort();

    const entries: CensusEntry[] = [];
    await expect(
      (async () => {
        for await (const entry of walk ?? []) entries.push(entry);
      })(),
    ).rejects.toThrow(/cancelled/);
    expect(entries).toEqual([]);
  });

  it("reaches throttled for the production quota 403, which carries no errors[] at all", async () => {
    gmail.failNext({ status: 403, message: GMAIL_QUOTA_403_MESSAGE, whenPathContains: "/messages" });

    const walk = await extractor.census(session(), context());
    const thrown = await (async () => {
      try {
        for await (const _entry of walk ?? []) void _entry;
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    // The whole defect this classifier exists for: a matcher keyed on `error.errors[0].reason` would
    // call this `fatal` and end every read of the Connection.
    expect(classifyGmailError(thrown).kind).toBe("throttled");
  });

  it("fails the read rather than inventing a path when the Connection has no mailbox address", async () => {
    await expect(extractor.census(session(), context({ providerAccountId: undefined }))).rejects.toThrow(GmailMailboxUnknown);
    await expect(
      extractor.fetchObject(session(), context({ providerAccountId: undefined }), {
        sourceObjectId: "t-alpha",
        kind: GMAIL_THREAD_KIND,
      }),
    ).rejects.toThrow(GmailMailboxUnknown);
    // Not one call spent: an address the read cannot name is not a listing worth 8 000 units.
    expect(gmail.requests).toEqual([]);
  });
});

describe("fetching one thread", () => {
  it("builds the Entity from the rendered messages alone", async () => {
    const entity = await fetchThread("t-alpha");

    expect(entity.stableId).toBe("t-alpha");
    expect(entity.sourceType).toBe(GMAIL_SOURCE_TYPE);
    expect(entity.kind).toBe(GMAIL_THREAD_KIND);
    expect(entity.title).toBe("Q3 plan");
    // ⚠ `[]`, always. Labels are a set and `breadcrumbs` is a chain; Gmail is the first Source that
    // uses the field by declining it.
    expect(entity.breadcrumbs).toEqual([]);
    // ⚠ `undefined`. A thread is a composition of N bodies, not one, so rendering into `body` would
    // put the Normalizer's job in the Extractor.
    expect(entity.body).toBeUndefined();
    expect(entity.sourceUrl).toBe(`https://mail.google.com/mail/u/${MAILBOX}/#all/t-alpha`);
    expect(entity.contentAt).toEqual(entity.raw.receivedAt);

    expect(entity.raw.mailbox).toBe(MAILBOX);
    expect(entity.raw.subject).toBe("Q3 plan");
    expect(entity.raw.messages.map((message) => message.messageId)).toEqual(["m-1", "m-2"]);
    expect(entity.raw.receivedAt).toEqual(entity.raw.messages[0]?.internalDate);
    expect(entity.raw.lastMessageAt).toEqual(entity.raw.messages[1]?.internalDate);
    expect(entity.raw.contentWithheld).toBeUndefined();
  });

  it("sorts by internalDate rather than trusting the order the thread arrived in", async () => {
    // Gmail documents **no** order for a thread's `messages`, and `receivedAt`, the `<yyyy>/<mm>`
    // bucket and the leaf all anchor on the ends of this array.
    gmail.threadMessagesNewestFirst = true;

    const entity = await fetchThread("t-alpha");

    expect(entity.raw.messages.map((message) => message.messageId)).toEqual(["m-1", "m-2"]);
    expect(entity.raw.receivedAt.getTime()).toBeLessThan(entity.raw.lastMessageAt.getTime());
  });

  it("drops a trashed message before the Entity exists, so the date bucket is taken over the rendered set", async () => {
    const before = await fetchThread("t-alpha");
    gmail.trash("m-1");
    const after = await fetchThread("t-alpha");

    expect(after.raw.messages.map((message) => message.messageId)).toEqual(["m-2"]);
    // Trashing the oldest
    // message of a thread moves its file. and the digest moves with it, which is the point.
    expect(after.raw.receivedAt.getTime()).toBeGreaterThan(before.raw.receivedAt.getTime());
    expect(after.raw.subject).toBe("Re: Q3 plan");
  });

  it("does not render an unsent draft, and renders it the moment it is sent", async () => {
    gmail.saveDraft("d-1", { id: "m-draft", threadId: "t-alpha", from: MAILBOX, subject: "Re: Q3 plan", text: "words" });

    const drafted = await fetchThread("t-alpha");
    expect(drafted.raw.messages.map((message) => message.messageId)).toEqual(["m-1", "m-2"]);

    gmail.sendDraft("d-1");
    const sent = await fetchThread("t-alpha");
    expect(sent.raw.messages.map((message) => message.messageId)).toEqual(["m-1", "m-2", "m-draft"]);
  });

  it("reads headers verbatim and decodes each body once, keeping HTML as HTML", async () => {
    const alpha = await fetchThread("t-alpha");
    expect(alpha.raw.messages[0]?.from).toBe("ann@example.test");
    expect(alpha.raw.messages[0]?.to).toBe(MAILBOX);
    expect(alpha.raw.messages[0]?.cc).toBeUndefined();
    expect(alpha.raw.messages[0]?.body).toEqual({ kind: "text", text: "the plan\n" });

    // No converter: a message with no `text/plain` alternative has only HTML to give, and saying
    // which of the two we hold is the Normalizer's business rather than a fact to lose here.
    const beta = await fetchThread("t-beta");
    expect(beta.raw.messages[0]?.body).toEqual({ kind: "html", html: "<p>50% off</p>" });
  });

  it("prefers text/plain when a message carries both, and answers empty when it carries neither", async () => {
    gmail.deliver({ id: "m-both", threadId: "t-both", from: "ann@example.test", subject: "Both", text: "plain", html: "<b>rich</b>" });
    gmail.deliver({ id: "m-void", threadId: "t-void", from: "ann@example.test", subject: "Nothing" });

    expect((await fetchThread("t-both")).raw.messages[0]?.body).toEqual({ kind: "text", text: "plain" });
    // A real state with its own arm: *this message is empty* and *we did not read this message*
    // were the prototype's two indistinguishable fallbacks.
    expect((await fetchThread("t-void")).raw.messages[0]?.body).toEqual({ kind: "empty" });
  });

  it("names attachments and fetches none of them", async () => {
    gmail.deliver({
      id: "m-att",
      threadId: "t-att",
      from: "ann@example.test",
      subject: "Renewal",
      text: "see attached",
      attachments: [{ filename: "Renewal-Q3.pdf", mimeType: "application/pdf", sizeBytes: 91_234 }],
    });

    const entity = await fetchThread("t-att");

    expect(entity.raw.messages[0]?.attachments).toEqual([
      { filename: "Renewal-Q3.pdf", mimeType: "application/pdf", sizeBytes: 91_234, pendingReason: "waiting for attachment discovery" },
    ]);
    // Cold parent Prepare lists pending candidates without downloading or converting them.
    expect(gmail.requests.some((request) => request.includes("/attachments/"))).toBe(false);
    // The attachment part must not be mistaken for the body.
    expect(entity.raw.messages[0]?.body).toEqual({ kind: "text", text: "see attached" });
  });

  it("renders the fixed constant when the first rendered message carries no Subject", async () => {
    gmail.deliver({ id: "m-anon", threadId: "t-anon", from: "ann@example.test", text: "no subject here" });

    const entity = await fetchThread("t-anon");

    expect(entity.raw.subject).toBe("(no subject)");
    expect(entity.title).toBe("(no subject)");
  });
});

describe("an oversized thread", () => {
  it("yields a named, bodiless object instead of re-attempting a 32 MiB transfer on every pulse", async () => {
    // The transport's own ceiling is lowered for this test so the fake produces a few hundred
    // kilobytes instead of 32 MiB. What fires is the identical code path: the **transport's**
    // streaming limit, thrown as `ResponseTooLarge` while reading, exactly as it would from Google.
    const ceiling = 64 * 1024;
    gmail.oversizeBytes = ceiling * 3;
    gmail.oversizeThread("t-alpha");

    const entity = await fetchThread("t-alpha", { maxResponseBytes: ceiling });

    // ⚠ A **real path-bearing identity**, which is the whole of finding 4: Gmail cannot name an
    // oversized thread from the response that just failed, so without the `format=metadata`
    // re-request there is no row, no stored `source_version`, and the 32 MiB fetch repeats for ever.
    expect(entity.stableId).toBe("t-alpha");
    expect(entity.title).toBe("Q3 plan");
    expect(entity.contentAt).toEqual(entity.raw.receivedAt);
    expect(entity.raw.messages.map((message) => message.messageId)).toEqual(["m-1", "m-2"]);
    expect(entity.raw.contentWithheld?.code).toBe("too_large");
    expect(entity.raw.contentWithheld?.detail).toMatch(/./);
    // Bodiless, and the Normalizer branches on `contentWithheld` rather than on this — an `empty`
    // body means *the provider returned no `text/*` part*, which is not what happened here.
    expect(entity.raw.messages.every((message) => message.body.kind === "empty")).toBe(true);

    const threadCalls = gmail.requests.filter((request) => request.includes("/threads/t-alpha"));
    expect(threadCalls).toHaveLength(2);
    expect(threadCalls[0]).toContain("format=full");
    // The same method at the same URL at the same 40 units  — which is why Gmail's
    // `requestScope` has no metadata place.
    expect(threadCalls[1]).toContain("format=metadata");
  });
});

it("discovers only explicit supported leaves with bounded MIME proof [attachments04]", async () => {
  const { discoverGmailAttachments } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  const leaf = { partId: "1", mimeType: " APPLICATION/PDF ", filename: "same.pdf", headers: [{ name: "content-disposition", value: " ATTACHMENT ; filename=x" }], body: { size: 3, data: "YWJj" } };
  const result = discoverGmailAttachments({ id: "m", threadId: "t", payload: { mimeType: "multipart/mixed", parts: [
    leaf,
    { ...leaf, partId: "2", filename: "", mimeType: "application/pdf" },
    { ...leaf, partId: "3", headers: [] },
    { ...leaf, partId: "4", headers: [{ name: "Content-Disposition", value: "inline" }] },
    { ...leaf, partId: "5", headers: [...leaf.headers, { name: "cOnTeNt-Id", value: "<x>" }] },
    { ...leaf, partId: "7", headers: [{ name: "Content-ID", value: "<x>" }] },
    { ...leaf, partId: "8", headers: [{ name: "Content-Disposition", value: "inline" }, { name: "Content-ID", value: "<x>" }] },
    { ...leaf, partId: "9", headers: [...leaf.headers, ...leaf.headers, { name: "Content-ID", value: "<x>" }] },
    { ...leaf, partId: "10", headers: [...leaf.headers, { name: "Content-Disposition", value: "inline" }, { name: "Content-ID", value: "<x>" }] },
    { mimeType: "multipart/mixed", headers: [{ name: "Content-ID", value: "<container>" }], parts: [leaf] },
    { mimeType: "multipart/related", parts: [leaf] },
    { mimeType: "message/rfc822", parts: [leaf] },
    { mimeType: "multipart/mixed", filename: "attached", parts: [leaf] },
    { ...leaf, partId: "6", mimeType: "text/csv" },
  ] } });
  expect(result.complete).toBe(true);
  expect(result.attachments.map(({ messageId, partId, filename }) => ({ messageId, partId, filename }))).toEqual([
    { messageId: "m", partId: "1", filename: "same.pdf" }, { messageId: "m", partId: "2", filename: "attachment" },
    { messageId: "m", partId: "5", filename: "same.pdf" }, { messageId: "m", partId: "6", filename: "same.pdf" },
  ]);
  expect(discoverGmailAttachments({ id: "m", threadId: "t", payload: { mimeType: "multipart/mixed", parts: [leaf, leaf] } })).toMatchObject({ complete: false, attachments: [] });
});

it("discovers Gmail-sent PDF, DOCX and XLSX attachments carrying Content-ID", async () => {
  const { discoverGmailAttachments } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  // MIME structure captured from a real Gmail-sent message; identifiers and content are omitted.
  const files = [
    { filename: "01_text.pdf", mimeType: "application/pdf", size: 47888 },
    { filename: "04_book.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 5712 },
    { filename: "02_report.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 37303 },
  ];
  const discovery = discoverGmailAttachments({ id: "gmail-message", threadId: "gmail-thread", payload: {
    partId: "", mimeType: "multipart/mixed", parts: [
      { partId: "0", mimeType: "multipart/alternative", parts: [
        { partId: "0.0", mimeType: "text/plain" }, { partId: "0.1", mimeType: "text/html" },
      ] },
      ...files.map((file, index) => ({ ...file, partId: String(index + 1), headers: [
        { name: "Content-Type", value: `${file.mimeType}; name="${file.filename}"` },
        { name: "Content-Disposition", value: `attachment; filename="${file.filename}"` },
        { name: "Content-ID", value: `<file-${index}>` },
      ], body: { size: file.size, attachmentId: `handle-${index}` } })),
    ],
  } });
  expect(discovery.complete).toBe(true);
  expect(discovery.attachments.map(({ filename, shape }) => ({ filename, shape }))).toEqual([
    { filename: "01_text.pdf", shape: "document" },
    { filename: "04_book.xlsx", shape: "book" },
    { filename: "02_report.docx", shape: "document" },
  ]);
});

it("validates attachment bytes strictly before decode/download [attachments04]", async () => {
  const { decodeGmailAttachmentBody, GMAIL_ATTACHMENT_MAX_BYTES } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  for (const data of ["Zg", "Zg=="]) expect(Buffer.from(decodeGmailAttachmentBody({ size: 1, data })).toString()).toBe("f");
  expect(decodeGmailAttachmentBody({ size: 0 })).toHaveLength(0);
  expect(decodeGmailAttachmentBody({ size: 0, data: "" })).toHaveLength(0);
  for (const data of ["Z", "Zh", "Zg=", "Zg===", "Z=g=", "Zg\n", "+w", "/w", ""]) {
    expect(() => decodeGmailAttachmentBody({ size: 1, data })).toThrow();
  }
  for (const size of [undefined, -1, 0.5, "1", NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => decodeGmailAttachmentBody({ size, data: "Zg" } as never)).toThrow();
  }
  expect(() => decodeGmailAttachmentBody({ size: 2, data: "Zg" })).toThrow();
  expect(() => decodeGmailAttachmentBody({ size: 1, data: "Zg" }, 2)).toThrow();
  const capData = Buffer.alloc(GMAIL_ATTACHMENT_MAX_BYTES, 1).toString("base64url");
  expect(decodeGmailAttachmentBody({ size: GMAIL_ATTACHMENT_MAX_BYTES, data: capData })).toHaveLength(GMAIL_ATTACHMENT_MAX_BYTES);
  for (const size of [GMAIL_ATTACHMENT_MAX_BYTES + 1, 24 * 1024 * 1024]) {
    expect(() => decodeGmailAttachmentBody({ size, data: "" })).toThrow(/23 MiB/);
  }
});

it("retrieves distinct same-name attachments via runtime HTTP and really omits projected data [attachments04]", async () => {
  const { GmailApi, gmailMimeFields } = await import("../src/modules/ingestion/sources/gmail/gmail-api.js");
  const { discoverGmailAttachments, loadGmailAttachment } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  gmail.deliver({ id: "m /?", threadId: "t-files", text: "body", attachments: [
    { filename: "same.pdf", mimeType: "application/pdf", sizeBytes: 3, bytes: Buffer.from("one"), attachmentId: "h /?" },
    { filename: "same.pdf", mimeType: "application/pdf", sizeBytes: 3, bytes: Buffer.from("two") },
  ] });
  const api = new GmailApi(session(), gmail.endpoints);
  const wire = await api.getMessage("m /?", gmailMimeFields());
  expect(JSON.stringify(wire)).not.toContain('"data"');
  const found = discoverGmailAttachments(wire).attachments;
  expect(found.map((a) => a.partId)).toEqual(["1", "2"]);
  expect(Buffer.from(await loadGmailAttachment(api, found[0]!)).toString()).toBe("one");
  expect(Buffer.from(await loadGmailAttachment(api, found[1]!)).toString()).toBe("two");
  expect(gmail.requests.some((path) => path.includes("m%20%2F%3F/attachments/h%20%2F%3F"))).toBe(true);
});

it("proves depth32/node4096 boundaries and excludes opaque subtree debt [attachments04]", async () => {
  const { discoverGmailAttachments } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  const leaf = { partId: "", mimeType: "application/pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 0 } };
  const nested = (depth: number) => {
    let payload: import("../src/modules/ingestion/sources/gmail/gmail-api.js").GmailMessagePart = leaf;
    for (let i = 0; i < depth; i++) payload = { mimeType: "multipart/mixed", parts: [payload] };
    return { id: "m", threadId: "t", payload };
  };
  expect(discoverGmailAttachments(nested(32))).toMatchObject({ complete: true, attachments: [{ partId: "" }] });
  expect(discoverGmailAttachments(nested(33))).toMatchObject({ complete: false, attachments: [] });
  expect(discoverGmailAttachments({ ...nested(33), payload: { mimeType: "multipart/related", parts: [nested(33).payload] } }).complete).toBe(true);
  const nodes = (count: number) => ({ id: "m", threadId: "t", payload: { mimeType: "multipart/mixed", parts: Array.from({ length: count - 1 }, () => ({ mimeType: "image/png" })) } });
  expect(discoverGmailAttachments(nodes(4096)).complete).toBe(true);
  expect(discoverGmailAttachments(nodes(4097)).complete).toBe(false);
  for (const payload of [[], { mimeType: "multipart/mixed", parts: [[]] }, { ...leaf, partId: undefined }, { ...leaf, partId: "p".repeat(257) }, { mimeType: "multipart/mixed", parts: "wrong" }, { ...leaf, headers: "wrong" }]) {
    expect(discoverGmailAttachments({ id: "m", threadId: "t", payload } as never).complete).toBe(false);
  }
  expect(discoverGmailAttachments({ ...nested(0), id: "" }).complete).toBe(false);
  expect(discoverGmailAttachments({ ...nested(0), id: "m".repeat(129) }).complete).toBe(false);
});

it("preflights retrieval arms and size before attachment HTTP [attachments04]", async () => {
  const { GmailApi } = await import("../src/modules/ingestion/sources/gmail/gmail-api.js");
  const { loadGmailAttachment, GMAIL_ATTACHMENT_MAX_BYTES } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  const api = new GmailApi(session(), gmail.endpoints);
  const candidate = { messageId: "m", partId: "p", filename: "x.pdf", mimeType: "application/pdf", shape: "document", depth: 0 } as const;
  const before = gmail.requests.length;
  for (const body of [{ size: GMAIL_ATTACHMENT_MAX_BYTES + 1, attachmentId: "h" }, { size: 1, data: "Zg", attachmentId: "h" }, { size: 1, attachmentId: "" }, { size: 1 }, { size: 1, data: 3 }]) {
    await expect(loadGmailAttachment(api, { ...candidate, body } as never)).rejects.toThrow();
  }
  expect(Buffer.from(await loadGmailAttachment(api, { ...candidate, body: { size: 1, data: "Zg" } })).toString()).toBe("f");
  expect(gmail.requests).toHaveLength(before);
});

it("fetches data-only bytes with a narrow projected message and sees siblings [attachments04]", async () => {
  const { GmailApi, gmailMimeFields, gmailInlineDataFields } = await import("../src/modules/ingestion/sources/gmail/gmail-api.js");
  const { discoverGmailAttachments, loadGmailAttachment } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  gmail.deliver({ id: "inline-data", threadId: "t-inline", attachments: [
    { filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 1, body: { size: 1, data: "YQ" } },
    { filename: "b.pdf", mimeType: "application/pdf", sizeBytes: 1, body: { size: 1, data: "Yg" } },
  ] });
  const api = new GmailApi(session(), gmail.endpoints);
  const message = await api.getMessage("inline-data", gmailMimeFields());
  expect(JSON.stringify(message)).not.toContain('"data"');
  const a = discoverGmailAttachments(message, { dataOmitted: true }).attachments[0]!;
  expect(Buffer.from(await loadGmailAttachment(api, a)).toString()).toBe("a");
  const narrow = await api.getMessage("inline-data", gmailInlineDataFields(1));
  expect(narrow.payload?.parts?.map((part) => part.body?.data)).toEqual(["YQ", "Yg"]);
  expect(gmail.requests.filter((url) => url.includes("/attachments/"))).toHaveLength(0);
});

it("projected depth33 sentinel prevents a false leaf and 32 remains eligible [attachments04]", async () => {
  const { GmailApi, gmailMimeFields } = await import("../src/modules/ingestion/sources/gmail/gmail-api.js");
  const { discoverGmailAttachments } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  for (const depth of [32, 33]) {
    let payload: import("../src/modules/ingestion/sources/gmail/gmail-api.js").GmailMessagePart = {
      partId: "p", mimeType: "application/pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 1, data: "Zg" },
    };
    for (let i = 0; i < depth; i++) payload = { partId: String(i), mimeType: "multipart/mixed", parts: [payload] };
    gmail.deliver({ id: `depth-${depth}`, threadId: "deep", payload });
    const projected = await new GmailApi(session(), gmail.endpoints).getMessage(`depth-${depth}`, gmailMimeFields());
    expect(JSON.stringify(projected)).not.toContain('"data"');
    const proof = discoverGmailAttachments(projected, { dataOmitted: true });
    expect(proof.complete).toBe(depth === 32);
    expect(proof.attachments).toHaveLength(depth === 32 ? 1 : 0);
  }
});

it("malformed narrow inline success stays a retryable payload fact [attachments04]", async () => {
  const { GmailApi } = await import("../src/modules/ingestion/sources/gmail/gmail-api.js");
  const { loadGmailAttachment } = await import("../src/modules/ingestion/sources/gmail/attachments.js");
  gmail.deliver({ id: "broken-inline", threadId: "broken", payload: { parts: [null] } as never });
  const api = new GmailApi(session(), gmail.endpoints);
  let failure: unknown;
  try { await loadGmailAttachment(api, { messageId: "broken-inline", partId: "p", filename: "x.pdf", mimeType: "application/pdf", shape: "document", depth: 1, dataOmitted: true, body: { size: 1 } }); }
  catch (error) { failure = error; }
  expect(classifyGmailError(failure)).toMatchObject({ kind: "retry" });
});


describe("ordinary attachment discovery", () => {
  it.each(commonFileContract)("common file contract: Gmail $name", async (example) => {
    gmail.deliver({ id: "contract-message", threadId: "contract-thread", text: "contract", attachments: [{ filename: example.name, mimeType: example.mime ?? "", bytes: example.bytes, sizeBytes: example.bytes.byteLength,
      ...(example.responseMime ? { headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: example.responseMime }] } : {}) }] });
    const withFiles = gmailExtractor(gmail.endpoints, { convert: async (input) => {
      expect(Buffer.from(input.bytes)).toEqual(Buffer.from(example.bytes));
      if (!example.converted) throw new Error("text/refused input reached Converter");
      return { kind: "converted", artifacts: example.converted };
    } });
    const events = [];
    for await (const event of withFiles.fetchParent!(session(), context(), { sourceObjectId: "contract-thread", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["contract-message"]) })) events.push(event);
    expect(events.filter((event) => event.kind === "failure")).toEqual([]);
    const child = events.find((event) => event.kind === "entity" && ["uploaded_file", "spreadsheet_tab"].includes(event.entity.kind));
    if (example.text === undefined) {
      if (child?.kind === "entity") expect(normalizeGmailEntity(child.entity)[0]!.content).toBeUndefined();
    } else {
      if (child?.kind !== "entity") throw new Error("expected contract child");
      const output = normalizeGmailEntity(child.entity)[0]!;
      expect(Buffer.from(output.content!).toString()).toBe(example.text);
      const prepared = await withFiles.fetchObject(session(), context(), { sourceObjectId: child.entity.stableId, kind: child.entity.kind });
      expect(normalizeGmailEntity(prepared)).toEqual([output]);
    }
  });

  it("keeps each excluded named part when eligible and excluded siblings share a filename", async () => {
    gmail.deliver({ id: "same-name", threadId: "same-name", payload: { mimeType: "multipart/mixed", parts: [
      { partId: "1", filename: "report.pdf", mimeType: "application/pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 1, data: "YQ" } },
      ...["2", "3"].map((partId) => ({ partId, filename: "report.pdf", mimeType: "image/png", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 1, data: "YQ" } })),
    ] } });
    let conversions = 0;
    const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => {
      conversions++; return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "a" }] };
    } });
    const parent = { sourceObjectId: "same-name", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["same-name"]) };
    const events = [];
    for await (const event of withFiles.fetchParent!(session(), context(), parent)) events.push(event);
    const threads = events.filter((event) => event.kind === "entity" && "messages" in event.entity.raw);
    const final = threads.at(-1)!;
    expect(final.kind === "entity" && "messages" in final.entity.raw && final.entity.raw.messages[0]?.attachments).toEqual([
      expect.objectContaining({ filename: "report.pdf", mimeType: "application/pdf", files: expect.any(Array) }),
      expect.objectContaining({ filename: "report.pdf", mimeType: "image/png", pendingReason: "not an eligible supported attachment" }),
      expect.objectContaining({ filename: "report.pdf", mimeType: "image/png", pendingReason: "not an eligible supported attachment" }),
    ]);
    expect(conversions).toBe(1);
  });
  it.each([
    ["root headers", { mimeType: "text/plain", headers: [null], body: { size: 1, data: "YQ" } }],
    ["a part tree", { mimeType: "multipart/mixed", parts: [null] }],
  ])("keeps malformed %s as unknown discovery instead of crashing the text render", async (_what, payload) => {
    gmail.deliver({ id: "malformed", threadId: "malformed", payload: payload as never });
    const parent = { sourceObjectId: "malformed", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["malformed"]) };
    const events = [];
    for await (const event of extractor.fetchParent!(session(), context(), parent)) events.push(event);
    expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
    expect(events.some((event) => event.kind === "complete")).toBe(false);
  });
  it.each([32, 33, 4096, 4097])("uses bounded MIME discovery for ordinary depth/node limit %s", async (limit) => {
    let payload: import("../src/modules/ingestion/sources/gmail/gmail-api.js").GmailMessagePart = { partId: "p", filename: "deep.pdf", mimeType: "application/pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 1, data: "YQ" } };
    if (limit < 100) for (let depth = 0; depth < limit; depth++) payload = { mimeType: "multipart/mixed", parts: [payload] };
    else payload = { mimeType: "multipart/mixed", parts: Array.from({ length: limit - 1 }, () => ({ mimeType: "image/png" })) };
    gmail.deliver({ id: "bounded-tree", threadId: "bounded-tree", payload });
    const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "a" }] }) });
    const parent = { sourceObjectId: "bounded-tree", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["bounded-tree"]) };
    const events = [];
    for await (const event of withFiles.fetchParent!(session(), context(), parent)) events.push(event);
    expect(events.at(-1)?.kind).toBe(limit === 32 || limit === 4096 ? "complete" : "awaiting");
  });
  it("lets Manifest fact failures escape without provider classification", async () => {
    gmail.deliver({ id: "facts-book", threadId: "facts-book", attachments: [{ filename: "book.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: 1, bytes: Buffer.from("a") }] });
    const failure = new Error("Manifest unavailable");
    let reads = 0;
    const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "one", title: "One", ext: "csv", text: "a,b" }] }) });
    const parent = { sourceObjectId: "facts-book", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["facts-book"]) };
    const drain = async () => {
      for await (const event of withFiles.fetchParent!(session(), context({ storedFiles: async () => { if (++reads === 3) throw failure; return []; } }), parent)) void event;
    };
    await expect(drain()).rejects.toBe(failure);
  });
  it("streams a converted child and lists its exact Exporter leaf on an unlabelled selected-thread reply", async () => {
    gmail.addLabel({ id: "Label_work", name: "Work" });
    gmail.relabel("m-1", { add: ["Label_work"] });
    selection = ["Label_work"];
    gmail.deliver({ id: "m-file", threadId: "t-alpha", labelIds: [], text: "attached", attachments: [
      { filename: "plan.pdf", mimeType: "application/pdf", sizeBytes: 3, bytes: Buffer.from("pdf") },
    ] });
    let conversions = 0;
    const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => {
      conversions++; return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "# Plan" }] };
    } });
    const { entries } = await runCensus();
    expect(conversions).toBe(0);
    expect(gmail.requests.some((path) => path.includes("/attachments/") || path.includes("/threads/"))).toBe(false);
    const parent = entries!.find((entry) => entry.sourceObjectId === "t-alpha")!;
    const events = [];
    for await (const event of withFiles.fetchParent!(session(), context(), parent)) events.push(event);
    expect(conversions).toBe(1);
    const children = events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    expect(children).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: "complete", parent, settlement: { version: parent.version } });
  });
});

describe("cold addressed Gmail files", () => {
  it("restores one document from its current message/part and a fresh retrieval handle", async () => {
    const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
    gmail.deliver({ id: "cold-doc", threadId: "cold-thread", attachments: [{ filename: "plan.pdf", mimeType: "application/pdf", sizeBytes: 3, bytes: Buffer.from("new"), attachmentId: "fresh-handle" }] });
    const withFiles = gmailExtractor(gmail.endpoints, { convert: async ({ bytes }) => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: Buffer.from(bytes).toString() }] }) });
    const id = gmailAttachmentAddress("cold-doc", "1");
    const result = await withFiles.fetchObject(session(), context(), { sourceObjectId: id, kind: "uploaded_file" });
    expect(result).toMatchObject({ stableId: id, kind: "uploaded_file", raw: { content: "new", messageId: "cold-doc", partId: "1" } });
    expect(gmail.requests.some((url) => url.includes("/messages/cold-doc/attachments/fresh-handle"))).toBe(true);
    expect(gmail.requests.some((url) => url.includes("/threads/"))).toBe(false);
  });
});

it.each(["", "\uFEFFleading", "x".repeat(1024)])("cold selected CSV keeps the exact key %s", async (key) => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  gmail.deliver({ id: "cold-book", threadId: "cold-thread", attachments: [{ filename: "book.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: 1, bytes: Buffer.from("b") }] });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "other", title: "Other", ext: "csv", text: "wrong" }, { key, title: "Selected", ext: "csv", text: "selected" }] }) });
  const id = gmailAttachmentAddress("cold-book", "1", key);
  const result = await withFiles.fetchObject(session(), context(), { sourceObjectId: id, kind: "spreadsheet_tab" });
  expect(result).toMatchObject({ stableId: id, kind: "spreadsheet_tab", raw: { content: "selected", key, sheetTitle: "Selected" } });
});

it("cold CSV refusal retains its requested kind and literal stored path", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const { normalizeGmailEntity } = await import("../src/modules/ingestion/sources/gmail/normalizer.js");
  gmail.deliver({ id: "cold-refused", threadId: "cold-thread", attachments: [{ filename: "book.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: 1, bytes: Buffer.from("b") }] });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "refused", reason: "encrypted" }) });
  const id = gmailAttachmentAddress("cold-refused", "1", "exact");
  const path = `gmail/${MAILBOX}/attachments/original — Selected__${id}.csv`;
  const result = await withFiles.fetchObject(session(), context({ storedFiles: async () => [{ sourceObjectId: id, kind: "spreadsheet_tab", path, sourceVersion: "canonical", contentHash: "a".repeat(64), unretrievableCode: null, children: [], parents: [] }] }), { sourceObjectId: id, kind: "spreadsheet_tab" });
  expect(result).toMatchObject({ stableId: id, kind: "spreadsheet_tab" });
  expect(normalizeGmailEntity(result)[0]).toMatchObject({ kind: "spreadsheet_tab", segments: path.split("/"), unretrievable: { code: "refused_by_source", detail: expect.stringContaining("encrypted") } });
});

it("cold parent marks new candidates waiting and keeps excluded same-name parts without converting books", async () => {
  gmail.deliver({ id: "cold-parent", threadId: "cold-parent", attachments: [
    { filename: "same.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: 1 },
    { filename: "same.xlsx", mimeType: "image/png", sizeBytes: 1 },
  ] });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => { throw new Error("cold parent must not convert a book"); } });
  const result = await withFiles.fetchObject(session(), context(), { sourceObjectId: "cold-parent", kind: GMAIL_THREAD_KIND });
  expect("messages" in result.raw && result.raw.messages[0]?.attachments).toEqual([
    expect.objectContaining({ filename: "same.xlsx", pendingReason: "waiting for attachment discovery" }),
    expect.objectContaining({ filename: "same.xlsx", pendingReason: "not an eligible supported attachment" }),
  ]);
  expect(gmail.requests.filter((url) => url.includes("/attachments/"))).toHaveLength(0);
});

it.each([null, "refused_by_source"] as const)("cold renamed parent lists retained literal leaves with a waiting marker after %s", async (unretrievableCode) => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const { normalizeGmailEntity } = await import("../src/modules/ingestion/sources/gmail/normalizer.js");
  gmail.deliver({ id: "renamed-owner", threadId: "renamed-parent", attachments: [{ filename: "new.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: 1 }] });
  const id = gmailAttachmentAddress("renamed-owner", "1", "exact");
  const leaf = `old — Original__${id}.csv`;
  const result = await extractor.fetchObject(session(), context({ storedFiles: async () => [{ sourceObjectId: "renamed-parent", kind: GMAIL_THREAD_KIND, path: "old.md", sourceVersion: null, contentHash: "a".repeat(64), unretrievableCode: null, parents: [], children: [{ sourceObjectId: id, kind: "spreadsheet_tab", path: `gmail/${MAILBOX}/attachments/${leaf}`, sourceVersion: null, contentHash: "b".repeat(64), unretrievableCode }] }] }), { sourceObjectId: "renamed-parent", kind: GMAIL_THREAD_KIND });
  const text = new TextDecoder().decode(normalizeGmailEntity(result)[0]!.content);
  expect(text).toContain(leaf);
  expect(text).toContain("waiting for attachment discovery");
  expect(gmail.requests.some((url) => url.includes("/attachments/"))).toBe(false);
});

it.each([
  { sourceObjectId: "ga~YQ==~", kind: "uploaded_file" },
  { sourceObjectId: "ga~YQ~", kind: "spreadsheet_tab" },
  { sourceObjectId: "gs~YQ~~", kind: "unknown" },
])("rejects invalid cold identity/kind before provider HTTP $kind $sourceObjectId", async (ref) => {
  await expect(extractor.fetchObject(session(), context(), ref)).rejects.toThrow();
  expect(gmail.requests).toEqual([]);
});

it("cold child descriptor projection recovers a handle despite an oversized unrelated inline sibling", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  gmail.deliver({ id: "cold-large", threadId: "cold-large", text: "X".repeat(33 * 1024 * 1024), attachments: [{ filename: "small.pdf", mimeType: "application/pdf", sizeBytes: 1, bytes: Buffer.from("a") }] });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "small document" }] }) });
  const result = await withFiles.fetchObject(session(), context(), { sourceObjectId: gmailAttachmentAddress("cold-large", "1"), kind: "uploaded_file" });
  expect(result.raw).toMatchObject({ content: "small document" });
  expect(gmail.requests[0]).toContain("fields=");
});

it("an ambiguous cold message/part never selects its first duplicate or calls Converter", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const part = { partId: "1", filename: "a.pdf", mimeType: "application/pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 0 } };
  gmail.deliver({ id: "ambiguous-cold", threadId: "ambiguous-cold", payload: { mimeType: "multipart/mixed", parts: [part, part] } });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => { throw new Error("ambiguous conversion"); } });
  let failure: unknown;
  try { await withFiles.fetchObject(session(), context(), { sourceObjectId: gmailAttachmentAddress("ambiguous-cold", "1"), kind: "uploaded_file" }); } catch (error) { failure = error; }
  expect(classifyGmailError(failure)).toMatchObject({ kind: "retry" });
  expect(gmail.requests.filter((url) => url.includes("/attachments/"))).toHaveLength(0);
});

it("an uploaded-file book refusal placeholder never invents deliverable Markdown or sheets", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  gmail.deliver({ id: "cold-placeholder", threadId: "cold-placeholder", attachments: [{ filename: "book.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: 1, bytes: Buffer.from("b") }] });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "csv", text: "a,b" }] }) });
  let failure: unknown;
  try { await withFiles.fetchObject(session(), context(), { sourceObjectId: gmailAttachmentAddress("cold-placeholder", "1"), kind: "uploaded_file" }); } catch (error) { failure = error; }
  expect(classifyGmailError(failure)).toMatchObject({ kind: "retry" });
});


it("processes common CSV through MIME-tree discovery and addressed attachment reads", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const { normalizeGmailEntity } = await import("../src/modules/ingestion/sources/gmail/normalizer.js");
  const bytes = Buffer.from("name,value\r\nalpha,1\r\n");
  gmail.deliver({ id: "common-csv", threadId: "common-csv", attachments: [{ filename: "rows.csv", mimeType: " Text/CSV; charset=UTF-8 ", sizeBytes: bytes.length, bytes }] });
  const events = [];
  for await (const event of extractor.fetchParent!(session(), context(), { sourceObjectId: "common-csv", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["common-csv"]) })) events.push(event);
  const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
  expect(child?.kind).toBe("entity");
  if (child?.kind !== "entity") return;
  const [file] = normalizeGmailEntity(child.entity);
  expect(file?.segments).toEqual(["gmail", MAILBOX, "attachments", expect.stringMatching(/^rows__.*\.csv$/)]);
  expect(file && "content" in file && Buffer.from(file.content!)).toEqual(bytes);
  const addressed = await extractor.fetchObject(session(), context(), { sourceObjectId: gmailAttachmentAddress("common-csv", "1"), kind: "uploaded_file" });
  expect(normalizeGmailEntity(addressed)).toEqual([file]);
});

it.each([
  { name: "config.yaml", mime: "application/yaml", bytes: Buffer.from("answer: 42\n"), text: "answer: 42\n", ext: "txt" },
  { name: "config.xml", mime: "application/xml", bytes: Buffer.from("<answer>42</answer>"), text: "<answer>42</answer>", ext: "txt" },
  { name: "script.py", mime: "application/octet-stream", bytes: Buffer.from("print(42)\n"), text: "print(42)\n", ext: "txt" },
  { name: "Makefile", mime: "", bytes: Buffer.from("all:\n\techo ok\n"), text: "all:\n\techo ok\n", ext: "txt" },
  { name: "notes.md", mime: "text/plain", bytes: Buffer.from("\ufeff# title\r\n"), text: "\ufeff# title\r\n", ext: "md" },
  { name: "plain.txt", mime: "text/markdown", bytes: Buffer.from("# title\n"), text: "# title\n", ext: "txt" },
  { name: "latin.txt", mime: "text/plain", contentType: 'text/plain; charset="windows-1251"', bytes: Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), text: "Привет", ext: "txt" },
  { name: "bom.txt", mime: "text/plain", bytes: Buffer.from([0xff, 0xfe, 0x41, 0]), text: "\ufeffA", ext: "txt" },
])("uses common processing for $name while retaining Source placement", async ({ name, mime, contentType, bytes, text, ext }) => {
  const { normalizeGmailEntity } = await import("../src/modules/ingestion/sources/gmail/normalizer.js");
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  gmail.deliver({ id: "common-text", threadId: "common-text", attachments: [{ filename: name, mimeType: mime, sizeBytes: bytes.length, bytes,
    ...(contentType ? { headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: contentType }] } : {}) }] });
  const events = [];
  for await (const event of extractor.fetchParent!(session(), context(), { sourceObjectId: "common-text", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["common-text"]) })) events.push(event);
  const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
  expect(child?.kind).toBe("entity");
  if (child?.kind !== "entity") return;
  const [file] = normalizeGmailEntity(child.entity);
  expect(file?.segments.at(-1)?.endsWith(`.${ext}`)).toBe(true);
  expect(file && "content" in file && Buffer.from(file.content!).toString()).toBe(text);
  const addressed = await extractor.fetchObject(session(), context(), { sourceObjectId: gmailAttachmentAddress("common-text", "1"), kind: "uploaded_file" });
  expect(normalizeGmailEntity(addressed)).toEqual([file]);
});

it.each([
  ["data.json", "text/plain", false], ["page.html", "text/plain", false], ["page.htm", "text/markdown", false],
  ["data.json", "application/octet-stream", false], ["file.txt", "text/html", false], ["file.txt", "application/json", false],
  ["file.txt", "text/x-json", false], ["file.txt", "application/xhtml+xml", false],
  ["data.json", "application/pdf", true], ["page.html", "application/pdf", false],
  ["data.json", "application/pdf; charset=utf-8", false],
])("preserves Gmail JSON eligibility while excluding original HTML for %s and %s", async (name, mime, admitted) => {
  gmail.deliver({ id: "excluded-file", threadId: "excluded-file", attachments: [{ filename: name, mimeType: mime, sizeBytes: 1, bytes: Buffer.from("a") }] });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "legacy PDF" }] }) });
  const events = [];
  for await (const event of withFiles.fetchParent!(session(), context(), { sourceObjectId: "excluded-file", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["excluded-file"]) })) events.push(event);
  expect(events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toHaveLength(admitted ? 1 : 0);
  expect(gmail.requests.filter((url) => url.includes("/attachments/"))).toHaveLength(admitted ? 1 : 0);
});

it("revisits a quiet v2 mailbox so ordinary discovery can admit CSV", async () => {
  const { entries, session: opened } = await runCensus({ mode: "incremental", cursor: `gmail-renderer-v2:${gmail.historyId}` });
  expect(named(entries ?? [])).toEqual(["t-alpha", "t-beta"]);
  expect(opened.recordedCursor.cursor).toBe(`gmail-renderer-v3:${gmail.historyId}`);
});

it("retains a known file and its literal path when MIME admission starts refusing", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const { normalizeGmailEntity } = await import("../src/modules/ingestion/sources/gmail/normalizer.js");
  const id = gmailAttachmentAddress("refused-mime", "1");
  const fact = { sourceObjectId: id, kind: "uploaded_file", path: `gmail/old-mailbox/attachments/original__${id}.txt`, sourceVersion: "old", contentHash: "a".repeat(64), unretrievableCode: null };
  gmail.deliver({ id: "refused-mime", threadId: "refused-mime", attachments: [{ filename: "renamed.txt", mimeType: "image/png", sizeBytes: 1, bytes: Buffer.from("a") }] });
  const ctx = context({ storedFiles: async (refs) => refs[0]?.kind === GMAIL_THREAD_KIND ? [{ sourceObjectId: "refused-mime", kind: GMAIL_THREAD_KIND, path: "thread.md", sourceVersion: null, contentHash: "b".repeat(64), unretrievableCode: null, parents: [], children: [fact] }] : [{ ...fact, parents: [], children: [] }] });
  const events = [];
  for await (const event of extractor.fetchParent!(session(), ctx, { sourceObjectId: "refused-mime", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["refused-mime"]) })) events.push(event);
  const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
  expect(child?.kind).toBe("entity");
  if (child?.kind !== "entity") return;
  expect(normalizeGmailEntity(child.entity)).toEqual([expect.objectContaining({ segments: fact.path.split("/"), unretrievable: expect.objectContaining({ code: "refused_by_source" }) })]);
  expect(events).toContainEqual(expect.objectContaining({ kind: "membership", child: expect.objectContaining({ sourceObjectId: id }) }));
  const addressed = await extractor.fetchObject(session(), ctx, { sourceObjectId: id, kind: "uploaded_file" });
  expect(normalizeGmailEntity(addressed)).toEqual(normalizeGmailEntity(child.entity));
  expect(gmail.requests.some((url) => url.includes("/attachments/"))).toBe(false);
});

it.each([
  { mime: "application/octet-stream", contentType: "text/plain; charset=windows-1251", bytes: Buffer.from([0xcf]), text: "П" },
  { mime: "", contentType: "text/plain", bytes: Buffer.from("header selects text"), text: "header selects text" },
])("uses available Content-Type metadata for generic Gmail MIME $mime", async ({ mime, contentType, bytes, text }) => {
  gmail.deliver({ id: "header-file", threadId: "header-file", attachments: [{ filename: "untyped.bin", mimeType: mime, sizeBytes: bytes.length, bytes,
    headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: contentType }] }] });
  const result = await extractor.fetchObject(session(), context(), { sourceObjectId: (await import("../src/modules/ingestion/sources/gmail/paths.js")).gmailAttachmentAddress("header-file", "1"), kind: "uploaded_file" });
  expect("content" in result.raw && result.raw.content).toBe(text);
});

it.each([
  ["report.pdf", "application/pdf", false],
  ["report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", false],
  ["report.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", false],
  ["report.odt", "application/vnd.oasis.opendocument.text", false],
  ["report.odp", "application/vnd.oasis.opendocument.presentation", false],
  ["report.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", true],
  ["report.xls", "application/vnd.ms-excel", true],
  ["report.ods", "application/vnd.oasis.opendocument.spreadsheet", true],
])("shares ordinary and addressed binary processing for %s", async (name, mime, book) => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const bytes = Buffer.from("same provider bytes");
  const calls: { mime?: string; bytes: Uint8Array }[] = [];
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async (input) => {
    calls.push(input);
    return { kind: "converted", artifacts: book ? [{ key: " second\n", title: "Original tab", ext: "csv", text: "a,b\r\n1,2\r\n" }]
      : [{ key: "", title: "", ext: "md", text: "# Original document\n" }] };
  } });
  gmail.deliver({ id: "binary-common", threadId: "binary-common", attachments: [{ filename: name, mimeType: ` ${mime.toUpperCase()}; charset=utf-8 `, sizeBytes: bytes.length, bytes }] });
  const events = [];
  for await (const event of withFiles.fetchParent!(session(), context(), { sourceObjectId: "binary-common", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["binary-common"]) })) events.push(event);
  const child = events.find((event) => event.kind === "entity" && event.entity.kind === (book ? "spreadsheet_tab" : "uploaded_file"));
  expect(child?.kind).toBe("entity");
  if (child?.kind !== "entity") return;
  const addressed = await withFiles.fetchObject(session(), context(), { sourceObjectId: gmailAttachmentAddress("binary-common", "1", book ? " second\n" : undefined), kind: book ? "spreadsheet_tab" : "uploaded_file" });
  expect(addressed).toEqual(child.entity);
  expect(calls).toHaveLength(2);
  for (const call of calls) { expect(call.mime).toBe(mime); expect(Buffer.from(call.bytes)).toEqual(bytes); }
});

it("common contract refuses unsupported Content-Type before unavailable Gmail conversion", async () => {
  gmail.deliver({ id: "refused-before-converter", threadId: "refused-before-converter", attachments: [{ filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 1, bytes: Buffer.from("a"), headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: "image/png" }] }] });
  const ref = { sourceObjectId: (await import("../src/modules/ingestion/sources/gmail/paths.js")).gmailAttachmentAddress("refused-before-converter", "1"), kind: "uploaded_file" };
  const addressed = await extractor.fetchObject(session(), context(), ref);
  expect(normalizeGmailEntity(addressed)[0]!.unretrievable).toEqual({ code: "refused_by_source", detail: "unsupported concrete MIME" });
});

it("does not reuse a binary child when available Content-Type now refuses it", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const { gmailAttachmentVersion } = await import("../src/modules/ingestion/sources/gmail/extractor.js");
  const id = gmailAttachmentAddress("binary-hint", "1");
  const descriptor = { messageId: "binary-hint", partId: "1", filename: "plan.pdf", mimeType: "application/pdf", shape: "document" as const, body: { size: 1 }, depth: 1 };
  const fact = { sourceObjectId: id, kind: "uploaded_file", path: `gmail/${MAILBOX}/attachments/plan__${id}.md`, sourceVersion: gmailAttachmentVersion(descriptor), contentHash: "a".repeat(64), unretrievableCode: null };
  gmail.deliver({ id: "binary-hint", threadId: "binary-hint", attachments: [{ filename: "plan.pdf", mimeType: "application/pdf", sizeBytes: 1, bytes: Buffer.from("a"), headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: "image/png" }] }] });
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => { throw new Error("unsupported response MIME must refuse before Converter"); } });
  const events = [];
  for await (const event of withFiles.fetchParent!(session(), context({ storedFiles: async (refs) => refs[0]?.kind === GMAIL_THREAD_KIND
    ? [{ sourceObjectId: "binary-hint", kind: GMAIL_THREAD_KIND, path: "thread.md", sourceVersion: null, contentHash: "b".repeat(64), unretrievableCode: null, parents: [], children: [fact] }]
    : [{ ...fact, parents: [], children: [] }] }), { sourceObjectId: "binary-hint", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["binary-hint"]) })) events.push(event);
  const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
  expect(child?.kind === "entity" && "content" in child.entity.raw && child.entity.raw.content).toMatchObject({ code: "refused_by_source", detail: "unsupported concrete MIME" });
});

it.each([
  { mime: "text/plain", bytes: Buffer.from([0xff]), detail: "malformed text for declared encoding" },
  { mime: "text/plain; charset=unsupported-encoding", bytes: Buffer.from("a"), detail: "unsupported charset" },
  { mime: "text/plain; charset=utf-8", bytes: Buffer.from([0xff, 0xfe, 0x41, 0]), detail: "conflicting charset/BOM" },
  { mime: "text/plain", bytes: Buffer.from([0]), detail: "content is not text without NUL" },
])("returns an explained content refusal for $detail in ordinary and addressed reads", async ({ mime, bytes, detail }) => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  gmail.deliver({ id: "bad-encoding", threadId: "bad-encoding", attachments: [{ filename: "bad.txt", mimeType: mime, sizeBytes: bytes.length, bytes }] });
  const events = [];
  for await (const event of extractor.fetchParent!(session(), context(), { sourceObjectId: "bad-encoding", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["bad-encoding"]) })) events.push(event);
  const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
  expect(child?.kind === "entity" && "content" in child.entity.raw && child.entity.raw.content).toEqual({ code: "refused_by_source", detail });
  const addressed = await extractor.fetchObject(session(), context(), { sourceObjectId: gmailAttachmentAddress("bad-encoding", "1"), kind: "uploaded_file" });
  expect("content" in addressed.raw && addressed.raw.content).toEqual({ code: "refused_by_source", detail });
});

it("refuses cold repair of original HTML Content-Type metadata without downloading bytes", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const bytes = Buffer.from([0xff]);
  gmail.deliver({ id: "html-header", threadId: "html-header", attachments: [{ filename: "legacy.txt", mimeType: "text/plain", sizeBytes: 1, bytes,
    headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: "text/html; charset=utf-8" }] }] });
  const ref = { sourceObjectId: gmailAttachmentAddress("html-header", "1"), kind: "uploaded_file" };
  const addressed = await extractor.fetchObject(session(), context({ storedFiles: async () => [{ ...ref, path: `gmail/${MAILBOX}/attachments/legacy__${ref.sourceObjectId}.txt`, contentHash: "a".repeat(64), sourceVersion: "old", unretrievableCode: null, children: [], parents: [] }] }), ref);
  expect(normalizeGmailEntity(addressed)[0]!.unretrievable).toEqual({ code: "refused_by_source", detail: "not exported: format excluded" });
  expect(gmail.requests.some(path => path.includes("/attachments/"))).toBe(false);
});

it("does not expand excluded XHTML names through the common text wildcard", async () => {
  gmail.deliver({ id: "xhtml-name", threadId: "xhtml-name", attachments: [{ filename: "page.xhtml", mimeType: "text/plain", sizeBytes: 1, bytes: Buffer.from("a") }] });
  const events = [];
  for await (const event of extractor.fetchParent!(session(), context(), { sourceObjectId: "xhtml-name", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["xhtml-name"]) })) events.push(event);
  expect(events.some((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toBe(false);
});

it("excludes an explicit HTML descriptor before reuse or conversion and preserves the HTML message body", async () => {
  const { gmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const ref = { sourceObjectId: gmailAttachmentAddress("html-policy", "1"), kind: "uploaded_file" };
  const child = { ...ref, path: `gmail/${MAILBOX}/attachments/old__${ref.sourceObjectId}.md`, sourceVersion: "legacy", contentHash: "a".repeat(64), unretrievableCode: null };
  gmail.deliver({ id: "html-policy", threadId: "html-policy", html: "<b>message body</b>", attachments: [{ filename: "page.HTML", mimeType: "application/pdf", sizeBytes: 1, bytes: Buffer.from("a") }] });
  const observed: unknown[] = [];
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => { throw new Error("excluded HTML must not convert"); } });
  const events = [];
  for await (const event of withFiles.fetchParent!(session(), context({
    storedFiles: async addresses => addresses.some(address => address.kind === GMAIL_THREAD_KIND)
      ? [{ sourceObjectId: "html-policy", kind: GMAIL_THREAD_KIND, path: "parent.md", sourceVersion: "old", contentHash: "b".repeat(64), unretrievableCode: null, children: [child], parents: [] }]
      : addresses.some(address => address.sourceObjectId === ref.sourceObjectId) ? [{ ...child, children: [], parents: [] }] : [],
    observeFileExclusion: async observation => { observed.push(observation); },
  }), { sourceObjectId: "html-policy", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["html-policy"]) })) events.push(event);
  expect(observed).toEqual([expect.objectContaining({ file: { sourceObjectId: ref.sourceObjectId, name: "page.HTML", mime: "application/pdf" }, artifacts: [ref] })]);
  expect(events.some(event => event.kind === "entity" && event.entity.kind !== GMAIL_THREAD_KIND || event.kind === "membership")).toBe(false);
  expect(events.at(-1)).toMatchObject({ kind: "complete", settlement: { version: gmailThreadVersion(["html-policy"]) } });
  const checkpoint = events.find(event => event.kind === "entity")!;
  if (checkpoint.kind !== "entity") throw new Error("missing checkpoint");
  expect(new TextDecoder().decode(normalizeGmailEntity(checkpoint.entity)[0]!.content!)).toContain("not exported: format excluded");
  const parent = events.filter(event => event.kind === "entity").at(-1)!;
  if (parent.kind !== "entity") throw new Error("missing parent");
  const content = new TextDecoder().decode(normalizeGmailEntity(parent.entity)[0]!.content!);
  expect(content).toContain("<b>message body</b>");
  expect(content).toContain("not exported: format excluded");
  expect(content).not.toContain(child.path.split("/").at(-1));
  expect(gmail.requests.some(path => path.includes("/attachments/"))).toBe(false);
});

it.each([
  ["page.HTML", "application/pdf", true], ["data.htm", "application/json", true],
  ["page.xhtml", "invalid MIME", true], ["report.pdf", " Text/HTML; charset=\"utf-8\" ", true],
  ["document", "Application/XHTML+XML; charset=utf-8", true],
  ["html", "application/pdf", false], ["plain.txt", "text/x-html", false],
  ["plain.txt", "application/vnd.example+html", false], ["plain.txt", "invalid MIME", false],
  ["data.json", "application/pdf", false],
] as const)("uses the common original-file boundary for Gmail %s %s", async (filename, mimeType, excluded) => {
  gmail.deliver({ id: "policy-table", threadId: "policy-table", attachments: [{ filename, mimeType, sizeBytes: 1, bytes: Buffer.from("a") }] });
  const observed: unknown[] = [];
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "existing compatibility" }] }) });
  const events = [];
  for await (const event of withFiles.fetchParent!(session(), context({ observeFileExclusion: async observation => { observed.push(observation); } }), { sourceObjectId: "policy-table", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["policy-table"]) })) events.push(event);
  expect(observed).toHaveLength(excluded ? 1 : 0);
  if (excluded) {
    expect(events.some(event => event.kind === "membership" || event.kind === "entity" && event.entity.kind !== GMAIL_THREAD_KIND)).toBe(false);
    expect(gmail.requests.some(path => path.includes("/attachments/"))).toBe(false);
  }
});

it("does not turn duplicate explicit HTML part identities into exclusion evidence", async () => {
  const leaf = { partId: "1", filename: "page.html", mimeType: "application/pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 1, data: "YQ" } };
  gmail.deliver({ id: "duplicate-html", threadId: "duplicate-html", payload: { mimeType: "multipart/mixed", parts: [leaf, { ...leaf, filename: "keep.pdf" }] } });
  const observed: unknown[] = [];
  const events = [];
  for await (const event of extractor.fetchParent!(session(), context({ observeFileExclusion: async observation => { observed.push(observation); } }), { sourceObjectId: "duplicate-html", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["duplicate-html"]) })) events.push(event);
  expect(observed).toEqual([]);
  expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
});

it.each([
  ["report.pdf", "application/pdf", "Text/HTML; charset=\"utf-8\"", true],
  ["data.json", "application/json", "application/xhtml+xml", true],
  ["plain.txt", "text/html", "application/pdf", true],
  ["plain.txt", "application/pdf", "text/x-html", false],
  ["plain.txt", "application/pdf", "text/html; malformed", false],
] as const)("uses both original MIME metadata fields for Gmail %s %s %s", async (filename, mimeType, contentType, excluded) => {
  gmail.deliver({ id: "header-policy", threadId: "header-policy", attachments: [{ filename, mimeType, sizeBytes: 1, bytes: Buffer.from("a"),
    headers: [{ name: "Content-Disposition", value: "attachment" }, { name: "Content-Type", value: contentType }] }] });
  const observed: { file: { mime?: string } }[] = [];
  const withFiles = gmailExtractor(gmail.endpoints, { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "existing compatibility" }] }) });
  const events = [];
  for await (const event of withFiles.fetchParent!(session(), context({ observeFileExclusion: async observation => { observed.push(observation); } }), { sourceObjectId: "header-policy", kind: GMAIL_THREAD_KIND, version: gmailThreadVersion(["header-policy"]) })) events.push(event);
  expect(observed).toHaveLength(excluded ? 1 : 0);
  if (excluded) {
    expect(observed[0]?.file.mime).toBe(mimeType === "text/html" ? mimeType : contentType);
    expect(events.some(event => event.kind === "membership" || event.kind === "entity" && event.entity.kind !== GMAIL_THREAD_KIND)).toBe(false);
    expect(gmail.requests.some(path => path.includes("/attachments/"))).toBe(false);
  }
});
