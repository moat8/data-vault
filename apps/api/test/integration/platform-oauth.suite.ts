import { CREDENTIAL_RENEWAL, CredentialProbeRefused, type CredentialRenewal } from "../../src/modules/ingestion/credential-renewal.js";
import { REQUEST_BUDGET, type RequestBudget } from "../../src/modules/ingestion/request-budget.js";
import { QueueService } from "../../src/platform/queue/queue.module.js";
import { startFakeDoorkeeper } from "../support/fake-doorkeeper.js";
import { startFakeSourceProvider } from "../support/fake-source-provider.js";
import { anOauthSourcePlugin } from "../support/oauth-source-plugin.js";
import { SourceCatalog } from "../../src/modules/ingestion/source-catalog.js";
import { aTestPlugin, classifyAsFatal } from "../support/source-plugin.js";
import { HttpResponseError, ResponseTooLarge } from "../../src/modules/ingestion/transport.js";
import { createServer } from "node:http";
import { z } from "zod";
import { listenOnEphemeralPort } from "../support/ephemeral-server.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineGoogleDriveSource } from "../../src/modules/ingestion/sources/google-drive/google-drive.js";
import { fixtureSource } from "../../src/modules/ingestion/sources/fixture-source.js";
import { defineSourceOperation } from "../../src/modules/ingestion/source-operation.js";
import { defineGoogleCalendarSource } from "../../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { dashboardAppsResponseSchema, platformScopeSchema, platformSetupCodeResponseSchema, sourceOperationCatalogSchema } from "@moat8/contract";
import { OwnerApplicationsRepository } from "../../src/modules/platform/owner-applications.repository.js";
import { ProviderStore } from "../../src/modules/platform/unscoped/provider-store.js";
import { ApplicationsRepository } from "../../src/modules/platform/unscoped/applications.repository.js";
import { ScopeResolutionError, type VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import { MIGRATIONS_FOLDER } from "../../src/platform/db/migrate.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { aCompletedFullEnumeration, anObject, contentHashOf } from "../support/enumeration.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { createDatabaseHandle } from "../../src/platform/db/database.js";
import { requireDatabaseUrl } from "../support/integration-env.js";
import { AesGcmCredentialCipher } from "../../src/modules/connections/credential-cipher.js";
import { HousekeepingService } from "../../src/modules/housekeeping/housekeeping.service.js";
import { generateKeyPairSync, randomBytes, createHash } from "node:crypto";
import { postAsBrowser, signInThroughGoogle, sessionVaultOf } from "../support/sign-in.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";
import { it } from "../support/test-parts.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { dropRateLimitKeys, testQueuePrefix } from "../support/queue.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const exec = promisify(execFile);
describeIntegration("Platform OAuth", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let otherApi: TestApi;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    const env = {OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "test", use: "sig", alg: "EdDSA"}]})};
    api = await bootApi({schema: schema.name, googleUrl: google.url, env});
    otherApi = await bootApi({schema: schema.name, googleUrl: google.url, env});
  });
  afterEach(async () => {api.resetRegistrationLimit(); otherApi.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => { await otherApi?.close(); await api?.close(); await google?.close(); });
  function operator(...args: string[]) {
    return exec(process.execPath, ["apps/api/dist/main.apps.js", ...args], {
      env: {...process.env, NODE_ENV: "development", PGOPTIONS: `-c search_path=${schema.name}`},
    });
  }
  async function command(...args: string[]) {
    const {stdout, stderr} = await operator(...args, "--json");
    expect(stderr).toBe("");
    return JSON.parse(stdout.trim()) as {client_id: string; client_secret: string};
  }
  it("prints operator help without credentials", async () => {
    const help = await operator("--help");
    expect(help.stderr).toBe("");
    for (const operation of ["create", "list", "show", "rename", "callbacks add", "callbacks list", "callbacks remove", "rotate-secret", "disable"])
      expect(help.stdout).toContain(`apps ${operation}`);
    expect(help.stdout).toContain("--json");
    expect(help.stdout).not.toMatch(/client_secret|secret_hash|encrypted|payload/i);
  });
  it.each([
    [], ["create", "--name"], ["list", "--json", "--json"], ["create", "--name", "App", "--secret", "DO_NOT_ECHO"], ["callbacks"],
  ])("operator rejects malformed or duplicate flags: %j", async (...args) => {
    await expect(operator(...args)).rejects.toMatchObject({code: 2, stdout: "", stderr: "apps: invalid command or flags; use --help\n"});
  });
  it.each([""])("operator rejects unbounded or empty names: %j", async (name) => {
    const app = await command("create", "--name", "Unchanged");
    for (const args of [["create", "--name", name], ["rename", "--client", app.client_id, "--name", name]]) {
      await expect(operator(...args)).rejects.toMatchObject({code: 2, stdout: "", stderr: "apps: invalid name, client UUID or callback URL; use --help\n"});
    }
    expect(await command("show", "--client", app.client_id)).toMatchObject({name: "Unchanged"});
  });
  it.each(["show", "rename", "callbacks list", "callbacks add", "callbacks remove", "rotate-secret", "disable"])("operator rejects malformed and unknown application ids for %s", async (operation) => {
    const flags = operation === "rename" ? ["--name", "App"] : ["callbacks add", "callbacks remove"].includes(operation) ? ["--url", "https://client.example/callback"] : [];
    await expect(operator(...operation.split(" "), "--client", "DO_NOT_ECHO", ...flags)).rejects.toMatchObject({code: 2, stdout: "", stderr: "apps: invalid name, client UUID or callback URL; use --help\n"});
    await expect(operator(...operation.split(" "), "--client", "00000000-0000-4000-8000-000000000000", ...flags)).rejects.toMatchObject({code: 1, stdout: "", stderr: "apps: unknown application\n"});
  });
  it.each([
    "http://client.example/callback", "https://user:DO_NOT_ECHO@client.example/callback", "https://client.example/callback#fragment",
  ])("operator rejects unsafe callbacks: %j", async (url) => {
    const app = await command("create", "--name", "Callback validation");
    for (const operation of ["add", "remove"]) {
      await expect(operator("callbacks", operation, "--client", app.client_id, "--url", url)).rejects.toMatchObject({code: 2, stdout: "", stderr: "apps: invalid name, client UUID or callback URL; use --help\n"});
    }
    expect(await command("callbacks", "list", "--client", app.client_id)).toEqual({client_id: app.client_id, callbacks: []});
  });
  it("lists and shows only application identity, callbacks, disabled state and timestamps", async () => {
    expect(await command("list")).toEqual({apps: []});
    const app = await command("create", "--name", "  Registry application  ");
    const shown = await command("show", "--client", app.client_id);
    expect(shown).toEqual({client_id: app.client_id, name: "Registry application", callbacks: [], disabled_at: null,
      created_at: expect.any(String), updated_at: expect.any(String)});
    expect(await command("list")).toEqual({apps: [shown]});
    await command("callbacks", "add", "--client", app.client_id, "--url", "https://client.example/callback");
    expect(await command("callbacks", "list", "--client", app.client_id)).toEqual({client_id: app.client_id, callbacks: ["https://client.example/callback"]});
    await schema.query("update platform_applications set disabled_at = '2026-10-21T00:00:00Z' where id = $1", [app.client_id]);
    expect(await command("show", "--client", app.client_id)).toMatchObject({disabled_at: "2026-10-21T00:00:00.000Z"});
    const output = JSON.stringify(await command("list"));
    expect(output).not.toContain(app.client_secret);
    expect(output).not.toMatch(/secret|hash|encrypted|payload|key/i);
  });
  it("prints readable output by default for every operator command", async () => {
    expect(await operator("list")).toMatchObject({stdout: "No applications registered.\n", stderr: ""});
    const created = await operator("create", "--name", "Readable application");
    expect(created.stderr).toBe("");
    expect(created.stdout).toMatch(/^Application created\.\nClient ID: .+\nClient secret: .+\nSave this secret now; it will not be shown again\.\n$/);
    const clientId = created.stdout.match(/Client ID: (.+)/)![1]!;
    const secret = created.stdout.match(/Client secret: (.+)/)![1]!;
    const shown = await operator("show", "--client", clientId);
    expect(shown.stderr).toBe("");
    expect(shown.stdout).toContain(`Name: "Readable application"\nClient ID: ${clientId}\nStatus: Active\nCreated: `);
    expect(shown.stdout).toMatch(/\nUpdated: .+\nCallback URLs:\n  \(none\)\n$/);
    expect(await operator("list")).toMatchObject({stdout: shown.stdout, stderr: ""});
    const renamed = await operator("rename", "--client", clientId, "--name", "Renamed\n\u001b[31mapplication");
    expect(renamed.stdout).toContain('Name: "Renamed\\n\\u001b[31mapplication"');
    expect(renamed.stdout).not.toContain("\u001b");
    for (const operation of ["add", "list"]) {
      const flags = operation === "add" ? ["--url", "https://client.example/callback"] : [];
      expect(await operator("callbacks", operation, "--client", clientId, ...flags)).toMatchObject({
        stdout: `Client ID: ${clientId}\nCallback URLs:\n  https://client.example/callback\n`, stderr: "",
      });
    }
    expect(await operator("callbacks", "remove", "--client", clientId, "--url", "https://client.example/callback")).toMatchObject({
      stdout: `Client ID: ${clientId}\nCallback URLs:\n  (none)\n`, stderr: "",
    });
    const rotated = await operator("rotate-secret", "--client", clientId);
    expect(rotated.stdout).toMatch(/^Application secret rotated\.\nClient ID: .+\nClient secret: .+\nSave this secret now; it will not be shown again\.\n$/);
    const replacement = rotated.stdout.match(/Client secret: (.+)/)![1]!;
    expect(replacement).not.toBe(secret);
    expect(await operator("disable", "--client", clientId)).toMatchObject({
      stdout: `Application disabled.\nClient ID: ${clientId}\nAll application access and application devices have been revoked. This cannot be undone.\n`, stderr: "",
    });
    for (const args of [["list"], ["show", "--client", clientId]]) {
      const output = await operator(...args);
      expect(output.stdout).toContain("Status: Disabled (");
      expect(output.stdout).not.toContain(secret);
      expect(output.stdout).not.toContain(replacement);
      expect(output.stdout).not.toMatch(/secret|hash|encrypted|payload/i);
    }
  });
  it("accepts --json before or after the operation and preserves the JSON result", async () => {
    expect(await operator("--json", "list")).toMatchObject({stdout: '{"apps":[]}\n', stderr: ""});
    expect(await operator("list", "--json")).toMatchObject({stdout: '{"apps":[]}\n', stderr: ""});
  });
  it("registers without callbacks and stores only a hash; callback addition is exact and idempotent", async () => {
    const app = await command("create", "--name", "Example application");
    expect(app.client_secret.length).toBeGreaterThanOrEqual(43);
    const rows = await schema.query("select * from platform_applications");
    expect(rows.rows).toHaveLength(1);
    expect(JSON.stringify(rows.rows)).not.toContain(app.client_secret);
    expect(rows.rows[0]?.callbacks).toEqual([]);
    await command("callbacks", "add", "--client", app.client_id, "--url", "https://client.example/callback");
    await command("callbacks", "add", "--client", app.client_id, "--url", "https://client.example/callback");
    expect((await schema.query("select callbacks from platform_applications")).rows[0]?.callbacks).toEqual(["https://client.example/callback"]);
  });
  it("consents, exchanges a code with S256, and reads only the authorized Vault", async () => {
    const app = await command("create", "--name", "Example application");
    await command("callbacks", "add", "--client", app.client_id, "--url", "https://client.example/callback");
    const signed = await signInThroughGoogle({api, google, identity: {sub: "owner", email: "owner@example.com"}});
    const vault = await sessionVaultOf(api, signed.sessionCookie!);
    const cookies = new Map<string, string>([[api.cookies.session, signed.sessionCookie!], [api.cookies.csrf, signed.csrfCookie!]]);
    async function browser(path: string, method = "GET", body?: object) {
      const response = await fetch(`${api.baseUrl}${path}`, {method, redirect: "manual", headers: {
        cookie: [...cookies].map(([k,v]) => `${k}=${v}`).join("; "),
        ...(method === "POST" ? {origin: api.publicOrigin, "x-moat8-vault": vault, "x-moat8-csrf": signed.csrfCookie!, "content-type": "application/json"} : {}),
      }, ...(body ? {body: JSON.stringify(body)} : {})});
      for (const cookie of response.headers.getSetCookie()) { const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0,at), pair.slice(at+1)); }
      return response;
    }
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({client_id: app.client_id, redirect_uri: "https://client.example/callback", response_type: "code", scope: "connections:read", state: "caller-session-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const started = await browser(`/api/oauth/authorize?${params}`);
    expect(started.status, await started.clone().text()).toBe(303);
    const landing = new URL(started.headers.get("location")!, api.baseUrl).pathname;
    const landed = await browser(landing);
    expect(landed.status).toBe(303);
    const details = await browser(`${landing}/details`);
    expect(details.status).toBe(200);
    expect(await details.json()).toMatchObject({application: {name: "Example application"}, scopes: ["connections:read"]});
    const approved = await browser(`${landing}/decision`, "POST", {approve: true});
    expect(approved.status, await approved.clone().text()).toBe(200);
    const {redirect_to} = await approved.json() as {redirect_to: string};
    const resumed = await browser(new URL(redirect_to, api.baseUrl).pathname);
    expect(resumed.status, await resumed.clone().text()).toBe(303);
    const callback = new URL(resumed.headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe("caller-session-state");
    expect(callback.searchParams.get("code")).toBeTruthy();
    const token = await fetch(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "authorization_code", code: callback.searchParams.get("code")!, redirect_uri: "https://client.example/callback", code_verifier: verifier})});
    expect(token.status, await token.clone().text()).toBe(200);
    const result = await token.json() as {access_token: string; refresh_token: string; expires_in: number};
    expect(result.expires_in).toBe(900);
    expect(result.refresh_token).toEqual(expect.any(String));
    const refreshed = await refresh(app, result.refresh_token, otherApi.baseUrl);
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const replacement = await refreshed.json() as {access_token: string; refresh_token: string; expires_in: number};
    expect(replacement.expires_in).toBe(900);
    expect(replacement.refresh_token).not.toBe(result.refresh_token);
    const connections = await fetch(`${api.baseUrl}/api/platform/connections`, {headers: {authorization: `Bearer ${result.access_token}`}});
    expect(connections.status).toBe(200);
    expect(await connections.json()).toEqual({connections: []});
  });

  it("keeps Source execution opt-in per chain and checks the gate at authorize and approval", async () => {
    const app = await registered();
    const browser = await owner("source-owner");
    const old = await access(app, browser);
    const {params} = authorizationParams(app, "sources:execute");
    const disabled = await browser.request(`/api/oauth/authorize?${params}`);
    expect(disabled.status).toBe(400);
    expect(await disabled.json()).toMatchObject({error: "invalid_scope"});
    const config = api.app.get(ConfigService).config;
    Object.assign(config, {sourceOperationsEnabled: true});
    try {
      const flow = await pending(app, browser, "sources:execute");
      Object.assign(config, {sourceOperationsEnabled: false});
      const refused = await browser.request(`${flow.path}/decision`, "POST", {approve: true});
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({error: "source_operations_unavailable"});
      Object.assign(config, {sourceOperationsEnabled: true});
      const approved = await codeFor(app, browser, "sources:execute");
      Object.assign(config, {sourceOperationsEnabled: false});
      const exchanged = await exchange(app, approved);
      expect(exchanged.status, await exchanged.clone().text()).toBe(200);
      const issued = await exchanged.json() as {access_token: string; refresh_token: string; scope: string};
      expect(issued.scope).toBe("sources:execute");
      expect((await resource(issued.access_token)).status).toBe(403);
      const escalated = await refresh(app, old.refreshToken, api.baseUrl, {scope: "sources:execute"});
      expect(escalated.status).toBe(400);
      expect(await escalated.json()).toMatchObject({error: "invalid_scope"});
      const renewed = await refresh(app, issued.refresh_token, api.baseUrl);
      expect(renewed.status).toBe(200);
      expect(await renewed.json()).toMatchObject({scope: "sources:execute"});
      expect((await resource(old.token)).status).toBe(200);
    } finally { Object.assign(config, {sourceOperationsEnabled: false}); }
  });

  it("executes a Source read through scoped HTTP with native JSON and no ingestion publication", async () => {
    let calls = 0;
    const server = createServer(async (req, res) => {
      calls++;
      expect(req.headers.authorization).toBe("Bearer fake-provider-token");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      res.setHeader("content-type", "application/json");
      res.end(Buffer.concat(chunks));
    });
    const provider = await listenOnEphemeralPort(server, "Source provider");
    const config = api.app.get(ConfigService).config;
    Object.assign(config, {sourceOperationsEnabled: true});
    try {
      const sourceType = `fake-direct-${Date.now()}`;
      const native = z.record(z.string(), z.json());
      const input = z.strictObject({document_id: z.string().min(1).refine(value => {if (value === "throw-validation-private-content") throw new Error("do-not-log-validation-content"); return true;}), native});
      api.app.get(SourceRegistry).register({...fixtureSource, sourceType,
        errorClassifier: error => error instanceof ResponseTooLarge ? {kind: "unretrievable", reason: "too large", code: "too_large"} : fixtureSource.errorClassifier(error),
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 10, refillPerMinute: 600, costPerCall: 1}},
        operations: {"documents.get": defineSourceOperation({description: "Read a fake original document", effect: "read", inputSchema: input, resultSchema: input,
          requirements: {any_of: [{all: []}]},
          execute: async (input, context) => (await context.read({method: "POST", url: `${provider.url}/read`, headers: {"content-type": "application/json"}, body: JSON.stringify(input)})).json(),
        })},
      });
      const own = await createTestAccount({api, google, schema, identity: {sub: "direct-owner", email: "direct-owner@example.com"}});
      const connectionId = await aConnection(schema, own.scope, {sourceType});
      await schema.query("update connections set provider_account_id='verified-fake-account' where id=$1", [connectionId]);
      await api.app.get(CredentialStore).attach(own.scope, connectionId, {kind: "apiKey", secret: JSON.stringify({accessToken: "fake-provider-token"})});
      const app = await registered();
      const browser = await owner("direct-owner");
      const old = await access(app, browser);
      const direct = await access(app, browser, "sources:execute");
      const root = "/api/platform/source-connections";
      const route = `${root}/${connectionId}/operations/documents.get`;
      const invoke = (token: string, body: object, path = route) => fetch(`${api.baseUrl}${path}`, {method: "POST", headers: {...bearer(token), "content-type": "application/json"}, body: JSON.stringify(body)});
      expect((await fetch(`${api.baseUrl}${root}`, {headers: bearer(old.token)})).status).toBe(403);
      const discovery = await fetch(`${api.baseUrl}${root}`, {headers: bearer(direct.token)});
      expect(discovery.status).toBe(200);
      expect(await discovery.json()).toEqual({connections: [{id: connectionId, source_type: sourceType, status: "active"}]});
      const catalog = await fetch(`${api.baseUrl}${root}/${connectionId}/operations`, {headers: bearer(direct.token)});
      expect(await catalog.json()).toMatchObject({connection_id: connectionId, source_type: sourceType, contract_version: 1, operations: [{id: "documents.get", input_schema: {properties: {document_id: {type: "string"}}}, availability: {state: "ready"}}]});
      expect(calls).toBe(0);
      const supplied = {document_id: " 001/opaque ", native: JSON.parse('{"my_property":"first","myProperty":"second","constructor":"native data","__proto__":{"retained":true}}')};
      const response = await invoke(direct.token, {input: supplied});
      expect(response.status, await response.clone().text()).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({state: "completed", source_type: sourceType, operation_id: "documents.get", effect: "read", outcome: "succeeded", result_available: true, result: supplied});
      expect(calls).toBe(1);
      for (const [path, body] of [[route, {input: supplied, credential: "untrusted"}], [`${route}?arbitrary=true`, {input: supplied}], [`${root}/00000000-0000-4000-8000-000000000001/operations/documents.get`, {input: supplied}]] as const) {
        expect((await invoke(direct.token, body, path)).status).toBe(path.includes("00000000") ? 404 : 400);
      }
      const foreign = await access(app, await owner("direct-foreign"), "sources:execute");
      expect((await invoke(foreign.token, {input: supplied})).status).toBe(404);
      expect(calls).toBe(1);
      const validation = await invoke(direct.token, {input: {...supplied, document_id: "throw-validation-private-content"}});
      expect(validation.status).toBe(400);
      expect(await validation.json()).toMatchObject({error: "validation_failed"});
      expect(calls).toBe(1);
      Object.assign(config, {sourceOperationsEnabled: false});
      expect((await invoke(direct.token, {input: supplied})).status).toBe(503);
      const blocked = await fetch(`${api.baseUrl}${root}/${connectionId}/operations`, {headers: bearer(direct.token)});
      expect(await blocked.json()).toMatchObject({operations: [{availability: {state: "blocked", reason_code: "source_operations_disabled"}}]});
      expect(calls).toBe(1);
      expect((await schema.query("select count(*)::int as count from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{count: 0}]);
      await revoke(app, direct.token);
      expect((await invoke(direct.token, {input: supplied})).status).toBe(401);
    } finally {
      Object.assign(config, {sourceOperationsEnabled: false});
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("fences declared grant probes and capability evidence to the live attachment", async () => {
    let probes = 0, content = 0;
    let account = "wrong-account";
    let release: (() => void) | undefined;
    let arrived: (() => void) | undefined;
    const server = createServer(async (req, res) => {
      expect(req.headers.authorization).toBe("Bearer evidence-token");
      res.setHeader("content-type", "application/json");
      if (req.url === "/grant") {
        probes++;
        if (arrived) {arrived(); await new Promise<void>(resolve => {release = resolve;});}
        res.end(JSON.stringify({providerAccountId: account, providerOwnerId: null, grantedScopes: ["read"]}));
      } else {content++; res.end('{"ok":true}');}
    });
    const provider = await listenOnEphemeralPort(server, "Evidence provider");
    const configs = [api, otherApi].map(instance => instance.app.get(ConfigService).config);
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true});
    try {
      const sourceType = `fake-evidence-${Date.now()}`;
      const plugin = aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 100, refillPerMinute: 6000, costPerCall: 1}},
        operations: {
          "grant.get": defineSourceOperation({description: "Read with an explicit grant probe", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.json(), requirements: {any_of: [{all: [{kind: "oauth_scope", value: "read"}]}]},
            permissionProbe: async context => (await context.read({method: "GET", url: `${provider.url}/grant`})).json(),
            execute: async (_, context) => (await context.read({method: "GET", url: `${provider.url}/content`})).json(),
          }),
          "capability.get": defineSourceOperation({description: "Read with source-proven capability evidence", effect: "read", inputSchema: z.strictObject({missing: z.boolean()}), resultSchema: z.json(), requirements: {any_of: [{all: [{kind: "provider_capability", value: "read_content"}]}]},
            execute: async (input, context) => {
              const response = await context.read({method: "GET", url: `${provider.url}/content`});
              await context.recordCapabilities({read_content: !input.missing});
              return response.json();
            },
          }),
        },
      });
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "evidence-owner", email: "evidence@example.com"}});
      const connectionId = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified"});
      await api.app.get(CredentialStore).attach(own.scope, connectionId, {kind: "apiKey", secret: JSON.stringify({accessToken: "evidence-token"})});
      const direct = await access(await registered(), await owner("evidence-owner"), "sources:execute");
      const route = `/api/platform/source-connections/${connectionId}/operations`;
      const invoke = (operation: string, input: object = {}, instance = api) => fetch(`${instance.baseUrl}${route}/${operation}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: JSON.stringify({input})});
      const discover = () => fetch(`${api.baseUrl}${route}`, {headers: bearer(direct.token)});
      expect(await (await discover()).json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({id: "grant.get", availability: {state: "unknown", reason_code: "provider_permissions_unknown", settings_path: `/app/sources/${connectionId}`}})])});
      expect(probes + content).toBe(0);
      const mismatch = await invoke("grant.get");
      expect(mismatch.status, await mismatch.clone().text()).toBe(409);
      expect((await schema.query("select granted_scopes from connections where id=$1", [connectionId])).rows[0]!.granted_scopes).toBeNull();
      expect(content).toBe(0);
      account = "verified";
      expect((await invoke("grant.get")).status).toBe(200);
      expect(probes).toBe(2);
      expect((await schema.query("select granted_scopes from connections where id=$1", [connectionId])).rows[0]!.granted_scopes).toEqual(["read"]);
      expect((await invoke("grant.get", {}, otherApi)).status).toBe(200);
      expect(probes).toBe(2);
      await schema.query("update connections set granted_scopes='[]'::jsonb where id=$1", [connectionId]);
      expect((await invoke("capability.get", {missing: true})).status).toBe(403);
      const afterProof = content;
      expect((await invoke("capability.get", {missing: false}, otherApi)).status).toBe(403);
      expect(content).toBe(afterProof);
      expect(await (await discover()).json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({id: "capability.get", availability: {state: "upgrade_required", reason_code: "provider_permissions_missing", settings_path: `/app/sources/${connectionId}`}})])});
      // A replacement episode invalidates old capability evidence; scopes:[] never supplied it.
      await schema.query("update connections set connected_at=$2, granted_scopes=null, operation_capabilities=null where id=$1", [connectionId, new Date()]);
      expect((await invoke("capability.get", {missing: false})).status).toBe(200);
      await schema.query("update connections set granted_scopes=null where id=$1", [connectionId]);
      const atProbe = new Promise<void>(resolve => {arrived = resolve;});
      const pending = invoke("grant.get");
      await atProbe;
      await schema.query("update connections set connected_at=$2 where id=$1", [connectionId, new Date()]);
      release!(); arrived = undefined;
      expect((await pending).status).toBe(409);
      expect((await schema.query("select granted_scopes from connections where id=$1", [connectionId])).rows[0]!.granted_scopes).toBeNull();
    } finally {
      release?.();
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: false});
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("rejects late grant evidence and terminal401 after a concurrent same-attachment renewal", async () => {
    const fields: Record<string, unknown> = {scope: "old_scope"};
    const issuer = await startFakeDoorkeeper({clientId: "evidence-race-client", clientSecret: "evidence-race-secret", expiresInSeconds: 3600, tokenResponseFields: fields});
    let arrived: (() => void) | undefined, release: (() => void) | undefined;
    const server = createServer(async (req, res) => {
      if (arrived) {arrived(); await new Promise<void>(resolve => {release = resolve;});}
      res.setHeader("content-type", "application/json");
      if (req.url === "/terminal") {res.statusCode = 401; res.end('{}');}
      else res.end(JSON.stringify({providerAccountId: "verified", providerOwnerId: null, grantedScopes: ["old_scope"], capabilities: {read_content: true}}));
    });
    const provider = await listenOnEphemeralPort(server, "Held evidence provider");
    const host = new URL(provider.url).host;
    const configs = [api, otherApi].map(instance => instance.app.get(ConfigService).config);
    const saved = configs.map(config => ({sourceOperationsEnabled: config.sourceOperationsEnabled, googleSourceClientId: config.googleSourceClientId, googleSourceClientSecret: config.googleSourceClientSecret}));
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, googleSourceClientId: "evidence-race-client", googleSourceClientSecret: "evidence-race-secret"});
    try {
      const sourceType = `fake-evidence-renewal-${Date.now()}`;
      const plugin = aTestPlugin({sourceType,
        authKind: {kind: "oauth2-refresh", oauthClient: {from: "config", key: "google"}, authorizationEndpoint: `${issuer.url}/authorize`, tokenEndpoint: `${issuer.url}/token`, permissionsUrl: null, scopes: [], apiHosts: [issuer.host, host]},
        budget: {[issuer.host]: {quota: `${sourceType}-issuer`, capacity: 30, refillPerMinute: 600, costPerCall: 1}, [host]: {quota: `${sourceType}-content`, capacity: 30, refillPerMinute: 600, costPerCall: 1}},
        providerAccount: async session => {await session.http().send({method: "GET", url: `${issuer.url}/resource`}); return {account: "verified", credentialOwner: null, accountName: null};},
        errorClassifier: error => error instanceof HttpResponseError && error.response.status === 401 ? {kind: "credentialStale", reason: "Source-proven terminal fake token"} : classifyAsFatal(error),
        operations: {
          "grant.get": defineSourceOperation({description: "Read using a held old-token grant probe", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.json(), requirements: {any_of: [{all: [{kind: "oauth_scope", value: "old_scope"}, {kind: "provider_capability", value: "read_content"}]}]}, permissionProbe: async context => (await context.read({method: "GET", url: `${provider.url}/grant`})).json(), execute: async () => ({ok: true})}),
          "renew.get": defineSourceOperation({description: "Read after renewal", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.json(), requirements: {any_of: [{all: []}]}, execute: async (_, context) => (await context.read({method: "GET", url: `${issuer.url}/resource`})).json()}),
          "terminal.get": defineSourceOperation({description: "Read returning a late old-token401", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.json(), requirements: {any_of: [{all: []}]}, execute: async (_, context) => (await context.read({method: "GET", url: `${provider.url}/terminal`})).json()}),
        },
      });
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "evidence-race-owner", email: "evidence-race@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified"});
      const tokens = issuer.grant();
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "oauth2-refresh", oauthClientId: "evidence-race-client", secret: JSON.stringify(tokens), expiresAt: new Date(Date.now()+3_600_000)});
      const before = (await schema.query("select connected_at from connections where id=$1", [id])).rows[0]!.connected_at;
      const direct = await access(await registered(), await owner("evidence-race-owner"), "sources:execute");
      const invoke = (operation: string, instance = api) => fetch(`${instance.baseUrl}/api/platform/source-connections/${id}/operations/${operation}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: '{"input":{}}'});
      const heldProbe = new Promise<void>(resolve => {arrived = resolve;});
      const oldProbe = invoke("grant.get"); await heldProbe;
      fields.scope = "old_scope";
      await schema.query("update credentials set expires_at=$2 where connection_id=$1", [id, new Date(0)]);
      const renewed = await invoke("renew.get", otherApi);
      expect(renewed.status, await renewed.clone().text()).toBe(200);
      release!(); arrived = undefined;
      expect((await oldProbe).status).toBe(409);
      expect((await schema.query("select granted_scopes,operation_capabilities from connections where id=$1", [id])).rows[0]).toEqual({granted_scopes: ["old_scope"], operation_capabilities: null});
      const heldRefusal = new Promise<void>(resolve => {arrived = resolve;});
      const oldRefusal = invoke("terminal.get"); await heldRefusal;
      await schema.query("update credentials set expires_at=$2 where connection_id=$1", [id, new Date(0)]);
      expect((await invoke("renew.get", otherApi)).status).toBe(200);
      release!(); arrived = undefined;
      expect((await oldRefusal).status).toBe(409);
      expect((await schema.query("select state,connected_at from connections where id=$1", [id])).rows[0]).toEqual({state: "active", connected_at: before});
      expect(issuer.refreshes()).toBe(2);
      // Hold the committed renewal refusal at the public renewal seam, preserving real HTTP/SQL.
      const renewal = api.app.get<CredentialRenewal>(CREDENTIAL_RENEWAL);
      const originalRenew = renewal.renew.bind(renewal);
      let releaseRefusal!: () => void, refusalCommitted!: () => void;
      const committed = new Promise<void>(resolve => {refusalCommitted = resolve;});
      const resume = new Promise<void>(resolve => {releaseRefusal = resolve;});
      const scheduled = vi.spyOn(renewal, "renew").mockImplementationOnce(async request => {
        try {return await originalRenew(request);}
        catch (error) {
          if (error instanceof CredentialProbeRefused) {refusalCommitted(); await resume;}
          throw error;
        }
      });
      try {
        await schema.query("update credentials set expires_at=$2 where connection_id=$1", [id, new Date(0)]);
        issuer.refuseNextMinted = true;
        const refusedRenewal = invoke("renew.get");
        await committed;
        expect((await invoke("renew.get", otherApi)).status).toBe(200);
        releaseRefusal();
        expect((await refusedRenewal).status).toBe(409);
        expect((await schema.query("select state from connections where id=$1", [id])).rows[0]!.state).toBe("active");
        expect(issuer.refreshes()).toBe(4);
      } finally {releaseRefusal(); scheduled.mockRestore();}

    } finally {release?.(); for (let i=0;i<configs.length;i++) Object.assign(configs[i]!, saved[i]); await issuer.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));}
  });

  it("uses only Source-proven terminal refusal and cannot break a replacement attachment", async () => {
    let status = 403, calls = 0;
    let arrived: (() => void) | undefined, release: (() => void) | undefined;
    const server = createServer(async (_req, res) => {
      calls++;
      if (arrived) {arrived(); await new Promise<void>(resolve => {release = resolve;});}
      res.statusCode = status; res.end('{}');
    });
    const provider = await listenOnEphemeralPort(server, "Terminal evidence provider");
    const config = api.app.get(ConfigService).config;
    Object.assign(config, {sourceOperationsEnabled: true});
    try {
      const sourceType = `fake-terminal-${Date.now()}`;
      api.app.get(SourceRegistry).register(aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 20, refillPerMinute: 600, costPerCall: 1}},
        errorClassifier: error => error instanceof HttpResponseError && error.response.status === 401 ? {kind: "credentialStale", reason: "Proven fake credential rejection"} : classifyAsFatal(error),
        operations: {"document.get": defineSourceOperation({description: "Read with source-classified credential evidence", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.json(), requirements: {any_of: [{all: []}]}, execute: async (_, context) => (await context.read({method: "GET", url: `${provider.url}/content`})).json()})},
      }));
      const own = await createTestAccount({api, google, schema, identity: {sub: "terminal-owner", email: "terminal@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified"});
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "old-token"})});
      const direct = await access(await registered(), await owner("terminal-owner"), "sources:execute");
      const invoke = () => fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/document.get`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: '{"input":{}}'});
      expect((await invoke()).status).toBe(503);
      expect((await schema.query("select state from connections where id=$1", [id])).rows[0]!.state).toBe("active");
      status = 401;
      const atProvider = new Promise<void>(resolve => {arrived = resolve;});
      const old = invoke(); await atProvider;
      await schema.query("update connections set connected_at=$2 where id=$1", [id, new Date()]);
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "new-token"})});
      release!(); arrived = undefined;
      expect((await old).status).toBe(409);
      expect((await schema.query("select state from connections where id=$1", [id])).rows[0]!.state).toBe("active");
      expect((await invoke()).status).toBe(409);
      expect((await schema.query("select state from connections where id=$1", [id])).rows[0]!.state).toBe("needs_reconnect");
      expect(calls).toBe(3);
    } finally {release?.(); Object.assign(config, {sourceOperationsEnabled: false}); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));}
  });

  it("makes expired access-only demand owner-visible without refresh or provider dispatch", async () => {
    let calls = 0;
    const server = createServer((_req, res) => {calls++; res.end('{}');});
    const provider = await listenOnEphemeralPort(server, "Access-only provider");
    const config = api.app.get(ConfigService).config;
    const saved = {sourceOperationsEnabled: config.sourceOperationsEnabled, googleSourceClientId: config.googleSourceClientId, googleSourceClientSecret: config.googleSourceClientSecret};
    Object.assign(config, {sourceOperationsEnabled: true, googleSourceClientId: "evidence-client", googleSourceClientSecret: "evidence-secret"});
    try {
      const sourceType = `fake-access-only-${Date.now()}`;
      api.app.get(SourceRegistry).register(aTestPlugin({sourceType,
        authKind: {kind: "oauth2-access-only", oauthClient: {from: "config", key: "google"}, authorizationEndpoint: `${provider.url}/authorize`, tokenEndpoint: `${provider.url}/token`, permissionsUrl: null, scopes: [], apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 10, refillPerMinute: 600, costPerCall: 1}},
        operations: {"document.get": defineSourceOperation({description: "Read an access-only document", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.json(), requirements: {any_of: [{all: []}]}, execute: async (_, context) => (await context.read({method: "GET", url: `${provider.url}/content`})).json()})},
      }));
      const own = await createTestAccount({api, google, schema, identity: {sub: "access-only-owner", email: "access-only@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified"});
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "oauth2-access-only", oauthClientId: "evidence-client", expiresAt: new Date(0), secret: JSON.stringify({accessToken: "expired-token"})});
      const direct = await access(await registered(), await owner("access-only-owner"), "sources:execute");
      const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/document.get`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: '{"input":{}}'});
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({error: "connection_needs_reconnect"});
      const dashboard = await fetch(`${api.baseUrl}/api/dashboard/connections`, {headers: {cookie: `${api.cookies.session}=${own.browser.session}`}});
      expect(await dashboard.json()).toMatchObject({connections: expect.arrayContaining([expect.objectContaining({id, state: "needs_reconnect"})])});
      expect(calls).toBe(0);
    } finally {Object.assign(config, saved); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));}
  });

  it("shares demand renewal between HTTP instances and validates freshly narrowed scope evidence", async () => {
    const fields: Record<string, unknown> = {scope: "public_api"};
    const provider = await startFakeDoorkeeper({clientId: "fake-renewal-client", clientSecret: "fake-renewal-secret", expiresInSeconds: 3600, tokenResponseFields: fields});
    const configs = [api, otherApi].map(server => server.app.get(ConfigService).config);
    const saved = configs.map(config => ({sourceOperationsEnabled: config.sourceOperationsEnabled, sourceOperationsJournalKey: config.sourceOperationsJournalKey, googleSourceClientId: config.googleSourceClientId, googleSourceClientSecret: config.googleSourceClientSecret}));
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "66".repeat(32), googleSourceClientId: "fake-renewal-client", googleSourceClientSecret: "fake-renewal-secret"});
    try {
      const sourceType = `fake-renew-${Date.now()}`;
      const plugin = aTestPlugin({sourceType,
        errorClassifier: error => error instanceof HttpResponseError && error.response.status === 401 ? {kind: "credentialStale", reason: "Provider refused token"} : classifyAsFatal(error),
        authKind: {kind: "oauth2-refresh", authorizationEndpoint: `${provider.url}/authorize`, tokenEndpoint: `${provider.url}/token`, scopes: ["public_api"], oauthClient: {from: "config", key: "google"}, permissionsUrl: null, apiHosts: [provider.host]},
        budget: {[provider.host]: {quota: sourceType, capacity: 10, refillPerMinute: 600, costPerCall: 1}},
        providerAccount: async session => {await session.http().send({method: "GET", url: `${provider.url}/resource`}); return {account: "verified", credentialOwner: null, accountName: null};},
        operations: {"document.get": defineSourceOperation({description: "Read after renewal", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.json(), requirements: {any_of: [{all: [{kind: "oauth_scope", value: "public_api"}]}]}, execute: async (_, ctx) => (await ctx.read({method: "GET", url: `${provider.url}/resource`})).json()}),
          "document.write": defineSourceOperation({description: "Must not dispatch after narrowed renewal", effect: "write", inputSchema: z.strictObject({}), resultSchema: z.strictObject({ok: z.boolean()}), requirements: {any_of: [{all: [{kind: "oauth_scope", value: "public_api"}]}]}, execute: async (_, ctx) => {
            const response = await ctx.mutate({method: "POST", url: `${provider.url}/resource`}, evidence => evidence.status === 200 ? "succeeded" : undefined);
            return {outcome: "succeeded" as const, result: response.json<{ok: boolean}>()};
          }})},
      });
      for (const server of [api, otherApi]) server.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "renew-direct", email: "renew-direct@example.com"}});
      const connectionId = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified"});
      const attach = async () => {
        const tokens = provider.grant();
        await api.app.get(CredentialStore).attach(own.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: "fake-renewal-client", secret: JSON.stringify(tokens), expiresAt: new Date(0)});
        await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, JSON.stringify(["public_api"])]);
      };
      await attach();
      const app = await registered();
      const direct = await access(app, await owner("renew-direct"), "sources:execute");
      const invoke = (server: TestApi) => fetch(`${server.baseUrl}/api/platform/source-connections/${connectionId}/operations/document.get`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: '{"input":{}}'});
      const responses = await Promise.all([invoke(api), invoke(otherApi)]);
      expect(await Promise.all(responses.map(r => r.clone().text()))).not.toContain("provider_unavailable");
      expect(responses.map(r => r.status)).toEqual([200, 200]);
      expect(provider.refreshes()).toBe(1);
      await schema.query("update credentials set oauth_client_id=null where connection_id=$1", [connectionId]);
      const legacy = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: bearer(direct.token)});
      expect(await legacy.json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({availability: {state: "reauth_required", reason_code: "connection_needs_reconnect", settings_path: `/app/sources/${connectionId}`}})])});
      expect((await invoke(api)).status).toBe(409);
      expect(provider.refreshes()).toBe(1);
      await schema.query("update credentials set oauth_client_id='fake-renewal-client' where connection_id=$1", [connectionId]);
      Object.assign(configs[0]!, {googleSourceClientId: "changed-client"});
      expect((await invoke(api)).status).toBe(409);
      Object.assign(configs[0]!, {googleSourceClientId: "fake-renewal-client"});
      fields.scope = "different_scope";
      await attach();
      const narrowed = await invoke(api);
      expect(narrowed.status, await narrowed.clone().text()).toBe(403);
      expect(await narrowed.json()).toMatchObject({error: "provider_permissions_missing"});
      expect((await schema.query("select granted_scopes from connections where id=$1", [connectionId])).rows).toEqual([{granted_scopes: ["different_scope"]}]);
      await attach();
      const write = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connectionId}/operations/document.write`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json", "idempotency-key": "narrowed-write"}, body: '{"input":{}}'});
      expect(write.status).toBe(200);
      expect(await write.json()).toMatchObject({outcome: "rejected", failure: {error: "operation_admission_rejected"}});
      expect(provider.resourceRequests).not.toContain("POST");
      fields.scope = "public_api";
      await attach();
      provider.refuseNextMinted = true;
      const refused = await invoke(api);
      expect(refused.status, await refused.clone().text()).toBe(409);
      expect((await schema.query("select state from connections where id=$1", [connectionId])).rows[0]!.state).toBe("needs_reconnect");
      const retained = await api.app.get(CredentialStore).open(own.scope, connectionId);
      expect(JSON.parse(revealSourceSecret(retained!))).toMatchObject({accessToken: "", refreshToken: expect.stringMatching(/^refresh-/)});
      await schema.query("update connections set state='active' where id=$1", [connectionId]);
      await attach();
      provider.answerNextToken({status: 400, contentType: "application/json", body: '{"error":"invalid_grant"}'});
      expect((await invoke(api)).status).toBe(409);
      expect((await schema.query("select state from connections where id=$1", [connectionId])).rows[0]!.state).toBe("needs_reconnect");
    } finally {
      configs.forEach((config, i) => Object.assign(config, saved[i]));
      await provider.close();
    }
  });

  it("bounds request bytes, JSON complexity, encoding and pre-parser replica slots", async () => {
    const path = "/api/platform/source-connections/00000000-0000-4000-8000-000000000001/operations/read";
    const post = (body: string, headers: Record<string, string> = {}) => fetch(`${api.baseUrl}${path}`, {method: "POST", headers: {"content-type": "application/json", ...headers}, body});
    for (const headers of [{"content-encoding": "gzip"}, {"content-type": "text/plain"}] as Record<string, string>[]) {
      const response = await post('{"input":{}}', headers);
      expect(response.status).toBe(415);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect((await fetch(`${api.baseUrl}${path}`, {method: "POST", headers: {"content-type": "application/json"}, body: Buffer.concat([Buffer.from('{"input":"'), Buffer.from([255]), Buffer.from('"}')])})).status).toBe(400);
    expect((await post(JSON.stringify({input: "x".repeat(16 * 1024 * 1024)}))).status).toBe(413);
    expect((await post('{"input":' + '['.repeat(65) + '0' + ']'.repeat(65) + '}')).status).toBe(400);
    expect((await post(JSON.stringify({input: Array(100_001).fill(0)}))).status).toBe(400);
    expect((await post('{"input":' + '['.repeat(62) + '0' + ']'.repeat(62) + '}')).status).toBe(401);
    const held: ReturnType<typeof httpRequest>[] = [];
    try {
      for (let i = 0; i < 4; i++) {
        await new Promise<void>((resolve, reject) => {
          const request = httpRequest(`${api.baseUrl}${path}`, {method: "POST", headers: {"content-type": "application/json", expect: "100-continue", "transfer-encoding": "chunked"}});
          held.push(request); request.on("error", () => {});
          request.once("continue", () => {request.write('{"input":'); resolve();});
          request.once("response", response => {response.resume(); reject(new Error(`Unexpected early response ${response.statusCode}`));});
          request.flushHeaders();
        });
      }
      expect((await post('{"input":{}}')).status).toBe(429);
    } finally {for (const request of held) request.destroy();}
    await vi.waitFor(async () => expect((await post('{"input":{}}')).status).toBe(401));
  });
  it("expires a stalled body after fifteen seconds and releases its slot", async () => {
    const started = Date.now();
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${api.baseUrl}/api/platform/source-connections/00000000-0000-4000-8000-000000000001/operations/read`, {method: "POST", headers: {"content-type": "application/json", "transfer-encoding": "chunked"}}, response => {
        response.resume(); response.on("end", () => {resolve(response.statusCode!); request.destroy();});
      });
      request.on("error", reject); request.write('{"input":');
    });
    expect(status).toBe(400);
    expect(Date.now() - started).toBeGreaterThanOrEqual(14_900);
    expect((await fetch(`${api.baseUrl}/api/platform/source-connections`, {headers: {authorization: "Bearer missing"}})).status).toBe(401);
  });

  it("measures four maximum local fake requests and releases leases after client abort", async () => {
    const sourceType = `fake-maximum-${Date.now()}`;
    const empty = {state: "completed", source_type: sourceType, operation_id: "read", effect: "read", outcome: "succeeded", result_available: true, result: ""};
    const resultLength = 33_554_432 - Buffer.byteLength(JSON.stringify(empty));
    let providerBody = JSON.stringify("x".repeat(resultLength));
    let calls = 0, hold = false;
    const server = createServer((_req, res) => {calls++; if (!hold) {res.setHeader("content-type", "application/json"); res.end(providerBody);}});
    const provider = await listenOnEphemeralPort(server, "Maximum local fake provider");
    const config = api.app.get(ConfigService).config;
    const saved = config.sourceOperationsEnabled;
    Object.assign(config, {sourceOperationsEnabled: true});
    let sampler: ReturnType<typeof setInterval> | undefined;
    try {
      api.app.get(SourceRegistry).register(aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 100, refillPerMinute: 6000, costPerCall: 1}},
        operations: {read: defineSourceOperation({description: "Bounded local maximum measurement", effect: "read", inputSchema: z.string(), resultSchema: z.string(), requirements: {any_of: [{all: []}]}, execute: async (_, context) => (await context.read({method: "GET", url: `${provider.url}/content`})).json<string>()})},
      }));
      const own = await createTestAccount({api, google, schema, identity: {sub: "maximum-owner", email: "maximum@example.com"}});
      const ids: string[] = [];
      for (let index = 0; index < 2; index++) {
        const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: `local-maximum-${index}`}); ids.push(id);
        await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: '{"accessToken":"local-maximum-token"}'});
      }
      const application = await registered();
      const direct = await access(application, await owner("maximum-owner"), "sources:execute");
      const invoke = (id: string, body: string, signal?: AbortSignal) => fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/read`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body, signal});
      const memory = process.memoryUsage();
      const usage = process.resourceUsage();
      const cpu = process.cpuUsage();
      const started = performance.now();
      let peakRss = memory.rss;
      sampler = setInterval(() => {peakRss = Math.max(peakRss, process.memoryUsage().rss);}, 20);
      const body = JSON.stringify({input: "x".repeat(16_777_216 - Buffer.byteLength('{"input":""}'))});
      expect(Buffer.byteLength(body)).toBe(16_777_216);
      await Promise.all([ids[0]!, ids[0]!, ids[1]!, ids[1]!].map(async id => {
        const response = await invoke(id, body);
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(Buffer.byteLength(text)).toBe(33_554_432);
        expect(JSON.parse(text).result.length).toBe(resultLength);
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }));
      clearInterval(sampler);
      const consumed = process.cpuUsage(cpu);
      const http = api.app.getHttpServer() as {requestTimeout: number; headersTimeout: number; timeout: number; keepAliveTimeout: number};
      process.stdout.write(`source-operation-local-measurement ${JSON.stringify({profile: "same-process client/API/fake-provider; PostgreSQL/Redis loopback; no proxy", node: process.version, platform: process.platform, arch: process.arch, pid: process.pid, concurrency: 4, connections: 2, request_bytes_each: 16_777_216, response_bytes_each: 33_554_432, wall_ms: Math.round(performance.now() - started), cpu_user_ms: consumed.user / 1000, cpu_system_ms: consumed.system / 1000, rss_before_bytes: memory.rss, rss_peak_observed_bytes: peakRss, process_max_rss_kib_before: usage.maxRSS, process_max_rss_kib_after: process.resourceUsage().maxRSS, node_request_timeout_ms: http.requestTimeout, node_headers_timeout_ms: http.headersTimeout, node_socket_timeout_ms: http.timeout, node_keepalive_timeout_ms: http.keepAliveTimeout})}\n`);
      expect(calls).toBe(4);
      providerBody = '""'; hold = true;
      const abort = new AbortController();
      const running = invoke(ids[0]!, '{"input":""}', abort.signal).catch(error => error as Error);
      await vi.waitFor(() => expect(calls).toBe(5));
      abort.abort(); await running;
      const queue = api.app.get(QueueService);
      await vi.waitFor(async () => expect(await queue.client.zcard(`${queue.prefix}:source-op:connection:${ids[0]}`)).toBe(0));
      hold = false;
      expect((await invoke(ids[0]!, '{"input":""}')).status).toBe(200);
    } finally {
      clearInterval(sampler);
      Object.assign(config, {sourceOperationsEnabled: saved});
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 60_000);

  it("measures bounded deep native JSON with a special-key path at the byte, depth and node maxima", async () => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      res.setHeader("content-type", "application/json"); res.end(Buffer.concat(chunks));
    });
    const provider = await listenOnEphemeralPort(server, "Deep local fake provider");
    const config = api.app.get(ConfigService).config;
    const saved = config.sourceOperationsEnabled;
    Object.assign(config, {sourceOperationsEnabled: true});
    const delay = monitorEventLoopDelay({resolution: 10});
    try {
      const sourceType = `fake-deep-${Date.now()}`;
      api.app.get(SourceRegistry).register(aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 100, refillPerMinute: 6000, costPerCall: 1}},
        operations: {read: defineSourceOperation({description: "Bounded deep native JSON measurement", effect: "read", inputSchema: z.json(), resultSchema: z.json(), requirements: {any_of: [{all: []}]}, execute: async (input, context) => (await context.read({method: "POST", url: `${provider.url}/content`, headers: {"content-type": "application/json"}, body: JSON.stringify(input)})).json()})},
      }));
      const own = await createTestAccount({api, google, schema, identity: {sub: "deep-owner", email: "deep@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "local-deep"});
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: '{"accessToken":"local-deep-token"}'});
      const direct = await access(await registered(), await owner("deep-owner"), "sources:execute");
      const values: (string | number)[] = Array(99_937).fill(0); values[0] = "";
      let native: unknown = {["__proto__"]: values};
      for (let index = 0; index < 61; index++) native = {level: native};
      values[0] = "x".repeat(16_777_216 - Buffer.byteLength(JSON.stringify({input: native})));
      const body = JSON.stringify({input: native});
      expect(Buffer.byteLength(body)).toBe(16_777_216);
      delay.enable(); await new Promise(resolve => setTimeout(resolve, 20));
      const cpu = process.cpuUsage(), usage = process.resourceUsage();
      const rssBefore = process.memoryUsage().rss, started = performance.now();
      const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/read`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body});
      expect(response.status, response.status === 200 ? undefined : await response.clone().text()).toBe(200);
      const text = await response.text();
      const consumed = process.cpuUsage(cpu);
      await new Promise(resolve => setTimeout(resolve, 20)); delay.disable();
      process.stdout.write(`source-operation-deep-measurement ${JSON.stringify({profile: "one same-process client/API/fake-provider, PostgreSQL/Redis loopback; no proxy", pid: process.pid, request_bytes: body.length, response_bytes: Buffer.byteLength(text), request_depth: 64, request_nodes: 100_000, wall_ms: Math.round(performance.now() - started), cpu_user_ms: consumed.user / 1000, cpu_system_ms: consumed.system / 1000, rss_before_bytes: rssBefore, rss_after_bytes: process.memoryUsage().rss, process_max_rss_kib_before: usage.maxRSS, process_max_rss_kib_after: process.resourceUsage().maxRSS, event_loop_max_ms: delay.max / 1e6, event_loop_p99_ms: delay.percentile(99) / 1e6})}\n`);
      let result = JSON.parse(text).result;
      for (let index = 0; index < 61; index++) result = result.level;
      expect(Object.hasOwn(result, "__proto__")).toBe(true);
      expect(result.__proto__).toHaveLength(99_937);
      expect(result.__proto__[0]).toBe(values[0]);
    } finally {
      delay.disable(); Object.assign(config, {sourceOperationsEnabled: saved});
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 60_000);

  it("fences distributed authorization and Connection leases across HTTP instances", async () => {
    let calls = 0;
    let held = true;
    let release!: () => void;
    let waiting = new Promise<void>(resolve => {release = resolve;});
    const server = createServer(async (_req, res) => {calls++; if (held) await waiting; res.setHeader("content-type", "application/json"); res.end('{}');});
    const provider = await listenOnEphemeralPort(server, "admission provider");
    const configs = [api, otherApi].map(a => a.app.get(ConfigService).config);
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true});
    try {
      const sourceType = `fake-leases-${Date.now()}`;
      const plugin = aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 10, refillPerMinute: 600, costPerCall: 1}},
        operations: {read: defineSourceOperation({description: "Read with leases", effect: "read", inputSchema: z.strictObject({steps: z.number().int().min(1).max(17)}), resultSchema: z.strictObject({}), requirements: {any_of: [{all: []}]}, execute: async (input, context) => {
          for (let i = 0; i < input.steps; i++) await context.read({method: "GET", url: `${provider.url}/resource`});
          return {};
        }})},
      });
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "lease-owner", email: "lease-owner@example.com"}});
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: `verified-${i}`}); ids.push(id);
        await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: '{"accessToken":"fake-lease-token"}'});
      }
      const app = await registered();
      const direct = await access(app, await owner("lease-owner"), "sources:execute");
      const invoke = (instance: TestApi, id = ids[0]!, steps = 1) => fetch(`${instance.baseUrl}/api/platform/source-connections/${id}/operations/read`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: JSON.stringify({input: {steps}})});
      const active = [invoke(api), invoke(otherApi)];
      await vi.waitFor(() => expect(calls).toBe(2));
      expect((await invoke(otherApi)).status).toBe(429);
      active.push(invoke(api, ids[1]), invoke(otherApi, ids[1]));
      await vi.waitFor(() => expect(calls).toBe(4));
      expect((await invoke(api, ids[2])).status).toBe(429);
      held = false; release();
      expect((await Promise.all(active)).map(r => r.status)).toEqual([200, 200, 200, 200]);
      expect((await invoke(api)).status).toBe(200);
      held = true; waiting = new Promise<void>(resolve => {release = resolve;});
      const fenced = invoke(api, ids[0], 2);
      await vi.waitFor(() => expect(calls).toBe(6));
      const queue = api.app.get(QueueService);
      const authorization = (await schema.query<{id: string}>("select id from application_authorizations where application_id=$1 and revoked_at is null", [app.client_id])).rows[0]!.id;
      await queue.client.del(`${queue.prefix}:source-op:authorization:${authorization}`);
      held = false; release();
      expect((await fenced).status).toBe(503);
      expect(calls).toBe(6);
      expect((await invoke(otherApi)).status).toBe(200);
      const before = calls;
      const capped = await invoke(api, ids[0], 17);
      expect(capped.status).toBe(503);
      expect(calls - before).toBe(16);
      for (const scenario of [
        {status: 409, change: () => schema.query("update connections set connected_at=$2 where id=$1", [ids[0], new Date(Date.now() + 1)]), restore: async () => {}},
        {status: 503, change: async () => {Object.assign(configs[0]!, {sourceOperationsEnabled: false});}, restore: async () => {Object.assign(configs[0]!, {sourceOperationsEnabled: true});}},
        {status: 401, change: () => schema.query("update platform_applications set disabled_at=now() where id=$1", [app.client_id]), restore: () => schema.query("update platform_applications set disabled_at=null where id=$1", [app.client_id])},
        {status: 409, change: async () => {for (const config of configs) Object.assign(config, {billingEnforcementEnabled: true}); await schema.query("update connections set tariff_paused=true where id=$1", [ids[0]]);}, restore: async () => {for (const config of configs) Object.assign(config, {billingEnforcementEnabled: false}); await schema.query("update connections set tariff_paused=false where id=$1", [ids[0]]);}},
      ]) {
        const previous = calls;
        held = true; waiting = new Promise<void>(resolve => {release = resolve;});
        const pending = invoke(api, ids[0], 2);
        await vi.waitFor(() => expect(calls).toBe(previous + 1));
        try {
          await scenario.change(); held = false; release();
          expect((await pending).status).toBe(scenario.status);
          expect(calls).toBe(previous + 1);
        } finally {held = false; release(); await scenario.restore();}
      }
      // Both Connection slots must be reusable after a paused invocation releases admission.
      const afterStops = calls;
      held = true; waiting = new Promise<void>(resolve => {release = resolve;});
      const recovered = [invoke(api), invoke(otherApi)];
      try {
        await vi.waitFor(() => expect(calls).toBe(afterStops + 2));
        held = false; release();
        expect((await Promise.all(recovered)).map(response => response.status)).toEqual([200, 200]);
      } finally {held = false; release();}
      const beforeBackendLoss = calls;
      queue.client.disconnect();
      try {
        expect((await invoke(api)).status).toBe(503);
        expect(calls).toBe(beforeBackendLoss);
      } finally {await queue.client.connect();}
      const beforeBudget = calls;
      await api.app.get<RequestBudget>(REQUEST_BUDGET).pause({quota: sourceType, providerAccountId: "verified-0"}, Date.now() + 10_000);
      const budgetStart = Date.now();
      expect((await invoke(otherApi)).status).toBe(503);
      expect(Date.now() - budgetStart).toBeGreaterThanOrEqual(4_900);
      expect(Date.now() - budgetStart).toBeLessThan(9_000);
      expect(calls).toBe(beforeBudget);
    } finally {
      held = false; release?.();
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: false});
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("bounds exchanges to thirty seconds, results to 32MiB, and never retries provider failures", async () => {
    let calls = 0;
    const server = createServer((req, res) => {
      calls++;
      if (req.url === "/slow") return;
      res.setHeader("content-type", "application/json");
      if (req.url === "/large") res.end(JSON.stringify({ok: true, text: "x".repeat(32 * 1024 * 1024)}));
      else if (req.url === "/utf8") res.end(Buffer.concat([Buffer.from('{"ok":true,"id":"'), Buffer.from([255]), Buffer.from('"}')]));
      else if (req.url === "/invalid") res.end('{"not_ok":true}');
      else {res.statusCode = 401; res.end('{"private":"do-not-log-provider-content"}');}
    });
    const provider = await listenOnEphemeralPort(server, "bounded Source provider");
    const config = api.app.get(ConfigService).config; Object.assign(config, {sourceOperationsEnabled: true});
    try {
      const sourceType = `fake-bounds-${Date.now()}`;
      api.app.get(SourceRegistry).register(aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 10, refillPerMinute: 600, costPerCall: 1}},
        operations: {read: defineSourceOperation({description: "Bounded fake read", effect: "read", inputSchema: z.strictObject({mode: z.enum(["large", "invalid", "refused", "slow", "utf8"])}), resultSchema: z.strictObject({ok: z.boolean(), id: z.string().optional()}), requirements: {any_of: [{all: []}]}, execute: async (input, context) => (await context.read({method: "GET", url: `${provider.url}/${input.mode}`})).json()})},
      }));
      const own = await createTestAccount({api, google, schema, identity: {sub: "bounded-owner", email: "bounded-owner@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified-bounds"});
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: '{"accessToken":"fake-bounds-token"}'});
      const app = await registered(); const direct = await access(app, await owner("bounded-owner"), "sources:execute");
      const invoke = (mode: string) => fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/read`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: JSON.stringify({input: {mode}})});
      const logged: string[] = [];
      const stdout = process.stdout.write.bind(process.stdout);
      const capture = vi.spyOn(process.stdout, "write").mockImplementation((...args: Parameters<typeof process.stdout.write>) => {logged.push(String(args[0])); return stdout(...args);});
      try {
        for (const mode of ["large", "invalid", "refused", "utf8"]) {
          const response = await invoke(mode);
          expect(response.status).toBe(503);
          expect(await response.json()).toEqual({error: "provider_unavailable", message: expect.any(String)});
        }
        const start = Date.now();
        const response = await invoke("slow");
        expect(response.status).toBe(503);
        expect(Date.now() - start).toBeGreaterThanOrEqual(29_900);
        expect(Date.now() - start).toBeLessThan(35_000);
        expect(calls).toBe(5);
        expect(logged.join("\n")).not.toMatch(/do-not-log-provider-content|fake-bounds-token/);
      } finally {capture.mockRestore();}
    } finally {
      Object.assign(config, {sourceOperationsEnabled: false});
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 40_000);

  it("ends the invocation at sixty seconds and releases admission even when a handler ignores cancellation", async () => {
    let providerCalls = 0; let release!: () => void;
    const held = new Promise<void>(resolve => {release = resolve;});
    const server = createServer((_req, res) => {providerCalls++; res.end('{}');});
    const provider = await listenOnEphemeralPort(server, "deadline provider");
    const config = api.app.get(ConfigService).config; Object.assign(config, {sourceOperationsEnabled: true});
    try {
      const sourceType = `fake-deadline-${Date.now()}`;
      api.app.get(SourceRegistry).register(aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 10, refillPerMinute: 600, costPerCall: 1}},
        operations: {read: defineSourceOperation({description: "Bounded invocation", effect: "read", inputSchema: z.strictObject({}), resultSchema: z.strictObject({}), requirements: {any_of: [{all: []}]}, execute: async (_input, context) => {
          await held;
          await context.read({method: "GET", url: `${provider.url}/never-after-deadline`});
          return {};
        }})},
      }));
      const own = await createTestAccount({api, google, schema, identity: {sub: "deadline-owner", email: "deadline-owner@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified-deadline"});
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: '{"accessToken":"fake-deadline-token"}'});
      const app = await registered(); const direct = await access(app, await owner("deadline-owner"), "sources:execute");
      const started = Date.now();
      const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/read`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: '{"input":{}}'});
      expect(response.status).toBe(503);
      expect(Date.now() - started).toBeGreaterThanOrEqual(59_900);
      expect(Date.now() - started).toBeLessThan(65_000);
      const queue = api.app.get(QueueService);
      await vi.waitFor(async () => expect(await queue.client.zcard(`${queue.prefix}:source-op:connection:${id}`)).toBe(0));
      release();
      expect(providerCalls).toBe(0);
    } finally {
      release?.(); Object.assign(config, {sourceOperationsEnabled: false});
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 70_000);

  it("reads production Google Docs through Platform HTTP with native tabs, projections and old read permissions", async () => {
    const requests: {method: string; url: string; authorization: string | undefined}[] = [];
    let result: unknown = {documentId: "Doc_001", title: "Native Doc", tabs: [{tabProperties: {tabId: "t.0"}, documentTab: {body: {content: [{paragraph: {elements: [{textRun: {content: "native\n", textStyle: {bold: true}}}]}}]}}}], body: null, nativeExtension: {myProperty: "one", my_property: "two"}};
    let status = 200;
    let beforeAnswer: (() => Promise<void>) | undefined;
    const server = createServer(async (req, res) => {
      requests.push({method: req.method!, url: req.url!, authorization: req.headers.authorization});
      await beforeAnswer?.();
      res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(result));
    });
    const provider = await listenOnEphemeralPort(server, "Google Docs provider");
    let proof: unknown = {isAppAuthorized: true};
    let afterProof: (() => Promise<void>) | undefined;
    const proofRequests: {url: string; authorization: string | undefined}[] = [];
    const driveServer = createServer(async (req, res) => {
      proofRequests.push({url: req.url!, authorization: req.headers.authorization});
      await afterProof?.();
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(proof));
    });
    const drive = await listenOnEphemeralPort(driveServer, "Drive app-file provider");
    const config = api.app.get(ConfigService).config;
    const saved = {sourceOperationsEnabled: config.sourceOperationsEnabled, googleSourceClientId: config.googleSourceClientId, googleSourceClientSecret: config.googleSourceClientSecret};
    const plugin = api.app.get(SourceRegistry).require("google_drive");
    const original = {...plugin};
    Object.assign(config, {sourceOperationsEnabled: true, googleSourceClientId: "docs-client", googleSourceClientSecret: "docs-secret"});
    Object.assign(plugin, defineGoogleDriveSource({driveApiBaseUrl: `${drive.url}/drive/v3`, sheetsApiBaseUrl: "https://sheets.googleapis.com/v4"}, undefined, `${provider.url}/v1`));
    try {
      const own = await createTestAccount({api, google, schema, identity: {sub: "docs-native", email: "docs-native@example.com"}});
      const connectionId = await aConnection(schema, own.scope, {sourceType: "google_drive", providerAccountId: "verified-google@example.com"});
      await api.app.get(CredentialStore).attach(own.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: "docs-client", secret: JSON.stringify({accessToken: "docs-read-token", refreshToken: "docs-refresh"})});
      await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, JSON.stringify(["https://www.googleapis.com/auth/drive.readonly"])]);
      const app = await registered();
      const direct = await access(app, await owner("docs-native"), "sources:execute");
      const route = `/api/platform/source-connections/${connectionId}/operations`;
      const catalog = () => fetch(`${api.baseUrl}${route}`, {headers: bearer(direct.token)});
      const invoke = (input: unknown) => fetch(`${api.baseUrl}${route}/documents.get`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: JSON.stringify({input})});
      const discovered = sourceOperationCatalogSchema.parse(await (await catalog()).json());
      expect(discovered.source_type).toBe("google_drive");
      const docs = discovered.operations.find(operation => operation.id === "documents.get")!;
      expect(docs).toMatchObject({availability: {state: "ready", settings_path: `/app/sources/${connectionId}`}});
      let references = 0;
      for (const nativeSchema of [docs.input_schema, docs.result_schema]) {
        const visit = (value: unknown): void => {
          if (!value || typeof value !== "object") return;
          for (const [key, child] of Object.entries(value)) {
            if (key !== "$ref") {visit(child); continue;}
            expect(child).toEqual(expect.stringMatching(/^#(?:\/|$)/));
            const ref = child as string;
            const resolved = ref === "#" ? nativeSchema : ref.slice(2).split("/").reduce<unknown>((node, part) =>
              node && typeof node === "object" ? (node as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined, nativeSchema);
            expect(resolved, ref).toBeDefined();
            references++;
          }
        };
        visit(nativeSchema);
      }
      expect(references).toBeGreaterThan(0);
      expect(requests).toHaveLength(0);
      const response = await invoke({document_id: "Doc_001"});
      expect(response.status, await response.clone().text()).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({source_type: "google_drive", operation_id: "documents.get", effect: "read", result_available: true, result});
      expect(requests).toEqual([{method: "GET", url: "/v1/documents/Doc_001?includeTabsContent=true", authorization: "Bearer docs-read-token"}]);
      result = {tabs: [{documentTab: {body: {content: []}}}]};
      const projection = await invoke({document_id: "Doc_001", query: {includeTabsContent: false, suggestionsViewMode: "PREVIEW_WITHOUT_SUGGESTIONS", fields: "tabs(documentTab/body),title"}});
      expect(projection.status, await projection.clone().text()).toBe(200);
      expect(await projection.json()).toMatchObject({result});
      expect(new URL(requests.at(-1)!.url, provider.url).searchParams.get("fields")).toBe("tabs(documentTab/body),title");
      expect(new URL(requests.at(-1)!.url, provider.url).searchParams.get("includeTabsContent")).toBe("false");
      for (const input of [{document_id: " Doc_001 "}, {document_id: 1}, {document_id: "../Doc_001"}, {document_id: "Doc_001", settings_path: "https://caller.invalid"}, {document_id: "Doc_001", query: {commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED"}}, {document_id: "Doc_001", query: {fields: "ю".repeat(4097)}}, {document_id: "Doc_001", query: {includeTabsContent: "true"}}]) expect((await invoke(input)).status).toBe(400);
      expect(requests).toHaveLength(2);
      for (const permission of ["documents", "documents.readonly"]) {
        await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, JSON.stringify([`https://www.googleapis.com/auth/${permission}`])]);
        expect((await invoke({document_id: "Doc_001"})).status).toBe(200);
      }
      for (const [scopes, state, reason] of [[[], "upgrade_required", "provider_permissions_missing"], [null, "unknown", "provider_permissions_unknown"]] as const) {
        await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, JSON.stringify(scopes)]);
        const descriptor = sourceOperationCatalogSchema.parse(await (await catalog()).json()).operations.find(operation => operation.id === "documents.get");
        expect(descriptor).toMatchObject({availability: {state, reason_code: reason, settings_path: `/app/sources/${connectionId}`}});
        expect((await invoke({document_id: "Doc_001"})).status).toBe(403);
      }
      expect(requests).toHaveLength(4);
      const setScopes = (scopes: string[]) => schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, JSON.stringify(scopes.map(value => `https://www.googleapis.com/auth/${value}`))]);
      await setScopes(["drive.file"]);
      for (proof of [false, {}, {isAppAuthorized: false}, {isAppAuthorized: "true"}]) {
        const refused = await invoke({document_id: "Doc_001", query: {fields: "title"}});
        expect(refused.status, await refused.clone().text()).toBe(403);
      }
      expect(requests).toHaveLength(4);
      proof = {isAppAuthorized: true};
      expect((await invoke({document_id: "Doc_001", query: {fields: "title"}})).status).toBe(200);
      expect(proofRequests.at(-1)).toEqual({url: "/drive/v3/files/Doc_001?fields=isAppAuthorized&supportsAllDrives=true", authorization: "Bearer docs-read-token"});
      expect(requests).toHaveLength(5);
      await schema.query("update credentials set oauth_client_id='another-client' where connection_id=$1", [connectionId]);
      expect((await invoke({document_id: "Doc_001"})).status).toBe(409);
      await schema.query("update credentials set oauth_client_id=null where connection_id=$1", [connectionId]);
      expect((await invoke({document_id: "Doc_001"})).status).toBe(409);
      expect(proofRequests).toHaveLength(5);
      await schema.query("update credentials set oauth_client_id='docs-client' where connection_id=$1", [connectionId]);
      afterProof = async () => {await setScopes([]);};
      expect((await invoke({document_id: "Doc_001"})).status).toBe(403);
      expect(requests).toHaveLength(5);
      afterProof = undefined;
      await setScopes(["drive.readonly", "drive.file"]);
      proof = {isAppAuthorized: false};
      expect((await invoke({document_id: "Doc_001"})).status).toBe(200);
      expect(proofRequests).toHaveLength(6);
      result = {title: "x".repeat(32 * 1024 * 1024)};
      const oversized = await invoke({document_id: "Doc_001"});
      expect(oversized.status).toBe(503);
      expect((await oversized.text()).length).toBeLessThan(1000);
      result = {tabs: [{documentTab: {body: {content: [{paragraph: {elements: [{textRun: {content: 3}}]}}]}}}]};
      expect((await invoke({document_id: "Doc_001"})).status).toBe(503);
      for (status of [401, 403]) {
        result = {error: {message: "private provider content", code: status}};
        const denied = await invoke({document_id: "Doc_001"});
        expect(denied.status).toBe(503);
        expect(await denied.text()).not.toContain("private provider content");
      }
      status = 200; result = {documentId: "Doc_001"};
      // A refused provider request never triggers token refresh or changes the attachment.
      expect((await schema.query("select state from connections where id=$1", [connectionId])).rows).toEqual([{state: "active"}]);
      const beforeRevocation = requests.length;
      beforeAnswer = async () => {await schema.query("update application_authorizations set revoked_at=now() where application_id=$1", [app.client_id]);};
      const revoked = await invoke({document_id: "Doc_001"});
      expect(revoked.status).toBe(401);
      expect(await revoked.text()).not.toContain("Doc_001");
      expect(requests).toHaveLength(beforeRevocation + 1);
      expect((await schema.query("select count(*)::int as count from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{count: 0}]);
    } finally {
      Object.assign(plugin, original); Object.assign(config, saved);
      await Promise.all([server, driveServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    }
  });

  it("reads native Calendar list/get/instances outside sync selection without publishing a cursor or warming the Vault", async () => {
    const seen: string[] = [];
    const page = {kind: "calendar#events", items: [{id: "series0", start: {dateTime: "2026-11-04T09:00:00", timeZone: "Europe/Moscow"}, recurrence: ["RRULE:FREQ=WEEKLY"], attendeesOmitted: true,
      attendees: [{email: "owner@example.com", self: true}], extendedProperties: {private: {myProperty: "a", my_property: "b"}},
      attachments: [{fileId: "attachment0", fileUrl: "https://example.com/data"}], conferenceData: {conferenceId: "meet"}}], nextPageToken: " page+/= ", nextSyncToken: "sync+/="};
    let answer: unknown = page;
    let status = 200;
    const server = createServer((req, res) => {expect(req.headers.authorization).toBe("Bearer calendar-test-token"); seen.push(req.url!); res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(answer));});
    const provider = await listenOnEphemeralPort(server, "Calendar direct provider");
    const config = api.app.get(ConfigService).config;
    const saved = {sourceOperationsEnabled: config.sourceOperationsEnabled, googleSourceClientId: config.googleSourceClientId, googleSourceClientSecret: config.googleSourceClientSecret};
    Object.assign(config, {sourceOperationsEnabled: true, googleSourceClientId: "calendar-test-client", googleSourceClientSecret: "calendar-test-secret"});
    try {
      const sourceType = "calendar-direct-test";
      const plugin = defineGoogleCalendarSource({calendarApiBaseUrl: provider.url});
      api.app.get(SourceRegistry).register({...plugin, sourceType, instructions: {...plugin.instructions!, directory: sourceType}});
      const own = await createTestAccount({api, google, schema, identity: {sub: "calendar-direct", email: "calendar-direct@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "calendar-direct@example.com", config: {selection: ["selected-only"]}});
      await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [id, JSON.stringify(["https://www.googleapis.com/auth/calendar.readonly"])]);
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "oauth2-refresh", oauthClientId: "calendar-test-client", secret: JSON.stringify({accessToken: "calendar-test-token", refreshToken: "unused"}), expiresAt: new Date(Date.now() + 3600_000)});
      const direct = await access(await registered(), await owner("calendar-direct"), "sources:execute");
      const invoke = (operation: string, input: object) => fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/${operation}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: JSON.stringify({input})});
      const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations/events.list`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json"}, body: JSON.stringify({input: {calendar_id: "outside/+@example.com", query: {pageToken: " input+/= ", timeMin: "2026-11-04T09:00:00+03:00", singleEvents: true, orderBy: "startTime", maxAttendees: 1, privateExtendedProperty: ["myProperty=a", "my_property=b"]}}})});
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({source_type: sourceType, operation_id: "events.list", result_available: true, result: page});
      expect(seen).toHaveLength(1);
      const url = new URL(seen[0]!, provider.url);
      expect(url.pathname).toBe("/calendars/outside%2F%2B%40example.com/events");
      expect(Object.fromEntries(url.searchParams)).toMatchObject({maxResults: "100", pageToken: " input+/= ", timeMin: "2026-11-04T09:00:00+03:00", singleEvents: "true", orderBy: "startTime", maxAttendees: "1"});
      expect(url.searchParams.getAll("privateExtendedProperty")).toEqual(["myProperty=a", "my_property=b"]);
      answer = page.items[0];
      const event = await invoke("events.get", {calendar_id: "primary", event_id: "series0"});
      expect(event.status, await event.clone().text()).toBe(200);
      expect(await event.json()).toMatchObject({operation_id: "events.get", result: page.items[0]});
      expect(seen.at(-1)).toBe("/calendars/primary/events/series0");
      answer = {kind: "calendar#events", items: [{id: "series0_20261104T060000Z", recurringEventId: "series0", originalStartTime: {dateTime: "2026-11-04T09:00:00+03:00"}, status: "cancelled"}], nextPageToken: " occurrence+/= "};
      for (const pageToken of [undefined, " occurrence+/= "]) {
        const instances = await invoke("events.instances", {calendar_id: "shared@example.com", event_id: "series0", query: {pageToken, maxResults: 1, originalStart: "2026-11-04T09:00:00+03:00", showDeleted: true, maxAttendees: 1}});
        expect(instances.status, await instances.clone().text()).toBe(200);
        expect(await instances.json()).toMatchObject({operation_id: "events.instances", result: answer});
        const occurrenceUrl = new URL(seen.at(-1)!, provider.url);
        expect(occurrenceUrl.pathname).toBe("/calendars/shared%40example.com/events/series0/instances");
        expect(occurrenceUrl.searchParams.get("pageToken")).toBe(pageToken ?? null);
        expect(occurrenceUrl.searchParams.get("originalStart")).toBe("2026-11-04T09:00:00+03:00");
      }
      expect(seen).toHaveLength(4);
      for (const [operation, input] of [
        ["events.list", {}], ["events.list", {calendar_id: ""}], ["events.list", {calendar_id: "."}],
        ["events.get", {calendar_id: "primary", iCalUID: "ical@example.com"}],
        ["events.get", {calendar_id: "primary", event_id: "series0", query: {iCalUID: "ical@example.com"}}],
        ["events.instances", {calendar_id: "primary"}],
        ...["events.list", "events.instances"].flatMap(operation => [
          {maxResults: 101}, {maxResults: 0}, {maxResults: "1"}, {pageToken: ""}, {maxAttendees: 101}, {maxAttendees: 0},
          {timeMin: "2026-11-04T09:00:00"}, {timeMin: "2026-02-30T09:00:00Z"},
          {timeMin: "2026-11-04T09:00:00+03:00", timeMax: "2026-11-04T05:59:59Z"},
        ].map(query => [operation, {calendar_id: "primary", ...(operation === "events.instances" ? {event_id: "series0"} : {}), query}])),
        ["events.list", {calendar_id: "primary", query: {orderBy: "startTime"}}],
        ...["iCalUID", "orderBy", "privateExtendedProperty", "q", "sharedExtendedProperty", "timeMin", "timeMax", "updatedMin", "showDeleted"].map(key => ["events.list", {calendar_id: "primary", query: {syncToken: "sync", [key]: key === "showDeleted" ? false : key.includes("Property") ? [] : key === "orderBy" ? "updated" : key.includes("Min") || key === "timeMax" ? "2026-11-04T00:00:00Z" : "value"}}]),
      ] as [string, object][]) {
        const invalid = await invoke(operation, input);
        expect(invalid.status, JSON.stringify(input)).toBe(400);
        expect(await invalid.json()).toMatchObject({error: "validation_failed"});
      }
      expect(seen).toHaveLength(4);
      answer = {id: "series0", start: {dateTime: "not-a-timestamp"}};
      const malformed = await invoke("events.get", {calendar_id: "primary", event_id: "series0"});
      expect(malformed.status).toBe(503);
      status = 410; answer = {error: {code: 410, message: "private-provider-error", errors: [{reason: "fullSyncRequired"}]}};
      const expired = await invoke("events.list", {calendar_id: "primary", query: {syncToken: "expired+/= "}});
      expect(expired.status).toBe(409);
      expect(await expired.json()).toEqual({error: "provider_sync_token_expired", message: expect.any(String)});
      expect(seen).toHaveLength(6);
      status = 200; answer = page.items[0];
      for (const scope of ["calendar.readonly", "calendar.events", "calendar.events.readonly"]) {
        await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [id, JSON.stringify([`https://www.googleapis.com/auth/${scope}`])]);
        const beforeDiscovery = seen.length;
        const discovery = await fetch(`${api.baseUrl}/api/platform/source-connections/${id}/operations`, {headers: bearer(direct.token)});
        const catalog = await discovery.json() as {operations: {id: string; effect: string; requirements: unknown; availability: {state: string}}[]};
        const reads = catalog.operations.filter(operation => operation.effect === "read");
        expect(reads.map(operation => operation.id)).toEqual(["events.get", "events.instances", "events.list"]);
        expect(reads.every(operation => operation.availability.state === "ready")).toBe(true);
        expect(reads[0]!.requirements).toEqual({any_of: ["calendar.readonly", "calendar.events", "calendar.events.readonly"].map(scope => ({all: [{kind: "oauth_scope", value: `https://www.googleapis.com/auth/${scope}`}]}))});
        expect(seen.length).toBe(beforeDiscovery);
        const allowed = await invoke("events.get", {calendar_id: "primary", event_id: "series0", query: {timeZone: "Europe/Moscow", maxAttendees: 1}});
        expect(allowed.status, await allowed.clone().text()).toBe(200);
        expect(seen.at(-1)).toBe("/calendars/primary/events/series0?timeZone=Europe%2FMoscow&maxAttendees=1");
      }
      await schema.query("update connections set granted_scopes='[]'::jsonb where id=$1", [id]);
      expect((await invoke("events.get", {calendar_id: "primary", event_id: "series0"})).status).toBe(403);
      expect(seen).toHaveLength(9);
      await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [id, JSON.stringify(["https://www.googleapis.com/auth/calendar.readonly"])]);
      answer = page;
      const lowercaseTime = await invoke("events.list", {calendar_id: "primary", query: {timeMin: "2026-11-04t09:00:00z", timeMax: "2026-11-04T10:00:00Z"}});
      expect(lowercaseTime.status, await lowercaseTime.clone().text()).toBe(200);
      expect(new URL(seen.at(-1)!, provider.url).searchParams.get("timeMin")).toBe("2026-11-04t09:00:00z");
      for (const badResult of [{kind: "calendar#events", items: [{iCalUID: "not-an-event-id"}]}, {kind: "calendar#events", items: Array.from({length: 101}, () => ({id: "series0"}))}, {kind: "calendar#events", items: [{id: "series0", attendees: [{self: "true"}]}]}, {kind: "calendar#events", items: [{id: "series0", start: {dateTime: "2026-11-04T09:00", timeZone: "Europe/Moscow"}}]}]) {
        answer = badResult;
        expect((await invoke("events.list", {calendar_id: "primary"})).status).toBe(503);
      }
      answer = {id: "series0", description: "x".repeat(32 * 1024 * 1024)};
      const oversized = await invoke("events.get", {calendar_id: "primary", event_id: "series0"});
      expect(oversized.status).toBe(503);
      expect(await oversized.json()).toEqual({error: "provider_unavailable", message: expect.any(String)});
      status = 403; answer = {error: {message: "private-provider-error"}};
      const denied = await invoke("events.get", {calendar_id: "primary", event_id: "series0"});
      expect(denied.status).toBe(503);
      expect(await denied.text()).not.toContain("private-provider-error");
      expect(seen).toHaveLength(16);
      expect((await schema.query("select cursor,config from connections where id=$1", [id])).rows).toEqual([{cursor: null, config: {selection: ["selected-only"]}}]);
      expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [id])).rows).toEqual([{n: 0}]);
      expect((await schema.query("select last_pulse_at from vaults where id=$1", [own.scope.vaultId])).rows).toEqual([{last_pulse_at: null}]);
    } finally {Object.assign(config, saved); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));}
  });

  it("executes a write once across instances and recovers metadata without a credential or gate", async () => {
    let calls = 0;
    const server = createServer(async (_req, res) => {calls++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({native_id: "private-result-id"}));});
    const provider = await listenOnEphemeralPort(server, "write provider");
    const configs = [api, otherApi].map(instance => instance.app.get(ConfigService).config);
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "11".repeat(32)});
    try {
      const sourceType = `fake-write-${Date.now()}`;
      const plugin = {...fixtureSource, sourceType, errorClassifier: classifyAsFatal, authKind: {kind: "apiKey" as const, header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 100, refillPerMinute: 600, costPerCall: 1}},
        operations: {"fixture.write": defineSourceOperation({description: "Write one fake command", effect: "write", inputSchema: z.strictObject({text: z.string()}), resultSchema: z.strictObject({native_id: z.string()}), requirements: {any_of: [{all: []}]},
          execute: async (input, context) => {
            const response = await context.mutate({method: "POST", url: `${provider.url}/write`, body: input.text}, evidence => evidence.status === 200 ? "succeeded" : "unknown");
            return {outcome: "succeeded" as const, result: response.json<{native_id: string}>()};
          },
        })}};
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "write-owner", email: "write-owner@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType});
      await schema.query("update connections set provider_account_id='fake-account' where id=$1", [id]);
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "fake-write-token"})});
      const app = await registered();
      const direct = await access(app, await owner("write-owner"), "sources:execute");
      const route = `/api/platform/source-connections/${id}/operations/fixture.write`;
      const invoke = (instance: TestApi, key: string | undefined, text = "private-native-content") => fetch(`${instance.baseUrl}${route}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json", ...(key ? {"idempotency-key": key} : {})}, body: JSON.stringify({input: {text}})});
      expect((await invoke(api, undefined)).status).toBe(400);
      Object.assign(configs[1]!, {sourceOperationsJournalKey: "33".repeat(32)});
      const firstRace = await Promise.all([invoke(api, "first-reservation"), invoke(otherApi, "first-reservation")]);
      expect(firstRace.map(response => response.status).sort()).toEqual([200, 503]);
      const acceptedJournalKey = (firstRace[0]!.status === 200 ? "11" : "33").repeat(32);
      for (const config of configs) Object.assign(config, {sourceOperationsJournalKey: acceptedJournalKey});

      const responses = await Promise.all([invoke(api, "private-raw-key"), invoke(otherApi, "private-raw-key")]);
      const bodies = await Promise.all(responses.map(response => response.json())) as {attempt_id: string; state: string; outcome?: string}[];
      expect(responses.map(response => response.status).sort()).toEqual(expect.arrayContaining([200]));
      expect(bodies[0]!.attempt_id).toBe(bodies[1]!.attempt_id);
      expect(calls).toBe(2);
      const mismatch = await invoke(otherApi, "private-raw-key", "changed-private-content");
      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toMatchObject({error: "idempotency_key_reused"});
      Object.assign(configs[1]!, {sourceOperationsJournalKey: acceptedJournalKey === "11".repeat(32) ? "33".repeat(32) : "11".repeat(32)});
      expect((await invoke(otherApi, "a-new-key-with-wrong-journal-key")).status).toBe(503);
      expect(calls).toBe(2);
      Object.assign(configs[1]!, {sourceOperationsJournalKey: undefined});
      expect((await invoke(otherApi, "a-new-key-with-lost-journal-key")).status).toBe(503);
      Object.assign(configs[1]!, {sourceOperationsJournalKey: acceptedJournalKey});
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: false});
      await schema.query("delete from credentials where connection_id=$1", [id]);
      await schema.query("update connections set state='needs_reconnect' where id=$1", [id]);
      const replay = await invoke(otherApi, "private-raw-key");
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({state: "completed", outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained", attempt_id: bodies[0]!.attempt_id});
      const status = await fetch(`${api.baseUrl}${route}/attempts/${bodies[0]!.attempt_id}`, {headers: bearer(direct.token)});
      expect(status.status).toBe(200);
      expect((await direct.browser.request(`${route}/attempts/${bodies[0]!.attempt_id}`)).status).toBe(401);
      expect(await status.json()).toMatchObject({outcome: "succeeded", result_available: false});
      const refreshed = await refresh(app, direct.refreshToken);
      const fresh = await refreshed.json() as {access_token: string};
      expect((await fetch(`${otherApi.baseUrl}${route}/attempts/${bodies[0]!.attempt_id}`, {headers: bearer(fresh.access_token)})).status).toBe(200);
      expect(calls).toBe(2);
      const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [id])).rows);
      for (const secret of ["private-native-content", "private-result-id", "private-raw-key", "fake-write-token"]) expect(journal).not.toContain(secret);
      await revoke(app, direct.token);
      expect((await fetch(`${api.baseUrl}${route}/attempts/${bodies[0]!.attempt_id}`, {headers: bearer(direct.token)})).status).toBe(401);
    } finally {
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: false, sourceOperationsJournalKey: undefined});
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  it("admits only one effectful exchange per command even when a handler repeats or overlaps mutate", async () => {
    let effects = 0;
    const server = createServer((_req, res) => {effects++; res.setHeader("content-type", "application/json"); res.end('{"native_id":"first-effect"}');});
    const provider = await listenOnEphemeralPort(server, "Single mutation provider");
    const configs = [api, otherApi].map(instance => instance.app.get(ConfigService).config);
    const saved = configs.map(config => ({sourceOperationsEnabled: config.sourceOperationsEnabled, sourceOperationsJournalKey: config.sourceOperationsJournalKey}));
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "77".repeat(32)});
    try {
      const sourceType = `fake-single-command-${Date.now()}`;
      const plugin = aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 20, refillPerMinute: 600, costPerCall: 1}},
        operations: {"document.write": defineSourceOperation({description: "One effectful command with a duplicate handler call", effect: "write", inputSchema: z.strictObject({parallel: z.boolean()}), resultSchema: z.strictObject({native_id: z.string()}), requirements: {any_of: [{all: []}]}, execute: async (input, context) => {
          const request = {method: "POST" as const, url: `${provider.url}/effect`};
          const first = context.mutate(request, response => response.status === 200 ? "succeeded" : undefined);
          if (!input.parallel) await first;
          // A broken handler must not obtain a second provider dispatch through this capability.
          try {await context.mutate(request, () => undefined);} catch {}
          return {outcome: "succeeded" as const, result: (await first).json<{native_id: string}>()};
        }})},
      });
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "single-command-owner", email: "single-command@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified"});
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "single-command-token"})});
      const direct = await access(await registered(), await owner("single-command-owner"), "sources:execute");
      const path = `/api/platform/source-connections/${id}/operations/document.write`;
      for (const [index, parallel] of [false, true].entries()) {
        const invoke = (instance: TestApi) => fetch(`${instance.baseUrl}${path}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json", "idempotency-key": `one-command-${parallel}`}, body: JSON.stringify({input: {parallel}})});
        const response = await invoke(api);
        expect(response.status, await response.clone().text()).toBe(200);
        const result = await response.json() as {attempt_id: string};
        expect(result).toMatchObject({outcome: "succeeded", result_available: true, result: {native_id: "first-effect"}});
        expect(effects).toBe(index+1);
        const metadata = {outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"};
        expect(await (await invoke(otherApi)).json()).toMatchObject(metadata);
        expect(await (await fetch(`${otherApi.baseUrl}${path}/attempts/${result.attempt_id}`, {headers: bearer(direct.token)})).json()).toMatchObject(metadata);
        expect(effects).toBe(index+1);
      }
    } finally {configs.forEach((config,index) => Object.assign(config,saved[index])); await new Promise<void>(resolve => server.close(() => resolve()));}
  });

  it("retains proven effects despite unusable bodies and never retries ambiguous or partial writes", async () => {
    const calls: string[] = [];
    const server = createServer(async (req, res) => {
      const scenario = req.url!.slice(1); calls.push(scenario);
      const status = scenario === "unknown" ? 503 : scenario === "conflict" ? 409 : scenario === "rejected" ? 422 : scenario.startsWith("partial") ? 207 : 200;
      res.statusCode = status; res.setHeader("content-type", "application/json");
      if (scenario === "oversized") res.setHeader("content-length", String(33 * 1024 * 1024));
      res.end(scenario === "lost-body" || scenario === "partial-lost-body" ? "{" : JSON.stringify({private_native_id: "never-retained"}));
    });
    const provider = await listenOnEphemeralPort(server, "outcome provider");
    const config = api.app.get(ConfigService).config;
    Object.assign(config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "22".repeat(32)});
    try {
      const sourceType = `fake-outcomes-${Date.now()}`;
      const inputSchema = z.strictObject({scenario: z.enum(["lost-body", "invalid-result", "oversized", "unknown", "partial", "partial-lost-body", "conflict", "rejected", "no-effect"])});
      api.app.get(SourceRegistry).register({...fixtureSource, sourceType, errorClassifier: classifyAsFatal,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 100, refillPerMinute: 600, costPerCall: 1}},
        operations: {"fixture.write": defineSourceOperation({description: "Fake outcomes", effect: "write", inputSchema, resultSchema: z.strictObject({value: z.string()}), requirements: {any_of: [{all: []}]}, execute: async (input, context) => {
          if (input.scenario === "no-effect") throw new Error("private error before any effect");
          const response = await context.mutate({method: "POST", url: `${provider.url}/${input.scenario}`}, evidence => evidence.status === 200 ? "succeeded" : evidence.status === 207 ? "partial" : evidence.status === 409 ? "conflict" : evidence.status === 422 ? "rejected" : undefined);
          return {outcome: input.scenario === "partial" ? "partial" as const : "succeeded" as const, result: response.json<{value: string}>()};
        }})},
      });
      const own = await createTestAccount({api, google, schema, identity: {sub: "outcome-owner", email: "outcome-owner@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType});
      await schema.query("update connections set provider_account_id='outcome-account' where id=$1", [id]);
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "outcome-token"})});
      const direct = await access(await registered(), await owner("outcome-owner"), "sources:execute");
      const route = `/api/platform/source-connections/${id}/operations/fixture.write`;
      for (const [scenario, outcome] of [["lost-body", "succeeded"], ["invalid-result", "succeeded"], ["oversized", "succeeded"], ["unknown", "unknown"], ["partial", "partial"], ["partial-lost-body", "partial"], ["conflict", "conflict"], ["rejected", "rejected"], ["no-effect", "rejected"]]) {
        const invoke = () => fetch(`${api.baseUrl}${route}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json", "idempotency-key": scenario!}, body: JSON.stringify({input: {scenario}})});
        const response = await invoke();
        expect(response.status, await response.clone().text()).toBe(200);
        const result = await response.json();
        expect(result).toMatchObject({state: "completed", outcome, result_available: false});
        if (outcome === "partial") expect(result).toMatchObject({failure: {details: {remainder: "unknown"}}});
        expect(JSON.stringify(result)).not.toContain("private");
        const replay = await invoke();
        expect(await replay.json()).toMatchObject({outcome, result_available: false, result_unavailable_reason: "not_retained"});
      }
      expect(calls).toEqual(["lost-body", "invalid-result", "oversized", "unknown", "partial", "partial-lost-body", "conflict", "rejected"]);
      const metadata = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [id])).rows);
      expect(metadata).not.toContain("never-retained");
      expect(metadata).not.toContain("private error");
    } finally {
      Object.assign(config, {sourceOperationsEnabled: false, sourceOperationsJournalKey: undefined});
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  it("refines only eligible in-flight partial evidence and fences terminal or foreign owners", async () => {
    const outcomes = z.enum(["succeeded", "partial", "unknown", "rejected", "conflict"]);
    const cases = [
      ["complete", "partial", "succeeded", "succeeded"],
      ["unknown", "partial", "unknown", "partial"],
      ["rejected", "partial", "rejected", "partial"],
      ["conflict", "partial", "conflict", "partial"],
      ["known-success", "succeeded", "unknown", "succeeded"],
      ["known-rejection", "rejected", "succeeded", "rejected"],
      ["known-conflict", "conflict", "succeeded", "conflict"],
      ["settled-partial", "partial", "succeeded", "partial"],
      ["foreign-owner", "partial", "succeeded", "partial"],
    ] as const;
    let calls = 0, reached!: () => void, release!: () => void;
    let held = Promise.resolve();
    let running: Promise<Response> | undefined;
    const server = createServer((req, res) => {
      calls++;
      const scenario = cases.find(([name]) => req.url === `/${name}`)!;
      res.setHeader("content-type", "application/json");
      res.setHeader("x-effect", scenario[1]);
      res.end(JSON.stringify({outcome: scenario[2]}));
    });
    const provider = await listenOnEphemeralPort(server, "Partial refinement provider");
    const configs = [api, otherApi].map(instance => instance.app.get(ConfigService).config);
    const saved = configs.map(config => ({sourceOperationsEnabled: config.sourceOperationsEnabled, sourceOperationsJournalKey: config.sourceOperationsJournalKey}));
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "19".repeat(32)});
    try {
      const sourceType = `fake-partial-refinement-${Date.now()}`;
      const plugin = aTestPlugin({sourceType,
        authKind: {kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 100, refillPerMinute: 6000, costPerCall: 1}},
        operations: {"fixture.write": defineSourceOperation({description: "Header effect followed by bounded completion evidence", effect: "write",
          inputSchema: z.strictObject({scenario: z.enum(cases.map(([name]) => name))}), resultSchema: z.strictObject({}), requirements: {any_of: [{all: []}]},
          execute: async (input, context) => {
            const response = await context.mutate({method: "POST", url: `${provider.url}/${input.scenario}`}, evidence => outcomes.parse(evidence.headers["x-effect"]));
            const proof = z.strictObject({outcome: outcomes}).parse(response.json());
            reached(); await held;
            return {outcome: proof.outcome, result: {}};
          },
        })},
      });
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "partial-refinement-owner", email: "partial-refinement@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType, providerAccountId: "verified-refinement-account"});
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "local-refinement-token"})});
      const direct = await access(await registered(), await owner("partial-refinement-owner"), "sources:execute");
      const route = `/api/platform/source-connections/${id}/operations/fixture.write`;
      for (const [index, [scenario, initial, _mapped, expected]] of cases.entries()) {
        const arrived = new Promise<void>(resolve => {reached = resolve;});
        held = new Promise<void>(resolve => {release = resolve;});
        const invoke = (instance: TestApi) => fetch(`${instance.baseUrl}${route}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json", "idempotency-key": scenario}, body: JSON.stringify({input: {scenario}})});
        running = invoke(api);
        await arrived;
        const attempt = (await schema.query<{id: string; state: string; outcome: string}>("select id,state,outcome from source_operation_attempts where connection_id=$1 order by created_at desc limit 1", [id])).rows[0]!;
        expect(attempt).toMatchObject({state: "dispatching", outcome: initial});
        if (scenario === "settled-partial") await schema.query("update source_operation_attempts set state='completed' where id=$1", [attempt.id]);
        if (scenario === "foreign-owner") await schema.query("update source_operation_attempts set owner='00000000-0000-4000-8000-000000000019' where id=$1", [attempt.id]);
        release();
        const response = await running;
        expect(response.status).toBe(scenario === "foreign-owner" ? 202 : 200);
        if (scenario === "foreign-owner") {
          expect(await response.json()).toMatchObject({state: "in_progress", attempt_id: attempt.id});
          expect((await schema.query("select outcome,reason_code from source_operation_attempts where id=$1", [attempt.id])).rows).toEqual([{outcome: "partial", reason_code: "operation_partial"}]);
          await schema.query("update source_operation_attempts set deadline=now()-interval '1 second' where id=$1", [attempt.id]);
        } else expect(await response.json()).toMatchObject({state: "completed", outcome: expected});
        const status = await fetch(`${otherApi.baseUrl}${route}/attempts/${attempt.id}`, {headers: bearer(direct.token)});
        expect(await status.json()).toMatchObject({state: "completed", outcome: expected, result_available: false, result_unavailable_reason: "not_retained"});
        expect(await (await invoke(otherApi)).json()).toMatchObject({state: "completed", outcome: expected, result_available: false, result_unavailable_reason: "not_retained"});
        const reason = expected === "succeeded" ? null : expected === "partial" ? "operation_partial" : expected === "rejected" ? "provider_rejected" : "provider_conflict";
        expect((await schema.query("select outcome,reason_code from source_operation_attempts where id=$1", [attempt.id])).rows).toEqual([{outcome: expected, reason_code: reason}]);
        expect(calls).toBe(index + 1);
      }
    } finally {
      release?.(); await running?.catch(() => {});
      configs.forEach((config, index) => Object.assign(config, saved[index]));
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it("fences expired reserved and dispatching workers, late evidence, deletion and bounded retention", async () => {
    let writes = 0;
    let arrived!: () => void;
    let release!: () => void;
    let wait = Promise.resolve();
    const server = createServer(async (req, res) => {
      if (req.method === "POST") writes++;
      arrived(); await wait;
      res.setHeader("content-type", "application/json"); res.end("{}");
    });
    const provider = await listenOnEphemeralPort(server, "fenced provider");
    const configs = [api, otherApi].map(instance => instance.app.get(ConfigService).config);
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "44".repeat(32)});
    try {
      const sourceType = `fake-fencing-${Date.now()}`;
      const plugin = {...fixtureSource, sourceType, errorClassifier: classifyAsFatal,
        authKind: {kind: "apiKey" as const, header: "authorization", scheme: "Bearer", apiHosts: [new URL(provider.url).host]},
        budget: {[new URL(provider.url).host]: {quota: sourceType, capacity: 100, refillPerMinute: 600, costPerCall: 1}},
        operations: {"fixture.write": defineSourceOperation({description: "Fenced fake command", effect: "write", inputSchema: z.strictObject({preflight: z.boolean()}), resultSchema: z.strictObject({}), requirements: {any_of: [{all: []}]}, execute: async (input, context) => {
          if (input.preflight) await context.read({method: "GET", url: `${provider.url}/preflight`});
          await context.mutate({method: "POST", url: `${provider.url}/effect`}, response => response.status === 200 ? "succeeded" : undefined);
          return {outcome: "succeeded" as const, result: {}};
        }})}};
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const own = await createTestAccount({api, google, schema, identity: {sub: "fencing-owner", email: "fencing-owner@example.com"}});
      const id = await aConnection(schema, own.scope, {sourceType});
      await schema.query("update connections set provider_account_id='fencing-account' where id=$1", [id]);
      await api.app.get(CredentialStore).attach(own.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "fencing-token"})});
      const direct = await access(await registered(), await owner("fencing-owner"), "sources:execute");
      const route = `/api/platform/source-connections/${id}/operations/fixture.write`;
      let lastAttempt = "";
      for (const scenario of ["reserved", "stale-owner", "dispatching", "deleted"]) {
        const reached = new Promise<void>(resolve => {arrived = resolve;});
        wait = new Promise<void>(resolve => {release = resolve;});
        const preflight = scenario === "reserved" || scenario === "stale-owner";
        const invoke = () => fetch(`${api.baseUrl}${route}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json", "idempotency-key": scenario}, body: JSON.stringify({input: {preflight}})});
        const running = invoke(); await reached;
        const attempt = (await schema.query<{id: string; state: string}>("select id,state from source_operation_attempts where connection_id=$1 order by created_at desc limit 1", [id])).rows[0]!;
        lastAttempt = attempt.id;
        expect(attempt.state).toBe(preflight ? "reserved" : "dispatching");
        if (scenario === "deleted") await schema.query("delete from source_operation_attempts where id=$1", [attempt.id]);
        else await schema.query(`update source_operation_attempts set deadline=now()-interval '1 second'${scenario === "stale-owner" ? ",owner='00000000-0000-4000-8000-000000000001'" : ""} where id=$1`, [attempt.id]);
        const statusUrl = `${otherApi.baseUrl}${route}/attempts/${attempt.id}`;
        const recovered = await fetch(statusUrl, {headers: bearer(direct.token)});
        expect(recovered.status).toBe(scenario === "deleted" ? 404 : 200);
        if (scenario !== "deleted") expect(await recovered.json()).toMatchObject({outcome: preflight ? "rejected" : "unknown", result_available: false});
        release(); await running;
        if (scenario === "dispatching") {
          const late = await fetch(statusUrl, {headers: bearer(direct.token)});
          expect(await late.json()).toMatchObject({outcome: "succeeded", result_available: false});
        } else if (scenario !== "deleted") expect(await (await invoke()).json()).toMatchObject({outcome: "rejected"});
        expect((await schema.query("select count(*)::int as count from source_operation_attempts where id=$1", [attempt.id])).rows[0]!.count).toBe(scenario === "deleted" ? 0 : 1);
      }
      expect(writes).toBe(2);
      expect((await fetch(`${api.baseUrl}${route}/attempts/${lastAttempt}`, {headers: bearer(direct.token)})).status).toBe(404);
      await schema.query("update source_operation_attempts set dedupe_expires_at=now()-interval '1 second' where connection_id=$1", [id]);
      await schema.query("insert into source_operation_attempts select (jsonb_populate_record(null::source_operation_attempts,to_jsonb(t)||jsonb_build_object('id',gen_random_uuid(),'key_hmac',md5(t.key_hmac||i)||md5(i||t.key_hmac)))).* from (select * from source_operation_attempts where connection_id=$1 limit 1) t cross join generate_series(1,501) i", [id]);
      const swept = await api.app.get(HousekeepingService).run("expired-source-operation-attempts", new Date());
      expect(swept.collected).toBe(500);
      expect((await api.app.get(HousekeepingService).run("expired-source-operation-attempts", new Date())).collected).toBe(4);
      expect((await schema.query("select count(*)::int as count from source_operation_attempts where connection_id=$1", [id])).rows[0]!.count).toBe(0);
    } finally {
      release?.();
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: false, sourceOperationsJournalKey: undefined});
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  it("recovers the same write after a real owner OAuth reconnect, Source disable and plan pause", async () => {
    const provider = await startFakeSourceProvider({clientId: "reconnect-client", clientSecret: "reconnect-secret"});
    const configs = [api, otherApi].map(instance => instance.app.get(ConfigService).config);
    const saved = configs.map(config => ({sourceOperationsEnabled: config.sourceOperationsEnabled, sourceOperationsJournalKey: config.sourceOperationsJournalKey, googleSourceClientId: config.googleSourceClientId, googleSourceClientSecret: config.googleSourceClientSecret, billingEnforcementEnabled: config.billingEnforcementEnabled}));
    for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "55".repeat(32), googleSourceClientId: "reconnect-client", googleSourceClientSecret: "reconnect-secret"});
    try {
      const sourceType = `fake-reconnect-${Date.now()}`;
      const plugin = anOauthSourcePlugin(provider, {sourceType, operations: {"fixture.write": defineSourceOperation({description: "Fake reconnect command", effect: "write", inputSchema: z.strictObject({text: z.string()}), resultSchema: z.strictObject({id: z.string()}), requirements: {any_of: [{all: []}]}, execute: async (input, context) => {
        const response = await context.mutate({method: "POST", url: `${provider.url}/operation-effect`, body: input.text}, evidence => evidence.status === 200 ? "succeeded" : undefined);
        return {outcome: "succeeded" as const, result: response.json<{id: string}>()};
      }})}});
      for (const instance of [api, otherApi]) instance.app.get(SourceRegistry).register(plugin);
      const browser = await owner("journal-reconnect-owner");
      const travel = async (response: Response) => {
        const {authorize_url} = await response.json() as {authorize_url: string};
        const authorized = await fetch(authorize_url, {redirect: "manual"});
        const callback = new URL(authorized.headers.get("location")!);
        const completed = await browser.request(`${callback.pathname}${callback.search}`);
        expect(completed.headers.get("location")).toContain("connect=ok");
      };
      const connecting = await browser.request("/api/dashboard/connections", "POST", {source_type: sourceType, config: {}});
      expect(connecting.status).toBe(201);
      const id = (await connecting.clone().json() as {connection_id: string}).connection_id;
      await travel(connecting);
      const app = await registered();
      const old = await access(app, browser, "connections:read");
      const direct = await access(app, browser, "sources:execute");
      const route = `/api/platform/source-connections/${id}/operations/fixture.write`;
      const invoke = (key: string, instance = api) => fetch(`${instance.baseUrl}${route}`, {method: "POST", headers: {...bearer(direct.token), "content-type": "application/json", "idempotency-key": key}, body: JSON.stringify({input: {text: "private-reconnect-input"}})});
      const first = await invoke("original");
      expect(first.status).toBe(200);
      const {attempt_id} = await first.json() as {attempt_id: string};
      const before = (await schema.query<{connected_at: Date}>("select connected_at from connections where id=$1", [id])).rows[0]!.connected_at;
      const reconnect = await browser.request(`/api/dashboard/connections/${id}/reauthorize`, "POST", {});
      expect(reconnect.status).toBe(200);
      await travel(reconnect);
      expect((await schema.query<{connected_at: Date}>("select connected_at from connections where id=$1", [id])).rows[0]!.connected_at.getTime()).toBeGreaterThan(before.getTime());
      expect(await (await invoke("original", otherApi)).json()).toMatchObject({outcome: "succeeded", result_available: false, attempt_id});
      expect(provider.effects()).toBe(1);
      expect((await invoke("new-after-reconnect", otherApi)).status).toBe(200);
      expect(provider.effects()).toBe(2);
      expect((await fetch(`${api.baseUrl}${route}`, {method: "POST", headers: {...bearer(old.token), "content-type": "application/json"}, body: JSON.stringify({input: {text: "blocked"}})})).status).toBe(403);
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: false});
      expect((await invoke("new-gate-off", otherApi)).status).toBe(503);
      expect(await (await invoke("original", otherApi)).json()).toMatchObject({attempt_id, outcome: "succeeded", result_available: false});
      const blocked = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${id}/operations`, {headers: bearer(direct.token)});
      expect(await blocked.json()).toMatchObject({operations: [{availability: {state: "blocked", reason_code: "source_operations_disabled"}}]});
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: true, billingEnforcementEnabled: true});
      await schema.query("update connections set tariff_paused=true where id=$1", [id]);
      expect((await invoke("new-plan-pause", otherApi)).status).toBe(409);
      expect(await (await invoke("original", otherApi)).json()).toMatchObject({outcome: "succeeded", result_available: false});
      await schema.query("update connections set tariff_paused=false where id=$1", [id]);
      for (const instance of [api, otherApi]) instance.app.get(SourceCatalog).switchOffExperimental(sourceType);
      expect((await invoke("new-source-disabled", otherApi)).status).toBe(409);
      expect(await (await invoke("original", otherApi)).json()).toMatchObject({attempt_id, outcome: "succeeded", result_available: false});
      const recovered = await fetch(`${otherApi.baseUrl}${route}/attempts/${attempt_id}`, {headers: bearer(direct.token)});
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get("cache-control")).toBe("no-store");
      const status = (attempt: string) => fetch(`${otherApi.baseUrl}${route}/attempts/${attempt}`, {headers: bearer(direct.token)});
      expect((await status("00000000-0000-4000-8000-000000000001")).status).toBe(404);
      await schema.query("update source_operation_attempts set dedupe_expires_at=now()-interval '1 second' where id=$1", [attempt_id]);
      expect((await status(attempt_id)).status).toBe(404);
      for (const config of configs) Object.assign(config, {sourceOperationsEnabled: false});
      expect((await invoke("original", otherApi)).status).toBe(503);
      await schema.query("delete from source_operation_attempts where id=$1", [attempt_id]);
      expect((await status(attempt_id)).status).toBe(404);
      expect(provider.effects()).toBe(2);
      await revoke(app, direct.token);
      expect((await fetch(`${api.baseUrl}${route}/attempts/${attempt_id}`, {headers: bearer(direct.token)})).status).toBe(401);
      expect((await invoke("original", otherApi)).status).toBe(401);
    } finally {configs.forEach((config, index) => Object.assign(config, saved[index])); await provider.close();}
  });

  // The repository the operator CLI runs, in-process: a spawned CLI costs ~0.5 s and this is the fixture of ~80 tests;
  // the CLI itself is covered by the tests that name it.
  async function registered(name = "Example application") {
    return schema.db.transaction(async tx => {
      const apps = new ApplicationsRepository(tx);
      const app = await apps.create(name);
      await apps.addCallback(app.client_id, "https://client.example/callback");
      return app;
    });
  }
  it("starts logged out, validates interaction cookies before fixed consent, then requires an owner decision", async () => {
    const app = await registered();
    const {params} = authorizationParams(app);
    const started = await fetch(`${api.baseUrl}/api/oauth/authorize?${params}`, {redirect: "manual"});
    expect(started.status, await started.clone().text()).toBe(303);
    const cookies = started.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const path = new URL(started.headers.get("location")!, api.baseUrl).pathname;
    const landing = await fetch(`${api.baseUrl}${path}`, {redirect: "manual", headers: {cookie: cookies}});
    expect(landing.status, await landing.clone().text()).toBe(303);
    expect(landing.headers.get("location")).toBe(`/app/authorize/${path.split("/").at(-1)}`);
    expect((await fetch(`${api.baseUrl}${path}`, {redirect: "manual"})).status).toBe(400);
    expect((await fetch(`${api.baseUrl}${path}/details`, {headers: {cookie: cookies}})).status).toBe(401);
    const browser = await owner("logged-out-owner");
    for (const cookie of started.headers.getSetCookie()) {
      const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); browser.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    expect((await browser.request(`${path}/details`)).status).toBe(200);
    const switched = await owner("switched-after-login");
    for (const [key, value] of browser.cookies) if (key.startsWith("moat8_oauth")) switched.cookies.set(key, value);
    expect((await switched.request(`${path}/details`)).status).toBe(403);
    expect((await schema.query("select * from application_authorizations")).rows).toHaveLength(0);
    const decision = await browser.request(`${path}/decision`, "POST", {approve: true});
    expect(decision.status, await decision.clone().text()).toBe(200);
  });
  async function owner(sub = "owner", server = api) {
    const signed = await signInThroughGoogle({api: server, google, identity: {sub, email: `${sub}@example.com`}});
    const vault = await sessionVaultOf(server, signed.sessionCookie!);
    const cookies = new Map([[api.cookies.session, signed.sessionCookie!], [api.cookies.csrf, signed.csrfCookie!]]);
    return {
      cookies,
      async request(path: string, method = "GET", body?: object, extra: Record<string, string> = {}) {
        const response = await fetch(`${server.baseUrl}${path}`, {method, redirect: "manual", headers: {
          cookie: [...cookies].map(([k,v]) => `${k}=${v}`).join("; "),
          ...(["POST", "PUT"].includes(method) ? {origin: api.publicOrigin, "x-moat8-vault": vault, "x-moat8-csrf": cookies.get(api.cookies.csrf)!, "content-type": "application/json"} : {}), ...extra,
        }, ...(body ? {body: JSON.stringify(body)} : {})});
        for (const cookie of response.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0,at), pair.slice(at+1));}
        return response;
      },
    };
  }
  function authorizationParams(app: {client_id: string}, scope = "connections:read", redirectUri = "https://client.example/callback") {
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({client_id: app.client_id, redirect_uri: redirectUri, response_type: "code", scope, state: "external-session-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    return {verifier, params};
  }
  async function pending(app: {client_id: string}, browser: Awaited<ReturnType<typeof owner>>, scope = "connections:read", redirectUri = "https://client.example/callback") {
    const {verifier, params} = authorizationParams(app, scope, redirectUri);
    const start = await browser.request(`/api/oauth/authorize?${params}`);
    expect(start.status, await start.clone().text()).toBe(303);
    const path = new URL(start.headers.get("location")!, api.baseUrl).pathname;
    return {browser, path, verifier, redirectUri};
  }
  async function codeFor(app: {client_id: string}, browser?: Awaited<ReturnType<typeof owner>>, scope?: string, redirectUri?: string) {
    const flow = await pending(app, browser ?? await owner(), scope, redirectUri);
    const decision = await flow.browser.request(`${flow.path}/decision`, "POST", {approve: true});
    expect(decision.status, await decision.clone().text()).toBe(200);
    const {redirect_to} = await decision.json() as {redirect_to: string};
    const resumed = await flow.browser.request(new URL(redirect_to, api.baseUrl).pathname);
    expect(resumed.status, await resumed.clone().text()).toBe(303);
    const callback = new URL(resumed.headers.get("location")!, api.baseUrl);
    const code = callback.searchParams.get("code");
    expect(code, callback.toString()).toBeTruthy();
    return {...flow, code: code!};
  }
  function exchange(app: {client_id: string; client_secret: string}, flow: {code: string; verifier: string; redirectUri?: string}, overrides: Record<string, string> = {}, endpoint = api.baseUrl) {
    return fetch(`${endpoint}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "authorization_code", code: flow.code, redirect_uri: flow.redirectUri ?? "https://client.example/callback", code_verifier: flow.verifier, ...overrides})});
  }
  async function access(app: {client_id: string; client_secret: string}, browser?: Awaited<ReturnType<typeof owner>>, scope?: string) {
    const flow = await codeFor(app, browser, scope);
    const response = await exchange(app, flow);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json() as {access_token: string; refresh_token: string};
    return {...flow, token: body.access_token, refreshToken: body.refresh_token};
  }
  const bearer = (token: string) => ({authorization: `Bearer ${token}`});
  it("rotates only the secret digest through the CLI and preserves credentials and Devices across instances", async () => {
    const app = await registered();
    const result = await access(app, undefined, "connections:read devices:create");
    const device = await applicationDevice(result.token);
    const second = await access(app, await owner("rotation-second", otherApi), "connections:read devices:create");
    const secondDevice = await applicationDevice(second.token);
    const flow = await codeFor(app, result.browser);
    const oldHash = (await schema.query<{secret_hash: string}>("select secret_hash from platform_applications where id = $1", [app.client_id])).rows[0]!.secret_hash;
    const rotated = await command("rotate-secret", "--client", app.client_id);
    expect(rotated).toEqual({client_id: app.client_id, client_secret: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)});
    expect(rotated.client_secret).not.toBe(app.client_secret);
    const newHash = (await schema.query<{secret_hash: string}>("select secret_hash from platform_applications where id = $1", [app.client_id])).rows[0]!.secret_hash;
    expect(newHash).not.toBe(oldHash);
    for (const endpoint of [api.baseUrl, otherApi.baseUrl]) {
      for (const secret of [app.client_secret, oldHash, newHash]) {
        const denied = {...app, client_secret: secret};
        expect((await exchange(denied, flow, {}, endpoint)).status).toBe(401);
        expect((await refresh(denied, result.refreshToken, endpoint)).status).toBe(401);
        expect((await revoke(denied, result.token, endpoint)).status).toBe(401);
      }
      expect((await fetch(`${endpoint}/api/platform/connections`, {headers: bearer(result.token)})).status).toBe(200);
    }
    expect((await deviceRead(device.access_token)).status).toBe(200);
    expect((await deviceRead(secondDevice.access_token)).status).toBe(200);
    expect((await resource(second.token)).status).toBe(200);
    expect((await refresh(rotated, second.refreshToken)).status).toBe(200);
    expect((await exchange(rotated, flow, {}, otherApi.baseUrl)).status).toBe(200);
    expect((await refresh(rotated, result.refreshToken, otherApi.baseUrl)).status).toBe(200);
    const snapshot = JSON.stringify((await schema.query("select * from platform_applications")).rows);
    for (const secret of [app.client_secret, rotated.client_secret]) expect(snapshot).not.toContain(secret);
    const cipher = new AesGcmCredentialCipher("test-credential-encryption-key-that-is-long-enough");
    for (const row of (await schema.query<{model: string; id_hash: string; payload_encrypted: Buffer}>("select * from oauth_provider_state")).rows) {
      const plain = await cipher.decrypt(row.payload_encrypted, {purpose: "oauth-provider-state", model: row.model, idHash: row.id_hash});
      for (const secret of [app.client_secret, rotated.client_secret]) expect(plain).not.toContain(secret);
    }
    expect((await revoke(rotated, result.token, otherApi.baseUrl)).status).toBe(200);
    expect((await deviceRead(device.access_token)).status).toBe(401);
  });
  it("disables every Vault through the CLI while preserving other apps, Standard Devices and Sessions", async () => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "standard", email: "standard@example.com"}});
    const app = await registered(); const unrelatedApp = await registered("Other application");
    const first = await access(app, await owner("first"), "connections:read devices:create");
    const second = await access(app, await owner("second", otherApi), "connections:read devices:create");
    const unrelated = await access(unrelatedApp, first.browser, "connections:read devices:create");
    const unaffectedDevice = await applicationDevice(unrelated.token);
    const firstDevice = await applicationDevice(first.token); const secondDevice = await applicationDevice(second.token);
    const codes = [await (await applicationCode(first.token)).json(), await (await applicationCode(second.token)).json()] as {code: string}[];
    const flow = await codeFor(app, first.browser);
    const approval = await pending(app, second.browser);
    const anonymous = await fetch(`${api.baseUrl}/api/oauth/authorize?${authorizationParams(app).params}`, {redirect: "manual"});
    expect(anonymous.status).toBe(303);
    const spent = first.refreshToken;
    expect((await refresh(app, spent)).status).toBe(200);
    const disabled = await command("disable", "--client", app.client_id);
    expect(disabled).toEqual({client_id: app.client_id, disabled: true});
    const shown = await command("show", "--client", app.client_id);
    expect(shown).toMatchObject({disabled_at: expect.any(String)});
    expect(await command("disable", "--client", app.client_id)).toEqual(disabled);
    expect(await command("show", "--client", app.client_id)).toEqual(shown);
    for (const endpoint of [api.baseUrl, otherApi.baseUrl]) {
      expect((await exchange(app, flow, {}, endpoint)).status).toBe(401);
      expect((await refresh(app, second.refreshToken, endpoint)).status).toBe(401);
      for (const token of [first.token, second.token]) {
        expect((await fetch(`${endpoint}/api/platform/connections`, {headers: bearer(token)})).status).toBe(401);
        expect((await applicationCode(token, {}, endpoint)).status).toBe(401);
      }
      for (const code of codes) expect((await redeemApplicationCode(code.code, endpoint)).status).toBe(401);
    }
    expect((await approval.browser.request(`${approval.path}/decision`, "POST", {approve: true})).status).toBe(400);
    const started = await first.browser.request(`/api/oauth/authorize?${authorizationParams(app).params}`);
    expect(started.status).toBe(400); expect(started.headers.get("location")).toBeNull();
    for (const device of [firstDevice, secondDevice]) expect((await deviceRead(device.access_token)).status).toBe(401);
    expect((await resource(unrelated.token)).status).toBe(200);
    expect((await deviceRead(unaffectedDevice.access_token)).status).toBe(200);
    expect((await standard.client.get("/api/device/manifest")).status).toBe(200);
    for (const browser of [first.browser, second.browser]) expect((await browser.request("/api/dashboard/account")).status).toBe(200);
    const history = await first.browser.request("/api/dashboard/devices");
    expect(JSON.stringify(await history.json())).toContain(app.client_id);
    expect((await schema.query("select * from application_authorizations where application_id = $1 and revoked_at is null", [app.client_id])).rows).toHaveLength(0);
    const remaining = (await schema.query<{model: string; consumed_at: Date | null}>("select * from oauth_provider_state where application_id = $1", [app.client_id])).rows;
    expect(remaining.length).toBeGreaterThan(0);
    for (const row of remaining) {expect(row.model).toBe("RefreshToken"); expect(row.consumed_at).not.toBeNull();}
    await expect(operator("rotate-secret", "--client", app.client_id)).rejects.toMatchObject({code: 1, stdout: "", stderr: "apps: application is disabled\n"});
  });
  it.each([false, true])("keeps global denial committed after cleanup failure and retries without false success (deferred=%s)", async (deferred) => {
    const app = await registered(); const result = await access(app, undefined, "connections:read devices:create");
    const device = await applicationDevice(result.token);
    const code = await (await applicationCode(result.token)).json() as {code: string};
    const flow = await codeFor(app, result.browser);
    const approval = await pending(app, result.browser);
    await schema.query(`create function fail_disable_cleanup() returns trigger language plpgsql as $$ begin raise exception 'DO_NOT_ECHO'; end $$`);
    await schema.query(`create ${deferred ? "constraint " : ""}trigger fail_disable_cleanup after update on devices ${deferred ? "deferrable initially deferred " : ""}for each row execute function fail_disable_cleanup()`);
    try {
      await expect(operator("disable", "--client", app.client_id)).rejects.toMatchObject({code: 1, stdout: "", stderr: "apps: operation failed; no credential was logged\n"});
      expect(await command("show", "--client", app.client_id)).toMatchObject({disabled_at: expect.any(String)});
      expect((await resource(result.token)).status).toBe(401);
      expect((await deviceRead(device.access_token)).status).toBe(401);
      expect((await redeemApplicationCode(code.code)).status).toBe(401);
      expect((await applicationCode(result.token)).status).toBe(401);
      expect((await refresh(app, result.refreshToken, otherApi.baseUrl)).status).toBe(401);
      expect((await exchange(app, flow, {}, otherApi.baseUrl)).status).toBe(401);
      expect((await approval.browser.request(`${approval.path}/decision`, "POST", {approve: true})).status).toBe(400);
      expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(1);
      expect(await (await result.browser.request("/api/dashboard/apps")).json()).toEqual({apps: []});
    } finally {
      await schema.query("drop trigger fail_disable_cleanup on devices"); await schema.query("drop function fail_disable_cleanup()");
    }
    expect(await command("disable", "--client", app.client_id)).toEqual({client_id: app.client_id, disabled: true});
    expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(0);
    expect((await schema.query("select * from devices where kind = 'application' and revoked_at is null")).rows).toHaveLength(0);
    expect((await schema.query("select * from setup_codes where kind = 'application' and redeemed_at is null and cancelled_at is null")).rows).toHaveLength(0);
    expect((await resource(result.token)).status).toBe(401);
  });
  it.each(["rotate-secret", "disable"])("serializes HTTP credential, consent and enrollment requests behind CLI %s commit", async (operation) => {
    const app = await registered(); const result = await access(app, undefined, "connections:read devices:create");
    const flow = await codeFor(app, result.browser);
    const approval = await pending(app, await owner("pending", otherApi));
    const code = await (await applicationCode(result.token)).json() as {code: string};
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), maxConnections: 1});
    const gate = await handle.pool.connect(); await gate.query("select pg_advisory_lock(8912298)");
    await schema.query(`create function gate_application_change() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(8912298); return NEW; end $$`);
    await schema.query(`create constraint trigger gate_application_change after update on platform_applications deferrable initially deferred for each row execute function gate_application_change()`);
    let printed = false;
    const changed = command(operation, "--client", app.client_id).then(result => {printed = true; return result;});
    let requests: Promise<Response>[] = [];
    try {
      await expect.poll(async () => (await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype = 'advisory' and objid = 8912298 and not granted")).rows[0]!.n).toBe("1");
      expect(printed).toBe(false);
      requests = [exchange(app, flow, {}, otherApi.baseUrl), refresh(app, result.refreshToken),
        approval.browser.request(`${approval.path}/decision`, "POST", {approve: true}), redeemApplicationCode(code.code, otherApi.baseUrl)];
      await expect.poll(async () => Number((await schema.query<{n: string}>("select count(*) as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%platform_applications%' and query not like '%pg_stat_activity%'")).rows[0]!.n)).toBeGreaterThanOrEqual(4);
      await gate.query("select pg_advisory_unlock(8912298)");
      const updated = await changed;
      const responses = await Promise.all(requests);
      expect(responses.map(response => response.status)).toEqual(operation === "disable" ? [401, 401, 400, 401] : [401, 401, 200, 200]);
      if (operation === "rotate-secret") {
        expect((await exchange(updated, flow, {}, otherApi.baseUrl)).status).toBe(200);
        expect((await refresh(updated, result.refreshToken, otherApi.baseUrl)).status).toBe(200);
        expect((await resource(result.token)).status).toBe(200);
        const enrolled = await responses[3]!.json() as {access_token: string};
        expect((await deviceRead(enrolled.access_token)).status).toBe(200);
      } else {
        expect((await resource(result.token)).status).toBe(401);
        expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(0);
        expect((await schema.query("select * from devices where kind = 'application' and revoked_at is null")).rows).toHaveLength(0);
      }
    } finally {
      await gate.query("select pg_advisory_unlock(8912298)"); gate.release(); await handle.close();
      await changed; await Promise.all(requests);
      await schema.query("drop trigger gate_application_change on platform_applications"); await schema.query("drop function gate_application_change()");
    }
  });
  it.each(["rotate-secret", "disable"])("prints no success and preserves the registration when %s cannot commit", async (operation) => {
    const app = await registered(); const result = await access(app);
    const before = (await schema.query("select * from platform_applications where id = $1", [app.client_id])).rows;
    await schema.query(`create function fail_application_change() returns trigger language plpgsql as $$ begin raise exception 'DO_NOT_ECHO'; end $$`);
    await schema.query(`create constraint trigger fail_application_change after update on platform_applications deferrable initially deferred for each row execute function fail_application_change()`);
    try {
      await expect(operator(operation, "--client", app.client_id)).rejects.toMatchObject({code: 1, stdout: "", stderr: "apps: operation failed; no credential was logged\n"});
      expect((await schema.query("select * from platform_applications where id = $1", [app.client_id])).rows).toEqual(before);
      expect((await resource(result.token)).status).toBe(200);
      expect((await refresh(app, result.refreshToken, otherApi.baseUrl)).status).toBe(200);
    } finally {
      await schema.query("drop trigger fail_application_change on platform_applications"); await schema.query("drop function fail_application_change()");
    }
  });
  it("renames current consent across API instances while preserving client credentials and established access", async () => {
    const app = await registered("Original application");
    const existing = await access(app);
    const flow = await pending(app, await owner("rename", otherApi));
    const before = await command("show", "--client", app.client_id);
    const renamed = await command("rename", "--client", app.client_id, "--name", "  Renamed application  ");
    expect(renamed).toMatchObject({...before, name: "Renamed application", updated_at: expect.any(String)});
    expect(await command("show", "--client", app.client_id)).toEqual(renamed);
    expect(await (await flow.browser.request(`${flow.path}/details`)).json()).toMatchObject({application: {client_id: app.client_id, name: "Renamed application"}});
    expect((await fetch(`${otherApi.baseUrl}/api/platform/connections`, {headers: bearer(existing.token)})).status).toBe(200);
    expect((await exchange(app, await codeFor(app), {}, otherApi.baseUrl)).status).toBe(200);
  });
  it("removes exact callbacks across instances, invalidates pending approval/codes and preserves established access after the last removal", async () => {
    const app = await registered();
    const remaining = "https://client.example/other?environment=two";
    await command("callbacks", "add", "--client", app.client_id, "--url", remaining);
    const established = await access(app);
    const approval = await pending(app, established.browser);
    const issued = await codeFor(app, await owner("issued", otherApi));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await command("callbacks", "remove", "--client", app.client_id, "--url", "https://client.example/callback")).toEqual({client_id: app.client_id, callbacks: [remaining]});
    }
    expect((await approval.browser.request(`${approval.path}/details`)).status).toBe(400);
    expect((await approval.browser.request(`${approval.path}/decision`, "POST", {approve: true})).status).toBe(400);
    for (const endpoint of [api.baseUrl, otherApi.baseUrl]) {
      const response = await exchange(app, issued, {}, endpoint);
      expect(response.status).toBe(400); expect(await response.json()).toMatchObject({error: "invalid_grant"});
    }
    const otherFlow = await codeFor(app, await owner("remaining", otherApi), undefined, remaining);
    const otherToken = await exchange(app, otherFlow);
    expect(otherToken.status).toBe(200);
    const {access_token} = await otherToken.json() as {access_token: string};
    expect(await command("callbacks", "remove", "--client", app.client_id, "--url", remaining)).toEqual({client_id: app.client_id, callbacks: []});
    expect(await command("show", "--client", app.client_id)).toMatchObject({client_id: app.client_id, callbacks: [], disabled_at: null});
    for (const endpoint of [api.baseUrl, otherApi.baseUrl]) {
      for (const token of [established.token, access_token]) {
        expect((await fetch(`${endpoint}/api/platform/connections`, {headers: bearer(token)})).status).toBe(200);
      }
    }
    const {params} = authorizationParams(app, "connections:read", remaining);
    const refused = await established.browser.request(`/api/oauth/authorize?${params}`);
    expect(refused.status).toBe(400); expect(refused.headers.get("location")).toBeNull();
  });
  it("matches callbacks as registered strings without prefix or URL normalization", async () => {
    const app = await registered(); const browser = await owner();
    for (const callback of ["https://client.example/callback/extra", "https://client.example/callback/", "https://client.example/callback?extra=1", "https://CLIENT.example/callback", "https://client.example:443/callback", "https://client.example/%63allback"]) {
      const {params} = authorizationParams(app, "connections:read", callback);
      const response = await browser.request(`/api/oauth/authorize?${params}`);
      expect(response.status, callback).toBe(400); expect(response.headers.get("location")).toBeNull();
    }
    expect((await exchange(app, await codeFor(app, browser))).status).toBe(200);
  });
  it("does not revive cancelled approvals or codes after a callback is re-added and preserves other callback pending flows", async () => {
    const app = await registered();
    const otherCallback = "https://client.example/other";
    await command("callbacks", "add", "--client", app.client_id, "--url", otherCallback);
    const oldApproval = await pending(app, await owner("old-approval", otherApi));
    const oldCode = await codeFor(app, await owner("old-code"));
    const otherApproval = await pending(app, await owner("other-approval", otherApi), undefined, otherCallback);
    const otherCode = await codeFor(app, await owner("other-code"), undefined, otherCallback);
    await command("callbacks", "remove", "--client", app.client_id, "--url", "https://client.example/callback");
    await command("callbacks", "add", "--client", app.client_id, "--url", "https://client.example/callback");
    expect((await oldApproval.browser.request(`${oldApproval.path}/details`)).status).toBe(400);
    expect((await oldApproval.browser.request(`${oldApproval.path}/decision`, "POST", {approve: true})).status).toBe(400);
    expect((await exchange(app, oldCode, {}, otherApi.baseUrl)).status).toBe(400);
    const decision = await otherApproval.browser.request(`${otherApproval.path}/decision`, "POST", {approve: true});
    expect(decision.status).toBe(200);
    const {redirect_to} = await decision.json() as {redirect_to: string};
    const resumed = await otherApproval.browser.request(new URL(redirect_to, api.baseUrl).pathname);
    expect(resumed.status).toBe(303);
    const code = new URL(resumed.headers.get("location")!).searchParams.get("code")!;
    expect((await exchange(app, {...otherApproval, code}, {}, otherApi.baseUrl)).status).toBe(200);
    expect((await exchange(app, otherCode, {}, otherApi.baseUrl)).status).toBe(200);
    expect((await exchange(app, await codeFor(app), {}, otherApi.baseUrl)).status).toBe(200);
  });
  it("cancels more than one batch of live pending authorizations through the actual CLI", async () => {
    await dropRateLimitKeys(testQueuePrefix(schema.name));
    try {
      const app = await registered(); const browser = await owner();
      const flows: {path: string; cookie: string}[] = [];
      for (let count = 0; count < 101; count++) {
        const flow = await pending(app, browser);
        flows.push({path: flow.path, cookie: [...browser.cookies].map(([key, value]) => `${key}=${value}`).join("; ")});
      }
      await command("callbacks", "remove", "--client", app.client_id, "--url", "https://client.example/callback");
      await command("callbacks", "add", "--client", app.client_id, "--url", "https://client.example/callback");
      for (const flow of flows) {
        const response = await fetch(`${otherApi.baseUrl}${flow.path}/details`, {headers: {cookie: flow.cookie}});
        expect(response.status).toBe(400);
      }
      expect((await exchange(app, await codeFor(app), {}, otherApi.baseUrl)).status).toBe(200);
    } finally { await dropRateLimitKeys(testQueuePrefix(schema.name)); }
  });
  it("rolls callback removal back and logs no credentials when pending state cannot be decrypted", async () => {
    const app = await registered();
    const code = await codeFor(app);
    const approval = await pending(app, await owner("pending-key"));
    await expect(exec(process.execPath, ["apps/api/dist/main.apps.js", "callbacks", "remove", "--client", app.client_id, "--url", "https://client.example/callback"], {
      env: {...process.env, NODE_ENV: "development", PGOPTIONS: `-c search_path=${schema.name}`, CREDENTIAL_ENCRYPTION_KEY: "wrong-encryption-key-that-is-long-enough"},
    })).rejects.toMatchObject({code: 1, stdout: "", stderr: "apps: operation failed; no credential was logged\n"});
    expect(await command("callbacks", "list", "--client", app.client_id)).toEqual({client_id: app.client_id, callbacks: ["https://client.example/callback"]});
    expect((await approval.browser.request(`${approval.path}/details`)).status).toBe(200);
    expect((await exchange(app, code, {}, otherApi.baseUrl)).status).toBe(200);
  });
  it("denies approval and code exchange queued behind a committing CLI callback removal on independent instances", async () => {
    const app = await registered();
    await command("callbacks", "add", "--client", app.client_id, "--url", "https://client.example/remaining");
    const flow = await codeFor(app);
    const approval = await pending(app, await owner("pending", otherApi));
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), maxConnections: 1});
    const gate = await handle.pool.connect();
    await gate.query("select pg_advisory_lock(8912232)");
    await schema.query(`create function gate_callback_removal() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(8912232); return NEW; end $$`);
    await schema.query(`create constraint trigger gate_callback_removal after update on platform_applications deferrable initially deferred for each row execute function gate_callback_removal()`);
    const removal = command("callbacks", "remove", "--client", app.client_id, "--url", "https://client.example/callback");
    let exchangeResponse: Promise<Response> | undefined;
    let approvalResponse: Promise<Response> | undefined;
    try {
      await expect.poll(async () => (await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype = 'advisory' and objid = 8912232 and not granted")).rows[0]!.n).toBe("1");
      exchangeResponse = exchange(app, flow, {}, otherApi.baseUrl);
      approvalResponse = approval.browser.request(`${approval.path}/decision`, "POST", {approve: true});
      await expect.poll(async () => Number((await schema.query<{n: string}>("select count(*) as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%platform_applications%' and query not like '%pg_stat_activity%'")).rows[0]!.n)).toBeGreaterThanOrEqual(2);
      await gate.query("select pg_advisory_unlock(8912232)");
      expect(await removal).toEqual({client_id: app.client_id, callbacks: ["https://client.example/remaining"]});
      const denied = await exchangeResponse;
      expect(denied.status).toBe(400); expect(await denied.json()).toMatchObject({error: "invalid_grant"});
      expect((await approvalResponse).status).toBe(400);
    } finally {
      await gate.query("select pg_advisory_unlock(8912232)"); gate.release(); await handle.close();
      await Promise.allSettled([removal, exchangeResponse, approvalResponse]);
      await schema.query("drop trigger gate_callback_removal on platform_applications"); await schema.query("drop function gate_callback_removal()");
    }
  });
  it("accepts the name length boundary and suppresses storage errors in actual operator output", async () => {
    const app = await command("create", "--name", "n".repeat(120));
    expect(await command("rename", "--client", app.client_id, "--name", "r".repeat(120))).toMatchObject({name: "r".repeat(120)});
    await schema.query(`create function fail_registry_update() returns trigger language plpgsql as $$ begin raise exception 'DO_NOT_ECHO_STORAGE_DETAIL'; end $$`);
    await schema.query(`create trigger fail_registry_update before update on platform_applications for each row execute function fail_registry_update()`);
    try {
      await expect(operator("rename", "--client", app.client_id, "--name", "Failed change")).rejects.toMatchObject({code: 1, stdout: "", stderr: "apps: operation failed; no credential was logged\n"});
      expect(await command("show", "--client", app.client_id)).toMatchObject({name: "r".repeat(120)});
    } finally {
      await schema.query("drop trigger fail_registry_update on platform_applications"); await schema.query("drop function fail_registry_update()");
    }
  });
  it("allows inspection but refuses registry writes for a disabled application", async () => {
    const app = await registered();
    await schema.query("update platform_applications set disabled_at = now() where id = $1", [app.client_id]);
    for (const args of [["rename", "--name", "Changed"], ["callbacks", "add", "--url", "https://client.example/other"], ["callbacks", "remove", "--url", "https://client.example/callback"]]) {
      await expect(operator(...args, "--client", app.client_id)).rejects.toMatchObject({code: 1, stdout: "", stderr: "apps: application is disabled\n"});
    }
    expect(await command("show", "--client", app.client_id)).toMatchObject({name: "Example application", callbacks: ["https://client.example/callback"], disabled_at: expect.any(String)});
  });
  function refresh(app: {client_id: string; client_secret: string}, token: string, endpoint = api.baseUrl, overrides: Record<string, string> = {}) {
    return fetch(`${endpoint}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "refresh_token", refresh_token: token, ...overrides})});
  }
  function revoke(app: {client_id: string; client_secret: string}, token: string, endpoint = api.baseUrl) {
    return fetch(`${endpoint}/api/oauth/revoke`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({token})});
  }
  const resource = (token: string) => fetch(`${otherApi.baseUrl}/api/platform/connections`, {headers: bearer(token)});
  const applicationCode = (token: string, body: object = {device_name: "Application computer"}, endpoint = api.baseUrl) => fetch(`${endpoint}/api/platform/setup-codes`, {method: "POST", headers: {...bearer(token), "content-type": "application/json"}, body: JSON.stringify(body)});
  const redeemApplicationCode = (code: string, endpoint = api.baseUrl, extra: object = {}) => fetch(`${endpoint}/api/device/redeem`, {method: "POST", headers: {"content-type": "application/json", "x-moat8-client-name": "Untrusted client report"}, body: JSON.stringify({code, device_name: "Reported name", ...extra})});
  const deviceRead = (token: string, path = "/api/device/manifest") => fetch(`${otherApi.baseUrl}${path}`, {headers: bearer(token)});
  async function applicationDevice(token: string) {
    const minted = await applicationCode(token); expect(minted.status, await minted.clone().text()).toBe(201);
    const {code} = await minted.json() as {code: string};
    const response = await redeemApplicationCode(code); expect(response.status, await response.clone().text()).toBe(200);
    return await response.json() as {access_token: string; vault_id: string};
  }
  it.each([undefined, null, {}, {vaultId: "00000000-0000-4000-8000-000000000000"}])("refuses an invalid owner persistence scope (%j)", async (invalid) => {
    const store = new ProviderStore(() => schema.db, new AesGcmCredentialCipher("test-credential-encryption-key-that-is-long-enough"));
    const repo = new OwnerApplicationsRepository(schema.db, store);
    const scope = invalid as unknown as VaultScope;
    const select = vi.spyOn(schema.db, "select"); const transaction = vi.spyOn(schema.db, "transaction");
    try {
      await expect(repo.list(scope, "00000000-0000-4000-8000-000000000000")).rejects.toThrow(ScopeResolutionError);
      await expect(repo.revoke(scope, "00000000-0000-4000-8000-000000000000", "00000000-0000-4000-8000-000000000000")).rejects.toThrow(ScopeResolutionError);
      expect(select).not.toHaveBeenCalled(); expect(transaction).not.toHaveBeenCalled();
    } finally {select.mockRestore(); transaction.mockRestore();}
  });

  it("denies mismatched Account/Vault scopes for owner reads, episodes and pending-only cleanup", async () => {
    const first = await createTestAccount({api, google, schema, identity: {sub: "scope-owner", email: "scope-owner@example.com"}});
    const foreign = await createTestAccount({api, google, schema, identity: {sub: "scope-foreign", email: "scope-foreign@example.com"}});
    const app = await registered(); const browser = await owner("scope-owner");
    const active = await access(app, browser);
    const waiting = await pending(app, await owner("scope-owner", otherApi));
    const pendingApp = await registered("Pending only"); const pendingOnly = await pending(pendingApp, browser);
    for (const flow of [waiting, pendingOnly]) expect((await flow.browser.request(`${flow.path}/details`)).status).toBe(200);
    const store = new ProviderStore(() => schema.db, new AesGcmCredentialCipher("test-credential-encryption-key-that-is-long-enough"));
    const repo = new OwnerApplicationsRepository(schema.db, store);
    for (const [scope, accountId] of [[foreign.scope, first.accountId], [first.scope, foreign.accountId]] as const) {
      expect(await repo.list(scope, accountId)).toEqual([]);
      await repo.revoke(scope, accountId, app.client_id);
      await repo.revoke(scope, accountId, pendingApp.client_id);
    }
    expect((await resource(active.token)).status).toBe(200);
    for (const flow of [waiting, pendingOnly]) expect((await flow.browser.request(`${flow.path}/details`)).status).toBe(200);
    expect(await repo.list(first.scope, first.accountId)).toHaveLength(1);
  });

  it("lists only the owner's active applications with current names, rights and creation time", async () => {
    const app = await registered("Original application");
    const browser = await owner("settings-list");
    expect((await fetch(`${api.baseUrl}/api/dashboard/apps`)).status).toBe(401);
    expect(await (await browser.request("/api/dashboard/apps")).json()).toEqual({apps: []});
    await access(app, browser, "connections:read devices:create");
    await access(app, browser, "connections:read");
    await access(await registered("Other owner's app"), await owner("settings-foreign"));
    await command("rename", "--client", app.client_id, "--name", "Current application");
    const response = await browser.request("/api/dashboard/apps");
    expect(response.status).toBe(200);
    const {created_at} = (await schema.query<{created_at: Date}>("select created_at from application_authorizations where application_id = $1", [app.client_id])).rows[0]!;
    const body = await response.json(); dashboardAppsResponseSchema.parse(body);
    expect(body).toEqual({apps: [{client_id: app.client_id, name: "Current application", scopes: ["connections:read", "devices:create"], created_at: created_at.toISOString()}]});
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("disconnects through an ordinary owner Session with CSRF, isolation, full cascade and fresh reconnection", async () => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const app = await registered(); const first = await access(app, undefined, "connections:read devices:create");
    const sibling = await access(app, first.browser, "devices:create");
    const device = await applicationDevice(first.token); const siblingDevice = await applicationDevice(sibling.token);
    const code = await (await applicationCode(first.token)).json() as {code: string};
    const unexchanged = await codeFor(app, first.browser);
    const approval = await pending(app, await owner("owner", otherApi));
    expect((await approval.browser.request(`${approval.path}/details`)).status).toBe(200);
    const otherApp = await registered("Preserved app"); const other = await access(otherApp, first.browser, "devices:create");
    const preservedDevice = await applicationDevice(other.token);
    const otherOwner = await access(app, await owner("settings-other"), "devices:create");
    const otherOwnerDevice = await applicationDevice(otherOwner.token);
    const path = `/api/dashboard/apps/${app.client_id}/revoke`;
    expect((await fetch(`${api.baseUrl}${path}`, {method: "POST"})).status).toBe(401);
    expect((await first.browser.request(path, "POST", undefined, {"x-moat8-csrf": ""})).status).toBe(403);
    expect((await first.browser.request(path, "POST", undefined, {origin: "https://foreign.example"})).status).toBe(403);
    for (const token of [first.token, device.access_token]) {
      expect([401, 403]).toContain((await fetch(`${api.baseUrl}/api/dashboard/apps`, {headers: bearer(token)})).status);
      expect([401, 403]).toContain((await fetch(`${api.baseUrl}${path}`, {method: "POST", headers: bearer(token)})).status);
    }
    const foreignOnlyApp = await registered("Foreign-only app");
    const foreignOnly = await access(foreignOnlyApp, otherOwner.browser);
    expect((await first.browser.request(`/api/dashboard/apps/${foreignOnlyApp.client_id}/revoke`, "POST")).status).toBe(200);
    expect((await resource(foreignOnly.token)).status).toBe(200);
    await schema.query("update sessions set authenticated_at = now() - interval '1 hour'");
    const response = await first.browser.request(path, "POST");
    expect(response.status).toBe(200); expect(await response.json()).toEqual({revoked: true});
    expect((await first.browser.request(path, "POST")).status).toBe(200);
    expect((await first.browser.request('/api/dashboard/apps/not-a-uuid/revoke', "POST")).status).toBe(400);
    expect((await first.browser.request('/api/dashboard/apps/00000000-0000-4000-8000-000000000000/revoke', "POST")).status).toBe(200);
    for (const token of [first.token, sibling.token]) expect((await resource(token)).status).toBe(401);
    for (const token of [device.access_token, siblingDevice.access_token]) expect((await deviceRead(token)).status).toBe(401);
    expect((await refresh(app, first.refreshToken)).status).toBe(400);
    expect((await redeemApplicationCode(code.code)).status).toBe(401);
    expect((await exchange(app, unexchanged)).status).toBe(400);
    expect((await approval.browser.request(`${approval.path}/details`)).status).toBeGreaterThanOrEqual(400);
    expect((await standard.client.get("/api/device/manifest")).status).toBe(200);
    expect((await deviceRead(preservedDevice.access_token)).status).toBe(200);
    expect((await deviceRead(otherOwnerDevice.access_token)).status).toBe(200);
    const devices = await (await first.browser.request("/api/dashboard/devices")).json() as {devices: {application: {client_id: string; name: string} | null; revoked_at: string | null}[]};
    const revoked = devices.devices.filter(row => row.application?.client_id === app.client_id);
    expect(revoked).toHaveLength(2); for (const row of revoked) expect(row).toMatchObject({application: {name: "Example application"}, revoked_at: expect.any(String)});
    await schema.query("update sessions set authenticated_at = now()");
    const reconnected = await access(app, first.browser, "devices:create");
    expect((await applicationCode(reconnected.token)).status).toBe(201);
    expect((await deviceRead(device.access_token)).status).toBe(401);
    expect((await redeemApplicationCode(code.code)).status).toBe(401);
    expect((await schema.query("select revoked_at from application_authorizations where application_id = $1 and account_id = (select id from accounts where email = 'owner@example.com')", [app.client_id])).rows.map(row => row.revoked_at === null).sort()).toEqual([false, true]);
  });

  it("cancels owner-bound pending consent without an active episode while allowing a fresh explicit request afterward", async () => {
    const app = await registered(); const browser = await owner("settings-pending");
    const waiting = await pending(app, browser);
    const foreign = await pending(app, await owner("settings-pending-foreign"));
    expect((await browser.request(`${waiting.path}/details`)).status).toBe(200);
    expect((await foreign.browser.request(`${foreign.path}/details`)).status).toBe(200);
    expect((await browser.request(`/api/dashboard/apps/${app.client_id}/revoke`, "POST")).status).toBe(200);
    expect((await browser.request(`${waiting.path}/decision`, "POST", {approve: true})).status).toBe(400);
    expect((await foreign.browser.request(`${foreign.path}/details`)).status).toBe(200);
    expect((await schema.query("select * from application_authorizations")).rows).toHaveLength(0);
    const fresh = await access(app, browser);
    expect((await resource(fresh.token)).status).toBe(200);
  });

  it.each([false, true])("rolls owner disconnect back without false success on cascade failure (deferred=%s)", async (deferred) => {
    const app = await registered(); const first = await access(app, undefined, "connections:read devices:create");
    const device = await applicationDevice(first.token);
    const code = await (await applicationCode(first.token)).json() as {code: string};
    await schema.query(`create function fail_owner_disconnect() returns trigger language plpgsql as $$ begin if NEW.revoked_at is not null and OLD.revoked_at is null then raise exception 'PRIVATE_STORAGE_ERROR'; end if; return NEW; end $$`);
    await schema.query(`create ${deferred ? "constraint " : ""}trigger fail_owner_disconnect after update on devices ${deferred ? "deferrable initially deferred " : ""}for each row execute function fail_owner_disconnect()`);
    const path = `/api/dashboard/apps/${app.client_id}/revoke`;
    try {
      const failed = await first.browser.request(path, "POST");
      expect(failed.status).toBe(500); expect(await failed.text()).not.toContain("PRIVATE_STORAGE_ERROR");
      expect((await resource(first.token)).status).toBe(200);
      expect((await deviceRead(device.access_token)).status).toBe(200);
      expect((await first.browser.request("/api/dashboard/apps")).status).toBe(200);
      expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(1);
      expect((await schema.query("select * from setup_codes where cancelled_at is null and redeemed_at is null")).rows).toHaveLength(1);
    } finally {await schema.query("drop trigger fail_owner_disconnect on devices"); await schema.query("drop function fail_owner_disconnect()");}
    expect((await first.browser.request(path, "POST")).status).toBe(200);
    expect((await resource(first.token)).status).toBe(401);
    expect((await redeemApplicationCode(code.code)).status).toBe(401);
    expect((await deviceRead(device.access_token)).status).toBe(401);
  });

  it("awaits owner disconnect COMMIT and denies queued refresh, approval, exchange and enrollment on another instance", async () => {
    const app = await registered(); const first = await access(app, undefined, "connections:read devices:create");
    const approval = await pending(app, await owner("owner", otherApi));
    const flow = await codeFor(app, first.browser);
    const code = await (await applicationCode(first.token)).json() as {code: string};
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), maxConnections: 1});
    const gate = await handle.pool.connect(); await gate.query("select pg_advisory_lock(8912397)");
    await schema.query(`create function gate_owner_disconnect() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(8912397); return NEW; end $$`);
    await schema.query(`create constraint trigger gate_owner_disconnect after update on application_authorizations deferrable initially deferred for each row execute function gate_owner_disconnect()`);
    let returned = false;
    const disconnect = first.browser.request(`/api/dashboard/apps/${app.client_id}/revoke`, "POST").then(response => {returned = true; return response;});
    let requests: Promise<Response>[] = [];
    try {
      await expect.poll(async () => (await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype = 'advisory' and objid = 8912397 and not granted")).rows[0]!.n).toBe("1");
      expect(returned).toBe(false);
      requests = [refresh(app, first.refreshToken, otherApi.baseUrl), approval.browser.request(`${approval.path}/decision`, "POST", {approve: true}), exchange(app, flow, {}, otherApi.baseUrl), redeemApplicationCode(code.code, otherApi.baseUrl), applicationCode(first.token, {}, otherApi.baseUrl)];
      await expect.poll(async () => Number((await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype in ('transactionid', 'tuple') and not granted")).rows[0]!.n)).toBeGreaterThanOrEqual(5);
      expect(returned).toBe(false);
      await gate.query("select pg_advisory_unlock(8912397)");
      expect((await disconnect).status).toBe(200);
      const responses = await Promise.all(requests);
      expect(responses.map(response => response.status)).toEqual([400, 400, 400, 401, 401]);
    } finally {
      await gate.query("select pg_advisory_unlock(8912397)"); gate.release(); await handle.close();
      await disconnect; await Promise.all(requests);
      await schema.query("drop trigger gate_owner_disconnect on application_authorizations"); await schema.query("drop function gate_owner_disconnect()");
    }
    expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(0);
    expect((await schema.query("select * from devices where kind = 'application' and revoked_at is null")).rows).toHaveLength(0);
    expect((await schema.query("select * from setup_codes where kind = 'application' and cancelled_at is null and redeemed_at is null")).rows).toHaveLength(0);
  });

  it("selects the new owner episode after a reconnect approval commits ahead of disconnect", async () => {
    const app = await registered(); const first = await access(app);
    expect((await revoke(app, first.token)).status).toBe(200);
    const waiting = await pending(app, await owner("owner", otherApi));
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), maxConnections: 1});
    const gate = await handle.pool.connect(); await gate.query("select pg_advisory_lock(8912398)");
    await schema.query(`create function gate_reconsent() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(8912398); return NEW; end $$`);
    await schema.query(`create constraint trigger gate_reconsent after insert on application_authorizations deferrable initially deferred for each row execute function gate_reconsent()`);
    const approval = waiting.browser.request(`${waiting.path}/decision`, "POST", {approve: true});
    let disconnect: Promise<Response> | undefined;
    try {
      await expect.poll(async () => (await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype = 'advisory' and objid = 8912398 and not granted")).rows[0]!.n).toBe("1");
      disconnect = first.browser.request(`/api/dashboard/apps/${app.client_id}/revoke`, "POST");
      await expect.poll(async () => Number((await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype in ('transactionid', 'tuple') and not granted")).rows[0]!.n)).toBeGreaterThanOrEqual(1);
      await gate.query("select pg_advisory_unlock(8912398)");
      expect((await approval).status).toBe(200); expect((await disconnect).status).toBe(200);
      const {redirect_to} = await (await approval).json() as {redirect_to: string};
      expect((await waiting.browser.request(new URL(redirect_to, api.baseUrl).pathname)).status).toBeGreaterThanOrEqual(400);
      expect((await first.browser.request("/api/dashboard/apps")).status).toBe(200);
      expect((await schema.query("select * from application_authorizations")).rows).toHaveLength(2);
      expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(0);
    } finally {
      await gate.query("select pg_advisory_unlock(8912398)"); gate.release(); await handle.close();
      await approval; if (disconnect) await disconnect;
      await schema.query("drop trigger gate_reconsent on application_authorizations"); await schema.query("drop function gate_reconsent()");
    }
  });

  it("issues a whole-Vault show-once Application Setup code without creating a Device", async () => {
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const response = await applicationCode(first.token);
    expect(response.status, await response.clone().text()).toBe(201);
    const code = await response.json() as {code: string; expires_at: string; sources: string};
    expect(Object.keys(code).sort()).toEqual(["code", "expires_at", "sources"]);
    expect(code.code).toMatch(/^M8-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(code.sources).toBe("all");
    expect(new Date(code.expires_at).getTime() - Date.now()).toBeGreaterThan(86400_000 - 10_000);
    expect((await schema.query("select * from devices")).rows).toHaveLength(0);
    const listed = await first.browser.request("/api/dashboard/devices");
    expect(await listed.json()).toMatchObject({setup_codes: [{kind: "application", application: {client_id: app.client_id, name: "Example application"}}]});
    const stored = JSON.stringify((await schema.query("select * from setup_codes")).rows);
    expect(stored).not.toContain(code.code); expect(stored).toContain("application");
  });
  it("redeems an inherited Application origin and reads future files through the ordinary Device protocol without version headers", async () => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const minted = await applicationCode(first.token); const {code} = await minted.json() as {code: string};
    const response = await redeemApplicationCode(code, api.baseUrl, {kind: "standard", application_authorization_id: "01920000-0000-7000-8000-000000000001", sources: []});
    expect(response.status, await response.clone().text()).toBe(200);
    const device = await response.json() as {access_token: string; vault_id: string};
    expect(Object.keys(device).sort()).toEqual(["access_token", "vault_id"]);
    expect(device.vault_id).toBe(standard.scope.vaultId);
    const listed = await first.browser.request("/api/dashboard/devices");
    const body = await listed.json() as {devices: {id: string; name: string; kind: string; application: unknown; sources: unknown}[]};
    expect(body.devices.find(row => row.kind === "application")).toMatchObject({name: "Application computer", application: {client_id: app.client_id, name: "Example application"}, sources: "all"});
    expect(body.devices.find(row => row.kind === "standard")?.application).toBeNull();
    const applicationDevice = body.devices.find(row => row.kind === "application")!;
    const deniedScope = await first.browser.request(`/api/dashboard/devices/${applicationDevice.id}/scope`, "PUT", {sources: "all"});
    expect(deniedScope.status).toBe(404);
    expect(await deniedScope.json()).toMatchObject({error: "not_found", message: "No such device"});
    const platformScope = await fetch(`${api.baseUrl}/api/dashboard/devices/${standard.deviceId}/scope`, {method: "PUT", headers: {...bearer(first.token), "content-type": "application/json"}, body: JSON.stringify({sources: "all"})});
    expect(platformScope.status).toBe(401);
    const connection = await aConnection(schema, standard.scope);
    const object = anObject({sourceObjectId: "future", path: "fixture/future.md", body: "Future Connection file"});
    expect((await reconcileLive(api.app.get(ReconciliationService), schema, standard.scope, aCompletedFullEnumeration(connection, [object]))).reconciled).toBe(true);
    await api.app.get(DeliveryBufferService).store(standard.scope, contentHashOf("Future Connection file"), new TextEncoder().encode("Future Connection file"));
    const manifest = await deviceRead(device.access_token); expect(manifest.status).toBe(200);
    expect(await manifest.json()).toMatchObject({items: [{path: "fixture/future.md"}]});
    const downloaded = await deviceRead(device.access_token, "/api/device/files/download?path=fixture%2Ffuture.md");
    expect(downloaded.status).toBe(200); expect(await downloaded.text()).toBe("Future Connection file");
    for (const [path, body] of [["pulse", {manifest_version: null}], ["prepare", {paths: ["fixture/future.md"]}]] as const) {
      expect((await fetch(`${api.baseUrl}/api/device/${path}`, {method: "POST", headers: {...bearer(device.access_token), "content-type": "application/json"}, body: JSON.stringify(body)})).status).toBe(200);
    }
    expect((await redeemApplicationCode(code)).status).toBe(401);
  });
  it.each(["revoke", "replay"])("%s cascades across Application Devices and pending codes while preserving Standard and other application Devices", async (action) => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const siblingGrant = await access(app, first.browser, "devices:create");
    const firstDevice = await applicationDevice(first.token); const siblingDevice = await applicationDevice(siblingGrant.token);
    const pendingResponse = await applicationCode(first.token); const pending = await pendingResponse.json() as {code: string};
    const foreign = await registered("Other application"); const otherGrant = await access(foreign, first.browser, "devices:create");
    const otherDevice = await applicationDevice(otherGrant.token);
    if (action === "replay") expect((await refresh(app, first.refreshToken)).status).toBe(200);
    expect((await (action === "revoke" ? revoke(app, first.token) : refresh(app, first.refreshToken, otherApi.baseUrl))).status).toBe(action === "revoke" ? 200 : 400);
    for (const device of [firstDevice, siblingDevice]) expect((await deviceRead(device.access_token)).status).toBe(401);
    expect((await redeemApplicationCode(pending.code)).status).toBe(401);
    expect((await deviceRead(otherDevice.access_token)).status).toBe(200);
    expect((await standard.client.get("/api/device/manifest")).status).toBe(200);
    const listed = await first.browser.request("/api/dashboard/devices");
    const body = await listed.json() as {devices: {kind: string; application: {client_id: string; name: string} | null; revoked_at: string | null}[]};
    const revoked = body.devices.filter(row => row.application?.client_id === app.client_id);
    expect(revoked).toHaveLength(2);
    for (const row of revoked) { expect(row.kind).toBe("application"); expect(row.application?.name).toBe("Example application"); expect(row.revoked_at).not.toBeNull(); }
    const reconnected = await access(app, first.browser, "devices:create");
    expect((await deviceRead((await applicationDevice(reconnected.token)).access_token)).status).toBe(200);
    expect((await deviceRead(firstDevice.access_token)).status).toBe(401);
    expect((await redeemApplicationCode(pending.code)).status).toBe(401);
  });
  it("inherits selected sources and normalized filters without widening them at redemption or delivery", async () => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const selected = await aConnection(schema, standard.scope);
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const minted = await applicationCode(first.token, {
      sources: [selected.toUpperCase(), selected],
      file_filters: {[selected.toUpperCase()]: {include: [" Report ", "report"], exclude: [" DRAFT "]}},
    });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const code = platformSetupCodeResponseSchema.parse(await minted.json());
    expect(code.sources).toEqual([selected]);
    const filters = {[selected]: {include: ["Report"], exclude: ["DRAFT"]}};
    expect((await schema.query("select sources, file_filters from setup_codes where kind = 'application'")).rows).toEqual([{sources: [selected], file_filters: filters}]);
    const redeemed = await redeemApplicationCode(code.code, otherApi.baseUrl, {sources: "all", file_filters: {}});
    expect(redeemed.status).toBe(200);
    const device = await redeemed.json() as {access_token: string};
    expect((await schema.query("select sources, file_filters from devices where kind = 'application'")).rows).toEqual([{sources: [selected], file_filters: filters}]);
    const listing = await first.browser.request("/api/dashboard/devices");
    expect(await listing.json()).toMatchObject({devices: expect.arrayContaining([expect.objectContaining({kind: "application", sources: [selected], file_filters: filters})])});
    const reconciliation = api.app.get(ReconciliationService);
    const objects = ["Report.md", "report DRAFT.md", "Other.md"].map(path => anObject({sourceObjectId: path, path: `selected/${path}`, body: path}));
    expect((await reconcileLive(reconciliation, schema, standard.scope, aCompletedFullEnumeration(selected, objects))).reconciled).toBe(true);
    const future = await aConnection(schema, standard.scope);
    expect((await reconcileLive(reconciliation, schema, standard.scope, aCompletedFullEnumeration(future, [anObject({sourceObjectId: "future", path: "future/Report.md", body: "Future report"})]))).reconciled).toBe(true);
    await api.app.get(DeliveryBufferService).store(standard.scope, contentHashOf("Report.md"), new TextEncoder().encode("Report.md"));
    const manifest = await deviceRead(device.access_token);
    expect(manifest.status).toBe(200);
    expect((await manifest.json() as {items: {path: string}[]}).items.map(item => item.path)).toEqual(["selected/Report.md"]);
    const allowed = await deviceRead(device.access_token, "/api/device/files/download?path=selected%2FReport.md");
    expect(allowed.status).toBe(200); expect(await allowed.text()).toBe("Report.md");
    const hidden = ["selected/report DRAFT.md", "selected/Other.md", "future/Report.md"];
    for (const path of hidden) expect((await deviceRead(device.access_token, `/api/device/files/download?path=${encodeURIComponent(path)}`)).status).toBe(404);
    const prepared = await fetch(`${api.baseUrl}/api/device/prepare`, {method: "POST", headers: {...bearer(device.access_token), "content-type": "application/json"}, body: JSON.stringify({paths: hidden})});
    expect(prepared.status).toBe(200);
    expect((await prepared.json() as {results: {outcome: string}[]}).results.map(result => result.outcome)).toEqual(["gone", "gone", "gone"]);
    expect((await revoke(app, first.token)).status).toBe(200);
    expect((await deviceRead(device.access_token)).status).toBe(401);
  });
  it("never exposes another Vault's files through explicitly selected Connection ids", async () => {
    const foreign = await createTestAccount({api, google, schema, identity: {sub: "foreign-files", email: "foreign-files@example.com"}});
    const connection = await aConnection(schema, foreign.scope);
    expect((await reconcileLive(api.app.get(ReconciliationService), schema, foreign.scope, aCompletedFullEnumeration(connection, [anObject({sourceObjectId: "private", path: "foreign/private.md", body: "Private file"})]))).reconciled).toBe(true);
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const minted = await applicationCode(first.token, {sources: [connection], file_filters: {[connection]: {include: ["private"]}}});
    expect(minted.status).toBe(201);
    const {code} = await minted.json() as {code: string};
    const redeemed = await redeemApplicationCode(code); expect(redeemed.status).toBe(200);
    const {access_token: token} = await redeemed.json() as {access_token: string};
    const manifest = await deviceRead(token); expect(manifest.status).toBe(200);
    expect(await manifest.json()).toMatchObject({items: []});
    expect((await deviceRead(token, "/api/device/files/download?path=foreign%2Fprivate.md")).status).toBe(404);
  });
  it("requires devices:create and refuses caller-selected origin and invalid source/filter inputs at the Platform boundary", async () => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const app = await registered(); const readOnly = await access(app); const writable = await access(app, readOnly.browser, "devices:create");
    expect((await applicationCode(readOnly.token)).status).toBe(403);
    expect((await applicationCode(standard.accessToken)).status).toBe(401);
    expect((await writable.browser.request("/api/platform/setup-codes", "POST", {})).status).toBe(401);
    for (const body of [
      {sources: []}, {sources: ["not-a-uuid"]}, {sources: ["all", app.client_id]},
      {file_filters: {[app.client_id]: {include: ["report"]}}},
      {sources: [app.client_id], file_filters: {[standard.deviceId]: {include: ["report"]}}},
      {sources: [app.client_id], file_filters: {[app.client_id]: {includes: ["report"]}}},
      {sources: [app.client_id], file_filters: {[app.client_id]: {include: ["x".repeat(65)]}}},
      {sources: [app.client_id], file_filters: {[app.client_id]: {exclude: Array(21).fill("report")}}},
      {sources: [app.client_id], file_filters: {[app.client_id]: {include: ["\u0000"]}}},
      {sources: [app.client_id], file_filters: {[app.client_id]: {include: ["report"]}, [app.client_id.toUpperCase()]: {exclude: ["draft"]}}},
      {kind: "standard"}, {application_authorization_id: app.client_id}, {vault_id: standard.scope.vaultId}, {device_name: "x".repeat(81)},
    ]) expect((await applicationCode(writable.token, body)).status, JSON.stringify(body)).toBe(400);
    expect((await applicationCode(writable.token, {})).status).toBe(201);
    expect((await applicationCode(writable.token, {sources: "all", file_filters: {}})).status).toBe(201);
    const minted = await applicationCode(writable.token, {device_name: "  Build   computer  "});
    const {code} = await minted.json() as {code: string};
    expect((await redeemApplicationCode(code)).status).toBe(200);
    const listing = await writable.browser.request("/api/dashboard/devices");
    expect(await listing.json()).toMatchObject({devices: expect.arrayContaining([expect.objectContaining({name: "Build computer", kind: "application"})])});
    const standardCode = await postAsBrowser(api, "/api/dashboard/setup-codes", standard.browser, {sources: "all", kind: "application", application_authorization_id: app.client_id});
    expect(standardCode.status).toBe(201);
    expect((await redeemApplicationCode((await standardCode.json() as {code: string}).code, api.baseUrl, {kind: "application", application_authorization_id: app.client_id})).status).toBe(200);
    expect(await (await writable.browser.request("/api/dashboard/devices")).json()).toMatchObject({devices: expect.arrayContaining([expect.objectContaining({name: "Reported name", kind: "standard", application: null})])});
    await schema.query("insert into billing_accounts (account_id,deleting) select account_id,true from application_authorizations limit 1 on conflict (account_id) do update set deleting = true");
    expect((await applicationCode(writable.token)).status).toBe(409);
  });
  it("keeps individual/self revoke bounded and retains Device access after callback removal, OAuth expiry and logout", async () => {
    const app = await registered(); const first = await access(app, undefined, "devices:create connections:read");
    const left = await applicationDevice(first.token); const right = await applicationDevice(first.token);
    expect((await fetch(`${api.baseUrl}/api/device/revoke`, {method: "POST", headers: bearer(left.access_token)})).status).toBe(200);
    expect((await deviceRead(left.access_token)).status).toBe(401); expect((await deviceRead(right.access_token)).status).toBe(200);
    expect((await resource(first.token)).status).toBe(200);
    await schema.query("update platform_applications set callbacks = '[]'::jsonb, name = 'Current application name' where id = $1", [app.client_id]);
    const listed = await first.browser.request("/api/dashboard/devices");
    const rows = await listed.json() as {devices: {id: string; application: {name: string}; revoked_at: string | null}[]};
    for (const row of rows.devices) expect(row.application.name).toBe("Current application name");
    const live = rows.devices.find(row => row.revoked_at === null)!;
    expect((await first.browser.request(`/api/dashboard/devices/${live.id}/name`, "PUT", {name: "Standard-looking name", kind: "standard", application_authorization_id: null})).status).toBe(200);
    expect((await deviceRead(right.access_token)).status).toBe(200);
    expect((await first.browser.request("/api/auth/logout", "POST")).status).toBe(204);
    vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(Date.now() + 901_000);
    try {
      expect((await resource(first.token)).status).toBe(401); expect((await deviceRead(right.access_token)).status).toBe(200);
      vi.setSystemTime(Date.now() + 31 * 86400_000);
      expect((await deviceRead(right.access_token)).status).toBe(200);
    }
    finally { vi.useRealTimers(); }
    const freshOwner = await owner();
    expect((await freshOwner.request(`/api/dashboard/devices/${live.id}/revoke`, "POST")).status).toBe(200);
    expect((await deviceRead(right.access_token)).status).toBe(401);
  });
  it.each(["disabled", "revoked"])("denies Application Device authentication from live %s state independently of Device flags and client reports", async (state) => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const app = await registered(); const first = await access(app, undefined, "devices:create"); const device = await applicationDevice(first.token);
    await schema.query(state === "disabled" ? "update platform_applications set disabled_at = now() where id = $1" : "update application_authorizations set revoked_at = now() where application_id = $1", [app.client_id]);
    const response = await fetch(`${otherApi.baseUrl}/api/device/manifest`, {headers: {...bearer(device.access_token), "x-moat8-client-name": "Standard", "x-moat8-client-version": "999.0.0"}});
    expect(response.status).toBe(401);
    expect((await schema.query("select * from devices where kind = 'application' and revoked_at is null")).rows).toHaveLength(1);
    expect((await standard.client.get("/api/device/manifest")).status).toBe(200);
  });
  it.each(["revoke", "replay"])("serializes %s against Application code creation and redemption across independent connections", async (action) => {
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    if (action === "replay") expect((await refresh(app, first.refreshToken)).status).toBe(200);
    const minted = await applicationCode(first.token); const {code} = await minted.json() as {code: string};
    const [denied, created, redeemed] = await Promise.all([
      action === "revoke" ? revoke(app, first.token) : refresh(app, first.refreshToken),
      applicationCode(first.token, {}, otherApi.baseUrl),
      redeemApplicationCode(code, otherApi.baseUrl),
    ]);
    expect(denied.status).toBe(action === "revoke" ? 200 : 400);
    expect([201, 401]).toContain(created.status); expect([200, 401]).toContain(redeemed.status);
    if (created.status === 201) expect((await redeemApplicationCode((await created.json() as {code: string}).code)).status).toBe(401);
    if (redeemed.status === 200) expect((await deviceRead((await redeemed.json() as {access_token: string}).access_token)).status).toBe(401);
    expect((await schema.query("select * from setup_codes where kind = 'application' and redeemed_at is null and cancelled_at is null")).rows).toHaveLength(0);
    expect((await schema.query("select * from devices where kind = 'application' and revoked_at is null")).rows).toHaveLength(0);
  });
  it("migrates existing enrollment as Standard without changing credentials, scope, filters or revocation", async () => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    expect((await postAsBrowser(api, "/api/dashboard/setup-codes", standard.browser, {sources: "all"})).status).toBe(201);
    const beforeDevices = (await schema.query("select * from devices order by id")).rows;
    const beforeCodes = (await schema.query("select * from setup_codes order by id")).rows;
    const indexes = await schema.query<{indexname: string; indexdef: string}>("select indexname,indexdef from pg_indexes where schemaname = $1 and tablename = 'application_authorizations'", [schema.name]);
    const originIndex = indexes.rows.find(row => row.indexdef.endsWith("(id, vault_id)"))!;
    const laterJournalConstraints = (await schema.query<{conname: string; definition: string}>("select conname,pg_get_constraintdef(oid) as definition from pg_constraint where conrelid='source_operation_attempts'::regclass and confrelid='application_authorizations'::regclass")).rows;
    for (const constraint of laterJournalConstraints) await schema.query(`alter table source_operation_attempts drop constraint "${constraint.conname}"`);
    await schema.query(`alter table devices drop column kind, drop column application_authorization_id; alter table setup_codes drop column kind, drop column application_authorization_id; drop index "${originIndex.indexname}"; ${readFileSync(join(MIGRATIONS_FOLDER, "0054_application_devices.sql"), "utf8")}`);
    for (const constraint of laterJournalConstraints) await schema.query(`alter table source_operation_attempts add constraint "${constraint.conname}" ${constraint.definition}`);
    expect((await schema.query("select * from devices order by id")).rows).toEqual(beforeDevices);
    expect((await schema.query("select * from setup_codes order by id")).rows).toEqual(beforeCodes);
    expect((await standard.client.get("/api/device/manifest")).status).toBe(200);
    for (const table of ["devices", "setup_codes"]) {
      const rows = (await schema.query(`select kind,application_authorization_id from ${table}`)).rows;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row).toEqual({kind: "standard", application_authorization_id: null});
    }
    const providerIndexes = await schema.query<{indexdef: string}>("select indexdef from pg_indexes where schemaname = $1 and tablename = 'oauth_provider_state'", [schema.name]);
    expect(providerIndexes.rows.some(row => row.indexdef.endsWith("(application_id)"))).toBe(true);
  });
  it("uses the same non-enumerating refusal for unknown, expired, cancelled and spent Application codes", async () => {
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const expired = await (await applicationCode(first.token)).json() as {code: string};
    await schema.query("update setup_codes set expires_at = now() - interval '1 second' where kind = 'application'");
    const cancelled = await (await applicationCode(first.token)).json() as {code: string};
    const listing = await (await first.browser.request("/api/dashboard/devices")).json() as {setup_codes: {id: string}[]};
    expect((await first.browser.request(`/api/dashboard/setup-codes/${listing.setup_codes[0]!.id}/cancel`, "POST")).status).toBe(200);
    const spent = await (await applicationCode(first.token)).json() as {code: string};
    expect((await redeemApplicationCode(spent.code)).status).toBe(200);
    for (const code of ["M8-XXXX-XXXX-XXXX", expired.code, cancelled.code, spent.code]) {
      const response = await redeemApplicationCode(code);
      expect(response.status).toBe(401); expect(await response.json()).toEqual({error: "unauthorized", message: "The setup code could not be redeemed"});
    }
  });
  it("enforces kind/origin consistency and refuses cross-Vault origins in PostgreSQL", async () => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const app = await registered(); const foreign = await access(app, await owner("foreign"), "devices:create");
    const authorization = (await schema.query<{id: string}>("select id from application_authorizations")).rows[0]!.id;
    await expect(schema.query("update devices set kind = 'application' where id = $1", [standard.deviceId])).rejects.toThrow();
    await expect(schema.query("update devices set application_authorization_id = $1 where id = $2", [authorization, standard.deviceId])).rejects.toThrow();
    await expect(schema.query("update devices set kind = 'application', application_authorization_id = $1 where id = $2", [authorization, standard.deviceId])).rejects.toThrow();
    expect((await standard.client.get("/api/device/manifest")).status).toBe(200);
    expect((await applicationCode(foreign.token)).status).toBe(201);
  });
  it.each([false, true])("rolls Device issuance and code spending back together on enrollment failure (deferred=%s)", async (deferred) => {
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const minted = await applicationCode(first.token); const {code} = await minted.json() as {code: string};
    await schema.query(`create function fail_application_device() returns trigger language plpgsql as $$ begin if NEW.kind = 'application' then raise exception 'injected enrollment failure'; end if; return NEW; end $$`);
    await schema.query(deferred ? `create constraint trigger fail_application_device after insert on devices deferrable initially deferred for each row execute function fail_application_device()` : `create trigger fail_application_device before insert on devices for each row execute function fail_application_device()`);
    try {
      expect((await redeemApplicationCode(code)).status).toBe(500);
      expect((await schema.query("select * from devices where kind = 'application'")).rows).toHaveLength(0);
      expect((await schema.query("select * from setup_codes where kind = 'application' and redeemed_at is null")).rows).toHaveLength(1);
    } finally { await schema.query("drop trigger fail_application_device on devices"); await schema.query("drop function fail_application_device()"); }
    const retried = await redeemApplicationCode(code, otherApi.baseUrl);
    expect(retried.status).toBe(200);
    expect((await deviceRead((await retried.json() as {access_token: string}).access_token)).status).toBe(200);
    expect((await redeemApplicationCode(code)).status).toBe(401);
  });
  it("holds Application enrollment success until COMMIT and a waiting revoke leaves its Device unusable", async () => {
    const app = await registered(); const first = await access(app, undefined, "devices:create");
    const minted = await applicationCode(first.token); const {code} = await minted.json() as {code: string};
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), maxConnections: 1});
    const lock = await handle.pool.connect(); await lock.query("select pg_advisory_lock(8912233)");
    await schema.query(`create function gate_device_commit() returns trigger language plpgsql as $$ begin if NEW.kind = 'application' then perform pg_advisory_xact_lock(8912233); end if; return NEW; end $$`);
    await schema.query(`create constraint trigger gate_device_commit after insert on devices deferrable initially deferred for each row execute function gate_device_commit()`);
    let received = false;
    const redeemed = redeemApplicationCode(code, otherApi.baseUrl).then(response => {received = true; return response;});
    let denied: Promise<Response> | undefined;
    try {
      await expect.poll(async () => (await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype = 'advisory' and objid = 8912233 and not granted")).rows[0]!.n).toBe("1");
      expect(received).toBe(false);
      denied = revoke(app, first.token);
      await lock.query("select pg_advisory_unlock(8912233)");
      const deviceResponse = await redeemed; expect(deviceResponse.status).toBe(200); expect((await denied).status).toBe(200);
      expect((await deviceRead((await deviceResponse.json() as {access_token: string}).access_token)).status).toBe(401);
    } finally {
      await lock.query("select pg_advisory_unlock(8912233)"); lock.release(); await redeemed; await denied; await handle.close();
      await schema.query("drop trigger gate_device_commit on devices"); await schema.query("drop function gate_device_commit()");
    }
  });
  it("keeps established refresh/revoke working after the final callback is removed, while refusing new codes", async () => {
    const app = await registered(); const first = await access(app);
    const outstanding = await codeFor(app, first.browser);
    await schema.query("update platform_applications set callbacks = '[]'::jsonb where id = $1", [app.client_id]);
    expect((await exchange(app, outstanding)).status).toBe(400);
    const {params} = authorizationParams(app);
    const refused = await first.browser.request(`/api/oauth/authorize?${params}`);
    expect(refused.status).toBe(400); expect(refused.headers.get("location")).toBeNull();
    expect((await resource(first.token)).status).toBe(200);
    const refreshed = await refresh(app, first.refreshToken, otherApi.baseUrl);
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const renewed = await refreshed.json() as {access_token: string; refresh_token: string};
    expect((await revoke(app, renewed.refresh_token)).status).toBe(200);
    expect((await resource(renewed.access_token)).status).toBe(401);
  });
  it.each(["code", "refresh"])("retries a %s after invalid resource without spending credentials or revoking existing access and Devices", async (operation) => {
    const app = await registered(); const first = await access(app, undefined, "connections:read devices:create");
    const device = await applicationDevice(first.token);
    const flow = await codeFor(app, first.browser, "connections:read devices:create");
    const request = (target: string, endpoint = api.baseUrl) => operation === "code"
      ? exchange(app, flow, {resource: target}, endpoint)
      : refresh(app, first.refreshToken, endpoint, {resource: target});
    const before = await schema.query("select * from oauth_provider_state order by model, id_hash");
    const denied = await request("https://wrong.example");
    expect(denied.status, await denied.clone().text()).toBe(400);
    expect(await denied.json()).toEqual({error: "invalid_target", error_description: "resource indicator is missing, or unknown"});
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect(denied.headers.get("location")).toBeNull();
    expect((await schema.query("select * from oauth_provider_state order by model, id_hash")).rows).toEqual(before.rows);
    expect((await resource(first.token)).status).toBe(200);
    expect((await deviceRead(device.access_token)).status).toBe(200);
    const retried = await request(`${api.publicOrigin}/api/platform`, otherApi.baseUrl);
    expect(retried.status, await retried.clone().text()).toBe(200);
    const issued = await retried.json() as {access_token: string; refresh_token: string};
    expect((await resource(issued.access_token)).status).toBe(200);
    expect((await refresh(app, issued.refresh_token)).status).toBe(200);
    expect((await resource(first.token)).status).toBe(200);
    expect((await deviceRead(device.access_token)).status).toBe(200);
    expect((await schema.query("select * from application_authorizations where revoked_at is not null")).rows).toHaveLength(0);
  });
  it.each(["code", "refresh"])("commits a spent-%s replay denial across every token chain and preserves replay evidence", async (operation) => {
    const app = await registered(); const first = await access(app, undefined, "connections:read devices:create");
    const device = await applicationDevice(first.token);
    const sibling = await access(app, first.browser);
    const renewed = await refresh(app, first.refreshToken);
    expect(renewed.status).toBe(200);
    const replacement = await renewed.json() as {access_token: string; refresh_token: string};
    const before = await schema.query<{expires_at: Date}>("select expires_at from oauth_provider_state where model = 'RefreshToken' and consumed_at is not null");
    expect(before.rows).toHaveLength(1);
    const replayed = await (operation === "code" ? exchange(app, first, {}, otherApi.baseUrl) : refresh(app, first.refreshToken, otherApi.baseUrl));
    expect(replayed.status, await replayed.clone().text()).toBe(400);
    expect(await replayed.json()).toMatchObject({error: "invalid_grant"});
    for (const token of [first.token, sibling.token, replacement.access_token]) expect((await resource(token)).status).toBe(401);
    expect((await deviceRead(device.access_token)).status).toBe(401);
    expect((await refresh(app, replacement.refresh_token)).status).toBe(400);
    expect((await schema.query("select revoked_at from application_authorizations where revoked_at is not null")).rows).toHaveLength(1);
    expect((await schema.query("select expires_at from oauth_provider_state where model = 'RefreshToken' and consumed_at is not null")).rows).toEqual(before.rows);
  });
  it("renews the 30-day refresh and Grant window beyond the initial month without an owner Session", async () => {
    const app = await registered(); const first = await access(app);
    const now = Date.now();
    const rows = await schema.query<{model: string; expires_at: Date}>("select model, expires_at from oauth_provider_state where model in ('RefreshToken','Grant')");
    for (const row of rows.rows) expect(row.expires_at.getTime() - now).toBeGreaterThan(30 * 86400_000 - 10_000);
    vi.useFakeTimers({toFake: ["Date"]});
    try {
      vi.setSystemTime(now + 29 * 86400_000);
      expect((await resource(first.token)).status).toBe(401);
      const second = await refresh(app, first.refreshToken, otherApi.baseUrl);
      expect(second.status, await second.clone().text()).toBe(200);
      const replacement = await second.json() as {refresh_token: string};
      vi.setSystemTime(now + 31 * 86400_000);
      const third = await refresh(app, replacement.refresh_token);
      expect(third.status, await third.clone().text()).toBe(200);
      const latest = await third.json() as {refresh_token: string};
      vi.setSystemTime(now + 61 * 86400_000);
      const expired = await refresh(app, latest.refresh_token);
      expect(expired.status).toBe(400); expect(await expired.json()).toMatchObject({error: "invalid_grant"});
    } finally { vi.useRealTimers(); }
  });
  it("expires access exactly at fifteen minutes and retains spent refreshes until their original thirty days", async () => {
    const app = await registered(); const flow = await codeFor(app);
    const now = Math.floor(Date.now() / 1000) * 1000;
    vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(now);
    try {
      const exchanged = await exchange(app, flow);
      expect(exchanged.status).toBe(200);
      const first = await exchanged.json() as {access_token: string; refresh_token: string};
      vi.setSystemTime(now + 899_000);
      expect((await resource(first.access_token)).status).toBe(200);
      vi.setSystemTime(now + 900_000);
      expect((await resource(first.access_token)).status).toBe(401);
      vi.setSystemTime(now + 86400_000);
      const second = await refresh(app, first.refresh_token);
      expect(second.status).toBe(200);
      const replacement = await second.json() as {refresh_token: string};
      await api.app.get(HousekeepingService).run("expired-provider-state", new Date(now + 29 * 86400_000));
      expect((await schema.query("select * from oauth_provider_state where model = 'RefreshToken' and consumed_at is not null")).rows).toHaveLength(1);
      vi.setSystemTime(now + 30 * 86400_000);
      await api.app.get(HousekeepingService).run("expired-provider-state", new Date());
      expect((await schema.query("select * from oauth_provider_state where model = 'RefreshToken' and consumed_at is not null")).rows).toHaveLength(0);
      expect((await refresh(app, replacement.refresh_token)).status).toBe(200);
    } finally { vi.useRealTimers(); }
  });
  it("keeps the Grant valid through the issued refresh even when persistence crosses an issuance second", async () => {
    const app = await registered(); const flow = await codeFor(app);
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), maxConnections: 1});
    const lock = await handle.pool.connect(); await lock.query("select pg_advisory_lock(8912232)");
    await schema.query(`create function gate_grant() returns trigger language plpgsql as $$ begin if NEW.model = 'Grant' then perform pg_advisory_xact_lock(8912232); end if; return NEW; end $$`);
    await schema.query(`create trigger gate_grant before update on oauth_provider_state for each row execute function gate_grant()`);
    const now = Date.now(); vi.useFakeTimers({toFake: ["Date"]});
    const request = exchange(app, flow);
    try {
      await expect.poll(async () => (await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype = 'advisory' and objid = 8912232 and not granted")).rows[0]!.n).toBe("1");
      vi.setSystemTime(now + 10_000); await lock.query("select pg_advisory_unlock(8912232)");
      const response = await request; expect(response.status).toBe(200);
      const issued = await response.json() as {refresh_token: string};
      const rows = await schema.query<{expires_at: Date}>("select expires_at from oauth_provider_state where model = 'RefreshToken' and consumed_at is null");
      vi.setSystemTime(rows.rows[0]!.expires_at.getTime() - 2000);
      expect((await refresh(app, issued.refresh_token, otherApi.baseUrl)).status).toBe(200);
    } finally {
      await lock.query("select pg_advisory_unlock(8912232)"); lock.release(); await request; await handle.close(); vi.useRealTimers();
      await schema.query("drop trigger gate_grant on oauth_provider_state"); await schema.query("drop function gate_grant()");
    }
  });
  it.each(["access", "refresh"])("revokes a whole authorization with a %s token, including sibling chains, codes and pending consent", async (kind) => {
    const standard = await createTestAccount({api, google, schema, identity: {sub: "owner", email: "owner@example.com"}});
    const app = await registered(); const first = await access(app);
    const sibling = await access(app, first.browser);
    const outstanding = await codeFor(app, first.browser);
    const waiting = await pending(app, first.browser);
    const foreign = await registered("Foreign application"); const untouched = await access(foreign, first.browser);
    const otherOwner = await access(app, await owner("other-owner"));
    const response = await revoke(app, kind === "access" ? first.token : first.refreshToken);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.text()).toBe("");
    for (const token of [first.token, sibling.token]) expect((await resource(token)).status).toBe(401);
    expect((await refresh(app, sibling.refreshToken)).status).toBe(400);
    expect((await exchange(app, outstanding)).status).toBe(400);
    expect((await waiting.browser.request(`${waiting.path}/decision`, "POST", {approve: true})).status).toBe(400);
    expect((await resource(untouched.token)).status).toBe(200);
    expect((await resource(otherOwner.token)).status).toBe(200);
    expect((await first.browser.request("/api/auth/session")).status).toBe(200);
    expect((await standard.client.get("/api/device/manifest")).status).toBe(200);
    expect((await revoke(app, first.token)).status).toBe(200);
    const reconnected = await access(app, first.browser);
    expect((await resource(reconnected.token)).status).toBe(200);
    expect((await resource(first.token)).status).toBe(401);
    const episodes = await schema.query("select revoked_at from application_authorizations where application_id = $1 order by created_at", [app.client_id]);
    expect(episodes.rows).toHaveLength(3);
    expect(episodes.rows.filter(row => row.revoked_at !== null)).toHaveLength(1);
  });
  it("does not disclose or revoke foreign-client tokens and preserves native form/client errors", async () => {
    const app = await registered(); const foreign = await registered("Foreign"); const first = await access(app);
    for (const token of [first.token, first.refreshToken, "unknown-token"]) {
      const response = await revoke(foreign, token);
      expect(response.status).toBe(200); expect(await response.text()).toBe("");
    }
    expect((await resource(first.token)).status).toBe(200);
    expect((await refresh(foreign, first.refreshToken)).status).toBe(400);
    const wrong = await revoke({...app, client_secret: "wrong"}, first.token);
    expect(wrong.status).toBe(401); expect(await wrong.json()).toMatchObject({error: "invalid_client"});
    const duplicate = await fetch(`${api.baseUrl}/api/oauth/revoke`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: "token=one&token=two"});
    expect(duplicate.status).toBe(400); expect(await duplicate.json()).toMatchObject({error: "invalid_request"});
    const oversized = await fetch(`${api.baseUrl}/api/oauth/revoke`, {method: "POST", headers: {"content-type": "application/x-www-form-urlencoded"}, body: "token=" + "a".repeat(17000)});
    expect(oversized.status).toBe(413); expect(await oversized.json()).toMatchObject({error: "invalid_request"});
    expect(oversized.headers.get("cache-control")).toBe("no-store");
    expect((await resource(first.token)).status).toBe(200);
  });
  it("refuses opposing foreign-client revokes without acquiring each other's application locks", async () => {
    const firstApp = await registered(); const secondApp = await registered("Second application");
    const first = await access(firstApp); const second = await access(secondApp, first.browser);
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), searchPath: schema.name, maxConnections: 2});
    const left = await handle.pool.connect(); const right = await handle.pool.connect();
    await left.query("begin"); await right.query("begin");
    await left.query("select id from platform_applications where id = $1 for update", [firstApp.client_id]);
    await right.query("select id from platform_applications where id = $1 for update", [secondApp.client_id]);
    const pids = [(await left.query<{pid: number}>("select pg_backend_pid() as pid")).rows[0]!.pid, (await right.query<{pid: number}>("select pg_backend_pid() as pid")).rows[0]!.pid];
    const requests = Promise.all([revoke(firstApp, second.token), revoke(secondApp, first.token, otherApi.baseUrl)]);
    try {
      await expect.poll(async () => Number((await schema.query<{n: string}>("select count(*) as n from pg_stat_activity where pg_blocking_pids(pid) && $1::int[]", [pids])).rows[0]!.n)).toBe(2);
      await left.query("commit"); await right.query("commit");
      expect((await requests).map(response => response.status)).toEqual([200, 200]);
      expect((await resource(first.token)).status).toBe(200); expect((await resource(second.token)).status).toBe(200);
    } finally {
      await left.query("rollback"); await right.query("rollback"); left.release(); right.release(); await requests; await handle.close();
    }
  });
  it.each(["/api/auth/logout", "/api/auth/sessions/terminate-all"])("keeps offline access after %s and requires a current Session for fresh consent", async (path) => {
    const app = await registered(); const first = await access(app);
    expect((await first.browser.request(path, "POST")).status).toBe(path.endsWith("logout") ? 204 : 200);
    expect((await resource(first.token)).status).toBe(200);
    expect((await refresh(app, first.refreshToken, otherApi.baseUrl)).status).toBe(200);
    const flow = await pending(app, first.browser);
    expect((await first.browser.request(`${flow.path}/details`)).status).toBe(401);
    expect((await first.browser.request(`${flow.path}/decision`, "POST", {approve: true})).status).toBe(401);
  });
  it("rotates one refresh at most once across independent API/DB connections and commits replay denial", async () => {
    const app = await registered(); const first = await access(app);
    const responses = await Promise.all([refresh(app, first.refreshToken), refresh(app, first.refreshToken, otherApi.baseUrl)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
    const winner = await responses.find(response => response.status === 200)!.json() as {access_token: string; refresh_token: string};
    expect((await resource(winner.access_token)).status).toBe(401);
    expect((await refresh(app, winner.refresh_token)).status).toBe(400);
    expect((await schema.query("select * from application_authorizations where revoked_at is not null")).rows).toHaveLength(1);
  });
  it.each(["exchange", "refresh", "approval"])("races revoke against %s without leaving a usable credential", async (operation) => {
    const app = await registered(); const first = await access(app);
    const outstanding = await codeFor(app, first.browser);
    const waiting = await pending(app, first.browser);
    const request = operation === "exchange" ? () => exchange(app, outstanding, {}, otherApi.baseUrl)
      : operation === "refresh" ? () => refresh(app, first.refreshToken, otherApi.baseUrl)
      : () => waiting.browser.request(`${waiting.path}/decision`, "POST", {approve: true});
    const [denied, raced] = await Promise.all([revoke(app, first.token), request()]);
    expect(denied.status, await denied.clone().text()).toBe(200);
    expect([200, 400]).toContain(raced.status);
    const body = await raced.json() as {access_token?: string; refresh_token?: string; redirect_to?: string};
    if (body.access_token) expect((await resource(body.access_token)).status).toBe(401);
    if (body.refresh_token) expect((await refresh(app, body.refresh_token)).status).toBe(400);
    if (body.redirect_to) {
      const resumed = await first.browser.request(new URL(body.redirect_to, api.baseUrl).pathname);
      expect(resumed.status).toBeGreaterThanOrEqual(400);
    }
    expect((await resource(first.token)).status).toBe(401);
    expect((await exchange(app, outstanding)).status).toBe(400);
    expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(0);
  });
  it("serializes concurrent owner approvals into one active episode", async () => {
    const app = await registered(); const first = await pending(app, await owner()); const second = await pending(app, await owner());
    const responses = await Promise.all([first.browser.request(`${first.path}/decision`, "POST", {approve: true}), second.browser.request(`${second.path}/decision`, "POST", {approve: true})]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(1);
  });
  it("starts concurrent owner authorizations without exhausting the API connection pool", async () => {
    const app = await registered(); const browser = await owner();
    const {params} = authorizationParams(app);
    const responses = await Promise.all(Array.from({length: 16}, () => browser.request(`/api/oauth/authorize?${params}`)));
    expect(responses.map(response => response.status)).toEqual(Array(16).fill(303));
  });
  it("keeps application and provider Session lock order for concurrent authorization and consent details across instances", async () => {
    const app = await registered(); const browser = await owner();
    await access(app, browser);
    const flow = await pending(app, browser);
    const cookie = [...browser.cookies].map(([key, value]) => `${key}=${value}`).join("; ");
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), searchPath: schema.name, maxConnections: 1});
    const lock = await handle.pool.connect();
    const requests: Promise<Response>[] = [];
    try {
      await lock.query("begin");
      await lock.query("select id_hash from oauth_provider_state where model = 'Session' for update");
      const gatePid = (await lock.query<{pid: number}>("select pg_backend_pid() as pid")).rows[0]!.pid;
      requests.push(browser.request(`/api/oauth/authorize?${authorizationParams(app).params}`));
      const blocked = () => schema.query<{pid: number}>("select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [gatePid]);
      await expect.poll(async () => (await blocked()).rows.length).toBe(1);
      const authorizePid = (await blocked()).rows[0]!.pid;
      requests.push(fetch(`${otherApi.baseUrl}${flow.path}/details`, {headers: {cookie}, redirect: "manual"}));
      // Before the fix both wait on Session; after it, details waits on authorize's application lock.
      await expect.poll(async () => (await schema.query<{pid: number}>("select pid from pg_stat_activity where pg_blocking_pids(pid) && $1::int[]", [[gatePid, authorizePid]])).rows.length).toBe(2);
      await lock.query("commit");
      expect((await Promise.all(requests)).map(response => response.status)).toEqual([303, 200]);
    } finally {
      await lock.query("rollback"); lock.release(); await Promise.allSettled(requests); await handle.close();
    }
  });
  it("keeps active episodes and Devices when additional scopes receive explicit consent", async () => {
    const app = await registered("Authoritative application");
    const fixture = await createTestAccount({api, google, schema, identity: {sub: "repeat", email: "repeat@example.com"}, deviceName: "Standard laptop"});
    const browser = await owner("repeat");
    await access(app, browser);
    const before = await browser.request("/api/dashboard/devices");
    const devices = await before.json();
    const original = (await schema.query("select id from application_authorizations")).rows[0]!.id;
    const flow = await pending(app, browser, "connections:read devices:create");
    const details = await browser.request(`${flow.path}/details?name=Forged&scope=other&account_id=foreign`);
    expect(await details.json()).toMatchObject({application: {name: "Authoritative application"}, scopes: ["connections:read", "devices:create"]});
    expect((await browser.request(`${flow.path}/decision`, "POST", {approve: true, account_id: fixture.accountId, scopes: ["other"]})).status).toBe(400);
    expect((await schema.query("select scopes from application_authorizations")).rows[0]!.scopes).toEqual(["connections:read"]);
    expect((await browser.request(`${flow.path}/decision`, "POST", {approve: true})).status).toBe(200);
    expect((await schema.query("select id, scopes from application_authorizations")).rows).toEqual([{id: original, scopes: ["connections:read", "devices:create"]}]);
    expect(await (await browser.request("/api/dashboard/devices")).json()).toEqual(devices);
  });
  it("requires a current owner after logout despite residual provider cookies, and rejects expired pending state", async () => {
    const app = await registered();
    const browser = await owner("logged-out");
    await access(app, browser);
    expect((await browser.request("/api/auth/logout", "POST", {})).status).toBe(204);
    const flow = await pending(app, browser);
    expect((await browser.request(flow.path)).status).toBe(303);
    expect((await browser.request(`${flow.path}/details`)).status).toBe(401);
    expect((await browser.request(`${flow.path}/decision`, "POST", {approve: true})).status).toBe(401);
    await schema.query("update oauth_provider_state set expires_at = now() - interval '1 second' where model = 'Interaction'");
    expect((await browser.request(flow.path)).status).toBe(400);
    const current = await owner("logged-out");
    for (const [key, value] of browser.cookies) if (key.startsWith("moat8_oauth")) current.cookies.set(key, value);
    expect((await current.request(`${flow.path}/details`)).status).toBe(400);
    expect((await current.request(`${flow.path}/decision`, "POST", {approve: true})).status).toBe(400);
  });
  it("rejects wrong secrets and the stored digest without spending the code; correct secret works on another instance", async () => {
    const app = await registered(); const flow = await codeFor(app);
    const hash = (await schema.query<{secret_hash: string}>("select secret_hash from platform_applications")).rows[0]!.secret_hash;
    for (const secret of ["wrong", hash]) {
      const response = await exchange({...app, client_secret: secret}, flow);
      expect(response.status).toBe(401); expect(await response.json()).toMatchObject({error: "invalid_client"});
    }
    expect((await exchange(app, flow, {}, otherApi.baseUrl)).status).toBe(200);
    expect((await exchange(app, flow)).status).toBe(400);
  });
  it("refuses invalid S256, callback and foreign client while preserving a valid code", async () => {
    const app = await registered(); const foreign = await registered("Other application"); const flow = await codeFor(app);
    expect((await exchange(app, flow, {code_verifier: "wrong"})).status).toBe(400);
    expect((await exchange(app, flow, {redirect_uri: "https://client.example/callback/extra"})).status).toBe(400);
    expect((await exchange(foreign, flow)).status).toBe(400);
    expect((await exchange(app, flow)).status).toBe(200);
  });
  it("races one code across two independent API/DB pools; at most one response succeeds", async () => {
    const app = await registered(); const flow = await codeFor(app);
    const responses = await Promise.all([exchange(app, flow), exchange(app, flow, {}, otherApi.baseUrl)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
    expect((await exchange(app, flow)).status).toBe(400);
  });
  it.each([["AccessToken", false], ["AccessToken", true], ["RefreshToken", false], ["RefreshToken", true]] as const)("rolls code consumption and %s issuance back on storage failure (deferred=%s)", async (model, deferred) => {
    const app = await registered(); const flow = await codeFor(app);
    await schema.query(`create function fail_issuance() returns trigger language plpgsql as $$ begin if NEW.model = '${model}' then raise exception 'injected storage failure'; end if; return NEW; end $$`);
    await schema.query(deferred ? `create constraint trigger fail_issuance after insert on oauth_provider_state deferrable initially deferred for each row execute function fail_issuance()` : `create trigger fail_issuance before insert on oauth_provider_state for each row execute function fail_issuance()`);
    try {
      const response = await exchange(app, flow);
      expect(response.status, await response.clone().text()).toBe(500);
      expect(await response.json()).toMatchObject({error: "server_error"});
      expect((await schema.query("select * from oauth_provider_state where model = 'AccessToken'")).rows).toHaveLength(0);
      expect((await schema.query("select * from oauth_provider_state where model = 'RefreshToken'")).rows).toHaveLength(0);
    } finally {
      await schema.query("drop trigger fail_issuance on oauth_provider_state"); await schema.query("drop function fail_issuance()");
    }
    expect((await exchange(app, flow)).status).toBe(200);
  });
  it.each([false, true])("rolls refresh consumption, renewal and issuance back on storage failure (deferred=%s)", async (deferred) => {
    const app = await registered(); const first = await access(app);
    await schema.query(`create function fail_refresh() returns trigger language plpgsql as $$ begin if NEW.model = 'RefreshToken' then raise exception 'injected refresh failure'; end if; return NEW; end $$`);
    await schema.query(deferred ? `create constraint trigger fail_refresh after insert on oauth_provider_state deferrable initially deferred for each row execute function fail_refresh()` : `create trigger fail_refresh before insert on oauth_provider_state for each row execute function fail_refresh()`);
    try {
      const response = await refresh(app, first.refreshToken);
      expect(response.status).toBe(500); expect(await response.json()).toMatchObject({error: "server_error"});
      expect((await schema.query("select * from oauth_provider_state where model = 'RefreshToken'")).rows).toHaveLength(1);
      expect((await schema.query("select * from oauth_provider_state where consumed_at is not null and model = 'RefreshToken'")).rows).toHaveLength(0);
    } finally { await schema.query("drop trigger fail_refresh on oauth_provider_state"); await schema.query("drop function fail_refresh()"); }
    expect((await refresh(app, first.refreshToken, otherApi.baseUrl)).status).toBe(200);
  });
  it.each([false, true])("rolls failed revoke/replay persistence back and retries the protective denial (deferred=%s)", async (deferred) => {
    const app = await registered(); const first = await access(app);
    const refreshed = await refresh(app, first.refreshToken);
    const replacement = await refreshed.json() as {access_token: string; refresh_token: string};
    await schema.query(`create function fail_revoke() returns trigger language plpgsql as $$ begin raise exception 'injected revoke failure'; end $$`);
    await schema.query(deferred ? `create constraint trigger fail_revoke after update on application_authorizations deferrable initially deferred for each row execute function fail_revoke()` : `create trigger fail_revoke before update on application_authorizations for each row execute function fail_revoke()`);
    try {
      for (const request of [() => revoke(app, first.token), () => refresh(app, first.refreshToken)]) {
        const response = await request();
        expect(response.status, await response.clone().text()).toBe(500); expect(await response.json()).toMatchObject({error: "server_error"});
        expect((await resource(replacement.access_token)).status).toBe(200);
        expect((await schema.query("select * from application_authorizations where revoked_at is null")).rows).toHaveLength(1);
      }
    } finally { await schema.query("drop trigger fail_revoke on application_authorizations"); await schema.query("drop function fail_revoke()"); }
    const replay = await refresh(app, first.refreshToken, otherApi.baseUrl);
    expect(replay.status).toBe(400); expect(await replay.json()).toMatchObject({error: "invalid_grant"});
    expect((await resource(replacement.access_token)).status).toBe(401);
  });

  it.each(["code", "refresh"])("does not deliver a %s success response until PostgreSQL COMMIT has finished", async (operation) => {
    const app = await registered(); const flow = await codeFor(app);
    const first = operation === "refresh" ? await access(app, flow.browser) : undefined;
    const before = (await schema.query("select * from oauth_provider_state where model = 'AccessToken'")).rows.length;
    const handle = createDatabaseHandle({connectionString: requireDatabaseUrl(), maxConnections: 1});
    const lock = await handle.pool.connect();
    await lock.query("select pg_advisory_lock(8912231)");
    await schema.query(`create function gate_commit() returns trigger language plpgsql as $$ begin if NEW.model = 'AccessToken' then perform pg_advisory_xact_lock(8912231); end if; return NEW; end $$`);
    await schema.query(`create constraint trigger gate_commit after insert on oauth_provider_state deferrable initially deferred for each row execute function gate_commit()`);
    let received = false;
    const response = (first ? refresh(app, first.refreshToken) : exchange(app, flow)).then(r => {received = true; return r;});
    try {
      await expect.poll(async () => (await schema.query<{n: string}>("select count(*) as n from pg_locks where locktype = 'advisory' and objid = 8912231 and not granted")).rows[0]!.n).toBe("1");
      expect(received).toBe(false);
      expect((await schema.query("select * from oauth_provider_state where model = 'AccessToken'")).rows).toHaveLength(before);
      await lock.query("select pg_advisory_unlock(8912231)");
      const committed = await response;
      expect(committed.status).toBe(200);
      const {access_token} = await committed.json() as {access_token: string};
      expect((await fetch(`${otherApi.baseUrl}/api/platform/connections`, {headers: bearer(access_token)})).status).toBe(200);
    } finally {
      await lock.query("select pg_advisory_unlock(8912231)"); lock.release(); await handle.close(); await response;
      await schema.query("drop trigger gate_commit on oauth_provider_state"); await schema.query("drop function gate_commit()");
    }
  });
  it("keeps replayable provider state encrypted with hashed lookup keys, and secrets absent even after decryption", async () => {
    const app = await registered(); const result = await access(app);
    const rows = await schema.query<{model: string; id_hash: string; payload_encrypted: Buffer}>("select * from oauth_provider_state");
    const snapshot = JSON.stringify(rows.rows);
    for (const value of [result.code, result.token, app.client_secret]) expect(snapshot).not.toContain(value);
    const cipher = new AesGcmCredentialCipher("test-credential-encryption-key-that-is-long-enough");
    for (const row of rows.rows) {
      expect(row.id_hash).toMatch(/^[0-9a-f]{64}$/);
      const plain = await cipher.decrypt(row.payload_encrypted, {purpose: "oauth-provider-state", model: row.model, idHash: row.id_hash});
      expect(plain).not.toContain(app.client_secret);
      await expect(cipher.decrypt(row.payload_encrypted, {purpose: "oauth-provider-state", model: "OtherModel", idHash: row.id_hash})).rejects.toThrow();
      await expect(cipher.decrypt(row.payload_encrypted, {purpose: "oauth-provider-state", model: row.model, idHash: "0".repeat(64)})).rejects.toThrow();
    }
    expect(rows.rows.some(r => r.model === "AccessToken")).toBe(true);
  });
  it("binds consent to owner, interaction URI, cookies, CSRF and recent authentication", async () => {
    const app = await registered(); const browser = await owner(); const flow = await pending(app, browser);
    const other = await owner("other");
    for (const [key,value] of browser.cookies) if (key.startsWith("moat8_oauth")) other.cookies.set(key,value);
    expect((await other.request(`${flow.path}/details`)).status).toBe(403);
    expect((await browser.request(`/api/oauth/interactions/wrong/details`)).status).toBe(400);
    expect((await browser.request(`${flow.path}/decision`, "POST", {approve: true}, {"x-moat8-csrf": "wrong"})).status).toBe(403);
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");
    const stale = await browser.request(`${flow.path}/decision`, "POST", {approve: true});
    expect(stale.status).toBe(403); expect(await stale.json()).toMatchObject({error: "step_up_required"});
    expect((await schema.query("select * from application_authorizations")).rows).toHaveLength(0);
    browser.cookies.delete("moat8_oauth_interaction");
    expect((await browser.request(`${flow.path}/details`)).status).toBe(400);
  });
  it("denial returns access_denied only to the validated callback and leaves no authorization", async () => {
    const app = await registered(); const flow = await pending(app, await owner());
    const decision = await flow.browser.request(`${flow.path}/decision`, "POST", {approve: false});
    expect(decision.status).toBe(200);
    const {redirect_to} = await decision.json() as {redirect_to: string};
    const resumed = await flow.browser.request(new URL(redirect_to, api.baseUrl).pathname);
    expect(resumed.status).toBe(303);
    const target = new URL(resumed.headers.get("location")!);
    expect(target.origin).toBe("https://client.example"); expect(target.searchParams.get("error")).toBe("access_denied");
    expect((await schema.query("select * from application_authorizations")).rows).toHaveLength(0);
  });
  it("preserves OAuth errors and validation order for malformed authorization input", async () => {
    const app = await registered(); const browser = await owner();
    const cases: {key: string; value: string | null; error: string; description: string}[] = [
      ...[null, ""].map(value => ({key: "redirect_uri", value, error: "invalid_request", description: "redirect_uri is required"})),
      ...[null, "", "x".repeat(513)].map(value => ({key: "state", value, error: "invalid_request", description: "state must contain 1 to 512 characters"})),
      ...[null, "token"].map(value => ({key: "response_type", value, error: "invalid_request", description: "Only code/query is supported"})),
      ...["", "form_post"].map(value => ({key: "response_mode", value, error: "invalid_request", description: "Only code/query is supported"})),
      ...[null, "plain"].map(value => ({key: "code_challenge_method", value, error: "invalid_request", description: "S256 is required"})),
      ...[null, "", "openid", " connections:read", "connections:read ", "connections:read  devices:create", "connections:read\tdevices:create"].map(value => ({key: "scope", value, error: "invalid_scope", description: "Unsupported scope"})),
    ];
    for (const row of cases) {
      const {params} = authorizationParams(app);
      if (row.value === null) params.delete(row.key); else params.set(row.key, row.value);
      const response = await browser.request(`/api/oauth/authorize?${params}`);
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toEqual({error: row.error, error_description: row.description});
    }
    const {params} = authorizationParams(app, "unsupported"); params.set("state", "");
    const response = await browser.request(`/api/oauth/authorize?${params}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({error: "invalid_request", error_description: "state must contain 1 to 512 characters"});
  });
  it("leaves duplicate authorization parameters visible to the provider", async () => {
    const app = await registered(); const browser = await owner();
    for (const key of ["redirect_uri", "state", "response_type", "response_mode", "code_challenge_method", "scope"]) {
      const {params} = authorizationParams(app); params.set("response_mode", "query");
      params.append(key, params.get(key)!);
      const response = await browser.request(`/api/oauth/authorize?${params}`);
      if (response.status === 303) {
        const callback = new URL(response.headers.get("location")!);
        expect(callback.origin).toBe("https://client.example");
        expect(callback.searchParams.get("error"), key).toBe("invalid_request");
        expect(callback.searchParams.has("code")).toBe(false);
      } else {
        expect(response.status, key).toBe(400);
        expect(await response.json()).toMatchObject({error: "invalid_request"});
      }
    }
  });
  it("accepts boundary state length, explicit query mode and the provider resource parameter", async () => {
    const app = await registered(); const browser = await owner();
    const {params} = authorizationParams(app, "connections:read devices:create");
    const state = "x".repeat(512);
    params.set("state", state); params.set("response_mode", "query");
    params.set("resource", `${api.publicOrigin}/api/platform`);
    const started = await browser.request(`/api/oauth/authorize?${params}`);
    expect(started.status).toBe(303);
    const path = new URL(started.headers.get("location")!, api.baseUrl).pathname;
    expect((await browser.request(`${path}/details`)).status).toBe(200);
    const approved = await browser.request(`${path}/decision`, "POST", {approve: true});
    expect(approved.status).toBe(200);
    const {redirect_to} = await approved.json() as {redirect_to: string};
    const resumed = await browser.request(new URL(redirect_to, api.baseUrl).pathname);
    expect(resumed.status).toBe(303);
    const callback = new URL(resumed.headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe(state);
    expect(callback.searchParams.get("code")).toBeTruthy();
  });
  it("rejects malformed stored interaction fields before lookup or consent", async () => {
    const app = await registered(); const browser = await owner();
    const cipher = new AesGcmCredentialCipher("test-credential-encryption-key-that-is-long-enough");
    for (const changed of [{client_id: "not-a-uuid"}, {redirect_uri: ["https://client.example/callback"]}, {scope: ["connections:read"]}]) {
      const flow = await pending(app, browser);
      const idHash = createHash("sha256").update(flow.path.split("/").at(-1)!).digest("hex");
      const rows = await schema.query<{id_hash: string; payload_encrypted: Buffer}>("select id_hash, payload_encrypted from oauth_provider_state where model = 'Interaction' and id_hash = $1", [idHash]);
      expect(rows.rows).toHaveLength(1);
      const row = rows.rows[0]!;
      const context = {purpose: "oauth-provider-state", model: "Interaction", idHash: row.id_hash} as const;
      const payload = JSON.parse(await cipher.decrypt(row.payload_encrypted, context)) as {params: Record<string, unknown>};
      Object.assign(payload.params, changed);
      await schema.query("update oauth_provider_state set payload_encrypted = $1 where model = 'Interaction' and id_hash = $2", [await cipher.encrypt(JSON.stringify(payload), context), row.id_hash]);
      for (const [method, suffix, body] of [["GET", "details", undefined], ["POST", "decision", {approve: true}]] as const) {
        const response = await browser.request(`${flow.path}/${suffix}`, method, body);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({error: "validation_failed", message: "Invalid interaction"});
      }
    }
  });
  it("requires exact callbacks, bounded state, S256 and supported scope/audience before access", async () => {
    const app = await registered(); const browser = await owner();
    for (const changed of [
      {client_id: "not-a-uuid"}, {client_id: ""}, {client_id: "00000000-0000-4000-8000-000000000000"},
      {redirect_uri: "https://attacker.example/callback"}, {redirect_uri: "https://client.example/callback/other"},
      {redirect_uri: ""}, {state: ""}, {state: "x".repeat(513)}, {code_challenge_method: "plain"},
      {scope: "openid"}, {resource: "https://attacker.example"}, {response_mode: "form_post"},
    ]) {
      const {params} = authorizationParams(app); for (const [key,value] of Object.entries(changed)) params.set(key,value);
      const response = await browser.request(`/api/oauth/authorize?${params}`);
      const location = response.headers.get("location");
      expect(response.status).toBeLessThan(500);
      if (location) {const callback = new URL(location); expect(callback.origin).toBe("https://client.example"); expect(callback.searchParams.has("code")).toBe(false);}
      else expect(response.status).toBeGreaterThanOrEqual(400);
    }
    const duplicateParams = authorizationParams(app).params; duplicateParams.append("client_id", app.client_id);
    const duplicate = await browser.request(`/api/oauth/authorize?${duplicateParams}`);
    expect(duplicate.status).toBe(400); expect(await duplicate.json()).toMatchObject({error: "invalid_request"});
    const noCallback = await command("create", "--name", "No callback");
    const {params} = authorizationParams(noCallback);
    const response = await browser.request(`/api/oauth/authorize?${params}`);
    expect(response.status).toBe(400); expect(response.headers.get("location")).toBeNull();
    for (const url of ["http://client.example/cb", "https://user:pass@client.example/cb", "https://client.example/cb#fragment", "https://*.example/cb", "https://client.example/*"]) await expect(command("callbacks", "add", "--client", app.client_id, "--url", url)).rejects.toThrow();
  });
  it("preserves duplicate OAuth form parameters and rejects unimplemented grants/routes", async () => {
    const app = await registered(); const flow = await codeFor(app);
    const response = await fetch(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: `grant_type=authorization_code&code=${flow.code}&code=duplicate&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&code_verifier=${flow.verifier}`});
    expect(response.status).toBe(400); expect(await response.json()).toMatchObject({error: "invalid_request"});
    expect((await exchange(app, flow, {grant_type: "refresh_token"})).status).toBe(400);
    expect((await exchange(app, flow, {grant_type: "client_credentials"})).status).toBe(400);
    for (const path of ["reg", "me", "device/auth", "introspection"]) expect((await fetch(`${api.baseUrl}/api/oauth/${path}`, {method: "POST"})).status).toBe(404);
    const metadata = await fetch(`${api.baseUrl}/api/oauth/.well-known/openid-configuration`, {headers: {"x-forwarded-proto": "https"}});
    const body = await metadata.json() as Record<string, unknown>;
    expect(body.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(body.response_modes_supported).toEqual(["query"]);
    expect(body.scopes_supported).toEqual(platformScopeSchema.options);
    expect(body.token_endpoint_auth_methods_supported).toEqual(["client_secret_basic"]);
    expect(body.revocation_endpoint).toBe(`${api.publicOrigin}/api/oauth/revoke`);
    expect(body.revocation_endpoint_auth_methods_supported).toEqual(["client_secret_basic"]);
    expect(body).not.toHaveProperty("userinfo_endpoint");
  });
  it("refuses expired codes/access independently of bounded cleanup", async () => {
    const app = await registered(); const result = await access(app);
    const code = await codeFor(app, result.browser);
    await schema.query("update oauth_provider_state set expires_at = now() - interval '1 second' where model in ('AuthorizationCode','AccessToken')");
    expect((await exchange(app, code)).status).toBe(400);
    expect((await fetch(`${api.baseUrl}/api/platform/connections`, {headers: bearer(result.token)})).status).toBe(401);
    const before = (await schema.query<{n: string}>("select count(*) as n from oauth_provider_state where expires_at <= now()")).rows[0]!.n;
    expect(Number(before)).toBeGreaterThan(0);
    const swept = await api.app.get(HousekeepingService).run("expired-provider-state", new Date());
    expect(swept.collected).toBeGreaterThan(0); expect(swept.collected).toBeLessThanOrEqual(500);
    expect((await schema.query("select * from oauth_provider_state where expires_at <= now()")).rows).toHaveLength(0);
  });

  it("never falls back to a valid owner cookie when an invalid Bearer header is supplied", async () => {
    const browser = await owner();
    expect((await browser.request("/api/dashboard/account", "GET", undefined, {authorization: "Bearer"})).status).toBe(401);
    expect((await browser.request("/api/dashboard/account", "GET", undefined, {authorization: "Bearer invalid"})).status).toBe(401);
  });

  it("preserves OAuth JSON and no-store for a chunked oversized token form", async () => {
    const response = await new Promise<{status: number; headers: Record<string, string | string[] | undefined>; body: string}>((resolve, reject) => {
      const req = httpRequest(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {"content-type": "application/x-www-form-urlencoded"}}, res => {
        let body = ""; res.on("data", chunk => {body += String(chunk);}); res.on("end", () => resolve({status: res.statusCode!, headers: res.headers, body}));
      });
      req.on("error", reject); req.write("a".repeat(8192)); req.end("b".repeat(9000));
    });
    expect(response.status).toBe(413); expect(JSON.parse(response.body)).toMatchObject({error: "invalid_request"});
    expect(response.headers["cache-control"]).toBe("no-store");
  });
  it("sets secure interaction cookies behind the same trusted HTTPS ingress as the existing Session", async () => {
    const browser = await owner(); const app = await registered();
    const production = await bootApi({schema: schema.name, env: {NODE_ENV: "production", GOOGLE_SOURCE_CLIENT_ID: "production-source", GOOGLE_SOURCE_CLIENT_SECRET: "production-source-secret", OAUTH_JWKS: api.app.get(ConfigService).config.oauthJwks!}});
    try {
      const {params} = authorizationParams(app);
      const response = await fetch(`${production.baseUrl}/api/oauth/authorize?${params}`, {redirect: "manual", headers: {cookie: `${production.cookies.session}=${browser.cookies.get(api.cookies.session)!}`, "x-forwarded-proto": "https"}});
      expect(response.status, await response.clone().text()).toBe(303);
      const interaction = response.headers.getSetCookie().find(value => value.startsWith("moat8_oauth_interaction="));
      expect(interaction).toMatch(/; secure/i); expect(interaction).toMatch(/; httponly/i); expect(interaction).toMatch(/; samesite=lax/i);
    } finally { await production.close(); }
  });
  it("isolates Account data and credential surfaces, and returns only visible Connection metadata", async () => {
    const first = await createTestAccount({api, google, schema, identity: {sub: "first", email: "first@example.com"}});
    const second = await createTestAccount({api, google, schema, identity: {sub: "second", email: "second@example.com"}});
    const mine = await aConnection(schema, first.scope, {sourceType: "removed-source", accountLabel: null});
    await aConnection(schema, first.scope, {state: "connecting"}); await aConnection(schema, first.scope, {state: "disconnected"});
    await aConnection(schema, second.scope, {accountLabel: "Other private connection"});
    const browser = await owner("first"); const app = await registered(); const result = await access(app, browser);
    const response = await fetch(`${api.baseUrl}/api/platform/connections?vault_id=${second.scope.vaultId}`, {headers: bearer(result.token)});
    expect(response.status).toBe(200); expect(await response.json()).toEqual({connections: [{id: mine, source_type: "removed-source", name: "removed-source", status: "active"}]});
    for (const path of ["/api/dashboard/account", "/api/device/manifest"]) expect((await fetch(`${api.baseUrl}${path}`, {headers: bearer(result.token)})).status).toBe(401);
    expect((await browser.request("/api/platform/connections")).status).toBe(401);
    expect((await fetch(`${api.baseUrl}/api/platform/connections`, {headers: bearer(first.accessToken)})).status).toBe(401);
    const insufficient = await access(app, browser, "devices:create");
    expect((await fetch(`${api.baseUrl}/api/platform/connections`, {headers: bearer(insufficient.token)})).status).toBe(403);
    // Repeated consent associates several provider Grants with one active episode, retaining approved scopes.
    const episodes = await schema.query<{scopes: string[]}>("select scopes from application_authorizations");
    expect(episodes.rows).toEqual([{scopes: ["connections:read", "devices:create"]}]);
  });

  it("denies deleting Accounts and removes owned authorization/provider state while keeping the global application", async () => {
    const other = await createTestAccount({api, google, schema, identity: {sub: "unrelated", email: "unrelated@example.com"}});
    const app = await registered(); const result = await access(app, undefined, "connections:read devices:create");
    const device = await applicationDevice(result.token);
    const pendingCode = await (await applicationCode(result.token)).json() as {code: string};
    expect((await refresh(app, result.refreshToken)).status).toBe(200);
    await pending(app, result.browser);
    const account = (await schema.query<{account_id: string}>("select account_id from application_authorizations")).rows[0]!.account_id;
    await schema.query("insert into billing_accounts (account_id, deleting) values ($1, true) on conflict (account_id) do update set deleting = true", [account]);
    const denied = await fetch(`${api.baseUrl}/api/platform/connections`, {headers: bearer(result.token)});
    expect(denied.status).toBe(409);
    await schema.query("delete from accounts where id = $1", [account]);
    expect((await schema.query("select * from application_authorizations")).rows).toHaveLength(0);
    expect((await schema.query("select * from oauth_provider_state")).rows).toHaveLength(0);
    expect((await schema.query("select * from platform_applications")).rows).toHaveLength(1);
    expect((await schema.query("select * from devices where kind = 'application'")).rows).toHaveLength(0);
    expect((await schema.query("select * from setup_codes where kind = 'application'")).rows).toHaveLength(0);
    expect((await deviceRead(device.access_token)).status).toBe(401);
    expect((await redeemApplicationCode(pendingCode.code)).status).toBe(401);
    expect((await other.client.get("/api/device/manifest")).status).toBe(200);
    expect((await fetch(`${api.baseUrl}/api/platform/connections`, {headers: bearer(result.token)})).status).toBe(401);
  });

  it("refuses malformed client ids and callback removal before code exchange", async () => {
    const app = await registered(); const flow = await codeFor(app);
    expect((await exchange({...app, client_id: "-".repeat(36)}, flow)).status).toBe(401);
    await schema.query("update platform_applications set callbacks = '[\"https://client.example/new\"]'::jsonb");
    const response = await exchange(app, flow);
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.json()).toMatchObject({error: "invalid_grant"});
  });

  it("refuses residual provider identity after an Account switch and retains the real Session owner's cleanup reference", async () => {
    const app = await registered(); const first = await access(app);
    const account = (await schema.query<{account_id: string}>("select account_id from application_authorizations")).rows[0]!.account_id;
    const other = await owner("switched");
    for (const [key,value] of first.browser.cookies) if (key.startsWith("moat8_oauth")) other.cookies.set(key,value);
    const flow = await pending(app, other);
    expect((await other.request(`${flow.path}/details`)).status).toBe(403);
    expect((await schema.query<{account_id: string}>("select account_id from oauth_provider_state where model = 'Session'")).rows).toEqual([{account_id: account}]);
    await schema.query("delete from accounts where id = $1", [account]);
    expect((await schema.query("select * from oauth_provider_state where model = 'Session'")).rows).toHaveLength(0);
  });

});
