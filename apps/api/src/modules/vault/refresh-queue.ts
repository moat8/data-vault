import { Injectable } from "@nestjs/common";
import { enqueueCoalesced, type JobPresence, presenceOf } from "../../platform/queue/coalescing.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import {
  FAN_OUT_QUEUE,
  REFRESH_EXPERIMENTAL_QUEUE,
  REFRESH_LONG_QUEUE,
  REFRESH_QUEUE,
  type ReadLane,
} from "../../platform/queue/queue-names.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import {
  ARCHIVE_READ_JOB,
  archiveReadJobId,
  type ArchiveReadJobData,
  CONNECTION_READ_JOB,
  type ConnectionReadJobData,
  REFRESH_JOB_OPTIONS,
  VAULT_REFRESH_JOB,
  type VaultRefreshJobData,
  connectionReadJobId,
  vaultRefreshJobId,
} from "./refresh-jobs.js";

/**
 * **Reading a Vault's Sources is asked for here, and by nothing else**.
 *
 * A pulse is the only trigger, with one exception: a Connection's first read right after it is
 * connected, which a person just asked for by connecting it. There is no scheduler, and the temptation this port must never grow
 * — "refresh anyway if the last one was a while ago" — is precisely the cron this system decided
 * not to have. Nothing in this file reads a clock.
 *
 * `reused: true` is the honest report that a pulse **found** a job rather than creating one, which
 * is what ten Devices on one Vault look like from the server's side.
 */

/** The three words the wire has [`packages/contract/src/pulse.ts`]. */
export type RefreshState = JobPresence;

export interface RefreshReport {
  readonly state: RefreshState;
  readonly reused: boolean;
}

/**
 * The port. An abstract class rather than a symbol token for the same reason `PreparationQueue` is
 * one: the binding is checked by the compiler, and nothing has to invent a token string two files
 * could spell differently.
 */
export abstract class RefreshQueue {
  /**
   * The demand signal. Enqueues this Vault's fan-out, or joins the one already in flight. What the
   * report describes is that fan-out — alive for milliseconds — not any read it enqueues.
   */
  abstract request(scope: VaultScope): Promise<RefreshReport>;
  /**
   * Enqueues one Connection's read on `lane`, or joins it. The fan-out's, and — with `afterConnect` —
   * the connect path's first read, and nobody else's. A Connection's Source never
   * changes, so its read is always on the same lane and `read <connectionId>` still coalesces there —
   * a pulse's read that arrives while the first one waits joins it.
   */
  abstract requestRead(
    scope: VaultScope,
    connectionId: string,
    lane: ReadLane,
    options?: { readonly afterConnect?: true },
  ): Promise<RefreshReport>;
  /**
   * What is in flight for each of these Connections right now, without asking for any. One `getJob`
   * per id per read lane, issued in one tick, which ioredis pipelines into about one round trip.
   */
  abstract enqueueArchive(scope: VaultScope, connectionId: string, operationId: string): Promise<RefreshReport>;
  abstract archiveState(scope: VaultScope, connectionId: string, operationId: string): Promise<RefreshState>;

  abstract statesFor(scope: VaultScope, connectionIds: readonly string[]): Promise<ReadonlyMap<string, RefreshState>>;
}

@Injectable()
export class DurableRefreshQueue extends RefreshQueue {
  readonly #queues: QueueService;

  constructor(queues: QueueService) {
    super();
    this.#queues = queues;
  }

  async request(scope: VaultScope): Promise<RefreshReport> {
    const vaultId = vaultIdFor(scope);
    const data: VaultRefreshJobData = { kind: "vault-refresh", vaultId, nonce: newUuidV7() };

    // **The job id is the Vault id, bare.** That single line is the pulse's coalescing, and the
    // reason there is no lock anywhere here.
    return enqueueCoalesced(this.#queues.queue(FAN_OUT_QUEUE), {
      jobId: vaultRefreshJobId(vaultId),
      name: VAULT_REFRESH_JOB,
      data,
      options: REFRESH_JOB_OPTIONS,
    });
  }

  async requestRead(
    scope: VaultScope,
    connectionId: string,
    lane: ReadLane,
    options: { readonly afterConnect?: true } = {},
  ): Promise<RefreshReport> {
    const data: ConnectionReadJobData = {
      kind: "connection-read",
      vaultId: vaultIdFor(scope),
      connectionId,
      nonce: newUuidV7(),
      ...options,
    };
    return enqueueCoalesced(this.#queues.queue(lane), {
      jobId: connectionReadJobId(connectionId),
      name: CONNECTION_READ_JOB,
      data,
      options: REFRESH_JOB_OPTIONS,
    });
  }

  async enqueueArchive(scope: VaultScope, connectionId: string, operationId: string): Promise<RefreshReport> {
    const data: ArchiveReadJobData = { kind: "archive-read", vaultId: vaultIdFor(scope), connectionId, operationId, nonce: newUuidV7() };
    return enqueueCoalesced(this.#queues.queue(REFRESH_LONG_QUEUE), {
      jobId: archiveReadJobId(connectionId, operationId), name: ARCHIVE_READ_JOB, data,
      // BullMQ drains ordinary unprioritized reads before its prioritized set.
      options: { ...REFRESH_JOB_OPTIONS, priority: 1 },
    });
  }

  async archiveState(_scope: VaultScope, connectionId: string, operationId: string): Promise<RefreshState> {
    return presenceOf(this.#queues.queue(REFRESH_LONG_QUEUE), archiveReadJobId(connectionId, operationId));
  }

  async statesFor(_scope: VaultScope, connectionIds: readonly string[]): Promise<ReadonlyMap<string, RefreshState>> {
    // Every read lane, because this port is handed ids and not Sources. A read is on one of them at
    // most, so whichever is not `idle` is the answer.
    const lanes = ([REFRESH_QUEUE, REFRESH_LONG_QUEUE, REFRESH_EXPERIMENTAL_QUEUE] as const).map((name) => this.#queues.queue(name));
    const states = await Promise.all(
      connectionIds.map(async (id) => {
        const found = await Promise.all(lanes.map((lane) => presenceOf(lane, connectionReadJobId(id))));
        return found.find((state) => state !== "idle") ?? "idle";
      }),
    );
    return new Map(connectionIds.map((id, index) => [id, states[index] ?? "idle"]));
  }
}
