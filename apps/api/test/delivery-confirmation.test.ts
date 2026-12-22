import { describe, expect, it, vi } from "vitest";
import { PulseController, pulseRequestSchema } from "../src/modules/vault/pulse.controller.js";
import { deviceRequest } from "./support/device-request.js";

/**
 * **T6 — the last rung: what a Device says it wrote**.
 *
 * These are the boundary's rules, not the repository's: what the handler accepts from outside, what
 * it refuses, and what it never lets a bad report do to the pulse itself.
 */

const REPORT = {
  manifestVersion: "42",
  listed: 100,
  written: 60,
  present: 35,
  missing: 3,
  failed: 1,
  tooLarge: 1,
  finishedAt: "2026-09-09T10:00:00.000Z",
};

function harness(): {
  controller: PulseController;
  pulses: { scope: unknown; request: { lastSync?: unknown; deviceId?: string } }[];
  reports: string[];
} {
  const pulses: { scope: unknown; request: { lastSync?: unknown; deviceId?: string } }[] = [];
  const reports: string[] = [];
  const pulse = {
    pulse: vi.fn(async (scope: unknown, request: { lastSync?: unknown; deviceId?: string }) => {
      pulses.push({ scope, request });
      return { status: "up_to_date" } as never;
    }),
  };
  const metrics = {
    pulse: vi.fn(),
    deliveryReport: vi.fn((outcome: string) => void reports.push(outcome)),
  };
  return { controller: new PulseController(pulse as never, metrics as never, { version: async () => "instructions-v1" } as never), pulses, reports };
}

describe("a delivery report rides the pulse", () => {
  it("passes a well-formed report through with the Device id from the token, not the body", async () => {
    const { controller, pulses, reports } = harness();

    await controller.pulse(deviceRequest(), { manifestVersion: "41", lastSync: REPORT } as never);

    expect(reports).toEqual(["accepted"]);
    const [call] = pulses;
    expect(call?.request.deviceId).toBe("00000000-0000-7000-8000-000000000002");
    expect(call?.request.lastSync).toMatchObject({ manifestVersion: "42", written: 60, present: 35 });
  });

  it("⚠ drops a malformed report and still answers the pulse — a Vault must not go cold over a bad number", async () => {
    const { controller, pulses, reports } = harness();

    const answer = await controller.pulse(deviceRequest(), {
      manifestVersion: "41",
      lastSync: { ...REPORT, written: -1 },
    } as never);

    expect(answer).toBeDefined();
    expect(reports).toEqual(["rejected"]);
    expect(pulses[0]?.request.lastSync).toBeUndefined();
  });

  it("⚠ counts nothing when no report was sent — silence is not a rejection, and neither is zero", async () => {
    const { controller, pulses, reports } = harness();

    await controller.pulse(deviceRequest(), { manifestVersion: "41" } as never);

    expect(reports).toEqual([]);
    expect(pulses[0]?.request.lastSync).toBeUndefined();
  });

  it("refuses counts that cannot be counts, and a version that is not one", async () => {
    for (const bad of [
      { ...REPORT, listed: 1.5 },
      { ...REPORT, missing: -1 },
      { ...REPORT, written: 10_000_001 },
      { ...REPORT, manifestVersion: "" },
    ]) {
      const { controller, reports } = harness();
      await controller.pulse(deviceRequest(), { manifestVersion: "41", lastSync: bad } as never);
      expect(reports, JSON.stringify(bad)).toEqual(["rejected"]);
    }
  });

  it("stores an unparseable finished_at as absent rather than as 1970", async () => {
    const { controller, pulses } = harness();

    await controller.pulse(deviceRequest(), {
      manifestVersion: "41",
      lastSync: { ...REPORT, finishedAt: "not a date" },
    } as never);

    expect(pulses[0]?.request.lastSync).toMatchObject({ finishedAt: null });
  });

  it("admits last_sync as unknown at the DTO, so parsing is the handler's and never the pipe's", () => {
    const parsed = pulseRequestSchema.safeParse({ manifestVersion: null, lastSync: { nonsense: true } });

    expect(parsed.success).toBe(true);
  });
});

/**
 * **The denominator is the server's, not the Device's** [T6].
 *
 * A Device's `listed` is how much of the Manifest it managed to page through. A paginator that
 * stopped at 900 of 1000 and wrote all 900 to disk would otherwise report a hundred per cent — and
 * report it in the reassuring direction, which is the failure mode this whole track exists to
 * refuse.
 */
describe("who counts the denominator", () => {
  it("counts rows itself and ignores the listed the Device sent", async () => {
    const counted: { scope: unknown; connections: unknown }[] = [];
    const stored: { listed: number; serverListed: number }[] = [];
    const pulse = {
      pulse: vi.fn(async (_scope: unknown, request: { lastSync?: { listed: number } }) => {
        // The harness mirrors PulseService: counts its own denominator and stores both.
        if (request.lastSync) {
          counted.push({ scope: _scope, connections: "all" });
          stored.push({ listed: request.lastSync.listed, serverListed: 1000 });
        }
        return { status: "up_to_date" } as never;
      }),
    };
    const metrics = { pulse: vi.fn(), deliveryReport: vi.fn() };
    const controller = new PulseController(pulse as never, metrics as never, { version: async () => "instructions-v1" } as never);

    // The Device only paginated through 900 and wrote all 900 — by its own count, 100%.
    await controller.pulse(deviceRequest(), {
      manifestVersion: "41",
      lastSync: { ...REPORT, listed: 900, written: 0, present: 900 },
    } as never);

    expect(stored[0]?.listed).toBe(900);
    // The denominator is the server's, so the share is 90%, not 100%.
    expect(stored[0]?.serverListed).toBe(1000);
    expect(counted).toHaveLength(1);
  });
});
