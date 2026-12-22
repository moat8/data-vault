import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { VendoredEntityDump } from "../../vendored/vendored-entity.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Asana**.
 *
 * The person's own OAuth app, body client auth, like todoist — `oauthClient: { from: "connection" }`. `oauth2-refresh`: a 1 h access token and a refresh token
 * . The fork's own `AsanaSource._get` writes `Authorization: Bearer`,
 * which the runtime's signing replaces in place.
 */
export const ASANA_SOURCE_TYPE = "asana";
export const ASANA_API_HOST = "app.asana.com";

/** Asana's `/users/me` answered no `gid` — an empty identity would match every other one. */
export class AsanaAccountUnidentifiable extends Error {
  constructor() {
    super("Asana's /users/me returned no gid — a Connection cannot be identified");
    this.name = "AsanaAccountUnidentifiable";
  }
}

/** How much of a comment's text becomes its file name, the fork's own truncation length. */
const COMMENT_TITLE_LENGTH = 50;

/**
 * **A comment's title, since the fork's own is unusable** — `AsanaCommentEntity` marks its `author`
 * dict `is_name`, so the worker's flagged-field fallback (`populate_base_entity_fields_from_flags`)
 * would set `name` to Python's `str(dict)` of the comment's author, and that string would become the
 * file name. Every other kind here has its own `name` field straight from Asana's API and needs no
 * such override.
 */
function commentTitle(dump: VendoredEntityDump): string | undefined {
  const text = dump.text;
  if (typeof text !== "string" || text.trim() === "") return undefined;
  const trimmed = text.trim();
  return trimmed.length > COMMENT_TITLE_LENGTH ? `${trimmed.slice(0, COMMENT_TITLE_LENGTH)}...` : trimmed;
}

export const ASANA: ExperimentalSourceRow = {
  sourceType: ASANA_SOURCE_TYPE,
  display: {
    name: "Asana",
    blurb: "Your Asana projects, tasks and comments, saved as text files.",
    install: {
      heading: "Register an app with Asana",
      lede: "Asana issues OAuth apps from your own account, free.",
      app_url: "https://app.asana.com/0/my-apps",
      steps: [
        {
          text: "Open **My apps**, sign in and finish account setup if needed, then choose **New app**.",
          link: "My apps",
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "Enter an **App name** such as Moat8 Data Vault, leave **API app** selected, accept the **Asana API Terms**, then choose **Create**.",
          link: null,
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "On the **OAuth** tab, add the redirect URL shown below using **Add redirect URL**, paste the address and choose **Add**.",
          link: null,
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "Leave **Full permissions** off. Find each permission below separately and select **Read** for it, then choose **Save changes**.",
          link: null,
          warning: null,
          note: { text: "Search one scope at a time. Pasting the whole list into search returns no matching scopes.", copyable: null },
          copyable: "tasks:read projects:read stories:read users:read workspaces:read",
        },
        {
          text: "Open **Manage distribution** and keep **Specific workspaces** selected. If the workspace you want to connect is not listed, choose **Add workspace**, select it, then choose **Add**. Save any pending changes with **Save changes**.",
          link: null,
          warning: null,
          note: { text: "The workspace must be in this list before its members can authorize the app. You do not need to publish it in the App Directory.", copyable: null },
          copyable: null,
        },
        {
          text: "Return to **OAuth**, copy the **Client ID** and **Client secret** into the fields below, then choose **Continue**.",
          link: null,
          warning: null,
          note: { text: "A private app in your own workspace needs no review.", copyable: null },
          copyable: null,
        },
      ],
      missing_grants_repair: "Open the app's **OAuth** tab in **My apps** and add the missing scope, then connect again.",
      credential_label: "Client ID and client secret",
      credential_hint: "From the app's OAuth tab, after you create it.",
      read_only_note: "Only reads. Nothing in Asana is changed.",
    },
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: `https://${ASANA_API_HOST}/-/oauth_authorize`,
    tokenEndpoint: `https://${ASANA_API_HOST}/-/oauth_token`,
    scopes: ["tasks:read", "projects:read", "stories:read", "users:read", "workspaces:read"],
    oauthClient: { from: "connection" },
    // Asana's own apps live where they were created; deleting or editing one there is the revoke.
    permissionsUrl: "https://app.asana.com/0/my-apps",
    apiHosts: [ASANA_API_HOST],
  },
  cadence: "6h",
  // A task's prose is its `notes`; a comment (story)'s is its `text`.
  table: {
    permalinkField: "web_url",
    bodyFields: { task: "notes", comment: "text" },
    title: (dump, kind) => (kind === "comment" ? commentTitle(dump) : undefined),
  },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({ method: "GET", url: `https://${ASANA_API_HOST}/api/1.0/users/me` });
    const data = response.json<{ data?: { gid?: unknown; name?: unknown; email?: unknown } }>().data;
    const id = typeof data?.gid === "string" || typeof data?.gid === "number" ? String(data.gid).trim() : "";
    if (id === "") throw new AsanaAccountUnidentifiable();
    const name = [data?.name, data?.email].find((value): value is string => typeof value === "string" && value.trim() !== "");
    return { account: id, credentialOwner: null, accountName: name?.trim() ?? null };
  },
};
