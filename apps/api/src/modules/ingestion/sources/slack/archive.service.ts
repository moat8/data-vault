import { Injectable, Optional } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { ConfigService } from "../../../../platform/config/config.service.js";
import { DatabaseService } from "../../../../platform/db/database.module.js";
import type { DbExecutor } from "../../../../platform/db/database.js";
import type { VaultScope } from "../../../../platform/db/scope/vault-scope.js";
import { SourceWorkPolicy } from "../../../billing/source-work-policy.js";
import { ConnectionsRepository } from "../../../connections/connections.repository.js";
import type { ConnectionRow } from "../../../connections/connections.table.js";
import { SlackArchiveRepository } from "../../../connections/slack-archive.repository.js";
import type { SlackArchiveOperation, SlackArchiveOrigin } from "../../../connections/slack-archive.table.js";
import { DeliveryBufferService } from "../../../vault/delivery-buffer.service.js";
import { MAX_DOWNLOADABLE_BYTES } from "../../../vault/file-delivery.service.js";
import { ReconciliationService } from "../../../vault/reconciliation.service.js";
import { SourceRuntime } from "../../source-runtime.js";
import { slackConfigSchema } from "./config.js";
import type { SlackArchiveDiscovery } from "./archive-discovery.js";
import { owedSlackIntervals } from "./archive-planning.js";
import { slackHorizonFloorMs, utcDayOf, utcDayStartMs } from "./horizon.js";

export class SlackArchiveUnavailable extends Error {}
export class SlackArchiveConflict extends Error {}
export class SlackArchiveCooldown extends Error {
  constructor(readonly nextManualAt: Date) { super("Slack history reread is cooling down"); }
}
export class SlackArchiveSuperseded extends Error {}
const MANUAL_INTERVAL_MS = 86_400_000;

/** Durable planning and one independently authoritative channel/day; scheduling remains demand-driven. */
@Injectable()
export class SlackArchiveService {
  constructor(
    private readonly database: DatabaseService,
    private readonly config: ConfigService,
    private readonly runtime: SourceRuntime,
    private readonly reconciliation: ReconciliationService,
    private readonly buffer: DeliveryBufferService,
    @Optional() private readonly access?: SourceWorkPolicy,
  ) {}

  async start(scope: VaultScope, connectionId: string, input: {
    origin: SlackArchiveOrigin; at: Date; requestId?: string; fromDay?: string; throughDay?: string;
  }): Promise<SlackArchiveOperation> {
    return this.database.db.transaction(async tx => {
      const live = await new ConnectionsRepository(tx).lockById(scope, connectionId);
      if (live === undefined || live.state !== "active" || live.sourceType !== "slack") throw new SlackArchiveUnavailable("Source cannot reread Slack history");
      await this.access?.assertAllowed(scope, connectionId);
      const archive = new SlackArchiveRepository(tx);
      const state = await archive.adopt(scope, connectionId, this.config.config.slackArchiveDays);
      if (input.origin === "manual" && input.requestId !== undefined) {
        const replay = await archive.replay(scope, connectionId, input.requestId);
        if (replay !== undefined) return replay;
      }
      if (await archive.pending(scope, connectionId)) throw new SlackArchiveConflict("Slack history import is already unfinished");
      if (input.origin === "manual" && state.lastManualAt !== null && input.at.getTime() < state.lastManualAt.getTime() + MANUAL_INTERVAL_MS) {
        throw new SlackArchiveCooldown(new Date(state.lastManualAt.getTime() + MANUAL_INTERVAL_MS));
      }
      const publicConfig = slackConfigSchema.parse(live.config);
      const fromDay = input.fromDay ?? utcDayOf(slackHorizonFloorMs(input.at.getTime(), state.archiveDays));
      const historicalThrough = utcDayOf(slackHorizonFloorMs(input.at.getTime(), publicConfig.horizonDays) - MANUAL_INTERVAL_MS);
      return archive.create(scope, { connectionId, origin: input.origin, at: input.at,
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        fromDay,
        throughDay: input.throughDay ?? (input.origin === "manual" ? utcDayOf(input.at.getTime()) : historicalThrough < fromDay ? fromDay : historicalThrough),
        archiveDays: state.archiveDays, generation: state.generation, config: live.config, connectedAt: live.connectedAt });
    });
  }

