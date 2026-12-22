import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Apollo**.
 *
 * A pasted API key, sent as `x-api-key` — no scheme, the header the fork's own `ApolloSource._headers`
 * writes. Apollo names no identity for a key — there is no `/me` —
 * so this follows tl;dv's pattern rather than attio/coda/slab/slite's: the account is the sha-256 of
 * the key itself (`session.accountFingerprint`), checked before one probe call,
 * `POST /accounts/search {per_page: 1}` — the fork's own `validate()` — which is the whole of what
 * the probe proves. A rotated key then counts as a different account. the same call tl;dv made.
 *
 * Apollo's Free plan shares 600 calls a day across the whole team, so this reads once a day rather
 * than every six hours, in its own `{4, 30}` lane. ⚠ Sequences and email activity need a
 * **master** key; without one Apollo answers those two endpoints `403` on their first page, and the
 * fork's own `generate_entities` catches that internally and moves on to the next collection — which
 * is exactly the *swallowed failure* `failures.py` exists to catch, since neither call is
 * declared a content call. So a non-master key does not quietly land a smaller Vault: the whole read
 * ends `forbidden`, and the guide says to use a master key rather than this Source pretending a
 * narrower key is enough.
 */
export const APOLLO_SOURCE_TYPE = "apollo";
export const APOLLO_API_HOST = "api.apollo.io";
export const APOLLO_ACCOUNTS_SEARCH_URL = `https://${APOLLO_API_HOST}/api/v1/accounts/search`;

/** The probe's session carried no usable credential fingerprint — see `TldvKeyUnfingerprintable`. */
export class ApolloKeyUnfingerprintable extends Error {
  constructor() {
    super(
      "the session probing an Apollo key carried no sha-256 of it — the Connection cannot be identified, and an " +
        "Apollo Vault path and its budget bucket are both keyed on that fingerprint",
    );
    this.name = "ApolloKeyUnfingerprintable";
  }
}

export const APOLLO: ExperimentalSourceRow = {
  sourceType: APOLLO_SOURCE_TYPE,
  display: {
    name: "Apollo",
    blurb: "Your Apollo accounts, contacts, sequences and email activity, saved as files.",
    // Apollo names nobody for a key: the account is the key's own fingerprint, so the connect form
    // asks the person for a name instead.
    accountNameless: true,
    install: {
      heading: "Get your API key",
      lede: "Apollo issues API keys from your team's settings.",
      app_url: "https://app.apollo.io/#/settings/integrations/api",
      steps: [
        {
          text: "Open **Settings → Integrations → API Keys** and create a key.",
          link: "Integrations",
          warning: null,
          note: {
            text: "Choose a master key. A narrower key can read accounts and contacts but not sequences or email activity, and this Source needs all four to work.",
            copyable: null,
          },
          copyable: null,
        },
        { text: "Copy the key and paste it below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "An Apollo key carries no permissions to grant. If Apollo refuses it, create a new master key.",
      credential_label: "API key",
      credential_hint: "From Settings → Integrations → API Keys.",
      read_only_note: "Only reads. Nothing in Apollo is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "x-api-key", apiHosts: [APOLLO_API_HOST] },
  // Apollo's Free plan shares 600 calls a day across the whole team [research, surprise 11].
  lane: { capacity: 4, refillPerMinute: 30 },
  cadence: "24h",
  // An email activity's prose is its own `body_text`; an account, a contact and a sequence are records.
  table: { kinds: ["account", "contact", "sequence", "emailactivity"], permalinkField: "web_url", bodyFields: { emailactivity: "body_text" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const account = session.accountFingerprint;
    if (account === undefined || !/^[0-9a-f]{64}$/.test(account)) throw new ApolloKeyUnfingerprintable();
    await session.http().send({
      method: "POST",
      url: APOLLO_ACCOUNTS_SEARCH_URL,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ per_page: 1, page: 1 }),
    });
    return { account, credentialOwner: null, accountName: null };
  },
};
