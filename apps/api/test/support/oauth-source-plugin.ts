import { z } from "zod";
import { GOOGLE_OAUTH_CLIENT_KEY } from "../../src/modules/connections/oauth-clients.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { type Step, resumable } from "../../src/modules/ingestion/resumable.js";
import type { SourceOutcome } from "../../src/modules/ingestion/source-outcome.js";
import type {
  BrowsePage,
  NodeSetting,
  ProviderAccount,
  SourcePlugin,
  TokenResponseFields,
} from "../../src/modules/ingestion/source-plugin.js";
import type { SourceSession } from "../../src/modules/ingestion/source-session.js";
import { HttpResponseError, ResponseTooLarge } from "../../src/modules/ingestion/transport.js";
import type { FakeSourceProvider } from "./fake-source-provider.js";
import { normalizeToOneFile, type TestRaw } from "./source-plugin.js";

/**
 * A `404` from the provider is *this node is gone or was never ours*,
 * which Drive genuinely cannot tell apart, and everything else is `fatal`.
 *
 * `classifyAsFatal` would have made the browse route's `unresolvable` unreachable — which is the
 * point of putting the decision in the plugin: the route asks *is this skippable*, and only the
 * plugin knows.
 */
function classifyProviderErrors(error: unknown): SourceOutcome {
  if (error instanceof HttpResponseError && error.response.status === 404) {
    return { kind: "itemGone", reason: "the provider answered 404 for this object" };
  }
  // Required of every Source that reaches a host: one body too big to assemble is a
  // listed object, not a dead Connection, and `SourceRegistry` refuses a classifier without the arm.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

/**
 * **A plugin shaped like a Google Source**, pointed at `fake-source-provider.ts` — what
 * `integration/connect-path.test.ts` registers so the connect flow has something real to connect.
 *
 * It is not `aTestPlugin` with an `authKind` override, because two of the twelve slots are the whole
 * point of this file and neither is a stub. a plugin handed anything
 * else would still pass while the property was gone.
 *
 * It declares `oauthClient: { from: "config", key: "google" }` so it resolves against `GOOGLE_SOURCE_CLIENT_*`,
 * and **no `revocationEndpoint`**, exactly as Google's five will.
 */

export const oauthTestConfigSchema = z.object({
  /** An empty list is everything, which is what makes widening testable. */
  selection: z.array(z.string()).default([]),
});

/**
 * The same bag with a **history horizon** in it.
 *
 * ⚠ **It is on the `alwaysFull` plugin and it cannot be on the `incremental` one**, which is the
 * boot tooth `SourceRegistry.#assertHorizonIsBounded` speaking rather than a preference here:
 * retirement falls out of ordinary reconciliation, so a horizon is only honest beside an enumeration
 * that re-states the whole corpus on every pass. Declaring it on `OAUTH_TEST_SOURCE_TYPE` would fail
 * that Source's registration, which is exactly the tooth working.
 *
 * The bounds are spelled here rather than imported from Slack: the widening law and the narrowing
 * gate are **generic** and this file is where that is proved — nothing in these tests knows what a
 * channel is.
 */
export const oauthTestHorizonConfigSchema = z.object({
  selection: z.array(z.string()).default([]),
  horizonDays: z.number().int().min(1).max(30).default(30).describe("How many days of history to keep."),
});

export const OAUTH_TEST_SOURCE_TYPE = "oauth-test-source";

/**
 * A second registrable Source over the same provider, declaring **`alwaysFull`**.
 *
 * `alwaysFull` is what `sync_mode_reason: "not_supported"` is about  — a Source
 * with no incremental read has not *degraded*, and answering `never_read` for one that has read
 * fifty times is simply false. A Vault holds this and `OAUTH_TEST_SOURCE_TYPE` at once, so a test
 * can have two live flows in one browser.
 */
export const OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE = "oauth-test-source-always-full";

export function anAlwaysFullOauthSourcePlugin(
  provider: FakeSourceProvider,
): SourcePlugin<typeof oauthTestConfigSchema, TestRaw> {
  return anOauthSourcePlugin(provider, {
    sourceType: OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE,
    enumeration: { kind: "alwaysFull" },
    // The widening law's second clause and the
    // narrowing gate. has a Source to be proved against that is not Slack. The cast is the price of
    // one factory serving two schemas: nothing in this plugin reads its own config, and the shape
    // the registry and the route see is the one declared here.
    configSchema: oauthTestHorizonConfigSchema as unknown as typeof oauthTestConfigSchema,
  });
}

/**
 * A third registrable Source over the same provider, declaring **no authorize extras and no
 * permissions page** — the shape of a non-Google provider such as Fathom. What it proves is the authorize URL: the flow sends a provider only the parameters it
 * declared.
 */
export const OAUTH_TEST_PLAIN_SOURCE_TYPE = "oauth-test-source-plain";

export function aPlainOauthSourcePlugin(provider: FakeSourceProvider): SourcePlugin<typeof oauthTestConfigSchema, TestRaw> {
  const base = anOauthSourcePlugin(provider);
  if (base.authKind.kind !== "oauth2-refresh") throw new Error("the base test plugin is oauth2-refresh");
  const { extraAuthorizeParameters: _googleExtras, ...authKind } = base.authKind;
  return anOauthSourcePlugin(provider, {
    sourceType: OAUTH_TEST_PLAIN_SOURCE_TYPE,
    authKind: { ...authKind, permissionsUrl: null },
  });
}

/**
 * A fourth registrable Source over the same provider, which **identifies the account from the token
 * response alone** — the shape of Fathom, which has no `/me` and names the caller only in its token
 * response's `user_id`. Its `providerAccount` makes no
 * HTTP call and fails closed when the field is missing. It keeps Google's authorize extras only
 * because `fake-source-provider.ts` issues a refresh token on nothing else; identity is what it is
 * for.
 */
export const OAUTH_TEST_TOKEN_IDENTIFIED_SOURCE_TYPE = "oauth-test-source-token-identified";

export function aTokenIdentifiedOauthSourcePlugin(
  provider: FakeSourceProvider,
): SourcePlugin<typeof oauthTestConfigSchema, TestRaw> {
  return anOauthSourcePlugin(provider, {
    sourceType: OAUTH_TEST_TOKEN_IDENTIFIED_SOURCE_TYPE,
    providerAccount: async (_session: SourceSession, tokenFields?: TokenResponseFields): Promise<ProviderAccount> => {
      const userId = tokenFields?.user_id;
      if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error("the token response named no user");
      }
      return { account: String(userId), credentialOwner: null, accountName: null };
    },
  });
}

