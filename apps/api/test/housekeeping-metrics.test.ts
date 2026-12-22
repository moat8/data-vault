import type { OauthService } from "../src/modules/platform/oauth.service.js";
import { Counter } from "@prometheus-io/client";
import { describe, expect, it, vi } from "vitest";
import type { AbandonedFlowsService } from "../src/modules/connections/abandoned-flows.service.js";
import type { HeldMessagesSweepService } from "../src/modules/connections/held-messages-sweep.service.js";
import type { ConnectService } from "../src/modules/connections/connect.service.js";
import type { PaymentAnnouncementsService } from "../src/modules/billing/payment-announcements.service.js";
import { BUFFER_RETENTION_SWEEP, LOOPS_LIFECYCLE_EMAILS } from "../src/modules/housekeeping/housekeeping.jobs.js";
import { HousekeepingService } from "../src/modules/housekeeping/housekeeping.service.js";
import type { LifecycleEmailsService } from "../src/modules/housekeeping/lifecycle-emails.service.js";
import type { DeliveryBufferService } from "../src/modules/vault/delivery-buffer.service.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import type { DatabaseService } from "../src/platform/db/database.module.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";
import { sample } from "./support/exposition.js";

function metricsService(): MetricsService {
  return new MetricsService({ config: { metricsPort: 0, metricsHost: "127.0.0.1" } } as unknown as ConfigService);
}

type Sweep = () => Promise<{ collected: number; failed: number }>;

function service(
  metrics: MetricsService,
  sweep?: Sweep,
  lifecycleSweep?: () => Promise<{ sent: number; failed: number }>,
): HousekeepingService {
  const buffer = { sweep } as unknown as DeliveryBufferService;
  return new HousekeepingService(
    {} as DatabaseService,
    buffer,
    {} as AbandonedFlowsService,
    {} as HeldMessagesSweepService,
    metrics,
    {} as ConnectService,
    {} as OauthService,
    {} as PaymentAnnouncementsService,
    { sweep: lifecycleSweep } as unknown as LifecycleEmailsService,
  );
}

describe("HousekeepingService — run metrics", () => {
  it("reports a sweep with storage-delete failures as partial, with both counts, stamped at the end", async () => {
    const metrics = metricsService();
    const before = Date.now() / 1000;
    const housekeeping = service(metrics, async () => ({ collected: 3, failed: 2 }));

    const result = housekeeping.run(BUFFER_RETENTION_SWEEP, new Date("2026-09-07T12:00:00Z"));
    await expect(result).resolves.toEqual({ job: BUFFER_RETENTION_SWEEP, collected: 3 });

    const body = await metrics.render();
    const task = { task: BUFFER_RETENTION_SWEEP };
    expect(sample(body, "m8r_housekeeping_runs_total", { ...task, outcome: "partial" })).toBe(1);
    expect(sample(body, "m8r_housekeeping_collected_total", task)).toBe(3);
    expect(sample(body, "m8r_housekeeping_failed_total", task)).toBe(2);
    // The clock at completion, not the `now` the run was handed (which is months away from it).
    const completed = sample(body, "m8r_housekeeping_last_completed_timestamp_seconds", task);
    expect(completed).toBeGreaterThanOrEqual(before);
  });

  it("reports the lifecycle emails Loops took as collected, and the ones it refused as failed", async () => {
    const metrics = metricsService();
    const housekeeping = service(metrics, undefined, async () => ({ sent: 4, failed: 1 }));

    await expect(housekeeping.run(LOOPS_LIFECYCLE_EMAILS, new Date())).resolves.toEqual({ job: LOOPS_LIFECYCLE_EMAILS, collected: 4 });

    const body = await metrics.render();
    const task = { task: LOOPS_LIFECYCLE_EMAILS };
    expect(sample(body, "m8r_housekeeping_runs_total", { ...task, outcome: "partial" })).toBe(1);
    expect(sample(body, "m8r_housekeeping_collected_total", task)).toBe(4);
    expect(sample(body, "m8r_housekeeping_failed_total", task)).toBe(1);
  });

  it("reports a job that throws as failed under the unknown job label, and rethrows", async () => {
    const metrics = metricsService();

    await expect(service(metrics).run("not-on-the-list", new Date())).rejects.toThrow(/no housekeeping job/);

    const body = await metrics.render();
    expect(sample(body, "m8r_housekeeping_runs_total", { task: "unknown", outcome: "failed" })).toBe(1);
  });

  it("is unaffected by an instrument that throws: the run resolves, a failing run keeps its error", async () => {
    // `Counter#inc` is bound per instance in the constructor to this prototype method, so the
    // prototype is the seam — and the spy is installed before the service builds its counters.
    const seam = Counter.prototype as unknown as { incWithoutExemplar: () => void };
    const inc = vi.spyOn(seam, "incWithoutExemplar").mockImplementation(() => {
      throw new Error("counter refused");
    });
    try {
      const metrics = metricsService();
      const sweeping = service(metrics, async () => ({ collected: 3, failed: 0 }));
      const result = sweeping.run(BUFFER_RETENTION_SWEEP, new Date());
      await expect(result).resolves.toEqual({ job: BUFFER_RETENTION_SWEEP, collected: 3 });
      expect(inc).toHaveBeenCalled();

      await expect(service(metrics).run("not-on-the-list", new Date())).rejects.toThrow(/no housekeeping job/);
    } finally {
      inc.mockRestore();
    }
  });
});
