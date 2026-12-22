import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Intercom**.
 *
 * The person's own OAuth app, body client auth, like todoist — `oauthClient: { from: "connection" }`. `oauth2-access-only`: the token never expires and the app declares no scope
 * parameter — permissions are checkboxes on the app itself. The
 * fork hard-codes `api.intercom.io`, so **this reads US workspaces only**; EU and AU workspaces
 * authorize and read at a different, regional host this build does not reach.
 */
export const INTERCOM_SOURCE_TYPE = "intercom";
export const INTERCOM_API_HOST = "api.intercom.io";

/** Intercom's `/me` answered no `app.id_code` — an empty identity would match every other one. */
export class IntercomAccountUnidentifiable extends Error {
  constructor() {
    super("Intercom's /me returned no app.id_code — a Connection cannot be identified");
    this.name = "IntercomAccountUnidentifiable";
  }
}

export const INTERCOM: ExperimentalSourceRow = {
  sourceType: INTERCOM_SOURCE_TYPE,
  display: {
    name: "Intercom",
    blurb: "Your Intercom conversations and tickets, saved as text files. US-hosted accounts only.",
    install: {
      heading: "Register an app with Intercom",
      lede: "Intercom issues OAuth apps from its Developer Hub, free.",
      app_url: "https://app.intercom.com/a/apps/_/developer-hub",
      steps: [
        {
          text: "Open **Developer Hub → New app**, then **Authentication → Use OAuth**.",
          link: "Developer Hub",
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "Paste the redirect URL shown below and turn on read access to conversations and tickets.",
          link: null,
          warning: { title: "US workspaces only", body: "This reads Intercom's US host. A workspace hosted in the EU or AU cannot be read here." },
          note: null,
          copyable: null,
        },
        {
          text: "Copy the **Client ID** and **Client Secret** and paste them below.",
          link: null,
          warning: null,
          note: null,
          copyable: null,
        },
      ],
      missing_grants_repair: "Open the app's **Authentication** page in the Developer Hub and turn on the missing permission, then connect again.",
      credential_label: "Client ID and client secret",
      credential_hint: "From the app's Authentication page, after you create it.",
      read_only_note: "Only reads. Nothing in Intercom is changed.",
    },
  },
  authKind: {
    kind: "oauth2-access-only",
    authorizationEndpoint: "https://app.intercom.com/oauth",
    tokenEndpoint: `https://${INTERCOM_API_HOST}/auth/eagle/token`,
    scopes: [],
    oauthClient: { from: "connection" },
    // The app the person made is where they can remove it, in the Developer Hub.
    permissionsUrl: "https://app.intercom.com/a/apps/_/developer-hub",
    apiHosts: [INTERCOM_API_HOST],
  },
  cadence: "6h",
  // A conversation's prose is its first message (`source_body`); a message's is its own `body`;
  // a ticket's is its `description`.
  table: { permalinkField: "web_url", bodyFields: { conversation: "source_body", conversationmessage: "body", ticket: "description" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({ method: "GET", url: `https://${INTERCOM_API_HOST}/me` });
    const me = response.json<{ app?: { id_code?: unknown; name?: unknown } }>();
    const id = typeof me.app?.id_code === "string" ? me.app.id_code.trim() : "";
    if (id === "") throw new IntercomAccountUnidentifiable();
    // The account is the workspace `/me` names it under, not the admin who happens to hold the
    // token — the same shape attio and coda name their organization/login, not the caller.
    const name = typeof me.app?.name === "string" && me.app.name.trim() !== "" ? me.app.name.trim() : null;
    return { account: id, credentialOwner: null, accountName: name };
  },
};
