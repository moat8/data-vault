import { VAULT_HEADER } from "@moat8/contract";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { digest } from "../../src/modules/platform/unscoped/applications.repository.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { addVault, showVault } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { bootApi, signInThroughGoogle, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const exec = promisify(execFile);
const CALLBACK = "https://client.example/callback";

describeIntegration("Platform OAuth consent is bound to a Vault", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    const env = {OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "test", use: "sig", alg: "EdDSA"}]})};
    api = await bootApi({schema: schema.name, googleUrl: google.url, env});
  });
  afterEach(async () => {api.resetRegistrationLimit(); await dropRateLimitKeys(api.queuePrefix);});
  afterAll(async () => { await api?.close(); await google?.close(); });

  async function registered() {
    const operator = (...args: string[]) => exec(process.execPath, ["apps/api/dist/main.apps.js", ...args, "--json"], {env: {...process.env, NODE_ENV: "development", PGOPTIONS: `-c search_path=${schema.name}`}});
    const app = JSON.parse((await operator("create", "--name", "Example application")).stdout.trim()) as {client_id: string; client_secret: string};
    await operator("callbacks", "add", "--client", app.client_id, "--url", CALLBACK);
    return app;
  }
  async function owner(sub: string) {
    const signed = await signInThroughGoogle({api, google, identity: {sub, email: `${sub}@example.com`}});
    const cookies = new Map([[api.cookies.session, signed.sessionCookie!], [api.cookies.csrf, signed.csrfCookie!]]);
    let vaultId = "";
    const browser = {
      cookies,
      get vaultId() { return vaultId; },
      async request(path: string, method = "GET", body?: object) {
        const response = await fetch(`${api.baseUrl}${path}`, {method, redirect: "manual", headers: {
          cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          ...(method === "POST" ? {origin: api.publicOrigin, "x-moat8-csrf": cookies.get(api.cookies.csrf)!, "content-type": "application/json", [VAULT_HEADER]: vaultId} : {}),
        }, ...(body ? {body: JSON.stringify(body)} : {})});
        for (const cookie of response.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); cookies.set(pair.slice(0, at), pair.slice(at + 1));}
        return response;
      },
      /** Adds a Vault to the Account and moves the Session onto it. */
      async switchToNew(name: string) {
        const session = await (await browser.request("/api/auth/session")).json() as {account_id: string; vault_id: string};
        const id = await addVault(schema, session.account_id, name);
        await showVault(schema, cookies.get(api.cookies.session)!, id);
        vaultId = id;
        return id;
      },
    };
    vaultId = ((await (await browser.request("/api/auth/session")).json()) as {vault_id: string}).vault_id;
    return browser;
  }
  type Owner = Awaited<ReturnType<typeof owner>>;
  async function pending(app: {client_id: string}, browser: Owner) {
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({client_id: app.client_id, redirect_uri: CALLBACK, response_type: "code", scope: "connections:read devices:create", state: "s", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const start = await browser.request(`/api/oauth/authorize?${params}`);
    expect(start.status, await start.clone().text()).toBe(303);
    return {browser, verifier, path: new URL(start.headers.get("location")!, api.baseUrl).pathname};
  }
  const basic = (app: {client_id: string; client_secret: string}) => `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`;
  const token = (app: {client_id: string; client_secret: string}, body: Record<string, string>) =>
    fetch(`${api.baseUrl}/api/oauth/token`, {method: "POST", headers: {authorization: basic(app), "content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams(body)});
  async function authorize(app: {client_id: string; client_secret: string}, browser: Owner) {
    const flow = await pending(app, browser);
    const decision = await browser.request(`${flow.path}/decision`, "POST", {approve: true});
    expect(decision.status, await decision.clone().text()).toBe(200);
    const resumed = await browser.request(new URL(((await decision.json()) as {redirect_to: string}).redirect_to, api.baseUrl).pathname);
    const code = new URL(resumed.headers.get("location")!, api.baseUrl).searchParams.get("code")!;
    const exchanged = await token(app, {grant_type: "authorization_code", code, redirect_uri: CALLBACK, code_verifier: flow.verifier});
    expect(exchanged.status, await exchanged.clone().text()).toBe(200);
    const body = await exchanged.json() as {access_token: string; refresh_token: string};
    return {accessToken: body.access_token, refreshToken: body.refresh_token};
  }
  const bearer = (value: string) => ({authorization: `Bearer ${value}`});
  const episodes = () => schema.query<{vault_id: string; revoked_at: Date | null}>("select * from application_authorizations");
  const pinnedVault = async (path: string) => (await schema.query<{vault_id: string | null}>("select vault_id from oauth_provider_state where model = 'Interaction' and id_hash = $1", [digest(path.split("/").at(-1)!)])).rows[0]?.vault_id;

  it("an application authorized in vault A is refused from vault B and A keeps working", async () => {
    const app = await registered();
    const browser = await owner("vault-a-then-b");
    const vaultA = browser.vaultId;
    const {accessToken, refreshToken} = await authorize(app, browser);
    const minted = await fetch(`${api.baseUrl}/api/platform/setup-codes`, {method: "POST", headers: {...bearer(accessToken), "content-type": "application/json"}, body: JSON.stringify({device_name: "Application computer"})});
    expect(minted.status, await minted.clone().text()).toBe(201);
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({code: ((await minted.json()) as {code: string}).code, device_name: "x"})});
    const device = await redeemed.json() as {access_token: string};
    const inA = await aConnection(schema, vaultScopeForTest(vaultA));

    const vaultB = await browser.switchToNew("Home");
    await aConnection(schema, vaultScopeForTest(vaultB));
    const flow = await pending(app, browser);
    const details = await browser.request(`${flow.path}/details`);
    expect(await details.json()).toMatchObject({vault: {id: vaultB, name: "Home"}, connected_elsewhere: {vault_name: "Main"}});
    const decision = await browser.request(`${flow.path}/decision`, "POST", {approve: true});
    expect(decision.status).toBe(409);
    expect(await decision.json()).toMatchObject({error: "application_connected_elsewhere"});

    const connections = await fetch(`${api.baseUrl}/api/platform/connections`, {headers: bearer(accessToken)});
    expect(connections.status).toBe(200);
    expect((await connections.json() as {connections: {id: string}[]}).connections.map(c => c.id)).toEqual([inA]);
    const refreshed = await token(app, {grant_type: "refresh_token", refresh_token: refreshToken});
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    expect((await fetch(`${api.baseUrl}/api/device/manifest`, {headers: bearer(device.access_token)})).status).toBe(200);
    expect((await episodes()).rows).toHaveLength(1);
  });

  it("a consent opened in A and decided after switching to B is refused with 403 and leaves no episode", async () => {
    const app = await registered();
    const browser = await owner("decided-after-switch");
    const flow = await pending(app, browser);
    expect((await browser.request(`${flow.path}/details`)).status).toBe(200);
    await browser.switchToNew("Home");
    const decision = await browser.request(`${flow.path}/decision`, "POST", {approve: true});
    expect(decision.status).toBe(403);
    expect(await decision.json()).toMatchObject({error: "forbidden"});
    expect((await episodes()).rows).toHaveLength(0);
  });

  it("reopening a consent pinned to A from a session on B answers 403 and pins nothing new", async () => {
    const app = await registered();
    const browser = await owner("reopened-on-b");
    const vaultA = browser.vaultId;
    const flow = await pending(app, browser);
    expect((await browser.request(`${flow.path}/details`)).status).toBe(200);
    await browser.switchToNew("Home");
    expect((await browser.request(`${flow.path}/details`)).status).toBe(403);
    expect(await pinnedVault(flow.path)).toBe(vaultA);
  });

  it("revoking the authorization in A lets the application be authorized in B", async () => {
    const app = await registered();
    const browser = await owner("revoked-in-a");
    await authorize(app, browser);
    const revoked = await browser.request(`/api/dashboard/apps/${app.client_id}/revoke`, "POST");
    expect(revoked.status, await revoked.clone().text()).toBe(200);
    const vaultB = await browser.switchToNew("Home");
    await authorize(app, browser);
    expect((await episodes()).rows.filter(row => row.revoked_at === null)).toMatchObject([{vault_id: vaultB}]);
  });

  it("a consent continued after sign-in pins the vault of the fresh session", async () => {
    const app = await registered();
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({client_id: app.client_id, redirect_uri: CALLBACK, response_type: "code", scope: "connections:read", state: "s", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"});
    const started = await fetch(`${api.baseUrl}/api/oauth/authorize?${params}`, {redirect: "manual"});
    const path = new URL(started.headers.get("location")!, api.baseUrl).pathname;
    const browser = await owner("signed-in-later");
    for (const cookie of started.headers.getSetCookie()) {const pair = cookie.split(";")[0]!; const at = pair.indexOf("="); browser.cookies.set(pair.slice(0, at), pair.slice(at + 1));}
    expect(await pinnedVault(path)).toBeNull();
    expect((await browser.request(`${path}/details`)).status).toBe(200);
    expect(await pinnedVault(path)).toBe(browser.vaultId);
  });
});
