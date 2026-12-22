import { VAULT_HEADER } from "@moat8/contract";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, addVault, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { dropRateLimitKeys } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, getAsBrowser, sessionVaultOf } from "../support/sign-in.js";

const exec = promisify(execFile);
const CALLBACK = "https://client.example/callback";

/**
 * **A Platform access token is refused on the Vault routes**: a real
 * one, minted by the real consent flow, shown to work on the Platform API, and then turned away with
 * `401` by all four routes — carrying a valid body and a Vault that exists, so a refusal is the
 * token's and nothing else's. Nothing about the Account's Vaults changes.
 */
describeIntegration("a Platform access token on the dashboard's Vault routes", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    const jwks = JSON.stringify({ keys: [{ ...generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }), kid: "test", use: "sig", alg: "EdDSA" }] });
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OAUTH_JWKS: jwks } });
  }, 60_000);

  afterEach(async () => {
    api.resetRegistrationLimit();
    await dropRateLimitKeys(api.queuePrefix);
  });

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  const registered = async () => {
    const operator = (...args: string[]) =>
      exec(process.execPath, ["apps/api/dist/main.apps.js", ...args, "--json"], {
        env: { ...process.env, NODE_ENV: "development", PGOPTIONS: `-c search_path=${schema.name}` },
      });
    const app = JSON.parse((await operator("create", "--name", "Example application")).stdout.trim()) as { client_id: string; client_secret: string };
    await operator("callbacks", "add", "--client", app.client_id, "--url", CALLBACK);
    return app;
  };

  /** The consent flow as the owner's browser walks it; answers the access token the application ends up with. */
  const platformToken = async (fixture: TestAccountFixture): Promise<string> => {
    const app = await registered();
    const cookies = new Map([[api.cookies.session, fixture.browser.session!], [api.cookies.csrf, fixture.browser.csrf!]]);
    const browser = async (path: string, method = "GET", body?: object) => {
      const response = await fetch(`${api.baseUrl}${path}`, {
        method,
        redirect: "manual",
        headers: {
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
          ...(method === "POST"
            ? { origin: api.publicOrigin, "x-moat8-csrf": cookies.get(api.cookies.csrf)!, "content-type": "application/json", [VAULT_HEADER]: fixture.browser.vault! }
            : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(";")[0]!;
        const at = pair.indexOf("=");
        cookies.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return response;
    };
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({
      client_id: app.client_id,
      redirect_uri: CALLBACK,
      response_type: "code",
      scope: "connections:read devices:create",
      state: "s",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const start = await browser(`/api/oauth/authorize?${params}`);
    expect(start.status, await start.clone().text()).toBe(303);
    const interaction = new URL(start.headers.get("location")!, api.baseUrl).pathname;
    const decision = await browser(`${interaction}/decision`, "POST", { approve: true });
    expect(decision.status, await decision.clone().text()).toBe(200);
    const resumed = await browser(new URL(((await decision.json()) as { redirect_to: string }).redirect_to, api.baseUrl).pathname);
    const code = new URL(resumed.headers.get("location")!, api.baseUrl).searchParams.get("code")!;
    const exchanged = await fetch(`${api.baseUrl}/api/oauth/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, code_verifier: verifier }),
    });
    expect(exchanged.status, await exchanged.clone().text()).toBe(200);
    return ((await exchanged.json()) as { access_token: string }).access_token;
  };

  it("a Platform access token is refused on every vault route", async () => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
    const second = await addVault(schema, fixture.accountId, "Home");
    const accessToken = await platformToken(fixture);
    const headers = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };
    // The token is good: the Platform API takes it.
    expect((await fetch(`${api.baseUrl}/api/platform/connections`, { headers })).status).toBe(200);
    const vaultsBefore = (await schema.query("select id, name from vaults where account_id = $1 order by id", [fixture.accountId])).rows;

    const calls: [string, string, object | undefined][] = [
      ["GET", "/api/dashboard/vaults", undefined],
      ["POST", "/api/dashboard/vaults", { name: "Holiday" }],
      ["PATCH", `/api/dashboard/vaults/${second}`, { name: "Holiday" }],
      ["PUT", "/api/dashboard/vaults/current", { vault_id: second }],
    ];
    for (const [method, path, body] of calls) {
      const response = await fetch(`${api.baseUrl}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect(response.status, `${method} ${path}`).toBe(401);
    }

    expect((await schema.query("select id, name from vaults where account_id = $1 order by id", [fixture.accountId])).rows).toEqual(vaultsBefore);
    expect(await sessionVaultOf(api, fixture.browser.session!)).toBe(fixture.scope.vaultId);
    expect((await getAsBrowser(api, "/api/dashboard/vaults", fixture.browser)).status).toBe(200);
  }, 60_000);
});