  /** The caller has already admitted this read through warmth/access; no provider request during acceptance. */
  async readSlice(scope: VaultScope, connectionId: string, operationId: string, at: Date): Promise<{ kind: "pending" | "completed" | "interrupted" | "stale" }> {
    const repository = new SlackArchiveRepository(this.database.db);
    let operation = await repository.operation(scope, connectionId, operationId);
    if (operation === undefined || operation.lifecycle === "cancelled") return { kind: "stale" };
    if (operation.lifecycle === "completed") return { kind: "completed" };
    try {
      // The first catalog and its channel progress commit together. No history is read for this phase.
      if (operation.catalogDiscovered === null) {
        const outcome = await this.runtime.read(scope, {
          connectionId, archiveSlice: { fromDay: operation.fromDay, throughDay: operation.throughDay, onDiscovered() {} },
          boundedPolicy: { nowMs: at.getTime(), archiveFloor: utcDayOf(slackHorizonFloorMs(at.getTime(), operation.archiveDays)),
            validateLanding: (db, live) => this.validate(scope, db, live, operation!) },
          store: async () => {},
        });
        const evidence = outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.boundedCensus : undefined;
        if (evidence?.catalog === undefined || outcome.bodyFetchTruncated) {
          await repository.interrupted(scope, operationId, at);
          return { kind: "interrupted" };
        }
        const catalogLanding = await this.reconciliation.reconcile(scope, outcome.enumeration, operation.connectedAt,
          { cursor: undefined, onCommit: async (db, live) => {
            await this.validate(scope, db, live, operation!);
            await new SlackArchiveRepository(db).discoverCatalog(scope, operation!, evidence.catalog!, at);
          } }, undefined, outcome.landingGuard);
        if (catalogLanding.refusal === "connection-is-no-longer-live") return { kind: "stale" };
        const resumed = await repository.operation(scope, connectionId, operationId);
        if (resumed === undefined || resumed.lifecycle === "cancelled") return { kind: "stale" };
        operation = resumed;
        if (operation.lifecycle === "completed") return { kind: "completed" };
      }
      const channel = await repository.next(scope, operationId);
      if (channel?.nextThroughDay == null) return { kind: "completed" };
      const expectedThroughDay = channel.nextThroughDay;
      const currentFloor = utcDayOf(slackHorizonFloorMs(at.getTime(), operation.archiveDays));
      let fromDay = operation.fromDay < currentFloor ? currentFloor : operation.fromDay;
      let throughDay = expectedThroughDay;
      if (fromDay > expectedThroughDay) {
        await this.database.db.transaction(async db => {
          const live = await new ConnectionsRepository(db).lockById(scope, connectionId);
          if (live === undefined) throw new SlackArchiveSuperseded("Slack archive source disappeared");
          await this.validate(scope, db, live, operation!);
          await new SlackArchiveRepository(db).finishChannel(scope, operationId, channel.channelId, expectedThroughDay, at);
        });
        return { kind: (await repository.operation(scope, connectionId, operationId))?.lifecycle === "completed" ? "completed" : "pending" };
      }
      if (operation.origin !== "manual") {
        const scans = (await repository.scans(scope, connectionId)).filter(scan => scan.channelId === channel.channelId);
        const gap = owedSlackIntervals(fromDay, expectedThroughDay, scans)[0];
        if (gap === undefined) {
          await this.database.db.transaction(async db => {
            const live = await new ConnectionsRepository(db).lockById(scope, connectionId);
            if (live === undefined) throw new SlackArchiveSuperseded("Slack archive source disappeared");
            await this.validate(scope, db, live, operation!);
            await new SlackArchiveRepository(db).finishChannel(scope, operationId, channel.channelId, expectedThroughDay, at);
          });
          return { kind: (await repository.operation(scope, connectionId, operationId))?.lifecycle === "completed" ? "completed" : "pending" };
        }
        fromDay = gap.fromDay;
        throughDay = gap.throughDay;
      }
      await this.database.db.transaction(async db => {
        const live = await new ConnectionsRepository(db).lockById(scope, connectionId);
        if (live === undefined) throw new SlackArchiveSuperseded("Slack archive source disappeared");
        await this.validate(scope, db, live, operation!);
        await new SlackArchiveRepository(db).attempt(scope, operationId, channel.channelId, throughDay, at);
      });
      let discovery: SlackArchiveDiscovery | undefined;
      const outcome = await this.runtime.read(scope, {
        connectionId, archiveSlice: { channelId: channel.channelId, fromDay, throughDay,
          onDiscovered(value) { discovery = value.providerLimited ? { ...value, fromDay: operation!.fromDay < currentFloor ? currentFloor : operation!.fromDay }
            : value.nextThroughDay === null && fromDay > operation!.fromDay
              ? { ...value, nextThroughDay: utcDayOf(utcDayStartMs(fromDay) - MANUAL_INTERVAL_MS) } : value; } },
        boundedPolicy: { nowMs: at.getTime(), archiveFloor: utcDayOf(slackHorizonFloorMs(at.getTime(), operation.archiveDays)),
          validateLanding: (db, live) => this.validate(scope, db, live, operation!) },
        store: async file => {
          if (file.content !== undefined && file.object.sizeBytes <= MAX_DOWNLOADABLE_BYTES) {
            if (!(await this.buffer.available(scope, file.object.contentHash)) || !(await this.buffer.reconfirm(scope, file.object.contentHash))) {
              await this.buffer.store(scope, file.object.contentHash, file.content);
            }
          }
        },
        landPortion: async (objects, memberships, guard) => {
          const landed = await this.reconciliation.reconcilePortion(scope, connectionId, objects, operation!.connectedAt, memberships, guard);
          return landed.refusal !== "connection-is-no-longer-live";
        },
      });
      if (outcome.enumeration.result.outcome === "failed") {
        await repository.interrupted(scope, operationId, at);
        return { kind: "interrupted" };
      }
      const catalog = outcome.enumeration.result.boundedCensus?.catalog;
      const removedChannel = catalog !== undefined && !catalog.includes(channel.channelId);
      const complete = removedChannel || discovery !== undefined && outcome.enumeration.result.outcome === "completed" &&
        outcome.enumeration.result.boundedCensus !== undefined && !outcome.bodyFetchTruncated &&
        !(outcome.enumeration.result.parentCompletions ?? []).some(parent => parent.settlement === null);
      const applied = await this.reconciliation.reconcile(scope, outcome.enumeration, operation.connectedAt,
        { cursor: undefined, onCommit: async (db, live) => {
          await this.validate(scope, db, live, operation!);
          const archive = new SlackArchiveRepository(db);
          if (discovery !== undefined) await archive.discovered(scope, operationId, channel.channelId, discovery, at);
          if (removedChannel) {
            await archive.retainChannels(scope, connectionId, catalog!);
            await archive.finishChannel(scope, operationId, channel.channelId, expectedThroughDay, at);
          } else if (complete) await archive.settle(scope, operation!, channel.channelId, expectedThroughDay, discovery!, at);
          else await archive.interrupted(scope, operationId, at);
        } }, undefined, outcome.landingGuard);
      if (applied.refusal === "connection-is-no-longer-live") return { kind: "stale" };
      const after = await repository.operation(scope, connectionId, operationId);
      return { kind: after?.lifecycle === "completed" ? "completed" : complete ? "pending" : "interrupted" };
    } catch (error) {
      await repository.interrupted(scope, operationId, at);
      if (error instanceof SlackArchiveSuperseded) return { kind: "stale" };
      throw error;
    }
  }

  async validate(scope: VaultScope, db: DbExecutor, live: ConnectionRow, operation: SlackArchiveOperation): Promise<void> {
    const repository = new SlackArchiveRepository(db);
    const state = await repository.state(scope, operation.connectionId);
    const current = await repository.operation(scope, operation.connectionId, operation.id);
    if (live.state !== "active" || live.sourceType !== "slack" || live.connectedAt?.getTime() !== operation.connectedAt?.getTime() ||
        !isDeepStrictEqual(live.config, operation.config) || state?.generation !== operation.generation ||
        state.archiveDays !== operation.archiveDays || state.archiveDays !== this.config.config.slackArchiveDays ||
        current === undefined || current.lifecycle === "cancelled" || current.lifecycle === "completed") {
      throw new SlackArchiveSuperseded("Slack archive snapshot was superseded");
    }
  }
}
