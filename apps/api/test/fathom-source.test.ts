import { createOutboundAddressGuard } from "../src/platform/net/outbound-address-guard.js";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TokenResponse, exchangeAuthorizationCode } from "../src/modules/connections/oauth-token-endpoint.js";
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
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { type StoredRead, readObjectsStoring, readStoring } from "./support/stored-read.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import type { FathomConfig } from "../src/modules/ingestion/sources/fathom/config.js";
import { classifyFathomError } from "../src/modules/ingestion/sources/fathom/errors.js";
import {
  FATHOM_SOURCE_TYPE,
  FathomAccountUnidentifiable,
  defineFathomSource,
} from "../src/modules/ingestion/sources/fathom/fathom.js";
import type { FathomMeeting, FathomTranscriptSegment } from "../src/modules/ingestion/sources/fathom/fathom-api.js";
import { renderFathomMeeting } from "../src/modules/ingestion/sources/fathom/normalizer.js";
import { fathomSourceObjectId } from "../src/modules/ingestion/sources/fathom/paths.js";
import { projectFathomMeeting } from "../src/modules/ingestion/sources/fathom/projection.js";
import type { FathomMeetingRaw, FathomPart } from "../src/modules/ingestion/sources/fathom/raw.js";
import { type FathomAgeBand, fathomAgeBand, fathomVersion } from "../src/modules/ingestion/sources/fathom/version.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeFathom, type FakeFathomMeetingInput, startFakeFathom } from "./support/fake-fathom.js";
import { GOLDEN_SUMMARY, GOLDEN_TRANSCRIPT, aFathomListedMeeting } from "./support/fathom-meeting.js";

/**
 * **The Fathom Source, driven through the real `SourceRuntime` against a fake Fathom** — seam 1, the
 * load-bearing one [spec, Testing Decisions].
 *
 * The **plugin** is registered and handed to the runtime, so every declaration in `fathom.ts` has a
 * caller here. Everything between the plugin and the socket is real: the runtime's census branch and
 * its refusal to construct a census the Extractor voided, its body pass of four, the budgeted
 * transport with the host allowlist, **the two buckets and the heavy lane's single slot**, the
 * classifier, and the `Exporter` with its path rules. Only the Connection lookup and the credential
 * store are stood in for.
 *
 * ⚠ **The version *diff* and reconciliation are not proved here** — no database, so every census
 * entry compares unequal and every named meeting is fetched. `integration/fathom-read.test.ts` holds
 * that half: a late transcript arriving at the next band, a meeting retired, an empty walk retiring
 * nothing. What this file proves of the census is its **input** — the versions — and its
 * **presence**, which is the deletion permit.
 *
 * ⚠ Read `support/fake-fathom.ts`'s header for what a fake Fathom can and cannot prove.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000fa01";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000fa02";
const scope = { vaultId: VAULT_ID } as never;

const USER_ID = 3_000_000;
const ACCOUNT = String(USER_ID);
/** The plugin's clock: the census's pass start and every fetch's band. */
const NOW = Date.parse("2026-09-11T10:00:00Z");
const MINUTE = 60_000;

let fake: FakeFathom;
let plugin: SourcePlugin;
let runtime: SourceRuntime;
let budget: RecordingBudget;
let accessToken: string;
/** The budget's clock, and the fake's rate windows run on it too: a bucket waits without sleeping. */
let clock: number;
/** What the Connection row says its account is; `null` stands for a column never bound. */
let providerAccountId: string | null;
/** How often the runtime asked for a renewal. */
let renewals: number;
/** How often the runtime sent the Connection to `needs_reconnect`. */
let needsReconnectMarks: number;

/** Which quota each spend landed in — the two-bucket claim, made observable. */
class RecordingBudget implements RequestBudget {
  readonly spends: string[] = [];
  readonly #inner: InMemoryRequestBudget;

  constructor(inner: InMemoryRequestBudget) {
    this.#inner = inner;
  }

  async spend(key: BudgetKey, declaration: RequestBudgetDeclaration, signal: AbortSignal): Promise<void> {
    this.spends.push(key.quota);
    await this.#inner.spend(key, declaration, signal);
  }

  pause(key: BudgetKey, untilMs: number): void {
    this.#inner.pause(key, untilMs);
  }
}

