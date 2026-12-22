import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { QueueService } from "../../src/platform/queue/queue.module.js";
import { productionSourceOperationContracts } from "../../src/main.openapi.js";
import { startFakeSourceProvider, type FakeSourceProvider } from "../support/fake-source-provider.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineGmailSource } from "../../src/modules/ingestion/sources/gmail/gmail.js";
import { ApplicationsRepository } from "../../src/modules/platform/unscoped/applications.repository.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { listenOnEphemeralPort } from "../support/ephemeral-server.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const SOURCE = "gmail_send_under_test";
const CLIENT = "gmail-send-client";
const SEND = "https://www.googleapis.com/auth/gmail.send";
const READ = "https://www.googleapis.com/auth/gmail.readonly";
const MIME = Buffer.from("From: alias@example.com\r\nTo: private-to@example.com\r\nSubject: private-subject\r\nMessage-ID: <caller-id@example.com>\r\n\r\nprivate-body");
const INPUT = {body: {raw: MIME.toString("base64url")}};

describeIntegration("Gmail send through Platform HTTP", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let other: TestApi;
  let google: FakeGoogle;
  let issuer: FakeSourceProvider;
  let account: TestAccountFixture;
  let connectionId: string;
  let token: string;
  let refreshToken: string;
  let application: {client_id: string; client_secret: string};
  let respond: (res: ServerResponse) => void;
  const calls: {method: string; path: string; authorization: string | undefined; body: unknown}[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/gmail/v1/users/me/profile") {res.setHeader("content-type", "application/json"); res.end(JSON.stringify({emailAddress: "bound-mailbox@example.com"})); return;}
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    calls.push({method: req.method!, path: req.url!, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString())});
    respond(res);
  });
  const cookies = new Map<string, string>();
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    issuer = await startFakeSourceProvider({clientId: CLIENT, clientSecret: "gmail-source-secret"});
    const provider = await listenOnEphemeralPort(server, "Gmail send provider");
    const env = {OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "gmail-source-secret",
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "gmail-test", use: "sig", alg: "EdDSA"}]}),
    };
    api = await bootApi({schema: schema.name, googleUrl: google.url, env});
    other = await bootApi({schema: schema.name, googleUrl: google.url, env});
    const base = defineGmailSource({gmailApiBaseUrl: `${provider.url}/gmail/v1`});
    const plugin = {...base, sourceType: SOURCE, instructions: undefined, authKind: {...base.authKind, authorizationEndpoint: `${issuer.url}/authorize`, tokenEndpoint: `${issuer.url}/token`}};
    for (const instance of [api, other]) {
      Object.assign(instance.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "a5".repeat(32)});
      instance.app.get(SourceRegistry).register(plugin);
    }
  });
  beforeEach(async () => {
    calls.length = 0;
    const redis = api.app.get(QueueService).client;
    const keys = await redis.keys(`${api.queuePrefix}:budget:*`);
    if (keys.length) await redis.del(...keys);
    for (const instance of [api, other]) Object.assign(instance.app.get(ConfigService).config, {sourceOperationsEnabled: true});
    respond = res => {res.setHeader("content-type", "application/json"); res.end('{"id":"native-message","threadId":"native-thread"}');};
    account = await createTestAccount({api, google, schema, identity: {sub: "gmail-owner", email: "gmail-owner@example.com"}});
    connectionId = await aConnection(schema, account.scope, {sourceType: SOURCE, providerAccountId: "bound-mailbox@example.com", config: {selection: ["selected-label"]}});
    await api.app.get(CredentialStore).attach(account.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: CLIENT, secret: JSON.stringify({accessToken: "gmail-test-token", refreshToken: "gmail-test-refresh"}), expiresAt: new Date(Date.now() + 3600_000)});
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, JSON.stringify([READ, SEND])]);
    const repository = new ApplicationsRepository(schema.db);
    application = await repository.create("Gmail test application");
    await repository.addCallback(application.client_id, "https://gmail-client.example/callback");
    cookies.clear(); cookies.set(api.cookies.session, account.browser.session!); cookies.set(api.cookies.csrf, account.browser.csrf!);
    ({token, refreshToken} = await authorize());
  });
  afterEach(async () => {api.resetRegistrationLimit(); other.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => {
    await other?.close(); await api?.close(); await google?.close(); await issuer?.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const route = () => `/api/platform/source-connections/${connectionId}/operations/messages.send`;
  function invoke(key = "private-key", input: unknown = INPUT, instance = api, access = token, signal?: AbortSignal) {
    return fetch(`${instance.baseUrl}${route()}`, {method: "POST", headers: {authorization: `Bearer ${access}`, "content-type": "application/json", "idempotency-key": key}, body: JSON.stringify({input}), ...(signal ? {signal} : {})});
  }
  function status(attempt: string, access = token) {return fetch(`${other.baseUrl}${route()}/attempts/${attempt}`, {headers: {authorization: `Bearer ${access}`}});}
  async function browser(path: string, body?: object) {
    const response = await fetch(`${api.baseUrl}${path}`, {method: body ? "POST" : "GET", redirect: "manual", headers: {cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "), ...(body ? {origin: api.publicOrigin, "content-type": "application/json", "x-moat8-csrf": account.browser.csrf!, "x-moat8-vault": account.scope.vaultId} : {})}, ...(body ? {body: JSON.stringify(body)} : {})});
    for (const cookie of response.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1));}
    return response;
  }
  function oauth(body: URLSearchParams, path = "token") {
    return fetch(`${api.baseUrl}/api/oauth/${path}`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${application.client_id}:${application.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body});
  }
  async function authorize() {
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({client_id: application.client_id, redirect_uri: "https://gmail-client.example/callback", response_type: "code", scope: "sources:execute", state: "gmail-client-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const start = await browser(`/api/oauth/authorize?${query}`);
    expect(start.status, await start.clone().text()).toBe(303);
    const path = new URL(start.headers.get("location")!, api.baseUrl).pathname;
    const approval = await browser(`${path}/decision`, {approve: true});
    expect(approval.status, await approval.clone().text()).toBe(200);
    const next = await approval.json() as {redirect_to: string};
    const resumed = await browser(new URL(next.redirect_to, api.baseUrl).pathname);
    const code = new URL(resumed.headers.get("location")!).searchParams.get("code")!;
    const exchanged = await oauth(new URLSearchParams({grant_type: "authorization_code", code, redirect_uri: "https://gmail-client.example/callback", code_verifier: verifier}));
    expect(exchanged.status, await exchanged.clone().text()).toBe(200);
    const credentials = await exchanged.json() as {access_token: string; refresh_token: string};
    return {token: credentials.access_token, refreshToken: credentials.refresh_token};
  }
  it("keeps an applied send with a lost provider response unknown and never resends on another instance", async () => {
    respond = res => res.destroy();
    const first = await invoke();
    expect(first.status, await first.clone().text()).toBe(200);
    const outcome = await first.json() as {attempt_id: string};
    expect(outcome).toMatchObject({outcome: "unknown", result_available: false, failure: {error: "operation_outcome_unknown"}});
    expect(await (await invoke("private-key", INPUT, other)).json()).toMatchObject({...outcome, result_unavailable_reason: "not_retained"});
    expect(await (await status(outcome.attempt_id)).json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(calls).toEqual([{method: "POST", path: "/gmail/v1/users/me/messages/send", authorization: "Bearer gmail-test-token", body: INPUT.body}]);
  });

  it("preserves reply MIME and attachment bytes, native Message keys, fixed actor and the shared Gmail quota", async () => {
    const mime = Buffer.from('From: another-alias@example.com\r\nTo: private-to@example.com\r\nSubject: Re: private-subject\r\nReferences: <original@example.com>\r\nIn-Reply-To: <original@example.com>\r\nContent-Type: multipart/mixed; boundary="part"\r\n\r\n--part\r\nContent-Type: text/plain\r\n\r\nReply\r\n--part\r\nContent-Disposition: attachment; filename="private-file.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAP8QDQ==\r\n--part--\r\n');
    const input = {body: {raw: mime.toString("base64url"), threadId: " thread / 日本語 "}};
    const result = {id: "native-message", threadId: "native-thread", labelIds: ["SENT"], payload: {headers: [{name: "Subject", value: "private-subject"}], body: {size: 4, data: "AP8QDQ"}, parts: [{mimeType: "text/plain"}]}, native_new: {my_property: 1, myProperty: 2}};
    respond = res => {res.setHeader("content-type", "application/json"); res.end(JSON.stringify(result));};
    const response = await invoke("reply-key", input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({state: "completed", effect: "write", outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{method: "POST", path: "/gmail/v1/users/me/messages/send", authorization: "Bearer gmail-test-token", body: input.body}]);
    const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows);
    for (const content of [input.body.raw, input.body.threadId, "private-to@example.com", "private-subject", "private-file.bin", "native-message", "native-thread", "reply-key"]) expect(journal).not.toContain(content);
    expect(Buffer.from((calls[0]!.body as typeof input.body).raw, "base64url")).toEqual(mime);
    const redis = api.app.get(QueueService).client;
    const budget = `${api.queuePrefix}:budget:google-gmail:bound-mailbox@example.com`;
    const remaining = Number(await redis.hget(budget, "tokens"));
    expect(remaining).toBeGreaterThanOrEqual(300); expect(remaining).toBeLessThan(320);
    expect((await redis.keys(`${api.queuePrefix}:budget:*`))).toEqual([budget]);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    expect((await schema.query("select config,cursor from connections where id=$1", [connectionId])).rows).toEqual([{config: {selection: ["selected-label"]}, cursor: null}]);
    expect((await schema.query("select last_pulse_at from vaults where id=$1", [account.scope.vaultId])).rows).toEqual([{last_pulse_at: null}]);
  });

  it("rejects invalid/noncanonical base64url, decoded oversize and extra commands before reservation", async () => {
    for (const raw of ["", "A", "AB", "AA=", "AA==", "+w", "/w", "AA\n", "AA ", "é", Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64url")]) {
      const response = await invoke("invalid", {body: {raw}});
      expect(response.status, await response.clone().text()).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    for (const input of [{...INPUT, userId: "other"}, {body: {...INPUT.body, from: "other@example.com"}}, {body: {...INPUT.body, threadId: ""}}, {body: {...INPUT.body, threadId: "日".repeat(683)}}, {body: {...INPUT.body, attachment_url: "http://127.0.0.1/secret"}}]) expect((await invoke("invalid", input)).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    for (const [key, bytes] of [["one-byte", Buffer.from([255])], ["max-mime", Buffer.alloc(8 * 1024 * 1024, 255)]] as const) {
      expect((await invoke(key, {body: {raw: bytes.toString("base64url")}})).status).toBe(200);
    }
    expect(calls).toHaveLength(2);
    const tooLarge = await fetch(`${api.baseUrl}${route()}`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "json-cap"}, body: JSON.stringify({input: INPUT, padding: "x".repeat(16 * 1024 * 1024)})});
    expect(tooLarge.status).toBe(413);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 2}]);
  });

  it.each([401, 403, 429, 500, 503, 202])("never refreshes or resends an applied send followed by ambiguous HTTP%s", async code => {
    const before = issuer.refreshCount();
    const stderr = vi.spyOn(process.stderr, "write");
    const stdout = vi.spyOn(process.stdout, "write");
    try {
      respond = res => {res.statusCode = code; res.setHeader("content-type", "application/json"); res.end('{"error":{"message":"private-provider-error","raw":"private-body"}}');};
      const response = await invoke();
      expect(response.status).toBe(200);
      const outcome = await response.json() as {attempt_id: string};
      expect(outcome).toMatchObject({outcome: "unknown", result_available: false});
      expect(await (await invoke("private-key", INPUT, other)).json()).toMatchObject({outcome: "unknown", attempt_id: outcome.attempt_id});
      expect(issuer.refreshCount()).toBe(before);
      expect(calls).toHaveLength(1);
      const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows);
      const logs = JSON.stringify([...stderr.mock.calls, ...stdout.mock.calls]);
      for (const secret of [INPUT.body.raw, "private-key", "private-to@example.com", "private-subject", "private-body", "private-provider-error", "native-message", "gmail-test-token"]) {
        expect(journal).not.toContain(secret); expect(logs).not.toContain(secret); expect(JSON.stringify(outcome)).not.toContain(secret);
      }
    } finally {stderr.mockRestore(); stdout.mockRestore();}
  });

  it.each(["malformed", "missing-id", "wrong-part", "oversized", "body-reset"])("keeps accepted send succeeded when its %s result cannot be returned", async mode => {
    respond = res => {res.setHeader("content-type", "application/json"); if (mode === "body-reset") {res.writeHead(200); res.write("{"); setImmediate(() => res.destroy()); return;} res.end(mode === "malformed" ? "{" : JSON.stringify(mode === "missing-id" ? {threadId: "private-native-thread"} : mode === "wrong-part" ? {id: "private-native-id", threadId: "private-native-thread", payload: {body: {size: "four"}}} : {id: "private-native-id", threadId: "private-native-thread", snippet: "x".repeat(32 * 1024 * 1024)}));};
    const response = await invoke();
    expect(response.status).toBe(200);
    const first = await response.json() as {attempt_id: string};
    expect(first).toMatchObject({outcome: "succeeded", result_available: false});
    expect(first).not.toHaveProperty("result");
    expect(await (await invoke("private-key", INPUT, other)).json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained", attempt_id: first.attempt_id});
    expect(calls).toHaveLength(1);
  });

  it("reserves one concurrent send across two instances and refuses changed MIME or reply target", async () => {
    let arrived!: () => void, release!: () => void;
    const arrival = new Promise<void>(resolve => {arrived = resolve;});
    const resume = new Promise<void>(resolve => {release = resolve;});
    respond = res => {arrived(); void resume.then(() => res.end('{"id":"native-message","threadId":"native-thread"}'));};
    const first = invoke();
    try {
      await arrival;
      const duplicate = await invoke("private-key", INPUT, other);
      expect(duplicate.status).toBe(202); expect(duplicate.headers.get("retry-after")).toBe("1");
      const pending = await duplicate.json() as {attempt_id: string};
      expect(pending).toMatchObject({state: "in_progress"});
      for (const input of [{body: {raw: Buffer.from("different MIME").toString("base64url")}}, {body: {...INPUT.body, threadId: "another-thread"}}]) {
        const mismatch = await invoke("private-key", input, other); expect(mismatch.status).toBe(409); expect(await mismatch.json()).toMatchObject({error: "idempotency_key_reused"});
      }
      release();
      expect(await (await first).json()).toMatchObject({outcome: "succeeded", attempt_id: pending.attempt_id});
      expect(await (await status(pending.attempt_id)).json()).toMatchObject({outcome: "succeeded", result_available: false});
      expect(calls).toHaveLength(1);
    } finally {release(); await first;}
  });

  it("recovers a still-dispatching expired crash marker on another instance without sending again", async () => {
    let arrived!: () => void, release!: () => void;
    const arrival = new Promise<void>(resolve => {arrived = resolve;});
    const resume = new Promise<void>(resolve => {release = resolve;});
    respond = res => {arrived(); void resume.then(() => res.destroy());};
    const abort = new AbortController();
    const first = invoke("lost-response", INPUT, api, token, abort.signal).catch(() => undefined);
    try {
      await arrival;
      const pending = await (await invoke("lost-response", INPUT, other)).json() as {attempt_id: string};
      expect((await schema.query("select state from source_operation_attempts where id=$1", [pending.attempt_id])).rows).toEqual([{state: "dispatching"}]);
      // Keep the caller/provider held so live abort cleanup cannot preempt crash recovery.
      await schema.query("update source_operation_attempts set deadline=now()-interval '1 second' where id=$1", [pending.attempt_id]);
      expect(await (await status(pending.attempt_id)).json()).toMatchObject({outcome: "unknown", result_available: false});
      expect(await (await invoke("lost-response", INPUT, other)).json()).toMatchObject({outcome: "unknown", attempt_id: pending.attempt_id});
      expect(calls).toHaveLength(1);
    } finally {abort.abort(); release(); await first;}
  });

  it("recovers after Platform refresh in the same episode, denies revoked/new-episode recovery and exposes retention expiry", async () => {
    respond = res => res.destroy();
    const first = await (await invoke()).json() as {attempt_id: string; dedupe_expires_at: string};
    expect(Date.parse(first.dedupe_expires_at) - Date.now()).toBeGreaterThan(29 * 24 * 3600_000);
    const refreshed = await oauth(new URLSearchParams({grant_type: "refresh_token", refresh_token: refreshToken}));
    expect(refreshed.status).toBe(200);
    token = (await refreshed.json() as {access_token: string}).access_token;
    expect(await (await invoke("private-key", INPUT, other)).json()).toMatchObject({outcome: "unknown", attempt_id: first.attempt_id});
    expect(await (await status(first.attempt_id)).json()).toMatchObject({outcome: "unknown"});
    await schema.query("update source_operation_attempts set dedupe_expires_at=now()-interval '1 millisecond' where id=$1", [first.attempt_id]);
    expect((await status(first.attempt_id)).status).toBe(404);
    for (const instance of [api, other]) Object.assign(instance.app.get(ConfigService).config, {sourceOperationsEnabled: false});
    expect((await invoke("private-key", INPUT, other)).status).toBe(503);
    for (const instance of [api, other]) Object.assign(instance.app.get(ConfigService).config, {sourceOperationsEnabled: true});
    const retained = await (await invoke("retained")).json() as {attempt_id: string};
    expect((await oauth(new URLSearchParams({token}), "revoke")).status).toBe(200);
    expect((await status(retained.attempt_id)).status).toBe(401);
    ({token} = await authorize());
    expect((await status(retained.attempt_id)).status).toBe(404);
    expect(calls).toHaveLength(2); // No resend into the new episode; a new command requires caller reconciliation.
  });

  it("discovers the production native write and explicit send-only owner choice without provider demand", async () => {
    const catalog = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: {authorization: `Bearer ${token}`}});
    const body = await catalog.json() as {operations: {id: string; effect: string; input_schema: unknown; result_schema: unknown}[]};
    const production = productionSourceOperationContracts().find(operation => operation.source_type === "gmail" && operation.operation_id === "messages.send")!;
    expect(body.operations).toHaveLength(1);
    expect(body.operations[0]).toMatchObject({id: "messages.send", effect: "write", input_schema: production.input_schema, result_schema: production.result_schema, availability: {state: "ready"}});
    const owner = await browser(`/api/dashboard/connections/${connectionId}/operation-permissions`);
    expect(await owner.json()).toMatchObject({enabled: true, families: [{family: "gmail-send", flow: "oauth", instructions: expect.stringContaining("accepted sending, not delivery"), profiles: [{id: "send", requested_scopes: [SEND]}]}]});
    expect(calls).toEqual([]);
  });

  it("adds only gmail.send through real owner OAuth, preserving partial/denied grants and other Google Connections", async () => {
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, JSON.stringify([READ])]);
    const sibling = await aConnection(schema, account.scope, {sourceType: "google_drive", providerAccountId: "bound-mailbox@example.com"});
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [sibling, JSON.stringify(["https://www.googleapis.com/auth/drive.readonly"])]);
    const before = (await schema.query("select c.connected_at,c.granted_scopes,c.config,k.id,k.secret_encrypted from connections c join credentials k on k.connection_id=c.id where c.id=$1", [connectionId])).rows[0];
    const calendar = await aConnection(schema, account.scope, {sourceType: "google_calendar", providerAccountId: "bound-mailbox@example.com"});
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [calendar, JSON.stringify(["https://www.googleapis.com/auth/calendar.readonly"])]);
    const siblingsBefore = (await schema.query("select * from connections where id=any($1::uuid[]) order by id", [[sibling, calendar]])).rows;
    const path = `/api/dashboard/connections/${connectionId}/operation-permissions`;
    expect((await invoke("missing-send")).status).toBe(403);
    expect(calls).toEqual([]);
    async function upgrade() {
      const response = await browser(path, {choices: [{family: "gmail-send", profile: "send"}]});
      expect(response.status, await response.clone().text()).toBe(200);
      const {authorize_url} = await response.json() as {authorize_url: string};
      const url = new URL(authorize_url);
      expect(url.searchParams.get("scope")!.split(" ")).toEqual([READ, SEND]);
      expect(url.searchParams.has("include_granted_scopes")).toBe(false);
      return authorize_url;
    }
    async function travel(url: string) {
      const consent = await fetch(url, {redirect: "manual"});
      const callback = new URL(consent.headers.get("location")!);
      return browser(`${callback.pathname}${callback.search}`);
    }
    issuer.grantScopes = [READ];
    expect((await travel(await upgrade())).headers.get("location")).toContain("reason=insufficient_scopes");
    expect((await schema.query("select c.connected_at,c.granted_scopes,c.config,k.id,k.secret_encrypted from connections c join credentials k on k.connection_id=c.id where c.id=$1", [connectionId])).rows[0]).toEqual(before);
    issuer.denyNext = true;
    expect((await travel(await upgrade())).headers.get("location")).toContain("connect=failed");
    expect((await schema.query("select c.connected_at,c.granted_scopes,c.config,k.id,k.secret_encrypted from connections c join credentials k on k.connection_id=c.id where c.id=$1", [connectionId])).rows[0]).toEqual(before);
    const accepted = await travel(await upgrade());
    expect(accepted.headers.get("location")).toContain("connect=ok");
    expect((await schema.query("select granted_scopes,config from connections where id=$1", [connectionId])).rows).toEqual([{granted_scopes: [READ, SEND], config: {selection: ["selected-label"]}}]);
    expect((await schema.query("select * from connections where id=any($1::uuid[]) order by id", [[sibling, calendar]])).rows).toEqual(siblingsBefore);
    // Ordinary reconnect retains the owner's send opt-in instead of silently narrowing it.
    const reconnect = await browser(`/api/dashboard/connections/${connectionId}/reauthorize`, {});
    const {authorize_url} = await reconnect.json() as {authorize_url: string};
    expect(new URL(authorize_url).searchParams.get("scope")!.split(" ")).toEqual([READ, SEND]);
    expect((await travel(authorize_url)).headers.get("location")).toContain("connect=ok");
    expect((await invoke("after-upgrade", INPUT, other)).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.authorization).toMatch(/^Bearer access-/);
    const refreshes = issuer.refreshCount();
    await schema.query("update credentials set expires_at=now()-interval '1 second' where connection_id=$1", [connectionId]);
    const renewed = await Promise.all([invoke("renewed-a"), invoke("renewed-b", INPUT, other)]);
    expect(renewed.map(response => response.status)).toEqual([200, 200]);
    expect(issuer.refreshCount()).toBe(refreshes + 1);
    expect(calls).toHaveLength(3);
    expect(calls[1]!.authorization).toBe(calls[2]!.authorization);
  });

  it("keeps an applied send unknown after the actual exchange timeout, with no second send", async () => {
    respond = () => {};
    const first = await invoke();
    expect(first.status).toBe(200);
    const result = await first.json() as {attempt_id: string};
    expect(result).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await invoke("private-key", INPUT, other)).json()).toMatchObject({outcome: "unknown", attempt_id: result.attempt_id});
    expect(calls).toHaveLength(1);
  }, 40_000);

  it("recovers metadata after the caller disconnects with a send already applied", async () => {
    let arrived!: () => void, release!: () => void;
    const arrival = new Promise<void>(resolve => {arrived = resolve;});
    const resume = new Promise<void>(resolve => {release = resolve;});
    respond = res => {arrived(); void resume.then(() => res.destroy());};
    const abort = new AbortController();
    const first = invoke("caller-abort", INPUT, api, token, abort.signal).catch(() => undefined);
    try {
      await arrival;
      const pending = await (await invoke("caller-abort", INPUT, other)).json() as {attempt_id: string};
      abort.abort(); await first;
      await expect.poll(async () => (await (await status(pending.attempt_id)).json() as {state: string}).state).toBe("completed");
      expect(await (await invoke("caller-abort", INPUT, other)).json()).toMatchObject({outcome: "unknown", attempt_id: pending.attempt_id});
      expect(calls).toHaveLength(1);
    } finally {abort.abort(); release(); await first;}
  });
});
