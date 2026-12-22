import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Stripe**.
 *
 * A pasted API key, sent as `authorization: Bearer` — overriding the fork's own `StripeSource._get`,
 * which signs with HTTP Basic (`sk_key:`). Stripe accepts both for the same key, including a
 * restricted `rk_…` one. Daily, because Stripe's read allocation is
 * 500 reads per transaction over 30 days rather than a per-minute rate.
 *
 * Eleven kinds of record and almost no prose, so `bodyFields` is empty: every field a person would
 * want is already in the bullet list the shared Normalizer renders from the fork's own field walk.
 */
export const STRIPE_SOURCE_TYPE = "stripe";
export const STRIPE_API_HOST = "api.stripe.com";
export const STRIPE_ACCOUNT_URL = `https://${STRIPE_API_HOST}/v1/account`;

/** Stripe's `/v1/account` answered no `id` — a key cannot be scoped to no account. */
export class StripeAccountUnidentifiable extends Error {
  constructor() {
    super("Stripe's /v1/account returned no id — a Connection cannot be identified");
    this.name = "StripeAccountUnidentifiable";
  }
}

export const STRIPE: ExperimentalSourceRow = {
  sourceType: STRIPE_SOURCE_TYPE,
  display: {
    name: "Stripe",
    blurb: "Your Stripe balance, charges, customers and invoices, saved as files.",
    install: {
      heading: "Get your restricted key",
      lede: "Stripe issues restricted keys with exactly the read access this Source needs.",
      app_url: "https://dashboard.stripe.com/apikeys",
      steps: [
        {
          text: "Open **Developers → API keys** and choose **Create restricted key**.",
          link: "API keys",
          warning: null,
          note: { text: "Set every resource to **Read**, including Balance — the key is checked against it.", copyable: null },
          copyable: null,
        },
        { text: "Copy the key and paste it below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "Open the key in **Developers → API keys** and set the missing resource to Read, then connect again.",
      credential_label: "Restricted key",
      credential_hint: "From Developers → API keys → Create restricted key.",
      read_only_note: "Only reads. Nothing in Stripe is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [STRIPE_API_HOST] },
  cadence: "24h",
  table: {
    kinds: [
      "balance",
      "balancetransaction",
      "charge",
      "customer",
      "event",
      "invoice",
      "paymentintent",
      "paymentmethod",
      "payout",
      "refund",
      "subscription",
    ],
    permalinkField: "web_url",
    bodyFields: {},
  },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({
      method: "GET",
      url: STRIPE_ACCOUNT_URL,
      headers: { accept: "application/json" },
    });
    const account = response.json<{ id?: unknown; settings?: { dashboard?: { display_name?: unknown } } }>();
    const id = typeof account.id === "string" ? account.id.trim() : "";
    if (id === "") throw new StripeAccountUnidentifiable();
    const name = account.settings?.dashboard?.display_name;
    return { account: id, credentialOwner: null, accountName: typeof name === "string" && name.trim() !== "" ? name.trim() : null };
  },
};
