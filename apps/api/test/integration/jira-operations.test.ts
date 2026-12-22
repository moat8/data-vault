import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sourcePermissionCatalogSchema } from "@moat8/contract";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineJiraSource } from "../../src/modules/ingestion/sources/jira/jira.js";
import { ApplicationsRepository } from "../../src/modules/platform/unscoped/applications.repository.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeAtlassian, type FakeAtlassian } from "../support/fake-atlassian.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

const atlassian = vi.hoisted(() => ({host: ""}));
vi.mock(import("../../src/modules/ingestion/transport.js"), async importOriginal => {
  const actual = await importOriginal();
  const {toLoopback} = await import("../support/vendored-under-test.js");
  return {...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "api.atlassian.com", atlassian)};
});

const SOURCE = "jira_operations_test";
const CLIENT = {id: "jira-operations-client", secret: "jira-operations-secret"};
const SITE = "11111111-aaaa-4aaa-8aaa-111111111111";
const RESOURCE = {id: SITE, name: "Site outside selection", url: "https://display.example.invalid/site", scopes: ["read:jira-work"], avatarUrl: "private-avatar"};
const BASE = `/ex/jira/${SITE}/rest/api/3`;
const renewalFields = {scope: "read:jira-work"};

describeIntegration("Jira direct operations through Platform HTTP", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeAtlassian;
  let api: TestApi;
  let otherApi: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeAtlassian({clientId: CLIENT.id, clientSecret: CLIENT.secret, accountId: "verified-atlassian-account", tokenResponseFields: renewalFields});
    atlassian.host = fake.host;
    const env = {
      JIRA_SOURCE_CLIENT_ID: CLIENT.id, JIRA_SOURCE_CLIENT_SECRET: CLIENT.secret, SOURCE_OPERATIONS_ENABLED: "true", SOURCE_OPERATIONS_JOURNAL_KEY: "a7".repeat(32),
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "jira-test", use: "sig", alg: "EdDSA"}]}),
    };
    api = await bootApi({schema: schema.name, googleUrl: google.url, env});
    otherApi = await bootApi({schema: schema.name, googleUrl: google.url, env});
    for (const server of [api, otherApi]) server.app.get(SourceRegistry).register(underTest(defineJiraSource(), {sourceType: SOURCE, normalized: new Map(), endpoints: {authorizationEndpoint: `${fake.origin}/authorize`, tokenEndpoint: fake.tokenEndpoint}}));
  }, 120_000);

  beforeEach(async () => {
    fake.reset();
    api.resetRegistrationLimit();
    otherApi.resetRegistrationLimit();
    renewalFields.scope = "read:jira-work";
    await dropRateLimitKeys(api.queuePrefix);
  });
  afterAll(async () => {atlassian.host = ""; await otherApi?.close(); await api?.close(); await fake?.close(); await google?.close();});

  async function connected() {
    const own = await createTestAccount({api, google, schema, identity: {sub: `jira-${randomBytes(8).toString("hex")}`, email: `jira-${randomBytes(8).toString("hex")}@example.com`}});
    const connectionId = await aConnection(schema, own.scope, {sourceType: SOURCE, providerAccountId: "verified-atlassian-account"});
    await schema.query("update connections set granted_scopes=$2::jsonb, config=$3::jsonb where id=$1", [connectionId, JSON.stringify(["read:jira-work"]), JSON.stringify({selection: ["22222222-bbbb-4bbb-8bbb-222222222222"]})]);
    const tokens = fake.doorkeeper.grant();
    await api.app.get(CredentialStore).attach(own.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: CLIENT.id, secret: JSON.stringify(tokens)});
    const token = await access(own);
    fake.requests.length = 0;
    return {own, connectionId, token, tokens};
  }

  async function access(own: Awaited<ReturnType<typeof createTestAccount>>) {
    const apps = new ApplicationsRepository(schema.db);
    const app = await apps.create("Jira reader");
    await apps.addCallback(app.client_id, "https://client.example/callback");
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({client_id: app.client_id, redirect_uri: "https://client.example/callback", response_type: "code", scope: "sources:execute", state: "jira-test", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const cookies = new Map([[api.cookies.session, own.browser.session!], [api.cookies.csrf, own.browser.csrf!]]);
    async function browser(path: string, body?: object) {
      const response = await fetch(`${api.baseUrl}${path}`, {method: body ? "POST" : "GET", redirect: "manual", headers: {
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(body ? {origin: api.publicOrigin, "x-moat8-vault": own.scope.vaultId, "x-moat8-csrf": own.browser.csrf!, "content-type": "application/json"} : {}),
      }, ...(body ? {body: JSON.stringify(body)} : {})});
      for (const value of response.headers.getSetCookie()) {const pair = value.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1));}
      return response;
    }
    const start = await browser(`/api/oauth/authorize?${params}`);
    expect(start.status, await start.clone().text()).toBe(303);
    const path = new URL(start.headers.get("location")!, api.baseUrl).pathname;
    const decision = await browser(`${path}/decision`, {approve: true});
    expect(decision.status, await decision.clone().text()).toBe(200);
    const resumed = await browser(new URL((await decision.json() as {redirect_to: string}).redirect_to, api.baseUrl).pathname);
    const code = new URL(resumed.headers.get("location")!).searchParams.get("code")!;
    const response = await fetch(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({grant_type: "authorization_code", code, redirect_uri: "https://client.example/callback", code_verifier: verifier})});
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json() as {access_token: string}).access_token;
  }

  function invoke(fixture: {connectionId: string; token: string}, operation: string, input: object, server = api, key = "jira-write-key") {
    return fetch(`${server.baseUrl}/api/platform/source-connections/${fixture.connectionId}/operations/${operation}`, {method: "POST", headers: {authorization: `Bearer ${fixture.token}`, "content-type": "application/json", "idempotency-key": key}, body: JSON.stringify({input})});
  }

  it("creates one native Jira issue outside selection and replays only metadata on another instance", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["read:jira-work", "write:jira-work"]}]});
    const fields = {project: {key: " EXT "}, issuetype: {id: "00101"}, summary: " PRIVATE_SUMMARY ", parent: {key: "EXT-1"}, customfield_10001: {myProperty: "mixed", my_property: "snake", constructor: "native data"}};
    const native = {id: "00102", key: "EXT-2", self: "https://display.invalid/issue/00102"};
    fake.answer(r => r.pathname === `${BASE}/issue`, {status: 201, body: native});
    const input = {cloud_id: SITE, native: {fields}};
    const response = await invoke(fixture, "issues.create", input);
    expect(response.status, await response.clone().text()).toBe(200);
    const completed = await response.json() as {attempt_id: string};
    expect(completed).toMatchObject({outcome: "succeeded", result_available: true, result: {native}});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([["GET", "/oauth/token/accessible-resources"], ["POST", `${BASE}/issue`]]);
    expect(JSON.parse(fake.requests[1]!.body)).toEqual({fields});
    expect(fake.requests[1]!.query).toEqual({updateHistory: "false"});
    const replay = await invoke(fixture, "issues.create", input, otherApi);
    expect(await replay.json()).toMatchObject({attempt_id: completed.attempt_id, outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
    expect(fake.requests).toHaveLength(2);
  });

  it("edits native fields and ordered updates with null clearing, omitted preservation and fixed flags", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}]});
    const native = {fields: {description: null, assignee: {accountId: " 001-user "}, customfield_10001: {myProperty: "mixed", my_property: "snake"}}, update: {labels: [{add: "exact-label"}, {remove: "old-label"}], timetracking: [{edit: {remainingEstimate: "1h"}}]}};
    fake.answer(r => r.pathname === `${BASE}/issue/%20EXT%2F1%20`, {status: 204});
    const response = await invoke(fixture, "issues.edit", {cloud_id: SITE, issue_id_or_key: " EXT/1 ", native});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result: {}});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([["GET", "/oauth/token/accessible-resources"], ["PUT", `${BASE}/issue/%20EXT%2F1%20`]]);
    expect(JSON.parse(fake.requests[1]!.body)).toEqual(native);
    expect(fake.requests[1]!.query).toEqual({returnIssue: "false", notifyUsers: "true", overrideEditableFlag: "false", overrideScreenSecurity: "false"});
  });

  it("assigns exact account IDs, null and project default without choosing another identity", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}], times: 3});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/assignee`, {status: 204, times: 3});
    for (const [index, account_id] of [" 001-account ", null, "-1"].entries()) {
      const response = await invoke(fixture, "issues.assign", {cloud_id: SITE, issue_id_or_key: "EXT-1", account_id}, api, `assign-${index}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result: {}});
      expect(fake.requests.at(-1)).toMatchObject({method: "PUT", pathname: `${BASE}/issue/EXT-1/assignee`, query: {}});
      expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({accountId: account_id});
    }
    expect(fake.requests).toHaveLength(6);
  });

  it("executes one explicit workflow action ID with safe transition-screen fields", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}]});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/transitions`, {status: 204});
    const input = {cloud_id: SITE, issue_id_or_key: "EXT-1", transition_id: "00031", native: {fields: {resolution: {id: "001"}}, update: {customfield_10002: [{set: "done"}]}}};
    const response = await invoke(fixture, "issues.transition", input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result: {}});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([["GET", "/oauth/token/accessible-resources"], ["POST", `${BASE}/issue/EXT-1/transitions`]]);
    expect(JSON.parse(fake.requests[1]!.body)).toEqual({transition: {id: "00031"}, ...input.native});
  });

  it("creates native ADF1 comments with optional role/group visibility and no Markdown conversion", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}], times: 3});
    const body = {type: "doc", version: 1, content: [{type: "paragraph", content: [{type: "text", text: " PRIVATE_COMMENT ", marks: [{type: "link", attrs: {href: "https://evil.invalid/no-fetch"}}]}]}]};
    for (const [index, visibility] of [undefined, {type: "role", value: "Developers"}, {type: "group", value: "jira-users"}].entries()) {
      const native = {body, ...(visibility === undefined ? {} : {visibility})};
      const result = {id: "001-comment", ...native, author: {accountId: "001-user"}};
      fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/comment`, {status: 201, body: result});
      const response = await invoke(fixture, "comments.create", {cloud_id: SITE, issue_id_or_key: "EXT-1", native}, api, `comment-${index}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true, result: {native: result}});
      expect(fake.requests.at(-1)).toMatchObject({method: "POST", pathname: `${BASE}/issue/EXT-1/comment`, query: {}});
      expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual(native);
    }
    expect(fake.requests).toHaveLength(6);
  });

  it("rejects native command escapes, invalid kinds/operators/ADF and map bounds before reservation", async () => {
    const fixture = await connected();
    const fields = {project: {id: "10000"}, issuetype: {id: "10001"}, summary: "Summary"};
    const issue = {cloud_id: SITE, issue_id_or_key: "EXT-1"};
    const invalid: [string, object][] = [
      ["issues.create", {cloud_id: SITE, native: {fields: {...fields, issuetype: {name: "Task"}}}}],
      ["issues.create", {cloud_id: SITE, native: {fields: {...fields, parent: {name: "Parent"}}}}],
      ["issues.create", {cloud_id: SITE, native: {fields: {...fields, summary: ""}}}],
      ["issues.create", {cloud_id: SITE, native: {fields: {...fields, project: {id: "x", key: "X"}}}}],
      ["issues.edit", {...issue, native: {}}],
      ["issues.edit", {...issue, native: {fields: {summary: null}}}],
      ["issues.edit", {...issue, native: {fields: {labels: "x"}}}],
      ["issues.edit", {...issue, native: {fields: {"customfield_10001\n": null}}}],
      ["issues.edit", {...issue, native: {update: {"customfield_10001\n": [{set: null}]}}}],
      ["issues.edit", {...issue, native: {fields: {description: "**Markdown**"}}}],
      ["issues.edit", {...issue, native: {fields: {description: {type: "doc", version: 2, content: []}}}}],
      ["issues.edit", {...issue, native: {fields: {assignee: {emailAddress: "person@example.test"}}}}],
      ["issues.edit", {...issue, native: {fields: {labels: []}, update: {labels: [{set: []}]}}}],
      ["issues.edit", {...issue, native: {update: {labels: [{add: ["x"]}]}}}],
      ["issues.edit", {...issue, native: {update: {summary: [{add: "x"}]}}}],
      ["issues.edit", {...issue, native: {update: {summary: [{edit: "x"}]}}}],
      ["issues.edit", {...issue, native: {update: {labels: [{set: [], add: "x"}]}}}],
      ["issues.edit", {...issue, native: {update: {labels: []}}}],
      ["issues.edit", {...issue, native: {update: {labels: Array(101).fill({add: "x"})}}}],
      ["issues.edit", {...issue, native: {fields: Object.fromEntries(Array.from({length: 1001}, (_, i) => [`customfield_${i}`, null]))}}],
      ["issues.edit", {...issue, native: {update: Object.fromEntries(Array.from({length: 11}, (_, i) => [`customfield_${i}`, Array(100).fill({set: null})]))}}],
      ["issues.assign", {...issue}], ["issues.assign", {...issue, account_id: 1}], ["issues.assign", {...issue, account_id: "é".repeat(129)}],
      ["issues.transition", {...issue, status: "Done"}],
      ["issues.transition", {...issue, transition_id: "31", native: {transition: {id: "32"}}}],
      ["comments.create", {...issue, native: {body: "Markdown"}}],
      ["comments.create", {...issue, native: {body: {type: "doc", version: 1, content: [{type: "not_adf"}]}}}],
      ["comments.create", {...issue, native: {body: {type: "doc", version: 1, content: [], extra: true}}}],
      ["comments.create", {...issue, native: {body: {type: "doc", version: 1, content: []}, visibility: {type: "user", value: "1"}}}],
    ];
    for (const key of ["comment", "worklog", "issuelinks", "attachment", "status", "project", "unknown", "customfield_x", "__proto__", "constructor", "prototype"]) {
      for (const map of ["fields", "update"]) invalid.push(["issues.edit", {...issue, native: {[map]: JSON.parse(`{"${key}":${map === "fields" ? "null" : '[{"set":null}]'}}`)}}]);
    }
    for (const key of ["transition", "properties", "historyMetadata", "overrideEditableFlag", "overrideScreenSecurity"]) invalid.push(["issues.edit", {...issue, native: {fields: {summary: "x"}, [key]: {}}}]);
    for (const [operation, input] of invalid) {
      const response = await invoke(fixture, operation, input);
      expect(response.status, `${operation}: ${await response.clone().text()}`).toBe(400);
      // Stay below the shared 60/minute ingress limit; this test exercises schema rejection.
      await dropRateLimitKeys(api.queuePrefix);
    }
    expect(fake.requests).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [fixture.connectionId])).rows).toEqual([{n: 0}]);
  });

  it("records a typed required-field refusal and documented edit conflict without retry or grant expansion", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}], times: 3});
    fake.answer(r => r.pathname === `${BASE}/issue`, {status: 400, body: {errorMessages: [], errors: {customfield_10009: "PRIVATE_REQUIRED_FIELD"}}});
    const create = await invoke(fixture, "issues.create", {cloud_id: SITE, native: {fields: {project: {id: "1"}, issuetype: {id: "2"}, summary: "Private"}}});
    expect(create.status, await create.clone().text()).toBe(200);
    expect(await create.json()).toMatchObject({outcome: "rejected", failure: {error: "provider_rejected"}});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1`, {status: 409, rawBody: "not JSON"});
    const editInput = {cloud_id: SITE, issue_id_or_key: "EXT-1", native: {fields: {summary: "new"}}};
    const conflict = await invoke(fixture, "issues.edit", editInput);
    expect(await conflict.json()).toMatchObject({outcome: "conflict", failure: {error: "provider_conflict"}});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1`, {status: 403, body: {errorMessages: ["PRIVATE_ACL_REFUSAL"], errors: {}}});
    const acl = await invoke(fixture, "issues.edit", editInput, api, "acl-key");
    expect(await acl.json()).toMatchObject({outcome: "rejected", failure: {error: "provider_rejected"}});
    expect(fake.requests).toHaveLength(6);
    expect((await schema.query("select state,granted_scopes from connections where id=$1", [fixture.connectionId])).rows).toEqual([{state: "active", granted_scopes: ["read:jira-work", "write:jira-work"]}]);
  });

  it.each(["issues.create", "comments.create"])("keeps %s unknown after the real exchange timeout and never resends the same key", async operation => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}]});
    const input = operation === "issues.create" ? {cloud_id: SITE, native: {fields: {project: {id: "1"}, issuetype: {id: "2"}, summary: "PRIVATE_TIMEOUT_CREATE"}}} : {cloud_id: SITE, issue_id_or_key: "EXT-1", native: {body: {type: "doc", version: 1, content: []}}};
    fake.answer(r => r.method === "POST" && r.pathname.startsWith(`${BASE}/issue`), {status: 201, hang: true});
    const response = await invoke(fixture, operation, input);
    expect(response.status, await response.clone().text()).toBe(200);
    const completed = await response.json() as {attempt_id: string};
    expect(completed).toMatchObject({outcome: "unknown", result_available: false});
    const replay = await invoke(fixture, operation, input, otherApi);
    expect(await replay.json()).toMatchObject({attempt_id: completed.attempt_id, outcome: "unknown", result_available: false});
    const status = await fetch(`${otherApi.baseUrl}/api/platform/source-connections/${fixture.connectionId}/operations/${operation}/attempts/${completed.attempt_id}`, {headers: {authorization: `Bearer ${fixture.token}`}});
    expect(await status.json()).toMatchObject({attempt_id: completed.attempt_id, outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(fake.requests).toHaveLength(2);
  }, 40_000);

  it("preserves 201/204 effect evidence independently of malformed, oversized or unavailable native results", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}], times: 5});
    const create = {cloud_id: SITE, native: {fields: {project: {id: "1"}, issuetype: {id: "2"}, summary: "PRIVATE_EVIDENCE_SUMMARY"}}};
    const adf = {type: "doc", version: 1, content: []};
    for (const [index, answer] of [{status: 201, rawBody: "{invalid"}, {status: 201, body: {id: 42}}, {status: 201, body: {id: "PRIVATE_OBJECT_ID", key: "EXT-2", self: "x".repeat(32 * 1024 * 1024)}}].entries()) {
      fake.answer(r => r.pathname === `${BASE}/issue`, answer);
      const response = await invoke(fixture, "issues.create", create, api, `evidence-${index}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: false});
    }
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/comment`, {status: 201, rawBody: "invalid"});
    expect(await (await invoke(fixture, "comments.create", {cloud_id: SITE, issue_id_or_key: "EXT-1", native: {body: adf}})).json()).toMatchObject({outcome: "succeeded", result_available: false});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/assignee`, {status: 204, rawBody: "not JSON"});
    expect(await (await invoke(fixture, "issues.assign", {cloud_id: SITE, issue_id_or_key: "EXT-1", account_id: null})).json()).toMatchObject({outcome: "succeeded", result_available: true, result: {}});
    const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [fixture.connectionId])).rows);
    expect(journal).not.toMatch(/PRIVATE_EVIDENCE_SUMMARY|PRIVATE_OBJECT_ID|EXT-1|EXT-2|evidence-[0-9]|jira-write-key/);
    expect(journal).not.toContain(fixture.tokens.accessToken);
    expect(fake.requests).toHaveLength(10);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [fixture.connectionId])).rows).toEqual([{n: 0}]);
    expect((await schema.query("select last_pulse_at from vaults where id=$1", [fixture.own.scope.vaultId])).rows).toEqual([{last_pulse_at: null}]);
  });

  it("reserves only one concurrent Jira command across instances and rejects same-key changed fields", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}]});
    const input = {cloud_id: SITE, native: {fields: {project: {id: "1"}, issuetype: {id: "2"}, summary: "one"}}};
    let arrived!: () => void, release!: () => void;
    const arrival = new Promise<void>(resolve => {arrived = resolve;});
    const resume = new Promise<void>(resolve => {release = resolve;});
    fake.before(r => r.pathname === `${BASE}/issue`, async () => {arrived(); await resume;});
    fake.answer(r => r.pathname === `${BASE}/issue`, {status: 201, body: {id: "1", key: "EXT-1"}});
    const first = invoke(fixture, "issues.create", input);
    try {
      await arrival;
      const second = await invoke(fixture, "issues.create", input, otherApi);
      expect(second.status, await second.clone().text()).toBe(202);
      expect(await second.json()).toMatchObject({state: "in_progress"});
      const mismatch = await invoke(fixture, "issues.create", {...input, native: {fields: {...input.native.fields, summary: "two"}}}, otherApi);
      expect(mismatch.status, await mismatch.clone().text()).toBe(409);
      expect(await mismatch.json()).toMatchObject({error: "idempotency_key_reused"});
    } finally {release();}
    expect(await (await first).json()).toMatchObject({outcome: "succeeded"});
    expect(fake.requests).toHaveLength(2);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [fixture.connectionId])).rows).toEqual([{n: 1}]);
  });

  it("denies missing write/Site proof and fences attachment or grant changes between preflight and mutation", async () => {
    const fixture = await connected();
    const input = {cloud_id: SITE, issue_id_or_key: "EXT-1", account_id: null};
    const missing = await invoke(fixture, "issues.assign", input);
    expect(missing.status).toBe(403);
    expect(fake.requests).toEqual([]);
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    for (const scopes of [["read:jira-work"], ["read:confluence-content.all"]]) {
      fake.requests.length = 0;
      fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes}]});
      const response = await invoke(fixture, "issues.assign", input, api, scopes[0]);
      expect(await response.json()).toMatchObject({outcome: "rejected", failure: {error: "operation_admission_rejected"}});
      expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token/accessible-resources"]);
    }
    const previous = (await schema.query("select connected_at from connections where id=$1", [fixture.connectionId])).rows[0]!.connected_at;
    for (const scenario of ["attachment", "grant"]) {
      fake.requests.length = 0;
      fake.before(r => r.pathname === "/oauth/token/accessible-resources", async () => {
        if (scenario === "attachment") await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [fixture.connectionId]);
        else await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work"])]);
      });
      fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}]});
      const response = await invoke(fixture, "issues.assign", input, api, `race-${scenario}`);
      expect(await response.json()).toMatchObject({outcome: "rejected", failure: {error: "operation_admission_rejected"}});
      expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token/accessible-resources"]);
      await schema.query("update connections set connected_at=$2,granted_scopes=$3::jsonb where id=$1", [fixture.connectionId, previous, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    }
  });

  it("keeps ambiguous errors unknown and validates raw custom-field own values without leaking content to logs or journal", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["write:jira-work"]}], times: 3});
    const input = {cloud_id: SITE, issue_id_or_key: "EXT-1", native: {fields: {customfield_10001: JSON.parse('{"__proto__":{"myProperty":"PRIVATE_NATIVE_VALUE","my_property":"PRIVATE_SNAKE_VALUE"},"constructor":"PRIVATE_CONSTRUCTOR_VALUE"}')}}};
    const output: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout), stderr = process.stderr.write.bind(process.stderr);
    const out = vi.spyOn(process.stdout, "write").mockImplementation((...args: Parameters<typeof process.stdout.write>) => {output.push(String(args[0])); return stdout(...args);});
    const err = vi.spyOn(process.stderr, "write").mockImplementation((...args: Parameters<typeof process.stderr.write>) => {output.push(String(args[0])); return stderr(...args);});
    try {
      for (const [index, answer] of [{status: 503, body: {errorMessages: ["PRIVATE_PROVIDER_ERROR"], errors: {}}}, {status: 400, rawBody: "PRIVATE_PROXY_ERROR"}, {status: 204}].entries()) {
        fake.answer(r => r.pathname === `${BASE}/issue/EXT-1`, answer);
        const response = await invoke(fixture, "issues.edit", input, api, `private-write-key-${index}`);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({outcome: index < 2 ? "unknown" : "succeeded"});
        expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual(input.native);
      }
      const journal = JSON.stringify((await schema.query("select * from source_operation_attempts where connection_id=$1", [fixture.connectionId])).rows);
      expect(output.join(" ") + journal).not.toMatch(/PRIVATE_|private-write-key-|EXT-1/);
      expect(output.join(" ") + journal).not.toContain(fixture.tokens.accessToken);
    } finally {out.mockRestore(); err.mockRestore();}
    expect(fake.requests).toHaveLength(6);
  });

  it("rechecks renewed write scope evidence before any Site or mutation dispatch", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work", "write:jira-work"])]);
    await schema.query("update credentials set expires_at=$2 where connection_id=$1", [fixture.connectionId, new Date(0)]);
    renewalFields.scope = "read:jira-work";
    const response = await invoke(fixture, "issues.assign", {cloud_id: SITE, issue_id_or_key: "EXT-1", account_id: null});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "rejected", failure: {error: "operation_admission_rejected"}});
    expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token", "/me"]);
    expect((await schema.query("select granted_scopes from connections where id=$1", [fixture.connectionId])).rows).toEqual([{granted_scopes: ["read:jira-work"]}]);
    expect((await schema.query("select count(*)::int as n from credentials where connection_id=$1", [fixture.connectionId])).rows).toEqual([{n: 1}]);
  });

  function ownerBrowser(fixture: Awaited<ReturnType<typeof connected>>) {
    const cookies = new Map([[api.cookies.session, fixture.own.browser.session!], [api.cookies.csrf, fixture.own.browser.csrf!]]);
    return async (path: string, body?: object) => {
      const response = await fetch(`${api.baseUrl}${path}`, {method: body ? "POST" : "GET", redirect: "manual", headers: {
        cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
        ...(body ? {origin: api.publicOrigin, "content-type": "application/json", "x-moat8-csrf": fixture.own.browser.csrf!, "x-moat8-vault": fixture.own.scope.vaultId} : {}),
      }, ...(body ? {body: JSON.stringify(body)} : {})});
      for (const cookie of response.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1));}
      return response;
    };
  }

  it("requires explicit owner Jira write opt-in, preserves baseline and atomically attaches actual evidence", async () => {
    const fixture = await connected();
    const browser = ownerBrowser(fixture);
    const auth = defineJiraSource().authKind;
    if (auth.kind !== "oauth2-refresh") throw new Error("Jira requires renewable OAuth");
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(auth.scopes)]);
    const path = `/api/dashboard/connections/${fixture.connectionId}/operation-permissions`;
    const catalog = sourcePermissionCatalogSchema.parse(await (await browser(path)).json());
    expect(catalog).toMatchObject({enabled: true, families: [{family: "jira-write", flow: "oauth", profiles: [{id: "write", requested_scopes: ["write:jira-work"]}]}]});
    expect(fake.requests).toEqual([]);
    const response = await browser(path, {choices: [{family: "jira-write", profile: "write"}]});
    expect(response.status, await response.clone().text()).toBe(200);
    const authorize = new URL((await response.json() as {authorize_url: string}).authorize_url);
    expect(authorize.searchParams.get("scope")?.split(" ")).toEqual([...auth.scopes, "write:jira-work"]);
    expect(authorize.searchParams.get("prompt")).toBe("consent");
    expect(authorize.searchParams.get("client_id")).toBe(CLIENT.id);
    renewalFields.scope = [...auth.scopes, "write:jira-work"].join(" ");
    const provider = await fetch(authorize, {redirect: "manual"});
    expect(provider.status).toBe(302);
    const callbackUrl = new URL(provider.headers.get("location")!);
    expect((await browser(callbackUrl.pathname + callbackUrl.search)).headers.get("location")).toContain("connect=ok");
    expect((await schema.query("select provider_account_id,credential_owner_id,granted_scopes,config from connections where id=$1", [fixture.connectionId])).rows).toEqual([{provider_account_id: "verified-atlassian-account", credential_owner_id: null, granted_scopes: [...auth.scopes, "write:jira-work"], config: {selection: ["22222222-bbbb-4bbb-8bbb-222222222222"]}}]);
    expect((await schema.query("select oauth_client_id from credentials where connection_id=$1", [fixture.connectionId])).rows).toEqual([{oauth_client_id: CLIENT.id}]);
    const reconnect = await browser(`/api/dashboard/connections/${fixture.connectionId}/reauthorize`, {});
    expect(new URL((await reconnect.json() as {authorize_url: string}).authorize_url).searchParams.get("scope")?.split(" ")).toEqual([...auth.scopes, "write:jira-work"]);
  });

  it("keeps the local Jira credential on partial, denied, mismatched, missing-refresh, client and late upgrade callbacks", async () => {
    const fixture = await connected();
    const browser = ownerBrowser(fixture);
    const auth = defineJiraSource().authKind;
    if (auth.kind !== "oauth2-refresh") throw new Error("Jira requires renewable OAuth");
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(auth.scopes)]);
    const secret = revealSourceSecret((await api.app.get(CredentialStore).open(fixture.own.scope, fixture.connectionId))!);
    for (const scenario of ["partial", "denied", "identity", "missing-refresh", "client", "late"] as const) {
      const start = await browser(`/api/dashboard/connections/${fixture.connectionId}/operation-permissions`, {choices: [{family: "jira-write", profile: "write"}]});
      expect(start.status, await start.clone().text()).toBe(200);
      const authorize = new URL((await start.json() as {authorize_url: string}).authorize_url);
      const prior = (await schema.query("select connected_at from connections where id=$1", [fixture.connectionId])).rows[0]!.connected_at;
      renewalFields.scope = [...auth.scopes, ...(scenario === "partial" ? [] : ["write:jira-work"])].join(" ");
      if (scenario === "identity") fake.accountId = "other-atlassian-account";
      if (scenario === "client") Object.assign(api.app.get(ConfigService).config, {jiraSourceClientId: "changed-client"});
      if (scenario === "late") await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [fixture.connectionId]);
      if (scenario === "missing-refresh") {
        const pair = fake.doorkeeper.grant();
        fake.doorkeeper.answerNextToken({status: 200, contentType: "application/json", body: JSON.stringify({access_token: pair.accessToken, token_type: "Bearer", scope: renewalFields.scope})});
      }
      try {
        let callbackUrl: URL;
        if (scenario === "denied") {callbackUrl = new URL(authorize.searchParams.get("redirect_uri")!); callbackUrl.searchParams.set("state", authorize.searchParams.get("state")!); callbackUrl.searchParams.set("error", "access_denied");}
        else {const provider = await fetch(authorize, {redirect: "manual"}); callbackUrl = new URL(provider.headers.get("location")!);}
        const callback = await browser(callbackUrl.pathname + callbackUrl.search);
        expect(callback.headers.get("location"), scenario).toContain("connect=failed");
        expect(revealSourceSecret((await api.app.get(CredentialStore).open(fixture.own.scope, fixture.connectionId))!), scenario).toBe(secret);
        expect((await schema.query("select granted_scopes from connections where id=$1", [fixture.connectionId])).rows[0]!.granted_scopes).toEqual(auth.scopes);
      } finally {
        fake.accountId = "verified-atlassian-account";
        Object.assign(api.app.get(ConfigService).config, {jiraSourceClientId: CLIENT.id});
        await schema.query("update connections set connected_at=$2 where id=$1", [fixture.connectionId, prior]);
      }
    }
  });

  it("reads one create issue-type metadata page with native IDs and pagination, without fetching fields", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 2});
    const native = {startAt: 7, maxResults: 2, total: 12, issueTypes: [{id: "00101", name: "Subtask", subtask: true, hierarchyLevel: -1, self: "https://evil.invalid/type"}]};
    fake.answer(r => r.pathname === `${BASE}/issue/createmeta/%20A%2FB%20/issuetypes`, {status: 200, body: native, times: 2});
    const response = await invoke(fixture, "create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: " A/B ", start_at: 7, page_size: 2});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({native});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([["GET", "/oauth/token/accessible-resources"], ["GET", `${BASE}/issue/createmeta/%20A%2FB%20/issuetypes`]]);
    expect(fake.requests[1]!.query).toEqual({startAt: "7", maxResults: "2"});
    const defaults = await invoke(fixture, "create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: " A/B "});
    expect(defaults.status, await defaults.clone().text()).toBe(200);
    expect(fake.requests.at(-1)!.query).toEqual({startAt: "0", maxResults: "100"});
  });

  it("reads a create field metadata array preserving required custom fields, allowed values and defaults", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
    const field = {fieldId: "customfield_10001", key: "customfield_10001", name: "Native field", required: true,
      schema: {type: "option", custom: "com.atlassian.jira.plugin.system.customfieldtypes:select", customId: 10001},
      operations: ["set"], allowedValues: [{id: "0001", value: "Value", myProperty: "mixed", my_property: "snake"}],
      hasDefaultValue: true, defaultValue: {id: "0001", value: "Value"}, autoCompleteUrl: "https://evil.invalid/no-fetch"};
    const native = {startAt: 3, maxResults: 1, total: 30, fields: [field]};
    fake.answer(r => r.pathname === `${BASE}/issue/createmeta/EXT/issuetypes/%2000101%2FA%20`, {status: 200, body: native});
    const response = await invoke(fixture, "create_metadata.fields.list", {cloud_id: SITE, project_id_or_key: "EXT", issue_type_id: " 00101/A ", start_at: 3, page_size: 1});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({native});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([["GET", "/oauth/token/accessible-resources"], ["GET", `${BASE}/issue/createmeta/EXT/issuetypes/%2000101%2FA%20`]]);
    expect(fake.requests[1]!.query).toEqual({startAt: "3", maxResults: "1"});
  });

  it("reads edit metadata as a native dynamic fields map with fixed security flags and no mutation", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
    const field = {key: "customfield_10001", name: "Custom", required: false, schema: {type: "string", customId: 10001},
      operations: ["set", "add", "remove"], allowedValues: [{myProperty: "mixed", my_property: "snake"}], defaultValue: null};
    const native = JSON.parse(JSON.stringify({fields: {customfield_10001: field, myProperty: {...field, name: "mixed"}, my_property: {...field, name: "snake"}}}));
    Object.defineProperty(native.fields, "__proto__", {value: field, enumerable: true});
    fake.answer(r => r.pathname === `${BASE}/issue/%20EXT%2F1%20/editmeta`, {status: 200, body: native});
    const response = await invoke(fixture, "edit_metadata.get", {cloud_id: SITE, issue_id_or_key: " EXT/1 "});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({native});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([["GET", "/oauth/token/accessible-resources"], ["GET", `${BASE}/issue/%20EXT%2F1%20/editmeta`]]);
    expect(fake.requests[1]!.query).toEqual({overrideEditableFlag: "false", overrideScreenSecurity: "false"});
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("reads fresh transitions every time with default fields expansion and no unavailable or remote-only bypass", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 2});
    const native = {transitions: [{id: "00031", name: "Resolve", to: {id: "10001", name: "Done", statusCategory: {id: 3, key: "done"}},
      hasScreen: true, isAvailable: true, fields: {customfield_10001: {key: "customfield_10001", name: "Resolution detail", required: true,
        schema: {type: "string"}, operations: ["set"], allowedValues: ["fixed"], defaultValue: "fixed"}}}]};
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/transitions`, {status: 200, body: native});
    const first = await invoke(fixture, "transitions.list", {cloud_id: SITE, issue_id_or_key: "EXT-1"});
    expect(first.status, await first.clone().text()).toBe(200);
    expect((await first.json() as {result: unknown}).result).toEqual({native});
    expect(fake.requests.at(-1)!.query).toEqual({expand: "transitions.fields", includeUnavailableTransitions: "false", skipRemoteOnlyCondition: "false"});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/transitions`, {status: 200, body: {transitions: []}});
    const second = await invoke(fixture, "transitions.list", {cloud_id: SITE, issue_id_or_key: "EXT-1", include_fields: false}, otherApi);
    expect(second.status, await second.clone().text()).toBe(200);
    expect((await second.json() as {result: unknown}).result).toEqual({native: {transitions: []}});
    expect(fake.requests.at(-1)!.query).toEqual({includeUnavailableTransitions: "false", skipRemoteOnlyCondition: "false"});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([
      ["GET", "/oauth/token/accessible-resources"], ["GET", `${BASE}/issue/EXT-1/transitions`],
      ["GET", "/oauth/token/accessible-resources"], ["GET", `${BASE}/issue/EXT-1/transitions`],
    ]);
  });

  it.each([
    {operation: "create_metadata.issue_types.list", input: {project_id_or_key: "EXT"}, path: "issue/createmeta/EXT/issuetypes"},
    {operation: "create_metadata.fields.list", input: {project_id_or_key: "EXT", issue_type_id: "00101"}, path: "issue/createmeta/EXT/issuetypes/00101"},
    {operation: "edit_metadata.get", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/editmeta"},
    {operation: "transitions.list", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/transitions"},
  ])("denies missing current Site/read grants and native ACL for $operation without retry or disabling the Connection", async ({operation, input, path}) => {
    const fixture = await connected();
    for (const resources of [[], [{...RESOURCE, scopes: ["read:confluence-content.all"]}], [{...RESOURCE, scopes: ["write:jira-work"]}]]) {
      fake.requests.length = 0;
      fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: resources});
      const response = await invoke(fixture, operation, {cloud_id: SITE, ...input});
      expect(response.status, await response.clone().text()).toBe(403);
      expect(await response.json()).toMatchObject({error: "provider_permissions_missing"});
      expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token/accessible-resources"]);
    }
    for (const status of [403, 404]) {
      fake.requests.length = 0;
      fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
      fake.answer(r => r.pathname === `${BASE}/${path}`, {status, body: {errorMessages: ["PRIVATE_METADATA_PERMISSION_ERROR"]}});
      const response = await invoke(fixture, operation, {cloud_id: SITE, ...input});
      expect(response.status, await response.clone().text()).toBe(status);
      expect(await response.text()).not.toContain("PRIVATE_METADATA_PERMISSION_ERROR");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token/accessible-resources", `${BASE}/${path}`]);
    }
    fake.requests.length = 0;
    await schema.query("update connections set granted_scopes='[]'::jsonb where id=$1", [fixture.connectionId]);
    expect((await invoke(fixture, operation, {cloud_id: SITE, ...input})).status).toBe(403);
    expect(fake.requests).toEqual([]);
    expect((await schema.query("select state from connections where id=$1", [fixture.connectionId])).rows).toEqual([{state: "active"}]);
  });

  it("validates raw native metadata values even under prototype-looking field names", async () => {
    const fixture = await connected();
    const field = {key: "customfield_10001", required: false, name: "Field", schema: {type: "string"}, operations: ["set"]};
    for (const name of ["__proto__", "constructor", "prototype", "my_property", "myProperty"]) {
      for (const value of [7, {...field, required: "false"}, {...field, operations: [42]}, field]) {
        const native = {fields: {[name]: value}};
        fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
        fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/editmeta`, {status: 200, body: native});
        const response = await invoke(fixture, "edit_metadata.get", {cloud_id: SITE, issue_id_or_key: "EXT-1"});
        const valid = typeof value === "object" && value.required === false && value.operations?.[0] === "set";
        expect(response.status, `${name}: ${JSON.stringify(value)}`).toBe(valid ? 200 : 503);
        if (valid) expect((await response.json() as {result: unknown}).result).toEqual({native});
        else expect(await response.json()).toMatchObject({error: "provider_unavailable"});
      }
    }
  });

  it("rejects metadata bypasses, arbitrary expansion, invalid IDs and page bounds before provider work", async () => {
    const fixture = await connected();
    for (const [operation, input] of [
      ["create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: "EXT", page_size: 101}],
      ["create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: "EXT", start_at: -1}],
      ["create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: "EXT", start_at: 2147483648}],
      ["create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: "EXT", page_size: 0}],
      ["create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: "EXT", page_size: "1"}],
      ["create_metadata.issue_types.list", {cloud_id: SITE, project_id_or_key: "EXT", expand: "projects.issuetypes.fields"}],
      ["create_metadata.fields.list", {cloud_id: SITE, project_id_or_key: "EXT"}],
      ["create_metadata.fields.list", {cloud_id: SITE, project_id_or_key: "EXT", issue_type_id: "é".repeat(129)}],
      ["create_metadata.fields.list", {cloud_id: SITE, project_id_or_key: "EXT", issue_type_id: ".."}],
      ["edit_metadata.get", {cloud_id: SITE, issue_id_or_key: "EXT-1", overrideEditableFlag: true}],
      ["edit_metadata.get", {cloud_id: SITE, issue_id_or_key: "EXT-1", overrideScreenSecurity: false}],
      ["edit_metadata.get", {cloud_id: SITE, issue_id_or_key: "EXT-1", url: "https://evil.invalid"}],
      ["transitions.list", {cloud_id: SITE, issue_id_or_key: "EXT-1", include_fields: "false"}],
      ["transitions.list", {cloud_id: SITE, issue_id_or_key: "EXT-1", expand: "transitions.fields"}],
      ["transitions.list", {cloud_id: SITE, issue_id_or_key: "EXT-1", includeUnavailableTransitions: true}],
      ["transitions.list", {cloud_id: SITE, issue_id_or_key: "EXT-1", skipRemoteOnlyCondition: true}],
    ] as const) {
      const response = await invoke(fixture, operation, input);
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({error: "validation_failed"});
    }
    expect(fake.requests).toEqual([]);
  });

  it("refuses malformed metadata and excessive JSON/bytes instead of truncating or turning create arrays into edit maps", async () => {
    const fixture = await connected();
    const field = {fieldId: "customfield_10001", key: "customfield_10001", name: "Custom", required: true, schema: {type: "string"}, operations: ["set"]};
    const page = {startAt: 0, maxResults: 100, total: 1};
    const cases = [
      {operation: "create_metadata.issue_types.list", input: {project_id_or_key: "EXT"}, path: "issue/createmeta/EXT/issuetypes", native: {...page, values: []}},
      {operation: "create_metadata.issue_types.list", input: {project_id_or_key: "EXT"}, path: "issue/createmeta/EXT/issuetypes", native: {...page, issueTypes: [{id: "1"}]}},
      {operation: "create_metadata.issue_types.list", input: {project_id_or_key: "EXT"}, path: "issue/createmeta/EXT/issuetypes", native: {...page, issueTypes: Array(101).fill({id: "1", name: "Task"})}},
      {operation: "create_metadata.fields.list", input: {project_id_or_key: "EXT", issue_type_id: "1"}, path: "issue/createmeta/EXT/issuetypes/1", native: {...page, fields: {customfield_10001: field}}},
      {operation: "create_metadata.fields.list", input: {project_id_or_key: "EXT", issue_type_id: "1"}, path: "issue/createmeta/EXT/issuetypes/1", native: {...page, fields: [{...field, required: "true"}]}},
      {operation: "create_metadata.fields.list", input: {project_id_or_key: "EXT", issue_type_id: "1"}, path: "issue/createmeta/EXT/issuetypes/1", native: {...page, fields: [{...field, fieldId: 1}]}},
      {operation: "create_metadata.fields.list", input: {project_id_or_key: "EXT", issue_type_id: "1"}, path: "issue/createmeta/EXT/issuetypes/1", native: {...page, fields: Array(101).fill(field)}},
      {operation: "edit_metadata.get", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/editmeta", native: {fields: [field]}},
      {operation: "edit_metadata.get", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/editmeta", native: {fields: {customfield_10001: {...field, schema: []}}}},
      {operation: "edit_metadata.get", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/editmeta", native: {fields: {customfield_10001: {...field, operations: [42]}}}},
      {operation: "transitions.list", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/transitions", native: {transitions: [{name: "Missing ID"}]}},
      {operation: "transitions.list", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/transitions", native: {transitions: [{id: "1", to: []}]}},
      {operation: "transitions.list", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/transitions", native: {transitions: [{id: "1", fields: {customfield_10001: {...field, allowedValues: {}}}}]}},
      {operation: "edit_metadata.get", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/editmeta", native: {fields: {customfield_10001: {...field, allowedValues: Array(100001).fill(null)}}}},
      {operation: "edit_metadata.get", input: {issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/editmeta", native: {fields: {customfield_10001: {...field, defaultValue: "x".repeat(32 * 1024 * 1024)}}}},
    ];
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: cases.length});
    for (const item of cases) {
      fake.answer(r => r.pathname === `${BASE}/${item.path}`, {status: 200, body: item.native});
      const response = await invoke(fixture, item.operation, {cloud_id: SITE, ...item.input});
      expect(response.status, await response.clone().text()).toBe(503);
      expect(await response.json()).toMatchObject({error: "provider_unavailable"});
    }
    expect(fake.requests).toHaveLength(cases.length * 2);
  });

  it("rechecks metadata Site access with the renewed token and rejects narrowed read evidence", async () => {
    const fixture = await connected();
    await schema.query("update credentials set expires_at=$2 where connection_id=$1", [fixture.connectionId, new Date(0)]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/editmeta`, {status: 200, body: {fields: {}}});
    const response = await invoke(fixture, "edit_metadata.get", {cloud_id: SITE, issue_id_or_key: "EXT-1"}, otherApi);
    expect(response.status, await response.clone().text()).toBe(200);
    const currentToken = fake.requests.find(r => r.pathname === "/me")!.authorization;
    expect(currentToken).not.toBe(`Bearer ${fixture.tokens.accessToken}`);
    expect(fake.requests.filter(r => r.pathname.endsWith("/editmeta") || r.pathname === "/oauth/token/accessible-resources").map(r => r.authorization)).toEqual([currentToken, currentToken]);
    renewalFields.scope = "read:jira-user";
    await schema.query("update credentials set expires_at=$2 where connection_id=$1", [fixture.connectionId, new Date(0)]);
    fake.requests.length = 0;
    expect((await invoke(fixture, "transitions.list", {cloud_id: SITE, issue_id_or_key: "EXT-1"})).status).toBe(403);
    expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token", "/me"]);
  });

  it("bootstraps minimal Jira Sites with one protected read, coalescing duplicates and excluding same-ID Confluence", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE, {...RESOURCE}, {...RESOURCE, name: "Confluence", scopes: ["read:confluence-content.all"]}]});
    const response = await invoke(fixture, "sites.list", {});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json() as {result: unknown}).result).toEqual({sites: [{cloud_id: SITE, name: RESOURCE.name, url: RESOURCE.url}]});
    expect(fake.requests.map(r => [r.method, r.pathname, r.authorization])).toEqual([["GET", "/oauth/token/accessible-resources", `Bearer ${fixture.tokens.accessToken}`]]);
  });

  it("uses a fresh Site proof for project pages outside selection, never follows display or nextPage URLs", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 3});
    fake.answer(r => r.pathname === `${BASE}/project/search`, {status: 200, body: {startAt: 7, maxResults: 2, total: 10, isLast: false, nextPage: "https://evil.invalid/private", values: [{id: "00100", key: "EXT", name: "External project"}]}});
    const bootstrap = await invoke(fixture, "sites.list", {});
    const {result} = await bootstrap.json() as {result: {sites: {cloud_id: string}[]}};
    const response = await invoke(fixture, "projects.list", {cloud_id: result.sites[0]!.cloud_id, start_at: 7, page_size: 2, query: "  project Ω "});
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({result: {native: {startAt: 7, maxResults: 2, isLast: false, nextPage: "https://evil.invalid/private", values: [{id: "00100", key: "EXT"}]}}});
    expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token/accessible-resources", "/oauth/token/accessible-resources", `${BASE}/project/search`]);
    expect(fake.requests[2]!.query).toEqual({startAt: "7", maxResults: "2", query: "  project Ω "});
    fake.answer(r => r.pathname === `${BASE}/project/%20A%2FB%20`, {status: 200, body: {id: "00100", key: "EXT", name: "External project", self: "https://evil.invalid/self"}});
    const one = await invoke(fixture, "projects.get", {cloud_id: SITE, project_id_or_key: " A/B "});
    expect(one.status, await one.clone().text()).toBe(200);
    expect(fake.requests.at(-1)).toMatchObject({method: "GET", pathname: `${BASE}/project/%20A%2FB%20`, query: {}});
  });

  it("forwards exact JQL to enhanced POST search with native selectors, continuation and ADF keys", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 3});
    const native = {issues: [{id: "00101", key: "EXT-1", fields: {
      customfield_10001: {myProperty: "mixed", my_property: "snake"}, updated: "2026-11-03T10:02:00.000+0300",
      assignee: {accountId: "001-account", displayName: "Person"},
      description: {type: "doc", version: 1, content: [{type: "paragraph", content: [{type: "text", text: "private ADF", marks: [{type: "link", attrs: {href: "https://evil.invalid/never-fetch"}}]}]}]},
      comment: {startAt: 0, maxResults: 1, total: 20, comments: []},
    }}], isLast: false, nextPageToken: "  opaque/+== ", names: {customfield_10001: "Native name"}};
    fake.answer(r => r.pathname === `${BASE}/search/jql`, {status: 200, body: native, times: 2});
    const jql = '  project = "EXT" AND assignee = currentUser()\nORDER BY updated DESC  ';
    const input = {cloud_id: SITE, jql, next_page_token: "  cursor/+== ", page_size: 3, fields: ["*all", "-comment", "customfield_10001"], include_names_schema: true};
    const response = await invoke(fixture, "issues.search", input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json() as {result: unknown}).result).toEqual({native});
    expect(fake.requests.map(r => [r.method, r.pathname])).toEqual([["GET", "/oauth/token/accessible-resources"], ["POST", `${BASE}/search/jql`]]);
    expect(fake.requests[1]!.query).toEqual({});
    expect(JSON.parse(fake.requests[1]!.body)).toEqual({jql, nextPageToken: "  cursor/+== ", maxResults: 3, fields: ["*all", "-comment", "customfield_10001"], expand: "names,schema"});
    const defaults = await invoke(fixture, "issues.search", {cloud_id: SITE, jql});
    expect(defaults.status).toBe(200);
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({jql, maxResults: 100, fields: ["summary", "status", "updated"]});
  });

  it("reads an issue and one page of comments, worklogs and oldest-first changelog without draining embedded lists", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 4});
    const adf = {type: "doc", version: 1, content: [{type: "paragraph", content: [{type: "text", text: "private comment"}]}]};
    const timestamp = "2026-11-03T10:02:00.000+0300";
    const cases = [
      {operation: "issues.get", suffix: "", input: {fields: ["*all", "-worklog"], include_names_schema: true}, query: {fields: "*all,-worklog", expand: "names,schema", updateHistory: "false"}, native: {id: "00101", key: "EXT-1", fields: {customfield_10001: {accountId: "001-user"}, comment: {startAt: 0, maxResults: 0, total: 100, comments: []}}}},
      {operation: "comments.list", suffix: "/comment", input: {start_at: 2, page_size: 1}, query: {startAt: "2", maxResults: "1", orderBy: "created"}, native: {startAt: 2, maxResults: 1, total: 100, comments: [{id: "0001", body: adf, author: {accountId: "001-user"}, created: timestamp}]}},
      {operation: "worklogs.list", suffix: "/worklog", input: {start_at: 2, page_size: 1, started_after: 0, started_before: Number.MAX_SAFE_INTEGER}, query: {startAt: "2", maxResults: "1", startedAfter: "0", startedBefore: "9007199254740991"}, native: {startAt: 2, maxResults: 1, total: 100, worklogs: [{id: "0002", comment: adf, started: timestamp, timeSpentSeconds: 3600}]}},
      {operation: "changelog.list", suffix: "/changelog", input: {start_at: 2, page_size: 1}, query: {startAt: "2", maxResults: "1"}, native: {startAt: 2, maxResults: 1, total: 100, isLast: false, values: [{id: "0003", created: timestamp, items: [{fieldId: "customfield_10001", fromString: null, toString: "New value"}]}]}},
    ];
    for (const item of cases) {
      fake.answer(r => r.pathname === `${BASE}/issue/%2000101%2FA%20${item.suffix}`, {status: 200, body: item.native});
      const response = await invoke(fixture, item.operation, {cloud_id: SITE, issue_id_or_key: " 00101/A ", ...item.input});
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await response.json() as {result: unknown}).result).toEqual({native: item.native});
      expect(fake.requests.at(-1)).toMatchObject({method: "GET", pathname: `${BASE}/issue/%2000101%2FA%20${item.suffix}`, query: item.query});
    }
    expect(fake.requests).toHaveLength(8);
  });

  it("refuses invalid ADF node, mark and link attribute shapes instead of publishing a nominal document", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 3});
    for (const content of [
      [{type: "not_an_adf_node"}],
      [{type: "paragraph", content: [{type: "text", text: "private", marks: [{type: "not_an_adf_mark"}]}]}],
      [{type: "paragraph", content: [{type: "text", text: "private", marks: [{type: "link", attrs: {href: 42}}]}]}],
    ]) {
      fake.answer(r => r.pathname === `${BASE}/issue/EXT-1/comment`, {status: 200, body: {startAt: 0, maxResults: 100, total: 1, comments: [{id: "1", body: {type: "doc", version: 1, content}}]}});
      const response = await invoke(fixture, "comments.list", {cloud_id: SITE, issue_id_or_key: "EXT-1"});
      expect(response.status, await response.clone().text()).toBe(503);
      expect(await response.json()).toMatchObject({error: "provider_unavailable"});
    }
  });

  it("denies missing Jira Site/product/scope and foreign Vault before project work, while leaving the Connection active", async () => {
    const fixture = await connected();
    for (const resources of [[], [{...RESOURCE, scopes: ["read:confluence-content.all"]}], [{...RESOURCE, scopes: ["read:jira-user"]}], [{...RESOURCE, id: "22222222-bbbb-4bbb-8bbb-222222222222"}]]) {
      fake.requests.length = 0;
      fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: resources});
      const response = await invoke(fixture, "projects.list", {cloud_id: SITE});
      expect(response.status, await response.clone().text()).toBe(403);
      expect(await response.json()).toMatchObject({error: "provider_permissions_missing"});
      expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token/accessible-resources"]);
    }
    const foreign = await connected();
    fake.requests.length = 0;
    expect((await invoke({...fixture, token: foreign.token}, "projects.list", {cloud_id: SITE})).status).toBe(404);
    expect(fake.requests).toEqual([]);
    await schema.query("update connections set granted_scopes='[]'::jsonb where id=$1", [fixture.connectionId]);
    expect((await invoke(fixture, "projects.list", {cloud_id: SITE})).status).toBe(403);
    expect(fake.requests).toEqual([]);
    expect((await schema.query("select state from connections where id=$1", [fixture.connectionId])).rows).toEqual([{state: "active"}]);
  });

  it("rejects malformed/conflicting Jira resource entries and unsafe display URLs without hiding them as empty Sites", async () => {
    const fixture = await connected();
    const malformed = [
      {}, [null], [{...RESOURCE, id: "wrong-uuid"}], [{...RESOURCE, name: null}], [{...RESOURCE, scopes: "read:jira-work"}],
      [{...RESOURCE, url: "http://display.invalid"}], [{...RESOURCE, url: "https://user:secret@display.invalid"}],
      [{...RESOURCE, url: "https://display.invalid/" + "é".repeat(1024)}],
      [RESOURCE, {...RESOURCE, name: "Conflicting"}], [RESOURCE, {...RESOURCE, url: "https://other.invalid"}],
      [{...RESOURCE, name: "Conflicting", scopes: ["read:jira-user"]}, RESOURCE],
      [{...RESOURCE, name: null, scopes: ["write:jira-work"]}],
    ];
    for (const body of malformed) {
      fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body});
      const response = await invoke(fixture, "sites.list", {});
      expect(response.status, await response.clone().text()).toBe(503);
      expect(await response.json()).toMatchObject({error: "provider_unavailable"});
    }
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["read:confluence-content.all"]}]});
    const empty = await invoke(fixture, "sites.list", {});
    expect(empty.status).toBe(200);
    expect((await empty.json() as {result: unknown}).result).toEqual({sites: []});
  });

  it("validates exact input keys and UTF-8/ID/page bounds before any protected exchange", async () => {
    const fixture = await connected();
    for (const [operation, input] of [
      ["sites.list", {cloud_id: SITE}], ["sites.list", {page_size: 1}], ["projects.list", {cloud_id: "not-a-uuid"}],
      ["projects.list", {cloud_id: SITE, url: "https://evil.invalid"}], ["projects.list", {cloud_id: SITE, query: "é".repeat(513)}],
      ["projects.list", {cloud_id: SITE, start_at: "0"}], ["projects.list", {cloud_id: SITE, page_size: 101}],
      ["projects.get", {cloud_id: SITE, project_id_or_key: ".."}], ["issues.get", {cloud_id: SITE, issue_id_or_key: "é".repeat(129)}],
      ["issues.get", {cloud_id: SITE, issue_id_or_key: "EXT-1", fields: ["summary", "summary"]}],
      ["issues.get", {cloud_id: SITE, issue_id_or_key: "EXT-1", expand: "renderedFields"}],
      ["issues.search", {cloud_id: SITE, jql: "é".repeat(32769)}], ["issues.search", {cloud_id: SITE, jql: "", start_at: 0}],
      ["issues.search", {cloud_id: SITE, jql: "x", next_page_token: "é".repeat(2049)}],
      ["worklogs.list", {cloud_id: SITE, issue_id_or_key: "EXT-1", started_after: Number.MAX_SAFE_INTEGER + 1}],
    ] as const) {
      const response = await invoke(fixture, operation, input);
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({error: "validation_failed"});
    }
    expect(fake.requests).toEqual([]);
  });

  it("shares Jira renewal across HTTP instances, then repeats Site proof using the new token and denies narrowed grants", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 2});
    fake.answer(r => r.pathname === `${BASE}/project/search`, {status: 200, body: {startAt: 0, maxResults: 100, isLast: true, values: []}, times: 2});
    await schema.query("update credentials set expires_at=$2 where connection_id=$1", [fixture.connectionId, new Date(0)]);
    const initialRefreshes = fake.doorkeeper.refreshes();
    const pair = await Promise.all([invoke(fixture, "projects.list", {cloud_id: SITE}), invoke(fixture, "projects.list", {cloud_id: SITE}, otherApi)]);
    expect(pair.map(r => r.status)).toEqual([200, 200]);
    expect(fake.doorkeeper.refreshes() - initialRefreshes).toBe(1);
    const currentToken = fake.requests.find(r => r.pathname === "/me")!.authorization;
    expect(currentToken).not.toBe(`Bearer ${fixture.tokens.accessToken}`);
    expect(fake.requests.filter(r => r.pathname === "/oauth/token/accessible-resources" || r.pathname === `${BASE}/project/search`).map(r => r.authorization)).toEqual([currentToken, currentToken, currentToken, currentToken]);
    renewalFields.scope = "read:jira-user";
    await schema.query("update credentials set expires_at=$2 where connection_id=$1", [fixture.connectionId, new Date(0)]);
    fake.requests.length = 0;
    const narrowed = await invoke(fixture, "projects.list", {cloud_id: SITE});
    expect(narrowed.status, await narrowed.clone().text()).toBe(403);
    expect(await narrowed.json()).toMatchObject({error: "provider_permissions_missing"});
    expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token", "/me"]);
    expect((await schema.query("select granted_scopes from connections where id=$1", [fixture.connectionId])).rows).toEqual([{granted_scopes: ["read:jira-user"]}]);
    expect((await schema.query("select count(*)::int as count from credentials where connection_id=$1", [fixture.connectionId])).rows).toEqual([{count: 1}]);
  });

  it("keeps discovery local with owner settings links and reports upstream ACL refusal without exposing content or retrying", async () => {
    const fixture = await connected();
    await schema.query("update connections set granted_scopes='[]'::jsonb where id=$1", [fixture.connectionId]);
    const catalog = await fetch(`${api.baseUrl}/api/platform/source-connections/${fixture.connectionId}/operations`, {headers: {authorization: `Bearer ${fixture.token}`}});
    const descriptors = await catalog.json() as {operations: {availability: unknown}[]};
    expect(descriptors.operations).toHaveLength(17);
    for (const item of descriptors.operations) expect(item.availability).toEqual({state: "upgrade_required", reason_code: "provider_permissions_missing", settings_path: `/app/sources/${fixture.connectionId}`});
    expect(fake.requests).toEqual([]);
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [fixture.connectionId, JSON.stringify(["read:jira-work"])]);
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1`, {status: 403, body: {errorMessages: ["PRIVATE_PROVIDER_ERROR"], privateBody: "PRIVATE_COMMENT_CONTENT"}});
    const output: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout);
    const stderr = process.stderr.write.bind(process.stderr);
    const out = vi.spyOn(process.stdout, "write").mockImplementation((...args: Parameters<typeof process.stdout.write>) => {output.push(String(args[0])); return stdout(...args);});
    const err = vi.spyOn(process.stderr, "write").mockImplementation((...args: Parameters<typeof process.stderr.write>) => {output.push(String(args[0])); return stderr(...args);});
    try {
      const response = await invoke(fixture, "issues.get", {cloud_id: SITE, issue_id_or_key: "EXT-1"});
      expect(response.status, await response.clone().text()).toBe(403);
      expect(await response.json()).toMatchObject({error: "forbidden"});
      expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token/accessible-resources", `${BASE}/issue/EXT-1`]);
      fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
      fake.answer(r => r.pathname === `${BASE}/search/jql`, {status: 200, body: {isLast: true, issues: [{id: "001-private-id", key: "EXT-1", fields: {customfield_10001: {myProperty: "PRIVATE_NATIVE_VALUE", my_property: "PRIVATE_COMMENT_CONTENT"}}}]}});
      const searched = await invoke(fixture, "issues.search", {cloud_id: SITE, jql: 'text ~ "PRIVATE_JQL_CONTENT"'});
      expect(searched.status, await searched.clone().text()).toBe(200);
      expect(output.join(" ")).not.toMatch(/PRIVATE_PROVIDER_ERROR|PRIVATE_COMMENT_CONTENT|PRIVATE_JQL_CONTENT|PRIVATE_NATIVE_VALUE|001-private-id|EXT-1/);
      expect(output.join(" ")).not.toContain(fixture.tokens.accessToken);
    } finally {out.mockRestore(); err.mockRestore();}
    expect((await schema.query("select count(*)::int as count from manifest_files where connection_id=$1", [fixture.connectionId])).rows).toEqual([{count: 0}]);
    expect((await schema.query("select count(*)::int as count from credentials where connection_id=$1", [fixture.connectionId])).rows).toEqual([{count: 1}]);
  });

  it("rejects malformed native pages, excessive JSON/bytes and redirects without publishing partial results or following links", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 5});
    const cases = [
      {operation: "issues.search", input: {cloud_id: SITE, jql: "project=EXT"}, path: "search/jql", native: {issues: [], isLast: false}},
      {operation: "projects.list", input: {cloud_id: SITE}, path: "project/search", native: {values: []}},
      {operation: "comments.list", input: {cloud_id: SITE, issue_id_or_key: "EXT-1"}, path: "issue/EXT-1/comment", native: {startAt: 0, maxResults: 100, total: 0, values: []}},
      {operation: "issues.get", input: {cloud_id: SITE, issue_id_or_key: "EXT-1"}, path: "issue/EXT-1", native: {id: "1", key: "EXT-1", fields: {customfield_10001: Array(100001).fill(null)}}},
    ];
    for (const item of cases) {
      fake.answer(r => r.pathname === `${BASE}/${item.path}`, {status: 200, body: item.native});
      const response = await invoke(fixture, item.operation, item.input);
      expect(response.status, await response.clone().text()).toBe(503);
      expect(await response.json()).toMatchObject({error: "provider_unavailable"});
    }
    fake.answer(r => r.pathname === `${BASE}/issue/EXT-1`, {status: 200, body: {id: "1", key: "EXT-1", fields: {customfield_10001: "x".repeat(32 * 1024 * 1024)}}});
    const oversized = await invoke(fixture, "issues.get", {cloud_id: SITE, issue_id_or_key: "EXT-1"});
    expect(oversized.status, await oversized.clone().text()).toBe(503);
    expect(await oversized.json()).toMatchObject({error: "provider_unavailable"});
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 302, headers: {location: "https://evil.invalid/token"}});
    const redirect = await invoke(fixture, "sites.list", {});
    expect(redirect.status).toBe(503);
    expect(fake.requests).toHaveLength(11);
  });

  it("does not reuse a bootstrap Site proof when renewal keeps token scopes but loses that Site's Jira access", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE]});
    expect((await invoke(fixture, "sites.list", {})).status).toBe(200);
    await schema.query("update credentials set expires_at=$2 where connection_id=$1", [fixture.connectionId, new Date(0)]);
    fake.requests.length = 0;
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [{...RESOURCE, scopes: ["read:confluence-content.all"]}]});
    const response = await invoke(fixture, "projects.list", {cloud_id: SITE}, otherApi);
    expect(response.status, await response.clone().text()).toBe(403);
    expect(fake.requests.map(r => r.pathname)).toEqual(["/oauth/token", "/me", "/oauth/token/accessible-resources"]);
    expect(fake.requests.at(-1)!.authorization).toBe(fake.requests[1]!.authorization);
    expect(fake.requests.at(-1)!.authorization).not.toBe(`Bearer ${fixture.tokens.accessToken}`);
  });

  it("refuses malformed known optional provider fields instead of treating them as additive JSON", async () => {
    const fixture = await connected();
    fake.answer(r => r.pathname === "/oauth/token/accessible-resources", {status: 200, body: [RESOURCE], times: 3});
    for (const item of [
      {operation: "issues.search", path: "search/jql", input: {cloud_id: SITE, jql: "project=EXT"}, native: {issues: [], isLast: true, names: [], schema: 7}},
      {operation: "projects.get", path: "project/EXT", input: {cloud_id: SITE, project_id_or_key: "EXT"}, native: {id: "1", key: "EXT", name: "Project", description: 7, lead: []}},
      {operation: "worklogs.list", path: "issue/EXT-1/worklog", input: {cloud_id: SITE, issue_id_or_key: "EXT-1"}, native: {startAt: 0, maxResults: 100, total: 1, worklogs: [{id: "1", visibility: 42}]}},
    ]) {
      fake.answer(r => r.pathname === `${BASE}/${item.path}`, {status: 200, body: item.native});
      const response = await invoke(fixture, item.operation, item.input);
      expect(response.status, await response.clone().text()).toBe(503);
      expect(await response.json()).toMatchObject({error: "provider_unavailable"});
    }
  });
});