/**
 * A fifth registrable Source over the same provider, whose tree **serves per-node settings**
 *  — the generic half of PostgreSQL's sort column, proved on a Source
 * that knows nothing about tables. Every `file` node carries the two declared settings (`order_by`,
 * `direction`, the keys PostgreSQL will serve) and one it does **not** declare (`colour`), which the
 * route must drop.
 */
export const OAUTH_TEST_NODE_SETTINGS_SOURCE_TYPE = "oauth-test-source-node-settings";

export const oauthTestNodeSettingsConfigSchema = z.object({
  selection: z.array(z.string()).default([]),
  nodeSettings: z.array(z.object({ node: z.string(), key: z.string(), value: z.string() })).default([]),
});

export function aNodeSettingsOauthSourcePlugin(
  provider: FakeSourceProvider,
): SourcePlugin<typeof oauthTestConfigSchema, TestRaw> {
  const base = anOauthSourcePlugin(provider);
  const browse = base.selection?.browse;
  if (browse === undefined) throw new Error("the base test plugin offers a tree");
  const settings: NodeSetting[] = [
    {
      key: "order_by",
      label: "Order by",
      options: [
        { value: "key", label: "The key" },
        { value: "created_at", label: "created_at" },
      ],
      value: "key",
    },
    {
      key: "direction",
      label: "Direction",
      options: [
        { value: "asc", label: "Ascending" },
        { value: "desc", label: "Descending" },
      ],
      value: "asc",
    },
    { key: "colour", label: "Colour", options: [{ value: "red", label: "Red" }], value: "red" },
  ];
  return anOauthSourcePlugin(provider, {
    sourceType: OAUTH_TEST_NODE_SETTINGS_SOURCE_TYPE,
    // Same cast as the horizon plugin's: one factory, two schemas; nothing here reads its own config.
    configSchema: oauthTestNodeSettingsConfigSchema as unknown as typeof oauthTestConfigSchema,
    selection: {
      browse: async (session, nodeId, pageToken) => {
        const page = await browse(session, nodeId, pageToken);
        return { ...page, nodes: page.nodes.map((node) => (node.kind === "file" ? { ...node, settings } : node)) };
      },
      nodeSettingKeys: ["order_by", "direction"],
    },
  });
}

