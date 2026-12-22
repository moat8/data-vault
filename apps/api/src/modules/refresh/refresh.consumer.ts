import { SourceWorkBlocked } from "../billing/source-work-policy.js";
import { Injectable, Logger } from "@nestjs/common";
import { DelayedError, type Job, type Worker } from "bullmq";
import { mintVaultScopeForQueuedJob } from "../../platform/db/scope/vault-scope.background.js";
import { MetricsService, type RefreshAttemptOutcome } from "../../platform/metrics/metrics.service.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import {
  FAN_OUT_QUEUE,
  PREPARE_QUEUE,
  REFRESH_EXPERIMENTAL_QUEUE,
  REFRESH_LONG_QUEUE,
  REFRESH_QUEUE,
} from "../../platform/queue/queue-names.js";
import type { RefreshJobData } from "../vault/refresh-jobs.js";
import { preparationKeys } from "../vault/preparation-queue.js";
import { type FanOutOutcome, type RefreshOutcome, RefreshService } from "./refresh.service.js";

/**
 * **The `fan-out`, `refresh`, `refresh-long`, `refresh-experimental` and `prepare` queues' consumer** — what
 * `main.worker.ts` is for.
 *
 * One consumer, five `Worker`s: the job shapes and the failure
 * path are one, and only the lane differs. A Device's preparation has its own slots, so a restore of
 * thousands of files never waits behind, or in front of, anybody's ordinary read; and the fan-out has
 * its own, so a `refresh` queue whose every slot holds a long read cannot stop Vaults enqueuing
 * work. `refresh-long` takes the reads of Sources that declare `longReads`, so a first read of a large
 * Notion workspace or Slack holds one of its eight slots and none of `refresh`'s thirty-two — temporary,
 * see `queue-names.ts` for the condition that removes it. `refresh-experimental` takes every read and
 * preparation of an experimental Source, so an unverified one can hold its two slots and nobody
 * else's. **`refresh` (32), `refresh-long` (8) and
 * `refresh-experimental` (2) are budgeted together with `prepare` (8)**, against this one process's
 * heap. Read per queue, `32 + 8 + 2 + 8` looks like four
 * separate budgets and is wrong by the number of queues. The fan-out's slots hold no file bytes and are not part of that count; they are
 * part of the database pool's.
 *
 * A slot typically uses a few MiB and can use ~128 MiB if four ~30 MB files need memory at once.
 * A worker killed mid-pass retries the read. Additional workers scale across provider accounts.
 * Each account still has its own request budget and `PROVIDER_CONCURRENCY` limit.
 *
 * It is started explicitly by that entrypoint rather than on module init, because all four
 * entrypoints share one `AppModule`: a consumer that started itself would make every api replica a
 * worker by accident, and "which processes read third-party data" would stop being a deployment
 * decision.
 *
 * ## The failure path, which is the interesting part
 *
 * One attempt, no backoff, then stop [`refresh-jobs.ts`]. A failure is logged before it is
 * rethrown, and `consume` counts it on the `refreshAttempt` metric. A
 * dead-letter set nobody reads is how work is lost quietly; the log line and the metric an alert
 * hangs off are how somebody finds out. There is no column: `vaults.last_refresh_error` was the third
 * copy of that one fact and the only one nobody read.
 *
 * There is no retry ladder because **the next pulse is the retry**: a Device that still wants the
 * data asks again within the interval this server named, and one that has gone away should not have
 * us reading someone's mailbox on its behalf.
 *
 * ## ⚠ What reaches this `catch` is narrower than it was
 *
 * A **Source** that could not be read no longer fails the job. `RefreshService` catches that per
 * Connection, stamps `connections.last_read_failed_at` (a pass's; a failed addressed repair stamps
 * nothing ), and completes — so what fails a job is only ever ours.
 *
 * Two consequences worth stating rather than rediscovering:
 *
 * - A failed job means **our infrastructure failed**, and nothing else. It is an operator's signal
 *   and the Dashboard API never sees it.
 * - "The next pulse is the retry" is true at both levels: neither a failed *read* nor a
 *   failure of ours gets a second attempt here, because the pulse that asks again is a better retry
 *   than a backoff this process would have to hold a worker open for.
 */

