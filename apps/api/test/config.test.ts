import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OauthClientRegistry } from "../src/modules/connections/oauth-clients.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { fathomSource } from "../src/modules/ingestion/sources/fathom/fathom.js";
import { defineJiraSource } from "../src/modules/ingestion/sources/jira/jira.js";
import { defineNotionSource } from "../src/modules/ingestion/sources/notion/notion.js";
import {
  ASSISTANT_ROLE_REQUIRED,
  ConfigError,
  parseConfig,
} from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";

/**
 * `parseConfig` is the one place `process.env` is read. These tests
 * call it as a pure function against a plain object — no real env, no database, no network —
 * so the required-in-production and cookie/re-auth invariants are exercised directly.
 */

function validProductionEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://localhost/moat8",
    // A deploy whose `refresh` queue cannot be reached answers every pulse and
    // never reads a Source.
    REDIS_URL: "redis://localhost:6379",
    SESSION_SECRET: "s".repeat(32),
    CREDENTIAL_ENCRYPTION_KEY: "k".repeat(32),
    GOOGLE_OIDC_CLIENT_ID: "sign-in-client",
    GOOGLE_OIDC_CLIENT_SECRET: "sign-in-secret",
    // The Source client, one for all three Google Sources. Neither
    // id here is Google-shaped, so these fixtures exercise the identity half of the invariant; the
    // project half has its own tests below, with real-shaped ids.
    GOOGLE_SOURCE_CLIENT_ID: "source-client",
    GOOGLE_SOURCE_CLIENT_SECRET: "source-secret",
    PUBLIC_ORIGIN: "https://vault.example.com",
    // The Delivery Buffer's bucket. A deploy without one has a Buffer that
    // cannot deliver, and the failure would otherwise surface at the first download.
    OBJECT_STORAGE_ENDPOINT: "https://objects.example.com",
    OBJECT_STORAGE_BUCKET: "moat8-delivery-buffer",
    OBJECT_STORAGE_ACCESS_KEY_ID: "object-storage-key",
    OBJECT_STORAGE_SECRET_ACCESS_KEY: "object-storage-secret",
    ...overrides,
  };
}

describe("parseConfig — required outside development", () => {
  it("refuses to boot with SESSION_SECRET missing", () => {
    const env = validProductionEnv({ SESSION_SECRET: undefined });

    expect(() => parseConfig(env)).toThrow(ConfigError);
    expect(() => parseConfig(env)).toThrow(/SESSION_SECRET/);
  });

  it("refuses a 20-character SESSION_SECRET or CREDENTIAL_ENCRYPTION_KEY", () => {
    expect(() => parseConfig(validProductionEnv({ SESSION_SECRET: "s".repeat(20) }))).toThrow(/SESSION_SECRET/);
    expect(() => parseConfig(validProductionEnv({ CREDENTIAL_ENCRYPTION_KEY: "k".repeat(20) }))).toThrow(
      /CREDENTIAL_ENCRYPTION_KEY/,
    );
  });

  it("refuses to boot with DATABASE_URL, the OIDC client, or PUBLIC_ORIGIN missing", () => {
    expect(() => parseConfig(validProductionEnv({ DATABASE_URL: undefined }))).toThrow(/DATABASE_URL/);
    expect(() => parseConfig(validProductionEnv({ GOOGLE_OIDC_CLIENT_ID: undefined }))).toThrow(
      /GOOGLE_OIDC_CLIENT_ID/,
    );
    expect(() => parseConfig(validProductionEnv({ PUBLIC_ORIGIN: undefined }))).toThrow(/PUBLIC_ORIGIN/);
    expect(() => parseConfig(validProductionEnv({ REDIS_URL: undefined }))).toThrow(/REDIS_URL/);
  });

  it("refuses to boot with the Source OAuth client missing", () => {
    // A deploy without it serves a catalog whose Google entries cannot be connected,
    // and the failure would otherwise surface at the first person clicking *Connect Drive*.
    expect(() => parseConfig(validProductionEnv({ GOOGLE_SOURCE_CLIENT_ID: undefined }))).toThrow(
      /GOOGLE_SOURCE_CLIENT_ID/,
    );
    expect(() => parseConfig(validProductionEnv({ GOOGLE_SOURCE_CLIENT_SECRET: undefined }))).toThrow(
      /GOOGLE_SOURCE_CLIENT_SECRET/,
    );
  });

  it("rejects a PUBLIC_ORIGIN that carries a path — it must be one origin", () => {
    expect(() => parseConfig(validProductionEnv({ PUBLIC_ORIGIN: "https://vault.example.com/app" }))).toThrow(
      ConfigError,
    );
  });
});

