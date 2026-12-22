import { z } from "zod";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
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
export const ZENDESK: ExperimentalSourceRow = {
  sourceType: "zendesk",
  display: {
    name: "Zendesk",
    blurb: "Tickets, paged comments, users and organizations. Attachment references remain metadata; attachment content is not downloaded.",
    install: {
      heading: "Connect your Zendesk",
      lede: "Use a dedicated account with read access. This experimental full walk retains older files and does not delete provider data.",
      app_url: null,
      steps: [
        {
          text: "Enter your hosted tenant address.",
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
    authorizationEndpoint: "/oauth/authorizations/new",
    tokenEndpoint: "/oauth/tokens",
    scopes: ["read"],
    oauthClient: { from: "connection" },
    tokenEndpointClientAuth: "body",
    permissionsUrl: null,
    apiHosts: [],
    personSuppliedOrigin: true,
    originHostSuffix: ".zendesk.com"
  },
  runtimeSigned: true,
  workerOrigin: {
    field: "subdomain",
    projection: "label"
  },
  cadence: "6h",
  budget: {
    $connection: {
      quota: "zendesk",
      capacity: 2,
      refillPerMinute: 30,
      costPerCall: 1,
      maxInFlight: 1
    }
  },
  configSchema: z.strictObject({ exclude_closed_tickets: z.boolean().default(false).meta({ title: "Exclude closed tickets" }) }),
  table: {
    kinds: ["ticket", "comment", "user", "organization"],
    permalinkField: "web_url",
    safeText: true,
    bodyCandidates: {
      ticket: [
        {
          field: "description",
          media: "plain"
        }
      ],
      comment: [
        {
          field: "body",
          media: "plain"
        },
        {
          field: "html_body",
          media: "html"
        }
      ],
      user: [
        {
          field: "details",
          media: "plain"
        }
      ],
      organization: [
        {
          field: "details",
          media: "plain"
        }
      ]
    },
    fieldMedia: { html_body: "html" }
  },
  providerAccount: async (session, tokenFields, config) => {
    const origin = session.origin;
    if (!origin) {
      throw new Error("the tenant origin is not sealed");
    }
    const data = (await session.http().send({
      method: "GET",
      url: `${origin}/api/v2/users/me.json`
    })).json<{
      user?: {
        id?: unknown;
        role?: unknown;
      };
    }>();
    if (!data.user || !["agent", "admin"].includes(String(data.user.role))) {
      throw new Error("Zendesk requires an authenticated agent or admin");
    }
    return {
      account: origin,
      credentialOwner: positiveId(data.user.id),
      accountName: new URL(origin).host
    };
  }
};
