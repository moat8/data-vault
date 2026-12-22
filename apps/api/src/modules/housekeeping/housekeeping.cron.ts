import { Injectable, Logger } from "@nestjs/common";
import type { Job, Worker } from "bullmq";
import { QueueService } from "../../platform/queue/queue.module.js";
import { HOUSEKEEPING_QUEUE } from "../../platform/queue/queue-names.js";
import { HOUSEKEEPING_JOBS } from "./housekeeping.jobs.js";
import { HousekeepingService } from "./housekeeping.service.js";

/**
 * **Cron** — `main.cron.ts`'s work.
 *
 * ## Why the schedule is BullMQ's and not `setInterval`
 *
 * Two cron replicas are the normal state of a deploy, and two `setInterval`s would sweep the same
 * expired Buffer objects concurrently. A BullMQ **job scheduler** fires once per interval across
 * the whole fleet, which is the property that matters; that it also survives a restart without
 * doubling up is the second reason. `housekeeping` is a separate queue from `refresh` because its
 * failures are ours and nobody is waiting on them, while a `refresh` failure is a user watching a
 * folder not fill up.
 *
 * ## Cron both schedules and consumes
 *
 * `main.worker.ts` consumes `refresh`; this consumes `housekeeping`. The split is the spec's
 * (`worker` → queue consumers, `cron` → housekeeping) and it keeps a slow sweep from occupying a
 * worker slot a Device is waiting on.
 *
 * **`start` registers exactly `HOUSEKEEPING_JOBS` and removes anything else it finds.** That last
 * part is what makes the list authoritative rather than merely current: a scheduler left behind by
 * a rolled-back deploy would otherwise keep firing a job name nothing knows, forever, because
 * nothing ever looks in Redis to check.
 */
@Injectable()
export class HousekeepingCron {
  readonly #logger = new Logger(HousekeepingCron.name);
  readonly #queues: QueueService;
  readonly #housekeeping: HousekeepingService;
  #worker: Worker<{ job: string }> | undefined;

  constructor(queues: QueueService, housekeeping: HousekeepingService) {
    this.#queues = queues;
    this.#housekeeping = housekeeping;
  }

  /** Answers `false` when this process was given no Redis — see `RefreshConsumer.start`. */
  async start(): Promise<boolean> {
    if (this.#worker) return true;
    if (!this.#queues.isConfigured) {
      this.#logger.warn("REDIS_URL is not set, so cron schedules and runs nothing — see platform/config.");
      return false;
    }

    const queue = this.#queues.queue(HOUSEKEEPING_QUEUE);

    const wanted = new Set(HOUSEKEEPING_JOBS.map((job) => job.name));
    for (const scheduler of await queue.getJobSchedulers()) {
      if (scheduler.key && !wanted.has(scheduler.key)) {
        this.#logger.warn(`removing housekeeping scheduler ${scheduler.key}, which is not on cron's list`);
        await queue.removeJobScheduler(scheduler.key);
      }
    }

    for (const job of HOUSEKEEPING_JOBS) {
      // The scheduler id **is** the job name, so re-running this is idempotent and a changed
      // interval is an update rather than a second scheduler firing the same chore twice.
      await queue.upsertJobScheduler(job.name, { every: job.everyMs }, { name: job.name, data: { job: job.name } });
    }

    this.#worker = this.#queues.createWorker<{ job: string }>(
      HOUSEKEEPING_QUEUE,
      (job) => this.process(job),
      // One at a time: these are eight chores on a shared pool, and there is nothing to gain from
      // sweeping the Buffer while deleting sessions.
      { concurrency: 1 },
    );
    this.#logger.log(`cron runs ${HOUSEKEEPING_JOBS.map((job) => job.name).join(", ")} — and nothing for warmth`);
    return true;
  }

  async process(job: Job<{ job: string }>): Promise<{ job: string; collected: number }> {
    return this.#housekeeping.run(job.data.job, new Date());
  }
}
