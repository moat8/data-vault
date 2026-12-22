import { createHash } from "node:crypto";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import {
  type BudgetKey,
  InMemoryRequestBudget,
  type RequestBudget,
  type RequestBudgetDeclaration,
} from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { type StoredRead, readObjectsStoring, readStoring } from "./support/stored-read.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import type { TldvConfig } from "../src/modules/ingestion/sources/tldv/config.js";
import { renderTldvMeeting } from "../src/modules/ingestion/sources/tldv/normalizer.js";
import { projectTldvMeeting } from "../src/modules/ingestion/sources/tldv/projection.js";
import type { TldvMeetingRaw, TldvPart } from "../src/modules/ingestion/sources/tldv/raw.js";
import { TldvConnectionUnidentified } from "../src/modules/ingestion/sources/tldv/errors.js";
import { TLDV_SOURCE_TYPE, TldvKeyUnfingerprintable, defineTldvSource } from "../src/modules/ingestion/sources/tldv/tldv.js";
import type { TldvMeeting, TldvNotes, TldvTranscriptSegment } from "../src/modules/ingestion/sources/tldv/tldv-api.js";
import { type TldvAgeBand, tldvAgeBand, tldvVersion } from "../src/modules/ingestion/sources/tldv/version.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import {
  FAKE_TLDV_API_KEY,
  FAKE_TLDV_LEAKED_EMAIL,
  FAKE_TLDV_NO_NOTES,
  type FakeTldv,
  type FakeTldvMeetingInput,
  type FakeTldvRequest,
  startFakeTldv,
} from "./support/fake-tldv.js";
import {
  GOLDEN_DURATION_SECONDS,
  GOLDEN_NOTES_MARKDOWN,
  GOLDEN_TRANSCRIPT,
} from "./support/tldv-meeting.js";

/**
 * **The tl;dv Source, driven through the real `SourceRuntime` against a fake tl;dv** — seam 1, the
 * load-bearing one [spec, Testing Decisions].
 *
 * The **plugin** is registered and handed to the runtime, so every declaration in `tldv.ts` has a
 * caller here. Everything between the plugin and the socket is real: the runtime's census branch and
 * its refusal to construct a census the Extractor voided, its body pass, the budgeted transport with
 * the host allowlist, **the one lane and its arithmetic**, the classifier, and the `Exporter` with
 * its path rules. Only the Connection lookup and the credential store are stood in for.
 *
 * ⚠ **The version *diff* and reconciliation are not proved here** — no database, so every census
 * entry compares unequal and every named meeting is fetched. `integration/tldv-read.test.ts` holds
 * that half: a late transcript arriving at the next band, a meeting retired, the listing flap
 * retiring nothing. What this file proves of the census is its **input** — the versions — its
 * **presence**, which is the deletion permit, and the **cursor** it records.
 *
 * ⚠ Read `support/fake-tldv.ts`'s header for what a fake tl;dv can and cannot prove.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000d001";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000d002";
const scope = { vaultId: VAULT_ID } as never;

/** The account: the key's own sha-256, as `connections.provider_account_id` holds it. */
const ACCOUNT = createHash("sha256").update(FAKE_TLDV_API_KEY, "utf8").digest("hex");
/** What the person typed on the connect form, and the readable half of every path. */
const CONNECTION_NAME = "tl;dv 1";
const ACCOUNT_SEGMENT = `${CONNECTION_NAME}__${ACCOUNT.slice(0, 12)}`;

/** The plugin's clock: the census's pass start and every fetch's band. */
const NOW = Date.parse("2026-01-12T10:00:00Z");
const SECOND = 1_000;
const MINUTE = 60_000;

let fake: FakeTldv;
let plugin: SourcePlugin;
let runtime: SourceRuntime;
let budget: RecordingBudget;
/** The budget's clock, and the fake's request stamps run on it: a bucket waits without sleeping. */
let clock: number;
/** What the Connection row says its account is; `null` stands for a column never bound. */
let providerAccountId: string | null;
/** How often the runtime sent the Connection to `needs_reconnect`. */
let needsReconnectMarks: number;

/** Which quota each spend landed in — the one-lane claim, made observable. */
class RecordingBudget implements RequestBudget {
  readonly spends: string[] = [];
  readonly #inner: InMemoryRequestBudget;

  constructor(inner: InMemoryRequestBudget) {
    this.#inner = inner;
  }

  async spend(key: BudgetKey, declaration: RequestBudgetDeclaration, signal: AbortSignal): Promise<void> {
    this.spends.push(`${key.quota}:${key.providerAccountId}`);
    await this.#inner.spend(key, declaration, signal);
  }

  pause(key: BudgetKey, untilMs: number): void {
    this.#inner.pause(key, untilMs);
  }
}

beforeEach(async () => {
  clock = 0;
  providerAccountId = ACCOUNT;
  needsReconnectMarks = 0;
  fake = await startFakeTldv({ now: () => clock });

  const registry = new SourceRegistry();
  plugin = defineTldvSource(fake.endpoints, () => NOW) as SourcePlugin;
  registry.register(plugin);

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: TLDV_SOURCE_TYPE,
      pathName: CONNECTION_NAME,
      accountLabel: CONNECTION_NAME,
      config: {},
      state: "active",
      providerAccountId,
      credentialOwnerId: null,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async () => {
      needsReconnectMarks += 1;
      return undefined as never;
    },
  };
  const credentials = {
    open: async () =>
      sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: FAKE_TLDV_API_KEY }) }),
  };
  const renewal = {
    renew: async () => {
      throw new CredentialRenewalNotBuilt("apiKey");
    },
  };

  budget = new RecordingBudget(
    new InMemoryRequestBudget({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
  );

  runtime = new SourceRuntime(
    registry,
    connections as never,
    credentials as never,
    new Exporter(),
    budget,
    // *a tl;dv outage like
    // 2026-08-28's fails the read after five attempts and the next pulse tries again*. The delays are
    // clamped to milliseconds so the ladder is real and the wait is not.
    new ExponentialBackoffRetryPolicy({ maxAttempts: 5, baseDelayMs: 0, maxDelayMs: 5, random: () => 0 }),
    renewal as never,
    new InMemoryReadProgress(),
  );
});