describe("parseConfig — a server without Google, MOAT8_SIGN_IN=email [on-prem package]", () => {
  const withoutGoogle = (overrides: Record<string, string | undefined> = {}) =>
    validProductionEnv({
      GOOGLE_OIDC_CLIENT_ID: undefined,
      GOOGLE_OIDC_CLIENT_SECRET: undefined,
      GOOGLE_SOURCE_CLIENT_ID: undefined,
      GOOGLE_SOURCE_CLIENT_SECRET: undefined,
      MOAT8_SIGN_IN: "email",
      ...overrides,
    });

  it("boots when a relay is the way in, and has no Google client to offer", () => {
    const config = parseConfig(withoutGoogle({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "465" }));

    expect(config.googleOidcClientId).toBeUndefined();
    expect(config.googleSourceClientId).toBeUndefined();
    expect(config.smtp).toMatchObject({ host: "smtp.example.com", port: 465 });
  });

  it("requires the relay where Google was — nobody could sign in without it", () => {
    expect(() => parseConfig(withoutGoogle())).toThrow(/SMTP_HOST is required outside development with MOAT8_SIGN_IN=email/);
  });

  it("still refuses half of either Google client, and takes Google's Sources without its sign-in", () => {
    expect(() =>
      parseConfig(withoutGoogle({ SMTP_HOST: "smtp.example.com", GOOGLE_OIDC_CLIENT_ID: "client.apps.googleusercontent.com" })),
    ).toThrow(/Google sign-in OAuth client is configured as a pair/);
    expect(
      parseConfig(withoutGoogle({ SMTP_HOST: "smtp.example.com", GOOGLE_SOURCE_CLIENT_ID: "s", GOOGLE_SOURCE_CLIENT_SECRET: "t" }))
        .googleSourceClientId,
    ).toBe("s");
  });

  it("requires Google everywhere else — production and dev name no MOAT8_SIGN_IN, and google is the same", () => {
    const relayOnly = { GOOGLE_OIDC_CLIENT_ID: undefined, GOOGLE_OIDC_CLIENT_SECRET: undefined, SMTP_HOST: "smtp.example.com" };

    expect(() => parseConfig(validProductionEnv(relayOnly))).toThrow(/GOOGLE_OIDC_CLIENT_ID is required outside development/);
    expect(() => parseConfig(validProductionEnv({ ...relayOnly, MOAT8_SIGN_IN: "google" }))).toThrow(/GOOGLE_OIDC_CLIENT_ID/);
  });

  it("leaves the assistant role alone, which signs nobody in", () => {
    const env = {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://localhost/moat8",
      ASSISTANT_GRANT_KEY: "g".repeat(32),
      MOAT8_SIGN_IN: "email",
    };

    expect(() => parseConfig(env, ASSISTANT_ROLE_REQUIRED)).not.toThrow();
  });
});

describe("parseConfig — the relay's login", () => {
  it("refuses half of it in every environment — the request would answer 200 and nothing would arrive", () => {
    expect(() => parseConfig({ NODE_ENV: "development", SMTP_HOST: "localhost", SMTP_USER: "u" })).toThrow(
      /SMTP_USER and SMTP_PASSWORD are a pair/,
    );
    expect(parseConfig({ NODE_ENV: "development", SMTP_HOST: "localhost", SMTP_USER: "u", SMTP_PASSWORD: "p" }).smtp)
      .toMatchObject({ user: "u", password: "p" });
  });
});

