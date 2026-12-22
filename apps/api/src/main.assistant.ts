import "reflect-metadata";
import { fileURLToPath } from "node:url";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ASSISTANT_IDENTITY_PATH, ASSISTANT_STATUS_PATH } from "./modules/assistant/assistant-internal.controller.js";
import { ASSISTANT_DB_CONNECTION_LIMIT } from "./modules/assistant/assistant-db-role.js";
import { AssistantInternalModule } from "./modules/assistant/assistant-internal.module.js";
import { sql } from "drizzle-orm";
import { ConfigService } from "./platform/config/config.service.js";
import { DatabaseService } from "./platform/db/database.module.js";
import { RedactingConsoleLogger } from "./platform/http/log-redaction.js";
import { installSecurityHeaders } from "./platform/http/security-headers.js";
import { configureWireContract } from "./platform/http/wire-http.js";
import { installShutdownHandler } from "./platform/shutdown.js";

/**
 * **The help assistant's internal role**.
 *
 * Its own port, its own network (`moat8-assistant-link`, shared with the assistant alone), and its
 * own module graph with two routes — `GET /internal/assistant/status`, and `GET
 * /internal/assistant/identity` for the support desk  — behind a
 * guard that reads nothing but the assistant's signed ten-minute grant. They are the only things the
 * assistant can ask the Vault, and both only read.
 *
 * Fails closed twice before it listens: no `ASSISTANT_GRANT_KEY`, no process; any bound route other
 * than `ALLOWED_ROUTES`, no process. The second is the runtime half of the route test — a future
 * import that drags a controller into this graph stops the role rather than widening it. It reads
 * Express's route layers only: a handler mounted with `app.use()` or a nested router would not show
 * there — the module graph and `test/assistant-internal-role.test.ts` are the other guard.
 */
export const ALLOWED_ROUTES: readonly string[] = [`GET ${ASSISTANT_STATUS_PATH}`, `GET ${ASSISTANT_IDENTITY_PATH}`];

/**
 * Two reads, each one query, so a handful of connections serves them. Kept well under the login's
 * `CONNECTION LIMIT` ({@link ASSISTANT_DB_CONNECTION_LIMIT}, 10) so that a restart overlapping the
 * old process, or someone connecting by hand with the role's password, is not refused a connection.
 */
const ASSISTANT_DATABASE_POOL = 4;

interface ExpressLayer {
  readonly route?: { readonly path: string; readonly methods: Record<string, boolean> };
}

/** What Express will answer, from its own router stack — the same reading `test/support/route-table.ts` makes. */
export function boundRoutes(app: NestExpressApplication): string[] {
  const instance = app.getHttpAdapter().getInstance() as {
    router?: { stack: ExpressLayer[] };
    _router?: { stack: ExpressLayer[] };
  };
  const router = instance.router ?? instance._router;
  if (!router) throw new Error("could not read the Express router stack");
  const labels: string[] = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled && method.toLowerCase() !== "head") labels.push(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }
  return labels.sort();
}

export async function bootstrap(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AssistantInternalModule, {
    logger: new RedactingConsoleLogger({ json: true, colors: false }),
  });
  const { assistantGrantKey, assistantApiPort, apiHost, isDevelopment } = app.get(ConfigService).config;
  if (!assistantGrantKey) {
    await app.close();
    throw new Error("ASSISTANT_GRANT_KEY is not set: the assistant's internal role has nothing to check a grant against");
  }
  app.get(DatabaseService).sizePool(ASSISTANT_DATABASE_POOL);
  if (!isDevelopment) {
    // Fail at boot, not at the first question: a wrong password or a missing grant on the role's
    // read-only login [assistant-db-role.ts] is a refused start, which the deploy sees.
    const db = app.get(DatabaseService).db;
    await db.execute(sql`select id, source_type, state, last_read_at, last_read_failed_at from connections limit 0`);
    await db.execute(sql`select name, sources, last_seen_at, revoked_at from devices limit 0`);
    await db.execute(sql`select a.email from vaults v join accounts a on a.id = v.account_id limit 0`);
  }
  installSecurityHeaders(app);
  configureWireContract(app, "assistant");
  installShutdownHandler(app);
  await app.init();
  const bound = boundRoutes(app);
  if (JSON.stringify(bound) !== JSON.stringify([...ALLOWED_ROUTES].sort())) {
    await app.close();
    throw new Error(`the assistant's internal role bound ${JSON.stringify(bound)}, not ${JSON.stringify(ALLOWED_ROUTES)}`);
  }
  // `API_HOST` is the integration harness's loopback bind; every deployment leaves it unset.
  await (apiHost === undefined ? app.listen(assistantApiPort) : app.listen(assistantApiPort, apiHost));
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  bootstrap().catch((error: unknown) => {
    new Logger("bootstrap").error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
