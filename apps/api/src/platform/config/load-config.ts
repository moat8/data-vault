import { type AppConfig, parseConfig } from "./config.schema.js";

/**
 * The one read of `process.env` in `apps/api`. `ConfigService` calls it for anything booted through Nest; the
 * `migrate` entrypoint calls it directly, because a one-shot command that only needs
 * `DATABASE_URL` has no reason to build a DI container — and no reason to reach around the
 * validated config either.
 */
export function loadAppConfig(): AppConfig {
  return parseConfig(process.env);
}
