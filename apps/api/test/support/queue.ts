import { Queue, Worker } from "bullmq";
import type { Job } from "bullmq";
import { Redis } from "ioredis";
import {
  FAN_OUT_QUEUE,
  HOUSEKEEPING_QUEUE,
  PREPARE_QUEUE,
  QUEUE_NAMES,
  type QueueName,
  REFRESH_EXPERIMENTAL_QUEUE,
  REFRESH_LONG_QUEUE,
  REFRESH_QUEUE,
} from "../../src/platform/queue/queue-names.js";
import type { RefreshJobData } from "../../src/modules/vault/refresh-jobs.js";

/**
 * The **real** Redis from `docker-compose.dev.yml`, for the integration suite. There is no in-memory queue anywhere in this repo and there should
 * not be one — the coalescing under test *is* a property of BullMQ's job-id check, and a fake that
 * agreed with whatever the server did would prove the suite ran rather than that ten pulses make
 * one job.
 *
 * Like `integration-env.ts` and `object-storage.ts`, this file reads `process.env` directly; the
 * app's "only `platform/config` reads the environment" rule governs `apps/api/src`, not its harness.
 *
 * **Isolation is by prefix.** `bootApi` points `QUEUE_PREFIX` at the test file's own cloned schema
 * name, which is unique per file per run, so two files running in parallel cannot see each other's
 * jobs even though the Vault ids they use live in different databases. `dropTestQueues` is the
 * matching teardown, so a long-lived `docker compose up` Redis does not accumulate one keyspace per
 * historical test run.
 */

/** Compose's `redis` service, on the host port the compose file remaps to. */
const DEFAULT_REDIS_URL = "redis://127.0.0.1:6381";

export function testRedisUrl(): string {
  return process.env.REDIS_URL ?? DEFAULT_REDIS_URL;
}

/** The prefix `bootApi` gives one test file's queues. */
export function testQueuePrefix(schemaName: string): string {
  return `moat8-test:${schemaName}`;
}

function connect(): Redis {
  return new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
}

/**
 * One queue as the harness sees it — same name, same prefix, its own connection. A test reads job
 * counts and states through this rather than through the app's own `QueueService`, because "how many
 * jobs are there really?" must not be answered by the object under test.
 */
async function withQueue<T>(name: QueueName, prefix: string, use: (queue: Queue<RefreshJobData>) => Promise<T>): Promise<T> {
  const connection = connect();
  const queue = new Queue<RefreshJobData>(name, { connection, prefix });
  try {
    return await use(queue);
  } finally {
    await queue.close();
    connection.disconnect();
  }
}

/** The `fan-out` queue — where a pulse lands, under the Vault's bare id. */
export function withFanOutQueue<T>(prefix: string, use: (queue: Queue<RefreshJobData>) => Promise<T>): Promise<T> {
  return withQueue(FAN_OUT_QUEUE, prefix, use);
}

/** The `refresh` queue — one `read <connectionId>` job per Connection the fan-out found due. */
export function withRefreshQueue<T>(prefix: string, use: (queue: Queue<RefreshJobData>) => Promise<T>): Promise<T> {
  return withQueue(REFRESH_QUEUE, prefix, use);
}

/** The `refresh-long` queue — reads of a Source that declares `longReads`. */
export function withRefreshLongQueue<T>(prefix: string, use: (queue: Queue<RefreshJobData>) => Promise<T>): Promise<T> {
  return withQueue(REFRESH_LONG_QUEUE, prefix, use);
}

/** The `refresh-experimental` queue — an experimental Source's reads and preparations. */
export function withRefreshExperimentalQueue<T>(prefix: string, use: (queue: Queue<RefreshJobData>) => Promise<T>): Promise<T> {
  return withQueue(REFRESH_EXPERIMENTAL_QUEUE, prefix, use);
}

/** The `prepare` queue — where a Device's reported miss lands. */
export function withPrepareQueue<T>(prefix: string, use: (queue: Queue<RefreshJobData>) => Promise<T>): Promise<T> {
  return withQueue(PREPARE_QUEUE, prefix, use);
}

/**
 * The `housekeeping` queue as the harness sees it. Cron's list is only *authoritative* if something
 * outside cron can read what Redis is actually holding — `HousekeepingCron.start` claims to remove
 * schedulers that are not on its list, and this is how that claim is checked.
 */
export async function withHousekeepingQueue<T>(prefix: string, use: (queue: Queue) => Promise<T>): Promise<T> {
  const connection = connect();
  const queue = new Queue(HOUSEKEEPING_QUEUE, { connection, prefix });
  try {
    return await use(queue);
  } finally {
    await queue.close();
    connection.disconnect();
  }
}

/**
 * **Every pulse-driven read has finished** — no fan-out and no read waiting, running, delayed or
 * prioritized under this prefix. It replaced waiting for
 * `vaults.last_refresh_at` to move, which a job no longer writes.
 *
 * The fan-out is read first, and the queue list is in that order: a fan-out enqueues its reads before
 * it completes, so an empty fan-out queue read *before* the read queues cannot miss a read it is about
 * to create. `prepare` and `housekeeping` are not waited on — a pulse enqueues neither, and
 * housekeeping holds its cron's repeatable jobs for ever.
 *
 * Call it after the pulse has answered: the pulse enqueues its fan-out before it responds.
 */
