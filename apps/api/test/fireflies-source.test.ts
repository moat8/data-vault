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
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import type { CensusExtractor, ExtractorContext, SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import type { FirefliesConfig } from "../src/modules/ingestion/sources/fireflies/config.js";
import { FirefliesConnectionUnidentified } from "../src/modules/ingestion/sources/fireflies/errors.js";
import {
  FIREFLIES_SOURCE_TYPE,
  FirefliesAccountUnidentifiable,
  defineFirefliesSource,
} from "../src/modules/ingestion/sources/fireflies/fireflies.js";
import { renderFirefliesMeeting } from "../src/modules/ingestion/sources/fireflies/normalizer.js";
import { projectFirefliesMeeting } from "../src/modules/ingestion/sources/fireflies/projection.js";
import type { FirefliesMeetingRaw } from "../src/modules/ingestion/sources/fireflies/raw.js";
import { firefliesAgeBand, firefliesVersion } from "../src/modules/ingestion/sources/fireflies/version.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import {
  FAKE_FIREFLIES_API_KEY,
  FAKE_FIREFLIES_LEAKED_EMAIL,
  FAKE_FIREFLIES_USER,
  type FakeFireflies,
  type FakeFirefliesMeetingInput,
  type FakeFirefliesRequest,
  firefliesError,
  startFakeFireflies,
} from "./support/fake-fireflies.js";
import {
  GOLDEN_CONNECTION_NAME,
  GOLDEN_SENTENCES,
  GOLDEN_SUMMARY,
  GOLDEN_USER_ID,
  aFirefliesMeeting,
  aProcessingFirefliesMeeting,
  firefliesRawOf,
} from "./support/fireflies-meeting.js";
import { type StoredRead, readStoring } from "./support/stored-read.js";

/**
 * **The Fireflies Source, driven through the real `SourceRuntime` against a fake Fireflies** — seam 1
 * [fireflies-connector spec, Testing Decisions]. The plugin is registered and handed to the runtime;
 * the census branch, the body pass, the budgeted transport, the classifier and the `Exporter` are
 * real. Only the Connection lookup and the credential store are stood in for.
 *
 * ⚠ No database, so every census entry compares unequal and every named meeting is fetched: the
 * version *diff* is `integration/fireflies-read.test.ts`'s. File bytes are compared only through
 * `renderFirefliesMeeting` [D9].
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000f101";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000f102";
const scope = { vaultId: VAULT_ID } as never;

const ACCOUNT = GOLDEN_USER_ID;
const CONNECTION_NAME = GOLDEN_CONNECTION_NAME;
const ACCOUNT_SEGMENT = `${CONNECTION_NAME}__${ACCOUNT}`;

/** The plugin's clock: the census's pass start and every fetch's band. */
const NOW = Date.parse("2026-09-30T10:00:00Z");
const SECOND = 1_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let fake: FakeFireflies;
let plugin: SourcePlugin;
let runtime: SourceRuntime;
let budget: RecordingBudget;
let clock: number;
let providerAccountId: string | null;
let needsReconnectMarks: number;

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
  // The wall clock's own value: the runtime pauses a bucket until an instant read off `Date.now()`.
  clock = Date.now();
  providerAccountId = ACCOUNT;
  needsReconnectMarks = 0;
  fake = await startFakeFireflies({ now: () => clock });

  const registry = new SourceRegistry();
  plugin = defineFirefliesSource(fake.endpoints, () => NOW) as SourcePlugin;
  registry.register(plugin);

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: FIREFLIES_SOURCE_TYPE,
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
      sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: FAKE_FIREFLIES_API_KEY }) }),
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
    new ExponentialBackoffRetryPolicy({ maxAttempts: 5, baseDelayMs: 0, maxDelayMs: 5, random: () => 0 }),
    renewal as never,
    new InMemoryReadProgress(),
  );
});

