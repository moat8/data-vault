import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { BufferObjectsRepository } from "../../src/modules/vault/buffer-objects.repository.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { FIXTURE_CLIENT_VERSION, type TestAccountFixture, createTestAccount, showVault } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { testObjectStorage } from "../support/object-storage.js";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  deleteAsBrowser,
  getAsBrowser,
  postAsBrowser,
  putAsBrowser,
  sessionVaultOf,
  signInThroughGoogle,
} from "../support/sign-in.js";

/**
 * **Deleting a Vault**: only the Vault the Session shows, never Main,
 * behind a fresh sign-in. Its Sources, Devices and Buffer go with it; every Session that showed it
 * lands on Main instead of being signed out. Nothing of another Vault is touched, and a Vault still
 * finishing something (`vault_busy`) is left whole.
 */
describeIntegration("deleting a vault", () => {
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

  const enrol = async () => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    const identity = { sub: nonce, email: `${nonce}@example.com` };
    return { ...(await createTestAccount({ api, google, schema, identity })), identity };
  };

  /** A second Vault, and this Session switched onto it — the only Vault it may delete. */
  const onSecondVault = async (fixture: TestAccountFixture) => {
    const created = await postAsBrowser(api, "/api/dashboard/vaults", fixture.browser, { name: "Home" });
    expect(created.status, await created.clone().text()).toBe(201);
    const home = (await created.json()) as { id: string };
    expect((await putAsBrowser(api, "/api/dashboard/vaults/current", fixture.browser, { vault_id: home.id })).status).toBe(204);
    return { home: home.id, browser: { ...fixture.browser, vault: home.id } };
  };

  const count = async (sql: string, value: string) => Number((await schema.query<{ n: string }>(sql, [value])).rows[0]!.n);

  /** A Buffer row and the object it names, in a Vault; answers the object's storage key. */
  const bufferObject = async (scope: VaultScope, contentHash: string): Promise<string> => {
    const storageKey = `vault-deletion/${newUuidV7()}`;
    await (await testObjectStorage()).put(storageKey, new Uint8Array([1, 2, 3]));
    await new BufferObjectsRepository(schema.db).record(scope, {
      contentHash,
      storageKey,
      sizeBytes: 3,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    return storageKey;
  };

  /** An unsettled push registration for a Connection of the Vault — the row a Source's webhook setup leaves until it is settled. */
  const pendingPush = async (vaultId: string, connectionId: string): Promise<void> => {
    await schema.query(
      `insert into push_registration_attempts
         (id, vault_id, connection_id, source_type, provider_account_id, purpose, expected_state, candidate_secret_sha256, payload_encrypted, phase, retry_at)
       values ($1, $2, $3, 'fixture', $4, 'connect', 'connecting', $5, decode('00', 'hex'), 'registering', now())`,
      [newUuidV7(), vaultId, connectionId, newUuidV7(), newUuidV7()],
    );
  };

  const deviceManifest = (token: string) =>
    fetch(`${api.baseUrl}/api/device/manifest`, {
      headers: { authorization: `Bearer ${token}`, "x-moat8-client-version": FIXTURE_CLIENT_VERSION },
    });

  it("deletes the shown vault with its sources, devices and buffer, and moves every session on it to Main", async () => {
    const fixture = await enrol();
    const { home, browser } = await onSecondVault(fixture);
    const second = await signInThroughGoogle({ api, google, identity: fixture.identity });
    await showVault(schema, second.sessionCookie!, home);

    await aConnection(schema, vaultScopeForTest(home));
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", browser, { device_name: "home device", sources: "all" });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const { code } = (await minted.json()) as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "home device" }),
    });
    expect(redeemed.status).toBe(200);
    const homeToken = ((await redeemed.json()) as { access_token: string }).access_token;
    expect((await deviceManifest(homeToken)).status).toBe(200);

    const storageKey = await bufferObject(vaultScopeForTest(home), "a".repeat(64));

    const deleted = await deleteAsBrowser(api, `/api/dashboard/vaults/${home}`, browser);

    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect(await count("select count(*) as n from vaults where id = $1", home)).toBe(0);
    expect(await count("select count(*) as n from connections where vault_id = $1", home)).toBe(0);
    expect(await count("select count(*) as n from devices where vault_id = $1", home)).toBe(0);
    expect(await count("select count(*) as n from buffer_objects where vault_id = $1", home)).toBe(0);
    expect(await (await testObjectStorage()).exists(storageKey)).toBe(false);
    expect(await sessionVaultOf(api, fixture.browser.session!)).toBe(fixture.scope.vaultId);
    expect(await sessionVaultOf(api, second.sessionCookie!)).toBe(fixture.scope.vaultId);
    expect(await count("select count(*) as n from devices where id = $1", fixture.deviceId)).toBe(1);
    expect((await deviceManifest(homeToken)).status).toBe(401);
    expect((await fixture.client.get("/api/device/manifest")).status).toBe(200);
  });

  it("refuses Main with 409 vault_is_main and deletes nothing", async () => {
    const fixture = await enrol();

    const refused = await deleteAsBrowser(api, `/api/dashboard/vaults/${fixture.scope.vaultId}`, fixture.browser);

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "vault_is_main" });
    expect(await count("select count(*) as n from vaults where id = $1", fixture.scope.vaultId)).toBe(1);
  });

  it("answers 404 vault_not_found for a vault this session does not show", async () => {
    const fixture = await enrol();
    const { home, browser } = await onSecondVault(fixture);
    const created = await postAsBrowser(api, "/api/dashboard/vaults", browser, { name: "Work" });
    const work = ((await created.json()) as { id: string }).id;

    const refused = await deleteAsBrowser(api, `/api/dashboard/vaults/${work}`, browser);

    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ error: "vault_not_found" });
    expect(await count("select count(*) as n from vaults where id = $1", work)).toBe(1);
    expect(await count("select count(*) as n from vaults where id = $1", home)).toBe(1);
  });

  it("asks for a fresh sign-in first: 403 step_up_required on a session signed in hours ago", async () => {
    const fixture = await enrol();
    const { home, browser } = await onSecondVault(fixture);
    await schema.query("update sessions set authenticated_at = now() - interval '2 hours' where account_id = $1", [fixture.accountId]);

    const refused = await deleteAsBrowser(api, `/api/dashboard/vaults/${home}`, browser);

    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "step_up_required" });
    expect(await count("select count(*) as n from vaults where id = $1", home)).toBe(1);
    expect((await getAsBrowser(api, "/api/dashboard/vaults", browser)).status).toBe(200);
  });

  it("refuses with 409 vault_busy while the vault holds a pending push registration, and deletes nothing", async () => {
    const fixture = await enrol();
    const { home, browser } = await onSecondVault(fixture);
    const connection = await aConnection(schema, vaultScopeForTest(home), { state: "connecting" });
    await pendingPush(home, connection);

    const refused = await deleteAsBrowser(api, `/api/dashboard/vaults/${home}`, browser);

    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "vault_busy" });
    expect(await count("select count(*) as n from vaults where id = $1", home)).toBe(1);
    expect(await count("select count(*) as n from connections where vault_id = $1", home)).toBe(1);
    expect(await count("select count(*) as n from push_registration_attempts where vault_id = $1", home)).toBe(1);
  });

  it("is not held up by a pending push registration in another vault of the account", async () => {
    const fixture = await enrol();
    const { home, browser } = await onSecondVault(fixture);
    const mainConnection = await aConnection(schema, fixture.scope, { state: "connecting" });
    await pendingPush(fixture.scope.vaultId, mainConnection);

    const deleted = await deleteAsBrowser(api, `/api/dashboard/vaults/${home}`, browser);

    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect(await count("select count(*) as n from vaults where id = $1", home)).toBe(0);
    expect(await count("select count(*) as n from push_registration_attempts where vault_id = $1", fixture.scope.vaultId)).toBe(1);
  });

  it("leaves a session that shows another vault where it is", async () => {
    const fixture = await enrol();
    const { home, browser } = await onSecondVault(fixture);
    const created = await postAsBrowser(api, "/api/dashboard/vaults", browser, { name: "Work" });
    expect(created.status, await created.clone().text()).toBe(201);
    const work = ((await created.json()) as { id: string }).id;
    const second = await signInThroughGoogle({ api, google, identity: fixture.identity });
    await showVault(schema, second.sessionCookie!, work);

    const deleted = await deleteAsBrowser(api, `/api/dashboard/vaults/${home}`, browser);

    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect(await sessionVaultOf(api, second.sessionCookie!)).toBe(work);
    expect(await count("select count(*) as n from vaults where id = $1", work)).toBe(1);
  });

  it("purges only this vault's buffer: another vault's row and object survive", async () => {
    const fixture = await enrol();
    const { home, browser } = await onSecondVault(fixture);
    const keptKey = await bufferObject(fixture.scope, "b".repeat(64));
    const purgedKey = await bufferObject(vaultScopeForTest(home), "a".repeat(64));

    const deleted = await deleteAsBrowser(api, `/api/dashboard/vaults/${home}`, browser);

    expect(deleted.status, await deleted.clone().text()).toBe(204);
    const storage = await testObjectStorage();
    expect(await storage.exists(purgedKey)).toBe(false);
    expect(await storage.exists(keptKey)).toBe(true);
    expect(await count("select count(*) as n from buffer_objects where vault_id = $1", fixture.scope.vaultId)).toBe(1);
  });
});
