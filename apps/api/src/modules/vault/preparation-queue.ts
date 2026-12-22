import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { Job } from "bullmq";
import { ConfigService } from "../../platform/config/config.service.js";
import { enqueueCoalesced } from "../../platform/queue/coalescing.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import { PREPARE_QUEUE, REFRESH_EXPERIMENTAL_QUEUE } from "../../platform/queue/queue-names.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { warmWindowMs } from "./warmth.js";
import {
  PREPARATION_JOB,
  type PreparationJobData,
  preparationJobId,
  REFRESH_JOB_OPTIONS,
  type RefreshJobData,
} from "./refresh-jobs.js";

/**
 * **Where the work a miss buys is recorded**.
 *
 * And what it was not allowed to change.
 *
 * It coalesced
 * *per replica*, and a job never left the map because nothing completed it. Both are closed here —
 * the queue is BullMQ's, shared by every replica, and the worker completes what it consumes.
 *
 * **The key did not move then, and moved once since**.
 *
 * - The queue key is the **unit of preparation**, not the missed file. Without
 *   that, 1 800 misses on a `wholeConnection` Source become 1 800 mailbox crawls.
 * - A `byObject` Source's unit is **one kind of an object** (`connection + source_type + kind +
 *   source_object_id`), because that tuple is the Manifest's identity and it is what such a Source
 *   is addressed by. The kind joined it with PostgreSQL, whose one fetch lands one file (see
 *   `ObjectUnit.kind`).
 * - A Source declaring `prepare: wholeConnection`  has a **connection** unit
 *   (`connection + source_type`), so every miss on it, however many, is one job: its only way to
 *   produce a missed file is a full pass, and a job per object was a full pass per object. The declaration lives on the plugin, which this module
 *   cannot reach, so `PrepareService` — composed above `IngestionModule` — picks the shape.
 *
 * **It has a queue of its own, `prepare`**. It shared `refresh` until
 * then, so one Device's restore of a cold Buffer — thousands of misses — sat in front of every
 * other Vault's read. Somebody is waiting on a preparation and nobody is waiting on a pass, which is
 * the whole of `queue-names.ts`'s rule. The job id still differs from a Vault refresh's, as
 * `refresh-jobs.ts` explains: same kind of work, different thing coalesced.
 *
 * ⚠ **Except an experimental Source's, which waits on `refresh-experimental`**. Its preparation is a full read of a Source nobody has verified, and on
 * `prepare` it would hold a slot a Device's verified files are waiting on.
 */

/**
 * The addressable thing a preparation job is *about*. Not the path — the path is what missed.
 * Which of the two a miss becomes is the Source's `prepare` declaration; see the header.
 */
export type PreparationUnit = ConnectionUnit | ObjectUnit;

/** A `wholeConnection` Source's unit: the Connection, and nothing below it. */
export interface ConnectionUnit {
  readonly connectionId: string;
  readonly sourceType: string;
}

/** A `byObject` Source's unit: one kind of one object. */
export interface ObjectUnit extends ConnectionUnit {
  readonly sourceObjectId: string;
  /**
   * The Manifest row's `kind`, carried so an addressed read can be *addressed* — `ObjectRef` is
   * `{sourceObjectId, kind}`, and this is where the second half comes from.
   *
   * ⚠ **It is keyed**. It was carried and not keyed, on the
   * premise that one fetch lands every file of an object, so a Postgres table's two files would
   * coalesce into one job. A census Source's one fetch lands **one** file — the body pass stamps an
   * entry's version on every file its fetch produced, so it cannot land two — and a PostgreSQL
   * relation's rows and summary are two fetches: under the old key a Device missing both got one
   * and had to ask again. A Source whose one fetch lands every kind pays one job per kind, each
   * producing the same files; the second finds them current.
   */
  readonly kind: string;
}

export interface PreparationJob {
  readonly id: string;
  readonly vaultId: string;
  /** The coalescing key. Two requests naming one unit are one job, by this string. */
  readonly unitKey: string;
  /**
   * **A floor on how soon a Device may ask again, and not a prediction**. The same 30 seconds on every kind — an addressed fetch and a `wholeConnection` pass
   * alike — and nothing derives it from the job, because neither side treats it as an estimate:
   * the client sleeps it at most twice inside a pass and clamps at 600 s, and a guess too short
   * costs us a re-ask while one too long costs the person a Vault that stops reading. A fact a Device can check.
   */
  readonly retryAfterSeconds: number;
  readonly enqueuedAt: Date;
}

export interface EnqueuedPreparation {
  readonly job: PreparationJob;
  /** `true` when the work was already in flight and this request joined it rather than adding one. */
  readonly reused: boolean;
}

/** How soon a Device may ask again about any preparation. See `retryAfterSeconds`. */
export const PREPARATION_RETRY_AFTER_SECONDS = 30;

export function unitKeyOf(unit: PreparationUnit): string {
  // ` ` rather than `:` — a `source_object_id` may contain anything a provider puts in an id,
  // and two units must not be able to collide into one key by containing each other's separator.
  // So the object id is **last**, and every field before it is one a space never appears in: a
  // UUID, a catalog key, a plugin's kind constant. A PostgreSQL id holds spaces (`Sales Team.leads~…`).
  // A connection unit's key is two of those fields and an object unit's at least four, so neither
  // can spell the other.
  if (!("sourceObjectId" in unit)) return [unit.connectionId, unit.sourceType].join(" ");
  return [unit.connectionId, unit.sourceType, unit.kind, unit.sourceObjectId].join(" ");
}

