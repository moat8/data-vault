import { SLACK_SOURCE_TYPE } from "../../src/modules/ingestion/sources/slack/config.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Clock,
  type ClientInfo,
  type LocalVault,
  createMoat8V1Backend,
  emptyState,
  runPulseLoop,
  saveState,
} from "@moat8/client-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SLAB_SOURCE_TYPE } from "../../src/modules/ingestion/sources/slab/slab.js";
import { GOOGLE_DRIVE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/google-drive/config.js";
import { JIRA_SOURCE_TYPE } from "../../src/modules/ingestion/sources/jira/config.js";
import { NOTION_SOURCE_TYPE } from "../../src/modules/ingestion/sources/notion/config.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { RefreshJobData } from "../../src/modules/vault/refresh-jobs.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { FAN_OUT_QUEUE, REFRESH_LONG_QUEUE, REFRESH_QUEUE } from "../../src/platform/queue/queue-names.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { WARM_INTERVALS } from "../../src/modules/vault/warmth.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCensusPlugin } from "../support/source-plugin.js";
import { aCompletedFullEnumeration, aCompletedPartialEnumeration, anObject, contentHashOf } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { testObjectStorage } from "../support/object-storage.js";
import {
  fanOutJobsFor,
  holdOneJob,
  prepareJobsFor,
  refreshExperimentalJobsFor,
  refreshJobsFor,
  refreshLongJobsFor,
  withFanOutQueue,
  withPrepareQueue,
  withRefreshLongQueue,
  withRefreshQueue,
} from "../support/queue.js";
import { airweaveBackendDir, describeWithFork } from "../support/airweave-fork.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **`POST /api/device/pulse`** — the freshness driver's server half.
 *
 * Against the real api entrypoint, real Postgres and the **real** Redis. There is no fake queue
 * here and there must not be one: the coalescing under test *is* BullMQ's job-id check, and a
 * double that agreed with whatever the server did would prove the suite ran rather than that ten
 * Devices on one Vault make one refresh.
 *
 * The last suite in this file drives the **real `client-core` pulse loop** — `runPulseLoop` and
 * `createMoat8V1Backend`, both unmodified and with no `fetch` injected between them — against this
 * endpoint, and asserts on how it paces itself.
 */

