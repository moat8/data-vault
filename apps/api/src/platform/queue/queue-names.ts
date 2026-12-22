/**
 * **The queues, and this file is the list**.
 *
 * They are split by **who is waiting on the failure**, not by what the work is and not by domain. A
 * slot is capacity held for somebody, and a queue is how one party's backlog is kept from being
 * somebody else's wait:
 *
 * - **`fan-out`** — the Vault-grained job a pulse enqueues under the Vault's bare id, whose only work
 *   is to list the Vault's Connections, drop the ones inside their read interval and enqueue a read
 *   for each of the rest. It holds no file bytes. ⚠ **Its lane is
 *   permanent**: on `refresh` it would compete for a slot with the reads it exists to enqueue, and
 *   with every slot held by a long walking read no Vault would enqueue anything — the system would
 *   not slow down, it would **stop**. Whoever waits on it is whoever waits on every read.
 * - **`refresh`** — ordinary reads, one job per Connection (`read <connectionId>`). Enqueued only by
 *   the fan-out, which only a pulse enqueues; never by a schedule, because there is no scheduler. Nobody is waiting on a particular file: a failure here is a folder that fills up
 *   later.
 * - **`refresh-long`** — the same reads, for Sources whose plugin declares `longReads` (Notion and
 *   Slack). The one lane split by how long the
 *   work is, and the exception is deliberate: a first read of a large Notion workspace or Slack
 *   runs for an hour or more and cannot be cut short, so six of them would hold every `refresh` slot
 *   at once. Here they serialise two at a time system-wide, and ordinary reads keep their four.
 * - **`refresh-experimental`** — every read **and every preparation** of an experimental Source. Split by *whose code it is*: nobody has verified
 *   these Sources against live data, so a looping or slow one holds one of these two slots and none
 *   of `refresh`'s or `prepare`'s. A preparation rides here too because a `wholeConnection`
 *   preparation is a full read. Checked before `longReads`; experimental plugins declare it `false`.
 * - **`prepare`** — the preparations a Device asks for through `POST /api/device/prepare`, having
 *   reported a file it could not download. **Somebody is waiting on a named file.** A
 *   Device restoring a cold Delivery Buffer reports thousands of misses at once, and on `refresh`
 *   they sat in front of every other Vault's read.
 * - **`housekeeping`** — cron's chores. Its failures are ours and nobody is waiting on them, which is
 *   why it always had a queue of its own (`main.worker.ts`: a Buffer sweep must not occupy a slot a
 *   Device is waiting on). The rule above is the one it followed all along.
 *
 * ⚠ **What a preparation *is* was never the question.** The old argument against a queue for Prepare
 * — what the server does with a reported miss *is* a read of the Source that owns the missing
 * object — is still true and is about the work, not about who waits for it. A read and a preparation keep one
 * job-data type and one consumer (`RefreshConsumer`); what differs is the job id (`refresh-jobs.ts`)
 * and, now, the lane. And the axis is *someone is waiting vs nobody is*, **not** short vs long: a
 * `wholeConnection` preparation is a full pass, minutes not seconds.
 *
 * **Nothing bounds one Vault inside `prepare`**, deliberately: BullMQ
 * has no per-group fairness short of Pro, and the split already removes the harm that crossed
 * classes. The accepted cost: at two slots, 20 000 misses take hours, and another Vault's
 * preparations wait behind them. Revisit off the queue-wait metric, not before.
 */

export const FAN_OUT_QUEUE = "fan-out";
export const REFRESH_QUEUE = "refresh";
/**
 * A walking read that can land
 * a portion and resume is bounded like a census and needs no lane of its own; whoever builds that
 * deletes this queue, `SourcePlugin.longReads` and both of its `true`s, and gives the slots back to
 * `refresh`.
 */
export const REFRESH_LONG_QUEUE = "refresh-long";
/** An experimental Source's reads and preparations, two at a time. */
export const REFRESH_EXPERIMENTAL_QUEUE = "refresh-experimental";
export const PREPARE_QUEUE = "prepare";
export const HOUSEKEEPING_QUEUE = "housekeeping";
export const BILLING_QUEUE = "billing";

/** As data, so "how many queues are there?" is answered by a value rather than by a grep. */
export const QUEUE_NAMES = [
  FAN_OUT_QUEUE,
  REFRESH_QUEUE,
  REFRESH_LONG_QUEUE,
  REFRESH_EXPERIMENTAL_QUEUE,
  PREPARE_QUEUE,
  HOUSEKEEPING_QUEUE,
  BILLING_QUEUE,
] as const;

/** The lanes a Connection's read can ride — the fan-out picks one per Connection [`refresh.service.ts`]. */
export type ReadLane = typeof REFRESH_QUEUE | typeof REFRESH_LONG_QUEUE | typeof REFRESH_EXPERIMENTAL_QUEUE;

export type QueueName = (typeof QUEUE_NAMES)[number];
