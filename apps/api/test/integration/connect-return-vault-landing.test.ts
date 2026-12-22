import { createConnectionResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, addVault, createTestAccount, showVault } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import { OAUTH_TEST_SOURCE_TYPE, anOauthSourcePlugin } from "../support/oauth-source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

const SOURCE_CLIENT_ID = "test-source-client";
const SOURCE_CLIENT_SECRET = "test-source-secret";

/**
 * **The OAuth return names the Vault the flow was started in**.
 * The Vault is read off the burned `oauth_states` row, so a Session that moved to another Vault
 * between the start and the callback does not change it.
 */
describeIntegration("the connect return names its Vault", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET });
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { BILLING_ENABLED: "true", GOOGLE_SOURCE_CLIENT_ID: SOURCE_CLIENT_ID, GOOGLE_SOURCE_CLIENT_SECRET: SOURCE_CLIENT_SECRET },
    });
    api.app.get(SourceRegistry).register(anOauthSourcePlugin(provider));
  });

  afterAll(async () => {
    await api?.close();
    await provider?.close();
    await google?.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `connect-return-vault-${seq}-${newUuidV7()}`, email: `connect-return-vault-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string): Promise<Response> =>
    fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers: {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
        [CSRF_HEADER]: fixture.browser.csrf,
        "x-moat8-vault": fixture.browser.vault,
        ...(method === "POST" && path.endsWith("connections") ? { "content-type": "application/json" } : {}),
      },
      ...(path.endsWith("connections") ? { body: JSON.stringify({ source_type: OAUTH_TEST_SOURCE_TYPE, config: {} }) } : {}),
    });

  const flowCookieOf = (response: Response): string => {
    const pair = response.headers.getSetCookie().map((header) => header.split(";")[0] ?? "").find((one) => one.startsWith("session_connect="));
    if (pair === undefined) throw new Error("the response set no session_connect cookie");
    return pair;
  };

  const travel = async (authorizeUrl: string, cookie: string): Promise<string> => {
    const authorized = await fetch(authorizeUrl, { redirect: "manual" });
    const landed = new URL(authorized.headers.get("location") ?? "");
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, { redirect: "manual", headers: { cookie } });
    return callback.headers.get("location") ?? "";
  };

  const start = async (fixture: TestAccountFixture) => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections");
    expect(response.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await response.json());
    return { connectionId: body.connection_id, authorizeUrl: body.authorize_url, cookie: flowCookieOf(response) };
  };

  it("lands on the Vault the connect was started in, not the one the Session shows by then", async () => {
    const fixture = await enrol();
    const started = await start(fixture);
    await showVault(schema, fixture.browser.session!, await addVault(schema, fixture.accountId, "Other"));

    expect(await travel(started.authorizeUrl, started.cookie)).toBe(
      `${TEST_PUBLIC_ORIGIN}/app/sources/${started.connectionId}?connect=ok&vault=${fixture.browser.vault}`,
    );
  });

  it("names the Vault on a refusal that keeps its Connection", async () => {
    const fixture = await enrol();
    const first = await start(fixture);
    await travel(first.authorizeUrl, first.cookie);
    const reauthorize = await asBrowser(fixture, "POST", `/api/dashboard/connections/${first.connectionId}/reauthorize`);
    expect(reauthorize.status).toBe(200);
    const { authorize_url: authorizeUrl } = (await reauthorize.json()) as { authorize_url: string };
    await showVault(schema, fixture.browser.session!, await addVault(schema, fixture.accountId, "Other"));
    provider.account = "somebody-else@example.test";

    const landing = await travel(authorizeUrl, flowCookieOf(reauthorize));
    provider.account = "person@example.test";

    expect(landing).toBe(
      `${TEST_PUBLIC_ORIGIN}/app/sources/${first.connectionId}?connect=failed&reason=different_account&vault=${fixture.browser.vault}`,
    );
  });

  it("names no Vault when there is no Connection to land on", async () => {
    const fixture = await enrol();
    const started = await start(fixture);
    provider.denyNext = true;

    expect(await travel(started.authorizeUrl, started.cookie)).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=denied`);
  });
});
