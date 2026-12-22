import { Logger } from "@nestjs/common";
import { z } from "zod";
import type { ProviderAccount, TokenResponseFields } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Document360 — the one experimental Source with a config field**.
 *
 * A pasted API token, sent as `api_token` with no scheme — the header the fork's own
 * `Document360Source._get` already writes, so the runtime's signing replaces it in place rather than
 * adding a second copy. The fork's default host is EU/global; a person on the US or
 * Canada tenant picks the region on the connect form, which is `base_url` — named exactly as the
 * fork's `Document360Config.base_url` field, so it crosses the worker's config wire unchanged and
 * needs no adapter.
 *
 * Document360 has no `/me`: identity is the pasted key's own fingerprint, proved by one
 * `GET /v2/ProjectVersions` call — tl;dv's and Apollo's shape (`accountFingerprint` plus a probe).
 *
 * The probe reads the region straight off the Connection's own config — `providerAccount`'s third
 * argument [`source-plugin.ts`] — so it asks the *same* host the read is about to use, rather than
 * guessing. Every path that calls it threads that config through (`provider-account-probe.ts`'s
 * callers all hold one), so `document360HostOf`'s fallback to the default host is not expected to
 * fire in production; it exists so a config-less caller is a logged surprise rather than an
 * unexplained request to the wrong tenant.
 */
export const DOCUMENT360_SOURCE_TYPE = "document360";

/** All three, in the fork's own order (EU/global default, then US, then Canada). */
const DOCUMENT360_HOSTS = ["apihub.document360.io", "apihub.us.document360.io", "apihub.ca.document360.io"] as const;

/** The same three, as the full URL `Document360Config.base_url` expects. */
const DOCUMENT360_BASE_URLS = [
  "https://apihub.document360.io",
  "https://apihub.us.document360.io",
  "https://apihub.ca.document360.io",
] as const;

/**
 * **The one non-empty experimental config schema**. Named `base_url`, not `region`: the
 * value crosses to the worker verbatim and is validated there against the fork's own
 * `Document360Config`, so there is nothing here to translate.
 */
export const document360ConfigSchema = z.object({
  base_url: z
    .enum(DOCUMENT360_BASE_URLS)
    .default(DOCUMENT360_BASE_URLS[0])
    .meta({ title: "Region" })
    .describe("Where your Document360 knowledge base is hosted: EU/global, US, or Canada."),
});

/** The pasted key's session carries no usable fingerprint — see `SourceSession.accountFingerprint`. */
export class Document360KeyUnfingerprintable extends Error {
  constructor() {
    super(
      "the Document360 probe session carries no usable key fingerprint — a Connection cannot be identified",
    );
    this.name = "Document360KeyUnfingerprintable";
  }
}

const logger = new Logger("Document360");

/**
 * **The bare host to probe** — `config.base_url`'s, or the default's when a caller genuinely has
 * none. `document360ConfigSchema`'s own `z.enum` already refuses anything but the three
 * declared URLs before a Connection's row is ever written, so a config that reaches here at all
 * either names one of them or is missing the field entirely (an old row, or a caller this file does
 * not yet know about) — never a fourth, malformed value.
 */
function document360HostOf(config: Record<string, unknown> | undefined): string {
  const baseUrl = config?.["base_url"];
  if (typeof baseUrl === "string" && DOCUMENT360_BASE_URLS.includes(baseUrl as (typeof DOCUMENT360_BASE_URLS)[number])) {
    return new URL(baseUrl).host;
  }
  // ⚠ Every path `provider-account-probe.ts` is called from threads the Connection's own config
  // through — the just-parsed body on create, the stored row on reconnect and on every re-probe — so
  // reaching here is a caller this file does not know about, not an ordinary Connection. Reported
  // rather than thrown: probing the default host is still a fair guess, and refusing outright would
  // turn a platform gap into a person's broken connect.
  logger.warn(
    "the Document360 identity probe ran with no usable base_url in the Connection's config — probing the " +
      `default (EU/global) host (${DOCUMENT360_HOSTS[0]}) instead of the region the Connection may have picked`,
  );
  return DOCUMENT360_HOSTS[0];
}

export const DOCUMENT360: ExperimentalSourceRow = {
  sourceType: DOCUMENT360_SOURCE_TYPE,
  display: {
    name: "Document360",
    blurb: "Your Document360 project versions, categories and articles, saved as text files.",
    // Document360 has no `/me`: the account is the pasted key's own fingerprint and nothing at the
    // provider names it, so the connect screen asks the person for a name [tl;dv's own reasoning].
    accountNameless: true,
    install: {
      heading: "Get your API token",
      lede: "Document360 issues API tokens from the knowledge base portal (Business and Enterprise plans).",
      app_url: "https://portal.document360.io/",
      steps: [
        {
          text: "Open **Settings → Knowledge base portal → API tokens** and create a token with **GET** access.",
          link: "Settings",
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "Copy the token and paste it below, and pick the region your knowledge base is hosted in.",
          link: null,
          warning: null,
          note: null,
          copyable: null,
        },
      ],
      missing_grants_repair:
        "A Document360 token with GET access carries everything a read needs. If Document360 refuses it, copy the token again.",
      credential_label: "API token",
      credential_hint: "From Settings → Knowledge base portal → API tokens.",
      read_only_note: "Only reads. Nothing in Document360 is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "api_token", apiHosts: DOCUMENT360_HOSTS },
  cadence: "6h",
  // A category and a project version have no prose of their own; an article's is the fork's `content`.
  table: { permalinkField: "web_url", bodyFields: { article: "content" } },
  configSchema: document360ConfigSchema,
  providerAccount: async (
    session: SourceSession,
    _tokenFields?: TokenResponseFields,
    config?: Record<string, unknown>,
  ): Promise<ProviderAccount> => {
    const account = session.accountFingerprint;
    if (account === undefined || !/^[0-9a-f]{64}$/.test(account)) throw new Document360KeyUnfingerprintable();
    const host = document360HostOf(config);
    await session.http().send({ method: "GET", url: `https://${host}/v2/ProjectVersions` });
    return { account, credentialOwner: null, accountName: null };
  },
};
