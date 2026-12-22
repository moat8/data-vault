import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { RequestBudgetDeclarations } from "../../src/modules/ingestion/request-budget.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { TldvConfig } from "../../src/modules/ingestion/sources/tldv/config.js";
import { renderTldvMeeting } from "../../src/modules/ingestion/sources/tldv/normalizer.js";
import { projectTldvMeeting } from "../../src/modules/ingestion/sources/tldv/projection.js";
import type { TldvMeetingRaw, TldvPart } from "../../src/modules/ingestion/sources/tldv/raw.js";
import { defineTldvSource } from "../../src/modules/ingestion/sources/tldv/tldv.js";
import type { TldvMeeting, TldvNotes } from "../../src/modules/ingestion/sources/tldv/tldv-api.js";
import { type TldvAgeBand, tldvAgeBand } from "../../src/modules/ingestion/sources/tldv/version.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  FAKE_TLDV_API_KEY,
  FAKE_TLDV_NO_NOTES,
  type FakeTldv,
  type FakeTldvMeetingInput,
  type FakeTldvRequest,
  startFakeTldv,
} from "../support/fake-tldv.js";
import { GOLDEN_DURATION_SECONDS, GOLDEN_NOTES_MARKDOWN, GOLDEN_TRANSCRIPT } from "../support/tldv-meeting.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The tl;dv Source against real Postgres: the version diff, the permit and reconciliation** —
 * seam 1's half that needs a database [tldv-connector spec, Testing Decisions].
 *
 * `RefreshService` → `SourceRuntime` → the tl;dv census → the version diff against
 * `manifest_files.source_version` → `fetchObject` → the `Exporter` → `ReconciliationService`, with
 * `connections.cursor` carried between reads. Only tl;dv is fake. `tldv-source.test.ts` drives the
 * same plugin through the same runtime with no database, where every entry compares unequal and
 * every meeting is fetched; here the diff is real, so what a *later* read fetches — and what it
 * deletes — is observable.
 *
 * ## The three overrides this file makes, and why none of them is cheating
 *
 * 1. **The plugin is built against the fake tl;dv's endpoints and a clock this file holds** — the two
 *    parameters `tldv.ts` has for exactly this. The clock is what moves a meeting between age bands,
 *    which is the whole subject of the first scenario.
 * 2. **It is registered under its own `sourceType`, and its Entities are stamped with it**, for the
 *    reason `fathom-read.test.ts` gives: the real plugin is already registered under `tldv`, and the
 *    runtime looks stored versions up under `plugin.sourceType`, so an unstamped copy would re-fetch
 *    every meeting on every read and the *"not before"* assertions would prove nothing. Paths are
 *    unchanged — `TLDV_CORPUS_SEGMENT` is its own constant.
 * 3. ⚠ **The pacing is lifted**: the lane's refill is a hundred times tl;dv's. 120 a minute on the
 *    shared Redis bucket would make this file wait minutes per scenario, and pacing is not what it is
 *    about — `tldv-source.test.ts` proves the lane's arithmetic against the real declaration on a
 *    clock the budget and the fake share. The lane *key* is the real one.
 *
 * Every read is at least fifteen minutes after the last: `minReadInterval`'s floor is real here too.
 *
 * ⚠ Read `support/fake-tldv.ts`'s header for what a fake tl;dv can and cannot prove.
 */

/** The key the copy under test registers under — see the header. */
const TLDV_UNDER_TEST = "tldv_under_test";
const ACCOUNT = createHash("sha256").update(FAKE_TLDV_API_KEY, "utf8").digest("hex");
const CONNECTION_NAME = "tl;dv 1";
const ACCOUNT_SEGMENT = `${CONNECTION_NAME}__${ACCOUNT.slice(0, 12)}`;
const T0 = Date.parse("2026-01-12T10:00:00Z");
const MINUTE = 60_000;

/** The lane's arithmetic is `tldv-source.test.ts`'s; here only the key matters. */
function unpaced(budget: RequestBudgetDeclarations): RequestBudgetDeclarations {
  return Object.fromEntries(
    Object.entries(budget).map(([key, declaration]) => [key, { ...declaration, refillPerMinute: declaration.refillPerMinute * 100 }]),
  );
}

function stamped(extractor: CensusExtractor<TldvConfig, TldvMeetingRaw>): CensusExtractor<TldvConfig, TldvMeetingRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<TldvMeetingRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: TLDV_UNDER_TEST,
    }),
  };
}

