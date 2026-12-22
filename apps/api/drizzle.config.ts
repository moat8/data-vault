import { defineConfig } from "drizzle-kit";

/**
 * `drizzle-kit`'s config — a CLI-only file.
 *
 * ```sh
 * pnpm --filter @moat8/api db:generate      # diff the schema → apps/api/drizzle/*.sql
 * pnpm --filter @moat8/api migrate          # apply them (src/main.migrate.ts)
 * ```
 *
 * Notes for whoever adds the next table:
 *
 * - **`schema` is a glob over `*.table.ts`.** Tables live beside the domain module that owns them
 *   (`src/modules/identity/accounts.table.ts`), because `platform/` may not import `modules/`
 *    and a single central schema barrel would invert that. A table in a file named
 *   anything else is invisible here — which is deliberate: `platform/db/scope/*.repository.ts`'s
 *   probe table must never reach a migration.
 * - **`drizzle-kit generate` produces a diff and stops.** It never touches a database, so the
 *   `dbCredentials` below matter only to `drizzle-kit studio`/`check`. Applying is
 *   `src/main.migrate.ts`'s job and nothing else's.
 * - **Generated is not unreviewed.** Read the emitted SQL before committing it; a diff cannot
 *   infer a rename or a backfill.
 * - **No down-migrations** — drizzle-kit does not write them and we do not add them by hand.
 *
 * This file reads `process.env` directly, which the app itself may not.
 * It is not part of the app: `apps/api/tsconfig.json` scopes `include` to `src/**`, so this is
 * never compiled into the image and is only ever executed by the drizzle-kit CLI.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/modules/**/*.table.ts"],
  out: "./drizzle",
  casing: "snake_case",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
  strict: true,
  verbose: true,
});
