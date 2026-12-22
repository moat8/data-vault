import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Attio**.
 *
 * A pasted API key, sent as `authorization: Bearer` — the header and scheme the fork's own
 * `AttioSource._headers` writes. `GET /v2/self` is the one identity call in the nineteen that answers
 * `200` for a dead token: `{active: false}`. Reading past that would
 * connect a Connection nothing can read, so it is refused here as a named failure.
 */
export const ATTIO_SOURCE_TYPE = "attio";
export const ATTIO_API_HOST = "api.attio.com";
export const ATTIO_SELF_URL = `https://${ATTIO_API_HOST}/v2/self`;

/** Attio's `/v2/self` answered `{active: false}` — a dead token identifies no workspace. */
export class AttioAccountInactive extends Error {
  constructor() {
    super("Attio's /v2/self answered active: false — this token has been revoked");
    this.name = "AttioAccountInactive";
  }
}

/** Attio's `/v2/self` answered no `workspace_id` — a token cannot be scoped to no workspace. */
export class AttioAccountUnidentifiable extends Error {
  constructor() {
    super("Attio's /v2/self returned no workspace_id — a Connection cannot be identified");
    this.name = "AttioAccountUnidentifiable";
  }
}

export const ATTIO: ExperimentalSourceRow = {
  sourceType: ATTIO_SOURCE_TYPE,
  display: {
    name: "Attio",
    blurb: "Your Attio objects, lists, records and notes, saved as files.",
    install: {
      heading: "Get your access token",
      lede: "Attio issues access tokens from its developer settings, with read access.",
      app_url: "https://app.attio.com/settings/developers",
      steps: [
        {
          text: "Open **Settings → Developers** and choose **New access token**.",
          link: "Developers",
          warning: null,
          note: { text: "Tick the read scopes for objects, lists, records and notes.", copyable: null },
          copyable: null,
        },
        { text: "Copy the token and paste it below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "Open the token in **Settings → Developers** and add the missing read scope, then connect again.",
      credential_label: "Access token",
      credential_hint: "From Settings → Developers → New access token.",
      read_only_note: "Only reads. Nothing in Attio is changed.",
    },
  },
  authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [ATTIO_API_HOST] },
  cadence: "6h",
  // A note's prose is its own `content`; an object, a list and a record are records.
  table: { kinds: ["object", "list", "record", "note"], permalinkField: "web_url", bodyFields: { note: "content" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({
      method: "GET",
      url: ATTIO_SELF_URL,
      headers: { accept: "application/json" },
    });
    const self = response.json<{ active?: unknown; workspace_id?: unknown; workspace_name?: unknown }>();
    if (self.active === false) throw new AttioAccountInactive();
    const id = typeof self.workspace_id === "string" ? self.workspace_id.trim() : "";
    if (id === "") throw new AttioAccountUnidentifiable();
    const name = typeof self.workspace_name === "string" && self.workspace_name.trim() !== "" ? self.workspace_name.trim() : null;
    return { account: id, credentialOwner: null, accountName: name };
  },
};
