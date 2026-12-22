import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { CONFLUENCE_SOURCE_TYPE, confluenceConfigSchema } from "./config.js";
import { CONFLUENCE_API_ORIGIN } from "./confluence-api.js";
import { classifyConfluenceError } from "./errors.js";
import { confluenceExtractor } from "./extractor.js";
import { type ConfluenceRaw, normalizeConfluenceEntity } from "./normalizer.js";
import { confluenceBrowse } from "./selection.js";

/**
 * **Confluence Cloud, native**: the pages and blog posts of the spaces a person picks, one
 * Markdown file each. Jira's shape — Atlassian OAuth 3LO, sites then spaces, a census per pass and one
 * fetch per changed page — on **its own Atlassian app** (`CONFLUENCE_SOURCE_*`), never Jira's:
 * Atlassian keeps one grant per app and account, and a new grant's scopes replace the old one's, so
 * a shared app would take Jira away from whoever connected Confluence [Atlassian 3LO guide].
 *
 * Without the client pair it is `not_configured`, never hidden. A complete census deletes a page Confluence no longer lists, and the OFF switch refuses it.
 */

/**
 * The two v2 read scopes the calls need (`read:space:confluence` for spaces, `read:page:confluence`
 * for pages and blog posts — the OpenAPI's own per-operation list), `read:me` for the account, and
 * `offline_access` for a refresh token. No comments, labels or attachments are read.
 *
 * Plus one classic scope, `read:confluence-content.summary`, that no call needs: with granular scopes
 * alone `accessible-resources` named no Confluence site on dev (2026-11-12), and Atlassian's forum
 * reports the site appearing once a classic Confluence scope is granted.
 */
const CONFLUENCE_SCOPES = ["offline_access", "read:space:confluence", "read:page:confluence", "read:confluence-content.summary", "read:me"] as const;

/**
 * **One lane per account, Jira's numbers**: three requests a second, a twenty-call burst. Its own
 * quota, because its own app has its own Atlassian points.
 * ponytail: one point per call; Atlassian's points weigh returned objects — the lane is the cap to tune.
 */
const CONFLUENCE_BUDGET = { quota: "confluence", capacity: 20, refillPerMinute: 180, costPerCall: 1 } as const;

const confluenceInstructions: SourceInstructions = {
  directory: "confluence",
  render: () => `# Confluence

${sourceInstructionsPreamble}
Paths relative to each \`<name>__<atlassian-account-id>\` Connection directory listed in the Vault index:
- \`<site>/<SPACE KEY>/pages/<title>__<id-token>.md\`: one current page per file.
- \`<site>/<SPACE KEY>/blog/<title>__<id-token>.md\`: one current blog post per file.
Pages are flat per space; front matter carries \`moat8_confluence_parent_id\` (the parent page or folder), the space key and name, Confluence's version number and UTC created/updated times. The body is the page converted to Markdown; macros without text are omitted. Comments, labels, attachments and archived pages are not exported. Filename tokens may be sanitized; use ids in front matter to join files.
`,
};

/** Thrown when `/me` will not say whose grant this is — the connect then fails as `provider_error`. */
class ConfluenceAccountUnidentifiable extends Error {
  constructor() {
    super("Atlassian's /me returned no account_id — a Confluence Connection cannot be identified");
    this.name = "ConfluenceAccountUnidentifiable";
  }
}

export { CONFLUENCE_SOURCE_TYPE, confluenceConfigSchema } from "./config.js";

/** The plugin. A factory so tests point it at a fake Atlassian. */
export function defineConfluenceSource(origin = CONFLUENCE_API_ORIGIN): SourcePlugin<typeof confluenceConfigSchema, ConfluenceRaw> {
  const host = new URL(origin).host;
  return defineSourcePlugin({
    sourceType: CONFLUENCE_SOURCE_TYPE,
    instructions: confluenceInstructions,
    display: {
      name: "Confluence",
      blurb: "Your Confluence pages and blog posts, saved as text files.",
      install: {
        heading: "Connect your Confluence account",
        lede: "Use an Atlassian account that can open the Confluence Cloud spaces you want to save. Confluence Server and Data Center are not supported.",
        app_url: null,
        steps: [
          { text: "Choose **Continue** below and sign in to Atlassian with that account. Your Confluence site may differ from your Jira site.", link: null, warning: null, note: null, copyable: null },
          { text: "Review Moat8's requested access and approve it. If Atlassian asks you to choose a site, select your Confluence site.", link: null, warning: null, note: { text: "If your organization blocks the app, ask its administrator to allow Moat8.", copyable: null }, copyable: null },
          { text: "After returning to Moat8, under **What to collect**, keep **Everything in this account** or choose **Only what I pick**, expand a site, select its spaces and choose **Save**.", link: null, warning: null, note: null, copyable: null },
        ],
        missing_grants_repair: "Reconnect with an Atlassian account that can open the spaces you want to save.",
        credential_label: "Atlassian account",
        credential_hint: "Sign in to Atlassian when prompted.",
        read_only_note: "Reads the Confluence pages and blog posts your connected account can access.",
      },
      accountNameInPaths: true,
    },

    /** Jira's `oauth2-refresh` declaration with Confluence's scopes and client. */
    authKind: {
      kind: "oauth2-refresh",
      authorizationEndpoint: "https://auth.atlassian.com/authorize",
      tokenEndpoint: "https://auth.atlassian.com/oauth/token",
      scopes: CONFLUENCE_SCOPES,
      oauthClient: { from: "config", key: "confluence" },
      extraAuthorizeParameters: { audience: "api.atlassian.com", prompt: "consent" },
      permissionsUrl: "https://id.atlassian.com/manage-profile/apps",
      apiHosts: [host],
    },

    configSchema: confluenceConfigSchema,
    extractor: confluenceExtractor(origin),
    normalizer: normalizeConfluenceEntity,
    enumeration: { kind: "census" },
    prepare: "byObject",
    errorClassifier: classifyConfluenceError,
    budget: { [host]: CONFLUENCE_BUDGET },

    /** The Atlassian account, as Jira asks for it: the account is the person, so no `credentialOwner`. */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const response = await session.http().send({ method: "GET", url: `${origin}/me`, headers: { accept: "application/json" } });
      const me = response.json<{ account_id?: unknown; name?: unknown }>();
      const id = typeof me.account_id === "string" ? me.account_id.trim() : "";
      if (id === "") throw new ConfluenceAccountUnidentifiable();
      const name = typeof me.name === "string" && me.name.trim() !== "" ? me.name.trim() : null;
      return { account: id, credentialOwner: null, accountName: name };
    },

    selection: { browse: confluenceBrowse(origin) },
    /** Jira's two hours: a census pass costs two list calls per space (pages, blog posts) per 250 items, plus one per changed page. */
    minReadInterval: { floorMs: 7_200_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const confluenceSource = defineConfluenceSource();
