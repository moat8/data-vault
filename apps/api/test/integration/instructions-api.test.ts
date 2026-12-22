import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, anObject } from "../support/enumeration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

describeIntegration("bounded complete Device instruction reads", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });
  afterEach(() => api.resetRegistrationLimit());
  afterAll(async () => { await api.close(); await google.close(); });

  it("keeps pending synthetic README-only Connections out of the instruction snapshot", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
    for (const legacy of [
      { sourceType: "slack", providerAccountId: "T-LEGACY", kind: "slackWorkspace", sourceObjectId: "T-LEGACY", path: "slack/Workspace__T-LEGACY/README__T-LEGACY.md" },
      { sourceType: "telegram", providerAccountId: "7000000001", kind: "telegramBot", sourceObjectId: "7000000001", path: "telegram/archive_bot__7000000001/README__7000000001.md" },
      { sourceType: "postgres", providerAccountId: "legacy-db", kind: "postgresReadme", sourceObjectId: "README", path: "postgres/legacy-db/README.md" },
    ]) {
      const connectionId = await aConnection(schema, fixture.scope, legacy);
      await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, aCompletedFullEnumeration(connectionId, [anObject(legacy)]));
    }
    const response = await fixture.client.get("/api/device/instructions");
    expect(response.status).toBe(200);
    const snapshot = await response.json() as { files: { path: string; content: string }[] };
    expect(snapshot.files.map((file) => file.path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(snapshot.files[0]!.content).not.toContain("T-LEGACY");
    expect(snapshot.files[0]!.content).not.toContain("archive_bot");
    expect(snapshot.files[0]!.content).not.toContain("legacy-db");
    // Pending documentation remains in the data protocol until a complete catalog replaces it.
    const manifest = await fixture.client.get("/api/device/manifest");
    expect(manifest.status).toBe(200);
    expect((await manifest.json() as { items: unknown[] }).items).toHaveLength(3);
  });

  it("keeps provider README documents and PostgreSQL relation summaries visible", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
    const slackId = await aConnection(schema, fixture.scope, { sourceType: "slack", providerAccountId: "T-REAL" });
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, aCompletedFullEnumeration(slackId, [
      anObject({ sourceType: "slack", sourceObjectId: "T-REAL", kind: "slackWorkspace", path: "slack/legacy/README__T-REAL.md" }),
      anObject({ sourceType: "slack", sourceObjectId: "T-REAL", kind: "uploaded_file", path: "slack/provider-documents/README.md" }),
    ]));
    const postgresId = await aConnection(schema, fixture.scope, { sourceType: "postgres", providerAccountId: "relation-db" });
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, aCompletedFullEnumeration(postgresId, [
      anObject({ sourceType: "postgres", sourceObjectId: "public.README", kind: "postgresSummary", path: "postgres/relation-db/public.README.md" }),
    ]));
    const response = await fixture.client.get("/api/device/instructions");
    expect(response.status).toBe(200);
    const snapshot = await response.json() as { files: { path: string; content: string }[] };
    expect(snapshot.files.map((file) => file.path)).toEqual(["AGENTS.md", "CLAUDE.md", "postgres/AGENTS.md", "postgres/CLAUDE.md", "slack/AGENTS.md", "slack/CLAUDE.md"]);
    const root = snapshot.files.find((file) => file.path === "AGENTS.md")!.content;
    expect(root).toContain("slack/provider-documents/");
    expect(root).toContain("postgres/relation-db/");
    expect(root).not.toContain("slack/legacy/");
  });

  it("limits metadata within Device scope and isolates instruction overflow from pulse demand", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
    // Bulk boundary fixture: enough older Connections to exceed the complete-snapshot ceiling.
    await schema.query(`insert into connections (id, vault_id, source_type, account_label, config, state)
      select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, $1, 'gmail', 'older', '{}'::jsonb, 'disconnected'
      from generate_series(1, 1025) i`, [fixture.scope.vaultId]);
    const connectionId = await aConnection(schema, fixture.scope, { sourceType: "gmail", providerAccountId: "last@example.com" });
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope, aCompletedFullEnumeration(connectionId, [
      anObject({ sourceType: "gmail", kind: "email_thread", sourceObjectId: "thread", path: "gmail/last@example.com/2026/10/Visible__thread.md" }),
    ]));
    expect((await fixture.client.get("/api/device/instructions")).status).toBe(500);
    const pulse = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(pulse.status).toBe(200);
    expect(await pulse.json()).toMatchObject({ status: "behind", refresh: { state: "queued" } });
    const again = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(await again.json()).not.toHaveProperty("instructions_version");

    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
      device_name: "restricted instructions", sources: [connectionId],
    });
    expect(minted.status).toBe(201);
    const { code } = await minted.json() as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device_name: "restricted instructions" }),
    });
    expect(redeemed.status).toBe(200);
    const { access_token } = await redeemed.json() as { access_token: string };
    const snapshot = await fetch(`${api.baseUrl}/api/device/instructions`, { headers: {
      authorization: `Bearer ${access_token}`, "x-moat8-client-version": "9.9.9",
    } });
    expect(snapshot.status).toBe(200);
    const body = await snapshot.json() as { files: { path: string; content: string }[] };
    expect(body.files.find((file) => file.path === "AGENTS.md")?.content).toContain("gmail/last%40example.com/");
    expect(body.files.map((file) => file.path)).toEqual(["AGENTS.md", "CLAUDE.md", "gmail/AGENTS.md", "gmail/CLAUDE.md"]);
  });
});