afterEach(async () => {
  await fake?.close();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────

/** The golden meeting with its own id and instant. */
function aMeeting(id: string, happenedAt: string, extra: Partial<FakeTldvMeetingInput> = {}): FakeTldvMeetingInput {
  return {
    id,
    happenedAt,
    name: "Weekly sync",
    duration: GOLDEN_DURATION_SECONDS,
    organizer: { name: "Anna Petrova", email: "anna@acme.com" },
    invitees: [
      { name: "Anna Petrova", email: "anna@acme.com" },
      { name: "", email: "bob@client.com" },
    ],
    url: `https://tldv.io/app/meetings/${id}`,
    extraProperties: { conferenceId: "abc-defg-hij" },
    // `GET` only, and never rendered — seeded so a test can prove they move neither file nor digest.
    template: { id: "ai-topics", label: "Smart topics" },
    phoneNumber: null,
    metadata: null,
    transcriptSegments: GOLDEN_TRANSCRIPT,
    notes: { markdownContent: GOLDEN_NOTES_MARKDOWN, structuredNotes: [], topics: [] },
    ...extra,
  };
}

/**
 * A **24 lowercase hex** id from a small number, so a test can seed a corpus and still read its own
 * ids. Hex rather than decimal because the tail is four characters wide and this file seeds ten
 * thousand: a twenty-five-character id is an unaddressable item, which is a different test.
 */
const idOf = (n: number): string => `65a1b2c3d4e5f6a7b8c9${n.toString(16).padStart(4, "0")}`;

const projectionOf = (meeting: FakeTldvMeetingInput) => projectTldvMeeting(meeting as TldvMeeting);

const notesPartOf = (meeting: FakeTldvMeetingInput): TldvPart<TldvNotes> => {
  const notes = meeting.notes ?? FAKE_TLDV_NO_NOTES;
  const blank = (notes.markdownContent ?? "").trim() === "" && (notes.structuredNotes ?? []).length === 0;
  return blank
    ? { state: "notReady" }
    : {
        state: "present",
        content: {
          markdownContent: notes.markdownContent ?? null,
          structuredNotes: notes.structuredNotes ?? [],
          topics: notes.topics ?? [],
        },
      };
};

/** As `fetchObject` should have found it. */
function expectedFile(
  meeting: FakeTldvMeetingInput,
  parts: {
    readonly transcript?: TldvPart<readonly (TldvTranscriptSegment | null)[]>;
    readonly notes?: TldvPart<TldvNotes>;
  } = {},
  band: TldvAgeBand = tldvAgeBand(projectionOf(meeting), NOW),
): string {
  const segments = meeting.transcriptSegments;
  const raw: TldvMeetingRaw = {
    meetingId: meeting.id,
    account: ACCOUNT,
    connectionName: CONNECTION_NAME,
    meeting: projectionOf(meeting),
    transcript:
      parts.transcript ??
      (segments === null || segments === undefined || segments.length === 0
        ? { state: "notReady" }
        : { state: "present", content: segments }),
    notes: parts.notes ?? notesPartOf(meeting),
    band,
  };
  return renderTldvMeeting(raw);
}

/** Where a seeded meeting lands, through the real Exporter's path rules. */
const pathOf = (meeting: FakeTldvMeetingInput): string => {
  const day = projectionOf(meeting).happenedAt.slice(0, 10);
  return `tldv/${ACCOUNT_SEGMENT}/${day.slice(0, 4)}/${day.slice(5, 7)}/${day} ${meeting.name ?? "Untitled meeting"}__${meeting.id}.md`;
};

/** One read. `cursor` is what `connections.cursor` held — the last complete pass's count. */
const read = (cursor?: string): Promise<StoredRead> =>
  readStoring(runtime, scope, { connectionId: CONNECTION_ID, ...(cursor === undefined ? {} : { cursor }) });

const filesOf = (outcome: StoredRead): Map<string, string> =>
  new Map(outcome.files.map((file) => [file.object.path, Buffer.from(file.content ?? []).toString("utf8")]));

/** The census, or `undefined` for a read that earned no deletion permit. */
const censusOf = (outcome: StoredRead): readonly { readonly sourceObjectId: string }[] | undefined =>
  outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.census : undefined;

/** A matcher for `fake.before`/`answerOnce` that accepts only the `n`th request `match` accepts. */
const nth = (n: number, match: (request: FakeTldvRequest) => boolean): ((request: FakeTldvRequest) => boolean) => {
  let seen = 0;
  return (request) => match(request) && (seen += 1) === n;
};

const aListingPage = (page: string) => (request: FakeTldvRequest) =>
  request.pathname.endsWith("/meetings") && request.query.page === page;

/** The Extractor alone, over a plain transport — for the questions that are the walk's own. */
function directly(options: { readonly cursor?: string } = {}): {
  readonly extractor: CensusExtractor<TldvConfig, TldvMeetingRaw>;
  readonly session: RuntimeSourceSession;
  readonly context: ExtractorContext<TldvConfig>;
} {
  const source = defineTldvSource(fake.endpoints, () => NOW);
  const session = new RuntimeSourceSession({
    sourceType: TLDV_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: options.cursor,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({
      allowedHosts: [fake.host],
      authorize: tokenAuthorizer(source.authKind, FAKE_TLDV_API_KEY),
    }),
  });
  return {
    extractor: source.extractor as CensusExtractor<TldvConfig, TldvMeetingRaw>,
    session,
    context: {
      config: {},
      connectionId: CONNECTION_ID,
      cursor: options.cursor,
      pathName: CONNECTION_NAME,
      mode: "full" as const,
      providerAccountId: ACCOUNT,
    },
  };
}

async function censusEntries(options: { readonly cursor?: string } = {}): Promise<{
  readonly entries: CensusEntry[];
  readonly session: RuntimeSourceSession;
}> {
  const { extractor, session, context } = directly(options);
  const walk = await extractor.census(session, context);
  if (walk === undefined) throw new Error("the tl;dv census declined, and it never may");
  const entries: CensusEntry[] = [];
  for await (const entry of walk) entries.push(entry);
  return { entries, session };
}

/** A session built exactly as the connect flow builds one, fingerprint and all. */
const connectSession = (key: string): RuntimeSourceSession =>
  new RuntimeSourceSession({
    sourceType: TLDV_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    accountFingerprint: createHash("sha256").update(key, "utf8").digest("hex"),
    http: new FetchHttpTransport({
      allowedHosts: [fake.host],
      authorize: tokenAuthorizer(plugin.authKind, key),
    }),
  });

// ── The declaration ──────────────────────────────────────────────────────────────────────────────

describe("the thirteen slots [spec §1]", () => {
  it("declares a pasted key on x-api-key, an empty config, a census and a fifteen-minute floor", () => {
    expect(plugin.sourceType).toBe("tldv");
    // `accountNameless: true` and no `accountReadable`: the person names it, and the fingerprint is
    // shown to nobody.
    expect(plugin.display).toMatchObject({ name: "tl;dv", accountNameless: true, repairable: false });
    expect(plugin.display.accountReadable).toBeUndefined();
    expect(plugin.display.repairNote).toBe("The key stopped working. Remove this source and add tl;dv again with a new key.");
    expect(plugin.authKind).toEqual({ kind: "apiKey", header: "x-api-key", apiHosts: [fake.host] });
    expect(plugin.configSchema.parse({})).toEqual({});
    expect(plugin.enumeration).toEqual({ kind: "census" });
    expect(plugin.prepare).toBe("byObject");
    expect(plugin.selection).toBeNull();
    expect(plugin.minReadInterval).toEqual({ floorMs: 900_000, passMultiple: 0 });
  });

  it("declares one lane on the bare host, which is therefore also the slowest one on it", () => {
    expect(plugin.budget).toEqual({
      [fake.host]: { quota: "tldv", capacity: 10, refillPerMinute: 120, costPerCall: 1 },
    });
  });

  it("⚠ boots: the real declaration passes every registry tooth, unconfigured and all", () => {
    // The whole of the mandatory production diff is one `register`, and this is what it does.
    expect(() => new SourceRegistry().register(defineTldvSource() as SourcePlugin)).not.toThrow();
  });

  it("is listed as a pasted-key Source with no account to show and no repair to offer", () => {
    const entry = catalogEntryOf(plugin, { hasOauthClient: () => false, publicOrigin: undefined });

    // ⚠ `accountNameless: true` — the catalog row that tells the connect form to draw the name field. Before this ticket the catalog served `accountReadable`, which
    // defaults to `false` for tl;dv too and read as *no name needed*, exactly backwards.
    expect(entry).toMatchObject({ connectVia: "pasted_token", accountNameless: true, repairable: false, readOnly: false });
    // ⚠ `available` with **no** OAuth client configured: an `apiKey` Source has nothing to configure,
    // so `not_configured` is unreachable for tl;dv in every environment.
    expect(entry.available).toBe(true);
    expect(entry.configSchema).toEqual({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} });
    // The guide the paste panel draws beside the form — two lines and one step.
    expect(entry.install?.heading).toBe("Get your API key");
    expect(entry.install?.steps).toHaveLength(1);
    expect(entry.install?.read_only_note).toBe("Only reads. Nothing in tl;dv is changed.");
  });
});

// ── Connecting ───────────────────────────────────────────────────────────────────────────────────

describe("providerAccount — one probe call, and the key's own fingerprint [spec §2]", () => {
  it("answers the key's sha-256 with no owner and no name, off one GET /meetings?limit=1", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));

    await expect(plugin.providerAccount(connectSession(FAKE_TLDV_API_KEY))).resolves.toEqual({
      account: ACCOUNT,
      credentialOwner: null,
      accountName: null,
    });
    expect(fake.listingCalls()).toEqual(["page=1 limit=1"]);
  });

  it("⚠ never calls /health, which answers 200 to any key and proves nothing", async () => {
    await plugin.providerAccount(connectSession(FAKE_TLDV_API_KEY));

    expect(fake.requests.map((request) => request.pathname)).not.toContain("/v1alpha1/health");
  });

  it("⚠ a key tl;dv refuses is credentialStale — the route's token_rejected, with nothing stored", async () => {
    const refused = plugin.providerAccount(connectSession("a-key-tldv-never-issued"));

    await expect(refused).rejects.toThrow();
    const error = await refused.catch((cause: unknown) => cause);
    expect(plugin.errorClassifier(error).kind).toBe("credentialStale");
  });

  it("⚠ a 403 at the probe is fatal, which the route answers request_failed — never a reconnect", async () => {
    fake.answerOnce(aListingPage("1"), { status: 403, contentType: "application/json", body: '{"name":"ForbiddenError"}' });

    const error = await plugin.providerAccount(connectSession(FAKE_TLDV_API_KEY)).catch((cause: unknown) => cause);
    expect(plugin.errorClassifier(error).kind).toBe("fatal");
  });

  it("⚠ fails closed when the session carries no fingerprint, rather than storing an empty account", async () => {
    const session = new RuntimeSourceSession({
      sourceType: TLDV_SOURCE_TYPE,
      connectionId: CONNECTION_ID,
      cursor: undefined,
      mode: "full",
      signal: new AbortController().signal,
      http: new FetchHttpTransport({
        allowedHosts: [fake.host],
        authorize: tokenAuthorizer(plugin.authKind, FAKE_TLDV_API_KEY),
      }),
    });

    await expect(plugin.providerAccount(session)).rejects.toBeInstanceOf(TldvKeyUnfingerprintable);
    // Nothing was asked of tl;dv for an account we could not have named afterwards.
    expect(fake.requests).toHaveLength(0);
  });
});

