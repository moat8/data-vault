import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import type { ArchiveSlice } from "../ingestion/source-plugin.js";
type SlackArchiveDiscovery = Parameters<ArchiveSlice["onDiscovered"]>[0];
import { slackArchiveStates as states, slackArchiveOperations as operations, slackArchiveChannels as channels,
  slackArchiveCoverage as coverage, type SlackArchiveOperation, type SlackArchiveOrigin } from "./slack-archive.table.js";

/** Mutations run under the Connection lock, including settlement inside final Manifest reconciliation. */
export class SlackArchiveRepository {
  constructor(private readonly db: DbExecutor) {}

  /** Caller holds the Connection lock: old scans cannot certify newly changed conversion output. */
  async invalidateConverterCoverage(scope: VaultScope, connectionId: string, at: Date): Promise<void> {
    await this.db.update(states).set({ generation: sql`${states.generation} + 1`, updatedAt: at })
      .where(and(ownedByVault(states, scope), eq(states.connectionId, connectionId)));
    await this.db.update(operations).set({ lifecycle: "cancelled", updatedAt: at })
      .where(and(ownedByVault(operations, scope), eq(operations.connectionId, connectionId), inArray(operations.lifecycle, ["pending", "running", "interrupted"])));
    await this.db.delete(coverage).where(and(ownedByVault(coverage, scope), eq(coverage.connectionId, connectionId)));
  }

  async state(scope: VaultScope, connectionId: string) {
    return (await this.db.select().from(states).where(and(ownedByVault(states, scope), eq(states.connectionId, connectionId))).limit(1))[0];
  }

  async adopt(scope: VaultScope, connectionId: string, archiveDays: number) {
    const existing = await this.state(scope, connectionId);
    if (existing?.archiveDays === archiveDays) return existing;
    if (existing === undefined) {
      return (await this.db.insert(states).values({ connectionId, vaultId: vaultIdFor(scope), archiveDays }).returning())[0]!;
    }
    await this.db.update(operations).set({ lifecycle: "cancelled", updatedAt: new Date() })
      .where(and(ownedByVault(operations, scope), eq(operations.connectionId, connectionId), inArray(operations.lifecycle, ["pending", "running", "interrupted"])));
    return (await this.db.update(states).set({ archiveDays, generation: existing.generation + 1, updatedAt: new Date() })
      .where(and(ownedByVault(states, scope), eq(states.connectionId, connectionId))).returning())[0]!;
  }

  async invalidateSnapshot(scope: VaultScope, connectionId: string, config: Record<string, unknown>, connectedAt: Date | null, at: Date, force = false) {
    const state = await this.state(scope, connectionId);
    if (state === undefined) return undefined;
    const pending = await this.pending(scope, connectionId);
    if (!force && (pending === undefined || (isDeepStrictEqual(pending.config, config) && pending.connectedAt?.getTime() === connectedAt?.getTime()))) return state;
    const generation = state.generation + 1;
    await this.db.update(states).set({ generation, updatedAt: at }).where(and(ownedByVault(states, scope), eq(states.connectionId, connectionId)));
    if (pending === undefined) return (await this.state(scope, connectionId))!;
    if (!isDeepStrictEqual(pending.config, config)) {
      await this.db.update(operations).set({ lifecycle: "cancelled", updatedAt: at }).where(and(ownedByVault(operations, scope), eq(operations.id, pending.id)));
    } else {
      // A new attachment episode invalidates old workers while preserving the accepted operation and scans.
      await this.db.update(operations).set({ generation, connectedAt, lifecycle: "pending", updatedAt: at }).where(and(ownedByVault(operations, scope), eq(operations.id, pending.id)));
    }
    return (await this.state(scope, connectionId))!;
  }

  async trimCoverage(scope: VaultScope, connectionId: string, archiveFloor: string, at: Date) {
    const scans = await this.scans(scope, connectionId);
    const removed = scans.filter(scan => scan.fromDay < archiveFloor);
    for (const scan of removed) {
      const identity = and(ownedByVault(coverage, scope), eq(coverage.connectionId, connectionId), eq(coverage.channelId, scan.channelId), eq(coverage.fromDay, scan.fromDay));
      if (scan.throughDay < archiveFloor) await this.db.delete(coverage).where(identity);
      else await this.db.update(coverage).set({ fromDay: archiveFloor, updatedAt: at }).where(identity);
    }
  }

  async retainChannels(scope: VaultScope, connectionId: string, included: readonly string[]) {
    const obsolete = (await this.scans(scope, connectionId)).filter(scan => !included.includes(scan.channelId));
    if (obsolete.length) await this.db.delete(coverage).where(and(ownedByVault(coverage, scope), eq(coverage.connectionId, connectionId), inArray(coverage.channelId, [...new Set(obsolete.map(scan => scan.channelId))])));
  }

