import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **Todoist — the first experimental Source connected with the person's own OAuth app**.
 *
 * `oauth2-refresh`, not the fork's `ACCESS_ONLY`: apps registered now get one-hour access tokens and a
 * rotating refresh token, and every app here is new. The
 * client goes in the token request's body, and `data:read` is the whole grant. The fork's own
 * `TodoistSource._get` writes `Authorization: Bearer`, which the runtime's signing replaces in place.
 */
export const TODOIST_SOURCE_TYPE = "todoist";
export const TODOIST_API_HOST = "api.todoist.com";

/** Todoist's `/user` answered no `id` — an empty identity would match every other one. */
export class TodoistAccountUnidentifiable extends Error {
  constructor() {
    super("Todoist's /user returned no id — a Connection cannot be identified");
    this.name = "TodoistAccountUnidentifiable";
  }
}

export const TODOIST: ExperimentalSourceRow = {
  sourceType: TODOIST_SOURCE_TYPE,
  display: {
    name: "Todoist",
    blurb: "Your Todoist projects, tasks and comments, saved as text files.",
    // Steps from RnD's `connect-hints.js` `byocHint`, trimmed to
    // what the person does here: the redirect URL and the two fields are drawn by the connect
    // screen itself, from `oauth_redirect_uri` and the wire's own fields — this guide only says
    // where to go and what to bring back.
    install: {
      heading: "Register your own Todoist app",
      lede: "Todoist connects through an app you register yourself, not one of ours.",
      app_url: "https://app.todoist.com/app/settings/integrations/app-management",
      steps: [
        {
          text: "Open the Todoist App Management Console and create a new app.",
          link: "Todoist App Management Console",
          warning: null,
          note: null,
          copyable: null,
        },
        { text: "Set its redirect URL to the one shown below.", link: null, warning: null, note: null, copyable: null },
        { text: "Copy its client ID and client secret into the fields below.", link: null, warning: null, note: null, copyable: null },
      ],
      missing_grants_repair: "Register the app again with the data-read grant, then reconnect.",
      credential_label: "Client secret",
      credential_hint: "From the app you just registered.",
      read_only_note: "Only reads. Nothing in Todoist is changed.",
    },
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://app.todoist.com/oauth/authorize",
    tokenEndpoint: `https://${TODOIST_API_HOST}/oauth/access_token`,
    scopes: ["data:read"],
    oauthClient: { from: "connection" },
    // The person's own app is listed where they manage their integrations; we revoke nothing.
    permissionsUrl: "https://app.todoist.com/app/settings/integrations",
    apiHosts: [TODOIST_API_HOST],
  },
  cadence: "6h",
  // A task's prose is its description (its content is the title); a comment's is its content.
  table: { permalinkField: "web_url", bodyFields: { task: "description", comment: "content" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({ method: "GET", url: `https://${TODOIST_API_HOST}/api/v1/user` });
    const user = response.json<{ id?: unknown; full_name?: unknown; email?: unknown }>();
    const id = typeof user.id === "string" || typeof user.id === "number" ? String(user.id).trim() : "";
    if (id === "") throw new TodoistAccountUnidentifiable();
    const name = [user.full_name, user.email].find((value): value is string => typeof value === "string" && value.trim() !== "");
    return { account: id, credentialOwner: null, accountName: name?.trim() ?? null };
  },
};
