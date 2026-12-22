import { z } from "zod";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
import { ZOHO_OAUTH_REGIONS } from "./oauth-regions.js";
function positiveId(value: unknown): string {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("the provider returned an invalid principal");
  }
  const id = String(value ?? "");
  if (!/^[1-9]\d{0,127}$/.test(id)) {
    throw new Error("the provider returned no stable principal");
  }
  return id;
}
export const ZOHO_CRM: ExperimentalSourceRow = {
  sourceType: "zoho_crm",
  display: {
    name: "Zoho CRM",
    blurb: "Eight CRM modules from one selected data center and environment.",
    install: {
      heading: "Connect your Zoho CRM",
      lede: "Use a dedicated account with read access. This experimental full walk retains older files and does not delete provider data.",
      app_url: null,
      steps: [
        {
          text: "Select the exact data center and environment before authorization.",
          link: null,
          warning: null,
          note: null,
          copyable: null
        },
        {
          text: "Create your own confidential OAuth client, allow the displayed redirect URL and paste its client ID and secret.",
          link: null,
          warning: null,
          note: null,
          copyable: null
        }
      ],
      missing_grants_repair: "Restore the dedicated account read permissions and connect again.",
      credential_label: "OAuth client",
      credential_hint: "Your own provider credentials.",
      read_only_note: "Only reads. Grant permissions are governed by your provider account and client."
    }
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://accounts.zoho.com/oauth/v2/auth",
    tokenEndpoint: "https://accounts.zoho.com/oauth/v2/token",
    scopes: ["ZohoCRM.modules.accounts.READ", "ZohoCRM.modules.contacts.READ", "ZohoCRM.modules.deals.READ", "ZohoCRM.modules.leads.READ", "ZohoCRM.modules.products.READ", "ZohoCRM.modules.quotes.READ", "ZohoCRM.modules.salesorders.READ", "ZohoCRM.modules.invoices.READ", "ZohoCRM.users.READ", "ZohoCRM.org.READ"],
    oauthClient: { from: "connection" },
    tokenEndpointClientAuth: "body",
    permissionsUrl: null,
    apiHosts: [],
    scheme: "Zoho-oauthtoken",
    scopeSeparator: ",",
    tokenResponseOriginField: "api_domain",
    extraAuthorizeParameters: {
      access_type: "offline",
      prompt: "consent"
    },
    regionOrigins: ZOHO_OAUTH_REGIONS
  },
  runtimeSigned: true,
  workerOrigin: {
    field: "api_domain",
    projection: "origin"
  },
  cadence: "24h",
  budget: {
    $connection: {
      quota: "zoho_crm",
      capacity: 2,
      refillPerMinute: 10,
      costPerCall: 1,
      maxInFlight: 1
    }
  },
  configSchema: z.strictObject({
    region: z.enum(["us", "eu", "in", "au", "cn", "jp", "ca", "sa"]).meta({ title: "Data center" }),
    environment: z.enum(["production", "sandbox", "developer"]).meta({ title: "Environment" })
  }),
  table: {
    kinds: ["account", "contact", "deal", "lead", "product", "quote", "salesorder", "invoice"],
    permalinkField: "web_url",
    safeText: true,
    bodyCandidates: {
      account: [
        {
          field: "description",
          media: "plain"
        }
      ],
      contact: [
        {
          field: "description",
          media: "plain"
        }
      ],
      deal: [
        {
          field: "description",
          media: "plain"
        }
      ],
      lead: [
        {
          field: "description",
          media: "plain"
        }
      ],
      product: [
        {
          field: "description",
          media: "plain"
        }
      ],
      quote: [
        {
          field: "description",
          media: "plain"
        }
      ],
      salesorder: [
        {
          field: "description",
          media: "plain"
        }
      ],
      invoice: [
        {
          field: "description",
          media: "plain"
        }
      ]
    },
    fieldMedia: {}
  },
  providerAccount: async (session, tokenFields, config) => {
    const origin = session.origin;
    if (!origin) {
      throw new Error("the tenant origin is not sealed");
    }
    const region = config?.region, environment = config?.environment;
    if (typeof region !== "string" || typeof environment !== "string" || ZOHO_OAUTH_REGIONS[region]?.apiOrigins[environment] !== origin) {
      throw new Error("Zoho selection does not match the sealed origin");
    }
    const orgData = (await session.http().send({
      method: "GET",
      url: `${origin}/crm/v8/org`
    })).json<{
      org?: {
        id?: unknown;
        type?: unknown;
        company_name?: unknown;
      }[];
    }>();
    const org = orgData.org?.[0];
    if (!org || org.type !== environment) {
      throw new Error("Zoho organization environment does not match");
    }
    const account = positiveId(org.id);
    const userData = (await session.http().send({
      method: "GET",
      url: `${origin}/crm/v8/users?type=CurrentUser`
    })).json<{
      users?: {
        id?: unknown;
      }[];
    }>();
    return {
      account: `${region}:${environment}:${account}`,
      credentialOwner: positiveId(userData.users?.[0]?.id),
      accountName: typeof org.company_name === "string" ? org.company_name : null
    };
  }
};
