import type { ArgumentsHost } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { AccountDeleting, AccountPlanUnavailable } from "../src/modules/billing/access.service.js";
import { ApiError } from "../src/platform/http/api-error.js";
import { WireExceptionFilter } from "../src/platform/http/exception.filter.js";

function answer(error: unknown) {
  let status = 0, body: unknown;
  const headers: Record<string, string> = {};
  const response = {setHeader(name: string, value: string) {headers[name] = value;}, status(value: number) {status = value; return this;}, json(value: unknown) {body = value; return this;}};
  new WireExceptionFilter().catch(error, {switchToHttp: () => ({getRequest: () => ({}), getResponse: () => response})} as ArgumentsHost);
  return {status, body, headers};
}

describe("Account availability HTTP failures", () => {
  it("preserves the deleting-Account safeguard without payment suspension", () => {
    expect(answer(new AccountDeleting())).toEqual({status: 409, headers: {}, body: {error: "billing_operation_unresolved", message: "Account deletion is in progress"}});
  });
  it("keeps lookup failure transient and returns its retry hint without internal details", () => {
    expect(answer(new AccountPlanUnavailable())).toEqual({status: 503, headers: {"Retry-After": "60"}, body: {error: "internal_error", message: "Account plan is temporarily unavailable", details: {retry_after_seconds: 60}}});
  });
  it("preserves the bounded provider throttle retry hint", () => {
    expect(answer(new ApiError(429, "rate_limited", "Try again later", {retry_after_seconds: 12.2})).headers).toEqual({"Retry-After": "13"});
  });
  it.each([undefined, "60", -1, 0, Infinity, NaN])("rejects an invalid 503 retry value %s", retry => {
    expect(answer(new ApiError(503, "internal_error", "Temporarily unavailable", {retry_after_seconds: retry})).headers).toEqual({});
  });
});
