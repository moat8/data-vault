import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { HOUSEKEEPING_JOBS } from "../src/modules/housekeeping/housekeeping.jobs.js";
import { CONNECTION_READ_JOB, PREPARATION_JOB, VAULT_REFRESH_JOB } from "../src/modules/vault/refresh-jobs.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import type { QueueService } from "../src/platform/queue/queue.module.js";
import { HOUSEKEEPING_TASKS, REFRESH_KINDS, REFRESH_QUEUES } from "../src/platform/metrics/metrics.labels.js";
import {
  type FanOutOutcomeLabel,
  type FileServeOutcome,
  type HousekeepingOutcome,
  MetricsService,
  type PulseOutcome,
  type RefreshAttemptOutcome,
  type DeliveryReportOutcome,
  type PrepareOutcome,
  type PushDeliveryOutcome,
} from "../src/platform/metrics/metrics.service.js";
import { sample } from "./support/exposition.js";
import { assertPortFree } from "./support/port-free.js";

/**
 * What the service has made so far — registries, runtime collectors, HTTP servers. "Off means
 * nothing exists" is asserted on these counts rather than on `isEnabled`: an implementation that
 * built a registry and hid it behind that getter would pass the getter.
 */
const made = vi.hoisted(() => ({ registries: 0, collectors: 0, servers: 0 }));

vi.mock("@prometheus-io/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@prometheus-io/client")>();
  const counted = (config?: Parameters<typeof actual.collectDefaultMetrics>[0]): void => {
    made.collectors += 1;
    actual.collectDefaultMetrics(config);
  };
  return {
    ...actual,
    Registry: new Proxy(actual.Registry, {
      construct(target, args, newTarget) {
        made.registries += 1;
        return Reflect.construct(target, args, newTarget) as object;
      },
    }),
    collectDefaultMetrics: Object.assign(counted, { metricsList: actual.collectDefaultMetrics.metricsList }),
  };
});

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  const createServer = (
    ...args: Parameters<typeof actual.createServer>
  ): ReturnType<typeof actual.createServer> => {
    made.servers += 1;
    return actual.createServer(...args);
  };
  return { ...actual, createServer };
});

const REFRESH_OUTCOMES = [
  "refreshed",
  "skipped_cold",
  "skipped_blocked",
  "failed",
] as const satisfies readonly RefreshAttemptOutcome[];
const HOUSEKEEPING_OUTCOMES = ["ok", "partial", "failed"] as const satisfies readonly HousekeepingOutcome[];
const PULSE_OUTCOMES = ["accepted", "refused", "failed"] as const satisfies readonly PulseOutcome[];
const FILE_SERVE_OUTCOMES = [
  "served",
  "stream_broken",
  "not_in_manifest",
  "not_deliverable",
  "too_large",
  "not_buffered",
  "open_failed",
] as const satisfies readonly FileServeOutcome[];
const ATTEMPT_BUCKETS = 7;
const DELIVERY_REPORT_OUTCOMES = ["accepted", "rejected"] as const satisfies readonly DeliveryReportOutcome[];
const PREPARE_OUTCOMES = ["available", "queued", "gone", "unretrievable"] as const satisfies readonly PrepareOutcome[];
const PUSH_DELIVERY_OUTCOMES = [
  "stored",
  "held",
  "dropped",
  "ignored",
  "unparseable",
  "not_found",
  "failed",
] as const satisfies readonly PushDeliveryOutcome[];
const FAN_OUT_OUTCOMES = ["enqueued", "floored", "coalesced"] as const satisfies readonly FanOutOutcomeLabel[];
/** `REFRESH_QUEUES` plus the allowlist's own fallback, exercised the same way `kinds`/`tasks` are. */
const QUEUES = [...REFRESH_QUEUES, "unknown"] as const;

