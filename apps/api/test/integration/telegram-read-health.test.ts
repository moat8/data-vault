import { TELEGRAM_WEBHOOK_PATH, connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { collectEveryGroup, migrationWaitsOver } from "../support/telegram-gate.js";

/**
 * **Every read checks the token, the webhook and privacy mode**.
 *
 * Driven only from outside the server, as the rest of Telegram's seam 1 is: the Owner's browser (the
 * Dashboard API), Telegram (the fake — its answers, its revocation, its flags), and a Device (pulse,
 * Manifest). The real server runs on the real Postgres, Redis and MinIO with an HTTPS public origin; the
 * refresh consumer runs in process. **Read `support/fake-telegram.ts`'s header before reading a green
 * run as evidence about Telegram.**
 *
 * What is held here: a dead token and a webhook that is not ours each end the read with *reconnect
 * needed* and nothing rendered, while the webhook goes on storing; a read never re-registers or removes
 * a webhook; privacy mode is a notice on the bot's page that the connect raises and a later read
 * clears; a throttle and a 5xx are the ladder's and never the Connection's state; and what the read
 * learned about the bot is on its row.
 *
 * ⚠ Until tickets 27, 29 and 30 land, every group is collected ungated.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly manifest_version: string;
}

interface NoticeWire {
  readonly key: string;
  readonly title: string;
  readonly body: string;
}

/** The spec's words for the one notice [Further Notes, *Refusals and notices*], written out here. */
const PRIVACY_NOTICE: NoticeWire = {
  key: "privacy_mode_on",
  title: "The bot sees only commands in your groups",
  body:
    "Privacy mode is on for this bot. In @BotFather send /setprivacy, choose the bot and pick Disable, then remove the " +
    "bot from each group and add it again. Until then Moat8 receives only commands and replies to the bot.",
};

/** Synthetic people and a synthetic group. */
const TOMAS = { id: 5_550_000_002, is_bot: false, first_name: "Tomás", last_name: "Ibarra" };
const OPS = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" } as const;
const OPS_KEY = "1001234567890";

const groupMessage = (messageId: number, date: string, text: string): Record<string, unknown> => ({
  message: { message_id: messageId, date: Date.parse(date) / 1000, chat: OPS, from: TOMAS, text },
});

describeIntegration("Telegram: every read checks the token, the webhook and privacy mode", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    api.app
      .get(SourceRegistry)
      .register({ ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined });
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await telegram?.close();
    await google?.close();
  });

  afterEach(() => telegram.resetCalls());

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-health-${seq}-${newUuidV7()}`, email: `telegram-health-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_500;
  const aBot = (flags: { readonly canReadAllGroupMessages?: boolean } = {}): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_health_${nextBotId}_bot`, ...flags });
  };

  const browserHeaders = (fixture: TestAccountFixture): Record<string, string> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
      "content-type": "application/json",
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    return headers;
  };

  const connect = async (fixture: TestAccountFixture, bot: FakeBot): Promise<string> => {
    const response = await fetch(`${api.baseUrl}/api/dashboard/connections/token`, {
      method: "POST",
      headers: browserHeaders(fixture),
      body: JSON.stringify({ source_type: TELEGRAM_UNDER_TEST, config: {}, token: bot.token }),
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    // This file's subject is not the owner gate: its groups are collected with nothing to wait for.
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
    return connectionId;
  };

  /**
   * What the bot's page shows as notices: the Connection view, `GET /api/dashboard/connections/:id/config`,
   * which is the one wire that carries them  and the one the page reads them from.
   */
  const noticesOnThePage = async (fixture: TestAccountFixture, connectionId: string): Promise<NoticeWire[]> => {
    const view = await fetch(`${api.baseUrl}/api/dashboard/connections/${connectionId}/config`, {
      headers: browserHeaders(fixture),
    });
    expect(view.status).toBe(200);
    return ((await view.json()) as { notices: NoticeWire[] }).notices;
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    // ⚠ Arranged: this file's supergroups are no converted groups — their migration waits are over.
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const connectionRow = async (
    connectionId: string,
  ): Promise<{ state: string; cursor: string | null; last_read_at: Date | null; last_read_outcome: string | null }> => {
    const { rows } = await schema.query<{
      state: string;
      cursor: string | null;
      last_read_at: Date | null;
      last_read_outcome: string | null;
    }>("select state, cursor, last_read_at, last_read_outcome from connections where id = $1", [connectionId]);
    if (!rows[0]) throw new Error(`no connection ${connectionId}`);
    return rows[0];
  };

  /**
   * **One more complete refresh job, past Telegram's five-minute floor**, by moving the last attempt's
   * stamps back — `telegram-day-files.test.ts`'s argument. Waiting for the queues to settle (`support/queue.ts`) is
   * waiting for the whole job, whether this Connection's read landed or failed.
   */
  const readOnce = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
  };

  /** Delivers one message and renders it, so the Connection has a cursor and a file to keep. */
  const renderedOnce = async (
    fixture: TestAccountFixture,
    bot: FakeBot,
    connectionId: string,
  ): Promise<{ readonly cursor: string; readonly manifest: ManifestPage }> => {
    telegram.post(bot.id, groupMessage(4104, "2026-03-04T08:15:03Z", "Morning, the runbook is up."));
    expect(await telegram.deliverPending(bot.id)).toEqual([200]);
    await readOnce(fixture, connectionId);
    const row = await connectionRow(connectionId);
    expect(row.state).toBe("active");
    expect(row.cursor).toMatch(/^tgc1:/);
    const manifest = await manifestNow(fixture);
    expect(manifest.items.map((item) => item.path)).toContain(
      `telegram/${bot.username}__${bot.id}/Northwind Ops__${OPS_KEY}/days/2026/03/${OPS_KEY}_2026-03-04.md`,
    );
    return { cursor: row.cursor ?? "", manifest };
  };

  const storedMessages = async (connectionId: string): Promise<number> =>
    Number(
      (
        await schema.query<{ n: string }>("select count(*)::text as n from telegram_messages where connection_id = $1", [
          connectionId,
        ])
      ).rows[0]?.n ?? "0",
    );

  /** No read — nor anything else since the last reset — asked Telegram to move or remove a webhook. */
  const noWebhookWrites = (): void => {
    expect(telegram.callsTo("setWebhook")).toEqual([]);
    expect(telegram.callsTo("deleteWebhook")).toEqual([]);
  };

  describe("a dead token", () => {
    it("puts the Connection in reconnect needed at the next read, keeps the cursor, writes no file — and the webhook still stores", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const { cursor, manifest } = await renderedOnce(fixture, bot, connectionId);

      // A message the webhook stores before the token dies, on a day no file holds yet.
      telegram.post(bot.id, groupMessage(4201, "2026-03-05T09:00:00Z", "posted before the revoke"));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const secret = telegram.webhook(bot.id).secretToken;
      telegram.resetCalls();

      // Revoked in @BotFather: the old token answers 401 everywhere, and Telegram removes the webhook.
      telegram.revoke(bot.id);
      await readOnce(fixture, connectionId);

      const row = await connectionRow(connectionId);
      expect(row.state).toBe("needs_reconnect");
      expect(row.last_read_outcome).toBe("credentialStale");
      // Nothing rendered, and the position is where the last good read left it.
      expect(row.cursor).toBe(cursor);
      const after = await manifestNow(fixture);
      expect(after.manifest_version).toBe(manifest.manifest_version);
      expect(after.items.map((item) => [item.path, item.content_hash])).toEqual(
        manifest.items.map((item) => [item.path, item.content_hash]),
      );
      // The read asked once, with the dead token, and stopped: no getMe, no webhook written or removed.
      expect(telegram.calls.map((call) => [call.method, call.botId])).toEqual([["getWebhookInfo", null]]);
      noWebhookWrites();

      // Whatever Telegram still delivers under the secret it had is stored, `needs_reconnect` or not.
      const before = await storedMessages(connectionId);
      const late = await fetch(`${api.baseUrl}${TELEGRAM_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret ?? "" },
        body: JSON.stringify({ update_id: 1, ...groupMessage(4202, "2026-03-05T09:05:00Z", "still arriving") }),
      });
      expect(late.status).toBe(200);
      expect(await storedMessages(connectionId)).toBe(before + 1);
    });
  });

  describe("a webhook that is not ours", () => {
    it("with no webhook set: reconnect needed, the reason says so, and the read writes no webhook", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const { cursor } = await renderedOnce(fixture, bot, connectionId);
      telegram.resetCalls();

      // A `getUpdates` poller, or the prototype's disconnect: delivery goes nowhere.
      telegram.clearWebhook(bot.id);
      const { logs } = await logsDuring(() => readOnce(fixture, connectionId));

      const row = await connectionRow(connectionId);
      expect(row.state).toBe("needs_reconnect");
      expect(row.last_read_outcome).toBe("needsReconnect");
      expect(row.cursor).toBe(cursor);
      expect(logs).toContain(`connection ${connectionId} needs reconnect:`);
      expect(logs).toMatch(/no webhook is set for this bot/);
      expect(telegram.calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
      noWebhookWrites();
      // Nothing re-registered it behind the Owner's back.
      expect(telegram.webhook(bot.id).url).toBe("");
    });

    it("held by another service: reconnect needed, the reason names only its host, and the read takes nothing back", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const { cursor, manifest } = await renderedOnce(fixture, bot, connectionId);
      telegram.resetCalls();

      const foreign = "https://relay.example.net:8443/hooks/another-services-own-secret?key=do-not-repeat";
      telegram.takeWebhook(bot.id, foreign);
      const { logs } = await logsDuring(() => readOnce(fixture, connectionId));

      const row = await connectionRow(connectionId);
      expect(row.state).toBe("needs_reconnect");
      expect(row.cursor).toBe(cursor);
      expect((await manifestNow(fixture)).manifest_version).toBe(manifest.manifest_version);
      const said = logs.split("\n").filter((line) => line.includes(`connection ${connectionId} needs reconnect:`));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("relay.example.net:8443");
      // The host, and nothing of the rest of the URL, anywhere this read wrote.
      expect(logs).not.toContain("another-services-own-secret");
      expect(logs).not.toContain("do-not-repeat");
      expect(telegram.calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
      noWebhookWrites();
      expect(telegram.webhook(bot.id).url).toBe(foreign);
    });

    it("…and our own webhook under another origin is not ours either", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await renderedOnce(fixture, bot, connectionId);
      telegram.resetCalls();

      // What an operator's change of PUBLIC_ORIGIN leaves behind: this server's path, on an
      // origin that is no longer this server's.
      telegram.takeWebhook(bot.id, `https://old.vault.test${TELEGRAM_WEBHOOK_PATH}`);
      await readOnce(fixture, connectionId);

      expect((await connectionRow(connectionId)).state).toBe("needs_reconnect");
      noWebhookWrites();
    });
  });

  describe("privacy mode, as a notice on the bot's page", () => {
    it("appears after a connect with privacy on, stays while it is on, and is gone after the first read once it is off", async () => {
      const fixture = await enrol();
      const bot = aBot({ canReadAllGroupMessages: false });
      const connectionId = await connect(fixture, bot);

      // The connect's own probe raised it: on the page before any read.
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([PRIVACY_NOTICE]);
      // From here on, every call is a read's.
      telegram.resetCalls();

      // A read that lands while privacy is still on raises it again.
      await renderedOnce(fixture, bot, connectionId);
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([PRIVACY_NOTICE]);

      // Turned off in @BotFather. A read that fails in between says nothing about it either way…
      telegram.bot(bot.id).canReadAllGroupMessages = true;
      telegram.failNext({ status: 400, method: "getWebhookInfo", description: "Bad Request: scripted" });
      await readOnce(fixture, connectionId);
      expect((await connectionRow(connectionId)).last_read_outcome).toBe("fatal");
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([PRIVACY_NOTICE]);

      // …and the first read that lands clears it, by itself.
      await readOnce(fixture, connectionId);
      expect((await connectionRow(connectionId)).state).toBe("active");
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([]);
      noWebhookWrites();
    });

    it("never appears for a bot with privacy off, and appears at the next read if it is turned on", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([]);

      await renderedOnce(fixture, bot, connectionId);
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([]);

      telegram.bot(bot.id).canReadAllGroupMessages = false;
      await readOnce(fixture, connectionId);
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([PRIVACY_NOTICE]);
    });

    it("is cleared by a disconnect, in its transaction", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, aBot({ canReadAllGroupMessages: false }));
      const stored = async (): Promise<string[] | undefined> =>
        (await schema.query<{ notices: string[] }>("select notices from connections where id = $1", [connectionId])).rows[0]
          ?.notices;
      expect(await stored()).toEqual(["privacy_mode_on"]);

      await api.app.get(ConnectionLifecycleService).disconnect(fixture.scope, connectionId);

      expect(await stored()).toEqual([]);
    });
  });

  describe("a throttle and a 5xx on the health pair", () => {
    it("a 429 pauses the bot's budget for Telegram's retry-after and retries; the Connection stays active", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await renderedOnce(fixture, bot, connectionId);
      const landedBefore = (await connectionRow(connectionId)).last_read_at;
      telegram.resetCalls();

      telegram.throttle({ retryAfter: 1, method: "getWebhookInfo" });
      const { logs } = await logsDuring(() => readOnce(fixture, connectionId));

      const attempt = logs
        .split("\n")
        .find((line) => line.includes(`connection ${connectionId} (${TELEGRAM_UNDER_TEST}): attempt 1 ended throttled`));
      expect(attempt, "the runtime's line for the throttled attempt").toBeDefined();
      // Telegram's number, verbatim: the bucket held for it, and the next attempt waited for it.
      expect(attempt).toContain("bucket paused 1000 ms");
      expect(attempt).toContain("next attempt in 1000 ms");
      expect(attempt).toContain("Telegram answered getWebhookInfo 429 (error_code 429)");
      const row = await connectionRow(connectionId);
      expect(row.state).toBe("active");
      // The retry landed the read.
      expect(row.last_read_at?.getTime()).toBeGreaterThan(landedBefore?.getTime() ?? 0);
      expect(row.last_read_outcome).toBeNull();
      expect(telegram.callsTo("getWebhookInfo")).toHaveLength(2);
      noWebhookWrites();
    });

    it("a 5xx backs off without pausing the budget and retries; the Connection stays active", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await renderedOnce(fixture, bot, connectionId);
      const landedBefore = (await connectionRow(connectionId)).last_read_at;
      telegram.resetCalls();

      telegram.htmlError(502, "getMe");
      const { logs } = await logsDuring(() => readOnce(fixture, connectionId));

      const attempt = logs
        .split("\n")
        .find((line) => line.includes(`connection ${connectionId} (${TELEGRAM_UNDER_TEST}): attempt 1 ended retry`));
      expect(attempt, "the runtime's line for the failed attempt").toBeDefined();
      expect(attempt).toContain("bucket not paused");
      expect(attempt).toContain("Telegram answered getMe 502: (no Bot API body)");
      const row = await connectionRow(connectionId);
      expect(row.state).toBe("active");
      expect(row.last_read_at?.getTime()).toBeGreaterThan(landedBefore?.getTime() ?? 0);
      noWebhookWrites();
    });
  });

  describe("what the read learns about the bot", () => {
    it("records the flags, the backlog and Telegram's last delivery error on the bot's row", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await renderedOnce(fixture, bot, connectionId);

      // One delivery our webhook refuses — a database trigger makes the store fail — so Telegram keeps
      // it pending and remembers the refusal.
      telegram.post(bot.id, groupMessage(4301, "2026-03-06T10:00:00Z", "refused once"));
      await schema.query(`
        create function refuse_health_messages() returns trigger language plpgsql as $$
        begin raise exception 'the store is down'; end $$`);
      await schema.query(
        "create trigger refuse_health_messages before insert on telegram_messages for each row execute function refuse_health_messages()",
      );
      try {
        expect(await telegram.deliverPending(bot.id)).toEqual([500]);
      } finally {
        await schema.query("drop trigger if exists refuse_health_messages on telegram_messages");
        await schema.query("drop function if exists refuse_health_messages()");
      }
      const refusedAt = Date.now();

      await readOnce(fixture, connectionId);

      const { rows } = await schema.query<{
        can_read_all_group_messages: boolean | null;
        can_join_groups: boolean | null;
        pending_update_count: number | null;
        last_webhook_error_at: Date | null;
        last_webhook_error_message: string | null;
        health_checked_at: Date | null;
      }>(
        `select can_read_all_group_messages, can_join_groups, pending_update_count, last_webhook_error_at,
                last_webhook_error_message, health_checked_at
           from telegram_bots where connection_id = $1`,
        [connectionId],
      );
      expect(rows).toHaveLength(1);
      const [health] = rows;
      expect(health?.can_read_all_group_messages).toBe(true);
      expect(health?.can_join_groups).toBe(true);
      expect(health?.pending_update_count).toBe(1);
      expect(health?.last_webhook_error_message).toBe("Wrong response from the webhook: 500 Internal Server Error");
      // Telegram's date is whole seconds.
      expect(Math.abs((health?.last_webhook_error_at?.getTime() ?? 0) - refusedAt)).toBeLessThan(5_000);
      expect(health?.health_checked_at).not.toBeNull();
    });
  });
});
