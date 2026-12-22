import { isDeepStrictEqual } from "node:util";
import type { DbExecutor } from "../../../../platform/db/database.js";
import type { VaultScope } from "../../../../platform/db/scope/vault-scope.js";
import type { ConnectionRow } from "../../../connections/connections.table.js";
import { SlackArchiveRepository } from "../../../connections/slack-archive.repository.js";
import type { BoundedCensusScope } from "../../source-plugin.js";
import { slackConfigSchema } from "./config.js";
import { slackHorizonFloorMs, utcDayOf, utcDayStartMs } from "./horizon.js";

export interface SlackCompletedEvidence {
  readonly scopes: readonly BoundedCensusScope[];
  readonly catalog?: readonly string[];
}
const nextDay = (day: string, count: number): string => utcDayOf(utcDayStartMs(day) + count * 86_400_000);

/** Newest first, omitting intervals already authoritatively scanned. */
export function owedSlackIntervals(fromDay: string, throughDay: string, scans: readonly { fromDay: string; throughDay: string }[]): { fromDay: string; throughDay: string }[] {
  if (fromDay > throughDay) return [];
  let gaps = [{ fromDay, throughDay }];
  for (const scan of scans) gaps = gaps.flatMap(gap => {
    if (scan.throughDay < gap.fromDay || scan.fromDay > gap.throughDay) return [gap];
    const remaining = [];
    if (scan.fromDay > gap.fromDay) remaining.push({ fromDay: gap.fromDay, throughDay: nextDay(scan.fromDay, -1) });
    if (scan.throughDay < gap.throughDay) remaining.push({ fromDay: nextDay(scan.throughDay, 1), throughDay: gap.throughDay });
    return remaining;
  });
  return gaps.sort((left, right) => right.throughDay.localeCompare(left.throughDay));
}

/** Adopt before provider planning, then recheck the exact generation under each landing lock. */
export async function prepareSlackArchive(scope: VaultScope, db: DbExecutor, live: ConnectionRow, archiveDays: number, at: Date) {
  const repository = new SlackArchiveRepository(db);
  await repository.adopt(scope, live.id, archiveDays);
  const state = (await repository.invalidateSnapshot(scope, live.id, live.config, live.connectedAt, at))!;
  return { state, validateLanding: async (tx: DbExecutor, current: ConnectionRow): Promise<void> => {
    const adopted = await new SlackArchiveRepository(tx).state(scope, live.id);
    if (adopted?.generation !== state.generation || adopted.archiveDays !== archiveDays || !isDeepStrictEqual(current.config, live.config) || current.connectedAt?.getTime() !== live.connectedAt?.getTime()) throw new Error("Slack archive policy snapshot changed before landing");
  } };
}

/** Runs under final reconciliation's Connection lock; no provider access or manual cooldown. */
export async function planSlackArchive(scope: VaultScope, db: DbExecutor, live: ConnectionRow, evidence: SlackCompletedEvidence, archiveDays: number, at: Date) {
  const repository = new SlackArchiveRepository(db);
  const before = await repository.state(scope, live.id);
  const { state } = await prepareSlackArchive(scope, db, live, archiveDays, at);
  for (const scanned of evidence.scopes) await repository.recordCoverage(scope, live.id, scanned.containerId, scanned.fromDay, scanned.throughDay, at);
  if (evidence.catalog === undefined) return repository.pending(scope, live.id);
  await repository.retainChannels(scope, live.id, evidence.catalog);
  const pending = await repository.pending(scope, live.id);
  if (pending !== undefined) return pending;
  const publicConfig = slackConfigSchema.parse(live.config);
  const fromDay = utcDayOf(slackHorizonFloorMs(at.getTime(), state.archiveDays));
  const throughDay = utcDayOf(slackHorizonFloorMs(at.getTime(), publicConfig.horizonDays) - 86_400_000);
  await repository.trimCoverage(scope, live.id, fromDay, at);
  const scans = await repository.scans(scope, live.id);
  const owed = evidence.catalog.filter(channel => owedSlackIntervals(fromDay, throughDay, scans.filter(scan => scan.channelId === channel)).length > 0);
  if (owed.length === 0) return undefined;
  const latest = await repository.latest(scope, live.id);
  const origin = before === undefined ? (live.lastReadAt === null ? "initial" : "rollout") : before.archiveDays < archiveDays ? "expansion" : latest === undefined ? (live.lastReadAt === null ? "initial" : "rollout") : owed.some(channel => !scans.some(scan => scan.channelId === channel)) ? "selection" : "gap";
  const operation = await repository.create(scope, { connectionId: live.id, origin, fromDay, throughDay, archiveDays: state.archiveDays, generation: state.generation, config: live.config, connectedAt: live.connectedAt, at });
  await repository.discoverCatalog(scope, operation, owed, at);
  return operation;
}
