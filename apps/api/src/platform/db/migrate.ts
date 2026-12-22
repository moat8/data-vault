import { fileURLToPath } from "node:url";
import { migrate as drizzleMigrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabaseHandle } from "./database.js";

/**
 * Applying migrations. The rules this file exists to keep:
 *
 * - **Never on api boot.** Four entrypoints racing a migration on rollout is a failure mode we can
 *   simply not have, so this is reachable only from `main.migrate.ts` (its own entrypoint, from
 *   the same image) and from the integration harness building its `template` schema.
 * - **No down-migrations**. There is no `rollback()` here and there will not be
 *   one: rollback is a restore plus a forward fix. Half-tested down-migrations are how a rollback
 *   turns into an outage.
 * - The SQL is **generated** by `drizzle-kit generate` and **reviewed by hand** before it lands.
 */

/**
 * `apps/api/drizzle` — resolved relative to this module so it is the same folder whether the
 * caller is `dist/main.migrate.js` (the image), `tsx src/main.migrate.ts` (the dev script) or
 * vitest importing the source (the harness).
 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../../drizzle", import.meta.url));

export interface RunMigrationsOptions {
  readonly connectionString: string;
  /**
   * Target Postgres schema. Omitted in production: migrations land in `public` and the journal in
   * drizzle's own `drizzle` schema. The integration harness passes `template`, which keeps the
   * journal beside the tables it describes — so dropping that schema really does reset it, rather
   * than leaving a journal that claims the (now absent) tables are already migrated.
   */
  readonly schema?: string;
}

export interface MigrationsResult {
  readonly migrationsFolder: string;
  readonly schema: string;
  readonly durationMs: number;
}

export async function runMigrations(options: RunMigrationsOptions): Promise<MigrationsResult> {
  const startedAt = Date.now();
  const schema = options.schema;

  if (schema !== undefined && !/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`runMigrations: refusing an unsafe schema name ${JSON.stringify(schema)}`);
  }

  const handle = createDatabaseHandle({
    connectionString: options.connectionString,
    ...(schema === undefined ? {} : { searchPath: schema }),
    // One connection: a migration is serial by nature, and a pool of ten would leave nine idle
    // connections open for the length of the command.
    maxConnections: 1,
  });

  try {
    if (schema !== undefined) {
      await handle.pool.query(`create schema if not exists "${schema}"`);
    }
    await drizzleMigrate(handle.db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      ...(schema === undefined ? {} : { migrationsSchema: schema }),
    });
  } finally {
    await handle.close();
  }

  return {
    migrationsFolder: MIGRATIONS_FOLDER,
    schema: schema ?? "public",
    durationMs: Date.now() - startedAt,
  };
}
