import { createHash, randomBytes } from "node:crypto";
import { TELEGRAM_WEBHOOK_PATH, connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { SourceWorkPolicy, SourceWorkBlocked } from "../../src/modules/billing/source-work-policy.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { ReceivedContentStore } from "../../src/modules/connections/received-content.store.js";
import { familyKeyOf } from "../../src/modules/ingestion/sources/telegram/document.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { MetricsService } from "../../src/platform/metrics/metrics.service.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { samples } from "../support/exposition.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { collectEveryGroup } from "../support/telegram-gate.js";

/**
 * **The webhook stands up to the public internet**.
 *
 * `POST /api/telegram/webhook` is the first public write with a standing credential, so this file is
 * its whole answer table, driven from outside: the test is Telegram (the fake's deliveries, and raw
 * bytes to the registered URL with the registered secret), a stranger (requests with no secret, a bad
 * one, a guessed one), and the Owner's browser (connect, disconnect). What it observes is what the
 * outside world can: the status and the bytes of each answer, the rows a promise is about, the outcome
 * counter a scrape would read, and every line the server logs. **Read `support/fake-telegram.ts`'s
 * header before reading a green run as evidence about Telegram.**
 *
 * ⚠ Until tickets 27, 29 and 30 land, every group is collected ungated, so `held` and `dropped` —
 * the gate's two outcomes — cannot be produced here yet; their series exist and 27 moves them.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const SECRET_HEADER = "x-telegram-bot-api-secret-token";
const PUSH_DELIVERIES_METRIC = "m8r_push_deliveries_total";

/** Synthetic people and chats; ids chosen so no port, date or count can contain them. */
const TOMAS = { id: 5_550_000_702, is_bot: false, first_name: "Tomás", last_name: "Ibarra", username: "tibarra_ops" };
const OPS = { id: -1_001_987_650_701, type: "supergroup", title: "Northwind Ops" } as const;

/** Telegram's `date`: Unix seconds. */
const at = (iso: string): number => Date.parse(iso) / 1000;

const textMessage = (messageId: number, text: string, chat: Readonly<Record<string, unknown>> = OPS): Record<string, unknown> => ({
  message: { message_id: messageId, date: at("2026-03-04T09:00:00Z"), chat, from: TOMAS, text },
});

describeIntegration("Telegram: the webhook stands up to the public internet", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    // The outcome counter exists only with a metrics port [`metrics.service.ts`].
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { METRICS_PORT: "0", METRICS_HOST: "127.0.0.1" },
    });
    api.app.get(SourceRegistry).register({
      ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN),
      sourceType: TELEGRAM_UNDER_TEST,
      instructions: undefined,
    } as SourcePlugin);
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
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
      identity: { sub: `telegram-webhook-${seq}-${newUuidV7()}`, email: `telegram-webhook-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_500;
  const aBot = (): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_webhook_${nextBotId}_bot` });
  };

  const asBrowser = (fixture: TestAccountFixture, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method: "POST",
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  const connect = async (fixture: TestAccountFixture, bot: FakeBot): Promise<string> => {
    const response = await asBrowser(fixture, "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    // This file's subject is the answer table, not the owner gate: its groups are collected with
    // nothing to wait for, so a stored message counts `stored` [the gate's own counts: telegram-gate.test.ts].
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
    return connectionId;
  };

  /** A connected bot, its Connection, and the secret Telegram now presents. */
  const aConnectedBot = async (): Promise<{ fixture: TestAccountFixture; bot: FakeBot; connectionId: string; secret: string }> => {
    const fixture = await enrol();
    const bot = aBot();
    const connectionId = await connect(fixture, bot);
    const secret = telegram.webhook(bot.id).secretToken;
    if (secret === undefined) throw new Error("the connect registered no secret");
    return { fixture, bot, connectionId, secret };
  };

  /**
   * A request to the webhook as anyone could send it — not Telegram, so no registered secret. The body
   * is a well-formed group message, so an answer other than `404` could only come from the secret
   * being accepted.
   */
  const strangerPost = async (
    headers: Record<string, string>,
    body = JSON.stringify({ update_id: 1, ...textMessage(1, "hello") }),
  ): Promise<{ status: number; type: string | null; body: string }> => {
    const response = await fetch(`${api.baseUrl}${TELEGRAM_WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
    return { status: response.status, type: response.headers.get("content-type"), body: await response.text() };
  };

  /** How many rows each store table holds for one Connection. */
  const storedFor = async (connectionId: string): Promise<{ groups: number; chatIds: number; messages: number }> => {
    const count = async (table: string): Promise<number> =>
      Number(
        (await schema.query<{ n: string }>(`select count(*)::text as n from ${table} where connection_id = $1`, [connectionId]))
          .rows[0]?.n ?? "0",
      );
    return {
      groups: await count("telegram_groups"),
      chatIds: await count("telegram_chat_ids"),
      messages: await count("telegram_messages"),
    };
  };
  const NOTHING = { groups: 0, chatIds: 0, messages: 0 };

  /** Every Telegram store row in the schema — for a stranger's request, which names no Connection. */
  const allStoreRows = async (): Promise<number> =>
    Number(
      (
        await schema.query<{ n: string }>(
          `select ((select count(*) from telegram_groups) + (select count(*) from telegram_chat_ids)
                 + (select count(*) from telegram_messages))::text as n`,
        )
      ).rows[0]?.n ?? "0",
    );

  /** The outcome counter as a scrape would read it, by outcome. */
  const outcomes = async (): Promise<Record<string, number>> => {
    const found = samples(await api.app.get(MetricsService).render(), PUSH_DELIVERIES_METRIC);
    return Object.fromEntries(
      Object.entries(found).map(([labels, value]) => [/outcome="([^"]+)"/.exec(labels)?.[1] ?? labels, value]),
    );
  };
  /** How far each outcome moved while `run` was in flight; outcomes that did not move are absent. */
  const counted = async (run: () => Promise<void>): Promise<Record<string, number>> => {
    const before = await outcomes();
    await run();
    const after = await outcomes();
    return Object.fromEntries(
      Object.entries(after)
        .map(([outcome, value]) => [outcome, value - (before[outcome] ?? 0)] as const)
        .filter(([, moved]) => moved !== 0),
    );
  };

  it("seals only direct document handles without download or Device demand, even while Source work is paused", async () => {
    const { fixture, bot, connectionId } = await aConnectedBot();
    await schema.query("delete from devices where vault_id=$1", [fixture.scope.vaultId]);
    const group = { id: -123456780, type: "group", title: "Synthetic document group" };
    const descriptor = { file_id: "synthetic-direct-handle", file_unique_id: "synthetic-direct-family", file_name: "report.pdf", mime_type: "application/pdf", file_size: 42 };
    const parent = { message_id: 55, date: 1, document: { ...descriptor, file_id: "nested-handle" } };
    await schema.query("update connections set tariff_paused=true where id=$1", [connectionId]);
    const config = api.app.get(ConfigService).config;
    const enforcement = config.billingEnforcementEnabled;
    Object.assign(config, { billingEnforcementEnabled: true });
    let logs: string;
    telegram.resetCalls();
    try {
      await expect(api.app.get(SourceWorkPolicy).assertAllowed(fixture.scope, connectionId)).rejects.toBeInstanceOf(SourceWorkBlocked);
      ({ logs } = await logsDuring(async () => {
      for (const [index, fields] of [
        { caption: "useful document", document: descriptor },
        { caption: "animation caption", animation: {}, document: descriptor },
        { text: "useful reply", reply_to_message: parent },
        { pinned_message: parent },
        { caption: "useful malformed caption", document: { ...descriptor, file_id: "x".repeat(1025) } },
      ].entries()) telegram.post(bot.id, { message: { message_id: index + 1, date: at("2026-03-04T09:00:00Z"), chat: group, from: TOMAS, ...fields } });
        expect(await telegram.deliverPending(bot.id)).toEqual([200, 200, 200, 200, 200]);
      }));
    } finally {
      Object.assign(config, { billingEnforcementEnabled: enforcement });
      await schema.query("update connections set tariff_paused=false where id=$1", [connectionId]);
    }
    expect(telegram.calls.filter((call) => call.via !== "webhook-response")).toEqual([]);
    const store = api.app.get(ReceivedContentStore).open(fixture.scope, connectionId, new AbortController().signal);
    const day = await store.day({ fileKey: group.id, topicId: null, day: "2026-03-04" });
    expect(day?.messages).toHaveLength(5);
    const opened = day!.messages.map((row) => JSON.parse(row.document!));
    expect(opened[0].media.descriptor).toEqual({ file_id: descriptor.file_id, file_unique_id: descriptor.file_unique_id, mime_type: descriptor.mime_type, file_size: descriptor.file_size });
    expect(opened[4]).toMatchObject({ caption: "useful malformed caption", media: { descriptor_issue: "malformed" } });
    expect(JSON.stringify(opened.slice(1))).not.toContain(descriptor.file_id);
    expect(JSON.stringify(opened)).not.toContain("nested-handle");
    expect(await store.familyWitnesses(familyKeyOf(descriptor.file_unique_id), 32)).toHaveLength(1);
    const rows = JSON.stringify((await schema.query("select * from telegram_messages where connection_id=$1", [connectionId])).rows);
    for (const secret of [descriptor.file_id, descriptor.file_unique_id, bot.token]) {
      expect(rows).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
    expect((await schema.query("select * from manifest_files where connection_id=$1", [connectionId])).rows).toEqual([]);
  });

  describe("every not-found answer is the unknown route's own", () => {
    it("answers a missing, repeated, malformed, unknown or stale secret with the identical 404, and writes nothing", async () => {
      const unknownRoute = await fetch(`${api.baseUrl}/api/telegram/nope`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const expected = { status: 404, type: unknownRoute.headers.get("content-type"), body: await unknownRoute.text() };
      expect(JSON.parse(expected.body)).toEqual({ error: "not_found", message: "Not found" });

      const live = await aConnectedBot();
      const stale = await aConnectedBot();
      const disconnected = await asBrowser(stale.fixture, `/api/dashboard/connections/${stale.connectionId}/disconnect`);
      expect(disconnected.status).toBe(200);
      const rowsBefore = await allStoreRows();

      const cases: readonly [string, Record<string, string>][] = [
        ["no header", {}],
        ["a malformed header", { [SECRET_HEADER]: live.secret.slice(1) }],
        ["the header twice, folded by the client into one", { [SECRET_HEADER]: `${live.secret}, ${live.secret}` }],
        ["an unknown secret", { [SECRET_HEADER]: randomBytes(32).toString("base64url") }],
        ["a live secret's hash instead of the secret", { [SECRET_HEADER]: createHash("sha256").update(live.secret).digest("base64url") }],
        ["a disconnected Connection's secret", { [SECRET_HEADER]: stale.secret }],
      ];
      const moved = await counted(async () => {
        for (const [what, headers] of cases) {
          expect(await strangerPost(headers), what).toEqual(expected);
        }
      });

      expect(moved).toEqual({ not_found: cases.length });
      expect(await allStoreRows()).toBe(rowsBefore);
      expect(await storedFor(live.connectionId)).toEqual(NOTHING);
      expect(await storedFor(stale.connectionId)).toEqual(NOTHING);
    });
  });

  describe("what is acknowledged and not kept", () => {
    it("acknowledges a body that is not JSON or not an update with 200 and one warning line each, and writes nothing", async () => {
      const { bot, connectionId } = await aConnectedBot();
      const bodies: readonly [string, string][] = [
        ["not JSON", "{not json"],
        ["empty", ""],
        ["JSON null", "null"],
        ["an array", "[1]"],
        ["a string update id", JSON.stringify({ update_id: "1", message: {} })],
        ["no update field", JSON.stringify({ update_id: 1 })],
        [
          "a message with no chat",
          JSON.stringify({ update_id: 2, message: { message_id: 7, date: at("2026-03-04T09:00:00Z"), text: "the unparsed secret" } }),
        ],
      ];

      const { result: moved, logs } = await logsDuring(() =>
        counted(async () => {
          for (const [what, body] of bodies) {
            expect(await telegram.deliverRaw(bot.id, body), what).toEqual({ status: 200, body: "" });
          }
        }),
      );

      expect(moved).toEqual({ unparseable: bodies.length });
      expect(await storedFor(connectionId)).toEqual(NOTHING);
      // One line per body, naming the update type and each issue's path and code — nothing it carried.
      expect(webhookLines(logs, "WARN")).toEqual([
        "an unparseable update was acknowledged ((root) invalid_json)",
        "an unparseable update was acknowledged ((root) invalid_json)",
        "an unparseable update was acknowledged ((root) invalid_type)",
        "an unparseable update was acknowledged ((root) invalid_type)",
        "an unparseable update was acknowledged (update_id invalid_type)",
        "an unparseable update was acknowledged ((root) no_update_field)",
        "an unparseable message was acknowledged (message.chat invalid_type)",
      ]);
    });

    it("acknowledges every update it deliberately ignores with 200 and writes nothing — types outside the list too", async () => {
      const { bot, connectionId } = await aConnectedBot();
      const channel = { id: -1_009_876_540_702, type: "channel", title: "Northwind Status" };
      const privateChat = { id: TOMAS.id, type: "private", first_name: TOMAS.first_name };
      const membership = {
        date: at("2026-03-04T09:00:00Z"),
        from: TOMAS,
        old_chat_member: { status: "left", user: { id: bot.id, is_bot: true, first_name: bot.firstName } },
        new_chat_member: { status: "member", user: { id: bot.id, is_bot: true, first_name: bot.firstName } },
      };
      // Types the webhook subscribes to, in chats or shapes it never keeps.
      const subscribed: readonly Record<string, unknown>[] = [
        textMessage(11, "a channel's post, as a message", channel),
        { my_chat_member: { chat: channel, ...membership } },
        textMessage(12, "hello bot", privateChat),
        { my_chat_member: { chat: privateChat, ...membership, new_chat_member: { ...membership.new_chat_member, status: "kicked" } } },
        textMessage(0, "message id zero"),
      ];
      // Types outside the list, created while a previous holder's list was in force.
      const outside: readonly Record<string, unknown>[] = [
        { channel_post: { message_id: 13, date: at("2026-03-04T09:00:00Z"), chat: channel, text: "posted" } },
        { edited_channel_post: { message_id: 13, date: at("2026-03-04T09:00:00Z"), edit_date: at("2026-03-04T09:01:00Z"), chat: channel, text: "edited" } },
        { callback_query: { id: "4411", from: TOMAS, chat_instance: "-77", data: "pressed" } },
        { message_reaction: { chat: OPS, message_id: 14, date: at("2026-03-04T09:00:00Z"), old_reaction: [], new_reaction: [{ type: "emoji", emoji: "👍" }] } },
        { message_reaction_count: { chat: OPS, message_id: 14, date: at("2026-03-04T09:00:00Z"), reactions: [] } },
        { business_connection: { id: "b1", user: TOMAS, user_chat_id: TOMAS.id, date: at("2026-03-04T09:00:00Z"), is_enabled: true } },
        { business_message: { message_id: 15, date: at("2026-03-04T09:00:00Z"), chat: privateChat, text: "business" } },
        { edited_business_message: { message_id: 15, date: at("2026-03-04T09:00:00Z"), chat: privateChat, text: "business, edited" } },
        { deleted_business_messages: { business_connection_id: "b1", chat: privateChat, message_ids: [15] } },
        { inline_query: { id: "q1", from: TOMAS, query: "find", offset: "" } },
        { some_update_telegram_adds_next_year: { anything: true } },
      ];
      const shapes: readonly (readonly [Record<string, unknown>, "subscribed" | "outside"])[] = [
        ...subscribed.map((update) => [update, "subscribed"] as const),
        ...outside.map((update) => [update, "outside"] as const),
      ];

      const moved = await counted(async () => {
        // One at a time, each under its own capture: an ignored update is answered, and says nothing.
        for (const [update, list] of shapes) {
          const what = Object.keys(update)[0] ?? "?";
          if (list === "subscribed") expect(telegram.post(bot.id, update), what).toBeTypeOf("number");
          else telegram.postUnderPreviousList(bot.id, update);
          const { result: statuses, logs } = await logsDuring(() => telegram.deliverPending(bot.id));
          expect(statuses, what).toEqual([200]);
          expect(webhookLines(logs, "WARN"), what).toEqual([]);
          expect(webhookLines(logs, "ERROR"), what).toEqual([]);
          expect(logs.includes("[TelegramWebhook]"), `${what} wrote a webhook line`).toBe(false);
        }
      });

      // ⚠ A private message counts `ignored` too, and is the one shape answered with a body:
      // its content is never kept, and the bot's one reply rides in the answer — here, to a stranger, the
      // sentence for anything that is not a `/start`. Every other shape's answer is empty.
      expect(moved).toEqual({ ignored: shapes.length });
      expect(telegram.calls.filter((call) => call.via === "webhook-response")).toEqual([
        {
          botId: bot.id,
          method: "sendMessage",
          params: {
            chat_id: privateChat.id,
            text: "This bot only collects group chats for its owner's Moat8 Data Vault. Messages sent to it here are not kept.",
            link_preview_options: { is_disabled: true },
          },
          via: "webhook-response",
        },
      ]);
      expect(telegram.pending(bot.id)).toEqual([]);
      expect(await storedFor(connectionId)).toEqual(NOTHING);
    });
  });

  describe("the body is read raw, on this path alone", () => {
    /** A group message whose update is `bytes` long, padded with a keyboard the document never keeps. */
    const sized = (updateId: number, messageId: number, bytes: number): string => {
      const update: Record<string, unknown> = { update_id: updateId, ...textMessage(messageId, "a large update") };
      const base = JSON.stringify(update).length;
      const button = { text: "Open the runbook", url: "https://example.com/runbook" };
      const perButton = JSON.stringify(button).length + 1;
      const buttons = Math.max(0, Math.floor((bytes - base - 40) / perButton));
      const message = update.message as Record<string, unknown>;
      message.reply_markup = { inline_keyboard: [Array.from({ length: buttons }, () => button)] };
      return JSON.stringify(update);
    };

    it("stores a 300 kB update", async () => {
      const { bot, connectionId } = await aConnectedBot();
      const body = sized(31, 3101, 300_000);
      expect(Buffer.byteLength(body)).toBeGreaterThanOrEqual(299_000);

      expect(await telegram.deliverRaw(bot.id, body)).toEqual({ status: 200, body: "" });
      expect(await storedFor(connectionId)).toEqual({ groups: 1, chatIds: 1, messages: 1 });
    });

    it("answers 413 to a 2 MB body, before the handler, and writes nothing", async () => {
      const { bot, connectionId } = await aConnectedBot();
      const body = sized(32, 3201, 2_000_000);
      expect(Buffer.byteLength(body)).toBeGreaterThan(1_048_576);

      const moved = await counted(async () => {
        expect((await telegram.deliverRaw(bot.id, body)).status).toBe(413);
      });

      // The raw reader answered; the handler never ran, so no outcome moved.
      expect(moved).toEqual({});
      expect(await storedFor(connectionId)).toEqual(NOTHING);
    });

    it("answers 413 to a body that passes 1 MB mid-stream, sent in chunks with no length", async () => {
      const { bot, connectionId, secret } = await aConnectedBot();
      const body = Buffer.from(sized(33, 3301, 2_000_000));
      // 64 kB chunks with no `Content-Length`: the ceiling can only be met while reading, not declared.
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= body.length) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(body.subarray(offset, offset + 65_536)));
          offset += 65_536;
        },
      });

      const moved = await counted(async () => {
        const response = await fetch(`${api.baseUrl}${TELEGRAM_WEBHOOK_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", [SECRET_HEADER]: secret },
          body: stream,
          duplex: "half",
        } as RequestInit & { duplex: "half" });
        await response.arrayBuffer();
        expect(response.status).toBe(413);
      });

      expect(offset).toBeGreaterThanOrEqual(body.length);
      expect(moved).toEqual({});
      expect(await storedFor(connectionId)).toEqual(NOTHING);
    });

    it("still parses a JSON body sent to a Dashboard route", async () => {
      const fixture = await enrol();
      // Only a parsed body can reach the token grammar: an unparsed one would fail validation first.
      const response = await asBrowser(fixture, "/api/dashboard/connections/token", {
        source_type: TELEGRAM_UNDER_TEST,
        config: {},
        token: "not-a-bot-token",
      });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { details?: { reason?: string } }).details?.reason).toBe("token_rejected");
    });
  });

  describe("order and state", () => {

    it("keeps storing for a Connection that needs reconnecting — receiving is not reading", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      await api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, connectionId, "invalid_token", false);
      telegram.post(bot.id, textMessage(5101, "arrived while the token was dead"));

      expect(await telegram.deliverPending(bot.id)).toEqual([200]);

      expect(await storedFor(connectionId)).toEqual({ groups: 1, chatIds: 1, messages: 1 });
      const { rows } = await schema.query<{ state: string }>("select state from connections where id = $1", [connectionId]);
      expect(rows[0]?.state).toBe("needs_reconnect");
    });
  });

  describe("what the server logs", () => {
    const refuseMessages = async (): Promise<void> => {
      await schema.query(`
        create function refuse_telegram_messages() returns trigger language plpgsql as $$
        begin raise exception 'the store is down for Northwind Ops'; end $$`);
      await schema.query(
        "create trigger refuse_telegram_messages before insert on telegram_messages for each row execute function refuse_telegram_messages()",
      );
    };
    const acceptMessages = async (): Promise<void> => {
      await schema.query("drop trigger if exists refuse_telegram_messages on telegram_messages");
      await schema.query("drop function if exists refuse_telegram_messages()");
    };

    it("logs a failed store with the Connection id and safe error projection, and counts it failed", async () => {
      const { bot, connectionId } = await aConnectedBot();
      telegram.post(bot.id, textMessage(6101, "a message the store refuses"));
      await refuseMessages();
      let moved: Record<string, number>;
      let logs: string;
      try {
        ({ result: moved, logs } = await logsDuring(() =>
          counted(async () => {
            expect(await telegram.deliverPending(bot.id)).toEqual([500]);
          }),
        ));
      } finally {
        await acceptMessages();
      }

      expect(moved).toEqual({ failed: 1 });
      const [line, ...others] = webhookLines(logs, "ERROR");
      expect(others).toEqual([]);
      expect(line).toMatchObject({operation: "telegram_delivery_store_failed", connection_id: connectionId});
      // The synthetic trigger's arbitrary P0001 is outside the diagnostic SQLSTATE allowlist.
      expect(line).not.toHaveProperty("sqlstate");
      expect(await storedFor(connectionId)).toEqual(NOTHING);
    });

    it("never logs the secret, its hash, the body, any text, title or name, or any chat or user id", async () => {
      const { fixture, bot, connectionId, secret } = await aConnectedBot();
      const person = { id: 5_550_000_771, is_bot: false, first_name: "Oksana", last_name: "Vetrova", username: "ovetrova_ledger" };
      const group = { id: -1_001_987_650_771, type: "supergroup", title: "Ledger Close Q3" };
      const text = "reconcile the 8812 variance before Friday";
      const message = (messageId: number, words: string): Record<string, unknown> => ({
        message: { message_id: messageId, date: at("2026-03-04T10:00:00Z"), chat: group, from: person, text: words },
      });

      const { logs } = await logsDuring(async () => {
        // Stored, ignored, unparseable (quoting content), not found, and failed — every outcome here.
        telegram.post(bot.id, message(887_101, text));
        telegram.post(bot.id, textMessage(887_102, `${text} in private`, { id: person.id, type: "private", first_name: person.first_name }));
        expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
        const broken = JSON.stringify({ update_id: 3, message: { message_id: 887_103, date: 1, from: person, text } });
        expect((await telegram.deliverRaw(bot.id, broken)).status).toBe(200);
        expect((await strangerPost({ [SECRET_HEADER]: randomBytes(32).toString("base64url") })).status).toBe(404);
        telegram.post(bot.id, message(887_104, `${text}, again`));
        await refuseMessages();
        try {
          expect(await telegram.deliverPending(bot.id)).toEqual([500]);
        } finally {
          await acceptMessages();
        }
      });

      // The capture saw the webhook's own lines, so its silence below is not blindness.
      expect(webhookLines(logs, "WARN")).toHaveLength(1);
      expect(webhookLines(logs, "ERROR")).toHaveLength(1);
      expect(logs).toContain(connectionId);
      const forbidden = [
        secret,
        createHash("sha256").update(secret).digest("hex"),
        bot.token,
        text,
        "8812 variance",
        group.title,
        person.first_name,
        person.last_name,
        person.username,
        String(group.id),
        String(group.id).slice(1),
        String(person.id),
        "887101",
        "887103",
        "the store is down",
        fixture.scope.vaultId,
      ];
      for (const needle of forbidden) expect(logs.includes(needle), `the logs carry ${needle}`).toBe(false);
      expect(logs.toLowerCase()).not.toContain(SECRET_HEADER);
    });
  });
});

/** The webhook's messages from the HTTP role's JSON logger. */
function webhookLines(logs: string, level: "WARN" | "ERROR"): unknown[] {
  return logs.split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as {context?: string; level?: string; message?: unknown})
    .filter(line => line.context === "TelegramWebhook" && line.level === level.toLowerCase())
    .map(line => line.message);
}