describe("parseConfig — issuer signing keys", () => {
  const pair = generateKeyPairSync("ed25519");
  const privateJwk = pair.privateKey.export({ format: "jwk" });
  const signingKey = { ...privateJwk, kid: "issuer-1", alg: "EdDSA", use: "sig" };
  const otherKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const configurationError = new ConfigError(["OAUTH_JWKS: must be a JSON JWKS of usable private Ed25519 signing keys"]);

  it("rejects supplied malformed JWKS at boot with a nonsecret configuration error", () => {
    for (const env of [{}, validProductionEnv()]) {
      expect(() => parseConfig({ ...env, OAUTH_JWKS: "private-key-material-not-json" })).toThrow(
        configurationError,
      );
    }
  });

  it.each([
    ["empty string", ""],
    ["null", "null"],
    ["array", "[]"],
    ["missing keys", "{}"],
    ["non-array keys", '{"keys":{}}'],
    ["empty keys", '{"keys":[]}'],
    ["non-key entry", '{"keys":[null]}'],
    ["public-only key", JSON.stringify({ keys: [pair.publicKey.export({ format: "jwk" })] })],
    ["wrong curve", JSON.stringify({ keys: [generateKeyPairSync("x25519").privateKey.export({ format: "jwk" })] })],
    ["wrong algorithm", JSON.stringify({ keys: [{ ...signingKey, alg: "ES256" }] })],
    ["encryption use", JSON.stringify({ keys: [{ ...signingKey, use: "enc" }] })],
    ["verify-only operations", JSON.stringify({ keys: [{ ...signingKey, key_ops: ["verify"] }] })],
    ["invalid operations", JSON.stringify({ keys: [{ ...signingKey, key_ops: ["sign", null] }] })],
    ["empty kid", JSON.stringify({ keys: [{ ...signingKey, kid: "" }] })],
    ["invalid certificate chain", JSON.stringify({ keys: [{ ...signingKey, x5c: [] }] })],
    ["invalid private material", JSON.stringify({ keys: [{ ...signingKey, d: "secret-invalid-material" }] })],
    ["invalid public material", JSON.stringify({ keys: [{ ...signingKey, x: "invalid" }] })],
    ["mismatched private/public pair", JSON.stringify({ keys: [{ ...signingKey, x: otherKey.x }] })],
    ["duplicate kid", JSON.stringify({ keys: [signingKey, { ...otherKey, kid: signingKey.kid }] })],
    ["duplicate implicit kid", JSON.stringify({ keys: [privateJwk, privateJwk] })],
    ["invalid key beside valid key", JSON.stringify({ keys: [signingKey, { ...otherKey, d: "invalid" }] })],
  ])("rejects %s in development and production", (_name, value) => {
    for (const env of [{}, validProductionEnv()]) {
      expect(() => parseConfig({ ...env, OAUTH_JWKS: value })).toThrow(configurationError);
    }
  });

  it("accepts generated private Ed25519 keys and a rotation set without changing AppConfig's string", () => {
    for (const keys of [[privateJwk], [signingKey], [signingKey, { ...otherKey, kid: "issuer-2", key_ops: ["sign"] }]]) {
      const value = JSON.stringify({ keys });
      for (const env of [{}, validProductionEnv()]) {
        expect(parseConfig({ ...env, OAUTH_JWKS: value }).oauthJwks).toBe(value);
      }
    }
  });

  it("does not attach key material or crypto/parser errors to the startup diagnostic", () => {
    const value = JSON.stringify({ keys: [{ ...signingKey, d: "secret-invalid-material", kid: "secret-key-id" }] });
    let failure: unknown;
    try { parseConfig({ OAUTH_JWKS: value }); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ConfigError);
    const error = failure as ConfigError;
    expect(error.message).toBe(configurationError.message);
    expect(error.cause).toBeUndefined();
    for (const secret of [value, "secret-invalid-material", "secret-key-id", privateJwk.d!, privateJwk.x!]) {
      expect(error.stack).not.toContain(secret);
    }
  });
});

describe("parseConfig — session cookie invariant", () => {
  it("refuses a non-development boot whose cookie name is not __Host--prefixed", () => {
    const env = validProductionEnv({ SESSION_COOKIE_NAME: "session", SESSION_COOKIE_SECURE: "true" });

    expect(() => parseConfig(env)).toThrow(/__Host-/);
  });

  it("refuses a non-development boot whose cookie is not Secure", () => {
    const env = validProductionEnv({ SESSION_COOKIE_NAME: "__Host-session", SESSION_COOKIE_SECURE: "false" });

    expect(() => parseConfig(env)).toThrow(/Secure/);
  });

  it("defaults to a Secure, __Host--prefixed cookie outside development without an override", () => {
    const config = parseConfig(validProductionEnv());

    expect(config.sessionCookie).toEqual({ name: "__Host-session", secure: true });
  });

  it("derives the sign-in cookie from the session cookie, prefix and all", () => {
    // The `state`/`code_verifier` cookie gains `__Host-` too — the prototype's lacked it. Derived
    // rather than configured separately so it cannot drift away from the invariant.
    expect(parseConfig(validProductionEnv()).signInCookie).toEqual({ name: "__Host-session_signin", secure: true });
    expect(parseConfig({}).signInCookie).toEqual({ name: "session_signin", secure: false });
  });
});

