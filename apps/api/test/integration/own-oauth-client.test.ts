import { z } from "zod";
import { catalogResponseSchema, createConnectionResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { CREDENTIAL_RENEWAL, type CredentialRenewal, renewalEndsConnection } from "../../src/modules/ingestion/credential-renewal.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { probeProviderAccount } from "../../src/modules/connections/provider-account-probe.js";
import { SALESFORCE } from "../../src/modules/ingestion/sources/salesforce/salesforce.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import { OAUTH_TEST_SOURCE_TYPE, anOauthSourcePlugin } from "../support/oauth-source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **A person's own OAuth client, on the connect path with a database**.
 *
 * The provider is `fake-source-provider.ts`, which authenticates exactly one client pair at `/token`
 * — here the **person's**, which the app is never configured with. So a connect that works proves the
 * pasted pair reached the code exchange, and a renewal that works proves it came back out of the
 * Credential's sealed document; a wrong pair is the provider's own `invalid_client`.
 *
 * Every response body, every `Location`, and everything the process wrote to stdout and stderr is
 * kept, and the secret must be in none of them.
 */

const TENANT_SOURCE = "tenant-oauth-test";
const INITIAL_ID_SOURCE = "initial-identity-oauth-test";
const REGION_SOURCE = "region-oauth-test";
const NONREPAIRABLE_SOURCE = "nonrepairable-oauth-test";
const OWN_CLIENT_SOURCE_TYPE = "own-client-test-source";
/** The person's own app. Invented; the provider under test knows only this pair. */
const OWN = { client_id: "person-own-client-id", client_secret: "person-own-secret-5f1c2a" };
/** Ours, for the config-client Source beside it. Not the pair the provider accepts. */
const OURS = { id: "our-source-client", secret: "our-source-secret" };

describeIntegration("a person's own OAuth client", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let api: TestApi;
  /** Everything the browser saw and everything the process printed. */
  const seen: string[] = [];

  beforeAll(async () => {
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: never[]) => {
        seen.push(String(chunk));
        return write(chunk as string, ...rest);
      }) as typeof stream.write);
    }
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: OWN.client_id, clientSecret: OWN.client_secret });
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { GOOGLE_SOURCE_CLIENT_ID: OURS.id, GOOGLE_SOURCE_CLIENT_SECRET: OURS.secret },
    });
    const ours = anOauthSourcePlugin(provider);
    const own: SourcePlugin = {
      ...(ours as unknown as SourcePlugin),
      sourceType: OWN_CLIENT_SOURCE_TYPE,
      authKind: { ...ours.authKind, oauthClient: { from: "connection" } } as SourcePlugin["authKind"],
    };
    api.app.get(SourceRegistry).register(ours);
    api.app.get(SourceRegistry).register(own);
    if (own.authKind.kind !== "oauth2-refresh") throw new Error("fixture must use OAuth");
    const tenant: SourcePlugin = { ...own, sourceType: TENANT_SOURCE,
      authKind: { ...own.authKind, authorizationEndpoint: "/authorize", tokenEndpoint: "/token", apiHosts: [], personSuppliedOrigin: true,
        tokenResponseOriginField: "instance_url" },
      budget: { $connection: { quota: "bound-fixture", capacity: 1000, refillPerMinute: 4000, costPerCall: 1 } } };
    api.app.get(SourceRegistry).register(tenant);
    api.app.get(SourceRegistry).register({ ...tenant, sourceType: INITIAL_ID_SOURCE,
      authKind: { ...tenant.authKind, requiredInitialTokenFields: ["id"] } as SourcePlugin["authKind"],
      providerAccount: SALESFORCE.providerAccount });
    api.app.get(SourceRegistry).register({ ...tenant, sourceType: NONREPAIRABLE_SOURCE, display: { ...tenant.display, repairable: false } });
    api.app.get(SourceRegistry).register({ ...tenant, sourceType: REGION_SOURCE,
      configSchema: z.object({ selection: z.array(z.string()).default([]), region: z.enum(["us", "eu"]), environment: z.enum(["production", "sandbox"]) }),
      authKind: { ...own.authKind, scopes: ["read"], apiHosts: [], scopeSeparator: ",", tokenResponseOriginField: "api_domain",
        regionOrigins: Object.fromEntries(["us", "eu"].map((region) => [region, { authorizationEndpoint: `${provider.url}/authorize`, tokenEndpoint: `${provider.url}/token`,
          apiOrigins: { production: provider.url, sandbox: provider.url }, callbackLocation: region, accountsServer: provider.url }])) } });
  });

  afterEach(() => { provider.tokenResponseFields = {}; });

  afterAll(async () => {
    vi.restoreAllMocks();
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
      identity: { sub: `own-client-${seq}-${newUuidV7()}`, email: `own-client-${seq}@example.com` },
    });
  };

  interface Answer {
    readonly status: number;
    readonly text: string;
    readonly headers: Headers;
  }

  const asBrowser = async (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Answer> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    seen.push(text, JSON.stringify([...response.headers]));
    return { status: response.status, text, headers: response.headers };
  };

  const flowCookieOf = (answer: Answer): string => {
    for (const header of answer.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "";
      if (pair.startsWith("session_connect=") && !pair.endsWith("=")) return pair;
    }
    throw new Error("the response set no session_connect cookie");
  };

  /** The provider's consent, then the real callback. Answers where the callback sent the browser. */
  const travel = async (authorizeUrl: string, cookie: string): Promise<string> => {
    const consent = await fetch(authorizeUrl, { redirect: "manual" });
    const landed = new URL(consent.headers.get("location") ?? "");
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, { redirect: "manual", headers: { cookie } });
    const location = callback.headers.get("location") ?? "";
    seen.push(await callback.text(), location);
    return location;
  };

  const start = async (fixture: TestAccountFixture, oauthClient: unknown = OWN) => {
    const answer = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
      source_type: OWN_CLIENT_SOURCE_TYPE,
      config: {},
      oauth_client: oauthClient,
    });
    expect(answer.status, answer.text).toBe(201);
    const body = createConnectionResponseSchema.parse(JSON.parse(answer.text));
    return { connectionId: body.connection_id, authorizeUrl: body.authorize_url, cookie: flowCookieOf(answer) };
  };

  const connect = async (fixture: TestAccountFixture): Promise<string> => {
    const flow = await start(fixture);
    expect(await travel(flow.authorizeUrl, flow.cookie)).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
    return flow.connectionId;
  };

  const documentOf = async (fixture: TestAccountFixture, connectionId: string) => {
    const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
    return credential && (JSON.parse(revealSourceSecret(credential)) as Record<string, string>);
  };

  describe("the catalog", () => {
    it("asks for the person's client, gives the redirect URI, and needs nothing configured", async () => {
      const fixture = await enrol();
      const { sources } = catalogResponseSchema.parse(JSON.parse((await asBrowser(fixture, "GET", "/api/dashboard/catalog")).text));

      expect(sources.find((one) => one.source_type === OWN_CLIENT_SOURCE_TYPE)).toMatchObject({
        available: true,
        needs_own_oauth_client: true,
        oauth_redirect_uri: `${TEST_PUBLIC_ORIGIN}/api/oauth/callback`,
      });
      expect(sources.find((one) => one.source_type === OAUTH_TEST_SOURCE_TYPE)).toMatchObject({
        needs_own_oauth_client: false,
        oauth_redirect_uri: null,
      });
    });
  });

  describe("the connect request", () => {
    it.each([
      ["missing where the Source asks for it", OWN_CLIENT_SOURCE_TYPE, undefined],
      ["only the id", OWN_CLIENT_SOURCE_TYPE, { client_id: OWN.client_id }],
      ["only the secret", OWN_CLIENT_SOURCE_TYPE, { client_secret: OWN.client_secret }],
      ["an empty secret", OWN_CLIENT_SOURCE_TYPE, { client_id: OWN.client_id, client_secret: "  " }],
      ["an empty id", OWN_CLIENT_SOURCE_TYPE, { client_id: "", client_secret: OWN.client_secret }],
      ["sent to a Source whose client is ours", OAUTH_TEST_SOURCE_TYPE, OWN],
    ])("refuses a client %s with a 400, writing nothing", async (_, sourceType, oauthClient) => {
      const fixture = await enrol();

      const answer = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: sourceType,
        config: {},
        ...(oauthClient === undefined ? {} : { oauth_client: oauthClient }),
      });

      expect(answer.status, answer.text).toBe(400);
      const { rows } = await schema.query("select 1 from connections where vault_id = $1", [fixture.scope.vaultId]);
      expect(rows).toHaveLength(0);
    });

    it("sends the person's client id to the consent screen and keeps the pair sealed on the flow", async () => {
      const fixture = await enrol();

      const flow = await start(fixture);

      expect(new URL(flow.authorizeUrl).searchParams.get("client_id")).toBe(OWN.client_id);
      const { rows } = await schema.query<{ client_encrypted: Buffer | null }>(
        "select client_encrypted from oauth_states where connection_id = $1",
        [flow.connectionId],
      );
      expect(rows[0]?.client_encrypted).toBeInstanceOf(Buffer);
      expect(rows[0]!.client_encrypted!.toString("latin1")).not.toContain(OWN.client_secret);
    });
  });

  describe("the callback", () => {
    it("exchanges the code with the person's client and folds it into the Credential", async () => {
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      expect(provider.tokenRequests.at(-1)).toMatchObject({ client_id: OWN.client_id, client_secret: OWN.client_secret });
      expect(await documentOf(fixture, connectionId)).toMatchObject({
        clientId: OWN.client_id,
        clientSecret: OWN.client_secret,
      });
    });

    it("ends a rejected client as oauth_client_rejected, and a first connect is gone", async () => {
      const fixture = await enrol();
      const flow = await start(fixture, { client_id: OWN.client_id, client_secret: "not-the-secret" });

      const location = await travel(flow.authorizeUrl, flow.cookie);

      expect(location).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=oauth_client_rejected`);
      const { rows } = await schema.query("select 1 from connections where id = $1", [flow.connectionId]);
      expect(rows).toHaveLength(0);
    });
  });

  describe("captured tenant and finite-region destinations", () => {
    const boundStart = async (fixture: TestAccountFixture, source = TENANT_SOURCE, config: Record<string, unknown> = {}) => {
      const answer = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: source, config, oauth_client: OWN, ...(source === REGION_SOURCE ? {} : { instance_address: provider.url }),
      });
      expect(answer.status, answer.text).toBe(201);
      return { ...createConnectionResponseSchema.parse(JSON.parse(answer.text)), cookie: flowCookieOf(answer) };
    };

    it("seals the tenant origin through callback, config view and reconnect and refuses replacement origins", async () => {
      const fixture = await enrol();
      const flow = await boundStart(fixture);
      expect(new URL(flow.authorize_url).origin).toBe(provider.url);
      provider.tokenResponseFields = { instance_url: provider.url };
      expect(await travel(flow.authorize_url, flow.cookie)).toContain("connect=ok");
      const document = await documentOf(fixture, flow.connection_id);
      expect(document).toMatchObject({ origin: provider.url, binding: { apiOrigin: provider.url, tokenEndpoint: `${provider.url}/token` } });
      const view = await asBrowser(fixture, "GET", `/api/dashboard/connections/${flow.connection_id}/config`);
      expect(JSON.parse(view.text)).toMatchObject({ oauth_destination: { origin: provider.url } });
      expect(view.text).not.toContain(OWN.client_secret);
      const repair = await asBrowser(fixture, "POST", `/api/dashboard/connections/${flow.connection_id}/reauthorize`, { oauth_client: OWN });
      expect(repair.status, repair.text).toBe(200);
      expect(new URL(JSON.parse(repair.text).authorize_url).origin).toBe(provider.url);
      expect(await travel(JSON.parse(repair.text).authorize_url, flowCookieOf(repair))).toContain("connect=ok");
      expect(await documentOf(fixture, flow.connection_id)).toMatchObject({ origin: provider.url, binding: document?.binding });
      const before = provider.tokenRequests.length;
      provider.tokenResponseFields = { instance_url: "https://foreign.zendesk.com" };
      const bad = await boundStart(await enrol());
      expect(await travel(bad.authorize_url, bad.cookie)).toContain("reason=provider_error");
      expect(provider.tokenRequests.length).toBe(before + 1);
      expect(await documentOf(fixture, bad.connection_id)).toBeUndefined();
    });

    it("uses sealed region selectors when mutable config is altered and refuses wrong-DC hints before POST", async () => {
      const fixture = await enrol();
      const flow = await boundStart(fixture, REGION_SOURCE, { region: "us", environment: "production" });
      await schema.query("update connections set config = $2 where id = $1", [flow.connection_id, { selection: [], region: "eu", environment: "sandbox" }]);
      provider.tokenResponseFields = { api_domain: provider.url };
      expect(await travel(flow.authorize_url, flow.cookie)).toContain("connect=ok");
      expect(await documentOf(fixture, flow.connection_id)).toMatchObject({ binding: { region: "us", environment: "production" } });
      const save = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${flow.connection_id}/config`, { config: { region: "eu", environment: "sandbox", selection: [] } });
      expect(save.status).toBe(400);
      const wrong = await boundStart(await enrol(), REGION_SOURCE, { region: "eu", environment: "sandbox" });
      const consent = await fetch(wrong.authorize_url, { redirect: "manual" });
      const landed = new URL(consent.headers.get("location")!);
      landed.searchParams.set("location", "us");
      const before = provider.tokenRequests.length;
      const response = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, { redirect: "manual", headers: { cookie: wrong.cookie } });
      expect(response.headers.get("location")).toContain("reason=provider_error");
      expect(provider.tokenRequests.length).toBe(before);
    });

    it("enforces an unrepairable OAuth declaration on the reconnect route", async () => {
      const fixture = await enrol();
      const flow = await boundStart(fixture, NONREPAIRABLE_SOURCE);
      provider.tokenResponseFields = { instance_url: provider.url };
      expect(await travel(flow.authorize_url, flow.cookie)).toContain("connect=ok");
      const answer = await asBrowser(fixture, "POST", `/api/dashboard/connections/${flow.connection_id}/reauthorize`, { oauth_client: OWN });
      expect(answer.status).toBe(409);
    });

    it("refuses initial missing Salesforce identity but authenticates refresh that omits the identity hint", async () => {
      const fixture = await enrol();
      const missing = await boundStart(fixture, INITIAL_ID_SOURCE);
      provider.tokenResponseFields = { instance_url: provider.url };
      expect(await travel(missing.authorize_url, missing.cookie)).toContain("reason=provider_error");
      expect(await documentOf(fixture, missing.connection_id)).toBeUndefined();

      const flow = await boundStart(fixture, INITIAL_ID_SOURCE);
      provider.tokenResponseFields = { instance_url: provider.url,
        id: "https://login.salesforce.com/id/00D000000000001/005000000000001" };
      expect(await travel(flow.authorize_url, flow.cookie)).toContain("connect=ok");
      const before = await documentOf(fixture, flow.connection_id);
      await schema.query("update credentials set expires_at = now() - interval '1 minute' where connection_id = $1", [flow.connection_id]);
      const { rows } = await schema.query<{ connected_at: Date | null }>("select connected_at from connections where id = $1", [flow.connection_id]);
      const current = await api.app.get(CredentialStore).open(fixture.scope, flow.connection_id);
      const plugin = api.app.get(SourceRegistry).require(INITIAL_ID_SOURCE);
      provider.tokenResponseFields = {};
      await api.app.get<CredentialRenewal>(CREDENTIAL_RENEWAL).renew({ scope: fixture.scope,
        connectionId: flow.connection_id, episode: rows[0]?.connected_at ?? null,
        authKind: plugin.authKind, current: current!, probe: async (accessToken, tokenFields) => {
          expect(tokenFields?.id).toBeUndefined();
          const identity = await probeProviderAccount({ runtime: api.app.get(SourceRuntime), plugin,
            scope: fixture.scope, connectionId: flow.connection_id, accessToken,
            tokenFields, origin: provider.url });
          expect(identity).toMatchObject({ account: "00D000000000001", credentialOwner: "005000000000001" });
        } });
      const after = await documentOf(fixture, flow.connection_id);
      expect(after?.accessToken).not.toBe(before?.accessToken);
      expect(after?.binding).toEqual(before?.binding);
    });
  });

  describe("renewal", () => {
    it("renews with the person's client from the Credential, and writes it back unchanged", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await schema.query("update credentials set expires_at = now() - interval '1 minute' where connection_id = $1", [connectionId]);
      const { rows } = await schema.query<{ connected_at: Date | null }>("select connected_at from connections where id = $1", [
        connectionId,
      ]);
      const current = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
      const before = await documentOf(fixture, connectionId);

      await api.app.get<CredentialRenewal>(CREDENTIAL_RENEWAL).renew({
        scope: fixture.scope,
        connectionId,
        episode: rows[0]?.connected_at ?? null,
        authKind: api.app.get(SourceRegistry).require(OWN_CLIENT_SOURCE_TYPE).authKind,
        current: current!,
        probe: async () => undefined,
      });

      expect(provider.tokenRequests.at(-1)).toMatchObject({
        grant_type: "refresh_token",
        client_id: OWN.client_id,
        client_secret: OWN.client_secret,
      });
      const after = await documentOf(fixture, connectionId);
      expect(after?.accessToken).not.toBe(before?.accessToken);
      expect(after).toMatchObject({ clientId: OWN.client_id, clientSecret: OWN.client_secret });
    });
  });

  describe("renewal against a client the provider no longer accepts", () => {
    it("ends the Connection, because only the person can fix their own app", async () => {
      // The person deleted or rotated their app: the provider answers `invalid_client` to the pair we
      // hold. Driven by pointing the renewal at a second provider that knows another pair.
      const other = await startFakeSourceProvider({ clientId: "someone-else", clientSecret: "someone-elses-secret" });
      try {
        const fixture = await enrol();
        const connectionId = await connect(fixture);
        await schema.query("update credentials set expires_at = now() - interval '1 minute' where connection_id = $1", [connectionId]);
        const { rows } = await schema.query<{ connected_at: Date | null }>("select connected_at from connections where id = $1", [
          connectionId,
        ]);
        const authKind = api.app.get(SourceRegistry).require(OWN_CLIENT_SOURCE_TYPE).authKind;

        const thrown = await api.app
          .get<CredentialRenewal>(CREDENTIAL_RENEWAL)
          .renew({
            scope: fixture.scope,
            connectionId,
            episode: rows[0]?.connected_at ?? null,
            authKind: { ...authKind, tokenEndpoint: `${other.url}/token` } as typeof authKind,
            current: (await api.app.get(CredentialStore).open(fixture.scope, connectionId))!,
            probe: async () => undefined,
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );

        expect(renewalEndsConnection(thrown)).toBe(true);
      } finally {
        await other.close();
      }
    });
  });

  describe("reconnect and disconnect", () => {
    it("requires the client again on a reconnect, and carries nothing over", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      const path = `/api/dashboard/connections/${connectionId}/reauthorize`;

      expect((await asBrowser(fixture, "POST", path)).status).toBe(400);

      // A wrong pair pasted now is refused by the provider — so the stored one was not used.
      const answer = await asBrowser(fixture, "POST", path, { oauth_client: { client_id: OWN.client_id, client_secret: "wrong" } });
      expect(answer.status, answer.text).toBe(200);
      const { authorize_url: authorizeUrl } = JSON.parse(answer.text) as { authorize_url: string };
      expect(await travel(authorizeUrl, flowCookieOf(answer))).toBe(
        `${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=failed&reason=oauth_client_rejected&vault=${fixture.scope.vaultId}`,
      );

      const again = await asBrowser(fixture, "POST", path, { oauth_client: OWN });
      const { authorize_url: second } = JSON.parse(again.text) as { authorize_url: string };
      expect(await travel(second, flowCookieOf(again))).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
    });

    it("erases the client with the Credential on disconnect", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);

      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`)).status).toBe(200);

      expect(await api.app.get(CredentialStore).open(fixture.scope, connectionId)).toBeUndefined();
      const { rows } = await schema.query("select 1 from credentials where connection_id = $1", [connectionId]);
      expect(rows).toHaveLength(0);
    });
  });

  // Last, over everything the file above made the browser see and the process print.
  it("never shows the secret in a response, a redirect or a log line", () => {
    expect(seen.length).toBeGreaterThan(0);
    for (const text of seen) expect(text).not.toContain(OWN.client_secret);
  });
});