/** How many fan-outs one worker runs at once. Each is a `SELECT` and a few enqueues. */
const FAN_OUT_CONCURRENCY = 2;
/** How many Connections one worker reads at once, across every Vault. */
export const REFRESH_CONCURRENCY = 32;
/** How many long reads one worker runs at once; the lane is temporary. */
const REFRESH_LONG_CONCURRENCY = 8;
/** How many experimental reads and preparations one worker runs at once. */
const REFRESH_EXPERIMENTAL_CONCURRENCY = 2;
/** How many preparations one worker runs at once, beside and not instead of the reads above. */
export const PREPARE_CONCURRENCY = 8;
const PREPARE_PER_CONNECTION = PREPARE_CONCURRENCY / 2;
const REFUSED_PREPARATION_SECONDS = 10 * 60;
/**
 * **The worker's database pool**: a job holds one pooled connection at a
 * time, so every slot above (50) and every fan-out (2) gets one, plus two for a renewal's advisory
 * lock held beside its read's own query. api, admin and cron take 13.
 */
export const WORKER_DATABASE_POOL = 54;

@Injectable()
export class RefreshConsumer {
  readonly #logger = new Logger(RefreshConsumer.name);
  readonly #queues: QueueService;
  readonly #refresh: RefreshService;
  readonly #metrics: MetricsService;
  readonly #preparing = new Map<string, number>();
  #workers: Worker<RefreshJobData>[] | undefined;

  constructor(queues: QueueService, refresh: RefreshService, metrics: MetricsService) {
    this.#queues = queues;
    this.#refresh = refresh;
    this.#metrics = metrics;
  }

  /**
   * Starts consuming. Answers `false` — rather than throwing — when this process was given no
   * Redis, so a development boot of the worker says so once instead of crash-looping; outside
   * development `platform/config` has already refused a boot without `REDIS_URL`.
   */
  start(): boolean {
    if (this.#workers) return true;
    if (!this.#queues.isConfigured) {
      this.#logger.warn(
        "REDIS_URL is not set, so this worker consumes nothing. Every pulse will still answer, and every " +
          "refresh it asks for will fail to be enqueued — see platform/config.",
      );
      return false;
    }

    const lanes = [
      [FAN_OUT_QUEUE, FAN_OUT_CONCURRENCY],
      [REFRESH_QUEUE, REFRESH_CONCURRENCY],
      [REFRESH_LONG_QUEUE, REFRESH_LONG_CONCURRENCY],
      [REFRESH_EXPERIMENTAL_QUEUE, REFRESH_EXPERIMENTAL_CONCURRENCY],
      [PREPARE_QUEUE, PREPARE_CONCURRENCY],
    ] as const;
    this.#workers = lanes.map(([queue, concurrency]) => {
      this.#logger.log(`consuming ${queue} at concurrency ${concurrency}`);
      return this.#queues.createWorker<RefreshJobData>(queue, (job, token) => this.#dispatch(job, token), { concurrency });
    });
    return true;
  }

  // Slots belong to this worker. Waiting inside a slot would still block every other Connection.
  // Delay the same job (including its coalescing id) before recording a real attempt.
  async #dispatch(job: Job<RefreshJobData>, token?: string): Promise<RefreshOutcome> {
    if (job.queueName !== PREPARE_QUEUE || job.data.kind !== "preparation") return this.consume(job);
    const id = job.data.unit.connectionId;
    const active = this.#preparing.get(id) ?? 0;
    if (active >= PREPARE_PER_CONNECTION) {
      // Spread a large restore across the next few seconds instead of waking it all on one tick.
      const delay = (500 + Math.random() * 500) * 2 ** Math.min(job.attemptsStarted - 1, 4);
      await job.moveToDelayed(Date.now() + Math.ceil(delay), token);
      throw new DelayedError();
    }
    this.#preparing.set(id, active + 1);
    try {
      return await this.consume(job);
    } finally {
      const remaining = this.#preparing.get(id)! - 1;
      if (remaining === 0) this.#preparing.delete(id);
      else this.#preparing.set(id, remaining);
    }
  }

  /**
   * ⚠ **What the `Worker` is actually given** — `process` with the attempt counted around it.
   *
   * The telemetry lives here rather than inside `process` because the two answer to different
   * things: `process` owns the job's work and its failure log line, and this owns the question
   * "how did the attempt end".
   *
   * Keeping them apart is also what keeps `process` free of a mutable outcome and a `finally`: an
   * attempt ends exactly twice, once per branch, and each branch says so once.
   *
   * The clock covers the whole of `process`, minting the scope included, so a Vault that could not
   * be resolved is a slow attempt rather than an invisible one.
   */
  async consume(job: Job<RefreshJobData>): Promise<RefreshOutcome> {
    const started = performance.now();
    // The wait this attempt itself sat out — by `job.queueName`, not `job.data.kind`: a
    // `connection-read` on `refresh-long` is not `refresh`.
    this.#metrics.enqueueToStart(job.queueName, Math.max(0, (Date.now() - job.timestamp) / 1000));
    try {
      const result = await this.process(job);
      // A completed attempt is not a healthy Connection: its read may have failed. Both counted.
      if (result.kind === "read") this.#metrics.refreshReads(1, 0);
      if (result.kind === "failed") this.#metrics.refreshReads(0, 1);
      if (result.kind === "fanned-out") this.#recordFanOutOutcome(result);
      this.#metrics.refreshAttempt(job.data.kind, attemptOutcomeOf(result), elapsedSeconds(started));
      return result;
    } catch (error) {
      this.#metrics.refreshAttempt(job.data.kind, "failed", elapsedSeconds(started));
      throw error;
    }
  }

  /**
   * One job. Public because the failure path is the thing worth testing, and testing it through a
   * `Worker` would mean testing BullMQ's scheduler rather than this ordering.
   */
  async process(job: Job<RefreshJobData>): Promise<RefreshOutcome> {
    const data = job.data;
    // Door 3: the Vault this job carries is the one the enqueuing request had already resolved
    // through the Device-token guard [`vault-scope.background.ts`]. The queue is the one the job came
    // off, not its kind's ordinary lane: a `connection-read` rides `refresh` or `refresh-long`.
    const scope = mintVaultScopeForQueuedJob({
      queue: job.queueName,
      jobId: String(job.id ?? "(unassigned)"),
      vaultId: data.vaultId,
    });

    try {
      switch (data.kind) {
        case "vault-refresh":
          return await this.#refresh.fanOut(scope, new Date());
        case "connection-read":
          return await this.#refresh.readConnection(scope, data.connectionId, new Date(), {
            afterConnect: data.afterConnect === true,
          });
        case "archive-read":
          return await this.#refresh.readArchive(scope, data.connectionId, data.operationId, new Date());
        case "preparation": {
          const result = await this.#refresh.prepareUnit(scope, data.unit, new Date());
          if (result.kind === "failed" && result.deferPreparation && job.id) {
            await this.#queues.client.set(preparationKeys(this.#queues.prefix, job.id).cooldown, "1", "EX", REFUSED_PREPARATION_SECONDS);
          }
          return result;
        }
        default:
          return data satisfies never;
      }
    } catch (error) {
      if (error instanceof SourceWorkBlocked) return {kind: "skipped-blocked"};
      const message = error instanceof Error ? error.message : String(error);
      this.#logger.warn(`${describe(data)} failed: ${message}`);
      throw error;
    }
  }

  /**
   * The fan-out counter: `enqueued`'s own count is `enqueued.length -
   * coalesced.length` [`FanOutOutcome`'s comment — `coalesced` is a subset of `enqueued`, not
   * beside it], `coalesced` and `floored` (`skippedByInterval`) are each a straight length.
   */
  #recordFanOutOutcome(outcome: Extract<FanOutOutcome, { kind: "fanned-out" }>): void {
    this.#metrics.fanOutOutcome({
      enqueued: outcome.enqueued.length - outcome.coalesced.length,
      coalesced: outcome.coalesced.length,
      floored: outcome.skippedByInterval.length,
    });
  }
}

