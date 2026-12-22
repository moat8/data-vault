import { Logger } from "@nestjs/common";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { sourcePermissionCatalogSchema, sourceWriteResponseSchema } from "@moat8/contract";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { sourceOperationContracts } from "../../src/modules/ingestion/source-operation.js";
import { QueueService } from "../../src/platform/queue/queue.module.js";
import { defineGoogleDriveSource } from "../../src/modules/ingestion/sources/google-drive/google-drive.js";
import { ApplicationsRepository } from "../../src/modules/platform/unscoped/applications.repository.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { productionSourceOperationContracts } from "../../src/main.openapi.js";
import { buildOpenApiDocument } from "../../src/platform/openapi/openapi.document.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { listenOnEphemeralPort } from "../support/ephemeral-server.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeSourceProvider, type FakeSourceProvider } from "../support/fake-source-provider.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const SOURCE = "google_drive_docs_write_under_test";
const SCOPE = "https://www.googleapis.com/auth/";
const CLIENT = "docs-write-source-client";

describeIntegration("Google Docs writes through Platform HTTP", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let google: FakeGoogle;
  let issuer: FakeSourceProvider;
  let drive: Server;
  let docs: Server;
  let account: TestAccountFixture;
  let connectionId: string;
  let token: string;
  let result: unknown;
  let appFile: unknown;
  let providerStatus = 200;
  let rawResult: string | undefined;
  let hang = false;
  let preflightDone: (() => Promise<void>) | undefined;
  const calls: {host: string; method: string; path: string; query: [string, string][]; body: unknown}[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    issuer = await startFakeSourceProvider({clientId: CLIENT, clientSecret: "docs-write-source-secret"});
    const provider = (host: string) => createServer(async (req, res) => {
      const url = new URL(req.url!, "http://fake.invalid");
      if (url.pathname.endsWith("/about")) {res.setHeader("content-type", "application/json"); res.end(JSON.stringify({user: {emailAddress: issuer.account}})); return;}
      expect(req.headers.authorization).toBe("Bearer docs-write-test-token");
      let body = ""; for await (const chunk of req) body += chunk;
      calls.push({host, method: req.method!, path: url.pathname, query: [...url.searchParams], body: body ? JSON.parse(body) : undefined});
      if (host === "drive") await preflightDone?.();
      if (host === "docs" && hang) return;
      res.setHeader("content-type", "application/json");
      res.statusCode = providerStatus;
      res.end(host === "docs" && rawResult !== undefined ? rawResult : JSON.stringify(host === "drive" ? appFile : result));
    });
    drive = provider("drive"); docs = provider("docs");
    const driveUrl = await listenOnEphemeralPort(drive, "Docs app-file preflight");
    const docsUrl = await listenOnEphemeralPort(docs, "Docs data");
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {
      OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "docs-write-source-secret",
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "docs-write-test", use: "sig", alg: "EdDSA"}]}),
    }});
    Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "a4".repeat(32)});
    const localSource = defineGoogleDriveSource({driveApiBaseUrl: `${driveUrl.url}/drive/v3`, sheetsApiBaseUrl: `${driveUrl.url}/v4`}, undefined, `${docsUrl.url}/v1`);
    if (localSource.authKind.kind !== "oauth2-refresh") throw new Error("Google requires refresh OAuth");
    api.app.get(SourceRegistry).register({...localSource, sourceType: SOURCE, instructions: undefined, authKind: {...localSource.authKind, authorizationEndpoint: `${issuer.url}/authorize`, tokenEndpoint: `${issuer.url}/token`}});
  });
  beforeEach(async () => {
    calls.length = 0; result = {}; appFile = {isAppAuthorized: true}; providerStatus = 200; preflightDone = undefined; rawResult = undefined; hang = false;
    account = await createTestAccount({api, google, schema, identity: {sub: "docs-write-owner", email: "docs-write-owner@example.com"}});
    connectionId = await aConnection(schema, account.scope, {sourceType: SOURCE, providerAccountId: issuer.account});
    await api.app.get(CredentialStore).attach(account.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: CLIENT, secret: JSON.stringify({accessToken: "docs-write-test-token", refreshToken: "docs-write-test-refresh"}), expiresAt: new Date(Date.now() + 3600_000)});
    await scopes(["drive.readonly", "documents"]);
    token = await authorize();
  });
  afterEach(async () => {api.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => {
    await api?.close(); await google?.close(); await issuer?.close();
    for (const server of [drive, docs]) if (server) {server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));}
  });

  async function scopes(values: string[] | null) {
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, values === null ? null : JSON.stringify(values.map(value => SCOPE + value))]);
  }
  function invoke(operation: string, input: unknown, key = "docs-write-key") {
    return fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations/${operation}`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key}, body: JSON.stringify({input})});
  }
  async function status(operation: string, attemptId: string) {
    const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations/${operation}/attempts/${attemptId}`, {headers: {authorization: `Bearer ${token}`}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const metadata = sourceWriteResponseSchema.parse(await response.json());
    expect(metadata).toMatchObject({source_type: SOURCE, operation_id: operation, attempt_id: attemptId, result_available: false, result_unavailable_reason: "not_retained"});
    expect(metadata).not.toHaveProperty("result");
    return metadata;
  }
  async function browser(path: string, body?: object) {
    const response = await fetch(`${api.baseUrl}${path}`, {method: body ? "POST" : "GET", redirect: "manual", headers: {
      cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
      ...(body ? {origin: api.publicOrigin, "content-type": "application/json", "x-moat8-csrf": account.browser.csrf!, "x-moat8-vault": account.scope.vaultId} : {}),
    }, ...(body ? {body: JSON.stringify(body)} : {})});
    for (const cookie of response.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1));}
    return response;
  }
  const cookies = new Map<string, string>();
  async function authorize() {
    const repository = new ApplicationsRepository(schema.db);
    const application = await repository.create("Docs write test application");
    const redirect = "https://docs-write-client.example/callback";
    await repository.addCallback(application.client_id, redirect);
    cookies.clear(); cookies.set(api.cookies.session, account.browser.session!); cookies.set(api.cookies.csrf, account.browser.csrf!);
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({client_id: application.client_id, redirect_uri: redirect, response_type: "code", scope: "sources:execute", state: "docs-write-client-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const start = await browser(`/api/oauth/authorize?${query}`);
    expect(start.status, await start.clone().text()).toBe(303);
    const path = new URL(start.headers.get("location")!, api.baseUrl).pathname;
    const approval = await browser(`${path}/decision`, {approve: true});
    expect(approval.status, await approval.clone().text()).toBe(200);
    const next = await approval.json() as {redirect_to: string};
    const resumed = await browser(new URL(next.redirect_to, api.baseUrl).pathname);
    const code = new URL(resumed.headers.get("location")!).searchParams.get("code")!;
    const exchanged = await fetch(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${application.client_id}:${application.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier})});
    expect(exchanged.status, await exchanged.clone().text()).toBe(200);
    return (await exchanged.json() as {access_token: string}).access_token;
  }

  it("creates one native Doc with an empty title and returns metadata-only status and replay", async () => {
    result = {documentId: "Doc_created_private", title: ""};
    const response = await invoke("documents.create", {body: {title: ""}});
    expect(response.status, await response.clone().text()).toBe(200);
    const completed = sourceWriteResponseSchema.parse(await response.json());
    expect(completed).toMatchObject({source_type: SOURCE, operation_id: "documents.create", outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "docs", method: "POST", path: "/v1/documents", query: [], body: {title: ""}}]);
    expect(await status("documents.create", completed.attempt_id)).toMatchObject({outcome: "succeeded"});
    expect(await (await invoke("documents.create", {body: {title: ""}})).json()).toMatchObject({attempt_id: completed.attempt_id, outcome: "succeeded", result_available: false});
    expect(calls).toHaveLength(1);
  });
  it("applies an ordered native content, table, style, tab and inline batch with empty replies", async () => {
    const requests = [
      {insertText: {text: "my_property / myProperty\n", endOfSegmentLocation: {tabId: "t.0"}}},
      {insertTable: {rows: 2, columns: 3, location: {index: 1, tabId: "t.0"}}},
      {updateTextStyle: {range: {startIndex: 1, endIndex: 2, tabId: "t.0"}, textStyle: {bold: true, foregroundColor: {color: {rgbColor: {red: 1}}}}, fields: "bold,foregroundColor"}},
      {addDocumentTab: {tabProperties: {title: "Native tab", parentTabId: "t.0", index: 0}}},
      {insertPerson: {personProperties: {email: "native@example.test"}, location: {index: 1}}},
    ];
    result = {documentId: "Doc_native", replies: [{}, {}, {}, {addDocumentTab: {tabProperties: {tabId: "t.1", title: "Native tab"}}}, {}], writeControl: {requiredRevisionId: " revision+/= "}};
    const input = {document_id: "Doc_native", body: {requests, writeControl: {requiredRevisionId: " revision+/= "}}};
    const response = await invoke("documents.batchUpdate", input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "docs", method: "POST", path: "/v1/documents/Doc_native:batchUpdate", query: [], body: input.body}]);
  });

  it("distinguishes an atomic batch rejection from a required-revision conflict without resending", async () => {
    providerStatus = 400;
    const input = {document_id: "Doc_native", body: {requests: [{insertText: {text: "private edit", location: {index: 1}}}], writeControl: {requiredRevisionId: "stale-private-revision"}}};
    result = {error: {code: 400, status: "INVALID_ARGUMENT", message: "The required revision ID does not match the latest revision."}};
    const conflict = await invoke("documents.batchUpdate", input, "revision-key");
    const completed = sourceWriteResponseSchema.parse(await conflict.json());
    expect(completed).toMatchObject({outcome: "conflict", result_available: false, failure: {error: "provider_conflict"}});
    expect(await status("documents.batchUpdate", completed.attempt_id)).toMatchObject({outcome: "conflict"});
    result = {error: {code: 400, status: "INVALID_ARGUMENT", message: "Invalid requests[0].insertText: invalid document location PRIVATE_ERROR"}};
    expect(await (await invoke("documents.batchUpdate", input, "validation-key")).json()).toMatchObject({outcome: "rejected", failure: {error: "provider_rejected"}});
    expect(await (await invoke("documents.batchUpdate", input, "revision-key")).json()).toMatchObject({outcome: "conflict", result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(2);
  });

  it("offers app-file first and upgrades only the explicitly chosen Google Docs profile", async () => {
    await scopes(["drive.readonly"]);
    const path = `/api/dashboard/connections/${connectionId}/operation-permissions`;
    const catalog = sourcePermissionCatalogSchema.parse(await (await browser(path)).json());
    expect({...catalog, families: catalog.families.filter(family => family.family === "documents")}).toMatchObject({enabled: true, families: [{family: "documents", flow: "oauth", profiles: [{id: "app-files", requested_scopes: [SCOPE + "drive.file"]}, {id: "documents", requested_scopes: [SCOPE + "documents"]}]}]});
    const response = await browser(path, {choices: [{family: "documents", profile: "app-files"}]});
    expect(response.status, await response.clone().text()).toBe(200);
    const authorizeUrl = new URL((await response.json() as {authorize_url: string}).authorize_url);
    expect(authorizeUrl.searchParams.get("scope")?.split(" ")).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file"]);
    expect(authorizeUrl.searchParams.get("client_id")).toBe(CLIENT);
    expect(authorizeUrl.searchParams.has("include_granted_scopes")).toBe(false);
    const provider = await fetch(authorizeUrl, {redirect: "manual"});
    const landed = new URL(provider.headers.get("location")!);
    expect(landed.origin).toBe(api.publicOrigin);
    const callback = await browser(landed.pathname + landed.search);
    expect(callback.headers.get("location")).toContain("connect=ok");
    expect((await schema.query("select provider_account_id,credential_owner_id,granted_scopes from connections where id=$1", [connectionId])).rows).toEqual([{provider_account_id: issuer.account, credential_owner_id: null, granted_scopes: [SCOPE + "drive.readonly", SCOPE + "drive.file"]}]);
    const current = await api.app.get(CredentialStore).open(account.scope, connectionId);
    expect(JSON.parse(revealSourceSecret(current!))).toMatchObject({refreshToken: expect.stringMatching(/^refresh-/)});
  });

  it("rejects excluded variants, invalid native unions and create targets before reservation or provider work", async () => {
    for (const input of [{body: {title: "x", parent: "folder"}}, {document_id: "Doc_native", body: {title: "x"}}, {body: {title: "日".repeat(342)}}]) expect((await invoke("documents.create", input)).status).toBe(400);
    for (const requests of [[], Array(101).fill({deleteTab: {tabId: "t.1"}}), [{}], [{insertText: {text: "x", location: {index: 1}}, deleteTab: {tabId: "t.1"}}], ...["insertComment", "addCommentReply", "updateCommentPost", "deleteComment", "deleteCommentReply", "acceptSuggestion", "rejectSuggestion", "deleteSuggestion", "futureVariant"].map(key => [{[key]: {}}])]) {
      expect((await invoke("documents.batchUpdate", {document_id: "Doc_native", body: {requests}})).status).toBe(400);
    }
    for (const writeControl of [{requiredRevisionId: "r1", targetRevisionId: "r2"}, {}, {writeMode: "SUGGEST"}, {requiredRevisionId: "r1", writeMode: "EDIT"}]) expect((await invoke("documents.batchUpdate", {document_id: "Doc_native", body: {requests: [{deleteTab: {tabId: "t.1"}}], writeControl}})).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it("requires fresh app-file proof for writes despite baseline readonly, and preflight never marks dispatch", async () => {
    await scopes(["drive.readonly", "drive.file"]);
    const input = {document_id: "Doc_outside_selection", body: {requests: [{deleteTab: {tabId: "t.1"}}]}};
    preflightDone = async () => {
      expect((await schema.query("select state,source_type from source_operation_attempts where connection_id=$1 order by created_at desc limit 1", [connectionId])).rows).toEqual([{state: "reserved", source_type: SOURCE}]);
    };
    for (const proof of [{isAppAuthorized: false}, {}, {isAppAuthorized: "true"}]) {
      appFile = proof;
      expect(await (await invoke("documents.batchUpdate", input, JSON.stringify(proof))).json()).toMatchObject({outcome: "rejected", result_available: false});
    }
    expect(calls.map(call => call.host)).toEqual(["drive", "drive", "drive"]);
    appFile = {isAppAuthorized: true}; result = {documentId: "Doc_outside_selection", replies: [{}]};
    expect(await (await invoke("documents.batchUpdate", input, "app-allowed")).json()).toMatchObject({outcome: "succeeded", result_available: true});
    expect(calls.at(-2)).toMatchObject({host: "drive", path: "/drive/v3/files/Doc_outside_selection", query: [["fields", "isAppAuthorized"], ["supportsAllDrives", "true"]]});
    await scopes(["documents"]); appFile = {isAppAuthorized: false};
    expect(await (await invoke("documents.batchUpdate", input, "broad-allowed")).json()).toMatchObject({outcome: "succeeded"});
    expect(calls.map(call => call.host)).toEqual(["drive", "drive", "drive", "drive", "docs", "docs"]);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it("keeps synchronous200 effects known when native results are invalid, malformed or oversized", async () => {
    const input = {body: {title: "PRIVATE_TITLE_RESULT_LOSS"}};
    for (const [key, raw, reason] of [["schema-loss", '{"documentId":42}', "invalid_result"], ["decode-loss", "PRIVATE_INVALID_JSON", "body_unavailable"], ["size-loss", '{"documentId":"private-id","title":"' + "x".repeat(32 * 1024 * 1024) + '"}', "body_unavailable"]] as const) {
      rawResult = raw;
      const response = await invoke("documents.create", input, key);
      const completed = sourceWriteResponseSchema.parse(await response.json());
      expect(completed).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: reason});
      expect(await status("documents.create", completed.attempt_id)).toMatchObject({outcome: "succeeded"});
      expect(await (await invoke("documents.create", input, key)).json()).toMatchObject({outcome: "succeeded", result_unavailable_reason: "not_retained"});
    }
    expect(calls).toHaveLength(3);
    const rows = await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId]);
    const stored = JSON.stringify(rows.rows);
    for (const sentinel of ["PRIVATE_TITLE_RESULT_LOSS", "PRIVATE_INVALID_JSON", "private-id", "schema-loss", "decode-loss", "size-loss", "docs-write-test-token"]) expect(stored).not.toContain(sentinel);
    expect(rows.rows.map(row => [row.source_type, row.operation_id, row.outcome])).toEqual(Array(3).fill([SOURCE, "documents.create", "succeeded"]));
  });

  it("times out an ambiguously dispatched create once and replays unknown without resending", async () => {
    hang = true;
    const input = {body: {title: "PRIVATE_TIMEOUT_TITLE"}};
    const response = await invoke("documents.create", input, "timeout-key");
    const completed = sourceWriteResponseSchema.parse(await response.json());
    expect(completed).toMatchObject({outcome: "unknown", result_available: false, failure: {error: "operation_outcome_unknown"}});
    expect(await status("documents.create", completed.attempt_id)).toMatchObject({outcome: "unknown"});
    expect(await (await invoke("documents.create", input, "timeout-key")).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(1);
  }, 40_000);

  async function startUpgrade(profile = "app-files") {
    const response = await browser(`/api/dashboard/connections/${connectionId}/operation-permissions`, {choices: [{family: "documents", profile}]});
    expect(response.status, await response.clone().text()).toBe(200);
    return new URL((await response.json() as {authorize_url: string}).authorize_url);
  }
  async function travel(authorizeUrl: URL) {
    const response = await fetch(authorizeUrl, {redirect: "manual"});
    const landed = new URL(response.headers.get("location")!);
    return browser(landed.pathname + landed.search);
  }

  it("preserves the old Google attachment on partial/refused/identity/missing-refresh/late callbacks", async () => {
    await scopes(["drive.readonly", "drive.file"]);
    const original = await api.app.get(CredentialStore).open(account.scope, connectionId);
    const originalSecret = revealSourceSecret(original!);
    const identity = issuer.account;
    for (const scenario of ["partial", "denied", "identity", "missing-refresh", "owner", "late", "client"] as const) {
      const flow = await startUpgrade("documents");
      expect(flow.searchParams.get("scope")?.split(" ")).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file", SCOPE + "documents"]);
      const prior = (await schema.query("select connected_at from connections where id=$1", [connectionId])).rows[0]!;
      if (scenario === "partial") issuer.grantScopes = [SCOPE + "drive.readonly", SCOPE + "drive.file"];
      if (scenario === "denied") issuer.denyNext = true;
      if (scenario === "identity") issuer.account = "different-google-account@example.test";
      if (scenario === "missing-refresh") issuer.withholdRefreshTokenNext = true;
      if (scenario === "owner") await schema.query("update connections set credential_owner_id='different-owner' where id=$1", [connectionId]);
      if (scenario === "late") await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [connectionId]);
      if (scenario === "client") Object.assign(api.app.get(ConfigService).config, {googleSourceClientId: "changed-client"});
      try {
        const callback = await travel(flow);
        expect(callback.headers.get("location"), scenario).toContain("connect=failed");
        expect(revealSourceSecret((await api.app.get(CredentialStore).open(account.scope, connectionId))!), scenario).toBe(originalSecret);
        expect((await schema.query("select granted_scopes from connections where id=$1", [connectionId])).rows[0]!.granted_scopes).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file"]);
      } finally {
        issuer.account = identity; issuer.grantScopes = undefined;
        Object.assign(api.app.get(ConfigService).config, {googleSourceClientId: CLIENT});
        await schema.query("update connections set connected_at=$2,credential_owner_id=null where id=$1", [connectionId, prior.connected_at]);
      }
    }
    issuer.omitScopeNext = true;
    const accepted = await travel(await startUpgrade("documents"));
    expect(accepted.headers.get("location")).toContain("connect=ok");
    expect((await schema.query("select granted_scopes from connections where id=$1", [connectionId])).rows[0]!.granted_scopes).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file", SCOPE + "documents"]);
    const reauthorize = await browser(`/api/dashboard/connections/${connectionId}/reauthorize`, {});
    expect(reauthorize.status, await reauthorize.clone().text()).toBe(200);
    const reconnect = new URL((await reauthorize.json() as {authorize_url: string}).authorize_url);
    expect(reconnect.searchParams.get("scope")?.split(" ")).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file", SCOPE + "documents"]);
    expect((await travel(reconnect)).headers.get("location")).toContain("connect=ok");
  });

  it("deduplicates a native create across two HTTP instances and shares the conservative Docs budgets", async () => {
    const other = await bootApi({schema: schema.name, googleUrl: google.url, env: {
      OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "docs-write-source-secret", OAUTH_JWKS: api.app.get(ConfigService).config.oauthJwks,
    }});
    try {
      Object.assign(other.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "a4".repeat(32)});
      other.app.get(SourceRegistry).register(api.app.get(SourceRegistry).require(SOURCE));
      const redis = api.app.get(QueueService).client;
      const prefix = `${api.queuePrefix}:budget:`;
      const keys = await redis.keys(`${prefix}*`); if (keys.length) await redis.del(...keys);
      result = {documentId: "Doc_once"};
      const body = JSON.stringify({input: {body: {title: "ONE_COMMAND_PRIVATE_TITLE"}}});
      const run = (base: string) => fetch(`${base}/api/platform/source-connections/${connectionId}/operations/documents.create`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "one-key-two-instances"}, body});
      const responses = await Promise.all([run(api.baseUrl), run(other.baseUrl)]);
      const answers = await Promise.all(responses.map(async response => {expect([200, 202]).toContain(response.status); return response.json();}));
      expect(answers.map(answer => (answer as {attempt_id: string}).attempt_id)[0]).toBe((answers[1] as {attempt_id: string}).attempt_id);
      expect(calls).toHaveLength(1);
      expect((await schema.query("select source_type,operation_id,outcome from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{source_type: SOURCE, operation_id: "documents.create", outcome: "succeeded"}]);
      expect(Number(await redis.hget(`${prefix}google-docs-read:${issuer.account}`, "tokens"))).toBe(15);
      expect(Number(await redis.hget(`${prefix}google-docs-read:*project*`, "tokens"))).toBe(195);
      expect((await run(other.baseUrl)).status).toBe(200);
      expect(calls).toHaveLength(1);
      const mismatch = await fetch(`${other.baseUrl}/api/platform/source-connections/${connectionId}/operations/documents.create`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "one-key-two-instances"}, body: JSON.stringify({input: {body: {title: "different"}}})});
      expect(mismatch.status).toBe(409);
      expect(calls).toHaveLength(1);
    } finally {await other.close();}
  });

  it("validates original typed native map values for reads, writes and unavailable write results", async () => {
    const namedRanges = {name: "Native", namedRanges: []};
    for (const value of [7, namedRanges]) {
      result = {documentId: "Doc_native", namedRanges: {["__proto__"]: value, constructor: namedRanges, prototype: namedRanges}};
      const response = await invoke("documents.get", {document_id: "Doc_native"});
      expect(response.status, await response.clone().text()).toBe(value === namedRanges ? 200 : 503);
      if (value === namedRanges) expect((await response.json() as {result: unknown}).result).toEqual(result);
    }
    result = {documentId: "Doc_native", namedRanges: {["__proto__"]: 7}};
    const written = await invoke("documents.create", {body: {title: "Native"}}, "raw-result");
    expect(await written.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "invalid_result"});
    const before = calls.length;
    const invalid = await invoke("documents.batchUpdate", {document_id: "Doc_native", body: {requests: [{updateDropdownDefinitionProperties: {dropdownDefinitionId: "kix.a", fields: "title", selectedOptionIdReplacements: {["__proto__"]: 7}}}]}}, "raw-input");
    expect(invalid.status).toBe(400);
    expect(calls).toHaveLength(before);
  });

  it("discovers the production write schemas without provider demand and keeps existing reads", async () => {
    const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: {authorization: `Bearer ${token}`}});
    const catalog = await response.json() as {operations: {id: string; effect: string; input_schema: unknown; result_schema: unknown}[]};
    const ids = ["documents.batchUpdate", "documents.create"];
    const production = productionSourceOperationContracts().filter(contract => contract.source_type === "google_drive" && ids.includes(contract.operation_id));
    expect(production.map(contract => [contract.operation_id, contract.effect])).toEqual(ids.map(id => [id, "write"]));
    for (const operation of catalog.operations.filter(operation => ids.includes(operation.id))) {
      expect(operation.effect).toBe("write");
      expect(operation.input_schema).toEqual(production.find(contract => contract.operation_id === operation.id)!.input_schema);
      expect(operation.result_schema).toEqual(production.find(contract => contract.operation_id === operation.id)!.result_schema);
    }
    expect(catalog.operations.map(operation => operation.id)).toEqual(expect.arrayContaining(["documents.get", "spreadsheets.get", "spreadsheets.values.get", "spreadsheets.values.batchGet"]));
    expect(buildOpenApiDocument("platform", production)["x-source-operations"]).toHaveLength(2);
    expect(sourceOperationContracts([api.app.get(SourceRegistry).require(SOURCE)]).filter(contract => ids.includes(contract.operation_id))).toHaveLength(2);
    expect(calls).toEqual([]);
  });

  it("keeps native titles, IDs and refusal bodies out of results, journal and logs", async () => {
    const logged = ["log", "warn", "error", "debug", "verbose"].map(method => vi.spyOn(Logger.prototype, method as "log").mockImplementation(() => undefined));
    try {
      providerStatus = 400;
      result = {error: {code: 400, status: "INVALID_ARGUMENT", message: "PRIVATE_RAW_PROVIDER_ERROR"}};
      const response = await invoke("documents.create", {body: {title: "PRIVATE_REQUEST_TITLE"}}, "PRIVATE_IDEMPOTENCY_KEY");
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({outcome: "rejected", result_available: false});
      const rows = (await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows;
      const output = text + JSON.stringify(rows) + JSON.stringify(logged.map(logger => logger.mock.calls));
      for (const sentinel of ["PRIVATE_RAW_PROVIDER_ERROR", "PRIVATE_REQUEST_TITLE", "PRIVATE_IDEMPOTENCY_KEY", "docs-write-test-token"]) expect(output).not.toContain(sentinel);
    } finally {for (const logger of logged) logger.mockRestore();}
  });

  it("denies stale OAuth client binding and lost attachment authority before a mutation", async () => {
    const input = {document_id: "Doc_native", body: {requests: [{insertText: {text: "x", location: {index: 1}}}]}};
    await scopes(["drive.readonly", "drive.file"]);
    for (const client of [null, "other-google-client"]) {
      await schema.query("update credentials set oauth_client_id=$2 where connection_id=$1", [connectionId, client]);
      expect((await invoke("documents.batchUpdate", input, String(client))).status).toBe(409);
    }
    expect(calls).toEqual([]);
    await schema.query("update credentials set oauth_client_id=$2 where connection_id=$1", [connectionId, CLIENT]);
    preflightDone = async () => {await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [connectionId]);};
    expect(await (await invoke("documents.batchUpdate", input, "lost-attachment")).json()).toMatchObject({outcome: "rejected"});
    expect(calls.map(call => call.host)).toEqual(["drive"]);
  });

  it("refuses pinned native field violations before reservation and provider work", async () => {
    const range = {startIndex: 1, endIndex: 2};
    for (const request of [
      {createNamedRange: {name: "", range}}, {createNamedRange: {name: "x".repeat(257), range}},
      {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionId: "not-a-kix-id"}}},
      {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionProperties: {options: [{optionId: "bad-id", displayValue: "A"}, {displayValue: "B"}]}}}},
      {createDropdownDefinition: {dropdownDefinition: {dropdownDefinitionProperties: {options: [{displayValue: "A", textStyle: {bold: true}}, {displayValue: "B"}]}}}},
      {updateTextStyle: {range, fields: "foregroundColor", textStyle: {foregroundColor: {color: {rgbColor: {red: 2}}}}}},
      {updateTextStyle: {range, fields: "weightedFontFamily", textStyle: {weightedFontFamily: {fontFamily: "Arial", weight: 150}}}},
      {insertInlineImage: {uri: "https://example.test/" + "日".repeat(683), location: {index: 1}}},
      {createFootnote: {location: {index: 1, segmentId: "header.0"}}},
      {updateSectionStyle: {range, fields: "columnProperties", sectionStyle: {columnProperties: [{}, {}, {}, {}]}}},
    ]) expect((await invoke("documents.batchUpdate", {document_id: "Doc_native", body: {requests: [request]}})).status, JSON.stringify(request)).toBe(400);
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

});
