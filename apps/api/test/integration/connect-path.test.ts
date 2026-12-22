import { ConfigService } from "../../src/platform/config/config.service.js";
import { Logger } from "@nestjs/common";
import { defineSourceOperation } from "../../src/modules/ingestion/source-operation.js";
import { z } from "zod";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { ACCESS_OPERATIONS } from "../../src/modules/billing/access.operations.js";
import {
  browseResponseSchema,
  catalogResponseSchema,
  connectionSchema,
  connectWithTokenResponseSchema,
  dashboardConnectionsResponseSchema,
  createConnectionResponseSchema,
  disconnectResponseSchema,
  MAX_PASTED_TOKEN_LENGTH,
} from "@moat8/contract";
import { type MockInstance, afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { reviveConnection } from "../../src/main.revive.js";
import { AbandonedFlowsService, ORPHAN_AGE_MS } from "../../src/modules/connections/abandoned-flows.service.js";
import { ConnectService } from "../../src/modules/connections/connect.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { AbandonedFlowsRepository } from "../../src/modules/connections/unscoped/abandoned-flows.repository.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { OAUTH_FLOW_TTL_MS } from "../../src/modules/connections/oauth-flow.service.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import {
  CREDENTIAL_RENEWAL,
  type CredentialRenewal,
  CredentialRenewalUnavailable,
} from "../../src/modules/ingestion/credential-renewal.js";
import { RESERVED_AUTHORIZE_PARAMETERS } from "../../src/modules/ingestion/auth-kind.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { connectionReadJobId } from "../../src/modules/vault/refresh-jobs.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { ApiError } from "../../src/platform/http/api-error.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import {
  OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE,
  OAUTH_TEST_NODE_SETTINGS_SOURCE_TYPE,
  OAUTH_TEST_PLAIN_SOURCE_TYPE,
  OAUTH_TEST_SCOPES,
  OAUTH_TEST_SOURCE_TYPE,
  OAUTH_TEST_TOKEN_IDENTIFIED_SOURCE_TYPE,
  aNodeSettingsOauthSourcePlugin,
  aPlainOauthSourcePlugin,
  aTokenIdentifiedOauthSourcePlugin,
  anAlwaysFullOauthSourcePlugin,
  anOauthSourcePlugin,
} from "../support/oauth-source-plugin.js";
import {
  PASTED_TOKEN_NAMELESS_SOURCE_TYPE,
  PASTED_TOKEN_SIBLING_SOURCE_TYPE,
  PASTED_TOKEN_SOURCE_TYPE,
  PASTED_TOKEN_UNREPAIRABLE_SOURCE_TYPE,
  aNamelessPastedTokenSourcePlugin,
  aPastedTokenSourcePlugin,
  aSiblingPastedTokenSourcePlugin,
  anUnrepairablePastedTokenSourcePlugin,
} from "../support/pasted-token-source-plugin.js";
import { reconcileLive } from "../support/connection-fixture.js";
import { refreshJobsFor, withRefreshQueue } from "../support/queue.js";

const NAMELESS = PASTED_TOKEN_NAMELESS_SOURCE_TYPE;
import { aCompletedFullEnumeration, anObject } from "../support/enumeration.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The connect path, end to end, against a real provider that is not Google**.
 *
 * `apps/api` could read a Source and could not connect one. This is the file that says it can: a
 * session mints an authorize URL, a browser travels to a provider that genuinely enforces PKCE S256
 * and genuinely authenticates our OAuth client, and the one `@Public()` callback burns a server-side
 * `state` record, exchanges the code, checks the grant, identifies the account and attaches a
 * credential — with every refusal proved to leave the Connection exactly where it was.
 *
 * **CI stays Google-free**: `fake-source-provider.ts` is the issuer, and its header says
 * precisely what that leaves unproven. What it does *not* leave unproven is the part this ticket
 * built — see that file.
 *
 * ## The one thing this file rewrites, and why it is not cheating
 *
 * `PUBLIC_ORIGIN` is `https://vault.test`, so every URL the server builds — the `redirect_uri` it
 * sends to the provider, and the landing it redirects the browser to — names a host no test can
 * reach. `callbackAgainstTestServer` below swaps the origin for the app's real one *when driving the
 * browser's hop*, and asserts the original. That is the browser's job being played by hand, exactly
 * as `signInThroughGoogle` does it for sign-in; the **server** never sees a request-supplied origin,
 * which is the property.
 */

/** Never the sign-in client, and never in its Cloud project — `parseConfig` refuses both. */
const SOURCE_CLIENT_ID = "test-source-client";
const SOURCE_CLIENT_SECRET = "test-source-secret";

/**
 * **A plugin whose `providerAccount` writes down its second argument before answering**. The argument is the token response's other fields on the OAuth path
 * and nothing on the pasted-token path, and the only place to see which one a plugin got is inside
 * the plugin.
 */
function recordingTokenFields<T extends Pick<SourcePlugin, "providerAccount">>(plugin: T, seen: unknown[]): T {
  const providerAccount: SourcePlugin["providerAccount"] = (session, tokenFields) => {
    seen.push(tokenFields);
    return plugin.providerAccount(session, tokenFields);
  };
  return { ...plugin, providerAccount };
}

