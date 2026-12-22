import { Global, Injectable, Logger, Module, type OnApplicationShutdown } from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import type { Processor, WorkerOptions } from "bullmq";
import { Redis } from "ioredis";
import { ConfigService } from "../config/config.service.js";
import { type QueueName, QUEUE_NAMES } from "./queue-names.js";

/**
 * BullMQ and its Redis, wired into the Nest graph. `@Global()` for the same
 * reason `DatabaseModule` and `StorageModule` are: `platform/` is infrastructure the five domain
 * modules consume, never the reverse.
 *
 * **Construction is lazy, exactly as the database pool's and the bucket's are.** L0a's criterion —
 * `main.api.ts` answers `GET /health` with `200` and touches no infrastructure — has to survive
 * every layer that adds some, and all four entrypoints share one module graph. A boot with no
 * `REDIS_URL` therefore succeeds; only a component that actually asks for a queue fails, naming the
 * variable.
 *
 * **The api entrypoint gets queues; only `main.worker.ts` and `main.cron.ts` get consumers.**
 * Nothing here starts a `Worker` on its own — `createWorker` is called by the two entrypoints that
 * are supposed to consume, so an api replica cannot quietly become a worker by being deployed.
 *
 * ## Why one shared ioredis rather than a connection per queue
 *
 * BullMQ duplicates the connection it is handed whenever it needs a *blocking* client (which is
 * every `Worker`), so one shared normal connection plus BullMQ's own duplicates is the smallest
 * honest footprint. `maxRetriesPerRequest: null` is not a preference: BullMQ refuses a worker whose
 * connection would give up on a command, because a blocking `BZPOPMIN` legitimately takes seconds.
 *
 * ⚠ **What that setting means for anything on this connection that is not a queue**: with ioredis's
 * offline queue (on by default) and no retry ceiling, a command issued while Redis is unreachable
 * is **never rejected** — it is held until the client reconnects, however long that takes. For a
 * queue that is the desired behaviour and the reason the option exists. For a caller inside a
 * cancellable read it is a wedge, so `RedisRequestBudget` races every command it issues against the
 * read's signal and a deadline rather than trusting the client to answer.
 */
@Injectable()
export class QueueService implements OnApplicationShutdown {
  readonly #logger = new Logger(QueueService.name);
  readonly #config: ConfigService;
  #connection: Redis | undefined;
  readonly #queues = new Map<QueueName, Queue>();
  readonly #workers = new Set<Worker>();

  constructor(config: ConfigService) {
    this.#config = config;
  }

  /**
   * Whether this process was given a Redis at all. Read by the two consuming entrypoints so a
   * development boot with no queue says so once, loudly, instead of throwing on every job.
   */
  get isConfigured(): boolean {
    return this.#config.config.redisUrl !== undefined;
  }

  /** Every BullMQ key of this deploy is under this prefix. */
  get prefix(): string {
    return this.#config.config.queuePrefix;
  }

  /**
   * ⚠ **The deploy's Redis, for the one consumer that is not a queue**: the shared request budget, whose whole reason for existing is that the `api` and the
   * `worker` must spend one Google account's quota out of one bucket.
   *
   * It hands over *this* connection rather than opening a second, for the reason stated above the
   * class: one shared normal client plus BullMQ's own duplicates is the smallest honest footprint,
   * and a second client would be a second thing to close on SIGTERM and a second thing to forget.
   *
   * ⚠ **`maxRetriesPerRequest: null` rides along, and it is only half right here.** It buys what it
   * was meant to buy — a budget command is not abandoned because a failover took a moment, so a
   * blip does not turn a paced read into a failed one — but with the offline queue it also means
   * the command against a Redis that is *down* is neither sent nor rejected, and a `spend` awaiting
   * it never returns. The comment that used to stop at the first half was read as a guarantee that
   * the client would always eventually answer; it does not make one. The bound therefore lives with
   * the caller, where the read's `AbortSignal` is: `RedisRequestBudget` races each command against
   * that signal and `BUDGET_COMMAND_TIMEOUT_MS`. A second client with a retry ceiling was rejected
   * for the same reason it is not opened at all — and because a ceiling gives up failover, which is
   * exactly what the race does not.
   *
   * **The caller must check `isConfigured` first.** Without `REDIS_URL` this throws the queue's
   * message, which is the wrong sentence for a budget; the binding in `ingestion.module.ts` chooses
   * the in-heap bucket before it ever gets here.
   */
  get client(): Redis {
    return this.#open();
  }