/** What a failed job was, in the words an operator greps for. */
function describe(data: RefreshJobData): string {
  switch (data.kind) {
    case "vault-refresh":
      return `the fan-out of vault ${data.vaultId}`;
    case "connection-read":
      return `a read of connection ${data.connectionId} in vault ${data.vaultId}`;
    case "archive-read":
      return `archive operation ${data.operationId} of connection ${data.connectionId} in vault ${data.vaultId}`;
    case "preparation":
      return `a preparation (${data.unitKey}) for vault ${data.vaultId}`;
    default:
      return data satisfies never;
  }
}

/** Seconds since `started`, the unit every Prometheus histogram in this codebase is in. */
function elapsedSeconds(started: number): number {
  return (performance.now() - started) / 1000;
}

/**
 * The metric's word for each `RefreshOutcome`. A `switch` with `satisfies never`, not a ternary: a
 * third kind then fails to compile here instead of being counted as whatever the fallback said.
 */
function attemptOutcomeOf(outcome: RefreshOutcome): RefreshAttemptOutcome {
  // `refreshed` is the metric's word for *the job did its work*: a fan-out that enqueued, a read that
  // landed or failed on the Source's side (the reads counter splits those), or a Connection that
  // was gone. Cold and plan-blocked skips have their own endings.
  switch (outcome.kind) {
    case "fanned-out":
    case "read":
    case "failed":
    case "skipped-inactive":
      return "refreshed";
    case "skipped-cold":
      return "skipped_cold";
    case "skipped-blocked":
      return "skipped_blocked";
    default:
      return outcome satisfies never;
  }
}

