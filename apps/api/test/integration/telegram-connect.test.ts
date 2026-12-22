import { createHash } from "node:crypto";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { HousekeepingService } from "../../src/modules/housekeeping/housekeeping.service.js";
import { PENDING_PUSH_REGISTRATIONS } from "../../src/modules/housekeeping/housekeeping.jobs.js";
import { AbandonedFlowsService } from "../../src/modules/connections/abandoned-flows.service.js";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ApiError } from "../../src/platform/http/api-error.js";
import { catalogResponseSchema, connectWithTokenResponseSchema, dashboardConnectionsResponseSchema, webhookTakeoverDetailsSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { ALLOW_GROUPS_OFF } from "../../src/modules/ingestion/sources/telegram/errors.js";
import { TELEGRAM_INSTALL } from "../../src/modules/ingestion/sources/telegram/install.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Paste a bot token, and the bot is connected**.
 *
 * The real server on the real infrastructure, with an HTTPS public origin (`TEST_PUBLIC_ORIGIN`), and
 * the Telegram plugin registered against `support/fake-telegram.ts` under a test source type — the
 * shipped plugin is already registered under `telegram` by `SourceCatalog`, pointed at the real Bot
 * API, and a second registration under one key is refused. The test acts only as the Owner's browser
 * (the Dashboard API) and as Telegram (the fake's answers and its call log). **Read the fake's header
 * before reading a green run as evidence about Telegram**.
 *
 * What every refusal here is held to is the spec's sentence: **it writes nothing here and sets
 * nothing at Telegram** — no Connection, Credential, push-endpoint or bot row, and no `setWebhook`.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const TELEGRAM_WEBHOOK_URL = `${TEST_PUBLIC_ORIGIN}/api/telegram/webhook`;

/** Every table a Telegram connect writes. A refusal leaves each of them without a row. */
const WRITTEN_BY_A_CONNECT = ["connections", "credentials", "push_endpoints", "telegram_bots"] as const;

describeIntegration("Telegram: paste a bot token, and the bot is connected", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    api.app
      .get(SourceRegistry)
      .register({ ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await telegram?.close();
    await google?.close();
  });

  afterEach(() => {
    telegram.resetCalls();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-${seq}-${newUuidV7()}`, email: `telegram-${seq}@example.com` },
    });
  };

  /** A fresh bot for one test, so no two tests share a server-wide uniqueness key. */
  let nextBotId = 7_000_000_100;
  const aBot = (flags: { canJoinGroups?: boolean } = {}): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_archive_${nextBotId}_bot`, ...flags });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  const paste = (fixture: TestAccountFixture, token: string): Promise<Response> =>
    asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token,
    });

  it("holds no SQL transaction or Account billing lock during webhook registration and counts the pending connect as zero", async () => {
    const fixture = await enrol();
    const bot = aBot();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    const held = telegram.holdNext("setWebhook");
    const connecting = paste(fixture, bot.token);
    try {
      await held.reached;
      const lock = await schema.query<{available: boolean}>("select pg_try_advisory_xact_lock(hashtextextended($1,0)) as available", [`billing-account:${fixture.accountId}`]);
      expect(lock.rows[0]!.available).toBe(true);
      const response = await asBrowser(fixture, "GET", "/api/dashboard/connections");
      expect(dashboardConnectionsResponseSchema.parse(await response.json()).plan.connection_usage).toBe(0);
    } finally {
      held.release();
      expect((await connecting).status).toBe(201);
      Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
    }
  });

  it.each(["lost", "malformed"] as const)("recovers an applied registration with a %s response, retaining cleanup authority through restart/orphan expiry/deletion", async (fault) => {
    const fixture = await enrol();
    const bot = aBot();
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    if (fault === "lost") telegram.loseWebhookResponse("setWebhook");
    else telegram.malformWebhookResponse("setWebhook");
    expect((await paste(fixture, bot.token)).status).toBe(503);
    const originalSecret = telegram.webhook(bot.id).secretToken;
    expect(originalSecret).toBeDefined();
    expect(await telegram.deliverRaw(bot.id, "{" )).toMatchObject({status: 404});
    expect(await telegram.deliverRaw(bot.id, JSON.stringify({update_id: 2, callback_query: {id: "ignored"}}))).toMatchObject({status: 404});
    expect(await telegram.deliverRaw(bot.id, JSON.stringify({update_id: 1, message: {message_id: 1, date: 1700000000, chat: {id: 101, type: "private"}, from: {id: 101, is_bot: false, first_name: "Synthetic"}, text: "hello"}}))).toMatchObject({status: 404});
    const pending = (await schema.query<{connection_id: string; payload_encrypted: Buffer}>("select connection_id,payload_encrypted from push_registration_attempts")).rows[0]!;
    expect(pending.payload_encrypted.toString("utf8")).not.toContain(bot.token);
    expect(pending.payload_encrypted.toString("utf8")).not.toContain(originalSecret);
    await schema.query("update connections set updated_at=now()-interval '2 hours' where id=$1", [pending.connection_id]);
    await api.app.get(AbandonedFlowsService).sweep(new Date(), {limit: 100});
    expect((await schema.query("select id from push_registration_attempts")).rows).toHaveLength(1);
    const deletion = await api.app.get(BillingOperatorService).execute({action: "delete-account", accountId: fixture.accountId, operationId: newUuidV7(), actor: "fixture", reason: "pending registration deletion guard"});
    expect(deletion.exitCode).not.toBe(0);
    expect(deletion.result.state).toBe("refused");
    expect((await schema.query<{deleting: boolean}>("select deleting from billing_accounts where account_id=$1", [fixture.accountId])).rows[0]?.deleting).toBe(false);
    expect((await schema.query("select id from accounts where id=$1", [fixture.accountId])).rows).toHaveLength(1);
    await api.close();
    api = await bootApi({schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"}});
    api.app.get(SourceRegistry).register({...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined});
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    const recovered = await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001));
    expect(recovered.collected).toBe(1);
    expect(telegram.webhook(bot.id).secretToken).toBe(originalSecret);
    expect(await telegram.deliverRaw(bot.id, "{" )).toMatchObject({status: 200});
    expect(await telegram.deliverRaw(bot.id, JSON.stringify({update_id: 2, callback_query: {id: "ignored"}}))).toMatchObject({status: 200});
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
    expect(dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).plan.connection_usage).toBe(1);
    expect(telegram.callsTo("setWebhook").every((call) => call.params.drop_pending_updates === false)).toBe(true);
    const settledDeletion = await api.app.get(BillingOperatorService).execute({action: "delete-account", accountId: fixture.accountId, operationId: newUuidV7(), actor: "fixture", reason: "settled registration deletion"});
    expect(settledDeletion.exitCode).toBe(0);
  });

  it("rechecks the last place after provider I/O and compensates without dropping queued updates", async () => {
    const fixture = await enrol();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    for (const bot of [aBot(), aBot()]) expect((await paste(fixture, bot.token)).status).toBe(201);
    const contender = aBot(), winner = aBot();
    telegram.post(contender.id, {message: {message_id: 11, date: 1700000000, chat: {id: 101, type: "private"}, text: "pending"}});
    const registration = telegram.holdNext("setWebhook");
    const connecting = paste(fixture, contender.token);
    try {
      await registration.reached;
      expect((await paste(fixture, winner.token)).status).toBe(201);
      telegram.loseWebhookResponse("deleteWebhook");
    } finally {registration.release();}
    const refused = await connecting;
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({error: "connection_limit_reached", details: {connection_usage: 3}});
    expect(telegram.webhook(contender.id).url).toBe("");
    expect(telegram.pending(contender.id)).toHaveLength(1);
    expect(telegram.callsTo("deleteWebhook").find((call) => call.botId === contender.id)?.params.drop_pending_updates).toBe(false);
    expect((await schema.query("select phase from push_registration_attempts")).rows).toEqual([{phase: "cleanup"}]);
    await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001));
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
    expect(dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).plan.connection_usage).toBe(3);
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});
  });

  it.each(["getWebhookInfo", "deleteWebhook"])("retains destructive disconnect intent when %s is held during preserving quota cleanup", async (cleanupMethod) => {
    const fixture = await enrol();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    for (const bot of [aBot(), aBot()]) expect((await paste(fixture, bot.token)).status).toBe(201);
    const contender = aBot(), winner = aBot();
    telegram.post(contender.id, {message: {message_id: 19, date: 1700000000, chat: {id: 101, type: "private"}, text: "prior owner data"}});
    const registration = telegram.holdNext("setWebhook");
    const connecting = paste(fixture, contender.token);
    await registration.reached;
    expect((await paste(fixture, winner.token)).status).toBe(201);
    const cleanup = telegram.holdNext(cleanupMethod);
    registration.release();
    try {
      await cleanup.reached;
      const id = (await schema.query<{connection_id: string}>("select connection_id from push_registration_attempts where provider_account_id=$1", [String(contender.id)])).rows[0]!.connection_id;
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/disconnect`)).status).toBe(200);
    } finally {cleanup.release();}
    expect((await connecting).status).toBe(409);
    expect(telegram.pending(contender.id)).toEqual([]);
    expect(telegram.callsTo("deleteWebhook").filter((call) => call.botId === contender.id).map((call) => call.params.drop_pending_updates)).toEqual([false, true]);
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
    const laterOwner = await enrol();
    expect((await paste(laterOwner, contender.token)).status).toBe(201);
    expect(telegram.pending(contender.id)).toEqual([]);
  });

  it("rescues a pending registration with a verified replacement token while retaining its original Connection and candidate secret", async () => {
    const fixture = await enrol();
    const bot = aBot();
    telegram.loseWebhookResponse("setWebhook");
    expect((await paste(fixture, bot.token)).status).toBe(503);
    const secret = telegram.webhook(bot.id).secretToken;
    const original = (await schema.query<{id: string; connection_id: string}>("select id,connection_id from push_registration_attempts")).rows[0]!;
    const fresh = telegram.revoke(bot.id);
    const response = await paste(fixture, fresh);
    expect(response.status).toBe(201);
    expect(connectWithTokenResponseSchema.parse(await response.json()).connection_id).toBe(original.connection_id);
    expect(telegram.webhook(bot.id).secretToken).toBe(secret);
    expect((await schema.query("select id from connections where vault_id=$1", [fixture.scope.vaultId])).rows).toHaveLength(1);
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
  });

  it("cleans a now-full pending registration before any repeated setWebhook", async () => {
    const fixture = await enrol();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    for (const bot of [aBot(), aBot()]) expect((await paste(fixture, bot.token)).status).toBe(201);
    const pending = aBot();
    telegram.loseWebhookResponse("setWebhook");
    expect((await paste(fixture, pending.token)).status).toBe(503);
    expect((await paste(fixture, aBot().token)).status).toBe(201);
    const before = telegram.callsTo("setWebhook").length;
    await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001));
    expect(telegram.callsTo("setWebhook")).toHaveLength(before);
    expect(telegram.webhook(pending.id).url).toBe("");
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
  });

  it("releases provider session locks and leased clients after repeated definite registration failures", async () => {
    const fixture = await enrol();
    for (let attempt = 0; attempt < 14; attempt += 1) {
      const bot = aBot();
      telegram.failNext({status: 401, method: "setWebhook"});
      expect((await paste(fixture, bot.token)).status).toBe(409);
    }
    expect((await paste(fixture, aBot().token)).status).toBe(201);
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
  });

  it("blocks a newer reconnect until uncertain registration cleanup settles after explicit disconnect", async () => {
    const fixture = await enrol(), bot = aBot();
    telegram.post(bot.id, {message: {message_id: 13, date: 1700000000, chat: {id: 101, type: "private"}, text: "explicitly discarded"}});
    telegram.loseWebhookResponse("setWebhook");
    expect((await paste(fixture, bot.token)).status).toBe(503);
    const id = (await schema.query<{connection_id: string}>("select connection_id from push_registration_attempts")).rows[0]!.connection_id;
    expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/disconnect`)).status).toBe(200);
    const lifecycle = api.app.get(ConnectionLifecycleService);
    await expect(lifecycle.beginReconnect(fixture.scope, id)).rejects.toBeInstanceOf(ApiError);
    expect((await lifecycle.find(fixture.scope, id))?.state).toBe("disconnected");
    await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001));
    expect((await lifecycle.find(fixture.scope, id))?.state).toBe("disconnected");
    expect(telegram.callsTo("deleteWebhook").at(-1)?.params.drop_pending_updates).toBe(true);
    expect(telegram.pending(bot.id)).toEqual([]);
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
    expect((await lifecycle.beginReconnect(fixture.scope, id)).state).toBe("connecting");
  });

  // Twenty-one pastes and twenty disconnects in a row: past the default 20 s on a loaded runner, and a
  // timed-out body keeps talking to the fake Telegram into the next test.
  it("lets the recoverable twenty-first attempt progress while twenty older cleanups remain unresolved", async () => {
    const fixture = await enrol();
    const bots = Array.from({length: 21}, () => aBot());
    for (const [index, bot] of bots.entries()) {
      telegram.failNext({status: 502, method: "setWebhook"});
      expect((await paste(fixture, bot.token)).status).toBe(503);
      if (index < 20) {
        const id = (await schema.query<{connection_id: string}>("select connection_id from push_registration_attempts where provider_account_id=$1", [String(bot.id)])).rows[0]!.connection_id;
        expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/disconnect`)).status).toBe(200);
        telegram.revoke(bot.id);
      }
    }
    const winner = String(bots[20]!.id);
    await schema.query("update push_registration_attempts set retry_at=case when provider_account_id=$1 then now()-interval '1 minute' else now()-interval '2 minutes' end", [winner]);
    const before = (await schema.query("select id,provider_account_id,candidate_secret_sha256,encode(payload_encrypted,'hex') as sealed from push_registration_attempts where provider_account_id<>$1 order by id", [winner])).rows;
    expect((await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date())).collected).toBe(0);
    expect((await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date())).collected).toBe(1);
    expect((await schema.query("select id,provider_account_id,candidate_secret_sha256,encode(payload_encrypted,'hex') as sealed from push_registration_attempts order by id")).rows).toEqual(before);
    expect(telegram.webhook(bots[20]!.id).url).toBe(TELEGRAM_WEBHOOK_URL);
  }, 60_000);

  const refusalOf = async (response: Response): Promise<Record<string, unknown>> => {
    const body = (await response.json()) as { details?: Record<string, unknown> };
    return body.details ?? {};
  };

  /** How many rows each table a connect writes holds for this Vault. */
  const rowsIn = async (vaultId: string): Promise<Record<(typeof WRITTEN_BY_A_CONNECT)[number], number>> => {
    const count = async (sql: string): Promise<number> =>
      Number((await schema.query<{ n: string }>(sql, [vaultId])).rows[0]?.n ?? "0");
    return {
      connections: await count("select count(*)::text as n from connections where vault_id = $1"),
      credentials: await count(
        "select count(*)::text as n from credentials c join connections k on k.id = c.connection_id where k.vault_id = $1",
      ),
      push_endpoints: await count(
        "select count(*)::text as n from push_endpoints p join connections k on k.id = p.connection_id where k.vault_id = $1",
      ),
      telegram_bots: await count(
        "select count(*)::text as n from telegram_bots b join connections k on k.id = b.connection_id where k.vault_id = $1",
      ),
    };
  };

  const NOTHING = { connections: 0, credentials: 0, push_endpoints: 0, telegram_bots: 0 };

  const waitUntil = async (condition: () => Promise<boolean>, what: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /** Every text a connect could have stored in the clear, for this Vault — the token must be in none. */
  const everyStoredText = async (vaultId: string): Promise<string> => {
    const { rows } = await schema.query<{ text: string }>(
      `select row_to_json(k)::text as text from connections k where k.vault_id = $1
       union all select row_to_json(p)::text from push_endpoints p join connections k on k.id = p.connection_id where k.vault_id = $1
       union all select row_to_json(b)::text from telegram_bots b join connections k on k.id = b.connection_id where k.vault_id = $1
       union all select row_to_json(c)::text from credentials c join connections k on k.id = c.connection_id where k.vault_id = $1`,
      [vaultId],
    );
    return rows.map((row) => row.text).join("\n");
  };

  describe("a connect that works", () => {
    it("answers 201 and registers our webhook last, with the fixed update list and a fresh secret stored only as its hash", async () => {
      const fixture = await enrol();
      const bot = aBot();

      const response = await paste(fixture, bot.token);

      expect(response.status).toBe(201);
      const body = (await response.json()) as Record<string, unknown>;
      // The create answer stays secret-free: the id and nothing else.
      expect(Object.keys(body)).toEqual(["connection_id"]);
      const connectionId = connectWithTokenResponseSchema.parse(body).connection_id;

      // The probe's two reads, then the one write — and the write is the last thing Telegram saw.
      expect(telegram.calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo", "setWebhook"]);
      expect(telegram.calls.every((call) => call.botId === bot.id)).toBe(true);

      const [registration] = telegram.callsTo("setWebhook");
      const params = registration?.params ?? {};
      expect(params.url).toBe(TELEGRAM_WEBHOOK_URL);
      expect(params.allowed_updates).toEqual(["message", "edited_message", "my_chat_member", "chat_member"]);
      expect(params.drop_pending_updates).toBe(false);
      expect("max_connections" in params).toBe(false);
      const secret = String(params.secret_token);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // Only the secret's SHA-256 is kept, on the Source-agnostic push-endpoint row.
      const { rows: endpoints } = await schema.query<{
        source_type: string;
        provider_account_id: string;
        secret_sha256: string;
      }>("select source_type, provider_account_id, secret_sha256 from push_endpoints where connection_id = $1", [
        connectionId,
      ]);
      expect(endpoints).toEqual([
        {
          source_type: TELEGRAM_UNDER_TEST,
          provider_account_id: String(bot.id),
          secret_sha256: createHash("sha256").update(secret).digest("hex"),
        },
      ]);

      // The secret itself, and the token, are stored nowhere in the clear.
      const stored = await everyStoredText(fixture.scope.vaultId);
      expect(stored).not.toContain(secret);
      expect(stored).not.toContain(bot.token);
      expect(stored).not.toContain(bot.token.split(":")[1]);
      // …while the fake proves the token did travel, in the path.
      expect(telegram.sawTokenInPath(bot.token)).toBe(true);

      // The Connection is `active` before any pairing, bound to the bot id, and named after the bot.
      const { rows: connections } = await schema.query<{
        state: string;
        provider_account_id: string;
        credential_owner_id: string | null;
        account_label: string | null;
        config: unknown;
      }>("select state, provider_account_id, credential_owner_id, account_label, config from connections where id = $1", [
        connectionId,
      ]);
      expect(connections).toEqual([
        {
          state: "active",
          provider_account_id: String(bot.id),
          credential_owner_id: null,
          account_label: bot.username,
          config: {},
        },
      ]);

      // The store's bot row: the username, the gate off, and a sealed data key that is no plaintext.
      const { rows: bots } = await schema.query<{
        bot_id: string;
        bot_username: string;
        gate_on: boolean;
        data_key_encrypted: Buffer;
      }>("select bot_id::text, bot_username, gate_on, data_key_encrypted from telegram_bots where connection_id = $1", [
        connectionId,
      ]);
      expect(bots).toHaveLength(1);
      expect(bots[0]?.bot_id).toBe(String(bot.id));
      expect(bots[0]?.bot_username).toBe(bot.username);
      expect(bots[0]?.gate_on).toBe(false);
      // The cipher's envelope: a version byte, a nonce, 43 characters of sealed key, and a tag.
      expect(bots[0]?.data_key_encrypted[0]).toBe(0x01);
      expect(bots[0]?.data_key_encrypted.length).toBe(1 + 12 + 43 + 16);

      expect(await rowsIn(fixture.scope.vaultId)).toEqual({ connections: 1, credentials: 1, push_endpoints: 1, telegram_bots: 1 });
    });

    it("takes the paste without a step-up, from a session signed in hours ago", async () => {
      // ⚠  The owner's merged ruling supersedes spec story 21 and
      // §3's two-phase screen. which every step-up-gated route refuses.
      const fixture = await enrol();
      await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");

      const response = await paste(fixture, aBot().token);

      expect(response.status).toBe(201);
    });

    it("connects without a question when the bot already delivers to this server's own origin", async () => {
      // A dead holder of ours — a connect whose commit failed after its `setWebhook`, or a Connection
      // disconnected before its webhook was removed — is taken over silently.
      const fixture = await enrol();
      const bot = aBot();
      telegram.takeWebhook(bot.id, `${TEST_PUBLIC_ORIGIN}/api/telegram/webhook`);

      const response = await paste(fixture, bot.token);

      expect(response.status).toBe(201);
      expect(telegram.callsTo("setWebhook")).toHaveLength(1);
    });

    it("lists Telegram as connectable by a paste, with its guide, on a server Telegram can deliver to", async () => {
      const fixture = await enrol();

      const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());
      const entry = catalog.sources.find((source) => source.source_type === TELEGRAM_UNDER_TEST);

      expect(entry?.connect_via).toBe("pasted_token");
      expect(entry?.available).toBe(true);
      expect(entry?.install).toEqual(TELEGRAM_INSTALL);
      expect(entry?.config_schema).toMatchObject({ type: "object", properties: {} });
    });

    it("tells the person, before the paste, what connecting the bot costs them — the note under the guide's last step", async () => {
      // ⚠ Promises to users. The words are
      // written out here rather than read from `TELEGRAM_INSTALL`, so a change to them shows.
      const fixture = await enrol();

      const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());
      const steps = catalog.sources.find((source) => source.source_type === TELEGRAM_UNDER_TEST)?.install?.steps ?? [];

      expect(steps).toHaveLength(6);
      expect(steps.at(-1)?.note).toEqual({
        text:
          "Moat8 collects only what is posted after the bot joins a group. If Moat8 can't receive messages for more " +
          "than a day, Telegram discards them for good. Messages deleted in a group stay in your files. Moat8 keeps " +
          "the messages on its server, encrypted, until you disconnect the bot.",
        copyable: null,
      });
    });
  });

  describe("what the probe refuses, before anything is written or set", () => {
    const expectNothingWrittenOrSet = async (fixture: TestAccountFixture): Promise<void> => {
      expect(await rowsIn(fixture.scope.vaultId)).toEqual(NOTHING);
      expect(telegram.callsTo("setWebhook")).toEqual([]);
    };

    it("refuses a token outside the Bot API grammar with no call to Telegram at all", async () => {
      const fixture = await enrol();

      for (const token of ["not-a-bot-token", "7000000001:abc/def", "7000000001:abc?x=1", "7000000001:", "abc:def"]) {
        const response = await paste(fixture, token);
        expect(response.status, token).toBe(409);
        expect((await refusalOf(response)).reason, token).toBe("token_rejected");
      }

      expect(telegram.calls).toEqual([]);
      await expectNothingWrittenOrSet(fixture);
    });

    it("refuses a token Telegram does not accept — 401 or 404 on getMe — and one that is not a bot's", async () => {
      const fixture = await enrol();
      const bot = aBot();

      // A well-shaped token no bot holds: Telegram's `401`.
      const unknown = await paste(fixture, `${bot.id}:AAnotarealtokenatallxxxxxxxxxxxxxx`);
      expect(unknown.status).toBe(409);
      expect((await refusalOf(unknown)).reason).toBe("token_rejected");

      // A `404` on the probe's `getMe` is Telegram not accepting the token path — only here.
      telegram.failNext({ status: 404, description: "Not Found", method: "getMe" });
      const notFound = await paste(fixture, bot.token);
      expect(notFound.status).toBe(409);
      expect((await refusalOf(notFound)).reason).toBe("token_rejected");

      telegram.bot(bot.id).isBot = false;
      const notABot = await paste(fixture, bot.token);
      expect(notABot.status).toBe(409);
      expect((await refusalOf(notABot)).reason).toBe("token_rejected");

      await expectNothingWrittenOrSet(fixture);
    });

    it("refuses a bot with Allow Groups off, with the plugin's @BotFather sentence", async () => {
      const fixture = await enrol();
      const bot = aBot({ canJoinGroups: false });

      const response = await paste(fixture, bot.token);

      expect(response.status).toBe(409);
      const details = await refusalOf(response);
      expect(details.reason).toBe("token_missing_scopes");
      // The sentence is the plugin's, split at its full stop: what is wrong here, and the repair
      // the catalog serves beneath it — so the screen reads the spec's one sentence, once.
      expect(details.missing).toBe(ALLOW_GROUPS_OFF);
      expect(`${String(details.missing)} ${TELEGRAM_INSTALL.missing_grants_repair}`).toBe(
        "Allow Groups is off for this bot, so it cannot be added to any group. In @BotFather send /setjoingroups, " +
          "choose the bot, pick Enable, then connect again.",
      );
      await expectNothingWrittenOrSet(fixture);
    });

    it("answers 503 with nothing saved when the probe meets a 429, a 5xx or a dropped socket", async () => {
      const fixture = await enrol();
      const bot = aBot();

      telegram.throttle({ retryAfter: 3, method: "getMe" });
      expect((await paste(fixture, bot.token)).status).toBe(503);

      telegram.failNext({ status: 500, description: "Internal Server Error", method: "getWebhookInfo" });
      expect((await paste(fixture, bot.token)).status).toBe(503);

      telegram.htmlError(502, "getMe");
      expect((await paste(fixture, bot.token)).status).toBe(503);

      telegram.dropConnection("getMe");
      expect((await paste(fixture, bot.token)).status).toBe(503);

      telegram.okFalseOn200("getWebhookInfo");
      expect((await paste(fixture, bot.token)).status).toBe(503);

      await expectNothingWrittenOrSet(fixture);
    });

    it("refuses a bot that delivers to another service, naming its host alone, and writes nothing", async () => {
      const fixture = await enrol();
      const bot = aBot();
      telegram.takeWebhook(bot.id, "https://hooks.example.net/telegram/a-secret-path-segment");

      const response = await paste(fixture, bot.token);

      expect(response.status).toBe(409);
      const details = await refusalOf(response);
      expect(details).toEqual({
        reason: "webhook_in_use_requires_confirmation",
        webhook_host: "hooks.example.net",
        takeover_warning:
          "Another service at hooks.example.net receives this account's messages right now. Connecting here takes " +
          "all of them away from it: from now on they come only to Moat8, and that service stops receiving anything.",
      });
      // The path may be somebody's secret, so it reaches nothing we answer.
      expect(JSON.stringify(details)).not.toContain("a-secret-path-segment");
      await expectNothingWrittenOrSet(fixture);
      expect(telegram.webhook(bot.id).url).toBe("https://hooks.example.net/telegram/a-secret-path-segment");
    });
  });

  describe("taking a webhook from another service asks first", () => {
    // The question is the refusal above; this is
    // the answer to it. `confirm_webhook_takeover` confirms the one request it rides on, and releases
    // the question and nothing else.
    const FOREIGN = "https://hooks.example.net/telegram/a-secret-path-segment";

    const pasteConfirming = (fixture: TestAccountFixture, token: string, confirm: boolean): Promise<Response> =>
      asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
        source_type: TELEGRAM_UNDER_TEST,
        config: {},
        token,
        confirm_webhook_takeover: confirm,
      });

    it("connects on the confirmed re-submit, and our webhook replaces the other service's", async () => {
      const fixture = await enrol();
      const bot = aBot();
      telegram.takeWebhook(bot.id, FOREIGN);

      const asked = await paste(fixture, bot.token);
      expect(asked.status).toBe(409);
      expect((await refusalOf(asked)).reason).toBe("webhook_in_use_requires_confirmation");

      const confirmed = await pasteConfirming(fixture, bot.token, true);

      expect(confirmed.status).toBe(201);
      expect(Object.keys((await confirmed.json()) as Record<string, unknown>)).toEqual(["connection_id"]);
      // The one write, made once — by the confirmed request, as the last thing Telegram saw.
      expect(telegram.callsTo("setWebhook")).toHaveLength(1);
      expect(telegram.calls.at(-1)?.method).toBe("setWebhook");
      expect(telegram.webhook(bot.id).url).toBe(TELEGRAM_WEBHOOK_URL);
      expect(await rowsIn(fixture.scope.vaultId)).toEqual({ connections: 1, credentials: 1, push_endpoints: 1, telegram_bots: 1 });
    });

    it("treats a false confirmation as an absent one, and stores the flag nowhere", async () => {
      const fixture = await enrol();
      const bot = aBot();
      telegram.takeWebhook(bot.id, FOREIGN);

      const absent = await paste(fixture, bot.token);
      const refusedFalse = await pasteConfirming(fixture, bot.token, false);

      expect(refusedFalse.status).toBe(409);
      expect(await refusalOf(refusedFalse)).toEqual(await refusalOf(absent));
      expect(await rowsIn(fixture.scope.vaultId)).toEqual(NOTHING);
      expect(telegram.callsTo("setWebhook")).toEqual([]);

      expect((await pasteConfirming(fixture, bot.token, true)).status).toBe(201);

      // It confirmed one request: no row carries it, and the config bag beside it is still empty.
      const stored = await everyStoredText(fixture.scope.vaultId);
      expect(stored).not.toMatch(/confirm|takeover/i);
      const { rows } = await schema.query<{ config: unknown }>("select config from connections where vault_id = $1", [
        fixture.scope.vaultId,
      ]);
      expect(rows).toEqual([{ config: {} }]);
    });

    it("says no host, in the warning too, when the other service's address cannot be parsed", async () => {
      const fixture = await enrol();
      const bot = aBot();
      telegram.takeWebhook(bot.id, "not an address at all");

      const response = await paste(fixture, bot.token);

      expect(response.status).toBe(409);
      const details = await refusalOf(response);
      expect(details.reason).toBe("webhook_in_use_requires_confirmation");
      expect(webhookTakeoverDetailsSchema.parse(details)).toEqual({
        reason: "webhook_in_use_requires_confirmation",
        webhook_host: null,
        takeover_warning:
          "Another service receives this account's messages right now. Connecting here takes all of them away from " +
          "it: from now on they come only to Moat8, and that service stops receiving anything.",
      });
      expect(await rowsIn(fixture.scope.vaultId)).toEqual(NOTHING);
      expect(telegram.callsTo("setWebhook")).toEqual([]);
    });

    it("never asks about a webhook anywhere on this server's own origin", async () => {
      // The spec's rule is the origin, not the path: ours on another path — an older release's, say —
      // or spelled with its default port and another case, is still this server's.
      const fixture = await enrol();
      for (const ours of [`${TEST_PUBLIC_ORIGIN}/an/older/path`, "https://VAULT.test:443/api/telegram/webhook"]) {
        const bot = aBot();
        telegram.takeWebhook(bot.id, ours);

        const response = await paste(fixture, bot.token);

        expect(response.status, ours).toBe(201);
        expect(telegram.webhook(bot.id).url, ours).toBe(TELEGRAM_WEBHOOK_URL);
      }
    });

    it("lets the other service's path reach no answer, no log and no row, asked or confirmed", async () => {
      const fixture = await enrol();
      const bot = aBot();
      telegram.takeWebhook(bot.id, FOREIGN);

      const { result, logs } = await logsDuring(async () => {
        const answers: string[] = [];
        const asked = await paste(fixture, bot.token);
        answers.push(await asked.text());
        // A confirmed connect whose registration fails is the one that logs — the operator's warning —
        // so the capture below provably ran over a log line, and the line is one the path could reach.
        telegram.failNext({ status: 502, method: "setWebhook" });
        const failed = await pasteConfirming(fixture, bot.token, true);
        answers.push(await failed.text());
        expect((await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001))).collected).toBe(1);
        const confirmed = await pasteConfirming(fixture, bot.token, true);
        answers.push(await confirmed.text());
        return { answers, statuses: [asked.status, failed.status, confirmed.status] };
      });

      expect(result.statuses).toEqual([409, 503, 409]);
      expect(result.answers[0]).toContain("hooks.example.net");
      expect(logs).toContain("could not register its delivery");
      for (const seen of [...result.answers, logs, await everyStoredText(fixture.scope.vaultId)]) {
        expect(seen).not.toContain("a-secret-path-segment");
      }
    });

    it("releases the question and nothing else: a bot live in another Vault is still refused", async () => {
      // Asked to confirm, then refused — rare, and still correct.
      const first = await enrol();
      const second = await enrol();
      const bot = aBot();
      expect((await paste(first, bot.token)).status).toBe(201);
      telegram.takeWebhook(bot.id, FOREIGN);
      telegram.resetCalls();

      const response = await pasteConfirming(second, bot.token, true);

      expect(response.status).toBe(409);
      expect(await refusalOf(response)).toEqual({ reason: "connected_in_another_vault" });
      expect(telegram.callsTo("setWebhook")).toEqual([]);
      expect(await rowsIn(second.scope.vaultId)).toEqual(NOTHING);
    });
  });

  describe("registration distinguishes definitive rejection from an uncertain provider write", () => {
    it("rolls back definite rejections and recovers an uncertain 5xx before admitting or retrying", async () => {
      const fixture = await enrol();
      const bot = aBot();

      telegram.failNext({ status: 401, description: "Unauthorized", method: "setWebhook" });
      const revokedMeanwhile = await paste(fixture, bot.token);
      expect(revokedMeanwhile.status).toBe(409);
      expect((await refusalOf(revokedMeanwhile)).reason).toBe("token_rejected");
      expect(await rowsIn(fixture.scope.vaultId)).toEqual(NOTHING);

      // A Telegram `400` here means this server's origin is wrong — a `503`, and a warning for the operator.
      telegram.failNext({ status: 400, description: "Bad Request: bad webhook: HTTPS url must be provided", method: "setWebhook" });
      expect((await paste(fixture, bot.token)).status).toBe(503);
      expect(await rowsIn(fixture.scope.vaultId)).toEqual(NOTHING);

      telegram.failNext({ status: 502, method: "setWebhook" });
      expect((await paste(fixture, bot.token)).status).toBe(503);
      expect(await rowsIn(fixture.scope.vaultId)).toEqual({connections: 1, credentials: 0, push_endpoints: 1, telegram_bots: 1});
      const before = telegram.callsTo("setWebhook").length;
      const stranger = await enrol();
      expect((await paste(stranger, bot.token)).status).toBe(409);
      expect(telegram.callsTo("setWebhook")).toHaveLength(before);
      expect((await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001))).collected).toBe(1);
      expect(await rowsIn(fixture.scope.vaultId)).toEqual({connections: 1, credentials: 1, push_endpoints: 1, telegram_bots: 1});
      expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);

      // And once Telegram answers, the same paste connects: a refused connect left nothing to trip on.
      expect((await paste(fixture, bot.token)).status).toBe(409);
    });
  });

  describe("one bot, one Connection, server-wide", () => {
    it("refuses the same bot a second time in one Vault as already_connected", async () => {
      const fixture = await enrol();
      const bot = aBot();
      expect((await paste(fixture, bot.token)).status).toBe(201);
      telegram.resetCalls();

      const again = await paste(fixture, bot.token);

      expect(again.status).toBe(409);
      expect((await refusalOf(again)).reason).toBe("already_connected");
      expect(telegram.callsTo("setWebhook")).toEqual([]);
      expect(await rowsIn(fixture.scope.vaultId)).toEqual({ connections: 1, credentials: 1, push_endpoints: 1, telegram_bots: 1 });
    });

    it("refuses a bot live in another Vault as connected_in_another_vault, saying nothing about that Vault", async () => {
      const first = await enrol();
      const second = await enrol();
      const bot = aBot();
      expect((await paste(first, bot.token)).status).toBe(201);
      const registered = telegram.webhook(bot.id);
      telegram.resetCalls();

      const elsewhere = await paste(second, bot.token);

      expect(elsewhere.status).toBe(409);
      expect(await refusalOf(elsewhere)).toEqual({ reason: "connected_in_another_vault" });
      expect(telegram.callsTo("setWebhook")).toEqual([]);
      expect(await rowsIn(second.scope.vaultId)).toEqual(NOTHING);
      // The first Vault's delivery is exactly as it was.
      expect(telegram.webhook(bot.id)).toEqual(registered);
    });

    it("serializes a second connect on the provider-account session lock and refuses it before a second setWebhook", async () => {
      // The first provider call is held until Postgres shows the second provider-account lock waiting.
      const first = await enrol();
      const second = await enrol();
      const bot = aBot();
      const held = telegram.holdNext("setWebhook");

      const winning = paste(first, bot.token);
      await held.reached;
      const losing = paste(second, bot.token);
      await waitUntil(async () => Number((await schema.query<{n: string}>("select count(*)::text n from pg_stat_activity where wait_event_type='Lock' and query like 'select pg_advisory_lock%' ")).rows[0]!.n) > 0, "the provider-account session lock");
      held.release();

      const [won, lost] = await Promise.all([winning, losing]);

      expect(won.status).toBe(201);
      expect(lost.status).toBe(409);
      expect(await refusalOf(lost)).toEqual({ reason: "connected_in_another_vault" });
      // The loser probed (two reads) and never wrote: the one `setWebhook` is the winner's.
      expect(telegram.callsTo("setWebhook")).toHaveLength(1);
      expect(telegram.callsTo("getWebhookInfo")).toHaveLength(2);
      expect(await rowsIn(first.scope.vaultId)).toEqual({ connections: 1, credentials: 1, push_endpoints: 1, telegram_bots: 1 });
      expect(await rowsIn(second.scope.vaultId)).toEqual(NOTHING);
    });
  });
});

/**
 * **Without a public origin Telegram can deliver to, Telegram is `not_configured`**. Its own boot, because the origin is read once, at boot: an `https:` origin on a
 * port Telegram refuses stands for a laptop without a tunnel.
 */
describeIntegration("Telegram on a server it cannot deliver to", () => {
  const schema = useIntegrationSchema();
  const ORIGIN = "https://vault.test:8080";
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { BILLING_ENABLED: "true", PUBLIC_ORIGIN: ORIGIN } });
    api.app
      .get(SourceRegistry)
      .register({ ...defineTelegramSource(telegram.endpoints), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await telegram?.close();
    await google?.close();
  });

  it("marks Telegram not_configured in the catalog and refuses the paste before any call", async () => {
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-unconfigured-${newUuidV7()}`, email: "telegram-unconfigured@example.com" },
    });
    const asBrowser = (method: string, path: string, body?: unknown): Promise<Response> =>
      fetch(`${api.baseUrl}${path}`, {
        method,
        headers: {
          origin: ORIGIN,
          cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
          ...(fixture.browser.csrf ? { [CSRF_HEADER]: fixture.browser.csrf } : {}), "x-moat8-vault": fixture.browser.vault!,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const catalog = catalogResponseSchema.parse(await (await asBrowser("GET", "/api/dashboard/catalog")).json());
    for (const sourceType of [TELEGRAM_UNDER_TEST, "telegram"]) {
      const entry = catalog.sources.find((source) => source.source_type === sourceType);
      expect(entry?.available, sourceType).toBe(false);
      expect(entry?.unavailable_reason, sourceType).toBe("not_configured");
    }

    const bot = telegram.addBot({ id: 7_000_000_900, username: "unreachable_bot" });
    const refused = await asBrowser("POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });

    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { details?: unknown }).details).toEqual({
      reason: "source_not_available",
      unavailable_reason: "not_configured",
    });
    expect(telegram.calls).toEqual([]);
  });
});
