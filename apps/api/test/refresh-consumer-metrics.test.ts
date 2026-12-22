import { setTimeout as sleep } from "node:timers/promises";
import type { Job } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import { RefreshConsumer } from "../src/modules/refresh/refresh.consumer.js";
import type { RefreshOutcome, RefreshService } from "../src/modules/refresh/refresh.service.js";
import type { RefreshJobData } from "../src/modules/vault/refresh-jobs.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";
import type { QueueService } from "../src/platform/queue/queue.module.js";
import { sample, samples } from "./support/exposition.js";

const READ: RefreshOutcome = { kind: "read" };

function metricsService(): MetricsService {
  return new MetricsService({ config: { metricsPort: 0, metricsHost: "127.0.0.1" } } as unknown as ConfigService);
}

const VAULT_ID = "00000000-0000-7000-8000-000000000001";

/**
 * `queueName` and `timestamp` are BullMQ's, read by `consume()` for the enqueue-to-start histogram
 *  — every caller gets a plausible default so the tests that predate that histogram need
 * not know about it, and a test that cares passes `queueName` or `enqueuedMsAgo` explicitly.
 */
function job(
  kind: "vault-refresh" | "connection-read" = "connection-read",
  options: { queueName?: string; enqueuedMsAgo?: number } = {},
): Job<RefreshJobData> {
  const data =
    kind === "vault-refresh"
      ? { kind, vaultId: VAULT_ID }
      : { kind, vaultId: VAULT_ID, connectionId: "00000000-0000-7000-8000-000000000002" };
  const queueName = options.queueName ?? (kind === "vault-refresh" ? "fan-out" : "refresh");
  const timestamp = Date.now() - (options.enqueuedMsAgo ?? 0);
  return { id: "job-1", data, queueName, timestamp } as unknown as Job<RefreshJobData>;
}

/** Every job kind's body is `run`, so a test names the outcome and the job's kind names the label. */
function consumer(run: () => Promise<RefreshOutcome>, metrics: MetricsService): RefreshConsumer {
  const refresh = { fanOut: run, readConnection: run, prepareUnit: run } as unknown as RefreshService;
  return new RefreshConsumer({} as QueueService, refresh, metrics);
}

function attempts(text: string): Record<string, number> {
  return samples(text, "m8r_refresh_attempts_total");
}

describe("RefreshConsumer — attempt metrics", () => {
  it("counts a Connection's read once, under its own kind, with the read's result", async () => {
    const metrics = metricsService();

    await consumer(async () => READ, metrics).consume(job());
    await consumer(async () => ({ kind: "failed" }), metrics).consume(job());

    const body = await metrics.render();
    // A Source that could not be read is a completed attempt: the job did its work.
    expect(attempts(body)).toEqual({ '{kind="connection-read",outcome="refreshed"}': 2 });
    expect(sample(body, "m8r_refresh_reads_total", { result: "ok" })).toBe(1);
    expect(sample(body, "m8r_refresh_reads_total", { result: "failed" })).toBe(1);
    expect(sample(body, "m8r_refresh_attempt_seconds_count", { kind: "connection-read" })).toBe(2);
  });

  it("counts a fan-out as an attempt that read nothing, and its per-Connection verdicts on the fan-out counter", async () => {
    const metrics = metricsService();
    // Some due, some already in flight (coalesced is a subset of enqueued), some floored.
    const fannedOut: RefreshOutcome = {
      kind: "fanned-out",
      enqueued: ["a", "b", "c"],
      coalesced: ["c"],
      skippedByInterval: ["d"],
    };

    await consumer(async () => fannedOut, metrics).consume(job("vault-refresh"));

    const body = await metrics.render();
    expect(attempts(body)).toEqual({ '{kind="vault-refresh",outcome="refreshed"}': 1 });
    expect(sample(body, "m8r_refresh_reads_total", { result: "ok" })).toBeUndefined();
    expect(sample(body, "m8r_refresh_reads_total", { result: "failed" })).toBeUndefined();
    // "a" and "b" freshly created a read; "c" joined one in flight; "d" the interval declined.
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "enqueued" })).toBe(2);
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "coalesced" })).toBe(1);
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "floored" })).toBe(1);
  });

  it("two fan-outs in quick succession record the second Connection as coalesced, not enqueued again", async () => {
    const metrics = metricsService();
    const first: RefreshOutcome = { kind: "fanned-out", enqueued: ["a"], coalesced: [], skippedByInterval: [] };
    const second: RefreshOutcome = { kind: "fanned-out", enqueued: ["a"], coalesced: ["a"], skippedByInterval: [] };

    await consumer(async () => first, metrics).consume(job("vault-refresh"));
    await consumer(async () => second, metrics).consume(job("vault-refresh"));

    const body = await metrics.render();
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "enqueued" })).toBe(1);
    expect(sample(body, "m8r_fan_out_outcomes_total", { outcome: "coalesced" })).toBe(1);
  });

  it("measures the attempt in seconds — a 20 ms attempt is not 20 s and not 0.00002", async () => {
    const metrics = metricsService();
    const slow = async (): Promise<RefreshOutcome> => {
      // 25, not 20: a timer may fire a fraction of a millisecond early by `performance.now`.
      await sleep(25);
      return READ;
    };

    await consumer(slow, metrics).consume(job());

    const body = await metrics.render();
    const sum = sample(body, "m8r_refresh_attempt_seconds_sum", { kind: "connection-read" });
    expect(sum).toBeGreaterThanOrEqual(0.02);
    expect(sum).toBeLessThan(5);
  });

  it("counts a cold skip as skipped_cold, not as refreshed", async () => {
    const metrics = metricsService();

    await consumer(async () => ({ kind: "skipped-cold", lastPulseAt: null }), metrics).consume(job());

    expect(attempts(await metrics.render())).toEqual({ '{kind="connection-read",outcome="skipped_cold"}': 1 });
  });

  // One attempt and no ladder, so there is nothing left to ask about the
  // attempt count: a thrown attempt is `failed`, and the job is.
  it("counts a thrown attempt as failed and rethrows the original error", async () => {
    const metrics = metricsService();
    const failing = consumer(() => Promise.reject(new Error("source down")), metrics);

    await expect(failing.consume(job())).rejects.toThrow("source down");

    expect(attempts(await metrics.render())).toEqual({ '{kind="connection-read",outcome="failed"}': 1 });
  });
});