/**
 * The port. An abstract class rather than a symbol token so the swap is checked by the compiler,
 * and so nothing has to invent a `PREPARATION_QUEUE` string that two files could spell differently.
 */
export abstract class PreparationQueue {
  /** `experimental` is the unit's Source's plugin slot: it picks `refresh-experimental` over `prepare`. */
  abstract enqueue(scope: VaultScope, unit: PreparationUnit, experimental: boolean): Promise<EnqueuedPreparation>;
  /** Every job outstanding for a Vault. The coalescing property is asserted through this. */
  abstract pending(scope: VaultScope): Promise<readonly PreparationJob[]>;
}

/** The states a job that is still going to happen can be in — what `pending` means. */
const PENDING_STATES = ["waiting", "active", "delayed", "prioritized", "waiting-children"] as const;

export function preparationSyncKey(prefix: string, vaultId: string): string {
  return `${prefix}:prepare-sync:${vaultId}`;
}

/** Both deadlines follow the exact unit coalesced by BullMQ. */
export function preparationKeys(prefix: string, jobId: string) {
  const id = createHash("sha256").update(jobId).digest("hex");
  return { demand: `${prefix}:prepare-demand:${id}`, cooldown: `${prefix}:prepare-cooldown:${id}` };
}

// A validated miss renews only this job's demand, never the sync opened by a pulse.
// Further GETs can keep the sync alive. The worker requires both deadlines to hold.
const CONFIRM_PREPARATION = `
if redis.call("PEXPIRETIME", KEYS[1]) >= tonumber(ARGV[1]) then
  redis.call("SET", KEYS[2], "1", "PXAT", ARGV[2])
end
return redis.call("PTTL", KEYS[3])
`;

@Injectable()
export class DurablePreparationQueue extends PreparationQueue {
  readonly #queues: QueueService;

  constructor(queues: QueueService, private readonly config: ConfigService) {
    super();
    this.#queues = queues;
  }

  async enqueue(scope: VaultScope, unit: PreparationUnit, experimental: boolean): Promise<EnqueuedPreparation> {
    const vaultId = vaultIdFor(scope);
    const unitKey = unitKeyOf(unit);
    const jobId = preparationJobId(vaultId, unitKey);
    const data: PreparationJobData = { kind: "preparation", vaultId, unit, unitKey, nonce: newUuidV7() };
    const lane = this.#queues.queue(experimental ? REFRESH_EXPERIMENTAL_QUEUE : PREPARE_QUEUE);
    // A refusal schedules nothing on its own. Only another miss can request the delayed job.
    const { prefix, client } = this.#queues;
    const { demand, cooldown } = preparationKeys(prefix, jobId);
    const now = Date.now();
    const delay = Number(await client.eval(CONFIRM_PREPARATION, 3, preparationSyncKey(prefix, vaultId), demand, cooldown,
      now, now + warmWindowMs(this.config.config.pulseIntervalSeconds)));

    const { reused } = await enqueueCoalesced(lane, {
      jobId,
      name: PREPARATION_JOB,
      data,
      options: delay > 0 ? { ...REFRESH_JOB_OPTIONS, delay } : REFRESH_JOB_OPTIONS,
    });

    const stored = await lane.getJob(jobId);
    return {
      reused,
      job: {
        id: jobId,
        vaultId,
        unitKey,
        retryAfterSeconds: PREPARATION_RETRY_AFTER_SECONDS,
        // The job that actually landed, whoever created it — so two Devices reporting the same
        // miss are told about one job with one enqueue time, which is what coalescing means.
        enqueuedAt: new Date(stored?.timestamp ?? Date.now()),
      },
    };
  }

  async pending(scope: VaultScope): Promise<readonly PreparationJob[]> {
    const vaultId = vaultIdFor(scope);
    // Both lanes a preparation can wait on; `refresh-experimental`'s reads are filtered out below.
    const jobs = (
      await Promise.all(
        ([PREPARE_QUEUE, REFRESH_EXPERIMENTAL_QUEUE] as const).map((name) => this.#queues.queue(name).getJobs([...PENDING_STATES])),
      )
    ).flat();
    return jobs.filter(isPreparationFor(vaultId)).map((job) => ({
      id: String(job.id),
      vaultId,
      unitKey: (job.data as PreparationJobData).unitKey,
      retryAfterSeconds: PREPARATION_RETRY_AFTER_SECONDS,
      enqueuedAt: new Date(job.timestamp),
    }));
  }
}

/**
 * The Vault filter is applied here rather than in a query because BullMQ has no index to filter on
 * — a queue is not a table. It is honest for what `pending` is for (asserting the coalescing
 * property, and a Vault's own outstanding work) and it is not on any request's hot path: nothing in
 * the Device API calls it.
 */
function isPreparationFor(vaultId: string): (job: Job) => boolean {
  return (job) => {
    const data = job.data as RefreshJobData | undefined;
    return data?.kind === "preparation" && data.vaultId === vaultId;
  };
}
