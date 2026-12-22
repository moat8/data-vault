import "reflect-metadata";
import { fileURLToPath } from "node:url";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import { ConfigService } from "./platform/config/config.service.js";
import { RedactingConsoleLogger } from "./platform/http/log-redaction.js";
import { installSecurityHeaders } from "./platform/http/security-headers.js";
import { configureWireContract } from "./platform/http/wire-http.js";
import { MetricsService } from "./platform/metrics/metrics.service.js";
import { installShutdownHandler } from "./platform/shutdown.js";

/**
 * The internal surface, on its own port, never in the public ingress. A separate process is the only form of that requirement nobody can forget to
 * apply — a port absent from the ingress is never wired at all.
 */
export async function bootstrap(): Promise<NestExpressApplication> {
  // Same redacting logger as `main.api.ts` — the four entrypoints share one module graph, and a
  // surface that redacted less than another is how a secret ends up in exactly one log.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new RedactingConsoleLogger({ json: true, colors: false }),
  });
  // Before the wire contract and before `listen`: Nest registers its routes when the
  // application initialises, so middleware added here runs ahead of every one of them —
  // including the guard's `401`s and the router's own `404`s [security-headers.ts].
  installSecurityHeaders(app);
  configureWireContract(app, "admin");
  installShutdownHandler(app);
  // A bind failure is logged, not thrown: an absent exporter is the DevExporterMissing alert's to
  // catch, and an admin that refused to start over it would be an outage.
  await app.get(MetricsService).listen("admin").catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    new Logger("bootstrap").error(`metrics listener did not start: ${reason}`);
  });
  const { adminPort } = app.get(ConfigService).config;
  await app.listen(adminPort);
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void bootstrap();
}
