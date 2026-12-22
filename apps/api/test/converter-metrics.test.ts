import { expect, it } from "vitest";
import { parseConfig } from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";
it("exposes converter outcomes and infrastructure causes without identity labels", async () => {
  const metrics = new MetricsService({ config: parseConfig({ METRICS_PORT: "9123" }) } as ConfigService);
  metrics.converterCall("converted", 0.5);
  metrics.converterCall("encrypted", 1);
  metrics.converterCall("unavailable", 120);
  metrics.converterUnavailable("deadline");
  const text = await metrics.render();
  expect(text).toContain('converter_call_seconds_count{outcome="converted"} 1');
  expect(text).toContain('converter_call_seconds_count{outcome="encrypted"} 1');
  expect(text).toContain('converter_unavailable_total{cause="deadline"} 1');
});
it("defaults and overrides the Converter socket path", () => {
  expect(parseConfig({}).converterSocketPath).toBe("/run/moat8-converter/converter.sock");
  expect(parseConfig({ CONVERTER_SOCKET_PATH: "/tmp/c.sock" }).converterSocketPath).toBe("/tmp/c.sock");
});
