import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Slab**.
 *
 * A pasted API key, sent as `authorization: Bearer` — the header and scheme the fork's own
 * `SlabSource._post` writes. Slab confirms this header only through secondary sources (its own docs
 * name no format); the fork's is what actually runs.
 * A Slab key needs a Business or Enterprise plan, which the blurb says up front.
 */
export const SLAB_SOURCE_TYPE = "slab";
export const SLAB_API_HOST = "api.slab.com";
export const SLAB_GRAPHQL_URL = `https://${SLAB_API_HOST}/v1/graphql`;

/** Slab's `organization` query answered nothing — a key cannot be scoped to no organization. */
export class SlabAccountUnidentifiable extends Error {
  constructor() {
    super("Slab's organization query returned no organization — a Connection cannot be identified");
    this.name = "SlabAccountUnidentifiable";
  }
}

export const SLAB: ExperimentalSourceRow = {
  sourceType: SLAB_SOURCE_TYPE,
  display: {
    name: "Slab",
    blurb: "Your Slab topics, posts and comments, saved as text files. Needs a Business plan.",
    install: {
      heading: "Get your API key",
      lede: "Slab issues API tokens to Business and Enterprise plans only.",
      app_url: "https://app.slab.com/settings/developer",
      steps: [
        {
          text: "Open **Settings → Developer** and choose **API tokens**.",
          link: "Developer",
          warning: null,
          note: null,
          copyable: null,
        },
        { text: "Create a token and paste it below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "A Slab token carries no permissions to grant. If Slab refuses it, copy the token again.",
      credential_label: "API token",
      credential_hint: "From Settings → Developer → API tokens.",
      read_only_note: "Only reads. Nothing in Slab is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [SLAB_API_HOST] },
  cadence: "6h",
  // A post's prose is the fork's plain-text `content`; a comment's is its own `content`.
  table: { kinds: ["topic", "post", "comment"], permalinkField: "web_url", bodyFields: { post: "content", comment: "content" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({
      method: "POST",
      url: SLAB_GRAPHQL_URL,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "query { organization { id name host } }" }),
    });
    const organization = response.json<{ data?: { organization?: { id?: unknown; name?: unknown } | null } }>().data?.organization;
    const id = typeof organization?.id === "string" ? organization.id.trim() : "";
    if (id === "") throw new SlabAccountUnidentifiable();
    return { account: id, credentialOwner: null, accountName: nonEmpty(organization?.name) };
  },
};

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
