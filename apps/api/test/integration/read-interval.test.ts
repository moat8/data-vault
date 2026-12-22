import { type ConnectionWire, connectionSchema } from "@moat8/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { type Step, resumable } from "../../src/modules/ingestion/resumable.js";
import { GMAIL_SOURCE_TYPE } from "../../src/modules/ingestion/sources/gmail/config.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE } from "../../src/modules/ingestion/sources/google-calendar/config.js";
import { GOOGLE_DRIVE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/google-drive/config.js";
import { LINEAR_SOURCE_TYPE, defineLinearSource } from "../../src/modules/ingestion/sources/linear/linear.js";
import type { CensusEntry } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { ReadMode } from "../../src/modules/ingestion/source-session.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { boundedRefresh, readVault } from "../support/bounded-refresh.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type TestRaw, aCensusPlugin, aTestPlugin, anEntity, A_PUSH_SOURCE } from "../support/source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The fourteenth slot, at the one call site that reads it**.
 *
 * A Connection is no longer read on every Device pulse. A Source declares
 * `{floorMs, passMultiple}`, the fan-out computes
 * `max(floorMs, passMultiple × the last completed pass's duration)`, and a Connection inside that
 * interval is **never enqueued**  — and the count is a value on the
 * fan-out's outcome rather than an inference from the logs. `readVault` runs the fan-out's decision
 * and every read it would enqueue in line, so the tallies below are that decision's.
 *
 * The three claims this file exists for, because each of them is a silent failure the other way
 * round:
 *
 * - **A skipped Connection writes nothing.** Not `last_read_at`, not `last_read_failed_at`, no
 *   Manifest row and no cursor. It is not an attempt, and the two stamps the *next* pulse compares
 *   have to still say when the last real one was — a skip that moved `last_read_at` would floor the
 *   Connection for ever.
 * - **The comparison is against the *later* of the two stamps.** Gated on `last_read_at` alone a
 *   failing Connection is retried on every pulse with no floor at all, which is the state a
 *   throttled Source is in exactly when the floor matters most.
 * - **A forced full read bypasses it.** `force_full_next_read`'s one writer is a person who narrowed
 *   a selection seconds ago — and never on a push Source, whose reads could never clear it.
 *
 * And a fourth, which the first three were silently short of:
 *
 * - **A repair neither waits for the floor nor moves it.** `prepareUnit`'s addressed read of one
 *   named object is not a pass, so it stamps neither column — landed or failed. While it stamped
 *   them, every Buffer miss a Device reported restarted a Slack-sized interval from zero for the
 *   whole Connection, and a repair that kept failing could keep the census from ever running.
 *
 * It registers its own plugin rather than using a shipped Source, as `always-full-reads.test.ts`
 * does: it needs a Source whose passes it can land, fail and repair on command, and no shipped
 * Source can be told to. The declaration is Slack's, so the floor it prices is a real one.
 */
