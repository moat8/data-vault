import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { authorizerFor } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget, connectionScopedBudgetAccount } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { type StoredRead, readObjectsStoring, readStoring } from "./support/stored-read.js";
import { GMAIL_SOURCE_TYPE } from "../src/modules/ingestion/sources/gmail/config.js";
import { defineGmailSource } from "../src/modules/ingestion/sources/gmail/gmail.js";
import { GMAIL_THREAD_KIND } from "../src/modules/ingestion/sources/gmail/raw.js";
import { GMAIL_QUOTA_403_MESSAGE, type FakeGmail, startFakeGmail } from "./support/fake-gmail.js";

/**
 * **The Gmail Source, driven through the real `SourceRuntime` against a fake mailbox** — the test
 * that proves the *Source* rather than its pieces.
 *
 * `gmail-read.test.ts` builds the Extractor by hand and proves the census walk; this file registers
 * the **plugin** and hands it to the runtime, so every declaration in `gmail.ts` has a caller here
 * and a slot that is wrong fails rather than reads well. Everything between the plugin and the socket
 * is the real thing: the runtime's branch on `enumeration.kind`, its refusal to construct a census
 * from a walk that did not end on its own terms, its version diff, its body pass at
 * `PROVIDER_CONCURRENCY`, its cursor gate; the budgeted transport with the host allowlist and the
 * quota bucket this plugin declares; the real `Exporter` with its path rules and its refusals. Only
 * the two things that need a database — the Connection lookup and the credential store — are stood
 * in for, exactly as `google-drive-read.test.ts` does and for the same reason.
 *
 * ⚠ **The version *diff* is not proved here, and cannot be.** `#storedVersions` reads
 * `manifest_files.source_version`, this harness has no database, so every census entry compares
 * unequal and **every named thread is fetched**. That is the runtime's own declared degradation —
 * *expensive rather than wrong* — and what is proved here instead is the diff's **input**: that a
 * thread's version moves exactly when its rendered message set does. `test/integration/gmail.suite.ts`
 * holds the other half, where the column is real and a reply re-renders exactly one file.
 *
 * ⚠ Read `support/fake-gmail.ts`'s header for what a fake mailbox can and cannot prove. The property
 * this file leans on hardest is its first: **the mailbox's `historyId` moves when the mailbox changes
 * and only then** — a fake whose token never moved would make a plugin that never censuses look
 * identical to one that censuses correctly.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000e31e";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000e31f";
const scope = { vaultId: VAULT_ID } as never;

/** The mailbox `getProfile` answers with, and therefore the second segment of every path. */
const MAILBOX = "person@example.test";

let gmail: FakeGmail;
let plugin: SourcePlugin;
let runtime: SourceRuntime;
let selection: string[];
/** A clock the budget's own pause advances, so a `throttled` bucket unblocks in one hop. */
let clock: number;

/**
 * The mailbox every test starts from: two conversations that are objects, one spam and one in the
 * bin. The two exclusions are seeded as ordinary labels because that is what they are at Google —
 * trashing is a label change and nothing else, which is why `includeSpamTrash=false` is the only
 * thing standing between a trashed message and the corpus.
 */
function seedMailbox(): void {
  gmail.deliver({ id: "m-1", threadId: "t-alpha", from: "ann@example.test", to: MAILBOX, subject: "Q3 plan", text: "the plan\n" });
  gmail.deliver({ id: "m-2", threadId: "t-alpha", from: MAILBOX, to: "ann@example.test", subject: "Re: Q3 plan", text: "agreed\n" });
  // HTML and no `text/plain` — the ordinary marketing mail, and the only shape with no plain
  // alternative anywhere in the Gmail API.
  gmail.deliver({
    id: "m-3",
    threadId: "t-beta",
    labelIds: ["INBOX", "CATEGORY_PROMOTIONS"],
    from: "news@example.test",
    subject: "Sale",
    html: "<p>half off</p>",
  });
  gmail.deliver({ id: "m-spam", threadId: "t-spam", labelIds: ["SPAM"], from: "bad@example.test", subject: "You won" });
  gmail.deliver({ id: "m-binned", threadId: "t-binned", labelIds: ["TRASH"], from: "old@example.test", subject: "Old" });
}