// ── A first read ─────────────────────────────────────────────────────────────────────────────────

describe("a first read of an account nobody has read before", () => {
  it("lands one file per meeting, rendered exactly as the Normalizer renders it [spec §6]", async () => {
    const first = aMeeting(idOf(1), "2026-01-05T10:30:00.000Z");
    const second = aMeeting(idOf(2), "2026-01-07T09:00:00.000Z", { name: "Design review" });
    fake.add(first);
    fake.add(second);

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(filesOf(outcome)).toEqual(
      new Map([
        [pathOf(first), expectedFile(first)],
        [pathOf(second), expectedFile(second)],
      ]),
    );
    expect(outcome.skipped).toEqual([]);
    // The path's account segment is the Connection's name and twelve hex of the fingerprint.
    expect(pathOf(first)).toBe(`tldv/tl;dv 1__${ACCOUNT.slice(0, 12)}/2026/01/2026-01-05 Weekly sync__${idOf(1)}.md`);
  });

  it("⚠⚠ earns the deletion permit by naming the corpus, newest first, and records what it counted", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-07T09:00:00.000Z"));
    fake.add(aMeeting(idOf(3), "2026-01-06T09:00:00.000Z"));

    const outcome = await read();

    expect(censusOf(outcome)?.map((entry) => entry.sourceObjectId)).toEqual([idOf(2), idOf(3), idOf(1)]);
    // `{"listed": n}` — the count a later pass compares against before it allows an absence.
    expect(outcome.cursor).toBe(JSON.stringify({ listed: 3 }));
  });

  it("walks with page and limit and nothing else — no pageSize, offset, cursor or coverage filter", async () => {
    for (let index = 1; index <= 3; index += 1) fake.add(aMeeting(idOf(index), "2026-01-05T10:30:00.000Z"));

    await read();

    expect(fake.listingCalls()).toEqual(["page=1 limit=100"]);
    const listing = fake.requests.filter((request) => request.pathname.endsWith("/meetings"));
    for (const request of listing) {
      expect(Object.keys(request.query).sort()).toEqual(["limit", "page"]);
    }
  });

  it("pages at a hundred and ends when the listing says it has, one call per page", async () => {
    for (let index = 1; index <= 101; index += 1) {
      fake.add(aMeeting(idOf(index), new Date(Date.parse("2026-01-05T10:30:00.000Z") - index * MINUTE).toISOString()));
    }

    const { entries } = await censusEntries();

    expect(entries).toHaveLength(101);
    expect(fake.listingCalls()).toEqual(["page=1 limit=100", "page=2 limit=100"]);
  });

  it("spends every call from the one lane, bucketed on the key's fingerprint [spec §7]", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));

    await read();

    expect(new Set(budget.spends)).toEqual(new Set([`tldv:${ACCOUNT}`]));
    // One listing page, then the meeting, its transcript and its notes.
    expect(budget.spends).toHaveLength(4);
  });
});

