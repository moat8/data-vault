import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { UnusableCredential, tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { connectVia, isRenewable, permissionsUrlOf } from "../src/modules/ingestion/auth-kind.js";
import { pushDeliveryOf } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { TELEGRAM_SOURCE_TYPE } from "../src/modules/ingestion/sources/telegram/config.js";
import {
  ALLOW_GROUPS_OFF,
  BotCannotJoinGroups,
  BotTokenIsNotABot,
  BotTokenNotAccepted,
  DayNotInStore,
  NotATelegramObject,
  TelegramBotUnidentifiable,
  classifyTelegramError,
} from "../src/modules/ingestion/sources/telegram/errors.js";
import { BotApiError, callBotApi } from "../src/modules/ingestion/sources/telegram/telegram-api.js";
import { defineTelegramSource, telegramSource } from "../src/modules/ingestion/sources/telegram/telegram.js";
import { FetchHttpTransport, TransportFailure } from "../src/modules/ingestion/transport.js";
import { type FakeTelegram, startFakeTelegram } from "./support/fake-telegram.js";

/**
 * **The Telegram plugin's connect half, against the fake Bot API, with no database**. The whole connect — refusals, rows, the transaction — is
 * `integration/telegram-connect.test.ts`; this file holds the slots on their own: what `getMe`
 * decides, what the delivery sends, and the classifier's rows a connect reads.
 */

let telegram: FakeTelegram;

beforeAll(async () => {
  telegram = await startFakeTelegram();
});
afterAll(async () => telegram.close());
afterEach(() => telegram.resetCalls());

/** A session built exactly as the connect probe builds one: the pasted token, signed into the path. */
const sessionFor = (token: string): RuntimeSourceSession => {
  const plugin = defineTelegramSource(telegram.endpoints);
  return new RuntimeSourceSession({
    sourceType: TELEGRAM_SOURCE_TYPE,
    connectionId: "01920000-0000-7000-8000-000000000018",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [telegram.host], authorize: tokenAuthorizer(plugin.authKind, token) }),
    // As the runtime builds every session: the notices the plugin declares, and no others.
    declaredNotices: new Set(Object.keys(plugin.display.notices ?? {})),
  });
};

