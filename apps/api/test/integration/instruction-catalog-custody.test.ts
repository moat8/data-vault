import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { InstructionCatalogStore } from "../../src/modules/connections/instruction-catalog.store.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { ALL_CONNECTIONS } from "../../src/platform/db/scope/connection-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, episodeOf, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, aCompletedPartialEnumeration, aFailedEnumeration } from "../support/enumeration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

describeIntegration("durable guide catalog custody", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });
  afterEach(() => api.resetRegistrationLimit());
  afterAll(async () => { await api?.close(); await google?.close(); });
  const account = async () => {
    const id = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
  };

  it("lands a sealed catalog and its stable revision under the owning Connection", async () => {
    const { scope } = await account();
    const connectionId = await aConnection(schema, scope);
    const store = api.app.get(InstructionCatalogStore);
    const catalog = { channels: [{ id: "C1", name: "general" }], directory: "workspace" };
    const sealed = await store.seal(connectionId, catalog);
    expect(Buffer.from(sealed.sealed).includes(Buffer.from("general"))).toBe(false);
    expect((await store.seal(connectionId, { directory: "workspace", channels: catalog.channels })).revision).toBe(sealed.revision);
    await reconcileLive(api.app.get(ReconciliationService), schema, scope,
      aCompletedFullEnumeration(connectionId, []), { cursor: undefined, at: new Date(), catalog: sealed });
    expect(await store.open(scope, connectionId)).toEqual(catalog);
    expect((await new ConnectionsRepository(schema.db).instructionInputs(scope, ALL_CONNECTIONS))[0]?.catalogRevision).toBe(sealed.revision);
    expect(await store.open((await account()).scope, connectionId)).toBeUndefined();
  });

  it("retains the previous catalog after failure or addressed repair and accepts authoritative empty", async () => {
    const { scope } = await account();
    const connectionId = await aConnection(schema, scope);
    const store = api.app.get(InstructionCatalogStore);
    const reconciliation = api.app.get(ReconciliationService);
    const catalog = { channels: [{ id: "C1", name: "general" }] };
    const saved = await store.seal(connectionId, catalog);
    await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, []),
      { cursor: undefined, at: new Date(), catalog: saved });
    const empty = await store.seal(connectionId, { channels: [] });
    await reconcileLive(reconciliation, schema, scope, aFailedEnumeration(connectionId, []),
      { cursor: undefined, at: new Date(), catalog: empty });
    expect(await store.open(scope, connectionId)).toEqual(catalog);
    await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(connectionId, "addressed-object", []),
      { cursor: undefined, at: new Date(), catalog: empty });
    expect(await store.open(scope, connectionId)).toEqual(catalog);
    await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(connectionId, "incremental", []),
      { cursor: undefined, at: new Date(), catalog: empty });
    expect(await store.open(scope, connectionId)).toEqual({ channels: [] });
  });

  it("disconnect removes catalog custody and an obsolete attachment episode cannot repopulate it", async () => {
    const { scope } = await account();
    const connectionId = await aConnection(schema, scope, { providerAccountId: "workspace" });
    const episode = await episodeOf(schema, connectionId);
    const store = api.app.get(InstructionCatalogStore);
    const reconciliation = api.app.get(ReconciliationService);
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const catalog = await store.seal(connectionId, { channels: [{ id: "C1", name: "general" }] });
    await reconciliation.reconcile(scope, aCompletedFullEnumeration(connectionId, []), episode,
      { cursor: undefined, at: new Date(), catalog });
    await lifecycle.disconnect(scope, connectionId);
    expect(await store.open(scope, connectionId)).toBeUndefined();
    expect((await new ConnectionsRepository(schema.db).instructionInputs(scope, ALL_CONNECTIONS))[0]?.catalogRevision).toBeNull();
    await lifecycle.beginReconnect(scope, connectionId);
    await lifecycle.reconnect(scope, connectionId, {
      providerAccountId: "workspace", credentialOwnerId: null, accountName: null, nameEntersPath: false,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "replacement-token" }) },
    });
    const obsolete = await reconciliation.reconcile(scope, aCompletedFullEnumeration(connectionId, []), episode,
      { cursor: undefined, at: new Date(), catalog });
    expect(obsolete.refusal).toBe("connection-is-no-longer-live");
    expect(await store.open(scope, connectionId)).toBeUndefined();
  });
});
