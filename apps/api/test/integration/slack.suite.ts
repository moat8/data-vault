import { Exporter } from "../../src/modules/export/exporter.js";
import { adoptSlackArchivePolicies } from "../../src/main.slack-archive-adopt.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { REFRESH_LONG_QUEUE } from "../../src/platform/queue/queue-names.js";
import { planSlackArchive } from "../../src/modules/ingestion/sources/slack/archive-planning.js";
import { SlackArchiveService } from "../../src/modules/ingestion/sources/slack/archive.service.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { SlackArchiveRepository } from "../../src/modules/connections/slack-archive.repository.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { aCompletedFullEnumeration, anObject } from "../support/enumeration.js";
import { readFile } from "node:fs/promises";
import { refreshWith, quickLadder, runtimeFrom } from "../support/bounded-refresh.js";
import type { Converted, Refused } from "../../src/platform/converter/index.js";
import { decodeSlackParent } from "../../src/modules/ingestion/sources/slack/paths.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { slackFileAddress } from "../../src/modules/ingestion/sources/slack/paths.js";
import { createHash } from "node:crypto";
import { connectWithTokenResponseSchema, rereadHistoryResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";
import { describe, it, splitDescribe } from "../support/test-parts.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { type SlackConfig } from "../../src/modules/ingestion/sources/slack/config.js";
import type { SlackRaw } from "../../src/modules/ingestion/sources/slack/raw.js";
import { defineSlackSource } from "../../src/modules/ingestion/sources/slack/slack.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled, withPrepareQueue, withRefreshLongQueue, withRefreshQueue } from "../support/queue.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { type FakeSlack, startFakeSlack } from "../support/fake-slack.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Slack, end to end: connect → read → export → Manifest → Delivery Buffer → a Device's disk →
 * deletion**.
 *
 * Everything in that sentence is the real component. The connect hop is the real
 * `POST /api/dashboard/connections/token` with a real probe against a provider that really answers
 * `auth.test`; the read is `RefreshConsumer` → `RefreshService` → `SourceRuntime` → this plugin's
 * Extractor; the paths are the real `Exporter`'s; the deletion is `ReconciliationService` behind its
 * coverage gate. Only *Slack* is fake, and `support/fake-slack.ts` says exactly what that leaves
 * unproven.
 *
 * ## What this file holds that `slack-source.test.ts` cannot
 *
 * That file drives the same plugin through the same runtime with **no database**, so
 * `SourceRuntime.#storedVersions` answers an empty map, every census entry compares unequal, and
 * every named object is fetched — its own declared degradation, *expensive rather than wrong*. Here
 * the `source_version` column is real, so **the version diff is real**, and with it every claim this
 * design makes about *what a second read costs* and *when a file leaves a person's disk*. All nine
 * scenarios below are that half.
 *
 * ## The three overrides this file makes, and why none of them is cheating
 *
 * 1. **The plugin is built against the fake Slack's endpoints and a clock this file holds.** Both
 *    parameters exist in `slack.ts` for this reason and it says so: an Extractor nailed to
 *    `slack.com` cannot be driven by anything short of a live workspace, and a horizon nailed to
 *    `Date.now` makes the freshness bands and the horizon floor unreachable from a test. The clock
 *    stands still everywhere but the thread seal, which is invisible without moving it —
 *    see {@link clockMs}.
 * 2. **It is registered under its own `sourceType`, and its Entities are stamped with the same
 *    string.** `SourceCatalog` already registered the *real* Slack plugin — unconditionally, because
 *    an unconfigured Source is marked and never hidden — and a second registration under the same
 *    key is a `DuplicateSourceType`, correctly. The **stamp** is the half that is not optional here
 *    and it is {@link asItsOwnSourceType}: the Manifest's identity is
 *    `(source_type, source_object_id, kind)` and the runtime looks a stored version up under
 *    **`plugin.sourceType`**, so a copy registered under one key whose rows land under another finds
 *    nothing, calls every census entry changed, and re-fetches the whole corpus on every pass —
 *    silently, and correctly as far as the bytes go. **Four of the nine scenarios below assert what
 *    a second read did *not* fetch**, and all four would have passed while proving nothing — which is
 *    how this was found. ⚠ It changes no
 *    path: `SLACK_CORPUS_SEGMENT` is a separate constant from `SLACK_SOURCE_TYPE` for exactly this
 *    reason — *a catalog key and a name for a tree are two facts that happen to spell the same*
 *    [`sources/slack/paths.ts`] — so every path below is the shipped one, byte for byte.
 * 3. ⚠ **The two attempt stamps are moved backwards between reads** — see {@link ageTheLastAttempt}.
 *    Slack is the fourteenth slot's first real user and declares a **fifteen-minute floor**, so two
 *    reads of one Connection are fifteen minutes apart by design. Back-dating the stamps is that
 *    wait, without the wait; the floor itself is proved at its own call site in
 *    `integration/read-interval.test.ts`, which is where it lives.
 *
 * ## One fake workspace, and every scenario owns its own channels
 *
 * The database is truncated between tests and the fake Slack is not — it is one process on one port
 * for the file. So each scenario adds channels with ids of its own and **selects exactly those**
 * through `config.selection`, which is the read law doing the isolation rather than a filter in an
 * assertion. What that costs is one shared roster: `README__<T…>.md` names every channel in the
 * listing, including other scenarios'. Its *presence* is asserted everywhere and its *contents* only
 * where a scenario put something in it.
 */

/** The key the copy under test registers under — see the header. */
const SLACK_UNDER_TEST = "slack";

/** The fake's own `auth.test` answers. The team id is a Vault path segment, so it is a fixture fact. */
const TEAM_ID = "T024BE7LD";
const conversionNames: string[] = [];
let conversion: (name: string) => Promise<Converted | Refused> = async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "converted document" }] });
const WORKSPACE = `slack/Northwind Labs__${TEAM_ID}`;

/**
 * ⚠ **One sampled clock, and the whole design's arithmetic hangs off it** — the horizon floor and
 * the three freshness bands are both functions of this instant, so every `ts` below is written as an
 * offset from it and the seal is a fact a test can state rather than a race it has to tolerate.
 */
const NOW = Date.UTC(2026, 2, 5, 11, 30, 0);
const ONE_DAY_MS = 86_400_000;

/**
 * ⚠⚠ **The clock the plugin is built with, and it moves in exactly one test**.
 *
 * Everything else in this file wants a *fixed* instant, because a horizon floor and a UTC day
 * boundary are facts a test should be able to state. The thread seal is the one claim that is
 * invisible under a fixed one: freshness is a **function of when the pass ran**, so with the clock
 * standing still every thread's version is stable whatever band it is in, and *"a sealed thread is
 * not re-checked"* would pass against a design with no seal in it at all.
 */
let clockMs = NOW;

/** Any string at all: the fake accepts any bearer, and *which* string it is is `connect-path`'s question. */
const TOKEN = "xoxp-a-user-token";

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly size_bytes: number;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly next_cursor: string | null;
  readonly manifest_version: string;
}

/** An instant as Slack's own `seconds.microseconds`, which is what a message's identity actually is. */
function tsAt(epochMs: number, micros = "000000"): string {
  return `${Math.floor(epochMs / 1000)}.${micros}`;
}

/** `NOW` minus a whole number of days, at a fixed time of day so the UTC date is unambiguous. */
function daysBefore(days: number, hour = 9, minute = 43, second = 32): number {
  const day = new Date(NOW - days * ONE_DAY_MS);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, minute, second);
}

function utcDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/**
 * ⚠⚠ **The copy's Entities carry the key the copy is registered under** — see the header's second
 * override. Nothing else about the read changes: same census, same versions, same normalizer, same
 * paths, same bytes. What changes is the one column that has to agree with the registry for the
 * version diff to be a diff at all.
 */
function asItsOwnSourceType(extractor: CensusExtractor<SlackConfig, SlackRaw>): CensusExtractor<SlackConfig, SlackRaw> {
  return {
    ...extractor,
    async *fetchParent(session, context, parent) {
      for await (const event of extractor.fetchParent!(session, context, parent)) {
        yield event.kind === "entity" ? { ...event, entity: { ...event.entity, sourceType: SLACK_UNDER_TEST } } : event;
      }
    },
    fetchObject: async (session, context, ref): Promise<Entity<SlackRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: SLACK_UNDER_TEST,
    }),
  };
}

