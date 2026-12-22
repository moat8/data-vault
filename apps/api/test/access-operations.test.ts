import { expect, it } from "vitest";
import { ACCESS_OPERATIONS, accessEffectFor } from "../src/modules/billing/access.operations.js";
import { SENSITIVE_OPERATIONS } from "../src/modules/identity/step-up.operations.js";

it("classifies every authenticated/public operation, including provider-backed GET effects", () => {
  expect(accessEffectFor("GET", "/api/dashboard/apps")).toBe("read-or-identity");
  expect(accessEffectFor("POST", "/api/dashboard/apps/c/revoke")).toBe("defensive");
  expect(ACCESS_OPERATIONS).toHaveLength(SENSITIVE_OPERATIONS.length);
  expect(accessEffectFor("GET", "/api/dashboard/connections/c/browse")).toBe("source-work");
  expect(accessEffectFor("GET", "/api/dashboard/connections/c/config")).toBe("read-or-identity");
  expect(accessEffectFor("POST", "/api/dashboard/connections/c/disconnect")).toBe("defensive");
  expect(accessEffectFor("POST", "/api/dashboard/billing/portal")).toBe("billing");
  expect(accessEffectFor("POST", "/api/device/pulse")).toBe("delivery");
  expect(accessEffectFor("PUT", "/api/dashboard/devices/d/scope")).toBe("device-enrollment");
  expect(accessEffectFor("POST", "/api/device/revoke")).toBe("defensive");
});
