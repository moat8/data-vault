import { createServer, type Server } from "node:http";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineSlackSource } from "../../src/modules/ingestion/sources/slack/slack.js";
import { SLACK_USER_SCOPES } from "../../src/modules/ingestion/sources/slack/install.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { ApplicationsRepository } from "../../src/modules/platform/unscoped/applications.repository.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { listenOnEphemeralPort } from "../support/ephemeral-server.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const sourceType = "slack-operations-fixture";
const publicChannel = {id: "C public/+", is_channel: true, is_group: false, is_im: false, is_mpim: false, is_private: false};

describeIntegration("Slack direct operations", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let otherApi: TestApi;
  let server: Server;
  let calls: URL[];
  let providerUrl: string;
  type Answer = {status?: number; headers?: Record<string, string>; body?: unknown; bytes?: Uint8Array};
  let answer: (url: URL) => Answer | Promise<Answer>;
  let id: string;
  let token: string;
  let teamId: string;
  let ownerRequest: (path: string, body?: object) => Promise<Response>;

  beforeAll(async () => {
    server = createServer({maxHeaderSize: 64 * 1024}, async (req, res) => {
      const url = new URL(req.url!, "http://fake.invalid"); calls.push(url);
      expect(req.method).toBe("GET");
      expect(req.headers.authorization).toBe("Bearer fake-slack-user-token");
      expect(req.headers.range).toBeUndefined();
      const response = await answer(url);
      res.writeHead(response.status ?? 200, {"content-type": "application/json", ...response.headers});
      res.end(response.bytes ?? JSON.stringify(response.body));
    });
    const provider = await listenOnEphemeralPort(server, "Slack direct fake");
    providerUrl = provider.url;
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    const env = {
      OUTBOUND_GUARD_ALLOW: "127.0.0.1/32",
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "slack-direct", use: "sig", alg: "EdDSA"}]}),
    };
    api = await bootApi({schema: schema.name, googleUrl: google.url, env});
    otherApi = await bootApi({schema: schema.name, googleUrl: google.url, env});
    const source = defineSlackSource({slackApiBaseUrl: `${provider.url}/api`, slackFileDownloadOrigin: provider.url});
    for (const instance of [api, otherApi]) {
      Object.assign(instance.app.get(ConfigService).config, {sourceOperationsEnabled: true});
      instance.app.get(SourceRegistry).register({...source, sourceType, instructions: {...source.instructions!, directory: sourceType}});
    }
  });
  beforeEach(async () => {
    calls = [];
    answer = () => ({body: {ok: true, channel: publicChannel}});
    const owner = await createTestAccount({api, google, schema, identity: {sub: "slack-direct-owner", email: "slack-direct@example.com"}});
    teamId = `T-direct-${randomBytes(8).toString("hex")}`;
    id = await aConnection(schema, owner.scope, {sourceType, providerAccountId: teamId, config: {selection: ["C-another-selected-channel"], horizonDays: 30}});
    await schema.query("update connections set credential_owner_id='U-direct' where id=$1", [id]);
    await api.app.get(CredentialStore).attach(owner.scope, id, {kind: "apiKey", secret: '{"accessToken":"fake-slack-user-token"}'});
    await scopes(SLACK_USER_SCOPES);
    const apps = new ApplicationsRepository(schema.db);
    const app = await apps.create("Slack direct test");
    const redirect = "https://client.example/callback";
    await apps.addCallback(app.client_id, redirect);
    const cookies = new Map([[api.cookies.session, owner.browser.session], [api.cookies.csrf, owner.browser.csrf!]]);
    async function browser(path: string, body?: object) {
      const response = await fetch(`${api.baseUrl}${path}`, {redirect: "manual", method: body ? "POST" : "GET", headers: {
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(body ? {origin: api.publicOrigin, "x-moat8-vault": owner.scope.vaultId, "x-moat8-csrf": owner.browser.csrf!, "content-type": "application/json"} : {}),
      }, ...(body ? {body: JSON.stringify(body)} : {})});
      for (const cookie of response.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1));}
      return response;
    }
    ownerRequest = browser;
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({client_id: app.client_id, redirect_uri: redirect, response_type: "code", state: "slack-direct-state", scope: "sources:execute", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const started = await browser(`/api/oauth/authorize?${params}`);
    expect(started.status, await started.clone().text()).toBe(303);
    const path = new URL(started.headers.get("location")!, api.baseUrl).pathname;
    const approved = await browser(`${path}/decision`, {approve: true});
    expect(approved.status).toBe(200);
    const {redirect_to} = await approved.json() as {redirect_to: string};
    const resumed = await browser(new URL(redirect_to, api.baseUrl).pathname);
    const code = new URL(resumed.headers.get("location")!).searchParams.get("code")!;
    const exchanged = await fetch(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier})});
    expect(exchanged.status).toBe(200);
    token = (await exchanged.json() as {access_token: string}).access_token;
  });
  afterEach(async () => {api.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => {await otherApi?.close(); await api?.close(); await google?.close(); server?.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));});
  async function scopes(values: readonly string[] | null) {await schema.query("update connections set granted_scopes=$2 where id=$1", [id, values === null ? null : JSON.stringify(values)]);}
  function invoke(operation: string, input: object, instance = api) {
    return fetch(`${instance.baseUrl}/api/platform/source-connections/${id}/operations/${operation}`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json"}, body: JSON.stringify({input})});
  }

  it("searches the unchanged native query and releases only freshly verified channel matches", async () => {
    await scopes([...SLACK_USER_SCOPES, "search:read"]);
    const query = ' in:DM from:someone "private query" + 日 ';
    const match = {type: "message", ts: "9007199254740993.000001", text: "allowed text", username: "native_Name", channel: {id: publicChannel.id, is_private: true},
      files: [{id: "F-safe", url_private: "PRIVATE_DOWNLOAD", shares: {private: {D: []}}}], previous: {text: "PRIVATE_CONTEXT"}};
    answer = url => ({body: url.pathname.endsWith("search.messages")
      ? {ok: true, query, messages: {matches: [match, {...match, channel: {id: "D-secret"}, text: "PRIVATE_DM_TEXT"}, {...match, ts: "9007199254740993.000002"}], total: 999, pagination: {total_count: 999}, paging: {page: 1, pages: 3, total: 999, count: 10}}}
      : {ok: true, channel: url.searchParams.get("channel") === publicChannel.id ? publicChannel : {id: "D-secret", is_im: true, is_mpim: false, is_private: true}}});
    const response = await invoke("messages.search", {query});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const safe = {type: match.type, ts: match.ts, text: match.text, username: match.username, channel: publicChannel, files: [{id: "F-safe", name: null}]};
    expect((await response.json() as {result: unknown}).result).toEqual({native: {matches: [safe, {...safe, ts: "9007199254740993.000002"}]}, page: {page: 1, next_page: 2}});
    expect(calls.map(url => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      ["/api/search.messages", {query, highlight: "false", count: "10", page: "1", sort: "score", sort_dir: "desc"}],
      ["/api/conversations.info", {channel: publicChannel.id, include_num_members: "false", include_locale: "false"}],
      ["/api/conversations.info", {channel: "D-secret", include_num_members: "false", include_locale: "false"}],
    ]);
  });

  it.each([false, true])("preserves own special native Channel keys while projecting search matches (private=%s)", async privateChannel => {
    await scopes([...SLACK_USER_SCOPES, "search:read"]);
    const channel = Object.fromEntries([
      ...Object.entries({...publicChannel, is_channel: !privateChannel, is_group: privateChannel, is_private: privateChannel}),
      ["__proto__", JSON.parse('{"myProperty":"a","my_property":"b","nested":{"__proto__":{"nativeKey":"value"}}}')],
      ["constructor", {myProperty: "constructor-a", my_property: "constructor-b"}],
      ["prototype", "native-prototype-data"],
      ["custom_content", JSON.parse('{"myProperty":"custom-a","my_property":"custom-b","nested":{"__proto__":{"customKey":"custom-value"}}}')],
    ]);
    const match = {type: "message", ts: "123.000001", text: "allowed text", channel: {id: publicChannel.id},
      files: [{id: "F-safe", name: "safe.txt", url_private: "PRIVATE_DOWNLOAD", shares: {private: {D: []}}}], previous: {text: "PRIVATE_CONTEXT"}};
    answer = url => ({body: url.pathname.endsWith("search.messages")
      ? {ok: true, query: "PRIVATE_QUERY", messages: {matches: [match, {...match, channel: {id: "D-secret"}, text: "PRIVATE_DM_TEXT"}], paging: {page: 1, pages: 2, total: 777}}}
      : {ok: true, channel: url.searchParams.get("channel") === publicChannel.id ? channel : {id: "D-secret", is_im: true, is_mpim: false, is_private: true}}});
    const response = await invoke("messages.search", {query: "PRIVATE_QUERY"});
    expect(response.status, await response.clone().text()).toBe(200);
    const result = (await response.json() as {result: {native: {matches: {channel: object}[]}}}).result;
    expect(result).toEqual({native: {matches: [{type: "message", ts: "123.000001", text: "allowed text", channel, files: [{id: "F-safe", name: "safe.txt"}]}]}, page: {page: 1, next_page: 2}});
    expect(Object.hasOwn(result.native.matches[0]!.channel, "__proto__")).toBe(true);
    expect(calls.map(url => url.pathname)).toEqual(["/api/search.messages", "/api/conversations.info", "/api/conversations.info"]);
  });

  it("offers an explicit search-only owner upgrade and reconnects only a full same-user grant", async () => {
    const catalog = await ownerRequest(`/api/dashboard/connections/${id}/operation-permissions`);
    expect(catalog.status, await catalog.clone().text()).toBe(200);
    expect(await catalog.json()).toMatchObject({enabled: true, families: [{family: "slack-search", flow: "manual", instructions: expect.stringMatching(/User Token Scopes/), profiles: [{id: "search", requested_scopes: ["search:read"]}]}]});
    const snapshot = async () => (await schema.query("select c.connected_at,c.granted_scopes,c.provider_account_id,c.credential_owner_id,k.secret_encrypted from connections c join credentials k on k.connection_id=c.id where c.id=$1", [id])).rows[0];
    const original = await snapshot();
    const choices = [{family: "slack-search", profile: "search"}];
    for (const grant of [SLACK_USER_SCOPES, [...SLACK_USER_SCOPES.filter(scope => scope !== "users:read"), "search:read"]]) {
      answer = () => ({headers: {"x-oauth-scopes": grant.join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct"}});
      const refused = await ownerRequest(`/api/dashboard/connections/${id}/operation-permissions`, {choices, token: "fake-slack-user-token"});
      expect(refused.status, await refused.clone().text()).toBe(grant.includes("users:read") ? 403 : 409);
      expect(await snapshot()).toEqual(original);
    }
    for (const mismatch of [{team_id: "T-other"}, {user_id: "U-other"}, {bot_id: "B-bot"}]) {
      answer = () => ({headers: {"x-oauth-scopes": [...SLACK_USER_SCOPES, "search:read"].join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct", ...mismatch}});
      const refused = await ownerRequest(`/api/dashboard/connections/${id}/operation-permissions`, {choices, token: "fake-slack-user-token"});
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(await snapshot()).toEqual(original);
    }
    answer = () => ({headers: {"x-oauth-scopes": [...SLACK_USER_SCOPES, "search:read"].join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct"}});
    const upgraded = await ownerRequest(`/api/dashboard/connections/${id}/operation-permissions`, {choices, token: "fake-slack-user-token"});
    expect(upgraded.status, await upgraded.clone().text()).toBe(200);
    expect(await snapshot()).toMatchObject({granted_scopes: [...SLACK_USER_SCOPES, "search:read"], provider_account_id: teamId, credential_owner_id: "U-direct"});
    answer = () => ({headers: {"x-oauth-scopes": SLACK_USER_SCOPES.join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct"}});
    expect((await ownerRequest(`/api/dashboard/connections/${id}/token`, {token: "fake-slack-user-token"})).status).toBe(403);
  });

  it.each([
    {is_im: true}, {is_mpim: true}, {is_im: undefined}, {is_mpim: undefined}, {is_private: undefined},
    {is_im: "false"}, {is_private: "false"}, {is_channel: false, is_group: false}, {is_group: true},
  ])("filters direct in:DM hits with missing, contradictory or DM type proof: %j", async flags => {
    await scopes([...SLACK_USER_SCOPES, "search:read"]);
    answer = url => ({body: url.pathname.endsWith("search.messages")
      ? {ok: true, query: "in:DM", messages: {matches: [{channel: {id: "PRIVATE_TARGET"}, text: "PRIVATE_DM_TEXT"}], paging: {page: 3, pages: 8, total: 777}}}
      : {ok: true, channel: {...publicChannel, id: "PRIVATE_TARGET", ...flags}}});
    const response = await invoke("messages.search", {query: "in:DM", page: 3});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({native: {matches: []}, page: {page: 3, next_page: 4}});
    expect(calls.map(url => url.pathname)).toEqual(["/api/search.messages", "/api/conversations.info"]);
  });

  it.each(["channel_not_found", "not_in_channel", "missing_scope", "access_denied"])("excludes Conversations refusal %s without leaking targets, counts, query or logs", async error => {
    await scopes(["search:read", "channels:read"]);
    answer = url => ({body: url.pathname.endsWith("search.messages")
      ? {ok: true, query: "PRIVATE_QUERY", messages: {matches: [{channel: {id: "PRIVATE_TARGET"}, text: "PRIVATE_DM_TEXT"}], paging: {page: 1, pages: 2, total: 777}}}
      : {ok: false, error, private: "PRIVATE_ERROR_TEXT"}});
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    try {
      const response = await invoke("messages.search", {query: "PRIVATE_QUERY"});
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({result: {native: {matches: []}, page: {page: 1, next_page: 2}}});
      const logs = JSON.stringify([...stdout.mock.calls, ...stderr.mock.calls]);
      expect(logs).not.toMatch(/PRIVATE_|fake-slack-user-token|search.messages\?/);
      expect((await schema.query("select * from source_operation_attempts where connection_id=$1", [id])).rows).toEqual([]);
      expect(calls).toHaveLength(2);
    } finally {stdout.mockRestore(); stderr.mockRestore();}
  });

  it.each([
    {grant: ["search:read", "channels:read"], private: false, hits: 1},
    {grant: ["search:read", "groups:read"], private: true, hits: 1},
    {grant: ["search:read", "groups:read"], private: false, hits: 0},
    {grant: ["search:read", "channels:read"], private: true, hits: 0},
  ])("uses a complete search alternative and the actual target type: %j", async scenario => {
    await scopes(scenario.grant);
    answer = url => ({body: url.pathname.endsWith("search.messages")
      ? {ok: true, messages: {matches: [{type: "message", ts: "123.000001", channel: {id: publicChannel.id}}], paging: {page: 1, pages: 1}}}
      : {ok: true, channel: {...publicChannel, is_private: scenario.private}}});
    const response = await invoke("messages.search", {query: "as is"});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: {native: {matches: unknown[]}}}).result.native.matches).toHaveLength(scenario.hits);
  });

  it("denies missing search requirements before demand while ordinary channel reads stay available", async () => {
    for (const grant of [SLACK_USER_SCOPES, ["search:read"], ["channels:read"], []]) {
      await scopes(grant);
      const response = await invoke("messages.search", {query: "not dispatched"});
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({error: "provider_permissions_missing"});
    }
    expect(calls).toEqual([]);
    await scopes(SLACK_USER_SCOPES);
    expect((await invoke("channels.get", {channel_id: publicChannel.id})).status).toBe(200);
    expect((await schema.query("select state from connections where id=$1", [id])).rows[0]!.state).toBe("active");
  });

  it("bounds native search inputs before provider work and preserves valid sort, page and UTF-8 query", async () => {
    await scopes(["search:read", "channels:read"]);
    for (const input of [{query: ""}, {query: "😀".repeat(2049)}, {query: "q", page: 0}, {query: "q", page: 101}, {query: "q", page: "1"}, {query: "q", page_size: 0}, {query: "q", page_size: 11}, {query: "q", page_size: "10"}, {query: "q", sort: "recent"}, {query: "q", sort_dir: "up"}, {query: "q", highlight: true}, {query: "q", cursor: "opaque"}, {query: "q", team_id: "other"}]) {
      expect((await invoke("messages.search", input)).status).toBe(400);
    }
    expect(calls).toEqual([]);
    answer = () => ({body: {ok: true, messages: {matches: [], paging: {page: 100, pages: 200, total: 999}}}});
    const query = "😀".repeat(2048);
    const response = await invoke("messages.search", {query, page: 100, page_size: 1, sort: "timestamp", sort_dir: "asc"});
    expect(response.status).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({native: {matches: []}, page: {page: 100, next_page: null}});
    expect(Object.fromEntries(calls[0]!.searchParams)).toEqual({query, highlight: "false", count: "1", page: "100", sort: "timestamp", sort_dir: "asc"});
  });

  it("caps search at ten unique target checks and refuses an oversized provider page before preflight", async () => {
    await scopes(["search:read", "channels:read"]);
    let count = 11;
    answer = url => ({body: url.pathname.endsWith("search.messages")
      ? {ok: true, messages: {matches: Array.from({length: count}, (_, index) => ({type: "message", ts: `123.${index}`, channel: {id: `C-${index}`}})), paging: {page: 1, pages: 1}}}
      : {ok: true, channel: {...publicChannel, id: url.searchParams.get("channel")}}});
    expect((await invoke("messages.search", {query: "q"})).status).toBe(503);
    expect(calls).toHaveLength(1);
    calls = []; count = 10;
    const response = await invoke("messages.search", {query: "q"});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: {native: {matches: unknown[]}}}).result.native.matches).toHaveLength(10);
    expect(calls.filter(url => url.pathname.endsWith("search.messages"))).toHaveLength(1);
    expect(calls.filter(url => url.pathname.endsWith("conversations.info"))).toHaveLength(10);
    expect(calls).toHaveLength(11);
  }, 40_000);

  it.each([
    {matches: [], paging: {page: 2, pages: 3}}, {matches: [], paging: {page: 1, pages: "3"}},
    {matches: [], pagination: {page: 1, page_count: 3}}, {matches: [{channel: {id: 1}}], paging: {page: 1, pages: 1}},
    {matches: [{type: "message", ts: "123.000001", channel: {id: "C"}}, {type: "message", ts: "123.000002", channel: {id: "C"}}], paging: {page: 1, pages: 1}},
  ])("rejects malformed native paging or a provider page above requested count: %j", async messages => {
    await scopes(["search:read", "channels:read"]);
    answer = () => ({body: {ok: true, messages}});
    const response = await invoke("messages.search", {query: "q", page_size: 1});
    expect(response.status).toBe(503);
    expect(calls.map(url => url.pathname)).toEqual(["/api/search.messages"]);
  });

  it("persists a legacy search grant probe once and shares actual permissions with a second HTTP instance", async () => {
    await scopes(null);
    answer = url => url.pathname.endsWith("auth.test")
      ? {headers: {"x-oauth-scopes": "search:read,groups:read"}, body: {ok: true, team_id: teamId, user_id: "U-direct"}}
      : {body: {ok: true, messages: {matches: [], paging: {page: 1, pages: 0}}}};
    for (const instance of [api, otherApi]) {
      const response = await invoke("messages.search", {query: "q"}, instance);
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await response.json() as {result: unknown}).result).toEqual({native: {matches: []}, page: {page: 1, next_page: null}});
    }
    expect(calls.map(url => url.pathname)).toEqual(["/api/auth.test", "/api/search.messages", "/api/search.messages"]);
    expect((await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes).toEqual(["search:read", "groups:read"]);
  });

  it.each([401, 429, 503])("does not mask or retry a target HTTP%s failure as search filtering", async status => {
    await scopes(["search:read", "channels:read"]);
    answer = url => url.pathname.endsWith("search.messages")
      ? {body: {ok: true, messages: {matches: [{channel: {id: "C-first"}}, {channel: {id: "C-never"}}], paging: {page: 1, pages: 1}}}}
      : {status, headers: {"retry-after": "10"}, body: {ok: false, error: status === 401 ? "invalid_auth" : "ratelimited", private: "PRIVATE_ERROR_TEXT"}};
    const response = await invoke("messages.search", {query: "PRIVATE_QUERY"});
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/PRIVATE_|C-first|C-never/);
    expect(calls.map(url => url.pathname)).toEqual(["/api/search.messages", "/api/conversations.info"]);
  });

  it.each(["token_revoked", "invalid_auth", "account_inactive"])("aborts the whole search on Conversations auth failure %s without filter-success or retry", async error => {
    await scopes(["search:read", "channels:read"]);
    answer = url => ({body: url.pathname.endsWith("search.messages")
      ? {ok: true, messages: {matches: [{channel: {id: "C-first"}}, {channel: {id: "C-never"}}], paging: {page: 1, pages: 1}}}
      : {ok: false, error, private: "PRIVATE_ERROR_TEXT"}});
    const response = await invoke("messages.search", {query: "PRIVATE_QUERY"});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error: "connection_needs_reconnect"});
    expect(calls.map(url => url.pathname)).toEqual(["/api/search.messages", "/api/conversations.info"]);
  });

  it.each([1, 2])("fences search continuation and result release when the owner reconnects during proof of %i targets", async count => {
    await scopes([...SLACK_USER_SCOPES, "search:read"]);
    answer = async url => {
      if (url.pathname.endsWith("search.messages")) return {body: {ok: true, messages: {matches: [{type: "message", ts: "123.000001", channel: {id: "C-first"}}, {type: "message", ts: "123.000002", channel: {id: "C-never"}}].slice(0, count), paging: {page: 1, pages: 1}}}};
      if (url.pathname.endsWith("auth.test")) return {headers: {"x-oauth-scopes": [...SLACK_USER_SCOPES, "search:read"].join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct"}};
      const reconnected = await ownerRequest(`/api/dashboard/connections/${id}/token`, {token: "fake-slack-user-token"});
      expect(reconnected.status, await reconnected.clone().text()).toBe(200);
      return {body: {ok: true, channel: {...publicChannel, id: "C-first"}}};
    };
    const response = await invoke("messages.search", {query: "PRIVATE_QUERY"});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error: "connection_needs_reconnect"});
    expect(calls.map(url => url.pathname)).toEqual(["/api/search.messages", "/api/conversations.info", "/api/auth.test"]);
  });

  it("reads a verified public channel outside sync selection through the native no-store port", async () => {
    const response = await invoke("channels.get", {channel_id: publicChannel.id});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({outcome: "succeeded", result: {native: {channel: publicChannel}}});
    expect(calls.map(url => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([["/api/conversations.info", {channel: publicChannel.id, include_num_members: "false", include_locale: "false"}]]);
    expect((await schema.query("select * from manifest_files")).rows).toEqual([]);
  });

  it("reads only whitelisted metadata after fresh channel sharing proof with the baseline grant", async () => {
    const file = {id: "F native/+", name: " original.html ", title: "Title", mimetype: "text/html", filetype: "html", size: 7, created: 123, mode: "hosted", is_external: false,
      channels: [publicChannel.id, "C-other"], groups: ["G-secret"], ims: ["D-secret"], shares: {private: {"D-secret": [{ts: "123.000001"}]}}, url_private: "PRIVATE_URL", comments: [{comment: "PRIVATE_COMMENT"}]};
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, file, comments: [{comment: "PRIVATE_COMMENT"}]}});
    const response = await invoke("files.get", {channel_id: publicChannel.id, file_id: file.id});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json() as {result: unknown}).result).toEqual({file: {id: file.id, name: " original.html ", title: "Title", mimetype: "text/html", filetype: "html", size: 7, created: 123, mode: "hosted", is_external: false}});
    expect(calls.map(url => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      ["/api/conversations.info", {channel: publicChannel.id, include_num_members: "false", include_locale: "false"}],
      ["/api/files.info", {file: file.id, limit: "1"}],
    ]);
    expect((await schema.query("select * from manifest_files")).rows).toEqual([]);
  });

  it("downloads original binary as canonical base64 after fresh proof without active HTTP content", async () => {
    answer = url => {
      if (url.pathname.endsWith("conversations.info")) return {body: {ok: true, channel: publicChannel}};
      if (url.pathname.endsWith("files.info")) return {body: {ok: true, file: {id: "F-bytes", name: " original.html ", mode: "hosted", is_external: false, channels: [publicChannel.id], url_private_download: `${providerUrl}/original`, url_private: `${providerUrl}/fallback`}}};
      return {headers: {"content-type": "text/html; charset=utf-8"}, bytes: new Uint8Array([0, 255, 128, 65])};
    };
    const response = await invoke("files.download", {channel_id: publicChannel.id, file_id: "F-bytes"});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json() as {result: unknown}).result).toEqual({file_id: "F-bytes", name: " original.html ", media_type: "text/html; charset=utf-8", byte_length: 4, content_base64: "AP+AQQ=="});
    expect(calls.map(url => url.pathname)).toEqual(["/api/conversations.info", "/api/files.info", "/original"]);
    expect((await schema.query("select * from manifest_files")).rows).toEqual([]);
  });

  it.each<{status: number; headers: Record<string, string>}>([
    {status: 206, headers: {"content-range": "bytes 0-0/10"}},
    {status: 202, headers: {}}, {status: 204, headers: {}},
    {status: 200, headers: {"content-range": "bytes 0-0/10"}},
  ])("refuses partial or unfinished CDN responses instead of publishing an original file: %j", async scenario => {
    answer = url => {
      if (url.pathname.endsWith("conversations.info")) return {body: {ok: true, channel: publicChannel}};
      if (url.pathname.endsWith("files.info")) return {body: {ok: true, file: {id: "F", channels: [publicChannel.id], is_external: false, url_private: `${providerUrl}/original`}}};
      return {...scenario, bytes: new Uint8Array([65])};
    };
    const response = await invoke("files.download", {channel_id: publicChannel.id, file_id: "F"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: expect.any(String)});
    expect(calls.map(url => url.pathname)).toEqual(["/api/conversations.info", "/api/files.info", "/original"]);
  });

  it.each([
    {private: false, sharing: {channels: [publicChannel.id]}, status: 200},
    {private: true, sharing: {groups: [publicChannel.id]}, status: 200},
    {private: false, sharing: {shares: {public: {[publicChannel.id]: [{ts: "123.000001"}]}}}, status: 200},
    {private: true, sharing: {shares: {private: {[publicChannel.id]: [{ts: "123.000001"}]}}}, status: 200},
    {private: false, sharing: {ims: [publicChannel.id], shares: {private: {"D-secret": [{ts: "123.000001"}]}}}, status: 404},
    {private: false, sharing: {groups: [publicChannel.id]}, status: 404},
    {private: true, sharing: {channels: [publicChannel.id]}, status: 404},
    {private: false, sharing: {channels: ["C-other"]}, status: 404},
    {private: false, sharing: {}, status: 404},
    {private: false, sharing: {shares: {public: {[publicChannel.id]: []}}}, status: 404},
    {private: false, sharing: {shares: {public: {[publicChannel.id]: [{ts: 123}]}}}, status: 404},
  ])("uses fresh type-specific native file sharing evidence: %j", async scenario => {
    await scopes(["files:read", scenario.private ? "groups:read" : "channels:read"]);
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: {...publicChannel, is_private: scenario.private}} : {ok: true, file: {id: "F", ...scenario.sharing}}});
    const response = await invoke("files.get", {channel_id: publicChannel.id, file_id: "F"});
    expect(response.status, await response.clone().text()).toBe(scenario.status);
    if (scenario.status === 200) expect((await response.json() as {result: unknown}).result).toEqual({file: {id: "F", name: null}});
    expect(calls.map(url => url.pathname)).toEqual(["/api/conversations.info", "/api/files.info"]);
  });

  it.each(["files.get", "files.download"])("checks strict file input, target type, scopes, identity and fresh sharing for %s", async operation => {
    for (const input of [{file_id: "F"}, {channel_id: "C"}, {channel_id: "", file_id: "F"}, {channel_id: "C", file_id: 1}, {channel_id: "C", file_id: "😀".repeat(65)}, {channel_id: "C", file_id: "F", url: "https://evil.invalid"}]) {
      expect((await invoke(operation, input)).status).toBe(400);
    }
    for (const grant of [["files:read"], ["channels:read"], ["groups:read"]]) {
      await scopes(grant);
      expect((await invoke(operation, {channel_id: publicChannel.id, file_id: "F"})).status).toBe(403);
    }
    expect(calls).toEqual([]);
    await scopes(["files:read", "groups:read"]);
    expect((await invoke(operation, {channel_id: publicChannel.id, file_id: "F"})).status).toBe(403);
    expect(calls.map(url => url.pathname)).toEqual(["/api/conversations.info"]);
    await scopes(SLACK_USER_SCOPES);
    for (const channel of [{...publicChannel, is_im: true}, {...publicChannel, is_mpim: undefined}]) {
      answer = () => ({body: {ok: true, channel}});
      expect((await invoke(operation, {channel_id: publicChannel.id, file_id: "F"})).status).toBe(404);
    }
    for (const file of [{id: "F-other", channels: [publicChannel.id]}, {id: "F", channels: [publicChannel.id], size: -1}]) {
      answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, file}});
      expect((await invoke(operation, {channel_id: publicChannel.id, file_id: "F"})).status).toBe(503);
    }
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, file: {id: "F", channels: [publicChannel.id]}}});
    expect((await invoke("files.get", {channel_id: publicChannel.id, file_id: "F"})).status).toBe(200);
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, file: {id: "F", ims: ["D-secret"]}}});
    expect((await invoke(operation, {channel_id: publicChannel.id, file_id: "F"})).status).toBe(404);
    expect(calls.some(url => !url.pathname.startsWith("/api/"))).toBe(false);
  });

  it.each([
    {is_external: true}, {mode: "external"}, {external_type: "dropbox"}, {is_external: undefined},
    {url_private_download: "https://evil.invalid/secret"}, {url_private_download: "https://files.slack.com.evil.invalid/secret"},
    {url_private_download: "https://slack.com/api/auth.test"}, {url_private_download: "//files.slack.com/secret"},
    {url_private_download: "https:\\files.slack.com/secret"}, {url_private_download: " https://files.slack.com/secret"},
    {url_private_download: ""},
  ])("refuses unsafe download metadata before any bearer-bearing file request: %j", async fields => {
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, file: {id: "F", channels: [publicChannel.id], is_external: false, mode: "hosted", url_private_download: `${providerUrl}/original`, ...fields}}});
    const response = await invoke("files.download", {channel_id: publicChannel.id, file_id: "F"});
    expect(response.status).toBe(404);
    expect(await response.text()).not.toMatch(/fake-slack-user-token|evil.invalid|secret/);
    expect(calls.map(url => url.pathname)).toEqual(["/api/conversations.info", "/api/files.info"]);
  });

  it("refuses wrong-origin URLs and redirects without leaking bearer or following a location", async () => {
    let download = `${providerUrl}/original#fragment`;
    answer = url => {
      if (url.pathname.endsWith("conversations.info")) return {body: {ok: true, channel: publicChannel}};
      if (url.pathname.endsWith("files.info")) return {body: {ok: true, file: {id: "F", channels: [publicChannel.id], is_external: false, url_private_download: download}}};
      return {status: 302, headers: {location: `${providerUrl}/bearer-trap`}, body: {secret: "PRIVATE_ERROR_TEXT"}};
    };
    for (const value of [`${providerUrl}/original#fragment`, providerUrl.replace("//", "//user:pass@") + "/original", providerUrl.replace("http:", "https:") + "/original"]) {
      download = value;
      expect((await invoke("files.download", {channel_id: publicChannel.id, file_id: "F"})).status).toBe(404);
    }
    download = `${providerUrl}/original`;
    const response = await invoke("files.download", {channel_id: publicChannel.id, file_id: "F"});
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/PRIVATE_ERROR_TEXT|fake-slack-user-token|bearer-trap/);
    expect(calls.filter(url => !url.pathname.startsWith("/api/")).map(url => url.pathname)).toEqual(["/original"]);
  });

  it.each([undefined, "invalid", "*/*"])("uses url_private fallback, nullable name and binary MIME fallback for %j", async contentType => {
    answer = url => {
      if (url.pathname.endsWith("conversations.info")) return {body: {ok: true, channel: {...publicChannel, is_private: true}}};
      if (url.pathname.endsWith("files.info")) return {body: {ok: true, file: {id: "F", groups: [publicChannel.id], is_external: false, url_private: `${providerUrl}/fallback`}}};
      return {headers: {"content-type": contentType ?? ""}, bytes: new Uint8Array()};
    };
    const response = await invoke("files.download", {channel_id: publicChannel.id, file_id: "F"});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({file_id: "F", name: null, media_type: "application/octet-stream", byte_length: 0, content_base64: ""});
    expect(calls.at(-1)!.pathname).toBe("/fallback");
  });

  it.each(["metadata", "content-length", "stream", "compressed"])("bounds download bytes independently of provider size hints: %s", async kind => {
    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 65);
    const bytes = kind === "compressed" ? gzipSync(oversized) : oversized;
    answer = url => {
      if (url.pathname.endsWith("conversations.info")) return {body: {ok: true, channel: publicChannel}};
      if (url.pathname.endsWith("files.info")) return {body: {ok: true, file: {id: "F", channels: [publicChannel.id], is_external: false, size: kind === "metadata" ? oversized.byteLength : 1, url_private_download: `${providerUrl}/original`}}};
      return {headers: {"content-type": "application/octet-stream", ...(kind === "stream" ? {} : {"content-length": String(bytes.byteLength)}), ...(kind === "compressed" ? {"content-encoding": "gzip"} : {})}, bytes};
    };
    const response = await invoke("files.download", {channel_id: publicChannel.id, file_id: "F"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: expect.any(String)});
    expect(calls.map(url => url.pathname)).toEqual(["/api/conversations.info", "/api/files.info", ...(kind === "metadata" ? [] : ["/original"])]);
  });

  it("accepts exactly 8 MiB and returns canonical padded base64 with the actual byte length", async () => {
    answer = url => {
      if (url.pathname.endsWith("conversations.info")) return {body: {ok: true, channel: publicChannel}};
      if (url.pathname.endsWith("files.info")) return {body: {ok: true, file: {id: "F", channels: [publicChannel.id], is_external: false, name: "", url_private: `${providerUrl}/original`}}};
      return {headers: {"content-type": "application/octet-stream"}, bytes: Buffer.alloc(8 * 1024 * 1024, 65)};
    };
    const response = await invoke("files.download", {channel_id: publicChannel.id, file_id: "F"});
    expect(response.status, response.status === 200 ? "" : await response.clone().text()).toBe(200);
    const {result} = await response.json() as {result: {content_base64: string; byte_length: number; name: string}};
    expect(result.byte_length).toBe(8388608);
    expect(result.name).toBe("");
    expect(result.content_base64 === "QUFB".repeat(2796202) + "QUE=").toBe(true);
  });

  it("lists one native page, requires both read scopes by default and filters unverified conversations", async () => {
    const privateChannel = {id: "G-private", is_group: true, is_im: false, is_mpim: false, is_private: true};
    answer = () => ({body: {ok: true, channels: [publicChannel, privateChannel, {...publicChannel, id: "D-secret", is_im: true}], response_metadata: {next_cursor: " opaque /+ cursor "}}});
    const response = await invoke("channels.list", {});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({result: {native: {channels: [publicChannel, privateChannel]}, page: {next_cursor: " opaque /+ cursor "}}});
    expect(calls.map(url => Object.fromEntries(url.searchParams))).toEqual([{types: "public_channel,private_channel", exclude_archived: "false", limit: "100"}]);
    await scopes(["channels:read"]);
    expect((await invoke("channels.list", {})).status).toBe(403);
    expect(calls).toHaveLength(1);
    answer = () => ({body: {ok: true, channels: [], response_metadata: {next_cursor: "next-empty-page"}}});
    const empty = await invoke("channels.list", {channel_types: ["public_channel"], cursor: " exact cursor "});
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({result: {native: {channels: []}, page: {next_cursor: "next-empty-page"}}});
    expect(calls[1]!.searchParams.get("cursor")).toBe(" exact cursor ");
  });

  it("reads one history page with exact timestamps and projects nested files without changing native content", async () => {
    const message = {type: "message", ts: "9007199254740993.000001", text: "<script>data</script>",
      blocks: [{type: "section", block_id: "native_Key", text: {type: "mrkdwn", text: "myProperty my_property"}}],
      attachments: [{text: "data", files: [{id: "F-nested", name: "native.txt", shares: {private: {D: []}}, url_private: "secret-download"}]}],
      files: [{id: "F-safe", name: "note.txt", size: 12, ims: ["D-secret"], groups: ["G-secret"], shares: {private: {D: []}}, url_private_download: "secret-download"}]};
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, messages: [message], has_more: true, is_limited: true}});
    const response = await invoke("messages.history", {channel_id: publicChannel.id, oldest: "9007199254740993.000000", cursor: " opaque/+= ", inclusive: true});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({result: {native: {messages: [{...message,
      attachments: [{text: "data", files: [{id: "F-nested", name: "native.txt"}]}], files: [{id: "F-safe", name: "note.txt", size: 12}]}]}, page: {next_cursor: null, has_more: true, is_limited: true}}});
    expect(calls.map(url => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      ["/api/conversations.info", {channel: publicChannel.id, include_num_members: "false", include_locale: "false"}],
      ["/api/conversations.history", {channel: publicChannel.id, oldest: "9007199254740993.000000", cursor: " opaque/+= ", inclusive: "true", limit: "15", include_all_metadata: "false"}],
    ]);
  });

  it("gets only the exact string timestamp and addresses replies through the supplied parent", async () => {
    const ts = "9007199254740993.000001";
    const parent = "9007199254740993.000000";
    let found = true;
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, messages: url.pathname.endsWith("conversations.replies")
      ? [{type: "message", ts: parent}, {type: "message", ts: found ? ts : "9007199254740993.000002", thread_ts: parent}]
      : [{type: "message", ts: found ? ts : "9007199254740993.000002"}]}});
    for (const thread of [false, true]) {
      found = true;
      const input = {channel_id: publicChannel.id, ts, ...(thread ? {thread_ts: parent} : {})};
      const response = await invoke("messages.get", input);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({result: {native: {message: {ts}}}});
      const upstream = calls.at(-1)!;
      expect(upstream.pathname).toBe(thread ? "/api/conversations.replies" : "/api/conversations.history");
      expect(Object.fromEntries(upstream.searchParams)).toEqual(thread
        ? {channel: publicChannel.id, ts: parent, oldest: ts, latest: ts, inclusive: "true", limit: "2"}
        : {channel: publicChannel.id, oldest: ts, inclusive: "true", limit: "1", include_all_metadata: "false"});
      found = false;
      expect((await invoke("messages.get", input)).status).toBe(404);
    }
    expect(calls).toHaveLength(8);
  });

  it("keeps a parent-only thread as a successful single page and preserves native continuation", async () => {
    const parent = {type: "message", ts: "123.000001", reply_count: 0};
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, messages: [parent], response_metadata: {next_cursor: " next "}}});
    const response = await invoke("threads.replies", {channel_id: publicChannel.id, thread_ts: parent.ts, oldest: "100.000000", latest: "124.000000", page_size: 1});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({result: {native: {messages: [parent]}, page: {next_cursor: " next ", has_more: true, is_limited: false}}});
    expect(Object.fromEntries(calls[1]!.searchParams)).toEqual({channel: publicChannel.id, ts: parent.ts, oldest: "100.000000", latest: "124.000000", inclusive: "false", limit: "1"});
    expect(calls).toHaveLength(2);
  });

  it.each([
    {is_im: undefined}, {is_mpim: undefined}, {is_private: undefined}, {is_im: "false"},
    {is_mpim: true}, {is_im: true}, {is_private: "false"}, {is_channel: false, is_group: false},
    {is_group: true}, {is_channel: false, is_group: true, is_private: false},
  ])("refuses ambiguous/DM channel flags before content fetch: %j", async flags => {
    answer = () => ({body: {ok: true, channel: {...publicChannel, ...flags}}});
    const response = await invoke("messages.history", {channel_id: publicChannel.id});
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(calls.map(url => url.pathname)).toEqual(["/api/conversations.info"]);
  });

  it.each([
    {private: false, grant: ["channels:read", "channels:history"], status: 200, exchanges: 2},
    {private: true, grant: ["groups:read", "groups:history"], status: 200, exchanges: 2},
    {private: false, grant: ["groups:read", "groups:history"], status: 403, exchanges: 1},
    {private: true, grant: ["channels:read", "channels:history"], status: 403, exchanges: 1},
    {private: true, grant: ["groups:read", "channels:history"], status: 403, exchanges: 0},
    {private: false, grant: ["channels:history"], status: 403, exchanges: 0},
  ])("applies only a complete scope alternative for the verified type: %j", async scenario => {
    await scopes(scenario.grant);
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: {...publicChannel, is_private: scenario.private}} : {ok: true, messages: []}});
    const response = await invoke("messages.history", {channel_id: publicChannel.id});
    expect(response.status).toBe(scenario.status);
    expect(calls).toHaveLength(scenario.exchanges);
    if (scenario.status === 200) expect(await response.json()).toMatchObject({result: {native: {messages: []}, page: {next_cursor: null, has_more: false, is_limited: false}}});
  });

  it("does not bypass private membership or treat HTTP200 ok:false as a success", async () => {
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: {...publicChannel, is_private: true}} : {ok: false, error: "not_in_channel", response_metadata: {messages: ["PRIVATE_ERROR_TEXT"]}}});
    const refused = await invoke("threads.replies", {channel_id: publicChannel.id, thread_ts: "123.000001"});
    expect(refused.status).toBe(404);
    expect(await refused.text()).not.toContain("PRIVATE_ERROR_TEXT");
    expect(calls).toHaveLength(2);
  });

  it("validates strict inputs before provider work", async () => {
    for (const [operation, input] of [
      ["channels.list", {channel_types: ["im"]}], ["channels.list", {channel_types: ["public_channel", "public_channel"]}],
      ["channels.list", {page_size: 101}], ["channels.list", {page_size: "2"}],
      ["channels.get", {channel_id: "x", token: "evil"}], ["channels.get", {channel_id: "😀".repeat(65)}],
      ["messages.history", {channel_id: "x", page_size: 16}], ["messages.history", {channel_id: "x", team_id: "other"}],
      ["messages.get", {channel_id: "x", ts: 123.456}], ["messages.get", {channel_id: "x", ts: " 123.456"}],
      ["threads.replies", {channel_id: "x", thread_ts: "123.456", url: "https://evil.invalid"}],
    ] as const) expect((await invoke(operation, input)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it.each([
    {ok: true, messages: [{type: "message", ts: 123.000001}]},
    {ok: true, messages: [{type: "message", ts: "123.000001", files: [{id: "F", size: -1}]}]},
    {ok: true, messages: [], has_more: "false"},
    {ok: true, messages: [], response_metadata: {next_cursor: false}},
    {messages: []},
  ])("rejects unsafe or malformed provider results: %j", async body => {
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : body});
    const response = await invoke("messages.history", {channel_id: publicChannel.id});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: expect.any(String)});
    expect(calls).toHaveLength(2);
  });

  it("preserves native collision keys and projects absent file names to null", async () => {
    const message = JSON.parse('{"type":"message","ts":"123.000001","myProperty":1,"my_property":2,"__proto__":{"data":true},"constructor":"native-data","files":[{"id":"F","url_private":"SECRET"}]}');
    answer = url => ({body: url.pathname.endsWith("conversations.info") ? {ok: true, channel: publicChannel} : {ok: true, messages: [message]}});
    const response = await invoke("messages.history", {channel_id: publicChannel.id});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({result: {native: {messages: [{...message, files: [{id: "F", name: null}]}]}}});
  });

  it("discovers all eight operations without upstream work or cumulative scope requirements", async () => {
    await scopes(["channels:read", "channels:history"]);
    const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations`, {headers: {authorization: `Bearer ${token}`}});
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const catalog = await response.json() as {operations: {id: string; availability: {state: string}; requirements: unknown; input_schema: unknown}[]};
    expect(catalog.operations.map(operation => operation.id)).toEqual(["channels.get", "channels.list", "files.download", "files.get", "messages.get", "messages.history", "messages.search", "threads.replies"]);
    expect(catalog.operations.filter(operation => !operation.id.startsWith("files.") && operation.id !== "messages.search").every(operation => operation.availability.state === "ready")).toBe(true);
    const search = catalog.operations.find(operation => operation.id === "messages.search")!;
    expect(search.availability).toMatchObject({state: "upgrade_required", reason_code: "provider_permissions_missing"});
    expect(search.requirements).toEqual({any_of: [
      {all: [{kind: "oauth_scope", value: "search:read"}, {kind: "oauth_scope", value: "channels:read"}]},
      {all: [{kind: "oauth_scope", value: "search:read"}, {kind: "oauth_scope", value: "groups:read"}]},
    ]});
    expect(search.input_schema).toMatchObject({description: expect.stringMatching(/legacy.*unverified/)});
    expect(catalog.operations.find(operation => operation.id === "messages.history")!.requirements).toEqual({any_of: [
      {all: [{kind: "oauth_scope", value: "channels:read"}, {kind: "oauth_scope", value: "channels:history"}]},
      {all: [{kind: "oauth_scope", value: "groups:read"}, {kind: "oauth_scope", value: "groups:history"}]},
    ]});
    for (const operation of catalog.operations.filter(operation => operation.id.startsWith("files."))) {
      expect(operation.requirements).toEqual({any_of: [
        {all: [{kind: "oauth_scope", value: "channels:read"}, {kind: "oauth_scope", value: "files:read"}]},
        {all: [{kind: "oauth_scope", value: "groups:read"}, {kind: "oauth_scope", value: "files:read"}]},
      ]});
      expect(operation.input_schema).toMatchObject({type: "object", required: ["channel_id", "file_id"], additionalProperties: false});
      expect(operation.availability).toMatchObject({state: "upgrade_required", reason_code: "provider_permissions_missing"});
    }
    expect(calls).toEqual([]);
  });

  it("shares a 429 pause across instances and never retries the provider call", async () => {
    answer = () => ({status: 429, headers: {"retry-after": "10"}, body: {ok: false, error: "ratelimited", secret: "PRIVATE_ERROR_TEXT"}});
    const response = await invoke("channels.get", {channel_id: publicChannel.id});
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("PRIVATE_ERROR_TEXT");
    expect(calls).toHaveLength(1);
    expect((await invoke("channels.get", {channel_id: publicChannel.id}, otherApi)).status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("atomically stores actual Slack scope evidence on owner token attach and replacement", async () => {
    let grant = [...SLACK_USER_SCOPES, "unrelated:scope"];
    answer = () => ({headers: {"x-oauth-scopes": grant.join(",")}, body: {ok: true, team_id: "T-attached", user_id: "U-direct", team: "Attached fake"}});
    const attached = await ownerRequest("/api/dashboard/connections/token", {source_type: sourceType, config: {}, token: "fake-slack-user-token"});
    expect(attached.status, await attached.clone().text()).toBe(201);
    const attachedId = (await attached.json() as {connection_id: string}).connection_id;
    const evidence = async () => (await schema.query("select granted_scopes,credential_owner_id,provider_account_id from connections where id=$1", [attachedId])).rows[0];
    expect(await evidence()).toEqual({granted_scopes: [...SLACK_USER_SCOPES, "unrelated:scope"], credential_owner_id: "U-direct", provider_account_id: "T-attached"});
    grant = [...SLACK_USER_SCOPES];
    const replaced = await ownerRequest(`/api/dashboard/connections/${attachedId}/token`, {token: "fake-slack-user-token"});
    expect(replaced.status, await replaced.clone().text()).toBe(200);
    expect(await evidence()).toEqual({granted_scopes: [...SLACK_USER_SCOPES], credential_owner_id: "U-direct", provider_account_id: "T-attached"});
    expect(calls.map(url => url.pathname)).toEqual(["/api/auth.test", "/api/auth.test"]);
  });

  it.each([
    ["channels.list", {channel_types: ["public_channel"]}],
    ["channels.get", {channel_id: publicChannel.id}],
    ["messages.history", {channel_id: publicChannel.id}],
    ["messages.get", {channel_id: publicChannel.id, ts: "123.000001"}],
    ["threads.replies", {channel_id: publicChannel.id, thread_ts: "123.000001"}],
    ["files.get", {channel_id: publicChannel.id, file_id: "F"}],
    ["files.download", {channel_id: publicChannel.id, file_id: "F"}],
  ] as const)("probes a legacy null grant once for %s and shares persisted evidence across instances", async (operation, input) => {
    await scopes(null);
    answer = url => {
      if (url.pathname.endsWith("auth.test")) return {headers: {"x-oauth-scopes": SLACK_USER_SCOPES.join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct"}};
      if (url.pathname.endsWith("conversations.info")) return {body: {ok: true, channel: publicChannel}};
      if (url.pathname.endsWith("conversations.list")) return {body: {ok: true, channels: []}};
      if (url.pathname.endsWith("files.info")) return {body: {ok: true, file: {id: "F", is_external: false, channels: [publicChannel.id], url_private: `${providerUrl}/original`}}};
      if (url.pathname === "/original") return {bytes: new Uint8Array([65])};
      return {body: {ok: true, messages: [{type: "message", ts: "123.000001"}]}};
    };
    const response = await invoke(operation, input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(calls[0]!.pathname).toBe("/api/auth.test");
    expect((await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes).toEqual(SLACK_USER_SCOPES);
    expect((await invoke(operation, input, otherApi)).status).toBe(200);
    expect(calls.filter(url => url.pathname.endsWith("auth.test"))).toHaveLength(1);
  });

  it.each([
    {team_id: "T-other"}, {user_id: "U-other"},
  ])("refuses mismatched legacy probe identity without saving evidence: %j", async mismatch => {
    await scopes(null);
    answer = () => ({headers: {"x-oauth-scopes": SLACK_USER_SCOPES.join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct", ...mismatch}});
    expect((await invoke("channels.get", {channel_id: publicChannel.id})).status).toBe(409);
    expect(calls.map(url => url.pathname)).toEqual(["/api/auth.test"]);
    expect((await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes).toBeNull();
  });

  it.each([{bot_id: "B-bot"}, {user_id: undefined}, {team_id: 123}])("refuses bot or malformed legacy identity before content: %j", async invalid => {
    await scopes(null);
    answer = () => ({headers: {"x-oauth-scopes": SLACK_USER_SCOPES.join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct", ...invalid}});
    expect((await invoke("channels.get", {channel_id: publicChannel.id})).status).toBe(503);
    expect(calls.map(url => url.pathname)).toEqual(["/api/auth.test"]);
  });

  it("keeps an absent scope header unknown and checks only actual complete permission packages", async () => {
    await scopes(null);
    let header: string | undefined;
    answer = (url): Answer => url.pathname.endsWith("auth.test")
      ? {headers: header === undefined ? {} : {"x-oauth-scopes": header}, body: {ok: true, team_id: teamId, user_id: "U-direct"}}
      : {body: {ok: true, channel: publicChannel}};
    const unknown = await invoke("channels.get", {channel_id: publicChannel.id});
    expect(unknown.status).toBe(403);
    expect(await unknown.json()).toMatchObject({error: "provider_permissions_unknown"});
    expect(calls).toHaveLength(1);
    header = "channels:read";
    expect((await invoke("channels.get", {channel_id: publicChannel.id})).status).toBe(200);
    expect((await invoke("messages.history", {channel_id: publicChannel.id})).status).toBe(403);
    expect(calls.map(url => url.pathname)).toEqual(["/api/auth.test", "/api/auth.test", "/api/conversations.info"]);
    expect((await schema.query("select state,granted_scopes from connections where id=$1", [id])).rows[0]).toEqual({state: "active", granted_scopes: ["channels:read"]});
  });

  it("does not let a late Slack probe overwrite an actual owner reconnect or dispatch content", async () => {
    await scopes(null);
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>(resolve => {release = resolve;});
    const observed = new Promise<void>(resolve => {started = resolve;});
    let first = true;
    answer = async () => {
      const old = first; first = false;
      if (old) {started(); await held;}
      return {headers: {"x-oauth-scopes": [...SLACK_USER_SCOPES, ...(old ? [] : ["search:read"])].join(",")}, body: {ok: true, team_id: teamId, user_id: "U-direct"}};
    };
    const pending = invoke("channels.get", {channel_id: publicChannel.id});
    try {
      await observed;
      const reconnected = await ownerRequest(`/api/dashboard/connections/${id}/token`, {token: "fake-slack-user-token"});
      expect(reconnected.status, await reconnected.clone().text()).toBe(200);
    } finally {release();}
    expect((await pending).status).toBe(409);
    expect((await schema.query("select granted_scopes from connections where id=$1", [id])).rows[0]!.granted_scopes).toEqual([...SLACK_USER_SCOPES, "search:read"]);
    expect(calls.map(url => url.pathname)).toEqual(["/api/auth.test", "/api/auth.test"]);
  });

  it("ends only the captured attachment on Source-proven token refusal without a retry", async () => {
    answer = () => ({body: {ok: false, error: "token_revoked", private: "PRIVATE_ERROR_TEXT"}});
    const response = await invoke("channels.get", {channel_id: publicChannel.id});
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("PRIVATE_ERROR_TEXT");
    expect(calls).toHaveLength(1);
    expect((await schema.query("select state from connections where id=$1", [id])).rows[0]!.state).toBe("needs_reconnect");
  });
});
