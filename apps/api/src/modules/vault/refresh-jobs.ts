import type { JobsOptions } from "bullmq";
import type { PreparationUnit } from "./preparation-queue.js";

/**
 * **The three job shapes, and the keys that must never collapse into one**.
 *
 * They share one job-data type and one consumer. They do not share a queue — the fan-out rides
 * `fan-out`, a read rides `refresh`, and a preparation rides `prepare`, because somebody is waiting
 * on it [`queue-names.ts`] — and they never shared the coalescing key, because they coalesce
 * different things:
 *
 * | Job | Id | Coalesces |
 * |---|---|---|
 * | Fan-out | the **Vault id**, bare | every pulse for one Vault |
 * | Connection read | `read <connectionId>` | every fan-out naming one Connection |
 * | Preparation | `prepare <vaultId> <unitKey>` | every miss naming one unit |
 *
 * **A pulse enqueues the fan-out and nothing else**, so ten Devices on one Vault still make one job
 * and nine are told they joined it. The fan-out reads nothing: it lists the Vault's Connections,
 * drops the ones inside their read interval, and enqueues one read per remaining Connection.
 *
 * ⚠ **What keeps two reads of one Connection from racing reconciliation is the row lock, not a job
 * id.** This docblock used to claim the Vault-wide id did it; it never did — `lockIfLive` takes
 * `SELECT … FOR UPDATE` on the Connection inside the reconcile transaction, and that is what
 * serialises a pass against a preparation of the same Connection, which were never coalesced with
 * each other. A job id only saves work.
 *
 * **The fan-out's id is the Vault id and nothing else** — not a prefix, not a namespace, not a
 * `refresh:` tag. The other two are prefixed with a space-separated word precisely so they *cannot*
 * be mistaken for it: the bare form is reserved. A `connectionId` is a UUIDv7, so a read's id needs
 * no escaping; a `unitKey` can carry a provider's colon, so a preparation's does.
 */

/** The one and only job id a Vault's fan-out may have. */
export function vaultRefreshJobId(vaultId: string): string {
  return vaultId;
}

/** A Connection read's id. */
export function connectionReadJobId(connectionId: string): string {
  return `read ${connectionId}`;
}

/**
 * A preparation's id. The separator is a space for the same reason `unitKeyOf`'s is: a
 * `source_object_id` may contain anything a provider puts in an id, and two units must not be able
 * to collide by containing each other's separator.
 *
 * ⚠⚠ **No `:` may reach it.** BullMQ refuses a custom job id holding a colon (unless it splits into
 * exactly three parts, a legacy exemption for repeatable jobs), and every Slack day and thread
 * (`<channel>:<date>`) and every Telegram day (`<key>:<date>`) has one — so each such miss answered
 * `500` and its file never came back. The unit key is escaped instead,
 * `%` first so the escape stays one-to-one: two units still cannot share an id, and a unit key with
 * neither character — every Google object's — keeps the id it always had.
 */
export function preparationJobId(vaultId: string, unitKey: string): string {
  return `prepare ${vaultId} ${unitKey.replaceAll("%", "%25").replaceAll(":", "%3A")}`;
}

/** The fan-out's name. The word predates the fan-out, and it is a metric label, so it stays. */
export const VAULT_REFRESH_JOB = "vault-refresh";
export const CONNECTION_READ_JOB = "connection-read";
export const PREPARATION_JOB = "preparation";
export const ARCHIVE_READ_JOB = "archive-read";

export function archiveReadJobId(connectionId: string, operationId: string): string {
  return `archive ${connectionId} ${operationId}`;
}

interface RefreshJobCommon {
  readonly vaultId: string;
  /** Decides `reused` on the way back out — see `platform/queue/coalescing.ts`. */
  readonly nonce: string;
}

/** The fan-out: list, floor, enqueue — and read nothing. */
export interface VaultRefreshJobData extends RefreshJobCommon {
  readonly kind: "vault-refresh";
}

/** One Connection's read. */
export interface ConnectionReadJobData extends RefreshJobCommon {
  readonly kind: "connection-read";
  readonly connectionId: string;
  /**
   * **The first read after connect, with no pulse behind it**. The one job the warmth gate lets through on a cold Vault; absent on
   * every read a fan-out enqueues.
   */
  readonly afterConnect?: true;
}

export interface ArchiveReadJobData extends RefreshJobCommon {
  readonly kind: "archive-read";
  readonly connectionId: string;
  readonly operationId: string;
}

export interface PreparationJobData extends RefreshJobCommon {
  readonly kind: "preparation";
  readonly unit: PreparationUnit;
  readonly unitKey: string;
}

export type RefreshJobData = VaultRefreshJobData | ConnectionReadJobData | PreparationJobData | ArchiveReadJobData;

/**
 * **One attempt, on every queue, and no backoff**.
 *
 * **The next pulse is the retry**, with no exception. A Device that still wants the data asks again
 * within the interval the server named, and one that has gone away should not have us reading
 * someone's mailbox on its behalf.
 *
 * There used to be a three-attempt ladder "for a crashed worker or a dropped connection". It
 * covered neither: a crashed worker's job comes back already marked undeliverable and is failed
 * **without the processor running**, so it never touches `attempts`; and a provider's refusal never
 * fails a job at all (`RefreshService` catches it per Connection). What was left to retry was our
 * own infrastructure, and replaying that means replaying a whole pass over somebody's provider — the
 * cursor is written last — against a free retry 45 seconds later. `attempts: 1` is BullMQ's default;
 * it is spelled out so nobody reads its absence as an oversight.
 *
 * ⚠ **`attempts: 1` is not `maxStalledCount: 0`**, and the two may not be collapsed: this bounds our
 * re-runs, that bounds BullMQ's. The other is a *worker* option and lives in
 * `QueueService.createWorker`.
 *
 * `removeOnComplete` is `true` and not a count, and that is not tidiness: BullMQ's duplicate check
 * is `EXISTS` on the job key, so a retained completed job would hold its id and block every future
 * enqueue under it. **A failed job expires after a day** — it is the evidence an operator reads, and
 * it is removed early by the next request that wants its id [`platform/queue/coalescing.ts`]. But at
 * a Connection's grain an id can be orphaned for good: a deleted, disabled or permanently floored
 * Connection is never enqueued again, so without the age its failed job would stay for ever. The age
 * is enforced when BullMQ next fails a job on that queue, which bounds growth exactly where growth
 * happens. The **record** of a failure is never in Redis: it is the consumer's log line and the
 * `refreshAttempt` metric.
 */
export const REFRESH_JOB_OPTIONS: JobsOptions = {
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: { age: 86_400 },
};
