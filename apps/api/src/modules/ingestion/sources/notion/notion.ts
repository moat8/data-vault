import { vendoredInstructions } from "../../vendored/instructions.js";
import type { VendoredForkLocation } from "../../vendored/vendored-read.js";
import {
  type ProviderAccount,
  type SourcePlugin,
  type TokenResponseFields,
  defineSourcePlugin,
} from "../../source-plugin.js";
import { classifyNotionError } from "./errors.js";
import { notionExtractor } from "./extractor.js";
import { normalizeNotionEntity } from "./normalizer.js";
import type { NotionRaw } from "./raw.js";
import { NOTION_API_HOST, NOTION_SOURCE_TYPE, NOTION_TABLE, notionConfigSchema } from "./config.js";
import { notionOperations } from "./operations.js";
import { browseNotion } from "./selection.js";

/**
 * Native Notion: modern database/data-source discovery and addressed page reads.
 *
 * Registered for everyone [`source-catalog.ts`]; without `NOTION_SOURCE_*` it is `not_configured`.
 * Stable workspace, page and database identities keep existing Connections and files in place.
 */

/**
 * **One Notion lane per workspace**: 150 a minute under Notion's 180 per connection. The
 * lane is keyed by `providerAccount`, which is the workspace, so two Connections to one workspace
 * share it. The four registry teeth: `1 ≤ 10`; `10 ≥ 4 × 1`; `10 × 4 = 40 ≤ 150`; one host, the
 * AuthKind's.
 */
const NOTION_BUDGET = { quota: "notion", capacity: 10, refillPerMinute: 150, costPerCall: 1 } as const;

/** Thrown when the token response will not say which workspace, or whose grant — the connect fails. */
export class NotionAccountUnidentifiable extends Error {
  constructor(missing: string) {
    super(
      `Notion's token response carried no ${missing} — a Connection cannot be identified, and an empty identity ` +
        "would make the same-account check match every other unidentified Notion Connection",
    );
    this.name = "NotionAccountUnidentifiable";
  }
}

export { NOTION_SOURCE_TYPE, NOTION_TABLE, notionConfigSchema } from "./config.js";

