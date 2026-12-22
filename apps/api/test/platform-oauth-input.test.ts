import { errors } from "oidc-provider";
import { describe, expect, it } from "vitest";
import { interactionParamsSchema, validateAuthorizationQuery } from "../src/modules/platform/oauth-input.js";

const interaction = {
  client_id: "019a14f4-848f-7000-8000-000000000001",
  redirect_uri: "https://client.example/callback",
  scope: "connections:read devices:create",
};
function authorizationQuery() {
  return new URLSearchParams({...interaction, state: "caller-state", response_type: "code", code_challenge_method: "S256"});
}

describe("Platform OAuth input", () => {
  it("leaves duplicate and provider-owned query parameters for oidc-provider", () => {
    const query = authorizationQuery();
    query.append("scope", "unsupported");
    query.append("response_type", "token");
    query.append("resource", "https://vault.example/api/platform");
    const original = query.toString();
    expect(() => validateAuthorizationQuery(query)).not.toThrow();
    expect(query.toString()).toBe(original);
    expect(query.getAll("scope")).toEqual([interaction.scope, "unsupported"]);
  });

  it("preserves required-field error order before scope errors", () => {
    const query = authorizationQuery();
    query.delete("redirect_uri"); query.delete("state"); query.set("scope", "unsupported");
    expect(() => validateAuthorizationQuery(query)).toThrow(new errors.InvalidRequest("redirect_uri is required"));
    query.set("redirect_uri", interaction.redirect_uri);
    expect(() => validateAuthorizationQuery(query)).toThrow(new errors.InvalidRequest("state must contain 1 to 512 characters"));
  });

  it.each([undefined, "", "openid", " connections:read", "connections:read ", "connections:read  devices:create", "connections:read\tdevices:create"])("rejects unsupported scope syntax %j", scope => {
    const query = authorizationQuery();
    if (scope === undefined) query.delete("scope"); else query.set("scope", scope);
    expect(() => validateAuthorizationQuery(query)).toThrow(new errors.InvalidScope("Unsupported scope", "scope"));
    expect(interactionParamsSchema.safeParse({...interaction, scope}).success).toBe(false);
  });

  it("reads only consumed interaction fields and preserves repeated supported scopes", () => {
    const params = {...interaction, scope: "devices:create connections:read devices:create", response_type: "code", resource: "https://vault.example/api/platform"};
    expect(interactionParamsSchema.parse(params)).toEqual({...interaction, scope: ["devices:create", "connections:read", "devices:create"]});
    const query = authorizationQuery(); query.set("scope", params.scope);
    expect(() => validateAuthorizationQuery(query)).not.toThrow();
  });

  it.each([
    {client_id: undefined}, {client_id: [interaction.client_id]}, {client_id: "not-a-uuid"},
    {redirect_uri: undefined}, {redirect_uri: {toString: () => interaction.redirect_uri}},
    {scope: undefined}, {scope: ["connections:read"]},
  ])("rejects malformed interaction fields without string coercion %j", changed => {
    expect(interactionParamsSchema.safeParse({...interaction, ...changed}).success).toBe(false);
  });
});
