import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BUFFER_RETENTION_SWEEP,
  EXPIRED_DELIVERIES,
  EXPIRED_EMAIL_SIGN_IN_TOKENS,
  EXPIRED_HELD_MESSAGES,
  EXPIRED_PROVIDER_STATE,
  EXPIRED_SOURCE_OPERATION_ATTEMPTS,
  EXPIRED_OAUTH_STATES,
  EXPIRED_SESSIONS,
  EXPIRED_SETUP_CODES,
  HOUSEKEEPING_JOBS,
  LOOPS_LIFECYCLE_EMAILS,
  LOOPS_PAYMENT_ANNOUNCEMENTS,
  PENDING_PUSH_REGISTRATIONS,
} from "../../src/modules/housekeeping/housekeeping.jobs.js";
import { HousekeepingCron } from "../../src/modules/housekeeping/housekeeping.cron.js";
import { HousekeepingService } from "../../src/modules/housekeeping/housekeeping.service.js";
import { PREPARE_CONCURRENCY, REFRESH_CONCURRENCY, RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { PreparationQueue, unitKeyOf } from "../../src/modules/vault/preparation-queue.js";
import {
  CONNECTION_READ_JOB,
  PREPARATION_JOB,
  REFRESH_JOB_OPTIONS,
  type RefreshJobData,
  VAULT_REFRESH_JOB,
  connectionReadJobId,
  preparationJobId,
} from "../../src/modules/vault/refresh-jobs.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { QueueService } from "../../src/platform/queue/queue.module.js";
import { PREPARE_QUEUE, REFRESH_QUEUE } from "../../src/platform/queue/queue-names.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { withFanOutQueue, withHousekeepingQueue, withPrepareQueue, withRefreshQueue } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The `refresh` queue's failure path, and cron's list**.
 *
 * ## What a `refresh` job's body does here, and why that is not a gap in these tests
 *
 * This file's app boots with no Source registered — the Fixture ships behind a flag only
 * `integration/fixture-source.test.ts` sets  — so a Connection naming `fixture` reaches
 * `SourceRegistry.require` inside `SourceRuntime.read` and fails closed, which is the same answer a
 * deploy that dropped a plugin would get. Everything *around* that is real and is what this file
 * proves: one attempt and then a stop, a failed job kept for a day rather than for ever, a stalled
 * job failed rather than re-run, and the next pulse being the retry. None of it moved when the
 * Fixture arrived — which is what the seam was for.
 */

describeIntegration("the refresh queue and cron", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let consumer: RefreshConsumer;
  let refresh: RefreshService;
  let pulses: PulseService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    consumer = api.app.get(RefreshConsumer);
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `refresh-${seq}-${newUuidV7()}`, email: `refresh-${seq}@example.com` },
    });
  };

  const pulse = async (fixture: TestAccountFixture): Promise<{ refresh: { reused: boolean; state: string } }> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
    return (await response.json()) as { refresh: { reused: boolean; state: string } };
  };

  /** A stand-in for BullMQ's `Job` — one Connection's read — carrying only the fields the consumer reads. */
  const aRead = (vaultId: string, connectionId: string): Job<RefreshJobData> =>
    ({
      id: connectionReadJobId(connectionId),
      data: { kind: "connection-read", vaultId, connectionId, nonce: newUuidV7() },
      queueName: REFRESH_QUEUE,
    }) as unknown as Job<RefreshJobData>;

  // ── One attempt ────────────────────────────────────────────────────────────────────────────────

  describe("one attempt, then stop", () => {
    it("is one attempt as data, with no backoff, and a failed job kept for a day", () => {
      // The next pulse is the retry, 45 seconds away and free; a replay of ours would re-read a whole
      // pass over somebody's provider for a fault of ours.
      expect(REFRESH_JOB_OPTIONS).toEqual({
        attempts: 1,
        // A completed job's id must not block the next enqueue: BullMQ's duplicate check is `EXISTS`.
        removeOnComplete: true,
        // An orphaned id is never reclaimed at a Connection's grain, so a failed job expires.
        removeOnFail: { age: 86_400 },
      });
    });

    it("configures every worker to fail a stalled job rather than run a second copy of it", async () => {
      // The option, not a stall: producing one on purpose would test BullMQ's Lua, not this line.
      const worker = api.app.get(QueueService).createWorker(REFRESH_QUEUE, async () => undefined, {
        autorun: false,
        // A caller cannot turn it back on: the one line is what closes the second-copy case.
        maxStalledCount: 1,
      });
      try {
        expect(worker.opts.maxStalledCount).toBe(0);
      } finally {
        await worker.close();
      }
    });

    // The record is the log line and the metric; there is no Vault column any more
    // (nothing writes `vaults.last_refresh_error`).
    it("logs the failure on its one attempt, and writes nothing to the Vault", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope, { sourceType: "fixture" });
      await pulse(fixture);
      const vaultBefore = (await schema.query("select * from vaults where id = $1", [fixture.scope.vaultId])).rows;

      const warn = vi.spyOn(Logger.prototype, "warn");
      try {
        await expect(consumer.process(aRead(fixture.scope.vaultId, connectionId))).rejects.toThrow();
        const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(connectionId));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("fixture");
        expect(lines[0]).not.toContain("attempts");
      } finally {
        warn.mockRestore();
      }
      expect((await schema.query("select * from vaults where id = $1", [fixture.scope.vaultId])).rows).toEqual(vaultBefore);
    });

    it("touches no Source at all once the Vault has gone cold", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope, { sourceType: "fixture" });
      await pulse(fixture);

      const warmth = await pulses.warmth(fixture.scope, new Date());
      const lastPulseAt = warmth.lastPulseAt;
      if (!lastPulseAt) throw new Error("the pulse did not stamp last_pulse_at");
      const wellPastWarm = new Date(lastPulseAt.getTime() + 10 * 60 * 1000);

      // Same Connection, later clock — and the failure above becomes no work at all. The demand
      // that justified the job expired, so nothing cancels it: neither the fan-out nor the read
      // touches anything.
      expect(await refresh.fanOut(fixture.scope, wellPastWarm)).toEqual({ kind: "skipped-cold", lastPulseAt });
      expect(await refresh.readConnection(fixture.scope, connectionId, wellPastWarm)).toEqual({
        kind: "skipped-cold",
        lastPulseAt,
      });
    });

    it("says a preparation failed, not that a Vault refresh ran out of attempts", async () => {
      const fixture = await enrol();
      const connectionId = await aConnection(schema, fixture.scope, { sourceType: "fixture" });
      await pulse(fixture);
      const unit = { connectionId, sourceType: "fixture", sourceObjectId: "absent", kind: "fixture" };
      const job = {
        id: preparationJobId(fixture.scope.vaultId, unitKeyOf(unit)),
        data: { kind: "preparation", vaultId: fixture.scope.vaultId, unit, unitKey: unitKeyOf(unit), nonce: newUuidV7() },
        queueName: PREPARE_QUEUE,
      } as unknown as Job<RefreshJobData>;

      const warn = vi.spyOn(Logger.prototype, "warn");
      try {
        await expect(consumer.process(job)).rejects.toThrow();
        const lines = warn.mock.calls.map((call) => String(call[0]));
        expect(lines.some((line) => /refresh of vault/.test(line))).toBe(false);
        expect(lines.some((line) => line.includes("preparation") && line.includes(fixture.scope.vaultId))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    // ⚠ **After every test that drives the consumer by hand.** This and the next start the real
    // consumer, which has no stop — from here to the end of the file a worker is eating this
    // prefix's jobs. Each starts it itself (`start` is idempotent), so neither depends on the other.
    it(
      "runs a failing read once, keeps it failed for a day, and the next pulse is the retry",
      async () => {
        const fixture = await enrol();
        // An active Connection whose Source this build cannot read. It is the only outcome a refresh has. The
        // fan-out does not resolve its floor, so it enqueues the read, and the read is what fails.
        const connectionId = await aConnection(schema, fixture.scope, { sourceType: "fixture" });
        expect(consumer.start()).toBe(true);

        await pulse(fixture);

        const failed = await waitForFailedJob(api.queuePrefix, connectionReadJobId(connectionId));

        // One, and not a second: `attemptsMade` is BullMQ's own count, so this is what ran rather
        // than what was configured. And the failed job carries its expiry, rather than staying for
        // ever — the age itself is BullMQ's to enforce.
        expect(failed.attemptsMade).toBe(1);
        expect(failed.failedReason).toContain("fixture");
        expect(failed.removeOnFail).toEqual({ age: 86_400 });

        // And the next pulse is the retry: it creates a fan-out rather than joining one, and that
        // fan-out finds the failed read holding its id, removes it, and enqueues the read again.
        const retry = await pulse(fixture);
        expect(retry.refresh.reused).toBe(false);
        await until(async () => {
          const job = await withRefreshQueue(api.queuePrefix, (queue) => queue.getJob(connectionReadJobId(connectionId)));
          return job !== undefined && job.timestamp > failed.timestamp;
        });
      },
      40_000,
    );

    it("runs another Connection while one restore is blocked and eventually finishes every deferred job once", async () => {
      const { scope } = await enrol();
      const queue = api.app.get(PreparationQueue);
      const slow = newUuidV7();
      const gate = closedGate();
      const started: string[] = [];
      const prepare = vi.spyOn(refresh, "prepareUnit").mockImplementation(async (_, unit) => {
        if ("sourceObjectId" in unit) started.push(unit.sourceObjectId);
        if (unit.connectionId === slow) await gate.promise;
        return { kind: "read" };
      });
      consumer.start();
      const ids = Array.from({ length: PREPARE_CONCURRENCY + 2 }, (_, index) => String(index));
      try {
        for (const id of ids) {
          await queue.enqueue(scope, { connectionId: slow, sourceType: "notion", sourceObjectId: id, kind: "page" }, false);
        }
        await queue.enqueue(scope, { connectionId: newUuidV7(), sourceType: "gmail", sourceObjectId: "mail", kind: "message" }, false);
        await until(async () => started.includes("mail") || started.length >= PREPARE_CONCURRENCY, 5_000);
        expect(started).toContain("mail");
        expect(started.filter((id) => id !== "mail").length).toBeLessThan(PREPARE_CONCURRENCY);
        expect((await queue.enqueue(scope, { connectionId: slow, sourceType: "notion", sourceObjectId: ids.at(-1)!, kind: "page" }, false)).reused).toBe(true);
      } finally {
        gate.resolve();
        await until(async () => (await queue.pending(scope)).length === 0);
        prepare.mockRestore();
      }
      expect(started.sort()).toEqual([...ids, "mail"].sort());
    });

    /**
     * ⚠⚠ **A queue full of preparations does not delay a read, and the other way round**. The consumer is the real one, already started above; only what a job *does* is held,
     * so every slot of one queue can be made busy on purpose. What is asserted is Redis's own count
     * of each queue, read through the harness's handles.
     */
    it("consumes preparations, reads and fan-outs side by side, each progressing while another is saturated", async () => {
      expect(consumer.start()).toBe(true);
      // A job *does* nothing but wait on its queue's gate, which is open unless a test closed it.
      const gates = { prepare: closedGate(), read: closedGate() };
      gates.prepare.resolve();
      gates.read.resolve();
      const prepare = vi.spyOn(refresh, "prepareUnit").mockImplementation(async () => {
        await gates.prepare.promise;
        return { kind: "read" };
      });
      const read = vi.spyOn(refresh, "readConnection").mockImplementation(async () => {
        await gates.read.promise;
        return { kind: "skipped-cold", lastPulseAt: null };
      });
      const fanOut = vi.spyOn(refresh, "fanOut").mockImplementation(async () => ({
        kind: "fanned-out",
        enqueued: [],
        coalesced: [],
        skippedByInterval: [],
      }));
      const readJob = async (): Promise<string> => {
        const connectionId = newUuidV7();
        const data: RefreshJobData = { kind: "connection-read", vaultId: newUuidV7(), connectionId, nonce: newUuidV7() };
        const jobId = connectionReadJobId(connectionId);
        await withRefreshQueue(api.queuePrefix, (queue) => queue.add(CONNECTION_READ_JOB, data, { ...REFRESH_JOB_OPTIONS, jobId }));
        return jobId;
      };
      const fanOutJob = async (): Promise<string> => {
        const vaultId = newUuidV7();
        const data: RefreshJobData = { kind: "vault-refresh", vaultId, nonce: newUuidV7() };
        await withFanOutQueue(api.queuePrefix, (queue) => queue.add(VAULT_REFRESH_JOB, data, { ...REFRESH_JOB_OPTIONS, jobId: vaultId }));
        return vaultId;
      };
      const prepareJob = async (): Promise<string> => {
        const vaultId = newUuidV7();
        const unit = { connectionId: newUuidV7(), sourceType: "fixture" };
        const data: RefreshJobData = { kind: "preparation", vaultId, unit, unitKey: unitKeyOf(unit), nonce: newUuidV7() };
        const jobId = preparationJobId(vaultId, data.unitKey);
        await withPrepareQueue(api.queuePrefix, (queue) => queue.add(PREPARATION_JOB, data, { ...REFRESH_JOB_OPTIONS, jobId }));
        return jobId;
      };
      const activeOn = (use: typeof withRefreshQueue): Promise<number> => use(api.queuePrefix, (queue) => queue.getActiveCount());
      const goneFrom = async (use: typeof withRefreshQueue, jobId: string): Promise<void> => {
        await until(async () => (await use(api.queuePrefix, (queue) => queue.getJob(jobId))) === undefined);
      };

      try {
        // Every `prepare` slot busy, and one more waiting behind them: a read still runs to completion.
        gates.prepare = closedGate();
        for (let i = 0; i < PREPARE_CONCURRENCY + 1; i++) await prepareJob();
        await until(async () => (await activeOn(withPrepareQueue)) === PREPARE_CONCURRENCY);
        await goneFrom(withRefreshQueue, await readJob());
        expect(await activeOn(withPrepareQueue)).toBe(PREPARE_CONCURRENCY);

        // Every `refresh` slot busy: a preparation still runs to completion.
        gates.prepare.resolve();
        gates.read = closedGate();
        for (let i = 0; i < REFRESH_CONCURRENCY + 1; i++) await readJob();
        await until(async () => (await activeOn(withRefreshQueue)) === REFRESH_CONCURRENCY);
        await goneFrom(withPrepareQueue, await prepareJob());
        expect(await activeOn(withRefreshQueue)).toBe(REFRESH_CONCURRENCY);

        // ⚠ And with every `refresh` slot still held by a long read, a fan-out still runs: on `refresh` it would wait behind them, and no Vault would
        // enqueue anything until one of them ended.
        await goneFrom(withFanOutQueue, await fanOutJob());
        expect(await activeOn(withRefreshQueue)).toBe(REFRESH_CONCURRENCY);
      } finally {
        gates.prepare.resolve();
        gates.read.resolve();
        prepare.mockRestore();
        read.mockRestore();
        fanOut.mockRestore();
      }
    }, 30_000);
  });

  // ── Cron ───────────────────────────────────────────────────────────────────────────────────────

  describe("cron's list", () => {
    it("is exactly twelve chores, named, and nothing for warmth", () => {
      // It was three. And it is on this list rather than beside the burn because an abandoned flow leaves a
      // *Connection* behind, and only a sweep can repair one. the person who abandoned it is by
      // definition not coming back. The fifth is **`expired-email-sign-in-tokens`**, added: a spent magic link's row refuses a replay for fifteen minutes and
      // is dead weight after that, so without it the table grew by a row per sign-in forever. Both
      // were decisions, which is exactly what this assertion makes them. The sixth is
      // **`expired-deliveries`**: a Device's delivery confirmation older than the boards' window
      // answers no question anyone asks. A Telegram group's messages held for a verdict that never came are deleted unread
      // after three days. a promise the group list makes, not a reclaim. The eighth resumes
      // uncertain push registration/cleanup without guessing provider absence. The
      // ninth tells Loops about a committed payment, once. The tenth reclaims
      // expired Platform provider state, including spent-refresh replay evidence.
      // The eleventh sends the lifecycle emails — setup reminders and plan notices — through Loops,
      // each once.
      expect(HOUSEKEEPING_JOBS.map((job) => job.name)).toEqual([
        EXPIRED_SOURCE_OPERATION_ATTEMPTS,
        EXPIRED_PROVIDER_STATE,
        PENDING_PUSH_REGISTRATIONS,
        BUFFER_RETENTION_SWEEP,
        EXPIRED_SESSIONS,
        EXPIRED_SETUP_CODES,
        EXPIRED_OAUTH_STATES,
        EXPIRED_EMAIL_SIGN_IN_TOKENS,
        EXPIRED_DELIVERIES,
        EXPIRED_HELD_MESSAGES,
        LOOPS_PAYMENT_ANNOUNCEMENTS,
        LOOPS_LIFECYCLE_EMAILS,
      ]);
      // No chore anywhere in the list is about warmth.
      expect(HOUSEKEEPING_JOBS.filter((job) => /warm|cold|pulse|refresh/.test(job.name))).toEqual([]);
    });

    it("runs the flow sweep often enough to be a repair rather than a reclaim", () => {
      // Five minutes, not the hour its `expired-*` neighbours use. A `state` record lives ten
      // minutes, and until it is swept an abandoned first connect sits in the user's
      // list saying `connecting` with nothing happening — an hour of which is an hour of a screen
      // that looks broken.
      const sweep = HOUSEKEEPING_JOBS.find((job) => job.name === EXPIRED_OAUTH_STATES);
      expect(sweep?.everyMs).toBe(5 * 60 * 1000);
    });

    it("registers those twelve schedulers and removes anything else it finds", async () => {
      // A scheduler left behind by a rolled-back deploy: it fires a job name this build does not
      // know, forever, unless somebody looks. `start` is what looks.
      await withHousekeepingQueue(api.queuePrefix, async (queue) => {
        await queue.upsertJobScheduler(
          "warmth-sweep",
          { every: 60_000 },
          { name: "warmth-sweep", data: { job: "warmth-sweep" } },
        );
      });

      expect(await api.app.get(HousekeepingCron).start()).toBe(true);

      const keys = await withHousekeepingQueue(api.queuePrefix, async (queue) =>
        (await queue.getJobSchedulers()).map((scheduler) => scheduler.key).sort(),
      );
      expect(keys).toEqual(
        [
          EXPIRED_SOURCE_OPERATION_ATTEMPTS,
        EXPIRED_PROVIDER_STATE,
          PENDING_PUSH_REGISTRATIONS,
          BUFFER_RETENTION_SWEEP,
          EXPIRED_SESSIONS,
          EXPIRED_SETUP_CODES,
          EXPIRED_OAUTH_STATES,
          EXPIRED_EMAIL_SIGN_IN_TOKENS,
          EXPIRED_DELIVERIES,
          EXPIRED_HELD_MESSAGES,
          LOOPS_PAYMENT_ANNOUNCEMENTS,
          LOOPS_LIFECYCLE_EMAILS,
        ].sort(),
      );
    });

    it("runs each of the twelve for real, and fails closed on a name it does not know", async () => {
      const housekeeping = api.app.get(HousekeepingService);
      const now = new Date();

      for (const name of [
        EXPIRED_SOURCE_OPERATION_ATTEMPTS,
        EXPIRED_PROVIDER_STATE,
        PENDING_PUSH_REGISTRATIONS,
        BUFFER_RETENTION_SWEEP,
        EXPIRED_SESSIONS,
        EXPIRED_SETUP_CODES,
        EXPIRED_OAUTH_STATES,
        EXPIRED_EMAIL_SIGN_IN_TOKENS,
        EXPIRED_DELIVERIES,
        EXPIRED_HELD_MESSAGES,
        LOOPS_PAYMENT_ANNOUNCEMENTS,
        LOOPS_LIFECYCLE_EMAILS,
      ]) {
        const result = await housekeeping.run(name, now);
        expect(result).toEqual({ job: name, collected: expect.any(Number) });
      }

      // There is no warmth chore to run, and asking for one is an error rather than a quiet
      // success — which is what makes `housekeeping.jobs.ts` the list rather than a suggestion.
      await expect(housekeeping.run("warmth-sweep", now)).rejects.toThrow(/no housekeeping job named/);
    });

    it("collects a spent magic link's row once it can no longer be replayed, and not before", async () => {
      // The loop above proves each chore *runs*. and a sweep
      // that quietly collected nothing would pass every assertion up to here. Two rows: one whose
      // fifteen minutes are up, one still inside them.
      const spent = newUuidV7();
      const live = newUuidV7();
      await schema.query(
        "insert into email_sign_in_tokens (id, jti, expires_at) values " +
          "($1, $2, now() - interval '1 minute'), ($3, $4, now() + interval '10 minutes')",
        [newUuidV7(), spent, newUuidV7(), live],
      );

      const result = await api.app.get(HousekeepingService).run(EXPIRED_EMAIL_SIGN_IN_TOKENS, new Date());
      expect(result).toEqual({ job: EXPIRED_EMAIL_SIGN_IN_TOKENS, collected: 1 });

      // The live one survives — the row is what refuses a second click on a link that still opens.
      const { rows } = await schema.query<{ jti: string }>("select jti from email_sign_in_tokens");
      expect(rows.map((row) => row.jti)).toEqual([live]);
    });
  });
});

/** A promise and the function that settles it — `Promise.withResolvers`, which ES2023's lib lacks. */
function closedGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Polls until `condition` holds, or fails after `ms`. */
async function until(condition: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Polls until a `refresh` job has failed. */
async function waitForFailedJob(
  prefix: string,
  jobId: string,
): Promise<{ attemptsMade: number; failedReason: string; timestamp: number; removeOnFail: unknown }> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = await withRefreshQueue(prefix, async (queue) => {
      const job = await queue.getJob(jobId);
      if (!job) return undefined;
      // The worker can finish between loading the Job and checking its state. Reload its fields
      // after observing the terminal state rather than returning a pre-failure attemptsMade.
      const failed = (await job.getState()) === "failed" ? await queue.getJob(jobId) : undefined;
      return failed
        ? {
            attemptsMade: failed.attemptsMade,
            failedReason: failed.failedReason ?? "",
            timestamp: failed.timestamp,
            removeOnFail: failed.opts.removeOnFail,
          }
        : undefined;
    });
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`the job ${jobId} never reached the failed set`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