describe("parseConfig — the Fathom client is optional, and a pair [fathom-connector spec §3.1]", () => {
  /** The catalog row a boot with this configuration would serve for Fathom. */
  const fathomRowOf = (env: Record<string, string | undefined>) => {
    const registry = new OauthClientRegistry({ config: parseConfig(env) } as ConfigService);
    return catalogEntryOf(fathomSource, {
      hasOauthClient: (key) => registry.find(key) !== undefined,
      publicOrigin: undefined,
    });
  };

  it("refuses to boot on one half of the Fathom, Jira, Microsoft or Notion pair, in production and in development", () => {
    for (const provider of ["FATHOM", "JIRA", "MICROSOFT", "NOTION"]) {
      for (const half of [{ [`${provider}_SOURCE_CLIENT_ID`]: "id" }, { [`${provider}_SOURCE_CLIENT_SECRET`]: "secret" }]) {
        expect(() => parseConfig(validProductionEnv(half))).toThrow(/OAuth client is configured as a pair/);
        expect(() => parseConfig(half)).toThrow(ConfigError);
      }
    }
  });

});

describe("parseConfig — the Jira client is optional, a pair, and holds retention to a day [spec Part 2 §4]", () => {
  const JIRA_PAIR = { JIRA_SOURCE_CLIENT_ID: "jira-id", JIRA_SOURCE_CLIENT_SECRET: "jira-secret" };
  const jiraRowOf = (env: Record<string, string | undefined>) => {
    const registry = new OauthClientRegistry({ config: parseConfig(env) } as ConfigService);
    return catalogEntryOf(defineJiraSource(), {
      hasOauthClient: (key) => registry.find(key) !== undefined,
      publicOrigin: undefined,
    });
  };

  it("refuses the pair beside a Delivery Buffer kept longer than 24 hours", () => {
    const twoDays = String(48 * 60 * 60 * 1000);
    expect(() => parseConfig(validProductionEnv({ ...JIRA_PAIR, DELIVERY_BUFFER_RETENTION_MS: twoDays }))).toThrow(
      /DELIVERY_BUFFER_RETENTION_MS/,
    );
    // The default is 24 hours, and exactly 24 hours is allowed; without the pair, 48 hours still is.
    expect(() => parseConfig(validProductionEnv(JIRA_PAIR))).not.toThrow();
    expect(() => parseConfig(validProductionEnv({ ...JIRA_PAIR, DELIVERY_BUFFER_RETENTION_MS: String(24 * 60 * 60 * 1000) }))).not.toThrow();
    expect(() => parseConfig(validProductionEnv({ DELIVERY_BUFFER_RETENTION_MS: twoDays }))).not.toThrow();
  });
});

describe("parseConfig — the Microsoft client is optional and a pair [Outlook Sources]", () => {
  it("MICROSOFT_SOURCE_CLIENT_ID without its secret is refused, and the other way round", () => {
    for (const half of [{ MICROSOFT_SOURCE_CLIENT_ID: "id" }, { MICROSOFT_SOURCE_CLIENT_SECRET: "secret" }]) {
      expect(() => parseConfig(validProductionEnv(half))).toThrow(/Microsoft OAuth client is configured as a pair/);
      expect(() => parseConfig(half)).toThrow(ConfigError);
    }
  });

  it("with neither, the config parses and both fields are undefined", () => {
    const config = parseConfig(validProductionEnv());

    expect(config.microsoftSourceClientId).toBeUndefined();
    expect(config.microsoftSourceClientSecret).toBeUndefined();
  });

  it("with the pair, both fields are set", () => {
    const config = parseConfig(
      validProductionEnv({ MICROSOFT_SOURCE_CLIENT_ID: "ms-id", MICROSOFT_SOURCE_CLIENT_SECRET: "ms-secret" }),
    );

    expect([config.microsoftSourceClientId, config.microsoftSourceClientSecret]).toEqual(["ms-id", "ms-secret"]);
  });
});

describe("parseConfig — the fake-issuer override is development-only", () => {
  it("refuses to boot outside development when GOOGLE_OIDC_ISSUER_URL is set", () => {
    // "Who signs the id_tokens that create Accounts here" is not a question an environment
    // variable gets to answer in a deployment. Refusing is louder than ignoring.
    const env = validProductionEnv({ GOOGLE_OIDC_ISSUER_URL: "https://issuer.attacker.example" });

    expect(() => parseConfig(env)).toThrow(/GOOGLE_OIDC_ISSUER_URL/);
  });
});

