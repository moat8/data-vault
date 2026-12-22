import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { MEMO_TTL_MS } from "../../src/modules/ingestion/sources/microsoft-graph/graph-read.js";
import type { OutlookCalendarConfig } from "../../src/modules/ingestion/sources/outlook-calendar/config.js";
import { defineOutlookCalendarSource } from "../../src/modules/ingestion/sources/outlook-calendar/outlook-calendar.js";
import { outlookEventPath } from "../../src/modules/ingestion/sources/outlook-calendar/paths.js";
import { EVENT_SELECT } from "../../src/modules/ingestion/sources/outlook-calendar/projection.js";
import type { OutlookSeriesRaw } from "../../src/modules/ingestion/sources/outlook-calendar/raw.js";
import { outlookEventId, outlookSeriesVersion, outlookSingleVersion } from "../../src/modules/ingestion/sources/outlook-calendar/version.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGraph, type FakeGraphHandler, startFakeGraph } from "../support/fake-graph.js";
import { type FakeCalendar, type FakeEvent, fakeCalendar } from "../support/fake-graph-calendar.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

/**
 * **Outlook Calendar through the real runtime and real Postgres, against the fake Graph**: `RefreshService` → `SourceRuntime` → the census (calendars, their events, each master's
 * version, the re-check) → the diff against `manifest_files.source_version` → `fetchObject` → the `Exporter` →
 * reconciliation. Only Graph is fake (`support/fake-graph-calendar.ts`).
 *
 * The overrides are `outlook-mail-read.test.ts`'s: the transport sends `graph.microsoft.com` to the fake's loopback port;
 * the plugin is registered a second time under its own key, **with `experimental: false`**, so deletions are seen
 * (Task 19); the pacing is lifted. Every read is seven hours after the last. A handler `ahead` of the calendar half lets
 * one test answer a request first.
 *
 * Paths and bytes come from `outlookEventPath` and the Normalizer, never a literal.
 */

const graphTarget = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "graph.microsoft.com", graphTarget) };
});

const CALENDAR_UNDER_TEST = "outlook_calendar_under_test";
const CONNECTION_NAME = "Outlook Calendar 1";
/** Its own Graph user id, so no other file's budget bucket is shared. */
const ACCOUNT = "outlook-calendar-read-user-0001";
const T0 = Date.parse("2026-11-10T08:00:00Z");
const HOURS = 60 * 60 * 1000;
/** A real calendar id is ~150 characters of base64 with `/`, `+` and `=`: its token is clipped and hashed, and every URL encodes it. */
const WORK =
  "AAMkAGVmMDEzMTM4LTZmYWUtNDdkNC1hMDZiLTU1OGY5OTZhYmY4OABGAAAAAAAiQ8W967B7TKBjgx9rVEURBwAiIsqMbYjsT5e/T7KzowPTAAAAAAEGAAAiIsqMbYjsT5e+T7KzowPTAAAZqyHGAAA=";
const FAMILY = "cal-family";
const STANDUP = "ev-standup";
const REVIEW = "ev-review";
const DENTIST = "ev-dentist";
const FILED = [STANDUP, REVIEW, DENTIST];
const CALENDAR_OF: Readonly<Record<string, string>> = { [STANDUP]: WORK, [REVIEW]: WORK, [DENTIST]: FAMILY };
const enc = encodeURIComponent;
const exactly = (path: string): RegExp => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

/** The real Source's Entities, stamped with the test key the Connection is registered under (a Manifest row is `(source_type, …)`). */
function stamped(extractor: CensusExtractor<OutlookCalendarConfig, OutlookSeriesRaw>): CensusExtractor<OutlookCalendarConfig, OutlookSeriesRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<OutlookSeriesRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: CALENDAR_UNDER_TEST,
    }),
  };
}