beforeEach(async () => {
  clock = 0;
  providerAccountId = ACCOUNT;
  renewals = 0;
  needsReconnectMarks = 0;
  fake = await startFakeFathom({ userId: USER_ID, now: () => clock });
  const pair = fake.doorkeeper.grant();
  accessToken = pair.accessToken;

  const registry = new SourceRegistry();
  plugin = defineFathomSource(fake.endpoints, () => NOW) as SourcePlugin;
  registry.register(plugin);

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: FATHOM_SOURCE_TYPE,
      displayName: "Fathom 1",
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
      sourceCredentialForTest({ connectionId: CONNECTION_ID, kind: "oauth2-refresh", secret: JSON.stringify(pair) }),
  };
  // Renewal takes a database lock and is proved in `integration/credential-renewal.test.ts`; a
  // re-check racing one is `integration/fathom-read.test.ts`'s. Here it is only counted.
  const renewal = {
    renew: async () => {
      renewals += 1;
      throw new CredentialRenewalNotBuilt("oauth2-refresh");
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
    new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 5, random: () => 0 }),
    renewal as never,
    new InMemoryReadProgress(),
  );
});

afterEach(async () => {
  await fake?.close();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────

/** A meeting the fake lists, `aFathomListedMeeting`'s golden shape with its own id and instant. */
function aMeeting(
  recordingId: number,
  createdAt: string,
  extra: Partial<FakeFathomMeetingInput> = {},
): FakeFathomMeetingInput {
  return {
    ...aFathomListedMeeting({ recording_id: recordingId, created_at: createdAt, url: `https://fathom.video/calls/${recordingId}` }),
    transcriptSegments: GOLDEN_TRANSCRIPT,
    summaryMarkdown: GOLDEN_SUMMARY,
    ...extra,
  };
}

/** As `fetchObject` should have found it. */
function expectedFile(
  meeting: FakeFathomMeetingInput,
  parts: { readonly transcript?: FathomPart<readonly FathomTranscriptSegment[]>; readonly summary?: FathomPart<string> } = {},
  band: FathomAgeBand = fathomAgeBand(meeting.created_at, NOW),
): string {
  const raw: FathomMeetingRaw = {
    recordingId: meeting.recording_id,
    account: ACCOUNT,
    listing: projectFathomMeeting(meeting as FathomMeeting),
    transcript: parts.transcript ?? { state: "present", content: meeting.transcriptSegments ?? [] },
    summary: parts.summary ?? { state: "present", content: meeting.summaryMarkdown ?? "" },
    band,
  };
  return renderFathomMeeting(raw);
}

/** `count` meetings a minute apart, newest last in the argument order. */
function manyMeetings(count: number, firstId = 200_000_001): FakeFathomMeetingInput[] {
  return Array.from({ length: count }, (_unused, index) =>
    aMeeting(firstId + index, new Date(Date.parse("2026-08-01T09:00:00Z") + index * 60_000).toISOString().replace(".000Z", "Z")),
  );
}

const read = (): Promise<StoredRead> => readStoring(runtime, scope, { connectionId: CONNECTION_ID });

const filesOf = (outcome: StoredRead): Map<string, string> =>
  new Map(outcome.files.map((file) => [file.object.path, Buffer.from(file.content ?? []).toString("utf8")]));

/** The census, or `undefined` for a read that earned no deletion permit — see `slack-source.test.ts`. */
const censusOf = (outcome: StoredRead): readonly { readonly sourceObjectId: string }[] | undefined =>
  outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.census : undefined;

const listingRequests = () => fake.requests.filter((request) => request.pathname.endsWith("/meetings"));

/** The Extractor alone, over a plain transport — for the questions that are `fetchObject`'s own. */
function directly(options: { readonly clock?: () => number; readonly signal?: AbortSignal } = {}): {
  readonly extractor: CensusExtractor<FathomConfig, FathomMeetingRaw>;
  readonly session: RuntimeSourceSession;
  readonly context: ExtractorContext<FathomConfig>;
} {
  const source = defineFathomSource(fake.endpoints, options.clock ?? (() => NOW));
  const extractor = source.extractor as CensusExtractor<
    FathomConfig,
    FathomMeetingRaw
  >;
  const session = new RuntimeSourceSession({
    sourceType: FATHOM_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: options.signal ?? new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [fake.host], authorize: tokenAuthorizer(source.authKind, accessToken) }),
  });
  const context = {
    config: {},
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: null,
    mode: "full" as const,
    providerAccountId: ACCOUNT,
  };
  return { extractor, session, context };
}

