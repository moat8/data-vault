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
 * Device API + Dashboard API + the OIDC callback, and nothing else. L1 adds `GET /api/auth/google/start`,
 * `GET /api/auth/google/callback` and `GET /api/auth/session`.
 *
 * `RedactingConsoleLogger` is installed **at construction**, not after it, so nothing this process
 * logs — including Nest's own startup and route-mapping lines — escapes redaction. The callback
 * carries an authorization code as a query parameter, and a code in an unrotated log is a sign-in
 * anyone with log access can complete.
 *
 * L2 added Setup codes and Device revocation, plus `POST /api/device/redeem` and
 * `POST /api/device/revoke`. The dashboard build then gave the JSON surface its own prefix —
 * **`/api/dashboard/*`** — and the first two moved under it;
 * `modules/dashboard/dashboard.module.ts` is the whole of that surface, and
 * `test/route-invariants.test.ts` is the inventory of everything registered here.
 *
 * **The prefix is each controller's own `@Controller(…)` and not `setGlobalPrefix`**, and that is a
 * decision rather than an oversight. `GET /health` is deliberately outside `/api` — it is liveness
 * for the orchestrator — so a global
 * prefix would need an `exclude` list, which is a second place the route map is written down and a
 * place `test/support/route-table.ts` cannot see: that file's whole value is that it reads the
 * controller metadata and the Express router **independently** and `test/route-invariants.test.ts`
 * makes them agree. A prefix applied by one entrypoint and not the next would break the same
 * agreement silently. The bases come from `@moat8/contract`'s path constants, so there is still only
 * one copy of each.
 *
 * And a seam that exists
 * only to let tests boot a different graph than production boots is a seam worth closing.
 */
export async function bootstrap(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new RedactingConsoleLogger({ json: true, colors: false }),
  });
  // Before the wire contract and before `listen`: Nest registers its routes when the
  // application initialises, so middleware added here runs ahead of every one of them —
  // including the guard's `401`s and the router's own `404`s [security-headers.ts].
  installSecurityHeaders(app);
  // `req.ip` is the caller, not the router: Express walks `X-Forwarded-For` from the right and stops
  // at the first address outside these ranges. Every hop we run is on a private Docker network and
  // no caller is, so a header a caller forged sits left of the real address and is never reached.
  app.set("trust proxy", "loopback, linklocal, uniquelocal");
  configureWireContract(app, "api");
  installShutdownHandler(app);
  // Own listener, never a route of this app: `platform/metrics/metrics.service.ts` says why.
  // A bind failure is logged, not thrown: an absent exporter is the DevExporterMissing alert's to
  // catch, and an api that refused to start over it would be an outage.
  await app.get(MetricsService).listen("api").catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    new Logger("bootstrap").error(`metrics listener did not start: ${reason}`);
  });
  const { apiPort, apiHost } = app.get(ConfigService).config;
  // `apiHost` is unset in every deployment, so this is `app.listen(port)` — every interface — as it
  // has always been. The integration harness is the one caller that narrows it, and
  // `test/support/ephemeral-server.ts` carries the reason [it is not a preference: a wildcard bind
  // and a loopback bind can hold the same port, and the loopback one wins].
  await (apiHost === undefined ? app.listen(apiPort) : app.listen(apiPort, apiHost));
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void bootstrap();
}
