import { fileURLToPath } from "node:url";
import { loadAppConfig } from "./platform/config/load-config.js";
import { runMigrations } from "./platform/db/migrate.js";

/**
 * The fifth entrypoint, and the only one that is not a server or a context: **`migrate`**.
 *
 * Nothing schedules it, nothing
 * keeps it alive, and it exits. A deploy runs it once, before the four roles start; who exactly
 * runs it is.
 *
 * Run it:
 *
 *     pnpm --filter @moat8/api migrate     # dev, via tsx
 *     node dist/main.migrate.js            # the image, after `tsc -b`
 *
 * Exit codes are the interface: `0` applied (or already up to date), `1` refused or failed. It
 * takes the same validated configuration as every other entrypoint, so a deploy cannot migrate
 * with an environment the api would refuse to boot on.
 */
export async function main(): Promise<void> {
  const config = loadAppConfig();

  if (!config.databaseUrl) {
    throw new Error(
      "migrate: DATABASE_URL is not set. There is no default and no fallback — a migration " +
        "against a guessed database is worse than a failed deploy.",
    );
  }

  const result = await runMigrations({ connectionString: config.databaseUrl });
  console.log(`migrate: applied migrations from ${result.migrationsFolder} in ${result.durationMs}ms`);
}

// Guarded so tests can import `main` without running it; the same shape as the other entrypoints.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error("migrate: failed", error);
    process.exitCode = 1;
  });
}