afterEach(async () => {
  await fake?.close();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────

/** The golden meeting with its own id and start. */
const aMeeting = (id: string, date: number, extra: Partial<FakeFirefliesMeetingInput> = {}): FakeFirefliesMeetingInput =>
  aFirefliesMeeting({ id, date, transcript_url: `https://app.fireflies.ai/view/${id}`, ...extra });

const at = (iso: string): number => Date.parse(iso);

/** The bytes the Normalizer renders for a seeded meeting, as `fetchObject` should have found it. */
const expectedFile = (meeting: FakeFirefliesMeetingInput, given: Partial<FirefliesMeetingRaw> = {}): string =>
  renderFirefliesMeeting(
    firefliesRawOf(meeting, { band: firefliesAgeBand(projectFirefliesMeeting(meeting), NOW), ...given }),
  );

/** `fireflies/<name>__<user_id>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<id>.md`, written out by hand. */
const pathOf = (meeting: FakeFirefliesMeetingInput): string => {
  const day = new Date(meeting.date as number).toISOString().slice(0, 10);
  return `fireflies/${ACCOUNT_SEGMENT}/${day.slice(0, 4)}/${day.slice(5, 7)}/${day} ${meeting.title}__${meeting.id}.md`;
};

const read = (): Promise<StoredRead> => readStoring(runtime, scope, { connectionId: CONNECTION_ID });

const filesOf = (outcome: StoredRead): Map<string, string> =>
  new Map(outcome.files.map((file) => [file.object.path, Buffer.from(file.content ?? []).toString("utf8")]));

/** The census, or `undefined` for a read that earned no deletion permit. */
const censusOf = (outcome: StoredRead): readonly { readonly sourceObjectId: string; readonly version: string }[] | undefined =>
  outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.census : undefined;

const isListing = (skip: number) => (request: FakeFirefliesRequest) =>
  request.operation === "transcripts" && request.variables.skip === skip;

/** The Extractor alone, over a plain transport — for the questions that are its own. */
function directly(): {
  readonly extractor: CensusExtractor<FirefliesConfig, FirefliesMeetingRaw>;
  readonly session: RuntimeSourceSession;
  readonly context: ExtractorContext<FirefliesConfig>;
} {
  const source = defineFirefliesSource(fake.endpoints, () => NOW);
  return {
    extractor: source.extractor as CensusExtractor<FirefliesConfig, FirefliesMeetingRaw>,
    session: connectSession(FAKE_FIREFLIES_API_KEY),
    context: { config: {}, connectionId: CONNECTION_ID, cursor: undefined, pathName: CONNECTION_NAME, mode: "full", providerAccountId: ACCOUNT },
  };
}

const connectSession = (key: string): RuntimeSourceSession =>
  new RuntimeSourceSession({
    sourceType: FIREFLIES_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [fake.host], authorize: tokenAuthorizer(plugin.authKind, key) }),
  });

