import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { ExperimentalSourceRow } from "../../vendored/experimental-source.js";

/**
 * **monday**.
 *
 * The person's own OAuth app, on monday's **new OAuth 2.1 endpoint**
 * (`auth.monday.com/oauth_ms/oauth/token`) rather than the legacy `oauth2/token` — the legacy one
 * issues non-expiring tokens with no PKCE, and every BYOC app here is new
 * . PKCE is sent on every OAuth exchange regardless of
 * declaration [`oauth-flow.service.ts`], and the client goes in the token request's body, the
 * platform's default. Its refresh token rotates, carried by `credential-renewal.ts`'s ordinary write.
 *
 * The fork's `MondaySource._graphql_query` writes `Authorization: <token>` with no `Bearer` prefix —
 * a legacy personal-token habit — but the runtime's signing replaces the header in place with
 * `Bearer`, which monday's OAuth token endpoint accepts [research, surprise 2]. The fork is
 * **truncated by design**: the first 100 boards (`limit: 100`, no paging) and the first 500 items
 * per board (`items_page(limit: 500)`, no cursor) [`monday.py`]. A large account comes out short; the
 * blurb says so and no-delete makes the short read safe.
 */
export const MONDAY_SOURCE_TYPE = "monday";
export const MONDAY_API_HOST = "api.monday.com";
export const MONDAY_GRAPHQL_URL = `https://${MONDAY_API_HOST}/v2`;

/**
 * ⚠ **Identified by the account, not by the person who authorized it** — `me.id` names the viewer,
 * but every board a read lands is the *account's*, so a second colleague pasting their own client
 * for the same monday account must meet `already_connected` rather than mint a sibling Connection
 * over the same boards. The identity query still asks for `me.id` and `me.name` (unused below) because
 * they ride the same request as `account`; nothing here folds either into the id or the name.
 *
 * monday's identity query answered no account id — a token cannot be scoped to no account.
 */
export class MondayAccountUnidentifiable extends Error {
  constructor() {
    super("monday's identity query returned no account id — a Connection cannot be identified");
    this.name = "MondayAccountUnidentifiable";
  }
}

export const MONDAY: ExperimentalSourceRow = {
  sourceType: MONDAY_SOURCE_TYPE,
  display: {
    name: "monday",
    blurb: "Your monday boards, items and updates, saved as files — the first hundred boards, five hundred items each.",
    // Facts from the prototype's `connect-hints.js`
    // `byocHint`, trimmed to the scopes this Source actually asks for above — the prototype's own
    // list names four more (docs, assets, tags, teams) that nothing here reads.
    install: {
      heading: "Register your own monday app",
      lede: "monday connects through an app you create yourself, not one of ours.",
      app_url: "https://monday.com/developers/apps",
      steps: [
        {
          text: "Open the monday Developer Center and create an app.",
          link: "monday Developer Center",
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "On the app's OAuth tab, set the redirect URL to the one shown below and add these scopes.",
          link: null,
          warning: null,
          note: null,
          copyable: "me:read account:read boards:read updates:read users:read workspaces:read",
        },
        {
          text: "Copy the Client ID and Client Secret, then install the app into your own account from the Install tab.",
          link: null,
          warning: null,
          note: { text: "Installing an app into your own account needs no review.", copyable: null },
          copyable: null,
        },
      ],
      missing_grants_repair: "Add the missing scope on the app's OAuth tab, then reinstall and connect again.",
      credential_label: "Client Secret",
      credential_hint: "From the app's OAuth tab.",
      read_only_note: "Only reads. Nothing in monday is changed.",
    },
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://auth.monday.com/oauth2/authorize",
    tokenEndpoint: "https://auth.monday.com/oauth_ms/oauth/token",
    scopes: ["me:read", "account:read", "boards:read", "updates:read", "users:read", "workspaces:read"],
    oauthClient: { from: "connection" },
    // No `tokenEndpointClientAuth`: the token endpoint wants the client in the body, the default.
    permissionsUrl: "https://monday.com/developers/apps",
    apiHosts: [MONDAY_API_HOST],
  },
  // The account's own daily call cap (1,000 on Free/Standard) [research, surprise 3].
  cadence: "24h",
  // An update's prose is its `body`; an item's own name is its text, already the file's title.
  table: { permalinkField: "web_url", bodyFields: { update: "body" } },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({
      method: "POST",
      url: MONDAY_GRAPHQL_URL,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ me { id name account { id name slug } } }" }),
    });
    const account = response.json<{ data?: { me?: { id?: unknown; name?: unknown; account?: { id?: unknown; name?: unknown } } } }>()
      .data?.me?.account;
    const id = typeof account?.id === "string" || typeof account?.id === "number" ? String(account.id).trim() : "";
    if (id === "") throw new MondayAccountUnidentifiable();
    const name = typeof account?.name === "string" && account.name.trim() !== "" ? account.name.trim() : null;
    return { account: id, credentialOwner: null, accountName: name };
  },
};
