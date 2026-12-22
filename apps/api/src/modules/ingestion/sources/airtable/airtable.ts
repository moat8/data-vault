import type { AuthKind } from "../../auth-kind.js";
import type { DisplayDeclaration } from "../../source-plugin.js";

/**
 * **Airtable**.
 *
 * The person's own OAuth app (`oauthClient. but Airtable's token endpoint wants the client as `Authorization. Basic` rather than
 * in the body, and PKCE is mandatory rather than merely accepted.
 * Neither is a new capability: `tokenEndpointClientAuth: "basic"` already covers the first, and the flow sends a PKCE pair on every OAuth exchange
 * regardless of what a plugin declares [`oauth-flow.service.ts`], so Airtable's mandate is met by
 * doing nothing differently. Its refresh token **rotates**, which is `credential-renewal.ts`'s
 * ordinary `renewed.refreshToken ?? refreshToken` — nothing here has to know.
 *
 * This existing connect contract is reused by `native-source.ts`; it is no longer a row in the
 * vendored reader registry. OAuth is not rewritten when the reader changes. Binary attachments
 * remain out of scope; the native record projection keeps stable attachment metadata only.
 */
export const AIRTABLE_SOURCE_TYPE = "airtable";
export const AIRTABLE_API_HOST = "api.airtable.com";
export const AIRTABLE = {
  sourceType: AIRTABLE_SOURCE_TYPE,
  display: {
    name: "Airtable",
    blurb: "Your Airtable bases, tables, records and comments, saved as files.",
    // Facts from the prototype's `connect-hints.js`
    // `byocHint`, trimmed the same way todoist's is: the redirect URL and the two fields are drawn
    // by the connect screen itself, from `oauth_redirect_uri` and the wire's own fields.
    install: {
      heading: "Register your own Airtable integration",
      lede: "Airtable connects through an OAuth integration you register yourself, not one of ours.",
      app_url: "https://airtable.com/create/oauth",
      steps: [
        {
          text: "Open the Airtable OAuth integrations page, sign in and choose **Register new OAuth integration**.",
          link: "Airtable OAuth integrations page",
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "Enter a **Name**, paste the redirect URL shown below into **OAuth redirect URLs**, then choose **Register integration**.",
          link: null,
          warning: null,
          note: null,
          copyable: null,
        },
        {
          text: "Under **Developer details**, select these permission scopes, then choose **Save changes**.",
          link: null,
          warning: null,
          note: { text: "Select read permissions only. Save changes before continuing.", copyable: null },
          copyable: "data.records:read data.recordComments:read schema.bases:read user.email:read",
        },
        {
          text: "Under **Developer details**, choose **Generate client secret**, then confirm with **Generate**. Use the copy button to copy the secret, then choose **Done**.",
          link: null, warning: null,
          note: { text: "This is the OAuth integration's Client secret, not a secret you create under Builder Hub → Secrets. Airtable only shows the new value once.", copyable: null },
          copyable: null,
        },
        { text: "Copy the integration's Client ID and Client secret into the fields below, then choose Continue.", link: null, warning: null, note: null, copyable: null },
        {
          text: "On Airtable's consent screen, choose Custom access, select the bases you want Moat8 to read, then choose Grant access.",
          link: null, warning: null,
          note: { text: "Permission scopes alone do not grant access to a base. For a test, select only a non-production base with a table, records and a record comment.", copyable: null },
          copyable: null,
        },
      ],
      missing_grants_repair: "Add the missing scope to the integration, then connect again.",
      credential_label: "Client secret",
      credential_hint: "Generated under Developer details in your OAuth integration, not Builder Hub → Secrets.",
      read_only_note: "Only reads. Nothing in Airtable is changed.",
    },
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://airtable.com/oauth2/v1/authorize",
    tokenEndpoint: "https://airtable.com/oauth2/v1/token",
    scopes: ["data.records:read", "data.recordComments:read", "schema.bases:read", "user.email:read"],
    oauthClient: { from: "connection" },
    tokenEndpointClientAuth: "basic",
    // Where the person's own integration is registered and managed, the same page either way.
    permissionsUrl: "https://airtable.com/create/oauth",
    apiHosts: [AIRTABLE_API_HOST],
  },
} satisfies { sourceType: string; display: DisplayDeclaration; authKind: AuthKind };