/** The scopes the plugin asks for. Two, so granular consent can grant one and be refused [§8]. */
export const OAUTH_TEST_SCOPES = ["https://example.test/auth/read", "https://example.test/auth/meta"];

export function anOauthSourcePlugin(
  provider: FakeSourceProvider,
  overrides: Partial<SourcePlugin<typeof oauthTestConfigSchema, TestRaw>> = {},
): SourcePlugin<typeof oauthTestConfigSchema, TestRaw> {
  const base: SourcePlugin<typeof oauthTestConfigSchema, TestRaw> = {
    sourceType: OAUTH_TEST_SOURCE_TYPE,
    // The thirteenth slot [ruled 2026-08-06]. A test double that took a shortcut here would stop
    // proving the slot is required at the one place a plugin is actually built.
    display: { name: "A test source", blurb: "Stands in for a real provider in the connect tests." },
    authKind: {
      kind: "oauth2-refresh",
      authorizationEndpoint: `${provider.url}/authorize`,
      tokenEndpoint: `${provider.url}/token`,
      scopes: OAUTH_TEST_SCOPES,
      oauthClient: { from: "config", key: GOOGLE_OAUTH_CLIENT_KEY },
      // No `revocationEndpoint`, and that is the declaration rather than an omission.
      // `permissionsUrl` is the other half of that decision and is declared, because we revoke
      // nothing and therefore owe the user the page where they can. It is Google's
      // own URL because this plugin stands in for a Google Source; it used to be a constant in
      // `connect.service.ts` behind an `isGoogleSource(plugin)`, which made a second provider's URL
      // an edit to the runtime.
      permissionsUrl: "https://myaccount.google.com/permissions",
      // Google's two, declared the way the three Google plugins declare them, because the flow no
      // longer sends them to everyone  — and `fake-source-provider.ts`
      // issues a refresh token only when both arrive, exactly as Google does on a repeat grant.
      extraAuthorizeParameters: { access_type: "offline", prompt: "consent" },
      apiHosts: [provider.host],
    },
    configSchema: oauthTestConfigSchema,
    extractor: {
      // Through the one door  — this plugin is built as
      // a `SourcePlugin` literal rather than through `aTestPlugin`, so the port's obligation reaches
      // it exactly as it reaches a real Source, which is the property this file is for.
      enumerate: () =>
        resumable(
          // eslint-disable-next-line require-yield
          (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
            // The read path is not what this plugin is for; `integration/fixture-source.test.ts` owns it.
          })(),
        ),
    },
    normalizer: normalizeToOneFile,
    enumeration: { kind: "incremental" },
    prepare: "wholeConnection",
    errorClassifier: classifyProviderErrors,
    // The refill is four times the capacity because a bucket holding a whole minute's allowance is
    // an unpaced opening burst and `SourceRegistry` refuses one at boot.
    budget: {
      [provider.host]: { quota: "fake-provider", capacity: 1000, refillPerMinute: 4000, costPerCall: 1 },
    },
    /**
     * **through the session's
     * transport**, which means through the host allowlist, the budget and the authorizer the runtime
     * built. and never through a credential, which this function cannot name.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const response = await session.http().send({ method: "GET", url: `${provider.url}/me` });
      const body = response.json<{ user: { emailAddress: string } }>();
      // The identity has
      // to be the same string every time or the uniqueness index means nothing. `credentialOwner`
      // is `null` for the same reason a Google Source's is: this fake's credential *is* the account.
      return { account: body.user.emailAddress.toLowerCase(), credentialOwner: null, accountName: null };
    },
    selection: {
      browse: async (session: SourceSession, nodeId: string | null): Promise<BrowsePage> => {
        const url = new URL(`${provider.url}/children`);
        if (nodeId !== null) url.searchParams.set("node", nodeId);
        const response = await session.http().send({ method: "GET", url: url.toString() });
        const body = response.json<{ nodes: BrowsePage["nodes"] }>();
        return { nodes: body.nodes, nextPageToken: undefined };
      },
    },
    // The zero pair — see `test/support/source-plugin.ts`.
    minReadInterval: { floorMs: 0, passMultiple: 0 },
    longReads: false,
    experimental: false,
  };
  return { ...base, ...overrides } as SourcePlugin<typeof oauthTestConfigSchema, TestRaw>;
}