describe("parseConfig — the outbound address guard [postgres-connector spec §3.4]", () => {
  it("refuses to boot in production when OUTBOUND_GUARD_ALLOW is set, whatever its value", () => {
    // By presence, like FIXTURE_SOURCE_ENABLED: there is no off switch, and an allowlist a
    // production deploy tolerates is one edit from exempting our own network.
    for (const value of ["127.0.0.0/8", ""]) {
      expect(() => parseConfig(validProductionEnv({ OUTBOUND_GUARD_ALLOW: value }))).toThrow(/OUTBOUND_GUARD_ALLOW/);
    }
  });

  it("refuses a private resolver at boot, which would bring back the compose-name leak (§17 C28)", () => {
    // Docker's embedded DNS answers our own service names; public resolution exists to skip it.
    for (const value of ["127.0.0.11", "1.1.1.1,10.0.0.2", "fd00::53"]) {
      expect(() => parseConfig(validProductionEnv({ OUTBOUND_DNS_SERVERS: value })), value).toThrow(/OUTBOUND_DNS_SERVERS/);
      expect(() => parseConfig({ OUTBOUND_DNS_SERVERS: value }), value).toThrow(/OUTBOUND_DNS_SERVERS/);
    }
  });

  it("judges each resolver with OUTBOUND_GUARD_ALLOW applied, as the guard itself would", () => {
    const config = parseConfig({ OUTBOUND_GUARD_ALLOW: "127.0.0.0/8", OUTBOUND_DNS_SERVERS: "127.0.0.1" });

    expect(config.outboundGuard.dnsServers).toEqual(["127.0.0.1"]);
  });

});

describe("parseConfig — plain SMTP is development-only [D6]", () => {
  it("refuses to boot outside development when SMTP_PLAINTEXT is set, whatever its value", () => {
    // By presence, like FIXTURE_SOURCE_ENABLED: a deploy that tolerates `false` is one edit from
    // mailing sign-in links in the clear.
    expect(() => parseConfig(validProductionEnv({ SMTP_HOST: "relay.example", SMTP_PLAINTEXT: "false" }))).toThrow(
      /SMTP_PLAINTEXT/,
    );
    expect(() => parseConfig(validProductionEnv({ SMTP_HOST: "relay.example", SMTP_PLAINTEXT: "true" }))).toThrow(
      /SMTP_PLAINTEXT/,
    );
  });

  it("defaults to STARTTLS when unset", () => {
    expect(parseConfig({ SMTP_HOST: "localhost" }).smtp?.plaintext).toBe(false);
    expect(parseConfig(validProductionEnv({ SMTP_HOST: "relay.example" })).smtp?.plaintext).toBe(false);
  });
});

describe("parseConfig — re-auth window override", () => {
  it("refuses a window under 5 minutes or over 24 hours", () => {
    for (const ms of [4 * 60 * 1000, 25 * 60 * 60 * 1000]) {
      expect(() => parseConfig(validProductionEnv({ REAUTH_WINDOW_MS: String(ms) }))).toThrow(/REAUTH_WINDOW_MS/);
    }
  });
});

describe("parseConfig — PostHog", () => {

  it("outside development, accepts only an https PostHog origin", () => {
    const withHost = (host: string) => validProductionEnv({ POSTHOG_KEY: "phc_test", POSTHOG_HOST: host });
    expect(parseConfig(withHost("https://us.i.posthog.com/")).posthog?.host).toBe("https://us.i.posthog.com");
    for (const host of ["https://ph.example.com", "http://eu.i.posthog.com", "https://eu.i.posthog.com/ingest"]) {
      expect(() => parseConfig(withHost(host)), host).toThrow(/POSTHOG_HOST/);
    }
  });

});

describe("the assistant's internal role asks for its own three variables and no others", () => {
  const ROLE_ENV = {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://moat8_assistant:pw@postgres:5432/moat8",
    ASSISTANT_GRANT_KEY: "an-assistant-grant-key-of-32-chars!!",
  };

  it("boots in production on the database login and the grant key alone", () => {
    const config = parseConfig(ROLE_ENV, ASSISTANT_ROLE_REQUIRED);
    expect(config.databaseUrl).toBe(ROLE_ENV.DATABASE_URL);
    expect(config.assistantGrantKey).toBe(ROLE_ENV.ASSISTANT_GRANT_KEY);
    expect(config.credentialEncryptionKey).toBeUndefined();
    expect(config.sessionSecret).toBeUndefined();
  });

  it("refuses to boot without either of them", () => {
    for (const key of ["DATABASE_URL", "ASSISTANT_GRANT_KEY"] as const) {
      const { [key]: _dropped, ...rest } = ROLE_ENV;
      expect(() => parseConfig(rest, ASSISTANT_ROLE_REQUIRED), key).toThrow(ConfigError);
    }
  });

  it("is still the app's full list for every other entrypoint", () => {
    expect(() => parseConfig(ROLE_ENV)).toThrow(/SESSION_SECRET is required outside development/);
  });
});

