import { NestFactory } from "@nestjs/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { ANALYTICS_OBJECTIONS, type AnalyticsObjections, AnalyticsService } from "../src/platform/analytics/analytics.js";
import { RAW_ENV_KEYS } from "../src/platform/config/config.schema.js";
import { DatabaseService } from "../src/platform/db/database.module.js";
import { QueueService } from "../src/platform/queue/queue.module.js";

/**
 * **Analytics flushes last on shutdown — but before the database closes**. `QueueModule` drains BullMQ in its own shutdown hook, and a read finishing in that
 * drain reports what it did; if analytics had already flushed and closed, those events would be
 * dropped on every deploy. And that last flush asks the database who has objected, so the pool must
 * still be open when it does. Booted as the worker boots, with no Redis and no database: the drain,
 * the objection check and the pool's close are stood in for on the real instances.
 */
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of RAW_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.POSTHOG_KEY = "phc_testtesttesttesttest";
});

afterEach(() => {
  for (const key of RAW_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.unstubAllGlobals();
});

describe("analytics in the application's shutdown", () => {
  it("still sends an event captured while QueueModule is draining, checked while the database is open", async () => {
    const sent: string[] = [];
    const order: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { batch: { event: string }[] };
        sent.push(...body.batch.map((event) => event.event));
        return new Response(null, { status: 200 });
      }),
    );
    const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const analytics = app.get(AnalyticsService);
    const queues = app.get(QueueService);
    const drain = queues.onApplicationShutdown.bind(queues);
    queues.onApplicationShutdown = async () => {
      // A job finishing inside the drain.
      analytics.capture("connect_succeeded", { accountId: "0b6f6d0e-5a47-4a53-9d5b-2f1f3f0c9a11" }, {
        source_type: "gmail",
        experimental: false,
        purpose: "connect",
      });
      await drain();
    };
    const objections = app.get<AnalyticsObjections>(ANALYTICS_OBJECTIONS);
    objections.objectedAmong = async () => {
      order.push("objections checked");
      return new Set();
    };
    const database = app.get(DatabaseService);
    const closePool = database.onApplicationShutdown.bind(database);
    database.onApplicationShutdown = async () => {
      order.push("database closed");
      await closePool();
    };

    await app.close();

    expect(sent).toEqual(["connect_succeeded"]);
    expect(order).toEqual(["objections checked", "database closed"]);
  });
});
