import { describe, expect, it } from "vitest";
import { productionRouterConfig } from "../src/routing/router-config.js";
import { securityHeadersForPath, securityHeadersForVite } from "../src/routing/security-headers.js";
import { parseStepUpResume } from "../src/session/step-up-resume.js";

describe("payment recovery security", () => {
  it("limits Sandbox and live checkout origins to setup, Buy Pro, Billing and public payment recovery", () => {
    const payment = securityHeadersForPath("/app/billing/pay?_ptxn=txn_123");
    expect(payment["content-security-policy"]).toBe("default-src 'none'; script-src 'self' https://cdn.paddle.com; style-src 'self' 'unsafe-inline' https://sandbox-cdn.paddle.com https://cdn.paddle.com; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src https://sandbox-buy.paddle.com https://buy.paddle.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    for (const path of ["/app/start", "/app/billing/pro", "/app/billing"]) expect(securityHeadersForPath(path)).toEqual(payment);
    expect(payment["referrer-policy"]).toBe("no-referrer");
    expect(payment["permissions-policy"]).toContain("payment=()");
    for (const path of ["/app/account", "/app/billing/pay/other", "/app/billing/payback", "/app/billing/pro/other", "/app/start/other"]) {
      expect(securityHeadersForPath(path)).toEqual(securityHeadersForVite());
    }
    const router = productionRouterConfig({ publicOrigin: "https://vault.test", apiUpstream: "api:3000", assetRoot: "/srv" });
    expect(router).toContain('@payment path /app/start /app/billing/pro /app/billing /app/billing/pay');
    expect(router).toContain(`header @payment content-security-policy "${payment["content-security-policy"]}"`);
  });
  it("resumes portal management only on pathname-only Billing screens", () => {
    expect(parseStepUpResume('{"path":"/billing","intent":"billing-portal"}', () => true)).toEqual({path:"/billing",intent:"billing-portal"});
    expect(parseStepUpResume('{"path":"/billing/portal","intent":"billing-portal"}', () => true)).toEqual({path:"/billing/portal",intent:"billing-portal"});
    for (const path of ["/", "/account", "/billing?url=secret", "/billing/pay"]) {
      expect(parseStepUpResume(JSON.stringify({path,intent:"billing-portal"}), () => true)).toBeNull();
    }
  });
});
