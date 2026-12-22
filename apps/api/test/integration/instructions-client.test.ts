import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, Server } from "node:http";
import { type ClientInfo, type LocalVault, claimLocalVault, createMoat8V1Backend, loadState, runPulseLoop } from "@moat8/client-core";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { ibkrVaultPath } from "../../src/modules/ingestion/sources/ibkr/paths.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { aCompletedFullEnumeration, anObject, anUnretrievableObject, contentHashOf } from "../support/enumeration.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

describeIntegration("Device instructions through the shipped HTTP adapter and pulse loop", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  const paths: string[] = [];
  const client: ClientInfo = { id: newUuidV7(), name: "instructions client", version: "9.9.9", platform: "test", kind: "cli" };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url,
      env: { SHOPIFY_SOURCE_ENABLED: "true", IBKR_SOURCE_ENABLED: "true" } });
  });
  afterEach(async () => {
    api.resetRegistrationLimit();
    await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });
  afterAll(async () => {
    await api.close();
    await google.close();
  });

  async function enrol(): Promise<TestAccountFixture> {
    const id = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
  }

  async function localVault(fixture: TestAccountFixture): Promise<LocalVault> {
    const path = await mkdtemp(join(tmpdir(), "moat8-instructions-"));
    paths.push(path);
    claimLocalVault(path, { vaultId: fixture.scope.vaultId, installId: client.id, clientKind: "cli" });
    return { vaultId: fixture.scope.vaultId, label: "instructions", path };
  }

  async function tick(fixture: TestAccountFixture, vault: LocalVault, token = fixture.accessToken): Promise<void> {
    const backend = createMoat8V1Backend({ baseUrl: api.baseUrl, maxRetries: 0 }).connect({
      baseUrl: api.baseUrl, token, vaultId: fixture.scope.vaultId, client,
    });
    const abort = new AbortController();
    await runPulseLoop(backend, vault, {
      signal: abort.signal,
      clock: { now: () => Date.now(), sleep: async () => { abort.abort(); } },
      sync: { attempts: 1 },
    });
  }

  it("delivers ordinary root instruction files to an empty Local Vault without counting them as provider data", async () => {
    const fixture = await enrol();
    const vault = await localVault(fixture);

    await tick(fixture, vault);

    expect(await readFile(join(vault.path, "AGENTS.md"), "utf8")).toContain("Local Vault");
    expect(await readFile(join(vault.path, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect((await lstat(join(vault.path, "CLAUDE.md"))).isFile()).toBe(true);
    const state = await loadState(vault.path);
    expect(state.files).toEqual({});
    expect(state.deliveryReport?.listed).toBe(0);
    const browser = await fetch(`${api.baseUrl}/api/device/instructions`, {
      headers: { cookie: `session=${fixture.browser.session}` },
    });
    expect(browser.status).toBe(403);
  });

  it("shares one Gmail pair across three visible mailboxes, excluding filtered and ungranted Connections before download", async () => {
    const fixture = await enrol();
    const vault = await localVault(fixture);
    const reconciliation = api.app.get(ReconciliationService);
    const buffer = api.app.get(DeliveryBufferService);
    const mailboxes = ["one@example.com", "two@example.com", "three@example.com", "filtered@example.com", "ungranted@example.com", "undownloadable@example.com"];
    const ids: string[] = [];
    const dataPaths: string[] = [];
    for (const [index, mailbox] of mailboxes.entries()) {
      const connectionId = await aConnection(schema, fixture.scope, { sourceType: "gmail", accountLabel: mailbox, providerAccountId: mailbox });
      ids.push(connectionId);
      const path = `gmail/${mailbox}/2026/10/Invoice__thread${index}.md`;
      dataPaths.push(path);
      const object = index === 5
        ? anUnretrievableObject({ sourceType: "gmail", kind: "email_thread", sourceObjectId: `thread${index}`, path })
        : anObject({ sourceType: "gmail", kind: "email_thread", sourceObjectId: `thread${index}`, path, body: `message ${index}` });
      expect((await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(connectionId, [object]))).reconciled).toBe(true);
      // Third mailbox is listed but has no bytes in the Delivery Buffer yet.
      if (index < 2) await buffer.store(fixture.scope, contentHashOf(`message ${index}`), new TextEncoder().encode(`message ${index}`));
    }
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
      device_name: "filtered instructions client", sources: ids.filter((_, index) => index !== 4),
      file_filters: { [ids[3]!]: { include: ["Receipt"] } },
    });
    expect(minted.status).toBe(201);
    const { code } = await minted.json() as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, device_name: "filtered instructions client" }),
    });
    expect(redeemed.status).toBe(200);
    const { access_token: token } = await redeemed.json() as { access_token: string };
    const requests: string[] = [];
    const record = (request: IncomingMessage): void => { requests.push(request.url ?? ""); };
    const server = api.app.getHttpServer() as Server;
    server.on("request", record);
    try {
      await tick(fixture, vault, token);
      const root = await readFile(join(vault.path, "AGENTS.md"), "utf8");
      for (const mailbox of mailboxes.slice(0, 3)) expect(root).toContain(`gmail/${mailbox.replace("@", "%40")}/`);
      for (const mailbox of mailboxes.slice(3)) expect(root).not.toContain(mailbox);
      expect(root).toContain("gmail/AGENTS.md");
      expect(await readFile(join(vault.path, "gmail/CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
      expect(await lstat(join(vault.path, "gmail/one@example.com/AGENTS.md")).catch(() => null)).toBeNull();
      expect(await lstat(join(vault.path, dataPaths[2]!)).catch(() => null)).toBeNull();
      expect((await loadState(vault.path)).deliveryReport).toMatchObject({ listed: 3, written: 2, missing: 1 });
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(1);

      await rm(join(vault.path, "AGENTS.md"));
      await writeFile(join(vault.path, "gmail/CLAUDE.md"), "local edit");
      await tick(fixture, vault, token);
      expect(await readFile(join(vault.path, "AGENTS.md"), "utf8")).toBe(root);
      expect(await readFile(join(vault.path, "gmail/CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(1);

      // A normal new thread changes the Manifest while the guide's directory/selector projection stays the same.
      const newPath = "gmail/one@example.com/2026/10/New__thread-new.md";
      expect((await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(ids[0]!, [
        anObject({ sourceType: "gmail", kind: "email_thread", sourceObjectId: "thread0", path: dataPaths[0]!, body: "message 0" }),
        anObject({ sourceType: "gmail", kind: "email_thread", sourceObjectId: "thread-new", path: newPath, body: "new message" }),
      ]))).reconciled).toBe(true);
      await buffer.store(fixture.scope, contentHashOf("new message"), new TextEncoder().encode("new message"));
      await tick(fixture, vault, token);
      expect(await readFile(join(vault.path, newPath), "utf8")).toBe("new message");
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(1);

      expect((await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(ids[2]!, []))).reconciled).toBe(true);
      await tick(fixture, vault, token);
      expect(await readFile(join(vault.path, "AGENTS.md"), "utf8")).not.toContain("three@example.com");
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(2);

      for (const id of ids.slice(0, 2)) {
        expect((await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(id, []))).reconciled).toBe(true);
      }
      await tick(fixture, vault, token);
      expect(await readFile(join(vault.path, "AGENTS.md"), "utf8")).not.toContain("### Gmail");
      expect(await lstat(join(vault.path, "gmail/AGENTS.md")).catch(() => null)).toBeNull();
      expect(await lstat(join(vault.path, "gmail/CLAUDE.md")).catch(() => null)).toBeNull();
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(3);
    } finally {
      server.off("request", record);
    }
  });

  it("delivers every registered layout family together and removes only the Source that disappears", async () => {
    const fixture = await enrol();
    const vault = await localVault(fixture);
    const registry = api.app.get(SourceRegistry);
    const reconciliation = api.app.get(ReconciliationService);
    const nativePaths: Record<string, string> = {
      gmail: "gmail/anna@example.com/2026/10/Mail__thread.md",
      google_drive: "google_drive/anna@example.com/My Drive/Document__file.md",
      google_calendar: "google_calendar/anna@example.com/calendar/2026/10/Series__calendar~event.md",
      slack: "slack/Team__T1/general__C1/days/2026/10/C1_2026-10-09.md",
      telegram: "telegram/bot__123/Team__456/days/2026/10/456_2026-10-09.md",
      fathom: "fathom/123/2026/10/2026-10-09 Meeting__recording-20261009T120000Z.md",
      tldv: "tldv/Meetings__123456789abc/2026/10/2026-10-09 Meeting__0123456789abcdef01234567.md",
      fireflies: "fireflies/Meetings__user1/2026/10/2026-10-09 Meeting__transcript1.md",
      shopify: "shopify/Shop__123/orders/2026/10/2026-10-09 Order 1__order-1.md",
      // Through the path function, never a literal: block C owns the layout.
      ibkr: ibkrVaultPath({
        kind: "positions",
        account: "U1234567",
        accountAlias: null,
        accountCurrency: "USD",
        accountType: "Individual",
        connectionName: "Broker",
        asOf: "20261009",
        positions: [],
      }).segments.join("/"),
      postgres: "postgres/analytics@db.example.com__12345678/public.orders.csv",
      metabase: "metabase/analytics.example.com/questions/Orders__1.csv",
    };
    const connections = new Map<string, string>();
    for (const plugin of registry.list()) {
      const id = await aConnection(schema, fixture.scope, { sourceType: plugin.sourceType, accountLabel: plugin.display.name });
      connections.set(plugin.sourceType, id);
      const path = nativePaths[plugin.sourceType] ?? `${plugin.sourceType}/Anna__account/object/Record__1.md`;
      expect((await reconcileLive(reconciliation, schema, fixture.scope, aCompletedFullEnumeration(id, [
        anObject({ sourceType: plugin.sourceType, sourceObjectId: "1", path, body: "record" }),
      ]))).reconciled).toBe(true);
    }
    await api.app.get(DeliveryBufferService).store(fixture.scope, contentHashOf("record"), new TextEncoder().encode("record"));
    await tick(fixture, vault);

    const response = await fixture.client.get("/api/device/instructions");
    expect(response.status).toBe(200);
    const snapshot = await response.json() as { files: { path: string; content: string }[] };
    expect(registry.list()).toHaveLength(49); // 18 not experimental (Jira, Notion, both Outlooks, Teams, Zoom, Confluence among them), 31 Experimental; Linear is development-only.
    expect(snapshot.files).toHaveLength(98); // 94 at base + ibkr's two + confluence's two; native airtable has no instructions slot
    expect(Object.keys((await loadState(vault.path)).files)).toHaveLength(49);
    const root = await readFile(join(vault.path, "AGENTS.md"), "utf8");
    for (const plugin of registry.list()) {
      // native airtable has no instructions slot at base — out of ibkr scope. By key, so a new Source without one still fails.
      if (plugin.sourceType === "airtable") continue;
      const directory = plugin.instructions!.directory;
      const guide = await readFile(join(vault.path, directory, "AGENTS.md"), "utf8");
      expect(guide).toBe(snapshot.files.find((file) => file.path === `${directory}/AGENTS.md`)?.content);
      expect(root).toContain(`${directory}/AGENTS.md`);
      expect(await readFile(join(vault.path, directory, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
      expect((await lstat(join(vault.path, directory, "CLAUDE.md"))).isFile()).toBe(true);
    }
    const originalManifest = await fixture.client.get("/api/device/manifest");
    const originalBody = await originalManifest.json();
    await fixture.client.get("/api/device/instructions");
    expect(await (await fixture.client.get("/api/device/manifest")).json()).toEqual(originalBody);

    expect((await reconcileLive(reconciliation, schema, fixture.scope,
      aCompletedFullEnumeration(connections.get("google_calendar")!, []))).reconciled).toBe(true);
    await tick(fixture, vault);
    expect(await lstat(join(vault.path, "google_calendar/AGENTS.md")).catch(() => null)).toBeNull();
    expect(await lstat(join(vault.path, "google_calendar/CLAUDE.md")).catch(() => null)).toBeNull();
    expect(await readFile(join(vault.path, "slack/AGENTS.md"), "utf8")).toContain("Slack");
    expect(await readFile(join(vault.path, "slab/AGENTS.md"), "utf8")).toContain("Experimental: not verified with live customer data");
  });
});