// ── The census guards  ──────────────────────────────────────────────────────────

describe("what the walk is allowed to call absent", () => {
  it("⚠ de-duplicates a mid-walk insertion silently — a repeat is a shifted page, never a gap", async () => {
    // A hundred and one meetings is two pages; a meeting arriving mid-walk is inserted **above** the
    // walk's cursor and pushes the boundary meeting down onto page two, where it is named twice.
    for (let index = 1; index <= 101; index += 1) {
      fake.add(aMeeting(idOf(index), new Date(Date.parse("2026-01-05T10:30:00.000Z") - index * MINUTE).toISOString()));
    }
    fake.before(aListingPage("2"), () => fake.add(aMeeting(idOf(500), "2026-01-06T10:30:00.000Z")));

    const { entries, session } = await censusEntries();

    expect(entries.map((entry) => entry.sourceObjectId)).toHaveLength(new Set(entries.map((e) => e.sourceObjectId)).size);
    expect(entries).toHaveLength(101);
    expect(session.incompleteReasons).toEqual([]);
  });

  it("⚠⚠ voids the census when something leaves the listing mid-walk — distinct below total", async () => {
    for (let index = 1; index <= 101; index += 1) {
      fake.add(aMeeting(idOf(index), new Date(Date.parse("2026-01-05T10:30:00.000Z") - index * MINUTE).toISOString()));
    }
    // Removed after page one was answered: page two is one short, and the boundary meeting slid up
    // into a slot page one already showed. `total` on page one said 101; 100 distinct arrive.
    fake.before(aListingPage("2"), () => fake.remove(idOf(50)));

    const outcome = await read();

    expect(censusOf(outcome)).toBeUndefined();
    expect(outcome.cursor).toBeUndefined();
  });

  it("⚠⚠ voids the census on an empty walk — an empty answer is not an empty account", async () => {
    const outcome = await read();

    expect(censusOf(outcome)).toBeUndefined();
    expect(outcome.files).toEqual([]);
  });

  it("⚠⚠ leaves an unaddressable item out and voids the census with it [spec §4.1]", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    fake.add(aMeeting("not-a-mongo-id", "2026-01-06T10:30:00.000Z"));

    const outcome = await read();

    expect(censusOf(outcome)).toBeUndefined();
    // What it *could* address is still fetched: only the deletion permit is given up.
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"))]);
  });

  it("⚠⚠ walks a second time in the same pass when the listing shrank, and yields the second walk", async () => {
    const flapping = aMeeting(idOf(2), "2026-01-07T09:00:00.000Z");
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    fake.add(flapping);
    // The flap stage measured: the index drops one meeting and `total` drops with it, so the walk
    // looks complete. It comes back before the second walk asks.
    fake.hide(idOf(2));
    fake.before(nth(2, aListingPage("1")), () => fake.show(idOf(2)));

    const outcome = await read(JSON.stringify({ listed: 2 }));

    expect(fake.listingCalls()).toEqual(["page=1 limit=100", "page=1 limit=100"]);
    expect(censusOf(outcome)?.map((entry) => entry.sourceObjectId)).toEqual([idOf(2), idOf(1)]);
    // Nothing was ever missing from a census, so nothing can be retired — and the remembered count
    // is what it was.
    expect(outcome.cursor).toBe(JSON.stringify({ listed: 2 }));
  }, 20_000);

  it("⚠ a real deletion also costs a second walk, in the same pass, and is then named absent", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-07T09:00:00.000Z"));
    const remembered = JSON.stringify({ listed: 2 });
    fake.remove(idOf(2));

    const { entries, session } = await censusEntries({ cursor: remembered });

    expect(fake.listingCalls()).toEqual(["page=1 limit=100", "page=1 limit=100"]);
    expect(entries.map((entry) => entry.sourceObjectId)).toEqual([idOf(1)]);
    expect(session.incompleteReasons).toEqual([]);
    expect(session.recordedCursor).toEqual({ recorded: true, cursor: JSON.stringify({ listed: 1 }) });
  });

  it("does not walk twice on a first pass, or when the listing did not shrink", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-07T09:00:00.000Z"));

    await censusEntries();
    expect(fake.listingCalls()).toHaveLength(1);

    fake.requests.length = 0;
    await censusEntries({ cursor: JSON.stringify({ listed: 2 }) });
    expect(fake.listingCalls()).toHaveLength(1);
  });
});