  async pending(scope: VaultScope, connectionId: string) {
    return (await this.db.select().from(operations).where(and(ownedByVault(operations, scope), eq(operations.connectionId, connectionId),
      inArray(operations.lifecycle, ["pending", "running", "interrupted"]))).limit(1))[0];
  }

  async operation(scope: VaultScope, connectionId: string, operationId: string) {
    return (await this.db.select().from(operations).where(and(ownedByVault(operations, scope), eq(operations.connectionId, connectionId), eq(operations.id, operationId))).limit(1))[0];
  }

  async replay(scope: VaultScope, connectionId: string, requestId: string) {
    return (await this.db.select().from(operations).where(and(ownedByVault(operations, scope), eq(operations.connectionId, connectionId), eq(operations.requestId, requestId))).limit(1))[0];
  }

  async latest(scope: VaultScope, connectionId: string) {
    return (await this.db.select().from(operations).where(and(ownedByVault(operations, scope), eq(operations.connectionId, connectionId))).orderBy(desc(operations.createdAt), desc(operations.id)).limit(1))[0];
  }

  async create(scope: VaultScope, input: {
    connectionId: string; origin: SlackArchiveOrigin; requestId?: string; fromDay: string; throughDay: string;
    archiveDays: number; generation: number; config: Record<string, unknown>; connectedAt: Date | null; at: Date;
  }): Promise<SlackArchiveOperation> {
    const operation = (await this.db.insert(operations).values({ id: newUuidV7(), vaultId: vaultIdFor(scope), ...input,
      requestId: input.requestId ?? null, createdAt: input.at, updatedAt: input.at }).returning())[0]!;
    if (input.origin === "manual") await this.db.update(states).set({ lastManualAt: input.at, updatedAt: input.at })
      .where(and(ownedByVault(states, scope), eq(states.connectionId, input.connectionId)));
    return operation;
  }

  async discoverCatalog(scope: VaultScope, operation: SlackArchiveOperation, channelIds: readonly string[], at: Date, nextThroughDay: string | null = operation.throughDay) {
    if (operation.catalogDiscovered !== null) return;
    const pending = channelIds.length > 0 && nextThroughDay !== null;
    if (pending) await this.db.insert(channels).values([...new Set(channelIds)].map(channelId => ({
      vaultId: vaultIdFor(scope), operationId: operation.id, connectionId: operation.connectionId, channelId,
      nextThroughDay, createdAt: at, updatedAt: at,
    }))).onConflictDoNothing();
    await this.db.update(operations).set({ catalogDiscovered: at, lifecycle: pending ? "pending" : "completed",
      completedAt: pending ? null : at, updatedAt: at }).where(and(ownedByVault(operations, scope), eq(operations.id, operation.id)));
  }

  async progress(scope: VaultScope, operationId: string) {
    return this.db.select().from(channels).where(and(ownedByVault(channels, scope), eq(channels.operationId, operationId)))
      .orderBy(desc(channels.nextThroughDay), asc(channels.channelId));
  }

  async next(scope: VaultScope, operationId: string) {
    return (await this.db.select().from(channels).where(and(ownedByVault(channels, scope), eq(channels.operationId, operationId), isNotNull(channels.nextThroughDay)))
      .orderBy(desc(channels.nextThroughDay), asc(channels.channelId)).limit(1))[0];
  }

  async attempt(scope: VaultScope, operationId: string, channelId: string, throughDay: string, at: Date) {
    await this.db.update(channels).set({ attemptedThroughDay: throughDay, updatedAt: at })
      .where(and(ownedByVault(channels, scope), eq(channels.operationId, operationId), eq(channels.channelId, channelId)));
    await this.db.update(operations).set({ lifecycle: "running", updatedAt: at }).where(and(ownedByVault(operations, scope), eq(operations.id, operationId)));
  }

  async discovered(scope: VaultScope, operationId: string, channelId: string, discovery: SlackArchiveDiscovery, at: Date) {
    await this.db.update(channels).set({ discoveredFromDay: discovery.fromDay, discoveredThroughDay: discovery.throughDay, updatedAt: at })
      .where(and(ownedByVault(channels, scope), eq(channels.operationId, operationId), eq(channels.channelId, channelId)));
  }

  async interrupted(scope: VaultScope, operationId: string, at: Date) {
    await this.db.update(operations).set({ lifecycle: "interrupted", updatedAt: at }).where(and(ownedByVault(operations, scope), eq(operations.id, operationId),
      inArray(operations.lifecycle, ["pending", "running", "interrupted"])));
  }