async function censusEntries(): Promise<{ readonly entries: CensusEntry[]; readonly session: RuntimeSourceSession }> {
  const { extractor, session, context } = directly();
  const entries: CensusEntry[] = [];
  for await (const entry of await walked(extractor, session, context)) entries.push(entry);
  return { entries, session };
}

/** The census's iterable — which Fathom's never withholds: it has no quiescence probe to decline on. */
async function walked(
  extractor: CensusExtractor<FathomConfig, FathomMeetingRaw>,
  session: RuntimeSourceSession,
  context: ExtractorContext<FathomConfig>,
): Promise<AsyncIterable<CensusEntry>> {
  const walk = await extractor.census(session, context);
  if (walk === undefined) throw new Error("the Fathom census declined, and it never may");
  return walk;
}

// ── The declaration ──────────────────────────────────────────────────────────────────────────────

describe("the thirteen slots [spec §1]", () => {
  it("declares Fathom's OAuth, an empty config, a census and a fifteen-minute floor", () => {
    expect(plugin.sourceType).toBe("fathom");
    // `accountNameless: true` and no `accountReadable`: the person names it, and the user id is shown
    // to nobody.
    expect(plugin.display).toMatchObject({ name: "Fathom", accountNameless: true });
    expect(plugin.display.accountReadable).toBeUndefined();
    expect(plugin.authKind).toEqual({
      kind: "oauth2-refresh",
      authorizationEndpoint: "https://fathom.video/external/v1/oauth2/authorize",
      tokenEndpoint: "https://api.fathom.ai/external/v1/oauth2/token",
      scopes: ["public_api"],
      oauthClient: { from: "config", key: "fathom" },
      permissionsUrl: null,
      apiHosts: [fake.host],
    });
    expect(plugin.configSchema.parse({})).toEqual({});
    expect(plugin.enumeration).toEqual({ kind: "census" });
    expect(plugin.prepare).toBe("byObject");
    expect(plugin.selection).toBeNull();
    expect(plugin.minReadInterval).toEqual({ floorMs: 900_000, passMultiple: 0 });
  });

  it("⚠ declares two quotas on one host, the heavy one on the prefix the client builds its URLs from", () => {
    expect(plugin.budget).toEqual({
      [fake.host]: { quota: "fathom", capacity: 10, refillPerMinute: 48, costPerCall: 1 },
      [`${fake.host}/external/v1/recordings`]: {
        quota: "fathom-heavy",
        capacity: 1,
        refillPerMinute: 8,
        costPerCall: 1,
        maxInFlight: 1,
      },
    });
  });

  it("is listed as a grant that can do more than read, with an account a person is not shown", () => {
    const entry = catalogEntryOf(plugin, { hasOauthClient: () => true, publicOrigin: undefined });

    // ⚠ `accountNameless: true` — the catalog row that tells the connect form to draw the name field. Before this ticket the catalog served `accountReadable`, which
    // defaults to `false` for Fathom too and read as *no name needed*, exactly backwards.
    expect(entry).toMatchObject({ readOnly: false, accountNameless: true, scopes: ["public_api"], connectVia: "oauth_redirect" });
    expect(entry.configSchema).toEqual({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} });
  });
});