describeIntegration("Slack, end to end", () => {
  afterEach(async () => { if (api) await readsSettled(api.queuePrefix); });
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let slack: FakeSlack;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    slack = await startFakeSlack();
    // A whole workspace in one page each: the pagination edges are `slack-read.test.ts`'s, and the
    // two terminators are pinned there against the measured shapes.
    slack.listPageSize = 200;
    slack.historyPageSize = 999;
    slack.usersPageSize = 200;

    api = await bootApi({ schema: schema.name, googleUrl: google.url });

    const real = defineSlackSource(slack.endpoints, () => clockMs, { async convert(input) { conversionNames.push(input.name); return conversion(input.name); } });
    Object.assign(api.app.get(SourceRegistry).require(SLACK_UNDER_TEST), {
      ...real,
      sourceType: SLACK_UNDER_TEST,
      // Narrowed here because `SourcePlugin`'s extractor is the union of all three shapes and this
      // plugin's `enumeration: {kind: "census"}` is what picks the arm — a fact the compiler holds at
      // the literal in `slack.ts` and cannot carry through a spread.
      extractor: asItsOwnSourceType(real.extractor as CensusExtractor<SlackConfig, SlackRaw>),
    } as SourcePlugin);

    expect(api.app.get(RefreshConsumer).start()).toBe(true);

    // The two people every scenario renders. `U-PRIYA` is deliberately in no directory at all, so
    // the id every file renders raw is reachable from here too.
    slack.addMember({ id: "U-DANA", displayName: "Dana Whitfield", profileRealName: "Dana Whitfield" });
    slack.addMember({ id: "U-MARCUS", realName: "Marcus Oyelaran" });
  }, 60_000);

  afterAll(async () => {
    if (api) await readsSettled(api.queuePrefix);
    await api?.close();
    await slack?.close();
    await google?.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `slack-${seq}-${newUuidV7()}`, email: `slack-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /**
   * **The whole of connecting: one call, no redirect, no browser hop**.
   *
   * The token is probed at the provider *before anything is written*, so a Connection exists here
   * only because the fake's `auth.test` answered a team id and a user id.
   */
  const connect = async (fixture: TestAccountFixture, selection: readonly string[]): Promise<string> => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: SLACK_UNDER_TEST,
      config: { selection, horizonDays: 30 },
      token: TOKEN,
    });
    expect(response.status).toBe(201);
    return connectWithTokenResponseSchema.parse(await response.json()).connection_id;
  };

  // Prepared rollout fixtures begin with the pre-feature recent-only Manifest, then activate slices.
  const connectForArchiveAttempt = async (fixture: TestAccountFixture, selection: readonly string[]): Promise<string> => {
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const declaration = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census" } });
    try {
      const id = await connect(fixture, selection);
      await readsSettled(api.queuePrefix);
      return id;
    } finally { Object.assign(plugin, { enumeration: declaration }); }
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  /**
   * Polls the Manifest until `wanted` holds, then answers it. The failure message carries the
   * Connection's own last error, because *"the Manifest never reached N files"* on its own says
   * nothing about which of a read's twenty steps did not happen.
   */
  const manifestUntil = async (
    fixture: TestAccountFixture,
    wanted: (page: ManifestPage) => boolean,
    describeWanted: string,
  ): Promise<ManifestPage> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const page = await manifestNow(fixture);
      if (page.manifest_version !== "0" && wanted(page)) return page;
      if (Date.now() > deadline) {
        throw new Error(
          `the Manifest never ${describeWanted}; it holds ${page.items.length} file(s): ` +
            `${page.items.map((item) => item.path).join(", ")}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  const manifestOnceItHas = (fixture: TestAccountFixture, files: number): Promise<ManifestPage> =>
    manifestUntil(fixture, (page) => page.items.length === files, `held ${files} file(s)`);

  /**
   * ⚠⚠ **Fifteen minutes of wall clock, without the wall clock**.
   *
   * Slack declares `{floorMs: 900_000, passMultiple: 20}` — it is the fourteenth slot's *first real
   * user*, because it holds no quiescence probe and every pass is a full census. `RefreshService`
   * compares that interval against the **later** of `last_read_at` and `last_read_failed_at`, so a
   * second pulse inside the floor is skipped and writes nothing at all. Every scenario below is
   * about what a *second* read does, so every one of them has to get past it.
   *
   * The two honest ways past are waiting and moving the stamps; the two dishonest ones are declaring
   * a different `minReadInterval` on the copy under test (which stops testing the shipped plugin)
   * and writing `force_full_next_read` (which is a *different* read — it also bypasses the census's
   * own diff bookkeeping, and two of the scenarios below assert precisely that nothing was
   * re-fetched). So the stamps move, and nothing else does.
   */
  const ageTheLastAttempt = async (connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
  };

  /** One more complete refresh job: past the floor, pulsed, and waited for. */
  const readAgain = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await readsSettled(api.queuePrefix);
    await ageTheLastAttempt(connectionId);
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
  };

  /** The bytes a Device actually receives for one path — the Delivery Buffer's own answer. */
  const download = async (fixture: TestAccountFixture, path: string): Promise<string> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer()).toString("utf8");
  };

  const pathsOf = (page: ManifestPage): string[] => page.items.map((item) => item.path).sort();

  /** Every Manifest row of one Connection, with the two columns the version diff is made of. */
  const rowsOf = async (connectionId: string) =>
    (
      await schema.query<{ path: string; source_version: string | null; updated_at: Date; kind: string }>(
        "select path, source_version, updated_at, kind from manifest_files where connection_id = $1 order by path",
        [connectionId],
      )
    ).rows;

  /** What the fake was asked for since a mark — how *"it was not re-checked"* is asserted at all. */
  const requestsSince = (mark: number): string[] => slack.requests.slice(mark);

  it("native dual horizons import once, freeze window changes, retire shared ownership and converge cold historical Prepare", async () => {
    const originalClock = clockMs;
    const settings = api.app.get(ConfigService).config;
    const originalDepth = settings.slackArchiveDays;
    const now = Date.now(); clockMs = now;
    const channel = "C-NATIVE-HORIZONS";
    const recentTs = tsAt(now - 3_600_000);
    const activeTs = tsAt(now - 20 * ONE_DAY_MS);
    const frozenRoot = tsAt(now - 70 * ONE_DAY_MS);
    const frozenReply = tsAt(now - 70 * ONE_DAY_MS + 60_000);
    const shared = slack.addFile({ id: "F-NATIVE-HORIZONS", name: "shared.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false, size: 3 }, Buffer.from("abc"));
    slack.addChannel({ id: channel, name: "native-horizons" });
    slack.post({ channelId: channel, ts: recentTs, text: "recent", files: [shared] });
    slack.post({ channelId: channel, ts: activeTs, text: "active original" });
    slack.post({ channelId: channel, ts: frozenRoot, text: "frozen root", files: [shared] });
    slack.post({ channelId: channel, ts: frozenReply, threadTs: frozenRoot, text: "frozen reply", files: [shared] });
    const fixture = await enrol();
    try {
      const declaration = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).enumeration;
      expect(declaration).toMatchObject({ kind: "census", bounded: { decodeParent: expect.any(Function) } });
      const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix);
      const archive = new SlackArchiveRepository(api.app.get(DatabaseService).db);
      expect(await archive.pending(fixture.scope, connectionId)).toBeDefined();
      expect((await manifestNow(fixture)).items.some(row => row.path.includes(utcDate(now - 70 * ONE_DAY_MS)))).toBe(false);
      for (let slice = 0; slice < 6 && await archive.pending(fixture.scope, connectionId); slice++) { await pulse(fixture); await readsSettled(api.queuePrefix); }
      expect(await archive.pending(fixture.scope, connectionId)).toBeUndefined();
      const imported = await manifestNow(fixture);
      expect(imported.items).toHaveLength(5);
      const active = imported.items.find(row => row.kind === "slackDay" && row.path.includes(utcDate(now - 20 * ONE_DAY_MS)))!;
      const frozen = imported.items.filter(row => row.path.includes(utcDate(now - 70 * ONE_DAY_MS)));
      const child = imported.items.find(row => row.kind === "uploaded_file")!;
      const save = async (window: number) => {
        const result = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, { config: { selection: [channel], horizonDays: window } });
        expect(result.status).toBe(200);
        expect((await schema.query<{ force_full_next_read: boolean }>("select force_full_next_read from connections where id=$1", [connectionId])).rows[0]!.force_full_next_read).toBe(false);
      };
      await save(1);
      slack.editMessage(channel, activeTs, "active changed while frozen");
      slack.editMessage(channel, frozenRoot, "old frozen changed");
      const recentMark = slack.requests.length;
      const downloads = slack.downloads.length;
      await readAgain(fixture, connectionId);
      const narrow = await manifestNow(fixture);
      expect(narrow.items.find(row => row.path === active.path)).toEqual(active);
      for (const row of frozen) expect(narrow.items.find(current => current.path === row.path)).toEqual(row);
      expect(requestsSince(recentMark).filter(request => request.startsWith("conversations.replies"))).toEqual([]);
      expect(slack.downloads.length).toBe(downloads);
      await save(30); await readAgain(fixture, connectionId);
      expect(await download(fixture, active.path)).toContain("active changed while frozen");
      for (const row of frozen) expect((await manifestNow(fixture)).items.find(current => current.path === row.path)).toEqual(row);
      Object.assign(settings, { slackArchiveDays: 30 });
      const beforeAdoption = await manifestNow(fixture);
      const adoptionMark = slack.requests.length;
      await adoptSlackArchivePolicies(api.app.get(DatabaseService).db, 30, new Date(now));
      expect(requestsSince(adoptionMark)).toEqual([]);
      expect(await manifestNow(fixture)).toEqual(beforeAdoption);
      const expiryMark = slack.requests.length;
      await readAgain(fixture, connectionId);
      const expired = await manifestNow(fixture);
      for (const row of frozen) expect(expired.items.find(current => current.path === row.path)).toBeUndefined();
      expect(expired.items.find(row => row.path === child.path)).toEqual(child);
      expect(requestsSince(expiryMark).filter(request => request.startsWith("conversations.replies"))).toEqual([]);
      slack.setMessageFiles(channel, recentTs, []); await readAgain(fixture, connectionId);
      expect((await manifestNow(fixture)).items.find(row => row.path === child.path)).toBeUndefined();
      await save(1); await readAgain(fixture, connectionId);
      await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
      await api.app.get(DeliveryBufferService).sweep(new Date());
      slack.deleteMessage(channel, activeTs);
      const prepare = await fixture.client.post("/api/device/prepare", { paths: [active.path] });
      expect(await prepare.json()).toMatchObject({ results: [{ path: active.path, outcome: "queued" }] });
      const deadline = performance.now() + 30_000;
      while (true) {
        const counts = await withPrepareQueue(api.queuePrefix, queue => queue.getJobCounts("waiting", "active", "delayed", "prioritized", "failed"));
        expect(counts.failed).toBe(0);
        if (Object.values(counts).every(count => count === 0)) break;
        if (performance.now() > deadline) throw new Error("native cold Prepare did not settle");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect((await manifestNow(fixture)).items.find(row => row.path === active.path)).toBeUndefined();
      const gone = await fixture.client.post("/api/device/prepare", { paths: [active.path] });
      expect(await gone.json()).toMatchObject({ results: [{ path: active.path, outcome: "gone" }] });
    } finally { Object.assign(settings, { slackArchiveDays: originalDepth }); clockMs = originalClock; }
  }, 120_000);

  it("manual history reread incorporates frozen changes and newly available history through production queues without preflight", async () => {
    const originalClock = clockMs;
    const previousConversion = conversion;
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    clockMs = Date.now();
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const channel = "CMANUALHISTORY";
    slack.addChannel({ id: channel, name: "manual-history" });
    const recent = tsAt(clockMs - ONE_DAY_MS);
    const root = tsAt(clockMs - 60 * ONE_DAY_MS);
    const reply = tsAt(clockMs - 60 * ONE_DAY_MS + 60_000);
    const doomed = tsAt(clockMs - 80 * ONE_DAY_MS);
    const hidden = tsAt(clockMs - 100 * ONE_DAY_MS);
    const shared = slack.addFile({ id: "FMANUALSHARED", name: "manual.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false, size: 3 }, Buffer.from("abc"));
    slack.post({ channelId: channel, ts: recent, text: "recent bytes" });
    slack.post({ channelId: channel, ts: root, user: "U-DANA", text: "frozen original", files: [shared] });
    slack.post({ channelId: channel, ts: reply, threadTs: root, text: "old reply" });
    slack.post({ channelId: channel, ts: doomed, text: "deleted old day", files: [shared] });
    slack.post({ channelId: channel, ts: hidden, text: "newly available history" });
    slack.post({ channelId: channel, ts: tsAt(clockMs - 85 * ONE_DAY_MS), text: "oldest partial curtain day" });
    slack.curtain(channel, tsAt(clockMs - 90 * ONE_DAY_MS));
    const fixture = await enrol();
    const repository = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    let connectionId: string;
    const complete = async () => {
      for (let pass = 0; pass < 12; pass++) {
        await readsSettled(api.queuePrefix);
        const operation = await repository.latest(fixture.scope, connectionId);
        if (operation?.lifecycle === "completed") return;
        await pulse(fixture);
      }
      throw new Error("manual history operation did not converge");
    };
    const stamps = async () => (await schema.query("select last_read_at,last_read_failed_at,last_pass_ms from connections where id=$1", [connectionId])).rows[0];
    try {
      connectionId = await connect(fixture, [channel]);
      await complete();
      const imported = await manifestNow(fixture);
      const frozen = imported.items.find((row) => row.kind === "slackDay" && row.path.includes(utcDate(clockMs - 60 * ONE_DAY_MS)))!;
      const deleted = imported.items.find((row) => row.kind === "slackDay" && row.path.includes(utcDate(clockMs - 80 * ONE_DAY_MS)))!;
      const child = imported.items.find((row) => row.kind === "uploaded_file")!;
      expect(frozen).toBeDefined(); expect(deleted).toBeDefined(); expect(child).toBeDefined();
      expect(imported.items.some((row) => row.path.includes(utcDate(clockMs - 100 * ONE_DAY_MS)))).toBe(false);
      slack.curtain(channel, "0.000000");
      slack.editMessage(channel, root, "changed frozen root");
      slack.deleteMessage(channel, doomed);
      slack.post({ channelId: channel, ts: tsAt(clockMs - 3_600_000), threadTs: root, text: "late frozen reply" });
      const marker = slack.requests.length;
      await readAgain(fixture, connectionId);
      const unchanged = await manifestNow(fixture);
      expect(unchanged.items.find((row) => row.path === frozen.path)?.content_hash).toBe(frozen.content_hash);
      expect(unchanged.items.some((row) => row.path === deleted.path)).toBe(true);
      expect(unchanged.items.some((row) => row.path.includes(utcDate(clockMs - 100 * ONE_DAY_MS)))).toBe(false);
      const recentFloor = Math.floor((Date.parse(`${utcDate(clockMs)}T00:00:00.000Z`) - 30 * ONE_DAY_MS) / 1000);
      for (const request of slack.requests.slice(marker).filter((one) => one.startsWith("conversations.history"))) {
        expect(Number(new URL(request, "http://provider/").searchParams.get("oldest"))).toBeGreaterThanOrEqual(recentFloor);
      }
      const path = `/api/dashboard/connections/${connectionId}/reread-history`;
      await withRefreshLongQueue(api.queuePrefix, (queue) => queue.pause());
      let accepted: ReturnType<typeof rereadHistoryResponseSchema.parse>;
      try {
        const before = slack.requests.length;
        const response = await asBrowser(fixture, "POST", path, { request_id: newUuidV7() });
        expect(response.status).toBe(202);
        accepted = rereadHistoryResponseSchema.parse(await response.json());
        expect(slack.requests.length).toBe(before);
      } finally { await withRefreshLongQueue(api.queuePrefix, (queue) => queue.resume()); }
      await readsSettled(api.queuePrefix);
      const afterRecent = await stamps();
      await complete();
      expect(await stamps()).toEqual(afterRecent);
      const reread = await manifestNow(fixture);
      expect(await download(fixture, frozen.path)).toContain("changed frozen root");
      expect(reread.items.some((row) => row.path === deleted.path)).toBe(false);
      expect(reread.items.some((row) => row.path === child.path)).toBe(true);
      expect(await download(fixture, reread.items.find((row) => row.kind === "slackThread")!.path)).toContain("late frozen reply");
      expect(await download(fixture, reread.items.find((row) => row.path.includes(utcDate(clockMs - 100 * ONE_DAY_MS)))!.path)).toContain("newly available history");
      const done = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}`);
      expect(await done.json()).toMatchObject({ connection: { archive_status: { operation_id: accepted!.archive_status.operation_id, state: "completed", kind: "reread", disabled_reason: "cooldown" } } });
      // One elapsed cooldown, without making this integration test wait for tomorrow.
      await schema.query("update slack_archive_states set last_manual_at=last_manual_at-interval '1 day' where connection_id=$1", [connectionId]);
      const same = await asBrowser(fixture, "POST", path, { request_id: newUuidV7() });
      expect(same.status).toBe(202);
      await complete();
      const afterUnchanged = await manifestNow(fixture);
      expect(afterUnchanged.items).toEqual(reread.items);
      expect(afterUnchanged.manifest_version).toBe(reread.manifest_version);
      const normalSuccess = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}`);
      expect(await normalSuccess.json()).toMatchObject({ connection: { archive_status: { state: "completed", kind: "reread" } } });
    } finally {
      await readsSettled(api.queuePrefix);
      Object.assign(plugin, { enumeration: previous });
      clockMs = originalClock; conversion = previousConversion;
    }
  }, 180_000);

  it("disconnect and same-account reconnect cannot refund an accepted manual history cooldown", async () => {
    const channel = "CMANUALREFUND"; slack.addChannel({ id: channel, name: "manual-cooldown" });
    const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
    const repository = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    for (let attempt = 0; attempt < 4; attempt++) {
      await readsSettled(api.queuePrefix);
      if ((await repository.latest(fixture.scope, connectionId))?.lifecycle === "completed") break;
      await pulse(fixture);
    }
    expect((await repository.latest(fixture.scope, connectionId))?.lifecycle).toBe("completed");
    const path = `/api/dashboard/connections/${connectionId}/reread-history`;
    await withRefreshLongQueue(api.queuePrefix, (queue) => queue.pause());
    try {
      const accepted = await asBrowser(fixture, "POST", path, { request_id: newUuidV7() });
      expect(accepted.status).toBe(202);
      const first = rereadHistoryResponseSchema.parse(await accepted.json());
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`, {})).status).toBe(200);
      expect((await asBrowser(fixture, "POST", path, {})).status).toBe(404);
      const reconnected = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: "xoxp-same-account-manual-cooldown" });
      expect(reconnected.status).toBe(200);
      expect(connectWithTokenResponseSchema.parse(await reconnected.json()).connection_id).toBe(connectionId);
      const denied = await asBrowser(fixture, "POST", path, { request_id: newUuidV7() });
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({ details: { reason: "history_cooldown", next_manual_at: first.archive_status.next_manual_at } });
      expect(await repository.pending(fixture.scope, connectionId)).toBeUndefined();
    } finally {
      await withRefreshLongQueue(api.queuePrefix, (queue) => queue.resume());
      await readsSettled(api.queuePrefix);
    }
  }, 60_000);

  it("archive slices settle complete sparse days and resume through a fresh production service", async () => {
    const channel = "C-ARCHIVE-RESUME";
    const empty = "CZ-ARCHIVE-EMPTY";
    slack.addChannel({ id: channel, name: "archive" });
    slack.addChannel({ id: empty, name: "empty" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(50)), user: "U-DANA", text: "first archived day" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(100)), user: "U-DANA", text: "older archived day" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel, empty]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
      runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    try {
      const operation = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW) });
      const mark = slack.requests.length;
      await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW));
      let current = await manifestNow(fixture);
      expect(current.items.filter(row => row.kind === "slackDay")).toHaveLength(1);
      expect(await download(fixture, current.items.find(row => row.kind === "slackDay")!.path)).toContain("first archived day");
      for (let i = 0; i < 5; i++) {
        const status = await new SlackArchiveRepository(api.app.get(DatabaseService).db).operation(fixture.scope, connectionId, operation.id);
        if (status?.lifecycle === "completed") break;
        await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW));
      }
      current = await manifestNow(fixture);
      expect(current.items.filter(row => row.kind === "slackDay")).toHaveLength(2);
      expect(await download(fixture, current.items.find(row => row.path.includes(utcDate(daysBefore(100))))!.path)).toContain("older archived day");
      const status = await new SlackArchiveRepository(api.app.get(DatabaseService).db).operation(fixture.scope, connectionId, operation.id);
      expect(status?.lifecycle).toBe("completed");
      const history = slack.requests.slice(mark).filter(request => request.includes("conversations.history"));
      expect(history.length).toBeLessThanOrEqual(8);
      const before = slack.requests.length;
      expect((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("completed");
      expect(slack.requests.length).toBe(before);
    } finally { Object.assign(plugin, { enumeration: previous }); }
  }, 60_000);

  it.each(["ordinary", "manual"] as const)("%s recent reads crossing midnight leave their start-day open while reconciling today's disappearance", async mode => {
    const channel = `C-OPEN-DAY-${mode}`;
    slack.addChannel({ id: channel, name: `open-day-${mode}` });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(1)), text: "yesterday completed" });
    const today = tsAt(daysBefore(0));
    slack.post({ channelId: channel, ts: today, text: "today is immediate" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','1') where id=$1", [connectionId]);
    const start = new Date("2026-03-05T23:59:59Z");
    const landed = Date.parse("2026-03-06T00:00:01Z");
    const originalClock = clockMs;
    const repository = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    const refresh = refreshWith(api.app, quickLadder());
    const time = vi.spyOn(Date, "now").mockReturnValue(start.getTime());
    clockMs = start.getTime();
    let crossed = false;
    try {
      if (mode === "manual") await api.app.get(SlackArchiveService).start(fixture.scope, connectionId, { origin: "manual", at: start });
      slack.rewriteResponse("conversations.history", (body, params) => {
        if (params.get("channel") === channel) { crossed = true; time.mockReturnValue(landed); clockMs = landed; }
        return body;
      });
      expect((await refresh.readConnection(fixture.scope, connectionId, start, { afterConnect: true })).kind).toBe("read");
      expect(crossed).toBe(true);
      expect((await repository.scans(fixture.scope, connectionId)).map(({ fromDay, throughDay }) => ({ fromDay, throughDay }))).toEqual([{ fromDay: "2026-03-04", throughDay: "2026-03-04" }]);
      if (mode === "manual") expect((await repository.pending(fixture.scope, connectionId))?.catalogDiscovered).not.toBeNull();
      const current = (await manifestNow(fixture)).items.find(row => row.path.includes("2026-03-05"))!;
      expect(await download(fixture, current.path)).toContain("today is immediate");
      slack.deleteMessage(channel, today);
      await refresh.readConnection(fixture.scope, connectionId, start, { afterConnect: true });
      expect((await manifestNow(fixture)).items.some(row => row.path === current.path)).toBe(false);
      expect((await repository.scans(fixture.scope, connectionId)).map(row => row.throughDay)).toEqual(["2026-03-04"]);
      await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, connectionId, new Date(landed), { afterConnect: true });
      expect((await repository.scans(fixture.scope, connectionId)).map(({ fromDay, throughDay }) => ({ fromDay, throughDay }))).toEqual([{ fromDay: "2026-03-04", throughDay: "2026-03-05" }]);
    } finally { slack.rewriteResponse("conversations.history"); time.mockRestore(); clockMs = originalClock; }
  }, 60_000);

  it("a today-only empty scan leaves no completed interval and a later read delivers newly posted content", async () => {
    const channel = "C-EMPTY-OPEN-DAY";
    slack.addChannel({ id: channel, name: "empty-open-day" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    const repository = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
      runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    const read = async () => {
      const operation = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW), fromDay: "2026-03-05", throughDay: "2026-03-05" });
      expect((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("completed");
    };
    await read();
    expect(await repository.scans(fixture.scope, connectionId)).toEqual([]);
    slack.post({ channelId: channel, ts: tsAt(daysBefore(0, 19)), text: "posted after an empty scan" });
    await read();
    const day = (await manifestNow(fixture)).items.find(row => row.kind === "slackDay")!;
    expect(await download(fixture, day.path)).toContain("posted after an empty scan");
    expect(await repository.scans(fixture.scope, connectionId)).toEqual([]);
  }, 60_000);

  it("a resumed already-covered empty tail preserves trimmed proof without refetching or extending it", async () => {
    const channel = "C-ARCHIVE-TRIMMED-EMPTY";
    slack.addChannel({ id: channel, name: "trimmed-empty" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
      runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    const repository = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    const imported = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW),
      fromDay: "2025-12-01", throughDay: "2026-02-02" });
    expect((await build().readSlice(fixture.scope, connectionId, imported.id, new Date(NOW))).kind).toBe("completed");
    await api.app.get(DatabaseService).db.transaction(async db => {
      await new ConnectionsRepository(db).lockById(fixture.scope, connectionId);
      await new SlackArchiveRepository(db).trimCoverage(fixture.scope, connectionId, "2026-01-01", new Date(NOW));
    });
    const before = (await repository.scans(fixture.scope, connectionId)).map(({ fromDay, throughDay }) => ({ fromDay, throughDay }));
    expect(before).toEqual([{ fromDay: "2026-01-01", throughDay: "2026-02-02" }]);
    const resumed = await build().start(fixture.scope, connectionId, { origin: "gap", at: new Date(NOW),
      fromDay: "2025-12-01", throughDay: "2026-02-02" });
    // The rolling storage floor has passed the operation's original lower endpoint.
    const later = new Date("2027-01-01T11:30:00Z");
    const marker = slack.requests.length;
    expect((await build().readSlice(fixture.scope, connectionId, resumed.id, later)).kind).toBe("completed");
    expect(requestsSince(marker).filter(request => request.startsWith("conversations.history"))).toEqual([]);
    expect((await repository.scans(fixture.scope, connectionId)).map(({ fromDay, throughDay }) => ({ fromDay, throughDay }))).toEqual(before);
  }, 60_000);

  it("archive checkpoint failure rolls back parent settlement and retries durable attachments without downloading again", async () => {
    const channel = "C-ARCHIVE-CHECKPOINT";
    slack.addChannel({ id: channel, name: "checkpoint" });
    const file = slack.addFile({ id: "F-ARCHIVE-CHECKPOINT", name: "old.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false, size: 3 }, Buffer.from("abc"));
    slack.post({ channelId: channel, ts: tsAt(daysBefore(70)), user: "U-DANA", text: "durable old parent", files: [file] });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
      runtimeFrom(api.app, { ...quickLadder(), bounds: { firstPortionMs: 0, portionEveryMs: 0 } }),
      api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    const archive = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    let installed = false;
    const buffer = api.app.get(DeliveryBufferService);
    const store = buffer.store.bind(buffer);
    try {
      const operation = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW) });
      buffer.store = async () => { throw new Error("crash before portion landing"); };
      await expect(build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).rejects.toThrow();
      buffer.store = store;
      expect((await archive.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBeNull();
      expect((await manifestNow(fixture)).items).toHaveLength(0);
      await schema.query("create function fail_archive_checkpoint() returns trigger language plpgsql as $$ begin if new.settled_from_day is not null then raise exception 'crash before checkpoint commit'; end if; return new; end $$");
      await schema.query("create trigger fail_archive_checkpoint before update on slack_archive_channels for each row execute function fail_archive_checkpoint()");
      installed = true;
      await expect(build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).rejects.toThrow();
      expect((await archive.operation(fixture.scope, connectionId, operation.id))?.lifecycle).toBe("interrupted");
      expect((await archive.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBeNull();
      expect(await archive.scans(fixture.scope, connectionId)).toHaveLength(0);
      const portion = await manifestNow(fixture);
      expect(portion.items.filter(row => row.kind === "uploaded_file")).toHaveLength(1);
      expect(await download(fixture, portion.items.find(row => row.kind === "slackDay")!.path)).toContain("durable old parent");
      const landed = await rowsOf(connectionId);
      expect(landed.find(row => row.kind === "slackDay")?.source_version).toBeNull();
      expect(slack.downloads.filter(row => row.path.includes("F-ARCHIVE-CHECKPOINT"))).toHaveLength(1);
      await schema.query("drop trigger fail_archive_checkpoint on slack_archive_channels");
      await schema.query("drop function fail_archive_checkpoint()");
      installed = false;
      await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW));
      expect((await archive.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBe(utcDate(daysBefore(70)));
      expect((await rowsOf(connectionId)).find(row => row.kind === "slackDay")?.source_version).not.toBeNull();
      expect(slack.downloads.filter(row => row.path.includes("F-ARCHIVE-CHECKPOINT"))).toHaveLength(1);
    } finally {
      buffer.store = store;
      if (installed) {
        await schema.query("drop trigger fail_archive_checkpoint on slack_archive_channels");
        await schema.query("drop function fail_archive_checkpoint()");
      }
      Object.assign(plugin, { enumeration: previous });
    }
  }, 60_000);

  it("archive dense discovery cost scales with occupied days and pages against an uninterrupted walk", async () => {
    const channel = "C-ARCHIVE-DENSE";
    slack.addChannel({ id: channel, name: "dense" });
    for (let day = 50; day < 54; day++) for (let message = 0; message < 4; message++) {
      slack.post({ channelId: channel, ts: tsAt(daysBefore(day, 8 + message)), user: "U-DANA", text: `dense ${day}/${message}` });
    }
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    const beforePageSize = slack.historyPageSize;
    slack.historyPageSize = 3;
    try {
      await pulse(fixture);
      await readsSettled(api.queuePrefix);
      // An equivalent uninterrupted walk sees these same sixteen messages in one thirty-day window.
      clockMs = NOW - 40 * ONE_DAY_MS;
      await ageTheLastAttempt(connectionId);
      const baselineMark = slack.requests.length;
      await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, connectionId, new Date());
      const uninterrupted = slack.requests.slice(baselineMark).filter(request => request.includes("conversations.history")).length;
      expect(uninterrupted).toBe(14); // six census pages plus two body pages for each of four days.
      clockMs = NOW;
      const archiveFixture = await enrol();
      const archiveConnection = await connectForArchiveAttempt(archiveFixture, [channel]);
      await readsSettled(api.queuePrefix);
      Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
      const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
        runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
      const operation = await build().start(archiveFixture.scope, archiveConnection, { origin: "manual", at: new Date(NOW) });
      const archiveMark = slack.requests.length;
      for (let attempt = 0; attempt < 6; attempt++) {
        if ((await build().readSlice(archiveFixture.scope, archiveConnection, operation.id, new Date(NOW))).kind === "completed") break;
      }
      const sliced = slack.requests.slice(archiveMark).filter(request => request.includes("conversations.history")).length;
      expect(sliced).toBe(21); // discovery + two census + two body pages per day, then exhausted tail.
      expect((await manifestNow(archiveFixture)).items.filter(row => row.kind === "slackDay")).toHaveLength(4);
      process.stdout.write(`Slack archive dense requests: uninterrupted=${uninterrupted}, sliced fresh=${sliced}, occupiedDays=4, messages=16\n`);
    } finally { clockMs = NOW; slack.historyPageSize = beforePageSize; Object.assign(plugin, { enumeration: previous }); }
  }, 60_000);

  it("an adopted archive generation change during provider work cannot land or checkpoint obsolete scope", async () => {
    const channel = "C-ARCHIVE-OBSOLETE";
    slack.addChannel({ id: channel, name: "obsolete" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(70)), user: "U-DANA", text: "must not resurrect after shrinking" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
      runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    let changed = false;
    try {
      const operation = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW) });
      slack.rewriteResponse("conversations.history", async (body, params) => {
        if (params.get("channel") === channel && !changed) {
          changed = true;
          await api.app.get(DatabaseService).db.transaction(async tx => {
            await new ConnectionsRepository(tx).lockById(fixture.scope, connectionId);
            await new SlackArchiveRepository(tx).adopt(fixture.scope, connectionId, 30);
          });
        }
        return body;
      });
      expect((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("stale");
      expect((await manifestNow(fixture)).items.filter(row => row.kind === "slackDay")).toHaveLength(0);
      const repository = new SlackArchiveRepository(api.app.get(DatabaseService).db);
      expect((await repository.operation(fixture.scope, connectionId, operation.id))?.lifecycle).toBe("cancelled");
      expect((await repository.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBeNull();
    } finally { slack.rewriteResponse("conversations.history"); Object.assign(plugin, { enumeration: previous }); }
  }, 60_000);

  it("archive body budgets leave a day pending and converge through durable child facts and explained limits", async () => {
    const channel = "C-ARCHIVE-BUDGET";
    slack.addChannel({ id: channel, name: "budget" });
    const files = Array.from({ length: 5 }, (_, index) => slack.addFile({ id: `F-ARCHIVE-BUDGET-${index}`, name: `old-${index}.pdf`, mimetype: "application/pdf", mode: "hosted", is_external: false, size: 3 }, Buffer.from("abc")));
    files.push(slack.addFile({ id: "F-ARCHIVE-BUDGET-LARGE", name: "oversized.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false, size: 200 * 1024 * 1024 }, Buffer.from("abc")));
    slack.post({ channelId: channel, ts: tsAt(daysBefore(80)), user: "U-DANA", text: "settle all historical children", files });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    const beforeConversion = conversion;
    conversion = async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "archive content ".repeat(50) }] });
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
      runtimeFrom(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes: 2400, firstPortionMs: 0, portionEveryMs: 0 } }),
      api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    const archive = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    try {
      const operation = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW) });
      expect((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("interrupted");
      expect((await archive.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBeNull();
      for (let attempt = 0; attempt < 6; attempt++) {
        if ((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind === "completed") break;
      }
      expect((await archive.operation(fixture.scope, connectionId, operation.id))?.lifecycle).toBe("completed");
      const manifest = await manifestNow(fixture);
      expect(manifest.items.filter(row => row.kind === "uploaded_file")).toHaveLength(5);
      expect((await rowsOf(connectionId)).filter(row => row.kind === "uploaded_file")).toHaveLength(6);
      const limited = (await schema.query<{ unretrievable_code: string }>("select unretrievable_code from manifest_files where connection_id=$1 and path like '%oversized%'", [connectionId])).rows[0];
      expect(limited?.unretrievable_code).toBe("too_large");
      expect((await rowsOf(connectionId)).every(row => row.source_version !== null)).toBe(true);
      expect(slack.downloads.filter(row => row.path.includes("F-ARCHIVE-BUDGET"))).toHaveLength(5);
      expect(await download(fixture, manifest.items.find(row => row.kind === "slackDay")!.path)).toContain("settle all historical children");
    } finally { conversion = beforeConversion; Object.assign(plugin, { enumeration: previous }); }
  }, 60_000);

  it("automatic archive planning records recent coverage once and imports only never-scanned gaps", async () => {
    const channel = "C-AUTOMATIC-GAPS";
    slack.addChannel({ id: channel, name: "automatic" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(70)), text: "old once" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(0)), text: "recent" });
    const fixture = await enrol(); const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await pulse(fixture); await manifestOnceItHas(fixture, 1); await readsSettled(api.queuePrefix);
    const repository = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST); const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService), runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    const settings = api.app.get(ConfigService).config;
    const originalDepth = settings.slackArchiveDays;
    const scan = async (at: Date, depth = 365) => {
      clockMs = at.getTime(); Object.assign(settings, { slackArchiveDays: depth });
      const read = await runtimeFrom(api.app, quickLadder()).read(fixture.scope, { connectionId, boundedPolicy: { archiveFloor: utcDate(at.getTime() - depth * ONE_DAY_MS) },
        store: async file => { if (file.content !== undefined) await api.app.get(DeliveryBufferService).store(fixture.scope, file.object.contentHash, file.content); } });
      if (read.enumeration.result.outcome !== "completed" || read.enumeration.result.boundedCensus === undefined) throw new Error("recent discovery did not complete");
      const evidence = read.enumeration.result.boundedCensus;
      const live = await new ConnectionsRepository(api.app.get(DatabaseService).db).findById(fixture.scope, connectionId);
      await api.app.get(ReconciliationService).reconcile(fixture.scope, read.enumeration, live!.connectedAt,
        { cursor: undefined, onCommit: (db, current) => planSlackArchive(fixture.scope, db, current, evidence, depth, at).then(() => {}) }, undefined, read.landingGuard);
      return repository.pending(fixture.scope, connectionId);
    };
    const finish = async (at: Date) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const pending = await repository.pending(fixture.scope, connectionId);
        if (pending === undefined) return;
        await build().readSlice(fixture.scope, connectionId, pending.id, at);
      }
      throw new Error("automatic import did not finish bounded work");
    };
    try {
      const recent = await runtimeFrom(api.app, quickLadder()).read(fixture.scope, { connectionId, boundedPolicy: { archiveFloor: utcDate(daysBefore(365)) }, store: async () => {} });
      if (recent.enumeration.result.outcome !== "completed" || recent.enumeration.result.boundedCensus === undefined) throw new Error("recent scope did not complete");
      const evidence = recent.enumeration.result.boundedCensus;
      const connection = await new ConnectionsRepository(api.app.get(DatabaseService).db).findById(fixture.scope, connectionId);
      await api.app.get(ReconciliationService).reconcile(fixture.scope, recent.enumeration, connection!.connectedAt,
        { cursor: undefined, onCommit: (db, live) => planSlackArchive(fixture.scope, db, live, evidence, 365, new Date(NOW)).then(() => {}) }, undefined, recent.landingGuard);
      const first = await repository.pending(fixture.scope, connectionId);
      expect(first).toBeDefined();
      expect((await repository.scans(fixture.scope, connectionId))[0]).toMatchObject({ fromDay: utcDate(daysBefore(30)), throughDay: utcDate(daysBefore(1)) });
      for (let attempt = 0; attempt < 5 && await repository.pending(fixture.scope, connectionId); attempt++) await build().readSlice(fixture.scope, connectionId, first!.id, new Date(NOW));
      expect((await repository.operation(fixture.scope, connectionId, first!.id))?.lifecycle).toBe("completed");
      const initialCompleted = await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}`)).json() as { connection: { archive_status: { state: string } } };
      expect(initialCompleted.connection.archive_status.state).toBe("completed");
      const mark = slack.requests.length;
      await api.app.get(DatabaseService).db.transaction(async db => {
        const live = await new ConnectionsRepository(db).lockById(fixture.scope, connectionId);
        await planSlackArchive(fixture.scope, db, live!, evidence, 365, new Date(NOW));
      });
      expect(await repository.pending(fixture.scope, connectionId)).toBeUndefined();
      expect(requestsSince(mark)).toEqual([]);
      expect((await repository.state(fixture.scope, connectionId))?.lastManualAt).toBeNull();
      expect((await manifestNow(fixture)).items).toHaveLength(2);
      const added = "C-AUTOMATIC-NEW";
      slack.addChannel({ id: added, name: "newly selected" });
      slack.post({ channelId: added, ts: tsAt(daysBefore(100)), text: "new channel old" });
      slack.post({ channelId: added, ts: tsAt(daysBefore(0, 14)), text: "new channel recent" });
      const selectionSave = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, { config: { selection: [channel, added], horizonDays: 30 } });
      expect(selectionSave.status).toBe(200);
      const staleCompletion = await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}`)).json() as { connection: { archive_status: { state: string } } };
      expect(staleCompletion.connection.archive_status.state).not.toBe("completed");

      const addition = await scan(new Date(NOW));
      expect((await repository.progress(fixture.scope, addition!.id)).map(row => row.channelId)).toEqual([added]);
      const pendingCard = await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}`)).json() as { connection: { archive_reach: string; archive_status: { state: string; kind: string }; coverage: unknown } };
      expect(pendingCard.connection.archive_reach).toBe(utcDate(daysBefore(70)));
      expect(pendingCard.connection.archive_status).toMatchObject({ state: "queued", kind: "import" });
      expect(pendingCard.connection.coverage).toBeNull();
      slack.removeChannel(added);
      expect((await build().readSlice(fixture.scope, connectionId, addition!.id, new Date(NOW))).kind).toBe("completed");
      expect((await repository.scans(fixture.scope, connectionId)).some(row => row.channelId === added)).toBe(false);
      slack.addChannel({ id: added, name: "newly selected" });
      expect(await scan(new Date(NOW))).toBeDefined();
      const addedMark = slack.requests.length;
      await finish(new Date(NOW));
      expect(requestsSince(addedMark).filter(request => request.startsWith("conversations.history")).every(request => new URLSearchParams(request.split("?")[1]).get("channel") === added)).toBe(true);
      expect((await manifestNow(fixture)).items).toHaveLength(4);
      slack.post({ channelId: channel, ts: tsAt(daysBefore(380)), text: "new depth only" });
      await scan(new Date(NOW), 400); await finish(new Date(NOW));
      expect((await manifestNow(fixture)).items).toHaveLength(5);
      await scan(new Date(NOW), 120);
      expect(await repository.pending(fixture.scope, connectionId)).toBeUndefined();
      expect((await manifestNow(fixture)).items).toHaveLength(4);
      await scan(new Date(NOW), 400); await finish(new Date(NOW));
      expect((await manifestNow(fixture)).items).toHaveLength(5);
      await scan(new Date(NOW), 365);
      const later = new Date(NOW + 100 * ONE_DAY_MS);
      const evening = tsAt(daysBefore(0, 19));
      slack.post({ channelId: channel, ts: evening, text: "evening after the morning sync" });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(0, 20)), threadTs: evening, text: "new evening thread" });
      slack.post({ channelId: channel, ts: tsAt(NOW + 50 * ONE_DAY_MS), text: "cold absence gap" });
      await scan(later);
      const gapMark = slack.requests.length;
      await finish(later);
      const gapCalls = requestsSince(gapMark).filter(request => request.startsWith("conversations.history"));
      expect(gapCalls.length).toBeGreaterThan(0);
      expect(gapCalls.every(request => Number(new URLSearchParams(request.split("?")[1]).get("oldest")) >= Date.parse("2026-03-05T00:00:00Z") / 1000)).toBe(true);
      const recovered = (await manifestNow(fixture)).items;
      expect(await download(fixture, recovered.find(row => row.kind === "slackDay" && row.path.includes("2026-03-05"))!.path)).toContain("evening after the morning sync");
      expect(await download(fixture, recovered.find(row => row.kind === "slackThread")!.path)).toContain("new evening thread");
      const converged = slack.requests.length;
      expect(await scan(later)).toBeUndefined();
      await finish(later);
      const repeatHistory = requestsSince(converged).filter(request => request.startsWith("conversations.history"));
      expect(repeatHistory.length).toBeGreaterThan(0);
      expect(repeatHistory.every(request => Number(new URLSearchParams(request.split("?")[1]).get("oldest")) >= Date.parse("2026-05-14T00:00:00Z") / 1000)).toBe(true);
      const oldest = (await schema.query<{ coverage_from: string }>("select coverage_from::text from connections where id=$1", [connectionId])).rows[0]!.coverage_from;
      expect(oldest).toBe(utcDate(daysBefore(100)));
      const reconnected = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: "xoxp-same-workspace-reconnected" });
      expect(reconnected.status).toBe(200);
      expect(await scan(later)).toBeUndefined();
      expect((await repository.state(fixture.scope, connectionId))?.lastManualAt).toBeNull();
      const completedCard = await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}`)).json() as { connection: { archive_reach: string; archive_status: { state: string } } };
      expect(completedCard.connection.archive_reach).toBe(utcDate(daysBefore(100)));
      expect(completedCard.connection.archive_status.state).not.toBe("reading");
      await schema.query("update connections set config=jsonb_set(config,'{selection}',$2::jsonb) where id=$1", [connectionId, JSON.stringify(["C-AUTOMATIC-ABSENT"])]);
      expect(await scan(later)).toBeUndefined();
      expect((await manifestNow(fixture)).items).toEqual([]);
      expect((await schema.query<{ coverage_from: string | null }>("select coverage_from from connections where id=$1", [connectionId])).rows[0]!.coverage_from).toBeNull();


    } finally { Object.assign(settings, { slackArchiveDays: originalDepth }); clockMs = NOW; Object.assign(plugin, { enumeration: previous }); }
  }, 60_000);

  it("archive Curtain finishes an unavailable older tail once and omits the oldest partial day", async () => {
    const channel = "C-ARCHIVE-CURTAIN";
    slack.addChannel({ id: channel, name: "curtain" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(80, 16)), user: "U-DANA", text: "only half this day remains" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(80, 8)), user: "U-DANA", text: "hidden half" });
    slack.curtainWithoutTheFlag(channel, tsAt(daysBefore(80, 12)));
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService), runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    try {
      const operation = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW) });
      // Model the existing advancing-cursor Curtain on this bounded day census as well.
      slack.rewriteResponse("conversations.history", (body, params) => params.get("channel") === channel
        ? { ...body, has_more: true, response_metadata: { next_cursor: String(Number(params.get("cursor") ?? "0") + 999) } } : body);
      const marker = slack.requests.length;
      expect((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("completed");
      expect((await manifestNow(fixture)).items.filter(row => row.kind === "slackDay")).toHaveLength(0);
      const progress = (await new SlackArchiveRepository(api.app.get(DatabaseService).db).progress(fixture.scope, operation.id))[0]!;
      expect(progress.providerLimited).not.toBeNull();
      expect(progress.nextThroughDay).toBeNull();
      expect(slack.requests.slice(marker).filter(row => row.includes("conversations.history")).length).toBeLessThanOrEqual(4);
      const completed = slack.requests.length;
      await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW));
      expect(slack.requests.length).toBe(completed);
    } finally { slack.rewriteResponse("conversations.history"); Object.assign(plugin, { enumeration: previous }); }
  }, 60_000);

  it("archive discovery drains an empty continuing page and refuses malformed ordering without checkpointing", async () => {
    const channel = "C-ARCHIVE-DISCOVERY";
    slack.addChannel({ id: channel, name: "discovery" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(60, 16)), user: "U-DANA", text: "newer first" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(60, 8)), user: "U-DANA", text: "older second" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService), runtimeFrom(api.app, quickLadder()), api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
    const archive = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    try {
      const operation = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW) });
      slack.rewriteResponse("conversations.history", (body, params) => params.get("channel") === channel ? { ...body, messages: [...body.messages as unknown[]].reverse() } : body);
      expect((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("interrupted");
      expect((await archive.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBeNull();
      expect(await archive.scans(fixture.scope, connectionId)).toHaveLength(0);
      let emptied = false;
      slack.rewriteResponse("conversations.history", (body, params) => {
        if (params.get("channel") === channel && !emptied) { emptied = true; return { ...body, messages: [], has_more: true, response_metadata: { next_cursor: "0" } }; }
        return body;
      });
      expect((await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("pending");
      expect((await archive.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBe(utcDate(daysBefore(60)));
      expect((await manifestNow(fixture)).items.filter(row => row.kind === "slackDay")).toHaveLength(1);
    } finally { slack.rewriteResponse("conversations.history"); Object.assign(plugin, { enumeration: previous }); }
  }, 60_000);

  it("queued archive slices yield to independently demanded recent refresh and leave its cadence unchanged", async () => {
    const channel = "C-ARCHIVE-CADENCE";
    const recentTs = tsAt(daysBefore(0));
    slack.addChannel({ id: channel, name: "cadence" });
    slack.post({ channelId: channel, ts: recentTs, user: "U-DANA", text: "recent before archive stall" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(50)), user: "U-DANA", text: "historical slice" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
    const before = await manifestNow(fixture);
    const recent = before.items.find(row => row.kind === "slackDay")!;
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const queue = api.app.get(RefreshQueue);
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    let announce = () => {};
    const started = new Promise<void>(resolve => { announce = resolve; });
    let stalled = false;
    try {
      const operation = await api.app.get(SlackArchiveService).start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW) });
      slack.rewriteResponse("conversations.history", async (body, params) => {
        if (params.get("channel") === channel && params.has("latest") && !stalled) { stalled = true; announce(); await held; }
        return body;
      });
      await queue.enqueueArchive(fixture.scope, connectionId, operation.id);
      await started;
      expect(await queue.archiveState(fixture.scope, connectionId, operation.id)).toBe("running");
      slack.editMessage(channel, recentTs, "recent updated while a finite archive slice is busy");
      await queue.requestRead(fixture.scope, connectionId, REFRESH_LONG_QUEUE);
      await manifestUntil(fixture, page => page.items.some(row => row.path === recent.path && row.content_hash !== recent.content_hash), "updated recent content while archive is pending");
      expect(await download(fixture, recent.path)).toContain("recent updated while a finite archive slice is busy");
      const cadence = async () => (await schema.query("select last_read_at,last_read_failed_at,last_pass_ms from connections where id=$1", [connectionId])).rows[0];
      const afterRecent = await cadence();
      release();
      await readsSettled(api.queuePrefix);
      expect(await cadence()).toEqual(afterRecent);
      expect((await manifestNow(fixture)).items.filter(row => row.kind === "slackDay")).toHaveLength(2);
      const pending = await new SlackArchiveRepository(api.app.get(DatabaseService).db).pending(fixture.scope, connectionId);
      expect(pending?.id).toBe(operation.id);
      expect(await queue.archiveState(fixture.scope, connectionId, operation.id)).toBe("idle");
      // No worker continuation: the remaining historical tail waits for a subsequent eligible pulse.
      expect((await withRefreshLongQueue(api.queuePrefix, lane => lane.getJobCounts("waiting", "active", "prioritized")))).toMatchObject({ waiting: 0, active: 0, prioritized: 0 });
    } finally { release(); slack.rewriteResponse("conversations.history"); await readsSettled(api.queuePrefix); Object.assign(plugin, { enumeration: previous }); }
  }, 120_000);

  it("cold and tariff-paused archive work remains pending, then manual recent work settles before history", async () => {
    const channel = "C-ARCHIVE-ADMISSION";
    slack.addChannel({ id: channel, name: "admission" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(0)), user: "U-DANA", text: "recent admission" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(50)), user: "U-DANA", text: "historical admission" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const archive = new SlackArchiveRepository(api.app.get(DatabaseService).db);
    const config = api.app.get(ConfigService).config;
    const enforcement = config.billingEnforcementEnabled;
    let paused = false;
    try {
      const operation = await api.app.get(SlackArchiveService).start(fixture.scope, connectionId, { origin: "manual", at: new Date(NOW), requestId: newUuidV7() });
      const refresh = refreshWith(api.app, quickLadder());
      const marker = slack.requests.length;
      expect((await refresh.readArchive(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("skipped-cold");
      expect(slack.requests.length).toBe(marker);
      await schema.query("update connections set tariff_paused=true where id=$1", [connectionId]);
      Object.assign(config, { billingEnforcementEnabled: true });
      await expect(refresh.readArchive(fixture.scope, connectionId, operation.id, new Date(NOW))).rejects.toThrow();
      await schema.query("update connections set tariff_paused=false where id=$1", [connectionId]);
      Object.assign(config, { billingEnforcementEnabled: enforcement });
      expect(slack.requests.length).toBe(marker);
      expect((await archive.operation(fixture.scope, connectionId, operation.id))?.lifecycle).toBe("pending");
      await withRefreshLongQueue(api.queuePrefix, queue => queue.pause());
      paused = true;
      await pulse(fixture);
      const recentMarker = slack.requests.length;
      expect((await refresh.readArchive(fixture.scope, connectionId, operation.id, new Date(NOW))).kind).toBe("read");
      const recentCalls = slack.requests.slice(recentMarker).filter(row => row.includes("conversations.history"));
      expect(recentCalls.length).toBeGreaterThan(0);
      expect(recentCalls.every(row => Number(new URL(row, "http://fixture").searchParams.get("oldest")) >= Date.parse(`${utcDate(daysBefore(30))}T00:00:00Z`) / 1000)).toBe(true);
      const afterRecent = await archive.operation(fixture.scope, connectionId, operation.id);
      expect(afterRecent?.catalogDiscovered).not.toBeNull();
      expect(afterRecent?.lifecycle).toBe("pending");
      expect((await archive.progress(fixture.scope, operation.id))[0]?.nextThroughDay).toBe(utcDate(daysBefore(31)));
      expect((await manifestNow(fixture)).items.filter(row => row.kind === "slackDay")).toHaveLength(1);
      const cadence = (await schema.query("select last_read_at,last_read_failed_at,last_pass_ms from connections where id=$1", [connectionId])).rows[0];
      await refresh.readArchive(fixture.scope, connectionId, operation.id, new Date(NOW));
      expect((await schema.query("select last_read_at,last_read_failed_at,last_pass_ms from connections where id=$1", [connectionId])).rows[0]).toEqual(cadence);
      expect((await manifestNow(fixture)).items.filter(row => row.kind === "slackDay")).toHaveLength(2);
    } finally {
      Object.assign(config, { billingEnforcementEnabled: enforcement });
      if (paused) await withRefreshLongQueue(api.queuePrefix, queue => queue.resume());
      await readsSettled(api.queuePrefix);
      Object.assign(plugin, { enumeration: previous });
    }
  }, 120_000);

  it("manual history with archive depth equal to the refresh window completes through recent work only", async () => {
    const channel = "C-ARCHIVE-RECENT-ONLY";
    slack.addChannel({ id: channel, name: "recent-only" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(0)), user: "U-DANA", text: "recent-only reread" });
    const fixture = await enrol();
    const connectionId = await connectForArchiveAttempt(fixture, [channel]);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    const config = api.app.get(ConfigService).config;
    const depth = config.slackArchiveDays;
    Object.assign(config, { slackArchiveDays: 30 });
    let paused = false;
    try {
      const operation = await api.app.get(SlackArchiveService).start(fixture.scope, connectionId, { origin: "manual", at: new Date(NOW), requestId: newUuidV7() });
      await withRefreshLongQueue(api.queuePrefix, queue => queue.pause());
      paused = true;
      await pulse(fixture);
      const marker = slack.requests.length;
      await refreshWith(api.app, quickLadder()).readArchive(fixture.scope, connectionId, operation.id, new Date(NOW));
      const archive = new SlackArchiveRepository(api.app.get(DatabaseService).db);
      expect((await archive.operation(fixture.scope, connectionId, operation.id))?.lifecycle).toBe("completed");
      expect(await archive.progress(fixture.scope, operation.id)).toHaveLength(0);
      expect((await archive.state(fixture.scope, connectionId))?.lastManualAt).toEqual(new Date(NOW));
      const calls = slack.requests.slice(marker).filter(row => row.includes("conversations.history"));
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every(row => Number(new URL(row, "http://fixture").searchParams.get("oldest")) >= Date.parse(`${utcDate(daysBefore(30))}T00:00:00Z`) / 1000)).toBe(true);
    } finally {
      if (paused) await withRefreshLongQueue(api.queuePrefix, queue => queue.resume());
      await readsSettled(api.queuePrefix);
      Object.assign(config, { slackArchiveDays: depth });
      Object.assign(plugin, { enumeration: previous });
    }
  }, 60_000);

  const boundedRead = async (fixture: TestAccountFixture, connectionId: string, archiveFloor = utcDate(daysBefore(365)), beforeLand?: () => Promise<void>) => {
    await readsSettled(api.queuePrefix);
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const oldDeclaration = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    try {
      const connection = await new ConnectionsRepository(api.app.get(DatabaseService).db).findById(fixture.scope, connectionId);
      const outcome = await runtimeFrom(api.app, quickLadder()).read(fixture.scope, {
        connectionId, boundedPolicy: { archiveFloor },
        store: async (file) => { if (file.object.contentHash && file.content !== undefined) await api.app.get(DeliveryBufferService).store(fixture.scope, file.object.contentHash, file.content); },
      });
      await beforeLand?.();
      const applied = await api.app.get(ReconciliationService).reconcile(fixture.scope, outcome.enumeration, connection!.connectedAt, undefined, undefined, outcome.landingGuard);
      return { outcome, applied };
    } finally { Object.assign(plugin, { enumeration: oldDeclaration }); }
  };

  it("bounded recent refresh preserves frozen rows and Buffer expiry without historical provider work", async () => {
    const channel = "C-BOUNDED-RECENT";
    const frozenTs = tsAt(daysBefore(20));
    const recentTs = tsAt(daysBefore(0));
    slack.addChannel({ id: channel, name: "bounded" });
    slack.post({ channelId: channel, ts: frozenTs, user: "U-DANA", text: "frozen original" });
    slack.post({ channelId: channel, ts: recentTs, user: "U-DANA", text: "recent original" });
    const fixture = await enrol();
    const connectionId = await connect(fixture, [channel]);
    await pulse(fixture);
    const before = await manifestOnceItHas(fixture, 2);
    await readsSettled(api.queuePrefix);
    const frozen = before.items.find((row) => row.path.includes(utcDate(daysBefore(20))))!;
    const expiry = (await schema.query<{ expires_at: Date }>("select expires_at from buffer_objects where vault_id=$1 and content_hash=$2", [fixture.scope.vaultId, frozen.content_hash])).rows[0]!.expires_at;
    await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','1') where id=$1", [connectionId]);
    await schema.query("update manifest_files set source_version=null where connection_id=$1 and path=$2", [connectionId, frozen.path]);
    slack.editMessage(channel, frozenTs, "frozen changed at provider");
    slack.editMessage(channel, recentTs, "recent changed");
    const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
    const oldDeclaration = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
    try {
      const mark = slack.requests.length;
      const connection = await new ConnectionsRepository(api.app.get(DatabaseService).db).findById(fixture.scope, connectionId);
      const outcome = await runtimeFrom(api.app, quickLadder()).read(fixture.scope, {
        connectionId, boundedPolicy: { archiveFloor: utcDate(daysBefore(365)) },
        store: async (file) => { if (file.object.contentHash && file.content !== undefined) await api.app.get(DeliveryBufferService).store(fixture.scope, file.object.contentHash, file.content); },
      });
      await api.app.get(ReconciliationService).reconcile(fixture.scope, outcome.enumeration, connection!.connectedAt, undefined, undefined, outcome.landingGuard);
      const after = await manifestNow(fixture);
      expect(after.items.find((row) => row.path === frozen.path)).toEqual(frozen);
      expect(await download(fixture, frozen.path)).toContain("frozen original");
      expect(await download(fixture, after.items.find((row) => row.path !== frozen.path)!.path)).toContain("recent changed");
      expect((await schema.query<{ expires_at: Date }>("select expires_at from buffer_objects where vault_id=$1 and content_hash=$2", [fixture.scope.vaultId, frozen.content_hash])).rows[0]!.expires_at).toEqual(expiry);
      expect(requestsSince(mark).filter((request) => request.includes("conversations.replies"))).toEqual([]);
      expect(requestsSince(mark).filter((request) => request.includes("conversations.history")).every((request) => !request.includes(String(Math.floor(daysBefore(20) / 1000))))).toBe(true);
    } finally { Object.assign(plugin, { enumeration: oldDeclaration }); }
  }, 120_000);

  it("bounded evidence refuses malformed catalog/history and stale config or row landings", async () => {
    const channel = "C-BOUNDED-GUARDS";
    const recent = tsAt(daysBefore(0));
    slack.addChannel({ id: channel, name: "guards" });
    slack.post({ channelId: channel, ts: recent, text: "original" });
    slack.post({ channelId: channel, ts: tsAt(daysBefore(20)), text: "frozen" });
    const fixture = await enrol();
    const connectionId = await connect(fixture, [channel]);
    await pulse(fixture); await manifestOnceItHas(fixture, 2); await readsSettled(api.queuePrefix);
    await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','1') where id=$1", [connectionId]);
    const before = await rowsOf(connectionId);
    for (const method of ["conversations.list", "conversations.history"] as const) {
      slack.rewriteResponse(method, (body) => method === "conversations.list" ? { ...body, channels: undefined } : { ...body, has_more: true, response_metadata: {} });
      try {
        const attempt = await boundedRead(fixture, connectionId, utcDate(daysBefore(5)));
        expect("boundedCensus" in attempt.outcome.enumeration.result ? attempt.outcome.enumeration.result.boundedCensus : undefined).toBeUndefined();
        expect(await rowsOf(connectionId)).toEqual(before);
      } finally { slack.rewriteResponse(method); }
    }
    for (const method of ["conversations.list", "conversations.history"] as const) {
      for (const malformed of [{ response_metadata: null }, { response_metadata: "bad" }, { response_metadata: [] }, { response_metadata: { next_cursor: 42 } }, { has_more: "true" }]) {
        slack.rewriteResponse(method, body => ({ ...body, ...malformed, ...(method === "conversations.list" ? { channels: [] } : { messages: [] }) }));
        try {
          const attempt = await boundedRead(fixture, connectionId, utcDate(daysBefore(5)));
          expect("boundedCensus" in attempt.outcome.enumeration.result ? attempt.outcome.enumeration.result.boundedCensus : undefined).toBeUndefined();
          expect(await rowsOf(connectionId)).toEqual(before);
        } finally { slack.rewriteResponse(method); }
      }
    }
    slack.editMessage(channel, recent, "new recent");
    await expect(boundedRead(fixture, connectionId, utcDate(daysBefore(5)), async () => {
      await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','2') where id=$1", [connectionId]);
    })).rejects.toThrow("configuration changed");
    expect(await rowsOf(connectionId)).toEqual(before);
    await expect(boundedRead(fixture, connectionId, utcDate(daysBefore(5)), async () => {
      await schema.query("delete from manifest_files where connection_id=$1 and path=$2", [connectionId, before.find((row) => row.path.includes(utcDate(daysBefore(0))))!.path]);
    })).rejects.toThrow("rows changed");
    expect((await manifestNow(fixture)).items.map((row) => row.path)).toEqual([before.find((row) => row.path.includes(utcDate(daysBefore(20))))!.path]);
  }, 120_000);

  // ── 1. The walk ──────────────────────────────────────────────────────────────────────────────

  describe("connect → read → export → Manifest → Buffer → the Device's disk", () => {
    const CHANNEL = "C01ALERTS";
    const PARENT = tsAt(daysBefore(1, 9, 43, 32), "918329");

    it("is one path with no stub in it but Slack itself", async () => {
      slack.addChannel({ id: CHANNEL, name: "eng-alerts" });
      slack.post({ channelId: CHANNEL, ts: PARENT, user: "U-DANA", text: "the deploy is out" });
      slack.post({ channelId: CHANNEL, ts: tsAt(daysBefore(1, 17, 2, 11)), user: "U-MARCUS", text: "rolled back" });
      slack.post({ channelId: CHANNEL, ts: tsAt(daysBefore(1, 10, 1, 0)), user: "U-MARCUS", text: "on it", threadTs: PARENT });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [CHANNEL]);

      // ⚠ **The workspace's name is the card's second line, and only that**. `auth.test` answers it beside the `T…` id, so the connect form asks for
      // nothing — and the frozen folder column stays empty even though a Slack path carries a
      // workspace name: that name is re-read from Slack on **every** read, which is why a Slack
      // folder follows a rename and a tl;dv one cannot.
      const { rows: named } = await schema.query<{ path_name: string | null; account_label: string | null }>(
        "select path_name, account_label from connections where id = $1",
        [connectionId],
      );
      expect(named[0]).toEqual({ path_name: null, account_label: "Northwind Labs" });

      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, 2);

      const day = utcDate(daysBefore(1));
      const [year, month] = [day.slice(0, 4), day.slice(5, 7)];
      // ⚠ The roster sits one level **above** the channels it explains — it is a fact about the
      // Connection and not about a channel  — and a thread is its own file beside the
      // day its parent was posted in, filed under the parent's month rather than its newest reply's.
      expect(pathsOf(page)).toEqual([
        `${WORKSPACE}/eng-alerts__${CHANNEL}/days/${year}/${month}/${CHANNEL}_${day}.md`,
        `${WORKSPACE}/eng-alerts__${CHANNEL}/threads/${year}/${month}/${day} 0943 the deploy is out__${CHANNEL}_${PARENT}.md`,
      ]);
      // A Device is served four fields and no more — no title, no permalink, no source timestamps. The path carries the subject, and that is the point of it.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(page.items.map((item) => item.kind).sort()).toEqual(["slackDay", "slackThread"]);

      const dayFile = page.items.find((item) => item.kind === "slackDay");
      if (!dayFile) throw new Error("the day is not in the Manifest");
      const bytes = Buffer.from(await download(fixture, dayFile.path), "utf8");

      // The bytes on the disk are the bytes the Manifest promised, and the Manifest's identity for
      // them is a digest of exactly these — which is what a Device diffs against to decide whether
      // to download at all.
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(dayFile.content_hash);
      expect(bytes.byteLength).toBe(dayFile.size_bytes);

      const rendered = bytes.toString("utf8");
      expect(rendered).toContain("moat8_kind: slackDay");
      expect(rendered).toContain(`moat8_source_object_id: "${CHANNEL}:${day}"`);
      expect(rendered).toContain("## 09:43:32Z  Dana Whitfield (U-DANA)");
      expect(rendered).toContain("the deploy is out");
      // ⚠ The channel's name is in the path and in **no** file's bytes — a name is mutable and is in
      // no version formula, so a rename would otherwise rewrite every file in the channel.
      expect(rendered).not.toContain("eng-alerts");
      // The parent is in the day file too, with a pointer carrying the thread's address and nothing
      // else — no reply count, no last-reply time, or every reply would move a day's version.
      expect(rendered).toContain(`thread: ${CHANNEL}:${PARENT}`);

      const thread = await download(fixture, page.items.find((item) => item.kind === "slackThread")?.path ?? "");
      expect(thread).toContain("moat8_kind: slackThread");
      expect(thread).toContain("the deploy is out");
      expect(thread).toContain("on it");
    }, 90_000);

    it("⚠ refuses a bot token as `token_rejected`, which is the row spec §3.1 puts it on", async () => {
      // A bot token authenticates perfectly and reads *a different corpus* — the channels the app
      // was invited to. On no classifier row at all the refusal fell through to `fatal` and the
      // screen answered `503 request_failed`: *"the provider could not be reached"*, about a
      // provider that answered, for a mistake the person fixes by copying the string above the one
      // they copied. Found by this file [`sources/slack/errors.ts`].
      const fixture = await enrol();
      slack.botId = "B0BQCFG4L4T";
      try {
        const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
          source_type: SLACK_UNDER_TEST,
          config: { selection: [], horizonDays: 30 },
          token: TOKEN,
        });

        expect(response.status).toBe(409);
        const body = (await response.json()) as { details?: { reason?: string } };
        expect(body.details?.reason).toBe("token_rejected");
        // ⚠ **And nothing was written**: the probe runs before the transaction, so a refused token
        // leaves no Connection to explain and no half-made row to clean up.
        const { rows } = await schema.query<{ n: string }>(
          "select count(*)::text as n from connections where vault_id = $1",
          [fixture.scope.vaultId],
        );
        expect(rows[0]?.n).toBe("0");
      } finally {
        slack.botId = undefined;
      }
    }, 60_000);
  });

  // ── 2. A deletion at the provider ────────────────────────────────────────────────────────────

  describe("what a second read does", () => {
    it("⚠⚠ takes a message deleted at Slack out of the archive on the very next read", async () => {
      const channel = "C02DELETED";
      const kept = tsAt(daysBefore(2, 8, 0, 0));
      const doomed = tsAt(daysBefore(2, 12, 0, 0));
      slack.addChannel({ id: channel, name: "postmortems" });
      slack.post({ channelId: channel, ts: kept, user: "U-DANA", text: "the incident is closed" });
      slack.post({ channelId: channel, ts: doomed, user: "U-MARCUS", text: "wrong channel, sorry" });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 1);
      const day = before.items.find((item) => item.kind === "slackDay");
      if (!day) throw new Error("the day is not in the Manifest");
      expect(await download(fixture, day.path)).toContain("wrong channel, sorry");

      // ⚠ **A deleted message is pure absence** — no tombstone, no flag, nothing to detect. The only
      // signal this design has is that the day's digest is over the bytes, so the bytes moving is
      // the whole of the mechanism.
      slack.deleteMessage(channel, doomed);
      await readAgain(fixture, connectionId);

      const after = await manifestUntil(
        fixture,
        (page) => page.items.find((item) => item.kind === "slackDay")?.content_hash !== day.content_hash,
        "re-rendered the day",
      );
      const rendered = await download(fixture, day.path);
      expect(rendered).not.toContain("wrong channel, sorry");
      expect(rendered).toContain("the incident is closed");
      // A rewrite is a mutation, so the version moved — which is how a Device learns to re-download.
      expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(before.manifest_version));
      expect(pathsOf(after)).toEqual(pathsOf(before));
    }, 120_000);

    it("⚠⚠ picks up an edit to a message from weeks ago, because days never seal", async () => {
      // The seal is a **thread** economy and a day has none: the census re-reads the whole horizon's
      // history on every pass, so an edit is caught however old the day is. And it is what makes an old day's file honest.
      const channel = "C03EDITS";
      const old = daysBefore(25, 14, 5, 0);
      const ts = tsAt(old);
      slack.addChannel({ id: channel, name: "decisions" });
      slack.post({ channelId: channel, ts, user: "U-DANA", text: "we are going with Postgres" });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 1);
      const day = before.items.find((item) => item.kind === "slackDay");
      if (!day) throw new Error("the day is not in the Manifest");
      expect(day.path).toContain(`${channel}_${utcDate(old)}.md`);

      // ⚠ The fake stamps Slack's own `edited` marker beside the change, deliberately: a version
      // keyed on `edited.ts` would pass this and still be wrong, because Slack sets that marker from
      // its own language detection too. What moves the version here is the **text**.
      slack.editMessage(channel, ts, "we are going with Postgres (and pgvector)");
      await readAgain(fixture, connectionId);

      await manifestUntil(
        fixture,
        (page) => page.items.find((item) => item.kind === "slackDay")?.content_hash !== day.content_hash,
        "re-rendered the weeks-old day",
      );
      expect(await download(fixture, day.path)).toContain("we are going with Postgres (and pgvector)");
    }, 120_000);
  });

  // ── 3. Threads, and the seal ─────────────────────────────────────────────────────────────────

  describe("threads: a late reply lands, and a quiet one is not paid for", () => {
    it("⚠⚠ updates a week-old thread that got a reply, and never re-checks one that did not", async () => {
      const channel = "C04THREADS";
      // Three threads and three bands. Both old parents were last answered **nine days** ago, which
      // is over the seven-day seal; the third was answered ten minutes ago, which is the live band.
      const woken = tsAt(daysBefore(30, 9, 0, 0), "111111");
      const quiet = tsAt(daysBefore(30, 10, 0, 0), "222222");
      const live = tsAt(NOW - 3_000_000, "333333");
      slack.addChannel({ id: channel, name: "incidents" });
      slack.post({ channelId: channel, ts: woken, user: "U-DANA", text: "checkout latency is spiking" });
      slack.post({ channelId: channel, ts: quiet, user: "U-DANA", text: "the runbook needs a rewrite" });
      slack.post({ channelId: channel, ts: live, user: "U-DANA", text: "deploying the fix now" });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(9, 9, 0, 0)), user: "U-MARCUS", text: "looking", threadTs: woken });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(9, 10, 0, 0)), user: "U-MARCUS", text: "agreed", threadTs: quiet });
      slack.post({ channelId: channel, ts: tsAt(NOW - 600_000), user: "U-MARCUS", text: "watching", threadTs: live });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await pulse(fixture);
      // ⚠ Two days and three threads, plus the roster. A **threaded reply is not on a history page**
      // at all unless it is a broadcast, so the four replies above produce no day of their own —
      // which is the entire reason a thread costs a second method.
      const before = await manifestOnceItHas(fixture, 5);
      expect(before.items.filter((item) => item.kind === "slackThread")).toHaveLength(3);
      const fileFor = (page: ManifestPage, threadTs: string): ManifestLine => {
        const found = page.items.find((item) => item.path.endsWith(`${channel}_${threadTs}.md`));
        if (!found) throw new Error(`the thread ${threadTs} is not in the Manifest`);
        return found;
      };
      const [wokenFile, quietFile, liveFile] = [fileFor(before, woken), fileFor(before, quiet), fileFor(before, live)];

      // A reply an hour ago on one of the sealed threads, and **half an hour of clock** on all three.
      // The clock is what separates the bands: a live thread's freshness term is the current
      // fifteen-minute bucket and has now moved twice, a sealed one's is the empty string and cannot
      // move at all.
      const mark = slack.requests.length;
      slack.post({ channelId: channel, ts: tsAt(NOW - 3_600_000, "444444"), user: "U-DANA", text: "rolled back, we are clear", threadTs: woken });
      clockMs = NOW + 1_800_000;
      try {
        await readAgain(fixture, connectionId);

        await manifestUntil(
          fixture,
          (page) => fileFor(page, woken).content_hash !== wokenFile.content_hash,
          "re-rendered the woken thread",
        );
        expect(await download(fixture, wokenFile.path)).toContain("rolled back, we are clear");
        // ⚠ It is the **same file**: a thread buckets on its parent's month and its leaf leads with
        // the parent's date and time, so a reply does not move the path — which would be a Manifest
        // row moved and a Device download for a conversation that only grew.
        expect(pathsOf(await manifestNow(fixture))).toEqual(pathsOf(before));

        const asked = requestsSince(mark)
          .filter((request) => request.startsWith("conversations.replies"))
          .map((request) => new URLSearchParams(request.slice(request.indexOf("?"))).get("ts"));

        // ⚠⚠ **The sealed thread nobody answered cost nothing at all**, and the clock moving is what
        // makes that a statement about the *seal* rather than about the version diff: at a flat
        // fifteen-minute freshness this thread's version would have moved with the bucket and it
        // would have been re-read, for nothing, on every pass for ever. That is roughly 2 000
        // `conversations.replies` calls a pass on a large workspace against roughly 20.
        expect(asked.filter((one) => one === quiet)).toHaveLength(1);
        expect((await manifestNow(fixture)).items.find((item) => item.path === quietFile.path)?.content_hash).toBe(
          quietFile.content_hash,
        );

        // **A reply wakes a sealed thread on its own** — `latest_reply` moved, so the version moved,
        // whatever the freshness term said.
        expect(asked).toContain(woken);

        // ⚠ **And the live one was re-read although nothing had happened to it**, which is the cost
        // the first band is *for*: under 24 hours a thread is re-checked every pass, because a reply
        // that landed a minute ago has to appear on the next read rather than tomorrow. Its bytes
        // are byte-identical, so the Device downloads nothing — the call is the whole of the cost.
        expect(asked).toContain(live);
        expect((await manifestNow(fixture)).items.find((item) => item.path === liveFile.path)?.content_hash).toBe(
          liveFile.content_hash,
        );
      } finally {
        clockMs = NOW;
      }
    }, 150_000);
  });

  // ── 4. What absence from the listing means, and what it does not ─────────────────────────────

  describe("the listing is the authority on what exists", () => {
    it("⚠⚠ retires a channel that left the listing, and keeps one that was merely archived", async () => {
      const gone = "C05GONE";
      const archived = "C05ARCHIVED";
      slack.addChannel({ id: gone, name: "old-project" });
      slack.addChannel({ id: archived, name: "shipped-q1" });
      slack.post({ channelId: gone, ts: tsAt(daysBefore(4, 9, 0, 0)), user: "U-DANA", text: "wrapping this one up" });
      slack.post({ channelId: archived, ts: tsAt(daysBefore(4, 11, 0, 0)), user: "U-DANA", text: "we shipped it" });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [gone, archived]);
      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 2);
      expect(pathsOf(before).filter((path) => path.includes(gone))).toHaveLength(1);

      // Two events that look identical from inside a channel and are opposites from outside it. Only
      // one of them changes the listing, and the listing is the only thing this Source believes.
      slack.removeChannel(gone);
      slack.archiveChannel(archived);
      await readAgain(fixture, connectionId);

      const after = await manifestOnceItHas(fixture, 1);
      // ⚠ Absence from a **completed** census is the deletion permit, and no prefix walk, watermark
      // or grace period is involved: the census simply stopped naming it.
      expect(pathsOf(after).filter((path) => path.includes(gone))).toEqual([]);
      // ⚠⚠ **And archiving is when a channel becomes immutable and interesting.** `exclude_archived`
      // is spelled out as `false` on every listing call precisely so this row survives — inheriting
      // Slack's default the other way would destroy an archive at the moment it stopped changing.
      expect(pathsOf(after).filter((path) => path.includes(archived))).toHaveLength(1);
      expect(await download(fixture, pathsOf(after).find((path) => path.includes(archived)) ?? "")).toContain(
        "we shipped it",
      );
    }, 150_000);

    it("retires catalog-confirmed channel loss while preserving an unreadable included scope", async () => {
      const left = "C06LEFT";
      const unreadable = "C06UNREADABLE";
      slack.addChannel({ id: left, name: "design" });
      slack.addChannel({ id: unreadable, name: "leadership" });
      slack.post({ channelId: left, ts: tsAt(daysBefore(5, 9, 0, 0)), user: "U-DANA", text: "the new layout" });
      slack.post({ channelId: unreadable, ts: tsAt(daysBefore(5, 10, 0, 0)), user: "U-DANA", text: "headcount" });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [left, unreadable]);
      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 2);

      // A complete catalog proves one channel left, independently of the other channel's failed
      // history traversal. The unreadable included scope carries no day-absence authority.
      slack.removeChannel(left);
      slack.failNext({ whenMethodIs: "conversations.history", whenChannelIs: unreadable, slug: "method_not_supported_for_channel_type" });
      await readAgain(fixture, connectionId);

      expect(pathsOf(await manifestNow(fixture))).toEqual(pathsOf(before).filter((path) => path.includes(unreadable)));
      // The read **completed** — an unreadable channel is not a failed Connection, and the card must
      // not go red for one.
      const { rows } = await schema.query<{ last_read_failed_at: Date | null }>(
        "select last_read_failed_at from connections where id = $1",
        [connectionId],
      );
      expect(rows[0]?.last_read_failed_at).toBeNull();

      // A complete retry preserves the included channel and never recreates the excluded one.
      await readAgain(fixture, connectionId);
      const after = await manifestOnceItHas(fixture, 1);
      expect(pathsOf(after).filter((path) => path.includes(left))).toEqual([]);
      expect(pathsOf(after).filter((path) => path.includes(unreadable))).toHaveLength(1);
    }, 180_000);
  });

  // ── 5. A rename, on both axes ────────────────────────────────────────────────────────────────

  describe("names change, and ids do not", () => {
    it("⚠⚠ splits a renamed channel across two directories with nothing duplicated or orphaned", async () => {
      const channel = "C07RENAME";
      const frozen = daysBefore(20, 9, 0, 0);
      const live = daysBefore(3, 9, 0, 0);
      slack.addChannel({ id: channel, name: "incidents" });
      slack.post({ channelId: channel, ts: tsAt(frozen), user: "U-DANA", text: "the database fell over" });
      slack.post({ channelId: channel, ts: tsAt(live), user: "U-DANA", text: "the queue is backed up" });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 2);
      expect(pathsOf(before).filter((path) => path.includes("incidents__"))).toHaveLength(2);

      // The rename, and one message in one of the two days. The **id does not move**, which is the
      // whole reason a rename is a move of files rather than the loss of an archive.
      slack.renameChannel(channel, "incidents-archive");
      slack.post({ channelId: channel, ts: tsAt(daysBefore(3, 16, 0, 0)), user: "U-MARCUS", text: "drained" });
      await readAgain(fixture, connectionId);

      const after = await manifestUntil(
        fixture,
        (page) => page.items.some((item) => item.path.includes("incidents-archive__")),
        "moved the changed day under the new name",
      );
      const mine = pathsOf(after).filter((path) => path.includes(channel));

      // ⚠⚠ **Only objects whose version moved migrate**, so the frozen past keeps the name it had —
      // and that is correct rather than a compromise: those files were written when the channel was
      // called that. Rewriting them would be a Device downloading the whole horizon for a rename.
      expect(mine).toHaveLength(2);
      expect(mine.filter((path) => path.includes(`incidents__${channel}/`))).toEqual([
        `${WORKSPACE}/incidents__${channel}/days/${utcDate(frozen).slice(0, 4)}/${utcDate(frozen).slice(5, 7)}/${channel}_${utcDate(frozen)}.md`,
      ]);
      expect(mine.filter((path) => path.includes(`incidents-archive__${channel}/`))).toEqual([
        `${WORKSPACE}/incidents-archive__${channel}/days/${utcDate(live).slice(0, 4)}/${utcDate(live).slice(5, 7)}/${channel}_${utcDate(live)}.md`,
      ]);
      // **Nothing duplicated and nothing orphaned**: the Exporter moved the row and its path in
      // place, so each object id is at exactly one path and the old one is gone from the Manifest.
      const rows = await rowsOf(connectionId);
      expect(rows.filter((row) => row.path.includes(channel))).toHaveLength(2);
      expect(new Set(rows.map((row) => row.path)).size).toBe(rows.length);
      const moved = mine.find((path) => path.includes(`incidents-archive__${channel}/`)) as string;
      expect(await download(fixture, moved)).toContain("drained");

      // ⚠ **And a single glob on the id still reads the channel whole** — every directory segment
      // ends in the immutable id, so a rename costs a wildcard and not a search. The roster is where
      // that is explained to whoever opens the Vault and finds two directories.
      expect(mine.every((path) => path.includes(`__${channel}/`))).toBe(true);
      const response = await fixture.client.get("/api/device/instructions");
      expect(response.status).toBe(200);
      const guide = (await response.json() as { files: { path: string; content: string }[] }).files.find((file) => file.path === "slack/AGENTS.md")!.content;
      expect(guide).toContain("incidents-archive");
      expect(guide).toContain("incidents");

    }, 150_000);

    it("⚠⚠ re-renders every day a renamed person posted in or was mentioned in, and no other", async () => {
      const channel = "C08NAMES";
      const priya = "U08PRIYA";
      const posted = daysBefore(6, 9, 0, 0);
      const mentioned = daysBefore(5, 9, 0, 0);
      const neither = daysBefore(4, 9, 0, 0);
      slack.addChannel({ id: channel, name: "product" });
      slack.addMember({ id: priya, displayName: "Priya N", profileRealName: "Priya Narayanan" });
      slack.post({ channelId: channel, ts: tsAt(posted), user: priya, text: "shipping on Thursday" });
      slack.post({ channelId: channel, ts: tsAt(mentioned), user: "U-DANA", text: `<@${priya}> can you confirm?` });
      slack.post({ channelId: channel, ts: tsAt(neither), user: "U-DANA", text: "confirmed" });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 3);
      const hashAt = (page: ManifestPage, date: number): string | undefined =>
        page.items.find((item) => item.path.endsWith(`${channel}_${utcDate(date)}.md`))?.content_hash;
      expect(await download(fixture, `${WORKSPACE}/product__${channel}/days/${utcDate(posted).slice(0, 4)}/${utcDate(posted).slice(5, 7)}/${channel}_${utcDate(posted)}.md`)).toContain(
        "Priya N",
      );

      // The directory changed and **no message did**: no `ts` moved, no page moved, nothing was
      // edited. What has to notice is `author-as-rendered` inside the day's version tuple — the term
      // that is in the formula for exactly this, or a renamed colleague would go silently stale in
      // every file they ever appeared in.
      slack.renameMember(priya, "Priya Narayanan");
      await readAgain(fixture, connectionId);

      const after = await manifestUntil(
        fixture,
        (page) => hashAt(page, posted) !== hashAt(before, posted),
        "re-rendered the day she posted in",
      );
      expect(hashAt(after, mentioned)).not.toBe(hashAt(before, mentioned));
      // ⚠ **And the third day did not move.** The version is a digest over what the file says, so a
      // rename touches exactly the files that say the name — which is the difference between a
      // corpus that re-renders a few files and one that churns every night.
      expect(hashAt(after, neither)).toBe(hashAt(before, neither));

      const posted0 = pathsOf(after).find((path) => path.endsWith(`${channel}_${utcDate(posted)}.md`)) as string;
      const mentioned0 = pathsOf(after).find((path) => path.endsWith(`${channel}_${utcDate(mentioned)}.md`)) as string;
      expect(await download(fixture, posted0)).toContain("Priya Narayanan");
      // A mention renders as a word rather than as Slack's wire syntax, and it renders the *current*
      // name, which is the whole point of resolving it at render time.
      expect(await download(fixture, mentioned0)).toContain("Priya Narayanan");
      expect(await download(fixture, mentioned0)).not.toContain(`<@${priya}>`);
    }, 150_000);
  });

  // ── 6. A read cut short ──────────────────────────────────────────────────────────────────────

  describe("a read that did not finish", () => {
    it("⚠⚠ keeps what landed with its stored version, and the next read carries on from there", async () => {
      const channel = "C09CUTSHORT";
      const parent = tsAt(daysBefore(2, 9, 0, 0), "909090");
      slack.addChannel({ id: channel, name: "support" });
      slack.post({ channelId: channel, ts: parent, user: "U-DANA", text: "a customer cannot log in" });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(2, 9, 30, 0)), user: "U-MARCUS", text: "found it", threadTs: parent });

      const fixture = await enrol();
      // The first call is discovery; refuse the body call while preserving the completed census.
      let replyCalls = 0;
      slack.rewriteResponse("conversations.replies", (body, params) => {
        if (params.get("channel") === channel && ++replyCalls === 2) return { ok: false, error: "fatal_error" };
        return body;
      });
      const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix);

      const cutShort = await manifestOnceItHas(fixture, 1);
      // The roster and the day landed; the thread did not. A `retry` on one object is a **skip**,
      // not a failed read — one permanently unwell object may not end every read of a Connection.
      expect(cutShort.items.map((item) => item.kind).sort()).toEqual(["slackDay"]);

      // ⚠⚠ **The landed files carry their versions**, which is the column the next read's diff is
      // made of. A null here would make every census call every object changed, for ever — the whole
      // corpus re-fetched on every pass, silently, and correctly as far as the bytes go.
      const landed = await rowsOf(connectionId);
      expect(landed.every((row) => row.source_version !== null)).toBe(true);
      expect(landed.map((row) => row.updated_at.getTime()).every((at) => Number.isFinite(at))).toBe(true);

      await readAgain(fixture, connectionId);
      const finished = await manifestOnceItHas(fixture, 2);
      expect(finished.items.map((item) => item.kind).sort()).toEqual(["slackDay", "slackThread"]);
      expect(await download(fixture, finished.items.find((item) => item.kind === "slackThread")?.path ?? "")).toContain(
        "found it",
      );

      // ⚠ **Further progress rather than starting from nothing**: the day the first read landed was
      // not fetched again — its row is byte-for-byte the one that was there, timestamp included —
      // because the version diff found it unchanged. That is what makes a first backfill of a large
      // workspace finish across many reads instead of restarting on each one.
      slack.rewriteResponse("conversations.replies");
      const after = await rowsOf(connectionId);
      const dayBefore = landed.find((row) => row.kind === "slackDay");
      const dayAfter = after.find((row) => row.kind === "slackDay");
      expect(dayAfter?.updated_at.getTime()).toBe(dayBefore?.updated_at.getTime());
      expect(dayAfter?.source_version).toBe(dayBefore?.source_version);
    }, 150_000);
  });

  // ── 7. A dead key, and the repair ────────────────────────────────────────────────────────────

  describe("a key Slack stopped accepting", () => {
    /** The read position and everything a repair promises to keep, as one comparable record. */
    const readPositionOf = async (connectionId: string) =>
      (
        await schema.query<{
          state: string;
          config: unknown;
          cursor: string | null;
          last_full_read_at: Date | null;
          force_full_next_read: boolean;
          provider_account_id: string | null;
        }>(
          `select state, config, cursor, last_full_read_at, force_full_next_read, provider_account_id
             from connections where id = $1`,
          [connectionId],
        )
      ).rows[0];

    /**
     * ⚠⚠ **Repaired on the Source's own page, with nothing lost**.
     *
     * A pasted key is not renewable, so the **first** `credentialStale` ends the Connection at
     * `needs_reconnect` with no retry loop — the most ordinary thing that happens to one, and the one
     * the dashboard used to answer with *start again*, which is a disconnect, which deletes the files.
     * The repair is `POST …/connections/:id/token`, the route the page's key field calls. What it must
     * keep is the whole claim: the same Connection, the same files — rows, versions and timestamps —
     * the same read position, and a next read that carries on rather than starting again.
     */
    it("⚠⚠ is repaired by pasting a new one, ending active with its files and read position intact", async () => {
      const channel = "C09REPAIR";
      slack.addChannel({ id: channel, name: "ops-repair" });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(3, 8, 15, 0)), user: "U-DANA", text: "the old key still works" });

      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await pulse(fixture);
      await manifestOnceItHas(fixture, 1);
      await readsSettled(api.queuePrefix);
      const filesBefore = await rowsOf(connectionId);
      const positionBefore = await readPositionOf(connectionId);
      expect(positionBefore?.state).toBe("active");

      // Slack's own word for a key that was revoked — `credentialStale`, and non-renewable.
      slack.failNext({ slug: "token_revoked" });
      await readAgain(fixture, connectionId);

      expect((await readPositionOf(connectionId))?.state).toBe("needs_reconnect");
      // A read that failed writes nothing: the archive is exactly where it was.
      expect(await rowsOf(connectionId)).toEqual(filesBefore);

      // ⚠ **No step-up in front of the repair**. two hours old here, which every gated route refuses.
      await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");

      const repaired = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, {
        token: "xoxp-a-fresh-user-token",
      });

      expect(repaired.status).toBe(200);
      expect(connectWithTokenResponseSchema.parse(await repaired.json()).connection_id).toBe(connectionId);
      // Same Connection, back to `active`, and every fact about where its reading stands is the one
      // it had before the key died — nothing nulled, nothing forced into a full read.
      expect(await readPositionOf(connectionId)).toEqual({ ...positionBefore, state: "active" });
      // Same rows, same versions, same timestamps: the repair costs nothing on disk.
      expect(await rowsOf(connectionId)).toEqual(filesBefore);

      // And it reads again from where it stopped: a new day lands, the old one is not fetched again.
      slack.post({ channelId: channel, ts: tsAt(daysBefore(1, 16, 40, 0)), user: "U-MARCUS", text: "the new key works" });
      await readAgain(fixture, connectionId);
      const page = await manifestOnceItHas(fixture, 2);
      const days = page.items.filter((item) => item.kind === "slackDay");
      expect(days).toHaveLength(2);

      const oldDay = filesBefore.find((row) => row.kind === "slackDay");
      const oldDayNow = (await rowsOf(connectionId)).find((row) => row.path === oldDay?.path);
      expect(oldDayNow?.updated_at.getTime()).toBe(oldDay?.updated_at.getTime());
      expect(oldDayNow?.source_version).toBe(oldDay?.source_version);
    }, 150_000);
  });
  splitDescribe("attachments through production Runtime and durable scoped membership", () => {
    const rows = async (connectionId: string) => (await schema.query<{ source_object_id: string; kind: string; path: string; content_hash: string | null; source_version: string | null; unretrievable_code: string | null }>(
      "select source_object_id,kind,path,content_hash,source_version,unretrievable_code from manifest_files where connection_id=$1 order by source_object_id,kind", [connectionId])).rows;
    const edges = async (connectionId: string) => (await schema.query<{ parent: string; child: string; kind: string }>(
      "select p.source_object_id as parent,c.source_object_id as child,c.kind from manifest_file_memberships m join manifest_files p on p.id=m.parent_file_id join manifest_files c on c.id=m.child_file_id where p.connection_id=$1 order by parent,child,kind", [connectionId])).rows;
    const directly = async (fixture: TestAccountFixture, connectionId: string, bodyFetchBudgetBytes = 512 * 1024 * 1024) => {
      await pulse(fixture);
      await readsSettled(api.queuePrefix);
      return refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes, firstPortionMs: 0, portionEveryMs: 0 } }).readConnection(fixture.scope, connectionId, new Date());
    };
    const books = async (name: string): Promise<Converted> => ({ kind: "converted", artifacts: name.endsWith(".xlsx") ?
      ["first", " second\n", ""].map((key, index) => ({ key, title: `Tab / ${index}`, ext: "csv", text: "a,b\r\n" + "1,2\r\n".repeat(140) })) :
      [{ key: "", title: "", ext: "md", text: "# Converted document" }] });
    const file = (id: string, name: string) => slack.addFile({ id, name, mimetype: name.endsWith(".xlsx") ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf", mode: "hosted", is_external: false, size: 3 }, Buffer.from("abc"));

    const cursor = async (connectionId: string) => (await schema.query<{ cursor: string | null }>("select cursor from connections where id=$1", [connectionId])).rows[0]!.cursor;
    const flags = async (connectionId: string) => (await schema.query("select cursor,state,force_full_next_read,last_read_at,last_read_failed_at,last_pass_ms from connections where id=$1", [connectionId])).rows[0];
    const evict = async (fixture: TestAccountFixture) => {
      await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
      expect((await api.app.get(DeliveryBufferService).sweep(new Date())).collected).toBeGreaterThan(0);
      expect((await schema.query<{ n: string }>("select count(*)::text as n from buffer_objects where vault_id=$1", [fixture.scope.vaultId])).rows[0]!.n).toBe("0");
    };
    const preparationsSettled = async () => {
      const deadline = performance.now() + 40_000;
      for (;;) {
        const counts = await withPrepareQueue(api.queuePrefix, (queue) => queue.getJobCounts("waiting", "active", "delayed", "prioritized", "failed"));
        expect(counts.failed).toBe(0);
        if (Object.values(counts).every((count) => count === 0)) return;
        if (performance.now() > deadline) throw new Error("Slack preparations never settled");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const prepare = async (fixture: TestAccountFixture, paths: string[]) => {
      const response = await fixture.client.post("/api/device/prepare", { paths });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ results: paths.map((path) => ({ path, outcome: "queued" })) });
      await preparationsSettled();
    };

    it("excludes observed shared HTML across frozen owners and repairs the other thread without resurrection", async () => {
      conversion = books;
      const channel = "CHTMLOWNERS"; slack.addChannel({ id: channel, name: "html-owners" });
      const recent = tsAt(daysBefore(2)), frozen = tsAt(daysBefore(20));
      const shared = file("FHTMLSHARED", "old.pdf");
      const neighbor = slack.addFile({ id: "FHTMLJSON", name: "data.json", mimetype: "application/pdf", mode: "hosted", is_external: false, size: 2 }, Buffer.from("{}"));
      slack.post({ channelId: channel, ts: recent, text: "recent owner", files: [shared, neighbor] });
      slack.post({ channelId: channel, ts: frozen, text: "frozen owner", files: [shared, neighbor] });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(20, 10)), threadTs: frozen, text: "frozen reply" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const before = await rows(connectionId);
      const child = before.find((row) => row.source_object_id === slackFileAddress(shared.id!))!;
      const json = before.find((row) => row.source_object_id === slackFileAddress(neighbor.id!))!;
      const thread = before.find((row) => row.kind === "slackThread")!;
      expect(child.content_hash).toBe(json.content_hash); expect(await download(fixture, json.path)).toBe("# Converted document");
      expect((await edges(connectionId)).filter((edge) => edge.child === child.source_object_id)).toHaveLength(3);
      expect(await download(fixture, thread.path)).toContain(child.path.split("/").at(-1));
      const other = await enrol(); const otherConnection = await connect(other, [channel]);
      await readsSettled(api.queuePrefix); await directly(other, otherConnection); await directly(other, otherConnection);
      const otherRows = await rows(otherConnection), otherEdges = await edges(otherConnection);
      await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','7') where id=$1", [connectionId]);
      const excluded = slack.addFile({ ...shared, id: shared.id!, name: "page.HTM", mimetype: "application/pdf" }, Buffer.from("html"));
      slack.setMessageFiles(channel, recent, [excluded, neighbor]);
      slack.setMessageFiles(channel, frozen, [excluded, neighbor]);
      const mark = slack.downloads.length;
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).some((row) => row.source_object_id === child.source_object_id)).toBe(false);
      expect((await edges(connectionId)).some((edge) => edge.child === child.source_object_id)).toBe(false);
      expect((await rows(connectionId)).find((row) => row.source_object_id === json.source_object_id)).toEqual(json);
      expect((await rows(connectionId)).find((row) => row.source_object_id === thread.source_object_id)).toEqual(thread);
      expect(await rows(otherConnection)).toEqual(otherRows); expect(await edges(otherConnection)).toEqual(otherEdges);
      expect(await download(fixture, json.path)).toBe("# Converted document");
      expect(slack.downloads.slice(mark).some((request) => request.path === `/${shared.id}`)).toBe(false);
      const gone = await fixture.client.post("/api/device/prepare", { paths: [child.path] });
      expect(await gone.json()).toMatchObject({ results: [{ path: child.path, outcome: "gone" }] });
      const retainedEdges = await edges(connectionId); const stamps = await flags(connectionId);
      await evict(fixture); await prepare(fixture, [thread.path]);
      const text = await download(fixture, thread.path);
      expect(text).toContain("frozen owner"); expect(text).toContain("format excluded");
      expect(text).not.toContain(child.path.split("/").at(-1));
      expect(text).toContain(json.path.split("/").at(-1));
      expect(await edges(connectionId)).toEqual(retainedEdges); expect(await flags(connectionId)).toEqual(stamps);
      await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','30') where id=$1", [connectionId]);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect((await rows(connectionId)).some((row) => row.source_object_id === child.source_object_id)).toBe(false);
      expect((await edges(connectionId)).some((edge) => edge.child === child.source_object_id)).toBe(false);
      expect(await download(fixture, thread.path)).toContain("format excluded");
    }, 120_000);

    it("keeps an excluded child unretrievable during cold Prepare until ordinary exclusion makes it gone", async () => {
      conversion = books;
      const channel = "CHTMLPREPARE"; slack.addChannel({ id: channel, name: "html-prepare" });
      const ts = tsAt(daysBefore(2)), document = file("FHTMLPREPARE", "old.pdf");
      slack.post({ channelId: channel, ts, text: "owner", files: [document] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const child = (await rows(connectionId)).find((row) => row.source_object_id === slackFileAddress(document.id!))!;
      const excluded = slack.addFile({ ...document, id: document.id!, name: "page.htm" }, Buffer.from("html"));
      slack.setMessageFiles(channel, ts, [excluded]);
      const ownership = await edges(connectionId), stamps = await flags(connectionId), mark = slack.downloads.length;
      await evict(fixture); await prepare(fixture, [child.path]);
      expect((await rows(connectionId)).find((row) => row.source_object_id === child.source_object_id)).toMatchObject({
        path: child.path, content_hash: child.content_hash, unretrievable_code: "refused_by_source",
      });
      const refusal = await fixture.client.post("/api/device/prepare", { paths: [child.path] });
      expect(await refusal.json()).toMatchObject({ results: [{ path: child.path, outcome: "unretrievable" }] });
      expect(await edges(connectionId)).toEqual(ownership); expect(await flags(connectionId)).toEqual(stamps);
      expect(slack.downloads).toHaveLength(mark);
      await directly(fixture, connectionId);
      const gone = await fixture.client.post("/api/device/prepare", { paths: [child.path] });
      expect(await gone.json()).toMatchObject({ results: [{ path: child.path, outcome: "gone" }] });
    }, 120_000);

    it("excludes canonical historical sheets retained only by a different frozen owner", async () => {
      conversion = async () => ({ kind: "converted", artifacts: ["first", "second"].map((key) => ({ key, title: key, ext: "csv", text: `${key}\n` })) });
      const channel = "CHTMLSHEETS"; slack.addChannel({ id: channel, name: "html-sheets" });
      const ts = tsAt(daysBefore(2)), frozen = tsAt(daysBefore(20)); const book = file("FHTMLSHEETS", "old.xlsx");
      slack.post({ channelId: channel, ts, text: "recent", files: [book] });
      slack.post({ channelId: channel, ts: frozen, text: "frozen", files: [book] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','7') where id=$1", [connectionId]);
      conversion = async () => ({ kind: "converted", artifacts: [{ key: "first", title: "first", ext: "csv", text: "first\n" }] });
      const shorter = slack.addFile({ ...book, id: book.id!, size: 4 }, Buffer.from("book"));
      slack.setMessageFiles(channel, ts, [shorter]);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      const second = (await rows(connectionId)).find((row) => row.source_object_id === slackFileAddress(book.id!, "second"))!;
      expect((await edges(connectionId)).filter((edge) => edge.child === second.source_object_id)).toHaveLength(1);
      const excluded = slack.addFile({ ...shorter, id: book.id!, name: "now.xhtml", mimetype: "application/pdf" }, Buffer.from("html"));
      slack.setMessageFiles(channel, ts, [excluded]);
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "spreadsheet_tab")).toEqual([]);
      expect(await edges(connectionId)).toEqual([]);
    }, 120_000);

    it.each(["document", "book"] as const)("preserves unobserved %s history on an incomplete read, then excludes exact HTML artifacts on retry", async (shape) => {
      conversion = books;
      const channel = `CHTMLINCOMPLETE${shape}`, broken = `CHTMLBROKEN${shape}`;
      slack.addChannel({ id: channel, name: "html-incomplete" }); slack.addChannel({ id: broken, name: "unreadable" });
      const ts = tsAt(daysBefore(2)); const document = file(`FHTMLINCOMPLETE${shape}`, shape === "book" ? "old.xlsx" : "old.pdf");
      slack.post({ channelId: channel, ts, text: "owner", files: [document] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel, broken]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const children = (await rows(connectionId)).filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind));
      expect(children).toHaveLength(shape === "book" ? 3 : 1);
      const excluded = slack.addFile({ ...document, id: document.id!, name: "untyped", mimetype: "text/html" }, Buffer.from("html"));
      slack.setMessageFiles(channel, ts, [excluded]);
      slack.rewriteResponse("conversations.history", (body, params) => params.get("channel") === broken ? { ok: false, error: "method_not_supported_for_channel_type" } : body);
      try { await directly(fixture, connectionId); } finally { slack.rewriteResponse("conversations.history"); }
      expect((await rows(connectionId)).filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind))).toEqual(children);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind))).toEqual([]);
    }, 120_000);

    it.each(["cancellation", "provider failure", "other parent failure"] as const)("preserves HTML rows and ownership when %s follows an exclusion observation and an additive portion", async (ending) => {
      conversion = books;
      const suffix = ending === "cancellation" ? "CANCEL" : ending === "provider failure" ? "FAIL" : "OTHER";
      const channel = `CHTML${suffix}`; slack.addChannel({ id: channel, name: "html-cancel" });
      const ts = tsAt(daysBefore(2)), document = file(`FHTML${suffix}`, "old.pdf");
      slack.post({ channelId: channel, ts, text: "owner", files: [document] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const child = (await rows(connectionId)).find((row) => row.source_object_id === slackFileAddress(document.id!))!;
      const ownership = await edges(connectionId);
      const excluded = slack.addFile({ ...document, id: document.id!, name: "now.htm" }, Buffer.from("html"));
      const unavailable = slack.addFile({ id: "FHTMLCANCELUNAVAILABLE", name: "unavailable.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false, size: 3 }, Buffer.from("bad"), 503);
      slack.setMessageFiles(channel, ts, ending === "provider failure" ? [excluded, unavailable] : [excluded]);
      const otherTs = tsAt(daysBefore(1));
      if (ending === "other parent failure") slack.post({ channelId: channel, ts: otherTs, text: "another parent", files: [unavailable] });
      const controller = new AbortController(); let observed = false, portions = 0;
      const extractor = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).extractor as CensusExtractor<SlackConfig, SlackRaw>;
      const original = extractor.census;
      const spy = vi.spyOn(extractor, "census").mockImplementation((session, context) => original(session, {
        ...context, observeFileExclusion: async (observation) => {
          await context.observeFileExclusion!(observation); observed = true;
          if (ending === "cancellation") controller.abort();
        },
      }));
      const connection = (await new ConnectionsRepository(schema.db).findById(fixture.scope, connectionId))!;
      const reconciliation = api.app.get(ReconciliationService), buffer = api.app.get(DeliveryBufferService);
      try {
        const outcome = await runtimeFrom(api.app, { ...quickLadder(), bounds: { firstPortionMs: 0, portionEveryMs: 0 } }).read(fixture.scope, {
          connectionId, signal: controller.signal, boundedPolicy: { archiveFloor: utcDate(daysBefore(365)), nowMs: NOW },
          store: async (exported) => { if (exported.content !== undefined) await buffer.store(fixture.scope, exported.object.contentHash, exported.content); },
          landPortion: async (objects, memberships, guard) => {
            await reconciliation.reconcilePortion(fixture.scope, connectionId, objects, connection.connectedAt, memberships, guard);
            portions++; expect((await rows(connectionId)).find((row) => row.source_object_id === child.source_object_id)).toEqual(child);
            return true;
          },
        });
        expect(observed).toBe(true); expect(portions).toBeGreaterThan(0);
        if (outcome.enumeration.result.outcome === "completed") expect(outcome.enumeration.result.fileExclusions).toBeUndefined();
        await reconciliation.reconcile(fixture.scope, outcome.enumeration, connection.connectedAt, undefined, undefined, outcome.landingGuard);
      } finally { spy.mockRestore(); }
      expect((await rows(connectionId)).find((row) => row.source_object_id === child.source_object_id)).toEqual(child);
      expect(await edges(connectionId)).toEqual(ownership);
      slack.setMessageFiles(channel, ts, [excluded]);
      if (ending === "other parent failure") slack.setMessageFiles(channel, otherTs, []);
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).some((row) => row.source_object_id === child.source_object_id)).toBe(false);
    }, 120_000);

    it.each(["row", "owners", "config", "prepare"] as const)("rejects a stale HTML exclusion after %s changes", async (change) => {
      conversion = books;
      const channel = `CHTMLRACE${change}`; slack.addChannel({ id: channel, name: "html-race" });
      const ts = tsAt(daysBefore(2)), document = file(`FHTMLRACE${change}`, "old.pdf");
      slack.post({ channelId: channel, ts, text: "owner", files: [document] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const child = (await rows(connectionId)).find((row) => row.source_object_id === slackFileAddress(document.id!))!;
      const excluded = slack.addFile({ ...document, id: document.id!, name: "now.htm" }, Buffer.from("html"));
      slack.setMessageFiles(channel, ts, [excluded]);
      const extractor = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).extractor as CensusExtractor<SlackConfig, SlackRaw>;
      const original = extractor.fetchParent!; let changed = false;
      const spy = vi.spyOn(extractor, "fetchParent").mockImplementation(async function* (...args) {
        for await (const event of original(...args)) {
          if (event.kind === "complete" && !changed) {
            changed = true;
            if (change === "row") await schema.query("update manifest_files set path=path||'.new',updated_at=clock_timestamp() where connection_id=$1 and source_object_id=$2", [connectionId, child.source_object_id]);
            else if (change === "owners") await schema.query("delete from manifest_file_memberships where child_file_id in (select id from manifest_files where connection_id=$1 and source_object_id=$2)", [connectionId, child.source_object_id]);
            else if (change === "config") await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','7') where id=$1", [connectionId]);
            else { await evict(fixture); await prepare(fixture, [child.path]); }
          }
          yield event;
        }
      });
      try { await expect(directly(fixture, connectionId)).rejects.toThrow(/changed|stale/); }
      finally { spy.mockRestore(); }
      expect(changed).toBe(true);
      const retained = (await rows(connectionId)).find((row) => row.source_object_id === child.source_object_id)!;
      expect(retained.content_hash).toBe(child.content_hash);
      if (change === "row") expect(retained.path).toBe(`${child.path}.new`);
      if (change === "prepare") expect(retained.unretrievable_code).toBe("refused_by_source");
    }, 120_000);

    it("refuses response-only HTML without replacing the PDF, its path or ownership", async () => {
      conversion = books;
      const channel = "CHTMLRESPONSE"; slack.addChannel({ id: channel, name: "html-response" });
      const ts = tsAt(daysBefore(2)); const document = file("FHTMLRESPONSE", "report.pdf");
      slack.post({ channelId: channel, ts, text: "a supported document", files: [document] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const child = (await rows(connectionId)).find((row) => row.source_object_id === slackFileAddress(document.id!))!;
      const content = await download(fixture, child.path); const ownership = await edges(connectionId);
      const changed = slack.addFile({ ...document, id: document.id!, size: 5 }, Buffer.from("login"), 200, { "content-type": " Text/HTML; charset=utf-8 " });
      slack.setMessageFiles(channel, ts, [changed]);
      const mark = conversionNames.length;
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.source_object_id === child.source_object_id)).toMatchObject({
        path: child.path, content_hash: child.content_hash, unretrievable_code: "refused_by_source",
      });
      expect(conversionNames).toHaveLength(mark);
      expect(await edges(connectionId)).toEqual(ownership); expect(await download(fixture, child.path)).toBe(content);
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.source_object_id === child.source_object_id)?.content_hash).toBe(child.content_hash);
    }, 120_000);

    it("delivers common hosted/snippet text and preserves ownership through encoding refusal, recovery and saved-path Prepare", async () => {
      conversion = async () => { throw new Error("common text reached Converter"); };
      const channel = "CCOMMONHISTORY"; slack.addChannel({ id: channel, name: "common-history" });
      const ts = tsAt(daysBefore(2));
      const yaml = slack.addFile({ id: "FCOMMONYAML", name: "config.yaml", mimetype: "application/yaml; charset=windows-1252", mode: "hosted", is_external: false, size: 4 }, Buffer.from([99, 97, 102, 0xe9]), 200, { "content-type": "application/yaml; charset=windows-1252" });
      const code = slack.addFile({ id: "FCOMMONCODE", name: "script.py", mimetype: "text/plain; charset=utf-16le", mode: "snippet", editable: true, filetype: "python", is_external: false, size: 18 }, Buffer.from("print(42)", "utf16le"));
      const csv = slack.addFile({ id: "FCOMMONCSV", name: "rows.csv", mimetype: "application/csv; charset=utf-8", mode: "hosted", is_external: false, size: 5 }, Buffer.from("a,b\r\n"), 200, { "content-type": "text/csv; charset=utf-8" });
      slack.post({ channelId: channel, ts, text: "common files", files: [yaml, code, csv] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const before = await rows(connectionId); const ownership = await edges(connectionId);
      const children = before.filter((row) => row.kind === "uploaded_file");
      expect(children).toHaveLength(3); expect(ownership).toHaveLength(3);
      for (const [fileId, content, extension] of [[yaml.id!, "café", "txt"], [code.id!, "print(42)", "txt"], [csv.id!, "a,b\r\n", "csv"]]) {
        const child = children.find((row) => row.source_object_id === slackFileAddress(fileId!))!;
        expect(child.path.endsWith(`.${extension}`)).toBe(true); expect(await download(fixture, child.path)).toBe(content);
      }
      const original = children.find((row) => row.source_object_id === slackFileAddress(yaml.id!))!;
      const malformed = slack.addFile({ ...yaml, id: yaml.id!, name: "renamed.yaml", mimetype: "application/yaml; charset=utf-8", size: 1 }, Buffer.from([0xff]), 200, { "content-type": "application/yaml; charset=utf-8" });
      slack.setMessageFiles(channel, ts, [malformed, code, csv]);
      await directly(fixture, connectionId);
      const refused = (await rows(connectionId)).find((row) => row.source_object_id === original.source_object_id)!;
      expect(refused).toMatchObject({ path: original.path, content_hash: original.content_hash, unretrievable_code: "refused_by_source" });
      expect(await edges(connectionId)).toEqual(ownership);
      expect(await download(fixture, original.path)).toBe("café");
      const recovered = slack.addFile({ ...yaml, id: yaml.id!, name: "recovered.yaml", mimetype: "application/yaml; charset=utf-8", size: 9 }, Buffer.from("recovered"), 200, { "content-type": "application/yaml; charset=utf-8" });
      slack.setMessageFiles(channel, ts, [recovered, code, csv]);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      const successful = await rows(connectionId); const child = successful.find((row) => row.source_object_id === original.source_object_id)!;
      expect(child.path).not.toBe(original.path); expect(await download(fixture, child.path)).toBe("recovered");
      const stamp = await flags(connectionId); const retainedEdges = await edges(connectionId);
      await evict(fixture);
      slack.addFile({ ...recovered, id: recovered.id!, name: "prepare-renamed.yaml" }, Buffer.from("recovered"), 200, { "content-type": "application/yaml; charset=utf-8" });
      await prepare(fixture, [child.path]);
      expect(await rows(connectionId)).toEqual(successful); expect(await flags(connectionId)).toEqual(stamp);
      expect(await edges(connectionId)).toEqual(retainedEdges); expect(await download(fixture, child.path)).toBe("recovered");
    }, 120_000);

    it("adopts old common-text signatures in recent reads while leaving frozen history and text-free parents quiet", async () => {
      conversion = books;
      const channel = "CCOMMONADOPT"; slack.addChannel({ id: channel, name: "common-adoption" });
      const recentTs = tsAt(daysBefore(2)), frozenTs = tsAt(daysBefore(20)), plainTs = tsAt(daysBefore(3));
      const recent = slack.addFile({ id: "FCOMMONRECENT", name: "notes.txt", mimetype: "text/plain", mode: "hosted", is_external: false, size: 4 }, Buffer.from("same"));
      const frozen = slack.addFile({ id: "FCOMMONFROZEN", name: "frozen.txt", mimetype: "text/plain", mode: "hosted", is_external: false, size: 4 }, Buffer.from("same"));
      slack.post({ channelId: channel, ts: recentTs, text: "recent", files: [recent] });
      slack.post({ channelId: channel, ts: frozenTs, text: "frozen", files: [frozen] });
      slack.post({ channelId: channel, ts: plainTs, text: "unaffected parent" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','7') where id=$1", [connectionId]);
      // Saved versions from the pre-common-processing read of this exact fixture.
      await schema.query("update manifest_files set source_version=$3 where connection_id=$1 and source_object_id=$2", [connectionId, slackFileAddress(recent.id!), "slack-files-v1:Fz4XlL9-P_JGewZHW-C9TZEBCqb0WHVerbxoZbv6u-g:document:lcubT4TO_xMsx6h12MGSv0mXAWqTnuZBQcH9YowOhzg"]);
      await schema.query("update manifest_files set source_version=$3 where connection_id=$1 and source_object_id=$2", [connectionId, `${channel}:${utcDate(daysBefore(2))}`, "slack-parents-v1:A6jGyEjRmCRqOAeNyHGboxA7QjKj2pft_fLoVBskKe8:t31qrZ0xmcemmDFWIXf6PzOzXbMgwGbEPinRtTgQIWI:ASe0bYIN02Fjv6--7qYOItOPGAk7W3tqMTqAgBMT_fo"]);
      const before = await rows(connectionId); const recentChild = before.find((row) => row.source_object_id === slackFileAddress(recent.id!))!;
      const recentParent = before.find((row) => row.source_object_id === `${channel}:${utcDate(daysBefore(2))}`)!;
      const mark = slack.downloads.length;
      await directly(fixture, connectionId);
      expect(slack.downloads.slice(mark).some((request) => request.path === `/${recent.id}`)).toBe(true);
      expect(slack.downloads.slice(mark).some((request) => request.path === `/${frozen.id}`)).toBe(false);
      const firstAdoption = await rows(connectionId);
      for (const row of before.filter((row) => row.source_object_id !== recentChild.source_object_id && row.source_object_id !== recentParent.source_object_id)) {
        expect(firstAdoption.find((candidate) => candidate.source_object_id === row.source_object_id && candidate.kind === row.kind)).toEqual(row);
      }
      const quietMark = slack.downloads.length;
      await directly(fixture, connectionId);
      expect(slack.downloads).toHaveLength(quietMark);
      const settled = await rows(connectionId);
      await directly(fixture, connectionId);
      expect(slack.downloads).toHaveLength(quietMark);
      expect(await rows(connectionId)).toEqual(settled);
    }, 120_000);

    it("publishes each rendered attachment with ownership before the next Source event", async () => {
      conversion = books;
      const channel = "C02ATOMIC";
      slack.addChannel({ id: channel, name: "atomic" });
      const ts = tsAt(daysBefore(2));
      slack.post({ channelId: channel, ts, text: "parent" });
      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix);
      slack.setMessageFiles(channel, ts, [file("F02ATOMIC", "atomic.pdf"), file("F02TABS", "atomic.xlsx")]);
      const extractor = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).extractor as CensusExtractor<SlackConfig, SlackRaw>;
      const original = extractor.fetchParent!;
      let observed = 0;
      const spy = vi.spyOn(extractor, "fetchParent").mockImplementation(async function* (...args) {
        for await (const event of original(...args)) {
          yield event;
          if (event.kind !== "entity") continue;
          const current = await rows(connectionId);
          const ownership = await edges(connectionId);
          for (const child of current.filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind))) {
            expect(ownership.some((edge) => edge.child === child.source_object_id && edge.kind === child.kind)).toBe(true);
            observed += 1;
          }
        }
      });
      try { await directly(fixture, connectionId); } finally { spy.mockRestore(); }
      expect(observed).toBeGreaterThan(0);
      expect((await rows(connectionId)).filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind))).toHaveLength(4);
    }, 120_000);

    it.each(["changed", "retired", "shared-child"] as const)("refuses late reused edges and new children after addressed Prepare %s the parent", async (mode) => {
      conversion = books;
      const channel = `C02RACE${mode}`;
      slack.addChannel({ id: channel, name: "race" });
      const ts = tsAt(daysBefore(2));
      const otherTs = tsAt(daysBefore(3));
      const shared = file(`F02SHARED${mode}`, "shared.pdf");
      slack.post({ channelId: channel, ts: otherTs, text: "surviving owner", files: [shared] });
      slack.post({ channelId: channel, ts, text: "old parent" });
      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const target = (await rows(connectionId)).find((row) => row.source_object_id === `${channel}:${utcDate(daysBefore(2))}`)!;
      const fresh = file(`F02NEW${mode}`, "new.pdf");
      slack.setMessageFiles(channel, ts, [shared, fresh]);
      const extractor = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).extractor as CensusExtractor<SlackConfig, SlackRaw>;
      const original = extractor.fetchParent!;
      let prepared = false;
      let newerHash: string | null | undefined;
      const spy = vi.spyOn(extractor, "fetchParent").mockImplementation(async function* (...args) {
        for await (const event of original(...args)) {
          yield event;
          if (prepared || args[2].sourceObjectId !== target.source_object_id || event.kind !== "entity") continue;
          prepared = true;
          if (mode === "retired") slack.deleteMessage(channel, ts);
          else if (mode === "changed") { slack.editMessage(channel, ts, "newer Prepare bytes"); slack.setMessageFiles(channel, ts, []); }
          else conversion = async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "newer shared Prepare bytes" }] });
          await evict(fixture);
          const preparedRow = mode === "shared-child" ? (await rows(connectionId)).find((row) => row.source_object_id === slackFileAddress(shared.id!))! : target;
          await prepare(fixture, [preparedRow.path]);
          newerHash = (await rows(connectionId)).find((row) => row.source_object_id === preparedRow.source_object_id)?.content_hash;
        }
      });
      try {
        await expect(directly(fixture, connectionId)).rejects.toThrow(/changed|stale/);
      } finally { spy.mockRestore(); }
      expect(prepared).toBe(true);
      const after = await rows(connectionId);
      expect(after.some((row) => row.source_object_id === slackFileAddress(fresh.id!))).toBe(false);
      expect((await edges(connectionId)).filter((edge) => edge.child === slackFileAddress(shared.id!))).toEqual([
        { parent: `${channel}:${utcDate(daysBefore(3))}`, child: slackFileAddress(shared.id!), kind: "uploaded_file" },
      ]);
      const checked = mode === "shared-child" ? after.find((row) => row.source_object_id === slackFileAddress(shared.id!)) : after.find((row) => row.source_object_id === target.source_object_id);
      expect(checked?.content_hash).toBe(newerHash);
      if (mode === "changed") expect(await download(fixture, target.path)).toContain("newer Prepare bytes");
      if (mode === "shared-child") expect(await download(fixture, checked!.path)).toContain("newer shared Prepare bytes");
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).some((row) => row.source_object_id === slackFileAddress(fresh.id!))).toBe(mode === "shared-child");
      if (mode === "shared-child") expect((await edges(connectionId)).filter((edge) => edge.child === slackFileAddress(shared.id!))).toHaveLength(2);
    }, 120_000);

    it("refuses a stale archive portion without checkpoint or cooldown changes and resumes through a fresh service", async () => {
      conversion = books;
      const channel = "C02ARCHIVERACE";
      slack.addChannel({ id: channel, name: "archive-race" });
      const ts = tsAt(daysBefore(50));
      const otherTs = tsAt(daysBefore(70));
      const shared = file("F02ARCHIVESHARED", "archive-shared.pdf");
      slack.post({ channelId: channel, ts: otherTs, text: "surviving frozen owner", files: [shared] });
      slack.post({ channelId: channel, ts, text: "original historical parent" });
      const fixture = await enrol();
      const connectionId = await connectForArchiveAttempt(fixture, [channel]);
      const build = () => new SlackArchiveService(api.app.get(DatabaseService), api.app.get(ConfigService),
        runtimeFrom(api.app, { ...quickLadder(), bounds: { firstPortionMs: 0, portionEveryMs: 0 } }),
        api.app.get(ReconciliationService), api.app.get(DeliveryBufferService));
      const archive = new SlackArchiveRepository(api.app.get(DatabaseService).db);
      const imported = await build().start(fixture.scope, connectionId, { origin: "rollout", at: new Date(NOW), fromDay: utcDate(daysBefore(70)), throughDay: utcDate(daysBefore(50)) });
      for (let slice = 0; slice < 5 && (await archive.operation(fixture.scope, connectionId, imported.id))?.lifecycle !== "completed"; slice++) {
        await build().readSlice(fixture.scope, connectionId, imported.id, new Date(NOW));
      }
      expect((await archive.operation(fixture.scope, connectionId, imported.id))?.lifecycle).toBe("completed");
      const parent = (await rows(connectionId)).find((row) => row.source_object_id === `${channel}:${utcDate(daysBefore(50))}`)!;
      const fresh = file("F02ARCHIVENEW", "archive-new.pdf");
      slack.setMessageFiles(channel, ts, [shared, fresh]);
      await withRefreshLongQueue(api.queuePrefix, (queue) => queue.pause());
      try {
        await pulse(fixture);
        const operation = await build().start(fixture.scope, connectionId, { origin: "manual", at: new Date(NOW), fromDay: utcDate(daysBefore(70)), throughDay: utcDate(daysBefore(50)) });
        const beforeScans = await archive.scans(fixture.scope, connectionId);
        const beforeManual = (await archive.state(fixture.scope, connectionId))!.lastManualAt;
        const beforeFlags = await flags(connectionId);
        const extractor = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).extractor as CensusExtractor<SlackConfig, SlackRaw>;
        const original = extractor.fetchParent!;
        let prepared = false;
        const spy = vi.spyOn(extractor, "fetchParent").mockImplementation(async function* (...args) {
          for await (const event of original(...args)) {
            yield event;
            if (prepared || args[2].sourceObjectId !== parent.source_object_id || event.kind !== "entity") continue;
            prepared = true;
            slack.editMessage(channel, ts, "newer historical Prepare"); slack.setMessageFiles(channel, ts, []);
            await evict(fixture); await prepare(fixture, [parent.path]);
          }
        });
        try { await expect(build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW))).rejects.toThrow("rows changed"); }
        finally { spy.mockRestore(); }
        expect(prepared).toBe(true);
        expect((await archive.operation(fixture.scope, connectionId, operation.id))?.lifecycle).toBe("interrupted");
        expect((await archive.progress(fixture.scope, operation.id))[0]?.settledFromDay).toBeNull();
        expect(await archive.scans(fixture.scope, connectionId)).toEqual(beforeScans);
        expect((await archive.state(fixture.scope, connectionId))!.lastManualAt).toEqual(beforeManual);
        expect(await flags(connectionId)).toEqual(beforeFlags);
        expect(await download(fixture, parent.path)).toContain("newer historical Prepare");
        expect((await rows(connectionId)).some((row) => row.source_object_id === slackFileAddress(fresh.id!))).toBe(false);
        expect((await edges(connectionId)).filter((edge) => edge.child === slackFileAddress(shared.id!))).toHaveLength(1);
        for (let slice = 0; slice < 5 && (await archive.operation(fixture.scope, connectionId, operation.id))?.lifecycle !== "completed"; slice++) {
          await build().readSlice(fixture.scope, connectionId, operation.id, new Date(NOW));
        }
        expect((await archive.operation(fixture.scope, connectionId, operation.id))?.lifecycle).toBe("completed");
        expect(await download(fixture, parent.path)).toContain("newer historical Prepare");
      } finally {
        await withRefreshLongQueue(api.queuePrefix, (queue) => queue.resume());
        await readsSettled(api.queuePrefix);
      }
    }, 120_000);

    it.each([false, true])("invalidates an earlier parent render when a later required render is path-deferred (concurrent Prepare: %s)", async (concurrentPrepare) => {
      conversion = books;
      const channel = `C02LATERRENDER${concurrentPrepare}`;
      slack.addChannel({ id: channel, name: "before" });
      const ts = tsAt(daysBefore(2));
      slack.post({ channelId: channel, ts, text: "parent" });
      const fixture = await enrol();
      const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix);
      slack.setMessageFiles(channel, ts, [file(`F02LATERRENDER${concurrentPrepare}`, "later.pdf")]);
      const plugin = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST);
      const extractor = plugin.extractor as CensusExtractor<SlackConfig, SlackRaw>;
      const original = extractor.fetchParent!;
      let injected = false;
      let visibleChild = false;
      const otherId = await aConnection(schema, fixture.scope);
      const spy = vi.spyOn(extractor, "fetchParent").mockImplementation(async function* (...args) {
        for await (const event of original(...args)) {
          if (injected && event.kind === "entity" && "channelName" in event.entity.raw) continue;
          yield event;
          if (event.kind !== "entity") continue;
          if (!injected && "channelName" in event.entity.raw) {
            injected = true;
            const later = { ...event.entity, raw: { ...event.entity.raw, channelName: "blocked" } };
            const path = [...api.app.get(Exporter).export(later, plugin.normalizer)][0]!.object.path;
            await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope,
              aCompletedFullEnumeration(otherId, [anObject({ sourceObjectId: "holder", path })]));
            yield { ...event, entity: later };
            if (concurrentPrepare) {
              slack.editMessage(channel, ts, "Prepare wins during path deferral");
              slack.setMessageFiles(channel, ts, []);
              const parent = (await rows(connectionId)).find((row) => row.kind === "slackDay")!;
              await evict(fixture);
              await prepare(fixture, [parent.path]);
              await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, aCompletedFullEnumeration(otherId, []));
            }
          }
          visibleChild ||= (await rows(connectionId)).some((row) => row.kind === "uploaded_file");
        }
      });
      try { await expect(directly(fixture, connectionId)).rejects.toThrow(); } finally { spy.mockRestore(); }
      expect(injected).toBe(true);
      expect(visibleChild).toBe(false);
      expect((await rows(connectionId)).some((row) => row.kind === "uploaded_file")).toBe(false);
      if (concurrentPrepare) expect(await download(fixture, (await rows(connectionId)).find((row) => row.kind === "slackDay")!.path)).toContain("Prepare wins during path deferral");
    }, 120_000);

    it.each([["null", "portioned"], ["unknown", "final-only"]] as const)("keeps old ownership plus derived additions under %s discovery with %s landing", async (discovery, landing) => {
      conversion = books;
      const channel = `C02PARTIAL${discovery}${landing}`;
      slack.addChannel({ id: channel, name: "partial" });
      const ts = tsAt(daysBefore(2));
      const old = file(`F02OLD${discovery}${landing}`, "old.pdf");
      const added = file(`F02ADD${discovery}${landing}`, "added.pdf");
      slack.post({ channelId: channel, ts, text: "partial parent", files: [old] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      slack.setMessageFiles(channel, ts, [added]);
      const extractor = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).extractor as CensusExtractor<SlackConfig, SlackRaw>;
      const original = extractor.fetchParent!;
      const spy = vi.spyOn(extractor, "fetchParent").mockImplementation(async function* (...args) {
        for await (const event of original(...args)) {
          if (event.kind === "membership") continue;
          if (event.kind === "complete") {
            if (discovery === "unknown") yield { kind: "awaiting", discoveryUnknown: true };
            yield { ...event, settlement: null };
          } else yield event;
        }
      });
      try {
        if (landing === "portioned") await directly(fixture, connectionId);
        else await boundedRead(fixture, connectionId, utcDate(daysBefore(365)));
      } finally { spy.mockRestore(); }
      expect((await rows(connectionId)).filter((row) => row.kind === "uploaded_file").map((row) => row.source_object_id).sort()).toEqual([slackFileAddress(old.id!), slackFileAddress(added.id!)].sort());
      expect((await edges(connectionId)).map((edge) => edge.child).sort()).toEqual([slackFileAddress(old.id!), slackFileAddress(added.id!)].sort());
      expect((await rows(connectionId)).find((row) => row.kind === "slackDay")?.source_version).toBeNull();
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "uploaded_file").map((row) => row.source_object_id)).toEqual([slackFileAddress(added.id!)]);
    }, 120_000);

    it.each(["portioned", "final-only"] as const)("withholds an interrupted child-first attachment until its parent render exists (%s)", async (landing) => {
      conversion = books;
      const channel = `C02CHILDFIRST${landing}`;
      slack.addChannel({ id: channel, name: "child-first" });
      const ts = tsAt(daysBefore(2));
      slack.post({ channelId: channel, ts, text: "required parent" });
      const fixture = await enrol(); const connectionId = await connectForArchiveAttempt(fixture, [channel]);
      await schema.query("delete from manifest_files where connection_id=$1", [connectionId]);
      const attachment = file(`F02CHILDFIRST${landing}`, "first.pdf");
      slack.setMessageFiles(channel, ts, [attachment]);
      const extractor = api.app.get(SourceRegistry).require(SLACK_UNDER_TEST).extractor as CensusExtractor<SlackConfig, SlackRaw>;
      const original = extractor.fetchParent!;
      const spy = vi.spyOn(extractor, "fetchParent").mockImplementation(async function* (...args) {
        for await (const event of original(...args)) {
          if (event.kind === "entity" && "channelName" in event.entity.raw) continue;
          yield event;
        }
      });
      const reconciliation = api.app.get(ReconciliationService);
      const connection = (await new ConnectionsRepository(schema.db).findById(fixture.scope, connectionId))!;
      const buffer = api.app.get(DeliveryBufferService);
      try {
        const outcome = await runtimeFrom(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes: 1, firstPortionMs: 0, portionEveryMs: 0 } }).read(fixture.scope, {
          connectionId, boundedPolicy: { archiveFloor: utcDate(daysBefore(365)), nowMs: NOW },
          store: async (exported) => { if (exported.content !== undefined && exported.object.contentHash !== undefined) await buffer.store(fixture.scope, exported.object.contentHash, exported.content); },
          ...(landing === "final-only" ? {} : { landPortion: async (objects, memberships, guard) => {
            await reconciliation.reconcilePortion(fixture.scope, connectionId, objects, connection.connectedAt, memberships, guard);
            return true;
          } }),
        });
        expect(outcome.bodyFetchTruncated).toBe(true);
        expect((await manifestNow(fixture)).items).toEqual([]);
        await reconciliation.reconcile(fixture.scope, outcome.enumeration, connection.connectedAt, undefined, undefined, outcome.landingGuard);
        expect((await manifestNow(fixture)).items).toEqual([]);
        expect(await edges(connectionId)).toEqual([]);
      } finally { spy.mockRestore(); }
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
      expect((await edges(connectionId)).filter((edge) => edge.child === slackFileAddress(attachment.id!))).toHaveLength(1);
    }, 120_000);

    it("bounded retirement projects shared multi-tab ownership across frozen, refreshed and expired roots", async () => {
      conversion = books;
      const frozenChannel = "C-BOUNDED-FROZEN";
      const recentChannel = "C-BOUNDED-ACTIVE";
      slack.addChannel({ id: frozenChannel, name: "frozen" });
      slack.addChannel({ id: recentChannel, name: "active" });
      const book = file("F-BOUNDED-BOOK", "shared.xlsx");
      const oldRoot = tsAt(daysBefore(20));
      const frozenRoot = tsAt(daysBefore(5));
      const recentRoot = tsAt(daysBefore(0));
      slack.post({ channelId: frozenChannel, ts: oldRoot, text: "expired root", files: [book] });
      slack.post({ channelId: frozenChannel, ts: tsAt(daysBefore(0, 10)), threadTs: oldRoot, text: "late reply", files: [book] });
      slack.post({ channelId: frozenChannel, ts: frozenRoot, text: "floor included", files: [book] });
      slack.post({ channelId: recentChannel, ts: recentRoot, text: "recent owner", files: [book] });
      const fixture = await enrol();
      const connectionId = await connect(fixture, [frozenChannel, recentChannel]);
      await pulse(fixture); await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const before = await rows(connectionId);
      expect(before.filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(3);
      await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','1') where id=$1", [connectionId]);
      await schema.query("update manifest_files set source_version=null where connection_id=$1 and source_object_id in ($2,$3)", [connectionId, `${frozenChannel}:${utcDate(daysBefore(20))}`, `${frozenChannel}:${oldRoot}`]);
      const mark = slack.requests.length;
      const downloads = slack.downloads.length;
      await boundedRead(fixture, connectionId, utcDate(daysBefore(5)));
      const retained = await rows(connectionId);
      expect(retained.some((row) => row.source_object_id === `${frozenChannel}:${utcDate(daysBefore(20))}`)).toBe(false);
      expect(retained.some((row) => row.source_object_id === `${frozenChannel}:${oldRoot}`)).toBe(false);
      expect(retained.find((row) => row.source_object_id === `${frozenChannel}:${utcDate(daysBefore(5))}`)).toEqual(before.find((row) => row.source_object_id === `${frozenChannel}:${utcDate(daysBefore(5))}`));
      expect(retained.filter((row) => row.kind === "spreadsheet_tab")).toEqual(before.filter((row) => row.kind === "spreadsheet_tab"));
      expect(requestsSince(mark).filter((request) => request.includes("conversations.replies"))).toEqual([]);
      expect(slack.downloads.length).toBe(downloads);
      slack.setMessageFiles(recentChannel, recentRoot, []);
      await boundedRead(fixture, connectionId, utcDate(daysBefore(5)));
      expect((await rows(connectionId)).filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(3);
      await schema.query("update connections set config=jsonb_set(config,'{selection}',$2::jsonb) where id=$1", [connectionId, JSON.stringify([recentChannel])]);
      await boundedRead(fixture, connectionId, utcDate(daysBefore(5)));
      expect((await rows(connectionId)).map((row) => row.kind)).toEqual(["slackDay"]);
      slack.deleteMessage(recentChannel, recentRoot);
      const empty = await boundedRead(fixture, connectionId, utcDate(daysBefore(5)));
      expect(empty.applied.reconciled).toBe(true);
      expect((await manifestNow(fixture)).items).toEqual([]);
    }, 120_000);

    it("preserves valid TXT/MD bytes and suffixes and decodes declared text through cold Prepare without Converter", async () => {
      conversion = async () => { throw new Error("Text attachments must not use Converter"); };
      const texts = [
        { name: "plain.txt", mimetype: "text/plain; charset=windows-1251", bytes: Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 13, 10]), expected: Buffer.from("Привет\r\n") },
        { name: "notes.md", mimetype: "text/markdown", bytes: Buffer.from("\ufeff# Привет\r\n\r\n- пункт\r\n") },
        { name: "empty.txt", mimetype: "application/octet-stream", bytes: Buffer.alloc(0) },
      ];
      const channel = "CTEXT"; slack.addChannel({ id: channel, name: "text" });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(2, 9, 0, 0)), text: "files", files: texts.map((text, index) =>
        slack.addFile({ id: `FTEXT${index}`, name: text.name, mimetype: text.mimetype, mode: "hosted", is_external: false, size: text.bytes.length }, text.bytes)) });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const before = await rows(connectionId); const children = before.filter((row) => row.kind === "uploaded_file");
      expect(children).toHaveLength(texts.length);
      expect((await edges(connectionId)).length).toBe(texts.length);
      const check = async () => {
        for (const text of texts) {
          const [stem, ext] = text.name.split(".");
          const row = children.find((child) => child.path.split("/").at(-1)!.startsWith(`${stem}__`))!;
          expect(row.path.endsWith(`.${ext}`)).toBe(true);
          const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(row.path)}`);
          expect(response.status).toBe(200);
          expect(Buffer.from(await response.arrayBuffer())).toEqual(text.expected ?? text.bytes);
        }
      };
      await check();
      await evict(fixture); await prepare(fixture, children.map((row) => row.path)); await check();
      expect(await rows(connectionId)).toEqual(before);
    }, 120_000);

    it("cold queued Prepare restores unchanged parent hashes and exact document/CSV download bytes after expiry", async () => {
      const keys = ["", "\ufeff\u0000\"\n", "Ж".repeat(512)];
      conversion = async (name) => ({ kind: "converted", artifacts: name.endsWith(".xlsx") ?
        keys.map((key, index) => ({ key, title: `Tab ${index}`, ext: "csv", text: `key,value\r\n${index},exact\r\n` })) :
        [{ key: "", title: "", ext: "md", text: "# Fresh document" }] });
      const channel = "C06COLD"; slack.addChannel({ id: channel, name: "cold" });
      const root = tsAt(daysBefore(2, 9, 0, 0)); const reply = tsAt(daysBefore(2, 10, 0, 0));
      const doc = file("F06COLD-DOC", "duplicate.pdf"); const other = file("F06COLD-OTHER", "duplicate.pdf"); const book = file("F06COLD-BOOK", "cold.xlsx");
      slack.post({ channelId: channel, ts: root, text: "current root", files: [doc, other, book] });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "current reply", files: [book] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const before = await rows(connectionId); expect(before).toHaveLength(7); expect(before.every((row) => row.source_version !== null)).toBe(true);
      const ownership = await edges(connectionId); const beforeCursor = await cursor(connectionId); const beforeFlags = await flags(connectionId);
      const children = before.filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind));
      expect(children.filter((row) => row.kind === "uploaded_file")).toHaveLength(2);
      const parents = before.filter((row) => ["slackDay", "slackThread"].includes(row.kind));
      await evict(fixture);
      for (const row of before) expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(row.path)}`)).status).toBe(503);
      conversionNames.length = 0; const mark = slack.downloads.length; slack.requests.length = 0;
      for (const parent of parents) {
        await prepare(fixture, [parent.path]);
        expect(conversionNames).toEqual([]); expect(slack.downloads.length).toBe(mark);
        const parentDownload = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(parent.path)}`);
        expect(parentDownload.status).toBe(200);
        const parentBytes = Buffer.from(await parentDownload.arrayBuffer());
        expect(createHash("sha256").update(parentBytes).digest("hex")).toBe(parent.content_hash);
        expect(parentBytes.toString()).not.toContain("waiting");
        for (const child of children) expect(parentBytes.toString()).toContain(child.path.split("/").at(-1));
      }
      await prepare(fixture, children.map((row) => row.path));
      for (const child of children) {
        const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(child.path)}`);
        expect(response.status).toBe(200);
        expect(createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex")).toBe(child.content_hash);
      }
      expect(slack.requests.filter((request) => request.startsWith("files.info"))).toHaveLength(children.length);
      expect(await rows(connectionId)).toEqual(before); expect(await edges(connectionId)).toEqual(ownership); expect(await cursor(connectionId)).toBe(beforeCursor); expect(await flags(connectionId)).toEqual(beforeFlags);
    }, 120_000);

    it("cold queued Prepare retires proven missing historical parents and only their final orphan", async () => {
      conversion = books;
      const channel = "CEXACTGONE"; slack.addChannel({ id: channel, name: "historical-gone" });
      const root = tsAt(daysBefore(2)); const reply = tsAt(daysBefore(2, 11)); const later = tsAt(daysBefore(1));
      const doc = file("FEXACTGONE", "shared.pdf");
      slack.post({ channelId: channel, ts: root, text: "old root", files: [doc] });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "old reply", files: [doc] });
      slack.post({ channelId: channel, ts: later, text: "another owner", files: [doc] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const before = await rows(connectionId); const child = before.find((row) => row.kind === "uploaded_file")!;
      const day = before.find((row) => row.kind === "slackDay" && row.source_object_id.endsWith(utcDate(daysBefore(2))))!;
      const thread = before.find((row) => row.kind === "slackThread")!;
      const other = before.find((row) => row.kind === "slackDay" && row !== day)!;
      expect(await edges(connectionId)).toHaveLength(3);
      const stamps = await flags(connectionId);
      const originalClock = clockMs; clockMs += 40 * ONE_DAY_MS;
      try {
        await evict(fixture);
        // Frozen files still use their exact addresses after ordinary history no longer covers them.
        await prepare(fixture, [child.path]);
        expect(await download(fixture, child.path)).toBe("# Converted document");
        slack.deleteMessage(channel, root); slack.deleteMessage(channel, reply);
        await prepare(fixture, [day.path, thread.path]);
        const remaining = await manifestNow(fixture);
        expect(remaining.items.map((row) => row.path)).toEqual(expect.arrayContaining([other.path, child.path]));
        expect(remaining.items.map((row) => row.path)).not.toEqual(expect.arrayContaining([day.path, thread.path]));
        expect(await edges(connectionId)).toHaveLength(1);
        const gone = await fixture.client.post("/api/device/prepare", { paths: [day.path, thread.path] });
        expect(await gone.json()).toMatchObject({ results: [
          { path: day.path, outcome: "gone" }, { path: thread.path, outcome: "gone" },
        ] });
        slack.deleteMessage(channel, later);
        await prepare(fixture, [other.path]);
        expect((await manifestNow(fixture)).items).toEqual([]);
        expect(await rows(connectionId)).toEqual([]);
        expect(await flags(connectionId)).toEqual(stamps);
      } finally { clockMs = originalClock; }
    }, 120_000);

    it("cold queued parent Prepare preserves partial, ambiguous and malformed discoveries", async () => {
      const channel = "CEXACTUNKNOWN"; slack.addChannel({ id: channel, name: "unknown-history" });
      const root = tsAt(daysBefore(3)); const reply = tsAt(daysBefore(3, 11));
      slack.post({ channelId: channel, ts: root, text: "keep the root" });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "keep the reply" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const before = await rows(connectionId); const stamps = await flags(connectionId);
      const parents = before.filter((row) => ["slackDay", "slackThread"].includes(row.kind));
      await evict(fixture);
      for (const shape of ["partial", "malformed", "ambiguous", "refused", "thread_refusal"] as const) {
        for (const method of ["conversations.history", "conversations.replies"]) {
          slack.rewriteResponse(method, (body, params) => params.get("channel") !== channel ? body :
            shape === "thread_refusal" ? method === "conversations.replies" ? { ok: false, error: "thread_not_found" } : body :
            shape === "partial" ? { ok: true, messages: [], has_more: true, response_metadata: { next_cursor: "" } } :
            shape === "malformed" ? { ok: true, messages: [], has_more: true, response_metadata: { next_cursor: { bad: true } } } :
            { ok: false, error: shape === "ambiguous" ? "channel_not_found" : "access_denied" });
        }
        try {
          await prepare(fixture, parents.map((row) => row.path));
          expect((await manifestNow(fixture)).items.map((row) => row.path)).toEqual(expect.arrayContaining(parents.map((row) => row.path)));
          expect(await rows(connectionId)).toEqual(before);
          expect(await flags(connectionId)).toEqual(stamps);
        } finally { slack.rewriteResponse("conversations.history"); slack.rewriteResponse("conversations.replies"); }
      }
    }, 120_000);

    it("cold queued parent Prepare cannot delete a newer render or resurrect a retired parent", async () => {
      for (const race of ["newer", "retired", "configuration"] as const) {
        const channel = `CEXACTRACE-${race}`; slack.addChannel({ id: channel, name: `exact-${race}` });
        const root = tsAt(daysBefore(4));
        slack.post({ channelId: channel, ts: root, text: "original bytes" });
        const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
        await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
        const parent = (await manifestNow(fixture)).items.find((row) => row.kind === "slackDay")!;
        await evict(fixture); slack.deleteMessage(channel, root);
        let raced = false;
        slack.rewriteResponse("conversations.history", async (body, params) => {
          if (params.get("channel") !== channel || raced) return body;
          raced = true; slack.rewriteResponse("conversations.history");
          if (race === "newer") slack.post({ channelId: channel, ts: root, text: "newer provider bytes" });
          if (race === "configuration") await schema.query("update connections set config=jsonb_set(config,'{horizonDays}','1') where id=$1", [connectionId]);
          else await directly(fixture, connectionId);
          return body;
        });
        try {
          await prepare(fixture, [parent.path]);
          expect(raced).toBe(true);
          const current = await manifestNow(fixture);
          if (race === "newer") {
            expect(current.items.find((row) => row.path === parent.path)?.content_hash).not.toBe(parent.content_hash);
            expect(await download(fixture, parent.path)).toContain("newer provider bytes");
          } else if (race === "configuration") {
            expect(current.items.find((row) => row.path === parent.path)?.content_hash).toBe(parent.content_hash);
          } else {
            expect(current.items).toEqual([]);
            const gone = await fixture.client.post("/api/device/prepare", { paths: [parent.path] });
            expect(await gone.json()).toMatchObject({ results: [{ path: parent.path, outcome: "gone" }] });
          }
        } finally { slack.rewriteResponse("conversations.history"); }
      }
    }, 120_000);

    it("keeps NULL and changed parent references waiting, and preserves child identity on cold CDN refusal and missing key", async () => {
      conversion = books;
      const channel = "C06REFUSE"; slack.addChannel({ id: channel, name: "cold-refusal" });
      const root = tsAt(daysBefore(3, 9, 0, 0)); const reply = tsAt(daysBefore(3, 10, 0, 0));
      const doc = file("F06REFUSE-DOC", "original.pdf"); const book = file("F06REFUSE-BOOK", "original.xlsx");
      slack.post({ channelId: channel, ts: root, text: "root", files: [doc, book] });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "reply" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const initial = await rows(connectionId); const ownership = await edges(connectionId);
      const parent = initial.find((row) => row.kind === "slackThread")!;
      const document = initial.find((row) => row.kind === "uploaded_file")!;
      const sheet = initial.find((row) => row.kind === "spreadsheet_tab")!;
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and source_object_id=$2 and kind=$3", [connectionId, parent.source_object_id, parent.kind]);
      const beforeFlags = await flags(connectionId);
      await evict(fixture); conversionNames.length = 0;
      await prepare(fixture, [parent.path]);
      expect(await download(fixture, parent.path)).toContain("waiting"); expect(conversionNames).toEqual([]);
      // Current message references, not stored ownership, decide what a cold parent names.
      slack.setMessageFiles(channel, root, [doc]);
      await evict(fixture); await prepare(fixture, [parent.path]);
      const current = await download(fixture, parent.path);
      expect(current).toContain(document.path.split("/").at(-1)); expect(current).not.toContain(sheet.path.split("/").at(-1));
      slack.addFile({ ...doc, name: "renamed.pdf" } as typeof doc & { id: string }, Buffer.from("abc"), 403);
      conversion = async (name) => name.endsWith(".xlsx") ? { kind: "converted", artifacts: [] } : books(name);
      await evict(fixture);
      await prepare(fixture, [document.path, sheet.path]);
      const refused = await rows(connectionId);
      for (const old of [document, sheet]) expect(refused.find((row) => row.source_object_id === old.source_object_id && row.kind === old.kind)).toMatchObject({
        path: old.path, kind: old.kind, content_hash: old.content_hash, source_version: old.source_version,
      });
      expect(refused.find((row) => row.source_object_id === document.source_object_id)?.unretrievable_code).not.toBeNull();
      expect(refused.find((row) => row.source_object_id === sheet.source_object_id)?.unretrievable_code).not.toBeNull();
      expect(await edges(connectionId)).toEqual(ownership); expect(await flags(connectionId)).toEqual(beforeFlags);
    }, 120_000);

    it("refuses wrong-kind and stale cold file addresses without changing stored paths, hashes, versions or edges", async () => {
      conversion = books;
      const channel = "C06ADDRESS"; slack.addChannel({ id: channel, name: "address" });
      const root = tsAt(daysBefore(6, 9, 0, 0));
      let doc = file("F06ADDRESS", "address.pdf"); slack.post({ channelId: channel, ts: root, text: "address", files: [doc] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      for (const phase of ["wrong-kind", "stale"] as const) {
        const child = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
        const ownership = await edges(connectionId); const beforeFlags = await flags(connectionId);
        await evict(fixture); conversionNames.length = 0; const marker = slack.downloads.length;
        if (phase === "wrong-kind") file("F06ADDRESS", "address.xlsx");
        else slack.rewriteResponse("files.info", (body, params) => params.get("file") === doc.id ? { ok: false, error: "file_not_found" } : body);
        try {
          await prepare(fixture, [child.path]);
          expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toMatchObject({ path: child.path,
            content_hash: child.content_hash, source_version: child.source_version, kind: child.kind });
          expect(conversionNames).toEqual([]); expect(slack.downloads.length).toBe(marker);
          expect(await edges(connectionId)).toEqual(ownership); expect(await flags(connectionId)).toEqual(beforeFlags);
        } finally { slack.rewriteResponse("files.info"); }
        if (phase === "wrong-kind") {
          doc = file("F06ADDRESS", "recovered.pdf"); slack.setMessageFiles(channel, root, [doc]);
          await directly(fixture, connectionId); await directly(fixture, connectionId);
        }
      }
    }, 120_000);

    it("keeps the configured Slack plugin on refresh-long and floors subsequent passes using its measured duration", async () => {
      const channel = "C06LANE"; slack.addChannel({ id: channel, name: "lane" });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(2, 9, 0, 0)), text: "long lane" });
      const fixture = await enrol(); let connectionId: string;
      await withRefreshLongQueue(api.queuePrefix, (queue) => queue.pause());
      try {
        connectionId = await connect(fixture, [channel]);
        const jobs = await withRefreshLongQueue(api.queuePrefix, (queue) => queue.getJobs(["waiting", "prioritized"]));
        expect(jobs.some((job) => "connectionId" in job.data && job.data.connectionId === connectionId)).toBe(true);
        const ordinary = await withRefreshQueue(api.queuePrefix, (queue) => queue.getJobs(["waiting", "active", "prioritized"]));
        expect(ordinary.some((job) => "connectionId" in job.data && job.data.connectionId === connectionId)).toBe(false);
      } finally { await withRefreshLongQueue(api.queuePrefix, (queue) => queue.resume()); }
      await readsSettled(api.queuePrefix);
      const measured = (await schema.query<{ last_pass_ms: number; last_read_at: Date }>("select last_pass_ms,last_read_at from connections where id=$1", [connectionId!])).rows[0]!;
      expect(measured.last_pass_ms).toBeGreaterThan(0);
      const interval = Math.max(900_000, 20 * measured.last_pass_ms);
      const before = new Date(measured.last_read_at.getTime() + interval - 1);
      const due = new Date(before.getTime() + 1);
      const pulses = api.app.get(PulseService); const refresh = api.app.get(RefreshService);
      await pulses.pulse(fixture.scope, { manifestVersion: null }, before); await readsSettled(api.queuePrefix);
      expect(await refresh.plan(fixture.scope, before)).toMatchObject({ kind: "due", due: [], long: [], floored: [connectionId!] });
      expect(await refresh.plan(fixture.scope, due)).toMatchObject({ kind: "due", due: [connectionId!], long: [connectionId!] });
      process.stdout.write(`Slack06 configured cadence ${JSON.stringify({ measuredPassMs: measured.last_pass_ms, floorMs: 900_000, passMultiple: 20, intervalMs: interval })}\n`);
    }, 120_000);

    it("bounds a hostile 117MiB thread while preserving old bytes and completing late attachment discovery", async () => {
      const beforeFixture = process.memoryUsage();
      conversion = books;
      const channel = "C06HOSTILE"; slack.addChannel({ id: channel, name: "hostile" });
      const root = tsAt(daysBefore(2, 9, 0, 0));
      slack.post({ channelId: channel, ts: root, text: "old small root" });
      slack.post({ channelId: channel, ts: `${Number(root) + 1}.000000`, threadTs: root, text: "old small reply" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const old = (await rows(connectionId)).find((row) => row.kind === "slackThread")!;
      const oldBytes = await download(fixture, old.path);
      const late = file("F06HOSTILE-LATE", "late.pdf");
      const text = "x".repeat(100 * 1024);
      for (let index = 2; index < 1200; index++) slack.post({ channelId: channel, ts: `${Number(root) + index}.000000`, threadTs: root,
        text, ...(index === 1199 ? { files: [late] } : {}) });
      const cap = slack.historyPageSize; slack.historyPageSize = 100;
      const baseline = process.memoryUsage(); const peak = { ...baseline }; let samples = 0;
      const sample = () => {
        const value = process.memoryUsage(); samples++;
        for (const key of Object.keys(peak) as (keyof typeof peak)[]) peak[key] = Math.max(peak[key], value[key]);
      };
      const timer = setInterval(sample, 25); const started = performance.now();
      try { await directly(fixture, connectionId); sample(); } finally { clearInterval(timer); slack.historyPageSize = cap; }
      const after = await rows(connectionId);
      expect(after.find((row) => row.source_object_id === old.source_object_id && row.kind === old.kind)).toMatchObject({
        path: old.path, content_hash: old.content_hash, unretrievable_code: "too_large",
      });
      expect(await download(fixture, old.path)).toBe(oldBytes);
      const child = after.find((row) => row.kind === "uploaded_file")!;
      expect(child.content_hash).not.toBeNull(); expect(await download(fixture, child.path)).toContain("Converted document");
      expect(await edges(connectionId)).toContainEqual({ parent: old.source_object_id, child: child.source_object_id, kind: child.kind });
      process.stdout.write(`Slack06 hostile aggregate ${JSON.stringify({ messages: 1200, textBytes: 1198 * text.length, pageSize: 100,
        sourceTextLimitBytes: 8 * 1024 * 1024, oldHash: old.content_hash, lateChild: child.source_object_id,
        wallMs: performance.now() - started, beforeFixture, baseline, peak, samples,
        sampling: "same-process Fake/API/DB harness included; 25ms timer; no forced GC; transient peaks between samples may be missed" })}\n`);
    }, 120_000);

    it("withholds retirement for unresolved stubs, conflicts and partial pagination, then retries known content without losing ownership", async () => {
      conversion = books;
      const channel = "C06UNCERTAIN"; slack.addChannel({ id: channel, name: "uncertain" });
      const root = tsAt(daysBefore(5, 9, 0, 0)); const reply = tsAt(daysBefore(5, 10, 0, 0));
      const doc = file("F06UNCERTAIN", "known.pdf");
      slack.post({ channelId: channel, ts: root, text: "root", files: [doc] });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "reply", files: [doc] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const before = await rows(connectionId); const ownership = await edges(connectionId);
      const child = before.find((row) => row.kind === "uploaded_file")!;
      for (const phase of ["stub", "conflict", "partial"] as const) {
        await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind in ('slackDay','slackThread')", [connectionId]);
        const marker = slack.downloads.length;
        if (phase === "partial") slack.rewriteResponse("conversations.replies", (body, params) => params.get("channel") === channel ? { ...body, has_more: true, response_metadata: {} } : body);
        else {
          slack.setMessageFiles(channel, root, phase === "stub" ? [{ id: doc.id, file_access: "check_file_info" }] : [doc]);
          slack.setMessageFiles(channel, reply, phase === "stub" ? [{ id: doc.id, file_access: "check_file_info" }] : [{ ...doc, name: "conflicting.pdf" }]);
          slack.rewriteResponse("files.info", (body, params) => params.get("file") === doc.id ? { ok: false, error: "file_not_found" } : body);
        }
        try {
          await directly(fixture, connectionId);
          expect((await rows(connectionId)).find((row) => row.kind === child.kind)).toEqual(child);
          expect(await edges(connectionId)).toEqual(ownership);
          expect((await rows(connectionId)).find((row) => row.kind === "slackThread")?.source_version).toBeNull();
          expect(slack.downloads.length).toBe(marker);
        } finally { slack.rewriteResponse("files.info"); slack.rewriteResponse("conversations.replies"); }
        slack.setMessageFiles(channel, root, [doc]); slack.setMessageFiles(channel, reply, [doc]);
        await directly(fixture, connectionId); await directly(fixture, connectionId);
      }
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1", [connectionId]);
      slack.addFile({ ...doc } as typeof doc & { id: string }, Buffer.from("abc"), 503);
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toMatchObject({ path: child.path, content_hash: child.content_hash, source_version: null });
      expect(await edges(connectionId)).toEqual(ownership);
      expect((await rows(connectionId)).find((row) => row.kind === "slackThread")?.source_version).toBeNull();
      file("F06UNCERTAIN", "known.pdf");
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      const recovered = await rows(connectionId); const mark = conversionNames.length;
      expect(recovered.every((row) => row.source_version !== null)).toBe(true);
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(recovered); expect(await edges(connectionId)).toEqual(ownership); expect(conversionNames.length).toBe(mark);
    }, 120_000);

    it("does not certify a census/body metadata race and discovers broadcast files whose root is outside the horizon", async () => {
      conversion = books;
      const channel = "C06RACE"; slack.addChannel({ id: channel, name: "race" });
      const root = tsAt(daysBefore(40, 9, 0, 0)); const reply = tsAt(daysBefore(2, 10, 0, 0));
      const doc = file("F06RACE", "before.pdf");
      slack.post({ channelId: channel, ts: root, text: "outside window" });
      slack.post({ channelId: channel, ts: reply, threadTs: root, broadcast: true, text: "in-window broadcast", files: [doc, doc] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const outside = await rows(connectionId); const child = outside.find((row) => row.kind === "uploaded_file")!;
      expect(outside.filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
      expect(await edges(connectionId)).toHaveLength(1);
      expect(outside.some((row) => row.kind === "slackThread")).toBe(false);
      expect(await download(fixture, outside.find((row) => row.kind === "slackDay")!.path)).toContain("in-window broadcast");
      expect(slack.requests.filter((request) => request.startsWith("conversations.replies") && request.includes(`channel=${channel}`))).toEqual([]);
      const inWindow = tsAt(daysBefore(2, 9, 0, 0)); const inReply = tsAt(daysBefore(2, 11, 0, 0));
      slack.post({ channelId: channel, ts: inWindow, text: "inside root", files: [doc] });
      slack.post({ channelId: channel, ts: inReply, threadTs: inWindow, text: "inside reply", files: [doc] });
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      const archivedThread = (await rows(connectionId)).find((row) => row.source_object_id === `${channel}:${root}`)!;
      // The native one-time import may already have retained the old root. Reset only the current
      // parent under test; ordinary recent reads must not repair a frozen NULL-version parent.
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind='slackThread' and source_object_id=$2", [connectionId, `${channel}:${inWindow}`]);
      let calls = 0;
      slack.rewriteResponse("conversations.replies", (body, params) => {
        if (params.get("channel") !== channel || ++calls !== 2) return body;
        const changed = file("F06RACE", "after.pdf"); slack.setMessageFiles(channel, inReply, [changed]);
        return { ...body, messages: (body.messages as Record<string, unknown>[]).map((message) => message.ts === inReply ? { ...message, files: [changed] } : message) };
      });
      try { await directly(fixture, connectionId); } finally { slack.rewriteResponse("conversations.replies"); }
      expect((await rows(connectionId)).find((row) => row.source_object_id === `${channel}:${inWindow}`)?.source_version).toBeNull();
      const changed = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      expect(changed.source_object_id).toBe(child.source_object_id); expect(changed.path).not.toBe(child.path);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      const settled = await rows(connectionId);
      expect(settled.every((row) => row.source_version !== null)).toBe(true);
      expect(settled.find((row) => row.source_object_id === archivedThread.source_object_id)).toEqual(archivedThread);
      expect(await edges(connectionId)).toHaveLength(3);
    }, 120_000);

    it("backfills quiet reply files, shares one family across channels, restores child NULL and reaches a stable fixed point", async () => {
      conversion = books;
      const channel = "C14FILES"; const other = "C14OTHER";
      slack.addChannel({ id: channel, name: "files" }); slack.addChannel({ id: other, name: "other" });
      const root = tsAt(daysBefore(15, 9, 0, 0)); const reply = tsAt(daysBefore(15, 10, 0, 0));
      const doc = file("F14DOC", "hostile / report.pdf"); const book = file("F14BOOK", "book.xlsx");
      slack.post({ channelId: channel, ts: root, text: "old root", files: [doc] });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "old reply", files: [doc, doc, book] });
      const share = tsAt(daysBefore(2, 10, 0, 0));
      slack.post({ channelId: other, ts: share, text: "same file", files: [doc] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel, other]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId); await directly(fixture, connectionId);
      const first = await rows(connectionId);
      expect(first.filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
      expect(first.filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(3);
      expect(first.every((row) => row.source_version !== null)).toBe(true);
      const ownership = await edges(connectionId);
      expect(ownership.filter((edge) => edge.child === slackFileAddress(doc.id!))).toEqual([
        { parent: `${other}:2026-03-03`, child: slackFileAddress(doc.id!), kind: "uploaded_file" },
        { parent: `${channel}:${root}`, child: slackFileAddress(doc.id!), kind: "uploaded_file" },
        { parent: `${channel}:2026-02-18`, child: slackFileAddress(doc.id!), kind: "uploaded_file" },
      ].sort((a, b) => a.parent.localeCompare(b.parent)));
      const thread = first.find((row) => row.kind === "slackThread")!;
      const threadBytes = await download(fixture, thread.path);
      for (const child of first.filter((row) => ["uploaded_file", "spreadsheet_tab"].includes(row.kind))) {
        expect(threadBytes).toContain(child.path.split("/").at(-1));
        expect(createHash("sha256").update(await download(fixture, child.path)).digest("hex")).toBe(child.content_hash);
      }
      const marker = conversionNames.length;
      const rotated = { ...doc, url_private_download: doc.url_private_download + "?ttl=changed" };
      slack.setMessageFiles(channel, root, [rotated]); slack.setMessageFiles(channel, reply, [rotated, rotated, book]); slack.setMessageFiles(other, share, [rotated]);
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(first); expect(conversionNames.length).toBe(marker);
      const resetChild = first.find((row) => row.kind === "spreadsheet_tab")!;
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and source_object_id=$2", [connectionId, resetChild.source_object_id]);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(first); expect(await edges(connectionId)).toEqual(ownership);
      expect(conversionNames.slice(marker)).toEqual(["book.xlsx"]);
      const renamed = file(doc.id!, "moved report.pdf");
      slack.setMessageFiles(other, share, [renamed]);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      const moved = await rows(connectionId); const movedMarker = conversionNames.length;
      const movedChild = moved.find((row) => row.kind === "uploaded_file")!;
      expect(movedChild.path).not.toBe(first.find((row) => row.kind === "uploaded_file")!.path);
      expect(movedChild.source_version).not.toBe(first.find((row) => row.kind === "uploaded_file")!.source_version);
      expect(movedChild.content_hash).toBe(first.find((row) => row.kind === "uploaded_file")!.content_hash);
      expect(await edges(connectionId)).toEqual(ownership);
      expect(await download(fixture, moved.find((row) => row.kind === "slackThread")!.path)).toContain(movedChild.path.split("/").at(-1));
      await directly(fixture, connectionId);
      expect(await rows(connectionId)).toEqual(moved); expect(conversionNames.length).toBe(movedMarker);
      slack.setMessageFiles(channel, reply, []); await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "spreadsheet_tab")).toEqual([]);
      expect((await rows(connectionId)).filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
      slack.setMessageFiles(channel, root, []); await directly(fixture, connectionId);
      expect((await edges(connectionId)).filter((edge) => edge.child === slackFileAddress(doc.id!))).toHaveLength(1);
      slack.setMessageFiles(other, share, []); await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "uploaded_file")).toEqual([]);
      expect(await edges(connectionId)).toEqual([]);
    }, 120_000);

    it("advances large books across bounded reads and skips durable artifact prefixes without group stores", async () => {
      conversion = books;
      const channel = "C15BOUND"; slack.addChannel({ id: channel, name: "bounded" });
      const root = tsAt(daysBefore(15, 9, 0, 0)); const reply = tsAt(daysBefore(15, 10, 0, 0));
      slack.post({ channelId: channel, ts: root, text: "root" });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "books", files: [file("F15ONE", "one.xlsx"), file("F15TWO", "two.xlsx"), file("F15THREE", "three.xlsx")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]); await readsSettled(api.queuePrefix);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind='spreadsheet_tab'", [connectionId]);
      const marker = conversionNames.length; const counts: number[] = [];
      let confirmedPrefix: { id: string; updatedAt: number } | undefined;
      for (let read = 0; read < 16; read++) {
        await directly(fixture, connectionId, 2500);
        const current = await rows(connectionId); counts.push(current.filter((row) => row.source_version !== null).length);
        if (confirmedPrefix) {
          const same = (await schema.query<{ updated_at: Date }>("select updated_at from manifest_files where connection_id=$1 and source_object_id=$2", [connectionId, confirmedPrefix.id])).rows[0]!;
          expect(same.updated_at.getTime()).toBe(confirmedPrefix.updatedAt);
        } else {
          const prefix = current.find((row) => row.kind === "spreadsheet_tab" && row.source_version !== null);
          if (prefix) confirmedPrefix = { id: prefix.source_object_id, updatedAt: (await schema.query<{ updated_at: Date }>("select updated_at from manifest_files where connection_id=$1 and source_object_id=$2", [connectionId, prefix.source_object_id])).rows[0]!.updated_at.getTime() };
        }
        if (current.every((row) => row.source_version !== null)) break;
      }
      expect(counts.length).toBeGreaterThan(1);
      expect((await rows(connectionId)).every((row) => row.source_version !== null)).toBe(true);
      expect(await edges(connectionId)).toHaveLength(9);
      expect(confirmedPrefix).toBeDefined();
      // A partial/NULL parent cannot certify a whole group; bounded reconversion is deliberate.
      expect(conversionNames.slice(marker).filter((name) => name === "one.xlsx").length).toBeLessThanOrEqual(counts.length);
      process.stdout.write(`Slack05 bounded books ${JSON.stringify({ budgetBytes: 2500, confirmedRows: counts, conversions: conversionNames.slice(marker) })}\n`);
    }, 120_000);
    it("retries a settled document format refusal after the Converter migration without a provider edit", async () => {
      conversion = async () => ({ kind: "refused", reason: "unsupported_content" });
      const channel = "CCONTENTTYPE"; slack.addChannel({ id: channel, name: "content-type" });
      slack.post({ channelId: channel, ts: tsAt(daysBefore(2, 9, 0, 0)), text: "file", files: [file("FCONTENTTYPE", "default.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]); await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const refused = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      expect(refused).toMatchObject({ content_hash: null, unretrievable_code: "refused_by_source" });
      expect(refused.source_version).not.toBeNull();
      conversion = books;
      await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toEqual(refused);
      await schema.query("update connections set source_type='slack' where id=$1", [connectionId]);
      await schema.query("update manifest_files set source_type='slack' where connection_id=$1", [connectionId]);
      await schema.query(await readFile(new URL("../../drizzle/0036_converter_content_type_reset.sql", import.meta.url), "utf8"));
      expect((await rows(connectionId)).find((row) => row.kind === "slackDay")?.source_version).toBeNull();
      await schema.query("update connections set source_type=$2 where id=$1", [connectionId, SLACK_UNDER_TEST]);
      await schema.query("update manifest_files set source_type=$2 where connection_id=$1", [connectionId, SLACK_UNDER_TEST]);
      await directly(fixture, connectionId);
      const recovered = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      expect(recovered.path).toBe(refused.path);
      expect(recovered.content_hash).not.toBeNull();
      expect(recovered.unretrievable_code).toBeNull();
      expect(await download(fixture, recovered.path)).toBe("# Converted document");
    }, 120_000);

    it("preserves reset book bytes and memberships through refused or empty Converter inventory until shares disappear", async () => {
      conversion = books;
      const channel = "C16REFUSAL"; slack.addChannel({ id: channel, name: "refusal" });
      const root = tsAt(daysBefore(15, 9, 0, 0)); const reply = tsAt(daysBefore(15, 10, 0, 0));
      slack.post({ channelId: channel, ts: root, text: "root" });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "neighbor survives", files: [file("F16BOOK", "refusal.xlsx"), file("F16DOC", "neighbor.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]); await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const before = await rows(connectionId); const ownership = await edges(connectionId);
      const sheet = before.find((row) => row.kind === "spreadsheet_tab")!; const bytes = await download(fixture, sheet.path);
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1", [connectionId]);
      conversion = async (name) => name.endsWith(".xlsx") ? { kind: "refused", reason: "encrypted" } : books(name);
      await directly(fixture, connectionId);
      const refused = await rows(connectionId);
      expect(refused.filter((row) => row.kind === "spreadsheet_tab")).toEqual(before.filter((row) => row.kind === "spreadsheet_tab").map((row) => ({ ...row, source_version: null })));
      expect(await edges(connectionId)).toEqual(ownership); expect(await download(fixture, sheet.path)).toBe(bytes);
      expect(refused.find((row) => row.kind === "slackThread")?.source_version).toBeNull();
      expect(await download(fixture, refused.find((row) => row.kind === "slackThread")!.path)).toContain("neighbor survives");
      expect(refused.find((row) => row.kind === "uploaded_file")?.source_version).not.toBeNull();
      conversion = async (name) => name.endsWith(".xlsx") ? { kind: "converted", artifacts: [] } : books(name);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "spreadsheet_tab")).toEqual(refused.filter((row) => row.kind === "spreadsheet_tab"));
      expect(await edges(connectionId)).toEqual(ownership);
      slack.setMessageFiles(channel, reply, [file("F16DOC", "neighbor.pdf")]);
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect((await rows(connectionId)).filter((row) => row.kind === "spreadsheet_tab")).toEqual([]);
      expect(await edges(connectionId)).toHaveLength(1);
      expect((await rows(connectionId)).every((row) => row.source_version !== null)).toBe(true);
    }, 120_000);

    it("does not settle a parent over a path-conflicted child landing and recovers after the conflict is removed", async () => {
      conversion = books;
      const channel = "C17COLLISION"; slack.addChannel({ id: channel, name: "collision" });
      const ts = tsAt(daysBefore(15, 9, 0, 0));
      slack.post({ channelId: channel, ts, text: "file", files: [file("F17DOC", "collision.pdf")] });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]); await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const child = (await rows(connectionId)).find((row) => row.kind === "uploaded_file")!;
      await schema.query("update manifest_files set path='slack/temporary.md',source_version=NULL where connection_id=$1 and source_object_id=$2", [connectionId, child.source_object_id]);
      const otherId = await aConnection(schema, fixture.scope);
      const reconciliation = api.app.get(ReconciliationService);
      await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(otherId, [anObject({ sourceObjectId: "path-holder", path: child.path })]));
      await expect(directly(fixture, connectionId)).rejects.toThrow();
      expect((await rows(connectionId)).find((row) => row.kind === "slackDay")?.source_version).toBeNull();
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")).toMatchObject({ path: "slack/temporary.md", content_hash: child.content_hash, source_version: null });
      expect(await edges(connectionId)).toHaveLength(1);
      await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(otherId, []));
      await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect((await rows(connectionId)).find((row) => row.kind === "uploaded_file")?.path).toBe(child.path);
      expect((await rows(connectionId)).every((row) => row.source_version !== null)).toBe(true);
    }, 120_000);



    it("applies actual0033 then0034 to one mixed corpus, preserves bytes/ownership, and backfills quiet in-corpus threads", async () => {
      conversion = books;
      const channel = "C18RESET"; slack.addChannel({ id: channel, name: "reset" });
      const root = tsAt(daysBefore(15, 9, 0, 0)); const reply = tsAt(daysBefore(15, 10, 0, 0));
      slack.post({ channelId: channel, ts: root, text: "quiet old root" });
      slack.post({ channelId: channel, ts: reply, threadTs: root, text: "quiet reply", files: [file("F18DOC", "old.pdf"), file("F18BOOK", "old.xlsx")] });
      const fixtures = [await enrol(), await enrol(), await enrol()]; const ids: string[] = [];
      for (const fixture of fixtures) { const id = await connect(fixture, [channel]); await readsSettled(api.queuePrefix); await directly(fixture, id); ids.push(id); }
      const sources = ["slack", "gmail", "drive"];
      for (let index = 0; index < ids.length; index++) {
        await schema.query("update connections set source_type=$2,cursor=$3,force_full_next_read=true where id=$1", [ids[index], sources[index], `${sources[index]}-quiet`]);
        await schema.query("update manifest_files set source_type=$2 where connection_id=$1", [ids[index], sources[index]]);
      }
      const all = async (table: string) => (await schema.query<Record<string, unknown>>(`select * from ${table} order by id`)).rows;
      const before = await all("manifest_files"); const connections = await all("connections");
      const ownership = (await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows;
      const buffer = await all("buffer_objects");
      const child = (await rows(ids[0]!)).find((row) => row.kind === "spreadsheet_tab")!;
      const bytes = await download(fixtures[0]!, child.path);
      await schema.query(await readFile(new URL("../../drizzle/0033_gmail_attachment_renderer_reset.sql", import.meta.url), "utf8"));
      expect(await all("manifest_files")).toEqual(before.map((row) => row.source_type === "gmail" ? { ...row, source_version: null } : row));
      expect(await all("connections")).toEqual(connections.map((row) => row.source_type === "gmail" ? { ...row, cursor: null } : row));
      await schema.query(await readFile(new URL("../../drizzle/0034_slack_attachment_renderer_reset.sql", import.meta.url), "utf8"));
      expect(await all("manifest_files")).toEqual(before.map((row) => ["gmail", "slack"].includes(String(row.source_type)) ? { ...row, source_version: null } : row));
      expect(await all("connections")).toEqual(connections.map((row) => ["gmail", "slack"].includes(String(row.source_type)) ? { ...row, cursor: null } : row));
      expect((await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows).toEqual(ownership);
      expect(await all("buffer_objects")).toEqual(buffer); expect(await download(fixtures[0]!, child.path)).toBe(bytes);
      const untouched = (await all("manifest_files")).filter((row) => row.source_type !== "slack");
      await schema.query("update connections set source_type=$2 where id=$1", [ids[0], SLACK_UNDER_TEST]);
      await schema.query("update manifest_files set source_type=$2 where connection_id=$1", [ids[0], SLACK_UNDER_TEST]);
      const marker = conversionNames.length; const requests = slack.requests.length;
      await directly(fixtures[0]!, ids[0]!); await directly(fixtures[0]!, ids[0]!);
      expect((await rows(ids[0]!)).every((row) => row.source_version !== null)).toBe(true);
      expect(conversionNames.slice(marker)).toEqual(["old.pdf", "old.xlsx"]);
      expect(slack.requests.slice(requests).filter((request) => request.startsWith("conversations.replies"))).not.toHaveLength(0);
      expect(await download(fixtures[0]!, child.path)).toBe(bytes);
      expect((await all("manifest_files")).filter((row) => row.source_type !== SLACK_UNDER_TEST)).toEqual(untouched);
      expect((await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows).toEqual(ownership);
      process.stdout.write("Slack05 actual mixed reset0033→0034 preserved full non-target rows, hashes, paths, force_full, memberships and Buffer bytes; quiet15-day thread backfilled\n");
    }, 120_000);

    it("keeps malformed history discovery incomplete while healthy channels land new files", async () => {
      conversion = books;
      const broken = "C06NULLBAD"; const healthy = "C06NULLGOOD";
      slack.addChannel({ id: broken, name: "broken history" }); slack.addChannel({ id: healthy, name: "healthy history" });
      const ts = tsAt(daysBefore(15, 9, 0, 0));
      slack.post({ channelId: broken, ts, text: "retained owner", files: [file("F06NULLOLD", "retained.pdf")] });
      slack.post({ channelId: healthy, ts, text: "healthy owner" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [broken, healthy]);
      await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const before = await rows(connectionId); const ownership = await edges(connectionId);
      const child = before.find((row) => row.kind === "uploaded_file")!; const bytes = await download(fixture, child.path);
      const brokenDay = before.find((row) => row.source_object_id.startsWith(`${broken}:`))!;
      slack.deleteMessage(broken, ts);
      slack.setMessageFiles(healthy, ts, [file("F06NULLNEW", "new.pdf")]);
      slack.rewriteResponse("conversations.history", (body, params) => params.get("channel") === broken ? { ...body, messages: [null] } : body);
      try { await expect(directly(fixture, connectionId)).resolves.toEqual({ kind: "read" }); }
      finally { slack.rewriteResponse("conversations.history"); }
      const after = await rows(connectionId);
      expect(after.find((row) => row.source_object_id === child.source_object_id)).toEqual(child);
      expect(after.find((row) => row.source_object_id === brokenDay.source_object_id)).toEqual(brokenDay);
      expect(await download(fixture, child.path)).toBe(bytes);
      expect(await edges(connectionId)).toEqual(expect.arrayContaining(ownership));
      const added = after.find((row) => row.kind === "uploaded_file" && row.source_object_id !== child.source_object_id)!;
      expect(added).toBeDefined(); expect(await download(fixture, added.path)).toBe("# Converted document");
      expect((await edges(connectionId)).some((edge) => edge.parent.startsWith(`${healthy}:`) && edge.child === added.source_object_id)).toBe(true);
    }, 120_000);

    it.each([404])("keeps a known document HTTP%s failure pending while deleting an independently absent day", async (status) => {
      conversion = books;
      const channel = `C19RETRY${status}`; slack.addChannel({ id: channel, name: "retry" });
      const ts = tsAt(daysBefore(15, 9, 0, 0)); const absent = tsAt(daysBefore(14, 9, 0, 0));
      const doc = file(`F19DOC${status}`, "retry.pdf");
      slack.post({ channelId: channel, ts, text: "owner text", files: [doc] }); slack.post({ channelId: channel, ts: absent, text: "will disappear" });
      const fixture = await enrol(); const connectionId = await connect(fixture, [channel]); await readsSettled(api.queuePrefix); await directly(fixture, connectionId);
      const before = await rows(connectionId); const child = before.find((row) => row.kind === "uploaded_file")!;
      const bytes = await download(fixture, child.path); const ownership = await edges(connectionId);
      await schema.query("update manifest_files set source_version=NULL where connection_id=$1 and kind='uploaded_file'", [connectionId]);
      slack.addFile({ ...doc, id: doc.id! }, Buffer.from("abc"), status); slack.deleteMessage(channel, absent);
      await directly(fixture, connectionId);
      const retry = await rows(connectionId);
      expect(retry.find((row) => row.kind === "uploaded_file")).toEqual({ ...child, source_version: null });
      expect(retry.filter((row) => row.kind === "slackDay")).toHaveLength(1);
      expect(retry.find((row) => row.kind === "slackDay")?.source_version).toBeNull();
      expect(await edges(connectionId)).toEqual(ownership); expect(await download(fixture, child.path)).toBe(bytes);
      expect(await download(fixture, retry.find((row) => row.kind === "slackDay")!.path)).toContain("owner text");
      slack.addFile({ ...doc, id: doc.id! }, Buffer.from("abc")); await directly(fixture, connectionId); await directly(fixture, connectionId);
      expect((await rows(connectionId)).every((row) => row.source_version !== null)).toBe(true);
      expect(await edges(connectionId)).toEqual(ownership);
    }, 120_000);
  });
});