describeIntegration("the connect path", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let api: TestApi;
  /** The second argument of every `providerAccount` call, one list per recording plugin. */
  const tokenIdentifiedSaw: unknown[] = [];
  const pastedSaw: unknown[] = [];
  /** Every `providerAccount` call the unrepairable Source made — the probe, counted. */
  const unrepairableSaw: unknown[] = [];
  const namelessSaw: unknown[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET });
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { BILLING_ENABLED: "true", GOOGLE_SOURCE_CLIENT_ID: SOURCE_CLIENT_ID, GOOGLE_SOURCE_CLIENT_SECRET: SOURCE_CLIENT_SECRET },
    });
    // Registered on the booted graph rather than through `SourceCatalog`, which ships exactly one
    // Source behind a development flag. `register` is the same call the catalog makes,
    // with the same boot-time validation, so the plugin under test is validated as a real one.
    api.app.get(SourceRegistry).register(anOauthSourcePlugin(provider));
    // A second Source over the same provider, declaring `alwaysFull` — see its own comment for why.
    api.app.get(SourceRegistry).register(anAlwaysFullOauthSourcePlugin(provider));
    // A third, declaring no authorize extras and no permissions page — a non-Google provider's
    // shape.
    api.app.get(SourceRegistry).register(aPlainOauthSourcePlugin(provider));
    // A fourth, identified by its token response alone, as Fathom is.
    api.app
      .get(SourceRegistry)
      .register(recordingTokenFields(aTokenIdentifiedOauthSourcePlugin(provider), tokenIdentifiedSaw));
    // The second creation path's Sources. Two of them, so a Vault can hold two
    // pasted-credential Connections at once and `already_connected` is provably about the provider
    // account rather than about the Source.
    api.app.get(SourceRegistry).register(recordingTokenFields(aPastedTokenSourcePlugin(provider), pastedSaw));
    api.app.get(SourceRegistry).register(aSiblingPastedTokenSourcePlugin(provider));
    // A third, declaring `repairable: false` — connected like any other and never repaired. Recording, because *no provider call* is the claim.
    api.app
      .get(SourceRegistry)
      .register(recordingTokenFields(anUnrepairablePastedTokenSourcePlugin(provider), unrepairableSaw));
    // A fourth, declaring `accountNameless` — the form asks, so the body must answer.
    api.app
      .get(SourceRegistry)
      .register(recordingTokenFields(aNamelessPastedTokenSourcePlugin(provider), namelessSaw));
    // A tree that serves per-node settings.
    api.app.get(SourceRegistry).register(aNodeSettingsOauthSourcePlugin(provider));
  });

  afterAll(async () => {
    await api?.close();
    await provider?.close();
    await google?.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `connect-${seq}-${newUuidV7()}`, email: `connect-${seq}@example.com` },
    });
  };

  /** A dashboard request, made the way the SPA makes one: origin, cookie, and token. */
  const asBrowser = (
    fixture: TestAccountFixture,
    method: string,
    path: string,
    body?: unknown,
    /** Anything else the browser is already carrying — a per-flow cookie from an earlier tab. */
    alsoCarrying?: string,
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: [`session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`, alsoCarrying]
        .filter((one) => one !== undefined)
        .join("; "),
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /**
   * ⚠ **The per-flow cookie the browser picked up when it started a flow**. A flow is now bound to two things — the `state` record, and the browser this cookie
   * was written to — so every helper below carries it the way a browser would, and a test that
   * *withholds* it is a test about a browser that did not start the flow.
   */
  const flowCookieOf = (response: Response): string => {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "";
      if (pair.startsWith("session_connect=") && !pair.endsWith("=")) return pair;
    }
    throw new Error("the response set no session_connect cookie — a flow that binds no browser");
  };

  /** The callback hop, driven by hand with whatever the browser is carrying. */
  const callbackWith = (landed: URL, cookie: string | undefined): Promise<Response> =>
    fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {
      redirect: "manual",
      ...(cookie === undefined ? {} : { headers: { cookie } }),
    });

  /** The provider's `/authorize` hop, answering where it sent the browser next. */
  const authorize = async (authorizeUrl: string): Promise<URL> => {
    const authorized = await fetch(authorizeUrl, { redirect: "manual" });
    expect(authorized.status).toBe(302);
    const landed = new URL(authorized.headers.get("location") ?? "");
    // The provider was told to come back to `${PUBLIC_ORIGIN}/api/oauth/callback`, built from config and
    // never from request input — asserted here rather than assumed.
    expect(`${landed.origin}${landed.pathname}`).toBe(`${TEST_PUBLIC_ORIGIN}/api/oauth/callback`);
    return landed;
  };

  /**
   * Plays the browser's two hops: the provider's `/authorize`, and the callback it redirects to.
   * Returns the callback's own response, unfollowed, so its `Location` is assertable.
   */
  const travel = async (flow: { authorizeUrl: string; cookie: string | undefined }): Promise<Response> =>
    callbackWith(await authorize(flow.authorizeUrl), flow.cookie);

  interface StartedFlow {
    readonly connectionId: string;
    readonly authorizeUrl: string;
    /** What the browser now carries. Everything below hands it back, as a browser would. */
    readonly cookie: string;
  }

  const start = async (
    fixture: TestAccountFixture,
    config: Record<string, unknown> = {},
    sourceType: string = OAUTH_TEST_SOURCE_TYPE,
  ): Promise<StartedFlow> => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
      source_type: sourceType,
      config,
    });
    expect(response.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await response.json());
    return { connectionId: body.connection_id, authorizeUrl: body.authorize_url, cookie: flowCookieOf(response) };
  };

  /** `POST /connections/:id/reauthorize`, and the cookie it too must write. */
  const startReauthorize = async (
    fixture: TestAccountFixture,
    connectionId: string,
  ): Promise<{ authorizeUrl: string; cookie: string }> => {
    const response = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/reauthorize`);
    expect(response.status).toBe(200);
    const { authorize_url: authorizeUrl } = (await response.json()) as { authorize_url: string };
    return { authorizeUrl, cookie: flowCookieOf(response) };
  };

  const connect = async (
    fixture: TestAccountFixture,
    config: Record<string, unknown> = {},
    sourceType: string = OAUTH_TEST_SOURCE_TYPE,
  ): Promise<string> => {
    const flow = await start(fixture, config, sourceType);
    const callback = await travel(flow);
    expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
    return flow.connectionId;
  };

  it("upgrades only an explicit Source permission profile and fences partial and late OAuth callbacks", async () => {
    const config = api.app.get(ConfigService).config;
    Object.assign(config, {sourceOperationsEnabled: true});
    const sourceType = "test-upgrade-oauth";
    const extraScope = "https://example.test/auth/write";
    const plugin = anOauthSourcePlugin(provider, {sourceType, operations: {"fixture.write": defineSourceOperation({description: "Fake write with owner choice", effect: "write", inputSchema: z.strictObject({}), resultSchema: z.strictObject({}), requirements: {any_of: [{all: [{kind: "oauth_scope", value: extraScope}]}]},
      permissionUpgrade: {family: "documents", description: "Document changes", flow: "oauth", profiles: [{id: "app-files", description: "Only app files", requested_scopes: [extraScope], requirements: {any_of: [{all: [{kind: "oauth_scope", value: extraScope}]}]}}, {id: "unmet", description: "An incomplete declared package", requested_scopes: [extraScope], requirements: {any_of: [{all: [{kind: "oauth_scope", value: "not-requested-but-required"}]}]}}]},
      execute: async () => ({outcome: "rejected" as const}),
    })}});
    api.app.get(SourceRegistry).register(plugin);
    const fixture = await enrol();
    const id = await connect(fixture, {}, sourceType);
    const path = `/api/dashboard/connections/${id}/operation-permissions`;
    expect((await fixture.client.get(path)).status).toBe(403);
    expect((await fixture.client.post(path, {choices: [{family: "documents", profile: "app-files"}]})).status).toBe(403);
    const before = await api.app.get(CredentialStore).open(fixture.scope, id);
    const grantedBefore = (await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes;
    const catalog = await asBrowser(fixture, "GET", path);
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({enabled: true, families: [{family: "documents", profiles: expect.arrayContaining([expect.objectContaining({id: "app-files"})])}]});
    const startUpgrade = async (profile = "app-files") => {
      const response = await asBrowser(fixture, "POST", path, {choices: [{family: "documents", profile}]});
      expect(response.status, await response.clone().text()).toBe(200);
      const {authorize_url: authorizeUrl} = await response.json() as {authorize_url: string};
      expect(new URL(authorizeUrl).searchParams.get("scope")?.split(" ")).toEqual([...OAUTH_TEST_SCOPES, extraScope]);
      expect(new URL(authorizeUrl).searchParams.has("include_granted_scopes")).toBe(false);
      return {authorizeUrl, cookie: flowCookieOf(response)};
    };
    try {
      expect((await asBrowser(fixture, "POST", path, {choices: [{family: "documents", profile: "invented"}]})).status).toBe(400);
      const incomplete = await startUpgrade("unmet");
      expect((await travel(incomplete)).headers.get("location")).toContain("reason=insufficient_scopes");
      const partial = await startUpgrade();
      provider.grantScopes = OAUTH_TEST_SCOPES;
      expect((await travel(partial)).headers.get("location")).toContain("reason=insufficient_scopes");
      expect(revealSourceSecret((await api.app.get(CredentialStore).open(fixture.scope, id))!)).toBe(revealSourceSecret(before!));
      expect((await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes).toEqual(grantedBefore);
      provider.grantScopes = undefined;
      for (const refusal of ["denied", "identity", "missing-refresh"] as const) {
        const flow = await startUpgrade();
        const savedAccount = provider.account;
        if (refusal === "denied") provider.denyNext = true;
        if (refusal === "identity") provider.account = "another-provider-account@example.com";
        if (refusal === "missing-refresh") provider.withholdRefreshTokenNext = true;
        const callback = await travel(flow);
        expect(callback.headers.get("location")).toContain("connect=failed");
        provider.account = savedAccount;
        expect(revealSourceSecret((await api.app.get(CredentialStore).open(fixture.scope, id))!)).toBe(revealSourceSecret(before!));
      }
      const accepted = await startUpgrade();
      expect((await travel(accepted)).headers.get("location")).toContain("connect=ok");
      expect((await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes).toEqual([...OAUTH_TEST_SCOPES, extraScope]);
      const current = await api.app.get(CredentialStore).open(fixture.scope, id);
      const late = await startUpgrade();
      await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [id]);
      expect((await travel(late)).headers.get("location")).toContain("connect=failed");
      expect(revealSourceSecret((await api.app.get(CredentialStore).open(fixture.scope, id))!)).toBe(revealSourceSecret(current!));
      Object.assign(config, {sourceOperationsEnabled: false});
      expect((await asBrowser(fixture, "POST", path, {choices: [{family: "documents", profile: "app-files"}]})).status).toBe(503);
    } finally {Object.assign(config, {sourceOperationsEnabled: false}); provider.grantScopes = undefined;}
  });
  it("atomically attaches actual pasted-token scopes and invalidates replacement capability facts", async () => {
    const sourceType = "test-pasted-grant-evidence";
    const base = aPastedTokenSourcePlugin(provider);
    api.app.get(SourceRegistry).register({...base, sourceType, providerAccount: async session => {
      const body = (await session.http().send({method: "GET", url: `${provider.url}/whoami`})).json<{account: string; owner: string; scopes?: string[]}>();
      return {account: body.account, credentialOwner: body.owner, accountName: null, grantedScopes: body.scopes};
    }});
    provider.pastedTokens.set("evidence-original", {status: 200, account: "scope-evidence-account", owner: "scope-evidence-owner", scopes: ["read", "search"]});
    provider.pastedTokens.set("evidence-narrower", {status: 200, account: "scope-evidence-account", owner: "scope-evidence-owner", scopes: ["read"]});
    provider.pastedTokens.set("evidence-unproven", {status: 200, account: "scope-evidence-account", owner: "scope-evidence-owner"});
    const fixture = await createTestAccount({api, google, schema, identity: {sub: "pasted-scope-evidence", email: "pasted-scope-evidence@example.com"}});
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {source_type: sourceType, config: {}, token: "evidence-original"});
    expect(response.status, await response.clone().text()).toBe(201);
    const {connection_id: id} = await response.json() as {connection_id: string};
    const evidence = async () => (await schema.query("select granted_scopes,operation_capabilities from connections where id=$1", [id])).rows[0];
    expect(await evidence()).toEqual({granted_scopes: ["read", "search"], operation_capabilities: null});
    await schema.query("update connections set operation_capabilities=$2::jsonb where id=$1", [id, JSON.stringify({read_content:false})]);
    const narrowed = await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/token`, {token: "evidence-narrower"});
    expect(narrowed.status, await narrowed.clone().text()).toBe(200);
    expect(await evidence()).toEqual({granted_scopes: ["read"], operation_capabilities: null});
    const unproven = await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/token`, {token: "evidence-unproven"});
    expect(unproven.status).toBe(200);
    expect(await evidence()).toEqual({granted_scopes: null, operation_capabilities: null});
  });

  it("requires actual grant evidence for a Source-declared manual permission upgrade", async () => {
    const config = api.app.get(ConfigService).config;
    Object.assign(config, {sourceOperationsEnabled: true});
    const sourceType = "test-manual-upgrade";
    const requirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: "read"}, {kind: "oauth_scope" as const, value: "search"}]}]};
    api.app.get(SourceRegistry).register(aPastedTokenSourcePlugin(provider, {sourceType,
      providerAccount: async session => {
        const body = (await session.http().send({method: "GET", url: `${provider.url}/whoami`})).json<{account: string; owner: string; scopes: string[]}>();
        return {account: body.account, credentialOwner: body.owner, accountName: null, grantedScopes: body.scopes};
      },
      operations: {"fixture.read": defineSourceOperation({description: "Fake manual permission", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.strictObject({}), requirements,
        permissionUpgrade: {family: "search", description: "Search", flow: "manual", instructions: "Reinstall the same app and paste its new user token.", profiles: [{id: "search", description: "Read and search", requested_scopes: ["read", "search"], requirements}]},
        execute: async () => ({}),
      })},
    }));
    const fixture = await enrol();
    for (const [token, scopes] of [["manual-before", ["read"]], ["manual-partial", ["read"]], ["manual-complete", ["read", "search"]]] as const) provider.pastedTokens.set(token, {status: 200, account: "manual-account", owner: "manual-owner", scopes});
    try {
      const connected = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {source_type: sourceType, config: {}, token: "manual-before"});
      expect(connected.status, await connected.clone().text()).toBe(201);
      const {connection_id: id} = await connected.json() as {connection_id: string};
      const before = await api.app.get(CredentialStore).open(fixture.scope, id);
      const body = {choices: [{family: "search", profile: "search"}]};
      const logged = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      try {
        provider.whoamiBodyNext = 'SECRET42 malformed JSON';
        const malformed = await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/operation-permissions`, {...body, token: "manual-complete"});
        expect(malformed.status).toBe(503);
        expect(JSON.stringify(logged.mock.calls) + await malformed.text()).not.toContain("SECRET42");
      } finally {logged.mockRestore();}
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/operation-permissions`, {...body, token: "manual-partial"})).status).toBe(403);
      expect(revealSourceSecret((await api.app.get(CredentialStore).open(fixture.scope, id))!)).toBe(revealSourceSecret(before!));
      const complete = await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/operation-permissions`, {...body, token: "manual-complete"});
      expect(complete.status, await complete.clone().text()).toBe(200);
      expect(await complete.json()).toEqual({connection_id: id});
      expect((await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes).toEqual(["read", "search"]);
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/token`, {token: "manual-before"})).status).toBe(403);
    } finally {Object.assign(config, {sourceOperationsEnabled: false});}
  });

  const readConnection = async (fixture: TestAccountFixture, connectionId: string) => {
    const response = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`);
    expect(response.status).toBe(200);
    return connectionSchema.parse(await response.json());
  };

  // ── The happy path ─────────────────────────────────────────────────────────────────────────────

  describe("a connect that works", () => {
    it("mints a URL rather than redirecting, and the SPA is the one that travels", async () => {
      const fixture = await enrol();

      const { connectionId, authorizeUrl } = await start(fixture);

      // ⚠ 201 and a body — **not** a 302. The caller is an XHR; a redirect would be followed by
      // `fetch` and the SPA would receive the provider's consent HTML as a response body. The Connection already exists, in `connecting`, so the callback has
      // somewhere to land and the SPA has a screen to show.
      const url = new URL(authorizeUrl);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")?.length).toBeGreaterThan(20);
      expect(url.searchParams.get("redirect_uri")).toBe(`${TEST_PUBLIC_ORIGIN}/api/oauth/callback`);
      expect(url.searchParams.get("scope")).toBe(OAUTH_TEST_SCOPES.join(" "));
      // Without both of these Google returns no refresh token on a repeat grant, and an
      // `oauth2-refresh` credential with none is a Connection that dies at its first expiry [§2].
      // This plugin stands in for a Google Source and declares them, as the three Google plugins do.
      expect(url.searchParams.get("access_type")).toBe("offline");
      expect(url.searchParams.get("prompt")).toBe("consent");

      expect((await readConnection(fixture, connectionId)).state).toBe("connecting");
    });

    it("sends a provider that declares no authorize extras neither access_type nor prompt", async () => {
      // The two used to be hard-coded into the flow for everyone.
      // They are Google's; a provider that declared none gets the flow's own seven and nothing else.
      const fixture = await enrol();

      const { authorizeUrl } = await start(fixture, {}, OAUTH_TEST_PLAIN_SOURCE_TYPE);

      const url = new URL(authorizeUrl);
      expect(url.searchParams.has("access_type")).toBe(false);
      expect(url.searchParams.has("prompt")).toBe(false);
      expect([...url.searchParams.keys()].sort()).toEqual([...RESERVED_AUTHORIZE_PARAMETERS].sort());
    });

    it("connects a grant whose token response carried no scope, as the scopes it asked for", async () => {
      // `scope` is *"OPTIONAL, if identical to the
      // scope requested by the client"*, so silence is a full grant — of the scopes recorded when
      // the flow began. It used to be read as a grant of nothing and refused every such connect.
      const fixture = await enrol();
      const flow = await start(fixture);
      provider.omitScopeNext = true;

      const callback = await travel(flow);

      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
      const connection = await readConnection(fixture, flow.connectionId);
      expect(connection.state).toBe("active");
      expect(connection.granted_scopes).toEqual(OAUTH_TEST_SCOPES);
    });

    it("refuses a token response whose scope is present and empty, because \"\" is not silence", async () => {
      // Present is the grant, even `""`, and a grant of nothing
      // misses every requested scope.
      const fixture = await enrol();
      const flow = await start(fixture);
      provider.grantScopes = [];

      const callback = await travel(flow);

      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=insufficient_scopes`);
      expect(await api.app.get(CredentialStore).open(fixture.scope, flow.connectionId)).toBeUndefined();
    });

    it("hands providerAccount the token response's other fields, untouched, and a provider is identified by them", async () => {
      // Fathom has no `/me`; its token response's
      // `user_id` is the only thing that names the caller. The parser used to drop it before any
      // plugin saw it. Now the OAuth callback hands the slot every field beyond the standard four,
      // and a plugin that makes no HTTP call at all can answer the account.
      const fixture = await enrol();
      const flow = await start(fixture, {}, OAUTH_TEST_TOKEN_IDENTIFIED_SOURCE_TYPE);
      const fields = { user_id: 987654, token_id: 42, created_at: 1_757_500_000, team: { id: 7, name: "Acme" } };
      provider.tokenResponseFields = fields;
      tokenIdentifiedSaw.length = 0;

      let callback: Response;
      try {
        callback = await travel(flow);
      } finally {
        provider.tokenResponseFields = {};
      }

      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
      // Exactly the provider's other fields, as its JSON had them: `token_type` is one; the two
      // tokens, `expires_in` and `scope` are not.
      expect(tokenIdentifiedSaw).toStrictEqual([{ ...fields, token_type: "Bearer" }]);
      expect((await readConnection(fixture, flow.connectionId)).provider_account_id).toBe("987654");
    });

    it("stores the state as a hash and the verifier sealed, and never the state itself", async () => {
      const fixture = await enrol();

      const { connectionId, authorizeUrl } = await start(fixture);
      const state = new URL(authorizeUrl).searchParams.get("state") ?? "";

      const { rows } = await schema.query<{
        state_sha256: string;
        code_verifier_encrypted: Buffer;
        requested_scopes: string[];
        purpose: string;
        used_at: string | null;
      }>("select * from oauth_states where connection_id = $1", [connectionId]);
      const row = rows[0];

      expect(row).toBeDefined();
      expect(row?.state_sha256).not.toContain(state);
      expect(row?.state_sha256).toMatch(/^[0-9a-f]{64}$/);
      // Sealed, not hashed: a PKCE verifier must be given *back* to the provider, so a hash could
      // not be spent [`oauth-states.table.ts`]. `0x01` is the cipher's format byte.
      expect(row?.code_verifier_encrypted?.[0]).toBe(0x01);
      expect(row?.code_verifier_encrypted?.toString("utf8")).not.toContain("verifier");
      expect(row?.requested_scopes).toEqual(OAUTH_TEST_SCOPES);
      expect(row?.purpose).toBe("connect");
      expect(row?.used_at).toBeNull();
    });

    it("attaches the credential, binds the provider account and records the granted scopes", async () => {
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      const connection = await readConnection(fixture, connectionId);
      expect(connection.state).toBe("active");
      // The primary email, lowercased — the one identity all three Google Sources can
      // produce under their own minimal scope.
      expect(connection.provider_account_id).toBe("person@example.test");
      expect(connection.granted_scopes).toEqual(OAUTH_TEST_SCOPES);
      expect(connection.connected_at).not.toBeNull();
      // A first connect has read nothing, so the next read is full and says why.
      expect(connection.sync_mode).toBe("full");
      expect(connection.sync_mode_reason).toBe("never_read");

      const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
      const secret = credential && JSON.parse(revealSourceSecret(credential));
      expect(secret.accessToken).toMatch(/^access-/);
      expect(secret.refreshToken).toMatch(/^refresh-/);
    });

    it("enqueues the first read at once, with no pulse behind it, and a reauthorize enqueues none", async () => {
      // No Device has pulsed this Vault.
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      const jobs = await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId);
      expect(jobs.map((job) => job.data)).toEqual([expect.objectContaining({ connectionId, afterConnect: true })]);

      // A reauthorize is not a first connect: the job above is removed and nothing replaces it.
      await withRefreshQueue(api.queuePrefix, (queue) => queue.remove(connectionReadJobId(connectionId)));
      await travel(await startReauthorize(fixture, connectionId));
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toEqual([]);
    });

    it("burns the state record, so the same callback URL cannot be replayed", async () => {
      // One conditional write, and zero rows is the refusal — the same shape
      // `POST /api/device/redeem` uses, because two callbacks racing must not both win.
      const fixture = await enrol();
      const { connectionId, authorizeUrl, cookie } = await start(fixture);
      const landed = await authorize(authorizeUrl);

      const first = await callbackWith(landed, cookie);
      const second = await callbackWith(landed, cookie);

      expect(first.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
      // Replayed, expired and unknown are **one** refusal with one code: a public route that
      // distinguished them would answer whether a given `state` exists.
      expect(second.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=link_expired`,
      );
      // And it did not undo the first: the Connection is still connected.
      expect((await readConnection(fixture, connectionId)).state).toBe("active");
    });

    it("carries no code, no token and no state in either landing it sends the browser to", async () => {
      // *"The query string carries **no** code, **no** token and **no** `state` — only
      // the Connection id, which is the user's own and which the SPA needs anyway."* Asserted over
      // **both** exits, because the failing one is where a well-meaning `?error=…` passthrough would
      // land: the provider's `error` is attacker-influenceable text on an unauthenticated response.
      //
      // Two Vaults, not one, so the two flows are independent of each other.
      const succeeding = await enrol();
      const failing = await enrol();

      const ok = await start(succeeding);
      const succeeded = await travel(ok);

      const started = await start(failing);
      provider.denyNext = true;
      const failed = await travel(started);

      const landings = [succeeded.headers.get("location") ?? "", failed.headers.get("location") ?? ""];
      expect(landings[0]).toContain("connect=ok");
      expect(landings[1]).toContain("connect=failed&reason=denied");
      for (const location of landings) {
        expect(location).not.toMatch(/code=/);
        expect(location).not.toMatch(/state=/);
        expect(location).not.toMatch(/token/i);
        // The one identifier it may carry, and it is the caller's own.
        expect(new URL(location).origin).toBe(TEST_PUBLIC_ORIGIN);
      }
    });

    it("⚠ refuses `typed_name` on the redirect create too, for a Source that never declared it can name no account", async () => {
      // The oauth-test plugin's display is `{ name, blurb }` and nothing else — it never declares
      // `accountNameless`, so this is a person's OAuth-connected Source (Jira, Notion, Slack…)
      // reached by a hand-written request, mirroring the pasted-key refusal below.
      const fixture = await enrol();

      const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: OAUTH_TEST_SOURCE_TYPE,
        typed_name: "The one on the laptop",
        config: {},
      });

      expect(response.status).toBe(409);
      const body = (await response.json()) as { details?: Record<string, unknown> };
      expect(body.details?.reason).toBe("name_not_allowed");
      // Refused before the row is written: `beginConnect` never ran.
      const { rows } = await schema.query<{ n: string }>(
        "select count(*)::text as n from connections where vault_id = $1",
        [fixture.scope.vaultId],
      );
      expect(rows[0]?.n).toBe("0");
    });
  });

  // ── Every refusal, and what it does not do ─────────────────────────────────────────────────────

  /**
   * ⚠⚠ **A refusal past the burn ends the flow's Connection, and until this branch it ended
   * nothing** [F7].
   *
   * `complete()` burns the `state` record **first**, before anything is judged, so that no failure
   * leaves a value an attacker can retry. `AbandonedFlowsService.sweep` repairs a Connection only
   * while its record is *unused* — so every refusal below was invisible to the sweep, which then
   * deleted the burned row and took the last pointer to the stranded Connection with it. The person
   * was left with a permanent *Connecting…* card and no button on it, because the SPA offers
   * *Reconnect* on `needs_reconnect` alone. The most ordinary ending this route has — pressing
   * *Cancel* — was one of them.
   *
   * So each test below asserts **two** things now: the reason the browser is told, and that the
   * Connection has an ending. The ending is not new policy — it is the sweep's own table applied at
   * the moment the flow is known to be over rather than ten minutes later, which is why a first
   * connect is removed and a reconnect that started from `disconnected` goes back there.
   */
  describe("what a refused flow leaves behind", () => {
    it("removes the Connection and lands on the list when the user cancels", async () => {
      const fixture = await enrol();
      const flow = await start(fixture);
      const connectionId = flow.connectionId;
      provider.denyNext = true;

      const callback = await travel(flow);

      // The landing names no Connection, because there is none to name: `/app/sources/:id` would answer
      // `404` for a row that no longer exists, so the reason is carried to the list instead.
      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=denied`);
      expect((await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`)).status).toBe(404);
      // And the burned record went with it — `oauth_states.connection_id` is `on delete cascade`, so
      // the sweep has one fewer row to collect rather than one more row to fail to repair.
      const { rows } = await schema.query("select 1 from oauth_states where connection_id = $1", [connectionId]);
      expect(rows).toHaveLength(0);
    });

    it("refuses a partial grant before attaching anything", async () => {
      // ⚠ **Order is the load-bearing part.** A partially-scoped token attached and then judged would
      // have already replaced a good credential. This asserts the token was dropped, not stored.
      const fixture = await enrol();
      const flow = await start(fixture);
      const connectionId = flow.connectionId;
      provider.grantScopes = [OAUTH_TEST_SCOPES[0] as string];

      const callback = await travel(flow);

      expect(callback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=insufficient_scopes`,
      );
      // Nothing was attached — and the row that would have carried it is gone, so the credential
      // question is asked of an id that no longer resolves, which is the strongest form of the
      // assertion this test always wanted.
      expect(await api.app.get(CredentialStore).open(fixture.scope, connectionId)).toBeUndefined();
      expect((await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`)).status).toBe(404);
    });

    it("refuses a re-authorization that landed on a different provider account", async () => {
      // "That is a *new Connection*, not a reconnect." Without the guard a second
      // account's contents pour into the first account's paths in the Vault.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      provider.account = "somebody-else@example.test";

      const callback = await travel(await startReauthorize(fixture, connectionId));
      provider.account = "person@example.test";

      expect(callback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=failed&reason=different_account&vault=${fixture.scope.vaultId}`,
      );
      const connection = await readConnection(fixture, connectionId);
      // ⚠ Still `active`, still bound to the first account, and still holding its live credential:
      // a refusal moves nothing.
      expect(connection.state).toBe("active");
      expect(connection.provider_account_id).toBe("person@example.test");
    });

    it("refuses a grant that carried no refresh token, rather than storing a Connection that dies", async () => {
      // ⚠ `JSON.stringify` drops an `undefined` field, so an omitted `refresh_token` used to produce
      // an `active` Connection whose secret document simply had no `refreshToken` — the user was
      // told it worked and it died at the first access-token expiry, an hour later. An
      // `oauth2-refresh` credential with nothing to renew from is a contradiction, not a degraded
      // state.
      const fixture = await enrol();
      const flow = await start(fixture);
      provider.withholdRefreshTokenNext = true;

      const callback = await travel(flow);

      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=provider_error`);
      expect(await api.app.get(CredentialStore).open(fixture.scope, flow.connectionId)).toBeUndefined();
      expect((await asBrowser(fixture, "GET", `/api/dashboard/connections/${flow.connectionId}/config`)).status).toBe(404);
    });

    it("returns a refused reconnect to disconnected, rather than parking it in connecting for ever", async () => {
      // ⚠ The other half of the same hole, and the one no sweep could ever have repaired either
      // [F7]. `beginReconnect` really does move a `disconnected` Connection to `connecting`, so a
      // refusal at the callback leaves it there — with a spent `state` record, which is precisely
      // what `AbandonedFlowsService` reads to decide there is nothing to repair. The row then had a
      // card saying *Connecting…* for ever, on a Connection the person had deliberately ended.
      //
      // The ending is the sweep's own: back to `disconnected`, a transition the table already
      // declares, and no landing that names a row with no card.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);
      const started = await startReauthorize(fixture, connectionId);
      expect((await readConnection(fixture, connectionId)).state).toBe("connecting");
      provider.denyNext = true;

      const callback = await travel(started);

      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=denied`);
      expect((await readConnection(fixture, connectionId)).state).toBe("disconnected");
      // And it is reconnectable again — the ending put it back somewhere `reauthorize` can start
      // from, which is the whole difference between an ending and a strand.
      await travel(await startReauthorize(fixture, connectionId));
      expect((await readConnection(fixture, connectionId)).state).toBe("active");
    });

    it("leaves an active Connection exactly where it was when its re-authorization is refused", async () => {
      // The third row of the sweep's table, and the one the law protects: a person who closed a
      // consent screen has told us nothing about their Connection. This is also the
      // only refusal that still names a Connection in the landing, because it is the only one whose
      // Connection still has a card.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      provider.grantScopes = [OAUTH_TEST_SCOPES[0] as string];

      const callback = await travel(await startReauthorize(fixture, connectionId));

      expect(callback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=failed&reason=insufficient_scopes&vault=${fixture.scope.vaultId}`,
      );
      const connection = await readConnection(fixture, connectionId);
      expect(connection.state).toBe("active");
      expect(connection.provider_account_id).toBe("person@example.test");
      expect(await api.app.get(CredentialStore).open(fixture.scope, connectionId)).toBeDefined();
    });

    it("redirects rather than answering 500 when the Connection moved under the flow", async () => {
      // ⚠ `complete()` used to catch `ProviderAccountMismatch` and nothing else, so every other
      // lifecycle error escaped as a `500` — *after* the `state` was burned and *after* the provider
      // had issued a live refresh token that was then dropped unrevoked, on a URL carrying an
      // authorization code, with no landing and no way back into the flow.
      //
      // `disconnected -> active` is excluded from the transition table on purpose, so disconnecting
      // mid-flow is the deterministic way to reach `InvalidConnectionTransition` from here.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      const reauthorized = await startReauthorize(fixture, connectionId);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);

      const callback = await travel(reauthorized);

      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=failed&reason=provider_error&vault=${fixture.scope.vaultId}`,
      );
      expect((await readConnection(fixture, connectionId)).state).toBe("disconnected");
    });

    it("answers link_expired for a state that never existed, and names no Connection", async () => {
      // The browser genuinely started *a* flow and is carrying its cookie; the `state` in the query
      // is not that flow's. So the cookie check is what refuses — which is why the assertion below
      // is `wrong_browser` and not `link_expired`, and why the *second* half of this test, with a
      // cookie that does hold the value, is the one that reaches the record at all.
      const fixture = await enrol();
      const flow = await start(fixture);
      const stranger = await fetch(`${api.baseUrl}/api/oauth/callback?code=x&state=never-issued`, {
        redirect: "manual",
        headers: { cookie: flow.cookie },
      });
      expect(stranger.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=wrong_browser`,
      );

      // And a `state` this browser *does* hold, whose record has been deleted underneath it: past
      // the cookie, refused by the record, and the answer names no Connection.
      const held = new URL(flow.authorizeUrl).searchParams.get("state") ?? "";
      await schema.query("delete from oauth_states where connection_id = $1", [flow.connectionId]);
      const response = await fetch(`${api.baseUrl}/api/oauth/callback?code=x&state=${encodeURIComponent(held)}`, {
        redirect: "manual",
        headers: { cookie: flow.cookie },
      });

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=link_expired`,
      );
      // No-store on every exit: the URL that reached us carries an authorization code, and a cached
      // response for it is a replayable one.
      expect(response.headers.get("cache-control")).toBe("no-store");
    });

    it("answers link_expired for a state whose window has closed, without a session anywhere", async () => {
      const fixture = await enrol();
      const { connectionId, authorizeUrl, cookie } = await start(fixture);
      const landed = await authorize(authorizeUrl);
      // Ten minutes is `SIGN_IN_COOKIE_TTL_MS` — one constant for *how long an OAuth round trip may
      // take*, shared with sign-in so a window that proves short moves for both.
      await schema.query("update oauth_states set expires_at = $1 where connection_id = $2", [
        new Date(Date.now() - OAUTH_FLOW_TTL_MS),
        connectionId,
      ]);

      const callback = await callbackWith(landed, cookie);

      expect(callback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=link_expired`,
      );
      // And the row was **not** burned by a failed attempt — `used_at` stays null, because the
      // conditional write matched nothing. The sweep is what collects it.
      const { rows } = await schema.query<{ used_at: string | null }>(
        "select used_at from oauth_states where connection_id = $1",
        [connectionId],
      );
      expect(rows[0]?.used_at).toBeNull();
    });
  });

  // ── The callback's ownership comes from the record ─────────────────────────────────────────────

  describe("the third unauthenticated write", () => {
    it("completes with no session cookie of any kind, carrying only the per-flow one", async () => {
      // ⚠ The ruling still holds, and this is what holds it: ownership comes from the `state` record
      // and **not** from a session, so the flow works in a private window, a second browser profile,
      // or after ITP has eaten the session. What the request below carries is the per-flow cookie
      // `POST /connections` wrote ten seconds earlier — which is not a session, authenticates
      // nobody, and cannot be missing in a browser that made that request.
      const fixture = await enrol();
      const { connectionId, authorizeUrl, cookie } = await start(fixture);
      const landed = await authorize(authorizeUrl);

      const callback = await callbackWith(landed, cookie);

      expect(cookie.startsWith("session_connect=")).toBe(true);
      expect(cookie).not.toContain("session=");
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
      expect((await readConnection(fixture, connectionId)).state).toBe("active");
    });

    /**
     * §0.a asked what a **stolen** `state` buys and answered, correctly, that a session cookie adds
     * nothing — `SameSite=Lax` sends it on a top-level redirect anyway. The direction it did not ask
     * about is a **planted** one:
     *
     * 1. the attacker registers, which is open to anyone;
     * 2. they `POST /connections` with an empty selection — all of Drive, shared drives included —
     *    and receive an `authorize_url` carrying **their** `state` and **their** `code_challenge`;
     * 3. they send it to a victim as *"reconnect your Drive"*. The victim needs no account here;
     * 4. the victim completes a genuine consent screen for the genuine application;
     * 5. the callback burns the attacker's record, so the scope minted is the **attacker's** Vault;
     * 6. PKCE passes — the flow really is the attacker's — and `redirect_uri` is fixed. Both
     *    existing defences are satisfied by construction;
     * 7. `providerAccount` answers the victim's email, `provider_account_id` is null on a fresh
     *    connect, so it binds, and the victim's refresh token lands on the attacker's Connection.
     *
     * The attacker would then hold `drive.readonly` over the victim's whole Drive, synced into their
     * Vault and exported to their Device — and this product **never revokes**, so it
     * would persist until the victim visited `myaccount.google.com` themselves.
     *
     * The victim's browser holds no cookie for the attacker's flow and cannot be made to, so the
     * callback refuses **before** the record is looked up: nothing is burned, and the code is never
     * exchanged.
     */
    it("refuses a state planted in a victim's browser, and spends nothing doing it", async () => {
      const attacker = await enrol();
      const victim = await enrol();

      // Step 2 — an empty config, which for a real Drive Source is the whole corpus.
      const planted = await start(attacker, {});
      // Steps 3 and 4: the victim's browser travels the link. It carries whatever a victim's browser
      // carries — their own session and their own CSRF token, and no flow cookie for this flow,
      // because they never started one.
      const victimsBrowser = `session=${victim.browser.session}; session_csrf=${victim.browser.csrf}`;

      const callback = await callbackWith(await authorize(planted.authorizeUrl), victimsBrowser);

      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=wrong_browser`,
      );

      // Step 7, undone: the attacker's Connection never went `active`, bound no provider account and
      // holds no credential.
      const connection = await readConnection(attacker, planted.connectionId);
      expect(connection.state).toBe("connecting");
      expect(connection.provider_account_id).toBeNull();
      expect(connection.granted_scopes).toBeNull();
      expect(await api.app.get(CredentialStore).open(attacker.scope, planted.connectionId)).toBeUndefined();

      // ⚠ And nothing was spent: the record is unburned, because the refusal happens before the
      // lookup. That is also what makes `wrong_browser` safe to distinguish from `link_expired` — it
      // is decided from the cookie alone and answers nothing about whether the record exists.
      const { rows } = await schema.query<{ used_at: string | null }>(
        "select used_at from oauth_states where connection_id = $1",
        [planted.connectionId],
      );
      expect(rows[0]?.used_at).toBeNull();
      // The code was never presented, so no live refresh token was ever issued for this grant.
      expect(provider.tokenRequests.some((form) => form.grant_type === "authorization_code" && form.code === "")).toBe(
        false,
      );
    });

    it("refuses a callback carrying no cookie at all, with the same answer", async () => {
      // Absent and present-and-wrong are **one** refusal, for the reason unknown/expired/replayed
      // are one: a public route that distinguished them would answer questions about values it was
      // handed. This is also the shape of a legitimate flow finished in a different browser.
      const fixture = await enrol();
      const flow = await start(fixture);

      const callback = await callbackWith(await authorize(flow.authorizeUrl), undefined);

      expect(callback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=wrong_browser`,
      );
      expect((await readConnection(fixture, flow.connectionId)).state).toBe("connecting");
    });

    it("refuses a cookie that holds a different flow, and one that is simply not ours", async () => {
      const fixture = await enrol();
      const mine = await start(fixture);
      const other = await start(await enrol());

      const withAnotherFlow = await callbackWith(await authorize(mine.authorizeUrl), other.cookie);
      // A second flow in the same Vault, over a different Source, so the two do not collide.
      const withRubbish = await callbackWith(
        await authorize((await start(fixture, {}, OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE)).authorizeUrl),
        "session_connect=v1.not.a.cookie",
      );

      for (const response of [withAnotherFlow, withRubbish]) {
        expect(response.headers.get("location")).toBe(
          `${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=wrong_browser`,
        );
      }
    });

    it("lets the same browser finish a flow it started in the wrong browser first", async () => {
      // ⚠ The consequence of refusing **before** the burn, and it is the reason for that ordering: a
      // person who opened the link in the wrong browser has not destroyed their own flow. They open
      // the right one, inside the same ten minutes, and finish.
      const fixture = await enrol();
      const flow = await start(fixture);
      const landed = await authorize(flow.authorizeUrl);

      const wrong = await callbackWith(landed, undefined);
      const right = await callbackWith(landed, flow.cookie);

      expect(wrong.headers.get("location")).toContain("reason=wrong_browser");
      expect(right.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`,
      );
    });

    it("carries several flows at once, so a second tab does not break the first", async () => {
      // The cookie holds a bounded list rather than one value: two tabs connecting two Sources is an
      // ordinary thing a person does, and a single slot would have made the second break the first.
      const fixture = await enrol();
      const first = await start(fixture);
      // The browser presents what it already holds; the second response carries both.
      const secondResponse = await asBrowser(
        fixture,
        "POST",
        "/api/dashboard/connections",
        { source_type: OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE, config: {} },
        first.cookie,
      );
      expect(secondResponse.status).toBe(201);
      const second = createConnectionResponseSchema.parse(await secondResponse.json());
      const both = flowCookieOf(secondResponse);

      const secondCallback = await callbackWith(await authorize(second.authorize_url), both);
      const firstCallback = await callbackWith(await authorize(first.authorizeUrl), both);

      expect(secondCallback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/sources/${second.connection_id}?connect=ok&vault=${fixture.scope.vaultId}`,
      );
      expect(firstCallback.headers.get("location")).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/sources/${first.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`,
      );
    });

    it("writes the cookie HttpOnly, Lax and Path=/, and never with a Domain", async () => {
      // `Lax` and never `Strict`, or the provider's cross-site top-level redirect
      // would not carry it and every flow would be refused. No `Domain`, which is half of what the
      // `__Host-` prefix buys — and the name is derived from the session cookie's, so the boot
      // invariant that puts `__Host-` on that one covers this one too.
      const fixture = await enrol();
      const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: OAUTH_TEST_SOURCE_TYPE,
        config: {},
      });

      const header = response.headers.getSetCookie().find((one) => one.startsWith("session_connect="));
      expect(header).toContain("HttpOnly");
      expect(header).toContain("SameSite=Lax");
      expect(header).toContain("Path=/");
      expect(header).not.toContain("Domain=");
      // Its window is the flow's own ten minutes, so the cookie cannot outlive the record it speaks
      // for [`connect-flow-cookie.ts`].
      expect(header).toContain(`Max-Age=${OAUTH_FLOW_TTL_MS / 1000}`);
    });

    it("takes the Vault from the record, so a stolen state cannot reach another Vault's Connection", async () => {
      // A `state` names its own Vault and its own Connection, and nothing in the query string can
      // change either. The other Vault's owner sees nothing happen to their Connection.
      const mine = await enrol();
      const theirs = await enrol();
      const theirConnection = await connect(theirs);

      // The collection is the dashboard's — the connect path's own list did not survive the collapse
      // of the two surfaces, and this is the list a person's screen actually renders.
      const listed = await asBrowser(mine, "GET", "/api/dashboard/connections");
      const body = dashboardConnectionsResponseSchema.parse(await listed.json());
      expect(body.connections.map((one) => one.id)).not.toContain(theirConnection);
      expect((await asBrowser(mine, "GET", `/api/dashboard/connections/${theirConnection}/config`)).status).toBe(404);
    });
  });

  // ── The catalog ────────────────────────────────────────────────────────────────────────────────

  describe("GET /catalog", () => {
    it("returns generated JSON Schema, unmangled by the wire's case edge", async () => {
      const fixture = await enrol();

      const response = await asBrowser(fixture, "GET", "/api/dashboard/catalog");
      const body = catalogResponseSchema.parse(await response.json());
      const entry = body.sources.find((one) => one.source_type === OAUTH_TEST_SOURCE_TYPE);

      expect(entry?.auth_kind).toBe("oauth2-refresh");
      expect(entry?.scopes).toEqual(OAUTH_TEST_SCOPES);
      expect(entry?.available).toBe(true);
      expect(entry?.unavailable_reason).toBeNull();
      // ⚠ Generated from the same `z.object` that validates the POST body  — and its
      // *JSON Schema keywords* are intact. The global interceptor would have rewritten
      // `additionalProperties` to `additional_properties`, which is why this route writes its own
      // body [`connections.controller.ts`].
      expect(entry?.config_schema).toMatchObject({ type: "object" });
      expect(JSON.stringify(entry?.config_schema)).not.toContain("additional_properties");
      expect(Object.keys((entry?.config_schema as { properties: object }).properties)).toContain("selection");
      // Never returned: the SPA contacts no provider directly, and a wire field nobody reads is a
      // wire field somebody will one day trust.
      expect(entry).not.toHaveProperty("token_endpoint");
      expect(entry).not.toHaveProperty("authorization_endpoint");
      expect(entry).not.toHaveProperty("api_hosts");
    });
  });

  // ── Selection: the config write and the browse tree ────────────────────────────────────────────

  describe("in-Source selection", () => {
    it("browses a Source's own tree through the Source Runtime's transport", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, { selection: ["root-work"] });

      const roots = browseResponseSchema.parse(
        await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse`)).json(),
      );
      expect(roots.nodes.map((node) => node.id)).toEqual(["root"]);
      expect(roots.nodes[0]?.kind).toBe("root");

      const children = browseResponseSchema.parse(
        await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse?node=root`)).json(),
      );
      // The route's overlay on top of what the plugin answered: the plugin cannot see the selection,
      // because it is handed a session and not the config.
      expect(children.nodes.find((node) => node.id === "root-work")?.selected).toBe(true);
      expect(children.nodes.find((node) => node.id === "root-note")?.selected).toBe(false);

      const inherited = browseResponseSchema.parse(
        await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse?node=root-work`)).json(),
      );
      // Everything under a selected folder is included and cannot be individually unpicked.
      expect(inherited.nodes.every((node) => node.selected_via_ancestor)).toBe(true);

      // A plugin that serves no settings — Drive's shape — still
      // gets the field on every node, empty, so a client never has to ask whether it is there.
      for (const node of [...roots.nodes, ...children.nodes, ...inherited.nodes]) {
        expect(node.settings, node.id).toEqual([]);
      }
    });

    /**
     * **Per-node settings ride the browse tree**. The
     * Source is `oauth-test-source-node-settings`, which knows nothing about tables: the overlay and
     * the reserved key are generic, and that is the property under test.
     */
    describe("per-node settings [postgres-connector spec §9.4]", () => {
      const putConfig = (fixture: TestAccountFixture, connectionId: string, config: Record<string, unknown>) =>
        asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, { config });

      const browseRoot = async (fixture: TestAccountFixture, connectionId: string) =>
        browseResponseSchema.parse(
          await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse?node=root`)).json(),
        );

      it("⚠ round-trips node_settings byte for byte through the wire edge [§17 C13]", async () => {
        // A map keyed by node id would come back as `public.orderItems`: the edge renames object keys
        // recursively and leaves values alone. A list keeps every node id and setting key a value.
        const fixture = await enrol();
        const connectionId = await connect(fixture, {}, OAUTH_TEST_NODE_SETTINGS_SOURCE_TYPE);
        const nodeSettings = [{ node: "public.order_items", key: "order_by", value: "created_at" }];

        const response = await putConfig(fixture, connectionId, { selection: [], node_settings: nodeSettings });

        expect(response.status).toBe(200);
        const served = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`);
        const text = await served.text();
        // Every key and every value exactly as sent. The one thing that does not survive is the order
        // of the keys inside an entry: jsonb stores an object's keys shortest first (`key`, `node`,
        // `value`), which no JSON reader sees.
        expect(connectionSchema.parse(JSON.parse(text)).config["node_settings"]).toStrictEqual(nodeSettings);
        for (const pair of ['"node":"public.order_items"', '"key":"order_by"', '"value":"created_at"']) {
          expect(text).toContain(pair);
        }
        expect(text).not.toContain("orderItems");
        expect(text).not.toContain("orderBy");
      });

      it("overlays what config holds onto the plugin's defaults, for declared keys only", async () => {
        const fixture = await enrol();
        const connectionId = await connect(fixture, {}, OAUTH_TEST_NODE_SETTINGS_SOURCE_TYPE);
        await putConfig(fixture, connectionId, {
          node_settings: [
            { node: "root-note", key: "order_by", value: "created_at" },
            { node: "root-note", key: "direction", value: "asc" },
            // Two entries for one (node, key): the last wins.
            { node: "root-note", key: "direction", value: "desc" },
            // A key the plugin never declared: not overlaid, and the setting it names is not served.
            { node: "root-note", key: "colour", value: "blue" },
            // A node not on this page, and not selected: kept, never validated.
            { node: "elsewhere", key: "order_by", value: "whatever" },
          ],
        });

        const page = await browseRoot(fixture, connectionId);

        const note = page.nodes.find((node) => node.id === "root-note");
        expect(note?.settings.map((setting) => [setting.key, setting.value])).toEqual([
          ["order_by", "created_at"],
          ["direction", "desc"],
        ]);
        expect(note?.settings[0]?.options.map((option) => option.value)).toEqual(["key", "created_at"]);
        // A folder the plugin serves no settings on stays `[]`, whatever config holds.
        expect(page.nodes.find((node) => node.id === "root-work")?.settings).toEqual([]);
        // The browse wrote nothing: what was stored is still stored, the undeclared entry included.
        expect((await readConnection(fixture, connectionId)).config["node_settings"]).toHaveLength(5);
      });

      it("serves the plugin's defaults where config holds nothing for the node", async () => {
        const fixture = await enrol();
        const connectionId = await connect(fixture, {}, OAUTH_TEST_NODE_SETTINGS_SOURCE_TYPE);

        const note = (await browseRoot(fixture, connectionId)).nodes.find((node) => node.id === "root-note");

        expect(note?.settings.map((setting) => [setting.key, setting.value])).toEqual([
          ["order_by", "key"],
          ["direction", "asc"],
        ]);
      });

      it("serves a stored value that is no longer among the options as it is stored [§17 C38]", async () => {
        // A sort column dropped since it was picked: no extra field says so. The value outside the
        // options is the whole signal, and the SPA shows it as gone.
        const fixture = await enrol();
        const connectionId = await connect(fixture, {}, OAUTH_TEST_NODE_SETTINGS_SOURCE_TYPE);
        await putConfig(fixture, connectionId, {
          node_settings: [{ node: "root-note", key: "order_by", value: "dropped_column" }],
        });

        const note = (await browseRoot(fixture, connectionId)).nodes.find((node) => node.id === "root-note");
        const orderBy = note?.settings.find((setting) => setting.key === "order_by");

        expect(orderBy?.value).toBe("dropped_column");
        expect(orderBy?.options.map((option) => option.value)).not.toContain("dropped_column");
      });
    });

    it("sets force_full_next_read on a config write and deletes nothing", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, { selection: ["a", "b"] });
      await schema.query("update connections set cursor = 'page-3' where id = $1", [connectionId]);

      const response = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
        config: { selection: ["a"] },
      });

      expect(response.status).toBe(200);
      const { connection } = (await response.json()) as { connection: unknown };
      const parsed = connectionSchema.parse(connection);
      expect(parsed.config).toEqual({ selection: ["a"] });
      expect(parsed.sync_mode).toBe("full");
      expect(parsed.sync_mode_reason).toBe("selection_changed");
      // ⚠ **Narrowing does not invalidate the cursor**: it is still a valid
      // position in the change log for the subtree that remains. What is needed is a *complete* read,
      // because only a complete read may delete.
      const { rows } = await schema.query<{ cursor: string | null; force_full_next_read: boolean }>(
        "select cursor, force_full_next_read from connections where id = $1",
        [connectionId],
      );
      expect(rows[0]?.cursor).toBe("page-3");
      expect(rows[0]?.force_full_next_read).toBe(true);
    });

    it("clears the cursor when a config write widens the selection", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, { selection: ["a"] });
      await schema.query("update connections set cursor = 'page-3' where id = $1", [connectionId]);

      await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, { config: { selection: ["a", "b"] } });

      const { rows } = await schema.query<{ cursor: string | null }>(
        "select cursor from connections where id = $1",
        [connectionId],
      );
      expect(rows[0]?.cursor).toBeNull();
    });

    /**
     * **The widening law's second clause, and every test in here is generic**. The Source is `oauth-test-source-always-full`, whose config declares a
     * `horizonDays` and knows nothing about Slack — which is the property under test as much as
     * any assertion is: `ConnectService` reads one reserved key and never learns what a channel is.
     *
     * ⚠ The asymmetry is the opposite of `selectionIdsOf`'s, deliberately: **anything unreadable
     * answers *widened***, because over-detecting costs one discarded cursor and under-detecting
     * loses the corpus — the days a person just paid for are never enumerated and nothing says so.
     */
    describe("the horizon", () => {
      const withHorizon = async (fixture: TestAccountFixture, horizonDays: number): Promise<string> => {
        const connectionId = await connect(fixture, { horizonDays }, OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE);
        await schema.query("update connections set cursor = 'page-3' where id = $1", [connectionId]);
        return connectionId;
      };

      const cursorOf = async (connectionId: string): Promise<string | null> => {
        const { rows } = await schema.query<{ cursor: string | null }>(
          "select cursor from connections where id = $1",
          [connectionId],
        );
        return rows[0]?.cursor ?? null;
      };

      it("clears the cursor when a config write widens the horizon", async () => {
        const fixture = await enrol();
        const connectionId = await withHorizon(fixture, 14);

        const response = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
          config: { horizonDays: 30 },
        });

        expect(response.status).toBe(200);
        expect(await cursorOf(connectionId)).toBeNull();
      });

      it("⚠ treats a write that narrows the selection and widens the horizon as a widening", async () => {
        // One write, two clauses, and either one on its own is enough: the stored position is a lie
        // about what this Connection may now see the moment the horizon moves outward.
        const fixture = await enrol();
        const connectionId = await connect(
          fixture,
          { selection: ["a", "b"], horizonDays: 14 },
          OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE,
        );
        await schema.query("update connections set cursor = 'page-3' where id = $1", [connectionId]);

        await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
          config: { selection: ["a"], horizonDays: 30, confirm_narrowing: false },
        });

        expect(await cursorOf(connectionId)).toBeNull();
      });

      it("leaves the cursor alone for a Source that declares no horizon at all", async () => {
        // Absent on both sides is **not** widened, and it is the common case rather than an edge:
        // every Source without a horizon takes this arm on every config write it ever receives.
        const fixture = await enrol();
        const connectionId = await connect(fixture, { selection: ["a", "b"] });
        await schema.query("update connections set cursor = 'page-3' where id = $1", [connectionId]);

        await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
          config: { selection: ["a"] },
        });

        expect(await cursorOf(connectionId)).toBe("page-3");
      });

      it("⚠⚠ refuses a narrowing before the write, and the refusal changes nothing", async () => {
        const fixture = await enrol();
        const connectionId = await withHorizon(fixture, 30);

        const response = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
          config: { horizonDays: 7 },
        });

        expect(response.status).toBe(409);
        const body = (await response.json()) as { error: string; details: Record<string, unknown> };
        expect(body.details["reason"]).toBe("horizon_narrowing_requires_confirmation");
        // ⚠ The sentence the client renders **verbatim**, and it is the server that authors it: one
        // author, and it is the route, because the route is what enforces the deletion.
        expect(String(body.details["narrowing_warning"])).toContain("cannot be undone");
        // Before the write: the stored config and the cursor are exactly what they were, so a person
        // who reads the warning and stops is where they started.
        //
        // ⚠ **`horizon_days` and not `horizonDays`, and that is the *wire* speaking rather than
        // the column.** The global response interceptor snake-cases every key it walks, and it walks
        // into the plugin's own `config` bag — which no Source noticed until one had a config key of
        // more than one word (`selection` and `folder` are single words). The edge is symmetric, so
        // a document served and sent straight back round-trips exactly; what it costs is that the
        // served bag's keys are **not** the property names in the `config_schema` served beside it.
        // Written down here because this is where a reader meets it.
        expect((await readConnection(fixture, connectionId)).config).toEqual({ selection: [], horizon_days: 30 });
        expect(await cursorOf(connectionId)).toBe("page-3");
      });

      it("lets the same write through when it is re-sent with the confirmation", async () => {
        const fixture = await enrol();
        const connectionId = await withHorizon(fixture, 30);

        const response = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
          config: { horizonDays: 7 },
          confirm_narrowing: true,
        });

        expect(response.status).toBe(200);
        expect((await readConnection(fixture, connectionId)).config).toEqual({ selection: [], horizon_days: 7 });
        // ⚠ **A narrowing does not invalidate the cursor** — it is still a valid position for the
        // part of the corpus that remains, and what the deletion needs is a *complete* read.
        expect(await cursorOf(connectionId)).toBe("page-3");
      });

      it("does not gate a widening, and does not gate a write that leaves the horizon alone", async () => {
        const fixture = await enrol();
        const connectionId = await withHorizon(fixture, 14);

        const widened = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
          config: { horizonDays: 30 },
        });
        const unchanged = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
          config: { horizonDays: 30, selection: ["a"] },
        });

        expect(widened.status).toBe(200);
        expect(unchanged.status).toBe(200);
      });
    });

    it("reports a selected node the provider no longer resolves, rather than dropping it", async () => {
      // ⚠  *"A selected id that no longer resolves is kept and reported, never
      // silently dropped."* The keeping half already worked — `config.selection` is untouched — and
      // nothing computed or exposed the reporting half, so a user whose selected folder was deleted
      // simply stopped receiving that subtree with no signal at all.
      const fixture = await enrol();
      const connectionId = await connect(fixture, { selection: ["root-work"] });
      provider.goneNext = true;

      const response = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse?node=root-work`);

      expect(response.status).toBe(200);
      const body = browseResponseSchema.parse(await response.json());
      expect(body.unresolvable).toEqual(["root-work"]);
      expect(body.nodes).toEqual([]);
      // Kept: the selection is not edited by a failed browse, so a folder restored from the trash
      // comes back on its own.
      expect((await readConnection(fixture, connectionId)).config).toEqual({ selection: ["root-work"] });
      // And an ordinary page says so explicitly rather than omitting the field.
      const ordinary = browseResponseSchema.parse(
        await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse`)).json(),
      );
      expect(ordinary.unresolvable).toEqual([]);
    });

    it("ends a browse the provider never answers, instead of pinning the handler", async () => {
      // ⚠ The abort used to live in a `finally`, which runs *after* the await it was meant to bound
      // — so a pagination that never returns held an HTTP handler and its database connection for as
      // long as the provider cared to hang. The deadline is passed explicitly here so the test is a
      // second long rather than thirty; the route passes `BROWSE_DEADLINE_MS`.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      provider.hangNext = true;

      const thrown = await api.app
        .get(ConnectService)
        .browse(fixture.scope, connectionId, null, undefined, { deadlineMs: 250 })
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(thrown).toBeInstanceOf(ApiError);
      expect((thrown as ApiError).getStatus()).toBe(504);
    });

    it("refuses a node id shaped like a query rather than like an id", async () => {
      // Defence in depth, at the edge, for a value a plugin puts into a provider's own query
      // language — Drive builds `'<id>' in parents` [`sources/google-drive`]. A provider object id
      // is one opaque token; a quote or a space means this is not one.
      const fixture = await enrol();
      const connectionId = await connect(fixture);

      const quoted = await asBrowser(
        fixture,
        "GET",
        `/api/dashboard/connections/${connectionId}/browse?node=${encodeURIComponent("x' or '1'='1")}`,
      );

      expect(quoted.status).toBe(404);
    });

    it("says a Source with no incremental read is not_supported, not never_read", async () => {
      // ⚠  The build dropped `not_supported`, so an `alwaysFull` Connection with
      // completed reads behind it answered `never_read` — which the contract defines as *"no read
      // has completed yet"*, and which the parallel UI worktree reads from the contract rather than
      // from the ticket.
      const fixture = await enrol();
      const connectionId = await connect(fixture, {}, OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE);
      // A completed read: a stored cursor and a full read behind it. `never_read` would now be a lie
      // twice over.
      await schema.query("update connections set cursor = 'page-9', last_full_read_at = now() where id = $1", [
        connectionId,
      ]);

      const connection = await readConnection(fixture, connectionId);

      expect(connection.sync_mode).toBe("full");
      expect(connection.sync_mode_reason).toBe("not_supported");
    });

    it("refuses a config the plugin's own schema refuses", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);

      const response = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
        config: { selection: "not-a-list" },
      });

      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("validation_failed");
    });
  });

  // ── Disconnect ─────────────────────────────────────────────────────────────────────────────────

  describe("disconnect", () => {
    it("deletes our copy, calls no revocation endpoint, and says so", async () => {
      // ⚠ **The product promise.** Google's revocation is project-wide, so revoking on disconnect of
      // one Google Source would destroy the user's other four Credentials — we call nothing, the
      // grant stays live at the provider, and the confirmation must say that out loud. Hiding it
      // would be the dishonest half of an honest decision.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      const tokenCallsBefore = provider.tokenRequests.length;

      const response = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);

      expect(response.status).toBe(200);
      const body = disconnectResponseSchema.parse(await response.json());
      expect(body.connection.state).toBe("disconnected");
      expect(body.provider_grant_remains).toBe(true);
      expect(body.provider_permissions_url).toBe("https://myaccount.google.com/permissions");
      // Nothing was sent to the provider at all — no revoke, and no exchange.
      expect(provider.tokenRequests.length).toBe(tokenCallsBefore);
      expect(await api.app.get(CredentialStore).open(fixture.scope, connectionId)).toBeUndefined();
    });

    it("lets a disconnected Connection be reconnected, which is the only state that may start one", async () => {
      // `beginReconnect` is narrowed to `disconnected`; everything else re-authorizes
      // in place. This is the one case where the Connection really does move to `connecting`.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);

      const started = await startReauthorize(fixture, connectionId);
      expect((await readConnection(fixture, connectionId)).state).toBe("connecting");

      await travel(started);
      expect((await readConnection(fixture, connectionId)).state).toBe("active");
    });
  });

  // ── An account this Vault already holds ────────────────────────────────────────────────────────

  /**
   * **The `23505` that used to be a framework 500**.
   *
   * The unique index `(vault_id, source_type, provider_account_id)` is not partial, so a row that
   * `disconnect` killed goes on occupying its triple. Both tests below walk the **real callback** —
   * the exchange, the identity call, `completeConnect` — because the defect was never in a service
   * boundary: it was that a driver error reached a URL carrying an authorization code, with the
   * `state` already burned and a live refresh token already issued.
   *
   * The two cases want opposite answers, and the split is the ruling: **reclaim from the dead,
   * refuse the living.**
   */
  describe("connecting an account this Vault already holds", () => {
    it("lets a disconnected row's account be re-used, because that row has no card to go back to", async () => {
      // The ordinary user path, and the one reachable on Drive today: disconnect Google Drive, then
      // press *Connect* rather than *Reauthorize*. The dead row's files are purged and its
      // credential is deleted, so its `provider_account_id` is a tombstone — and nothing on the
      // Sources screen can reach it, since `disconnected` has no card.
      const fixture = await enrol();
      const dead = await connect(fixture);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${dead}/disconnect`);

      const flow = await start(fixture);
      const callback = await travel(flow);

      // A landing, not a 500 — and the good landing, because this is a connect that should work.
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
      const live = await readConnection(fixture, flow.connectionId);
      expect(live.state).toBe("active");
      expect(live.provider_account_id).toBe("person@example.test");

      // A flow moves a Connection's state only when the move is reversible.
      const released = await readConnection(fixture, dead);
      expect(released.state).toBe("disconnected");
      expect(released.provider_account_id).toBeNull();
    });

    it("refuses when a live Connection holds the account, and says so instead of answering 500", async () => {
      // Same provider account both times.
      const fixture = await enrol();
      const held = await connect(fixture, {}, OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE);

      const flow = await start(fixture, {}, OAUTH_TEST_ALWAYS_FULL_SOURCE_TYPE);
      const callback = await travel(flow);

      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=already_connected`);
      // ⚠ The refused flow bound nothing, attached nothing — and **the row it created is gone**. It used to be left in `connecting` with a spent `state` record, which no sweep can
      // repair, so the ordinary Gmail mistake — connecting the mailbox you already connected — left
      // a permanent *Connecting…* card beside the working Connection the reason tells you to open.
      // The token that was issued is still dropped rather than stored, and still never revoked,
      // because Google's revoke is project-wide.
      expect(await api.app.get(CredentialStore).open(fixture.scope, flow.connectionId)).toBeUndefined();
      expect((await asBrowser(fixture, "GET", `/api/dashboard/connections/${flow.connectionId}/config`)).status).toBe(404);
      // And the Connection that holds the account is untouched — it is the one with a card, and
      // *reconnect it* is the advice the reason exists to license.
      const holder = await readConnection(fixture, held);
      expect(holder.state).toBe("active");
      expect(holder.provider_account_id).toBe("person@example.test");
    });
  });

  // ── The sweep ──────────────────────────────────────────────────────────────────────────────────

  describe("what an expired flow does to the Connection it belonged to", () => {
    const expireFlows = async (connectionId: string): Promise<void> => {
      await schema.query("update oauth_states set expires_at = $1 where connection_id = $2", [
        new Date(Date.now() - OAUTH_FLOW_TTL_MS),
        connectionId,
      ]);
    };

    it("hard-deletes an abandoned first connect rather than bumping every Device's Manifest", async () => {
      const fixture = await enrol();
      const { connectionId } = await start(fixture);
      await expireFlows(connectionId);

      const collected = await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      expect(collected).toBeGreaterThan(0);
      // The row never held a credential and therefore never wrote a Manifest row, so
      // `purgeConnection`'s version bump would be pure churn on every Device for an abandoned click.
      expect((await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`)).status).toBe(404);
      const { rows } = await schema.query("select 1 from oauth_states where connection_id = $1", [connectionId]);
      expect(rows).toHaveLength(0);
    });

    it("returns a reconnect that started from disconnected to disconnected", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/reauthorize`);
      expect((await readConnection(fixture, connectionId)).state).toBe("connecting");
      await expireFlows(connectionId);

      await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      expect((await readConnection(fixture, connectionId)).state).toBe("disconnected");
    });

    it("leaves an active Connection alone when its re-authorization is abandoned", async () => {
      // ⚠ The reason `beginReconnect` was narrowed. A person who closes a consent screen has told us
      // nothing about their Connection — least of all that they want it broken.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/reauthorize`);
      expect((await readConnection(fixture, connectionId)).state).toBe("active");
      await expireFlows(connectionId);

      await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      const connection = await readConnection(fixture, connectionId);
      expect(connection.state).toBe("active");
      expect(await api.app.get(CredentialStore).open(fixture.scope, connectionId)).toBeDefined();
    });

    it("will not repair a Connection whose flow was burned after the sweep read it", async () => {
      // ⚠ The sweep decided from `claimExpired`'s snapshot. Under one clock the window between that
      // read and the repair is unreachable — a row is claimed only after `expires_at` and burned only
      // before it — but **cron and api are separate processes**. A cron whose clock runs
      // ahead claims a row the api still considers live, and the repair then lands on a Connection
      // whose callback is between the burn and `completeConnect`: still `connecting`, so the first
      // guard waves it through, and hard-deleted mid-exchange.
      //
      // Driven here at the repository, because two processes cannot be interleaved inside one: the
      // row is burned first, and the repair is then asked to run against exactly the id the sweep
      // would have handed it.
      const fixture = await enrol();
      const { connectionId } = await start(fixture);
      const { rows } = await schema.query<{ id: string }>("select id from oauth_states where connection_id = $1", [
        connectionId,
      ]);
      const stateId = rows[0]?.id as string;
      await schema.query("update oauth_states set used_at = now() where id = $1", [stateId]);

      const deleted = await new AbandonedFlowsRepository(api.app.get(DatabaseService).db).deleteAbandonedConnect(
        connectionId,
        stateId,
      );

      expect(deleted).toBeUndefined();
      expect((await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`)).status).toBe(200);
    });

    it("collects a spent record too, so the table does not grow with every connect that worked", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await expireFlows(connectionId);

      await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      const { rows } = await schema.query("select 1 from oauth_states where connection_id = $1", [connectionId]);
      expect(rows).toHaveLength(0);
      expect((await readConnection(fixture, connectionId)).state).toBe("active");
    });
  });

  /**
   * **A `connecting` row no record points at**. The walk above
   * cannot see it, so the same chore finds it from the other side, an hour on, by the same table.
   */
  describe("what the sweep does to a connecting Connection with no state record", () => {
    const orphan = async (connectionId: string, age: "old" | "young" = "old"): Promise<void> => {
      await schema.query("delete from oauth_states where connection_id = $1", [connectionId]);
      if (age === "old") await ageConnection(connectionId);
    };
    const ageConnection = async (connectionId: string): Promise<void> => {
      await schema.query("update connections set updated_at = $1 where id = $2", [
        new Date(Date.now() - ORPHAN_AGE_MS - 60_000),
        connectionId,
      ]);
    };
    const exists = async (connectionId: string): Promise<boolean> =>
      (await schema.query("select 1 from connections where id = $1", [connectionId])).rows.length > 0;
    const stateOf = async (connectionId: string): Promise<string | undefined> =>
      (await schema.query<{ state: string }>("select state from connections where id = $1", [connectionId])).rows[0]?.state;

    it("hard-deletes an orphaned first connect and counts it as abandoned", async () => {
      const fixture = await enrol();
      const { connectionId } = await start(fixture);
      await orphan(connectionId);
      const swept: { accountId: string; event: string; properties: Readonly<Record<string, string | boolean>> }[] = [];
      const sweeper = new AbandonedFlowsService(api.app.get(DatabaseService), api.app.get(SourceRegistry), {
        capture: (event: string, { accountId }: { accountId: string }, properties: Readonly<Record<string, string | boolean>>) => {
          swept.push({ accountId, event, properties });
        },
      } as unknown as AnalyticsService);

      expect(await sweeper.sweep(new Date(), { limit: 100 })).toBeGreaterThan(0);

      expect(await exists(connectionId)).toBe(false);
      await vi.waitFor(() =>
        expect(swept.filter((one) => one.accountId === fixture.accountId)).toEqual([
          {
            accountId: fixture.accountId,
            event: "connect_failed",
            properties: expect.objectContaining({ reason: "abandoned", detail: "none", purpose: "connect" }),
          },
        ]),
      );
    });

    it("returns an orphaned reconnect to disconnected, even once its tombstone released the account", async () => {
      // The Vault folder column cannot say which is which — it is null for every Source but four,
      // connected or not. `granted_scopes` can: every completed callback wrote it and nothing nulls it.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/reauthorize`);
      await schema.query("update connections set provider_account_id = null where id = $1", [connectionId]);
      expect(await stateOf(connectionId)).toBe("connecting");
      await orphan(connectionId);

      await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      expect(await stateOf(connectionId)).toBe("disconnected");
    });

    it("leaves a young orphan alone: an hour is far past any live flow, and less is not", async () => {
      const fixture = await enrol();
      const { connectionId } = await start(fixture);
      await orphan(connectionId, "young");

      await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      expect(await stateOf(connectionId)).toBe("connecting");
    });

    it("leaves an old connecting row alone while a state record still points at it", async () => {
      // That one belongs to the walk over `oauth_states`, which repairs it when its record expires.
      const fixture = await enrol();
      const { connectionId } = await start(fixture);
      await ageConnection(connectionId);

      await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      expect(await stateOf(connectionId)).toBe("connecting");
    });
  });

  // ── Renewal ────────────────────────────────────────────────────────────────────────────────────

  describe("credential renewal", () => {
    const renewal = (): CredentialRenewal => api.app.get<CredentialRenewal>(CREDENTIAL_RENEWAL);

    /**
     * ⚠ **The attachment episode a renewal must carry**  — read off the row
     * the way `SourceRuntime` reads it off the `ConnectionRow` its read started from. Every renewal
     * in production belongs to an episode, so `renew` requires one; the refusal it buys is driven
     * where it belongs, from a reconnect, in `connection-lifecycle.test.ts`.
     */
    const episodeOf = async (connectionId: string): Promise<Date | null> => {
      const { rows } = await schema.query<{ connected_at: Date | null }>(
        "select connected_at from connections where id = $1",
        [connectionId],
      );
      return rows[0]?.connected_at ?? null;
    };

    /**
     * A Connection whose stored token has run past its `expires_at` — the case a renewal is for. One
     * refused before it is not renewed at all.
     */
    const connectExpired = async (fixture: TestAccountFixture): Promise<string> => {
      const connectionId = await connect(fixture);
      await schema.query("update credentials set expires_at = now() - interval '1 minute' where connection_id = $1", [connectionId]);
      return connectionId;
    };

    it("spends the stored refresh token and persists what came back", async () => {
      const fixture = await enrol();
      const connectionId = await connectExpired(fixture);
      const store = api.app.get(CredentialStore);
      const before = await store.open(fixture.scope, connectionId);
      const beforeSecret = before && JSON.parse(revealSourceSecret(before));

      const renewed = await renewal().renew({
        scope: fixture.scope,
        connectionId,
        episode: await episodeOf(connectionId),
        authKind: api.app.get(SourceRegistry).require(OAUTH_TEST_SOURCE_TYPE).authKind,
        current: before as NonNullable<typeof before>,
        probe: async () => undefined,
      });

      const secret = JSON.parse(revealSourceSecret(renewed.credential));
      expect(secret.accessToken).not.toBe(beforeSecret.accessToken);
      // The whole document is rewritten, so an unrotated refresh token is carried forward rather
      // than lost — the same rule that makes Atlassian's rotation safe.
      expect(secret.refreshToken).toBe(beforeSecret.refreshToken);
      // ...and it was persisted before it was handed back.
      const reopened = await store.open(fixture.scope, connectionId);
      expect(reopened && JSON.parse(revealSourceSecret(reopened)).accessToken).toBe(secret.accessToken);
    });

    it("throws a refusal on invalid_grant — the response that means the user must be in a browser", async () => {
      const fixture = await enrol();
      const connectionId = await connectExpired(fixture);
      const current = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
      provider.invalidGrantNext = true;

      const thrown = await renewal()
        .renew({
          scope: fixture.scope,
          connectionId,
          episode: await episodeOf(connectionId),
          authKind: api.app.get(SourceRegistry).require(OAUTH_TEST_SOURCE_TYPE).authKind,
          current: current as NonNullable<typeof current>,
          probe: async () => undefined,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      // ⚠ Not `CredentialRenewalUnavailable`. `SourceRuntime` branches on the difference: this one
      // moves the Connection to `needs_reconnect`, and the other must not.
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(CredentialRenewalUnavailable);
      expect((thrown as { name: string }).name).toBe("TokenEndpointRefused");
    });

    it("throws unavailable on a 5xx, which must not break a Connection", async () => {
      // *"Classifying a Google outage as `needs_reconnect` would ask every user to reconnect because
      // Google had a bad ten minutes."* The type is the only thing that keeps the two apart.
      const fixture = await enrol();
      const connectionId = await connectExpired(fixture);
      const current = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
      provider.unavailableNext = true;

      await expect(
        renewal().renew({
          scope: fixture.scope,
          connectionId,
          episode: await episodeOf(connectionId),
          authKind: api.app.get(SourceRegistry).require(OAUTH_TEST_SOURCE_TYPE).authKind,
          current: current as NonNullable<typeof current>,
          probe: async () => undefined,
        }),
      ).rejects.toBeInstanceOf(CredentialRenewalUnavailable);

      // The Connection did not move, and its credential is untouched.
      expect((await readConnection(fixture, connectionId)).state).toBe("active");
    });
  });

  // ── Connecting by pasting a credential  ───────────────────

  /**
   * **The second creation path, end to end** — a Source whose credential is a string the person
   * already holds, connected with no redirect, no `state` record and no browser hop at all.
   *
   * The property every test below turns on is the **order**: the shape is checked at the edge, the
   * Source is resolved and a mis-route refused, the config parsed, and only then is the credential
   * offered to the provider. Nothing has been written when that call runs, so a credential the
   * provider refuses leaves **no row anywhere** — which is asserted against the tables rather than
   * against a return value.
   */
  describe("connecting by pasting a credential", () => {
    /** What the provider will say about one pasted string. Unregistered strings answer `401`. */
    const providerKnows = (
      token: string,
      answer: { account: string; owner?: string | null; name?: string | null },
    ): string => {
      provider.pastedTokens.set(token, {
        status: 200,
        account: answer.account,
        owner: answer.owner ?? null,
        name: answer.name ?? null,
      });
      return token;
    };

    const rowCount = async (table: "connections" | "credentials", vaultId: string): Promise<number> => {
      const { rows } = await schema.query<{ n: string }>(
        table === "connections"
          ? "select count(*)::text as n from connections where vault_id = $1"
          : `select count(*)::text as n from credentials c
             join connections k on k.id = c.connection_id where k.vault_id = $1`,
        [vaultId],
      );
      return Number(rows[0]?.n ?? "0");
    };

    /** The two name columns as the row holds them. */
    const nameColumnsOf = async (connectionId: string): Promise<{ path_name: string | null; account_label: string | null }> => {
      const { rows } = await schema.query<{ path_name: string | null; account_label: string | null }>(
        "select path_name, account_label from connections where id = $1",
        [connectionId],
      );
      return rows[0] ?? { path_name: null, account_label: null };
    };

    const credentialExpiry = async (connectionId: string): Promise<Date | null> => {
      const { rows } = await schema.query<{ expires_at: Date | null }>(
        "select expires_at from credentials where connection_id = $1",
        [connectionId],
      );
      return rows[0]?.expires_at ?? null;
    };

    const manifestRows = async (vaultId: string) =>
      (
        await schema.query<{ id: string; path: string; updated_at: string }>(
          "select id, path, updated_at from manifest_files where vault_id = $1 order by path",
          [vaultId],
        )
      ).rows;

    const paste = (
      fixture: TestAccountFixture,
      body: Record<string, unknown>,
      sourceType: string = PASTED_TOKEN_SOURCE_TYPE,
    ): Promise<Response> =>
      asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
        source_type: sourceType,
        config: {},
        ...body,
      });

    const repaste = (fixture: TestAccountFixture, connectionId: string, token: string): Promise<Response> =>
      asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token });

    /** A connected pasted-credential Connection, and the id it landed on. */
    const pasteConnect = async (
      fixture: TestAccountFixture,
      token: string,
      sourceType: string = PASTED_TOKEN_SOURCE_TYPE,
    ): Promise<string> => {
      const response = await paste(fixture, { token }, sourceType);
      expect(response.status).toBe(201);
      return connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    };

    const refusalOf = async (response: Response): Promise<{ reason: string; details: Record<string, unknown> }> => {
      const body = (await response.json()) as { details?: Record<string, unknown> };
      return { reason: String(body.details?.reason), details: body.details ?? {} };
    };

    it("creates and connects in one call, answering the id and nothing else", async () => {
      const fixture = await enrol();
      const token = providerKnows("paste-happy-1", { account: "T-HAPPY", owner: "U-ADA" });

      const response = await paste(fixture, { token, config: { months: 6 } });

      expect(response.status).toBe(201);
      const body = (await response.json()) as Record<string, unknown>;
      // ⚠ **The body is the id and nothing else**  — no account name, no last-four, no
      // rendered card, so it is *provably* free of anything derived from the secret rather than
      // merely believed to be. Asserted on the keys, because a field added later would otherwise
      // sail past a test that only read `connection_id`.
      expect(Object.keys(body)).toEqual(["connection_id"]);
      // The first read is enqueued at once.
      expect((await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).map((job) => job.data)).toEqual([
        expect.objectContaining({ connectionId: body.connection_id, afterConnect: true }),
      ]);

      const connection = await readConnection(fixture, String(body.connection_id));
      expect(connection.state).toBe("active");
      expect(connection.provider_account_id).toBe("T-HAPPY");
      expect(connection.connected_at).not.toBeNull();
      expect(connection.config).toEqual({ months: 6 });
      // Omitted rather than `[]`: this Source granted nothing through an OAuth flow, and `[]` would
      // say *"granted nothing"* rather than *"the question does not apply"*.
      expect(connection.granted_scopes).toBeNull();
    });

    it("names the Connection after the account, as the provider answers it, when the body carries no name", async () => {
      const fixture = await enrol();
      const named = providerKnows("paste-named-1", { account: "T-NAMED", owner: "U-ADA", name: "Northwind Labs" });
      const unnamed = providerKnows("paste-unnamed-1", { account: "T-UNNAMED", owner: "U-ADA" });

      const withName = await readConnection(fixture, await pasteConnect(fixture, named));
      expect((await nameColumnsOf(withName.id)).account_label).toBe("Northwind Labs");

      // ⚠ **And a provider with no name to give leaves it empty** — it does *not* get the catalog's
      // name for the Source type. The type is on every
      // screen from the registry; a row holding a copy of it was a card that could not say whose
      // account it was, and a `display_name` nobody typed.
      const withoutName = await readConnection(fixture, await pasteConnect(fixture, unnamed));
      expect(await nameColumnsOf(withoutName.id)).toEqual({ path_name: null, account_label: null });
    });

    /**
     * **`typed_name`, for a Source whose account can name nothing**.
     *
     * A Source whose provider has no identity to give. tl;dv, whose account is a fingerprint of the
     * key. leaves the person's typed name as the only thing telling two Connections apart, so the
     * body may carry it. ⚠ **It is the last candidate, not the first**. The order is the ruling of 2026-09-17 — the
     * card's second line is the account *as the provider knows it* wherever the provider knows it —
     * and the form for such a Source no longer asks at all, so the two can only both arrive from a
     * hand-written request.
     */
    it("keeps the account's own name when the body carries one too, and trims what it stores", async () => {
      const fixture = await enrol();
      const named = providerKnows("paste-display-name-1", { account: "T-DISPLAY", owner: "U-ADA", name: "Northwind Labs" });
      const unnamed = providerKnows("paste-display-name-1b", { account: "T-DISPLAY-B", owner: "U-ADA" });

      const overridden = await paste(fixture, { token: named, typed_name: "  The one on the laptop  " }, NAMELESS);
      expect(overridden.status).toBe(201);
      const overriddenId = connectWithTokenResponseSchema.parse(await overridden.json()).connection_id;
      expect((await nameColumnsOf(overriddenId)).account_label).toBe("Northwind Labs");

      const typed = await paste(fixture, { token: unnamed, typed_name: "  The one on the laptop  " }, NAMELESS);
      expect(typed.status).toBe(201);
      const typedId = connectWithTokenResponseSchema.parse(await typed.json()).connection_id;
      expect((await nameColumnsOf(typedId)).account_label).toBe("The one on the laptop");
    });

    it("refuses a name that is blank once trimmed, or past the contract's ceiling, and writes nothing", async () => {
      const fixture = await enrol();
      const token = providerKnows("paste-display-name-2", { account: "T-DISPLAY-2", owner: "U-ADA" });

      for (const typedName of ["", "   ", "n".repeat(201)]) {
        const response = await paste(fixture, { token, typed_name: typedName }, NAMELESS);
        expect(response.status, JSON.stringify(typedName)).toBe(400);
        expect(((await response.json()) as { error: string }).error).toBe("validation_failed");
      }

      // Refused at the edge, so nothing reached the probe and nothing reached a table.
      expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
    });

    it("⚠ refuses `typed_name` for a Source that never declared it can name no account, before the probe", async () => {
      // The unrepairable plugin's `display` is its own object — `repairable: false` and nothing
      // else — so it never declares `accountNameless` either. Its provider could still answer a
      // name or not; that is beside the point, because the refusal is about the *declaration*, not
      // about what this one call would have found. This is the edge that now says so instead.
      const fixture = await enrol();
      unrepairableSaw.length = 0;

      const response = await paste(
        fixture,
        { token: "paste-unasked-name-1", typed_name: "The one on the laptop" },
        PASTED_TOKEN_UNREPAIRABLE_SOURCE_TYPE,
      );

      expect(response.status).toBe(409);
      expect((await refusalOf(response)).reason).toBe("name_not_allowed");
      // Before the probe: nothing was asked of the provider for a request refused at the edge.
      expect(unrepairableSaw).toEqual([]);
      expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
    });

    it("⚠ refuses a missing name for a Source that asked for one, before the probe, and writes nothing", async () => {
      // tl;dv's hole (2026-09-18): its provider names nothing and it cannot be repaired, so a
      // Connection created with no name had no folder to be called and refused every read for ever.
      const fixture = await enrol();
      namelessSaw.length = 0;

      const response = await paste(fixture, { token: "paste-no-name-1" }, NAMELESS);

      expect(response.status).toBe(409);
      expect((await refusalOf(response)).reason).toBe("name_required");
      expect(namelessSaw).toEqual([]);
      expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
    });

    it("hands providerAccount no token fields, because a pasted credential has no token response", async () => {
      // The second argument comes from the OAuth callback only.
      const fixture = await enrol();
      const token = providerKnows("paste-no-token-fields-1", { account: "T-NOFIELDS", owner: "U-ADA" });
      pastedSaw.length = 0;

      await pasteConnect(fixture, token);

      expect(pastedSaw).toStrictEqual([undefined]);
    });

    it("seals the pasted credential and writes no expiry at all", async () => {
      // **Nothing is built around renewal.** A pasted credential does not expire, the
      // AuthKind is not renewable, and an expiry we invented would be a lie the runtime acts on.
      const fixture = await enrol();
      const token = providerKnows("paste-sealed-1", { account: "T-SEAL", owner: "U-ADA" });

      const connectionId = await pasteConnect(fixture, token);

      const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
      expect(credential && JSON.parse(revealSourceSecret(credential))).toEqual({ accessToken: token });
      expect(await credentialExpiry(connectionId)).toBeNull();

      // ...and it is sealed at rest, not stored as the string it arrived as.
      const { rows } = await schema.query<{ secret_encrypted: Buffer }>(
        "select secret_encrypted from credentials where connection_id = $1",
        [connectionId],
      );
      expect(rows[0]?.secret_encrypted?.[0]).toBe(0x01);
      expect(rows[0]?.secret_encrypted?.toString("utf8")).not.toContain(token);
    });

    it("never answers the pasted credential back, on any route that reads the Connection", async () => {
      // *"The token is never read back."* The config route is the one that serves
      // `connections.config` verbatim, which is why it is the one asserted against by name.
      const fixture = await enrol();
      const token = providerKnows("paste-neverback-1", { account: "T-BACK", owner: "U-ADA" });
      const connectionId = await pasteConnect(fixture, token);

      const reads = await Promise.all([
        asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`),
        asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}`),
        asBrowser(fixture, "GET", "/api/dashboard/connections"),
      ]);

      for (const read of reads) {
        expect(read.status).toBe(200);
        expect(await read.text()).not.toContain(token);
      }
    });

    describe("the shape check at the edge", () => {
      // Shape, not syntax — the provider's own prefix grammar is deliberately not
      // checked here, because the probe refuses the *fact* one call later.
      it("trims outer whitespace rather than refusing it, because a trailing newline is a paste", async () => {
        const fixture = await enrol();
        const token = providerKnows("paste-trim-1", { account: "T-TRIM", owner: "U-ADA" });

        const response = await paste(fixture, { token: `  ${token}\n` });

        expect(response.status).toBe(201);
        const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
        const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
        expect(credential && JSON.parse(revealSourceSecret(credential))).toEqual({ accessToken: token });
      });

      it("refuses an empty string, whitespace inside, a control character and one too long", async () => {
        const fixture = await enrol();
        const tooLong = "x".repeat(MAX_PASTED_TOKEN_LENGTH + 1);

        for (const token of ["", "   ", "two words", "has\ttab", "has\u0007bell", tooLong]) {
          const response = await paste(fixture, { token });
          expect(response.status, JSON.stringify(token)).toBe(400);
          expect(((await response.json()) as { error: string }).error).toBe("validation_failed");
        }

        // And the refusals wrote nothing: a body that never reached the service reached no table.
        expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
      });
    });

    describe("what the probe decides, before anything is written", () => {
      it("refuses a credential the provider does not accept, and writes no row at all", async () => {
        // ⚠ The property this whole ordering exists for: **a bad credential writes
        // nothing at all**. Asserted against both tables, because a row rolled back is the only
        // difference between this and a create that compensates afterwards.
        const fixture = await enrol();

        const response = await paste(fixture, { token: "paste-nobody-knows-this" });

        expect(response.status).toBe(409);
        expect((await refusalOf(response)).reason).toBe("token_rejected");
        expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
        expect(await rowCount("credentials", fixture.scope.vaultId)).toBe(0);
      });

      it("tells a missing permission apart from a wrong credential, and lists what is missing", async () => {
        // The separation is what makes this path usable: *this is wrong* and *this install is short
        // of something* are different mistakes with different repairs, and the second is far the
        // likelier one for somebody who installed the app themselves. Discovering it at first
        // traversal instead would be a silent, permanent coverage downgrade.
        const fixture = await enrol();
        provider.pastedTokens.set("paste-underscoped-1", { status: 403, missing: ["channels:history"] });

        const response = await paste(fixture, { token: "paste-underscoped-1" });

        expect(response.status).toBe(409);
        const refusal = await refusalOf(response);
        expect(refusal.reason).toBe("token_missing_scopes");
        // The names are the provider's and reach the wire as the Source's own sentence — the route
        // never learns them.
        expect(String(refusal.details.missing)).toContain("channels:history");
        expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
      });

      it("answers 503 with no reason when the provider is simply unwell", async () => {
        // ⚠  Not a refusal. The credential may well be fine, and saying it was rejected
        // would be a lie — so this takes a status of its own and mints no domain code, following
        // `browse`'s precedent.
        const fixture = await enrol();
        provider.pastedTokens.set("paste-provider-down", { status: 500 });

        const response = await paste(fixture, { token: "paste-provider-down" });

        expect(response.status).toBe(503);
        const body = (await response.json()) as { error: string; details?: Record<string, unknown> };
        expect(body.error).toBe("request_failed");
        expect(body.details?.reason).toBeUndefined();
        expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
      });
    });

    describe("a Source that declares it cannot be repaired [tldv-connector spec §3.3]", () => {
      it("⚠ refuses the token reconnect `not_repairable`, before the provider is asked anything", async () => {
        // ⚠ The whole point of refusing here rather than letting it fail: with a credential's
        // fingerprint for an account, the probe would succeed and `different_account` would refuse
        // the key a moment later — a trap for the person who has just made one, and a provider call
        // spent on a repair that could never have worked. The SPA offers no *Reconnect* for such a
        // Source; this is what stops the API being the way around that screen.
        const fixture = await enrol();
        const first = providerKnows("paste-unrepairable-2", { account: "T-FINGERPRINT-2", owner: "U-ADA" });
        const connectionId = await pasteConnect(fixture, first, PASTED_TOKEN_UNREPAIRABLE_SOURCE_TYPE);
        providerKnows("paste-unrepairable-fresh", { account: "T-FINGERPRINT-3", owner: "U-ADA" });
        unrepairableSaw.length = 0;

        const response = await repaste(fixture, connectionId, "paste-unrepairable-fresh");

        expect(response.status).toBe(409);
        expect((await refusalOf(response)).reason).toBe("not_repairable");
        // Before the probe: `providerAccount` is the only thing that calls the provider on this
        // path, and it was not called at all.
        expect(unrepairableSaw).toEqual([]);
        // And nothing moved: the Connection still holds the key it was connected with.
        expect((await readConnection(fixture, connectionId)).provider_account_id).toBe("T-FINGERPRINT-2");
      });
    });

    describe("a mis-routed Source is a 409 and never a 500", () => {
      it("refuses a pasted-credential Source at the OAuth create, naming the route that works", async () => {
        // The catalog advertises the Fixture and
        // every other `apiKey` Source as connectable, and `POST /api/dashboard/connections` reached
        // `OauthFlowUnavailable`. a framework 500 on a button the catalog had offered.
        const fixture = await enrol();

        const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
          source_type: PASTED_TOKEN_SOURCE_TYPE,
          config: {},
        });

        expect(response.status).toBe(409);
        const refusal = await refusalOf(response);
        expect(refusal.reason).toBe("wrong_connect_path");
        expect(refusal.details.connect_via).toBe("pasted_token");
        expect(await rowCount("connections", fixture.scope.vaultId)).toBe(0);
      });

      it("refuses an OAuth Source at the token create, naming the route that works", async () => {
        const fixture = await enrol();

        const response = await paste(fixture, { token: "paste-anything" }, OAUTH_TEST_SOURCE_TYPE);

        expect(response.status).toBe(409);
        const refusal = await refusalOf(response);
        expect(refusal.reason).toBe("wrong_connect_path");
        expect(refusal.details.connect_via).toBe("oauth_redirect");
      });

      it("refuses an OAuth Connection at the token reconnect, and a pasted one at reauthorize", async () => {
        const fixture = await enrol();
        const oauthConnectionId = await connect(fixture);
        const pastedConnectionId = await pasteConnect(
          fixture,
          providerKnows("paste-misroute-1", { account: "T-MIS", owner: "U-ADA" }),
        );

        const atToken = await repaste(fixture, oauthConnectionId, "paste-anything");
        const atReauthorize = await asBrowser(
          fixture,
          "POST",
          `/api/dashboard/connections/${pastedConnectionId}/reauthorize`,
        );

        expect(atToken.status).toBe(409);
        expect((await refusalOf(atToken)).details.connect_via).toBe("oauth_redirect");
        expect(atReauthorize.status).toBe(409);
        expect((await refusalOf(atReauthorize)).details.connect_via).toBe("pasted_token");
      });
    });

    it("refuses an account this Vault already holds, and the refused create leaves no row behind", async () => {
      // Two facts in one test, and the second is the transaction. `createAndConnect` inserts the row
      // and *then* binds the account, so a bind that is refused must take the insert with it — a
      // second Connection left in `connecting` would be a card with no button on it.
      const fixture = await enrol();
      providerKnows("paste-same-account-1", { account: "T-SHARED", owner: "U-ADA" });
      providerKnows("paste-same-account-2", { account: "T-SHARED", owner: "U-BEN" });
      await pasteConnect(fixture, "paste-same-account-1");

      const second = await paste(fixture, { token: "paste-same-account-2" });

      expect(second.status).toBe(409);
      expect((await refusalOf(second)).reason).toBe("already_connected");
      expect(await rowCount("connections", fixture.scope.vaultId)).toBe(1);
      expect(await rowCount("credentials", fixture.scope.vaultId)).toBe(1);
    });

    it("lets a second Source in the same Vault hold the same provider account", async () => {
      // The uniqueness rule is `(vault_id, source_type, provider_account_id)`, so the refusal above
      // is about *this Source* and not about the account — asserted, so nobody widens it by accident.
      const fixture = await enrol();
      providerKnows("paste-sibling-1", { account: "T-BOTH", owner: "U-ADA" });

      const first = await pasteConnect(fixture, "paste-sibling-1");
      const second = await pasteConnect(fixture, "paste-sibling-1", PASTED_TOKEN_SIBLING_SOURCE_TYPE);

      expect(second).not.toBe(first);
    });

    describe("reconnect", () => {
      it("swaps the credential in place, moving no Manifest row", async () => {
        const fixture = await enrol();
        const connectionId = await pasteConnect(
          fixture,
          providerKnows("paste-swap-1", { account: "T-SWAP", owner: "U-ADA" }),
        );
        await reconcileLive(
          api.app.get(ReconciliationService),
          schema,
          fixture.scope,
          aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "notes/a.md" })]),
        );
        const before = await manifestRows(fixture.scope.vaultId);
        providerKnows("paste-swap-2", { account: "T-SWAP", owner: "U-ADA" });

        const response = await repaste(fixture, connectionId, "paste-swap-2");

        expect(response.status).toBe(200);
        expect(connectWithTokenResponseSchema.parse(await response.json()).connection_id).toBe(connectionId);
        expect((await readConnection(fixture, connectionId)).state).toBe("active");
        const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
        expect(credential && JSON.parse(revealSourceSecret(credential))).toEqual({ accessToken: "paste-swap-2" });
        // Same rows, same ids, same paths, same `updated_at` — a reconnect costs the user nothing on
        // disk.
        expect(await manifestRows(fixture.scope.vaultId)).toEqual(before);
      });

      it("repairs a needs_reconnect Connection, which is the whole of the renewal story", async () => {
        const fixture = await enrol();
        const connectionId = await pasteConnect(
          fixture,
          providerKnows("paste-broken-1", { account: "T-BROKEN", owner: "U-ADA" }),
        );
        await api.app
          .get(ConnectionLifecycleService)
          .markNeedsReconnect(fixture.scope, connectionId, "the credential was turned off at the provider", false);
        providerKnows("paste-broken-2", { account: "T-BROKEN", owner: "U-ADA" });

        expect((await repaste(fixture, connectionId, "paste-broken-2")).status).toBe(200);

        expect((await readConnection(fixture, connectionId)).state).toBe("active");
      });

      it("takes a disconnected Connection through two legal edges in one transaction", async () => {
        // `disconnected → active` is not a legal edge and is not being added; the
        // machine's own `disconnected → connecting` runs first, inside the same transaction, and is
        // never observable.
        const fixture = await enrol();
        const connectionId = await pasteConnect(
          fixture,
          providerKnows("paste-dead-1", { account: "T-DEAD", owner: "U-ADA" }),
        );
        await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`, {});
        providerKnows("paste-dead-2", { account: "T-DEAD", owner: "U-ADA" });

        expect((await repaste(fixture, connectionId, "paste-dead-2")).status).toBe(200);

        expect((await readConnection(fixture, connectionId)).state).toBe("active");
      });

      it("refuses to revive a disconnected Connection that gave up its account, before asking the provider", async () => {
        // The same account connected again in this Vault releases the dead
        // row's hold. Reviving that row would bind whatever account the pasted key belongs to, under a
        // name and paths that were another's — so it is refused, and before the probe: a key the
        // provider has never heard of would otherwise be `token_rejected`.
        const fixture = await enrol();
        const dead = await pasteConnect(fixture, providerKnows("paste-given-up-1", { account: "T-GIVEN", owner: "U-ADA" }));
        await asBrowser(fixture, "POST", `/api/dashboard/connections/${dead}/disconnect`, {});
        const live = await pasteConnect(fixture, providerKnows("paste-given-up-2", { account: "T-GIVEN", owner: "U-ADA" }));
        expect((await readConnection(fixture, dead)).provider_account_id).toBeNull();
        providerKnows("paste-given-up-other", { account: "T-OTHER", owner: "U-ADA" });

        for (const token of ["paste-given-up-other", "paste-given-up-2", "a-key-nobody-issued"]) {
          const response = await repaste(fixture, dead, token);
          expect(response.status).toBe(409);
          expect((await refusalOf(response)).reason).toBe("invalid_transition");
        }

        const row = await readConnection(fixture, dead);
        expect(row.state).toBe("disconnected");
        expect(row.provider_account_id).toBeNull();
        expect((await readConnection(fixture, live)).state).toBe("active");
      });

      it("refuses a Connection that is still connecting", async () => {
        const fixture = await enrol();
        const connectionId = newUuidV7();
        await schema.query(
          `insert into connections (id, vault_id, source_type, account_label, config, state)
           values ($1, $2, $3, $4, '{}'::jsonb, 'connecting')`,
          [connectionId, fixture.scope.vaultId, PASTED_TOKEN_SOURCE_TYPE, "Half-made"],
        );
        providerKnows("paste-half-1", { account: "T-HALF", owner: "U-ADA" });

        const response = await repaste(fixture, connectionId, "paste-half-1");

        expect(response.status).toBe(409);
        expect((await refusalOf(response)).reason).toBe("invalid_transition");
      });

      it("refuses a credential for a different provider account", async () => {
        const fixture = await enrol();
        const connectionId = await pasteConnect(
          fixture,
          providerKnows("paste-account-a", { account: "T-A", owner: "U-ADA" }),
        );
        providerKnows("paste-account-b", { account: "T-B", owner: "U-ADA" });

        const response = await repaste(fixture, connectionId, "paste-account-b");

        expect(response.status).toBe(409);
        expect((await refusalOf(response)).reason).toBe("different_account");
      });

      /**
       * ⚠⚠ **The principal guard, exercised on its own**.
       *
       * The same provider account, a **different principal inside it**. same Connection, swapped credential, no file moved.
       * Then the next read enumerates a different visible corpus, a container the new credential
       * cannot see is indistinguishable from one that was deleted, and reconciliation retires it:
       * **the archive leaves the person's disk.**
       *
       * So the assertion is in two halves, and the second is the one that matters — the refusal, and
       * that the Manifest is exactly what it was. A guard nobody exercises is a guard that rots, and
       * what this one prevents is a deletion.
       */
      it("refuses the same account with a different principal, and the Manifest is unchanged", async () => {
        const fixture = await enrol();
        const connectionId = await pasteConnect(
          fixture,
          providerKnows("paste-owner-ada", { account: "T-ONE-WORKSPACE", owner: "U-ADA" }),
        );
        await reconcileLive(
          api.app.get(ReconciliationService),
          schema,
          fixture.scope,
          aCompletedFullEnumeration(connectionId, [
            anObject({ sourceObjectId: "a", path: "notes/a.md" }),
            anObject({ sourceObjectId: "b", path: "notes/b.md" }),
          ]),
        );
        const before = await manifestRows(fixture.scope.vaultId);
        expect(before).toHaveLength(2);
        // The colleague's credential: **the same workspace**, a different person inside it. Under
        // the account check alone this is indistinguishable from a rotation.
        providerKnows("paste-owner-ben", { account: "T-ONE-WORKSPACE", owner: "U-BEN" });

        const response = await repaste(fixture, connectionId, "paste-owner-ben");

        expect(response.status).toBe(409);
        expect((await refusalOf(response)).reason).toBe("different_account");
        expect(await manifestRows(fixture.scope.vaultId)).toEqual(before);
        // And nothing was swapped: the Connection is still read with the credential it had.
        const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
        expect(credential && JSON.parse(revealSourceSecret(credential))).toEqual({
          accessToken: "paste-owner-ada",
        });
      });

      it("refuses a rejected credential without touching the live one", async () => {
        const fixture = await enrol();
        const connectionId = await pasteConnect(
          fixture,
          providerKnows("paste-live-1", { account: "T-LIVE", owner: "U-ADA" }),
        );

        const response = await repaste(fixture, connectionId, "paste-nobody-knows-this-either");

        expect(response.status).toBe(409);
        expect((await refusalOf(response)).reason).toBe("token_rejected");
        expect((await readConnection(fixture, connectionId)).state).toBe("active");
        const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
        expect(credential && JSON.parse(revealSourceSecret(credential))).toEqual({ accessToken: "paste-live-1" });
      });

      it("answers another Vault's Connection the way it answers one that never existed", async () => {
        const mine = await enrol();
        const theirs = await enrol();
        const connectionId = await pasteConnect(
          theirs,
          providerKnows("paste-theirs-1", { account: "T-THEIRS", owner: "U-ADA" }),
        );

        expect((await repaste(mine, connectionId, "paste-theirs-1")).status).toBe(404);
      });
    });
  });

  // ── The connect funnel ─────────────────────────────────────────────────────────────────────────

  /**
   * **Which connects the product funnel counts**. The sender is the
   * one `AnalyticsService` every service was handed through its constructor, recorded in place; the sweep's
   * own instance is built with a recording sender of its own. Each fixture is a fresh Account, so a
   * test reads only its own events.
   */
  describe("the connect funnel [posthog-analytics spec § Events]", () => {
    interface Captured {
      readonly accountId: string;
      readonly event: string;
      readonly properties: Readonly<Record<string, string | boolean>>;
    }
    const captured: Captured[] = [];
    let capture: MockInstance<AnalyticsService["capture"]>;

    beforeAll(() => {
      capture = vi.spyOn(api.app.get(AnalyticsService), "capture");
    });
    afterEach(() => {
      capture.mockReset();
    });
    afterAll(() => {
      capture.mockRestore();
    });

    const recording = (): void => {
      capture.mockImplementation((event, subject, properties) => {
        const accountId = subject === "anonymous" ? "anonymous" : subject.accountId;
        captured.push({ accountId, event, properties });
      });
    };
    const eventsOf = (fixture: TestAccountFixture) =>
      captured
        // The funnel only: enrolling signs in, and that sends its own events (`sign-in-events.test.ts`).
        .filter((one) => one.accountId === fixture.accountId && one.event.startsWith("connect_"))
        .map(({ event, properties }) => ({ event, properties }));
    /** The callback and the sweep look the Account up off the request path; this waits for it. */
    const eventually = (fixture: TestAccountFixture, expected: unknown[]) =>
      vi.waitFor(() => expect(eventsOf(fixture)).toEqual(expected));
    /** For *nothing was sent*: long enough for a lookup that should not have started to land. */
    const settled = () => new Promise((resolve) => setTimeout(resolve, 250));

    const OAUTH = { source_type: OAUTH_TEST_SOURCE_TYPE, experimental: false, purpose: "connect" };
    const PASTED = { source_type: PASTED_TOKEN_SOURCE_TYPE, experimental: false, purpose: "connect" };

    const paste = (fixture: TestAccountFixture, token: string, sourceType = PASTED_TOKEN_SOURCE_TYPE) =>
      asBrowser(fixture, "POST", "/api/dashboard/connections/token", { source_type: sourceType, config: {}, token });
    const providerKnows = (token: string, account: string): string => {
      provider.pastedTokens.set(token, { status: 200, account, owner: "U-ADA", name: null });
      return token;
    };

    it("counts a redirect connect once started and once succeeded, as the Account", async () => {
      recording();
      const fixture = await enrol();

      await connect(fixture);

      await eventually(fixture, [
        { event: "connect_started", properties: OAUTH },
        { event: "connect_succeeded", properties: OAUTH },
      ]);
    });

    it("counts a pasted credential once started and once succeeded", async () => {
      recording();
      const fixture = await enrol();

      expect((await paste(fixture, providerKnows("funnel-paste-1", "T-FUNNEL-1"))).status).toBe(201);

      expect(eventsOf(fixture)).toEqual([
        { event: "connect_started", properties: PASTED },
        { event: "connect_succeeded", properties: PASTED },
      ]);
    });

    it("maps a refused callback to its reason, with our code as the detail", async () => {
      recording();
      const fixture = await enrol();
      const flow = await start(fixture);
      provider.denyNext = true;

      await travel(flow);

      await eventually(fixture, [
        { event: "connect_started", properties: OAUTH },
        { event: "connect_failed", properties: { ...OAUTH, reason: "user_denied", detail: "denied" } },
      ]);
    });

    it("maps each refusal of a pasted credential to its reason", async () => {
      recording();
      const rejected = await enrol();
      const underscoped = await enrol();
      const unwell = await enrol();
      const misrouted = await enrol();
      provider.pastedTokens.set("funnel-underscoped", { status: 403, missing: ["channels:history"] });
      provider.pastedTokens.set("funnel-unwell", { status: 500 });

      expect((await paste(rejected, "funnel-nobody-knows-this")).status).toBe(409);
      expect((await paste(underscoped, "funnel-underscoped")).status).toBe(409);
      expect((await paste(unwell, "funnel-unwell")).status).toBe(503);
      expect((await paste(misrouted, "funnel-misrouted", OAUTH_TEST_SOURCE_TYPE)).status).toBe(409);

      const failureOf = (fixture: TestAccountFixture) => eventsOf(fixture).find((one) => one.event === "connect_failed");
      expect(failureOf(rejected)?.properties).toEqual({ ...PASTED, reason: "credential_rejected", detail: "token_rejected" });
      expect(failureOf(underscoped)?.properties).toEqual({
        ...PASTED,
        reason: "insufficient_permissions",
        detail: "token_missing_scopes",
      });
      expect(failureOf(unwell)?.properties).toEqual({ ...PASTED, reason: "provider_error", detail: "none" });
      expect(failureOf(misrouted)?.properties).toEqual({ ...OAUTH, reason: "invalid_request", detail: "wrong_connect_path" });
      // The request counts as started even when a pre-check refuses it.
      expect(eventsOf(misrouted).map(({ event }) => event)).toEqual(["connect_started", "connect_failed"]);
    });

    it("maps an account already held to account_conflict", async () => {
      recording();
      const fixture = await enrol();
      await paste(fixture, providerKnows("funnel-held-1", "T-FUNNEL-HELD"));
      providerKnows("funnel-held-2", "T-FUNNEL-HELD");

      expect((await paste(fixture, "funnel-held-2")).status).toBe(409);

      expect(eventsOf(fixture).at(-1)).toEqual({
        event: "connect_failed",
        properties: { ...PASTED, reason: "account_conflict", detail: "already_connected" },
      });
    });

    it("sends nothing for an unknown Source: there is none to name", async () => {
      recording();
      const fixture = await enrol();

      expect((await paste(fixture, "funnel-anything", "no-such-source")).status).toBe(404);

      expect(eventsOf(fixture)).toEqual([]);
    });

    it("counts an abandoned first connect as failed, abandoned, once the sweep removes it", async () => {
      const fixture = await enrol();
      const { connectionId } = await start(fixture);
      await schema.query("update oauth_states set expires_at = $1 where connection_id = $2", [
        new Date(Date.now() - OAUTH_FLOW_TTL_MS),
        connectionId,
      ]);
      const swept: Captured[] = [];
      const sweeper = new AbandonedFlowsService(api.app.get(DatabaseService), api.app.get(SourceRegistry), {
        capture: (event: string, { accountId }: { accountId: string }, properties: Readonly<Record<string, string | boolean>>) => {
          swept.push({ accountId, event, properties });
        },
      } as unknown as AnalyticsService);

      await sweeper.sweep(new Date(), { limit: 100 });

      await vi.waitFor(() =>
        expect(swept.filter((one) => one.accountId === fixture.accountId)).toEqual([
          {
            accountId: fixture.accountId,
            event: "connect_failed",
            properties: { ...OAUTH, reason: "abandoned", detail: "none" },
          },
        ]),
      );
    });

    /** A person's repair of a Connection that exists. */
    const REPAIR_OAUTH = { ...OAUTH, purpose: "reauthorize" };
    const REPAIR_PASTED = { ...PASTED, purpose: "reauthorize" };
    /** A fresh Account holding one Connection of each kind, whose first connects are already counted. */
    const connectedBoth = async () => {
      const fixture = await enrol();
      const oauthId = await connect(fixture);
      const account = `T-${newUuidV7()}`;
      const pastedId = connectWithTokenResponseSchema.parse(
        await (await paste(fixture, providerKnows(`funnel-re-${newUuidV7()}`, account))).json(),
      ).connection_id;
      await settled();
      recording();
      return { fixture, oauthId, pastedId, account };
    };
    const repaste = (fixture: TestAccountFixture, id: string, token: string) =>
      asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/token`, { token });

    it("counts an OAuth repair out of needs_reconnect as reauthorize: started, then succeeded at the callback", async () => {
      const { fixture, oauthId } = await connectedBoth();
      await api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, oauthId, "turned off", false);

      await travel(await startReauthorize(fixture, oauthId));

      expect((await readConnection(fixture, oauthId)).state).toBe("active");
      await eventually(fixture, [
        { event: "connect_started", properties: REPAIR_OAUTH },
        { event: "connect_succeeded", properties: REPAIR_OAUTH },
      ]);
    });

    it("counts a refused OAuth repair as reauthorize, with its reason", async () => {
      const { fixture, oauthId } = await connectedBoth();
      await asBrowser(fixture, "POST", `/api/dashboard/connections/${oauthId}/disconnect`);
      const refused = await startReauthorize(fixture, oauthId);
      provider.denyNext = true;

      await travel(refused);

      await eventually(fixture, [
        { event: "connect_started", properties: REPAIR_OAUTH },
        { event: "connect_failed", properties: { ...REPAIR_OAUTH, reason: "user_denied", detail: "denied" } },
      ]);
    });

    it("counts a pasted-key repair as reauthorize: started, then succeeded", async () => {
      const { fixture, pastedId, account } = await connectedBoth();
      await api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, pastedId, "turned off", false);

      expect((await repaste(fixture, pastedId, providerKnows(`funnel-re-${newUuidV7()}`, account))).status).toBe(200);

      await eventually(fixture, [
        { event: "connect_started", properties: REPAIR_PASTED },
        { event: "connect_succeeded", properties: REPAIR_PASTED },
      ]);
    });

    it("counts a refused pasted-key repair as reauthorize, with its reason", async () => {
      const { fixture, pastedId } = await connectedBoth();

      expect((await repaste(fixture, pastedId, "funnel-re-nobody-knows")).status).toBe(409);

      await eventually(fixture, [
        { event: "connect_started", properties: REPAIR_PASTED },
        {
          event: "connect_failed",
          properties: { ...REPAIR_PASTED, reason: "credential_rejected", detail: "token_rejected" },
        },
      ]);
    });

    it("sends nothing for the operator's revive out of needs_reconnect (a good read of the stored token), and nothing when a repair is abandoned", async () => {
      const { fixture, oauthId } = await connectedBoth();
      // The operator's revive: the stored token still reads, so the Connection is active again.
      await api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, oauthId, "turned off", false);
      expect((await reviveConnection(api.app, oauthId)).revived).toBe(true);
      await settled();
      expect(eventsOf(fixture)).toEqual([]);

      // A repair the person walks away from: the request is counted, the sweep's ending is not.
      await startReauthorize(fixture, oauthId);
      await schema.query("update oauth_states set expires_at = $1 where connection_id = $2", [
        new Date(Date.now() - OAUTH_FLOW_TTL_MS),
        oauthId,
      ]);
      await api.app.get(AbandonedFlowsService).sweep(new Date(), { limit: 100 });

      await settled();
      expect(eventsOf(fixture)).toEqual([{ event: "connect_started", properties: REPAIR_OAUTH }]);
    });

    it("connects whatever the sender does: throwing, or never settling", async () => {
      const fixture = await enrol();
      const another = await enrol();

      capture.mockImplementation(() => {
        throw new Error("the sender broke its promise");
      });
      await connect(fixture);
      expect((await paste(fixture, providerKnows("funnel-throw-1", "T-FUNNEL-THROW"))).status).toBe(201);

      capture.mockImplementation(() => new Promise(() => undefined) as unknown as undefined);
      await connect(another);
      expect((await paste(another, providerKnows("funnel-hang-1", "T-FUNNEL-HANG"))).status).toBe(201);
      await settled();
    });
  });

  describe("ordinary Free dashboard effects", () => {
    const enforcement = (enabled: boolean) => Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: enabled});
    afterEach(() => enforcement(false));

    const quotaPaste = (fixture: TestAccountFixture, account: string) => {
      const token = `quota-${account}`;
      provider.pastedTokens.set(token, {status: 200, account, owner: "quota-owner", name: null});
      return asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
        source_type: PASTED_TOKEN_SOURCE_TYPE, config: {}, token,
      });
    };

    it("leaves quota enforcement deliberately off by default while still reporting usage", async () => {
      const fixture = await enrol();
      expect(api.app.get(ConfigService).config.billingEnforcementEnabled).toBe(false);
      for (const account of ["off-one", "off-two", "off-three", "off-four"]) expect((await quotaPaste(fixture, account)).status).toBe(201);
      expect(dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).plan).toMatchObject({plan: "free", connection_usage: 4, over_limit: true});
    });

    it("admits only one parallel pasted-token completion for the last Free place and dispatches no refused read", async () => {
      const fixture = await enrol();
      const paste = (account: string) => quotaPaste(fixture, account);
      enforcement(true);
      expect((await paste("first")).status).toBe(201);
      expect((await paste("second")).status).toBe(201);
      const results = await Promise.all([paste("third"), paste("fourth")]);
      expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
      const refused = results.find((response) => response.status === 409)!;
      expect(await refused.json()).toMatchObject({
        error: "connection_limit_reached",
        details: {plan: "free", connection_limit: 3, connection_usage: 3, connections_path: "/app/", billing_path: "/app/billing"},
      });
      const listing = dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json());
      expect(listing.plan.connection_usage).toBe(3);
      expect(listing.connections).toHaveLength(3);
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toHaveLength(3);
    });

    it("refuses OAuth at the current Free cap, cleans its attempt, and prevents callback replay", async () => {
      const fixture = await enrol();
      const flow = await start(fixture);
      const landed = await authorize(flow.authorizeUrl);
      enforcement(true);
      for (const account of ["oauth-one", "oauth-two", "oauth-three"]) expect((await quotaPaste(fixture, account)).status).toBe(201);
      const response = await callbackWith(landed, flow.cookie);
      expect(response.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=connection_limit_reached`);
      expect((await asBrowser(fixture, "GET", `/api/dashboard/connections/${flow.connectionId}/config`)).status).toBe(404);
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toHaveLength(3);
      expect((await callbackWith(landed, flow.cookie)).headers.get("location")).toContain("reason=link_expired");
    });

    it("retains the admitted repair place at full quota but requires a new place for disconnected revival", async () => {
      const fixture = await enrol();
      enforcement(true);
      const first = connectWithTokenResponseSchema.parse(await (await quotaPaste(fixture, "repair-one")).json()).connection_id;
      for (const account of ["repair-two", "repair-three"]) expect((await quotaPaste(fixture, account)).status).toBe(201);
      await schema.query("update connections set state='needs_reconnect' where id=$1", [first]);
      const repair = () => asBrowser(fixture, "POST", `/api/dashboard/connections/${first}/token`, {token: "quota-repair-one"});
      expect((await repair()).status).toBe(200);
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${first}/disconnect`)).status).toBe(200);
      expect((await quotaPaste(fixture, "repair-four")).status).toBe(201);
      expect((await repair()).status).toBe(409);
      expect((await api.app.get(ConnectionLifecycleService).find(fixture.scope, first))?.state).toBe("disconnected");
      expect(await api.app.get(CredentialStore).open(fixture.scope, first)).toBeUndefined();
    });

    it("refuses tariff-paused reauthorization and operator revival without replacing credentials or lifting the pause", async () => {
      enforcement(true);
      const fixture = await enrol();
      const id = await connect(fixture);
      await schema.query("update connections set state='needs_reconnect',tariff_paused=true where id=$1", [id]);
      const credential = await api.app.get(CredentialStore).open(fixture.scope, id);
      const exchanges = provider.tokenRequests.length;
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/reauthorize`)).status).toBe(409);
      expect((await reviveConnection(api.app, id)).revived).toBe(false);
      expect(provider.tokenRequests).toHaveLength(exchanges);
      expect(revealSourceSecret((await api.app.get(CredentialStore).open(fixture.scope, id))!)).toBe(revealSourceSecret(credential!));
      expect(await api.app.get(ConnectionLifecycleService).find(fixture.scope, id)).toMatchObject({state: "needs_reconnect", tariffPaused: true});
    });

    it("uses the current Free plan when Pro ends while OAuth is open", async () => {
      const fixture = await enrol();
      const operators = api.app.get(BillingOperatorService);
      const command = (action: string, extra: Record<string, unknown> = {}) => operators.execute({action, accountId: fixture.accountId, operationId: newUuidV7(), actor: "fixture", reason: "OAuth downgrade admission", ...extra});
      const grant = await command("grant", {indefinite: true});
      expect(grant.exitCode).toBe(0);
      enforcement(true);
      for (const account of ["pro-one", "pro-two", "pro-three", "pro-four"]) expect((await quotaPaste(fixture, account)).status).toBe(201);
      const flow = await start(fixture);
      expect((await command("revoke", {grantId: grant.result.grant_id})).exitCode).toBe(0);
      expect((await travel(flow)).headers.get("location")).toContain("reason=connection_limit_reached");
      expect(dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).plan).toMatchObject({plan: "free", connection_usage: 4});
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toHaveLength(4);
    });

    it("serializes OAuth and pasted-token completion for the same last place", async () => {
      const fixture = await enrol();
      enforcement(true);
      for (const account of ["mixed-one", "mixed-two"]) expect((await quotaPaste(fixture, account)).status).toBe(201);
      const flow = await start(fixture);
      const landed = await authorize(flow.authorizeUrl);
      const [oauth, pasted] = await Promise.all([callbackWith(landed, flow.cookie), quotaPaste(fixture, "mixed-last")]);
      expect(oauth.status).toBe(302);
      expect([201, 409]).toContain(pasted.status);
      expect(oauth.headers.get("location")).toContain(pasted.status === 201 ? "reason=connection_limit_reached" : "connect=ok");
      expect(dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).plan.connection_usage).toBe(3);
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toHaveLength(3);
    });

    it("does not globally suspend ordinary dashboard effects under Free", async () => {
      const fixture = await enrol();
      const id = newUuidV7();
      enforcement(true);
      for (const operation of ACCESS_OPERATIONS.filter((entry) => ["connection-completion", "connection-settings", "source-work", "device-enrollment", "account-key"].includes(entry.effect) && entry.route?.path.startsWith("/api/dashboard/"))) {
        const route = operation.route!;
        const path = route.path.replace(/:[^/]+/g, id);
        const response = await asBrowser(fixture, route.method, path, route.method === "GET" ? undefined : {});
        expect(response.status, `${route.method} ${path}`).not.toBe(402);
      }
      expect((await asBrowser(fixture, "GET", "/api/dashboard/catalog")).status).toBe(200);
      expect((await asBrowser(fixture, "GET", "/api/dashboard/account")).status).toBe(200);
      expect((await asBrowser(fixture, "GET", "/api/dashboard/vault/ssh-key")).status).toBe(200);
      expect((await asBrowser(fixture, "DELETE", "/api/dashboard/vault/ssh-key/previous")).status).toBe(204);
    });

    it("authenticates and redeems a Setup code under Free exactly once", async () => {
      const fixture = await enrol();
      const minted = await asBrowser(fixture, "POST", "/api/dashboard/setup-codes", {device_name: "later", sources: "all"});
      const {code} = await minted.json() as {code: string};
      const redeem = (code: string) => fetch(`${api.baseUrl}/api/device/redeem`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({code, device_name: "later"})});
      enforcement(true);
      expect((await redeem("ABCDEFGHJKMN")).status).toBe(401);
      expect((await redeem(code)).status).toBe(200);
      expect((await redeem(code)).status).toBe(401);
    });

    it("completes delayed OAuth under Free and consumes its state exactly once", async () => {
      const fixture = await enrol();
      const flow = await start(fixture);
      const landed = await authorize(flow.authorizeUrl);
      const previous = provider.tokenRequests.length;
      enforcement(true);
      const response = await callbackWith(landed, flow.cookie);
      expect(response.headers.get("location")).not.toContain("reason=");
      expect(provider.tokenRequests).toHaveLength(previous + 1);
      const connection = await api.app.get(ConnectionLifecycleService).find(fixture.scope, flow.connectionId);
      expect(connection?.state).toBe("active");
      expect(await api.app.get(CredentialStore).open(fixture.scope, flow.connectionId)).toBeDefined();
      expect((await callbackWith(landed, flow.cookie)).headers.get("location")).toContain("reason=link_expired");
    });

    it("delayed reauthorization remains available to an admitted Free Connection", async () => {
      const fixture = await enrol();
      const id = await connect(fixture);
      const credential = await api.app.get(CredentialStore).open(fixture.scope, id);
      const flow = await startReauthorize(fixture, id);
      const landed = await authorize(flow.authorizeUrl);
      enforcement(true);
      expect((await callbackWith(landed, flow.cookie)).headers.get("location")).not.toContain("reason=");
      expect((await api.app.get(ConnectionLifecycleService).find(fixture.scope, id))?.state).toBe("active");
      expect(await api.app.get(CredentialStore).open(fixture.scope, id)).toBeDefined();
    });
  });

});