describe("providerAccount — the token response's user_id, and no HTTP call [spec §2]", () => {
  const session = (): RuntimeSourceSession => directly().session;

  it("answers the user_id as a decimal string, with no owner and no name", async () => {
    const before = fake.requests.length;

    await expect(plugin.providerAccount(session(), { user_id: USER_ID, token_id: 300_000_001 })).resolves.toEqual({
      account: ACCOUNT,
      credentialOwner: null,
      accountName: null,
    });
    expect(fake.requests.length).toBe(before);
  });

  it("connects through the fake Fathom's consent and token endpoint, and fails closed on the same path", async () => {
    // The two hops the OAuth callback makes, against the fake's Doorkeeper: the consent page's
    // redirect, then the real code exchange — whose extra fields are what the slot reads.
    const redirectUri = "https://vault.example.test/api/oauth/callback";
    const client = { key: "fathom", clientId: "fathom-client", clientSecret: "fathom-secret" };
    const connectOnce = async (): Promise<TokenResponse> => {
      const verifier = randomBytes(32).toString("base64url");
      const authorize = new URL(fake.authorizationEndpoint);
      authorize.search = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "public_api",
        state: "the-flow",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      const consent = await fetch(authorize, { redirect: "manual" });
      expect(consent.status).toBe(302);
      const back = new URL(consent.headers.get("location") ?? "");
      expect(back.searchParams.get("state")).toBe("the-flow");
      return exchangeAuthorizationCode({
        tokenEndpoint: fake.tokenEndpoint,
        guard: createOutboundAddressGuard({ allow: ["127.0.0.1/32"] }),
        client,
        code: back.searchParams.get("code") ?? "",
        codeVerifier: verifier,
        redirectUri,
      });
    };

    const token = await connectOnce();
    expect(token.grantedScopes).toEqual(["public_api"]);
    expect(token.otherFields).toMatchObject({ user_id: USER_ID, token_type: "Bearer" });
    await expect(plugin.providerAccount(session(), token.otherFields)).resolves.toMatchObject({ account: ACCOUNT });

    fake.doorkeeper.userId = 0;
    const unidentified = await connectOnce();
    await expect(plugin.providerAccount(session(), unidentified.otherFields)).rejects.toBeInstanceOf(FathomAccountUnidentifiable);
  });

  it("⚠ fails closed on a user_id that is missing, zero, negative, fractional or not a number", async () => {
    for (const fields of [undefined, {}, { user_id: 0 }, { user_id: -3 }, { user_id: 1.5 }, { user_id: "3000000" }, { user_id: null }]) {
      await expect(plugin.providerAccount(session(), fields), JSON.stringify(fields)).rejects.toBeInstanceOf(
        FathomAccountUnidentifiable,
      );
    }
  });
});

// ── The census ───────────────────────────────────────────────────────────────────────────────────

describe("the census walk [spec §4.1]", () => {
  it("names every meeting newest first, ties by recording_id descending, each with its version", async () => {
    const older = aMeeting(111, "2026-08-20T09:00:00Z");
    const tieLow = aMeeting(222, "2026-08-23T14:30:12Z", { createdAtFractionMs: 900 });
    const tieHigh = aMeeting(333, "2026-08-23T14:30:12Z", { createdAtFractionMs: 100 });
    for (const meeting of [older, tieHigh, tieLow]) fake.add(meeting);

    const { entries, session } = await censusEntries();

    // The listed second is all the census can see, so the hidden fractions do not order the tie.
    expect(entries.map((entry) => entry.sourceObjectId)).toEqual([
      "333-20260823T143012Z",
      "222-20260823T143012Z",
      "111-20260820T090000Z",
    ]);
    expect(entries.every((entry) => entry.kind === "meeting")).toBe(true);
    expect(entries[2]?.version).toBe(fathomVersion(111, projectFathomMeeting(older as FathomMeeting), NOW));
    expect(session.incompleteReasons).toEqual([]);
  });

  it("walks every page with created_before = the pass start and include_action_items, and no limit", async () => {
    for (const meeting of manyMeetings(23)) fake.add(meeting);

    const { entries } = await censusEntries();

    expect(entries).toHaveLength(23);
    const pages = listingRequests();
    expect(pages).toHaveLength(3);
    for (const page of pages) {
      expect(page.query).toMatchObject({ created_before: new Date(NOW).toISOString(), include_action_items: "true" });
      expect(page.query).not.toHaveProperty("limit");
      expect(page.query).not.toHaveProperty("include_summary");
      expect(page.query).not.toHaveProperty("include_transcript");
      expect(page.bucket).toBe("light");
    }
    // The first page without a cursor, then each cursor Fathom handed back, verbatim.
    expect(pages[0]?.query).not.toHaveProperty("cursor");
    expect(pages[1]?.query.cursor).toBeTruthy();
  });

  it("⚠ stops on a repeated recording_id and voids the census — Fathom answers an unknown cursor with page one", async () => {
    for (const meeting of manyMeetings(12)) fake.add(meeting);
    fake.forgetCursors = true;

    const { entries, session } = await censusEntries();

    expect(listingRequests()).toHaveLength(2);
    expect(entries).toHaveLength(10);
    expect(session.incompleteReasons).toEqual([expect.stringMatching(/named one recording twice/)]);
  });

  it("⚠ stops on a next_cursor equal to the one it sent, and voids the census", async () => {
    for (const meeting of manyMeetings(12)) fake.add(meeting);
    fake.echoCursor = true;

    const { entries, session } = await censusEntries();

    expect(listingRequests()).toHaveLength(2);
    expect(entries).toHaveLength(12);
    expect(session.incompleteReasons).toEqual([expect.stringMatching(/the cursor it was asked for/)]);
  });

  it("⚠ voids an empty walk — an empty answer is not proof of an empty account", async () => {
    const { entries, session } = await censusEntries();

    expect(entries).toEqual([]);
    expect(session.incompleteReasons).toEqual([expect.stringMatching(/named no meeting at all/)]);
  });

  it("keeps a version still until the band moves, whatever Fathom finished in between [spec §4.3]", async () => {
    // The transcript is outside the version by design: the census cannot see it. The band is what
    // brings the meeting back — and nothing earlier does.
    const fresh = aMeeting(444, "2026-09-11T09:55:00Z", { transcriptSegments: [] });
    fake.add(fresh);
    const versionAt = async (clockMs: number): Promise<string | undefined> => {
      const { extractor, session, context } = directly({ clock: () => clockMs });
      for await (const entry of await walked(extractor, session, context)) return entry.version;
      return undefined;
    };

    const atFiveMinutes = await versionAt(NOW);
    fake.setTranscript(444, GOLDEN_TRANSCRIPT);
    const atFifteenMinutes = await versionAt(NOW + 10 * 60_000);
    const atTwentyFiveMinutes = await versionAt(NOW + 20 * 60_000);

    expect(atFifteenMinutes).toBe(atFiveMinutes);
    expect(atFiveMinutes?.endsWith(":b0")).toBe(true);
    expect(atTwentyFiveMinutes).not.toBe(atFiveMinutes);
    expect(atTwentyFiveMinutes?.endsWith(":b1")).toBe(true);
  });
});

