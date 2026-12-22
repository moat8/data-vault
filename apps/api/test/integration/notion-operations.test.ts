import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { CredentialsRepository } from "../../src/modules/connections/credentials.repository.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineNotionSource } from "../../src/modules/ingestion/sources/notion/notion.js";
import { ApplicationsRepository } from "../../src/modules/platform/unscoped/applications.repository.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeNotion, type FakeNotion } from "../support/fake-notion.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

import type { HttpRequest, HttpExchangeHooks } from "../../src/modules/ingestion/transport.js";

const target = vi.hoisted(() => ({host: "", timeoutMs: undefined as number | undefined, responseBytes: undefined as number | undefined}));
vi.mock(import("../../src/modules/ingestion/transport.js"), async original => {
  const actual = await original();
  const {toLoopback} = await import("../support/vendored-under-test.js");
  return {...actual, FetchHttpTransport: class extends toLoopback(actual.FetchHttpTransport, "api.notion.com", target) {
    override send(request: HttpRequest, hooks?: HttpExchangeHooks) {
      return super.send({...request, ...(target.timeoutMs === undefined ? {} : {timeoutMs: target.timeoutMs}), ...(target.responseBytes === undefined ? {} : {maxResponseBytes: target.responseBytes})}, hooks);
    }
  }};
});
const PAGE = "Ab000000-0000-4000-8000-000000000001";
const SOURCE = "notion-direct-under-test";
const CLIENT = "notion-direct-client";
const WORKSPACE = "00000000-0000-4000-8000-000000000002";
const USER = "00000000-0000-4000-8000-000000000003";
const nativePage = {object: "page", id: PAGE, properties: JSON.parse('{"my_property":{"number":1},"myProperty":{"number":2},"__proto__":{"rich_text":[]},"constructor":{"number":3}}')};

