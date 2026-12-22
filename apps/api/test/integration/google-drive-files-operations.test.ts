import { sourceWriteResponseSchema } from "@moat8/contract";
import { logsDuring } from "../support/captured-logs.js";
import { gzipSync } from "node:zlib";
import { startFakeSourceProvider, type FakeSourceProvider } from "../support/fake-source-provider.js";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { sourceOperationContracts } from "../../src/modules/ingestion/source-operation.js";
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
import { dropRateLimitKeys } from "../support/queue.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const SOURCE = "google_drive_files_under_test";
const SCOPE = "https://www.googleapis.com/auth/";
const CLIENT = "drive-files-source-client";

describeIntegration("Google Drive app-authorized file reads through Platform HTTP", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let google: FakeGoogle;
  let oauth: FakeSourceProvider;
  let drive: Server;
  let sheets: Server;
  let account: TestAccountFixture;
  let connectionId: string;
  let token: string;
  let result: unknown;
  let appFile: unknown;
  let media = Buffer.from([0, 255, 1]);
  let providerStatus = 200;
  let mutationStatus = 200;
  let rawMutation: string | undefined;
  let hangMutation = false;
  const mutations: {method: string; path: string; query: [string, string][]; type: string | undefined; resourceKey: string | undefined; body: Buffer}[] = [];
  let mediaStatus = 200;
  let mediaTruncated = false;
  let mediaHeaders: Record<string, string> = {};
  const resourceHeaders: (string | undefined)[] = [];
  let preflightDone: (() => Promise<void>) | undefined;
  const calls: {host: string; method: string; path: string; query: [string, string][]}[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    oauth = await startFakeSourceProvider({clientId: CLIENT, clientSecret: "drive-files-source-secret"});
    const provider = (host: string) => createServer(async (req, res) => {
      const url = new URL(req.url!, "http://fake.invalid");
      if (url.pathname.endsWith("/about")) {res.setHeader("content-type", "application/json"); res.end(JSON.stringify({user: {emailAddress: "drive-owner@example.test"}})); return;}
      expect(req.headers.authorization).toBe("Bearer drive-files-test-token");
      if (req.method === "POST" || req.method === "PATCH") {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        mutations.push({method: req.method, path: url.pathname, query: [...url.searchParams], type: req.headers["content-type"], resourceKey: req.headers["x-goog-drive-resource-keys"] as string | undefined, body: Buffer.concat(chunks)});
        if (hangMutation) return;
        res.statusCode = mutationStatus; res.setHeader("Location", "https://evil.example/upload-session"); res.setHeader("content-type", "application/json"); res.end(rawMutation ?? JSON.stringify(result)); return;
      }
      resourceHeaders.push(req.headers["x-goog-drive-resource-keys"] as string | undefined);
      calls.push({host, method: req.method!, path: url.pathname, query: [...url.searchParams]});
      if (host === "drive") await preflightDone?.();
      res.setHeader("content-type", "application/json");
      res.statusCode = providerStatus;
      if (url.searchParams.get("alt") === "media") {res.statusCode = mediaStatus; for (const [key, value] of Object.entries(mediaHeaders)) res.setHeader(key, value);
        if (mediaTruncated) {res.setHeader("content-length", "3"); res.flushHeaders(); res.write(media.subarray(0, 1)); setImmediate(() => res.destroy()); return;}
        res.end(media); return;}
      res.end(JSON.stringify(url.searchParams.get("fields") === "isAppAuthorized,mimeType,size,capabilities" ? appFile : result));
    });
    drive = provider("drive"); sheets = provider("sheets");
    const driveUrl = await listenOnEphemeralPort(drive, "Drive files");
    const sheetsUrl = await listenOnEphemeralPort(sheets, "Unused Sheets endpoint");
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {
      OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "drive-files-source-secret",
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "sheets-test", use: "sig", alg: "EdDSA"}]}),
    }});
    Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "c4".repeat(32)});
    const plugin = defineGoogleDriveSource({driveApiBaseUrl: `${driveUrl.url}/drive/v3`, sheetsApiBaseUrl: `${sheetsUrl.url}/v4`});
    if (plugin.authKind.kind !== "oauth2-refresh") throw new Error("Expected the Drive OAuth contract");
    api.app.get(SourceRegistry).register({...plugin, authKind: {...plugin.authKind, authorizationEndpoint: `${oauth.url}/authorize`, tokenEndpoint: `${oauth.url}/token`}, sourceType: SOURCE, instructions: undefined});
  });
  beforeEach(async () => {
    mutationStatus = 200; rawMutation = undefined; hangMutation = false; mutations.length = 0; calls.length = 0; resourceHeaders.length = 0; media = Buffer.from([0, 255, 1]); mediaStatus = 200; mediaTruncated = false; mediaHeaders = {}; oauth.grantScopes = undefined; result = {}; appFile = {isAppAuthorized: true}; providerStatus = 200; preflightDone = undefined;
    account = await createTestAccount({api, google, schema, identity: {sub: "drive-files-owner", email: "drive-files-owner@example.com"}});
    connectionId = await aConnection(schema, account.scope, {sourceType: SOURCE, providerAccountId: "drive-owner@example.test"});
    await api.app.get(CredentialStore).attach(account.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: CLIENT, secret: JSON.stringify({accessToken: "drive-files-test-token", refreshToken: "drive-files-test-refresh"}), expiresAt: new Date(Date.now() + 3600_000)});
    await scopes(["drive.readonly"]);
    token = await authorize();
  });
  afterEach(async () => {api.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => {
    await api?.close(); await google?.close(); await oauth?.close();
    for (const server of [drive, sheets]) if (server) {server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));}
  });

  async function scopes(values: string[] | null) {
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, values === null ? null : JSON.stringify(values.map(value => SCOPE + value))]);
  }
  function invoke(operation: string, input: unknown, suffix = "", key = "drive-write-key") {
    return fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations/${operation}${suffix}`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key}, body: JSON.stringify({input})});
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
    const application = await repository.create("Drive files test application");
    const redirect = "https://drive-files-client.example/callback";
    await repository.addCallback(application.client_id, redirect);
    cookies.clear(); cookies.set(api.cookies.session, account.browser.session!); cookies.set(api.cookies.csrf, account.browser.csrf!);
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({client_id: application.client_id, redirect_uri: redirect, response_type: "code", scope: "sources:execute", state: "drive-files-client-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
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

  it("creates an empty binary file with exact native metadata and mandatory result id", async () => {
    await scopes(["drive.readonly", "drive.file"]);
    result = {id: "created_file", name: "  файл.bin  ", mimeType: "application/octet-stream", size: "0"};
    const response = await invoke("files.create", {body: {name: "  файл.bin  ", description: "exact description"}, query: {fields: "name"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", effect: "write", result_available: true, result});
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({method: "POST", path: "/drive/v3/files", type: "application/json", query: [["fields", "id,name"], ["supportsAllDrives", "true"]]});
    expect(JSON.parse(mutations[0]!.body.toString())).toEqual({name: "  файл.bin  ", description: "exact description", mimeType: "application/octet-stream"});
    expect(calls).toEqual([]);
  });

  it("creates multipart bytes in one mutation after an app-authorized parent ACL check", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/vnd.google-apps.folder", capabilities: {canAddChildren: true}};
    result = {id: "new_binary", mimeType: "application/pdf"};
    const response = await invoke("files.create", {body: {name: "native.pdf", mimeType: "application/pdf", parents: ["parent_folder"]}, media: {mime_type: "application/pdf", data_base64: "AP8B"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls.map(call => call.path)).toEqual(["/drive/v3/files/parent_folder"]);
    expect(mutations).toHaveLength(1);
    const mutation = mutations[0]!;
    expect(mutation).toMatchObject({method: "POST", path: "/upload/drive/v3/files", query: [["uploadType", "multipart"], ["fields", "id,name,mimeType,size,modifiedTime,version,isAppAuthorized,capabilities"], ["supportsAllDrives", "true"]]});
    const boundary = mutation.type!.match(/boundary=([A-Za-z0-9-]+)$/)![1]!;
    expect(mutation.body).toEqual(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"name":"native.pdf","mimeType":"application/pdf","parents":["parent_folder"]}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`), Buffer.from([0, 255, 1]), Buffer.from(`\r\n--${boundary}--\r\n`)]));
  });

  it.each([false, true])("renames a binary file with optional bytes in one command: media=%s", async withMedia => {
    await scopes(["drive.file", "drive.readonly"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canEdit: true, canRename: true, canModifyContent: true}};
    result = {id: "native_ID-09", name: "renamed.pdf", version: "9007199254740994"};
    const response = await invoke("files.update", {file_id: "native_ID-09", resource_key: "opaque_key", body: {name: "renamed.pdf"}, ...(withMedia ? {media: {mime_type: "application/pdf", data_base64: "AA=="}} : {})});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls.map(call => call.path)).toEqual(["/drive/v3/files/native_ID-09"]);
    expect(resourceHeaders).toEqual(["native_ID-09/opaque_key"]);
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({method: "PATCH", path: withMedia ? "/upload/drive/v3/files/native_ID-09" : "/drive/v3/files/native_ID-09", resourceKey: "native_ID-09/opaque_key"});
    if (!withMedia) expect(JSON.parse(mutations[0]!.body.toString())).toEqual({name: "renamed.pdf"});
    else expect(mutations[0]!.body.includes(Buffer.from('{"name":"renamed.pdf"}'))).toBe(true);
  });

  it("rejects noncanonical, oversized, conversion and transport input before journal reservation", async () => {
    await scopes(["drive.file"]);
    const invalid = [
      {body: {name: "x", parents: ["one", "two"]}}, {body: {name: "x", parents: ["../forged"]}},
      ...["application/vnd.google-apps.folder", "application/vnd.google-apps.shortcut", "application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet", "APPLICATION/VND.GOOGLE-APPS.DOCUMENT"].map(mimeType => ({body: {name: "x", mimeType}})),
      ...["AP8", "AA===", "AB==", "AA==\n", "__8=", "日", "A"].map(data_base64 => ({body: {name: "x"}, media: {mime_type: "application/pdf", data_base64}})),
      ...["*/*", "application/pdf\r\nX-Evil: yes", "application/vnd.google-apps.document"].map(mime_type => ({body: {name: "x"}, media: {mime_type, data_base64: ""}})),
      {body: {name: "x", mimeType: "application/pdf"}, media: {mime_type: "text/plain", data_base64: ""}},
      {body: {name: "日".repeat(342)}}, {body: {name: "x", appProperties: {unsafe: "yes"}}},
      {body: {name: "x", trashed: true}}, {body: {name: "x", owners: ["other"]}},
      {body: {name: "x"}, query: {uploadType: "resumable"}}, {body: {name: "x"}, headers: {"X-Upload-Content-Type": "text/plain"}},
    ];
    for (const input of invalid) expect((await invoke("files.create", input)).status, JSON.stringify(input)).toBe(400);
    for (const input of [{file_id: "native_ID-09"}, {file_id: "native_ID-09", body: {}}, {file_id: "native_ID-09", body: {mimeType: "text/plain"}}, {file_id: "native_ID-09", body: {parents: ["other"]}}, {file_id: "native_ID-09", if_match: "version", body: {name: "x"}}, {file_id: "native_ID-09", body: {permissions: []}}, {file_id: "native_ID-09", isAppAuthorized: true, body: {name: "x"}}]) expect((await invoke("files.update", input)).status).toBe(400);
    expect(calls).toEqual([]); expect(mutations).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it.each([0, 5_000_000, 5_000_001])("enforces decoded multipart upload boundary %i before reservation", async length => {
    await scopes(["drive.file"]); result = {id: "boundary_file"};
    const response = await invoke("files.create", {body: {name: "boundary.bin"}, media: {mime_type: "application/octet-stream", data_base64: Buffer.alloc(length, 255).toString("base64")}});
    expect(response.status, await response.clone().text()).toBe(length <= 5_000_000 ? 200 : 400);
    if (length <= 5_000_000) {
      expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true});
      const body = mutations[0]!.body;
      const marker = Buffer.from("Content-Type: application/octet-stream\r\n\r\n");
      const start = body.indexOf(marker) + marker.length;
      expect(body.subarray(start, start + length)).toEqual(Buffer.alloc(length, 255));
      expect(mutations).toHaveLength(1);
    } else {
      expect(mutations).toEqual([]);
      expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    }
  });

  it.each([
    {isAppAuthorized: false, mimeType: "application/vnd.google-apps.folder", capabilities: {canAddChildren: true}},
    {isAppAuthorized: "true", mimeType: "application/vnd.google-apps.folder", capabilities: {canAddChildren: true}},
    {isAppAuthorized: true, mimeType: "application/vnd.google-apps.folder", capabilities: {canAddChildren: false}},
    {isAppAuthorized: true, mimeType: "application/pdf", capabilities: {canAddChildren: true}},
    {isAppAuthorized: true, mimeType: "application/vnd.google-apps.shortcut", capabilities: {canAddChildren: true}},
  ])("refuses forged or unwritable parent without mutation: %j", async proof => {
    await scopes(["drive.file"]); appFile = proof;
    const response = await invoke("files.create", {body: {name: "child", parents: ["parent_folder"]}});
    expect(await response.json()).toMatchObject({outcome: "rejected", result_available: false});
    expect(calls).toHaveLength(1); expect(mutations).toEqual([]);
  });

  it.each(["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet", "application/vnd.google-apps.folder", "application/vnd.google-apps.shortcut"])("never updates native Workspace target %s", async mimeType => {
    await scopes(["drive.file"]); appFile = {isAppAuthorized: true, mimeType, capabilities: {canEdit: true, canRename: true, canModifyContent: true}};
    expect(await (await invoke("files.update", {file_id: "native_ID-09", body: {name: "x"}, media: {mime_type: "application/pdf", data_base64: ""}})).json()).toMatchObject({outcome: "rejected"});
    expect(mutations).toEqual([]);
  });

  it("requires fresh app/client and edit capability evidence for writes", async () => {
    await scopes(["drive.file"]);
    for (const proof of [
      {isAppAuthorized: false, mimeType: "application/pdf", capabilities: {canEdit: true, canRename: true}},
      {isAppAuthorized: true, mimeType: "application/pdf", capabilities: {canEdit: true}},
      {isAppAuthorized: true, mimeType: "application/pdf", capabilities: {canRename: true}},
    ]) {appFile = proof; expect(await (await invoke("files.update", {file_id: "native_ID-09", body: {name: "x"}}, "", randomBytes(8).toString("hex"))).json()).toMatchObject({outcome: "rejected"});}
    for (const client of [null, "foreign-client"]) {
      await schema.query("update credentials set oauth_client_id=$2 where connection_id=$1", [connectionId, client]);
      const response = await invoke("files.create", {body: {name: "x"}}, "", randomBytes(8).toString("hex"));
      expect(response.status).toBe(409);
    }
    expect(mutations).toEqual([]);
  });

  it("allows bytes-only replacement with an empty native metadata part", async () => {
    await scopes(["drive.file"]); appFile = {isAppAuthorized: true, mimeType: "application/pdf", capabilities: {canEdit: true, canModifyContent: true}}; result = {id: "native_ID-09"};
    expect(await (await invoke("files.update", {file_id: "native_ID-09", media: {mime_type: "application/pdf", data_base64: ""}})).json()).toMatchObject({outcome: "succeeded", result_available: true});
    expect(mutations[0]!.body.includes(Buffer.from('charset=UTF-8\r\n\r\n{}\r\n'))).toBe(true);
  });

  it.each(["files.create", "files.update"])("keeps confirmed %s effect with unavailable result and metadata-only replay", async operation => {
    await scopes(["drive.file"]); appFile = {isAppAuthorized: true, mimeType: "application/pdf", capabilities: {canEdit: true, canRename: true}};
    const input = operation === "files.create" ? {body: {name: "PRIVATE_WRITE_NAME"}} : {file_id: "native_ID-09", body: {name: "PRIVATE_WRITE_NAME"}};
    for (const [key, raw, reason] of [["missing-id", '{"name":"secret-result"}', "invalid_result"], ["decode", "PRIVATE_INVALID_RESULT", "body_unavailable"], ["large", '{"id":"private-native-id","description":"' + "x".repeat(32 * 1024 * 1024) + '"}', "body_unavailable"]] as const) {
      rawMutation = raw;
      const response = await invoke(operation, input, "", key);
      const completed = sourceWriteResponseSchema.parse(await response.json());
      expect(completed).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: reason});
      expect(await (await invoke(operation, input, "", key)).json()).toMatchObject({outcome: "succeeded", attempt_id: completed.attempt_id, result_unavailable_reason: "not_retained"});
    }
    expect(mutations).toHaveLength(3);
    const stored = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows);
    expect(stored).not.toMatch(/PRIVATE_WRITE_NAME|PRIVATE_INVALID_RESULT|secret-result|private-native-id|missing-id|drive-files-test-token/);
  });

  it.each(["files.create", "files.update"])("times out %s once and recovers unknown without resending", async operation => {
    await scopes(["drive.file"]); appFile = {isAppAuthorized: true, mimeType: "application/pdf", capabilities: {canEdit: true, canRename: true}};
    hangMutation = true;
    const input = operation === "files.create" ? {body: {name: "PRIVATE_TIMEOUT_NAME"}} : {file_id: "native_ID-09", body: {name: "PRIVATE_TIMEOUT_NAME"}};
    const completed = sourceWriteResponseSchema.parse(await (await invoke(operation, input)).json());
    expect(completed).toMatchObject({outcome: "unknown", result_available: false});
    Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: false});
    try {
      const status = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations/${operation}/attempts/${completed.attempt_id}`, {headers: {authorization: `Bearer ${token}`}});
      expect(await status.json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
      expect(await (await invoke(operation, input)).json()).toMatchObject({outcome: "unknown", attempt_id: completed.attempt_id, result_unavailable_reason: "not_retained"});
    } finally {Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: true});}
    expect(mutations).toHaveLength(1);
  }, 40_000);

  it("maps explicit native permission rejection without leaking raw errors and never follows Location", async () => {
    await scopes(["drive.file"]); mutationStatus = 403; rawMutation = JSON.stringify({error: {code: 403, errors: [{domain: "global", reason: "insufficientFilePermissions", message: "PRIVATE_RAW_ERROR"}], message: "PRIVATE_RAW_ERROR"}});
    const {result: response, logs} = await logsDuring(() => invoke("files.create", {body: {name: "PRIVATE_NAME"}}));
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({outcome: "rejected", result_available: false});
    expect(logs + body).not.toMatch(/PRIVATE_RAW_ERROR|PRIVATE_NAME|drive-files-test-token/);
    expect(mutations).toHaveLength(1);
  });

  it("deduplicates the same binary create across two HTTP instances with durable metadata", async () => {
    await scopes(["drive.file"]); result = {id: "only_created_once"};
    const other = await bootApi({schema: schema.name, googleUrl: google.url, env: {OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "drive-files-source-secret", OAUTH_JWKS: api.app.get(ConfigService).config.oauthJwks}});
    try {
      Object.assign(other.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "c4".repeat(32)});
      other.app.get(SourceRegistry).register(api.app.get(SourceRegistry).require(SOURCE));
      const run = (base: string, name = "PRIVATE_CONCURRENT_NAME") => fetch(`${base}/api/platform/source-connections/${connectionId}/operations/files.create`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "two-instance-key"}, body: JSON.stringify({input: {body: {name}}})});
      const responses = await Promise.all([run(api.baseUrl), run(other.baseUrl)]);
      const answers = await Promise.all(responses.map(async response => {expect([200, 202]).toContain(response.status); return response.json() as Promise<{attempt_id: string}>;}));
      expect(answers[0]!.attempt_id).toBe(answers[1]!.attempt_id);
      expect(mutations).toHaveLength(1);
      const replay = await run(other.baseUrl);
      expect(await replay.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
      expect((await run(other.baseUrl, "DIFFERENT_NAME")).status).toBe(409);
      expect(mutations).toHaveLength(1);
      const rows = await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId]);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({operation_id: "files.create", outcome: "succeeded"});
      expect(JSON.stringify(rows.rows)).not.toMatch(/PRIVATE_CONCURRENT_NAME|only_created_once|two-instance-key/);
      expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    } finally {await other.close();}
  });

  it.each([302, 401, 403, 429, 500, 503])("does not retry ambiguous mutation HTTP%i or follow a provider Location", async status => {
    await scopes(["drive.file"]); mutationStatus = status; rawMutation = "PRIVATE_AMBIGUOUS_ERROR";
    expect(await (await invoke("files.create", {body: {name: "x"}})).json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await invoke("files.create", {body: {name: "x"}})).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(mutations).toHaveLength(1);
  });

  it("redacts access-bearing write results and preserves native special keys", async () => {
    await scopes(["drive.file"]);
    result = JSON.parse('{"id":"created_file","resourceKey":"SECRET_RESOURCE_KEY","webViewLink":"https://drive.google.com/?resourcekey=SECRET_RESOURCE_KEY","appProperties":{"__proto__":"native-data","my_property":"one","myProperty":"two"}}');
    const response = await invoke("files.create", {body: {name: "x"}, query: {fields: "*"}});
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result: JSON.parse('{"id":"created_file","appProperties":{"__proto__":"native-data","my_property":"one","myProperty":"two"}}')});
  });

  it("reads metadata only after fresh app authorization despite a broad readonly grant", async () => {
    await scopes(["drive.readonly", "drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    result = {id: "native_ID-09", name: "日本語.pdf", mimeType: "application/pdf", size: "3", version: "9007199254740993"};
    // The fake distinguishes the mandatory proof from the requested projection.
    const response = await invoke("files.get", {file_id: "native_ID-09", query: {fields: "id,name,mimeType,size,version"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({effect: "read", result_available: true, result});
    expect(calls.map(call => call.query)).toEqual([
      [["fields", "isAppAuthorized,mimeType,size,capabilities"], ["supportsAllDrives", "true"]],
      [["fields", "id,name,mimeType,size,version"], ["supportsAllDrives", "true"]],
    ]);
  });
  it.each([false, undefined, "true", null])("never publishes metadata for broad-read app authorization %j", async flag => {
    await scopes(["drive.readonly", "drive.file"]);
    appFile = {isAppAuthorized: flag, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}, name: "secret foreign title", resourceKey: "secret-key"};
    const response = await invoke("files.get", {file_id: "native_ID-09", query: {fields: "name"}});
    expect(response.status).toBe(403);
    const body = await response.text();
    expect(body).not.toContain("secret");
    expect(calls).toHaveLength(1);
  });

  it("refuses absent drive.file and missing or changed issuing client before preflight", async () => {
    await scopes(["drive.readonly"]);
    expect((await invoke("files.get", {file_id: "native_ID-09"})).status).toBe(403);
    await scopes(["drive.file", "drive.readonly"]);
    for (const client of [null, "different-oauth-client"]) {
      await schema.query("update credentials set oauth_client_id=$2 where connection_id=$1", [connectionId, client]);
      expect((await invoke("files.get", {file_id: "native_ID-09"})).status).toBe(409);
    }
    expect(calls).toEqual([]);
  });

  it("does not reuse a previous app-file proof or switch attachments after preflight", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    expect((await invoke("files.get", {file_id: "native_ID-09"})).status).toBe(200);
    appFile = {...appFile as object, isAppAuthorized: false};
    expect((await invoke("files.get", {file_id: "native_ID-09"})).status).toBe(403);
    appFile = {...appFile as object, isAppAuthorized: true};
    preflightDone = async () => {await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [connectionId]);};
    expect((await invoke("files.get", {file_id: "native_ID-09"})).status).toBe(409);
    expect(calls).toHaveLength(4);
  });

  it("rejects forged transport/resource-key pairs and rewritten IDs before provider work", async () => {
    await scopes(["drive.file"]);
    for (const input of [
      {file_id: "native_ID-09", url: "https://evil.example/file"}, {file_id: "native_ID-09", headers: {"X-Goog-Drive-Resource-Keys": "other/key"}},
      {file_id: "native_ID-09", resource_key: "key,other/key"}, {file_id: "native_ID-09", resource_key: "key\r\nHeader:value"},
      {file_id: "native_ID-09", query: {alt: "media"}}, {file_id: "native_ID-09", query: {supportsAllDrives: false}},
      {file_id: "native_ID-09", method: "POST"}, {file_id: " native_ID-09 "}, {file_id: 123}, {file_id: "../target"},
      {file_id: "native_ID-09", query: {fields: "日".repeat(2731)}},
    ]) expect((await invoke("files.get", input)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("withholds resource keys and access URLs even with an explicit fields bypass", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/vnd.google-apps.shortcut", capabilities: {}};
    result = {id: "shortcut_ID", resourceKey: "secret-root", webViewLink: "https://drive.google.com/file?resourcekey=secret-root", webContentLink: "https://evil.example/secret-root", exportLinks: {pdf: "secret-root"}, thumbnailLink: "secret-root", shortcutDetails: {targetId: "other-file", targetMimeType: "application/pdf", targetResourceKey: "secret-target"}, appProperties: {my_property: "one", myProperty: "two"}};
    const response = await invoke("files.get", {file_id: "shortcut_ID", query: {fields: "*"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({id: "shortcut_ID", shortcutDetails: {targetId: "other-file", targetMimeType: "application/pdf"}, appProperties: {my_property: "one", myProperty: "two"}});
    expect(calls.map(call => call.path)).toEqual(["/drive/v3/files/shortcut_ID", "/drive/v3/files/shortcut_ID"]);
  });

  it("downloads exact original binary bytes without normalization or a provider URL", async () => {
    await scopes(["drive.file", "drive.readonly"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}, webContentLink: "https://evil.example/ignored"};
    const response = await invoke("files.download", {file_id: "native_ID-09", resource_key: "opaque_key-09"});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({state: "completed", source_type: SOURCE, operation_id: "files.download", effect: "read", outcome: "succeeded", result_available: true, result: {mime_type: "application/pdf", byte_length: 3, data_base64: "AP8B"}});
    expect(calls.map(call => call.path)).toEqual(["/drive/v3/files/native_ID-09", "/drive/v3/files/native_ID-09"]);
    expect(calls[1]!.query).toEqual([["supportsAllDrives", "true"], ["alt", "media"]]);
    expect(resourceHeaders).toEqual(["native_ID-09/opaque_key-09", "native_ID-09/opaque_key-09"]);
  });

  it("offers only an explicit app-file owner upgrade and preserves the read baseline through fake OAuth", async () => {
    const path = `/api/dashboard/connections/${connectionId}/operation-permissions`;
    const catalog = await browser(path);
    expect(catalog.status).toBe(200);
    const permissionCatalog = await catalog.json() as {enabled: boolean; families: {family: string; instructions: string; profiles: {id: string; requested_scopes: string[]}[]}[]};
    expect(permissionCatalog.enabled).toBe(true);
    const fileFamilies = permissionCatalog.families.filter(family => family.family === "drive-files");
    expect(fileFamilies).toHaveLength(1);
    expect(fileFamilies[0]!.instructions).toContain("Selecting a file for sync or knowing its ID does not grant access");
    expect(fileFamilies[0]!.profiles).toHaveLength(1);
    expect(fileFamilies[0]!.profiles[0]).toMatchObject({id: "app-files", requested_scopes: [SCOPE + "drive.file"]});
    const before = (await schema.query("select id,oauth_client_id from credentials where connection_id=$1", [connectionId])).rows;
    const startUpgrade = async () => {
      const response = await browser(path, {choices: [{family: "drive-files", profile: "app-files"}]});
      expect(response.status, await response.clone().text()).toBe(200);
      const {authorize_url} = await response.json() as {authorize_url: string};
      const url = new URL(authorize_url);
      expect(url.searchParams.get("scope")?.split(" ")).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file"]);
      expect(url.searchParams.has("include_granted_scopes")).toBe(false);
      const consent = await fetch(authorize_url, {redirect: "manual"});
      const callback = new URL(consent.headers.get("location")!);
      return browser(callback.pathname + callback.search);
    };
    oauth.grantScopes = [SCOPE + "drive.file"];
    expect((await startUpgrade()).headers.get("location")).toContain("reason=insufficient_scopes");
    expect((await schema.query("select id,oauth_client_id from credentials where connection_id=$1", [connectionId])).rows).toEqual(before);
    oauth.grantScopes = undefined;
    expect((await startUpgrade()).headers.get("location")).toContain("connect=ok");
    expect((await schema.query("select granted_scopes,provider_account_id,config from connections where id=$1", [connectionId])).rows).toEqual([{granted_scopes: [SCOPE + "drive.readonly", SCOPE + "drive.file"], provider_account_id: "drive-owner@example.test", config: {}}]);
    expect((await schema.query("select oauth_client_id from credentials where connection_id=$1", [connectionId])).rows).toEqual([{oauth_client_id: CLIENT}]);
    expect(calls).toEqual([]);
  });

  it.each(["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet", "application/vnd.google-apps.folder", "application/vnd.google-apps.shortcut"])("refuses native content %s without following a shortcut or export URL", async mimeType => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType, size: "3", capabilities: {canDownload: true}, shortcutDetails: {targetId: "unapproved-target"}, exportLinks: {pdf: "https://evil.example/bytes"}};
    expect((await invoke("files.download", {file_id: "native_ID-09"})).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it.each([
    {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: false}},
    {isAppAuthorized: true, mimeType: "application/pdf", capabilities: {canDownload: true}},
    {isAppAuthorized: true, mimeType: "application/pdf", size: "-1", capabilities: {canDownload: true}},
    {isAppAuthorized: true, mimeType: "application/pdf", size: "3"},
    {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: "true"}},
  ])("fails closed on incomplete binary preflight %j", async proof => {
    await scopes(["drive.file"]); appFile = proof;
    expect((await invoke("files.download", {file_id: "native_ID-09"})).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it("checks metadata size before requesting bytes", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "8388609", capabilities: {canDownload: true}};
    expect((await invoke("files.download", {file_id: "native_ID-09"})).status).toBe(413);
    expect(calls).toHaveLength(1);
  });

  it.each([0, 8388608])("returns canonical base64 and the exact actual byte length at boundary %i", async length => {
    await scopes(["drive.file"]); media = Buffer.alloc(length, 255);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: String(length), capabilities: {canDownload: true}};
    const response = await invoke("files.download", {file_id: "native_ID-09"});
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json() as {result: {byte_length: number; data_base64: string}};
    expect(body.result.byte_length).toBe(length);
    expect(body.result.data_base64).toBe(media.toString("base64"));
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it.each(["actual-stream", "compressed-small-length", "declared-large-length"])("rejects oversized bytes independently of metadata and Content-Length: %s", async variant => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "1", capabilities: {canDownload: true}};
    media = Buffer.alloc(8388609, 1);
    if (variant === "compressed-small-length") {
      media = gzipSync(media); mediaHeaders = {"content-encoding": "gzip", "content-length": String(media.length)};
    } else if (variant === "declared-large-length") {media = Buffer.from([1]); mediaHeaders = {"content-length": "8388609"};}
    const response = await invoke("files.download", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: "Source read could not complete"});
    expect(calls).toHaveLength(2);
  });

  it.each([302, 403, 404, 401])("keeps a post-preflight upstream %i as a safe refusal without retry", async status => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    mediaStatus = status; media = Buffer.from("private provider failure"); mediaHeaders = {location: "https://evil.example/bytes?key=secret"};
    const response = await invoke("files.download", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/private|evil|secret/);
    expect(calls).toHaveLength(2);
    expect((await schema.query("select state from connections where id=$1", [connectionId])).rows).toEqual([{state: "active"}]);
  });

  it("discovers the same local file schemas and requirements as generated OpenAPI without provider work", async () => {
    const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: {authorization: `Bearer ${token}`}});
    const catalog = await response.json() as {operations: {id: string; effect: string; input_schema: unknown; result_schema: unknown; availability: {state: string}; requirements: unknown}[]};
    const production = productionSourceOperationContracts().filter(contract => contract.source_type === "google_drive" && contract.operation_id.startsWith("files."));
    expect(production.map(contract => contract.operation_id)).toEqual(["files.create", "files.download", "files.get", "files.update"]);
    for (const contract of production) {
      expect(catalog.operations.find(operation => operation.id === contract.operation_id)).toMatchObject({effect: contract.effect, input_schema: contract.input_schema, result_schema: contract.result_schema, availability: {state: "upgrade_required"}, requirements: {any_of: [{all: [{kind: "oauth_scope", value: SCOPE + "drive.file"}]}]}});
    }
    expect(buildOpenApiDocument("platform", production)["x-source-operations"]).toHaveLength(4);
    expect(sourceOperationContracts([api.app.get(SourceRegistry).require(SOURCE)]).filter(contract => contract.operation_id.startsWith("files.")).map(contract => contract.operation_id)).toEqual(["files.create", "files.download", "files.get", "files.update"]);
    expect(calls).toEqual([]);
  });

  it("refuses Workspace-native content returned after a binary preflight", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    mediaHeaders = {"content-type": "application/vnd.google-apps.document"};
    const response = await invoke("files.download", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(calls).toHaveLength(2);
  });

  it("uses the documented metadata default and validates nested native fields without rewriting values", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    result = {id: "native_ID-09", version: "9007199254740993", appProperties: {my_property: "one", myProperty: "two"}, capabilities: {canDownload: true}};
    const response = await invoke("files.get", {file_id: "native_ID-09"});
    expect(await response.json()).toMatchObject({result});
    expect(calls[1]!.query).toEqual([["fields", "id,name,mimeType,size,modifiedTime,version,isAppAuthorized,capabilities"], ["supportsAllDrives", "true"]]);
    result = {capabilities: {canDownload: "true"}};
    expect((await invoke("files.get", {file_id: "native_ID-09"})).status).toBe(503);
  });

  it("preserves pollution-looking native metadata keys as data without changing prototypes", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    result = JSON.parse('{"id":"native_ID-09","appProperties":{"__proto__":"native-proto","prototype":"native-prototype","constructor":"native-constructor","my_property":"one","myProperty":"two"}}');
    const response = await invoke("files.get", {file_id: "native_ID-09", query: {fields: "id,appProperties"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({result});
  });

  it.each([201, 202, 204, 206])("refuses incomplete or unexpected binary success status %i", async status => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    mediaStatus = status;
    const response = await invoke("files.download", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: "File content cannot be downloaded"});
    expect(calls).toHaveLength(2);
  });

  it("refuses Content-Range bytes even when the provider sends status200", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    mediaHeaders = {"content-range": "bytes 0-1/3"}; media = Buffer.from([0, 255]);
    const response = await invoke("files.download", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: "File content cannot be downloaded"});
    expect(calls).toHaveLength(2);
  });

  it("does not publish an unfinished binary response as a complete file", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    mediaTruncated = true;
    const response = await invoke("files.download", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: "Source read could not complete"});
    expect(calls).toHaveLength(2);
  });

  it.each(["appProperties", "properties"])("validates __proto__ values in native %s without dropping the key", async map => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    result = JSON.parse(`{"${map}":{"__proto__":42}}`);
    const response = await invoke("files.get", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: "Source read could not complete"});
  });

  it("validates native LabelField values under __proto__", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    result = JSON.parse('{"labelInfo":{"labels":[{"fields":{"__proto__":{"id":42}}}]}}');
    const response = await invoke("files.get", {file_id: "native_ID-09"});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: "Source read could not complete"});
  });

  it("returns valid native typed-map __proto__ values unchanged", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: true, mimeType: "application/pdf", size: "3", capabilities: {canDownload: true}};
    result = JSON.parse('{"appProperties":{"__proto__":"app-value"},"properties":{"__proto__":"property-value"},"labelInfo":{"labels":[{"fields":{"__proto__":{"id":"native_field","text":["unchanged"]},"constructor":{"id":"native_constructor"}}}]}}');
    const response = await invoke("files.get", {file_id: "native_ID-09", query: {fields: "appProperties,properties,labelInfo"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual(result);
  });

});
