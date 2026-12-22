import { connectWithTokenResponseSchema } from "@moat8/contract";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { SourceWorkBlocked } from "../../src/modules/billing/source-work-policy.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { GMAIL_SOURCE_TYPE } from "../../src/modules/ingestion/sources/gmail/config.js";
import { FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { REFRESH_QUEUE } from "../../src/platform/queue/queue-names.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { FIXTURE_CLIENT_VERSION, type TestAccountFixture, addVault, createTestAccount } from "../support/account-fixture.js";
import { aConnection, ensureConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { refreshJobsFor } from "../support/queue.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, anObject, contentHashOf } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import {
  type BrowserCredentials,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  TEST_PUBLIC_ORIGIN,
  type TestApi,
  bootApi,
  postAsBrowser,
  putAsBrowser,
  sessionVaultOf,
} from "../support/sign-in.js";

/**
 * **Two Vaults of one Account stay apart**. A Device of one Vault
 * sees none of the other's files, a read queued for one lands in it wherever the Session has gone
 * since, and the three rules that ride on *Account* rather than *Vault* — one Telegram bot, three
 * Connections on Free, the limit block — are asserted as they are today, not as anyone wishes them.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const MAILBOX = "person@example.test";

describeIntegration("two Vaults of one Account", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;
  let sampleDirectory: string;
  let nextBotId = 7_000_000_900;

  beforeAll(async () => {
    sampleDirectory = await mkdtemp(join(tmpdir(), "moat8-isolation-samples-"));
    await writeFile(join(sampleDirectory, "roof.md"), "the roof is fine", "utf8");
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { BILLING_ENABLED: "true", FIXTURE_SOURCE_ENABLED: "true" },
    });
    api.app
      .get(SourceRegistry)
      .register({ ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined });
  }, 60_000);

  afterEach(() => {
    telegram.resetCalls();
    Object.assign(api.app.get(ConfigService).config, { billingEnforcementEnabled: false });
  });

  afterAll(async () => {
    await api?.close();
    await telegram?.close();
    await google?.close();
    await rm(sampleDirectory, { recursive: true, force: true });
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  /** Moves the Session by the real route; the tab then names the new Vault, as the SPA's would. */
  const switchTo = async (credentials: BrowserCredentials, vaultId: string): Promise<BrowserCredentials> => {
    const response = await putAsBrowser(api, "/api/dashboard/vaults/current", credentials, { vault_id: vaultId });
    expect(response.status, await response.clone().text()).toBe(204);
    return { ...credentials, vault: vaultId };
  };

  /** A second Vault for the fixture's Account, and the tab showing it. */
  const secondVault = async (fixture: TestAccountFixture, name = "Home") => {
    const vaultId = await addVault(schema, fixture.accountId, name);
    return { vaultId, scope: vaultScopeForTest(vaultId), tab: await switchTo(fixture.browser, vaultId) };
  };

  /** A Device enrolled into the Vault the tab shows. */
  const deviceOf = async (tab: BrowserCredentials): Promise<string> => {
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", tab, { device_name: "a device", sources: "all" });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: ((await minted.json()) as { code: string }).code, device_name: "a device" }),
    });
    expect(redeemed.status).toBe(200);
    return ((await redeemed.json()) as { access_token: string }).access_token;
  };

  const asDevice = (token: string, path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${api.baseUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, "x-moat8-client-version": FIXTURE_CLIENT_VERSION, "content-type": "application/json" },
    });

  const manifestPaths = async (token: string): Promise<string[]> => {
    const response = await asDevice(token, "/api/device/manifest");
    expect(response.status).toBe(200);
    return ((await response.json()) as { items: { path: string }[] }).items.map((item) => item.path).sort();
  };

  const download = (token: string, path: string) => asDevice(token, `/api/device/files/download?path=${encodeURIComponent(path)}`);

  const prepare = async (token: string, path: string): Promise<string> => {
    const response = await asDevice(token, "/api/device/prepare", { method: "POST", body: JSON.stringify({ paths: [path] }) });
    expect(response.status).toBe(200);
    return ((await response.json()) as { results: { outcome: string }[] }).results[0]!.outcome;
  };

  /** Files as a read would have left them: one Connection, the same provider account in both Vaults. */
  const seed = async (scope: TestAccountFixture["scope"], files: Record<string, string>): Promise<void> => {
    const connectionId = await ensureConnection(schema, scope, newUuidV7());
    await schema.query("update connections set provider_account_id = $2 where id = $1", [connectionId, MAILBOX]);
    const objects = Object.entries(files).map(([path, body]) => anObject({ sourceObjectId: path, path, body }));
    const outcome = await reconcileLive(
      api.app.get(ReconciliationService),
      schema,
      scope,
      aCompletedFullEnumeration(connectionId, objects),
    );
    if (!outcome.reconciled) throw new Error(`the fixture's enumeration was refused: ${outcome.refusal}`);
    for (const body of Object.values(files)) {
      await api.app.get(DeliveryBufferService).store(scope, contentHashOf(body), new TextEncoder().encode(body));
    }
  };

  it("the same provider account and paths in two vaults stay apart", async () => {
    const fixture = await enrol();
    const second = await secondVault(fixture);
    const inB = await deviceOf(second.tab);
    await seed(fixture.scope, { "shared.md": "shared as A has it", "a-only.md": "only A" });
    await seed(second.scope, { "shared.md": "shared as B has it", "b-only.md": "only B" });

    expect(await manifestPaths(fixture.accessToken)).toEqual(["a-only.md", "shared.md"]);
    expect(await manifestPaths(inB)).toEqual(["b-only.md", "shared.md"]);
    expect(await (await download(fixture.accessToken, "shared.md")).text()).toBe("shared as A has it");
    expect(await (await download(inB, "shared.md")).text()).toBe("shared as B has it");
  });

  it("a device of A cannot read, download or prepare B's files", async () => {
    const fixture = await enrol();
    const stranger = await enrol();
    const second = await secondVault(fixture);
    await seed(second.scope, { "b-only.md": "only B" });

    // What a Device of another Account is told about a path it has no file at is the answer, whole.
    const download404 = (await download(stranger.accessToken, "b-only.md")).status;
    expect(download404).toBe(404);
    expect(await manifestPaths(fixture.accessToken)).toEqual([]);
    expect((await download(fixture.accessToken, "b-only.md")).status).toBe(download404);
    expect(await prepare(fixture.accessToken, "b-only.md")).toBe(await prepare(stranger.accessToken, "b-only.md"));
    expect(await prepare(fixture.accessToken, "b-only.md")).toBe("gone");
  });

  it("a read queued for A lands in A after the session switched to B", async () => {
    const fixture = await enrol();
    const vaultB = await addVault(schema, fixture.accountId, "Home");
    const inB = await deviceOf(await switchTo(fixture.browser, vaultB));
    const tabA = await switchTo({ ...fixture.browser, vault: vaultB }, fixture.scope.vaultId);
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(fixture.scope, {
      sourceType: FIXTURE_SOURCE_TYPE,
      typedName: "local samples",
      config: { directory: sampleDirectory },
    });
    await lifecycle.completeConnect(fixture.scope, created.id, {
      providerAccountId: sampleDirectory,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "the-fixture-never-sends-this" }) },
    });

    // No worker is running yet, so the job waits in Redis while the Session moves.
    await api.app.get(RefreshQueue).requestRead(fixture.scope, created.id, REFRESH_QUEUE, { afterConnect: true });
    const waiting = await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId);
    expect(waiting.map((job) => job.data)).toMatchObject([{ kind: "connection-read", vaultId: fixture.scope.vaultId, connectionId: created.id }]);
    await switchTo(tabA, vaultB);
    expect(await sessionVaultOf(api, fixture.browser.session!)).toBe(vaultB);

    expect(api.app.get(RefreshConsumer).start()).toBe(true);
    const deadline = Date.now() + 40_000;
    let landed: string[] = [];
    while (landed.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      landed = await manifestPaths(fixture.accessToken);
    }
    expect(landed).toHaveLength(1);
    expect(await manifestPaths(inB)).toEqual([]);
    const { rows } = await schema.query<{ vault_id: string }>("select vault_id from manifest_files");
    expect(rows.map((row) => row.vault_id)).toEqual([fixture.scope.vaultId]);
  }, 90_000);

  const paste = (tab: BrowserCredentials, token: string) =>
    postAsBrowser(api, "/api/dashboard/connections/token", tab, { source_type: TELEGRAM_UNDER_TEST, config: {}, token });

  const aBot = () => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `isolation_${nextBotId}_bot` });
  };

  const connectionsIn = async (vaultId: string): Promise<number> =>
    Number((await schema.query<{ n: string }>("select count(*)::text n from connections where vault_id = $1", [vaultId])).rows[0]!.n);

  it("the same Telegram bot in the second vault of one account is refused", async () => {
    const fixture = await enrol();
    const bot = aBot();
    const first = await paste(fixture.browser, bot.token);
    expect(first.status, await first.clone().text()).toBe(201);
    const second = await secondVault(fixture);
    telegram.resetCalls();

    const again = await paste(second.tab, bot.token);

    expect(again.status).toBe(409);
    expect(((await again.json()) as { details: { reason: string } }).details.reason).toBe("connected_in_another_vault");
    expect(telegram.callsTo("setWebhook")).toEqual([]);
    expect(await connectionsIn(second.vaultId)).toBe(0);
  });

  it("the same Gmail account connects in two vaults as two independent connections", async () => {
    const fixture = await enrol();
    const second = await secondVault(fixture);
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const connect = async (scope: TestAccountFixture["scope"]): Promise<string> => {
      const created = await lifecycle.beginConnect(scope, { sourceType: GMAIL_SOURCE_TYPE, typedName: MAILBOX, config: {} });
      await lifecycle.completeConnect(scope, created.id, {
        providerAccountId: MAILBOX,
        accountName: MAILBOX,
        nameEntersPath: false,
        credentialOwnerId: MAILBOX,
        credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "unused" }) },
      });
      return created.id;
    };

    const inA = await connect(fixture.scope);
    const inB = await connect(second.scope);

    expect(inA).not.toBe(inB);
    const { rows } = await schema.query<{ id: string; vault_id: string; state: string }>(
      "select id, vault_id, state from connections where provider_account_id = $1 and account_label = $1 order by vault_id",
      [MAILBOX],
    );
    expect(rows.map((row) => [row.id, row.vault_id, row.state]).sort()).toEqual(
      [
        [inA, fixture.scope.vaultId, "active"],
        [inB, second.vaultId, "active"],
      ].sort(),
    );
  });

  it("free plan counts connections across every vault", async () => {
    const fixture = await enrol();
    const second = await secondVault(fixture);
    Object.assign(api.app.get(ConfigService).config, { billingEnforcementEnabled: true });
    for (let i = 0; i < 3; i += 1) await aConnection(schema, fixture.scope);

    const fourth = await paste(second.tab, aBot().token);

    expect(fourth.status).toBe(409);
    expect(await fourth.json()).toMatchObject({ error: "connection_limit_reached", details: { connection_usage: 3 } });
    expect(await connectionsIn(second.vaultId)).toBe(0);
  });

  it("the vault limit block stops every vault of an over-limit account", async () => {
    const fixture = await enrol();
    const second = await secondVault(fixture);
    const created = await paste(second.tab, aBot().token);
    expect(created.status).toBe(201);
    const inB = connectWithTokenResponseSchema.parse(await created.json()).connection_id;
    const inA = await aConnection(schema, fixture.scope);
    for (let i = 0; i < 3; i += 1) await aConnection(schema, fixture.scope);
    Object.assign(api.app.get(ConfigService).config, { billingEnforcementEnabled: true });

    const refresh = api.app.get(RefreshService);

    await expect(refresh.readConnection(second.scope, inB, new Date())).rejects.toBeInstanceOf(SourceWorkBlocked);
    await expect(refresh.readConnection(fixture.scope, inA, new Date())).rejects.toBeInstanceOf(SourceWorkBlocked);
  });
});