// ── The 10 000 wall  ──────────────────────────────────────────────────────────────────

describe("the result window, and the page this Source must never ask for", () => {
  it("⚠⚠ walks past ten thousand through a `to` window, and never asks for page 101", async () => {
    const newest = Date.parse("2026-01-05T10:30:00.000Z");
    for (let index = 0; index < 10_001; index += 1) {
      fake.add(aMeeting(idOf(index), new Date(newest - index * SECOND).toISOString()));
    }

    const { entries, session } = await censusEntries();

    // Every meeting once: the boundary meeting comes twice and is de-duplicated.
    expect(entries).toHaveLength(10_001);
    expect(new Set(entries.map((entry) => entry.sourceObjectId)).size).toBe(10_001);
    expect(session.incompleteReasons).toEqual([]);

    const calls = fake.listingCalls();
    // A hundred plain pages, then page one again inside a `to` window.
    expect(calls.slice(0, 100)).toEqual(Array.from({ length: 100 }, (_unused, index) => `page=${index + 1} limit=100`));
    expect(calls[100]).toBe(`page=1 limit=100 to=${new Date(newest - 9_999 * SECOND + 999).toISOString()}`);
    for (const call of calls) {
      const page = Number(/page=(\d+)/.exec(call)?.[1]);
      expect(page * 100).toBeLessThanOrEqual(10_000);
    }
    // And no answer this walk saw was the leaking `500`.
    expect(fake.requests.every((request) => request.status === 200)).toBe(true);
  }, 60_000);

  it("⚠⚠ classifies the leaking 500 as retry and puts no part of its body in the reason [spec §8]", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    // The answer the wall gives, forced onto an ordinary page so nothing has to seed ten thousand.
    fake.answerOnce(aListingPage("1"), {
      status: 500,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({ name: "MalformedRequestError", options: { query: { term: { userEmail: FAKE_TLDV_LEAKED_EMAIL } } } }),
    });

    const error = await censusEntries().catch((cause: unknown) => cause);
    const outcome = plugin.errorClassifier(error);

    expect(outcome.kind).toBe("retry");
    expect(outcome.reason).toContain(`GET ${fake.url}/v1alpha1/meetings 500`);
    expect(outcome.reason).not.toContain(FAKE_TLDV_LEAKED_EMAIL);
    expect(outcome.reason).not.toContain("acme.example");
    expect(outcome.reason).not.toContain("page=");
  });
});

// ── fetchObject and the part states  ────────────────────────────────────────────────────

describe("the account segment's readable half, or a read that fails [connector-identity spec §4]", () => {
  it("refuses a null or blank path_name rather than file a meeting under an unmovable folder nobody could name", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    const { extractor, session, context } = directly();
    const ref = { sourceObjectId: idOf(1), kind: "meeting" };

    await expect(extractor.fetchObject(session, { ...context, pathName: null }, ref)).rejects.toThrow(
      TldvConnectionUnidentified,
    );
    await expect(extractor.fetchObject(session, { ...context, pathName: "" }, ref)).rejects.toThrow(
      TldvConnectionUnidentified,
    );
  });
});

