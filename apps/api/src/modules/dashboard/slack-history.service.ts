import { isDeepStrictEqual } from "node:util";
import { Injectable, Logger } from "@nestjs/common";
import type { ArchiveStatusWire, RereadHistoryRefusalReason } from "@moat8/contract";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { SourceWorkBlocked, SourceWorkPolicy } from "../billing/source-work-policy.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import type { ConnectionRow } from "../connections/connections.table.js";
import { SlackArchiveRepository } from "../connections/slack-archive.repository.js";
import type { SlackArchiveOperation } from "../connections/slack-archive.table.js";
import { PulseService } from "../vault/pulse.service.js";
import { RefreshQueue } from "../vault/refresh-queue.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { SlackArchiveConflict, SlackArchiveCooldown, SlackArchiveService, SlackArchiveUnavailable } from "../ingestion/sources/slack/archive.service.js";

export interface ArchiveStatusView {
  readonly available: boolean;
  readonly state: ArchiveStatusWire["state"];
  readonly kind: ArchiveStatusWire["kind"];
  readonly operationId: string | null;
  readonly acceptedAt: string | null;
  readonly nextManualAt: string | null;
  readonly waitingForDevice: boolean;
  readonly disabledReason: ArchiveStatusWire["disabled_reason"];
}

const DAY_MS = 86_400_000;
const refused = (reason: RereadHistoryRefusalReason) => new ApiError(409, "request_failed", "History reread is unavailable", { reason });

/** Dashboard acceptance and read-only lifecycle projection; provider reads remain demand-driven. */
@Injectable()
export class SlackHistoryService {
  readonly #logger = new Logger(SlackHistoryService.name);
  constructor(
    private readonly database: DatabaseService,
    private readonly registry: SourceRegistry,
    private readonly archive: SlackArchiveService,
    private readonly queue: RefreshQueue,
    private readonly pulse: PulseService,
    private readonly access: SourceWorkPolicy,
  ) {}

  async accept(scope: VaultScope, connectionId: string, requestId: string | undefined, at = new Date()) {
    const row = await new ConnectionsRepository(this.database.db).findById(scope, connectionId);
    if (row === undefined || row.state === "disconnected") throw new ApiError(404, "not_found", "No such source");
    if (!this.available(row)) throw refused("history_unavailable");
    if (row.state !== "active") throw refused("history_inactive");
    let operation: SlackArchiveOperation;
    try {
      operation = await this.archive.start(scope, connectionId, { origin: "manual", at,
        ...(requestId === undefined ? {} : { requestId }) });
    } catch (error) {
      if (error instanceof SourceWorkBlocked) throw refused("history_inactive");
      if (error instanceof SlackArchiveConflict) throw refused("history_unfinished");
      if (error instanceof SlackArchiveUnavailable) {
        const current = await new ConnectionsRepository(this.database.db).findById(scope, connectionId);
        if (current === undefined || current.state === "disconnected") throw new ApiError(404, "not_found", "No such source");
        throw refused("history_inactive");
      }
      if (error instanceof SlackArchiveCooldown) throw new ApiError(429, "rate_limited", "History reread is cooling down", {
        reason: "history_cooldown", next_manual_at: error.nextManualAt.toISOString(),
        retry_after_seconds: Math.max(1, Math.ceil((error.nextManualAt.getTime() - at.getTime()) / 1000)),
      });
      throw error;
    }
    // Acceptance is already durable; a failed nudge leaves the same operation for the next pulse.
    if (!["completed", "cancelled"].includes(operation.lifecycle) && (await this.pulse.warmth(scope, at)).warm) {
      try { await this.queue.enqueueArchive(scope, connectionId, operation.id); }
      catch { this.#logger.warn(`source ${connectionId}: history reread accepted; queue nudge will retry on Device demand`); }
    }
    return { archiveStatus: await this.forConnection(scope, row, at, operation) };
  }

  available(row: ConnectionRow): boolean {
    if (row.sourceType !== "slack") return false;
    const declaration = this.registry.require(row.sourceType).enumeration;
    return declaration.kind === "census" && declaration.bounded !== undefined;
  }

  async forConnection(scope: VaultScope, row: ConnectionRow, at = new Date(), accepted?: SlackArchiveOperation): Promise<ArchiveStatusView | undefined> {
    if (!this.available(row)) return undefined;
    const repository = new SlackArchiveRepository(this.database.db);
    const [state, operation, warmth] = await Promise.all([
      repository.state(scope, row.id), accepted ?? repository.latest(scope, row.id), this.pulse.warmth(scope, at),
    ]);
    const next = state?.lastManualAt === null || state?.lastManualAt === undefined ? null : new Date(state.lastManualAt.getTime() + DAY_MS);
    const completedCurrent = operation?.lifecycle === "completed" && operation.generation === state?.generation && operation.archiveDays === state.archiveDays && isDeepStrictEqual(operation.config, row.config);
    const unfinished = operation !== undefined && !["completed", "cancelled"].includes(operation.lifecycle);
    let access = true;
    try { await this.access.assertAllowed(scope, row.id); }
    catch (error) { if (!(error instanceof SourceWorkBlocked)) throw error; access = false; }
    const presence = unfinished ? await this.queue.archiveState(scope, row.id, operation.id).catch(() => "idle" as const) : "idle";
    return {
      available: true,
      state: unfinished ? !access || row.state !== "active" || (["running", "interrupted"].includes(operation.lifecycle) && presence === "idle") ? "paused" :
        presence === "running" ? "reading" : "queued" : completedCurrent ? "completed" : "idle",
      kind: operation === undefined ? null : operation.origin === "manual" ? "reread" : "import",
      operationId: operation?.id ?? null,
      acceptedAt: operation?.createdAt.toISOString() ?? null,
      nextManualAt: next?.toISOString() ?? null,
      waitingForDevice: unfinished && !warmth.warm,
      disabledReason: !access ? "platform_access" : row.state !== "active" ? "inactive" : unfinished ? "unfinished" :
        next !== null && at.getTime() < next.getTime() ? "cooldown" : null,
    };
  }
}