/**
 * The product series ceiling. The exposition is checked for *equality* with the formula, so growth
 * is a deliberate edit here; the budget is a ceiling above it with room for one more outcome or
 * task, not a target. Runtime collectors (`process_*`, `nodejs_*`, ~45 series) sit on top of it.
 *
 *   attempts       (kinds + unknown) × outcomes                              4 × 3  = 12
 *   attempt time   (kinds + unknown) × (buckets + Inf + sum + count)         4 × 10 = 40
 *   reads          ok, failed                                                       =  2
 *   housekeeping   (tasks + unknown) × (outcomes + collected + failed + last) 8 × 6  = 48
 *   pulses         outcomes                                                         =  3
 *   delivery       outcomes (accepted, rejected)                                    =  2
 *   prepare        outcomes (available, queued, gone, unretrievable)                =  4
 *   file serves    outcomes                                                         =  7
 *   push delivery  outcomes (stored … failed), no Connection label                   =  7
 *   queue depth    queues × states (waiting, active), no unknown — a fixed loop      =  8
 *   enqueue-to-start (queues + unknown) × (buckets + Inf + sum + count)       5 × 10 = 50
 *   fan-out        outcomes (enqueued, floored, coalesced)                          =  3
 *                                                                                  = 186
 *
 * ⚠ **The ceiling was raised from 100 to 120 on 2026-09-09, deliberately.** 98 was already spent
 * when `m8r_prepare_total` arrived, and the four series it needs are the ones that turn the board's
 * "not delivered" into a cause. The new ceiling leaves room for one more task or one more small
 * outcome set — the next raise is again a decision, not a nudge. **The task's room was spent on
 * 2026-09-11** by the seventh housekeeping task (`expired-held-messages`, six series): 115 of 120,
 * so a next task does not fit. **Raised again, to 140, on 2026-09-23** by the third job kind,
 * `connection-read` (fourteen series). the enqueue-to-start histogram, labelled by queue
 * rather than by kind, is the bulk of it at 50). For scale: a dev process today *exposes* far fewer
 * of these, because series appear on first observation; the budget is what a fully exercised
 * process could reach, not what an idle one shows. `failed_retry` and `failed_final` collapsed to
 * `failed` on 2026-09-24 (four series back): with one attempt per job there is no retry to tell
 * apart.
 */
// Billing adds at most 70 bounded operation pairs and four gauges.
const PRODUCT_SERIES_BUDGET = 280;

function service(metricsPort?: number, queues?: QueueService): MetricsService {
  return new MetricsService({ config: { metricsPort, metricsHost: "127.0.0.1" } } as unknown as ConfigService, queues);
}

/**
 * A `QueueService` double for `m8r_queue_depth`'s `collect()`  — real Redis is the
 * integration project's job; this unit only has to prove the gauge reads what `getJobCounts`
 * answers, at scrape time and not before. `onGetJobCounts` lets a test count calls, so "collected on
 * scrape" can be told apart from "collected on construction".
 */
function queueServiceStub(
  counts: Partial<Record<string, { waiting?: number; active?: number }>>,
  options: { isConfigured?: boolean; onGetJobCounts?: (queue: string) => void; reject?: ReadonlySet<string> } = {},
): QueueService {
  return {
    isConfigured: options.isConfigured ?? true,
    queue: (name: string) => ({
      getJobCounts: async (...types: string[]): Promise<Record<string, number>> => {
        options.onGetJobCounts?.(name);
        if (options.reject?.has(name)) throw new Error(`redis unreachable for ${name}`);
        const entry = counts[name] ?? {};
        return Object.fromEntries(types.map((type) => [type, (entry as Record<string, number | undefined>)[type] ?? 0]));
      },
    }),
  } as unknown as QueueService;
}

function snapshot(): typeof made {
  return { ...made };
}

function since(before: typeof made): typeof made {
  return {
    registries: made.registries - before.registries,
    collectors: made.collectors - before.collectors,
    servers: made.servers - before.servers,
  };
}

