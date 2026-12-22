import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { SourceWorkPolicy } from "../../src/modules/billing/source-work-policy.js";
import { startFakeSourceProvider, type FakeSourceProvider } from "../support/fake-source-provider.js";
import { anOauthSourcePlugin, OAUTH_TEST_SOURCE_TYPE } from "../support/oauth-source-plugin.js";
import { BillingReconciliation } from "../../src/modules/billing/billing.reconciliation.js";
import { PaddleClient } from "../../src/modules/billing/paddle.js";
import { FetchHttpTransport } from "../../src/modules/ingestion/transport.js";
import { startFakePaddle, type FakePaddle } from "../support/fake-paddle.js";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { quotaSelectionResponseSchema } from "@moat8/contract";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { aTestPlugin } from "../support/source-plugin.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { addVault, createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi } from "../support/sign-in.js";

const PATH = "/api/dashboard/connections/quota-selection";
const READABLE_TEST_SOURCE = "test-source-readable";

describeIntegration("one-time Account Connection selection", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle, api: TestApi, paddle: FakePaddle, provider: FakeSourceProvider;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    paddle = await startFakePaddle();
    provider = await startFakeSourceProvider({clientId: "quota-source-client", clientSecret: "quota-source-secret"});
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true", GOOGLE_SOURCE_CLIENT_ID: "quota-source-client", GOOGLE_SOURCE_CLIENT_SECRET: "quota-source-secret"}});
    api.app.get(SourceRegistry).register(aTestPlugin());
    api.app.get(SourceRegistry).register(aTestPlugin({sourceType: READABLE_TEST_SOURCE, display: {...aTestPlugin().display, accountReadable: true}}));
    api.app.get(SourceRegistry).register(anOauthSourcePlugin(provider));
    Object.assign(api.app.get(ConfigService).config.billing, {environment: "sandbox", purchasesEnabled: true, apiKey: "local-fixture-key",
      clientToken: "test_local", webhookSecret: "local-platform-secret", productId: paddle.productId, monthlyPriceId: paddle.monthlyPriceId,
      yearlyPriceId: paddle.yearlyPriceId, paymentPageUrl: "https://sandbox.example.test/app/billing/pay"});
    const transport = new FetchHttpTransport({allowedHosts: [new URL(paddle.url).host], allowedOrigin: paddle.url,
      authorize: (request) => request, defaultTimeoutMs: 1000, maxResponseBytes: 2 * 1024 * 1024});
    api.app.get(PaddleClient).useFixture(transport, paddle.url);
  });
  afterAll(async () => {await api?.close(); await google?.close(); await paddle?.close(); await provider?.close();});

  async function fixture() {
    api.resetRegistrationLimit();
    const person = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const ids: string[] = [];
    for (let index = 0; index < 4; index++) {
      const connection = await lifecycle.beginConnect(person.scope, {sourceType: "test-source", typedName: `Notes ${index}`, config: {}});
      await lifecycle.completeConnect(person.scope, connection.id, {providerAccountId: newUuidV7(), credentialOwnerId: null,
        accountName: null, nameEntersPath: false, credential: {kind: "apiKey", secret: JSON.stringify({accessToken: `synthetic-${index}`})}});
      ids.push(connection.id);
    }
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    return {...person, ids};
  }
  const browser = (person: TestAccountFixture, method: string, body?: unknown, path = PATH) => fetch(`${api.baseUrl}${path}`, {
    method, headers: {Cookie: `session=${person.browser.session}; session_csrf=${person.browser.csrf}`, Origin: TEST_PUBLIC_ORIGIN, "x-moat8-vault": person.browser.vault!, [CSRF_HEADER]: person.browser.csrf ?? "",
      ...(body === undefined ? {} : {"content-type": "application/json"})}, ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });

  async function primeManifest(person: TestAccountFixture & {ids: string[]}) {
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    try {await api.app.get(RefreshService).readConnection(person.scope, person.ids[0]!, new Date(), {afterConnect: true});}
    finally {Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});}
  }
  async function version(person: TestAccountFixture) {
    const response = await person.client.get("/api/device/manifest");
    expect(response.status).toBe(200);
    return (await response.json() as {manifest_version: string}).manifest_version;
  }

  it("wakes once for selection and actual manual permission gains, never replay, extension, insufficient disconnect or unknown-empty", async () => {
    const person = await fixture();
    await primeManifest(person);
    expect(await version(person)).toBe("1");
    const fifth = await api.app.get(ConnectionLifecycleService).beginConnect(person.scope, {sourceType: "test-source", typedName: "fifth", config: {}});
    await schema.query("update connections set state='active',connected_at=now() where id=$1", [fifth.id]);
    await api.app.get(ConnectionLifecycleService).disconnect(person.scope, fifth.id);
    expect(await version(person)).toBe("1"); // Still 4/3, no membership changed.
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    const choice = {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)};
    expect((await browser(person, "POST", choice)).status).toBe(200);
    expect(await version(person)).toBe("2");
    expect((await browser(person, "POST", choice)).status).toBe(200);
    expect(await version(person)).toBe("2");
    const request = {action: "grant", accountId: person.accountId, operationId: newUuidV7(), actor: "fixture", reason: "Synthetic wake", until: "2090-01-01T00:00:00.000Z", evidence: "fixture:delivery-wake"};
    const issued = await api.app.get(BillingOperatorService).execute(request);
    expect(issued.exitCode).toBe(0);
    expect(await version(person)).toBe("3");
    expect((await api.app.get(BillingOperatorService).execute(request)).exitCode).toBe(0);
    expect((await api.app.get(BillingOperatorService).execute({...request, action: "extend", operationId: newUuidV7(), grantId: issued.result.grant_id, until: "2091-01-01T00:00:00.000Z"})).exitCode).toBe(0);
    expect(await version(person)).toBe("3");
    const unknown = await fixture();
    const unknownChoice = quotaSelectionResponseSchema.parse(await (await browser(unknown, "GET")).json());
    expect((await browser(unknown, "POST", {fingerprint: unknownChoice.fingerprint, selected_ids: unknown.ids.slice(0, 3)})).status).toBe(200);
    expect(await version(unknown)).toBe("0");
    expect((await api.app.get(BillingOperatorService).execute({...request, accountId: unknown.accountId, operationId: newUuidV7()})).exitCode).toBe(0);
    expect(await version(unknown)).toBe("0");
    const disabled = await fixture();
    await primeManifest(disabled);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    try {
      expect((await api.app.get(BillingOperatorService).execute({...request, accountId: disabled.accountId, operationId: newUuidV7()})).exitCode).toBe(0);
      expect(await version(disabled)).toBe("1");
    } finally {Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});}
  });

  it("requires exactly the cap and keeps chosen authorization state while pausing only the remainder", async () => {
    const person = await fixture();
    await schema.query("update connections set state='needs_reconnect' where id=$1", [person.ids[0]]);
    const current = await browser(person, "GET");
    expect(current.status).toBe(200);
    expect(current.headers.get("cache-control")).toContain("no-store");
    const snapshot = await current.json() as {fingerprint: string; plan: {connection_usage: number}; selectable_ids: string[]};
    expect(snapshot.plan.connection_usage).toBe(4);
    expect(snapshot.selectable_ids.sort()).toEqual([...person.ids].sort());
    const confirmed = await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)});
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({state: "confirmed", plan: {connection_usage: 3, over_limit: false}});
    const list = await fetch(`${api.baseUrl}/api/dashboard/connections`, {headers: {Cookie: `session=${person.browser.session}; session_csrf=${person.browser.csrf}`}});
    const data = await list.json() as {connections: {id: string; state: string; tariff_paused: boolean}[]};
    expect(data.connections.find((connection) => connection.id === person.ids[0])).toMatchObject({state: "needs_reconnect", tariff_paused: false});
    expect(data.connections.find((connection) => connection.id === person.ids[3])).toMatchObject({state: "active", tariff_paused: true});
  });
  it("refuses paused settings and provider-backed browse with a typed plan refusal while allowing views", async () => {
    const person = await fixture();
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)})).status).toBe(200);
    const id = person.ids[3]!;
    for (const [method, suffix, body] of [
      ["PUT", "config", {config: {}}], ["GET", "browse", undefined], ["POST", "reauthorize", {}],
      ["POST", "token", {token: "synthetic"}], ["POST", "database", {}], ["POST", "pairing", {}], ["PUT", "pairing", {gate_on: false}],
    ] as const) {
      const response = await browser(person, method, body, `/api/dashboard/connections/${id}/${suffix}`);
      expect(response.status, `${method} ${suffix}`).toBe(409);
      expect(await response.json()).toMatchObject({error: "connection_tariff_paused", details: {plan: "free", connection_limit: 3, connection_usage: 3, connections_path: "/app/", billing_path: "/app/billing"}});
    }
    expect((await browser(person, "GET", undefined, `/api/dashboard/connections/${id}/config`)).status).toBe(200);
  });

  it("refetches a lost confirmation, repeats only that unchanged choice, and never replaces paused instances later", async () => {
    const person = await fixture();
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    const choice = {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)};
    expect((await browser(person, "POST", choice)).status).toBe(200); // Browser loses this body.
    const authoritative = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect(authoritative).toMatchObject({state: "confirmed", selected_ids: [...choice.selected_ids].sort()});
    expect((await browser(person, "POST", choice)).status).toBe(200);
    expect((await browser(person, "POST", {...choice, selected_ids: person.ids.slice(1)})).status).toBe(409);
    expect((await browser(person, "POST", {}, `/api/dashboard/connections/${person.ids[0]}/disconnect`)).status).toBe(200);
    const stale = await browser(person, "POST", choice);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({error: "connection_selection_stale", details: {connection_usage: 2, selection_path: "/app/sources/select"}});
    const after = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect(after.state).toBe("confirmed");
    const list = await browser(person, "GET", undefined, "/api/dashboard/connections");
    expect(await list.json()).toMatchObject({connections: expect.arrayContaining([expect.objectContaining({id: person.ids[3], tariff_paused: true})])});
  });

  it("rejects wrong counts, duplicate/foreign/ineligible IDs and browser authority without partial pauses", async () => {
    const person = await fixture(), stranger = await fixture();
    const pending = await api.app.get(ConnectionLifecycleService).beginConnect(person.scope, {sourceType: "test-source", typedName: "Unfinished", config: {}});
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    const selected = person.ids.slice(0, 3);
    for (const ids of [[], selected.slice(0, 2), person.ids, [selected[0], selected[0], selected[1]], [selected[0], selected[1], stranger.ids[0]], [selected[0], selected[1], pending.id]]) {
      expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: ids})).status).toBe(400);
    }
    expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: selected, account_id: stranger.accountId})).status).toBe(400);
    const unchanged = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect(unchanged).toMatchObject({state: "required", fingerprint: snapshot.fingerprint, plan: {connection_usage: 4}});
    expect(unchanged.selectable_ids).not.toContain(pending.id);
  });

  it("returns current no-longer-needed state when disconnect clears excess, without a smaller choice", async () => {
    const person = await fixture();
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect((await browser(person, "POST", {}, `/api/dashboard/connections/${person.ids[3]}/disconnect`)).status).toBe(200);
    const response = await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)});
    expect(response.status).toBe(200);
    expect(quotaSelectionResponseSchema.parse(await response.json())).toMatchObject({state: "not_needed", plan: {connection_usage: 3}, selected_ids: []});
  });

  it("verified manual Pro atomically clears pauses and the receipt while retaining independent authorization failures", async () => {
    const person = await fixture();
    await primeManifest(person);
    await schema.query("update connections set state='needs_reconnect' where id=$1", [person.ids[3]]);
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)})).status).toBe(200);
    const issued = await api.app.get(BillingOperatorService).execute({action: "grant", accountId: person.accountId, operationId: newUuidV7(),
      actor: "test-operator", reason: "Synthetic Pro restoration", indefinite: true, evidence: "fixture:quota-selection"});
    expect(issued.exitCode).toBe(0);
    expect(await version(person)).toBe("2"); // Only needs_reconnect was unpaused: no processing gain.
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json())).toMatchObject({state: "not_needed", plan: {plan: "pro", connection_usage: 4}, selected_ids: []});
    const list = await browser(person, "GET", undefined, "/api/dashboard/connections");
    expect(await list.json()).toMatchObject({connections: expect.arrayContaining([expect.objectContaining({id: person.ids[3], state: "needs_reconnect", tariff_paused: false})])});
    expect((await api.app.get(BillingOperatorService).execute({action: "revoke", accountId: person.accountId, operationId: newUuidV7(), grantId: issued.result.grant_id,
      actor: "test-operator", reason: "Synthetic return to Free", evidence: "fixture:second-cycle"})).exitCode).toBe(0);
    const free = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect(free).toMatchObject({state: "required", plan: {plan: "free", connection_usage: 4}});
    expect((await browser(person, "POST", {fingerprint: free.fingerprint, selected_ids: person.ids.slice(1)})).status).toBe(200);
  });

  it("only verified Paddle Pro restores paused instances, never opening an unpaid checkout", async () => {
    const person = await fixture();
    await primeManifest(person);
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)})).status).toBe(200);
    const purchase = await browser(person, "POST", {interval: "monthly"}, "/api/dashboard/billing/checkout");
    expect(purchase.status).toBe(200);
    const payment = await purchase.json() as {transaction_id: string};
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json())).toMatchObject({state: "confirmed", plan: {plan: "free", connection_usage: 3}});
    expect(await version(person)).toBe("2");
    paddle.complete(payment.transaction_id);
    await api.app.get(BillingReconciliation).reconcile(person.accountId);
    expect(await version(person)).toBe("3");
    await api.app.get(BillingReconciliation).reconcile(person.accountId);
    expect(await version(person)).toBe("3");
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json())).toMatchObject({state: "not_needed", plan: {plan: "pro", connection_usage: 4}, selected_ids: []});
  });

  it("serializes competing confirmations and disconnect so no choice can replace a saved one", async () => {
    const person = await fixture();
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    const choices = [person.ids.slice(0, 3), person.ids.slice(1)];
    const responses = await Promise.all(choices.map((selected_ids) => browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids})));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = choices[responses.findIndex((response) => response.status === 200)]!;
    const authoritative = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect(authoritative.selected_ids).toEqual([...winner].sort());
    expect(authoritative.plan.connection_usage).toBe(3);
    const other = await fixture();
    const prior = quotaSelectionResponseSchema.parse(await (await browser(other, "GET")).json());
    const [confirmed, removed] = await Promise.all([
      browser(other, "POST", {fingerprint: prior.fingerprint, selected_ids: other.ids.slice(0, 3)}),
      browser(other, "POST", {}, `/api/dashboard/connections/${other.ids[3]}/disconnect`),
    ]);
    expect(confirmed.status).toBe(200); expect(removed.status).toBe(200);
    expect(quotaSelectionResponseSchema.parse(await (await browser(other, "GET")).json()).plan).toMatchObject({connection_usage: 3, over_limit: false});
  });

  it("serializes confirmed Pro restoration with an in-flight choice and ignores an unnecessary later confirmation", async () => {
    const person = await fixture();
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    const [confirmed, pro] = await Promise.all([
      browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)}),
      api.app.get(BillingOperatorService).execute({action: "grant", accountId: person.accountId, operationId: newUuidV7(), actor: "test-operator", reason: "Synthetic concurrent Pro", indefinite: true, evidence: "fixture:race"}),
    ]);
    expect(confirmed.status).toBe(200); expect(pro.exitCode).toBe(0);
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json())).toMatchObject({state: "not_needed", plan: {plan: "pro", connection_usage: 4}, selected_ids: []});
    const noLongerNeeded = await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: []});
    expect(noLongerNeeded.status).toBe(200);
    expect(quotaSelectionResponseSchema.parse(await noLongerNeeded.json()).state).toBe("not_needed");
  });

  it("fingerprints material authorization/plan state but excludes changing clocks, and rejects a now-expired Pro snapshot", async () => {
    const person = await fixture();
    const before = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    vi.useFakeTimers({toFake: ["Date"]});
    try {
      vi.setSystemTime(Date.now() + 1000);
      const later = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
      expect(later.fingerprint).toBe(before.fingerprint);
      expect(later.plan.server_time).not.toBe(before.plan.server_time);
      await schema.query("update connections set state='needs_reconnect' where id=$1", [person.ids[0]]);
      expect((await browser(person, "POST", {fingerprint: before.fingerprint, selected_ids: person.ids.slice(0, 3)})).status).toBe(409);
      const until = new Date(Date.now() + 1000).toISOString();
      expect((await api.app.get(BillingOperatorService).execute({action: "grant", accountId: person.accountId, operationId: newUuidV7(), actor: "test-operator", reason: "Synthetic expiry", until, evidence: "fixture:expiry"})).exitCode).toBe(0);
      const pro = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
      expect(pro.plan.plan).toBe("pro");
      vi.setSystemTime(Date.parse(until));
      const response = await browser(person, "POST", {fingerprint: pro.fingerprint, selected_ids: person.ids.slice(0, 3)});
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({error: "connection_selection_stale", details: {plan: "free", connection_usage: 4}});
    } finally {vi.useRealTimers();}
  });

  it("requires Session and CSRF authority and leaves enforcement deliberately off until enabled", async () => {
    const person = await fixture();
    expect((await fetch(`${api.baseUrl}${PATH}`)).status).toBe(401);
    expect((await fetch(`${api.baseUrl}${PATH}`, {headers: {authorization: `Bearer ${person.accessToken}`}})).status).toBe(403);
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect((await fetch(`${api.baseUrl}${PATH}`, {method: "POST", headers: {cookie: `session=${person.browser.session}`, origin: TEST_PUBLIC_ORIGIN, "content-type": "application/json"}, body: JSON.stringify({fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)})})).status).toBe(403);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    const off = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect(off.state).toBe("not_needed"); expect(off.plan.over_limit).toBe(true);
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "POST", {fingerprint: off.fingerprint, selected_ids: person.ids.slice(0, 3)})).json()).state).toBe("not_needed");
  });

  it("serializes OAuth completion with selection, cleans the refused attempt and admits no hidden place", async () => {
    const person = await fixture();
    const started = await browser(person, "POST", {source_type: OAUTH_TEST_SOURCE_TYPE, config: {}}, "/api/dashboard/connections");
    expect(started.status).toBe(201);
    const flow = await started.json() as {connection_id: string; authorize_url: string};
    const cookie = started.headers.getSetCookie().map((header) => header.split(";")[0]).find((pair) => pair?.startsWith("session_connect="));
    expect(cookie).toBeTruthy();
    const authorized = await fetch(flow.authorize_url, {redirect: "manual"});
    const callbackUrl = new URL(authorized.headers.get("location")!);
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect(snapshot.selectable_ids).not.toContain(flow.connection_id);
    const [selection, callback] = await Promise.all([
      browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)}),
      fetch(`${api.baseUrl}${callbackUrl.pathname}${callbackUrl.search}`, {headers: {cookie: cookie!}, redirect: "manual"}),
    ]);
    expect(selection.status).toBe(200); expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get("location")!).searchParams.get("reason")).toBe("connection_limit_reached");
    expect((await schema.query("select id from connections where id=$1", [flow.connection_id])).rows).toEqual([]);
    expect((await schema.query("select id from credentials where connection_id=$1", [flow.connection_id])).rows).toEqual([]);
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json()).plan.connection_usage).toBe(3);
  });

  it("retains identity, encrypted credentials, configuration, Manifest and available contents when pausing", async () => {
    const person = await fixture();
    const id = person.ids[3]!;
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    await api.app.get(RefreshService).readConnection(person.scope, id, new Date(), {afterConnect: true});
    const before = await browser(person, "GET", undefined, `/api/dashboard/connections/${id}/config`);
    const oldConfig = await before.json() as Record<string, unknown>;
    const credentials = (await schema.query("select to_jsonb(c) as value from credentials c where connection_id=$1", [id])).rows;
    const manifest = await (await person.client.get("/api/device/manifest")).json() as {items: {path: string}[]};
    expect(manifest.items.length).toBeGreaterThan(0);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)})).status).toBe(200);
    const current = await (await browser(person, "GET", undefined, `/api/dashboard/connections/${id}/config`)).json() as Record<string, unknown>;
    for (const key of ["id", "source_type", "provider_account_id", "connected_at", "state", "config", "granted_scopes", "cursor_reset"]) expect(current[key], key).toEqual(oldConfig[key]);
    expect(current.tariff_paused).toBe(true);
    expect((await schema.query("select to_jsonb(c) as value from credentials c where connection_id=$1", [id])).rows).toEqual(credentials);
    expect(await (await person.client.get("/api/device/manifest")).json()).toEqual({...manifest, manifest_version: "2"});
    expect((await person.client.get(`/api/device/files/download?path=${encodeURIComponent(manifest.items[0]!.path)}`)).status).toBe(200);
  });

  it("disables effective pause guards and presentation without erasing the saved selection, identities or deletion guard", async () => {
    const person = await fixture(), stranger = await fixture(), id = person.ids[3]!;
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    await api.app.get(RefreshService).readConnection(person.scope, id, new Date(), {afterConnect: true});
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    const choice = {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)};
    expect((await browser(person, "POST", choice)).status).toBe(200);
    const receipt = (await schema.query("select * from connection_quota_selections where account_id=$1", [person.accountId])).rows;
    const credentials = (await schema.query("select * from credentials where connection_id=$1", [id])).rows;
    const beforeVersion = await version(person);
    const path = `/api/dashboard/connections/${id}/config`;
    expect((await browser(person, "PUT", {config: {folder: "kept"}}, path)).status).toBe(409);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    await expect(api.app.get(SourceWorkPolicy).assertAllowed(person.scope, id)).resolves.toBeUndefined();
    const list = await browser(person, "GET", undefined, "/api/dashboard/connections");
    expect(await list.json()).toMatchObject({connections: expect.arrayContaining([expect.objectContaining({id, tariff_paused: false})])});
    expect(await (await browser(person, "GET", undefined, path)).json()).toMatchObject({tariff_paused: false});
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json()).state).toBe("not_needed");
    expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(1)})).status).toBe(200);
    expect(await version(person)).toBe(beforeVersion); // Config alone has no durable permission-transition wake.
    expect((await browser(person, "PUT", {config: {folder: "kept"}}, path)).status).toBe(200);
    expect((await browser(stranger, "PUT", {config: {folder: "foreign"}}, path)).status).toBe(404);
    await api.app.get(RefreshService).readConnection(person.scope, id, new Date(), {afterConnect: true});
    expect((await schema.query("select tariff_paused from connections where id=$1", [id])).rows).toEqual([{tariff_paused: true}]);
    expect((await schema.query("select * from connection_quota_selections where account_id=$1", [person.accountId])).rows).toEqual(receipt);
    expect((await schema.query("select * from credentials where connection_id=$1", [id])).rows).toEqual(credentials);
    await schema.query("insert into billing_accounts(account_id,deleting) values($1,true) on conflict(account_id) do update set deleting=true", [person.accountId]);
    await expect(api.app.get(SourceWorkPolicy).assertAllowed(person.scope, id)).rejects.toMatchObject({status: 409});
    expect((await browser(person, "PUT", {config: {folder: "deleting"}}, path)).status).toBe(409);
    await schema.query("update billing_accounts set deleting=false where account_id=$1", [person.accountId]);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    expect(await (await browser(person, "GET", undefined, path)).json()).toMatchObject({tariff_paused: true});
    expect((await browser(person, "PUT", {config: {folder: "re-enabled"}}, path)).status).toBe(409);
    expect(quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json()).state).toBe("confirmed");
    expect((await browser(person, "POST", choice)).status).toBe(200);
  });

  it.each([true, false])("an in-flight paused OAuth repair respects enforcement=%s before exchanging another token", async enabled => {
    const person = await fixture();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    const travel = async (response: Response) => {
      const body = await response.json() as {connection_id?: string; authorize_url: string};
      const cookie = response.headers.getSetCookie().map((header) => header.split(";")[0]).find((pair) => pair?.startsWith("session_connect="))!;
      const authorized = await fetch(body.authorize_url, {redirect: "manual"});
      const returned = new URL(authorized.headers.get("location")!);
      return {id: body.connection_id, url: `${api.baseUrl}${returned.pathname}${returned.search}`, cookie};
    };
    const fresh = await travel(await browser(person, "POST", {source_type: OAUTH_TEST_SOURCE_TYPE, config: {}}, "/api/dashboard/connections"));
    expect((await fetch(fresh.url, {headers: {cookie: fresh.cookie}, redirect: "manual"})).status).toBe(302);
    const repairing = await travel(await browser(person, "POST", {}, `/api/dashboard/connections/${fresh.id}/reauthorize`));
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    const snapshot = quotaSelectionResponseSchema.parse(await (await browser(person, "GET")).json());
    expect((await browser(person, "POST", {fingerprint: snapshot.fingerprint, selected_ids: person.ids.slice(0, 3)})).status).toBe(200);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: enabled});
    const tokens = provider.tokenRequests.length;
    const callback = await fetch(repairing.url, {headers: {cookie: repairing.cookie}, redirect: "manual"});
    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get("location")!).searchParams.get("reason")).toBe(enabled ? "connection_tariff_paused" : null);
    expect(provider.tokenRequests).toHaveLength(tokens + (enabled ? 0 : 1));
    const row = await browser(person, "GET", undefined, `/api/dashboard/connections/${fresh.id}/config`);
    expect(await row.json()).toMatchObject({state: "active", tariff_paused: enabled});
  });

  async function twoVaultFixture() {
    api.resetRegistrationLimit();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    const person = await createTestAccount({api, google, schema, identity: {sub: newUuidV7(), email: `${newUuidV7()}@example.com`}});
    const otherVault = await addVault(schema, person.accountId, "Home");
    const operator = api.app.get(BillingOperatorService);
    const issued = await operator.execute({action: "grant", accountId: person.accountId, operationId: newUuidV7(), actor: "test", reason: "Synthetic Pro", until: "2090-01-01T00:00:00.000Z", evidence: "fixture:quota-vaults"});
    expect(issued.exitCode).toBe(0);
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const ids: string[] = [];
    for (let index = 0; index < 4; index++) {
      const scope = index < 2 ? person.scope : vaultScopeForTest(otherVault);
      const connection = await lifecycle.beginConnect(scope, {sourceType: READABLE_TEST_SOURCE, typedName: `Notes ${index}`, config: {}});
      await lifecycle.completeConnect(scope, connection.id, {providerAccountId: `account${index}@example.test`, credentialOwnerId: null, accountName: null, nameEntersPath: false, credential: {kind: "apiKey", secret: `synthetic-${index}`}});
      ids.push(connection.id);
    }
    await schema.query("update connections set account_label = case when id = $1 then '' else null end where id = any($2::uuid[])", [ids[0], [ids[0], ids[2]]]);
    expect((await operator.execute({action: "revoke", accountId: person.accountId, operationId: newUuidV7(), grantId: issued.result.grant_id, actor: "test", reason: "Synthetic Free", evidence: "fixture:quota-vaults"})).exitCode).toBe(0);
    const request = (method: string, body?: unknown) => fetch(`${api.baseUrl}/api/dashboard/connections/quota-selection`, {method, headers: {Cookie: `session=${person.browser.session}; session_csrf=${person.browser.csrf}`, Origin: TEST_PUBLIC_ORIGIN, [CSRF_HEADER]: person.browser.csrf ?? "", "x-moat8-vault": person.scope.vaultId, ...(body ? {"content-type": "application/json"} : {})}, ...(body ? {body: JSON.stringify(body)} : {})});
    return {ids, otherVault, request};
  }

  it("a 2+2 downgrade lists all four connections with their vaults", async () => {
    const {ids, otherVault, request} = await twoVaultFixture();
    const choice = quotaSelectionResponseSchema.parse(await (await request("GET")).json());
    expect(choice.state).toBe("required");
    expect(choice.connections).toHaveLength(4);
    expect(choice.connections.filter((c) => c.vault_id === otherVault)).toEqual(expect.arrayContaining(ids.slice(2).map((id) => expect.objectContaining({id, vault_name: "Home"}))));
    expect(choice.connections.find((c) => c.id === ids[0])?.account_label).toBe("account0@example.test");
    expect(choice.connections.find((c) => c.id === ids[2])?.account_label).toBe("account2@example.test");
    await schema.query("update connections set source_type = 'unregistered', account_label = null where id = $1", [ids[1]]);
    const unknown = quotaSelectionResponseSchema.parse(await (await request("GET")).json());
    expect(unknown.connections.find((c) => c.id === ids[1])?.account_label).toBeNull();
  });

});
