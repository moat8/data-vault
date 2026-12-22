import { VAULT_HEADER, VAULT_LIMIT, dashboardConnectionsResponseSchema, dashboardVaultsResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { VaultCountsRepository } from "../../src/modules/dashboard/unscoped/vault-counts.repository.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { type TestAccountFixture, addVault, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  type BrowserCredentials,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  cookieNames,
  getAsBrowser,
  postAsBrowser,
  putAsBrowser,
  sessionVaultOf,
} from "../support/sign-in.js";

/**
 * **The Account's Vaults over real HTTP**: list, create, rename and
 * the switch of a Session. Only `PUT /vaults/current` moves the Session; everything else leaves it.
 */
describeIntegration("the dashboard's Vault routes", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  }, 60_000);

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  /** `postAsBrowser` has no `PATCH`; this is its dressing for one. */
  const patchAsBrowser = (path: string, credentials: BrowserCredentials, body: unknown): Promise<Response> => {
    const names = cookieNames(api);
    return fetch(`${api.baseUrl}${path}`, {
      method: "PATCH",
      headers: {
        origin: api.publicOrigin,
        cookie: `${names.session}=${credentials.session}; ${names.csrf}=${credentials.csrf}`,
        [CSRF_HEADER]: credentials.csrf!,
        [VAULT_HEADER]: credentials.vault!,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  };

  const create = async (fixture: TestAccountFixture, name: string) => {
    const response = await postAsBrowser(api, "/api/dashboard/vaults", fixture.browser, { name });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string; name: string; created_at: string };
  };

  const list = async (credentials: BrowserCredentials) => {
    const response = await getAsBrowser(api, "/api/dashboard/vaults", credentials);
    expect(response.status).toBe(200);
    return dashboardVaultsResponseSchema.parse(await response.json());
  };

  const sessionVault = (fixture: TestAccountFixture) => sessionVaultOf(api, fixture.browser.session!);

  const switchTo = (fixture: TestAccountFixture, vaultId: string) =>
    putAsBrowser(api, "/api/dashboard/vaults/current", fixture.browser, { vault_id: vaultId });

  it("lists the account's vaults oldest first with the session's current one", async () => {
    const fixture = await enrol();
    const second = await create(fixture, "Home");
    const third = await create(fixture, "Work");

    const screen = await list(fixture.browser);

    expect(screen.vaults.map((vault) => vault.id)).toEqual([fixture.scope.vaultId, second.id, third.id]);
    expect(screen.vaults.map((vault) => vault.name)).toEqual(["Main", "Home", "Work"]);
    expect(screen.current_vault_id).toBe(fixture.scope.vaultId);
  });

  it("counts each vault's sources that are not disconnected and the standard computers whose key still works", async () => {
    const fixture = await enrol();
    const home = await create(fixture, "Home");
    const empty = await create(fixture, "Work");
    const computer = (revokedAt: Date | null) =>
      schema.query(
        `insert into devices (id, vault_id, name, token_sha256, sources, revoked_at) values ($1, $2, 'laptop', $3, '"all"', $4)`,
        [newUuidV7(), home.id, newUuidV7(), revokedAt],
      );
    // An application's computer is a Platform authorization, not one of the person's own.
    const applicationComputer = async () => {
      const application = newUuidV7();
      const authorization = newUuidV7();
      await schema.query("insert into platform_applications (id, name, secret_hash) values ($1, 'App', 'hash')", [application]);
      await schema.query(
        "insert into application_authorizations (id, account_id, vault_id, application_id, scopes) values ($1, $2, $3, $4, '[]')",
        [authorization, fixture.accountId, home.id, application],
      );
      await schema.query(
        `insert into devices (id, vault_id, kind, application_authorization_id, name, token_sha256, sources) values ($1, $2, 'application', $3, 'app', $4, '"all"')`,
        [newUuidV7(), home.id, authorization, newUuidV7()],
      );
    };
    await aConnection(schema, vaultScopeForTest(home.id));
    await aConnection(schema, vaultScopeForTest(home.id), { state: "needs_reconnect" });
    await aConnection(schema, vaultScopeForTest(home.id), { state: "disconnected" });
    await computer(null);
    await computer(new Date());
    await applicationComputer();

    const listed = new Map((await list(fixture.browser)).vaults.map((vault) => [vault.id, vault]));

    expect(listed.get(home.id)).toMatchObject({ source_count: 2, device_count: 1 });
    expect(listed.get(empty.id)).toMatchObject({ source_count: 0, device_count: 0 });
  });

  it("counts only the account's own vaults", async () => {
    const fixture = await enrol();
    const stranger = await enrol();
    await aConnection(schema, fixture.scope);
    await aConnection(schema, stranger.scope);

    const counts = await new VaultCountsRepository(schema.db).ofAccount(fixture.accountId);

    expect([...counts.keys()]).toEqual([fixture.scope.vaultId]);
  });

  it("creating a vault does not switch the session", async () => {
    const fixture = await enrol();

    await create(fixture, "Home");

    expect(await sessionVault(fixture)).toBe(fixture.scope.vaultId);
  });

  it("renaming a vault that is not the current one leaves the session where it was", async () => {
    const fixture = await enrol();
    const other = await create(fixture, "Home");

    const renamed = await patchAsBrowser(`/api/dashboard/vaults/${other.id}`, fixture.browser, { name: "  Holiday  " });

    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ ...other, name: "Holiday" });
    expect(await sessionVault(fixture)).toBe(fixture.scope.vaultId);
  });

  it("switching moves the session, and answers 204", async () => {
    const fixture = await enrol();
    const other = await create(fixture, "Home");

    const switched = await switchTo(fixture, other.id);

    expect(switched.status, await switched.clone().text()).toBe(204);
    expect(await sessionVault(fixture)).toBe(other.id);
    expect((await list({ ...fixture.browser, vault: other.id })).current_vault_id).toBe(other.id);
  });

  it("switching to another account's vault answers 404 vault_not_found and leaves the session where it was", async () => {
    const fixture = await enrol();
    const stranger = await enrol();
    const foreign = await addVault(schema, stranger.accountId, "Foreign");

    for (const target of [foreign, newUuidV7(), "not-a-uuid"]) {
      const response = await switchTo(fixture, target);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: "vault_not_found" });
    }
    expect(await sessionVault(fixture)).toBe(fixture.scope.vaultId);
  });

  it("renaming another account's vault, an unknown one or a non-uuid answers 404 vault_not_found", async () => {
    const fixture = await enrol();
    const stranger = await enrol();
    const foreign = await addVault(schema, stranger.accountId, "Foreign");

    for (const target of [foreign, newUuidV7(), "current"]) {
      const response = await patchAsBrowser(`/api/dashboard/vaults/${target}`, fixture.browser, { name: "Mine" });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: "vault_not_found" });
    }
    expect((await list(stranger.browser)).vaults.map((vault) => vault.name)).toEqual(["Main", "Foreign"]);
  });

  it("a name of spaces, of 65 characters or holding a NUL answers 400 invalid_vault_name", async () => {
    const fixture = await enrol();
    const other = await create(fixture, "Home");

    for (const name of ["   ", "", "x".repeat(65), "A\u0000B"]) {
      const created = await postAsBrowser(api, "/api/dashboard/vaults", fixture.browser, { name });
      expect(created.status).toBe(400);
      expect(await created.json()).toMatchObject({ error: "invalid_vault_name" });
      const renamed = await patchAsBrowser(`/api/dashboard/vaults/${other.id}`, fixture.browser, { name });
      expect(renamed.status).toBe(400);
      expect(await renamed.json()).toMatchObject({ error: "invalid_vault_name" });
    }
    expect((await list(fixture.browser)).vaults).toHaveLength(2);
  });

  it("renaming onto an existing name in any case answers 409 vault_name_taken", async () => {
    const fixture = await enrol();
    const other = await create(fixture, "Home");

    const renamed = await patchAsBrowser(`/api/dashboard/vaults/${other.id}`, fixture.browser, { name: "MAIN" });
    const created = await postAsBrowser(api, "/api/dashboard/vaults", fixture.browser, { name: "home" });

    for (const response of [renamed, created]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "vault_name_taken" });
    }
    expect((await list(fixture.browser)).vaults.map((vault) => vault.name)).toEqual(["Main", "Home"]);
  });

  it("an account holds at most VAULT_LIMIT vaults: creates past it, even in parallel, answer 409 vault_limit_reached", async () => {
    const fixture = await enrol();

    const responses = await Promise.all(Array.from({ length: VAULT_LIMIT + 2 }, (_, index) =>
      postAsBrowser(api, "/api/dashboard/vaults", fixture.browser, { name: `Vault ${index}` })));

    expect(responses.filter((response) => response.status === 201)).toHaveLength(VAULT_LIMIT - 1);
    const refused = responses.filter((response) => response.status !== 201);
    expect(refused).toHaveLength(3);
    for (const response of refused) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "vault_limit_reached" });
    }
    expect((await list(fixture.browser)).vaults).toHaveLength(VAULT_LIMIT);
  });

  it("another account may use a name this account already has", async () => {
    const fixture = await enrol();
    const stranger = await enrol();

    expect((await create(stranger, "Home")).name).toBe("Home");
    expect((await create(fixture, "Home")).name).toBe("Home");
  });

  it("a device token is refused on every vault route", async () => {
    const fixture = await enrol();
    const headers = { authorization: `Bearer ${fixture.accessToken}`, "content-type": "application/json" };
    const calls: [string, string, unknown][] = [
      ["GET", "/api/dashboard/vaults", undefined],
      ["POST", "/api/dashboard/vaults", { name: "Home" }],
      ["PATCH", `/api/dashboard/vaults/${fixture.scope.vaultId}`, { name: "Home" }],
      ["PUT", "/api/dashboard/vaults/current", { vault_id: fixture.scope.vaultId }],
    ];

    for (const [method, path, body] of calls) {
      const response = await fetch(`${api.baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
    }
  });

  // An unrecognised bearer; the real Platform access token is `dashboard-vaults-platform.test.ts`'s.
  it("a bearer that is no device token is refused on every vault route with 401", async () => {
    const headers = { authorization: "Bearer not-a-token", "content-type": "application/json" };
    const calls: [string, string][] = [
      ["GET", "/api/dashboard/vaults"],
      ["POST", "/api/dashboard/vaults"],
      ["PATCH", `/api/dashboard/vaults/${newUuidV7()}`],
      ["PUT", "/api/dashboard/vaults/current"],
    ];

    for (const [method, path] of calls) {
      const response = await fetch(`${api.baseUrl}${path}`, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) });
      expect(response.status, `${method} ${path}`).toBe(401);
    }
  });

  it("after switching, the connections list holds only the new vault's connections", async () => {
    const fixture = await enrol();
    const other = await create(fixture, "Home");
    const inMain = await aConnection(schema, fixture.scope, { accountLabel: "in main" });
    const inHome = await aConnection(schema, vaultScopeForTest(other.id), { accountLabel: "in home" });
    const idsOf = async (credentials: BrowserCredentials) => {
      const response = await getAsBrowser(api, "/api/dashboard/connections", credentials);
      expect(response.status).toBe(200);
      return dashboardConnectionsResponseSchema.parse(await response.json()).connections.map((c) => c.id);
    };
    expect(await idsOf(fixture.browser)).toEqual([inMain]);

    expect((await switchTo(fixture, other.id)).status).toBe(204);

    expect(await idsOf({ ...fixture.browser, vault: other.id })).toEqual([inHome]);
  });

  it("a setup code minted after switching enrolls its device into the new vault", async () => {
    const fixture = await enrol();
    const other = await create(fixture, "Home");
    expect((await switchTo(fixture, other.id)).status).toBe(204);

    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", { ...fixture.browser, vault: other.id }, {
      device_name: "second vault device",
      sources: "all",
    });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const { code } = (await minted.json()) as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "second vault device" }),
    });

    expect(redeemed.status).toBe(200);
    expect(((await redeemed.json()) as { vault_id: string }).vault_id).toBe(other.id);
  });
});