// ── A read, whole ────────────────────────────────────────────────────────────────────────────────

describe("a read through the runtime", () => {
  it("lands every meeting as one file, byte for byte the renderer's, under fathom/<user_id>/", async () => {
    const golden = aMeeting(123456789, "2026-08-23T14:30:12Z");
    const renamedOnly = aMeeting(987, "2026-07-02T08:00:05Z", { title: "", meeting_title: "Board review" });
    fake.add(golden);
    fake.add(renamedOnly);

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(censusOf(outcome)?.map((entry) => entry.sourceObjectId)).toEqual(["123456789-20260823T143012Z", "987-20260702T080005Z"]);
    expect(filesOf(outcome)).toEqual(
      new Map([
        ["fathom/3000000/2026/08/2026-08-23 Weekly sync__123456789-20260823T143012Z.md", expectedFile(golden)],
        ["fathom/3000000/2026/07/2026-07-02 Board review__987-20260702T080005Z.md", expectedFile(renamedOnly)],
      ]),
    );
    expect(outcome.files.every((file) => file.object.kind === "meeting")).toBe(true);
  });

  it("lands a meeting whose transcript is not ready, with the pending mark [spec §6.4]", async () => {
    // Five minutes old at the fetch's clock: band b0, so the part *has not finished yet*.
    const fresh = aMeeting(555, "2026-09-11T09:55:00Z", { transcriptSegments: [], summaryMarkdown: null });
    fake.add(fresh);

    const outcome = await read();
    const [content] = [...filesOf(outcome).values()];

    expect(content).toBe(expectedFile(fresh, { transcript: { state: "notReady" }, summary: { state: "notReady" } }, "b0"));
    expect(content).toContain("_Fathom has not finished the transcript yet._");
    expect(content).toContain("_Fathom has not finished the summary yet._");
  });

  it("reads a 404 part as not ready and a 403 part as refused, and lands the file either way [spec §5.3]", async () => {
    const meeting = aMeeting(666, "2026-08-10T12:00:00Z");
    fake.add(meeting);
    fake.answerPart(666, "transcript", 404);
    fake.answerPart(666, "summary", 403);

    const outcome = await read();
    const [content] = [...filesOf(outcome).values()];

    expect(outcome.skipped).toEqual([]);
    expect(content).toBe(expectedFile(meeting, { transcript: { state: "notReady" }, summary: { state: "refused" } }));
    expect(content).toContain("_Fathom did not provide a transcript._");
    expect(content).toContain("_Fathom does not share the summary with you._");
  });

  it("⚠ with the heavy bucket at ten a window, a body pass never meets a heavy 429 and never has two heavy calls in flight", async () => {
    for (const meeting of manyMeetings(14)) fake.add(meeting);
    // Real milliseconds on every answer, so two calls the transport let through together would overlap.
    fake.latencyMs = 5;

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.files).toHaveLength(14);
    const heavy = fake.requests.filter((request) => request.bucket === "heavy");
    expect(heavy).toHaveLength(28);
    expect(heavy.every((request) => request.status === 200)).toBe(true);
    expect(fake.throttled("heavy")).toBe(0);
    expect(fake.throttled("light")).toBe(0);
    expect(fake.maxHeavyInFlight()).toBe(1);
    // Every heavy call was paced by the heavy quota — the lane key and the URL builder agree.
    expect(budget.spends.filter((quota) => quota === "fathom-heavy")).toHaveLength(28);
    // And the fake's own windows saw at most nine heavy calls in any sixty seconds of its clock.
    const times = heavy.map((request) => request.at);
    for (const start of times) {
      expect(times.filter((at) => at >= start && at < start + 60_000).length).toBeLessThanOrEqual(9);
    }
  });

  it("⚠ earns no deletion permit from a walk that met page one twice, and still lands what it named", async () => {
    for (const meeting of manyMeetings(12)) fake.add(meeting);
    fake.forgetCursors = true;

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(censusOf(outcome)).toBeUndefined();
    expect(outcome.files).toHaveLength(10);
  });

  it("⚠ earns no deletion permit from an empty walk", async () => {
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(censusOf(outcome)).toBeUndefined();
    expect(outcome.files).toEqual([]);
  });

  it("skips a meeting deleted between the census and its fetch as itemGone, keeping the permit", async () => {
    const kept = aMeeting(777, "2026-08-11T10:00:00Z");
    const deleted = aMeeting(778, "2026-08-12T10:00:00Z");
    fake.add(kept);
    fake.add(deleted);
    // Deleted the moment its window lookup arrives — after the census named it.
    fake.before(
      (request) => request.query.created_after === "2026-08-12T09:59:59.000Z",
      () => fake.remove(778),
    );

    const outcome = await read();

    expect(outcome.skipped).toEqual([
      expect.objectContaining({ outcome: expect.objectContaining({ kind: "itemGone" }), ref: { sourceObjectId: "778-20260812T100000Z", kind: "meeting" } }),
    ]);
    expect([...filesOf(outcome).keys()]).toEqual(["fathom/3000000/2026/08/2026-08-11 Weekly sync__777-20260811T100000Z.md"]);
    // `itemGone` is the one skip that keeps the permit: the census still names both.
    expect(censusOf(outcome)).toHaveLength(2);
  });

  it("⚠ fails the read, fatal, when the Connection has no account — and asks Fathom nothing", async () => {
    fake.add(aMeeting(888, "2026-08-13T10:00:00Z"));
    providerAccountId = null;

    const outcome = await read();

    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "fatal" });
    expect(fake.requests).toEqual([]);
  });
});

