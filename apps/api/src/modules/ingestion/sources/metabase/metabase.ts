import { metabaseInstructions } from "./instructions.js";
import type { SourceInstallGuideWire } from "@moat8/contract";
import { CONNECTION_HTTP_BUDGET } from "../../connection-http-origin.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { METABASE_SOURCE_TYPE, metabaseConfigSchema } from "./config.js";
import { classifyMetabaseError } from "./errors.js";
import { metabaseExtractor } from "./extractor.js";
import { MetabaseApi } from "./metabase-api.js";
import { normalizeMetabaseEntity } from "./normalizer.js";
import type { MetabaseRaw } from "./raw.js";

export { METABASE_SOURCE_TYPE, metabaseConfigSchema } from "./config.js";

const METABASE_INSTALL: SourceInstallGuideWire = {
  heading: "Connect an existing Metabase instance",
  lede: "You need a running Metabase instance and an API key. Moat8 does not create or host Metabase for you.",
  app_url: "https://www.metabase.com/docs/latest/people-and-groups/api-keys",
  steps: [
    {
      text: "Get your Metabase instance's public HTTPS address from its administrator. Private addresses and URLs with a path are not supported.",
      link: null,
      warning: null,
      note: {
        text: "For a test, use a non-production instance with a saved question in a collection and a dashboard. Metabase includes a Sample Database for this.",
        copyable: null,
      },
      copyable: null,
    },
    {
      text: "Follow Metabase's API key instructions: Admin → Settings → Authentication → API Keys → Manage. Create a key for a group that can view the intended collections and download question results. To rotate it later, use Regenerate: a new key needs a new Connection.",
      link: "Metabase's API key instructions",
      warning: {
        title: "Saved questions will be run",
        body: "Moat8 runs saved questions to refresh CSV files. Those queries can be expensive for the connected databases.",
      },
      note: null,
      copyable: null,
    },
    {
      text: "Enter only the instance address (for example, https://analytics.example.com), without /api, a collection path or a query, and paste the API key below.",
      link: null,
      warning: null,
      note: null,
      copyable: null,
    },
  ],
  missing_grants_repair: "Give the key's group view access to the required collections, data access to run the questions, and permission to download their results.",
  credential_label: "API key",
  credential_hint: "The key shown once when you create it in Metabase.",
  read_only_note: "Moat8 reads saved questions and dashboards, and runs each saved question to export its current result as CSV. It does not edit Metabase; running questions may load the connected databases.",
};

/** The Metabase Source uses the same fourteen slots as every native Source. */
export const metabaseSource: SourcePlugin<typeof metabaseConfigSchema, MetabaseRaw> = defineSourcePlugin({
  sourceType: METABASE_SOURCE_TYPE,
  display: {
    name: "Metabase",
    blurb: "Your saved questions and dashboards as files, with current question results as CSV.",
    install: METABASE_INSTALL,
  },
  authKind: {
    kind: "apiKey",
    header: "x-api-key",
    apiHosts: [],
    personSuppliedOrigin: true,
  },
  configSchema: metabaseConfigSchema,
  extractor: metabaseExtractor,
  instructions: metabaseInstructions,
  normalizer: normalizeMetabaseEntity,
  enumeration: { kind: "alwaysFull" },
  prepare: "byObject",
  errorClassifier: classifyMetabaseError,
  budget: {
    [CONNECTION_HTTP_BUDGET]: { quota: "metabase", capacity: 4, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1 },
  },
  // The key's own Metabase user guards repair: *Regenerate* keeps it, a new key is a new Connection. Never shown, never logged.
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const api = new MetabaseApi(session);
    const owner = await api.currentUserId();
    return { account: api.origin, credentialOwner: String(owner), accountName: new URL(api.origin).host };
  },
  selection: null,
  minReadInterval: { floorMs: 3_600_000, passMultiple: 10 },
  longReads: false,
  experimental: false,
});
