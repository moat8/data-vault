import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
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
import { dropRateLimitKeys } from "../support/queue.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const SOURCE = "google_drive_sheets_under_test";
const SCOPE = "https://www.googleapis.com/auth/";
const CLIENT = "sheets-source-client";

describeIntegration("Google Sheets operations through Platform HTTP", () => {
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
  let providerStatus = 200;
  let providerMode: "json" | "invalid-json" | "timeout" | "reset" | "body-reset" | "atomic-validation" = "json";
  let atomicTitle = "Before batch";
  let preflightDone: (() => Promise<void>) | undefined;
  const calls: {host: string; method: string; path: string; query: [string, string][]; body?: unknown}[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    oauth = await startFakeSourceProvider({clientId: CLIENT, clientSecret: "sheets-source-secret"});
    const provider = (host: string) => createServer(async (req, res) => {
      const url = new URL(req.url!, "http://fake.invalid");
      if (url.pathname !== "/drive/v3/about") expect(req.headers.authorization).toBe("Bearer sheets-test-token");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString();
      calls.push({host, method: req.method!, path: url.pathname, query: [...url.searchParams], ...(body ? {body: JSON.parse(body)} : {})});
      if (host === "sheets" && providerMode === "atomic-validation") {
        const command = body ? JSON.parse(body) as {requests: {deleteSheet?: {sheetId: number}; updateSheetProperties?: {properties: {title: string}}}[]} : undefined;
        if (command?.requests.some(request => request.deleteSheet?.sheetId === 999)) {
          res.writeHead(400, {"content-type": "application/json"});
          res.end(JSON.stringify({error: {code: 400, status: "INVALID_ARGUMENT", message: "private-structural-provider-error"}})); return;
        }
        for (const request of command?.requests ?? []) if (request.updateSheetProperties) atomicTitle = request.updateSheetProperties.properties.title;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({spreadsheetId: "sheet-budget", sheets: [{properties: {sheetId: 42, title: atomicTitle}}]})); return;
      }
      if (host === "drive") await preflightDone?.();
      if (host === "sheets" && providerMode === "timeout") return;
      if (host === "sheets" && providerMode === "reset") {res.destroy(); return;}
      res.setHeader("content-type", "application/json");
      res.statusCode = providerStatus;
      if (host === "sheets" && providerMode === "body-reset") {res.writeHead(200, {"content-length": "1000"}); res.flushHeaders(); setTimeout(() => res.destroy(), 20); return;}
      res.end(host === "sheets" && providerMode === "invalid-json" ? "{" : JSON.stringify(url.pathname === "/drive/v3/about" ? {user: {emailAddress: oauth.account}} : host === "drive" ? appFile : result));
    });
    drive = provider("drive"); sheets = provider("sheets");
    const driveUrl = await listenOnEphemeralPort(drive, "Sheets app-file preflight");
    const sheetsUrl = await listenOnEphemeralPort(sheets, "Sheets data");
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {
      OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "sheets-source-secret",
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "sheets-test", use: "sig", alg: "EdDSA"}]}),
    }});
    Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "77".repeat(32)});
    const plugin = defineGoogleDriveSource({driveApiBaseUrl: `${driveUrl.url}/drive/v3`, sheetsApiBaseUrl: `${sheetsUrl.url}/v4`});
    if (plugin.authKind.kind !== "oauth2-refresh") throw new Error("Expected Google refresh flow");
    api.app.get(SourceRegistry).register({...plugin, authKind: {...plugin.authKind, authorizationEndpoint: `${oauth.url}/authorize`, tokenEndpoint: `${oauth.url}/token`}, sourceType: SOURCE, instructions: undefined});
  });
  beforeEach(async () => {
    calls.length = 0; result = {}; appFile = {isAppAuthorized: true}; providerStatus = 200; providerMode = "json"; preflightDone = undefined; atomicTitle = "Before batch";
    Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: true});
    oauth.account = "verified-sheets-account"; oauth.grantScopes = undefined;
    account = await createTestAccount({api, google, schema, identity: {sub: "sheets-owner", email: "sheets-owner@example.com"}});
    connectionId = await aConnection(schema, account.scope, {sourceType: SOURCE, providerAccountId: "verified-sheets-account"});
    await api.app.get(CredentialStore).attach(account.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: CLIENT, secret: JSON.stringify({accessToken: "sheets-test-token", refreshToken: "sheets-test-refresh"}), expiresAt: new Date(Date.now() + 3600_000)});
    await scopes(["drive.readonly"]);
    token = await authorize();
  });
  afterEach(async () => {api.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => {
    await api?.close(); await google?.close(); await oauth?.close();
    for (const server of [drive, sheets]) if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  async function scopes(values: string[] | null) {
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, values === null ? null : JSON.stringify(values.map(value => SCOPE + value))]);
  }
  function invoke(operation: string, input: unknown, suffix = "", key?: string) {
    return fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations/${operation}${suffix}`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", ...(key ? {"idempotency-key": key} : {})}, body: JSON.stringify({input})});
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
    const application = await repository.create("Sheets test application");
    const redirect = "https://sheets-client.example/callback";
    await repository.addCallback(application.client_id, redirect);
    cookies.clear(); cookies.set(api.cookies.session, account.browser.session!); cookies.set(api.cookies.csrf, account.browser.csrf!);
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({client_id: application.client_id, redirect_uri: redirect, response_type: "code", scope: "sources:execute", state: "sheets-client-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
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

  it.each(["spreadsheets", "drive.file"])("creates a native spreadsheet with the %s alternative and only a provider-issued file ID", async permission => {
    await scopes([permission]);
    const body = {properties: {title: " Native / 日本語 ", locale: "en_US", timeZone: "Europe/Moscow"}, sheets: [{properties: {sheetId: 42, title: "Q1", gridProperties: {rowCount: 20, columnCount: 5}}, data: [{rowData: [{values: [{userEnteredValue: {stringValue: "my_property / myProperty"}, userEnteredFormat: {textFormat: {bold: true}}}]}]}]}], namedRanges: [{name: "native_range", range: {sheetId: 42, startRowIndex: 0, endRowIndex: 1}}]};
    result = {spreadsheetId: "provider-created", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/provider-created/edit", ...body};
    const response = await invoke("spreadsheets.create", {body}, "", "create-native");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({effect: "write", outcome: "succeeded", result_available: true, result, attempt_id: expect.any(String)});
    expect(calls).toEqual([{host: "sheets", method: "POST", path: "/v4/spreadsheets", query: [], body}]);
    expect(await (await invoke("spreadsheets.create", {body}, "", "create-native")).json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(1);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    expect((await schema.query("select count(*)::int as n from buffer_objects where vault_id=$1", [account.scope.vaultId])).rows).toEqual([{n: 0}]);
  });

  it("applies a native structural batch with numeric tab IDs, formatting and bounded response controls", async () => {
    await scopes(["drive.readonly", "drive.file"]);
    const body = {requests: [{addSheet: {properties: {sheetId: 42, title: "New tab"}}}, {updateCells: {start: {sheetId: 42, rowIndex: 0, columnIndex: 0}, rows: [{values: [{userEnteredValue: {formulaValue: "=SUM(A2:A3)"}, userEnteredFormat: {backgroundColorStyle: {rgbColor: {red: 1}}, textFormat: {bold: true}}, note: " my_property / myProperty "}]}], fields: "userEnteredValue,userEnteredFormat,note"}}, {updateSheetProperties: {properties: {sheetId: 42, gridProperties: {frozenRowCount: 1}}, fields: "gridProperties.frozenRowCount"}}, {updateEmbeddedObjectPosition: {objectId: 7, newPosition: {overlayPosition: {anchorCell: {sheetId: 42}, offsetXPixels: -10, offsetYPixels: -20}}, fields: "offsetXPixels,offsetYPixels"}}], includeSpreadsheetInResponse: true, responseRanges: ["'New tab'!A1:C3", "R1C1:R2C2"], responseIncludeGridData: true};
    result = {spreadsheetId: "sheet-budget", replies: [{addSheet: {properties: {sheetId: 42}}}, {}, {}, {}], updatedSpreadsheet: {spreadsheetId: "sheet-budget", sheets: [{properties: {sheetId: 42}, data: [{rowData: [{values: [{userEnteredValue: {formulaValue: "=SUM(A2:A3)"}}]}]}]}]}};
    const response = await invoke("spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", body}, "", "structural-batch");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "drive", method: "GET", path: "/drive/v3/files/sheet-budget", query: [["fields", "isAppAuthorized"], ["supportsAllDrives", "true"]]}, {host: "sheets", method: "POST", path: "/v4/spreadsheets/sheet-budget:batchUpdate", query: [], body}]);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    expect((await schema.query("select count(*)::int as n from buffer_objects where vault_id=$1", [account.scope.vaultId])).rows).toEqual([{n: 0}]);
  });

  it("rejects forbidden structural inputs and bounds before any attempt or provider work", async () => {
    await scopes(["spreadsheets"]);
    for (const body of [{spreadsheetId: "caller-chosen"}, {spreadsheetUrl: "https://example.test"}, {developerMetadata: []}, {dataSources: []}, {refreshSchedules: []}, {sheets: [{properties: {sheetId: "42"}}]}, {sheets: [{data: [{rowData: [{values: [{effectiveValue: {numberValue: 1}}]}]}]}]}]) expect((await invoke("spreadsheets.create", {body}, "", "invalid-create")).status).toBe(400);
    const request = {deleteSheet: {sheetId: 42}};
    for (const requests of [[], Array(101).fill(request), [{}], [{deleteSheet: {sheetId: "42"}}], [{deleteSheet: {sheetId: 42}, addSheet: {}}], ...["addDataSource", "updateDataSource", "deleteDataSource", "refreshDataSource", "cancelDataSourceRefresh", "futureVariant"].map(key => [{[key]: {}}])]) expect((await invoke("spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", body: {requests}}, "", "invalid-structural")).status).toBe(400);
    for (const responseRanges of [[], Array(101).fill("A1"), ["日".repeat(2731)]]) expect((await invoke("spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", body: {requests: [request], responseRanges}}, "", "invalid-response-range")).status).toBe(400);
    expect((await invoke("spreadsheets.create", {body: {}})).status).toBe(400);
    expect((await invoke("spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", if_match: "invented-cas", body: {requests: [request]}}, "", "invalid-cas")).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it("passes 100 native structural requests and response ranges without adding response defaults", async () => {
    await scopes(["spreadsheets"]); appFile = {isAppAuthorized: false};
    const body = {requests: Array.from({length: 100}, (_, i) => ({addSheet: {properties: {sheetId: i, title: `Tab ${i}`}}})), responseRanges: Array.from({length: 100}, (_, i) => `'Tab ${i}'!A1`), includeSpreadsheetInResponse: false, responseIncludeGridData: false};
    result = {spreadsheetId: "sheet-budget", replies: Array(100).fill({})};
    const response = await invoke("spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", body}, "", "hundred-structural");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "sheets", method: "POST", path: "/v4/spreadsheets/sheet-budget:batchUpdate", query: [], body}]);
  });

  it("maps atomic structural validation refusal to rejected without claiming collaborator CAS", async () => {
    await scopes(["spreadsheets"]); providerMode = "atomic-validation";
    const input = {spreadsheet_id: "sheet-budget", body: {requests: [{updateSheetProperties: {properties: {sheetId: 42, title: "private-new-title"}, fields: "title"}}, {deleteSheet: {sheetId: 999}}]}};
    const response = await invoke("spreadsheets.batchUpdate", input, "", "atomic-structural");
    expect(response.status).toBe(200);
    const first = await response.json() as {attempt_id: string};
    expect(first).toMatchObject({outcome: "rejected", result_available: false, failure: {error: "provider_rejected"}});
    expect(await (await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"})).json()).toMatchObject({result: {sheets: [{properties: {title: "Before batch"}}]}});
    expect(await (await invoke("spreadsheets.batchUpdate", input, "", "atomic-structural")).json()).toMatchObject({outcome: "rejected", attempt_id: first.attempt_id});
    expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
    expect((await schema.query("select cursor from connections where id=$1", [connectionId])).rows).toEqual([{cursor: null}]);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows);
    for (const content of ["private-new-title", "private-structural-provider-error", "sheet-budget", "atomic-structural", "sheets-test-token"]) expect(journal).not.toContain(content);
  });

  it.each(["spreadsheets.create", "spreadsheets.batchUpdate"])("preserves %s effect independently of malformed, lost and oversized results", async operation => {
    await scopes(["spreadsheets"]);
    const input = operation === "spreadsheets.create" ? {body: {properties: {title: "private-created-title"}}} : {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {properties: {title: "private-created-title"}}}]}};
    for (const mode of ["invalid-json", "body-reset", "invalid-schema", "oversized"] as const) {
      providerMode = mode === "invalid-json" || mode === "body-reset" ? mode : "json";
      result = mode === "oversized" ? {spreadsheetId: "created-file", properties: {title: "x".repeat(32 * 1024 * 1024)}} : operation === "spreadsheets.create" ? {properties: {title: "no ID"}} : {spreadsheetId: "sheet-budget", replies: [{addSheet: {properties: {sheetId: "42"}}}]};
      const key = `known-structural-${mode}`;
      const response = await invoke(operation, input, "", key);
      expect(response.status, await response.clone().text()).toBe(200);
      const first = await response.json() as {attempt_id: string};
      expect(first).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: mode === "invalid-schema" ? "invalid_result" : "body_unavailable"});
      expect(await (await invoke(operation, input, "", key)).json()).toMatchObject({outcome: "succeeded", attempt_id: first.attempt_id, result_unavailable_reason: "not_retained"});
    }
    expect(calls).toHaveLength(4);
  });

  it.each(["spreadsheets.create", "spreadsheets.batchUpdate"])("keeps a lost %s dispatch unknown and uses attempt status without resending", async operation => {
    await scopes(["spreadsheets"]); providerMode = "reset";
    const input = operation === "spreadsheets.create" ? {body: {properties: {title: "private-unknown-title"}}} : {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {}}]}};
    const response = await invoke(operation, input, "", "unknown-structural");
    expect(response.status).toBe(200);
    const first = await response.json() as {attempt_id: string};
    expect(first).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await invoke(operation, input, "", "unknown-structural")).json()).toMatchObject({outcome: "unknown", attempt_id: first.attempt_id});
    const status = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations/${operation}/attempts/${first.attempt_id}`, {headers: {authorization: `Bearer ${token}`}});
    expect(await status.json()).toMatchObject({outcome: "unknown", attempt_id: first.attempt_id, result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(1);
  });

  it("keeps a create timeout after possible effect unknown without resending", async () => {
    await scopes(["drive.file"]); providerMode = "timeout";
    const input = {body: {properties: {title: "private-timeout-title"}}};
    const response = await invoke("spreadsheets.create", input, "", "timeout-structural");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await invoke("spreadsheets.create", input, "", "timeout-structural")).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(1);
  }, 40_000);

  it.each([false, undefined, "true"])("refuses structural app-file target without fresh true proof: %j", async proof => {
    await scopes(["drive.readonly", "drive.file"]); appFile = {isAppAuthorized: proof, name: "private-app-file-title"};
    expect(await (await invoke("spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {}}]}}, "", "structural-proof")).json()).toMatchObject({outcome: "rejected", result_available: false});
    expect(calls.map(call => call.host)).toEqual(["drive"]);
  });

  it.each([[], null, ["drive.readonly"], ["spreadsheets.readonly"], ["documents"]])("requires an actual scope alternative for both structural operations: %j", async evidence => {
    await scopes(evidence);
    for (const [operation, input] of [["spreadsheets.create", {body: {}}], ["spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {}}]}}]] as const) {
      const response = await invoke(operation, input, "", "missing-structural-permission");
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({error: evidence === null ? "provider_permissions_unknown" : "provider_permissions_missing"});
    }
    expect(calls).toEqual([]);
  });

  it("discovers both structural write schemas exactly as production OpenAPI", async () => {
    await scopes(["spreadsheets"]);
    const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: {authorization: `Bearer ${token}`}});
    const catalog = await response.json() as {operations: {id: string; effect: string; input_schema: unknown; result_schema: unknown; availability: {state: string}}[]};
    const production = productionSourceOperationContracts().filter(contract => contract.source_type === "google_drive" && ["spreadsheets.create", "spreadsheets.batchUpdate"].includes(contract.operation_id));
    expect(production).toHaveLength(2);
    for (const contract of production) expect(catalog.operations.find(operation => operation.id === contract.operation_id)).toMatchObject({effect: "write", input_schema: contract.input_schema, result_schema: contract.result_schema, availability: {state: "ready"}});
    const document = buildOpenApiDocument("platform", production);
    expect(document["x-source-operations"]).toHaveLength(2);
    expect(JSON.stringify(document)).toContain('"userEnteredValue"');
    expect(JSON.stringify(document)).not.toContain('"user_entered_value"');
    expect(calls).toEqual([]);
  });

  it.each(["basicFilter", "filterViews", "pivotTable"])("validates native typed-map __proto__ values in %s before create/batch dispatch", async kind => {
    await scopes(["spreadsheets"]);
    const criteria = JSON.parse(kind === "pivotTable" ? '{"__proto__":{"visibleValues":42}}' : '{"__proto__":{"hiddenValues":42}}');
    const sheet = kind === "basicFilter" ? {basicFilter: {criteria}} : kind === "filterViews" ? {filterViews: [{criteria}]} : {data: [{rowData: [{values: [{pivotTable: {criteria}}]}]}]};
    const request = kind === "pivotTable" ? {repeatCell: {range: {sheetId: 42}, fields: "pivotTable", cell: {pivotTable: {criteria}}}} : {addFilterView: {filter: {criteria}}};
    result = {spreadsheetId: "sheet-budget"};
    expect((await invoke("spreadsheets.create", {body: {sheets: [sheet]}}, "", "invalid-proto-create")).status).toBe(400);
    expect((await invoke("spreadsheets.batchUpdate", {spreadsheet_id: "sheet-budget", body: {requests: [request]}}, "", "invalid-proto-batch")).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it.each(["spreadsheets.create", "spreadsheets.batchUpdate"])("preserves native special map keys through %s HTTP input/result", async operation => {
    await scopes(["spreadsheets"]);
    const criteria = JSON.parse('{"__proto__":{"hiddenValues":["native-proto"]},"prototype":{"hiddenValues":["native-prototype"]},"constructor":{"hiddenValues":["native-constructor"]},"my_property":{"hiddenValues":["one"]},"myProperty":{"hiddenValues":["two"]}}');
    const sheet = {basicFilter: {range: {sheetId: 42}, criteria}};
    const body = operation === "spreadsheets.create" ? {sheets: [sheet]} : {requests: [{setBasicFilter: {filter: sheet.basicFilter}}]};
    result = operation === "spreadsheets.create" ? {spreadsheetId: "sheet-budget", sheets: [sheet]} : {spreadsheetId: "sheet-budget", replies: [{}], updatedSpreadsheet: {spreadsheetId: "sheet-budget", sheets: [sheet]}};
    const response = await invoke(operation, {body, ...(operation === "spreadsheets.batchUpdate" ? {spreadsheet_id: "sheet-budget"} : {})}, "", "native-special-keys");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls[0]!.body).toEqual(body);
  });

  it.each(["spreadsheets.create", "spreadsheets.batchUpdate"])("retains %s effect but refuses malformed typed-map __proto__ results", async operation => {
    await scopes(["spreadsheets"]);
    const sheet = JSON.parse('{"basicFilter":{"criteria":{"__proto__":{"hiddenValues":42}}}}');
    result = operation === "spreadsheets.create" ? {spreadsheetId: "sheet-budget", sheets: [sheet]} : {spreadsheetId: "sheet-budget", replies: [{addFilterView: {filter: sheet.basicFilter}}]};
    const input = operation === "spreadsheets.create" ? {body: {}} : {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {}}]}};
    const response = await invoke(operation, input, "", "invalid-proto-result");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "invalid_result"});
    expect(calls).toHaveLength(1);
  });

  it.each([
    {addSheet: {properties: {sheetId: 42}}, addChart: {chart: {chartId: 7}}},
    {updateConditionalFormatRule: {newIndex: 1, oldIndex: 0, oldRule: {}}},
    {addSheet: {properties: {sheetId: 42}}, addDataSource: {}},
    {addDataSource: 42},
  ])("keeps batch effect but withholds mutually exclusive native reply fields: %j", async reply => {
    await scopes(["spreadsheets"]);
    const input = {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {}}]}};
    result = {spreadsheetId: "sheet-budget", replies: [reply]};
    const malformed = await invoke("spreadsheets.batchUpdate", input, "", "multi-reply");
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "invalid_result"});
    expect(await (await invoke("spreadsheets.batchUpdate", input, "", "multi-reply")).json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    result = {spreadsheetId: "sheet-budget", replies: [{}, {addSheet: {properties: {sheetId: 42}}, futureMetadata: {my_property: "one", myProperty: "two"}}]};
    const valid = await invoke("spreadsheets.batchUpdate", {...input, body: {requests: [{deleteSheet: {sheetId: 1}}, {addSheet: {}}]}}, "", "valid-replies");
    expect(await valid.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls).toHaveLength(2);
  });

  it.each(["RAW", "USER_ENTERED"])("updates values with explicit %s semantics and preserves ragged/null/empty cells", async valueInputOption => {
    await scopes(["spreadsheets"]);
    const values = [["=SUM(A1:A2)", null, "", false, 0], [], [" unchanged "]];
    result = {spreadsheetId: "sheet-budget", updatedRange: "'Q1 / 日本語'!C7:G9", updatedCells: 6, updatedData: {range: "C7:G9", values}};
    const response = await invoke("spreadsheets.values.update", {spreadsheet_id: "sheet-budget", range: "'Q1 / 日本語'!C7:G9", query: {valueInputOption, includeValuesInResponse: true, responseValueRenderOption: "FORMULA"}, body: {values}}, "", "update-values");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({effect: "write", outcome: "succeeded", result_available: true, result, attempt_id: expect.any(String)});
    expect(calls).toEqual([{host: "sheets", method: "PUT", path: "/v4/spreadsheets/sheet-budget/values/'Q1%20%2F%20%E6%97%A5%E6%9C%AC%E8%AA%9E'!C7%3AG9", query: [["valueInputOption", valueInputOption], ["includeValuesInResponse", "true"], ["responseValueRenderOption", "FORMULA"]], body: {majorDimension: "ROWS", values}}]);
  });

  it("batch updates 100 native ranges and returns provider counts and ranges in order", async () => {
    await scopes(["spreadsheets"]);
    const data = Array.from({length: 100}, (_, i) => ({range: `R${i + 1}C1`, values: [[null, "", "=1+1"]], ...(i === 0 ? {majorDimension: "COLUMNS"} : {})}));
    result = {spreadsheetId: "sheet-budget", totalUpdatedCells: 200, responses: [{spreadsheetId: "sheet-budget", updatedRange: "Sheet1!B2:C2", updatedData: {range: "B2:C2", values: [["", 2]]}}]};
    const response = await invoke("spreadsheets.values.batchUpdate", {spreadsheet_id: "sheet-budget", body: {valueInputOption: "USER_ENTERED", data, includeValuesInResponse: true, responseValueRenderOption: "UNFORMATTED_VALUE", responseDateTimeRenderOption: "FORMATTED_STRING"}}, "", "batch-values");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "sheets", method: "POST", path: "/v4/spreadsheets/sheet-budget/values:batchUpdate", query: [], body: {valueInputOption: "USER_ENTERED", data: data.map(value => ({majorDimension: "ROWS", ...value})), includeValuesInResponse: true, responseValueRenderOption: "UNFORMATTED_VALUE", responseDateTimeRenderOption: "FORMATTED_STRING"}}]);
  });

  it("appends after the provider logical table and replays metadata without appending again", async () => {
    await scopes(["drive.readonly", "drive.file"]);
    result = {spreadsheetId: "sheet-budget", tableRange: "Sheet1!A1:B8", updates: {spreadsheetId: "sheet-budget", updatedRange: "Sheet1!A9:B9", updatedRows: 1, updatedCells: 2}};
    const input = {spreadsheet_id: "sheet-budget", range: "A:B", query: {valueInputOption: "RAW", insertDataOption: "INSERT_ROWS"}, body: {majorDimension: "COLUMNS", values: [["a"], ["b"]]}};
    const response = await invoke("spreadsheets.values.append", input, "", "append-table");
    expect(response.status, await response.clone().text()).toBe(200);
    const first = await response.json() as {attempt_id: string};
    expect(first).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls.map(call => call.host)).toEqual(["drive", "sheets"]);
    expect(calls[1]).toEqual({host: "sheets", method: "POST", path: "/v4/spreadsheets/sheet-budget/values/A%3AB:append", query: [["valueInputOption", "RAW"], ["insertDataOption", "INSERT_ROWS"]], body: input.body});
    const replay = await invoke("spreadsheets.values.append", input, "", "append-table");
    expect(await replay.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained", attempt_id: first.attempt_id});
    const status = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations/spreadsheets.values.append/attempts/${first.attempt_id}`, {headers: {authorization: `Bearer ${token}`}});
    expect(await status.json()).toMatchObject({outcome: "succeeded", result_available: false, attempt_id: first.attempt_id});
    expect(calls).toHaveLength(2);
  });

  it("clears only values with an empty native body and preserves independent sync state", async () => {
    await scopes(["spreadsheets"]);
    result = {spreadsheetId: "sheet-budget", clearedRange: "Sheet1!A1:Z100"};
    await schema.query("update connections set config=$2::jsonb where id=$1", [connectionId, JSON.stringify({selection: ["keep-selected"]})]);
    const response = await invoke("spreadsheets.values.clear", {spreadsheet_id: "sheet-budget", range: "Sheet1!A:Z"}, "", "clear-values");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "sheets", method: "POST", path: "/v4/spreadsheets/sheet-budget/values/Sheet1!A%3AZ:clear", query: [], body: {}}]);
    expect((await schema.query("select cursor,config from connections where id=$1", [connectionId])).rows).toEqual([{cursor: null, config: {selection: ["keep-selected"]}}]);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    expect((await schema.query("select last_pulse_at from vaults where id=$1", [account.scope.vaultId])).rows).toEqual([{last_pulse_at: null}]);
  });

  it.each(["invalid-json", "body-reset", "invalid-schema", "oversized"])("retains known append effect with unavailable %s result, without replaying", async mode => {
    await scopes(["spreadsheets"]);
    if (mode === "invalid-json" || mode === "body-reset") providerMode = mode;
    result = mode === "oversized" ? {spreadsheetId: "sheet-budget", tableRange: "x".repeat(32 * 1024 * 1024)} : {spreadsheetId: "sheet-budget", updates: {spreadsheetId: "sheet-budget", updatedCells: "two"}};
    const input = {spreadsheet_id: "sheet-budget", range: "A:B", query: {valueInputOption: "RAW"}, body: {values: [["private-cell"]]}};
    const response = await invoke("spreadsheets.values.append", input, "", "known-append");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: mode === "invalid-schema" ? "invalid_result" : "body_unavailable"});
    expect(await (await invoke("spreadsheets.values.append", input, "", "known-append")).json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(1);
  });

  it.each(["reset", "timeout"] as const)("keeps append %s after write unknown and never sends a second command", async mode => {
    await scopes(["spreadsheets"]); providerMode = mode;
    const input = {spreadsheet_id: "sheet-budget", range: "A:B", query: {valueInputOption: "RAW"}, body: {values: [["private-cell"]]}};
    const response = await invoke("spreadsheets.values.append", input, "", "unknown-append");
    expect(response.status, await response.clone().text()).toBe(200);
    const first = await response.json() as {attempt_id: string};
    expect(first).toMatchObject({outcome: "unknown", result_available: false, failure: {error: "operation_outcome_unknown"}});
    expect(await (await invoke("spreadsheets.values.append", input, "", "unknown-append")).json()).toMatchObject({outcome: "unknown", attempt_id: first.attempt_id});
    const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows);
    for (const content of ["private-cell", "unknown-append", "sheet-budget", "sheets-test-token"]) expect(journal).not.toContain(content);
    expect(calls).toHaveLength(1);
  }, 40_000);

  it("rejects a structured Google batch validation refusal but keeps ambiguous provider errors unknown", async () => {
    await scopes(["spreadsheets"]);
    const input = {spreadsheet_id: "sheet-budget", body: {valueInputOption: "RAW", data: [{range: "A1", values: [["private-cell"]]}]}};
    providerStatus = 400; result = {error: {code: 400, status: "INVALID_ARGUMENT", message: "private-provider-error"}};
    const response = await invoke("spreadsheets.values.batchUpdate", input, "", "invalid-batch");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "rejected", result_available: false, failure: {error: "provider_rejected"}});
    providerStatus = 503; result = {error: {code: 503, status: "UNAVAILABLE", message: "private-provider-error"}};
    const ambiguous = await invoke("spreadsheets.values.batchUpdate", input, "", "ambiguous-batch");
    expect(await ambiguous.json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await invoke("spreadsheets.values.batchUpdate", input, "", "invalid-batch")).json()).toMatchObject({outcome: "rejected"});
    expect(calls).toHaveLength(2);
  });

  it("validates write schemas and size/complexity before any provider dispatch or journal reservation", async () => {
    await scopes(["spreadsheets"]);
    const valid = {spreadsheet_id: "sheet-budget", range: "A1", query: {valueInputOption: "RAW"}, body: {values: [[1]]}};
    for (const input of [
      {...valid, query: {}}, {...valid, query: {valueInputOption: "FORMULA"}}, {...valid, query: {value_input_option: "RAW"}},
      {...valid, query: {...valid.query, quotaUser: "other"}}, {...valid, body: {range: "A2", values: [[1]]}},
      {...valid, body: {values: [[{formulaValue: "=1+1"}]]}}, {...valid, body: {majorDimension: "rows", values: [[1]]}},
      {...valid, range: "日".repeat(2731)}, {...valid, range: ".."}, {...valid, if_match: "invented-cas"},
    ]) expect((await invoke("spreadsheets.values.update", input, "", "invalid-input")).status).toBe(400);
    for (const data of [[], Array(101).fill({range: "A1", values: [[1]]}), [{values: [[1]]}], [{range: "A1", values: [[{}]]}]]) {
      expect((await invoke("spreadsheets.values.batchUpdate", {spreadsheet_id: "sheet-budget", body: {valueInputOption: "RAW", data}}, "", "invalid-batch")).status).toBe(400);
    }
    expect((await invoke("spreadsheets.values.update", valid)).status).toBe(400);
    expect((await invoke("spreadsheets.values.clear", {spreadsheet_id: "sheet-budget", range: "A1", body: {}}, "", "invalid-clear")).status).toBe(400);
    expect((await invoke("spreadsheets.values.update", {...valid, body: {values: [["x".repeat(16 * 1024 * 1024)]]}}, "", "oversized-input")).status).toBe(413);
    expect((await invoke("spreadsheets.values.update", {...valid, body: {values: [Array(100_001).fill(null)]}}, "", "complex-input")).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it.each([[], null, ["drive.readonly"], ["spreadsheets.readonly"], ["documents"]])("requires an actual write-scope alternative before demand: %j", async evidence => {
    await scopes(evidence);
    const response = await invoke("spreadsheets.values.clear", {spreadsheet_id: "sheet-budget", range: "A1"}, "", "missing-write-permission");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({error: evidence === null ? "provider_permissions_unknown" : "provider_permissions_missing"});
    expect(calls).toEqual([]);
  });

  it.each([false, undefined, "true"])("refuses an app-file write without true proof even with baseline broad read: %j", async proof => {
    await scopes(["drive.readonly", "drive.file"]); appFile = {isAppAuthorized: proof};
    const input = {spreadsheet_id: "sheet-budget", range: "A1"};
    const response = await invoke("spreadsheets.values.clear", input, "", "app-file-refusal");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "rejected", result_available: false});
    expect(calls.map(call => call.host)).toEqual(["drive"]);
    expect((await schema.query("select granted_scopes,state from connections where id=$1", [connectionId])).rows).toEqual([{granted_scopes: [SCOPE + "drive.readonly", SCOPE + "drive.file"], state: "active"}]);
  });

  it("offers explicit Sheets OR profiles and preserves only this Connection's granted catalog rights", async () => {
    const sibling = await aConnection(schema, account.scope, {sourceType: SOURCE, providerAccountId: "sibling-account"});
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [sibling, JSON.stringify([SCOPE + "spreadsheets"])]);
    const path = `/api/dashboard/connections/${connectionId}/operation-permissions`;
    const catalog = await browser(path);
    expect(catalog.status, await catalog.clone().text()).toBe(200);
    const permissionCatalog = await catalog.json() as {enabled: boolean; families: {family: string}[]};
    expect({...permissionCatalog, families: permissionCatalog.families.filter(family => family.family === "sheets")}).toMatchObject({enabled: true, families: [{family: "sheets", description: "Create and change Google spreadsheets", flow: "oauth", profiles: [{id: "app-files", requested_scopes: [SCOPE + "drive.file"]}, {id: "spreadsheets", requested_scopes: [SCOPE + "spreadsheets"]}]}]});
    const upgrade = async (profile: string) => {
      const response = await browser(path, {choices: [{family: "sheets", profile}]});
      expect(response.status, await response.clone().text()).toBe(200);
      return new URL((await response.json() as {authorize_url: string}).authorize_url);
    };
    const appFiles = await upgrade("app-files");
    expect(appFiles.searchParams.get("scope")?.split(" ")).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file"]);
    expect(appFiles.searchParams.has("include_granted_scopes")).toBe(false);
    await scopes(["drive.readonly", "drive.file"]);
    const broader = await upgrade("spreadsheets");
    expect(broader.searchParams.get("scope")?.split(" ")).toEqual([SCOPE + "drive.readonly", SCOPE + "drive.file", SCOPE + "spreadsheets"]);
    Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: false});
    expect((await browser(path, {choices: [{family: "sheets", profile: "spreadsheets"}]})).status).toBe(503);
    expect(calls).toEqual([]);
  });

  it("attaches actual Sheets profile evidence through fake OAuth and retains the old attachment on partial consent", async () => {
    const path = `/api/dashboard/connections/${connectionId}/operation-permissions`;
    const attachment = async () => (await schema.query("select secret_encrypted from credentials where connection_id=$1", [connectionId])).rows[0];
    const before = await attachment();
    const upgrade = async (profile: string) => {
      const response = await browser(path, {choices: [{family: "sheets", profile}]});
      expect(response.status, await response.clone().text()).toBe(200);
      const {authorize_url: url} = await response.json() as {authorize_url: string};
      const consent = await fetch(url, {redirect: "manual"});
      expect(consent.status).toBe(302);
      const callback = new URL(consent.headers.get("location")!);
      return browser(`${callback.pathname}${callback.search}`);
    };
    oauth.grantScopes = [SCOPE + "drive.readonly"];
    const partial = await upgrade("spreadsheets");
    expect(partial.headers.get("location")).toContain("reason=insufficient_scopes");
    expect(await attachment()).toEqual(before);
    expect((await schema.query("select granted_scopes from connections where id=$1", [connectionId])).rows).toEqual([{granted_scopes: [SCOPE + "drive.readonly"]}]);
    oauth.grantScopes = undefined;
    const accepted = await upgrade("app-files");
    expect(accepted.headers.get("location")).toContain("connect=ok");
    expect(await attachment()).not.toEqual(before);
    expect((await schema.query("select granted_scopes,provider_account_id from connections where id=$1", [connectionId])).rows).toEqual([{granted_scopes: [SCOPE + "drive.readonly", SCOPE + "drive.file"], provider_account_id: "verified-sheets-account"}]);
  });

  it("discovers the four write schemas and native keys from the same declarations as production OpenAPI", async () => {
    await scopes(["spreadsheets"]);
    const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: {authorization: `Bearer ${token}`}});
    const catalog = await response.json() as {operations: {id: string; effect: string; input_schema: unknown; result_schema: unknown; availability: {state: string}}[]};
    const ids = ["spreadsheets.values.update", "spreadsheets.values.batchUpdate", "spreadsheets.values.append", "spreadsheets.values.clear"];
    const production = productionSourceOperationContracts().filter(contract => contract.source_type === "google_drive" && ids.includes(contract.operation_id));
    expect(production).toHaveLength(4);
    for (const contract of production) expect(catalog.operations.find(operation => operation.id === contract.operation_id)).toMatchObject({effect: "write", input_schema: contract.input_schema, result_schema: contract.result_schema, availability: {state: "ready"}});
    const document = buildOpenApiDocument("platform", production);
    expect(document["x-source-operations"]).toHaveLength(4);
    expect(JSON.stringify(document)).toContain('"valueInputOption"');
    expect(JSON.stringify(document)).not.toContain('"value_input_option"');
    expect(calls).toEqual([]);
  });

  it.each(["spreadsheets.values.append", "spreadsheets.create", "spreadsheets.batchUpdate"])("deduplicates %s across API instances and recovers metadata with gate off and no Credential", async operation => {
    const other = await bootApi({schema: schema.name, googleUrl: google.url, env: {OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "sheets-source-secret", OAUTH_JWKS: api.app.get(ConfigService).config.oauthJwks}});
    try {
      Object.assign(other.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "77".repeat(32)});
      other.app.get(SourceRegistry).register(api.app.get(SourceRegistry).require(SOURCE));
      await scopes(["spreadsheets"]);
      result = operation === "spreadsheets.values.append" ? {spreadsheetId: "sheet-budget", tableRange: "", updates: {spreadsheetId: "sheet-budget", updatedRange: "Sheet1!A1"}} : {spreadsheetId: "sheet-budget", ...(operation === "spreadsheets.batchUpdate" ? {replies: [{}]} : {})};
      const route = `/api/platform/source-connections/${connectionId}/operations/${operation}`;
      const input = operation === "spreadsheets.create" ? {body: {properties: {title: "private-cell"}}} : operation === "spreadsheets.batchUpdate" ? {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {properties: {title: "private-cell"}}}]}} : {spreadsheet_id: "sheet-budget", range: "A:B", query: {valueInputOption: "RAW"}, body: {values: [["private-cell"]]}};
      const changed = operation === "spreadsheets.create" ? {body: {properties: {title: "changed-cell"}}} : operation === "spreadsheets.batchUpdate" ? {spreadsheet_id: "sheet-budget", body: {requests: [{addSheet: {properties: {title: "changed-cell"}}}]}} : {...input, body: {values: [["changed-cell"]]}};
      const send = (instance: TestApi, value: unknown = input) => fetch(`${instance.baseUrl}${route}`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "concurrent-append"}, body: JSON.stringify({input: value})});
      const responses = await Promise.all([send(api), send(other)]);
      expect(responses.every(response => [200, 202].includes(response.status))).toBe(true);
      const bodies = await Promise.all(responses.map(response => response.json())) as {attempt_id: string}[];
      expect(bodies[0]!.attempt_id).toBe(bodies[1]!.attempt_id);
      expect((await send(other, changed)).status).toBe(409);
      for (const instance of [api, other]) Object.assign(instance.app.get(ConfigService).config, {sourceOperationsEnabled: false});
      await schema.query("delete from credentials where connection_id=$1", [connectionId]);
      const replay = await send(other);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained", attempt_id: bodies[0]!.attempt_id});
      const status = await fetch(`${other.baseUrl}${route}/attempts/${bodies[0]!.attempt_id}`, {headers: {authorization: `Bearer ${token}`}});
      expect(status.headers.get("cache-control")).toBe("no-store");
      expect(await status.json()).toMatchObject({outcome: "succeeded", result_available: false});
      expect(calls).toHaveLength(1);
      const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows);
      for (const content of ["private-cell", "concurrent-append", "sheet-budget", "Sheet1!A1", "sheets-test-token"]) expect(journal).not.toContain(content);
    } finally {await other.close();}
  });

  it("reads native spreadsheet structure with exact ranges and field projection using the existing readonly grant", async () => {
    result = {spreadsheetId: "sheet-budget", sheets: [{properties: {sheetId: 0, title: "Q1 / 日本語"}, data: [{rowData: [{values: [{userEnteredValue: {stringValue: "my_property / myProperty"}}]}]}]}]};
    const response = await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget", query: {ranges: ["'Q1 / 日本語'!A1:B2", "R1C1:R2C2"], includeGridData: true, fields: "spreadsheetId,sheets(properties,data.rowData.values.userEnteredValue)"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({state: "completed", source_type: SOURCE, operation_id: "spreadsheets.get", effect: "read", outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "sheets", method: "GET", path: "/v4/spreadsheets/sheet-budget", query: [["ranges", "'Q1 / 日本語'!A1:B2"], ["ranges", "R1C1:R2C2"], ["includeGridData", "true"], ["fields", "spreadsheetId,sheets(properties,data.rowData.values.userEnteredValue)"]]}]);
  });

  it("reads one range without rebuilding ragged, null or empty values and sends the native render defaults", async () => {
    result = {range: "'Q1 / 日本語'!A1:B3", majorDimension: "ROWS", values: [["", null, 0, false], [], ["=SUM(A1:A2)"]]};
    const response = await invoke("spreadsheets.values.get", {spreadsheet_id: "sheet-budget", range: "'Q1 / 日本語'!A1:B3"});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({effect: "read", result_available: true, result});
    expect(calls).toEqual([{host: "sheets", method: "GET", path: "/v4/spreadsheets/sheet-budget/values/'Q1%20%2F%20%E6%97%A5%E6%9C%AC%E8%AA%9E'!A1%3AB3", query: [["majorDimension", "ROWS"], ["valueRenderOption", "FORMATTED_VALUE"], ["dateTimeRenderOption", "SERIAL_NUMBER"]]}]);
  });

  it("reads multiple ranges in order as a read and preserves an empty range without inventing values", async () => {
    result = {spreadsheetId: "sheet-budget", valueRanges: [{range: "A1:B2", majorDimension: "COLUMNS", values: [[1, 2], ["", null]]}, {range: "R5C1:R5C2"}]};
    const response = await invoke("spreadsheets.values.batchGet", {spreadsheet_id: "sheet-budget", query: {ranges: ["A1:B2", "R5C1:R5C2"], majorDimension: "COLUMNS", valueRenderOption: "FORMULA", dateTimeRenderOption: "FORMATTED_STRING"}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({state: "completed", source_type: SOURCE, operation_id: "spreadsheets.values.batchGet", effect: "read", outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{host: "sheets", method: "GET", path: "/v4/spreadsheets/sheet-budget/values:batchGet", query: [["ranges", "A1:B2"], ["ranges", "R5C1:R5C2"], ["majorDimension", "COLUMNS"], ["valueRenderOption", "FORMULA"], ["dateTimeRenderOption", "FORMATTED_STRING"]]}]);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it("refuses a drive.file-only target without fresh app authorization before any Sheets data request", async () => {
    await scopes(["drive.file"]);
    appFile = {isAppAuthorized: false, name: "private preflight title"};
    result = {spreadsheetId: "sheet-budget"};
    const response = await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget", query: {fields: "spreadsheetId"}});
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.json()).toMatchObject({error: "forbidden"});
    expect(calls).toEqual([{host: "drive", method: "GET", path: "/drive/v3/files/sheet-budget", query: [["fields", "isAppAuthorized"], ["supportsAllDrives", "true"]]}]);
  });

  it.each([{}, {isAppAuthorized: "true"}, {isAppAuthorized: null}])("fails closed on absent or malformed app-file evidence: %j", async evidence => {
    await scopes(["drive.file"]); appFile = evidence;
    expect((await invoke("spreadsheets.values.get", {spreadsheet_id: "sheet-budget", range: "A1"})).status).toBe(403);
    expect(calls.map(call => call.host)).toEqual(["drive"]);
  });

  it("preflights the current app file on every invocation and never lets fields suppress the proof", async () => {
    await scopes(["drive.file"]);
    result = {spreadsheetId: "sheet-budget", valueRanges: []};
    expect((await invoke("spreadsheets.values.batchGet", {spreadsheet_id: "sheet-budget", query: {ranges: ["A1"]}})).status).toBe(200);
    appFile = {isAppAuthorized: false};
    expect((await invoke("spreadsheets.values.batchGet", {spreadsheet_id: "sheet-budget", query: {ranges: ["A1"]}})).status).toBe(403);
    expect(calls.map(call => call.host)).toEqual(["drive", "sheets", "drive"]);
  });

  it.each(["drive.readonly", "spreadsheets", "spreadsheets.readonly"])("accepts the sufficient OR alternative %s without app-file preflight", async scope => {
    await scopes([scope]); appFile = {isAppAuthorized: false}; result = {spreadsheetId: "sheet-budget"};
    expect((await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"})).status).toBe(200);
    expect(calls.map(call => call.host)).toEqual(["sheets"]);
    expect(calls[0]!.query).toEqual([["includeGridData", "false"]]);
  });

  it.each([[], null, ["documents"], ["drive"]])("denies insufficient or unknown scope evidence without provider work: %j", async evidence => {
    await scopes(evidence);
    const response = await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({error: evidence === null ? "provider_permissions_unknown" : "provider_permissions_missing"});
    expect(calls).toEqual([]);
    expect((await schema.query("select state,granted_scopes from connections where id=$1", [connectionId])).rows).toEqual([{state: "active", granted_scopes: evidence?.map(value => SCOPE + value) ?? null}]);
  });

  it("does not accept app-file proof with unknown or changed issuing-client binding", async () => {
    await scopes(["drive.file"]);
    for (const client of [null, "other-source-client"]) {
      await schema.query("update credentials set oauth_client_id=$2 where connection_id=$1", [connectionId, client]);
      expect((await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"})).status).toBe(409);
    }
    expect(calls).toEqual([]);
  });

  it("rechecks attachment authority between app-file preflight and the data request", async () => {
    await scopes(["drive.file"]);
    preflightDone = async () => {await schema.query("update connections set connected_at=$2 where id=$1", [connectionId, new Date(Date.now() + 1_000)]);};
    expect((await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"})).status).toBe(409);
    expect(calls.map(call => call.host)).toEqual(["drive"]);
  });

  it("rejects unknown fields, unsupported queries, foreign ID kinds and range bounds before provider work", async () => {
    for (const input of [
      {spreadsheet_id: 42}, {spreadsheet_id: "sheet-budget~42"}, {spreadsheet_id: " sheet-budget "}, {spreadsheet_id: "../sheet-budget"},
      {spreadsheet_id: "sheet-budget", sheetId: 42}, {spreadsheet_id: "sheet-budget", query: {pageToken: "cursor"}},
      {spreadsheet_id: "sheet-budget", query: {quotaUser: "other-account"}}, {spreadsheet_id: "sheet-budget", query: {ranges: []}},
      {spreadsheet_id: "sheet-budget", query: {ranges: Array(101).fill("A1")}}, {spreadsheet_id: "sheet-budget", query: {ranges: ["日".repeat(2731)]}},
      {spreadsheet_id: "sheet-budget", query: {fields: "日".repeat(2731)}},
    ]) expect((await invoke("spreadsheets.get", input)).status).toBe(400);
    for (const query of [{majorDimension: "rows"}, {valueRenderOption: "RAW"}, {dateTimeRenderOption: "SERIAL"}, {fields: "range"}]) {
      expect((await invoke("spreadsheets.values.get", {spreadsheet_id: "sheet-budget", range: "A1", query})).status).toBe(400);
    }
    expect((await invoke("spreadsheets.values.get", {spreadsheet_id: "sheet-budget", range: ".."})).status).toBe(400);
    expect((await invoke("spreadsheets.values.batchGet", {spreadsheet_id: "sheet-budget"})).status).toBe(400);
    expect((await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"}, "?fields=spreadsheetId")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("passes 100 ranges and all render modes without normalizing the range dialect", async () => {
    result = {spreadsheetId: "sheet-budget", valueRanges: []};
    const requested = Array.from({length: 100}, (_, index) => `R${index + 1}C1`);
    expect((await invoke("spreadsheets.values.batchGet", {spreadsheet_id: "sheet-budget", query: {ranges: requested, valueRenderOption: "UNFORMATTED_VALUE"}})).status).toBe(200);
    expect(calls[0]!.query.filter(([key]) => key === "ranges").map(([, value]) => value)).toEqual(requested);
    expect(calls[0]!.query.slice(-3)).toEqual([["majorDimension", "ROWS"], ["valueRenderOption", "UNFORMATTED_VALUE"], ["dateTimeRenderOption", "SERIAL_NUMBER"]]);
  });

  it("validates native nested field types, retains additive keys and accepts a deliberate empty projection", async () => {
    result = {sheets: [{properties: {sheetId: "42"}}]};
    expect((await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"})).status).toBe(503);
    result = {sheets: [{properties: {sheetId: 42}, native_new: {my_property: "one", myProperty: "two"}}]};
    expect(await (await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"})).json()).toMatchObject({result});
    result = {};
    expect(await (await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget", query: {fields: "sheets"}})).json()).toMatchObject({result: {}});
  });

  it("validates raw typed-map values on native Sheets reads while preserving special keys", async () => {
    for (const hiddenValues of [42, ["unchanged"]]) {
      result = {sheets: [{basicFilter: {criteria: {["__proto__"]: {hiddenValues}, constructor: {hiddenValues: ["native"]}}}}]};
      const response = await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"});
      expect(response.status, await response.clone().text()).toBe(Array.isArray(hiddenValues) ? 200 : 503);
      if (Array.isArray(hiddenValues)) expect((await response.json() as {result: unknown}).result).toEqual(result);
    }
  });

  it("returns an explicit read failure for an oversized document, without partial data or a retry", async () => {
    result = {spreadsheetId: "sheet-budget", properties: {title: "x".repeat(32 * 1024 * 1024)}};
    const response = await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget", query: {includeGridData: true}});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error: "provider_unavailable", message: "Source read could not complete"});
    expect(calls).toHaveLength(1);
  });

  it("does not retry provider failures or expose their bodies", async () => {
    providerStatus = 401; result = {error: {message: "private provider content"}};
    const response = await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"});
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private provider content");
    expect(calls).toHaveLength(1);
    expect((await schema.query("select state from connections where id=$1", [connectionId])).rows).toEqual([{state: "active"}]);
  });

  it("discovers the same local schemas and read semantics as the generated production OpenAPI without contacting Google", async () => {
    const catalogResponse = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: {authorization: `Bearer ${token}`}});
    expect(catalogResponse.status).toBe(200);
    const catalog = await catalogResponse.json() as {operations: {id: string; effect: string; input_schema: unknown; result_schema: unknown; availability: {state: string}}[]};
    const operationIds = ["spreadsheets.get", "spreadsheets.values.batchGet", "spreadsheets.values.get"];
    const production = productionSourceOperationContracts().filter(contract => contract.source_type === "google_drive" && operationIds.includes(contract.operation_id));
    const operations = catalog.operations.filter(operation => operationIds.includes(operation.id));
    expect(operations.map(operation => operation.id)).toEqual(operationIds);
    for (const operation of operations) {
      expect(operation.effect).toBe("read"); expect(operation.availability).toMatchObject({state: "ready"});
      expect(operation.input_schema).toEqual(production.find(contract => contract.operation_id === operation.id)!.input_schema);
      expect(operation.result_schema).toEqual(production.find(contract => contract.operation_id === operation.id)!.result_schema);
    }
    const document = buildOpenApiDocument("platform", production);
    expect(document["x-source-operations"]).toHaveLength(3);
    expect(sourceOperationContracts([api.app.get(SourceRegistry).require(SOURCE)]).filter(contract => operationIds.includes(contract.operation_id)).map(contract => contract.operation_id)).toEqual(production.map(contract => contract.operation_id));
    expect(calls).toEqual([]);
  });

  it("spends shared account and project Sheets requests across HTTP instances without charging Drive units", async () => {
    const other = await bootApi({schema: schema.name, googleUrl: google.url, env: {
      OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "sheets-source-secret",
      OAUTH_JWKS: api.app.get(ConfigService).config.oauthJwks,
    }});
    try {
      Object.assign(other.app.get(ConfigService).config, {sourceOperationsEnabled: true});
      other.app.get(SourceRegistry).register(api.app.get(SourceRegistry).require(SOURCE));
      const redis = api.app.get(QueueService).client;
      const prefix = `${api.queuePrefix}:budget:`;
      const keys = await redis.keys(`${prefix}*`);
      if (keys.length) await redis.del(...keys);
      result = {spreadsheetId: "sheet-budget"};
      expect((await invoke("spreadsheets.get", {spreadsheet_id: "sheet-budget"})).status).toBe(200);
      const second = await fetch(`${other.baseUrl}/api/platform/source-connections/${connectionId}/operations/spreadsheets.get`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json"}, body: '{"input":{"spreadsheet_id":"sheet-budget"}}'});
      expect(second.status, await second.clone().text()).toBe(200);
      expect((await redis.keys(`${prefix}*`)).sort()).toEqual([`${prefix}google-sheets:*project*`, `${prefix}google-sheets:verified-sheets-account`]);
      for (const id of ["*project*", "verified-sheets-account"]) {
        const remaining = Number(await redis.hget(`${prefix}google-sheets:${id}`, "tokens"));
        expect(remaining).toBeGreaterThanOrEqual(8); expect(remaining).toBeLessThanOrEqual(9);
      }
      expect(calls.map(call => call.host)).toEqual(["sheets", "sheets"]);
    } finally {await other.close();}
  });
});