/** The mailbox every test starts from: two calendars, a series with a changed and a cancelled occurrence, two single events. */
function seed(calendar: FakeCalendar): void {
  calendar.addCalendar({ id: WORK, name: "Calendar" });
  calendar.addCalendar({ id: FAMILY, name: "Family" });
  calendar.addEvent({
    id: STANDUP,
    calendarId: WORK,
    type: "seriesMaster",
    subject: "Weekly standup",
    start: "2026-11-03T09:00:00.0000000",
    end: "2026-11-03T09:15:00.0000000",
    exceptions: [{ id: "ev-standup-x1", changeKey: "ck-x1", subject: "Weekly standup, moved", originalStart: "2026-11-10T09:00:00Z" }],
    cancelled: ["2026-11-17"],
  });
  calendar.addEvent({ id: REVIEW, calendarId: WORK, subject: "Quarterly review", start: "2026-10-28T16:00:00.0000000", end: "2026-10-28T17:00:00.0000000" });
  // The last half hour of a year in UTC: its month is December, whatever the host's zone.
  calendar.addEvent({ id: DENTIST, calendarId: FAMILY, subject: "Dentist", start: "2025-12-31T23:30:00.0000000", end: "2026-01-01T00:15:00.0000000" });
  // The real listing holds none; one here proves the census files none.
  calendar.addEvent({ id: "ev-standup-o3", calendarId: WORK, type: "occurrence" });
}

