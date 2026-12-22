import { BillingWorker } from "./modules/billing/billing.worker.js";
import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { type INestApplicationContext, Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import { HousekeepingCron } from "./modules/housekeeping/housekeeping.cron.js";
import { RedactingConsoleLogger } from "./platform/http/log-redaction.js";
import { MetricsService } from "./platform/metrics/metrics.service.js";
import { installShutdownHandler } from "./platform/shutdown.js";

/**
 * **Cron**. A standalone application context, same as worker — no
 * HTTP server.
 *
 * It runs exactly three things — the Delivery Buffer's retention sweep, expired `sessions`, expired
 * `setup_codes` — and **deliberately nothing for warmth**: cold is `last_pulse_at` compared on
 * read, and a job that flipped a flag would be a second source of truth for a comparison. The list
 * is `modules/housekeeping/housekeeping.jobs.ts`, as data, and a test asserts it is those three.
 *
 * The schedule is BullMQ's rather than `setInterval`'s, so two cron replicas do not sweep the same
 * expired objects at once [`housekeeping.cron.ts`].
 *
 * **The keep-alive is still needed** — same reason as `main.worker.ts`: with `REDIS_URL` set the
 * `housekeeping` worker holds the loop open, and without it `start()` schedules nothing and the
 * process would exit 0 on boot, which reads as a crash-loop that never logs an error.
 */
export async function bootstrap(): Promise<INestApplicationContext> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: new RedactingConsoleLogger(),
  });
  installShutdownHandler(app, { keepAlive: true });
  // A bind failure is logged, not thrown: an absent exporter is the DevExporterMissing alert's to
  // catch, and a cron that refused to start over it would be an outage.
  await app.get(MetricsService).listen("cron").catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    new Logger("bootstrap").error(`metrics listener did not start: ${reason}`);
  });
  await app.get(HousekeepingCron).start();
  await app.get(BillingWorker).schedule();
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void bootstrap();
}
