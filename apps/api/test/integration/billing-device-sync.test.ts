import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createMoat8V1Backend, SyncSupervisor, type LocalVault } from "@moat8/client-core";
import { AccountPlanService } from "../../src/modules/billing/access.service.js";
import { accountSubscriptions } from "../../src/modules/billing/billing.table.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

describeIntegration("Free through the real Device API and client sync engine", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle; let api: TestApi; let folder: string; let samples: string;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    samples = await mkdtemp(join(tmpdir(), "moat8-free-samples-"));
    folder = await mkdtemp(join(tmpdir(), "moat8-free-device-"));
    await writeFile(join(samples, "preserved.md"), "already delivered");
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: { BILLING_ENABLED: "true",
      DEVICE_MIN_CLIENT_VERSION: "9.9.9", BILLING_ENFORCEMENT_ENABLED: "true", FIXTURE_SOURCE_ENABLED: "true",
    }});
  });
  afterAll(async () => {
    vi.useRealTimers(); await api?.close(); await google?.close();
    if (folder) await rm(folder, {recursive: true, force: true});
    if (samples) await rm(samples, {recursive: true, force: true});
  });

  it("enrolls on Free and keeps Pulse, Manifest, instructions, Prepare and available downloads after Pro expires", async () => {
    const fixture = await createTestAccount({api, google, schema, identity: {sub: "free-device-owner", email: "free-device@example.com"}});
    const plans = api.app.get(AccountPlanService);
    expect((await plans.summary(fixture.accountId)).plan).toBe("free");
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const connection = await lifecycle.beginConnect(fixture.scope, {sourceType: FIXTURE_SOURCE_TYPE, typedName: "samples", config: {directory: samples}});
    await lifecycle.completeConnect(fixture.scope, connection.id, {
      providerAccountId: samples, accountName: null, nameEntersPath: false, credentialOwnerId: null,
      credential: {kind: "apiKey", secret: JSON.stringify({accessToken: "fixture"})},
    });
    await api.app.get(RefreshService).readConnection(fixture.scope, connection.id, new Date(), {afterConnect: true});
    const deadline = new Date(Date.now() + 60_000);
    await schema.db.insert(accountSubscriptions).values({id: newUuidV7(), accountId: fixture.accountId, startsAt: new Date(), expiresAt: deadline, indefinite: false, operationId: newUuidV7()});
    expect((await plans.summary(fixture.accountId)).plan).toBe("pro");
    vi.useFakeTimers({toFake: ["Date"]}); vi.setSystemTime(deadline);
    expect((await plans.summary(fixture.accountId)).plan).toBe("free");
    for (const response of [
      await fixture.client.post("/api/device/pulse", {manifest_version: null}),
      await fixture.client.get("/api/device/manifest"),
      await fixture.client.get("/api/device/instructions"),
    ]) expect(response.status).toBe(200);
    const backend = createMoat8V1Backend({baseUrl: api.baseUrl}).connect({baseUrl: api.baseUrl, token: fixture.accessToken, vaultId: fixture.scope.vaultId, client: {id: "free-loop", name: "fixture", version: "9.9.9", platform: "test", kind: "cli"}});
    const manifest = await backend.fetchManifest({});
    expect(manifest.items).toHaveLength(1);
    const path = manifest.items[0]!.path;
    expect((await fixture.client.post("/api/device/prepare", {paths: [path]})).status).toBe(200);
    expect((await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`)).status).toBe(200);
    const vault: LocalVault = {label: "Free", vaultId: fixture.scope.vaultId, path: folder};
    const supervisor = new SyncSupervisor();
    supervisor.add({ backend, vault });
    try { expect((await supervisor.syncNow())[0]).toMatchObject({ error: null, skipped: false }); }
    finally { await supervisor.stop(); }
    expect(await readFile(join(folder, path), "utf8")).toContain("already delivered");
    expect((await fixture.client.get("/api/device/manifest", {headers: {"x-moat8-client-version": "9.9.8"}})).status).toBe(426);
    expect((await fetch(`${api.baseUrl}/api/device/manifest`, {headers: {authorization: "Bearer wrong", "x-moat8-client-version": "9.9.9"}})).status).toBe(401);
  });
});
