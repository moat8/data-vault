import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviveConnection } from "../../src/main.revive.js";
import { seedFixtureConnection } from "../../src/main.seed.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { mintVaultScopeForSeed } from "../../src/platform/db/scope/vault-scope.seed.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **`main.revive.ts`**  — the operator's way back for a
 * Connection stuck `needs_reconnect`.
 *
 * The Fixture Source is what this file uses to get a Connection with a real credential attached
 * cheaply: its `providerAccount` names the directory without a network call [`fixture-source.ts`], so
 * the stored-token probe this script runs always finds it alive — exactly the branch this test is
 * about. The renewal branch (a dead stored token, `CredentialRenewal.renew`) needs an
 * `oauth2-refresh` Source and a fake token endpoint; `credential-renewal.ts`'s own suite already
 * exercises `renew()` directly; the piece that is new here is everything around it — the door 5
 * scope, the unscoped Vault lookup, and the state flip — so this proves those.
 */
const FIXTURE_DIRECTORY = join(tmpdir(), "moat8-revive-test");

describeIntegration("the revive CLI", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let lifecycle: ConnectionLifecycleService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { FIXTURE_SOURCE_ENABLED: "true" } });
    lifecycle = api.app.get(ConnectionLifecycleService);
  }, 60_000);

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  it("refuses a Connection that is not needs_reconnect", async () => {
    const fixture = await enrol();
    const directory = await mkdtemp(join(tmpdir(), "moat8-revive-test-"));
    const scope = mintVaultScopeForSeed({ vaultId: fixture.scope.vaultId, reason: "revive-test" });
    const seeded = await seedFixtureConnection(lifecycle, scope, { directory });

    const outcome = await reviveConnection(api.app, seeded.connectionId);

    expect(outcome.revived).toBe(false);
    expect(outcome.message).toContain("is active, not needs_reconnect");
  });

  it("reports no such connection for an id nothing owns", async () => {
    const outcome = await reviveConnection(api.app, newUuidV7());

    expect(outcome.revived).toBe(false);
    expect(outcome.message).toContain("no connection");
  });

  it("marks a needs_reconnect Connection active when the stored token still works", async () => {
    const fixture = await enrol();

    const connectionId = await aConnection(schema, fixture.scope, {
      sourceType: FIXTURE_SOURCE_TYPE,
      providerAccountId: FIXTURE_DIRECTORY,
      config: { directory: FIXTURE_DIRECTORY },
      state: "needs_reconnect",
    });
    await api.app
      .get(CredentialStore)
      .attach(fixture.scope, connectionId, { kind: "apiKey", secret: JSON.stringify({ accessToken: "still-good" }) });

    const outcome = await reviveConnection(api.app, connectionId);

    expect(outcome.revived).toBe(true);
    expect(outcome.message).toContain("still works; marked active");
    expect((await lifecycle.find(fixture.scope, connectionId))?.state).toBe("active");
  });

  it.each([true, false])("operator revive respects the effective tariff pause with enforcement=%s", async enabled => {
    const fixture = await enrol();
    const id = await aConnection(schema, fixture.scope, {sourceType: FIXTURE_SOURCE_TYPE, providerAccountId: FIXTURE_DIRECTORY, config: {directory: FIXTURE_DIRECTORY}, state: "needs_reconnect"});
    await api.app.get(CredentialStore).attach(fixture.scope, id, {kind: "apiKey", secret: JSON.stringify({accessToken: "still-good"})});
    await schema.query("update connections set tariff_paused=true where id=$1", [id]);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: enabled});
    const outcome = await reviveConnection(api.app, id);
    expect(outcome.revived).toBe(!enabled);
    expect((await lifecycle.find(fixture.scope, id))?.state).toBe(enabled ? "needs_reconnect" : "active");
    expect((await schema.query("select tariff_paused from connections where id=$1", [id])).rows).toEqual([{tariff_paused: true}]);
  });

  /**
   * **The empty-access-token shape a probe-refused renewal now persists on purpose**
   * [`credential-renewal.ts` rule 4: `{ accessToken: "", refreshToken: <rotated> }`, `expiresAt` the
   * epoch]. `accessTokenOf` throws `UnusableCredential` on it before the probe ever runs; this proves
   * `reviveConnection` treats that as *dead* and attempts a renewal rather than reporting *could not
   * tell*.
   *
   * It stops short of proving the renewal's own POST succeeds — the Fixture's `apiKey` `AuthKind` has
   * no renewal built at all [`auth-kind.ts`], so the attempt fails generically before reaching a
   * token endpoint. Proving the POST itself needs an `oauth2-refresh` Source and a fake token
   * endpoint, which is `credential-renewal.test.ts`'s own weight to carry — that suite already covers
   * the persisted shape this test starts from (`"the probe refusing the token a renewal just minted
   * ends it"`) and rule 3's comparison of stored against refused access tokens; what is new here is
   * only the routing decision in this file, which the distinct message below is enough to tell apart
   * from the old (wrong) *could not tell whether the stored token works* outcome.
   */
  it("treats an empty stored access token as dead and attempts a renewal rather than giving up", async () => {
    const fixture = await enrol();

    const connectionId = await aConnection(schema, fixture.scope, {
      sourceType: FIXTURE_SOURCE_TYPE,
      providerAccountId: FIXTURE_DIRECTORY,
      config: { directory: FIXTURE_DIRECTORY },
      state: "needs_reconnect",
    });
    await api.app.get(CredentialStore).attach(fixture.scope, connectionId, {
      kind: "apiKey",
      secret: JSON.stringify({ accessToken: "", refreshToken: "rotated-but-unspendable" }),
      expiresAt: new Date(0),
    });

    const outcome = await reviveConnection(api.app, connectionId);

    expect(outcome.revived).toBe(false);
    expect(outcome.message).toContain("could not tell whether renewing would help");
    expect(outcome.message).not.toContain("could not tell whether the stored token works");
  });
});
