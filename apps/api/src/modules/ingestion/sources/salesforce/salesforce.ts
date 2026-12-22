import { z } from "zod";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";
export const SALESFORCE: ExperimentalSourceRow = {
  sourceType: "salesforce",
  display: {
    name: "Salesforce",
    blurb: "Accounts, Contacts and Opportunities from your Salesforce domain. Experimental; no live account verification.",
    install: {
      heading: "Connect your Salesforce",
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
          text: "Create an External Client App with API, refresh-token and identity scopes, authorization code/PKCE and a client secret. Use your exact My Domain address; instance movement requires a new Connection.",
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
    authorizationEndpoint: "/services/oauth2/authorize",
    tokenEndpoint: "/services/oauth2/token",
    scopes: ["api", "refresh_token", "id"],
    oauthClient: { from: "connection" },
    tokenEndpointClientAuth: "body",
    permissionsUrl: null,
    apiHosts: [],
    personSuppliedOrigin: true,
    originHostPattern: "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:--[a-z0-9-]+\\.sandbox)?\\.my\\.salesforce\\.com",
    tokenResponseOriginField: "instance_url",
    requiredInitialTokenFields: ["id"]
  },
  runtimeSigned: true,
  workerOrigin: {
    field: "instance_url",
    projection: "origin"
  },
  cadence: "24h",
  budget: {
    $connection: {
      quota: "salesforce",
      capacity: 2,
      refillPerMinute: 30,
      costPerCall: 1,
      maxInFlight: 1
    }
  },
  configSchema: z.strictObject({}),
  table: {
    kinds: ["account", "contact", "opportunity"],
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
      opportunity: [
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
    let expected: RegExpExecArray | null = null;
    if (tokenFields?.id !== undefined) {
      if (typeof tokenFields.id !== "string" || tokenFields.id.length > 2048) {
        throw new Error("Salesforce token identity is malformed");
      }
      let id: URL;
      try {
        id = new URL(tokenFields.id);
      }
      catch {
        throw new Error("Salesforce token identity is malformed");
      }
      const issuer = origin.includes(".sandbox.") ? "https://test.salesforce.com" : "https://login.salesforce.com";
      if (![origin, issuer].includes(id.origin) || id.username || id.password || id.search || id.hash || id.port) {
        throw new Error("Salesforce token identity is foreign");
      }
      expected = /^\/id\/(00D[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?)\/(005[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?)$/.exec(id.pathname);
      if (!expected) {
        throw new Error("Salesforce token identity path is malformed");
      }
    }
    const data = (await session.http().send({
      method: "GET",
      url: `${origin}/services/oauth2/userinfo`
    })).json<{
      organization_id?: unknown;
      user_id?: unknown;
    }>();
    const org = String(data.organization_id ?? ""), user = String(data.user_id ?? "");
    if (!/^00D[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(org) || !/^005[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(user) || expected && (expected[1] !== org || expected[2] !== user)) {
      throw new Error("Salesforce identity does not match the grant");
    }
    return {
      account: org,
      credentialOwner: user,
      accountName: new URL(origin).host
    };
  }
};