describe("one meeting, and what each part's answer makes of it", () => {
  it("asks for the meeting, then the transcript, then the notes — three calls, in that order", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));

    await read();

    expect(fake.fetchCallsOf(idOf(1))).toEqual(["meeting 200", "transcript 200", "notes 200"]);
  });

  it("⚠ renders from GET's body, never the listing's — the two disagree and only one is the file", async () => {
    // Live: the listed time and `GET`'s differed by seconds on 3 of 12, and an invitee name on 1 of 12.
    const meeting = aMeeting(idOf(1), "2026-01-05T10:30:00.000Z", {
      listedHappenedAt: "2026-01-05T10:28:48.000Z",
      listedAs: { invitees: [{ name: "A. Petrova", email: "anna@acme.com" }, { name: "", email: "bob@client.com" }] },
    });
    fake.add(meeting);

    const outcome = await read();

    const file = filesOf(outcome).get(pathOf(meeting));
    expect(file).toBe(expectedFile(meeting));
    expect(file).toContain("Anna Petrova <anna@acme.com>");
    expect(file).not.toContain("A. Petrova");
    expect(file).toContain('moat8_started_at: "2026-01-05T10:30:00Z"');
  });

  it("⚠ lands a meeting with no transcript, marked pending, at a band inside the first week", async () => {
    // Two hours old at the read's clock: band b1, so the mark reads *has not finished*.
    const meeting = aMeeting(idOf(1), "2026-01-12T07:30:00.000Z", { transcriptSegments: null });
    fake.add(meeting);

    const outcome = await read();

    const file = filesOf(outcome).get(pathOf(meeting));
    expect(fake.fetchCallsOf(idOf(1))).toEqual(["meeting 200", "transcript 204", "notes 200"]);
    expect(file).toBe(expectedFile(meeting, {}, "b1"));
    expect(file).toContain("_tl;dv has not finished the transcript yet._");
  });

  it("⚠ words the same missing transcript *did not provide* once the meeting is past a week", async () => {
    const meeting = aMeeting(idOf(1), "2025-11-05T10:30:00.000Z", { transcriptSegments: null });
    fake.add(meeting);

    const outcome = await read();

    expect(filesOf(outcome).get(pathOf(meeting))).toContain("_tl;dv did not provide a transcript._");
  });

  it("⚠ rebuilds notes tl;dv only stored as topics and bullets [spec §6.3]", async () => {
    // Live, 1 of 9 meetings with notes: 103 structured notes, 8 topics, `markdownContent: null`.
    const meeting = aMeeting(idOf(1), "2026-01-05T10:30:00.000Z", {
      notes: {
        markdownContent: null,
        topics: [{ id: "t1", order: 0, title: "Цель встречи", summary: "" }],
        structuredNotes: [{ segmentId: "s1", timestamp: 65, text: "договорились", topicId: "t1" }],
      },
    });
    fake.add(meeting);

    const outcome = await read();

    const file = filesOf(outcome).get(pathOf(meeting));
    expect(file).toBe(expectedFile(meeting));
    expect(file).toContain("### Цель встречи");
    expect(file).toContain("- [00:01:05] договорились");
  });

  it("lands an empty-notes answer with the pending mark rather than an empty section", async () => {
    const meeting = aMeeting(idOf(1), "2026-01-12T07:30:00.000Z", { notes: FAKE_TLDV_NO_NOTES });
    fake.add(meeting);

    const outcome = await read();

    expect(filesOf(outcome).get(pathOf(meeting))).toContain("_tl;dv has not finished the notes yet._");
  });

  it("⚠⚠ lands a Free organizer's meeting with both refused marks, and the Connection stays active", async () => {
    // Live, on 3 of 12 sampled: `GET /meetings/{id}` is `200` and both parts answer `403`.
    const meeting = aMeeting(idOf(1), "2026-01-05T10:30:00.000Z");
    fake.add(meeting);
    fake.answerPart(idOf(1), "transcript", 403);
    fake.answerPart(idOf(1), "notes", 403);

    const outcome = await read();

    const file = filesOf(outcome).get(pathOf(meeting));
    expect(file).toBe(expectedFile(meeting, { transcript: { state: "refused" }, notes: { state: "refused" } }));
    expect(file).toContain("_tl;dv does not share the transcript with you._");
    expect(file).toContain("_tl;dv does not share the notes with you._");
    expect(outcome.connectionBroken).toBe(false);
    expect(needsReconnectMarks).toBe(0);
    expect(outcome.skipped).toEqual([]);
  });

  it("⚠ a meeting deleted between the census and its fetch is itemGone — the permit survives", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-07T09:00:00.000Z"));
    fake.before((request) => request.pathname.endsWith(`/meetings/${idOf(2)}`), () => fake.remove(idOf(2)));

    const outcome = await read();

    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect(censusOf(outcome)?.map((entry) => entry.sourceObjectId)).toEqual([idOf(2), idOf(1)]);
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"))]);
  });

  it("⚠ a 403 on GET /meetings/{id} is one itemGone skip, and the other meetings land", async () => {
    const readable = aMeeting(idOf(1), "2026-01-05T10:30:00.000Z");
    fake.add(readable);
    fake.add(aMeeting(idOf(2), "2026-01-07T09:00:00.000Z"));
    fake.answerMeeting(idOf(2), 403);

    const outcome = await read();

    // Access to the meeting is lost.
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(readable)]);
    // One light call was spent on it.
    expect(fake.fetchCallsOf(idOf(2))).toEqual(["meeting 403"]);
    expect(outcome.connectionBroken).toBe(false);
  });

  it("⚠ a 5xx on one meeting's notes skips that meeting only, and the others land", async () => {
    const landed = aMeeting(idOf(1), "2026-01-05T10:30:00.000Z");
    fake.add(landed);
    fake.add(aMeeting(idOf(2), "2026-01-07T09:00:00.000Z"));
    fake.answerPart(idOf(2), "notes", 500);

    const outcome = await read();

    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["retry"]);
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(landed)]);
    expect(outcome.connectionBroken).toBe(false);
  });

  it("refuses an object id that is not 24 lowercase hex before any request is made", async () => {
    const { extractor, session, context } = directly();

    const error = await extractor
      .fetchObject(session, context, { sourceObjectId: "not-a-mongo-id", kind: "meeting" })
      .catch((cause: unknown) => cause);

    expect(plugin.errorClassifier(error).kind).toBe("itemGone");
    expect(fake.requests).toHaveLength(0);
  });

  it("⚠ fails the read rather than invent a path when the Connection names no account", async () => {
    providerAccountId = null;
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.files).toEqual([]);
    expect(outcome.connectionBroken).toBe(false);
  });
});

// ── A meeting that refuses the key  ─────────────────────────────────────────

/**
 * ⚠⚠ **The per-object `401` re-check.** One `credentialStale` ends a tl;dv Connection for good — an
 * `apiKey` cannot renew and tl;dv cannot be repaired — so a `401` that is really one meeting's
 * refusal must never be read as a dead key. Every `401` inside `fetchObject` asks
 * `GET /meetings?limit=1` on the same key first, and the answer says which `401` it was.
 *
 * ⚠ None of this has been seen live, on tl;dv or on stage: it is insurance against the one
 * irreversible mistake this Source can make. The fake's `401` is tl;dv's own JSON envelope, which is
 * the only `401` anybody has ever had from it.
 */