describe("the declarations [spec §1]", () => {
  it("is connected by a paste, not renewable, and names @BotFather as where the bot is managed", () => {
    expect(connectVia(telegramSource.authKind)).toBe("pasted_token");
    expect(isRenewable(telegramSource.authKind)).toBe(false);
    expect(permissionsUrlOf(telegramSource.authKind)).toBe("https://t.me/BotFather");
    expect(telegramSource.authKind.kind === "telegramPairing" && telegramSource.authKind.apiHosts).toEqual([
      "api.telegram.org",
    ]);
  });

  it("is pushOnly with a delivery, byObject, empty config, one bare-host budget and a five-minute floor", () => {
    expect(telegramSource.enumeration.kind).toBe("pushOnly");
    expect(pushDeliveryOf(telegramSource.enumeration)?.endpointPath).toBe("/api/telegram/webhook");
    expect(telegramSource.prepare).toBe("byObject");
    expect(telegramSource.configSchema.safeParse({}).success).toBe(true);
    expect(telegramSource.configSchema.safeParse({ gateOn: false }).success).toBe(false);
    expect(telegramSource.budget).toEqual({
      "api.telegram.org": { quota: "telegram-bot-api", capacity: 20, refillPerMinute: 600, costPerCall: 1 },
    });
    expect(telegramSource.minReadInterval).toEqual({ floorMs: 300_000, passMultiple: 0 });
    expect(telegramSource.selection).toBeNull();
  });

  it("refuses a Bot API base URL with a path, because the token is written in front of it", () => {
    expect(() => defineTelegramSource({ botApiBaseUrl: "https://api.telegram.org/v1" })).toThrow(/no path/);
    expect(() => defineTelegramSource({ botApiBaseUrl: "http://127.0.0.1:8081" })).not.toThrow();
  });

  it("will deliver only to an https origin on port 443, 80, 88 or 8443", () => {
    const delivery = pushDeliveryOf(telegramSource.enumeration);
    const accepts = (origin: string) => delivery?.acceptsOrigin(new URL(origin));

    expect(["https://v.test", "https://v.test:443", "https://v.test:80", "https://v.test:88", "https://v.test:8443"].map(accepts)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(["http://v.test", "https://v.test:8080", "http://localhost:3000"].map(accepts)).toEqual([false, false, false]);
  });
});

describe("providerAccount: one getMe, and what it decides [spec §3 step 5]", () => {
  it("answers the bot id, no owner, and the bot's username", async () => {
    const bot = telegram.addBot({ id: 7_000_000_001, username: "northwind_archive_bot" });

    const account = await defineTelegramSource(telegram.endpoints).providerAccount(sessionFor(bot.token));

    expect(account).toEqual({ account: "7000000001", credentialOwner: null, accountName: "northwind_archive_bot" });
    expect(telegram.calls.map((call) => call.method)).toEqual(["getMe"]);
    // The token travelled in the path and nowhere in the log.
    expect(telegram.sawTokenInPath(bot.token)).toBe(true);
    expect(JSON.stringify(telegram.calls)).not.toContain(bot.token);
  });

  it("refuses a token outside the safety grammar when the signer is built, before any call", () => {
    expect(() => tokenAuthorizer(telegramSource.authKind, "7000000001:abc/../getMe")).toThrow(UnusableCredential);
    expect(telegram.calls).toEqual([]);
  });

  it("turns a 404 on getMe into a rejected token, and refuses a non-bot and Allow Groups off", async () => {
    const plugin = defineTelegramSource(telegram.endpoints);
    const bot = telegram.addBot({ id: 7_000_000_002, username: "second_bot" });

    telegram.failNext({ status: 404, method: "getMe" });
    await expect(plugin.providerAccount(sessionFor(bot.token))).rejects.toBeInstanceOf(BotTokenNotAccepted);

    telegram.bot(bot.id).isBot = false;
    await expect(plugin.providerAccount(sessionFor(bot.token))).rejects.toBeInstanceOf(BotTokenIsNotABot);

    telegram.bot(bot.id).isBot = true;
    telegram.bot(bot.id).canJoinGroups = false;
    await expect(plugin.providerAccount(sessionFor(bot.token))).rejects.toBeInstanceOf(BotCannotJoinGroups);

    // Privacy mode on is a notice, never a refusal.
    telegram.bot(bot.id).canJoinGroups = true;
    telegram.bot(bot.id).canReadAllGroupMessages = false;
    const probing = sessionFor(bot.token);
    await expect(plugin.providerAccount(probing)).resolves.toMatchObject({ account: "7000000002" });
    expect(probing.raisedNotices).toEqual(["privacy_mode_on"]);

    // …and with privacy mode off, none.
    telegram.bot(bot.id).canReadAllGroupMessages = true;
    const clean = sessionFor(bot.token);
    await plugin.providerAccount(clean);
    expect(clean.raisedNotices).toEqual([]);
  });
});

describe("the Bot API client: every failure becomes one error", () => {
  const failureOf = async (call: Promise<unknown>): Promise<unknown> =>
    call.then(
      () => undefined,
      (error: unknown) => error,
    );

  it("carries the method, the status, the error code, a truncated description and both parameters", async () => {
    const bot = telegram.addBot({ id: 7_000_000_221, username: "client_bot_one" });
    telegram.failNext({
      status: 400,
      method: "getWebhookInfo",
      description: `Bad Request: ${"x".repeat(400)}`,
      parameters: { retry_after: 7, migrate_to_chat_id: -1_001_234_567_890 },
    });

    const error = await failureOf(callBotApi(sessionFor(bot.token), telegram.endpoints, "getWebhookInfo"));

    expect(error).toBeInstanceOf(BotApiError);
    expect(error).toMatchObject({
      method: "getWebhookInfo",
      status: 400,
      errorCode: 400,
      retryAfterSeconds: 7,
      migrateToChatId: -1_001_234_567_890,
    });
    expect((error as BotApiError).description).toBe(`Bad Request: ${"x".repeat(400)}`.slice(0, 200));
  });

  it("reads a 200 whose ok is not true, and a body that is not the Bot API's, as failures — never as answers", async () => {
    const bot = telegram.addBot({ id: 7_000_000_222, username: "client_bot_two" });

    telegram.okFalseOn200("getMe");
    const okFalse = await failureOf(callBotApi(sessionFor(bot.token), telegram.endpoints, "getMe"));
    expect(okFalse).toMatchObject({ method: "getMe", status: 200 });
    expect(classifyTelegramError(okFalse).kind).toBe("fatal");

    telegram.htmlError(502, "getMe");
    const html = await failureOf(callBotApi(sessionFor(bot.token), telegram.endpoints, "getMe"));
    expect(html).toMatchObject({ method: "getMe", status: 502, errorCode: undefined, description: "(no Bot API body)" });
    expect(classifyTelegramError(html).kind).toBe("retry");

    // A 2xx that does not parse at all — nothing the fake would send, so a transport that answers it.
    const garbled = new RuntimeSourceSession({
      sourceType: TELEGRAM_SOURCE_TYPE,
      connectionId: "01920000-0000-7000-8000-000000000022",
      cursor: undefined,
      mode: "full",
      signal: new AbortController().signal,
      http: new FetchHttpTransport({
        allowedHosts: ["api.test"],
        authorize: (request) => request,
        // A stubbed `fetch` is not a network, so the resolver is stubbed beside it.
        resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }],
        fetchImpl: async () => new Response("<html>not the Bot API</html>", { status: 200 }),
      }),
    });
    const unparseable = await failureOf(callBotApi(garbled, { botApiBaseUrl: "https://api.test" }, "getMe"));
    expect(unparseable).toMatchObject({ method: "getMe", status: 200, description: "(no Bot API body)" });
    expect(classifyTelegramError(unparseable).kind).toBe("fatal");
  });

  it("lets a dropped socket through as the transport threw it, which the classifier reads as fatal", async () => {
    const bot = telegram.addBot({ id: 7_000_000_223, username: "client_bot_three" });
    telegram.dropConnection("getMe");

    const dropped = await failureOf(callBotApi(sessionFor(bot.token), telegram.endpoints, "getMe"));

    expect(dropped).not.toBeInstanceOf(BotApiError);
    expect(classifyTelegramError(dropped).kind).toBe("fatal");
  });
});

