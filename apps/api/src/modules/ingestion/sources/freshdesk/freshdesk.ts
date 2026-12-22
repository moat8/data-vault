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
export const FRESHDESK: ExperimentalSourceRow = {
  sourceType: "freshdesk",
  display: {
    name: "Freshdesk",
    blurb: "Historical regular tickets, conversations, contacts, companies and solution articles. Attachments, spam, deleted and archive tickets are outside this view.",
    install: {
      heading: "Connect your Freshdesk",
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
          text: "Copy your API key from your profile.",
          link: null,
          warning: null,
          note: null,
          copyable: null
        }
      ],
      missing_grants_repair: "Restore the dedicated account read permissions and connect again.",
      credential_label: "API key",
      credential_hint: "Your own provider credentials.",
      read_only_note: "Only reads. Grant permissions are governed by your provider account and client."
    }
  },
  authKind: {
    kind: "apiKey",
    header: "authorization",
    encoding: {
      kind: "basic-key",
      password: "X"
    },
    personSuppliedOrigin: true,
    originHostSuffix: ".freshdesk.com",
    apiHosts: []
  },
  runtimeSigned: true,
  workerOrigin: {
    field: "domain",
    projection: "label"
  },
  cadence: "6h",
  budget: {
    $connection: {
      quota: "freshdesk",
      capacity: 3,
      refillPerMinute: 30,
      costPerCall: 3,
      maxInFlight: 1
    }
  },
  configSchema: z.strictObject({}),
  table: {
    kinds: ["ticket", "conversation", "contact", "company", "solutionarticle"],
    permalinkField: "web_url",
    safeText: true,
    bodyCandidates: {
      ticket: [
        {
          field: "description_text",
          media: "plain"
        },
        {
          field: "description",
          media: "html"
        }
      ],
      conversation: [
        {
          field: "body_text",
          media: "plain"
        },
        {
          field: "body",
          media: "html"
        }
      ],
      contact: [
        {
          field: "description",
          media: "plain"
        }
      ],
      company: [
        {
          field: "description",
          media: "plain"
        }
      ],
      solutionarticle: [
        {
          field: "description_text",
          media: "plain"
        },
        {
          field: "description",
          media: "html"
        }
      ]
    },
    fieldMedia: {
      description: "html",
      body: "html"
    }
  },
  providerAccount: async (session, tokenFields, config) => {
    const origin = session.origin;
    if (!origin) {
      throw new Error("the tenant origin is not sealed");
    }
    const data = (await session.http().send({
      method: "GET",
      url: `${origin}/api/v2/agents/me`
    })).json<{
      id?: unknown;
    }>();
    const owner = positiveId(data.id);
    return {
      account: origin,
      credentialOwner: owner,
      accountName: new URL(origin).host
    };
  }
};