describe("a meeting that refuses the key, under a key the listing still reads [spec §5.3]", () => {
  const MEETING_AT = "2026-01-05T10:30:00.000Z";
  const meetingRef = { sourceObjectId: idOf(1), kind: "meeting" } as const;
  /** The re-check is the connect probe's own call: page one, one meeting, no window. */
  const RECHECK_CALL = "page=1 limit=1";
  const aRecheck = (request: FakeTldvRequest): boolean =>
    request.pathname.endsWith("/meetings") && request.query.limit === "1";

  it("⚠⚠ lands the file with the refused transcript when the re-check reads, and keeps the Connection", async () => {
    const meeting = aMeeting(idOf(1), MEETING_AT);
    fake.add(meeting);
    fake.answerPart(idOf(1), "transcript", 401);

    const logged: string[] = [];
    const spy = vi.spyOn(Logger.prototype, "log").mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    const outcome = await read().finally(() => spy.mockRestore());
    const file = filesOf(outcome).get(pathOf(meeting));

    expect(file).toBe(expectedFile(meeting, { transcript: { state: "refused" } }));
    expect(file).toContain("_tl;dv does not share the transcript with you._");
    // The re-check sits between the refusal and the next part, and the notes are still asked for.
    expect(fake.callOrderOf(idOf(1))).toEqual(["meeting 200", "transcript 401", "listing 200", "notes 200"]);
    expect(outcome.connectionBroken).toBe(false);
    expect(needsReconnectMarks).toBe(0);
    expect(outcome.skipped).toEqual([]);

    // ⚠ One line, so a path nobody has seen live can be spotted in production: the connection, the
    // meeting and the part — and **never the key**.
    const [line, ...rest] = logged.filter((message) => message.includes("refuses a key"));
    expect(rest).toEqual([]);
    expect(line).toContain(CONNECTION_ID);
    expect(line).toContain(idOf(1));
    expect(line).toContain("transcript");
    expect(line).not.toContain(FAKE_TLDV_API_KEY);
  });

  it("⚠⚠ ends the Connection when the key died between the meeting and its transcript", async () => {
    fake.add(aMeeting(idOf(1), MEETING_AT));
    fake.before((request) => request.pathname.endsWith(`/meetings/${idOf(1)}/transcript`), () => fake.killKey(FAKE_TLDV_API_KEY));

    const outcome = await read();

    // The re-check asked the one question that tells a dead key from a refused meeting, and got the
    // answer that costs a reconnect. No file: there is no meeting to render without its parts.
    expect(fake.callOrderOf(idOf(1))).toEqual(["meeting 200", "transcript 401", "listing 401"]);
    expect(outcome.connectionBroken).toBe(true);
    expect(needsReconnectMarks).toBe(1);
    expect(outcome.files).toEqual([]);
    // ⚠ What a *later* read keeps of what an earlier one landed is `integration/tldv-read.test.ts`'s
    // — there is no Manifest here.
  });

  it("gives each refused part its own re-check: two re-checks, one file, both marks", async () => {
    const meeting = aMeeting(idOf(1), MEETING_AT);
    fake.add(meeting);
    fake.answerPart(idOf(1), "transcript", 401);
    fake.answerPart(idOf(1), "notes", 401);

    const outcome = await read();
    const file = filesOf(outcome).get(pathOf(meeting));

    expect(outcome.files).toHaveLength(1);
    expect(file).toBe(expectedFile(meeting, { transcript: { state: "refused" }, notes: { state: "refused" } }));
    expect(file).toContain("_tl;dv does not share the transcript with you._");
    expect(file).toContain("_tl;dv does not share the notes with you._");
    // ⚠ Two, not one: the key can die between the two calls, so one part's answer proves nothing
    // about the other's.
    expect(fake.callOrderOf(idOf(1))).toEqual([
      "meeting 200",
      "transcript 401",
      "listing 200",
      "notes 401",
      "listing 200",
    ]);
    expect(needsReconnectMarks).toBe(0);
  });

  it("⚠ makes a 401 on GET /meetings/{id} one skip with no file, once the re-check reads", async () => {
    const readable = aMeeting(idOf(1), "2026-01-03T10:00:00.000Z");
    fake.add(readable);
    fake.add(aMeeting(idOf(2), MEETING_AT));
    fake.answerMeeting(idOf(2), 401);

    const outcome = await read();

    // `itemGone`, exactly as a `403` there is: access to the meeting is lost, nothing to render.
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect(fake.callOrderOf(idOf(2))).toEqual(["meeting 401", "listing 200"]);
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(readable)]);
    expect(outcome.connectionBroken).toBe(false);
    expect(needsReconnectMarks).toBe(0);
  });

  it("re-checks on the addressed (Prepare) path too, years after the census last named the meeting", async () => {
    const meeting = aMeeting(idOf(1), MEETING_AT);
    fake.add(meeting);
    fake.answerPart(idOf(1), "notes", 401);

    const outcome = await readObjectsStoring(runtime, scope, CONNECTION_ID, [meetingRef]);

    expect(outcome.skipped).toEqual([]);
    expect(filesOf(outcome).get(pathOf(meeting))).toBe(expectedFile(meeting, { notes: { state: "refused" } }));
    expect(fake.callOrderOf(idOf(1))).toEqual(["meeting 200", "transcript 200", "notes 401", "listing 200"]);
    expect(needsReconnectMarks).toBe(0);
  });

  it("⚠ fails the read on a 403 to the re-check — a lapsed plan, which no reconnect could fix", async () => {
    fake.add(aMeeting(idOf(1), MEETING_AT));
    fake.answerPart(idOf(1), "transcript", 401);
    // §8's lapsed-plan row, answered to the light call: the re-check's own error is what is
    // thrown, so this is `fatal` — the read fails and the Connection stays `active`.
    fake.answerOnce(aRecheck, { status: 403, contentType: "application/json", body: '{"name":"ForbiddenError"}' });

    const { extractor, session, context } = directly();
    const thrown = await extractor.fetchObject(session, context, meetingRef).catch((error: unknown) => error);

    expect(plugin.errorClassifier(thrown).kind).toBe("fatal");
    expect(fake.callOrderOf(idOf(1))).toEqual(["meeting 200", "transcript 401", "listing 403"]);
  });

  it("⚠ retries a 401 to the re-check that is not tl;dv's own JSON — a stranger may not end a Connection", async () => {
    fake.add(aMeeting(idOf(1), MEETING_AT));
    fake.answerPart(idOf(1), "transcript", 401);
    // An edge in front of tl;dv answering for it. §8 reads that as `retry`, and the re-check inherits
    // the reading whole: only tl;dv's own JSON refusal may end a Connection that cannot be repaired.
    fake.answerOnce(aRecheck, { status: 401, contentType: "text/html", body: "<html>401</html>" });

    const { extractor, session, context } = directly();
    const thrown = await extractor.fetchObject(session, context, meetingRef).catch((error: unknown) => error);

    expect(plugin.errorClassifier(thrown).kind).toBe("retry");
  });

  it("⚠ never re-checks the walk's own 401 — the listing is the call that proves a key", async () => {
    fake.add(aMeeting(idOf(1), MEETING_AT));
    fake.killKey(FAKE_TLDV_API_KEY);

    const outcome = await read();

    // One call, and it stops: a second listing call would be a re-check of the very call that made
    // the claim, and `credentialStale` is immediate for a credential that cannot renew.
    expect(fake.listingCalls()).toEqual(["page=1 limit=100"]);
    expect(fake.listingCalls()).not.toContain(RECHECK_CALL);
    expect(outcome.connectionBroken).toBe(true);
    expect(needsReconnectMarks).toBe(1);
  });
});

// ── What a refusal costs the Connection  ────────────────────────────────────────────────

