import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Coda**.
 *
 * A pasted API key, sent as `authorization: Bearer` — the header and scheme the fork's own
 * `CodaSource._get` writes. Coda's doc-listing endpoint is capped at 4 requests per 6 seconds per
 * user, tighter than every other Source's default lane, so this
 * Source reads in its own `{4, 40}` lane rather than the shared default.
 */
export const CODA_SOURCE_TYPE = "coda";
export const CODA_API_HOST = "coda.io";
export const CODA_WHOAMI_URL = `https://${CODA_API_HOST}/apis/v1/whoami`;

/** Coda's `/whoami` answered no `loginId` — a token cannot be scoped to no login. */
export class CodaAccountUnidentifiable extends Error {
  constructor() {
    super("Coda's /whoami returned no loginId — a Connection cannot be identified");
    this.name = "CodaAccountUnidentifiable";
  }
}

export const CODA: ExperimentalSourceRow = {
  sourceType: CODA_SOURCE_TYPE,
  display: {
    name: "Coda",
    blurb: "Your Coda docs, pages and tables, saved as files.",
    install: {
      heading: "Get your API token",
      lede: "Coda issues API tokens from your account settings.",
      app_url: "https://coda.io/account",
      steps: [
        {
          text: "Open **Account settings** and choose **Generate API token**.",
          link: "Account settings",
          warning: null,
          note: null,
          copyable: null,
        },
        { text: "Copy the token and paste it below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "A Coda token carries no permissions to grant. If Coda refuses it, generate a new one.",
      credential_label: "API token",
      credential_hint: "From coda.io/account → API settings.",
      read_only_note: "Only reads. Nothing in Coda is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [CODA_API_HOST] },
  // Coda's doc listing is limited to 4 requests per 6 seconds per user [research, surprise 11].
  lane: { capacity: 4, refillPerMinute: 40 },
  cadence: "6h",
  // A page's prose is its aggregated plain-text `content`; a doc, a table and a row are records.
  table: { kinds: ["doc", "page", "table", "row"], permalinkField: "web_url", bodyFields: { page: "content" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({
      method: "GET",
      url: CODA_WHOAMI_URL,
      headers: { accept: "application/json" },
    });
    const whoami = response.json<{ loginId?: unknown; name?: unknown }>();
    const id = typeof whoami.loginId === "string" ? whoami.loginId.trim() : "";
    if (id === "") throw new CodaAccountUnidentifiable();
    const name = typeof whoami.name === "string" && whoami.name.trim() !== "" ? whoami.name.trim() : null;
    return { account: id, credentialOwner: null, accountName: name };
  },
};
