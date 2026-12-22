import { BillingWorker } from "./modules/billing/billing.worker.js";
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { type INestApplicationContext, Logger, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import { RefreshConsumer, WORKER_DATABASE_POOL } from "./modules/refresh/refresh.consumer.js";
import { DatabaseService } from "./platform/db/database.module.js";
import { RedactingConsoleLogger } from "./platform/http/log-redaction.js";
import { MetricsService } from "./platform/metrics/metrics.service.js";
import { installShutdownHandler } from "./platform/shutdown.js";

@Module({ imports: [AppModule] })
class WorkerModule {
  constructor(database: DatabaseService) {
    // Bootstrap may open the database pool before consumers start.
    database.sizePool(WORKER_DATABASE_POOL);
  }
}

/**
 * **The `fan-out`, `refresh`, `refresh-long`, `refresh-experimental` and `prepare` queues' consumer**  — all five in this one process,
 * since a second container would share the same host and the same heap arithmetic and buy nothing
 * at one worker. A standalone application
 * context — same DI container and modules as the HTTP entrypoints, no HTTP server.
 *
 * The consumer is started **here**, explicitly, rather than by `RefreshModule` on init: all four
 * entrypoints share one `AppModule`, so a consumer that started itself would turn every api replica
 * into a worker. This line is the deployment decision, and it is one line.
 *
 * Cron's `housekeeping` consumer is `main.cron.ts`'s, deliberately not this process's — a five
 * minute Buffer sweep must not occupy a slot a Device is waiting on.
 *
 * **The keep-alive is still needed, and here is why**. A `Worker` does hold the event loop open through its blocking Redis connection, so with
 * `REDIS_URL` set this process would now stay up without help. Without it — a local boot, or a
 * misconfigured deploy in development — `RefreshConsumer.start()` answers `false` and starts
 * nothing, and the process would exit 0 immediately, which in a real deployment reads as a
 * crash-loop that never logs an error. The keep-alive is what turns that into a process that stays
 * up saying `REDIS_URL is not set`. Delete it only when a worker with no queue is a boot failure
 * rather than a warning.
 */
export async function bootstrap(): Promise<INestApplicationContext> {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: new RedactingConsoleLogger(),
  });
  installShutdownHandler(app, { keepAlive: true });
  // A bind failure is logged, not thrown: an absent exporter is the DevExporterMissing alert's to
  // catch, and a worker that refused to start over it would be an outage.
  await app.get(MetricsService).listen("worker").catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    new Logger("bootstrap").error(`metrics listener did not start: ${reason}`);
  });
  app.get(RefreshConsumer).start();
  app.get(BillingWorker).start();
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void bootstrap();
}
