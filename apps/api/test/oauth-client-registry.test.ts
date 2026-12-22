import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/platform/config/config.schema.js";
import { ConfigService } from "../src/platform/config/config.service.js";
import { OAUTH_CLIENT_CONFIG_KEYS, OauthClientRegistry } from "../src/modules/connections/oauth-clients.js";

/**
 * **"Each later provider adds a key and a config pair, and none adds a code path"** — the sentence
 * on `oauth-clients.ts`, which was **false as written**.
 *
 * `find` opened with `if (key !== GOOGLE_OAUTH_CLIENT_KEY) return undefined;`, so a second provider
 * was a branch in a method — the one thing that sentence promises it is not, and a claim a reader
 * would have believed. The mapping is now a table and `find` reads it; driving `find` from the
 * table's own keys catches a row whose config pair does not resolve.
 */

function aRegistryOver(config: Partial<AppConfig>): OauthClientRegistry {
  const service = { config: config as AppConfig } as ConfigService;
  return new OauthClientRegistry(service);
}

/** A configuration in which every provider named in the table has both halves of its client. */
function everyClientConfigured(): Partial<AppConfig> {
  const config: Record<string, unknown> = {};
  for (const [key, where] of Object.entries(OAUTH_CLIENT_CONFIG_KEYS)) {
    config[where.id as string] = `${key}-client-id`;
    config[where.secret as string] = `${key}-client-secret`;
  }
  return config as Partial<AppConfig>;
}

describe("OauthClientRegistry", () => {
  it("resolves every provider the table names, so a row is all a provider needs", () => {
    const registry = aRegistryOver(everyClientConfigured());

    for (const key of Object.keys(OAUTH_CLIENT_CONFIG_KEYS)) {
      expect(registry.find(key)).toEqual({
        key,
        clientId: `${key}-client-id`,
        clientSecret: `${key}-client-secret`,
      });
    }
  });

  it("answers undefined for a key no row names, and for a half-configured one", () => {
    // An unconfigured client is a *catalog fact* and not an exception: `GET /catalog` turns
    // `undefined` into `available: false` with `unavailable_reason: "not_configured"`.
    expect(aRegistryOver(everyClientConfigured()).find("dropbox")).toBeUndefined();
    expect(aRegistryOver({ googleSourceClientId: "an-id" }).find("google")).toBeUndefined();
    expect(aRegistryOver({ googleSourceClientId: "an-id", googleSourceClientSecret: "" }).find("google")).toBeUndefined();
  });

  it("find('microsoft') answers the pair, and undefined when it is not configured", () => {
    expect(
      aRegistryOver({ microsoftSourceClientId: "ms-id", microsoftSourceClientSecret: "ms-secret" }).find("microsoft"),
    ).toEqual({ key: "microsoft", clientId: "ms-id", clientSecret: "ms-secret" });
    expect(aRegistryOver({}).find("microsoft")).toBeUndefined();
  });

  it("throws from require, because reaching it past the catalog's check is our bug", () => {
    expect(() => aRegistryOver({}).require("google")).toThrow(/no OAuth client is configured/);
  });

});
