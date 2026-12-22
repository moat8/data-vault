import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import pgModule from "pg";
import { bastionAddress, bastionReachable, publishBastion } from "./bastion.js";
import { customerServerUrl, prepareCustomerServer, publishCustomerServer } from "./customer-database.js";
import { hasDatabaseUrl, isCI } from "./integration-env.js";
import {
  dropAbandonedTemplateSchemas,
  dropTemplateSchema,
  ensureTemplateSchema,
  newTemplateSchemaName,
  publishTemplateSchema,
} from "./template-schema.js";

const { Pool } = pgModule;

function customerSkipBanner(): string {
  return [
    "",
    "#".repeat(78),
    "# CUSTOMER-DATABASE TESTS SKIPPED",
    "#",
    `# The customer PostgreSQL (${new URL(customerServerUrl()).host}) is not reachable, so every suite that`,
    "# reads a customer's database through the SQL adapter reports as SKIPPED below, not passing.",
    "#",
    "# Start it:",
    "#   docker compose -f docker-compose.dev.yml up -d customer-postgres",
    "#".repeat(78),
    "",
  ].join("\n");
}

function bastionHostPort(): string {
  const { host, port } = bastionAddress();
  return `${host}:${port}`;
}

function bastionSkipBanner(): string {
  return [
    "",
    "#".repeat(78),
    "# BASTION TESTS SKIPPED",
    "#",
    `# The OpenSSH bastion (${bastionHostPort()}) is not reachable, so every suite that dials a customer's`,
    "# database through an SSH tunnel reports as SKIPPED below, not passing.",
    "#",
    "# Start it:",
    "#   docker compose -f docker-compose.dev.yml up -d --build bastion",
    "#".repeat(78),
    "",
  ].join("\n");
}

function loudSkipBanner(): string {
  return [
    "",
    "#".repeat(78),
    "# INTEGRATION TESTS SKIPPED",
    "#",
    "# DATABASE_URL is not set, so the `integration` vitest project has no stack to run",
    "# against. Every integration test file will report as SKIPPED below, not passing.",
    "#",
    "# Start it:",
    "#   docker compose -f docker-compose.dev.yml up -d",
    "# then re-run with DATABASE_URL pointing at it — see apps/api/README.md.",
    "#".repeat(78),
    "",
  ].join("\n");
}

/**
 * Vitest `globalSetup` for the `integration` project. Runs once, before
 * any integration test file. Three jobs:
 *
 * 1. **Loud skip.** No `DATABASE_URL` means no stack — print a banner a human would notice
 *    scrolling past, and in CI, fail the run outright (`throw`) instead of letting a missing
 *    compose stack read as "0 tests failed". Locally, don't throw: `describeIntegration` already
 *    turns every integration suite into a `describe.skip`, which is the "loud" part that survives
 *    per test file — this banner is the one-time context for *why*.
 * 2. **Migrate once, into a schema only this run can name.** `template-schema.ts` argues the nonce
 *    at length; the short version is that the old fixed name `template` was a global in a shared
 *    database, and a second `vitest run` against the same `DATABASE_URL` re-migrated it under this
 *    one's feet. The name is published through `process.env`, which vitest snapshots into each
 *    worker it starts after this returns — an environment variable rather than `provide` because
 *    `browser-host.ts` builds a template too and is not a vitest run at all.
 *
 * The returned function is vitest's global **teardown**: it drops the template this run built, so a
 * long-lived `docker compose up` Postgres does not accumulate one per historical run — the same
 * promise `database.ts` makes for its per-file clones. It runs after the last test file, which is
 * after every `useIntegrationSchema` clone has already been made from it. The sweep before the build
 * is for the runs that never reached their teardown at all.
 *
 * The pools are `max: 1` on purpose. Every pool in this harness is bounded, because they are all
 * spending one shared budget — `max_connections`, 100 on the compose stack — and the run that
 * exhausts it does not fail tidily: it surfaces as `Failed query` inside the api under test, which
 * a test reads as a 500 from a route it was asserting about.
 */
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (!hasDatabaseUrl()) {
    console.error(loudSkipBanner());
    if (isCI()) {
      throw new Error(
        "integration tests require DATABASE_URL in CI — docker-compose.dev.yml did not come up, or CI did not wire it; failing the run loudly instead of silently skipping",
      );
    }
    return undefined;
  }

  // 1b. **Build `apps/api/dist`.** The operator-command suites (`platform-oauth*`,
  // `dashboard-vaults-platform`) run `node apps/api/dist/main.apps.js`, because Nest needs the
  // `design:paramtypes` only `tsc` emits. Without this a fresh checkout reads as 165 red tests, and a
  // stale `dist` tests yesterday's code while reporting today's. `tsc -b` is incremental: a no-op
  // when `dist` is current.
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-b", fileURLToPath(new URL("../../tsconfig.json", import.meta.url))], { stdio: "inherit" });

  const schema = newTemplateSchemaName();
  publishTemplateSchema(schema);

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    await dropAbandonedTemplateSchemas(pool);
    await ensureTemplateSchema(pool, schema);
  } finally {
    await pool.end();
  }

  // 3. **The customer PostgreSQL** [postgres-connector spec, Testing Decisions]: TLS on, and the CA every
  // connect to it pastes. The same loud skip as the stack's: without it the customer-database suites
  // are `describe.skip`, and in CI the run fails.
  const ca = await prepareCustomerServer();
  if (ca === undefined) {
    console.error(customerSkipBanner());
    if (isCI()) throw new Error(`the customer PostgreSQL at ${customerServerUrl()} is not reachable in CI — failing loudly instead of skipping`);
  } else {
    publishCustomerServer(ca);
  }

  // 4. **The OpenSSH bastion**: the tunnelled suites need it on top of the customer server.
  if (await bastionReachable()) {
    publishBastion();
  } else {
    console.error(bastionSkipBanner());
    if (isCI()) throw new Error(`the OpenSSH bastion at ${bastionHostPort()} is not reachable in CI — failing loudly instead of skipping`);
  }

  return async () => {
    const teardown = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    try {
      await dropTemplateSchema(teardown, schema);
    } finally {
      await teardown.end();
    }
  };
}