  /** The queue by name, created on first use and reused thereafter. */
  queue(name: QueueName): Queue {
    const existing = this.#queues.get(name);
    if (existing) return existing;
    const queue = new Queue(name, { connection: this.#open(), prefix: this.prefix });
    this.#queues.set(name, queue);
    return queue;
  }

  /**
   * A consumer of one queue. Held so `onApplicationShutdown` can close it — a `Worker` that
   * outlives its context keeps a blocking Redis connection open and the process alive with it.
   *
   * ⚠⚠ **`maxStalledCount: 0` — a stalled job is failed, never re-run**. BullMQ's default re-runs a job whose lock lapsed, but renewal is a timer in the
   * still-living process: a blocked event loop or a long GC pause makes a second copy **beside** a
   * first that is still running. Both share an attachment episode, so `lockIfLive` admits both, and
   * the cursor write has no predicate on the previous value — the older copy overwrites a newer
   * cursor and may delete objects it never saw. This is the only mechanism that makes a second
   * concurrent copy of a job, on one worker or many, so it is set after the caller's options and no
   * caller can turn it back on. It is **not** `attempts: 1` [`refresh-jobs.ts`]: that bounds our
   * re-runs, this bounds BullMQ's. The cost is that a worker killed *hard* loses its in-flight job
   * rather than having it picked up; an ordinary deploy drains (`onApplicationShutdown`), and the
   * worst case is one interval floor.
   *
   * `lockDuration` and `stalledInterval` stay BullMQ's: with the re-run gone, a lapsed lock is a
   * visible failure rather than silent corruption. And visible means this log line — a stall is not
   * a metric.
   */
  createWorker<T>(name: QueueName, processor: Processor<T>, options: Partial<WorkerOptions> = {}): Worker<T> {
    const worker = new Worker<T>(name, processor, {
      ...options,
      maxStalledCount: 0,
      connection: this.#open(),
      prefix: this.prefix,
    });
    worker.on("stalled", (jobId) => {
      this.#logger.warn(`job ${jobId} on ${name} stalled — its lock lapsed, and it is failed rather than run again`);
    });
    this.#workers.add(worker);
    return worker;
  }

  /** Nest's shutdown hook, so SIGTERM drains in-flight jobs instead of dropping them. */
  async onApplicationShutdown(): Promise<void> {
    const workers = [...this.#workers];
    this.#workers.clear();
    // Workers first: closing them waits for the job in hand, and a queue closed underneath one
    // would take its connection away mid-job.
    for (const worker of workers) await worker.close();

    const queues = [...this.#queues.values()];
    this.#queues.clear();
    for (const queue of queues) await queue.close();

    const connection = this.#connection;
    this.#connection = undefined;
    await connection?.quit().catch(() => connection.disconnect());
  }

  #open(): Redis {
    if (this.#connection) return this.#connection;
    const url = this.#config.config.redisUrl;
    if (!url) {
      throw new Error(
        "REDIS_URL is not set, and something asked for a queue. There is no in-process fallback — " +
          "the coalescing that keeps ten Devices on one Vault from becoming ten refreshes is the " +
          "queue's job id, and an in-memory map would coalesce per replica. See platform/config.",
      );
    }
    this.#connection = new Redis(url, { maxRetriesPerRequest: null });
    return this.#connection;
  }
}

@Global()
@Module({
  providers: [QueueService],
  exports: [QueueService],
})
export class QueueModule {}

/** Re-exported so a caller needs one import for "the queues" [`queue-names.ts`]. */
export { QUEUE_NAMES };
