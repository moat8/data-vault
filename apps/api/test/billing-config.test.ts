import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "../src/platform/config/config.schema.js";

const sandbox = {
  BILLING_ENABLED: "true",
  PUBLIC_ORIGIN: "https://sandbox.example.test",
  BILLING_ENVIRONMENT: "sandbox",
  PADDLE_API_KEY: "test-fixture-api-key",
  PADDLE_CLIENT_TOKEN: "test_fixture",
  PADDLE_WEBHOOK_SECRET: "test-fixture-webhook-secret",
  PADDLE_PRODUCT_ID: `pro_${"a".repeat(26)}`,
  PADDLE_MONTHLY_PRICE_ID: `pri_${"m".repeat(26)}`,
  PADDLE_YEARLY_PRICE_ID: `pri_${"y".repeat(26)}`,
  PADDLE_PAYMENT_PAGE_URL: "https://sandbox.example.test/app/billing/pay",
};

describe("billing configuration boundary", () => {
  it("keeps purchases and quota enforcement off by default", () => {
    const config = parseConfig({});
    expect(config.billingEnabled).toBe(false);
    expect(config.billing.environment).toBeUndefined();
    expect(config.billing.purchasesEnabled).toBe(false);
    expect(config.billingEnforcementEnabled).toBe(false);
    expect(parseConfig(sandbox).billing.purchasesEnabled).toBe(false);
  });

  it("lets the master switch override saved provider, purchase and enforcement settings", () => {
    const config = parseConfig({...sandbox, BILLING_ENABLED: "false", BILLING_PURCHASES_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: "true"});
    expect(config).toMatchObject({billingEnabled: false, billingEnforcementEnabled: false, billing: {environment: undefined, purchasesEnabled: false}});
    expect(parseConfig({BILLING_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: "true"}).billingEnforcementEnabled).toBe(true);
  });

  it("refuses incomplete or invalid rollout configuration", () => {
    for (const env of [{ BILLING_PURCHASES_ENABLED: "true" }, { BILLING_ENVIRONMENT: "sandbox" }, { PADDLE_API_KEY: "orphan-secret" }]) {
      expect(() => parseConfig({ BILLING_ENABLED: "true", ...env }), JSON.stringify(env)).toThrow(ConfigError);
    }
  });

  it("allows local Sandbox development at every supported local origin", () => {
    for (const origin of ["http://localhost:5174", "https://localhost:8443", "http://127.0.0.1:5174", "http://[::1]:5174", "https://local.moat8.test"]) {
      expect(parseConfig({ ...sandbox, PUBLIC_ORIGIN: origin, PADDLE_PAYMENT_PAGE_URL: `${origin}/app/billing/pay` }).billing.environment, origin).toBe("sandbox");
    }
  });

  it("keeps local Sandbox origins unavailable in production", () => {
    for (const origin of ["http://localhost:5174", "https://local.moat8.test"]) {
      expect(() => parseConfig({ ...sandbox, NODE_ENV: "production", PUBLIC_ORIGIN: origin, PADDLE_PAYMENT_PAGE_URL: `${origin}/app/billing/pay` }), origin).toThrow("Sandbox billing requires");
    }
  });

  it("refuses unsupported local billing origins", () => {
    for (const origin of ["ftp://localhost:5174", "http://localhost.example:5174", "http://local.moat8.test", "http://local.moat8.test.example"]) {
      expect(() => parseConfig({ ...sandbox, PUBLIC_ORIGIN: origin, PADDLE_PAYMENT_PAGE_URL: `${origin}/app/billing/pay` }), origin).toThrow("Sandbox billing requires");
    }
  });

  it("supports live billing on an operator's HTTPS origin in production", () => {
    const live = {
      ...sandbox,
      NODE_ENV: "production",
      BILLING_ENVIRONMENT: "live",
      PADDLE_CLIENT_TOKEN: "live_fixture",
      PUBLIC_ORIGIN: "https://billing.example.test",
      PADDLE_PAYMENT_PAGE_URL: "https://billing.example.test/app/billing/pay",
    };
    expect(parseConfig(live, []).billing.environment).toBe("live");
    expect(() => parseConfig({ ...live, NODE_ENV: "development" })).toThrow("Live billing requires");
  });

  it("refuses cross-environment or ambiguous provider configuration", () => {
    for (const env of [
      { PUBLIC_ORIGIN: "https://other.example" },
      { PADDLE_CLIENT_TOKEN: "live_fixture" },
      { PADDLE_PAYMENT_PAGE_URL: "https://other.example/app/billing/pay" },
      { PADDLE_YEARLY_PRICE_ID: sandbox.PADDLE_MONTHLY_PRICE_ID },
      { BILLING_ENVIRONMENT: "live" },
    ]) {
      expect(() => parseConfig({ ...sandbox, ...env }), JSON.stringify(env)).toThrow(ConfigError);
    }
  });
});
