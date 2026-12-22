// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BillingPublicConfigWire } from "@moat8/contract";
import type { Paddle } from "../src/billing/paddle.js";

beforeEach(() => { vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  ["sandbox", "test_local", "sandbox"],
  ["live", "live_local", "production"],
] as const)("initializes %s checkout in the matching SDK environment", async (environment, token, sdkEnvironment) => {
  const paddle: Paddle = { Environment: { set: vi.fn() }, Initialize: vi.fn(), Checkout: { open: vi.fn(), close: vi.fn() } };
  vi.stubGlobal("Paddle", paddle);
  const { initializePaddle } = await import("../src/billing/paddle.js");
  const config = { enabled: true, environment, client_token: token };

  await expect(initializePaddle(config)).resolves.toBe(paddle);
  expect(paddle.Environment.set).toHaveBeenCalledExactlyOnceWith(sdkEnvironment);
  expect(paddle.Initialize).toHaveBeenCalledWith(expect.objectContaining({ token }));
  expect(vi.mocked(paddle.Environment.set).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(paddle.Initialize).mock.invocationCallOrder[0]!);

  await initializePaddle(config);
  expect(paddle.Initialize).toHaveBeenCalledTimes(1);
});

it.each<BillingPublicConfigWire>([
  { enabled: false, environment: "live", client_token: "live_local" },
  { enabled: true, environment: null, client_token: "live_local" },
  { enabled: true, environment: "live", client_token: null },
])("refuses unavailable checkout configuration: %j", async (config) => {
  const paddle: Paddle = { Environment: { set: vi.fn() }, Initialize: vi.fn(), Checkout: { open: vi.fn(), close: vi.fn() } };
  vi.stubGlobal("Paddle", paddle);
  const { initializePaddle } = await import("../src/billing/paddle.js");

  await expect(initializePaddle(config)).rejects.toThrow("Payment UI unavailable");
  expect(paddle.Initialize).not.toHaveBeenCalled();
});
