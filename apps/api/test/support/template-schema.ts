import { randomBytes } from "node:crypto";
import type pg from "pg";
import { runMigrations } from "../../src/platform/db/migrate.js";
import { requireDatabaseUrl } from "./integration-env.js";

/**
 * The environment variable that carries this run's template schema name from `global-setup.ts` —
 * which builds it — to the vitest workers, which clone from it [`database.ts`]. An environment
 * variable rather than vitest's `provide`/`inject` because `browser-host.ts` builds a template too
 * and is not a vitest run at all: one mechanism, readable by both.
 */
const TEMPLATE_SCHEMA_ENV = "MOAT8_TEST_TEMPLATE_SCHEMA";

/**
 * A name no other run can be using.
 *
 * The template is migrated once per `vitest run` and never written to directly by a test — every
 * test file clones its own schema from it. The spec says "database"; this build uses one Postgres
 * *schema* per template/clone instead of one *database* per clone — cheaper (no `CREATE DATABASE`,
 * no separate connection strings to hand out) and `search_path` gives the same isolation for a
 * `CREATE TABLE... LIKE` clone. Worth reporting as a deviation from the spec's literal wording,
 * not from its intent.
 *
 * ## ⚠ Why the name is generated and not the constant `template` it used to be
 *
 * **The template used to be called `template`, flat, and that was the bug.** It was a global name in
 * a database that is shared by anything pointed at the same `DATABASE_URL` — a second worktree of
 * this repo, a colleague's terminal, CI on the same box. Every run began by `DROP SCHEMA IF EXISTS
 * "template" CASCADE`, so two `vitest run`s against one Postgres destroyed each other, in three
 * shapes: one run's `beforeAll` cloned a template the other had already dropped ("relation
 * `template.accounts` does not exist"); or it cloned one the other had just rebuilt **from a
 * different branch's migrations** — which is how `template-clone.test.ts` came to report nine tables
 * where it expects ten, and `manifest-schema.test.ts` to find no `oauth_states` and none of the
 * cursor columns, a schema no single run of *this* checkout can produce; or the two `CREATE SCHEMA
 * "template"`s collided outright (`42P06`, thrown out of `globalSetup`, which ends the run with no
 * summary line at all).
 *
 * That is not an exotic arrangement here. Two worktrees of this repository share one
 * `docker-compose.dev.yml` stack, because compose names its project after the directory both sit
 * under, and this repo is worked in parallel efforts by design. A second run is the ordinary case,
 * not the pathological one.
 *
 * The fix is the one the harness already makes one level down: a name per unit of isolation. This is the same move
 * `database.ts` makes per file and `queue.ts` makes per Redis keyspace — the shared thing gets a
 * name nobody else can guess, rather than a rule everybody has to observe.
 *
 * The epoch prefix is what lets `dropAbandonedTemplateSchemas` collect the leavings of a run that
 * was killed before its teardown: a name alone cannot say whether it belongs to a live run.
 */
export function newTemplateSchemaName(): string {
  return `template_${Date.now()}_${randomBytes(4).toString("hex")}`;
}

/** Publishes `schema` to the workers that will clone from it. Called only by whoever built it. */
export function publishTemplateSchema(schema: string): void {
  process.env[TEMPLATE_SCHEMA_ENV] = schema;
}

/**
 * The template **this** run's test files clone from.
 *
 * Throws if no run built one. Like `requireDatabaseUrl`, every caller is reachable only behind
 * `describeIntegration`, by which point `global-setup.ts` has run and set it — so a throw here
 * means the harness was used outside a run, which is a bug in the caller rather than a normal
 * "no stack" outcome.
 */
export function templateSchema(): string {
  const schema = process.env[TEMPLATE_SCHEMA_ENV];
  if (!schema) {
    throw new Error(
      `${TEMPLATE_SCHEMA_ENV} is not set — the integration harness clones from a template built once per run by global-setup.ts; something reached the clone without one`,
    );
  }
  return schema;
}

/**
 * The "migrate once" half of the harness. the real
 * `migrate` command's own `runMigrations` runs against this run's template schema, so the template
 * is built by exactly the code path a deploy uses and never by a second, test-only DDL.
 *
 * `schema` is a name from {@link newTemplateSchemaName}, fresh, so there is nothing to drop first
 * and a collision would be a genuine surprise — `runMigrations`'s own `create schema if not exists`
 * is what creates it, and an empty schema means an empty migration journal, which is why
 * `runMigrations` is asked to put that journal *inside* the template rather than in `drizzle`.
 *
 * The journal table itself is dropped afterwards. The template is a **DDL snapshot** that test
 * files clone; carrying `__drizzle_migrations` into every clone would put a table in each test's
 * schema that no test has any business seeing.
 */
export async function ensureTemplateSchema(pool: pg.Pool, schema: string): Promise<void> {
  await runMigrations({ connectionString: requireDatabaseUrl(), schema });
  await pool.query(`DROP TABLE IF EXISTS "${schema}"."__drizzle_migrations"`);
}

/**
 * Drops a template at the end of the run that built it. Not optional housekeeping: a per-run name
 * left behind is a ten-table schema per `vitest run`, which a long-lived `docker compose up`
 * Postgres would accumulate for as long as somebody keeps running tests — the same reason
 * `useIntegrationSchema`'s `afterAll` drops its own schema.
 */
export async function dropTemplateSchema(pool: pg.Pool, schema: string): Promise<void> {
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
}

/** Long enough that no live run's template is ever inside it; short enough to be a real sweep. */
export const ABANDONED_TEMPLATE_AGE_MS = 4 * 60 * 60 * 1000;

/**
 * Collects the templates of runs that died before their teardown — a `^C`, a killed CI job. Age is
 * read from the name's own epoch rather than from the catalogue, because Postgres records no
 * creation time for a schema, and it is what keeps this from dropping a *live* concurrent run's
 * template: that is the exact failure the nonce exists to prevent, and a sweep that reintroduced it
 * would be worse than no sweep at all.
 */
export async function dropAbandonedTemplateSchemas(pool: pg.Pool, now = Date.now()): Promise<string[]> {
  const { rows } = await pool.query<{ nspname: string }>(
    `select nspname from pg_namespace where nspname like 'template\\_%'`,
  );

  const dropped: string[] = [];
  for (const { nspname } of rows) {
    const epoch = Number(/^template_(\d+)_[0-9a-f]+$/.exec(nspname)?.[1]);
    if (!Number.isFinite(epoch) || now - epoch < ABANDONED_TEMPLATE_AGE_MS) continue;
    await pool.query(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`);
    dropped.push(nspname);
  }
  return dropped;
}