describeIntegration("a read interval that grows with the pass", () => {
  /** The Source whose declaration is Slack's, so a repair can be priced against a real floor. */
  const SLACK_SHAPED = "test-source-slack-shaped";
  /** A Source the provider pushes to, which is read only from what was pushed. */
  const PUSH_ONLY = "test-source-push-only";
  /** A census Source whose body pass the byte budget can cut short. */
  const TRUNCATABLE = "test-source-truncatable";
  /** A Source whose reads ride `refresh-long`, with a floor to be inside of. */
  const LONG = "test-source-long";
  const MINUTE = 60_000;

  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  /** The same refresh under a one-byte body budget, so a census pass is cut short after its first batch. */
  let cutShort: RefreshService;
  let pulses: PulseService;

  /** Every read this file's Extractor was actually asked for, by Connection. */
  const reads = new Map<string, number>();
  /** The mode each of the push-only Source's reads was handed, in order, by Connection. */
  const modes = new Map<string, ReadMode[]>();
  /** Connections whose next read throws, so a failure stamp lands instead of a landing one. */
  const failing = new Set<string>();
  /** Connections whose addressed fetch throws — a repair the provider refuses, and only that. */
  const failingRepairs = new Set<string>();
  /** Public addressed Source fetches, including the initial census body and refused repairs. */
  const addressedFetches = new Map<string, number>();
  /** How long the Extractor takes, so `last_pass_ms` is a number a multiple can be taken of. */
  let passDelayMs = 0;
  /** Bodies the truncatable Source was asked for, by Connection — how a test sees a pass was cut. */
  const fetches = new Map<string, number>();
  /** The version every object of the truncatable Source is at, by Connection; bumped to make all five change. */
  const generation = new Map<string, number>();

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);
    cutShort = boundedRefresh(api.app, { bodyFetchBudgetBytes: 1 });
    // `linear` is registered only behind `VENDORED_SOURCES_ENABLED`. which a test boot leaves off. and `plan()` never spawns its worker.
    api.app.get(SourceRegistry).register(defineLinearSource({ backendDir: "/nowhere/airweave/backend" }));

    api.app.get(SourceRegistry).register(
      aTestPlugin({
        // Fifteen minutes and no multiple: the half this file drives directly. The multiple gets its
        // own registration below, because a plugin is static data and a test that wants a different
        // declaration wants a different Source.
        minReadInterval: { floorMs: 900_000, passMultiple: 0 },
        extractor: {
          enumerate: (_session, context) =>
            resumable(
              (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
                reads.set(context.connectionId, (reads.get(context.connectionId) ?? 0) + 1);
                if (passDelayMs > 0) await sleep(passDelayMs);
                if (failing.has(context.connectionId)) throw new Error("the provider refused this pass");
                yield { kind: "entity", entity: anEntity("a") };
              })(),
            ),
        },
      }),
    );

    api.app.get(SourceRegistry).register(
      aTestPlugin({
        sourceType: "test-source-by-multiple",
        // No floor at all: whatever gate this Source has, it came from its own last pass.
        minReadInterval: { floorMs: 0, passMultiple: 50 },
        extractor: {
          enumerate: (_session, context) =>
            resumable(
              (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
                reads.set(context.connectionId, (reads.get(context.connectionId) ?? 0) + 1);
                if (passDelayMs > 0) await sleep(passDelayMs);
                yield { kind: "entity", entity: anEntity("a") };
              })(),
            ),
        },
      }),
    );

    api.app.get(SourceRegistry).register(
      aTestPlugin({
        sourceType: PUSH_ONLY,
        // Telegram's shape: the provider pushes, the read walks what was
        // pushed, and the floor is five minutes. The walk records a cursor, so every read after the
        // first has a position to be incremental from.
        ...A_PUSH_SOURCE,
        minReadInterval: { floorMs: 5 * MINUTE, passMultiple: 0 },
        extractor: {
          enumerate: (session, context) =>
            resumable(
              (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
                reads.set(context.connectionId, (reads.get(context.connectionId) ?? 0) + 1);
                modes.set(context.connectionId, [...(modes.get(context.connectionId) ?? []), context.mode]);
                yield { kind: "entity", entity: anEntity("a") };
                session.recordCursor(`pushed-up-to-${reads.get(context.connectionId)}`);
              })(),
            ),
        },
      }),
    );

    api.app.get(SourceRegistry).register(
      aCensusPlugin({
        sourceType: SLACK_SHAPED,
        // Slack's own declaration, number for number [`slack.ts`], and Slack's own shape: a census
        // with `prepare: "byObject"`, so a Device's Buffer miss becomes an addressed read of one
        // object rather than a pass. A pass here takes milliseconds, so `20 ×` it is far below the
        // floor and the interval this Source lives under is the fifteen minutes.
        minReadInterval: { floorMs: 900_000, passMultiple: 20 },
        extractor: {
          census: async (_session, context) => {
            reads.set(context.connectionId, (reads.get(context.connectionId) ?? 0) + 1);
            if (failing.has(context.connectionId)) throw new Error("the provider refused this pass");
            return (async function* (): AsyncGenerator<CensusEntry, void> {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, context, ref) => {
            addressedFetches.set(context.connectionId, (addressedFetches.get(context.connectionId) ?? 0) + 1);
            if (failingRepairs.has(context.connectionId)) throw new Error("the provider refused this repair");
            return { ...anEntity(ref.sourceObjectId), sourceType: SLACK_SHAPED };
          },
        },
      }),
    );

    api.app.get(SourceRegistry).register(
      aCensusPlugin({
        sourceType: TRUNCATABLE,
        // A floor of one second and Slack's multiple, so a duration written from a pass that slept
        // 100 ms is a two-second interval — longer than the floor, which is what makes it visible.
        minReadInterval: { floorMs: 1_000, passMultiple: 20 },
        extractor: {
          census: async (_session, context) => {
            reads.set(context.connectionId, (reads.get(context.connectionId) ?? 0) + 1);
            if (passDelayMs > 0) await sleep(passDelayMs);
            const version = `v${generation.get(context.connectionId) ?? 1}`;
            // Five: one more than a batch, so a one-byte budget stops the pass before the fifth body.
            return (async function* (): AsyncGenerator<CensusEntry, void> {
              for (const id of ["a", "b", "c", "d", "e"]) yield { sourceObjectId: id, kind: "note", version };
            })();
          },
          fetchObject: async (_session, context, ref) => {
            fetches.set(context.connectionId, (fetches.get(context.connectionId) ?? 0) + 1);
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );
  });

  beforeAll(() => {
    api.app.get(SourceRegistry).register(
      aTestPlugin({ sourceType: LONG, minReadInterval: { floorMs: 900_000, passMultiple: 0 }, longReads: true }),
    );
  });

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
    /** The Owner's signed-in browser, for the dashboard's doors. */
    readonly account: TestAccountFixture;
  }

  const aConnectedVault = async (sourceType = "test-source"): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `interval-${newUuidV7()}`, email: `interval-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, {
      sourceType,
      typedName: "a Source that declares how often it will be read",
      config: {},
    });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: `person-${created.id}@example.test`,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "never-sent" }) },
    });
    return { scope: account.scope, connectionId: created.id, account };
  };

  /** A dashboard request, made the way the SPA makes one: origin, cookie, and token. */
  const asBrowser = (fixture: Fixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const { browser } = fixture.account;
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${browser.session}; session_csrf=${browser.csrf}`,
    };
    if (browser.vault) headers["x-moat8-vault"] = browser.vault;
    if (browser.csrf) headers[CSRF_HEADER] = browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /** The Connection card, as the dashboard reads it. */
  const cardOf = async (fixture: Fixture): Promise<ConnectionWire> => {
    const response = await asBrowser(fixture, "GET", `/api/dashboard/connections/${fixture.connectionId}/config`);
    expect(response.status).toBe(200);
    return connectionSchema.parse(await response.json());
  };

  const T0 = new Date("2026-09-10T09:00:00.000Z");
  const after = (ms: number): Date => new Date(T0.getTime() + ms);

  /** One pulse and the refresh it demands — the only way a read ever happens. */
  const pulseAndRefresh = async (fixture: Fixture, at: Date, by: RefreshService = refresh) => {
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    return readVault(by, fixture.scope, at);
  };

  /**
   * A Device reported a Buffer miss for `a`: the pulse that keeps the Vault warm, then the one
   * preparation the miss was priced as  — the path the refresh loop's gate never sees.
   */
  const repairAt = async (fixture: Fixture, at: Date) => {
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    return refresh.prepareUnit(
      fixture.scope,
      { connectionId: fixture.connectionId, sourceType: SLACK_SHAPED, sourceObjectId: "a", kind: "note" },
      at,
    );
  };

  interface Row {
    readonly last_read_at: Date | null;
    readonly last_read_failed_at: Date | null;
    readonly last_pass_ms: number | null;
    readonly cursor: string | null;
    readonly force_full_next_read: boolean;
  }

  const rowOf = async (connectionId: string): Promise<Row> => {
    const { rows } = await schema.query<Row>(
      `select last_read_at, last_read_failed_at, last_pass_ms, cursor, force_full_next_read
         from connections where id = $1`,
      [connectionId],
    );
    const row = rows[0];
    if (!row) throw new Error(`no connection ${connectionId}`);
    return row;
  };

  const manifestVersionOf = async (scope: VaultScope): Promise<string> => {
    const { rows } = await schema.query<{ manifest_version: string }>(
      "select manifest_version from vaults where id = $1",
      [scope.vaultId],
    );
    return rows[0]?.manifest_version ?? "";
  };

  describe("a Connection inside its Source's floor", () => {
    it("is skipped, writes nothing, and is counted apart from the failures", async () => {
      const fixture = await aConnectedVault();

      expect(await pulseAndRefresh(fixture, T0)).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 0,
        skippedByInterval: 0,
      });
      const afterFirst = await rowOf(fixture.connectionId);
      const versionAfterFirst = await manifestVersionOf(fixture.scope);
      // The pass landed, so its duration is durable — the one number a multiple could be taken of,
      // and one that is not derivable from two consecutive `last_read_at` stamps.
      expect(afterFirst.last_pass_ms).not.toBeNull();
      expect(afterFirst.last_pass_ms ?? -1).toBeGreaterThanOrEqual(0);

      // One minute later, well inside fifteen. The Device pulsed and the job ran; the Source did not.
      expect(await pulseAndRefresh(fixture, after(60_000))).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 0,
        skippedByInterval: 1,
      });

      expect(reads.get(fixture.connectionId)).toBe(1);
      // **Writes nothing.** A skip that moved `last_read_at` would re-floor the Connection from the
      // skip rather than from the read, and it would never be read again.
      expect(await rowOf(fixture.connectionId)).toEqual(afterFirst);
      expect(await manifestVersionOf(fixture.scope)).toBe(versionAfterFirst);
    });

    it("is read again once the floor has passed", async () => {
      const fixture = await aConnectedVault();
      await pulseAndRefresh(fixture, T0);

      expect(await pulseAndRefresh(fixture, after(900_001))).toMatchObject({ skippedByInterval: 0 });
      expect(reads.get(fixture.connectionId)).toBe(2);
    });

    it("is read on the first pulse whatever the floor says — a never-read Connection has no stamp", async () => {
      const fixture = await aConnectedVault();

      expect(await pulseAndRefresh(fixture, T0)).toMatchObject({ skippedByInterval: 0 });
      expect(reads.get(fixture.connectionId)).toBe(1);
    });
  });

  /**
   * **The four always-on Sources, on their shipped declarations**. No read
   * runs: `plan()` is the fan-out's decision and reads nothing, so a Connection stamped as read a
   * minute ago is enough, and no provider fake is involved. A minute is inside every one of the four
   * floors — Gmail's five minutes is the shortest.
   */
  describe("an always-on Source read a minute ago", () => {
    it.each([GOOGLE_DRIVE_SOURCE_TYPE, GOOGLE_CALENDAR_SOURCE_TYPE, LINEAR_SOURCE_TYPE, GMAIL_SOURCE_TYPE])(
      "%s is floored on the next pulse, and the skip writes nothing",
      async (sourceType) => {
        api.resetRegistrationLimit();
        const { scope } = await createTestAccount({
          api,
          google,
          schema,
          identity: { sub: `always-on-${newUuidV7()}`, email: `always-on-${newUuidV7()}@example.com` },
        });
        const connectionId = await aConnection(schema, scope, { sourceType });
        await schema.query("update connections set last_read_at = $2 where id = $1", [connectionId, T0]);
        const before = await rowOf(connectionId);
        const versionBefore = await manifestVersionOf(scope);

        await pulses.pulse(scope, { manifestVersion: null }, after(60_000));
        const plan = await refresh.plan(scope, after(60_000));

        expect(plan).toMatchObject({ kind: "due", due: [], floored: [connectionId] });
        expect(await rowOf(connectionId)).toEqual(before);
        expect(await manifestVersionOf(scope)).toBe(versionBefore);
      },
    );
  });

  describe("the failure stamp", () => {
    it("floors the Connection too — the retry is the next pulse *after* the floor", async () => {
      const fixture = await aConnectedVault();
      failing.add(fixture.connectionId);

      expect(await pulseAndRefresh(fixture, T0)).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 1,
        skippedByInterval: 0,
      });
      const afterFailure = await rowOf(fixture.connectionId);
      expect(afterFailure.last_read_failed_at).not.toBeNull();
      expect(afterFailure.last_read_at).toBeNull();
      // A failed pass is not a completed one, so it leaves no duration behind.
      expect(afterFailure.last_pass_ms).toBeNull();

      failing.delete(fixture.connectionId);
      // Gated on `last_read_at` alone this would be retried immediately, on every pulse, for ever —
      // and the read most likely to fail is a throttled one.
      expect(await pulseAndRefresh(fixture, after(60_000))).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 0,
        skippedByInterval: 1,
      });
      expect(reads.get(fixture.connectionId)).toBe(1);
      expect(await rowOf(fixture.connectionId)).toEqual(afterFailure);
    });
  });

  describe("a forced full read", () => {
    it("bypasses the floor — the person narrowed a selection seconds ago", async () => {
      const fixture = await aConnectedVault();
      await pulseAndRefresh(fixture, T0);

      await schema.query("update connections set force_full_next_read = true where id = $1", [fixture.connectionId]);

      expect(await pulseAndRefresh(fixture, after(60_000))).toMatchObject({ skippedByInterval: 0 });
      expect(reads.get(fixture.connectionId)).toBe(2);
    });
  });

  /**
   * ⚠⚠ **A config save on a push Source**.
   * Why the save must not force a full read is argued once, at `ConnectService.updateConfig`. The
   * Drive half of the same line — a save there still does — is `google-drive.test.ts`'s narrowing
   * scenario.
   */
  describe("a config save on a push Source", () => {
    it("forces no full read, and the next read is incremental and waits for the floor", async () => {
      const fixture = await aConnectedVault(PUSH_ONLY);
      await pulseAndRefresh(fixture, T0);
      expect(modes.get(fixture.connectionId)).toEqual(["full"]);

      const saved = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${fixture.connectionId}/config`, {
        config: { folder: "renamed" },
      });
      expect(saved.status).toBe(200);
      const { connection } = (await saved.json()) as { connection: unknown };
      const card = connectionSchema.parse(connection);
      expect(card.config).toEqual({ folder: "renamed" });
      expect(card.sync_mode).toBe("incremental");
      expect(card.sync_mode_reason).toBeNull();
      expect((await rowOf(fixture.connectionId)).force_full_next_read).toBe(false);

      // One minute later, inside the five-minute floor: the save bought no read at all.
      expect(await pulseAndRefresh(fixture, after(MINUTE))).toMatchObject({ skippedByInterval: 1 });
      expect(reads.get(fixture.connectionId)).toBe(1);

      // Past the floor, the read comes, and it continues from the position rather than starting over.
      expect(await pulseAndRefresh(fixture, after(6 * MINUTE))).toMatchObject({ skippedByInterval: 0 });
      expect(modes.get(fixture.connectionId)).toEqual(["full", "incremental"]);
      // A minute after that read, floored again: nothing the save left behind pulls reads forward.
      expect(await pulseAndRefresh(fixture, after(7 * MINUTE))).toMatchObject({ skippedByInterval: 1 });
      expect((await cardOf(fixture)).sync_mode_reason).toBeNull();
    });
  });

  describe("the multiple", () => {
    it("takes its interval from the Connection's own last pass, with no floor at all", async () => {
      // 50 × a pass this Extractor is made to spend at least 20 ms on is at least a second, so a
      // pulse half a second later is inside an interval that came from **this** Connection's corpus
      // and from no declared number — which is the half a static slot could not express.
      passDelayMs = 20;
      try {
        const fixture = await aConnectedVault("test-source-by-multiple");
        await pulseAndRefresh(fixture, T0);

        const stored = (await rowOf(fixture.connectionId)).last_pass_ms ?? 0;
        expect(stored).toBeGreaterThanOrEqual(20);

        expect(await pulseAndRefresh(fixture, after(500))).toMatchObject({ skippedByInterval: 1 });
        expect(reads.get(fixture.connectionId)).toBe(1);
      } finally {
        passDelayMs = 0;
      }
    });
  });

  /**
   * ⚠ **A pass the body budget cut short measured the budget, not the corpus**. Written, it is multiplied: Slack's `20 ×` a ten-minute
   * portion is a 200-minute gap before the next portion. So it is not written — and the pass is still
   * floored, because exempting it would need a durable *cut short* fact.
   */
  describe("a pass cut short by the body budget", () => {
    it("stamps when it began and leaves the last completed pass's duration where it was", async () => {
      const fixture = await aConnectedVault(TRUNCATABLE);
      await pulseAndRefresh(fixture, T0);
      expect(fetches.get(fixture.connectionId)).toBe(5);
      const completed = await rowOf(fixture.connectionId);
      expect(completed.last_pass_ms).not.toBeNull();

      generation.set(fixture.connectionId, 2);
      passDelayMs = 100;
      try {
        expect(await pulseAndRefresh(fixture, after(MINUTE), cutShort)).toMatchObject({
          failedReads: 0,
          skippedByInterval: 0,
        });
      } finally {
        passDelayMs = 0;
      }
      // One batch of four, then the budget: the fifth body was never asked for.
      expect(fetches.get(fixture.connectionId)).toBe(9);
      const truncated = await rowOf(fixture.connectionId);
      expect(truncated.last_read_at?.getTime()).toBe(after(MINUTE).getTime());
      expect(truncated.last_pass_ms).toBe(completed.last_pass_ms);
    });

    it("leaves a first pass with no duration at all, so the floor is the declared one — and still applies", async () => {
      const fixture = await aConnectedVault(TRUNCATABLE);
      passDelayMs = 100;
      try {
        await pulseAndRefresh(fixture, T0, cutShort);
      } finally {
        passDelayMs = 0;
      }
      expect(fetches.get(fixture.connectionId)).toBe(4);
      const row = await rowOf(fixture.connectionId);
      expect(row.last_read_at?.getTime()).toBe(T0.getTime());
      expect(row.last_pass_ms).toBeNull();

      // Not exempted: half a second in, the one-second floor holds.
      expect(await pulseAndRefresh(fixture, after(500), cutShort)).toMatchObject({ skippedByInterval: 1 });
      // And only the floor: `20 ×` the ≥100 ms that pass took would be two seconds, and this is one and a half.
      expect(await pulseAndRefresh(fixture, after(1_500))).toMatchObject({ skippedByInterval: 0 });
      expect(reads.get(fixture.connectionId)).toBe(2);
    });
  });

  // ── A repair, against Slack's floor  ────────────────────────────────────────────────

  describe("a repair, under a Slack-shaped floor", () => {
    it("leaves both stamps where the last pass put them, whether it lands or fails", async () => {
      const fixture = await aConnectedVault(SLACK_SHAPED);
      await pulseAndRefresh(fixture, T0);
      const afterPass = await rowOf(fixture.connectionId);
      expect(afterPass.last_read_at?.getTime()).toBe(T0.getTime());
      expect(await new ManifestFilesRepository(schema.db).factsByIdentity(fixture.scope, fixture.connectionId, SLACK_SHAPED,
        [{ sourceObjectId: "a", kind: "note" }])).toEqual([expect.objectContaining({ sourceObjectId: "a", kind: "note", sourceVersion: "v1" })]);
      expect(addressedFetches.get(fixture.connectionId)).toBe(1);

      expect(await repairAt(fixture, after(5 * MINUTE))).toEqual({ kind: "read" });
      expect(addressedFetches.get(fixture.connectionId)).toBe(2);
      // ⚠ Not `last_read_at`: *"Last read five minutes ago"* on the card means Slack was checked for
      // new content five minutes ago, and a fetch of one named object checked nothing of the kind.
      expect(await rowOf(fixture.connectionId)).toEqual(afterPass);

      failingRepairs.add(fixture.connectionId);
      try {
        expect(await repairAt(fixture, after(6 * MINUTE))).toEqual({ kind: "failed" });
        expect(addressedFetches.get(fixture.connectionId)).toBe(3);
      } finally {
        failingRepairs.delete(fixture.connectionId);
      }
      // ⚠ Nor `last_read_failed_at`: the Device reports the miss again, and each report would have
      // restarted the interval. A revoked credential still reaches the card — `needs_reconnect` is
      // the runtime's to write, not this column's.
      expect(await rowOf(fixture.connectionId)).toEqual(afterPass);
    });

    it("that lands does not postpone the next pass", async () => {
      const fixture = await aConnectedVault(SLACK_SHAPED);
      await pulseAndRefresh(fixture, T0);

      expect(await repairAt(fixture, after(14 * MINUTE))).toEqual({ kind: "read" });
      expect(addressedFetches.get(fixture.connectionId)).toBe(2);

      // Sixteen minutes after the pass and two after the repair. Measured from the repair this is
      // inside the floor and the census waits another quarter of an hour — per Buffer miss, per
      // Device, which is the weekend catch-up that stops every new Slack message being read.
      expect(await pulseAndRefresh(fixture, after(16 * MINUTE))).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 0,
        skippedByInterval: 0,
      });
      expect(reads.get(fixture.connectionId)).toBe(2);
    });

    it("that fails does not postpone the next pass either", async () => {
      const fixture = await aConnectedVault(SLACK_SHAPED);
      await pulseAndRefresh(fixture, T0);

      failingRepairs.add(fixture.connectionId);
      try {
        expect(await repairAt(fixture, after(14 * MINUTE))).toEqual({ kind: "failed" });
        expect(addressedFetches.get(fixture.connectionId)).toBe(2);
      } finally {
        failingRepairs.delete(fixture.connectionId);
      }

      // The loop this closes: a throttled repair stamped a failure, the Device asked again inside the
      // interval, and the census — the one read that could end the loop — never ran.
      expect(await pulseAndRefresh(fixture, after(16 * MINUTE))).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 0,
        skippedByInterval: 0,
      });
      expect(reads.get(fixture.connectionId)).toBe(2);
    });

    it("leaves a failed pass's backoff standing — the second thing the floor buys", async () => {
      const fixture = await aConnectedVault(SLACK_SHAPED);
      failing.add(fixture.connectionId);
      try {
        expect(await pulseAndRefresh(fixture, T0)).toMatchObject({ failedReads: 1 });
      } finally {
        failing.delete(fixture.connectionId);
      }
      expect((await rowOf(fixture.connectionId)).last_read_failed_at?.getTime()).toBe(T0.getTime());

      // A pass that failed is still an attempt, so the throttled Source is left alone for the floor…
      expect(await pulseAndRefresh(fixture, after(14 * MINUTE))).toMatchObject({ skippedByInterval: 1 });
      // …and not a minute longer.
      expect(await pulseAndRefresh(fixture, after(16 * MINUTE))).toMatchObject({ skippedByInterval: 0 });
      expect(reads.get(fixture.connectionId)).toBe(2);
    });
  });

  describe("a Source that declares its reads long", () => {
    it("is due on refresh-long, and inside its floor it is on no lane at all", async () => {
      const fixture = await aConnectedVault(LONG);
      const ordinary = await aConnectedVault();
      await pulses.pulse(fixture.scope, { manifestVersion: null }, T0);
      await pulses.pulse(ordinary.scope, { manifestVersion: null }, T0);

      expect(await refresh.plan(fixture.scope, T0)).toEqual({
        kind: "due",
        due: [fixture.connectionId],
        long: [fixture.connectionId],
        experimental: [],
        floored: [],
      });
      expect(await refresh.plan(ordinary.scope, T0)).toMatchObject({ due: [ordinary.connectionId], long: [] });

      await readVault(refresh, fixture.scope, T0);
      await pulses.pulse(fixture.scope, { manifestVersion: null }, after(MINUTE));
      expect(await refresh.plan(fixture.scope, after(MINUTE))).toEqual({
        kind: "due",
        due: [],
        long: [],
        experimental: [],
        floored: [fixture.connectionId],
      });
    });
  });
});