describeIntegration("POST /api/device/pulse", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let pulses: PulseService;
  let reconciliation: ReconciliationService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    // The fork, when here: without one every experimental Source boots switched off, and
    // the experimental lane below would have nothing to carry.
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { AIRWEAVE_BACKEND_DIR: airweaveBackendDir() } });
    api.app.get(SourceRegistry).register(aCensusPlugin());
    pulses = api.app.get(PulseService);
    reconciliation = api.app.get(ReconciliationService);
  });

  afterEach(async () => {
    api.resetRegistrationLimit();
    // Jobs outlive a truncated schema — they are Redis's, not Postgres's. A leftover job would
    // otherwise be picked up by the next test's held worker, which is the one thing that would make
    // these tests lie to each other.
    for (const use of [withFanOutQueue, withPrepareQueue, withRefreshQueue, withRefreshLongQueue]) {
      await use(api.queuePrefix, async (queue) => {
        await queue.obliterate({ force: true }).catch(() => undefined);
      });
    }
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `pulse-${seq}-${newUuidV7()}`, email: `pulse-${seq}@example.com` },
    });
  };

  interface PulseBody {
    readonly status: "behind" | "up_to_date";
    readonly manifest_version: string;
    readonly refresh: { state: string; reused: boolean; last_refresh_at: string | null };
    readonly pulse_interval_seconds: number;
    readonly retry_after_seconds: number | null;
  }

  const pulse = async (fixture: TestAccountFixture, manifestVersion: string | null): Promise<PulseBody> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: manifestVersion });
    expect(response.status).toBe(200);
    return (await response.json()) as PulseBody;
  };

  // ── The change poll ────────────────────────────────────────────────────────────────────────────

  describe("the change poll", () => {
    it("answers behind and up_to_date against the Device's own version, by one equality", async () => {
      const fixture = await enrol();

      // Never synced: `null` is not `"0"`, so the Device is behind and is told the version to
      // come back with.
      const never = await pulse(fixture, null);
      expect(never.status).toBe("behind");
      expect(never.manifest_version).toBe("0");

      // Same version, no Manifest mutation in between: nothing to fetch.
      const caughtUp = await pulse(fixture, "0");
      expect(caughtUp.status).toBe("up_to_date");

      // A completed reconciliation is a Manifest mutation, so the counter moves and the Device
      // that was up to date a moment ago is behind — with no listing anywhere in the answer.
      const connectionId = await aConnection(schema, fixture.scope);
      const outcome = await reconcileLive(
        reconciliation,
        schema,
        fixture.scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "one", path: "fixture/one.md" })]),
      );
      expect(outcome.reconciled).toBe(true);

      const stale = await pulse(fixture, "0");
      expect(stale.status).toBe("behind");
      expect(stale.manifest_version).toBe("1");
      expect(await pulse(fixture, "1")).toMatchObject({ status: "up_to_date", manifest_version: "1" });
      // Equality, never ordering: a Device *ahead* of the server is behind, not up to date.
      expect((await pulse(fixture, "99")).status).toBe("behind");
    });

    it("names the interval the server chose, on every answer", async () => {
      const fixture = await enrol();

      const answer = await pulse(fixture, null);

      // The lever over a fleet that updates on its own schedule: one number, on the wire, every
      // time. 45 is the default, and it matches the client's own `DEFAULT_PULSE_INTERVAL_SECONDS`.
      expect(answer.pulse_interval_seconds).toBe(45);
      expect(answer.pulse_interval_seconds).toBe(pulses.intervalSeconds);
    });

    it("is a Device's call and nobody else's — a session is refused", async () => {
      const fixture = await enrol();

      const asBrowser = await fetch(`${api.baseUrl}/api/device/pulse`, {
        method: "POST",
        headers: { cookie: `session=${fixture.browser.session}`, "content-type": "application/json" },
        body: JSON.stringify({ manifest_version: null }),
      });

      expect(asBrowser.status).toBe(403);
    });
  });

  // ── Coalescing ─────────────────────────────────────────────────────────────────────────────────

  describe("coalescing", () => {
    it("turns ten concurrent pulses for one Vault into one job, nine of them reused", async () => {
      const fixture = await enrol();

      const answers = await Promise.all(Array.from({ length: 10 }, () => pulse(fixture, null)));

      // The whole property, stated as two numbers: one job, and nine honest reports of having
      // joined it rather than created it.
      const jobs = await fanOutJobsFor(api.queuePrefix, fixture.scope.vaultId);
      expect(jobs).toHaveLength(1);
      expect(answers.filter((answer) => answer.refresh.reused)).toHaveLength(9);
      expect(answers.filter((answer) => !answer.refresh.reused)).toHaveLength(1);
      // **The job id is the Vault id, bare**  — that single fact is the mechanism, and
      // there is no lock and no in-flight table anywhere for it to be implemented in.
      expect(String(jobs[0]?.id)).toBe(fixture.scope.vaultId);
      expect(jobs[0]?.name).toBe("vault-refresh");
      for (const answer of answers) expect(answer.refresh.state).toBe("queued");
    });

    it("archive work coalesces independently and ordinary unprioritized long reads run first", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);
      const operationId = newUuidV7();
      const queue = api.app.get(RefreshQueue);
      const requested = await Promise.all(Array.from({ length: 10 }, () => queue.enqueueArchive(fixture.scope, connectionId, operationId)));
      expect(requested.filter(answer => answer.reused)).toHaveLength(9);
      await queue.requestRead(fixture.scope, connectionId, REFRESH_LONG_QUEUE);
      const jobs = await refreshLongJobsFor(api.queuePrefix, fixture.scope.vaultId);
      expect(jobs).toHaveLength(2);
      expect(jobs.find(job => job.data.kind === "archive-read")?.opts.priority).toBe(1);
      expect(jobs.find(job => job.data.kind === "connection-read")?.opts.priority ?? 0).toBe(0);
      expect(await queue.archiveState(fixture.scope, connectionId, operationId)).toBe("queued");
      const held = holdOneJob(api.queuePrefix, REFRESH_LONG_QUEUE);
      try { expect((await held.started).data.kind).toBe("connection-read"); }
      finally { await held.close(); }
    });

    it("does not collapse into Prepare's key — a pulse and a miss are two jobs on two queues [spec L3]", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);
      const outcome = await reconcileLive(
        reconciliation,
        schema,
        fixture.scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "absent", path: "fixture/absent.md" })]),
      );
      expect(outcome.reconciled).toBe(true);

      await pulse(fixture, null);
      // The Buffer has nothing, so this is a real miss and a real unit of preparation.
      expect((await fixture.client.post("/api/device/prepare", { paths: ["fixture/absent.md"] })).status).toBe(200);

      // Two jobs for one Vault, because they coalesce different things: the Vault's reads, and one
      // file's worth of work. Collapsing the keys would either over-coalesce distinct files or
      // under-coalesce a Vault's reads.
      //
      // ⚠ **And on two queues**: the miss has a person waiting on it, so
      // it lands on `prepare`, and the ordinary read never does — one Device's restore no longer sits
      // in front of anybody's read.
      const fanOuts = await fanOutJobsFor(api.queuePrefix, fixture.scope.vaultId);
      const prepares = await prepareJobsFor(api.queuePrefix, fixture.scope.vaultId);
      expect(fanOuts.map((job) => job.name)).toEqual(["vault-refresh"]);
      expect(String(fanOuts[0]?.id)).toBe(fixture.scope.vaultId);
      expect(prepares.map((job) => job.name)).toEqual(["preparation"]);
      expect(String(prepares[0]?.id)).toContain(connectionId);
    });

    it("coalesces per Vault and not across them — two Vaults are two jobs", async () => {
      const first = await enrol();
      const second = await enrol();

      await pulse(first, null);
      await pulse(second, null);

      expect(await fanOutJobsFor(api.queuePrefix, first.scope.vaultId)).toHaveLength(1);
      expect(await fanOutJobsFor(api.queuePrefix, second.scope.vaultId)).toHaveLength(1);
    });
  });

  // ── The fan-out ───────────────────────────────────────────────────────────────────────────────

  /**
   * **A job per Connection, fanned out**. The pulse leaves one fan-out job;
   * the fan-out is then run by the real consumer on the very job the pulse left — taken off Redis
   * through the harness's own handle — and what it left behind is read the same way. No worker runs,
   * so no read is taken off the queue before it is counted.
   */
  describe("the fan-out", () => {
    const consumer = (): RefreshConsumer => api.app.get(RefreshConsumer);

    const theFanOut = async (vaultId: string): Promise<Job<RefreshJobData>> => {
      const jobs = await fanOutJobsFor(api.queuePrefix, vaultId);
      expect(jobs).toHaveLength(1);
      const job = jobs[0];
      if (!job) throw new Error("no fan-out job");
      return job;
    };

    const readIdsOf = async (vaultId: string): Promise<string[]> =>
      (await refreshJobsFor(api.queuePrefix, vaultId)).map((job) => String(job.id)).sort();

    /** Moves the Vault's last pulse an hour back, which is all "cold" is [`warmth.ts`]. */
    const coolDown = async (vaultId: string): Promise<void> => {
      await schema.query("update vaults set last_pulse_at = last_pulse_at - interval '1 hour' where id = $1", [vaultId]);
    };

    it("leaves one read per due Connection, and none for one inside its floor", async () => {
      const fixture = await enrol();
      const first = await aConnection(schema, fixture.scope);
      const second = await aConnection(schema, fixture.scope, { accountLabel: "second" });
      // Drive's floor is fifteen minutes and it was read a minute ago: no job at all.
      const floored = await aConnection(schema, fixture.scope, { sourceType: GOOGLE_DRIVE_SOURCE_TYPE });
      await schema.query("update connections set last_read_at = now() - interval '1 minute' where id = $1", [floored]);
      // Not active: never a read.
      await aConnection(schema, fixture.scope, { state: "needs_reconnect", accountLabel: "broken" });

      await pulse(fixture, null);
      // The pulse enqueued the fan-out and nothing else.
      expect(await readIdsOf(fixture.scope.vaultId)).toEqual([]);

      const outcome = await consumer().process(await theFanOut(fixture.scope.vaultId));

      expect(await readIdsOf(fixture.scope.vaultId)).toEqual([`read ${first}`, `read ${second}`].sort());
      // Arrival order is the order: `created_at asc`, deliberately.
      expect(outcome).toEqual({ kind: "fanned-out", enqueued: [first, second], coalesced: [], skippedByInterval: [floored] });
      const reads = await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId);
      expect(reads.map((job) => job.data)).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "connection-read", connectionId: first })]),
      );
    });

    it("joins a read already in flight rather than making a second one, and reports the second fan-out as coalesced", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);

      await pulse(fixture, null);
      const firstOutcome = await consumer().process(await theFanOut(fixture.scope.vaultId));
      await withFanOutQueue(api.queuePrefix, (queue) => queue.obliterate({ force: true }));
      await pulse(fixture, null);
      const secondOutcome = await consumer().process(await theFanOut(fixture.scope.vaultId));

      expect(await readIdsOf(fixture.scope.vaultId)).toEqual([`read ${connectionId}`]);
      // The read from the first fan-out is still in flight (nothing consumed it), so the second
      // fan-out's own request joins it rather than creating a second one.
      expect(firstOutcome).toMatchObject({ kind: "fanned-out", coalesced: [] });
      expect(secondOutcome).toMatchObject({ kind: "fanned-out", coalesced: [connectionId] });
    });

    it("enqueues nothing for a cold Vault", async () => {
      const fixture = await enrol();
      await aConnection(schema, fixture.scope);
      await pulse(fixture, null);
      await coolDown(fixture.scope.vaultId);

      const outcome = await consumer().process(await theFanOut(fixture.scope.vaultId));

      expect(outcome).toMatchObject({ kind: "skipped-cold" });
      expect(await readIdsOf(fixture.scope.vaultId)).toEqual([]);
    });

    it("makes a read decline when the Vault went cold after the fan-out, touching nothing", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope);
      await pulse(fixture, null);
      await consumer().process(await theFanOut(fixture.scope.vaultId));
      const [read] = await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId);
      if (!read) throw new Error("the fan-out enqueued no read");
      await coolDown(fixture.scope.vaultId);

      const outcome = await consumer().process(read);

      expect(outcome).toMatchObject({ kind: "skipped-cold" });
      const { rows } = await schema.query<{ last_read_at: Date | null; last_read_failed_at: Date | null }>(
        "select last_read_at, last_read_failed_at from connections where id = $1",
        [connectionId],
      );
      expect(rows[0]).toEqual({ last_read_at: null, last_read_failed_at: null });
    });

    it("says last_refresh_at: null even after a Connection's read ran — nothing stamps the Vault", async () => {
      const fixture = await enrol();
      await aConnection(schema, fixture.scope);
      await pulse(fixture, null);
      await consumer().process(await theFanOut(fixture.scope.vaultId));
      const [read] = await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId);
      if (!read) throw new Error("the fan-out enqueued no read");
      // Whatever the read's verdict: the old Vault job stamped `last_refresh_at` on a Source's failure too.
      await consumer().process(read).catch(() => undefined);

      const answer = await pulse(fixture, null);

      expect(answer.refresh.last_refresh_at).toBeNull();
    });

    it("preserves existing pulse field bytes alongside the optional instructions version", async () => {
      const fixture = await enrol();
      await aConnection(schema, fixture.scope);

      const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });

      // Same state, same bytes: the Vault's job is still under its bare
      // id and still `queued` when the answer is written, whatever it now does when it runs.
      const { instructions_version, ...previousFields } = await response.json() as Record<string, unknown>;
      expect(instructions_version).toMatch(/^[a-f0-9]{32}$/);
      expect(JSON.stringify(previousFields)).toBe(
        JSON.stringify({
          status: "behind",
          manifest_version: "0",
          refresh: { state: "queued", reused: false, last_refresh_at: null },
          pulse_interval_seconds: 45,
          retry_after_seconds: null,
        }),
      );
    });
  });

  describe("the long-read lane", () => {
    const consumer = (): RefreshConsumer => api.app.get(RefreshConsumer);

    const fanOut = async (vaultId: string): Promise<void> => {
      const [job] = await fanOutJobsFor(api.queuePrefix, vaultId);
      if (!job) throw new Error("no fan-out job");
      await consumer().process(job);
      await withFanOutQueue(api.queuePrefix, (queue) => queue.obliterate({ force: true }));
    };

    const idsOf = (jobs: readonly Job<RefreshJobData>[]): string[] => jobs.map((job) => String(job.id)).sort();

    it("is declared by Notion and native Slack — native Jira is not [jira-connector spec §1]", () => {
      const long = api.app
        .get(SourceRegistry)
        .list()
        .filter((plugin) => plugin.longReads)
        .map((plugin) => plugin.sourceType)
        .sort();
      expect(long).toEqual([NOTION_SOURCE_TYPE, SLACK_SOURCE_TYPE].sort());
    });

    it("puts a long Source's read on refresh-long and every other read on refresh", async () => {
      const fixture = await enrol();
      const jira = await aConnection(schema, fixture.scope, { sourceType: JIRA_SOURCE_TYPE });
      const notion = await aConnection(schema, fixture.scope, { sourceType: NOTION_SOURCE_TYPE });
      const ordinary = await aConnection(schema, fixture.scope);

      await pulse(fixture, null);
      await fanOut(fixture.scope.vaultId);

      expect(idsOf(await refreshLongJobsFor(api.queuePrefix, fixture.scope.vaultId))).toEqual([`read ${notion}`]);
      expect(idsOf(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId))).toEqual(
        [`read ${jira}`, `read ${ordinary}`].sort(),
      );
    });

    it("still joins a long read in flight, and the dashboard's look still sees it", async () => {
      const fixture = await enrol();
      const notion = await aConnection(schema, fixture.scope, { sourceType: NOTION_SOURCE_TYPE });
      const ordinary = await aConnection(schema, fixture.scope);

      await pulse(fixture, null);
      await fanOut(fixture.scope.vaultId);
      await pulse(fixture, null);
      await fanOut(fixture.scope.vaultId);

      expect(idsOf(await refreshLongJobsFor(api.queuePrefix, fixture.scope.vaultId))).toEqual([`read ${notion}`]);
      const states = await api.app.get(RefreshQueue).statesFor(fixture.scope, [notion, ordinary]);
      expect(Object.fromEntries(states)).toEqual({ [notion]: "queued", [ordinary]: "queued" });
    });

    it("does not delay a read on refresh while every refresh-long slot holds a long read", async () => {
      const fixture = await enrol();
      // Three long reads for a two-slot lane: two held, one waiting behind them.
      for (const accountLabel of ["one", "two", "three"]) {
        await aConnection(schema, fixture.scope, { sourceType: NOTION_SOURCE_TYPE, accountLabel });
      }
      const ordinary = await aConnection(schema, fixture.scope);
      await pulse(fixture, null);
      await fanOut(fixture.scope.vaultId);

      const long = [holdOneJob(api.queuePrefix, REFRESH_LONG_QUEUE), holdOneJob(api.queuePrefix, REFRESH_LONG_QUEUE)];
      const read = holdOneJob(api.queuePrefix, REFRESH_QUEUE);
      try {
        await Promise.all(long.map((held) => held.started));
        const started = await read.started;
        expect(String(started.id)).toBe(`read ${ordinary}`);
        const waiting = await withRefreshLongQueue(api.queuePrefix, (queue) => queue.getWaitingCount());
        expect(waiting).toBe(1);
      } finally {
        for (const held of [...long, read]) await held.close();
      }
    });
  });

  describeWithFork("the experimental lane [airweave-all-sources spec §4]", () => {
    const fanOut = async (vaultId: string): Promise<void> => {
      const [job] = await fanOutJobsFor(api.queuePrefix, vaultId);
      if (!job) throw new Error("no fan-out job");
      await api.app.get(RefreshConsumer).process(job);
      await withFanOutQueue(api.queuePrefix, (queue) => queue.obliterate({ force: true }));
    };

    const idsOf = (jobs: readonly Job<RefreshJobData>[]): string[] => jobs.map((job) => String(job.id)).sort();

    it("puts an experimental Source's read on refresh-experimental, and nobody else's", async () => {
      const fixture = await enrol();
      const slab = await aConnection(schema, fixture.scope, { sourceType: SLAB_SOURCE_TYPE });
      const notion = await aConnection(schema, fixture.scope, { sourceType: NOTION_SOURCE_TYPE });
      const ordinary = await aConnection(schema, fixture.scope);

      await pulse(fixture, null);
      await fanOut(fixture.scope.vaultId);

      expect(idsOf(await refreshExperimentalJobsFor(api.queuePrefix, fixture.scope.vaultId))).toEqual([`read ${slab}`]);
      expect(idsOf(await refreshLongJobsFor(api.queuePrefix, fixture.scope.vaultId))).toEqual([`read ${notion}`]);
      expect(idsOf(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId))).toEqual([`read ${ordinary}`]);
      // And the dashboard's look finds it there.
      const states = await api.app.get(RefreshQueue).statesFor(fixture.scope, [slab]);
      expect(Object.fromEntries(states)).toEqual({ [slab]: "queued" });
    });
  });

  // ── retry_after_seconds ────────────────────────────────────────────────────────────────────────

  describe("retry_after_seconds", () => {
    it("is sent while a refresh is running and withheld at rest — the loop's one branch", async () => {
      const fixture = await enrol();

      // At rest: the pulse created the job, nothing is running it, and there is no number for the
      // Device to act on. Anything else would be a field nobody reads.
      const atRest = await pulse(fixture, null);
      expect(atRest.refresh.state).toBe("queued");
      expect(atRest.retry_after_seconds).toBeNull();

      const held = holdOneJob(api.queuePrefix, FAN_OUT_QUEUE);
      try {
        const running = await held.started;
        expect(String(running.id)).toBe(fixture.scope.vaultId);

        const during = await pulse(fixture, null);

        expect(during.refresh.state).toBe("running");
        expect(during.refresh.reused).toBe(true);
        // Longer than the interval, so a refresh in flight *reduces* pulse traffic rather than
        // increasing it.
        expect(during.retry_after_seconds).toBeGreaterThan(during.pulse_interval_seconds);
      } finally {
        await held.close();
      }
    });
  });

  // ── Warmth ─────────────────────────────────────────────────────────────────────────────────────

  describe("warmth", () => {
    it.each([
      ["manifest", 200, true],
      ["files/download?path=ready.md", 200, true],
      ["files/download?path=missing.md", 503, true],
      ["files/download?path=absent.md", 404, false],
      ["prepare", 200, false],
    ] as const)("continues a live pulse only for a newly confirmed Prepare after %s", async (step, status, continues) => {
      const { client, scope } = await enrol();
      const refresh = api.app.get(RefreshService);
      const lifecycle = api.app.get(ConnectionLifecycleService);
      const sourceType = "test-source";
      const { id } = await lifecycle.beginConnect(scope, { sourceType, typedName: "Local notes", config: {} });
      await lifecycle.completeConnect(scope, id, {
        providerAccountId: "local", accountName: null, nameEntersPath: false, credentialOwnerId: null,
        credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "never-sent" }) },
      });
      const files = ["ready", "missing", "other"].map(sourceObjectId =>
        anObject({ sourceType, sourceObjectId, path: `${sourceObjectId}.md` }));
      await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(id, files));
      await testObjectStorage();
      await api.app.get(DeliveryBufferService).store(scope, contentHashOf("body of ready"), new TextEncoder().encode("body of ready"));

      const prepare = (...paths: string[]) => client.post("/api/device/prepare", { paths });
      const reportMiss = async () => {
        const response = await prepare("missing.md");
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ results: [{ path: "missing.md", outcome: "queued" }] });
      };
      const sync = () => step === "prepare" ? prepare("absent.md") : client.get(`/api/device/${step}`);
      const window = WARM_INTERVALS * pulses.intervalSeconds * 1000;
      const start = Date.now();
      const at = (fraction: number) => new Date(start + Math.floor(window * fraction));
      const unit = { connectionId: id, sourceType, sourceObjectId: "missing", kind: "note" };

      // An expired pulse and a GET cannot grant a job, even when followed by a real miss.
      await pulses.pulse(scope, { manifestVersion: null }, at(-2));
      expect((await sync()).status).toBe(status);
      expect(await prepareJobsFor(api.queuePrefix, scope.vaultId)).toHaveLength(0);
      expect((await prepare("missing.md", "other.md")).status).toBe(200);
      expect((await refresh.prepareUnit(scope, unit, at(0))).kind).toBe("skipped-cold");

      // This step arrives while the pulse is live. It grants no old job permission to read.
      await pulses.pulse(scope, { manifestVersion: null }, at(-0.7));
      expect((await sync()).status).toBe(status);
      expect((await refresh.prepareUnit(scope, unit, at(0.7))).kind).toBe("skipped-cold");
      expect((await refresh.fanOut(scope, at(0.7))).kind).toBe("skipped-cold");
      expect((await refresh.readConnection(scope, id, at(0.7))).kind).toBe("skipped-cold");

      // Now the pulse itself is cold. Only an unbroken sync can renew this one coalesced job.
      vi.useFakeTimers({ toFake: ["Date"], now: at(0.7) });
      try {
        await reportMiss();
        expect(await prepareJobsFor(api.queuePrefix, scope.vaultId)).toHaveLength(2);
        expect((await refresh.prepareUnit(scope, { ...unit, sourceObjectId: "other" }, at(0.8))).kind).toBe("skipped-cold");
        expect((await refresh.prepareUnit(scope, unit, at(0.8))).kind).toBe(continues ? "read" : "skipped-cold");

        // Make the same path a real miss again even if the worker just filled the buffer.
        await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(id, "incremental", [
          anObject({ ...unit, path: "missing.md", body: "next version" }),
        ]));
        // A retry before the last GET expires cannot extend it, and a later one cannot reopen it.
        vi.setSystemTime(at(0.9));
        await reportMiss();
        vi.setSystemTime(at(1.1));
        await reportMiss();
        expect((await refresh.prepareUnit(scope, { ...unit, sourceObjectId: "other" }, at(1.2))).kind).toBe("skipped-cold");
        expect((await refresh.prepareUnit(scope, unit, at(1.2))).kind).toBe("skipped-cold");
        expect((await refresh.prepareUnit(scope, unit, at(1.8))).kind).toBe("skipped-cold");
      } finally {
        vi.useRealTimers();
      }
    });

    it("expires purely by the passage of time, with no job and no flag", async () => {
      const fixture = await enrol();
      await pulse(fixture, null);

      const { rows } = await schema.query<{ last_pulse_at: Date }>(
        "select last_pulse_at from vaults where id = $1",
        [fixture.scope.vaultId],
      );
      const stamped = rows[0]?.last_pulse_at;
      if (!stamped) throw new Error("the pulse did not stamp last_pulse_at");

      const window = WARM_INTERVALS * pulses.intervalSeconds * 1000;
      const at = (offsetMs: number): Date => new Date(stamped.getTime() + offsetMs);

      // The clock is the *only* thing that moves between these three reads. No request is made, no
      // job runs, and nothing writes a row.
      expect((await pulses.warmth(fixture.scope, at(0))).warm).toBe(true);
      expect((await pulses.warmth(fixture.scope, at(window - 1000))).warm).toBe(true);
      expect((await pulses.warmth(fixture.scope, at(window + 1000))).warm).toBe(false);
      expect((await pulses.warmth(fixture.scope, at(window + 1000))).until?.getTime()).toBe(
        stamped.getTime() + window,
      );

      // And the row is exactly as the pulse left it: reading warmth is a comparison, not a
      // transition, so nothing about the Vault changed when it went cold.
      const after = await schema.query<{ last_pulse_at: Date }>("select last_pulse_at from vaults where id = $1", [
        fixture.scope.vaultId,
      ]);
      expect(after.rows[0]?.last_pulse_at?.getTime()).toBe(stamped.getTime());
    });

    it("has no column to be wrong about — there is no cold flag on vaults", async () => {
      // The negative half of "computed on read": a boolean maintained by a job would be a second
      // source of truth for one subtraction, and it would be wrong for as long as the job was
      // behind. It cannot be wrong because it does not exist.
      const { rows } = await schema.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_schema = $1 and table_name = 'vaults'",
        [schema.name],
      );
      const columns = rows.map((row) => row.column_name);

      expect(columns).toContain("last_pulse_at");
      expect(columns.filter((column) => /warm|cold|stale/.test(column))).toEqual([]);
      // `last_refresh_at` and `last_refresh_error` are unused, kept only as a rollback window.
      expect(columns.filter((column) => column.startsWith("last_")).sort()).toEqual([
        "last_pulse_at",
        "last_refresh_at",
        "last_refresh_error",
      ]);
    });

    it("is never pulsed into existence by anything but a pulse", async () => {
      const fixture = await enrol();

      // Reads do not stamp it: a Device that only listed is not a Device asking to be refreshed.
      await fixture.client.get("/api/device/manifest");
      const before = await schema.query<{ last_pulse_at: Date | null }>(
        "select last_pulse_at from vaults where id = $1",
        [fixture.scope.vaultId],
      );
      expect(before.rows[0]?.last_pulse_at).toBeNull();

      await pulse(fixture, null);

      const after = await schema.query<{ last_pulse_at: Date | null }>(
        "select last_pulse_at from vaults where id = $1",
        [fixture.scope.vaultId],
      );
      expect(after.rows[0]?.last_pulse_at).not.toBeNull();
    });
  });

  // ── The real client-core loop ──────────────────────────────────────────────────────────────────

  describe("the shipped client's own loop", () => {
    /**
     * The **real** `runPulseLoop` and the **real** `Moat8V1Backend`, unmodified, pointed at this
     * server — and **nothing between them**.
     *
     * There used to be a `cutoverFetch` here rewriting the prototype's `/v1/vaults/{id}/pulse` onto
     * this server's route, because `packages/contract` still described the prototype and
     * `LegacyV1Backend` was the only
     * adapter there was. Both halves of that are gone: the Device contract is written against this
     * server, and the adapter for it is the one under test. Its absence is the point of this block
     * — no `fetch` is injected, so every header, body, schema parse and clamp on the wire is the
     * shipped code's.
     *
     * The loop's own `clock` is the injected one, so the pacing this asserts is the numbers the
     * loop *decided to sleep*, measured without waiting 45 seconds for any of them.
     */
    const CLIENT: ClientInfo = {
      id: newUuidV7(),
      name: "the loop under test",
      version: "9.9.9",
      platform: "test",
      kind: "cli",
    };

    /** A clock that records what the loop asked to sleep and stops it after `stopAfter` naps. */
    function recordingClock(stopAfter: number, abort: AbortController): { clock: Clock; sleeps: number[] } {
      const sleeps: number[] = [];
      return {
        sleeps,
        clock: {
          now: () => Date.now(),
          sleep: async (ms: number) => {
            sleeps.push(ms);
            if (sleeps.length >= stopAfter) abort.abort();
          },
        },
      };
    }

    const localVault = async (fixture: TestAccountFixture, manifestVersion: string | null): Promise<LocalVault> => {
      const path = await mkdtemp(join(tmpdir(), "moat8-pulse-loop-"));
      await saveState(path, { ...emptyState(), manifestVersion });
      return { vaultId: fixture.scope.vaultId, label: "loop", path };
    };

    it("paces itself by the interval the server names, and pulses this endpoint to learn it", async () => {
      const fixture = await enrol();
      const vault = await localVault(fixture, "0");
      const backend = createMoat8V1Backend({ baseUrl: api.baseUrl }).connect({
        baseUrl: api.baseUrl,
        token: fixture.accessToken,
        vaultId: fixture.scope.vaultId,
        client: CLIENT,
      });
      const abort = new AbortController();
      const { clock, sleeps } = recordingClock(3, abort);
      const seen: string[] = [];

      try {
        await runPulseLoop(backend, vault, {
          clock,
          signal: abort.signal,
          onEvent: (event) => {
            if (event.type === "pulse:sent") seen.push(event.status);
            if (event.type === "pulse:degraded") seen.push("degraded");
          },
        });

        // It reached this server rather than degrading to the 300 s fallback — which is what a 404
        // on the route would have produced, and is the failure this assertion exists to catch.
        expect(seen).toEqual(["up_to_date", "up_to_date", "up_to_date"]);
        expect(sleeps).toEqual([45_000, 45_000, 45_000]);
        // Three pulses, one job: the loop is a Device, and Devices coalesce.
        expect(await fanOutJobsFor(api.queuePrefix, fixture.scope.vaultId)).toHaveLength(1);
      } finally {
        await rm(vault.path, { recursive: true, force: true });
      }
    });

    it("waits retry_after_seconds instead of the interval while a refresh is running", async () => {
      const fixture = await enrol();
      const vault = await localVault(fixture, "0");
      // Put the job in flight *before* the loop starts, so its first pulse finds one running.
      await pulse(fixture, "0");
      const held = holdOneJob(api.queuePrefix, FAN_OUT_QUEUE);
      await held.started;

      const backend = createMoat8V1Backend({ baseUrl: api.baseUrl }).connect({
        baseUrl: api.baseUrl,
        token: fixture.accessToken,
        vaultId: fixture.scope.vaultId,
        client: CLIENT,
      });
      const abort = new AbortController();
      const { clock, sleeps } = recordingClock(1, abort);

      try {
        await runPulseLoop(backend, vault, { clock, signal: abort.signal });

        // 45 + 15: the loop reads `retry_after_seconds` in exactly one branch — `refresh.state ===
        // "running"` — and this is that branch, measured through the shipped code rather than
        // asserted about it.
        expect(sleeps).toEqual([60_000]);
      } finally {
        await held.close();
        await rm(vault.path, { recursive: true, force: true });
      }
    });
  });
});