beforeEach(async () => {
  gmail = await startFakeGmail();
  selection = [];
  clock = 0;

  const registry = new SourceRegistry();
  // The endpoint parameter is what makes this possible at all, and `apiHosts` and the budget key come
  // from the same value — so the plugin under test is allowlisted and budgeted for the fake mailbox
  // with no second edit [`gmail.ts`].
  plugin = defineGmailSource(gmail.endpoints) as SourcePlugin;
  registry.register(plugin);

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: GMAIL_SOURCE_TYPE,
      displayName: "Gmail",
      config: { selection },
      state: "active",
      // ⚠ The mailbox address, and the read fails loudly without it: a Gmail path is rooted at
      // `gmail/<address>/` and a read may not invent one [`extractor.ts`, `GmailMailboxUnknown`].
      providerAccountId: MAILBOX,
      credentialOwnerId: null,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async () => undefined as never,
  };
  const credentials = {
    open: async () =>
      sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "an-access-token" }) }),
  };
  const renewal = {
    renew: async () => {
      throw new CredentialRenewalNotBuilt("oauth2-refresh");
    },
  };

  runtime = new SourceRuntime(
    registry,
    connections as never,
    credentials as never,
    new Exporter(),
    // The **real** in-memory budget, with the single host-keyed bucket this plugin declares. `sleep`
    // advances the clock rather than the wall, so a `throttled` pause is honoured in one hop.
    new InMemoryRequestBudget({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
    new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, random: () => 0 }),
    renewal as never,
    new InMemoryReadProgress(),
  );

  seedMailbox();
});

afterEach(async () => {
  await gmail?.close();
});

const read = (options: { readonly cursor?: string; readonly forceFull?: boolean } = {}): Promise<StoredRead> =>
  readStoring(runtime, scope, { connectionId: CONNECTION_ID, ...options });

const pathsOf = (outcome: StoredRead): string[] => [...new Set(outcome.files.map((file) => file.object.path))].sort();

/**
 * **The census this read produced, or `undefined` for one that earned no deletion permit.**
 *
 * ⚠ Read through `result.census` and never through `coverage`, which for a census Source is **always**
 * `incremental` and deliberately so: a census read's `objects` are only the threads whose version
 * moved, so calling that pass `full-connection` would hand `deleteAbsentFromConnection` a kept set of
 * *what changed today*. The permit is the census's **presence**.
 */
const censusOf = (outcome: StoredRead): readonly { sourceObjectId: string; kind: string; version: string }[] | undefined =>
  outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.census : undefined;

const censusIdsOf = (outcome: StoredRead): string[] =>
  (censusOf(outcome) ?? []).map((entry) => entry.sourceObjectId).sort();

const versionOf = (outcome: StoredRead, threadId: string): string | undefined =>
  censusOf(outcome)?.find((entry) => entry.sourceObjectId === threadId)?.version;

const contentOf = (outcome: StoredRead, ends: string): string =>
  Buffer.from(outcome.files.find((file) => file.object.path.endsWith(ends))?.content ?? new Uint8Array()).toString("utf8");

/** Every request the fake answered since the marker — how a quiet pulse is counted rather than assumed. */
const requestsSince = (marker: number): string[] => gmail.requests.slice(marker);

// ── The first read ───────────────────────────────────────────────────────────────────────────────

