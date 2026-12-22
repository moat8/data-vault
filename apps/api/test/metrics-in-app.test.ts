import type { Server } from "node:http";
import { NestFactory } from "@nestjs/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { bootstrap } from "../src/main.api.js";
import { RAW_ENV_KEYS } from "../src/platform/config/config.schema.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";
import { assertPortFree } from "./support/port-free.js";

/**
 * Hermetic: every key the schema knows is cleared and restored, not only the ones set below.
 * `ConfigService` reads the whole environment, so an inherited `SMTP_PORT=abc` would otherwise fail
 * a test that has nothing to do with mail.
 */
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of RAW_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.API_PORT = "0";
  process.env.API_HOST = "127.0.0.1";
  process.env.METRICS_PORT = "0";
  process.env.METRICS_HOST = "127.0.0.1";
});

afterEach(() => {
  for (const key of RAW_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function apiPort(app: Awaited<ReturnType<typeof bootstrap>>): number {
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") throw new Error("api did not bind a TCP port");
  return address.port;
}

describe("metrics inside the api entrypoint", () => {
  it("is a separate listener: /metrics is not an api route, and app.close() frees its port", async () => {
    const app = await bootstrap();
    let metricsPort: number | undefined;
    try {
      metricsPort = app.get(MetricsService).address?.port;
      expect(metricsPort).toBeDefined();
      expect(metricsPort).not.toBe(apiPort(app));

      expect((await fetch(`http://127.0.0.1:${apiPort(app)}/metrics`)).status).toBe(404);
      const scrape = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
      expect(scrape.status).toBe(200);
      expect(await scrape.text()).toContain('process="api"');
    } finally {
      await app.close();
    }
    if (metricsPort === undefined) throw new Error("the api entrypoint bound no metrics port");
    await assertPortFree(metricsPort, "127.0.0.1");
  });
});

describe("metrics inside a standalone application context (worker / cron)", () => {
  it("listens only when the entrypoint asks, and app.close() frees the port", async () => {
    const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    let port: number | undefined;
    try {
      const metrics = app.get(MetricsService);
      expect(metrics.address).toBeUndefined();

      port = (await metrics.listen("worker"))?.port;
      expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(200);
    } finally {
      await app.close();
    }
    if (port === undefined) throw new Error("listen() bound nothing");
    await assertPortFree(port, "127.0.0.1");
  });
});