// ── fetchObject on its own ───────────────────────────────────────────────────────────────────────

describe("fetchObject [spec §5]", () => {
  it("finds a meeting by a window of one second either side of its listed instant", async () => {
    // The hidden fraction at its extremes: on the listed second, and a millisecond before the next.
    for (const [recordingId, fraction] of [
      [901, 0],
      [902, 999],
    ] as const) {
      fake.add(aMeeting(recordingId, "2026-08-14T10:00:00Z", { createdAtFractionMs: fraction }));
    }
    const { extractor, session, context } = directly();

    for (const recordingId of [901, 902]) {
      const entity = await extractor.fetchObject(session, context, {
        sourceObjectId: fathomSourceObjectId(recordingId, "2026-08-14T10:00:00Z"),
        kind: "meeting",
      });
      expect(entity.raw.recordingId).toBe(recordingId);
    }
    const lookups = listingRequests();
    expect(lookups[0]?.query).toMatchObject({
      created_after: "2026-08-14T09:59:59.000Z",
      created_before: "2026-08-14T10:00:01.000Z",
      include_action_items: "true",
    });
  });

  it("carries the band sampled by the fetch's own clock — not the census's — and the account from the read context", async () => {
    fake.add(aMeeting(903, "2026-09-11T09:10:00Z", { transcriptSegments: [] }));
    let clockMs = NOW;
    const { extractor, session, context } = directly({ clock: () => clockMs });

    // The census samples fifty minutes of age: band b1.
    const [entry] = await (async () => {
      const entries: CensusEntry[] = [];
      for await (const one of await walked(extractor, session, context)) entries.push(one);
      return entries;
    })();
    expect(entry?.version.endsWith(":b1")).toBe(true);

    // The fetch runs two hours later — a long body pass — and words the missing part by its own clock.
    clockMs = NOW + 2 * 60 * MINUTE;
    const entity = await extractor.fetchObject(session, context, { sourceObjectId: "903-20260911T091000Z", kind: "meeting" });

    expect(entity.raw.band).toBe("b2");
    expect(entity.raw.account).toBe(ACCOUNT);
    expect(entity.stableId).toBe("903-20260911T091000Z");
  });

  it("⚠ ends a cancelled read as a cancellation, never as a retry of a timed-out call", async () => {
    fake.add(aMeeting(905, "2026-08-16T10:00:00Z"));
    const controller = new AbortController();
    controller.abort();
    const { extractor, session, context } = directly({ signal: controller.signal });

    await expect(extractor.census(session, context)).rejects.toBeInstanceOf(SourceReadAborted);
    const fetched = await extractor
      .fetchObject(session, context, { sourceObjectId: "905-20260816T100000Z", kind: "meeting" })
      .catch((error: unknown) => error);
    // Unwrapped: it is the read's, not this meeting's, so the runtime cannot skip it as one object.
    expect(fetched).toBeInstanceOf(SourceReadAborted);
    expect(fake.requests).toEqual([]);
  });

  it("calls an id that does not parse gone, without a call", async () => {
    const { extractor, session, context } = directly();

    const thrown = await extractor.fetchObject(session, context, { sourceObjectId: "not-an-id", kind: "meeting" }).catch((error: unknown) => error);

    expect(classifyFathomError(thrown).kind).toBe("itemGone");
    expect(fake.requests).toEqual([]);
  });
});

