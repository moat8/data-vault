import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Slite**.
 *
 * A pasted API key, sent in Slite's own header — `x-slite-api-key`, no scheme — the one the fork's
 * `SliteSource._headers` writes. The one experimental Source so far
 * whose declared header is not `authorization`.
 */
export const SLITE_SOURCE_TYPE = "slite";
export const SLITE_API_HOST = "api.slite.com";
export const SLITE_ME_URL = `https://${SLITE_API_HOST}/v1/me`;

/** Slite's `/v1/me` answered no `organizationDomain` — a key cannot be scoped to no workspace. */
export class SliteAccountUnidentifiable extends Error {
  constructor() {
    super("Slite's /v1/me returned no organizationDomain — a Connection cannot be identified");
    this.name = "SliteAccountUnidentifiable";
  }
}

export const SLITE: ExperimentalSourceRow = {
  sourceType: SLITE_SOURCE_TYPE,
  display: {
    name: "Slite",
    blurb: "Your Slite notes, saved as text files.",
    install: {
      heading: "Get your API key",
      lede: "Slite gives every account an API key.",
      app_url: "https://slite.com/api",
      steps: [
        {
          text: "Open **Settings → API** and choose **Create key**.",
          link: "API",
          warning: null,
          note: { text: "Slite shows the key once — copy it before leaving the page.", copyable: null },
          copyable: null,
        },
        { text: "Paste the key below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "A Slite key carries no permissions to grant. If Slite refuses it, create a new key.",
      credential_label: "API key",
      credential_hint: "From Settings → API → Create key.",
      read_only_note: "Only reads. Nothing in Slite is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "x-slite-api-key", apiHosts: [SLITE_API_HOST] },
  cadence: "6h",
  table: { kinds: ["note"], permalinkField: "web_url", bodyFields: { note: "content" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({
      method: "GET",
      url: SLITE_ME_URL,
      headers: { accept: "application/json" },
    });
    const me = response.json<{ organizationDomain?: unknown; organizationName?: unknown; email?: unknown }>();
    const id = typeof me.organizationDomain === "string" ? me.organizationDomain.trim() : "";
    if (id === "") throw new SliteAccountUnidentifiable();
    const name = [me.organizationName, me.email].find((value): value is string => typeof value === "string" && value.trim() !== "");
    return { account: id, credentialOwner: null, accountName: name?.trim() ?? null };
  },
};