describe("a first read of a mailbox nobody has read before", () => {
  it("censuses the corpus and lands one file per conversation at the expected path", async () => {
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // ⚠ `gmail/<address>/<yyyy>/<mm>/<subject>__<threadId>.md`, and the address segment is there
    // because two Gmail Connections in one Vault are structurally permitted [`gmail.ts`, `corpus`].
    expect(pathsOf(outcome)).toEqual([
      "gmail/person@example.test/2026/08/Q3 plan__t-alpha.md",
      "gmail/person@example.test/2026/08/Sale__t-beta.md",
    ]);
    // One file per Entity, one kind, and never one file per message: `<threadId>~<messageId>` was
    // refused because a thread is the object.
    expect(outcome.files.every((file) => file.object.kind === GMAIL_THREAD_KIND)).toBe(true);
    expect([...new Set(outcome.files.map((file) => file.object.sourceObjectId))].sort()).toEqual(["t-alpha", "t-beta"]);
  });

  it("⚠⚠ earns the deletion permit by naming the corpus, and names exactly what it lands", async () => {
    const outcome = await read();

    // **Presence is completeness**: the permit is the census being *there*, and the
    // coverage is `incremental` on purpose.
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(censusOf(outcome)).toBeDefined();
    // The kept set and the rendered set are the same two objects on a first read, and they have to be
    // built by the same rules or a census would delete what an export had just written. Spam and the
    // bin are in neither: they are outside the corpus rather than skipped, which is
    // what stops one piece of junk mail disabling deletion for the whole Connection.
    expect(censusIdsOf(outcome)).toEqual(["t-alpha", "t-beta"]);
    expect(censusIdsOf(outcome)).toEqual([...new Set(outcome.files.map((file) => file.object.sourceObjectId))].sort());
    expect(outcome.skipped).toEqual([]);
  });

  it("writes the conversation with the expected front matter", async () => {
    const file = contentOf(await read(), "Q3 plan__t-alpha.md");

    // `moat8_started_at` is the `min` the path buckets on and `moat8_last_message_at` is the `max`, so
    // **the file states its own path's input**. The `#` heading repeats the subject so
    // a consumer that strips front matter still gets it.
    expect(file).toContain(`moat8_kind: ${GMAIL_THREAD_KIND}`);
    expect(file).toContain(`moat8_mailbox: "${MAILBOX}"`);
    expect(file).toContain('moat8_source_object_id: "t-alpha"');
    expect(file).toContain("# Q3 plan");
    // Both messages, oldest first, with the separator between them — and the reply is *in* the same
    // file, which is the whole reason a thread is the object.
    expect(file).toContain("the plan");
    expect(file).toContain("agreed");
    expect(file.indexOf("the plan")).toBeLessThan(file.indexOf("agreed"));
    // ⚠ Labels and read state are **absent**: a relabelling moves no message, and
    // rendering `UNREAD` would make *reading an email* rewrite a Vault file.
    expect(file).not.toContain("moat8_labels");
    expect(file).not.toContain("UNREAD");
    // The permalink is keyed on the address rather than `u/0`, because the account index is a
    // property of whichever browser opens the link.
    expect(file).toContain(`https://mail.google.com/mail/u/${MAILBOX}/#all/t-alpha`);
  });

  it("stores the mailbox's own history record with the renderer revision as the cursor, and never calls the change feed", async () => {
    const outcome = await read();

    // ⚠ The cursor is a **quiescence token** compared for equality, never replayed as a
    // `startHistoryId`. `history.list` has no caller and the fake serves no route for
    // it: a change feed whose retention is *"typically at least a week"* is not a mechanism for a
    // product that reads only when a Device pulses.
    expect(outcome.cursor).toBe(`gmail-renderer-v3:${gmail.historyId}`);
    expect(gmail.requests.some((path) => path.includes("/history"))).toBe(false);
  });

  it("sends the two predicates structurally and sends no `q` at all", async () => {
    await read();

    const listings = gmail.requests.filter((path) => path.startsWith("/gmail/v1/users/me/messages"));
    expect(listings.length).toBeGreaterThan(0);
    // Written out rather than inherited: Gmail's default is already `false`, and the reason to state
    // it anyway is that the behaviour is then a decision in the code rather than a default that could
    // change under us.
    expect(listings.every((path) => path.includes("includeSpamTrash=false"))).toBe(true);
    expect(listings.every((path) => path.includes("maxResults=500"))).toBe(true);
    // `q` is a search-index predicate with no documented freshness bound, and the census's digest
    // must be exact. The fake refuses one rather than ignoring it, so this assertion has teeth.
    expect(gmail.requests.some((path) => path.includes("q="))).toBe(false);
  });

  it("subtracts the unsent drafts, so the digest is the set the file renders", async () => {
    gmail.saveDraft("d-1", { id: "m-draft", threadId: "t-alpha", from: MAILBOX, subject: "Re: Q3 plan", text: "wip\n" });

    const outcome = await read();

    // `messages.list` cannot exclude `DRAFT`, so without the subtraction an autosave would move the
    // digest and re-fetch a byte-identical file on every pulse. The draft is not in the file either.
    expect(censusIdsOf(outcome)).toEqual(["t-alpha", "t-beta"]);
    expect(contentOf(outcome, "Q3 plan__t-alpha.md")).not.toContain("wip");
    expect(gmail.requests.some((path) => path.startsWith("/gmail/v1/users/me/drafts"))).toBe(true);
  });

  it("narrows to the labels a person picked, and takes an empty selection to mean the mailbox", async () => {
    selection = ["CATEGORY_PROMOTIONS"];

    // ⚠ The membership walk is one call **per label** because `labelIds[]` matches *all* the ids given
    // and cannot express a union  — and it contributes membership only: the digest is
    // computed from the unfiltered walk, or a reply carrying none of the selected labels would not
    // move it and the thread would never re-render.
    expect(pathsOf(await read())).toEqual(["gmail/person@example.test/2026/08/Sale__t-beta.md"]);
    expect(gmail.requests.some((path) => path.includes("labelIds=CATEGORY_PROMOTIONS"))).toBe(true);

    selection = [];
    expect(pathsOf(await read({ forceFull: true }))).toHaveLength(2);
  });
});