describe("the delivery [spec §3 steps 5 and 8.8]", () => {
  it("reports where the bot delivers now, or null", async () => {
    const delivery = pushDeliveryOf(defineTelegramSource(telegram.endpoints).enumeration);
    const bot = telegram.addBot({ id: 7_000_000_003, username: "third_bot" });

    expect(await delivery?.registeredEndpoint(sessionFor(bot.token))).toBeNull();
    telegram.takeWebhook(bot.id, "https://hooks.example.net/x");
    expect(await delivery?.registeredEndpoint(sessionFor(bot.token))).toBe("https://hooks.example.net/x");
  });

  it("registers with the fixed update list, the secret, no max_connections and pending updates kept", async () => {
    const delivery = pushDeliveryOf(defineTelegramSource(telegram.endpoints).enumeration);
    const bot = telegram.addBot({ id: 7_000_000_004, username: "fourth_bot" });

    await delivery?.register(sessionFor(bot.token), { endpoint: "https://vault.test/api/telegram/webhook", secret: "s".repeat(43) });

    expect(telegram.callsTo("setWebhook").map((call) => call.params)).toEqual([
      {
        url: "https://vault.test/api/telegram/webhook",
        secret_token: "s".repeat(43),
        allowed_updates: ["message", "edited_message", "my_chat_member", "chat_member"],
        drop_pending_updates: false,
      },
    ]);
    expect(telegram.webhook(bot.id).url).toBe("https://vault.test/api/telegram/webhook");
  });

  it("throws on an ok: false answer, which must never read as success", async () => {
    const delivery = pushDeliveryOf(defineTelegramSource(telegram.endpoints).enumeration);
    const bot = telegram.addBot({ id: 7_000_000_005, username: "fifth_bot" });
    telegram.okFalseOn200("setWebhook");

    await expect(
      delivery?.register(sessionFor(bot.token), { endpoint: "https://vault.test/api/telegram/webhook", secret: "s".repeat(43) }),
    ).rejects.toBeInstanceOf(BotApiError);
  });

  it("unregisters with one deleteWebhook that drops what is queued", async () => {
    const delivery = pushDeliveryOf(defineTelegramSource(telegram.endpoints).enumeration);
    const bot = telegram.addBot({ id: 7_000_000_006, username: "sixth_bot" });
    await delivery?.register(sessionFor(bot.token), { endpoint: "https://vault.test/api/telegram/webhook", secret: "s".repeat(43) });
    telegram.post(bot.id, { message: { message_id: 1, date: 1_788_000_000, chat: { id: -1, type: "group", title: "G" } } });
    expect(telegram.pending(bot.id)).toHaveLength(1);
    telegram.resetCalls();

    await delivery?.unregister(sessionFor(bot.token));

    expect(telegram.calls.map((call) => [call.method, call.params])).toEqual([["deleteWebhook", { drop_pending_updates: true }]]);
    expect(telegram.webhook(bot.id).url).toBe("");
    expect(telegram.pending(bot.id)).toEqual([]);
  });

  it("throws when deleteWebhook does not answer ok, so the disconnect can say so in its warning", async () => {
    const delivery = pushDeliveryOf(defineTelegramSource(telegram.endpoints).enumeration);
    const bot = telegram.addBot({ id: 7_000_000_007, username: "seventh_bot" });
    telegram.okFalseOn200("deleteWebhook");

    await expect(delivery?.unregister(sessionFor(bot.token))).rejects.toBeInstanceOf(BotApiError);
  });
});