/** Every line the Nest logger was handed while `act` ran. */
async function logsOf<T>(act: () => Promise<T>): Promise<{ readonly result: T; readonly lines: string[] }> {
  const lines: string[] = [];
  const spies = (["log", "warn", "error", "debug", "verbose"] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    }),
  );
  try {
    return { result: await act(), lines };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

// ── The declaration ──────────────────────────────────────────────────────────────────────────────

describe("the slots [spec §1]", () => {
  it("declares a pasted Bearer key, an empty config, a census and an hour flat", () => {
    expect(plugin.sourceType).toBe("fireflies");
    expect(plugin.display).toMatchObject({ name: "Fireflies", accountNameInPaths: true });
    expect(plugin.authKind).toEqual({ kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [fake.host] });
    expect(plugin.configSchema.parse({})).toEqual({});
    expect(plugin.enumeration).toEqual({ kind: "census" });
    expect(plugin.prepare).toBe("byObject");
    expect(plugin.selection).toBeNull();
    expect(plugin.minReadInterval).toEqual({ floorMs: 3_600_000, passMultiple: 0 });
    expect(plugin.longReads).toBe(false);
    expect(plugin.experimental).toBe(false);
    expect(plugin.budget).toEqual({ [fake.host]: { quota: "fireflies", capacity: 10, refillPerMinute: 48, costPerCall: 1 } });
  });

  it("⚠ boots: the real declaration passes every registry tooth", () => {
    expect(() => new SourceRegistry().register(defineFirefliesSource() as SourcePlugin)).not.toThrow();
  });
});

describe("providerAccount — one user call [spec §2]", () => {
  it("answers user_id as the account and the name as the Connection's name, off one call", async () => {
    await expect(plugin.providerAccount(connectSession(FAKE_FIREFLIES_API_KEY))).resolves.toEqual({
      account: FAKE_FIREFLIES_USER.user_id,
      credentialOwner: null,
      accountName: FAKE_FIREFLIES_USER.name,
    });
    expect(fake.requests.map((request) => request.operation)).toEqual(["user"]);
  });

  it("falls back to the email when the user has no name", async () => {
    fake.setUser({ user_id: "u_0000000001", email: "owner@example.com", name: null });

    await expect(plugin.providerAccount(connectSession(FAKE_FIREFLIES_API_KEY))).resolves.toMatchObject({
      accountName: "owner@example.com",
    });
  });

  it("⚠ fails closed on a user without a user_id — fatal, the route's request_failed", async () => {
    fake.setUser({ email: "owner@example.com" });

    const error = await plugin.providerAccount(connectSession(FAKE_FIREFLIES_API_KEY)).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(FirefliesAccountUnidentifiable);
    expect(plugin.errorClassifier(error).kind).toBe("fatal");
  });

  it("⚠ a key Fireflies refuses is credentialStale — the route's token_rejected", async () => {
    const error = await plugin.providerAccount(connectSession("a-key-fireflies-never-issued")).catch((cause: unknown) => cause);

    expect(plugin.errorClassifier(error).kind).toBe("credentialStale");
  });
});

// ── The census  ─────────────────────────────────────────────────────────────────────────

describe("a first read", () => {
  it("lands one file per meeting, rendered exactly as the Normalizer renders it", async () => {
    const first = aMeeting("mtg-first", at("2026-09-23T13:30:00Z"));
    const second = aMeeting("mtg-second", at("2026-09-25T09:00:00Z"), { title: "Design review" });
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
    expect(pathOf(first)).toBe(`fireflies/Owner Person__u_0000000001/2026/09/2026-09-23 Weekly sync__mtg-first.md`);
  });

  it("⚠ names the corpus newest first by date, ties by id descending, each with its version", async () => {
    const tied = at("2026-09-24T09:00:00Z");
    const meetings = [
      aMeeting("mtg-a", at("2026-09-23T09:00:00Z")),
      aMeeting("mtg-b", tied),
      aMeeting("mtg-c", tied),
      aMeeting("mtg-d", at("2026-09-25T09:00:00Z")),
    ];
    for (const meeting of meetings) fake.add(meeting);

    const census = censusOf(await read());

    expect(census?.map((entry) => entry.sourceObjectId)).toEqual(["mtg-d", "mtg-c", "mtg-b", "mtg-a"]);
    const [newest] = meetings.slice(-1);
    expect(census?.[0]?.version).toBe(firefliesVersion("mtg-d", projectFirefliesMeeting(newest as FakeFirefliesMeetingInput), NOW));
  });

  it("walks toDate = the pass's start, fifty at a time, until a page comes back short", async () => {
    for (let index = 0; index < 101; index += 1) fake.add(aMeeting(`mtg-${index}`, at("2026-09-20T09:00:00Z") - index * MINUTE));

    const outcome = await read();

    const toDate = new Date(NOW).toISOString();
    expect(fake.listingCalls()).toEqual([
      `toDate=${toDate} limit=50 skip=0`,
      `toDate=${toDate} limit=50 skip=50`,
      `toDate=${toDate} limit=50 skip=100`,
    ]);
    expect(censusOf(outcome)).toHaveLength(101);
    expect(fake.requests.filter(isListing(0))[0]?.query).not.toMatch(/mine|fromDate/);
  }, 30_000);

  it("spends every call from the one lane, bucketed on the user_id [spec §7]", async () => {
    fake.add(aMeeting("mtg-one", at("2026-09-23T13:30:00Z")));

    await read();

    expect(new Set(budget.spends)).toEqual(new Set([`fireflies:${ACCOUNT}`]));
    // One listing page, then one call for the meeting.
    expect(budget.spends).toHaveLength(2);
  });
});

describe("what the walk is allowed to call absent [spec §4.2]", () => {
  it("⚠⚠ de-duplicates a meeting inserted on top mid-walk, and voids the census", async () => {
    for (let index = 0; index < 50; index += 1) fake.add(aMeeting(`mtg-${index}`, at("2026-09-20T09:00:00Z") - index * MINUTE));
    // Listed before `toDate` — a late upload of an older recording — so the pin does not hold it back:
    // it lands on top of page one after page one was answered and pushes the last item onto page two.
    fake.before(isListing(50), () => fake.add(aMeeting("mtg-new", at("2026-09-21T09:00:00Z"))));

    const outcome = await read();

    expect(censusOf(outcome)).toBeUndefined();
    // Every meeting the walk saw lands once; the newcomer is the next pass's.
    expect(filesOf(outcome).size).toBe(50);
  });

  it("holds back a meeting listed after the pass began — toDate pins the walk", async () => {
    fake.add(aMeeting("mtg-old", at("2026-09-23T13:30:00Z")));
    fake.add(aMeeting("mtg-late", NOW + MINUTE));

    const outcome = await read();

    expect(censusOf(outcome)?.map((entry) => entry.sourceObjectId)).toEqual(["mtg-old"]);
  });

  it("⚠⚠ ends the walk and voids the census when Fireflies refuses a deep skip [spec §4.2]", async () => {
    for (let index = 0; index < 50; index += 1) fake.add(aMeeting(`mtg-${index}`, at("2026-09-20T09:00:00Z") - index * MINUTE));
    fake.answerOnce(isListing(50), firefliesError("invalid_arguments", 400));

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).not.toBe("failed");
    expect(censusOf(outcome)).toBeUndefined();
    expect(fake.listingCalls()).toHaveLength(2);
    expect(filesOf(outcome).size).toBe(50);
  });

  it("⚠⚠ voids the census on an empty walk", async () => {
    const outcome = await read();

    expect(censusOf(outcome)).toBeUndefined();
    expect(outcome.files).toEqual([]);
  });

  it("⚠⚠ leaves an item without a date out, voids the census, and lands the rest", async () => {
    const placed = aMeeting("mtg-placed", at("2026-09-23T13:30:00Z"));
    fake.add(placed);
    fake.add({ ...aMeeting("mtg-undated", at("2026-09-24T13:30:00Z")), date: null, listedAt: at("2026-09-24T13:30:00Z") });

    const outcome = await read();

    expect(censusOf(outcome)).toBeUndefined();
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(placed)]);
  });

  it("⚠⚠ treats a date outside what a Date can hold as no date — voided, and the pass does not fall over", async () => {
    const placed = aMeeting("mtg-placed", at("2026-09-23T13:30:00Z"));
    fake.add(placed);
    fake.add({ ...aMeeting("mtg-far", -1e20), listedAt: at("2026-09-24T13:30:00Z") });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).not.toBe("failed");
    expect(censusOf(outcome)).toBeUndefined();
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(placed)]);
  });

  it("⚠ fails the read, before any call, when the Connection names no account", async () => {
    providerAccountId = null;
    fake.add(aMeeting("mtg-one", at("2026-09-23T13:30:00Z")));

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(fake.requests).toEqual([]);
    expect(outcome.connectionBroken).toBe(false);
  });

  it("refuses a fetch without a path name — the folder may not be invented", async () => {
    const { extractor, session, context } = directly();

    await expect(
      extractor.fetchObject(session, { ...context, pathName: null }, { sourceObjectId: "mtg-one", kind: "meeting" }),
    ).rejects.toThrow(FirefliesConnectionUnidentified);
    expect(fake.requests).toEqual([]);
  });
});