// ── The quiescence token ─────────────────────────────────────────────────────────────────────────

describe("⚠⚠ a quiet pulse, which is what the whole cursor exists to buy", () => {
  it("declines to census, costs one call, and writes nothing", async () => {
    const first = await read();
    const marker = gmail.requests.length;

    const quiet = await read({ cursor: first.cursor as string });

    // **One call, one unit, zero writes.** The Extractor returns `undefined` — *the provider says
    // nothing has changed and I did not enumerate* — which is structurally a different sentence from
    // an empty iterator: an empty walk **is** a complete census, so the permit would be earned over
    // nothing and reconciliation would empty the Connection [`source-plugin.ts`, `CensusExtractor`].
    expect(requestsSince(marker)).toEqual(["/gmail/v1/users/me/profile"]);
    expect(quiet.files).toEqual([]);
    expect(quiet.skipped).toEqual([]);
    expect(quiet.enumeration.result.outcome).toBe("completed");
    // ⚠ No census, therefore **no deletion permit** — which is the correct answer for a read that did
    // not look. `#refusal` answers `read-was-not-a-full-enumeration` and nothing is removed.
    expect(censusOf(quiet)).toBeUndefined();
    // And no cursor is offered, so the column keeps the value it already had [`#advanceableCursor`].
    expect(quiet.cursor).toBeUndefined();
  });

  it("censuses anyway when the mailbox moved, because the token is an equality and nothing more", async () => {
    const first = await read();
    gmail.deliver({ id: "m-4", threadId: "t-alpha", from: "ann@example.test", subject: "Re: Q3 plan", text: "one more\n" });
    const marker = gmail.requests.length;

    const second = await read({ cursor: first.cursor as string });

    expect(requestsSince(marker).length).toBeGreaterThan(1);
    expect(censusOf(second)).toBeDefined();
    expect(second.cursor).toBe(`gmail-renderer-v3:${gmail.historyId}`);
    expect(second.cursor).not.toBe(first.cursor);
  });

  it("⚠ ignores the token in `full` mode, which is what makes a narrowing safe", async () => {
    const first = await read();

    // A narrowed selection changes nothing in the mailbox, so the token would suppress the very
    // census that has to enforce it — `updateConfig` always sets `force_full_next_read`, and a full
    // read censuses unconditionally. Without this the narrowing below would delete nothing, ever.
    selection = ["CATEGORY_PROMOTIONS"];
    const narrowed = await read({ cursor: first.cursor as string, forceFull: true });

    expect(censusIdsOf(narrowed)).toEqual(["t-beta"]);
    expect(pathsOf(narrowed)).toEqual(["gmail/person@example.test/2026/08/Sale__t-beta.md"]);
  });
});

// ── The version diff's input ─────────────────────────────────────────────────────────────────────