export async function readsSettled(prefix: string, timeoutMs = 40_000): Promise<void> {
  const names = QUEUE_NAMES.filter((name) => name !== PREPARE_QUEUE && name !== HOUSEKEEPING_QUEUE);
  // `performance.now()`, not `Date.now()`: a test may spy the wall clock forward (fathom.test.ts does).
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const pending: Record<string, number> = {};
    for (const name of names) {
      const counts = await withQueue(name, prefix, (queue) => queue.getJobCounts("waiting", "active", "delayed", "prioritized"));
      pending[name] = Object.values(counts).reduce((sum, count) => sum + count, 0);
    }
    if (Object.values(pending).every((count) => count === 0)) return;
    if (performance.now() > deadline) throw new Error(`the reads never settled: ${JSON.stringify(pending)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Every `fan-out` job for one Vault, in any state that means "still going to happen". */
export async function fanOutJobsFor(prefix: string, vaultId: string): Promise<Job<RefreshJobData>[]> {
  return withFanOutQueue(prefix, (queue) => jobsOf(queue, vaultId));
}

/** Every `refresh` job — a Connection's read — for one Vault, in the same states. */
export async function refreshJobsFor(prefix: string, vaultId: string): Promise<Job<RefreshJobData>[]> {
  return withRefreshQueue(prefix, (queue) => jobsOf(queue, vaultId));
}

/** Every `refresh-long` job for one Vault, in the same states. */
export async function refreshLongJobsFor(prefix: string, vaultId: string): Promise<Job<RefreshJobData>[]> {
  return withRefreshLongQueue(prefix, (queue) => jobsOf(queue, vaultId));
}

/** Every `refresh-experimental` job for one Vault, in the same states. */
export async function refreshExperimentalJobsFor(prefix: string, vaultId: string): Promise<Job<RefreshJobData>[]> {
  return withRefreshExperimentalQueue(prefix, (queue) => jobsOf(queue, vaultId));
}

/** Every `prepare` job for one Vault, in the same states. */
export async function prepareJobsFor(prefix: string, vaultId: string): Promise<Job<RefreshJobData>[]> {
  return withPrepareQueue(prefix, (queue) => jobsOf(queue, vaultId));
}

async function jobsOf(queue: Queue<RefreshJobData>, vaultId: string): Promise<Job<RefreshJobData>[]> {
  const jobs = await queue.getJobs(["waiting", "active", "delayed", "prioritized", "waiting-children", "failed"]);
  return jobs.filter((job) => job.data?.vaultId === vaultId);
}

/**
 * A worker that takes a job and **holds it**, so a test can observe the `running` state a pulse
 * reports `retry_after_seconds` for. It stands in for nothing the server does: the real
 * `RefreshConsumer` is what the failure test uses, and this exists only to make a job be active at
 * a moment of the test's choosing.
 */
export interface HeldJob {
  /** Resolves once a job has actually been picked up and is active. */
  readonly started: Promise<Job<RefreshJobData>>;
  /** Lets the held job finish. */
  release(): void;
  close(): Promise<void>;
}

export function holdOneJob(prefix: string, name: QueueName): HeldJob {
  const connection = connect();
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let announce: (job: Job<RefreshJobData>) => void = () => {};
  const started = new Promise<Job<RefreshJobData>>((resolve) => {
    announce = resolve;
  });

  const worker = new Worker<RefreshJobData>(
    name,
    async (job) => {
      announce(job);
      await held;
      return { held: true };
    },
    { connection, prefix, concurrency: 1 },
  );

  return {
    started,
    release,
    close: async () => {
      release();
      await worker.close();
      connection.disconnect();
    },
  };
}

/**
 * Drops this test file's rate-limit counters. They expire on their own inside a minute,
 * so this is not cleanup — it is **isolation**: a file that spends a ceiling in one test and asserts
 * against a fresh one in the next needs the counter gone now, and `RATE_LIMITER` is a shared Redis
 * key rather than an object a test can reach and clear the way `resetRegistrationLimit` clears the
 * in-heap one.
 */
export async function dropRateLimitKeys(prefix: string): Promise<void> {
  const connection = connect();
  try {
    const keys = await connection.keys(`${prefix}:ratelimit:*`);
    if (keys.length > 0) await connection.del(...keys);
  } finally {
    connection.disconnect();
  }
}

/**
 * Drops every key of this test file's queues. Called by `bootApi`'s `close()`. Every queue, read from
 * the list itself, so a queue added later cannot leave a job behind to cross into the next file.
 */
export async function dropTestQueues(prefix: string): Promise<void> {
  const connection = connect();
  try {
    for (const name of QUEUE_NAMES) {
      const queue = new Queue(name, { connection, prefix });
      // `force`, because a job left active by a test that did not release it would otherwise
      // refuse to be obliterated and leave the whole keyspace behind.
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
    }
  } finally {
    connection.disconnect();
  }
}