// ── fetchObject  ────────────────────────────────────────────────────────────────────────

describe("one meeting, and what its answer makes of the parts [spec §5.3]", () => {
  it("is one transcript(id) call", async () => {
    fake.add(aMeeting("mtg-one", at("2026-09-23T13:30:00Z")));

    await read();

    expect(fake.fetchCallsOf("mtg-one")).toEqual(["full ok"]);
  });

  it("⚠ lands a processing meeting with both parts not ready, and heals it once Fireflies has finished", async () => {
    const processing = aProcessingFirefliesMeeting({ id: "mtg-fresh", date: NOW - 2 * 60 * MINUTE });
    fake.add(processing);

    const first = await read();
    expect(filesOf(first).get(pathOf(processing))).toBe(
      expectedFile(processing, { transcript: { state: "notReady" }, summary: { state: "notReady" } }),
    );

    fake.update("mtg-fresh", { meeting_info: { summary_status: "processed" }, sentences: GOLDEN_SENTENCES, summary: GOLDEN_SUMMARY });
    const processed = { ...processing, meeting_info: { summary_status: "processed" }, sentences: GOLDEN_SENTENCES, summary: GOLDEN_SUMMARY };
    const second = await read();

    // `summary_status` is in the digest: the flip moves the version for one light call.
    expect(censusOf(second)?.[0]?.version).not.toBe(censusOf(first)?.[0]?.version);
    expect(filesOf(second).get(pathOf(processing))).toBe(expectedFile(processed));
  });

  it("marks a summary Fireflies failed or skipped as not provided", async () => {
    const failed = aMeeting("mtg-failed", at("2026-09-23T13:30:00Z"), { meeting_info: { summary_status: "failed" }, summary: null });
    fake.add(failed);

    const outcome = await read();

    expect(filesOf(outcome).get(pathOf(failed))).toBe(expectedFile(failed, { summary: { state: "notProvided" } }));
  });

  it.each([
    ["failed", "notProvided"],
    ["processing", "notReady"],
  ] as const)("reads a %s summary whose only text is an extended section's title as %s — the title alone is not rendered", async (status, state) => {
    const meeting = aMeeting("mtg-titled", at("2026-09-23T13:30:00Z"), {
      meeting_info: { summary_status: status },
      summary: { overview: " ", extended_sections: [{ title: "Notes", content: null }] },
    });
    fake.add(meeting);
    const { extractor, session, context } = directly();

    const entity = await extractor.fetchObject(session, context, { sourceObjectId: "mtg-titled", kind: "meeting" });

    expect(entity.raw.summary).toEqual({ state });
  });

  it("⚠ a meeting deleted between the census and its fetch is itemGone — the permit survives", async () => {
    const kept = aMeeting("mtg-kept", at("2026-09-23T13:30:00Z"));
    fake.add(kept);
    fake.add(aMeeting("mtg-gone", at("2026-09-24T13:30:00Z")));
    fake.before((request) => request.operation === "transcript" && request.variables.id === "mtg-gone", () => fake.remove("mtg-gone"));

    const outcome = await read();

    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect(censusOf(outcome)?.map((entry) => entry.sourceObjectId)).toEqual(["mtg-gone", "mtg-kept"]);
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(kept)]);
  });

  it("⚠⚠ lands a meeting whose parts refuse the key with both parts refused, and the read succeeds", async () => {
    const refusing = aMeeting("mtg-paid", at("2026-09-23T13:30:00Z"));
    fake.add(refusing);
    fake.refuse("mtg-paid", { code: "paid_required", scope: "parts" });

    const { result: outcome, lines } = await logsOf(read);

    expect(filesOf(outcome).get(pathOf(refusing))).toBe(
      expectedFile(refusing, { transcript: { state: "refused" }, summary: { state: "refused" } }),
    );
    expect(fake.fetchCallsOf("mtg-paid")).toEqual(["full paid_required", "light ok"]);
    expect(outcome.skipped).toEqual([]);
    expect(censusOf(outcome)).toHaveLength(1);
    expect(outcome.connectionBroken).toBe(false);
    // ⚠ One line, with the code — and never Fireflies' message.
    expect(lines.some((line) => line.includes("mtg-paid") && line.includes("paid_required"))).toBe(true);
    expect(lines.join("\n")).not.toContain(FAKE_FIREFLIES_LEAKED_EMAIL);
  });

  it("⚠ a meeting that refuses the key even its listing fields is itemGone — access lost, one skip", async () => {
    const kept = aMeeting("mtg-kept", at("2026-09-23T13:30:00Z"));
    fake.add(kept);
    fake.add(aMeeting("mtg-closed", at("2026-09-24T13:30:00Z")));
    fake.refuse("mtg-closed", { code: "forbidden", scope: "all" });

    const outcome = await read();

    expect(fake.fetchCallsOf("mtg-closed")).toEqual(["full forbidden", "light forbidden"]);
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect([...filesOf(outcome).keys()]).toEqual([pathOf(kept)]);
    expect(needsReconnectMarks).toBe(0);
  });

  it.each([
    ["an HTML 200", { status: 200, contentType: "text/html", body: "<html>maintenance</html>" }, "retry"],
    ["auth_failed", firefliesError("auth_failed", 401), "credentialStale"],
  ] as const)("⚠ throws the light re-read's own error when it fails some other way — %s", async (_what, answer, kind) => {
    fake.add(aMeeting("mtg-paid", at("2026-09-23T13:30:00Z")));
    fake.refuse("mtg-paid", { code: "paid_required", scope: "parts" });
    fake.answerOnce((request) => request.operation === "transcript" && !request.query.includes("sentences"), answer);
    const { extractor, session, context } = directly();

    const thrown = await extractor.fetchObject(session, context, { sourceObjectId: "mtg-paid", kind: "meeting" }).catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(ObjectReadFailure);
    expect((thrown as ObjectReadFailure).failure).not.toMatchObject({ code: "paid_required" });
    expect(plugin.errorClassifier(thrown).kind).toBe(kind);
  });

  it("refuses an object id nobody could fetch before any request is made", async () => {
    const { extractor, session, context } = directly();

    const thrown = await extractor.fetchObject(session, context, { sourceObjectId: "", kind: "meeting" }).catch((e: unknown) => e);

    expect(plugin.errorClassifier(thrown).kind).toBe("itemGone");
    expect(fake.requests).toEqual([]);
  });
});

