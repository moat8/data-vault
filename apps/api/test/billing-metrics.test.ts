import { describe, expect, it } from "vitest";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";
import { sample } from "./support/exposition.js";

describe("billing operational metrics", () => {
  it("reports bounded outcomes and recovery backlog without owner/provider identifiers", async () => {
    const metrics = new MetricsService({ config: { metricsPort: 0, metricsHost: "127.0.0.1" } } as unknown as ConfigService);
    metrics.billingOutcome("checkout", "pending");
    metrics.billingOutcome("webhook", "failure");
    metrics.billingBacklog(120, 900, 2);
    const text = await metrics.render();
    expect(sample(text, "m8r_billing_operations_total", { kind: "checkout", outcome: "pending" })).toBe(1);
    expect(sample(text, "m8r_billing_operations_total", { kind: "webhook", outcome: "failure" })).toBe(1);
    expect(sample(text, "m8r_billing_unresolved_age_seconds", {})).toBe(120);
    expect(sample(text, "m8r_billing_reconciliation_age_seconds", {})).toBe(900);
    expect(sample(text, "m8r_billing_pending_deletions", {})).toBe(2);
    expect(text).not.toMatch(/account_id|customer_id|transaction_id|api_key/);
  });
});
