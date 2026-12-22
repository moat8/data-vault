import type { Job, JobsOptions, Queue } from "bullmq";

/**
 * **Coalescing, and how a caller learns it coalesced**.
 *
 * The mechanism is one line of BullMQ: a job added under an id that already exists is *not* added,
 * and the existing job is returned. That is the whole of it — **no lock, no in-flight table, no
 * window to tune**. Ten Devices pulsing one Vault produce one fan-out job because they all name
 * the same id, and the id is the Vault's; a fan-out meeting a Connection's read still in flight joins
 * it the same way, under `read <connectionId>` [`refresh-jobs.ts`].
 *
 * ## Why the caller cannot simply read what `add` returned
 *
 * BullMQ's `addStandardJob` script answers a duplicate with the same job id it was given, so the
 * `Job` object handed back is indistinguishable from the one a winning caller gets. `reused` is a
 * fact about *this* request — "did I create the work, or find it?" — and the pulse reports it on
 * the wire, so guessing is not an option.
 *
 * The answer is a **nonce**: every enqueue carries one, and the job that actually landed carries
 * the winner's. Reading it back is one `HGET`, it is exact under concurrency (there is no window in
 * which two callers can both read their own nonce back), and it needs no Redis primitive of our
 * own. A `SET NX` marker would be a lock, which is precisely what the job id exists to avoid.
 *
 * ## A finished job under the id, and "the next pulse is the retry"
 *
 * BullMQ's duplicate check is `EXISTS`, so a **completed or failed** job still holding the id would
 * block every future enqueue under that id forever. Completed jobs are therefore removed on
 * completion, and a failed one is removed *here*, by the next request that wants the id — which is
 * the retry policy stated as code: one attempt, then stop, and the next pulse is the retry. An id no request ever wants again is not reclaimed here; the failed
 * job's own age is what bounds that [`refresh-jobs.ts`]. Its *record* does not live in Redis
 * anyway: it is the consumer's log line and metric.
 */

/** What a coalescing caller needs to know about a job's state, and nothing more. */
export type JobPresence = "idle" | "queued" | "running";

export interface CoalescedEnqueue {
  /** `true` when this call **found** work already in flight rather than creating any. */
  readonly reused: boolean;
  readonly state: JobPresence;
}

/** Any job body this helper can coalesce: it has to carry the nonce that decides `reused`. */
export interface CoalescableJobData {
  readonly nonce: string;
}

/**
 * BullMQ's job states, collapsed to the three the wire has words for [`packages/contract`].
 * `waiting-children`, `prioritized` and `delayed` are all "not running yet", which is `queued`;
 * a finished job is not work in flight, which is `idle`.
 */
export function jobPresence(state: string): JobPresence {
  if (state === "active") return "running";
  if (state === "completed" || state === "failed" || state === "unknown") return "idle";
  return "queued";
}

export async function presenceOf(queue: Queue, jobId: string): Promise<JobPresence> {
  const job = await queue.getJob(jobId);
  if (!job) return "idle";
  return jobPresence(await job.getState());
}

export async function enqueueCoalesced<TData extends CoalescableJobData>(
  queue: Queue,
  request: {
    readonly jobId: string;
    readonly name: string;
    readonly data: TData;
    readonly options: JobsOptions;
  },
): Promise<CoalescedEnqueue> {
  const existing = await queue.getJob(request.jobId);
  if (existing) {
    const state = jobPresence(await existing.getState());
    if (state !== "idle") return { reused: true, state };
    // Finished, and holding the id hostage. Remove it so this request can enqueue: there is no
    // retry ladder because *this* is the retry.
    await removeQuietly(existing);
  }

  await queue.add(request.name, request.data, { ...request.options, jobId: request.jobId });

  const stored = await queue.getJob(request.jobId);
  if (!stored) {
    // The job we just added has already been consumed and removed. Nothing is in flight, and this
    // request is the one that put it there — so it is not reused, and there is nothing to wait for.
    return { reused: false, state: "idle" };
  }
  return {
    reused: (stored.data as CoalescableJobData).nonce !== request.data.nonce,
    state: jobPresence(await stored.getState()),
  };
}

/**
 * Removing a finished job races another process doing the same thing, and losing that race is not
 * an error worth failing a pulse over — the winner's removal is the outcome either way.
 */
async function removeQuietly(job: Job): Promise<void> {
  try {
    await job.remove();
  } catch {
    // See above.
  }
}