// ── What a refusal costs the Connection  ────────────────────────────────────────────────

describe("the classifier, through the runtime", () => {
  it("⚠⚠ sends the Connection to needs_reconnect on auth_failed, and asks nothing more", async () => {
    fake.add(aMeeting("mtg-one", at("2026-09-23T13:30:00Z")));
    fake.killKey(FAKE_FIREFLIES_API_KEY);

    const outcome = await read();

    expect(outcome.connectionBroken).toBe(true);
    expect(needsReconnectMarks).toBe(1);
    expect(fake.requests).toHaveLength(1);
  });

  it("⚠ pauses the bucket for retryAfter − now on too_many_requests, and no longer", async () => {
    fake.add(aMeeting("mtg-one", at("2026-09-23T13:30:00Z")));
    // `retryAfter` is ms since the epoch, against the classifier's own clock.
    fake.answerOnce(isListing(0), firefliesError("too_many_requests", 429, { retryAfter: Date.now() + 7 * SECOND }));

    const outcome = await read();
    const listing = fake.requests.filter(isListing(0));

    expect(outcome.enumeration.result.outcome).toBe("completed");
    const waited = (listing[1]?.at ?? 0) - (listing[0]?.at ?? 0);
    expect(waited).toBeGreaterThanOrEqual(6 * SECOND);
    // The platform's own pause is sixty seconds: shorter proves `retryAfter` was read.
    expect(waited).toBeLessThan(60 * SECOND);
    expect(filesOf(outcome).size).toBe(1);
  });

  it("⚠ retries a 200 that is an HTML page, and the Connection stays active", async () => {
    fake.add(aMeeting("mtg-one", at("2026-09-23T13:30:00Z")));
    fake.answerOnce(isListing(0), { status: 200, contentType: "text/html", body: "<html>maintenance</html>" });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(fake.requests.filter(isListing(0))).toHaveLength(2);
    expect(outcome.connectionBroken).toBe(false);
  });

  it("⚠ never lets an error's message reach a log line or a reason", async () => {
    fake.add(aMeeting("mtg-one", at("2026-09-23T13:30:00Z")));
    for (let attempt = 0; attempt < 5; attempt += 1) fake.answerOnce(isListing(0), firefliesError("invariant_violation", 500));

    const { result: outcome, lines } = await logsOf(read);

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(JSON.stringify(outcome.enumeration.result)).not.toContain(FAKE_FIREFLIES_LEAKED_EMAIL);
    expect(lines.join("\n")).not.toContain(FAKE_FIREFLIES_LEAKED_EMAIL);
  });
});

describe("the lane [spec §7]", () => {
  it("passes at most fifty-eight calls in any sixty seconds", async () => {
    for (let index = 0; index < 70; index += 1) fake.add(aMeeting(`mtg-${index}`, at("2026-09-20T09:00:00Z") - index * DAY));

    await read();

    const stamps = fake.requests.map((request) => request.at);
    expect(stamps.length).toBeGreaterThan(58);
    // capacity 10 + refill 48 is the most a token bucket lets through in any window.
    for (const start of stamps) {
      expect(stamps.filter((stamp) => stamp >= start && stamp < start + MINUTE).length).toBeLessThanOrEqual(58);
    }
  }, 60_000);
});