describe("what moves a thread's version, and what deliberately does not", () => {
  it("moves exactly one conversation's version when a reply is delivered", async () => {
    const first = await read();
    gmail.deliver({ id: "m-4", threadId: "t-alpha", from: "ann@example.test", subject: "Re: Q3 plan", text: "one more thing\n" });

    const second = await read({ cursor: first.cursor as string });

    // ⚠ **This is the diff's input, not the diff** — see this file's header: with no database every
    // entry compares unequal and both threads are fetched here. What the integration test then turns
    // into *"exactly one file is re-written"* is this pair of assertions.
    expect(versionOf(second, "t-alpha")).not.toBe(versionOf(first, "t-alpha"));
    expect(versionOf(second, "t-beta")).toBe(versionOf(first, "t-beta"));
    // And the reply is in the same file, because a thread is the object.
    expect(contentOf(second, "Q3 plan__t-alpha.md")).toContain("one more thing");
    expect(pathsOf(second)).toEqual(pathsOf(first));
  });

  it("⚠ does not move a version when a label changes, because a relabelling moves no message", async () => {
    const first = await read();
    // `STARRED`, `IMPORTANT`, `UNREAD` — the churn of an ordinary mailbox, and far more frequent than
    // its message arrivals. A version keyed on labels would re-fetch and re-upsert a byte-identical
    // file and make every Device re-page a Manifest that did not change.
    gmail.relabel("m-1", { add: ["STARRED", "IMPORTANT"], remove: ["INBOX"] });

    const second = await read({ cursor: first.cursor as string });

    // The mailbox *did* move, so the census ran — and named the same versions it named before.
    expect(censusOf(second)).toBeDefined();
    expect(versionOf(second, "t-alpha")).toBe(versionOf(first, "t-alpha"));
    expect(versionOf(second, "t-beta")).toBe(versionOf(first, "t-beta"));
  });

  it("is a pure function of the rendered set: two reads of an unchanged mailbox agree", async () => {
    const first = await read();
    const second = await read({ forceFull: true });

    expect(censusOf(second)).toEqual(censusOf(first));
  });
});

// ── Deletion ─────────────────────────────────────────────────────────────────────────────────────

describe("⚠⚠ what leaves the Vault, and how long it takes", () => {
  it("stops naming a conversation the person moved to the bin", async () => {
    const first = await read();
    expect(censusIdsOf(first)).toContain("t-beta");

    gmail.trash("m-3");
    const second = await read({ cursor: first.cursor as string });

    // Trashing is a label change and nothing else, so the thread simply leaves the listing — no
    // error, no hint. Absence from a **completed** census is the evidence, and the census is present
    // here, so reconciliation is entitled to remove the row: the file leaves a laptop **one pulse**
    // after it leaves Gmail.
    expect(censusOf(second)).toBeDefined();
    expect(censusIdsOf(second)).toEqual(["t-alpha"]);
    expect(second.skipped).toEqual([]);
    // ⚠ And the deletion cannot be suppressed by the token, **by construction**: the trashing is
    // itself the mailbox event that moved `historyId`, so the next read is never a decline.
    expect(second.cursor).not.toBe(first.cursor);
  });

  it("stops naming a conversation deleted outright, which is the same absence", async () => {
    const first = await read();

    gmail.purge("m-3");
    const second = await read({ cursor: first.cursor as string });

    expect(censusIdsOf(second)).toEqual(["t-alpha"]);
    expect(censusOf(second)).toBeDefined();
  });
});

// ── The runtime's reactions to what this plugin recognises ───────────────────────────────────────