describe("MetricsService — disabled (no METRICS_PORT)", () => {
  it("makes no registry, no collector and no server, and every instrument is a no-op", async () => {
    const before = snapshot();
    const metrics = service(undefined);

    expect(metrics.isEnabled).toBe(false);
    expect(await metrics.listen("api")).toBeUndefined();
    expect(metrics.address).toBeUndefined();
    metrics.refreshAttempt("vault-refresh", "refreshed", 1);
    metrics.refreshReads(1, 1);
    metrics.housekeepingRun("buffer-retention-sweep", "ok", 1, 0);
    metrics.pulse("accepted");
    metrics.fileServe("served");
    metrics.pushDelivery("stored");
    metrics.enqueueToStart("refresh", 1);
    metrics.fanOutOutcome({ enqueued: 1, floored: 1, coalesced: 1 });
    expect(await metrics.render()).toBe("");
    await metrics.onApplicationShutdown();

    expect(since(before)).toEqual({ registries: 0, collectors: 0, servers: 0 });
  });
});

describe("MetricsService — enabled", () => {
  it("has instruments from construction; the server and runtime collectors only from listen()", async () => {
    const before = snapshot();
    const metrics = service(0);
    metrics.pulse("accepted");
    expect(sample(await metrics.render(), "m8r_pulses_total", { outcome: "accepted" })).toBe(1);
    expect(since(before)).toEqual({ registries: 1, collectors: 0, servers: 0 });

    try {
      await metrics.listen("worker");
      expect(since(before)).toEqual({ registries: 1, collectors: 1, servers: 1 });
    } finally {
      await metrics.onApplicationShutdown();
    }
  });

  it("serves GET /metrics only, stamps the process role, and frees the port on shutdown", async () => {
    const metrics = service(0);
    const bound = await metrics.listen("worker");
    if (!bound) throw new Error("listen() bound nothing");
    const url = `http://127.0.0.1:${bound.port}`;
    try {
      metrics.refreshAttempt("vault-refresh", "refreshed", 2.5);

      const ok = await fetch(`${url}/metrics`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toMatch(/^text\/plain/);
      const body = await ok.text();
      expect(body).toContain("process_cpu_seconds_total");
      const labels = { kind: "vault-refresh", outcome: "refreshed", process: "worker" };
      expect(sample(body, "m8r_refresh_attempts_total", labels)).toBe(1);

      expect((await fetch(`${url}/nope`)).status).toBe(404);
      expect((await fetch(`${url}/metrics`, { method: "POST" })).status).toBe(404);
    } finally {
      await metrics.onApplicationShutdown();
    }
    await assertPortFree(bound.port, "127.0.0.1");
  });

  it("shares one server between concurrent and repeated listen() calls", async () => {
    const before = snapshot();
    const metrics = service(0);
    try {
      const [first, second] = await Promise.all([metrics.listen("api"), metrics.listen("api")]);
      expect(first?.port).toBeDefined();
      expect(second?.port).toBe(first?.port);
      expect((await metrics.listen("api"))?.port).toBe(first?.port);
      expect(since(before).servers).toBe(1);
    } finally {
      await metrics.onApplicationShutdown();
    }
  });

  it("binds nothing once shut down: a later listen() resolves undefined", async () => {
    const before = snapshot();
    const metrics = service(0);
    await metrics.onApplicationShutdown();

    expect(await metrics.listen("api")).toBeUndefined();
    expect(metrics.address).toBeUndefined();
    expect(since(before).servers).toBe(0);
    // A second shutdown is harmless: nothing to close, nothing thrown.
    await metrics.onApplicationShutdown();
  });

  it("rejects listen() when the port is taken instead of failing silently", async () => {
    const first = service(0);
    const bound = await first.listen("api");
    try {
      const second = service(bound?.port);
      await expect(second.listen("api")).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.onApplicationShutdown();
    }
  });

  it("seeds every task's last-completed time at boot for cron, and for no other role", async () => {
    const before = Date.now() / 1000;
    const cron = service(0);
    const worker = service(0);
    try {
      await cron.listen("cron");
      await worker.listen("worker");

      const body = await cron.render();
      for (const task of HOUSEKEEPING_TASKS) {
        const seeded = sample(body, "m8r_housekeeping_last_completed_timestamp_seconds", { task });
        expect(seeded).toBeGreaterThanOrEqual(before);
      }
      expect(await worker.render()).not.toContain("m8r_housekeeping_last_completed_timestamp_seconds{");
    } finally {
      await cron.onApplicationShutdown();
      await worker.onApplicationShutdown();
    }
  });

  it("collapses label values outside the allowlists to unknown", async () => {
    const metrics = service(0);
    metrics.refreshAttempt("something-from-redis", "refreshed", 1);
    metrics.housekeepingRun("not-a-job", "failed", 0, 0);
    metrics.enqueueToStart("not-a-real-queue", 1);

    const body = await metrics.render();
    expect(sample(body, "m8r_refresh_attempts_total", { kind: "unknown", outcome: "refreshed" })).toBe(1);
    expect(sample(body, "m8r_housekeeping_runs_total", { task: "unknown", outcome: "failed" })).toBe(1);
    expect(sample(body, "m8r_queue_enqueue_to_start_seconds_count", { queue: "unknown" })).toBe(1);
    expect(body).not.toContain("something-from-redis");
    expect(body).not.toContain("not-a-real-queue");
  });

  it("clamps read counts at zero rather than letting a counter throw on a negative", async () => {
    const metrics = service(0);
    metrics.refreshReads(-3, -1);
    const body = await metrics.render();
    expect(sample(body, "m8r_refresh_reads_total", { result: "ok" })).toBe(0);
    expect(sample(body, "m8r_refresh_reads_total", { result: "failed" })).toBe(0);
  });

  it("clamps the fan-out counter at zero the same way", async () => {
    const metrics = service(0);
    metrics.fanOutOutcome({ enqueued: -1, floored: 2, coalesced: -5 });
    const body = await metrics.render();
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "enqueued" })).toBe(0);
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "floored" })).toBe(2);
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "coalesced" })).toBe(0);
  });

  it("mirrors the modules' own lists, so a fifth chore or a third kind is a red build here", () => {
    expect([...HOUSEKEEPING_TASKS]).toEqual(HOUSEKEEPING_JOBS.map((job) => job.name));
    expect([...REFRESH_KINDS]).toEqual([VAULT_REFRESH_JOB, CONNECTION_READ_JOB, PREPARATION_JOB]);
  });

  describe("m8r_queue_depth — collected on scrape, not pushed", () => {
    it("reads getJobCounts only when scraped, once per queue per render", async () => {
      const calls: string[] = [];
      const queues = queueServiceStub(
        { "fan-out": { waiting: 3, active: 1 }, refresh: { waiting: 9, active: 4 } },
        { onGetJobCounts: (queue) => calls.push(queue) },
      );
      const metrics = service(0, queues);

      expect(calls).toEqual([]); // Construction alone touches Redis for nothing.

      const body = await metrics.render();
      expect(sample(body, "m8r_queue_depth", { queue: "fan-out", state: "waiting" })).toBe(3);
      expect(sample(body, "m8r_queue_depth", { queue: "fan-out", state: "active" })).toBe(1);
      expect(sample(body, "m8r_queue_depth", { queue: "refresh", state: "waiting" })).toBe(9);
      expect(sample(body, "m8r_queue_depth", { queue: "refresh", state: "active" })).toBe(4);
      // Every one of the four queues this ticket labels, not just the two given counts.
      expect(calls.sort()).toEqual([...REFRESH_QUEUES].sort());

      await metrics.render();
      expect(calls.filter((queue) => queue === "fan-out")).toHaveLength(2); // Once per scrape.
    });

    it("reports nothing when this process has no Redis, rather than throwing on scrape", async () => {
      const metrics = service(0, queueServiceStub({}, { isConfigured: false }));
      const body = await metrics.render();
      expect(body).not.toContain("m8r_queue_depth{");
    });

    it("reports nothing when this process was built without a QueueService at all", async () => {
      const metrics = service(0);
      const body = await metrics.render();
      expect(body).not.toContain("m8r_queue_depth{");
    });

    it("one queue's Redis error does not take the rest of the scrape down, and warns once", async () => {
      const warned = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const queues = queueServiceStub(
        { refresh: { waiting: 2, active: 0 } },
        { reject: new Set(["fan-out"]) },
      );
      const metrics = service(0, queues);
      metrics.pulse("accepted");

      const first = await metrics.render();
      expect(sample(first, "m8r_queue_depth", { queue: "refresh", state: "waiting" })).toBe(2);
      expect(first).not.toContain(`m8r_queue_depth{queue="fan-out"`);
      expect(sample(first, "m8r_pulses_total", { outcome: "accepted" })).toBe(1);

      await metrics.render();
      expect(warned).toHaveBeenCalledTimes(1); // Warned once, not once per scrape.
      warned.mockRestore();
    });
  });

  it("exposes exactly the series the allowlists imply, within the product budget", async () => {
    const queues = queueServiceStub(
      Object.fromEntries(REFRESH_QUEUES.map((name) => [name, { waiting: 1, active: 1 }])),
    );
    const metrics = service(0, queues);
    const kinds = [...REFRESH_KINDS, "unknown"];
    const tasks = [...HOUSEKEEPING_TASKS, "unknown"];
    for (const kind of kinds) {
      for (const outcome of REFRESH_OUTCOMES) metrics.refreshAttempt(kind, outcome, 1);
    }
    metrics.refreshReads(3, 2);
    for (const task of tasks) {
      for (const outcome of HOUSEKEEPING_OUTCOMES) metrics.housekeepingRun(task, outcome, 1, 1);
    }
    for (const outcome of PULSE_OUTCOMES) metrics.pulse(outcome);
    for (const outcome of DELIVERY_REPORT_OUTCOMES) metrics.deliveryReport(outcome);
    for (const outcome of PREPARE_OUTCOMES) metrics.prepare(outcome);
    for (const outcome of FILE_SERVE_OUTCOMES) metrics.fileServe(outcome);
    for (const outcome of PUSH_DELIVERY_OUTCOMES) metrics.pushDelivery(outcome);
    for (const queue of QUEUES) metrics.enqueueToStart(queue, 1);
    metrics.fanOutOutcome({ enqueued: 1, floored: 1, coalesced: 1 });

    const billingKinds = ["checkout", "webhook", "reconciliation", "manual", "deletion", "financial", "ownership", "provider_budget"] as const;
    const billingOutcomes = ["success", "pending", "unresolved", "refused", "failure"] as const;
    for (const kind of billingKinds) for (const outcome of billingOutcomes) metrics.billingOutcome(kind, outcome);

    const expected =
      kinds.length * REFRESH_OUTCOMES.length +
      kinds.length * (ATTEMPT_BUCKETS + 3) +
      2 +
      tasks.length * (HOUSEKEEPING_OUTCOMES.length + 3) +
      PULSE_OUTCOMES.length +
      DELIVERY_REPORT_OUTCOMES.length +
      PREPARE_OUTCOMES.length +
      FILE_SERVE_OUTCOMES.length +
      PUSH_DELIVERY_OUTCOMES.length +
      REFRESH_QUEUES.length * 2 + // queue depth: waiting, active — no unknown, a fixed loop
      QUEUES.length * (ATTEMPT_BUCKETS + 3) +
      FAN_OUT_OUTCOMES.length +
      billingKinds.length * billingOutcomes.length + 3;
    const series = (await metrics.render()).split("\n").filter((line) => line.startsWith("m8r_"));
    expect(series.length).toBe(expected);
    expect(expected).toBeLessThanOrEqual(PRODUCT_SERIES_BUDGET);
  });
});
