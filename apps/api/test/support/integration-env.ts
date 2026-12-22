/**
 * The one predicate the integration harness uses to decide "is the stack up". Nothing here reads `process.env` outside this file and `global-setup.ts` — those two
 * are the harness's own escape hatch from the app's "no `process.env` outside `platform/config`"
 * rule, which governs `apps/api/src`, not its tests.
 */

export function hasDatabaseUrl(): boolean {
  return typeof process.env.DATABASE_URL === "string" && process.env.DATABASE_URL.length > 0;
}

export function isCI(): boolean {
  return process.env.CI === "true";
}

/**
 * Throws if `DATABASE_URL` is absent. Every caller of this is expected to be reachable only
 * through `describeIntegration` (`describe-integration.ts`), which already skipped the suite in
 * that case — so a throw here means the harness was used directly instead of through that guard,
 * which is a bug in the calling test, not a normal "no stack" outcome.
 */
export function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set — this should be unreachable behind describeIntegration; a test called the harness directly",
    );
  }
  return url;
}
