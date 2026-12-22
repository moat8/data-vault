import { describe, expect, it } from "vitest";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { captureOAuthBinding, declaredConnectionOrigin, parseOAuthBinding, parseOAuthClientEnvelope, validateOAuthBinding, validateOAuthCallback, validateOAuthTokenOrigins } from "../src/modules/ingestion/oauth-binding.js";
import { ZOHO_OAUTH_REGIONS } from "../src/modules/ingestion/sources/zoho-crm/oauth-regions.js";

const tenant = { kind: "oauth2-refresh", authorizationEndpoint: "/oauth/authorize", tokenEndpoint: "/oauth/token",
  scopes: ["read"], oauthClient: { from: "connection" }, apiHosts: [], personSuppliedOrigin: true, originHostSuffix: ".zendesk.com" } as const satisfies AuthKind;
const zoho = { kind: "oauth2-refresh", authorizationEndpoint: "https://accounts.zoho.com/oauth/v2/auth", tokenEndpoint: "https://accounts.zoho.com/oauth/v2/token",
  scopes: ["a", "b"], scopeSeparator: ",", oauthClient: { from: "connection" }, apiHosts: [], regionOrigins: ZOHO_OAUTH_REGIONS, tokenResponseOriginField: "api_domain" } as const satisfies AuthKind;

describe("trusted OAuth destination binding", () => {
  it("captures tenant paths and copies only the strict legacy static client pair", () => {
    const binding = captureOAuthBinding(tenant, { origin: "https://acme.zendesk.com", config: {} });
    expect(binding).toEqual({ version: 1, authorizationEndpoint: "https://acme.zendesk.com/oauth/authorize",
      tokenEndpoint: "https://acme.zendesk.com/oauth/token", apiOrigin: "https://acme.zendesk.com", tokenEndpointClientAuth: "body", scopeSeparator: " " });
    expect(parseOAuthClientEnvelope('{"clientId":"id","clientSecret":"secret"}')).toEqual({ client: { clientId: "id", clientSecret: "secret" } });
    expect(() => parseOAuthClientEnvelope('{"clientId":"id","clientSecret":"secret","endpoint":"https://attacker.test"}')).toThrow();
    expect(() => parseOAuthClientEnvelope('[]')).toThrow();
    expect(() => parseOAuthClientEnvelope('{"clientId":1,"clientSecret":"secret"}')).toThrow();
  });

  it.each(["http://acme.zendesk.com", "https://zendesk.com", "https://a.b.zendesk.com", "https://acme.zendesk.com.attacker.com",
    "https://ACME.zendesk.com", "https://acme.zendesk.com.", "https://acme.zendesk.com:8443", "https://acme.zendesk.com/path",
    "https://u:p@acme.zendesk.com", "https://acme.zendesk.com?host=foreign", "https://127.0.0.1", "https://[::1]"])("refuses malformed tenant %s", (origin) => {
    expect(() => captureOAuthBinding(tenant, { origin, config: {} })).toThrow();
  });

  it("accepts only Salesforce MyDomain production/developer and sandbox grammar", () => {
    const salesforce = { ...tenant, originHostSuffix: undefined, originHostPattern: "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:--[a-z0-9-]+\\.sandbox)?\\.my\\.salesforce\\.com" };
    for (const host of ["acme.my.salesforce.com", "acme--dev.sandbox.my.salesforce.com"]) expect(declaredConnectionOrigin(salesforce, `https://${host}`)).toBe(`https://${host}`);
    for (const host of ["login.salesforce.com", "test.salesforce.com", "acme.salesforce.com", "a.b.my.salesforce.com", "acme.my.salesforce.com.attacker.com"]) expect(() => declaredConnectionOrigin(salesforce, `https://${host}`)).toThrow();
  });

  it("never accepts a missing bound envelope or destinations injected into a static flow", () => {
    const binding = captureOAuthBinding(tenant, { origin: "https://acme.zendesk.com", config: {} })!;
    expect(() => validateOAuthBinding(tenant, undefined)).toThrow();
    expect(() => validateOAuthBinding({ ...tenant, personSuppliedOrigin: undefined }, binding)).toThrow();
    expect(() => parseOAuthBinding({ ...binding, endpoint: "https://attacker.com" })).toThrow();
    expect(() => validateOAuthBinding(tenant, { ...binding, tokenEndpoint: "https://attacker.com/token" })).toThrow();
    expect(() => captureOAuthBinding({ ...tenant, tokenEndpoint: "//attacker.com/token" }, { origin: binding.apiOrigin, config: {} })).toThrow();
    const captured = { ...binding, tokenEndpointClientAuth: "basic", scopeSeparator: "," };
    expect(validateOAuthBinding(tenant, captured)).toEqual(captured);
  });

  for (const region of ["us", "eu", "in", "au", "cn", "jp", "ca", "sa"]) {
    it.each(["production", "sandbox", "developer"])(`captures and validates immutable Zoho ${region}/%s`, (environment) => {
      const binding = captureOAuthBinding(zoho, { config: { region, environment } })!;
      const row = ZOHO_OAUTH_REGIONS[region]!;
      expect(binding).toMatchObject({ region, environment, tokenEndpoint: row.tokenEndpoint, authorizationEndpoint: row.authorizationEndpoint,
        apiOrigin: row.apiOrigins[environment], scopeSeparator: "," });
      expect(validateOAuthBinding(zoho, binding)).toEqual(binding);
      expect(() => validateOAuthCallback(zoho, binding, { location: row.callbackLocation, accountsServer: row.accountsServer })).not.toThrow();
      expect(() => validateOAuthCallback(zoho, binding, { location: "uk" })).toThrow();
      expect(() => validateOAuthCallback(zoho, binding, { accountsServer: "https://attacker.com" })).toThrow();
      expect(() => validateOAuthTokenOrigins(zoho, binding, { api_domain: binding.apiOrigin }, true)).not.toThrow();
      expect(() => validateOAuthTokenOrigins(zoho, binding, { api_domain: "https://www.zohoapis.uk" }, false)).toThrow();
      expect(() => validateOAuthTokenOrigins(zoho, binding, {}, true)).toThrow();
      expect(() => validateOAuthTokenOrigins(zoho, binding, {}, false)).not.toThrow();
    });
  }

  it("refuses undeclared Zoho selectors and response paths and keeps CA accounts distinct", () => {
    for (const region of ["uk", "uae", "__proto__", "US"]) expect(() => captureOAuthBinding(zoho, { config: { region, environment: "production" } })).toThrow();
    for (const environment of ["other", "__proto__"]) expect(() => captureOAuthBinding(zoho, { config: { region: "us", environment } })).toThrow();
    expect(() => captureOAuthBinding(zoho, { origin: "https://www.zohoapis.com", config: { region: "us", environment: "production" } })).toThrow();
    const binding = captureOAuthBinding(zoho, { config: { region: "ca", environment: "developer" } })!;
    expect(binding.tokenEndpoint).toBe("https://accounts.zohocloud.ca/oauth/v2/token");
    expect(binding.apiOrigin).toBe("https://developer.zohoapis.ca");
    expect(() => validateOAuthTokenOrigins(zoho, binding, { api_domain: `${binding.apiOrigin}/path` }, true)).toThrow();
    expect(() => validateOAuthCallback(tenant, undefined, { location: "us" })).toThrow();
  });
});