  async settle(scope: VaultScope, operation: SlackArchiveOperation, channelId: string, expectedThroughDay: string, discovery: SlackArchiveDiscovery, at: Date) {
    const changed = await this.db.update(channels).set({ nextThroughDay: discovery.nextThroughDay,
      settledFromDay: discovery.fromDay, settledThroughDay: discovery.throughDay, discoveredFromDay: discovery.fromDay,
      discoveredThroughDay: discovery.throughDay, providerLimited: discovery.providerLimited ? at : null, updatedAt: at })
      .where(and(ownedByVault(channels, scope), eq(channels.operationId, operation.id), eq(channels.channelId, channelId), eq(channels.nextThroughDay, expectedThroughDay)))
      .returning();
    if (changed.length !== 1) throw new Error("Slack archive checkpoint scope was superseded");
    await this.recordCoverage(scope, operation.connectionId, channelId, discovery.fromDay, discovery.throughDay, at);
    const more = await this.next(scope, operation.id);
    await this.db.update(operations).set({ lifecycle: more ? "pending" : "completed", completedAt: more ? null : at, updatedAt: at })
      .where(and(ownedByVault(operations, scope), eq(operations.id, operation.id)));
  }

  async finishChannel(scope: VaultScope, operationId: string, channelId: string, expectedThroughDay: string, at: Date) {
    const changed = await this.db.update(channels).set({ nextThroughDay: null, updatedAt: at })
      .where(and(ownedByVault(channels, scope), eq(channels.operationId, operationId), eq(channels.channelId, channelId), eq(channels.nextThroughDay, expectedThroughDay))).returning();
    if (changed.length !== 1) throw new Error("Slack archive channel was superseded");
    const more = await this.next(scope, operationId);
    await this.db.update(operations).set({ lifecycle: more ? "pending" : "completed", completedAt: more ? null : at, updatedAt: at })
      .where(and(ownedByVault(operations, scope), eq(operations.id, operationId)));
  }

  async scans(scope: VaultScope, connectionId: string) {
    return this.db.select().from(coverage).where(and(ownedByVault(coverage, scope), eq(coverage.connectionId, connectionId))).orderBy(asc(coverage.channelId), asc(coverage.fromDay));
  }

  async recordCoverage(scope: VaultScope, connectionId: string, channelId: string, fromDay: string, throughDay: string, readStartedAt: Date) {
    // Bounded absence authority includes today; completed import proof must leave the read's start-day open.
    const lastCompletedDay = new Date(readStartedAt.getTime() - 86_400_000).toISOString().slice(0, 10);
    if (throughDay > lastCompletedDay) throughDay = lastCompletedDay;
    if (fromDay > throughDay) return;
    const touching = await this.db.select().from(coverage).where(and(ownedByVault(coverage, scope), eq(coverage.connectionId, connectionId), eq(coverage.channelId, channelId),
      sql`${coverage.fromDay} <= ${throughDay}::date + 1`, sql`${coverage.throughDay} >= ${fromDay}::date - 1`));
    const floor = [fromDay, ...touching.map(row => row.fromDay)].sort()[0]!;
    const ceiling = [throughDay, ...touching.map(row => row.throughDay)].sort().at(-1)!;
    if (touching.length) await this.db.delete(coverage).where(and(ownedByVault(coverage, scope), eq(coverage.connectionId, connectionId), eq(coverage.channelId, channelId), inArray(coverage.fromDay, touching.map(row => row.fromDay))));
    await this.db.insert(coverage).values({ vaultId: vaultIdFor(scope), connectionId, channelId, fromDay: floor, throughDay: ceiling, createdAt: readStartedAt, updatedAt: readStartedAt });
  }

  async purge(scope: VaultScope, connectionId: string) {
    await this.db.delete(operations).where(and(ownedByVault(operations, scope), eq(operations.connectionId, connectionId)));
    await this.db.delete(coverage).where(and(ownedByVault(coverage, scope), eq(coverage.connectionId, connectionId)));
    const state = await this.state(scope, connectionId);
    if (state?.lastManualAt != null) {
      // Disconnect cancels work but cannot refund an accepted manual launch on this Connection.
      await this.db.update(states).set({ generation: state.generation + 1, updatedAt: new Date() })
        .where(and(ownedByVault(states, scope), eq(states.connectionId, connectionId)));
    } else await this.db.delete(states).where(and(ownedByVault(states, scope), eq(states.connectionId, connectionId)));
  }
}