describeIntegration("Notion direct structured reads, inserts, updates and Markdown", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, otherApi: TestApi, google: FakeGoogle, notion: FakeNotion;
  let own: TestAccountFixture;
  let connection: string, token: string;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    notion = await startFakeNotion({clientId: CLIENT, clientSecret: "local-secret", workspaceId: WORKSPACE, workspaceName: "Local Notion", userId: USER});
    target.host = notion.host;
    const options = {schema: schema.name, googleUrl: google.url, env: {
      SOURCE_OPERATIONS_ENABLED: "true",
      SOURCE_OPERATIONS_JOURNAL_KEY: "17".repeat(32),
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "notion-test", use: "sig", alg: "EdDSA"}]}),
    }};
    api = await bootApi(options);
    otherApi = await bootApi(options);
    for (const server of [api, otherApi]) Object.assign(server.app.get(ConfigService).config, {notionSourceClientId: CLIENT, notionSourceClientSecret: "local-secret"});
    const plugin = defineNotionSource({backendDir: "/unused"});
    for (const server of [api, otherApi]) server.app.get(SourceRegistry).register({...plugin, sourceType: SOURCE, instructions: undefined, authKind: {...plugin.authKind, authorizationEndpoint: `${notion.origin}/v1/oauth/authorize`, tokenEndpoint: notion.tokenEndpoint} as typeof plugin.authKind, budget: {"api.notion.com": {quota: "notion-direct-test", capacity: 100, refillPerMinute: 6000, costPerCall: 1}}});
  });
  beforeEach(async () => {
    target.timeoutMs = undefined;
    target.responseBytes = undefined;
    notion.reset();
    api.resetRegistrationLimit();
    otherApi.resetRegistrationLimit();
    await dropRateLimitKeys(api.queuePrefix);
    own = await createTestAccount({api, google, schema, identity: {sub: "notion-direct-owner", email: "notion-direct-owner@example.com"}});
    connection = await aConnection(schema, own.scope, {sourceType: SOURCE, providerAccountId: WORKSPACE});
    await schema.query("update connections set credential_owner_id=$2, granted_scopes='[]'::jsonb where id=$1", [connection, USER]);
    await api.app.get(CredentialStore).attach(own.scope, connection, {kind: "oauth2-access-only", oauthClientId: CLIENT, secret: JSON.stringify({accessToken: notion.grant(), refreshToken: "unused-access-only-refresh"})});
    const repository = new ApplicationsRepository(api.app.get(DatabaseService).db);
    const app = await repository.create("Notion test application");
    const redirect = "https://notion-client.example/callback";
    await repository.addCallback(app.client_id, redirect);
    const cookies = new Map([[api.cookies.session, own.browser.session!], [api.cookies.csrf, own.browser.csrf!]]);
    async function browser(path: string, body?: object) {
      const response = await fetch(`${api.baseUrl}${path}`, {method: body ? "POST" : "GET", redirect: "manual", headers: {
        cookie: [...cookies].map(([k,v]) => `${k}=${v}`).join("; "),
        ...(body ? {origin: api.publicOrigin, "x-moat8-vault": own.scope.vaultId, "x-moat8-csrf": own.browser.csrf!, "content-type": "application/json"} : {}),
      }, ...(body ? {body: JSON.stringify(body)} : {})});
      for (const cookie of response.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1));}
      return response;
    }
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({client_id: app.client_id, redirect_uri: redirect, response_type: "code", scope: "sources:execute", state: "notion-client-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const start = await browser(`/api/oauth/authorize?${params}`);
    expect(start.status, await start.clone().text()).toBe(303);
    const path = new URL(start.headers.get("location")!, api.baseUrl).pathname;
    const decision = await browser(`${path}/decision`, {approve: true});
    expect(decision.status, await decision.clone().text()).toBe(200);
    const resume = await browser(new URL((await decision.json() as {redirect_to: string}).redirect_to, api.baseUrl).pathname);
    const code = new URL(resume.headers.get("location")!).searchParams.get("code")!;
    const exchanged = await fetch(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier})});
    expect(exchanged.status, await exchanged.clone().text()).toBe(200);
    token = (await exchanged.json() as {access_token: string}).access_token;
  });
  afterAll(async () => {await otherApi?.close(); await api?.close(); await notion?.close(); await google?.close();});
  const headers = () => ({authorization: `Bearer ${token}`, "content-type": "application/json"});
  const invoke = (operation: string, input: object, server = api, key?: string) => fetch(`${server.baseUrl}/api/platform/source-connections/${connection}/operations/${operation}`, {method: "POST", headers: {...headers(), ...(key ? {"Idempotency-Key": key} : {})}, body: JSON.stringify({input})});
  const write = (operation: string, input: object, key = "notion-write", server = api) => fetch(`${server.baseUrl}/api/platform/source-connections/${connection}/operations/${operation}`, {method: "POST", headers: {...headers(), "idempotency-key": key}, body: JSON.stringify({input})});

  it("creates an empty page outside Manifest with the selected parent and no template", async () => {
    notion.answer(r => r.pathname === "/v1/pages", {status: 200, body: nativePage});
    const response = await write("pages.create", {body: {parent: {page_id: WORKSPACE}}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({effect: "write", outcome: "succeeded", result_available: true, result: nativePage});
    expect(notion.requests).toHaveLength(1);
    expect(notion.requests[0]).toMatchObject({method: "POST", pathname: "/v1/pages", notionVersion: "2026-03-11"});
    expect(JSON.parse(notion.requests[0]!.body)).toEqual({parent: {page_id: WORKSPACE}});
    expect((await schema.query("select count(*)::int as count from manifest_files where connection_id=$1", [connection])).rows).toEqual([{count: 0}]);
  });

  it("creates a data-source row with native collision keys and new blocks without rewriting or fetching references", async () => {
    const body = {parent: {type: "data_source_id", data_source_id: WORKSPACE}, properties: JSON.parse('{"my_property":{"number":1},"myProperty":{"number":2},"__proto__":{"number":1},"constructor":{"number":3},"formula":{"title":[{"text":{"content":"untouched title"}}]}}'), children: [{type: "paragraph", paragraph: {rich_text: [{text: {content: " private text "}}]}}, {type: "image", image: {type: "external", external: {url: "https://never-fetch.example/image.png"}}}], icon: {type: "emoji", emoji: "🌿"}, cover: null};
    notion.answer(() => true, {status: 200, body: nativePage});
    const response = await write("pages.create", {body});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result: nativePage});
    expect(notion.requests).toHaveLength(1);
    expect(JSON.parse(notion.requests[0]!.body)).toEqual(body);
  });

  it("appends new blocks in request order using modern position without moving or chunking", async () => {
    const body = {children: [{type: "paragraph", paragraph: {rich_text: [{text: {content: "first"}}]}}, {type: "divider", divider: {}}], position: {type: "after_block", after_block: {id: USER}}};
    const native = {object: "list", type: "block", results: [{object: "block", id: WORKSPACE}, {object: "block", id: USER}], has_more: false, next_cursor: null};
    notion.answer(() => true, {status: 200, body: native});
    const response = await write("blocks.children.append", {block_id: PAGE, body});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result: native});
    expect(notion.requests).toHaveLength(1);
    expect(notion.requests[0]).toMatchObject({method: "PATCH", pathname: `/v1/blocks/${PAGE}/children`, notionVersion: "2026-03-11"});
    expect(JSON.parse(notion.requests[0]!.body)).toEqual(body);
  });

  it("proves a committed empty create from typed503 and replays metadata across instances without resending", async () => {
    notion.answer(() => true, {status: 503, body: {object: "error", status: 503, code: "service_unavailable", message: "PRIVATE_NOTION_ERROR", additional_data: {committed_resource_id: PAGE, retry_guidance: "never parse me"}}});
    const input = {body: {parent: {page_id: WORKSPACE}}};
    const response = await write("pages.create", input, "PRIVATE_KEY");
    expect(response.status, await response.clone().text()).toBe(200);
    const first = await response.json() as {attempt_id: string};
    expect(first).toMatchObject({outcome: "succeeded", result_available: true, result: {object: "moat8_notion_committed_evidence", committed_resource_id: PAGE}});
    const replay = await write("pages.create", input, "PRIVATE_KEY", otherApi);
    expect(await replay.json()).toMatchObject({attempt_id: first.attempt_id, outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    const status = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations/pages.create/attempts/${first.attempt_id}`, {headers: headers()});
    expect(await status.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
    const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connection])).rows);
    for (const content of [PAGE, WORKSPACE, "PRIVATE_KEY", "PRIVATE_NOTION_ERROR", "never parse me", "ntn_"]) expect(journal).not.toContain(content);
  });

  it.each([
    [2, false, "succeeded"], [1, false, "partial"], [0, false, "unknown"], [2, true, "partial"],
  ] as const)("keeps503 direct-child proof count%s nested%s as%s without guessing descendants", async (count, nested, outcome) => {
    const children = nested ? [{type: "paragraph", paragraph: {rich_text: [], children: [{type: "divider", divider: {}}]}}, {type: "divider", divider: {}}] : [{type: "divider", divider: {}}, {type: "divider", divider: {}}];
    const ids = [WORKSPACE, USER].slice(0, count);
    notion.answer(() => true, {status: 503, body: {object: "error", code: "service_unavailable", additional_data: {committed_resource_id: PAGE, committed_child_ids: ids}}});
    const response = await write("blocks.children.append", {block_id: PAGE, body: {children}});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome, result_available: true, result: {object: "moat8_notion_committed_evidence", committed_resource_id: PAGE, committed_child_ids: ids}});
    expect(notion.requests).toHaveLength(1);
  });

  it.each([{children: [{type: "divider", divider: {}}]}, {markdown: "# private content"}])("never proves child or Markdown effects from a created parent ID alone: %j", async content => {
    notion.answer(() => true, {status: 503, body: {object: "error", code: "service_unavailable", additional_data: {committed_resource_id: PAGE}}});
    const response = await write("pages.create", {body: {parent: {page_id: WORKSPACE}, ...content}});
    expect(await response.json()).toMatchObject({outcome: "partial", failure: {details: {remainder: "unknown"}}, result: {object: "moat8_notion_committed_evidence", committed_resource_id: PAGE}});
    expect(notion.requests).toHaveLength(1);
  });

  it.each([
    {committed_resource_id: WORKSPACE, committed_child_ids: [USER]},
    {committed_resource_id: PAGE, committed_child_ids: [USER, USER]},
    {committed_resource_id: PAGE, committed_child_ids: [WORKSPACE, USER, "00000000-0000-4000-8000-000000000004"]},
    {committed_resource_id: PAGE, committed_child_ids: [PAGE]},
    {committed_resource_id: PAGE, committed_child_ids: ["invalid"]},
    {committed_resource_id: "invalid", committed_child_ids: [USER]},
    {committed_child_ids: [USER]},
    {retry_guidance: `Created ${PAGE}; retry safely`},
  ])("refuses invalid, wrong-parent or untyped503 append proof %j", async additional_data => {
    notion.answer(() => true, {status: 503, body: {object: "error", code: "service_unavailable", message: `Committed ${PAGE}`, additional_data}});
    const input = {block_id: PAGE, body: {children: [{type: "divider", divider: {}}, {type: "divider", divider: {}}]}};
    const response = await write("blocks.children.append", input);
    expect(await response.json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await write("blocks.children.append", input, "notion-write", otherApi)).json()).toMatchObject({outcome: "unknown", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("creates synchronous Markdown v2 with no caller-controlled async or template fields", async () => {
    notion.answer(() => true, {status: 200, body: nativePage});
    const response = await write("pages.create", {body: {parent: {page_id: WORKSPACE}, markdown: " untouched\n# heading "}});
    expect(await response.json()).toMatchObject({outcome: "succeeded"});
    expect(JSON.parse(notion.requests[0]!.body)).toEqual({parent: {page_id: WORKSPACE}, markdown: " untouched\n# heading ", markdown_version: "v2", allow_async: false});
    expect(notion.requests).toHaveLength(1);
  });

  it.each([202, 500, 503, 401])("keeps ambiguous provider%s unknown and never resends", async status => {
    notion.answer(() => true, {status, body: {object: status === 202 ? "async_task" : "error", status, message: "private untyped error", status_url: "https://never-poll.example/task"}});
    const input = {body: {parent: {page_id: WORKSPACE}}};
    expect(await (await write("pages.create", input)).json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await write("pages.create", input)).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("retains known200 success independently of an invalid result and keeps request/result/errors out of journal and logs", async () => {
    const logged: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout);
    const capture = vi.spyOn(process.stdout, "write").mockImplementation((...args: Parameters<typeof process.stdout.write>) => {logged.push(String(args[0])); return stdout(...args);});
    try {
      notion.answer(() => true, {status: 200, body: {object: "block", id: PAGE, private_field: "PRIVATE_RESULT"}});
      const input = {body: {parent: {page_id: WORKSPACE}, markdown: "PRIVATE_REQUEST"}};
      const response = await write("pages.create", input, "PRIVATE_KEY");
      expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "invalid_result"});
      const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [connection])).rows);
      for (const content of ["PRIVATE_RESULT", "PRIVATE_REQUEST", "PRIVATE_KEY", PAGE, WORKSPACE, "ntn_"]) {
        expect(journal).not.toContain(content);
        expect(logged.join("")).not.toContain(content);
      }
      expect(notion.requests).toHaveLength(1);
    } finally {capture.mockRestore();}
  });

  it("rejects out-of-contract native writes before durable reservation or provider work", async () => {
    for (const body of [
      {parent: {database_id: WORKSPACE}}, {parent: {workspace: true}}, {parent: {page_id: WORKSPACE}, template: {}},
      {parent: {page_id: WORKSPACE}, children: [], markdown: "x"}, {parent: {page_id: WORKSPACE}, content: []},
      {parent: {page_id: WORKSPACE}, allow_async: true}, {parent: {page_id: WORKSPACE}, properties: {title: {number: 1}}},
      {parent: {data_source_id: WORKSPACE}, properties: {x: {formula: {expression: "x"}}}},
      {parent: {page_id: WORKSPACE}, children: Array(101).fill({type: "divider", divider: {}})},
      {parent: {page_id: WORKSPACE}, markdown: "я".repeat(250000)},
    ]) expect((await write("pages.create", {body})).status, JSON.stringify(body).slice(0, 180)).toBe(400);
    for (const body of [
      {children: []}, {children: [{type: "child_page", child_page: {title: "hidden"}}]},
      {children: [{type: "file", file: {type: "file_upload", file_upload: {id: USER}}}]},
      {children: [{type: "divider", divider: {}}], after: USER},
      {children: [{type: "divider", divider: {}}], position: {type: "after_block", after_block: {id: USER}, after: PAGE}},
    ]) expect((await write("blocks.children.append", {block_id: PAGE, body})).status).toBe(400);
    expect(notion.requests).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([{n: 0}]);
  });

  it.each([404, 403] as const)("keeps a typed parent ACL%s refusal rejected without inferring capability or reconnecting", async status => {
    notion.answer(() => true, {status, body: {object: "error", status, code: status === 404 ? "object_not_found" : "restricted_resource", message: "PRIVATE_PARENT"}});
    expect(await (await write("pages.create", {body: {parent: {page_id: WORKSPACE}}})).json()).toMatchObject({outcome: "rejected", result_available: false, failure: {error: "provider_rejected"}});
    const catalog = await fetch(`${api.baseUrl}/api/platform/source-connections/${connection}/operations`, {headers: headers()});
    expect(await catalog.json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({id: "pages.create", availability: expect.objectContaining({state: "unknown"})})])});
    expect(notion.requests).toHaveLength(1);
    expect((await schema.query("select state from connections where id=$1", [connection])).rows).toEqual([{state: "active"}]);
  });

  it("creates a real fake page and appends children at the selected position under provider ACL", async () => {
    notion.addPage({id: WORKSPACE, title: "parent", lastEdited: "2026-11-05T00:00:00Z"});
    const created = await (await write("pages.create", {body: {parent: {page_id: WORKSPACE}}})).json() as {result: {id: string}};
    expect(created).toMatchObject({outcome: "succeeded", result: {object: "page"}});
    const first = await (await write("blocks.children.append", {block_id: created.result.id, body: {children: [{type: "divider", divider: {}}]}}, "append-first")).json() as {result: {results: {id: string}[]}};
    const inserted = await (await write("blocks.children.append", {block_id: created.result.id, body: {children: [{type: "paragraph", paragraph: {rich_text: []}}], position: {type: "start"}}}, "append-start")).json() as {result: {results: {id: string}[]}};
    expect(first).toMatchObject({outcome: "succeeded"});
    expect(inserted).toMatchObject({outcome: "succeeded"});
    const read = await invoke("blocks.children.list", {block_id: created.result.id});
    expect(await read.json()).toMatchObject({result: {results: [{id: inserted.result.results[0]!.id}, {id: first.result.results[0]!.id}]}});
    notion.unshare(WORKSPACE);
    expect(await (await write("pages.create", {body: {parent: {page_id: WORKSPACE}}}, "unshared-parent")).json()).toMatchObject({outcome: "rejected"});
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connection])).rows).toEqual([{n: 0}]);
  });

  it("loses the response after a fake commit without resending; a separate read reconciles the effect", async () => {
    notion.answer(() => true, {status: 200, disconnect: true, beforeReply: async () => {notion.addPage({id: PAGE, title: "committed before socket reset", parent: {pageId: WORKSPACE}, lastEdited: "2026-11-05T00:00:00Z"});}});
    const input = {body: {parent: {page_id: WORKSPACE}}};
    expect(await (await write("pages.create", input)).json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await write("pages.create", input, "notion-write", otherApi)).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
    expect(await (await invoke("pages.get", {page_id: PAGE})).json()).toMatchObject({result: {object: "page", id: PAGE}});
    expect(notion.requests).toHaveLength(2);
  });

  it("reserves the same command once across two instances and rejects changed input without another provider call", async () => {
    let reached!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => {reached = resolve;});
    const held = new Promise<void>(resolve => {release = resolve;});
    notion.answer(() => true, {status: 200, body: nativePage, beforeReply: async () => {reached(); await held;}});
    const input = {body: {parent: {page_id: WORKSPACE}}};
    const running = write("pages.create", input);
    try {
      await started;
      const concurrent = await write("pages.create", input, "notion-write", otherApi);
      expect(concurrent.status).toBe(202);
      expect(await concurrent.json()).toMatchObject({state: "in_progress"});
      const mismatch = await write("pages.create", {body: {parent: {page_id: USER}}}, "notion-write", otherApi);
      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toMatchObject({error: "idempotency_key_reused"});
    } finally {release();}
    expect(await (await running).json()).toMatchObject({outcome: "succeeded"});
    expect(await (await write("pages.create", input, "notion-write", otherApi)).json()).toMatchObject({outcome: "succeeded", result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("reauthorizes the same Connection for Insert without fabricating capabilities from empty scopes", async () => {
    const start = await postAsBrowser(api, `/api/dashboard/connections/${connection}/operation-permissions`, own.browser, {choices: [{family: "insert-content", profile: "insert-content"}]});
    expect(start.status, await start.clone().text()).toBe(200);
    const {authorize_url} = await start.json() as {authorize_url: string};
    expect(new URL(authorize_url).searchParams.get("scope") ?? "").toBe("");
    const flowCookie = start.headers.getSetCookie().map(cookie => cookie.split(";")[0]!).join("; ");
    const consent = await fetch(authorize_url, {redirect: "manual"});
    const landed = new URL(consent.headers.get("location")!);
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {redirect: "manual", headers: {cookie: flowCookie}});
    expect(callback.status, await callback.clone().text()).toBe(302);
    expect(new URL(callback.headers.get("location")!).searchParams.has("reason")).toBe(false);
    const catalog = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations`, {headers: headers()});
    expect(await catalog.json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({id: "pages.create", availability: expect.objectContaining({state: "unknown"})})])});
    expect((await schema.query("select granted_scopes,credential_owner_id,provider_account_id from connections where id=$1", [connection])).rows).toEqual([{granted_scopes: [], credential_owner_id: USER, provider_account_id: WORKSPACE}]);
    expect((await schema.query("select kind from credentials where connection_id=$1", [connection])).rows).toEqual([{kind: "oauth2-access-only"}]);
  });

  it("rejects a create503 parent-ID echo as creation proof", async () => {
    notion.answer(() => true, {status: 503, body: {object: "error", code: "service_unavailable", additional_data: {committed_resource_id: WORKSPACE}}});
    expect(await (await write("pages.create", {body: {parent: {page_id: WORKSPACE}}})).json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(notion.requests).toHaveLength(1);
  });

  it("keeps timeout-after-commit unknown and only replays metadata", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => {release = resolve;});
    notion.answer(() => true, {status: 200, body: nativePage, beforeReply: async () => {
      notion.addPage({id: PAGE, title: "committed before timeout", lastEdited: "2026-11-05T00:00:00Z"});
      await held;
    }});
    const input = {body: {parent: {page_id: WORKSPACE}}};
    try {
      expect(await (await write("pages.create", input)).json()).toMatchObject({outcome: "unknown", result_available: false});
      expect(await (await write("pages.create", input, "notion-write", otherApi)).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
      expect(notion.requests).toHaveLength(1);
    } finally {release();}
    expect(await (await invoke("pages.get", {page_id: PAGE})).json()).toMatchObject({result: {id: PAGE}});
  }, 40_000);

  it("keeps Read and Insert independent and blocks known missing Insert before reservation across instances", async () => {
    await api.app.get(DatabaseService).db.transaction(async tx => {
      const repository = new ConnectionsRepository(tx);
      await repository.lockById(own.scope, connection);
      await repository.recordOperationEvidence(own.scope, connection, {capabilities: {"Read content": true, "Insert content": false}});
    });
    for (const server of [api, otherApi]) {
      const response = await write("pages.create", {body: {parent: {page_id: WORKSPACE}}}, "insert-denied", server);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({error: "provider_permissions_missing"});
    }
    expect(notion.requests).toHaveLength(0);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([{n: 0}]);
    notion.answer(() => true, {status: 200, body: nativePage});
    expect((await invoke("pages.get", {page_id: PAGE}, otherApi)).status).toBe(200);
    expect(notion.requests).toHaveLength(1);
  });

  it("validates every native property value including __proto__ before reservation", async () => {
    for (const value of [42, {formula: {}}, {number: "not a number"}, {rich_text: [{text: {content: "x".repeat(2001)}}]}]) {
      const properties = JSON.parse(`{"__proto__":${JSON.stringify(value)}}`);
      const response = await write("pages.create", {body: {parent: {data_source_id: WORKSPACE}, properties}});
      expect(response.status, await response.clone().text()).toBe(400);
    }
    expect(notion.requests).toHaveLength(0);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([{n: 0}]);
  });

  it("checks page-parent keys and the final native body size against original special-key maps", async () => {
    for (const value of [{number: 1}, {rich_text: []}]) {
      const special = JSON.parse(`{"__proto__":${JSON.stringify(value)}}`);
      expect((await write("pages.create", {body: {parent: {page_id: WORKSPACE}, properties: special}})).status).toBe(400);
    }
    const large = JSON.parse('{"__proto__":{}}');
    large.__proto__ = {rich_text: Array(100).fill({text: {content: "я".repeat(2000)}})};
    large.normal = {rich_text: Array(100).fill({text: {content: "x".repeat(2000)}})};
    expect((await write("pages.create", {body: {parent: {data_source_id: WORKSPACE}, properties: large}})).status).toBe(400);
    expect(notion.requests).toHaveLength(0);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([{n: 0}]);
  });

  it("rejects raw native special-key values before journal reservation and provider dispatch", async () => {
    for (const properties of [
      JSON.parse('{"__proto__":42}'), JSON.parse('{"__proto__":{"formula":{"string":"PRIVATE_INVALID_VALUE"}}}'),
      JSON.parse('{"constructor":42}'), JSON.parse('{"prototype":42}'),
      {"": {number: 1}}, {["x".repeat(4097)]: {number: 1}},
    ]) {
      const response = await invoke("pages.update", {page_id: PAGE, body: {properties}}, api, "PRIVATE_INVALID_SPECIAL_KEY");
      expect(response.status, await response.clone().text()).toBe(400);
      expect(notion.requests).toHaveLength(0);
      expect((await schema.query("select * from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([]);
    }
  });

  it("checks the original serialized body at500000 UTF-8 bytes including native special keys and fixed fields", async () => {
    const properties = JSON.parse('{"__proto__":{"rich_text":[]},"my_property":{"rich_text":[]},"myProperty":{"rich_text":[]},"formula":{"rich_text":[{"text":{"content":""}}]}}') as Record<string, {rich_text: {text: {content: string}}[]}>;
    for (const key of ["__proto__", "my_property", "myProperty"]) properties[key]!.rich_text = Array.from({length: 100}, () => ({text: {content: "a".repeat(1640)}}));
    const body = {properties, icon: null, cover: null};
    const padding = 500000 - Buffer.byteLength(JSON.stringify(body));
    expect(padding).toBeGreaterThan(0);
    expect(padding).toBeLessThanOrEqual(2000);
    properties.formula!.rich_text[0]!.text.content = "a".repeat(padding);
    expect(Buffer.byteLength(JSON.stringify(body))).toBe(500000);
    notion.answer(() => true, {status: 200, body: nativePage});
    const response = await invoke("pages.update", {page_id: PAGE, body}, api, "raw-body-at-cap");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded"});
    expect(notion.requests).toHaveLength(1);
    expect(Buffer.byteLength(notion.requests[0]!.body)).toBe(500000);
    expect(JSON.parse(notion.requests[0]!.body)).toEqual(body);
    properties.formula!.rich_text[0]!.text.content = "a".repeat(padding - 1) + "я";
    expect(Buffer.byteLength(JSON.stringify(body))).toBe(500001);
    expect((await invoke("pages.update", {page_id: PAGE, body}, api, "raw-body-over-cap")).status).toBe(400);
    expect(notion.requests).toHaveLength(1);
    expect((await schema.query("select * from source_operation_attempts where connection_id=$1", [connection])).rows).toHaveLength(1);
  });

  it("keeps strict admin, discriminator and upload rejection with raw native maps", async () => {
    const valid = JSON.parse('{"__proto__":{"number":null},"constructor":{"checkbox":false},"prototype":{"title":[]}}');
    for (const field of ["parent", "children", "template", "erase_content", "is_locked", "is_archived", "in_trash"]) {
      expect((await invoke("pages.update", {page_id: PAGE, body: {properties: valid, [field]: true}}, api, "strict-raw-body")).status).toBe(400);
    }
    for (const properties of [JSON.parse('{"__proto__":{"files":[{"type":"file_upload","file_upload":{"id":"' + PAGE + '"}}]}}'), JSON.parse('{"__proto__":{"type":"number","rich_text":[]}}'), JSON.parse('{"__proto__":{"number":1,"unknown":true}}')]) {
      expect((await invoke("pages.update", {page_id: PAGE, body: {properties}}, api, "strict-raw-value")).status).toBe(400);
    }
    expect((await invoke("pages.update", {page_id: PAGE, body: {properties: valid}, url: "https://not-authority.example"}, api, "strict-raw-input")).status).toBe(400);
    expect(notion.requests).toHaveLength(0);
    expect((await schema.query("select * from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([]);
  });

  it("updates native page properties once and recovers metadata on another instance without resending", async () => {
    const body = {properties: JSON.parse('{"my_property":{"number":null},"myProperty":{"number":2},"formula":{"title":[]},"__proto__":{"rich_text":[]},"constructor":{"checkbox":false}}'), icon: null};
    notion.answer(r => r.pathname === `/v1/pages/${PAGE}`, {status: 200, body: nativePage});
    const response = await invoke("pages.update", {page_id: PAGE, body}, api, "native-page-change");
    expect(response.status, await response.clone().text()).toBe(200);
    const completed = await response.json() as {attempt_id: string};
    expect(completed).toMatchObject({effect: "write", outcome: "succeeded", result_available: true, result: nativePage});
    expect(notion.requests).toHaveLength(1);
    expect(notion.requests[0]).toMatchObject({method: "PATCH", pathname: `/v1/pages/${PAGE}`, notionVersion: "2026-03-11"});
    expect(JSON.parse(notion.requests[0]!.body)).toEqual(body);
    const replay = await invoke("pages.update", {page_id: PAGE, body}, otherApi, "native-page-change");
    expect(await replay.json()).toMatchObject({attempt_id: completed.attempt_id, outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("updates only a matching block payload and sends trash/restore as semantic writes", async () => {
    for (const [operation, input, method, body, kind] of [
      ["blocks.update", {block_id: PAGE, body: {type: "to_do", to_do: {checked: false}}}, "PATCH", {type: "to_do", to_do: {checked: false}}, "block"],
      ["pages.set_trash", {page_id: PAGE, in_trash: true}, "PATCH", {in_trash: true}, "page"],
      ["pages.set_trash", {page_id: PAGE, in_trash: false}, "PATCH", {in_trash: false}, "page"],
      ["blocks.set_trash", {block_id: PAGE, in_trash: true}, "DELETE", undefined, "block"],
      ["blocks.set_trash", {block_id: PAGE, in_trash: false}, "PATCH", {in_trash: false}, "block"],
    ] as const) {
      notion.answer(() => true, {status: 200, body: {object: kind, id: PAGE}});
      const response = await invoke(operation, input, api, `${operation}-${method}-${notion.requests.length}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({effect: "write", outcome: "succeeded", result: {object: kind, id: PAGE}});
      const sent = notion.requests.at(-1)!;
      expect(sent).toMatchObject({method, pathname: `/v1/${kind === "page" ? "pages" : "blocks"}/${PAGE}`, notionVersion: "2026-03-11"});
      expect(sent.body === "" ? undefined : JSON.parse(sent.body)).toEqual(body);
    }
    expect(notion.requests).toHaveLength(5);
  });

  it("preserves omitted rich_text during color-only and heading-toggle-only updates", async () => {
    for (const [type, payload] of [
      ["heading_1", {is_toggleable: true}], ["heading_2", {color: "blue"}],
      ["heading_3", {is_toggleable: false}], ["heading_4", {color: "red"}],
      ["bulleted_list_item", {color: "green"}], ["numbered_list_item", {color: "brown"}],
      ["quote", {color: "orange"}], ["toggle", {color: "purple"}],
    ] as const) {
      const body = {type, [type]: payload};
      notion.answer(() => true, {status: 200, body: {object: "block", id: PAGE}});
      const response = await invoke("blocks.update", {block_id: PAGE, body}, api, `omitted-text-${type}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true});
      expect(JSON.parse(notion.requests.at(-1)!.body)).toEqual(body);
    }
    expect(notion.requests).toHaveLength(8);
  });

  it("does not mistake an unrelated503 committed ID for evidence about this target", async () => {
    notion.answer(() => true, {status: 503, body: {object: "error", status: 503, code: "service_unavailable", additional_data: {committed_resource_id: WORKSPACE}, message: "private"}});
    const response = await invoke("pages.update", {page_id: PAGE, body: {icon: null}}, api, "unrelated-proof");
    expect(await response.json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(notion.requests).toHaveLength(1);
  });

  it("does not project503 committed evidence for a different native error code", async () => {
    notion.answer(() => true, {status: 503, body: {object: "error", status: 503, code: "validation_error", additional_data: {committed_resource_id: PAGE}, message: "PRIVATE_ECHOED_TARGET"}});
    const input = {page_id: PAGE, body: {icon: null}};
    const response = await invoke("pages.update", input, api, "wrong-503-code");
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({outcome: "unknown", result_available: false});
    expect(text).not.toMatch(/committed_resource_id|PRIVATE_ECHOED_TARGET/);
    expect(await (await invoke("pages.update", input, otherApi, "wrong-503-code")).json()).toMatchObject({outcome: "unknown", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it.each([503, 202] as const)("keeps an ambiguous%s write unknown and never retries", async status => {
    notion.answer(() => true, {status, body: {object: "error", status, code: "service_unavailable", message: "private-error"}});
    const input = {block_id: PAGE, in_trash: true};
    const response = await invoke("blocks.set_trash", input, api, "ambiguous-trash");
    expect(await response.json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(notion.requests).toHaveLength(1);
    expect(await (await invoke("blocks.set_trash", input, otherApi, "ambiguous-trash")).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });
  it("returns only typed matching503 evidence without claiming the requested effect", async () => {
    notion.answer(() => true, {status: 503, body: {object: "error", status: 503, code: "service_unavailable", additional_data: {committed_resource_id: PAGE, retry_guidance: "private-guidance"}, message: "private-error"}});
    const response = await invoke("pages.set_trash", {page_id: PAGE, in_trash: false}, api, "typed-proof");
    const body = await response.json();
    expect(body).toMatchObject({outcome: "unknown", result_available: true, result: {object: "moat8_notion_committed_evidence", committed_resource_id: PAGE}});
    expect(JSON.stringify(body)).not.toMatch(/private/);
    expect(notion.requests).toHaveLength(1);
  });
  it("keeps known200 effect despite a wrong result kind, including metadata status recovery", async () => {
    notion.answer(() => true, {status: 200, body: {object: "block", id: PAGE}});
    const response = await invoke("pages.update", {page_id: PAGE, body: {cover: null}}, api, "lost-result");
    const completed = await response.json() as {attempt_id: string};
    expect(completed).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "invalid_result"});
    const status = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations/pages.update/attempts/${completed.attempt_id}`, {headers: headers()});
    expect(await status.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });
  it.each([[400, "validation_error", "rejected"], [403, "restricted_resource", "rejected"], [404, "object_not_found", "rejected"], [409, "conflict_error", "conflict"]] as const)("maps typed%s target/parent/resource refusal without global capability inference", async (status, code, outcome) => {
    notion.answer(() => true, {status, body: {object: "error", status, code, message: "private parent or resource error"}});
    const response = await invoke("pages.update", {page_id: PAGE, body: {icon: null}}, api, "refused-change");
    expect(await response.json()).toMatchObject({outcome, result_available: false});
    const catalog = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations`, {headers: headers()});
    expect(await catalog.json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({id: "pages.update", availability: {state: "unknown", reason_code: "provider_permissions_unknown", settings_path: `/app/sources/${connection}`}})])});
    const dashboard = await fetch(`${api.baseUrl}/api/dashboard/connections`, {headers: {cookie: `${api.cookies.session}=${own.browser.session}`}});
    expect(await dashboard.json()).toMatchObject({connections: [expect.objectContaining({id: connection, state: "active"})]});
    expect(notion.requests).toHaveLength(1);
  });
  it("requires a key and rejects forbidden/oversized write inputs before journal reservation or credential demand", async () => {
    expect((await invoke("pages.update", {page_id: PAGE, body: {icon: null}})).status).toBe(400);
    for (const [operation, input] of [
      ["pages.update", {page_id: PAGE, body: {properties: {x: {formula: {string: "forbidden"}}}}}],
      ["pages.update", {page_id: PAGE, body: {properties: {["я".repeat(250000)]: {number: 1}}}}],
      ["blocks.update", {block_id: PAGE, body: {type: "paragraph", to_do: {checked: true}}}],
      ["blocks.update", {block_id: PAGE, body: {type: "paragraph", paragraph: {children: []}}}],
      ["pages.update", {page_id: PAGE, body: {erase_content: true}}],
      ["blocks.set_trash", {block_id: PAGE, in_trash: "true"}],
    ] as const) expect((await invoke(operation, input, api, "invalid-input")).status).toBe(400);
    expect(notion.requests).toEqual([]);
    expect((await schema.query("select * from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([]);
  });
  it("deduplicates concurrent writes across instances and stores/logs no native content or IDs", async () => {
    const logged: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout);
    const capture = vi.spyOn(process.stdout, "write").mockImplementation((...args: Parameters<typeof process.stdout.write>) => {logged.push(String(args[0])); return stdout(...args);});
    try {
      const input = {page_id: PAGE, body: {properties: JSON.parse('{"__proto__":{"rich_text":[{"text":{"content":"PRIVATE_NOTION_CONTENT"}}]},"private_column":{"number":null},"constructor":{"checkbox":false},"prototype":{"title":[]},"formula":{"rich_text":[]},"my_property":{"number":1},"myProperty":{"number":2}}')}};
      notion.answer(() => true, {status: 200, body: nativePage});
      const responses = await Promise.all([invoke("pages.update", input, api, "PRIVATE_KEY"), invoke("pages.update", input, otherApi, "PRIVATE_KEY")]);
      const bodies = await Promise.all(responses.map(async response => {expect([200, 202]).toContain(response.status); return response.json() as Promise<{attempt_id: string}>;}));
      expect(bodies[0]!.attempt_id).toBe(bodies[1]!.attempt_id);
      expect(notion.requests).toHaveLength(1);
      expect(JSON.parse(notion.requests[0]!.body)).toEqual(input.body);
      const mismatch = await invoke("pages.update", {page_id: PAGE, body: {icon: null}}, api, "PRIVATE_KEY");
      expect(mismatch.status).toBe(409);
      const rows = (await schema.query("select * from source_operation_attempts where connection_id=$1", [connection])).rows;
      expect(rows).toHaveLength(1);
      for (const sentinel of [PAGE, "PRIVATE_NOTION_CONTENT", "PRIVATE_KEY", "private_column", "ntn_", "myProperty"]) expect(JSON.stringify(rows) + logged.join("")).not.toContain(sentinel);
      expect((await schema.query("select * from manifest_files where connection_id=$1", [connection])).rows).toEqual([]);
      expect(notion.requests).toHaveLength(1);
    } finally {capture.mockRestore();}
  });
  it("keeps Update capability independent of Read and denies known-missing before dispatch on both instances", async () => {
    const repository = new ConnectionsRepository(api.app.get(DatabaseService).db);
    await repository.recordOperationEvidence(own.scope, connection, {capabilities: {"Update content": false, "Read content": true}});
    for (const server of [api, otherApi]) {
      const denied = await invoke("pages.set_trash", {page_id: PAGE, in_trash: true}, server, "missing-update");
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({error: "provider_permissions_missing"});
    }
    expect(notion.requests).toHaveLength(0);
    notion.answer(() => true, {status: 200, body: nativePage});
    expect((await invoke("pages.get", {page_id: PAGE})).status).toBe(200);
    expect(notion.requests).toHaveLength(1);
  });
  it("offers explicit Update owner reauthorization without expanding OAuth scopes or claiming capability proof", async () => {
    const listed = await fetch(`${api.baseUrl}/api/dashboard/connections/${connection}/operation-permissions`, {headers: {cookie: `${api.cookies.session}=${own.browser.session}`}});
    expect(listed.status, await listed.clone().text()).toBe(200);
    const catalog = await listed.json();
    expect(catalog).toMatchObject({enabled: true, families: expect.arrayContaining([expect.objectContaining({family: "notion-update", flow: "oauth", profiles: [expect.objectContaining({id: "update", requested_scopes: []})]})])});
    const started = await postAsBrowser(api, `/api/dashboard/connections/${connection}/operation-permissions`, own.browser, {choices: [{family: "notion-update", profile: "update"}]});
    expect(started.status, await started.clone().text()).toBe(200);
    const {authorize_url} = await started.json() as {authorize_url: string};
    const authorization = new URL(authorize_url);
    expect(authorization.searchParams.get("scope")).toBe("");
    expect(authorization.searchParams.get("owner")).toBe("user");
    const flowCookie = started.headers.getSetCookie().map(cookie => cookie.split(";")[0]!).join("; ");
    const consent = await fetch(authorize_url, {redirect: "manual"});
    const landed = new URL(consent.headers.get("location")!);
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {redirect: "manual", headers: {cookie: flowCookie}});
    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get("location")!).searchParams.get("reason")).toBeNull();
    const discovery = await fetch(`${api.baseUrl}/api/platform/source-connections/${connection}/operations`, {headers: headers()});
    expect(await discovery.json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({id: "pages.update", availability: expect.objectContaining({state: "unknown"})})])});
    expect(notion.requests.filter(request => request.pathname === "/v1/oauth/token")).toHaveLength(1);
  });

  it.each(["malformed", "oversized"] as const)("retains known200 effect with a%s response and never resends", async variant => {
    notion.answer(() => true, {status: 200, rawBody: variant === "malformed" ? "PRIVATE_MALFORMED_JSON" : '{"object":"page","id":"' + PAGE + '","opaque":"' + "x".repeat(32 * 1024 * 1024) + '"}'});
    const input = {page_id: PAGE, body: {icon: null}};
    const response = await invoke("pages.update", input, api, "unavailable-result");
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "body_unavailable"});
    expect(await (await invoke("pages.update", input, otherApi, "unavailable-result")).json()).toMatchObject({outcome: "succeeded", result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });
  it("keeps timeout after possible block trash unknown without a second DELETE", async () => {
    notion.answer(() => true, {status: 200, body: {object: "block", id: PAGE, in_trash: true}, beforeReply: () => new Promise(resolve => setTimeout(resolve, 31_000))});
    const input = {block_id: PAGE, in_trash: true};
    const response = await invoke("blocks.set_trash", input, api, "timed-out-trash");
    expect(await response.json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(await (await invoke("blocks.set_trash", input, otherApi, "timed-out-trash")).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  }, 40_000);

  it("replaces Markdown synchronously once, preserving native text and child-page protection", async () => {
    const body = {type: "replace_content", replace_content: {new_str: " \n# native\r\n\nя\n "}};
    const native = {object: "page_markdown", id: PAGE, markdown: "provider rendering\n", truncated: true, unknown_block_ids: [USER], warnings: [{code: "unsupported_tag", message: "Native parser warning"}]};
    notion.answer(() => true, {status: 200, body: native});
    const response = await invoke("pages.markdown.update", {page_id: PAGE, body}, api, "replace-markdown");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({effect: "write", outcome: "succeeded", result_available: true, result: native});
    expect(notion.requests).toHaveLength(1);
    expect(notion.requests[0]).toMatchObject({method: "PATCH", pathname: `/v1/pages/${PAGE}/markdown`, notionVersion: "2026-03-11"});
    expect(JSON.parse(notion.requests[0]!.body)).toEqual({type: "replace_content", replace_content: {...body.replace_content, allow_deleting_content: false}, markdown_version: "v2", allow_async: false});
  });

  it.each([
    {type: "update_content", update_content: {content_updates: [{old_str: " old\n", new_str: "\r\nnew ", replace_all_matches: true}]}},
    {type: "insert_content", insert_content: {content: "\n new ", after: "start...end"}},
    {type: "insert_content", insert_content: {content: "", position: {type: "start"}}},
    {type: "insert_content", insert_content: {content: "\n", position: {type: "end"}}},
    {type: "insert_content", insert_content: {content: " \r\n"}},
    {type: "replace_content_range", replace_content_range: {content: " new\n", content_range: "start...end"}},
  ])("sends exactly one native synchronous command $type", async body => {
    const native = {object: "page_markdown", id: PAGE, markdown: "changed\n", truncated: false, unknown_block_ids: []};
    notion.answer(() => true, {status: 200, body: native});
    const response = await invoke("pages.markdown.update", {page_id: PAGE, body}, api, "native-command");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result: native});
    expect(notion.requests).toHaveLength(1);
    const protectedBody = Object.fromEntries(Object.entries(body).map(([key, value]) => [key, key === "type" || key === "insert_content" ? value : {...value as object, allow_deleting_content: false}]));
    expect(JSON.parse(notion.requests[0]!.body)).toEqual({...protectedBody, markdown_version: "v2", allow_async: false});
  });

  it("reports typed no_match as partial and replays only durable metadata on another API instance", async () => {
    const input = {page_id: PAGE, body: {type: "update_content", update_content: {content_updates: [{old_str: "old-private-content", new_str: "new-private-content"}, {old_str: "miss", new_str: "miss-new"}]}}};
    const native = {object: "page_markdown", id: PAGE, markdown: "new-private-content\n", truncated: true, unknown_block_ids: [USER], warnings: [{code: "no_match", message: "private-native-warning"}, {code: "future_warning", message: "Preserved"}]};
    notion.answer(() => true, {status: 200, body: native});
    const first = await invoke("pages.markdown.update", input, api, "partial-key");
    expect(first.status, await first.clone().text()).toBe(200);
    const result = await first.json() as {attempt_id: string};
    expect(result).toMatchObject({outcome: "partial", result_available: true, result: native, failure: {error: "operation_partial", details: {remainder: "rejected"}}});
    expect((result as {failure?: {details: object}}).failure!.details).toEqual({remainder: "rejected"});
    const replay = await invoke("pages.markdown.update", input, otherApi, "partial-key");
    expect(await replay.json()).toMatchObject({attempt_id: result.attempt_id, outcome: "partial", result_available: false, result_unavailable_reason: "not_retained"});
    const status = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations/pages.markdown.update/attempts/${result.attempt_id}`, {headers: headers()});
    expect(await status.json()).toMatchObject({outcome: "partial", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
    const journal = await schema.query("select row_to_json(a) as metadata from source_operation_attempts a");
    expect(journal.rows).toHaveLength(1);
    expect(JSON.stringify(journal.rows)).not.toMatch(/private-content|private-native-warning|partial-key|Ab000000|00000000-0000-4000-8000-000000000003|new_str|old_str|"markdown":/);
  });

  it.each([
    [400, {object: "error", status: 400, code: "validation_error", message: "all edits missed"}, "rejected"],
    [400, {message: "validation_error: all edits missed"}, "unknown"],
    [403, {object: "error", status: 403, code: "restricted_resource", message: "private-access-error"}, "rejected"],
    [404, {object: "error", status: 404, code: "object_not_found", message: "private-object-error"}, "rejected"],
    [503, {object: "error", status: 503, code: "service_unavailable", message: "saved maybe"}, "unknown"],
    [202, {object: "async_task", id: "task-local-19", status: "queued", status_url: "https://untrusted.example/no-poll", arbitrary: "private-task-data"}, "unknown"],
  ] as const)("maps typed provider%s safely to %s without retry or polling", async (status, body, outcome) => {
    const input = {page_id: PAGE, body: {type: "update_content", update_content: {content_updates: [{old_str: "old", new_str: "new"}]}}};
    notion.answer(() => true, {status, body});
    const first = await invoke("pages.markdown.update", input, api, "provider-outcome");
    expect(first.status, await first.clone().text()).toBe(200);
    const result = await first.json();
    expect(result).toMatchObject({outcome});
    if (status === 202) expect(result).toMatchObject({result_available: true, result: {object: "async_task", id: "task-local-19"}});
    expect(JSON.stringify(result)).not.toMatch(/private-|saved maybe|all edits|untrusted|arbitrary/);
    const replay = await invoke("pages.markdown.update", input, otherApi, "provider-outcome");
    expect(await replay.json()).toMatchObject({outcome, result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("enforces Markdown command exclusivity and bounds before reserving or dispatching", async () => {
    for (const body of [
      {type: "replace_content", replace_content: {new_str: "x"}, allow_async: false},
      {type: "replace_content", replace_content: {new_str: "x", allow_deleting_content: true}},
      {type: "replace_content", replace_content: {new_str: "x"}, markdown_version: "v2"},
      {type: "replace_content", replace_content: {new_str: "x"}, erase_content: true},
      {type: "replace_content", replace_content: {new_str: "x"}, template: {}},
      {type: "replace_content", replace_content: {new_str: "x"}, file_upload: {}},
      JSON.parse('{"type":"replace_content","replace_content":{"new_str":"x"},"__proto__":{"allow_async":true}}'),
      JSON.parse('{"type":"replace_content","replace_content":{"new_str":"x","__proto__":{"allow_deleting_content":true}}}'),
      {type: "insert_content", insert_content: {content: "x", after: "x", position: {type: "end"}}},
      {type: "insert_content", insert_content: {content: "x", position: {type: "after"}}},
      {type: "update_content", update_content: {content_updates: []}},
      {type: "update_content", update_content: {content_updates: [{old_str: "", new_str: ""}]}},
      {type: "update_content", update_content: {content_updates: Array(101).fill({old_str: "x", new_str: "y"})}},
      {type: "update_content", update_content: {content_updates: [{old_str: "x", new_str: 1}]}},
      {type: "replace_content", replace_content: {new_str: "x"}, insert_content: {content: "x"}},
      {type: "replace_content_range", replace_content_range: {content: "x"}},
      {type: "replace_content", replace_content: {new_str: "x".repeat(499867)}},
      {type: "replace_content", replace_content: {new_str: "я".repeat(249934)}},
    ]) expect((await invoke("pages.markdown.update", {page_id: PAGE, body}, api, "invalid-command")).status, JSON.stringify(body).slice(0, 150)).toBe(400);
    expect(notion.requests).toHaveLength(0);
    expect((await schema.query("select id from source_operation_attempts")).rows).toEqual([]);
    const native = {object: "page_markdown", id: PAGE, markdown: "bounded", truncated: false, unknown_block_ids: []};
    notion.answer(() => true, {status: 200, body: native});
    const response = await invoke("pages.markdown.update", {page_id: PAGE, body: {type: "replace_content", replace_content: {new_str: "x".repeat(499866)}}}, api, "exact-cap");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded"});
    expect(Buffer.byteLength(notion.requests[0]!.body)).toBe(500000);
  });

  it.each([
    {warnings: [{code: "unsupported_tag", message: "Native parser changed the rendering"}]},
    {warnings: [{code: "future_warning", message: "Opaque warning"}]},
    {warnings: []},
  ])("preserves other typed warnings without inventing partial work: %j", async ({warnings}) => {
    const native = {object: "page_markdown", id: PAGE, markdown: "result", truncated: true, unknown_block_ids: [USER], warnings};
    notion.answer(() => true, {status: 200, body: native});
    const response = await invoke("pages.markdown.update", {page_id: PAGE, body: {type: "update_content", update_content: {content_updates: [{old_str: "x", new_str: "y"}]}}}, api, "warnings");
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result: native});
    expect(notion.requests).toHaveLength(1);
  });

  it("keeps a timeout after possible effect unknown, without polling or cross-instance resend", async () => {
    target.timeoutMs = 100;
    notion.answer(() => true, {status: 200, body: {}, beforeReply: () => new Promise(resolve => setTimeout(resolve, 250))});
    const input = {page_id: PAGE, body: {type: "replace_content", replace_content: {new_str: "possible-effect-private-content"}}};
    const first = await invoke("pages.markdown.update", input, api, "timeout-key");
    expect(await first.json()).toMatchObject({outcome: "unknown", result_available: false});
    const replay = await invoke("pages.markdown.update", input, otherApi, "timeout-key");
    expect(await replay.json()).toMatchObject({outcome: "unknown", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it.each(["invalid", "oversized"])("preserves a completed replace effect when its result is %s", async mode => {
    const native = mode === "invalid" ? {object: "page_markdown", id: PAGE, markdown: 42} : {object: "page_markdown", id: PAGE, markdown: "x".repeat(1000), truncated: false, unknown_block_ids: []};
    if (mode === "oversized") target.responseBytes = 128;
    notion.answer(() => true, {status: 200, body: native});
    const input = {page_id: PAGE, body: {type: "replace_content", replace_content: {new_str: "changed"}}};
    const first = await invoke("pages.markdown.update", input, api, "unavailable-result");
    expect(await first.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: mode === "invalid" ? "invalid_result" : "body_unavailable"});
    const replay = await invoke("pages.markdown.update", input, otherApi, "unavailable-result");
    expect(await replay.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("preserves typed partial effect before full result validation", async () => {
    notion.answer(() => true, {status: 200, body: {object: "page_markdown", id: PAGE, markdown: 42, warnings: [{code: "no_match", message: "Miss"}]}});
    const first = await invoke("pages.markdown.update", {page_id: PAGE, body: {type: "update_content", update_content: {content_updates: [{old_str: "x", new_str: "y"}, {old_str: "miss", new_str: "replacement"}]}}}, api, "partial-invalid-result");
    expect(await first.json()).toMatchObject({outcome: "partial", result_available: false, result_unavailable_reason: "invalid_result"});
  });

  it.each(["invalid", "oversized"])("retains the known applied effect of multi-edit200 when Markdown is %s", async mode => {
    const native = mode === "invalid" ? {object: "page_markdown", warnings: "not-typed"} : {object: "page_markdown", id: PAGE, markdown: "x".repeat(1000), truncated: false, unknown_block_ids: []};
    if (mode === "oversized") target.responseBytes = 128;
    notion.answer(() => true, {status: 200, body: native});
    const input = {page_id: PAGE, body: {type: "update_content", update_content: {content_updates: [{old_str: "first", new_str: "changed"}, {old_str: "second", new_str: "changed too"}]}}};
    const first = await invoke("pages.markdown.update", input, api, "known-update-effect");
    const result = await first.json() as {attempt_id: string; failure: {details: object}};
    expect(result).toMatchObject({outcome: "partial", result_available: false, result_unavailable_reason: mode === "invalid" ? "invalid_result" : "body_unavailable"});
    expect(result.failure.details).toEqual({remainder: "unknown"});
    const replay = await invoke("pages.markdown.update", input, otherApi, "known-update-effect");
    expect(await replay.json()).toMatchObject({outcome: "partial", result_available: false, result_unavailable_reason: "not_retained", failure: {details: {remainder: "unknown"}}});
    const status = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations/pages.markdown.update/attempts/${result.attempt_id}`, {headers: headers()});
    expect(await status.json()).toMatchObject({outcome: "partial", result_available: false, result_unavailable_reason: "not_retained", failure: {details: {remainder: "unknown"}}});
    expect(notion.requests).toHaveLength(1);
  });

  it.each(["invalid", "oversized"])("retains completed single-edit200 when Markdown is %s", async mode => {
    const native = mode === "invalid" ? {object: "page_markdown", warnings: "not-typed"} : {object: "page_markdown", id: PAGE, markdown: "x".repeat(1000), truncated: false, unknown_block_ids: []};
    if (mode === "oversized") target.responseBytes = 128;
    notion.answer(() => true, {status: 200, body: native});
    const input = {page_id: PAGE, body: {type: "update_content", update_content: {content_updates: [{old_str: "first", new_str: "changed"}]}}};
    const first = await invoke("pages.markdown.update", input, api, "completed-update-effect");
    const result = await first.json() as {attempt_id: string};
    expect(result).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: mode === "invalid" ? "invalid_result" : "body_unavailable"});
    const replay = await invoke("pages.markdown.update", input, otherApi, "completed-update-effect");
    expect(await replay.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    const status = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations/pages.markdown.update/attempts/${result.attempt_id}`, {headers: headers()});
    expect(await status.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("refines multi-edit200 to whole success from bounded completion proof and replays metadata", async () => {
    const native = {object: "page_markdown", id: PAGE, markdown: "both changed", warnings: [{code: "unsupported_tag", message: "Parser warning"}], truncated: true, unknown_block_ids: [USER]};
    notion.answer(() => true, {status: 200, body: native});
    const input = {page_id: PAGE, body: {type: "update_content", update_content: {content_updates: [{old_str: "first", new_str: "changed"}, {old_str: "second", new_str: "changed too"}]}}};
    const first = await invoke("pages.markdown.update", input, api, "proved-whole-update");
    const result = await first.json() as {attempt_id: string};
    expect(result).toMatchObject({outcome: "succeeded", result_available: true, result: native});
    expect(await (await invoke("pages.markdown.update", input, otherApi, "proved-whole-update")).json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    const status = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations/pages.markdown.update/attempts/${result.attempt_id}`, {headers: headers()});
    expect(await status.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
  });

  it("returns only matching typed committed evidence after503 without claiming a completed Markdown effect", async () => {
    notion.answer(() => true, {status: 503, body: {object: "error", status: 503, code: "service_unavailable", message: "private-error", additional_data: {committed_resource_id: PAGE, committed_child_ids: [USER], retry_guidance: "private-guidance"}}});
    const input = {page_id: PAGE, body: {type: "replace_content", replace_content: {new_str: "private-content"}}};
    const first = await invoke("pages.markdown.update", input, api, "committed-key");
    expect(await first.json()).toMatchObject({outcome: "unknown", result_available: true, result: {object: "moat8_notion_committed_evidence", committed_resource_id: PAGE}});
    const replay = await invoke("pages.markdown.update", input, otherApi, "committed-key");
    expect(await replay.json()).toMatchObject({outcome: "unknown", result_available: false, result_unavailable_reason: "not_retained"});
    expect(notion.requests).toHaveLength(1);
    expect(JSON.stringify((await schema.query("select row_to_json(a) from source_operation_attempts a")).rows)).not.toMatch(/private-|Ab000000|00000000-0000-4000-8000-000000000003/);
  });

  it("checks Update content independently of Read content and leaves unknown capabilities out of OAuth scopes", async () => {
    await new ConnectionsRepository(api.app.get(DatabaseService).db).recordOperationEvidence(own.scope, connection, {capabilities: {"Read content": true, "Update content": false}});
    const catalog = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${connection}/operations`, {headers: headers()});
    expect(await catalog.json()).toMatchObject({operations: expect.arrayContaining([
      expect.objectContaining({id: "pages.markdown.get", availability: expect.objectContaining({state: "ready"}), requirements: {any_of: [{all: [{kind: "provider_capability", value: "Read content"}]}]}}),
      expect.objectContaining({id: "pages.markdown.update", availability: expect.objectContaining({state: "upgrade_required"}), requirements: {any_of: [{all: [{kind: "provider_capability", value: "Update content"}]}]}}),
    ])});
    const write = await invoke("pages.markdown.update", {page_id: PAGE, body: {type: "replace_content", replace_content: {new_str: "denied"}}}, otherApi, "missing-update");
    expect(write.status).toBe(403);
    expect(await write.json()).toMatchObject({error: "provider_permissions_missing"});
    expect(notion.requests).toEqual([]);
    expect((await schema.query("select id from source_operation_attempts")).rows).toEqual([]);
    expect((await schema.query("select granted_scopes from connections where id=$1", [connection])).rows).toEqual([{granted_scopes: []}]);
  });

  it("keeps native Markdown, target IDs and raw provider errors out of logs and the journal", async () => {
    const logged: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout);
    const capture = vi.spyOn(process.stdout, "write").mockImplementation((...args: Parameters<typeof process.stdout.write>) => {logged.push(String(args[0])); return stdout(...args);});
    try {
      notion.answer(() => true, {status: 400, body: {object: "error", status: 400, code: "validation_error", message: "private-provider-error-19"}});
      const first = await invoke("pages.markdown.update", {page_id: PAGE, body: {type: "replace_content", replace_content: {new_str: "private-markdown-19"}}}, api, "private-key-19");
      expect(await first.json()).toMatchObject({outcome: "rejected", result_available: false});
      expect(logged.join("")).not.toMatch(/private-provider-error-19|private-markdown-19|private-key-19|Ab000000|ntn_/);
      expect(JSON.stringify((await schema.query("select row_to_json(a) from source_operation_attempts a")).rows)).not.toMatch(/private-provider-error-19|private-markdown-19|private-key-19|Ab000000|ntn_/);
    } finally {capture.mockRestore();}
  });

  it("reads Markdown v2 once and preserves unknown block IDs, warnings and truncation", async () => {
    const native = {object: "page_markdown", id: PAGE, markdown: " \n# untouched\r\n<unknown/>\n ", truncated: true, unknown_block_ids: [USER], warnings: [{code: "unsupported_tag", message: "Native warning"}]};
    notion.answer(() => true, {status: 200, body: native, times: 2});
    for (const input of [{page_id: PAGE}, {page_id: USER, include_transcript: true}]) {
      const response = await invoke("pages.markdown.get", input);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({effect: "read", outcome: "succeeded", result_available: true, result: native});
    }
    expect(notion.requests).toMatchObject([
      {method: "GET", pathname: `/v1/pages/${PAGE}/markdown`, notionVersion: "2026-03-11", query: {markdown_version: "v2", include_transcript: "false"}},
      {method: "GET", pathname: `/v1/pages/${USER}/markdown`, notionVersion: "2026-03-11", query: {markdown_version: "v2", include_transcript: "true"}},
    ]);
    expect(notion.requests).toHaveLength(2);
  });

  it("reads an original page once with a pinned version and unchanged native property keys under unknown capability", async () => {
    notion.answer(r => r.pathname === `/v1/pages/${PAGE}`, {status: 200, body: nativePage});
    const result = await invoke("pages.get", {page_id: PAGE});
    expect(result.status, await result.clone().text()).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({state: "completed", source_type: SOURCE, operation_id: "pages.get", effect: "read", outcome: "succeeded", result_available: true, result: nativePage});
    expect(notion.requests).toMatchObject([{method: "GET", pathname: `/v1/pages/${PAGE}`, notionVersion: "2026-03-11"}]);
    expect(notion.requests).toHaveLength(1);
  });
  it("queries exactly one modern data-source page and preserves filter, cursor and incomplete metadata", async () => {
    const input = {data_source_id: PAGE, filter_properties: ["my_property", "myProperty"], body: {start_cursor: " opaque/cursor? ", filter: {and: [{property: "my_property", number: {greater_than: 0}}, {property: "myProperty", rich_text: {contains: " untouched "}}]}, sorts: [{property: "myProperty", direction: "descending"}], result_type: "page"}};
    const native = {object: "list", type: "page_or_data_source", results: [nativePage], has_more: false, next_cursor: null, request_status: {type: "incomplete", incomplete_reason: "query_result_limit_reached"}, next_url: "https://untrusted.example/never-fetch"};
    notion.answer(r => r.pathname === `/v1/data_sources/${PAGE}/query`, {status: 200, body: native});
    const response = await invoke("data_sources.query", input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({effect: "read", result: native});
    expect(notion.requests).toHaveLength(1);
    expect(notion.requests[0]).toMatchObject({method: "POST", notionVersion: "2026-03-11", query: {filter_properties: "myProperty"}});
    expect(JSON.parse(notion.requests[0]!.body)).toEqual({...input.body, page_size: 100});
  });

  it.each([
    ["search", {body: {query: " untouched title ", filter: {property: "object", value: "data_source"}}}, "POST", "/v1/search", {object: "list", type: "page_or_data_source", results: [{object: "data_source", id: PAGE}], has_more: true, next_cursor: " cursor/next "}],
    ["blocks.get", {block_id: PAGE}, "GET", `/v1/blocks/${PAGE}`, {object: "block", id: PAGE, type: "future_unknown_block", future_unknown_block: {opaque: true}}],
    ["blocks.children.list", {block_id: PAGE, start_cursor: " untouched/+ "}, "GET", `/v1/blocks/${PAGE}/children`, {object: "list", type: "block", results: [], has_more: true, next_cursor: "n"}],
    ["databases.get", {database_id: PAGE}, "GET", `/v1/databases/${PAGE}`, {object: "database", id: PAGE, data_sources: [{id: WORKSPACE, name: "myProperty"}, {id: USER, name: "my_property"}]}],
    ["data_sources.get", {data_source_id: PAGE}, "GET", `/v1/data_sources/${PAGE}`, {object: "data_source", id: PAGE, properties: {my_property: {type: "title"}, myProperty: {type: "number"}}}],
    ["pages.properties.get", {page_id: PAGE, property_id: "a%3Ab%2Fc%3F", page_size: 1}, "GET", `/v1/pages/${PAGE}/properties/a%3Ab%2Fc%3F`, {object: "property_item", id: "a%3Ab%2Fc%3F", type: "rollup", rollup: {type: "incomplete", incomplete: {}}}],
  ] as const)("returns native %s without traversal or ID rewriting", async (operation, input, method, path, native) => {
    notion.answer(r => r.pathname === path, {status: 200, body: native});
    const response = await invoke(operation, input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual(native);
    expect(notion.requests).toHaveLength(1);
    expect(notion.requests[0]).toMatchObject({method, pathname: path, notionVersion: "2026-03-11"});
    if (operation === "blocks.children.list") expect(notion.requests[0]!.query).toEqual({page_size: "100", start_cursor: " untouched/+ "});
    if (operation === "search") expect(JSON.parse(notion.requests[0]!.body)).toEqual({...input.body, page_size: 100});
  });

  it.each([[404, "not_found", 404], [403, "forbidden", 403], [401, "connection_needs_reconnect", 409]] as const)("keeps a provider%s refusal safe and separate from capability evidence", async (status, error, expected) => {
    const logged: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout);
    const capture = vi.spyOn(process.stdout, "write").mockImplementation((...args: Parameters<typeof process.stdout.write>) => {logged.push(String(args[0])); return stdout(...args);});
    try {
      notion.answer(() => true, {status, body: {object: "error", code: status === 404 ? "object_not_found" : "restricted_resource", message: "notion-private-title-and-raw-error"}});
      const response = await invoke("pages.get", {page_id: PAGE});
      expect(response.status, await response.clone().text()).toBe(expected);
      expect(await response.json()).toMatchObject({error});
      expect(notion.requests).toHaveLength(1);
      const catalog = await fetch(`${api.baseUrl}/api/platform/source-connections/${connection}/operations`, {headers: headers()});
      const descriptor = await catalog.json() as {operations: {availability: {state: string}}[]};
      expect(descriptor.operations.every(op => op.availability.state === (status === 401 ? "reauth_required" : "unknown"))).toBe(true);
      const dashboard = await fetch(`${api.baseUrl}/api/dashboard/connections`, {headers: {cookie: `${api.cookies.session}=${own.browser.session}`}});
      expect(await dashboard.json()).toMatchObject({connections: [expect.objectContaining({id: connection, state: status === 401 ? "needs_reconnect" : "active"})]});
      expect(logged.join("")).not.toMatch(/notion-private-title-and-raw-error|unused-access-only-refresh|Ab000000|ntn_/);
    } finally {capture.mockRestore();}
  });

  it("returns property-item lists and rollup metadata without draining the continuation", async () => {
    const native = {object: "list", type: "property_item", results: [{object: "property_item", id: "title", type: "title", title: {plain_text: "private-title"}}], has_more: true, next_cursor: " property/cursor ", property_item: {id: "title", type: "rollup", rollup: {type: "incomplete", incomplete: {}}}};
    notion.answer(() => true, {status: 200, body: native});
    const response = await invoke("pages.properties.get", {page_id: PAGE, property_id: "title", start_cursor: " opaque+cursor "});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual(native);
    expect(notion.requests).toHaveLength(1);
    expect(notion.requests[0]!.query).toEqual({page_size: "100", start_cursor: " opaque+cursor "});
  });
  it("passes each property projection value once through the query encoder", async () => {
    notion.answer(() => true, {status: 200, body: nativePage});
    const response = await invoke("pages.get", {page_id: PAGE, filter_properties: ["my_property", "myProperty", "name/&?%"]});
    expect(response.status).toBe(200);
    expect(new URLSearchParams(notion.requests[0]!.search).getAll("filter_properties")).toEqual(["my_property", "myProperty", "name/&?%"]);
  });
  it("shares native property, icon and cover constraints across page creation and updates", async () => {
    for (const [index, body] of [
      {properties: {date: {date: {start: "not-a-date"}}}},
      {properties: {url: {url: "not-a-url"}}},
      {icon: {type: "icon", icon: {name: "x".repeat(101)}}},
      {cover: {type: "external", external: {url: "not-a-url"}}},
    ].entries()) {
      for (const [operation, input] of [
        ["pages.create", {body: {parent: {data_source_id: PAGE}, ...body}}],
        ["pages.update", {page_id: PAGE, body}],
      ] as const) {
        const response = await invoke(operation, input, api, `shared-constraint-${index}-${operation}`);
        expect(response.status, `${operation}: ${JSON.stringify(body)}`).toBe(400);
      }
    }
    expect(notion.requests).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connection])).rows).toEqual([{n: 0}]);
  });

  it("rejects wrong kinds, malformed encoded IDs and native input bounds before dispatch", async () => {
    for (const [operation, input] of [
      ["data_sources.query", {database_id: PAGE}], ["pages.get", {block_id: PAGE}],
      ["pages.properties.get", {page_id: PAGE, property_id: "%2E."}], ["pages.properties.get", {page_id: PAGE, property_id: "raw/separator"}],
      ["search", {body: {query: "я".repeat(250000)}}],
      ["data_sources.query", {data_source_id: PAGE, body: {sorts: Array(101).fill({property: "x", direction: "ascending"})}}],
    ] as const) expect((await invoke(operation, input)).status).toBe(400);
    expect(notion.requests).toEqual([]);
  });
  it("rejects a wrong-kind provider response instead of calling a container a data source", async () => {
    notion.answer(() => true, {status: 200, body: {object: "database", id: PAGE}});
    const response = await invoke("data_sources.get", {data_source_id: PAGE});
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({error: "provider_unavailable"});
    expect(notion.requests).toHaveLength(1);
  });
  it("requires owner reauthorization at access-only expiry without using the stored refresh token", async () => {
    await schema.query("update credentials set expires_at='2000-01-01T00:00:00Z' where connection_id=$1", [connection]);
    const response = await invoke("pages.get", {page_id: PAGE});
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({error: "connection_needs_reconnect"});
    expect(notion.requests).toEqual([]);
    const dashboard = await fetch(`${api.baseUrl}/api/dashboard/connections`, {headers: {cookie: `${api.cookies.session}=${own.browser.session}`}});
    expect(await dashboard.json()).toMatchObject({connections: [expect.objectContaining({id: connection, state: "needs_reconnect"})]});
  });

  it("shares known-missing capability evidence between instances while empty scopes remain unknown", async () => {
    const catalog = (server: TestApi) => fetch(`${server.baseUrl}/api/platform/source-connections/${connection}/operations`, {headers: headers()});
    expect(await (await catalog(otherApi)).json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({availability: {state: "unknown", reason_code: "provider_permissions_unknown", settings_path: `/app/sources/${connection}`}})])});
    expect(notion.requests).toEqual([]);
    notion.answer(() => true, {status: 200, body: nativePage});
    expect((await invoke("pages.get", {page_id: PAGE}, otherApi)).status).toBe(200);
    expect(notion.requests).toHaveLength(1);
    const db = api.app.get(DatabaseService).db;
    const captured = await new ConnectionsRepository(db).findById(own.scope, connection);
    const credential = await new CredentialsRepository(db).attachmentIdentity(own.scope, connection);
    await db.transaction(async tx => {
      const repository = new ConnectionsRepository(tx);
      const locked = await repository.lockById(own.scope, connection);
      const attached = await new CredentialsRepository(tx).attachmentIdentity(own.scope, connection);
      expect(locked).toMatchObject({state: "active", connectedAt: captured!.connectedAt, providerAccountId: WORKSPACE, credentialOwnerId: USER});
      expect(attached).toEqual(credential);
      await repository.recordOperationEvidence(own.scope, connection, {capabilities: {"Read content": false}});
    });
    for (const server of [api, otherApi]) {
      expect(await (await catalog(server)).json()).toMatchObject({operations: expect.arrayContaining([expect.objectContaining({availability: {state: "upgrade_required", reason_code: "provider_permissions_missing", settings_path: `/app/sources/${connection}`}})])});
      const denied = await invoke("pages.get", {page_id: PAGE}, server);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({error: "provider_permissions_missing"});
    }
    expect(notion.requests).toHaveLength(1);
  });
  it("does not let a delayed old-token401 end a replacement attachment on another instance", async () => {
    let reached!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => {reached = resolve;});
    const held = new Promise<void>(resolve => {release = resolve;});
    notion.answer(() => true, {status: 401, body: {object: "error", code: "unauthorized", message: "old-token-private-error"}, beforeReply: async () => {reached(); await held;}});
    const request = invoke("pages.get", {page_id: PAGE});
    try {
      await started;
      await otherApi.app.get(CredentialStore).attach(own.scope, connection, {kind: "oauth2-access-only", oauthClientId: CLIENT, secret: JSON.stringify({accessToken: notion.grant(), refreshToken: "unused-replacement-refresh"})});
    } finally {release();}
    expect((await request).status).toBe(409);
    const dashboard = await fetch(`${otherApi.baseUrl}/api/dashboard/connections`, {headers: {cookie: `${api.cookies.session}=${own.browser.session}`}});
    expect(await dashboard.json()).toMatchObject({connections: [expect.objectContaining({id: connection, state: "active"})]});
    notion.answer(() => true, {status: 200, body: nativePage});
    expect((await invoke("pages.get", {page_id: PAGE}, otherApi)).status).toBe(200);
    expect(notion.requests).toHaveLength(2);
  });
  it("sends official native author/time/verification filters without rewriting their discriminators", async () => {
    const body = {filter: {and: [{property: "Author", type: "created_by", created_by: {contains: USER}}, {property: "Edited", type: "last_edited_time", last_edited_time: {past_week: {}}}, {property: "Verification", type: "verification", verification: {does_not_equal: "expired"}}]}};
    notion.answer(() => true, {status: 200, body: {object: "list", type: "page_or_data_source", results: [], next_cursor: null, has_more: false}});
    const response = await invoke("data_sources.query", {data_source_id: PAGE, body});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(JSON.parse(notion.requests[0]!.body)).toEqual({...body, page_size: 100});
  });

  it.each([["workspace", false], ["owner", false], ["workspace", true], ["owner", true]] as const)("preserves the saved credential on Notion %s mismatch with explicit Update%s", async (mismatch, upgrade) => {
    const before = await new CredentialsRepository(api.app.get(DatabaseService).db).attachmentIdentity(own.scope, connection);
    const started = upgrade ? await postAsBrowser(api, `/api/dashboard/connections/${connection}/operation-permissions`, own.browser, {choices: [{family: "notion-update", profile: "update"}]}) : await postAsBrowser(api, `/api/dashboard/connections/${connection}/reauthorize`, own.browser);
    expect(started.status, await started.clone().text()).toBe(200);
    const {authorize_url} = await started.json() as {authorize_url: string};
    const flowCookie = started.headers.getSetCookie().map(cookie => cookie.split(";")[0]!).join("; ");
    if (mismatch === "workspace") notion.workspaceId = "00000000-0000-4000-8000-000000000099";
    else notion.userId = "00000000-0000-4000-8000-000000000099";
    const consent = await fetch(authorize_url, {redirect: "manual"});
    expect(consent.status).toBe(302);
    const landed = new URL(consent.headers.get("location")!);
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {redirect: "manual", headers: {cookie: flowCookie}});
    expect(callback.status, await callback.clone().text()).toBe(302);
    expect(new URL(callback.headers.get("location")!).searchParams.get("reason")).toBe("different_account");
    expect(await new CredentialsRepository(api.app.get(DatabaseService).db).attachmentIdentity(own.scope, connection)).toEqual(before);
    const dashboard = await fetch(`${api.baseUrl}/api/dashboard/connections`, {headers: {cookie: `${api.cookies.session}=${own.browser.session}`}});
    expect(await dashboard.json()).toMatchObject({connections: [expect.objectContaining({id: connection, state: "active"})]});
  });

});
