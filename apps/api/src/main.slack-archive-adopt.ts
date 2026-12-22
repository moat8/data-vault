import { fileURLToPath } from "node:url";
import { ConnectionsRepository } from "./modules/connections/connections.repository.js";
import { SlackArchiveRepository } from "./modules/connections/slack-archive.repository.js";
import { SlackArchiveAdoptionRepository } from "./modules/connections/unscoped/slack-archive-adoption.repository.js";
import { prepareSlackArchive } from "./modules/ingestion/sources/slack/archive-planning.js";
import { slackConfigSchema } from "./modules/ingestion/sources/slack/config.js";
import { slackHorizonFloorMs, utcDayOf } from "./modules/ingestion/sources/slack/horizon.js";
import { loadAppConfig } from "./platform/config/load-config.js";
import { createDatabaseHandle, type Database } from "./platform/db/database.js";
import { mintVaultScopeForOperator } from "./platform/db/scope/vault-scope.operator.js";

/** Run only after draining old API/worker read admission. No provider, queue, Manifest or Buffer writes. */
export async function adoptSlackArchivePolicies(db: Database, archiveDays: number, at = new Date()) {
  if (!Number.isSafeInteger(archiveDays) || archiveDays < 30) throw new Error("Slack archive depth must be an integer of at least 30 days");
  let changed = 0;
  const eligible = await new SlackArchiveAdoptionRepository(db).eligible();
  for (const identity of eligible) {
    const scope = mintVaultScopeForOperator(identity);
    await db.transaction(async tx => {
      const live = await new ConnectionsRepository(tx).lockById(scope, identity.connectionId);
      if (live === undefined || live.sourceType !== "slack" || !["active", "needs_reconnect"].includes(live.state)) return;
      slackConfigSchema.parse(live.config);
      const repository = new SlackArchiveRepository(tx);
      const previous = await repository.state(scope, live.id);
      const { state } = await prepareSlackArchive(scope, tx, live, archiveDays, at);
      await repository.trimCoverage(scope, live.id, utcDayOf(slackHorizonFloorMs(at.getTime(), archiveDays)), at);
      if (previous?.archiveDays !== state.archiveDays || previous?.generation !== state.generation) changed += 1;
    });
  }
  return { connections: eligible.length, changed };
}

export async function main(): Promise<void> {
  const config = loadAppConfig();
  if (config.databaseUrl === undefined) throw new Error("slack-archive-adopt requires DATABASE_URL");
  const database = createDatabaseHandle({ connectionString: config.databaseUrl });
  try {
    const result = await adoptSlackArchivePolicies(database.db, config.slackArchiveDays);
    console.log(`slack-archive-adopt: ${result.changed} changed of ${result.connections} Sources; depth ${config.slackArchiveDays} days`);
  } finally { await database.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => { console.error("slack-archive-adopt failed", error); process.exitCode = 1; });
}
