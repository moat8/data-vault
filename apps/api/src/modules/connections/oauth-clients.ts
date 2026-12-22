import { Injectable } from "@nestjs/common";
import type { AppConfig } from "../../platform/config/config.schema.js";
import { ConfigService } from "../../platform/config/config.service.js";

/**
 * **Which OAuth client authenticates against which provider**.
 *
 * The split this file exists to hold: *the client is **ours** and belongs in configuration; the name
 * of which client a provider needs is provider configuration and belongs in the plugin.* A plugin
 * declares `oauthClient: { from: "config", key: "google" }`; this resolves that key against `AppConfig`, and nothing in
 * between knows both halves. Jira, Notion and Metabase each add a key and a config pair, and **none
 * adds a code path** — which is the property that makes the connect flow one flow.
 *
 * ⚠ **tl;dv adds neither, and it is the counter-example worth keeping**: it is `apiKey`, so it has no client to resolve and no pair to configure, and it is
 * therefore `available: true` in every environment from its first deploy. A Source reaches this file
 * only by declaring an `oauthClient` from config.
 *
 * ⚠ **That claim used to be false as written, and this file is where it was false.** `find` opened
 * with `if (key !== GOOGLE_OAUTH_CLIENT_KEY) return undefined;`, so a second provider was a branch
 * in a method — the one thing the sentence above promises it is not. The mapping is now
 * {@link OAUTH_CLIENT_CONFIG_KEYS}, a table: a provider is a **row**, naming which pair of
 * `AppConfig` fields holds its client, and `find` reads the table rather than the provider. Adding
 * Notion is one row here and two variables in `platform/config`; the method does not move.
 *
 * `test/oauth-client-registry.test.ts` holds that: it drives `find` from the table's own keys, so a
 * row added without a resolvable pair fails, and it reads this file's source to assert `find` names
 * no provider.
 *
 * It lives in `modules/connections/` rather than in `modules/ingestion/` because custody is this
 * module's: the client secret is a secret we hold, in the same sense a Source credential
 * is, and `IngestionModule` already imports this one — the reverse would be a cycle.
 *
 * ## Why the key is `google` and not `google_drive`
 *
 * One client for all three Google Sources. The two things a second client could have
 * bought are both scoped to the Cloud **project** — verification is granted per project's registered
 * scope set, and revocation is project-wide — so three clients in one project revoke each other
 * exactly as one does, and three projects would mean three verifications.
 *
 * ## An unconfigured client is a catalog fact, not an exception
 *
 * `find` answers `undefined` and `GET /api/dashboard/catalog` turns that into `available: false` with
 * `unavailable_reason: "not_configured"`. For Google it can only happen in a development
 * boot, because `platform/config` requires that pair outside development; Fathom's pair is optional
 * everywhere, so a deploy without it shows Fathom as not configured.
 * `require` exists for the flow, which has already passed the catalog's check and for which a
 * missing client is a bug rather than a state.
 */

/** One configured OAuth client. Both halves or neither — a client id with no secret cannot exchange. */
/** What a token endpoint is authenticated with — ours from config, or a person's own. */
export interface OauthClientPair {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface OauthClient extends OauthClientPair {
  readonly key: string;
}

/** The key every Google Source declares. Named here so a typo in a plugin is a lookup miss, not a bug. */
export const GOOGLE_OAUTH_CLIENT_KEY = "google";

/**
 * The key the Fathom Source declares. ⚠ Unlike Google's pair, `FATHOM_SOURCE_*` is **optional in
 * every environment**, so `find` answering `undefined` for it is a state
 * a production deploy can be in: Fathom is then listed as `not_configured`.
 */
export const FATHOM_OAUTH_CLIENT_KEY = "fathom";

/** The one Moat8 Entra app both Outlook Sources (mail and calendar) share. */
export const MICROSOFT_OAUTH_CLIENT_KEY = "microsoft";

/** Which pair of `AppConfig` fields holds one provider's client. Both halves or neither. */
interface OauthClientConfigKeys {
  readonly id: keyof AppConfig;
  readonly secret: keyof AppConfig;
}

/**
 * **The table, and it is the only thing in this file that names a provider**.
 *
 * One row per key a plugin may declare. A row is data: it says *where this provider's client lives
 * in configuration* and nothing about how a client is resolved, which is `find`'s single body below.
 * `GOOGLE_SOURCE_*` is keyed by **provider** and not by Source, which is what lets all
 * three Google plugins share this one row.
 */
export const OAUTH_CLIENT_CONFIG_KEYS: Readonly<Record<string, OauthClientConfigKeys>> = {
  [GOOGLE_OAUTH_CLIENT_KEY]: { id: "googleSourceClientId", secret: "googleSourceClientSecret" },
  [FATHOM_OAUTH_CLIENT_KEY]: { id: "fathomSourceClientId", secret: "fathomSourceClientSecret" },
  // Jira's own Atlassian app.
  jira: { id: "jiraSourceClientId", secret: "jiraSourceClientSecret" },
  // Confluence's own Atlassian app — not Jira's: Atlassian keeps one grant per app and account.
  confluence: { id: "confluenceSourceClientId", secret: "confluenceSourceClientSecret" },
  [MICROSOFT_OAUTH_CLIENT_KEY]: { id: "microsoftSourceClientId", secret: "microsoftSourceClientSecret" },
  // Notion's own public integration.
  notion: { id: "notionSourceClientId", secret: "notionSourceClientSecret" },
};

export class NoSuchOauthClient extends Error {
  constructor(key: string) {
    super(
      `no OAuth client is configured under ${JSON.stringify(key)} — a Source declaring that key cannot be ` +
        "connected; configure the Google Source client credentials",
    );
    this.name = "NoSuchOauthClient";
  }
}

@Injectable()
export class OauthClientRegistry {
  readonly #config: ConfigService;

  constructor(config: ConfigService) {
    this.#config = config;
  }

  /**
   * The client for a key, or `undefined`.
   *
   * Read from `ConfigService` on every call rather than assembled once in the constructor, for the
   * reason `AesGcmCredentialCipher` derives its key lazily: all four entrypoints share one module
   * graph and `/health` must answer with nothing configured, so a component that demanded a secret
   * at construction would move a development boot's missing variable to boot time.
   */
  find(key: string): OauthClient | undefined {
    const where = OAUTH_CLIENT_CONFIG_KEYS[key];
    if (!where) return undefined;
    const config = this.#config.config;
    const clientId = config[where.id];
    const clientSecret = config[where.secret];
    // Both halves or neither, and both have to be non-empty strings: `AppConfig` types these as
    // `string | undefined`, and a row pointing at a field of some other type is a mistake this
    // catches as *not configured* rather than by handing a number to a token endpoint.
    if (typeof clientId !== "string" || typeof clientSecret !== "string") return undefined;
    if (clientId === "" || clientSecret === "") return undefined;
    return { key, clientId, clientSecret };
  }

  /** The flow's door. Throws, because reaching here past `GET /api/dashboard/catalog`'s check is our bug. */
  require(key: string): OauthClient {
    const client = this.find(key);
    if (!client) throw new NoSuchOauthClient(key);
    return client;
  }
}
