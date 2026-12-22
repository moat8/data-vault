import { Logger } from "@nestjs/common";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { sourcePermissionCatalogSchema, sourceWriteResponseSchema } from "@moat8/contract";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { sourceOperationContracts } from "../../src/modules/ingestion/source-operation.js";
import { defineGoogleCalendarSource } from "../../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import { ApplicationsRepository } from "../../src/modules/platform/unscoped/applications.repository.js";
import { QueueService } from "../../src/platform/queue/queue.module.js";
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

const SOURCE = "google_calendar_write_under_test";
const SCOPE = "https://www.googleapis.com/auth/";
const CLIENT = "calendar-write-source-client";
const query = {sendUpdates: "all"};
const target = {calendar_id: "primary", event_id: "event0"};
const eventBody = {summary: "Native event", start: {dateTime: "2026-11-05T10:00:00+03:00", timeZone: "Europe/Moscow"}, end: {dateTime: "2026-11-05T11:00:00+03:00", timeZone: "Europe/Moscow"}};

describeIntegration("Calendar writes through Platform HTTP", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let google: FakeGoogle;
  let issuer: FakeSourceProvider;
  let calendar: Server;
  let account: TestAccountFixture;
  let connectionId: string;
  let token: string;
  let result: unknown;
  let preflight: unknown;
  let providerStatus = 200;
  let rawResult: string | undefined;
  let hang = false;
  const calls: {method: string; path: string; query: [string, string][]; body: unknown; ifMatch?: string}[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    issuer = await startFakeSourceProvider({clientId: CLIENT, clientSecret: "calendar-write-source-secret"});
    calendar = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://fake.invalid");
      res.setHeader("content-type", "application/json");
      if (url.pathname.endsWith("/users/me/calendarList")) {res.end(JSON.stringify({items: [{id: issuer.account, primary: true}]})); return;}
      let body = ""; for await (const chunk of req) body += chunk;
      calls.push({method: req.method!, path: url.pathname, query: [...url.searchParams], body: body ? JSON.parse(body) : undefined, ifMatch: req.headers["if-match"] as string | undefined});
      if (req.method !== "GET" && hang) return;
      res.statusCode = req.method === "GET" ? 200 : providerStatus;
      res.end(req.method === "GET" ? JSON.stringify(preflight) : rawResult ?? JSON.stringify(result));
    });
    const listener = await listenOnEphemeralPort(calendar, "Calendar write fake");
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {
      OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "calendar-write-source-secret",
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "calendar-write-test", use: "sig", alg: "EdDSA"}]}),
    }});
    Object.assign(api.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "b4".repeat(32)});
    const localSource = defineGoogleCalendarSource({calendarApiBaseUrl: `${listener.url}/calendar/v3`});
    if (localSource.authKind.kind !== "oauth2-refresh") throw new Error("Calendar requires refresh OAuth");
    api.app.get(SourceRegistry).register({...localSource, sourceType: SOURCE, instructions: undefined, authKind: {...localSource.authKind, authorizationEndpoint: `${issuer.url}/authorize`, tokenEndpoint: `${issuer.url}/token`}});
  });
  beforeEach(async () => {
    calls.length = 0; result = {id: "event0", etag: '"saved"'}; providerStatus = 200; rawResult = undefined; hang = false;
    preflight = {id: "event0", etag: '"fresh"', attendees: [{email: issuer.account, self: true}, {email: "other@example.test"}]};
    account = await createTestAccount({api, google, schema, identity: {sub: "calendar-write-owner", email: "calendar-write-owner@example.com"}});
    connectionId = await aConnection(schema, account.scope, {sourceType: SOURCE, providerAccountId: issuer.account, config: {selection: ["selected-only"]}});
    await api.app.get(CredentialStore).attach(account.scope, connectionId, {kind: "oauth2-refresh", oauthClientId: CLIENT, secret: JSON.stringify({accessToken: "calendar-write-test-token", refreshToken: "calendar-write-test-refresh"}), expiresAt: new Date(Date.now() + 3600_000)});
    await scopes(["calendar.readonly", "calendar.events"]);
    token = await authorize();
  });
  afterEach(async () => {api.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => {
    await api?.close(); await google?.close(); await issuer?.close();
    if (calendar) {calendar.closeAllConnections(); await new Promise<void>((resolve, reject) => calendar.close(error => error ? reject(error) : resolve()));}
  });

  async function scopes(values: string[] | null) {
    await schema.query("update connections set granted_scopes=$2::jsonb where id=$1", [connectionId, values === null ? null : JSON.stringify(values.map(value => SCOPE + value))]);
  }
  function invoke(operation: string, input: unknown, key = "calendar-write-key") {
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
    const application = await repository.create("Calendar write test application");
    const redirect = "https://calendar-write-client.example/callback";
    await repository.addCallback(application.client_id, redirect);
    cookies.clear(); cookies.set(api.cookies.session, account.browser.session!); cookies.set(api.cookies.csrf, account.browser.csrf!);
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({client_id: application.client_id, redirect_uri: redirect, response_type: "code", scope: "sources:execute", state: "calendar-write-client-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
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

  it("inserts a native event with explicit notifications and recovers metadata without another write", async () => {
    const body = {...eventBody, id: "native0123", recurrence: ["RRULE:FREQ=WEEKLY;COUNT=2"], attendees: [{email: "guest@example.test"}], extendedProperties: {private: {myProperty: "A", my_property: "B"}}};
    const input = {calendar_id: "outside/+@example.test", body, query: {sendUpdates: "externalOnly", supportsAttachments: true}};
    const response = await invoke("events.insert", input);
    expect(response.status, await response.clone().text()).toBe(200);
    const completed = sourceWriteResponseSchema.parse(await response.json());
    expect(completed).toMatchObject({outcome: "succeeded", result_available: true, result});
    expect(calls).toEqual([{method: "POST", path: "/calendar/v3/calendars/outside%2F%2B%40example.test/events", query: [["sendUpdates", "externalOnly"], ["supportsAttachments", "true"]], body, ifMatch: undefined}]);
    expect(await status("events.insert", completed.attempt_id)).toMatchObject({outcome: "succeeded"});
    expect(await (await invoke("events.insert", input)).json()).toMatchObject({attempt_id: completed.attempt_id, outcome: "succeeded", result_available: false});
    expect(calls).toHaveLength(1);
    expect((await schema.query("select count(*)::int as n from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
    expect((await schema.query("select config,cursor from connections where id=$1", [connectionId])).rows).toEqual([{config: {selection: ["selected-only"]}, cursor: null}]);
  });
  it("patches arrays as replacements with an exact optional If-Match and records 412 without retry", async () => {
    const body = {attendees: [{email: "replacement@example.test", responseStatus: "needsAction"}], recurrence: [], reminders: {useDefault: false, overrides: []}};
    const input = {...target, if_match: '\"caller-etag\"', body, query: {sendUpdates: "none"}};
    const saved = await invoke("events.patch", input);
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({outcome: "succeeded", result_available: true});
    expect(calls).toEqual([{method: "PATCH", path: "/calendar/v3/calendars/primary/events/event0", query: [["sendUpdates", "none"]], ifMatch: '\"caller-etag\"', body}]);
    providerStatus = 412; result = {error: {code: 412, errors: [{reason: "conditionNotMet"}]}};
    const completed = sourceWriteResponseSchema.parse(await (await invoke("events.patch", input, "conflict")).json());
    expect(completed).toMatchObject({outcome: "conflict", failure: {error: "provider_conflict"}});
    expect(await status("events.patch", completed.attempt_id)).toMatchObject({outcome: "conflict"});
    expect(await (await invoke("events.patch", input, "conflict")).json()).toMatchObject({outcome: "conflict"});
    expect(calls).toHaveLength(2);
    providerStatus = 200; result = {id: "event0"};
    expect(await (await invoke("events.patch", {...target, body: {summary: "Unconditional"}, query}, "unconditional")).json()).toMatchObject({outcome: "succeeded"});
    expect(calls.at(-1)?.ifMatch).toBeUndefined();
  });

  it("confirms an empty 204 delete, preserves conditional conflict and never invents deletion from 404/410", async () => {
    providerStatus = 204;
    const input = {...target, if_match: '"delete-etag"', query};
    const response = await invoke("events.delete", input);
    expect(response.status, await response.clone().text()).toBe(200);
    const completed = sourceWriteResponseSchema.parse(await response.json());
    expect(completed).toMatchObject({outcome: "succeeded", result_available: true, result: {deleted: true}});
    expect(calls).toEqual([{method: "DELETE", path: "/calendar/v3/calendars/primary/events/event0", query: [["sendUpdates", "all"]], ifMatch: '"delete-etag"', body: undefined}]);
    expect(await status("events.delete", completed.attempt_id)).toMatchObject({outcome: "succeeded"});
    for (const code of [412, 404, 410]) {
      providerStatus = code; result = {error: {code, message: "PRIVATE_DELETE_ERROR"}};
      const failed = sourceWriteResponseSchema.parse(await (await invoke("events.delete", {...target, query}, `delete-${code}`)).json());
      expect(failed).toMatchObject({outcome: code === 412 ? "conflict" : "unknown", result_available: false});
      expect(calls.at(-1)?.ifMatch).toBeUndefined();
    }
    expect(calls).toHaveLength(4);
  });

  it("answers only the verified primary self with a fresh ETag, never a caller-selected attendee", async () => {
    const input = {event_id: "event0", response_status: "accepted", comment: "See you", query};
    const response = await invoke("events.rsvp", input);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({outcome: "succeeded", result_available: true});
    expect(calls).toEqual([
      {method: "GET", path: "/calendar/v3/calendars/primary/events/event0", query: [["fields", "id,etag,attendees"]], body: undefined, ifMatch: undefined},
      {method: "PATCH", path: "/calendar/v3/calendars/primary/events/event0", query: [["sendUpdates", "all"]], body: {attendeesOmitted: true, attendees: [{email: issuer.account, responseStatus: "accepted", comment: "See you"}]}, ifMatch: '"fresh"'},
    ]);
    const before = calls.length;
    for (const extra of [{calendar_id: "shared@example.test"}, {calendar_id: issuer.account}, {email: "forged@example.test"}, {attendee_id: "forged"}]) expect((await invoke("events.rsvp", {...input, ...extra}, "forged")).status).toBe(400);
    expect(calls).toHaveLength(before);
  });

  it("offers Calendar-only owner opt-in while retaining baseline, identity and previous rights", async () => {
    const baseline = ["calendar.readonly"];
    await scopes(baseline);
    const path = `/api/dashboard/connections/${connectionId}/operation-permissions`;
    const catalog = sourcePermissionCatalogSchema.parse(await (await browser(path)).json());
    expect(catalog).toMatchObject({enabled: true, families: [{family: "calendar-events", flow: "oauth", profiles: [{id: "events", requested_scopes: [SCOPE + "calendar.events"]}]}]});
    const response = await browser(path, {choices: [{family: "calendar-events", profile: "events"}]});
    expect(response.status, await response.clone().text()).toBe(200);
    const authorizeUrl = new URL((await response.json() as {authorize_url: string}).authorize_url);
    expect(authorizeUrl.searchParams.get("scope")?.split(" ")).toEqual([...baseline, "calendar.events"].map(value => SCOPE + value));
    expect(authorizeUrl.searchParams.has("include_granted_scopes")).toBe(false);
    expect(authorizeUrl.searchParams.get("client_id")).toBe(CLIENT);
    const provider = await fetch(authorizeUrl, {redirect: "manual"});
    const landed = new URL(provider.headers.get("location")!);
    const callback = await browser(landed.pathname + landed.search);
    expect(callback.headers.get("location")).toContain("connect=ok");
    expect((await schema.query("select provider_account_id,credential_owner_id,granted_scopes from connections where id=$1", [connectionId])).rows).toEqual([{provider_account_id: issuer.account, credential_owner_id: null, granted_scopes: [...baseline, "calendar.events"].map(value => SCOPE + value)}]);
    const reconnect = await browser(`/api/dashboard/connections/${connectionId}/reauthorize`, {});
    expect(new URL((await reconnect.json() as {authorize_url: string}).authorize_url).searchParams.get("scope")?.split(" ")).toEqual([...baseline, "calendar.events"].map(value => SCOPE + value));
  });

  it("refuses forged, ambiguous or unverifiable RSVP self evidence and caller ETag mismatch before PATCH", async () => {
    const input = {event_id: "event0", response_status: "tentative", query};
    for (const attendees of [[], [{email: "forged@example.test", self: true}], [{email: issuer.account, self: "true"}], [{self: true}], [{email: issuer.account, self: true}, {email: issuer.account, self: true}], [{email: issuer.account, self: true}, {email: issuer.account}]]) {
      preflight = {id: "event0", etag: '"fresh"', attendees};
      expect(await (await invoke("events.rsvp", input, `proof-${calls.length}`)).json()).toMatchObject({outcome: "rejected", result_available: false});
    }
    for (const etag of [undefined, "bad\r\nInjected: yes", "*", ""]) {
      preflight = {id: "event0", etag, attendees: [{email: issuer.account, self: true}]};
      expect(await (await invoke("events.rsvp", input, `etag-${calls.length}`)).json()).toMatchObject({outcome: "rejected"});
    }
    preflight = {id: "different-event", etag: '"fresh"', attendees: [{email: issuer.account, self: true}]};
    expect(await (await invoke("events.rsvp", input, "wrong-event")).json()).toMatchObject({outcome: "rejected"});
    preflight = {id: "event0", etag: '"fresh"', attendees: [{email: issuer.account, self: true}]};
    expect(await (await invoke("events.rsvp", {...input, if_match: '"stale"'}, "caller-race")).json()).toMatchObject({outcome: "conflict"});
    expect(calls.every(call => call.method === "GET")).toBe(true);
    const before = calls.length;
    await schema.query("update connections set provider_account_id='unverified-identity' where id=$1", [connectionId]);
    expect(await (await invoke("events.rsvp", input, "no-email-identity")).json()).toMatchObject({outcome: "rejected"});
    expect(calls).toHaveLength(before);
  });

  it("rejects unsafe or out-of-catalog event input before journal reservation or provider work", async () => {
    const badInputs: [string, unknown][] = [
      ["events.insert", {calendar_id: "primary", body: eventBody}],
      ["events.insert", {calendar_id: "primary", body: {summary: "missing dates"}, query}],
      ...["organizer", "creator", "etag", "htmlLink", "created", "updated", "recurringEventId", "originalStartTime", "conferenceData", "eventType", "iCalUID", "sequence", "futureField"].map(key => ["events.insert", {calendar_id: "primary", body: {...eventBody, [key]: {}}, query}] as [string, unknown]),
      ...["ABCD0", "abcd", "abcw0", "a".repeat(1025)].map(id => ["events.insert", {calendar_id: "primary", body: {...eventBody, id}, query}] as [string, unknown]),
      ["events.patch", {...target, body: {}, query}],
      ["events.patch", {...target, body: {id: "abc00"}, query}],
      ["events.patch", {...target, body: {attendees: [{email: "guest@example.test", self: true}]}, query}],
      ["events.patch", {...target, body: {attendees: [{email: "guest@example.test", organizer: true}]}, query}],
      ["events.patch", {...target, body: {start: {date: "2026-11-05", dateTime: "2026-11-05T00:00:00Z"}}, query}],
      ["events.patch", {...target, body: {start: {dateTime: "2026-11-05T10:00:00"}}, query}],
      ["events.patch", {...target, body: {reminders: {useDefault: false, overrides: [{method: "sms", minutes: 10}]}}, query}],
      ["events.patch", {...target, body: {attachments: [{fileId: "read-only", fileUrl: "https://example.test/file"}]}, query}],
      ...["events.patch", "events.delete", "events.rsvp"].flatMap(operation => ["\r", "\n", "\u0000", "日"].map(character => [operation, {...(operation === "events.rsvp" ? {event_id: "event0", response_status: "accepted"} : target), ...(operation === "events.patch" ? {body: {summary: "x"}} : {}), if_match: '"etag' + character + '"', query}] as [string, unknown])),
      ["events.delete", {...target, query: {sendUpdates: "invalid"}}],
      ["events.delete", {...target, query: {...query, sendNotifications: true}}],
    ];
    for (const [operation, input] of badInputs) expect((await invoke(operation, input)).status, JSON.stringify(input)).toBe(400);
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it("preserves known saves with invalid, malformed and oversized results; async acceptance stays unknown", async () => {
    const input = {calendar_id: "primary", body: eventBody, query};
    for (const [key, raw, reason] of [["invalid-result", '{"id":42}', "invalid_result"], ["malformed-result", "PRIVATE_INVALID_JSON", "body_unavailable"], ["oversized-result", '{"id":"event0","description":"' + "x".repeat(32 * 1024 * 1024) + '"}', "body_unavailable"]] as const) {
      rawResult = raw;
      const completed = sourceWriteResponseSchema.parse(await (await invoke("events.insert", input, key)).json());
      expect(completed).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: reason});
      expect(await status("events.insert", completed.attempt_id)).toMatchObject({outcome: "succeeded"});
      expect(await (await invoke("events.insert", input, key)).json()).toMatchObject({outcome: "succeeded", result_unavailable_reason: "not_retained"});
    }
    providerStatus = 202; rawResult = undefined; result = {operation: "pending"};
    expect(await (await invoke("events.insert", input, "async")).json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(calls).toHaveLength(4);
  });

  it("records an ETag race between fresh RSVP GET and PATCH as conflict without a second PATCH", async () => {
    providerStatus = 412;
    const input = {calendar_id: "primary", event_id: "event0", response_status: "declined", if_match: '"fresh"', query};
    const completed = sourceWriteResponseSchema.parse(await (await invoke("events.rsvp", input)).json());
    expect(completed).toMatchObject({outcome: "conflict", result_available: false});
    expect(calls.map(call => call.method)).toEqual(["GET", "PATCH"]);
    expect(calls[1]!.ifMatch).toBe('"fresh"');
    expect(await (await invoke("events.rsvp", input)).json()).toMatchObject({attempt_id: completed.attempt_id, outcome: "conflict", result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(2);
  });

  it("requires provider opt-in independently of Platform consent and discovers matching production schemas", async () => {
    await scopes(["calendar.readonly"]);
    expect((await invoke("events.insert", {calendar_id: "primary", body: eventBody, query})).status).toBe(403);
    const response = await fetch(`${api.baseUrl}/api/platform/source-connections/${connectionId}/operations`, {headers: {authorization: `Bearer ${token}`}});
    const catalog = await response.json() as {operations: {id: string; effect: string; availability: {state: string}; input_schema: unknown; result_schema: unknown}[]};
    expect(catalog.operations.filter(op => op.effect === "write").map(op => [op.id, op.availability.state])).toEqual(["events.delete", "events.insert", "events.patch", "events.rsvp"].map(id => [id, "upgrade_required"]));
    const production = productionSourceOperationContracts().filter(op => op.source_type === "google_calendar");
    expect(production).toHaveLength(7);
    for (const operation of catalog.operations) {
      const generated = production.find(op => op.operation_id === operation.id)!;
      expect(operation.input_schema).toEqual(generated.input_schema);
      expect(operation.result_schema).toEqual(generated.result_schema);
    }
    expect(buildOpenApiDocument("platform", production)["x-source-operations"]).toHaveLength(7);
    expect(sourceOperationContracts([api.app.get(SourceRegistry).require(SOURCE)])).toHaveLength(7);
    expect(calls).toEqual([]);
  });

  it("records dispatched timeout once and returns unknown status and replay without resending", async () => {
    hang = true;
    const input = {calendar_id: "primary", body: eventBody, query};
    const completed = sourceWriteResponseSchema.parse(await (await invoke("events.insert", input, "timeout")).json());
    expect(completed).toMatchObject({outcome: "unknown", result_available: false, failure: {error: "operation_outcome_unknown"}});
    expect(await status("events.insert", completed.attempt_id)).toMatchObject({outcome: "unknown"});
    expect(await (await invoke("events.insert", input, "timeout")).json()).toMatchObject({outcome: "unknown", result_unavailable_reason: "not_retained"});
    expect(calls).toHaveLength(1);
  }, 40_000);

  it("deduplicates the native command across two API instances and persists only metadata", async () => {
    const other = await bootApi({schema: schema.name, googleUrl: google.url, env: {OUTBOUND_GUARD_ALLOW: "127.0.0.1/32", GOOGLE_SOURCE_CLIENT_ID: CLIENT, GOOGLE_SOURCE_CLIENT_SECRET: "calendar-write-source-secret", OAUTH_JWKS: api.app.get(ConfigService).config.oauthJwks}});
    try {
      Object.assign(other.app.get(ConfigService).config, {sourceOperationsEnabled: true, sourceOperationsJournalKey: "b4".repeat(32)});
      other.app.get(SourceRegistry).register(api.app.get(SourceRegistry).require(SOURCE));
      const body = JSON.stringify({input: {calendar_id: "primary", body: {...eventBody, summary: "PRIVATE_EVENT_SUMMARY"}, query}});
      const run = (base: string) => fetch(`${base}/api/platform/source-connections/${connectionId}/operations/events.insert`, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "PRIVATE_DEDUPE_KEY"}, body});
      const responses = await Promise.all([run(api.baseUrl), run(other.baseUrl)]);
      const answers = await Promise.all(responses.map(async response => {expect([200, 202]).toContain(response.status); return response.json() as Promise<{attempt_id: string}>;}));
      expect(answers[0]!.attempt_id).toBe(answers[1]!.attempt_id);
      expect(calls).toHaveLength(1);
      const replay = await run(other.baseUrl);
      expect(await replay.json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
      const rows = (await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows;
      expect(rows).toHaveLength(1);
      const stored = JSON.stringify(rows);
      for (const sentinel of ["PRIVATE_EVENT_SUMMARY", "PRIVATE_DEDUPE_KEY", "event0", "calendar-write-test-token"]) expect(stored).not.toContain(sentinel);
      expect(calls).toHaveLength(1);
    } finally {await other.close();}
  });

  it("keeps native event data, bearer and raw refusals out of error responses and logs", async () => {
    const logged = ["log", "warn", "error", "debug", "verbose"].map(method => vi.spyOn(Logger.prototype, method as "log").mockImplementation(() => undefined));
    try {
      providerStatus = 403; result = {error: {code: 403, message: "PRIVATE_PROVIDER_ERROR"}};
      const response = await invoke("events.patch", {...target, body: {description: "PRIVATE_DESCRIPTION"}, query}, "PRIVATE_KEY");
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({outcome: "unknown", result_available: false});
      const rows = (await schema.query("select * from source_operation_attempts where connection_id=$1", [connectionId])).rows;
      const output = text + JSON.stringify(rows) + JSON.stringify(logged.map(logger => logger.mock.calls));
      for (const sentinel of ["PRIVATE_PROVIDER_ERROR", "PRIVATE_DESCRIPTION", "PRIVATE_KEY", "event0", "calendar-write-test-token"]) expect(output).not.toContain(sentinel);
    } finally {for (const logger of logged) logger.mockRestore();}
  });

  it("maps documented native duplicate ID and validation refusals without treating arbitrary errors as no-effect", async () => {
    const input = {calendar_id: "primary", body: {...eventBody, id: "native0123"}, query};
    providerStatus = 409; result = {error: {code: 409, errors: [{reason: "duplicate"}], message: "PRIVATE_DUPLICATE_ERROR"}};
    expect(await (await invoke("events.insert", input, "duplicate")).json()).toMatchObject({outcome: "conflict", result_available: false});
    providerStatus = 400; result = {error: {code: 400, errors: [{reason: "badRequest"}], message: "PRIVATE_BAD_REQUEST"}};
    expect(await (await invoke("events.insert", input, "validation")).json()).toMatchObject({outcome: "rejected", result_available: false});
    providerStatus = 409; result = {error: {code: 409, message: "looks like a duplicate"}};
    expect(await (await invoke("events.insert", input, "ambiguous")).json()).toMatchObject({outcome: "unknown", result_available: false});
    expect(calls).toHaveLength(3);
  });

  it("validates native recurring inserts while preserving omitted nested patch fields and recurrence-only patches", async () => {
    for (const body of [
      {...eventBody, start: {dateTime: "2026-11-05T10:00:00Z"}, recurrence: ["RRULE:FREQ=DAILY"]},
      {...eventBody, end: {dateTime: "2026-11-05T11:00:00Z"}, recurrence: ["RRULE:FREQ=DAILY"]},
      ...["DTSTART:20261105T070000Z", "DTEND;TZID=Europe/Moscow:20261105T110000", "unknown:value"].map(line => ({...eventBody, recurrence: [line]})),
      {...eventBody, source: {url: "ftp://example.test/file"}},
    ]) expect((await invoke("events.insert", {calendar_id: "primary", body, query})).status).toBe(400);
    expect(calls).toEqual([]);
    for (const body of [{reminders: {overrides: []}}, {source: {title: "new title"}}, {recurrence: ["RRULE:FREQ=WEEKLY", "EXDATE;TZID=Europe/Moscow:20261112T100000"]}]) {
      const response = await invoke("events.patch", {...target, body, query}, `optional-${calls.length}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({outcome: "succeeded"});
      expect(calls.at(-1)!.body).toEqual(body);
    }
    expect((await invoke("events.insert", {calendar_id: "primary", body: {start: {date: "2026-11-05"}, end: {date: "2026-11-06"}, recurrence: ["RRULE:FREQ=DAILY;COUNT=2"]}, query}, "all-day")).status).toBe(200);
  });

  it("charges the shared Calendar quota at the conservative PATCH ceiling without changing its identity", async () => {
    const redis = api.app.get(QueueService).client;
    const key = `${api.queuePrefix}:budget:google-calendar:${issuer.account}`;
    await redis.del(key);
    expect(await (await invoke("events.patch", {...target, body: {summary: "Budgeted patch"}, query}, "quota-patch")).json()).toMatchObject({outcome: "succeeded"});
    expect(Number(await redis.hget(key, "tokens"))).toBe(37);
    await redis.del(key);
    expect(await (await invoke("events.rsvp", {event_id: "event0", response_status: "accepted", query}, "quota-rsvp")).json()).toMatchObject({outcome: "succeeded"});
    const remaining = Number(await redis.hget(key, "tokens"));
    expect(remaining).toBeGreaterThanOrEqual(34);
    expect(remaining).toBeLessThanOrEqual(37);
  });

  it("rejects malformed raw typed-map values before reservation or provider mutation", async () => {
    for (const operation of ["events.insert", "events.patch"]) for (const field of ["private", "shared"]) for (const bad of [{bad: true}, [], 1, null]) {
      const values = JSON.parse('{"__proto__":' + JSON.stringify(bad) + ',"myProperty":"a","my_property":"b"}');
      const input = {calendar_id: "primary", ...(operation === "events.patch" ? {event_id: "event0"} : {}), body: {...eventBody, extendedProperties: {[field]: values}}, query};
      const response = await invoke(operation, input, `${operation}-${field}-${JSON.stringify(bad)}`);
      expect(response.status, await response.clone().text()).toBe(400);
    }
    expect(calls).toEqual([]);
    expect((await schema.query("select count(*)::int as n from source_operation_attempts where connection_id=$1", [connectionId])).rows).toEqual([{n: 0}]);
  });

  it("preserves valid raw special names and native collision maps through writes and all Calendar reads", async () => {
    const values = JSON.parse('{"__proto__":"native-string","constructor":"native-constructor","prototype":"native-prototype","myProperty":"A","my_property":"B"," key ":" value "}');
    const event = {id: "event0", extendedProperties: {private: values, shared: values}, gadget: {preferences: values}};
    result = event;
    for (const operation of ["events.insert", "events.patch"]) {
      const body = {...eventBody, extendedProperties: {private: values, shared: values}};
      const response = await invoke(operation, {calendar_id: "primary", ...(operation === "events.patch" ? {event_id: "event0"} : {}), body, query}, `native-${operation}`);
      expect(response.status, await response.clone().text()).toBe(200);
      const completed = await response.json();
      expect(sourceWriteResponseSchema.safeParse(completed).success).toBe(true);
      expect(completed).toMatchObject({outcome: "succeeded", result_available: true, result: event});
      expect(calls.at(-1)!.body).toEqual(body);
      expect(Object.hasOwn((calls.at(-1)!.body as typeof body).extendedProperties.private, "__proto__")).toBe(true);
    }
    for (const operation of ["events.get", "events.list", "events.instances"]) {
      preflight = operation === "events.get" ? event : {kind: "calendar#events", items: [event]};
      const response = await invoke(operation, operation === "events.list" ? {calendar_id: "primary"} : target);
      expect(response.status, await response.clone().text()).toBe(200);
      const answer = await response.json() as {result: typeof event | {items: typeof event[]}};
      expect(answer.result).toEqual(preflight);
      const returned = "items" in answer.result ? answer.result.items[0]! : answer.result;
      expect(Object.hasOwn(returned.extendedProperties.private, "__proto__")).toBe(true);
      expect(Object.hasOwn(returned.gadget.preferences, "__proto__")).toBe(true);
    }
  });

  it("withholds malformed provider typed maps while preserving known 200 write effects", async () => {
    const malformed = JSON.parse('{"__proto__":{"bad":true},"myProperty":"A","my_property":"B"}');
    const events = [
      {id: "event0", extendedProperties: {private: malformed}},
      {id: "event0", extendedProperties: {shared: malformed}},
      {id: "event0", gadget: {preferences: malformed}},
    ];
    for (const [index, event] of events.entries()) {
      for (const operation of ["events.get", "events.list", "events.instances"]) {
        preflight = operation === "events.get" ? event : {kind: "calendar#events", items: [event]};
        const response = await invoke(operation, operation === "events.list" ? {calendar_id: "primary"} : target);
        expect(response.status, await response.clone().text()).toBe(503);
        expect(await response.json()).toMatchObject({error: "provider_unavailable"});
      }
      result = event;
      const input = {calendar_id: "primary", body: eventBody, query};
      const completed = sourceWriteResponseSchema.parse(await (await invoke("events.insert", input, `bad-provider-map-${index}`)).json());
      expect(completed).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "invalid_result"});
      expect(completed).not.toHaveProperty("result");
      expect(await status("events.insert", completed.attempt_id)).toMatchObject({outcome: "succeeded"});
      const before = calls.length;
      expect(await (await invoke("events.insert", input, `bad-provider-map-${index}`)).json()).toMatchObject({outcome: "succeeded", result_available: false, result_unavailable_reason: "not_retained"});
      expect(calls).toHaveLength(before);
    }
  });

});