describeIntegration("Outlook Calendar: a read lands every readable calendar's events, re-checks the absent and deletes only what left", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  let graph: FakeGraph;
  let calendar: FakeCalendar;
  /** Answers before the calendar half while set; reset before every test. */
  let ahead: FakeGraphHandler | undefined;
  /** Every file the Normalizer produced, latest by path — what the Manifest's hashes are held to. */
  const normalized = new Map<string, VaultFile>();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { MICROSOFT_SOURCE_CLIENT_ID: "outlook-under-test-client", MICROSOFT_SOURCE_CLIENT_SECRET: "outlook-under-test-secret" },
    });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    const real = defineOutlookCalendarSource();
    const registered = underTest(real, { sourceType: CALENDAR_UNDER_TEST, normalized });
    api.app.get(SourceRegistry).register({ ...registered, experimental: false, extractor: stamped(real.extractor as CensusExtractor<OutlookCalendarConfig, OutlookSeriesRaw>) } as SourcePlugin);
  }, 120_000);

  beforeEach(async () => {
    graph = await startFakeGraph();
    graph.me = { ...graph.me, id: ACCOUNT };
    graphTarget.host = graph.host;
    ahead = undefined;
    graph.use((request) => ahead?.(request));
    calendar = fakeCalendar(graph);
    normalized.clear();
    seed(calendar);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    graphTarget.host = "";
    await graph.close();
  });

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
  }

  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `outlook-calendar-${newUuidV7()}`, email: `outlook-calendar-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: CALENDAR_UNDER_TEST, typedName: CONNECTION_NAME, config: {} });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: ACCOUNT,
      accountName: null,
      nameEntersPath: { orElse: "Outlook Calendar" },
      credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: "fake-graph-token", refreshToken: "fake-graph-refresh" }) },
    });
    return { scope: account.scope, connectionId: created.id };
  };

  const readAt = async (fixture: Fixture, atMs: number): Promise<{ failedReads: number }> => {
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    const outcome = await readVault(refresh, fixture.scope, at);
    expect(outcome).toMatchObject({ kind: "refreshed", connections: 1, skippedByInterval: 0 });
    return outcome as { failedReads: number };
  };

  interface ManifestRow {
    readonly id: string;
    readonly source_object_id: string;
    readonly kind: string;
    readonly path: string;
    readonly content_hash: string | null;
    readonly source_version: string | null;
  }

  const rowsOf = async (fixture: Fixture): Promise<ManifestRow[]> => {
    const { rows } = await schema.query<ManifestRow>(
      "select id, source_object_id, kind, path, content_hash, source_version from manifest_files where vault_id = $1 order by path",
      [fixture.scope.vaultId],
    );
    return rows;
  };

  const manifestVersionOf = async (fixture: Fixture): Promise<string> =>
    (await schema.query<{ v: string }>("select manifest_version::text as v from vaults where id = $1", [fixture.scope.vaultId])).rows[0]?.v ?? "";

  /** A seeded event's `source_object_id`: `<calendar id>~<event id>`. */
  const objectId = (id: string): string => outlookEventId(CALENDAR_OF[id] ?? "", id);
  const rowOf = (rows: readonly ManifestRow[], id: string): ManifestRow | undefined => rows.find((row) => row.source_object_id === objectId(id));
  const idsOf = (rows: readonly ManifestRow[]): string[] => rows.map((row) => row.source_object_id).sort();

  const stateOf = async (fixture: Fixture): Promise<string | undefined> =>
    (await api.app.get(ConnectionLifecycleService).find(fixture.scope, fixture.connectionId))?.state;

  /** A pick, saved the production way: the config bag `ConnectService` writes, `forceFullNextRead` and all. */
  const pick = async (fixture: Fixture, selection: readonly string[], atMs: number): Promise<void> => {
    await new ConnectionsRepository(schema.db).updateConfig(
      fixture.scope,
      fixture.connectionId,
      { selection },
      { forceFullNextRead: true, invalidateCursor: false, at: new Date(atMs) },
    );
  };

  /** From now on the calendar's events listing and its events by id answer `403`; the calendar listing still names it. */
  const refuse = (id: string): void => void calendar.addCalendar({ ...calendar.calendar(id), refused: true });

  /** Where the layout puts an event, from the fake's own fields. */
  const pathOf = (event: FakeEvent): string =>
    outlookEventPath({
      connectionName: CONNECTION_NAME,
      account: ACCOUNT,
      calendar: { id: event.calendarId, name: calendar.calendar(event.calendarId).name },
      id: outlookEventId(event.calendarId, event.id),
      event: { subject: event.subject, start: `${event.start.slice(0, 19)}Z` },
    } as OutlookSeriesRaw).join("/");

  /** The version the census should state, from the fake's own fields. */
  const versionOf = (event: FakeEvent): string => {
    const calendarName = calendar.calendar(event.calendarId).name;
    if (event.type !== "seriesMaster") return outlookSingleVersion(event.changeKey, calendarName);
    return outlookSeriesVersion({
      changeKey: event.changeKey,
      exceptions: event.exceptions.map(({ id, changeKey }) => ({ id, changeKey })),
      // The fake names a cancelled occurrence as Graph does.
      cancelled: event.cancelled.map((date) => `OID.${event.id}.${date}`),
      calendarName,
    });
  };

  const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
  const text = (path: string): string => new TextDecoder().decode(normalized.get(path)?.content);

  /**
   * Requests for one event by id since `from`. The fetch's first request asks `EVENT_SELECT`; a master's version request
   * (the census's, or the fetch's second) `$expand`s its exceptions; the re-check does neither.
   */
  const eventAt = (id: string): string => `/v1.0/me/calendars/${enc(CALENDAR_OF[id] ?? "")}/events/${enc(id)}`;
  const byId = (id: string, from: number) => graph.journal.slice(from).filter((request) => request.path === eventAt(id));
  const fetches = (id: string, from = 0): number => byId(id, from).filter((request) => request.query.get("$select") === EVENT_SELECT).length;
  const asks = (id: string, from = 0): number => byId(id, from).filter((request) => request.query.get("$select") !== EVENT_SELECT && !request.query.has("$expand")).length;
  const versionAsks = (id: string, from = 0): number => byId(id, from).filter((request) => request.query.get("$select") !== EVENT_SELECT && request.query.has("$expand")).length;
  const everyFetch = (from: number): number =>
    graph.journal.slice(from).filter((request) => /^\/v1\.0\/me\/calendars\/[^/]+\/events\/[^/]+$/.test(request.path) && request.query.get("$select") === EVENT_SELECT).length;
  const listings = (calendarId: string, from = 0): number => graph.journal.slice(from).filter((request) => request.path === `/v1.0/me/calendars/${enc(calendarId)}/events`).length;

  // ── The first read, and the next ───────────────────────────────────────────────────────────────

  it("lands every calendar's events under calendar/YYYY/MM, byte for byte the Normalizer's", async () => {
    const fixture = await aConnectedVault();
    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    const rows = await rowsOf(fixture);
    const filed = FILED.map((id) => calendar.event(id));
    // The occurrence the listing named is not a file of its own.
    expect(rows.map((row) => row.path)).toEqual(filed.map(pathOf).sort());
    for (const event of filed) {
      const row = rowOf(rows, event.id);
      // Under the calendar's folder, year and month of `start` in UTC, read off the fake's own string.
      expect(row?.path.split("/").slice(3, 5), event.id).toEqual([event.start.slice(0, 4), event.start.slice(5, 7)]);
      expect(row?.content_hash, event.id).toBe(sha256(normalized.get(row?.path ?? "")?.content ?? ""));
      expect(row?.source_version, event.id).toBe(versionOf(event));
      expect(row?.kind).toBe("event");
    }
    // One file per series, its changed and cancelled occurrences in it; the text body was asked for and printed.
    const series = text(pathOf(calendar.event(STANDUP)));
    expect(series).toContain("## Changed occurrences");
    expect(series).toContain("- **Title:** Weekly standup, moved\n");
    expect(series).toContain("## Cancelled occurrences\n\n- 2026-11-17\n");
    expect(text(pathOf(calendar.event(REVIEW)))).toContain("Body of ev-review");
    expect(text(pathOf(calendar.event(REVIEW)))).not.toContain("<p>");
    for (const request of graph.journal.filter((r) => r.path.startsWith("/v1.0/me/"))) expect(request.headers.prefer, request.path).toContain('IdType="ImmutableId"');
  }, 120_000);

  it("a second read fetches nothing when nothing changed, and bumps no manifest version", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);
    const version = await manifestVersionOf(fixture);

    const mark = graph.journal.length;
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    // The master is asked for its version every pass, and the answer did not move it.
    expect(versionAsks(STANDUP, mark)).toBe(1);
    expect(everyFetch(mark)).toBe(0);
    expect(await rowsOf(fixture)).toEqual(before);
    expect(await manifestVersionOf(fixture)).toBe(version);
  }, 120_000);

  it("⚠ an exception edited under an unchanged master rewrites that series file and no other", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    const master = calendar.event(STANDUP);
    // The exception's changeKey and subject move; the master's changeKey does not.
    master.exceptions[0] = { id: "ev-standup-x1", changeKey: "ck-x1-edited", subject: "Weekly standup, moved to 10:00", originalStart: "2026-11-10T09:00:00Z" };
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(everyFetch(mark)).toBe(1);
    expect(fetches(STANDUP, mark)).toBe(1);
    const after = await rowsOf(fixture);
    const was = rowOf(before, STANDUP);
    const now = rowOf(after, STANDUP);
    expect(now?.id).toBe(was?.id);
    expect(now?.path).toBe(was?.path);
    expect(now?.source_version).toBe(versionOf(master));
    expect(now?.source_version).not.toBe(was?.source_version);
    expect(now?.content_hash).toBe(sha256(normalized.get(now?.path ?? "")?.content ?? ""));
    expect(text(now?.path ?? "")).toContain("- **Title:** Weekly standup, moved to 10:00\n");
    for (const id of [REVIEW, DENTIST]) expect(rowOf(after, id), id).toEqual(rowOf(before, id));
  }, 120_000);

  it("a calendar rename moves its folder", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    calendar.calendar(WORK).name = "Work";
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(everyFetch(mark)).toBe(2);
    const after = await rowsOf(fixture);
    for (const id of [STANDUP, REVIEW]) {
      const event = calendar.event(id);
      const now = rowOf(after, id);
      expect(fetches(id, mark), id).toBe(1);
      expect(now?.id, id).toBe(rowOf(before, id)?.id);
      expect(now?.path, id).toBe(pathOf(event));
      expect(now?.path.split("/")[2], id).toMatch(/^Work__/);
      expect(now?.source_version, id).toBe(versionOf(event));
      expect(now?.content_hash, id).toBe(sha256(normalized.get(now?.path ?? "")?.content ?? ""));
    }
    expect(after.filter((row) => row.path.split("/")[2]?.startsWith("Calendar__"))).toEqual([]);
    expect(rowOf(after, DENTIST)).toEqual(rowOf(before, DENTIST));
    expect(after).toHaveLength(before.length);
  }, 120_000);

  // ── The re-check: nothing leaves unasked, but a calendar not read leaves whole ─────────────────

  it("an event deleted at Microsoft leaves; one the listing skipped stays", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    calendar.remove(REVIEW);
    calendar.unlist(DENTIST);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture);
    expect(rowOf(after, REVIEW)).toBeUndefined();
    expect(rowOf(after, DENTIST)).toEqual(rowOf(before, DENTIST));
    expect(idsOf(after)).toEqual([STANDUP, DENTIST].map(objectId).sort());
    for (const id of [REVIEW, DENTIST]) expect(asks(id, mark), id).toBe(1);
    expect(everyFetch(mark)).toBe(0);
  }, 120_000);

  it("⚠ with an empty pick, a calendar the listing did not show but which still answers by id is read: its stored events stay", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);
    expect(rowOf(before, DENTIST)).toBeDefined();

    const mark = graph.journal.length;
    // A short listing: the calendar still answers by id.
    calendar.addCalendar({ ...calendar.calendar(FAMILY), unlisted: true });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(graph.journal.slice(mark).filter((request) => request.path === `/v1.0/me/calendars/${enc(FAMILY)}`).map((r) => r.query.get("$select"))).toEqual(["id,name"]);
    expect(listings(FAMILY, mark)).toBe(1);
    expect(await rowsOf(fixture)).toEqual(before);
  }, 120_000);

  it("⚠ narrowing the pick to one calendar removes the other calendar's files although its events still answer by id", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);
    expect(rowOf(before, DENTIST)).toBeDefined();

    const mark = graph.journal.length;
    await pick(fixture, [WORK], T0 + 7 * HOURS);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    // Neither listed nor asked by id.
    expect(listings(FAMILY, mark)).toBe(0);
    expect(byId(DENTIST, mark)).toHaveLength(0);
    const after = await rowsOf(fixture);
    expect(rowOf(after, DENTIST)).toBeUndefined();
    for (const id of [STANDUP, REVIEW]) expect(rowOf(after, id), id).toEqual(rowOf(before, id));
    expect(after).toHaveLength(2);
    // The premise: asked, it would have answered.
    expect((await fetch(`${graph.origin}${eventAt(DENTIST)}?$select=id,changeKey,type`)).status).toBe(200);
  }, 120_000);

  it("⚠ a calendar whose listing and whose events both answer 403 leaves its files while the others stay, and the read completes", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);
    expect(rowOf(before, DENTIST)).toBeDefined();

    const mark = graph.journal.length;
    refuse(FAMILY);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    // Its listing was refused once; its stored event was not asked, so its `403` by id could not fail the read.
    expect(listings(FAMILY, mark)).toBe(1);
    expect(byId(DENTIST, mark)).toHaveLength(0);
    const after = await rowsOf(fixture);
    expect(rowOf(after, DENTIST)).toBeUndefined();
    for (const id of [STANDUP, REVIEW]) expect(rowOf(after, id), id).toEqual(rowOf(before, id));
    expect(after).toHaveLength(2);
    expect(await stateOf(fixture)).toBe("active");
    // The premise: by id it answers `403` too.
    expect((await fetch(`${graph.origin}${eventAt(DENTIST)}?$select=id,changeKey,type`)).status).toBe(403);
  }, 120_000);

  it("⚠ every calendar refused fails the read and retires nothing", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    refuse(WORK);
    refuse(FAMILY);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 1 });

    // `fatal`: each listing asked once, not retried.
    expect(listings(WORK, mark)).toBe(1);
    expect(listings(FAMILY, mark)).toBe(1);
    expect(await rowsOf(fixture)).toEqual(before);
  }, 120_000);

  it("⚠ an event moved to another calendar leaves its old path even when Graph answers it under the old calendar", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    expect(rowOf(await rowsOf(fixture), REVIEW)).toBeDefined();

    const mark = graph.journal.length;
    calendar.anyCalendarById = true;
    const moved = calendar.addEvent({ ...calendar.event(REVIEW), calendarId: FAMILY });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    // The old address is not asked by id, so its answer cannot name it again.
    expect(byId(REVIEW, mark)).toHaveLength(0);
    const after = await rowsOf(fixture);
    expect(rowOf(after, REVIEW)).toBeUndefined();
    const now = after.find((row) => row.source_object_id === outlookEventId(FAMILY, REVIEW));
    expect(now?.path).toBe(pathOf(moved));
    expect(now?.source_version).toBe(versionOf(moved));
    expect(idsOf(after)).toEqual([objectId(STANDUP), objectId(DENTIST), outlookEventId(FAMILY, REVIEW)].sort());
    // The premise: asked under the old calendar, it would have answered.
    expect((await fetch(`${graph.origin}${eventAt(REVIEW)}?$select=id,changeKey,type`)).status).toBe(200);
  }, 120_000);

  // ── One bad answer is one event ────────────────────────────────────────────────────────────────

  it("⚠ a stored event whose re-check answer came back without changeKey keeps its file byte for byte and its source_version", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    calendar.unlist(REVIEW);
    graph.failNext({ path: exactly(eventAt(REVIEW)) }, { status: 200, body: { id: REVIEW, type: "singleInstance" } });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(asks(REVIEW, mark)).toBe(1);
    expect(fetches(REVIEW, mark)).toBe(0);
    expect(await rowsOf(fixture)).toEqual(before);
  }, 120_000);

  it("⚠ an event fetched with a cold memo whose calendar answer has no name keeps its old file byte for byte and its old source_version, and the next read fetches it again", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    calendar.event(REVIEW).changeKey = "ck-review-2";
    // The census remembers the name; the clock passes the memo's ten minutes before the event's first fetch is
    // answered, and the calendar, asked again, answers without its name.
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    const calendarAt = `/v1.0/me/calendars/${enc(WORK)}`;
    ahead = (request) => {
      if (request.path === eventAt(REVIEW) && request.query.get("$select") === EVENT_SELECT) skew = MEMO_TTL_MS;
      return request.path === calendarAt ? { status: 200, body: { id: WORK } } : undefined;
    };
    let mark = graph.journal.length;
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(fetches(REVIEW, mark)).toBeGreaterThan(0);
    expect(graph.journal.slice(mark).filter((request) => request.path === calendarAt).length).toBeGreaterThan(0);
    expect(await rowsOf(fixture)).toEqual(before);

    ahead = undefined;
    mark = graph.journal.length;
    expect(await readAt(fixture, T0 + 14 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(fetches(REVIEW, mark)).toBe(1);
    expect(rowOf(await rowsOf(fixture), REVIEW)?.source_version).toBe(outlookSingleVersion("ck-review-2", "Calendar"));
  }, 240_000);
});
