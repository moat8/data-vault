import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **ClickUp**.
 *
 * The person's own OAuth app, body client auth, like todoist — `oauthClient: { from: "connection" }`. `oauth2-access-only`: the token never expires and the app declares no scopes at all —
 * the grant is whichever workspace the person picks on consent. The
 * fork's own `ClickUpSource._get` writes `Authorization: Bearer`, which the runtime's signing
 * replaces in place.
 */
export const CLICKUP_SOURCE_TYPE = "clickup";
export const CLICKUP_API_HOST = "api.clickup.com";

/** ClickUp's `/user` answered no id — an empty identity would match every other one. */
export class ClickUpAccountUnidentifiable extends Error {
  constructor() {
    super("ClickUp's /user returned no id — a Connection cannot be identified");
    this.name = "ClickUpAccountUnidentifiable";
  }
}

export const CLICKUP: ExperimentalSourceRow = {
  sourceType: CLICKUP_SOURCE_TYPE,
  display: {
    name: "ClickUp",
    blurb: "Your ClickUp tasks and comments, saved as text files.",
    install: {
      heading: "Register an app with ClickUp",
      lede: "ClickUp issues OAuth apps from your own account, free — owners and admins only.",
      app_url: "https://app.clickup.com/settings/apps",
      steps: [
        {
          text: "Open your avatar → **Settings → Apps** and choose **Create new app**.",
          link: "Apps",
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "Paste the redirect URL shown below.",
          link: null,
          warning: null,
          note: { text: "ClickUp asks for no scopes: you pick the workspace on the consent screen instead.", copyable: null },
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
      missing_grants_repair: "ClickUp grants nothing to repair here: reconnect and choose the workspace again on the consent screen.",
      credential_label: "Client ID and client secret",
      credential_hint: "From Settings → Apps, after you create the app.",
      read_only_note: "Only reads. Nothing in ClickUp is changed.",
    },
  },
  authKind: {
    kind: "oauth2-access-only",
    authorizationEndpoint: "https://app.clickup.com/api",
    tokenEndpoint: `https://${CLICKUP_API_HOST}/api/v2/oauth/token`,
    scopes: [],
    oauthClient: { from: "connection" },
    // The app the person made is where they can remove it, at the same Settings → Apps page.
    permissionsUrl: "https://app.clickup.com/settings/apps",
    apiHosts: [CLICKUP_API_HOST],
  },
  cadence: "6h",
  // A task's prose is its `description`; a comment's is its own extracted `text_content`. `file` is
  // excluded: the fork yields a metadata stub for an attachment even with no download, and this
  // worker never downloads one.
  table: {
    kinds: ["workspace", "space", "folder", "list", "task", "subtask", "comment"],
    permalinkField: "web_url",
    bodyFields: { task: "description", comment: "text_content" },
  },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const userResponse = await session.http().send({ method: "GET", url: `https://${CLICKUP_API_HOST}/api/v2/user` });
    const user = userResponse.json<{ user?: { id?: unknown; username?: unknown } }>().user;
    const id = typeof user?.id === "string" || typeof user?.id === "number" ? String(user.id).trim() : "";
    if (id === "") throw new ClickUpAccountUnidentifiable();

    // The account label comes from a second call: `/user` names the person, not the workspace
    const teamResponse = await session.http().send({ method: "GET", url: `https://${CLICKUP_API_HOST}/api/v2/team` });
    const teams = teamResponse.json<{ teams?: readonly { name?: unknown }[] }>().teams ?? [];
    const teamName = teams.find((team): team is { name: string } => typeof team.name === "string" && team.name.trim() !== "");
    const username = typeof user?.username === "string" && user.username.trim() !== "" ? user.username.trim() : null;
    return { account: id, credentialOwner: null, accountName: teamName?.name.trim() ?? username };
  },
};