describeIntegration("tl;dv: the version diff, the permit, the flap and reconciliation", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeTldv;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  /** The plugin's clock — the census's pass start and every fetch's band. */
  let clockMs = T0;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeTldv();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    const real = defineTldvSource(fake.endpoints, () => clockMs);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: TLDV_UNDER_TEST,
      instructions: undefined,
      extractor: stamped(real.extractor as CensusExtractor<TldvConfig, TldvMeetingRaw>),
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
  }

  /** A Vault with one active tl;dv Connection holding the key, as a completed paste connect leaves it. */
  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `tldv-${newUuidV7()}`, email: `tldv-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    // ⚠ The name is the person's, not the provider's — tl;dv has no account name to give, so the
    // paste form asked for one and it is half of every path this Connection writes.
    const created = await lifecycle.beginConnect(account.scope, {
      sourceType: TLDV_UNDER_TEST,
      typedName: CONNECTION_NAME,
      config: {},
    });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: ACCOUNT,
      accountName: null,
      nameEntersPath: { orElse: "tl;dv" },
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: FAKE_TLDV_API_KEY }) },
    });
    return { scope: account.scope, connectionId: created.id };
  };

  const stateOf = async (fixture: Fixture): Promise<string | undefined> =>
    (await api.app.get(ConnectionLifecycleService).find(fixture.scope, fixture.connectionId))?.state;

  const cursorOf = async (fixture: Fixture): Promise<string | null> => {
    const { rows } = await schema.query<{ cursor: string | null }>("select cursor from connections where id = $1", [
      fixture.connectionId,
    ]);
    return rows[0]?.cursor ?? null;
  };

  /** A matcher for `fake.before` that accepts only the `n`th request `match` accepts. */
  const nth = (n: number, match: (request: FakeTldvRequest) => boolean): ((request: FakeTldvRequest) => boolean) => {
    let seen = 0;
    return (request) => match(request) && (seen += 1) === n;
  };

  const aFirstListingPage = (request: FakeTldvRequest): boolean =>
    request.pathname.endsWith("/meetings") && request.query.page === "1";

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

  const idOf = (n: number): string => `65a1b2c3d4e5f6a7b8c9${n.toString(16).padStart(4, "0")}`;

  function aMeeting(id: string, happenedAt: string, extra: Partial<FakeTldvMeetingInput> = {}): FakeTldvMeetingInput {
    return {
      id,
      happenedAt,
      name: "Weekly sync",
      duration: GOLDEN_DURATION_SECONDS,
      organizer: { name: "Anna Petrova", email: "anna@acme.com" },
      invitees: [{ name: "Anna Petrova", email: "anna@acme.com" }],
      url: `https://tldv.io/app/meetings/${id}`,
      transcriptSegments: GOLDEN_TRANSCRIPT,
      notes: { markdownContent: GOLDEN_NOTES_MARKDOWN, structuredNotes: [], topics: [] },
      ...extra,
    };
  }

  const hashOf = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

  const rendered = (
    meeting: FakeTldvMeetingInput,
    parts: { readonly transcript?: TldvMeetingRaw["transcript"]; readonly notes?: TldvPart<TldvNotes> },
    band: TldvAgeBand,
  ): string =>
    renderTldvMeeting({
      meetingId: meeting.id,
      account: ACCOUNT,
      connectionName: CONNECTION_NAME,
      meeting: projectTldvMeeting(meeting as TldvMeeting),
      transcript: parts.transcript ?? { state: "present", content: meeting.transcriptSegments ?? [] },
      notes: parts.notes ?? {
        state: "present",
        content: { markdownContent: GOLDEN_NOTES_MARKDOWN, structuredNotes: [], topics: [] },
      },
      band,
    });

  const heavyCalls = (): number =>
    fake.requests.filter((request) => /\/meetings\/[0-9a-f]{24}/.test(request.pathname)).length;

  it("lands a late transcript at the next band, and not before [spec §4.5, §6.4]", async () => {
    const fixture = await aConnectedVault();
    // One minute old at the first read: band b0.
    const meeting = aMeeting(idOf(1), "2026-01-12T09:59:00.000Z", { transcriptSegments: null });
    fake.add(meeting);
    const pending = rendered(meeting, { transcript: { state: "notReady" } }, "b0");

    await readAt(fixture, T0);
    const [first] = await rowsOf(fixture.scope);
    expect(first).toMatchObject({
      source_object_id: idOf(1),
      path: `tldv/${ACCOUNT_SEGMENT}/2026/01/2026-01-12 Weekly sync__${idOf(1)}.md`,
      content_hash: hashOf(pending),
    });
    expect(first?.source_version?.endsWith(":b0")).toBe(true);
    expect(pending).toContain("_tl;dv has not finished the transcript yet._");
    expect(heavyCalls()).toBe(3);

    // tl;dv finishes the transcript. Seventeen minutes old is still b0: the version has not moved, so
    // nothing is fetched and the file keeps its pending mark.
    fake.setTranscript(idOf(1), GOLDEN_TRANSCRIPT);
    await readAt(fixture, T0 + 16 * MINUTE);
    expect(heavyCalls()).toBe(3);
    expect((await rowsOf(fixture.scope))[0]?.content_hash).toBe(first?.content_hash);

    // ⚠ The bands run from the meeting's **END**, not its start: this one started at
    // 09:59 and ran twenty-one minutes, so it ended at 10:20 and is still `b0` an hour after the
    // first read. At 11:25 it is an hour past its end — `b1`, a version change, and the transcript
    // lands.
    await readAt(fixture, T0 + 85 * MINUTE);
    expect(heavyCalls()).toBe(6);
    const [second] = await rowsOf(fixture.scope);
    expect(second?.content_hash).toBe(
      hashOf(rendered(meeting, { transcript: { state: "present", content: GOLDEN_TRANSCRIPT } }, "b1")),
    );
    expect(second?.source_version?.endsWith(":b1")).toBe(true);
  }, 60_000);

  it("⚠⚠ retires nothing when the listing flaps, and leaves the remembered count where it was [spec §4.3]", async () => {
    const fixture = await aConnectedVault();
    fake.add(aMeeting(idOf(1), "2026-01-05T10:00:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-06T10:00:00.000Z"));
    await readAt(fixture, T0);
    expect(await cursorOf(fixture)).toBe(JSON.stringify({ listed: 2 }));

    // Stage's flap: the index drops one meeting and `total` drops with it, so the walk looks
    // complete — and without the second walk a file would be deleted and re-created on every Device
    // several times a day. It is back before the second walk asks.
    fake.hide(idOf(2));
    fake.before(nth(2, aFirstListingPage), () => fake.show(idOf(2)));

    await readAt(fixture, T0 + 16 * MINUTE);

    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1), idOf(2)]);
    expect(await cursorOf(fixture)).toBe(JSON.stringify({ listed: 2 }));
    expect(await stateOf(fixture)).toBe("active");
  }, 60_000);

  it("⚠⚠ retires nothing after a walk something left mid-way — distinct below total [spec §4.2]", async () => {
    const fixture = await aConnectedVault();
    for (let index = 1; index <= 101; index += 1) {
      fake.add(aMeeting(idOf(index), new Date(Date.parse("2026-01-05T10:00:00.000Z") - index * MINUTE).toISOString()));
    }
    await readAt(fixture, T0);
    expect(await rowsOf(fixture.scope)).toHaveLength(101);

    // Gone between page one and page two: the walk ends on its own terms, a hundred distinct ids
    // against a `total` of a hundred and one — and a census that cannot prove what is absent deletes
    // nothing at all, not even the meeting that really went.
    fake.before((request) => request.query.page === "2", () => fake.remove(idOf(50)));
    await readAt(fixture, T0 + 16 * MINUTE);

    expect(await rowsOf(fixture.scope)).toHaveLength(101);
    // The permit was refused, so the remembered count is not advanced either.
    expect(await cursorOf(fixture)).toBe(JSON.stringify({ listed: 101 }));

    // A walk that sees the whole listing again earns the permit, and only then is it retired.
    await readAt(fixture, T0 + 32 * MINUTE);
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).not.toContain(idOf(50));
    expect(await rowsOf(fixture.scope)).toHaveLength(100);
  }, 120_000);

  it("⚠ retires nothing after an empty walk — an empty answer is not an empty account [spec §4.2]", async () => {
    const fixture = await aConnectedVault();
    fake.add(aMeeting(idOf(1), "2026-01-05T10:00:00.000Z"));
    await readAt(fixture, T0);
    expect(await rowsOf(fixture.scope)).toHaveLength(1);

    fake.remove(idOf(1));
    await readAt(fixture, T0 + 16 * MINUTE);

    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1)]);
  }, 60_000);

  it("⚠ keeps the permit when a meeting vanishes between the census and its fetch [spec §5.2]", async () => {
    const fixture = await aConnectedVault();
    fake.add(aMeeting(idOf(1), "2026-01-05T10:00:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-06T10:00:00.000Z"));
    await readAt(fixture, T0);

    // Renamed, so its version moved and it is fetched — and deleted the moment `GET /meetings/{id}`
    // arrives, after the census named it.
    fake.update(idOf(2), { name: "Weekly sync, renamed" });
    fake.before((request) => request.pathname.endsWith(`/meetings/${idOf(2)}`), () => fake.remove(idOf(2)));

    await readAt(fixture, T0 + 16 * MINUTE);

    // `itemGone` keeps the permit and costs this meeting only; the next pass retires it.
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1), idOf(2)]);
    await readAt(fixture, T0 + 32 * MINUTE);
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1)]);
  }, 60_000);

  it("⚠ re-asks a meeting tl;dv refused on the next pass, and never ends the Connection over it [spec §5.2]", async () => {
    const fixture = await aConnectedVault();
    fake.add(aMeeting(idOf(1), "2026-01-05T10:00:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-06T10:00:00.000Z"));
    fake.answerMeeting(idOf(2), 403);

    await readAt(fixture, T0);
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1)]);
    expect(await stateOf(fixture)).toBe("active");

    // One light call a pass, for ever, until tl;dv relents or the census stops naming it.
    fake.requests.length = 0;
    await readAt(fixture, T0 + 16 * MINUTE);
    expect(fake.fetchCallsOf(idOf(2))).toEqual(["meeting 403"]);

    fake.answerMeeting(idOf(2), undefined);
    await readAt(fixture, T0 + 32 * MINUTE);
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1), idOf(2)]);
  }, 60_000);

  it("⚠⚠ lands a meeting that refuses the key with the refused mark, and the Connection stays active [spec §5.3]", async () => {
    const fixture = await aConnectedVault();
    const refusing = aMeeting(idOf(2), "2026-01-06T10:00:00.000Z");
    fake.add(aMeeting(idOf(1), "2026-01-05T10:00:00.000Z"));
    fake.add(refusing);
    // A `401` under a key the listing still reads — never seen live, and the whole reason the
    // re-check exists: without it this one meeting would end the Connection for good.
    fake.answerPart(idOf(2), "transcript", 401);

    await readAt(fixture, T0);

    const rows = await rowsOf(fixture.scope);
    expect(rows.map((row) => row.source_object_id)).toEqual([idOf(1), idOf(2)]);
    expect(rows[1]?.content_hash).toBe(hashOf(rendered(refusing, { transcript: { state: "refused" } }, "b2")));
    expect(fake.callOrderOf(idOf(2))).toEqual(["meeting 200", "transcript 401", "listing 200", "notes 200"]);
    expect(await stateOf(fixture)).toBe("active");
    expect(await cursorOf(fixture)).toBe(JSON.stringify({ listed: 2 }));
  }, 60_000);

  it("⚠⚠ ends the Connection when the re-check says the key is dead, and retires nothing [spec §5.3, §8]", async () => {
    const fixture = await aConnectedVault();
    fake.add(aMeeting(idOf(1), "2026-01-05T10:00:00.000Z"));
    fake.add(aMeeting(idOf(2), "2026-01-06T10:00:00.000Z"));
    await readAt(fixture, T0);
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1), idOf(2)]);

    // A third meeting is the only thing the version diff will fetch — and the key dies just as its
    // transcript is asked for, so the re-check is the `401` that is really a dead key.
    fake.add(aMeeting(idOf(3), "2026-01-07T10:00:00.000Z"));
    fake.before((request) => request.pathname.endsWith(`/meetings/${idOf(3)}/transcript`), () => fake.killKey(FAKE_TLDV_API_KEY));

    clockMs = T0 + 16 * MINUTE;
    const at = new Date(clockMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(refresh, fixture.scope, at)).toMatchObject({ kind: "refreshed", failedReads: 1 });

    expect(fake.callOrderOf(idOf(3))).toEqual(["meeting 200", "transcript 401", "listing 401"]);
    expect(await stateOf(fixture)).toBe("needs_reconnect");
    // ⚠ A read that failed retires nothing: the two meetings that landed before the key died are
    // still in the Manifest, and the person's Vault is whole when they reconnect.
    expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1), idOf(2)]);
  }, 60_000);

  it("⚠ re-renders the file when the seven-day mark flips a not-ready part's wording [spec §6.4]", async () => {
    const fixture = await aConnectedVault();
    // Six days and twenty-three hours old at the first read: still `b2`.
    const meeting = aMeeting(idOf(1), "2026-01-05T11:00:00.000Z", { transcriptSegments: null, notes: FAKE_TLDV_NO_NOTES });
    fake.add(meeting);

    await readAt(fixture, T0);
    const [before] = await rowsOf(fixture.scope);
    expect(before?.content_hash).toBe(
      hashOf(rendered(meeting, { transcript: { state: "notReady" }, notes: { state: "notReady" } }, "b2")),
    );

    // A day later it is past the week: the term becomes `m…`, which is a version change, so the file
    // is re-rendered and the mark stops promising.
    await readAt(fixture, T0 + 24 * 60 * MINUTE);
    const [after] = await rowsOf(fixture.scope);
    expect(after?.content_hash).toBe(
      hashOf(rendered(meeting, { transcript: { state: "notReady" }, notes: { state: "notReady" } }, "m")),
    );
    expect(after?.source_version?.includes(":m")).toBe(true);
  }, 60_000);
});
