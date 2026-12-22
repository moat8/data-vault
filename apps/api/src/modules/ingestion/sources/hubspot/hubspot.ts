import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **HubSpot**.
 *
 * The person's own OAuth app, body client auth, like todoist — `oauthClient: { from: "connection" }`. `oauth2-refresh`: a 30 min access token and a refresh token
 * . The fork's own `HubspotSource._get` writes
 * `Authorization: Bearer`, which the runtime's signing replaces in place.
 *
 * ⚠ **The app cannot live in an ordinary HubSpot account.** A public app — the only kind that can do
 * OAuth at all, private apps only mint static tokens — is created in a separate, free *developer*
 * account, then installed into the person's own CRM portal. The install guide below says so before the redirect URL, not after.
 */
export const HUBSPOT_SOURCE_TYPE = "hubspot";
export const HUBSPOT_API_HOST = "api.hubapi.com";

/** HubSpot's `/integrations/v1/me` answered no `portalId` — a token cannot be scoped to no portal. */
export class HubspotAccountUnidentifiable extends Error {
  constructor() {
    super("HubSpot's /integrations/v1/me returned no portalId — a Connection cannot be identified");
    this.name = "HubspotAccountUnidentifiable";
  }
}

export const HUBSPOT: ExperimentalSourceRow = {
  sourceType: HUBSPOT_SOURCE_TYPE,
  display: {
    name: "HubSpot",
    blurb: "Your HubSpot contacts, companies, deals and tickets, saved as files.",
    install: {
      heading: "Register an app with HubSpot",
      lede: "HubSpot only does OAuth from a public app, made in a separate, free developer account — not the one you run your CRM from.",
      app_url: "https://developers.hubspot.com/get-started",
      steps: [
        {
          text: "Create a free **developer account** if you don't have one, then **Apps → Create app**, and leave the app **public** and **unlisted**.",
          link: "developer account",
          warning: { title: "Not your CRM login", body: "A private app made inside your ordinary HubSpot account cannot do OAuth at all — only a public, unlisted app made in a developer account can." },
          note: null,
          copyable: null,
        },
        {
          text: "On the **Auth** tab, paste the redirect URL shown below and add these scopes.",
          link: null,
          warning: null,
          note: null,
          copyable: "crm.objects.contacts.read crm.objects.companies.read crm.objects.deals.read tickets oauth",
        },
        {
          text: "Copy the **Client ID** and **Client Secret**, then install the app into your own portal and paste them below.",
          link: null,
          warning: null,
          note: { text: "Installing an app into your own portal needs no review.", copyable: null },
          copyable: null,
        },
      ],
      missing_grants_repair: "Open the app's **Auth** tab in the developer account and add the missing scope, then connect again.",
      credential_label: "Client ID and client secret",
      credential_hint: "From the app's Auth tab, after you create it.",
      read_only_note: "Only reads. Nothing in HubSpot is changed.",
    },
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://app.hubspot.com/oauth/authorize",
    tokenEndpoint: `https://${HUBSPOT_API_HOST}/oauth/v3/token`,
    scopes: ["crm.objects.contacts.read", "crm.objects.companies.read", "crm.objects.deals.read", "tickets", "oauth"],
    oauthClient: { from: "connection" },
    // The app lives in the developer account the person made it in; removing it there is the revoke.
    permissionsUrl: "https://developers.hubspot.com/get-started",
    apiHosts: [HUBSPOT_API_HOST],
  },
  cadence: "6h",
  // Contacts, companies and deals are records with no single prose field; a ticket's is `content`.
  table: { permalinkField: "web_url", bodyFields: { ticket: "content" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({ method: "GET", url: `https://${HUBSPOT_API_HOST}/integrations/v1/me` });
    const me = response.json<{ portalId?: unknown }>();
    const id = typeof me.portalId === "string" || typeof me.portalId === "number" ? String(me.portalId).trim() : "";
    if (id === "") throw new HubspotAccountUnidentifiable();
    return { account: id, credentialOwner: null, accountName: null };
  },
};