describe("what the runtime does with what this plugin recognises", () => {
  it("⚠⚠ pauses the quota bucket on the 403 that carries no `errors[]`", async () => {
    // **The prototype's incident, in one envelope.** Gmail's quota refusal is a `403` whose body has
    // no `errors[]` array at all — only `{error:{code,message}}` — so a classifier keyed on
    // `error.errors[0].reason` read it as an ordinary provider error, never backed off, and lost 226
    // threads in one window. The message is the *observed*
    // one, exported by the fake, because a test that built its own sentence would have agreed with
    // the bug.
    gmail.failNext({ status: 403, message: GMAIL_QUOTA_403_MESSAGE, whenPathContains: "/messages" });

    const startedAt = Date.now();
    const outcome = await read();

    // `throttled` → the runtime pauses the bucket the refusing host's quota belongs to and retries,
    // so the read completes rather than failing.
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(pathsOf(outcome)).toHaveLength(2);

    // ⚠⚠ **The regression this guards is the pause's *length*, not its existence.** It asserted
    // `clock > 0`, which a 1 ms pause satisfies — and the number is the whole of the prototype's
    // argument: the quota `403` carries no `Retry-After`, so it must fall to
    // `DEFAULT_THROTTLE_PAUSE_MS = 60_000` (`source-runtime.ts`), because *"a 30-second wait can land
    // back inside the same minute"* and lands straight back on the same refusal. `#pauseThrottled`
    // computes `Date.now() + 60_000` while the budget's injected clock starts at zero, so the pause
    // is read as the distance the clock travelled past the wall clock this read started at.
    expect(clock - startedAt).toBeGreaterThanOrEqual(60_000);
    expect(clock - startedAt).toBeLessThan(65_000);
  });

  it("retries a 429 rather than merely declaring that it would", async () => {
    // ⚠ The cautionary tale this whole build is written against: the prototype's Gmail
    // retry passed a bare callable as tenacity's `retry=` condition, tenacity invoked it with a
    // `RetryCallState` instead of the exception, *"so it always returned False and nothing ever
    // retried"*. **A retry policy that is never exercised looks exactly like one that works.**
    gmail.failNext({ status: 429, reason: "rateLimitExceeded", whenPathContains: "/messages", retryAfterSeconds: 2 });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(pathsOf(outcome)).toHaveLength(2);
  });

  it("⚠⚠ takes a `Retry-After: 0` as no header at all, and still pauses the bucket for the full minute", async () => {
    // **The one extracted value worse than extracting nothing** [`gmail/errors.ts`,
    // `retryAfterMsOf`]. The arm admitted `seconds >= 0`, and `Number("") === 0`, so a malformed or
    // zero header produced `retryAfterMs: 0`: `#pauseThrottled` pauses the bucket until *now*, which
    // is not a pause, and `retry-policy.ts` prefers the provider's own number outright and answers
    // `delayMs: 0`, which is not a wait — a provider saying **stop**, answered with an immediate
    // re-request. Absent and malformed are now the same answer, so the 60 s default takes it.
    //
    // ⚠ **Reasonless on purpose, and it is load-bearing.** A `429` that *names* a documented throttle
    // reason is answered by the `THROTTLED` set two branches earlier and never reaches the header at
    // all — so a fixture that sent `rateLimitExceeded` would pause 60 s whatever this arm did, and
    // would agree with the bug. The header is only ever read on the reasonless `429`.
    gmail.failNext({ status: 429, message: "Too many concurrent requests for user", whenPathContains: "/messages", retryAfterSeconds: 0 });

    const startedAt = Date.now();
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(clock - startedAt).toBeGreaterThanOrEqual(60_000);
    expect(clock - startedAt).toBeLessThan(65_000);
  });

  it("⚠⚠ fails the read and deletes nothing when a selected label has been deleted at Google", async () => {
    // **The one wrong-deletion candidate an offline test cannot settle by watching the provider.**
    // A selection is a set of label ids; `messages.list?labelIds=<gone>` may answer `200` with zero
    // messages, and then the census is *complete over an empty corpus* — the deletion permit earned,
    // and every thread of this Connection removed from the Manifest and from every Device. The
    // census therefore establishes existence first, for 1 unit, and refuses to be constructed.
    gmail.addLabel({ id: "Label_work", name: "Work" });
    gmail.relabel("m-1", { add: ["Label_work"] });
    selection = ["Label_work"];
    expect(censusIdsOf(await read())).toEqual(["t-alpha"]);

    gmail.removeLabel("Label_work");
    const outcome = await read({ forceFull: true });

    // ⚠ **No census, so reconciliation is handed nothing to delete against** — which is the whole
    // point, and the direction this design always takes: refusing to delete costs one pulse, and
    // deleting wrongly costs a person their mail.
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(censusOf(outcome)).toBeUndefined();
    expect(outcome.files).toEqual([]);
    // **Reported, not silently dropped**: the label is named where a person reads it,
    // the Connection stays `active` — it is not broken, it is misconfigured — and the failed read
    // stamps `last_read_failed_at` rather than looking healthy.
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect(outcome.skipped[0]?.outcome.reason).toContain("Label_work");
    expect(outcome.connectionBroken).toBe(false);
  });

  it("moves the Connection to needs_reconnect on a 401 it cannot renew away", async () => {
    gmail.failNext({ status: 401, reason: "authError", message: "Invalid Credentials" });
    gmail.failNext({ status: 401, reason: "authError", message: "Invalid Credentials" });

    const outcome = await read();

    expect(outcome.connectionBroken).toBe(true);
    expect(outcome.cursor).toBeUndefined();
  });

  it("⚠ lists a conversation too large to fetch rather than ending the read forever [finding 4]", async () => {
    // Gmail **cannot pre-check** this: a listing carries ids and nothing else, and `sizeEstimate`
    // lives inside the very response we are trying to bound. So `ResponseTooLarge` after the fact is
    // the only defence, and the Extractor answers it by re-requesting the same thread at
    // `format=metadata` — the same method at the same price — which is what makes the object
    // *nameable*. Without it there is no row, no `source_version`, and the 32 MiB fetch repeats on
    // every pulse for ever.
    //
    // ⚠ **The 32 MiB really travels here**, because the runtime builds its own `FetchHttpTransport`
    // with the product's ceiling and there is nothing to lower — which is the honest shape of a
    // Source with no size pre-check. `gmail-read.test.ts` drives the same code path at a 64 KiB
    // ceiling for speed; this one is the one that proves the *runtime* survives it.
    gmail.oversizeThread("t-alpha");

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // Both objects are in the read; the oversized one is listed **without a body** rather than
    // skipped, which is what keeps the deletion permit for the whole Connection.
    expect(censusIdsOf(outcome)).toEqual(["t-alpha", "t-beta"]);
    expect(outcome.skipped).toEqual([]);
    const oversized = outcome.files.find((file) => file.object.sourceObjectId === "t-alpha");
    expect(oversized?.object.path).toBe("gmail/person@example.test/2026/08/Q3 plan__t-alpha.md");
    expect(oversized?.object.unretrievable).toBeDefined();
    expect(oversized?.content).toBeUndefined();
    // ⚠ **And it carries a `version`**, which is the half finding 4 turns on: a row with no version
    // is one every census calls changed and every read re-attempts, so the 32 MiB fetch would be paid
    // on every pulse forever. With one, it is paid once per change.
    expect(oversized?.object.version).toBeNull();
    if (outcome.enumeration.result.outcome !== "completed") throw new Error("read did not complete");
    expect(outcome.enumeration.result.parentCompletions?.find((completion) => completion.parent.sourceObjectId === "t-alpha")?.settlement?.version).toBe(versionOf(outcome, "t-alpha"));
    expect(gmail.requests.some((path) => path.includes("format=metadata"))).toBe(true);
  });

  it("fetches one conversation by its id, which is the Buffer-miss path [prepare: byObject]", async () => {
    const one = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "t-alpha", kind: GMAIL_THREAD_KIND }]);

    expect(pathsOf(one)).toEqual(["gmail/person@example.test/2026/08/Q3 plan__t-alpha.md"]);
    // An addressed read is not an enumeration at all: reconciliation may update the row and may never
    // delete one.
    expect(one.enumeration.result.coverage).toBe("addressed-object");
  });

  it("browses the mailbox's labels through the session the runtime opens", async () => {
    gmail.addLabel({ id: "Label_12", name: "Client work" });
    const controller = new AbortController();
    const session = runtime.openSession({
      connectionId: CONNECTION_ID,
      scope,
      budgetIdentity: { kind: "discovery", connectionId: CONNECTION_ID },
      plugin,
      access: authorizerFor(
        plugin.authKind,
        sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "an-access-token" }) }),
      ),
      signal: controller.signal,
    });

    try {
      const roots = await (plugin.selection as NonNullable<SourcePlugin["selection"]>).browse(session, null, undefined);

      // One level, every node a root, and the ids are label **ids** — `"Client work"` holds
      // whitespace and would be `404`ed by the browse route before this function saw it.
      expect(roots.nodes.every((node) => node.kind === "root" && !node.hasChildren)).toBe(true);
      expect(roots.nodes.map((node) => node.id)).toContain("Label_12");
      expect(roots.nodes.find((node) => node.id === "Label_12")?.name).toBe("Client work");
      // ⚠ **A selection names which mail, not its state**: a Vault scoped to `STARRED`
      // would gain and lose files as a by-product of reading mail. And the three outside the corpus
      // are not offered either, because offering them would offer to widen past the law.
      for (const refused of ["SPAM", "TRASH", "DRAFT", "UNREAD", "STARRED", "IMPORTANT"]) {
        expect(roots.nodes.map((node) => node.id), refused).not.toContain(refused);
      }
    } finally {
      controller.abort();
    }
  });
});