describe("RefreshConsumer — queue wait metric", () => {
  it("measures enqueue-to-start by the queue the job actually landed on, not by its kind", async () => {
    const metrics = metricsService();

    // `connection-read`'s ordinary lane is `refresh`, but this job rode `refresh-long` — the
    // histogram must say so, which is the whole reason it reads `job.queueName`.
    await consumer(async () => READ, metrics).consume(job("connection-read", { queueName: "refresh-long", enqueuedMsAgo: 50 }));

    const body = await metrics.render();
    const sum = sample(body, "m8r_queue_enqueue_to_start_seconds_sum", { queue: "refresh-long" });
    expect(sum).toBeGreaterThanOrEqual(0.05);
    expect(sum).toBeLessThan(5);
    expect(sample(body, "m8r_queue_enqueue_to_start_seconds_count", { queue: "refresh" })).toBeUndefined();
  });

  it("is distinguishable from the attempt-duration histogram: a job that waited but ran instantly", async () => {
    const metrics = metricsService();

    await consumer(async () => READ, metrics).consume(job("connection-read", { enqueuedMsAgo: 200 }));

    const body = await metrics.render();
    const wait = sample(body, "m8r_queue_enqueue_to_start_seconds_sum", { queue: "refresh" });
    const attempt = sample(body, "m8r_refresh_attempt_seconds_sum", { kind: "connection-read" });
    expect(wait).toBeGreaterThanOrEqual(0.2);
    expect(attempt).toBeLessThan(0.1);
  });

  it("collapses an unknown queue name to unknown, same as kind and task", async () => {
    const metrics = metricsService();

    await consumer(async () => READ, metrics).consume(job("connection-read", { queueName: "not-a-real-queue" }));

    const body = await metrics.render();
    expect(sample(body, "m8r_queue_enqueue_to_start_seconds_count", { queue: "unknown" })).toBe(1);
    expect(body).not.toContain("not-a-real-queue");
  });
});

describe("RefreshConsumer — the queue a job came off", () => {
  // The scope is minted with `job.queueName`, not the kind's ordinary lane: a read that rode
  // `refresh-long` must not be reported as `refresh`. The scope names its queue only when it
  // refuses, so a job with a malformed Vault id is how the name surfaces.
  it("names refresh-long, not refresh, for a connection-read taken off refresh-long", async () => {
    const read = vi.fn(async () => READ);
    const job = {
      id: "job-1",
      data: { kind: "connection-read", vaultId: "not-a-uuid", connectionId: "00000000-0000-7000-8000-000000000002" },
      queueName: "refresh-long",
      timestamp: Date.now(),
    } as unknown as Job<RefreshJobData>;

    await expect(consumer(read, metricsService()).process(job)).rejects.toThrow(/job job-1 on refresh-long:/);
    expect(read).not.toHaveBeenCalled();
  });
});