describe("the classifier's rows a connect reads [spec §10]", () => {
  const apiError = (method: string, status: number, extra: { retryAfterSeconds?: number; description?: string } = {}) =>
    new BotApiError({ method, status, errorCode: status, description: extra.description ?? "x", ...extra });

  it("reads Allow Groups off as forbidden, with the plugin's sentence as the reason", () => {
    expect(classifyTelegramError(new BotCannotJoinGroups())).toEqual({ kind: "forbidden", reason: ALLOW_GROUPS_OFF });
  });

  it("reads 429 as throttled with Telegram's retry-after, and 5xx as retry", () => {
    expect(classifyTelegramError(apiError("getMe", 429, { retryAfterSeconds: 7 }))).toMatchObject({
      kind: "throttled",
      retryAfterMs: 7000,
    });
    expect(classifyTelegramError(apiError("getMe", 429))).not.toHaveProperty("retryAfterMs");
    expect(classifyTelegramError(apiError("getWebhookInfo", 502)).kind).toBe("retry");
  });

  it("reads a 404 outside the probe, a bot-wide 400, and a transport failure as fatal — never a dead token", () => {
    expect(classifyTelegramError(apiError("getWebhookInfo", 404)).kind).toBe("fatal");
    expect(classifyTelegramError(apiError("setWebhook", 400)).kind).toBe("fatal");
    expect(classifyTelegramError(new TransportFailure({ method: "POST", url: "https://api.telegram.org/getMe" }, new Error("x"))).kind).toBe(
      "fatal",
    );
  });

  it("never branches on the description", () => {
    // A description that claims the token died does not make a 502 a stale credential.
    expect(classifyTelegramError(apiError("getMe", 502, { description: "Unauthorized" })).kind).toBe("retry");
  });

  it("writes every reason in Telegram's own form, with the outcome", () => {
    expect(classifyTelegramError(apiError("setWebhook", 400, { description: "Bad Request: bad webhook" })).reason).toBe(
      "Telegram answered setWebhook 400 (error_code 400): Bad Request: bad webhook [fatal]",
    );
    // …the probe's own three wrappers included.
    expect(classifyTelegramError(new BotTokenNotAccepted(apiError("getMe", 404, { description: "Not Found" }))).reason).toBe(
      "Telegram answered getMe 404 (error_code 404): Not Found [credentialStale]",
    );
    expect(classifyTelegramError(new BotTokenIsNotABot()).reason).toMatch(/^Telegram answered getMe 200: .+ \[credentialStale\]$/);
    expect(classifyTelegramError(new TelegramBotUnidentifiable())).toEqual({
      kind: "fatal",
      reason: expect.stringMatching(/^Telegram answered getMe 200: .+ \[fatal\]$/),
    });
  });
});

describe("the classifier's rows a prepare reads [spec §7, *A swept day*; §10]", () => {
  it("reads a day the store does not hold, and an address that is no Telegram object, as fatal — never a skip", () => {
    const day = { kind: "telegramDay", sourceObjectId: "1001234567890:2026-03-04" };
    expect(classifyTelegramError(new DayNotInStore(day))).toEqual({
      kind: "fatal",
      reason: "the Telegram store has no message for telegramDay 1001234567890:2026-03-04 [fatal]",
    });
    expect(classifyTelegramError(new NotATelegramObject({ kind: "telegramDay", sourceObjectId: "7000000001" }))).toEqual({
      kind: "fatal",
      reason: "telegramDay 7000000001 is not the address of a Telegram day or README [fatal]",
    });
  });
});
