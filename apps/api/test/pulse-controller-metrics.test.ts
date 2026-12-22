import { describe, expect, it } from "vitest";
import { PulseController, type PulseRequestDto } from "../src/modules/vault/pulse.controller.js";
import type { PulseAnswer, PulseService } from "../src/modules/vault/pulse.service.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { ApiError } from "../src/platform/http/api-error.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";
import { deviceRequest } from "./support/device-request.js";
import { samples } from "./support/exposition.js";

const BODY = { manifestVersion: null } as PulseRequestDto;
const ANSWER = { status: "sync" } as unknown as PulseAnswer;

function controller(pulse: () => Promise<PulseAnswer>): { controller: PulseController; metrics: MetricsService } {
  const config = { config: { metricsPort: 0, metricsHost: "127.0.0.1" } } as unknown as ConfigService;
  const metrics = new MetricsService(config);
  return { controller: new PulseController({ pulse } as unknown as PulseService, metrics, { version: async () => "instructions-v1" } as never), metrics };
}

async function outcomes(metrics: MetricsService): Promise<Record<string, number>> {
  return samples(await metrics.render(), "m8r_pulses_total");
}

describe("PulseController — pulse metrics", () => {
  it("counts a pulse the service answered as accepted, once, after the answer", async () => {
    const { controller: pulse, metrics } = controller(async () => ANSWER);

    await expect(pulse.pulse(deviceRequest(), BODY)).resolves.toMatchObject(ANSWER);

    expect(await outcomes(metrics)).toEqual({ '{outcome="accepted"}': 1 });
  });

  it("counts a 4xx ApiError as refused — the contract answering — and rethrows it", async () => {
    const refusal = new ApiError(409, "validation_failed", "stale manifest version");
    const { controller: pulse, metrics } = controller(() => Promise.reject(refusal));

    await expect(pulse.pulse(deviceRequest(), BODY)).rejects.toBe(refusal);

    expect(await outcomes(metrics)).toEqual({ '{outcome="refused"}': 1 });
  });

  it("counts anything else as failed — this server not answering — and rethrows it", async () => {
    const { controller: pulse, metrics } = controller(() => Promise.reject(new Error("pool exhausted")));

    await expect(pulse.pulse(deviceRequest(), BODY)).rejects.toThrow("pool exhausted");

    expect(await outcomes(metrics)).toEqual({ '{outcome="failed"}': 1 });
  });

  it("counts a 5xx ApiError as failed, not refused", async () => {
    const { controller: pulse, metrics } = controller(() =>
      Promise.reject(new ApiError(503, "content_unavailable", "not now")),
    );

    await expect(pulse.pulse(deviceRequest(), BODY)).rejects.toBeInstanceOf(ApiError);

    expect(await outcomes(metrics)).toEqual({ '{outcome="failed"}': 1 });
  });
});
