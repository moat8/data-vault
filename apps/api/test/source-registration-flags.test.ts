import { describe, expect, it } from "vitest";
import { SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { IBKR_SOURCE_TYPE } from "../src/modules/ingestion/sources/ibkr/config.js";
import { SHOPIFY_SOURCE_TYPE } from "../src/modules/ingestion/sources/shopify/shopify.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { parseConfig } from "../src/platform/config/config.schema.js";

/**
 * **An experimental Source is in the catalog only when its `<NAME>_SOURCE_ENABLED` flag is true**. The dev contour turns it on; production keeps it off. A real `SourceRegistry`
 * runs `register`'s teeth (`ResponseTooLarge` and the rest), so a declaration that fails them fails here
 * rather than at boot.
 */

const PRODUCTION = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://localhost/db",
  REDIS_URL: "redis://localhost:6379",
  SESSION_SECRET: "a-session-secret-that-is-long-enough",
  CREDENTIAL_ENCRYPTION_KEY: "a-credential-key-that-is-long-enough",
  GOOGLE_OIDC_CLIENT_ID: "client",
  GOOGLE_OIDC_CLIENT_SECRET: "secret",
  GOOGLE_SOURCE_CLIENT_ID: "source-client",
  GOOGLE_SOURCE_CLIENT_SECRET: "source-secret",
  PUBLIC_ORIGIN: "https://vault.example",
  OBJECT_STORAGE_ENDPOINT: "https://s3.example",
  OBJECT_STORAGE_BUCKET: "bucket",
  OBJECT_STORAGE_ACCESS_KEY_ID: "key",
  OBJECT_STORAGE_SECRET_ACCESS_KEY: "secret",
};

function registered(flag: "ibkrSourceEnabled" | "shopifySourceEnabled", enabled: boolean): readonly string[] {
  const registry = new SourceRegistry();
  new SourceCatalog({ config: { fixtureSourceEnabled: false, [flag]: enabled } } as unknown as ConfigService, registry).onModuleInit();
  return registry.list().map((plugin) => plugin.sourceType);
}

describe("the flag that puts an experimental Source in the catalog", () => {
  it.each([
    { name: "IBKR", env: "IBKR_SOURCE_ENABLED", flag: "ibkrSourceEnabled", type: IBKR_SOURCE_TYPE },
    { name: "Shopify", env: "SHOPIFY_SOURCE_ENABLED", flag: "shopifySourceEnabled", type: SHOPIFY_SOURCE_TYPE },
  ] as const)("$name: off by default, read by value in production (the dev contour runs NODE_ENV=production), registered only when on", ({ env, flag, type }) => {
    expect(parseConfig({})[flag], `${env} default`).toBe(false);
    expect(parseConfig({ ...PRODUCTION, [env]: "true" })[flag], `${env}=true`).toBe(true);
    expect(parseConfig({ ...PRODUCTION, [env]: "false" })[flag], `${env}=false`).toBe(false);
    expect(registered(flag, true), `${type} when on`).toContain(type);
    expect(registered(flag, false), `${type} when off`).not.toContain(type);
  });
});
