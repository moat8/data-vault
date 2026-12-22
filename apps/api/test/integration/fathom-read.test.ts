import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { RequestBudgetDeclarations } from "../../src/modules/ingestion/request-budget.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { FathomConfig } from "../../src/modules/ingestion/sources/fathom/config.js";
import { defineFathomSource } from "../../src/modules/ingestion/sources/fathom/fathom.js";
import type { FathomMeeting } from "../../src/modules/ingestion/sources/fathom/fathom-api.js";
import { renderFathomMeeting } from "../../src/modules/ingestion/sources/fathom/normalizer.js";
import { projectFathomMeeting } from "../../src/modules/ingestion/sources/fathom/projection.js";
import type { FathomMeetingRaw } from "../../src/modules/ingestion/sources/fathom/raw.js";
import { fathomAgeBand } from "../../src/modules/ingestion/sources/fathom/version.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import {
  type FakeFathom,
  type FakeFathomMeetingInput,
  type FakeFathomRequest,
  startFakeFathom,
} from "../support/fake-fathom.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { GOLDEN_SUMMARY, GOLDEN_TRANSCRIPT, aFathomListedMeeting } from "../support/fathom-meeting.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Fathom Source against real Postgres: the version diff, the permit and reconciliation**
 * — seam 1's half that needs a database [fathom-connector spec, Testing Decisions].
 *
 * `RefreshService` → `SourceRuntime` → the Fathom census → the version diff against
 * `manifest_files.source_version` → `fetchObject` → the `Exporter` → `ReconciliationService`. Only
 * Fathom is fake. `fathom-source.test.ts` drives the same plugin through the same runtime with no
 * database, where every entry compares unequal and every meeting is fetched; here the diff is real,
 * so what a *later* read fetches — and what it deletes — is observable.
 *
 * ## The four overrides this file makes, and why none of them is cheating
 *
 * 1. **The plugin is built against the fake Fathom's endpoints and a clock this file holds** — the
 *    two parameters `fathom.ts` has for exactly this. The clock is what moves a meeting between age
 *    bands, which is the whole subject of the first scenario.
 * 2. **It is registered under its own `sourceType`, and its Entities are stamped with it**, for the
 *    reason `slack.test.ts` gives: the real plugin is already registered under `fathom`, and the
 *    runtime looks stored versions up under `plugin.sourceType`, so an unstamped copy would re-fetch
 *    every meeting on every read and the "not before" assertions would prove nothing. Paths are
 *    unchanged — `FATHOM_CORPUS_SEGMENT` is its own constant.
 * 3. ⚠ **The pacing is lifted, on both sides**: the budget's refills are a hundred times Fathom's, and
 *    the fake's windows admit as many calls. The heavy lane at eight a minute would make this file
 *    wait minutes per scenario on the shared Redis bucket, and pacing is not what it is about —
 *    `fathom-source.test.ts` proves the heavy lane at Fathom's real ten a window, against the real
 *    declaration, on a clock the budget and the fake share. The lane *keys* are the real ones.
 * 4. **Its `authKind.tokenEndpoint` is the fake's**, spread over the real declaration, and the app
 *    boots with the fake's client pair as `FATHOM_SOURCE_*`. `fathom.ts` has no parameter for the
 *    token endpoint because nothing but a renewal ever reaches it — and that renewal is the real one
 *    here: the advisory lock, the re-read, the POST, against the fake's Doorkeeper.
 *
 * Every read is at least fifteen minutes after the last: `minReadInterval`'s floor is real here too.
 */

/** The key the copy under test registers under — see the header. */
const FATHOM_UNDER_TEST = "fathom_under_test";
const USER_ID = 3_000_000;
const ACCOUNT = String(USER_ID);
const T0 = Date.parse("2026-09-11T10:00:00Z");
const MINUTE = 60_000;
/** The fake Fathom's OAuth client, which the app boots with as its `FATHOM_SOURCE_*` pair. */
const FATHOM_CLIENT = { id: "fathom-under-test-client", secret: "fathom-under-test-secret" };

