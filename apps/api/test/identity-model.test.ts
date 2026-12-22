import { describe, expect, it } from "vitest";
import { GOOGLE_ENDPOINTS, resolveEndpoints } from "../src/modules/identity/google-oidc.endpoints.js";

describe("the sign-in issuer is not configurable in a deployment", () => {
  it("is Google's, hard-coded, whenever the development override is absent", () => {
    expect(resolveEndpoints({ isDevelopment: true, issuerUrlOverride: undefined })).toEqual(GOOGLE_ENDPOINTS);
    expect(resolveEndpoints({ isDevelopment: false, issuerUrlOverride: undefined })).toEqual(GOOGLE_ENDPOINTS);
  });

  it("ignores the override outside development, even if the config somehow carried one", () => {
    // Belt and braces: `parseConfig` already refuses to boot in that case. This is the second
    // gate, so a future refactor of the config cannot quietly re-point the issuer.
    expect(resolveEndpoints({ isDevelopment: false, issuerUrlOverride: "http://127.0.0.1:9999" })).toEqual(
      GOOGLE_ENDPOINTS,
    );
  });

  it("uses the override in development, on endpoints that are not Google's layout", () => {
    const endpoints = resolveEndpoints({ isDevelopment: true, issuerUrlOverride: "http://127.0.0.1:9999/" });

    expect(endpoints).toEqual({
      issuer: "http://127.0.0.1:9999",
      authorizationEndpoint: "http://127.0.0.1:9999/authorize",
      tokenEndpoint: "http://127.0.0.1:9999/token",
      jwksUri: "http://127.0.0.1:9999/jwks",
    });
  });

  it("points the JWKS at Google's key set, which is where the signature check gets its keys", () => {
    expect(GOOGLE_ENDPOINTS.jwksUri).toBe("https://www.googleapis.com/oauth2/v3/certs");
    expect(GOOGLE_ENDPOINTS.issuer).toBe("https://accounts.google.com");
  });
});