/** Existing callers may still pass the former fork location; native reads never consume it. */
export function defineNotionSource(_legacyFork?: VendoredForkLocation): SourcePlugin<typeof notionConfigSchema, NotionRaw> {
  return defineSourcePlugin({
    sourceType: NOTION_SOURCE_TYPE,
    instructions: vendoredInstructions(NOTION_TABLE, "Notion"),

    /** Notion names the account — the workspace's name — so nothing is asked and no id is shown. */
    display: {
      name: "Notion",
      blurb: "Your Notion pages and databases, saved as text files.",
      install: {
        heading: "Connect your Notion workspace",
        lede: "Use your Notion account and share the pages and databases you want Moat8 to access. You do not need to create your own integration or token.",
        app_url: null,
        steps: [
          { text: "Choose **Continue** below, sign in to Notion and choose the workspace you want to connect.", link: null, warning: null, note: null, copyable: null },
          { text: "Review what Moat8 can do, choose **Select pages**, select the pages or databases to share, then choose **Allow access**.", link: null, warning: null, note: { text: "Notion requires Full Access to share a page with an integration. Selecting a parent also shares its available child pages. If your workspace restricts connections, ask a workspace owner for approval.", copyable: null }, copyable: null },
          { text: "After returning to Moat8, under **What to collect**, keep **Everything in this account** to read the shared content, or choose **Only what I pick**, select items under **Pages** or **Databases** and choose **Save**.", link: null, warning: null, note: { text: "Moat8's list contains only content shared with this Notion connection, not every page in the workspace.", copyable: null }, copyable: null },
        ],
        missing_grants_repair: "Reconnect to the same workspace and share the missing pages or databases in Notion.",
        credential_label: "Notion account",
        credential_hint: "Sign in to Notion when prompted.",
        read_only_note: "Access is limited to the pages you share. Review Notion's permission screen for what Moat8 can do.",
      },
      repairNote: "Ask the integration maintainer to enable the needed capability in the same Notion integration: Read content for reads, Insert content for page creation/block append, Update content for page/block changes, Markdown edits and trash/restore. These are independent integration capabilities, not OAuth scopes. Reconnect with the same workspace and person and share the target pages, blocks or parents. Capability may remain unknown after sign-in. Expired or revoked access requires this sign-in again; it cannot renew automatically. Sharing a target does not enable Update content.",
      // Preserve `notion/<frozen workspace name>__<workspace id>/…`.
      accountNameInPaths: true,
      notices: {
        read_incomplete: { title: "Some Notion content could not be read", body: "The export is incomplete. Existing files were kept and unfinished documents will be tried again. Check that all selected databases and their data sources are shared with this connection." },
        access_unavailable: { title: "Access to some Notion documents is unavailable", body: "Notion could not resolve a document or refused access. Existing files were kept because this does not prove deletion. Check the pages shared with this connection in Notion." },
      },
    },

    /**
     * `oauth2-access-only`, as on RnD. Notion does return a `refresh_token`; the platform
     * stores it and renews nothing, so a token Notion stops honouring is `needs_reconnect`.
     *
     * - **No scopes**: Notion has none to ask for — what the integration may read is its console
     *   setting and the pages the person shares at consent. So the catalog makes no read-only promise:
     *   `isReadOnlyGrant` fails closed on an empty list [spec, "facts that will look like bugs"].
     * - `owner: user` is what makes it a public integration's user grant, with `owner.user` in the
     *   token response.
     * - The token endpoint takes the client as **HTTP Basic**.
     * - The revocation endpoint is declared; disconnect calls none today, as for every Source.
     */
    authKind: {
      kind: "oauth2-access-only",
      authorizationEndpoint: `https://${NOTION_API_HOST}/v1/oauth/authorize`,
      tokenEndpoint: `https://${NOTION_API_HOST}/v1/oauth/token`,
      scopes: [],
      oauthClient: { from: "config", key: "notion" },
      extraAuthorizeParameters: { owner: "user" },
      tokenEndpointClientAuth: "basic",
      revocationEndpoint: `https://${NOTION_API_HOST}/v1/oauth/revoke`,
      apiHosts: [NOTION_API_HOST],
    },

    operations: notionOperations,
    configSchema: notionConfigSchema,
    extractor: notionExtractor(),
    normalizer: normalizeNotionEntity,

    enumeration: { kind: "census" },
    prepare: "byObject",

    errorClassifier: classifyNotionError,
    budget: { [NOTION_API_HOST]: NOTION_BUDGET },

    /**
     * **The workspace, from the token response**  — Notion names it there, so no call is
     * made. `credentialOwner` is the user who granted it: a reconnect by another member of the same
     * workspace is `different_account`.
     *
     * ⚠ Fails closed on a missing user as well as a missing workspace. The spec names only the
     * workspace; but `owner: user` always answers a user, and a `null` owner would let any member's
     * grant replace another's without the guard seeing it.
     */
    providerAccount: async (_session, tokenFields?: TokenResponseFields): Promise<ProviderAccount> => {
      const workspace = nonEmpty(tokenFields?.workspace_id);
      if (workspace === undefined) throw new NotionAccountUnidentifiable("workspace_id");
      const owner = tokenFields?.owner as { user?: { id?: unknown } } | undefined;
      const user = nonEmpty(owner?.user?.id);
      if (user === undefined) throw new NotionAccountUnidentifiable("owner.user.id");
      return { account: workspace, credentialOwner: user, accountName: nonEmpty(tokenFields?.workspace_name) ?? null };
    },

    /**
     * **Two groups, then pages, each carrying its embedded databases and sub-pages**. `note` is served beside the picker: Notion's consent screen is where the
     * person actually chose what to share, and nothing here can widen that — the picker only
     * narrows *within* it.
     */
    selection: {
      browse: browseNotion,
      note: "Only what you shared when connecting. Need more? Reconnect Notion.",
    },

    /** An hour, or two passes of the last read's length: a large workspace reads for hours. */
    minReadInterval: { floorMs: 3_600_000, passMultiple: 2 },
    /** Keep the existing long-read queue; shared body/portion budgets still bound each pass. */
    longReads: true,
    experimental: false,
  });
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
