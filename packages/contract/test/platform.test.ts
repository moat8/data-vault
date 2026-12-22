import { describe, expect, it } from "vitest";
import { mintSetupCodeRequestSchema, oauthConsentDecisionSchema, platformScopeSchema, platformSetupCodeRequestSchema, platformSetupCodeResponseSchema } from "../src/index.js";

const connection = "01920000-abcd-7000-8000-000000000001";
const other = "01920000-0000-7000-8000-000000000002";

describe("Platform OAuth consent", () => {
  it("accepts the explicit owner decision, true or false", () => {
    for (const approve of [true, false]) expect(oauthConsentDecisionSchema.parse({approve}), String(approve)).toEqual({approve});
  });

  it("refuses missing, coerced or extra decision fields", () => {
    for (const decision of [{}, {approve: "false"}, {approve: 1}, {approve: null}, {approve: true, scope: "devices:create"}]) {
      expect(oauthConsentDecisionSchema.safeParse(decision).success, JSON.stringify(decision)).toBe(false);
    }
  });

  it("accepts the supported scopes and refuses unsupported scope values", () => {
    for (const scope of ["connections:read", "devices:create"]) expect(platformScopeSchema.parse(scope), scope).toBe(scope);
    for (const scope of ["", "openid", "connections:write", "devices:create connections:read"]) {
      expect(platformScopeSchema.safeParse(scope).success, JSON.stringify(scope)).toBe(false);
    }
  });
});

describe("Platform Setup codes", () => {
  it("keeps the whole-Vault default without weakening Dashboard's explicit scope requirement", () => {
    expect(platformSetupCodeRequestSchema.parse({})).toEqual({sources: "all"});
    expect(mintSetupCodeRequestSchema.safeParse({}).success).toBe(false);
  });

  it("accepts selected sources and their filters and describes the effective source list", () => {
    const request = {sources: [connection], file_filters: {[connection]: {include: ["report"], exclude: ["draft"]}}};
    expect(platformSetupCodeRequestSchema.parse(request)).toEqual(request);
    expect(platformSetupCodeResponseSchema.parse({code: "M8-TEST-TEST-TEST", expires_at: "2026-10-23T00:00:00.000Z", sources: [connection]}).sources).toEqual([connection]);
  });

  it("compares source and filter UUIDs case-insensitively", () => {
    expect(platformSetupCodeRequestSchema.safeParse({sources: [connection.toUpperCase()], file_filters: {[connection]: {include: ["report"]}}}).success).toBe(true);
  });

  it("refuses invalid scope/filter input or caller-selected origin", () => {
    for (const request of [
      {sources: []}, {sources: ["invalid"]}, {sources: ["all", connection]},
      {file_filters: {[connection]: {include: ["report"]}}},
      {sources: [connection], file_filters: {[other]: {exclude: ["draft"]}}},
      {sources: [connection], file_filters: {[connection]: {includes: ["report"]}}},
      {sources: [connection], file_filters: {[connection]: {include: ["report"]}, [connection.toUpperCase()]: {exclude: ["draft"]}}},
      {sources: [connection], file_filters: {[connection]: {include: ["x".repeat(65)]}}},
      {sources: [connection], file_filters: {[connection]: {exclude: Array(21).fill("draft")}}},
      {vault_id: connection}, {kind: "standard"}, {application_authorization_id: connection},
    ]) {
      expect(platformSetupCodeRequestSchema.safeParse(request).success, JSON.stringify(request)).toBe(false);
    }
  });
});
