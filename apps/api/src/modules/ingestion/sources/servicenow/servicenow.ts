import { z } from "zod";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
export const SERVICENOW: ExperimentalSourceRow = {
  sourceType: "servicenow",
  display: {
    name: "ServiceNow",
    blurb: "Five Table API collections. Offset walks during concurrent changes are not snapshots.",
    install: {
      heading: "Connect your ServiceNow",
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
          text: "Create a private OAuth Application Registry client with useraccount scope and authorization code. Use a dedicated account restricted by read-only Table API ACLs for the five retained tables. Password/ROPC grants are not used; expired grants require a new Connection.",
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
    },
    repairable: false
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "/oauth_auth.do",
    tokenEndpoint: "/oauth_token.do",
    scopes: ["useraccount"],
    oauthClient: { from: "connection" },
    tokenEndpointClientAuth: "body",
    permissionsUrl: null,
    apiHosts: [],
    personSuppliedOrigin: true,
    originHostSuffix: ".service-now.com"
  },
  runtimeSigned: true,
  workerOrigin: {
    field: "base_url",
    projection: "origin"
  },
  cadence: "6h",
  budget: {
    $connection: {
      quota: "servicenow",
      capacity: 2,
      refillPerMinute: 10,
      costPerCall: 1,
      maxInFlight: 1
    }
  },
  configSchema: z.strictObject({}),
  table: {
    kinds: ["incident", "knowledgearticle", "changerequest", "problem", "catalogitem"],
    permalinkField: "web_url",
    safeText: true,
    bodyCandidates: {
      incident: [
        {
          field: "description",
          media: "plain"
        }
      ],
      knowledgearticle: [
        {
          field: "text",
          media: "html"
        }
      ],
      changerequest: [
        {
          field: "description",
          media: "plain"
        }
      ],
      problem: [
        {
          field: "description",
          media: "plain"
        }
      ],
      catalogitem: [
        {
          field: "description",
          media: "html"
        }
      ]
    },
    fieldMedia: { text: "html" }
  },
  providerAccount: async (session, tokenFields, config) => {
    const origin = session.origin;
    if (!origin) {
      throw new Error("the tenant origin is not sealed");
    }
    const data = (await session.http().send({
      method: "GET",
      url: `${origin}/api/now/table/incident?sysparm_limit=1&sysparm_fields=sys_id`
    })).json<{
      result?: unknown;
    }>();
    if (!Array.isArray(data.result) || data.result.length > 1) {
      throw new Error("ServiceNow did not prove bounded Table API access");
    }
    return {
      account: origin,
      credentialOwner: null,
      accountName: new URL(origin).host
    };
  }
};
