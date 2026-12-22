import type { INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../src/main.billing-ops.js";
import { BillingOperatorService } from "../src/modules/billing/billing-operator.service.js";
import { ConnectionLifecycleService } from "../src/modules/connections/connection-lifecycle.service.js";
import { LoopsService } from "../src/modules/identity/loops.service.js";
import { SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import { VendoredWorkerCheck } from "../src/modules/ingestion/vendored/vendored-worker-check.js";
import { AnalyticsService } from "../src/platform/analytics/analytics.js";
import { RAW_ENV_KEYS } from "../src/platform/config/config.schema.js";
import { DatabaseService } from "../src/platform/db/database.module.js";
import { QueueService } from "../src/platform/queue/queue.module.js";
import { ObjectStorageService } from "../src/platform/storage/storage.module.js";

let savedEnv: Record<string, string | undefined>;
let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  savedEnv = {};
  for (const key of RAW_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  savedExitCode = process.exitCode;
  process.env.NODE_ENV = "development";
  process.env.AIRWEAVE_BACKEND_DIR = "/unavailable/airweave/backend";
  process.env.AIRWEAVE_WORKER_PYTHON = "/unavailable/python";
});

afterEach(() => {
  for (const key of RAW_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
});

it("boots the operator and account cleanup dependencies without probing Sources, then closes its resources", async () => {
  // A mistaken full-app boot must fail this assertion without spawning a real Python worker.
  const probe = vi.spyOn(VendoredWorkerCheck.prototype, "onApplicationBootstrap").mockResolvedValue(undefined);
  const databaseClosed = vi.spyOn(DatabaseService.prototype, "onApplicationShutdown");
  const queuesClosed = vi.spyOn(QueueService.prototype, "onApplicationShutdown");
  const analyticsClosed = vi.spyOn(AnalyticsService.prototype, "onApplicationShutdown");
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let app: INestApplicationContext | undefined;
  const boot = NestFactory.createApplicationContext.bind(NestFactory);
  vi.spyOn(NestFactory, "createApplicationContext").mockImplementation(async (...args) => {
    app = await boot(...args);
    return app;
  });

  await main(["grant", "--account", "01902bf0-6f89-7000-8000-000000000001", "--reason", "Bootstrap regression", "--indefinite"]);

  expect(probe).not.toHaveBeenCalled();
  expect(app).toBeDefined();
  expect(app!.get(BillingOperatorService)).toBeInstanceOf(BillingOperatorService);
  expect(app!.get(ConnectionLifecycleService)).toBeInstanceOf(ConnectionLifecycleService);
  expect(app!.get(LoopsService)).toBeInstanceOf(LoopsService);
  expect(app!.get(ObjectStorageService)).toBeInstanceOf(ObjectStorageService);
  expect(() => app!.get(SourceCatalog)).toThrow();
  expect(output).toHaveBeenCalledWith(expect.stringContaining('"state":"disabled"'));
  expect(process.exitCode).toBe(2);
  expect(databaseClosed).toHaveBeenCalledOnce();
  expect(queuesClosed).toHaveBeenCalledOnce();
  expect(analyticsClosed).toHaveBeenCalledOnce();
});
