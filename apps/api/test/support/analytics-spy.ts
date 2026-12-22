import { type MockInstance, expect, vi } from "vitest";
import type { AnalyticsService } from "../../src/platform/analytics/analytics.js";

/**
 * **Waits for the `device_enrolled` that `createTestAccount`'s redeem sends**. It is sent
 * after an Account lookup off the request path (`captureForVault`), so it can land after the fixture
 * returns — under load, inside the next request's window, as one call too many. A test that counts
 * `capture` calls waits for it before clearing the spy.
 */
export async function enrolmentReported(capture: MockInstance<AnalyticsService["capture"]>): Promise<void> {
  await vi.waitFor(() => expect(capture.mock.calls.some(([event]) => event === "device_enrolled")).toBe(true));
}