// ── A heavy 401: the re-check ────────────────────────────────────────────────────────────────────

describe("a recording that refuses the token [spec §5.3]", () => {
  const fetchedDirectly = async (sourceObjectId: string): Promise<unknown> => {
    const { extractor, session, context } = directly();
    return extractor.fetchObject(session, context, { sourceObjectId, kind: "meeting" }).catch((error: unknown) => error);
  };

  it("lands the file with the refused mark, keeps the Connection active, and never asks for a token", async () => {
    const meeting = aMeeting(1001, "2026-08-17T10:00:00Z");
    fake.add(meeting);
    fake.answerPart(1001, "transcript", 401);

    const outcome = await read();
    const [content] = [...filesOf(outcome).values()];

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped).toEqual([]);
    expect(censusOf(outcome)).toHaveLength(1);
    expect(content).toBe(expectedFile(meeting, { transcript: { state: "refused" } }));
    expect(content).toContain("_Fathom does not share the transcript with you._");
    // The re-check is the window lookup again, on the same token, and it still lists the meeting.
    expect(fake.fetchCallsOf(1001, meeting.created_at)).toEqual(["lookup 200", "transcript 401", "lookup 200", "summary 200"]);
    expect(renewals).toBe(0);
    expect(needsReconnectMarks).toBe(0);
    expect(fake.tokenCalls()).toBe(0);
  });

  it("re-checks each refused part on its own: two re-checks, one file, both marks", async () => {
    const meeting = aMeeting(1002, "2026-08-18T10:00:00Z");
    fake.add(meeting);
    fake.answerPart(1002, "transcript", 401);
    fake.answerPart(1002, "summary", 401);

    const outcome = await read();
    const [content] = [...filesOf(outcome).values()];

    expect(outcome.files).toHaveLength(1);
    expect(content).toBe(expectedFile(meeting, { transcript: { state: "refused" }, summary: { state: "refused" } }));
    expect(content).toContain("_Fathom does not share the transcript with you._");
    expect(content).toContain("_Fathom does not share the summary with you._");
    expect(fake.fetchCallsOf(1002, meeting.created_at)).toEqual([
      "lookup 200",
      "transcript 401",
      "lookup 200",
      "summary 401",
      "lookup 200",
    ]);
    expect(renewals).toBe(0);
    expect(needsReconnectMarks).toBe(0);
    expect(fake.tokenCalls()).toBe(0);
  });

  it("⚠ calls a meeting un-shared between the two lookups gone, and keeps the permit", async () => {
    const kept = aMeeting(1003, "2026-08-19T10:00:00Z");
    const unshared = aMeeting(1004, "2026-08-20T10:00:00Z");
    fake.add(kept);
    fake.add(unshared);
    // After the window lookup listed it, before its transcript is answered.
    fake.before(
      (request) => request.pathname.endsWith("/recordings/1004/transcript"),
      () => fake.unshare(1004),
    );

    const outcome = await read();

    expect(fake.fetchCallsOf(1004, unshared.created_at)).toEqual(["lookup 200", "transcript 401", "lookup 200"]);
    expect(outcome.skipped).toEqual([
      expect.objectContaining({
        outcome: expect.objectContaining({ kind: "itemGone" }),
        ref: { sourceObjectId: "1004-20260820T100000Z", kind: "meeting" },
      }),
    ]);
    expect([...filesOf(outcome).keys()]).toEqual(["fathom/3000000/2026/08/2026-08-19 Weekly sync__1003-20260819T100000Z.md"]);
    expect(censusOf(outcome)).toHaveLength(2);
    expect(renewals).toBe(0);
    expect(fake.tokenCalls()).toBe(0);
  });

  it("⚠ throws credentialStale when the token died between the window lookup and the heavy call — the re-check is 401 too", async () => {
    fake.add(aMeeting(1005, "2026-08-21T10:00:00Z"));
    fake.before(
      (request) => request.pathname.endsWith("/recordings/1005/transcript"),
      () => fake.doorkeeper.expire(accessToken),
    );

    const thrown = await fetchedDirectly("1005-20260821T100000Z");

    expect(classifyFathomError(thrown).kind).toBe("credentialStale");
    expect(fake.fetchCallsOf(1005, "2026-08-21T10:00:00Z")).toEqual(["lookup 200", "transcript 401", "lookup 401"]);
    // The re-check never renews; renewing is the runtime's, on the thrown `credentialStale`.
    expect(fake.tokenCalls()).toBe(0);
  });

  it("⚠ gives the second part its own re-check — the token can die between the two heavy calls", async () => {
    fake.add(aMeeting(1006, "2026-08-22T10:00:00Z"));
    fake.answerPart(1006, "transcript", 401);
    fake.before(
      (request) => request.pathname.endsWith("/recordings/1006/summary"),
      () => fake.doorkeeper.expire(accessToken),
    );

    const thrown = await fetchedDirectly("1006-20260822T100000Z");

    expect(classifyFathomError(thrown).kind).toBe("credentialStale");
    expect(fake.fetchCallsOf(1006, "2026-08-22T10:00:00Z")).toEqual([
      "lookup 200",
      "transcript 401",
      "lookup 200",
      "summary 401",
      "lookup 401",
    ]);
    expect(fake.tokenCalls()).toBe(0);
  });

  it("leaves a 401 on the listing or on the window lookup itself as credentialStale, with no re-check", async () => {
    fake.add(aMeeting(1007, "2026-08-23T10:00:00Z"));
    fake.doorkeeper.expire(accessToken);

    const thrown = await fetchedDirectly("1007-20260823T100000Z");
    const { extractor, session, context } = directly();
    const walkThrown = await extractor.census(session, context).catch((error: unknown) => error);

    expect(classifyFathomError(thrown).kind).toBe("credentialStale");
    expect(fake.fetchCallsOf(1007, "2026-08-23T10:00:00Z")).toEqual(["lookup 401"]);
    expect(classifyFathomError(walkThrown).kind).toBe("credentialStale");
    expect(listingRequests().map((request) => request.status)).toEqual([401, 401]);
  });

  it("re-checks on the addressed (Prepare) path too: the file lands marked, no renewal", async () => {
    const meeting = aMeeting(1008, "2026-08-24T10:00:00Z");
    fake.add(meeting);
    fake.answerPart(1008, "summary", 401);

    const outcome = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "1008-20260824T100000Z", kind: "meeting" }]);
    const [content] = [...filesOf(outcome).values()];

    expect(outcome.skipped).toEqual([]);
    expect(content).toBe(expectedFile(meeting, { summary: { state: "refused" } }));
    expect(fake.fetchCallsOf(1008, meeting.created_at)).toEqual(["lookup 200", "transcript 200", "summary 401", "lookup 200"]);
    expect(renewals).toBe(0);
    expect(needsReconnectMarks).toBe(0);
    expect(fake.tokenCalls()).toBe(0);
  });
});
