import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { JIRA_API_HOST, JIRA_ME_URL, JIRA_SOURCE_TYPE, jiraConfigSchema } from "./config.js";
import { classifyJiraError } from "./errors.js";
import { jiraExtractor } from "./extractor.js";
import { jiraInstructions } from "./instructions.js";
import { normalizeJiraEntity } from "./normalizer.js";
import { jiraOperations } from "./operations.js";
import type { JiraRaw } from "./raw.js";
import { browseJira } from "./selection.js";

/**
 * **Jira, native**: every site one Atlassian account can see, read by a census
 * over `search/jql` and one fetch per changed issue. It replaces the Vendored Source that held this key
 * — the second promotion out of the fork after Fireflies: same key, AuthKind, scopes, identity, picks
 * and account folder, so a live Connection keeps working and its files move once.
 *
 * Registered for everyone [`source-catalog.ts`]; without `JIRA_SOURCE_*` it is `not_configured`.
 */

/**
 * RnD's list, deduplicated, without the `manage:`
 * scopes and the bare `read` (no such Atlassian scope), plus `read:me` for `providerAccount`.
 * `offline_access` is what earns a refresh token, and counts as identity-only [`auth-kind.ts`].
 */
const JIRA_SCOPES = [
  "offline_access",
  "read:jira-user",
  "read:jira-work",
  "read:workflow:jira",
  "read:application-role:jira",
  "read:avatar:jira",
  "read:group:jira",
  "read:issue-type:jira",
  "read:issue-type-hierarchy:jira",
  "read:project:jira",
  "read:project-category:jira",
  "read:project-version:jira",
  "read:project.component:jira",
  "read:project.property:jira",
  "read:user:jira",
  "read:me",
] as const;

/**
 * **One Atlassian lane per account**: three requests a second, a twenty-call burst — a 9 k-issue
 * site's first read lands over two passes without taking more than a third of the shared hour. Boot
 * teeth: `1 ≤ 20`; `20 ≥ 4 × 1`; `20 × 4 = 80 ≤ 180`; one host, the AuthKind's.
 *
 * ponytail: Tier 1 is one 65 000-point hour for the whole app — at a 2 h floor about 120 k issues summed
 * over every Jira Connection. Next levers: incremental reads with a deletion clock, Atlassian's Tier 2.
 */
const JIRA_BUDGET = { quota: "atlassian", capacity: 20, refillPerMinute: 180, costPerCall: 1 } as const;

/** Thrown when `/me` will not say whose grant this is — the connect then fails as `provider_error`. */
export class JiraAccountUnidentifiable extends Error {
  constructor() {
    super(
      "Atlassian's /me returned no account_id — a Connection cannot be identified, and an empty identity would " +
        "make the same-account check match every other unidentified Jira Connection",
    );
    this.name = "JiraAccountUnidentifiable";
  }
}

export { JIRA_SOURCE_TYPE, jiraConfigSchema } from "./config.js";

/** The plugin. A factory so tests build their own copy under another key. */
export function defineJiraSource(): SourcePlugin<typeof jiraConfigSchema, JiraRaw> {
  return defineSourcePlugin({
    sourceType: JIRA_SOURCE_TYPE,
    instructions: jiraInstructions,

    /** Atlassian names the account, so nothing is asked and the account id is shown nowhere. */
    display: {
      name: "Jira",
      blurb: "Your Jira issues — description, history, worklogs and comments — as text files, with a JSON copy for tools.",
      install: {
        heading: "Connect your Jira account",
        lede: "Use an Atlassian account that can open the Jira Cloud projects you want to save. Jira Server and Data Center are not supported.",
        app_url: null,
        steps: [
          { text: "Choose **Continue** below and sign in to Atlassian with that account.", link: null, warning: null, note: null, copyable: null },
          { text: "Review Moat8's requested access and approve it. If Atlassian asks you to choose a site, select the site you want to connect.", link: null, warning: null, note: { text: "If your organization blocks the app, ask its administrator to allow Moat8.", copyable: null }, copyable: null },
          { text: "After returning to Moat8, under **What to collect**, keep **Everything in this account** or choose **Only what I pick**, expand a site, select its projects and choose **Save**.", link: null, warning: null, note: null, copyable: null },
        ],
        missing_grants_repair: "Reconnect with an Atlassian account that can open the projects you want to save.",
        credential_label: "Atlassian account",
        credential_hint: "Sign in to Atlassian when prompted.",
        read_only_note: "Reads the Jira projects your connected Atlassian account can access.",
      },
      // The path is rooted at `jira/<the account's name>__<account id>/…` — the vendored folder, kept.
      accountNameInPaths: true,
    },

    /**
     * `oauth2-refresh`, rotating. `audience` is what makes Atlassian issue a token for
     * `api.atlassian.com`; `prompt: consent` is what returns the refresh token on a reconnect.
     * Atlassian has no revocation endpoint, so the person is sent to their apps page instead.
     */
    authKind: {
      kind: "oauth2-refresh",
      authorizationEndpoint: "https://auth.atlassian.com/authorize",
      tokenEndpoint: "https://auth.atlassian.com/oauth/token",
      scopes: JIRA_SCOPES,
      oauthClient: { from: "config", key: "jira" },
      extraAuthorizeParameters: { audience: "api.atlassian.com", prompt: "consent" },
      permissionsUrl: "https://id.atlassian.com/manage-profile/apps",
      apiHosts: [JIRA_API_HOST],
    },

    configSchema: jiraConfigSchema,
    extractor: jiraExtractor(),
    normalizer: normalizeJiraEntity,
    operations: jiraOperations,

    /** A census of every picked issue, every pass; presence in a complete one is the deletion permit. */
    enumeration: { kind: "census" },
    prepare: "byObject",

    errorClassifier: classifyJiraError,
    budget: { [JIRA_API_HOST]: JIRA_BUDGET },

    /**
     * **The Atlassian account**, asked on our side of the wire as `linear` asks for its
     * viewer. The account is the person, so `credentialOwner` is `null`; `name` is kept as the
     * account's name even though the platform does not store it today.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const response = await session.http().send({
        method: "GET",
        url: JIRA_ME_URL,
        headers: { accept: "application/json" },
      });
      const me = response.json<{ account_id?: unknown; name?: unknown }>();
      const id = typeof me.account_id === "string" ? me.account_id.trim() : "";
      if (id === "") throw new JiraAccountUnidentifiable();
      return { account: id, credentialOwner: null, accountName: nonEmpty(me.name) ?? null };
    },

    /** Sites, then projects. */
    selection: { browse: browseJira },

    /** Two hours flat: a census pass costs about a point per issue. */
    minReadInterval: { floorMs: 7_200_000, passMultiple: 0 },
    /** The census body pass is clock-bounded and resumes from the version diff, so no long lane. */
    longReads: false,
    experimental: false,
  });
}

/** Blank is not a name. */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const jiraSource = defineJiraSource();