/** The heavy lane's arithmetic is `fathom-source.test.ts`'s; here only the keys matter. */
function unpaced(budget: RequestBudgetDeclarations): RequestBudgetDeclarations {
  return Object.fromEntries(
    Object.entries(budget).map(([key, declaration]) => [
      key,
      { ...declaration, refillPerMinute: declaration.refillPerMinute * 100 },
    ]),
  );
}

function stamped(extractor: CensusExtractor<FathomConfig, FathomMeetingRaw>): CensusExtractor<FathomConfig, FathomMeetingRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<FathomMeetingRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: FATHOM_UNDER_TEST,
    }),
  };
}

describeIntegration("Fathom: the version diff, the permit and reconciliation", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeFathom;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  /** The plugin's clock — the census's pass start and every fetch's band. */
  let clockMs = T0;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeFathom({
      userId: USER_ID,
      clientId: FATHOM_CLIENT.id,
      clientSecret: FATHOM_CLIENT.secret,
      limits: { light: 100_000, heavy: 100_000 },
    });
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { FATHOM_SOURCE_CLIENT_ID: FATHOM_CLIENT.id, FATHOM_SOURCE_CLIENT_SECRET: FATHOM_CLIENT.secret },
    });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    const real = defineFathomSource(fake.endpoints, () => clockMs);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: FATHOM_UNDER_TEST,
      instructions: undefined,
      authKind: { ...real.authKind, tokenEndpoint: fake.tokenEndpoint },
      extractor: stamped(real.extractor as CensusExtractor<FathomConfig, FathomMeetingRaw>),
      budget: unpaced(real.budget),
    } as SourcePlugin);
  }, 60_000);

  beforeEach(() => {
    fake.reset();
    clockMs = T0;
  });

  afterAll(async () => {
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
    /** The access token the consent left stored — the one a test kills. */
    readonly accessToken: string;
  }

  /** A Vault with one active Fathom Connection holding a live pair, as a completed consent leaves it. */
  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `fathom-${newUuidV7()}`, email: `fathom-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: FATHOM_UNDER_TEST, typedName: "Fathom 1", config: {} });
    const pair = fake.doorkeeper.grant();
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: ACCOUNT,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify(pair) },
    });
    return { scope: account.scope, connectionId: created.id, accessToken: pair.accessToken };
  };

  const stateOf = async (fixture: Fixture): Promise<string | undefined> =>
    (await api.app.get(ConnectionLifecycleService).find(fixture.scope, fixture.connectionId))?.state;

  /** A matcher for `fake.before` that accepts only the `n`th request `match` accepts. */
  const nth = (n: number, match: (request: FakeFathomRequest) => boolean): ((request: FakeFathomRequest) => boolean) => {
    let seen = 0;
    return (request) => match(request) && (seen += 1) === n;
  };

  /** One refresh at the plugin's clock. The pulse is the real demand signal. */
  const readAt = async (fixture: Fixture, atMs: number): Promise<void> => {
    clockMs = atMs;
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(refresh, fixture.scope, at)).toEqual({
      kind: "refreshed",
      connections: 1,
      failedReads: 0,
      skippedByInterval: 0,
    });
  };

  interface ManifestRow {
    readonly source_object_id: string;
    readonly path: string;
    readonly source_version: string | null;
    readonly content_hash: string | null;
  }

  const rowsOf = async (scope: VaultScope): Promise<ManifestRow[]> => {
    const { rows } = await schema.query<ManifestRow>(
      "select source_object_id, path, source_version, content_hash from manifest_files where vault_id = $1 order by source_object_id",
      [scope.vaultId],
    );
    return rows;
  };

  const heavyCalls = (): number => fake.requests.filter((request) => request.bucket === "heavy").length;

  function aMeeting(recordingId: number, createdAt: string, extra: Partial<FakeFathomMeetingInput> = {}): FakeFathomMeetingInput {
    return {
      ...aFathomListedMeeting({ recording_id: recordingId, created_at: createdAt, url: `https://fathom.video/calls/${recordingId}` }),
      transcriptSegments: GOLDEN_TRANSCRIPT,
      summaryMarkdown: GOLDEN_SUMMARY,
      ...extra,
    };
  }

  const hashOf = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

  it("lands a late transcript at the next band, and not before [spec §4.3, §6.4]", async () => {
    const fixture = await aConnectedVault();
    // One minute old at the first read: band b0.
    const meeting = aMeeting(501, "2026-09-11T09:59:00Z", { transcriptSegments: [] });
    fake.add(meeting);
    const pending = renderFathomMeeting({
      recordingId: 501,
      account: ACCOUNT,
      listing: projectFathomMeeting(meeting as FathomMeeting),
      transcript: { state: "notReady" },
      summary: { state: "present", content: GOLDEN_SUMMARY },
      band: "b0",
    });

    await readAt(fixture, T0);
    const [first] = await rowsOf(fixture.scope);
    expect(first).toMatchObject({
      source_object_id: "501-20260911T095900Z",
      path: "fathom/3000000/2026/09/2026-09-11 Weekly sync__501-20260911T095900Z.md",
      content_hash: hashOf(pending),
    });
    expect(first?.source_version?.endsWith(":b0")).toBe(true);
    expect(pending).toContain("_Fathom has not finished the transcript yet._");
    expect(heavyCalls()).toBe(2);

    // Fathom finishes the transcript. Seventeen minutes old is still b0: the version has not moved,
    // so nothing is fetched and the file keeps its pending mark.
    fake.setTranscript(501, GOLDEN_TRANSCRIPT);
    await readAt(fixture, T0 + 16 * MINUTE);
    expect(heavyCalls()).toBe(2);
    expect((await rowsOf(fixture.scope))[0]?.content_hash).toBe(first?.content_hash);

    // Thirty-three minutes old is b1: the version moves, the meeting is fetched, the transcript lands.
    await readAt(fixture, T0 + 32 * MINUTE);
    expect(heavyCalls()).toBe(4);
    const [second] = await rowsOf(fixture.scope);
    const complete = renderFathomMeeting({
      recordingId: 501,
      account: ACCOUNT,
      listing: projectFathomMeeting(meeting as FathomMeeting),
      transcript: { state: "present", content: GOLDEN_TRANSCRIPT },
      summary: { state: "present", content: GOLDEN_SUMMARY },
      band: "b1",
    });
    expect(second?.content_hash).toBe(hashOf(complete));
    expect(second?.source_version?.endsWith(":b1")).toBe(true);
  }, 60_000);

  it("⚠ retires nothing after an empty walk — an empty answer is not an empty account [spec §4.1]", async () => {
    const fixture = await aConnectedVault();
    fake.add(aMeeting(701, "2026-08-03T10:00:00Z"));
    await readAt(fixture, T0);
    expect(await rowsOf(fixture.scope)).toHaveLength(1);

    fake.remove(701);
    await readAt(fixture, T0 + 16 * MINUTE);

    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual(["701-20260803T100000Z"]);
  }, 60_000);

  it("⚠ retires nothing when Fathom answers a cursor with page one again [spec §4.1]", async () => {
    const fixture = await aConnectedVault();
    // Twelve meetings are two pages; the two oldest are on the second.
    for (let index = 0; index < 12; index += 1) {
      fake.add(aMeeting(801 + index, `2026-08-${String(index + 1).padStart(2, "0")}T10:00:00Z`));
    }
    await readAt(fixture, T0);
    expect(await rowsOf(fixture.scope)).toHaveLength(12);

    // The oldest is deleted — and the next walk never sees page two, because Fathom forgot the cursor.
    fake.remove(801);
    fake.forgetCursors = true;
    await readAt(fixture, T0 + 16 * MINUTE);
    expect(await rowsOf(fixture.scope)).toHaveLength(12);

    // A walk that sees the whole listing again earns the permit, and only then is it retired.
    fake.forgetCursors = false;
    await readAt(fixture, T0 + 32 * MINUTE);
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).not.toContain("801-20260801T100000Z");
    expect(await rowsOf(fixture.scope)).toHaveLength(11);
  }, 60_000);

  it("keeps the permit when a meeting vanishes between the census and its fetch [spec §5.2]", async () => {
    const fixture = await aConnectedVault();
    fake.add(aMeeting(901, "2026-08-04T10:00:00Z"));
    fake.add(aMeeting(902, "2026-08-05T10:00:00Z"));
    await readAt(fixture, T0);
    fake.update(902, { title: "Weekly sync, renamed" });
    // Renamed, so its version moved and it is fetched — and deleted the moment its window lookup
    // arrives, after the census named it.
    fake.before(
      (request) => request.query.created_after === "2026-08-05T09:59:59.000Z",
      () => fake.remove(902),
    );

    await readAt(fixture, T0 + 16 * MINUTE);

    // `itemGone` keeps the permit and costs this meeting only; the next walk retires it.
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([
      "901-20260804T100000Z",
      "902-20260805T100000Z",
    ]);
    await readAt(fixture, T0 + 32 * MINUTE);
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual(["901-20260804T100000Z"]);
  }, 60_000);

  // ── A heavy 401 racing a renewal  ──────────────────────────────────────────────────

  /** The file a fetch at `T0` renders for a seeded meeting, with the parts it found. */
  const renderedAtT0 = (
    meeting: FakeFathomMeetingInput,
    transcript: FathomMeetingRaw["transcript"],
    summary: FathomMeetingRaw["summary"],
  ): string =>
    renderFathomMeeting({
      recordingId: meeting.recording_id,
      account: ACCOUNT,
      listing: projectFathomMeeting(meeting as FathomMeeting),
      transcript,
      summary,
      band: fathomAgeBand(meeting.created_at, T0),
    });

  it("⚠ renews once when the token dies between the window lookup and the transcript, and lands the meeting on the new one [spec §5.3]", async () => {
    const fixture = await aConnectedVault();
    const meeting = aMeeting(1101, "2026-08-06T10:00:00Z");
    fake.add(meeting);
    // Another process renewed: the token this read holds dies after its window lookup listed the meeting.
    fake.before(
      (request) => request.pathname.endsWith("/recordings/1101/transcript"),
      () => fake.doorkeeper.expire(fixture.accessToken),
    );

    await readAt(fixture, T0);

    // The transcript's 401 is re-checked, the re-check is 401 too, and only then is it the credential.
    expect(fake.fetchCallsOf(1101, meeting.created_at)).toEqual([
      "lookup 200",
      "transcript 401",
      "lookup 401",
      "lookup 200",
      "transcript 200",
      "summary 200",
    ]);
    expect(fake.tokenCalls()).toBe(1);
    const [row] = await rowsOf(fixture.scope);
    expect(row?.content_hash).toBe(
      hashOf(
        renderedAtT0(meeting, { state: "present", content: GOLDEN_TRANSCRIPT }, { state: "present", content: GOLDEN_SUMMARY }),
      ),
    );
    expect(await stateOf(fixture)).toBe("active");
  }, 60_000);

  it("⚠ lands a refused recording marked, Connection active, when the token dies between its 401 and the re-check [spec §5.3]", async () => {
    // A per-recording 401, the token killed in between → the re-check
    // is 401 → renewal → the retry's re-check is 200 → refused. Without the re-check the second 401 —
    // on a token the read's own renewal had just minted — would have ended the Connection.
    const fixture = await aConnectedVault();
    const meeting = aMeeting(1201, "2026-08-07T10:00:00Z");
    fake.add(meeting);
    fake.answerPart(1201, "transcript", 401);
    // The one meeting's second window lookup — its re-check. The census's walk has no `created_after`.
    const aWindowLookup = (request: FakeFathomRequest): boolean => request.query.created_after !== undefined;
    fake.before(nth(2, aWindowLookup), () => fake.doorkeeper.expire(fixture.accessToken));

    await readAt(fixture, T0);

    expect(fake.fetchCallsOf(1201, meeting.created_at)).toEqual([
      "lookup 200",
      "transcript 401",
      "lookup 401",
      "lookup 200",
      "transcript 401",
      "lookup 200",
      "summary 200",
    ]);
    expect(fake.tokenCalls()).toBe(1);
    const [row] = await rowsOf(fixture.scope);
    expect(row?.content_hash).toBe(
      hashOf(renderedAtT0(meeting, { state: "refused" }, { state: "present", content: GOLDEN_SUMMARY })),
    );
    expect(await stateOf(fixture)).toBe("active");
  }, 60_000);
});
