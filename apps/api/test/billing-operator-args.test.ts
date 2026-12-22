import { afterEach, describe, expect, it, vi } from "vitest";
import { hostname, userInfo } from "node:os";
import { NestFactory } from "@nestjs/core";
import { main, parseBillingOperatorArgs } from "../src/main.billing-ops.js";

const required = ["--account", "01902bf0-6f89-7000-8000-000000000001", "--operation", "01902bf0-6f89-7000-8000-000000000002", "--actor", "on-call", "--reason", "Direct contract"];

describe("trusted billing operator command", () => {
  afterEach(() => vi.useRealTimers());
  it("preserves the explicit actor, reason, idempotency key and finite UTC deadline", () => {
    expect(parseBillingOperatorArgs(["grant", ...required, "--until", "2027-01-01T00:00:00Z"])).toEqual({
      action: "grant", accountId: required[1], operationId: required[3], actor: "on-call", reason: "Direct contract", until: "2027-01-01T00:00:00Z",
    });
    expect(parseBillingOperatorArgs(["grant", ...required, "--indefinite"])).toMatchObject({ indefinite: true });
  });
  it("preserves the owned common subscription target and supporting reference for a transition", () => {
    expect(parseBillingOperatorArgs(["past-due-to-manual", ...required, "--subscription", required[1]!, "--indefinite", "--evidence", "case:42"])).toMatchObject({action: "past-due-to-manual", subscriptionId: required[1], indefinite: true, evidence: "case:42"});
  });
  it("generates operation IDs and defaults actor to the OS user and hostname", () => {
    const args = ["grant", "--email", "owner@example.com", "--reason", "Direct contract", "--indefinite"];
    const first = parseBillingOperatorArgs(args);
    const second = parseBillingOperatorArgs(args);
    expect(first).toMatchObject({email: "owner@example.com", actor: `${userInfo().username}@${hostname()}`, indefinite: true});
    expect(first.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.operationId).not.toBe(second.operationId);
    expect(parseBillingOperatorArgs([...args, "--operation", required[3]!]).operationId).toBe(required[3]);
    expect(parseBillingOperatorArgs([...args, "--actor", "support"]).actor).toBe("support");
  });
  it.each([
    ["1m", "2026-11-06T12:35:56.789Z"],
    ["2h", "2026-11-06T14:34:56.789Z"],
    ["3d", "2026-11-09T12:34:56.789Z"],
    ["2w", "2026-11-20T12:34:56.789Z"],
    ["3mo", "2027-02-06T12:34:56.789Z"],
  ])("converts duration %s to a UTC deadline", (duration, until) => {
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(new Date("2026-11-06T12:34:56.789Z"));
    const request = parseBillingOperatorArgs(["grant", ...required, "--duration", duration]);
    expect(request.until).toBe(until);
    expect(request).not.toHaveProperty("duration");
  });
  it.each([
    ["2027-01-31T12:34:56.789Z", "1mo", "2027-02-28T12:34:56.789Z"],
    ["2028-01-31T12:34:56.789Z", "1mo", "2028-02-29T12:34:56.789Z"],
    ["2028-02-29T12:34:56.789Z", "12mo", "2029-02-28T12:34:56.789Z"],
    ["2026-12-31T12:34:56.789Z", "2mo", "2027-02-28T12:34:56.789Z"],
  ])("clamps calendar months from %s by %s", (now, duration, until) => {
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(new Date(now));
    expect(parseBillingOperatorArgs(["grant", ...required, "--duration", duration]).until).toBe(until);
  });
  it.each(["extend", "past-due-to-manual"])("also accepts duration for %s", action => {
    expect(parseBillingOperatorArgs([action, ...required, "--duration", "1d"]).until).toEqual(expect.any(String));
  });
  it.each(["0d", "-1d", "1.5h", "1h30m", "1y", "1D", "01d", "d", "1", "", "9007199254740992d", "100000mo"])("refuses invalid or overflowing duration %s", duration => {
    expect(() => parseBillingOperatorArgs(["grant", ...required, "--duration", duration])).toThrow();
  });
  it("prints recovery identifiers before application startup can fail", async () => {
    const error = new Error("Application startup failed");
    const boot = vi.spyOn(NestFactory, "createApplicationContext").mockRejectedValueOnce(error);
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(main(["grant", "--account", required[1]!, "--reason", "Direct contract", "--duration", "2w"])).rejects.toBe(error);
      expect(output).toHaveBeenCalledWith(expect.stringContaining('"operation_id":'));
      expect(output).toHaveBeenCalledWith(expect.stringContaining(`"actor":"${userInfo().username}@${hostname()}"`));
      expect(output).toHaveBeenCalledWith(expect.stringContaining('"until":'));
      expect(output.mock.invocationCallOrder[0]).toBeLessThan(boot.mock.invocationCallOrder[0]!);
    } finally { output.mockRestore(); boot.mockRestore(); }
  });
  it("prints operator help without booting provider or database services", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await main(["--help"]);
      expect(output).toHaveBeenCalledWith(expect.stringContaining("past-due-to-manual"));
      expect(output).toHaveBeenCalledWith(expect.stringContaining("--subscription"));
    } finally { output.mockRestore(); }
  });

  it.each([
    ["grant", ...required, "--account", required[1]!],
    ["grant", ...required, "--duration", "1d", "--duration", "2d"],
    ["grant", ...required, "--duration", "1d", "--until", "2027-01-01T00:00:00Z"],
    ["grant", ...required, "--duration", "1d", "--indefinite"],
    ["grant", ...required, "--until", "2027-01-01T00:00:00Z", "--indefinite"],
    ["reconcile", ...required, "--duration", "1d"],
    ["grant", ...required, "--email", "owner@example.com"],
    ["grant", "--reason", "Direct contract", "--indefinite"],
    ["grant", "--email", "one@example.com", "--email", "two@example.com"],
    ["grant", "--email", "not-an-email", "--reason", "Direct contract", "--indefinite"],
    ["grant", "--email", "", "--reason", "Direct contract", "--indefinite"],
    ["grant", ...required, "--provider-host", "https://attacker.example"],
    ["grant", ...required, "--environment", "live"],
    ["grant", "revoke", ...required],
    ["--account"],
    [],
  ].map(args => ({ args })))("refuses ambiguous or externally selected command authority %j", ({ args }) => {
    expect(() => parseBillingOperatorArgs(args)).toThrow();
  });
});
