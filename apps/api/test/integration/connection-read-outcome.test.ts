import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { FIXTURE_FILE_KIND, FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import type { RefreshJobData } from "../../src/modules/vault/refresh-jobs.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { REFRESH_QUEUE } from "../../src/platform/queue/queue-names.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **One dead Source no longer starves the others, and each Connection records its own outcome**.
 *
 * Before this, `refreshVault`'s loop was `for (const c of connections) await this.#enumerate(...)`
 * with no `try`, and `#land` threw on a failed read — so the **first** broken Connection ended the
 * whole Vault's read, every pulse, for every other Connection the person had. The two timestamps
 * this file asserts over would have been lies under that loop, which is why the fix and the columns
 * landed together.
 *
 * ## What is deliberately proven here rather than in `refresh-and-cron.test.ts`
 *
 * That file boots with **no Source registered**, so every read it makes fails inside
 * `SourceRegistry.require` — which, after this change, is an *infrastructure* failure and not a
 * Source's. It still proves the one attempt and its log line. What it cannot show is the
 * distinction this file is about, because it has no Source that can fail *as a Source*.
 *
 * Here the Fixture is registered, and a Connection pointed at a directory that is not there is a
 * genuine `fatal` from the plugin's own classifier — the same shape a mailbox we were locked out of
 * produces, arrived at without a stub anywhere in the path.
 *
 * ## Why the service is called directly and no worker is started
 *
 * The claim is about one Connection's read, not about BullMQ, and a polled assertion would test the
 * scheduler. Where the *job's* verdict is the claim — "a failed Source is no longer a failed job" —
 * the consumer is driven directly on a job, which is the same door
 * `refresh-and-cron.test.ts` uses and for the same reason.
 */

interface ReadStamps {
  readonly last_read_at: Date | null;
  readonly last_read_failed_at: Date | null;
  readonly last_read_outcome: string | null;
}

describeIntegration("what one Connection's last read says", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let consumer: RefreshConsumer;
  const temporaryDirectories: string[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    // The same flag `integration/fixture-source.test.ts` sets, and the only thing that puts the
    // Fixture in the registry [`source-catalog.ts`]. There is no test-only `register` call.
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { FIXTURE_SOURCE_ENABLED: "true" } });
    refresh = api.app.get(RefreshService);
    consumer = api.app.get(RefreshConsumer);
  }, 60_000);

  afterAll(async () => {
    await api.close();
    await google.close();
    for (const directory of temporaryDirectories) await rm(directory, { recursive: true, force: true });
  });

  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `read-outcome-${newUuidV7()}`, email: `read-outcome-${newUuidV7()}@example.com` },
    });
  };

  /** A directory with one file in it — a Source that can be read. */
  const aReadableDirectory = async (): Promise<string> => {
    const directory = await mkdtemp(join(tmpdir(), "moat8-read-outcome-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "kept.md"), "the hedge needs cutting", "utf8");
    return directory;
  };

  /**
   * A path that is not there. `listRelativePaths` throws `FixtureDirectoryUnreadable`, the plugin's
   * own classifier answers `fatal`, and the runtime returns a `failed` enumeration — a Source
   * failing as a Source, with no double anywhere in the path [`fixture-source.ts`].
   */
  const anUnreadableDirectory = (): string => join(tmpdir(), `moat8-read-outcome-absent-${newUuidV7()}`);

  /** The connect flow minus the OAuth callback this build does not have — `fixture-source.test.ts`'s. */
  const connect = async (fixture: TestAccountFixture, directory: string): Promise<string> => {
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(fixture.scope, {
      sourceType: FIXTURE_SOURCE_TYPE,
      typedName: "local samples",
      config: { directory },
    });
    await lifecycle.completeConnect(fixture.scope, created.id, {
      providerAccountId: directory,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "the-fixture-never-sends-this" }) },
    });
    return created.id;
  };

  /** Warms the Vault the way a Device does. Nothing consumes the job this enqueues — see the header. */
  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const stampsOf = async (connectionId: string): Promise<ReadStamps> => {
    const { rows } = await schema.query<ReadStamps>(
      "select last_read_at, last_read_failed_at, last_read_outcome from connections where id = $1",
      [connectionId],
    );
    const row = rows[0];
    if (!row) throw new Error(`no connection ${connectionId}`);
    return row;
  };

  /**
   * The read order, asserted rather than assumed. `ConnectionsRepository.list` orders by
   * `created_at`, and every claim below about a sibling depends on the broken Connection being
   * reached **first** — so a tie at microsecond resolution must fail this loudly instead of quietly
   * proving nothing.
   */
  const expectReadFirst = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    const listed = await new ConnectionsRepository(schema.db).list(fixture.scope);
    expect(listed[0]?.id).toBe(connectionId);
  };

  /** A stand-in for BullMQ's `Job` — one Connection's read — carrying only the fields the consumer reads. */
  const aRead = (vaultId: string, connectionId: string): Job<RefreshJobData> =>
    ({
      id: `read ${connectionId}`,
      data: { kind: "connection-read", vaultId, connectionId, nonce: newUuidV7() },
      queueName: REFRESH_QUEUE,
    }) as unknown as Job<RefreshJobData>;

  // ── The defect the columns are built on ────────────────────────────────────────────────────────

  describe("a Connection that cannot be read", () => {
    it("does not stop the Vault's other Connections from being read", async () => {
      const fixture = await enrol();
      // Broken **first**, so that the old loop's abort would have cost the second one its read.
      const broken = await connect(fixture, anUnreadableDirectory());
      const healthy = await connect(fixture, await aReadableDirectory());
      await expectReadFirst(fixture, broken);
      await pulse(fixture);

      const outcome = await readVault(refresh, fixture.scope, new Date());

      // Both were attempted, one of them failed, and neither read threw.
      expect(outcome).toEqual({ kind: "refreshed", connections: 2, failedReads: 1, skippedByInterval: 0 });
      // Each read is its own job now, and each job's verdict is its own Connection's
      //  — the broken one cannot colour the healthy one's.
      expect(await consumer.process(aRead(fixture.scope.vaultId, broken))).toEqual({ kind: "failed" });
      expect(await consumer.process(aRead(fixture.scope.vaultId, healthy))).toEqual({ kind: "read" });
      // And the healthy one's files actually landed — "attempted" is not the claim, "read" is.
      const { rows } = await schema.query<{ count: string }>(
        "select count(*)::text as count from manifest_files where connection_id = $1",
        [healthy],
      );
      expect(rows[0]?.count).toBe("1");
    });

    it("stamps its own failure, and the Connection beside it stamps its own success", async () => {
      const fixture = await enrol();
      const broken = await connect(fixture, anUnreadableDirectory());
      const healthy = await connect(fixture, await aReadableDirectory());
      await pulse(fixture);

      const now = new Date();
      await readVault(refresh, fixture.scope, now);

      // Exactly one column each. The dashboard's second line is `failed > read`, so a stamp on the
      // wrong path is not a cosmetic error — it is the card saying the opposite of what happened.
      const brokenStamps = await stampsOf(broken);
      expect(brokenStamps.last_read_at).toBeNull();
      expect(brokenStamps.last_read_failed_at?.getTime()).toBe(now.getTime());
      // ⚠ The word beside the stamp is the classifier's own — `fatal` is what an unreadable
      // directory is filed under — and it is the only thing about the failure that reaches a
      // column. The prose stays in the log line [T6, eng-board cause design].
      expect(brokenStamps.last_read_outcome).toBe("fatal");

      const healthyStamps = await stampsOf(healthy);
      expect(healthyStamps.last_read_failed_at).toBeNull();
      expect(healthyStamps.last_read_outcome).toBeNull();
      expect(healthyStamps.last_read_at?.getTime()).toBe(now.getTime());
    });

    it("is not a failed job — the job completes with the Connection's verdict", async () => {
      const fixture = await enrol();
      const broken = await connect(fixture, anUnreadableDirectory());
      await pulse(fixture);

      // The **final** attempt: if a failed Source still failed the job, this is where the consumer
      // would log the job out of attempts and rethrow. It resolves instead, with the Connection's verdict.
      await expect(consumer.process(aRead(fixture.scope.vaultId, broken))).resolves.toEqual({ kind: "failed" });
    });

    it("clears the failure line on the next read, without erasing that the failure happened", async () => {
      const fixture = await enrol();
      const directory = anUnreadableDirectory();
      const connectionId = await connect(fixture, directory);
      await pulse(fixture);

      const failedAt = new Date();
      await readVault(refresh, fixture.scope, failedAt);
      expect((await stampsOf(connectionId)).last_read_failed_at?.getTime()).toBe(failedAt.getTime());
      expect((await stampsOf(connectionId)).last_read_outcome).toBe("fatal");

      // The next pulse is the whole of the recovery: no backoff of ours, no consecutive count.
      await mkdir(directory, { recursive: true });
      temporaryDirectories.push(directory);
      await writeFile(join(directory, "back.md"), "the hedge is cut", "utf8");

      const readAt = new Date(failedAt.getTime() + 1_000);
      await readVault(refresh, fixture.scope, readAt);

      const stamps = await stampsOf(connectionId);
      // Both are set, and `read > failed` is what turns the line off. The failure is not erased:
      // a success is expressed by moving past it, which is why neither write clears the other.
      expect(stamps.last_read_failed_at?.getTime()).toBe(failedAt.getTime());
      expect(stamps.last_read_at?.getTime()).toBe(readAt.getTime());
      // Unlike the timestamp, the word IS cleared: "when did it last fail" is history, "why is it
      // failing" is state, and a stale `fatal` on a Connection that reads fine would be a board
      // naming a cause that no longer exists.
      expect(stamps.last_read_outcome).toBeNull();
    });
  });

  // ── What still fails the job ───────────────────────────────────────────────────────────────────

  describe("a failure that is ours", () => {
    it("fails its own Connection's job, and leaves the sibling's read alone", async () => {
      const fixture = await enrol();
      // `fixture` is `test/support`'s word for a test row and is registered under no plugin, so
      // `SourceRegistry.require` fails closed — the same answer a deploy that dropped a plugin
      // gets, and the kind of failure that is ours rather than the provider's.
      const ours = await aConnection(schema, fixture.scope, { sourceType: "fixture" });
      const healthy = await connect(fixture, await aReadableDirectory());
      await expectReadFirst(fixture, ours);
      await pulse(fixture);

      await expect(consumer.process(aRead(fixture.scope.vaultId, ours))).rejects.toThrow(/no Source is registered/);
      // Isolation is not only for Sources: the other Connection is another job, and it reads.
      await expect(consumer.process(aRead(fixture.scope.vaultId, healthy))).resolves.toEqual({ kind: "read" });
      expect((await stampsOf(healthy)).last_read_at).not.toBeNull();
      expect((await stampsOf(ours)).last_read_at).toBeNull();
    });
  });

  // ── The other path through `#land` ─────────────────────────────────────────────────────────────

  describe("a repair", () => {
    it("stamps neither timestamp, because an addressed read is not a pass", async () => {
      const fixture = await enrol();
      const directory = await aReadableDirectory();
      const connectionId = await connect(fixture, directory);
      await pulse(fixture);

      const enumeratedAt = new Date();
      await readVault(refresh, fixture.scope, enumeratedAt);
      const afterPass = await stampsOf(connectionId);

      // `prepare: byObject` — one object by its provider-side id, which is the file's path relative
      // to the configured directory.
      const preparedAt = new Date(enumeratedAt.getTime() + 1_000);
      const outcome = await refresh.prepareUnit(
        fixture.scope,
        { connectionId, sourceType: FIXTURE_SOURCE_TYPE, sourceObjectId: "kept.md", kind: FIXTURE_FILE_KIND },
        preparedAt,
      );

      expect(outcome).toEqual({ kind: "read" });
      // ⚠ **This assertion used to be the opposite, and it was reversed on purpose**. It said *"the card says Last read, not last
      // fully enumerated, and a repair reached the Source exactly as a listing does"* — and the
      // stamp it proved is the one the read floor is measured from, so a repair of one file
      // postponed the next pass of the whole Connection. *Last read* now means *when a pass last
      // checked the Source for new content*, and a fetch of one named object did not.
      expect(await stampsOf(connectionId)).toEqual(afterPass);
      expect(afterPass.last_read_at?.getTime()).toBe(enumeratedAt.getTime());
    });
  });
});