describe("the classifier, through the runtime", () => {
  it("⚠⚠ sends the Connection to needs_reconnect on tl;dv's own JSON 401, and asks nothing more", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    fake.killKey(FAKE_TLDV_API_KEY);

    const outcome = await read();

    expect(outcome.connectionBroken).toBe(true);
    expect(needsReconnectMarks).toBe(1);
    // An `apiKey` cannot renew, so there is no ladder and no second chance: one call, and it stops.
    expect(fake.requests).toHaveLength(1);
  });

  it("⚠⚠ a 401 that is not tl;dv's own JSON is retried, and the Connection stays active", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    // An edge in front of tl;dv. Every HTML answer ever seen was an nginx 502 or an Express page, and
    // a stranger's 401 must not end a Connection that cannot be repaired.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      fake.answerOnce(aListingPage("1"), { status: 401, contentType: "text/html", body: "<html>401</html>" });
    }

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.connectionBroken).toBe(false);
    expect(needsReconnectMarks).toBe(0);
    expect(fake.listingCalls()).toHaveLength(5);
  });

  it("⚠ a headerless 429 mid-walk pauses the bucket and the walk restarts, without a reconnect", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    // The likely shape: no `Retry-After`, no rate-limit header of any kind [live, 146 requests].
    fake.answerOnce(aListingPage("1"), { status: 429, contentType: "application/json", body: '{"name":"TooManyRequests"}' });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.connectionBroken).toBe(false);
    // The platform's own 60-second pause was taken on the injected clock, not the wall.
    expect(clock).toBeGreaterThanOrEqual(60 * SECOND);
    expect(filesOf(outcome).size).toBe(1);
  });

  it("⚠⚠ a headerless 429 in the body pass after progress is a portion boundary, and the next pulse resumes", async () => {
    // Twelve meetings: the body pass batches at four, so the first batches land before the refusal.
    const meetings = Array.from({ length: 12 }, (_unused, index) =>
      aMeeting(idOf(index + 1), new Date(Date.parse("2026-01-05T10:30:00.000Z") - index * MINUTE).toISOString()),
    );
    for (const meeting of meetings) fake.add(meeting);
    // The ninth meeting's own call, so two whole batches have been exported by the time it arrives.
    fake.answerOnce((request) => request.pathname.endsWith(`/meetings/${idOf(9)}`), {
      status: 429,
      contentType: "application/json",
      body: '{"name":"TooManyRequests"}',
    });

    const outcome = await read();

    // The pass ends with the bodies it has: the census is whole, so the permit is earned — and the
    // Connection is neither broken nor re-read from the top.
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(censusOf(outcome)).toHaveLength(12);
    expect(outcome.connectionBroken).toBe(false);
    expect(filesOf(outcome).size).toBeGreaterThan(0);
    expect(filesOf(outcome).size).toBeLessThan(12);
    // ⚠ The remembered count is **withheld**, which is what makes the next pulse census again and
    // the version diff resume at the first meeting that did not land.
    expect(outcome.cursor).toBeUndefined();

    // The next pulse: the walk again, and only the meetings the first pass did not land.
    const landed = new Set([...filesOf(outcome).keys()]);
    fake.requests.length = 0;
    const resumed = await read();
    for (const meeting of meetings) {
      if (!landed.has(pathOf(meeting))) expect(filesOf(resumed).has(pathOf(meeting)), meeting.id).toBe(true);
    }
    expect(resumed.cursor).toBe(JSON.stringify({ listed: 12 }));
  }, 30_000);

  it("⚠ a 429 carrying Retry-After: 7 waits at least those seven seconds before walking again", async () => {
    for (let index = 1; index <= 101; index += 1) {
      fake.add(aMeeting(idOf(index), new Date(Date.parse("2026-01-05T10:30:00.000Z") - index * MINUTE).toISOString()));
    }
    fake.answerOnce(aListingPage("2"), {
      status: 429,
      contentType: "application/json",
      headers: { "retry-after": "7" },
      body: '{"name":"TooManyRequests"}',
    });

    const outcome = await read();
    const listing = fake.requests.filter((request) => request.pathname.endsWith("/meetings"));
    const refusedAt = listing.find((request) => request.status === 429)?.at ?? 0;
    const resumedAt = listing.filter((request) => request.at > refusedAt).map((request) => request.at);

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(Math.min(...resumedAt) - refusedAt).toBeGreaterThanOrEqual(7 * SECOND);
    expect(filesOf(outcome).size).toBe(101);
  }, 30_000);
});

// ── The lane  ───────────────────────────────────────────────────────────────────────────

describe("the request budget, spent through the real transport", () => {
  it("⚠ passes at most a hundred and thirty calls in any sixty seconds", async () => {
    // Fifty meetings: one listing page and three calls each — a hundred and fifty-one.
    for (let index = 1; index <= 50; index += 1) {
      fake.add(aMeeting(idOf(index), new Date(Date.parse("2026-01-05T10:30:00.000Z") - index * MINUTE).toISOString()));
    }

    await read();

    const stamps = fake.requests.map((request) => request.at);
    expect(stamps.length).toBeGreaterThan(130);
    // capacity 10 + refill 120 is the most a token bucket lets through in any window.
    for (const start of stamps) {
      expect(stamps.filter((at) => at >= start && at < start + MINUTE).length).toBeLessThanOrEqual(130);
    }
  }, 60_000);

  it("refuses to reach a host the declaration does not name", async () => {
    const { session } = directly();

    await expect(session.http().send({ method: "GET", url: "https://pasta.tldv.io/v1alpha1/meetings" })).rejects.toThrow();
  });
});

// ── The keys never sent, and the fields never read ───────────────────────────────────────────────

describe("what tl;dv sends and this Source ignores [spec §6.2]", () => {
  it("moves neither the file nor the version when only a non-projected field changes", async () => {
    const meeting = aMeeting(idOf(1), "2026-01-05T10:30:00.000Z");
    fake.add(meeting);
    const before = tldvVersion(idOf(1), projectionOf(meeting), NOW);

    const changed = { ...meeting, template: {}, phoneNumber: "+100", extraProperties: { conferenceId: "zzz-zzzz-zzz" } };
    expect(tldvVersion(idOf(1), projectionOf(changed), NOW)).toBe(before);

    const outcome = await read();
    const file = filesOf(outcome).get(pathOf(meeting)) ?? "";
    expect(file).not.toContain("ai-topics");
    expect(file).not.toContain("abc-defg-hij");
  });

  it("never calls /download, /health or POST /meetings/import", async () => {
    fake.add(aMeeting(idOf(1), "2026-01-05T10:30:00.000Z"));
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await read();
    spy.mockRestore();

    for (const request of fake.requests) {
      expect(request.method).toBe("GET");
      expect(request.pathname).not.toContain("/download");
      expect(request.pathname).not.toContain("/health");
      expect(request.pathname).not.toContain("/import");
    }
  });
});
