import { createHash, randomBytes } from "node:crypto";
import {
  connectWithTokenResponseSchema,
  createPairingLinkResponseSchema,
  errorEnvelopeSchema,
  pairingStateResponseSchema,
} from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { MetricsService } from "../../src/platform/metrics/metrics.service.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { ensureConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { samples } from "../support/exposition.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, type FakeTelegramCall, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Link my Telegram account with a one-time link**.
 *
 * Driven from outside, as the spec's load-bearing seam asks: the test is the Owner's browser (connect,
 * *Create link*, the panel's read), Telegram (the fake delivering what a person sends the bot in a
 * private chat, and recording the method our webhook answers with as a response-body call), and a
 * stranger (a guessed code, a forwarded one, a race). What it observes is what the outside world can:
 * each HTTP answer, the reply Telegram was told to send, the panel's read, the outcome counter, the
 * log lines — and, where the promise is about storage (*only a hash is kept*, *nothing from a private
 * chat is stored*), the rows.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const PUSH_DELIVERIES_METRIC = "m8r_push_deliveries_total";

/** Synthetic people: the Owner and two strangers, with ids no port, date or count can hold. */
const OWNER = { id: 5_550_000_811, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const STRANGER = { id: 5_550_000_812, is_bot: false, first_name: "Radu", last_name: "Constantin", username: "rconstantin" };
const SECOND = { id: 5_550_000_813, is_bot: false, first_name: "Aiyana" };
const A_BOT = { id: 5_550_000_814, is_bot: true, first_name: "Relay", username: "northwind_relay_bot" };
const GROUP = { id: -1_001_987_650_811, type: "supergroup", title: "Northwind Ops" } as const;

/** The bot's four replies, the spec's words [Further Notes, *The bot's four private replies*]. */
const DONE = (firstName: string): string =>
  `Done — this bot now belongs to ${firstName}'s Moat8 Data Vault. Add it to a group you are in and Moat8 will collect that group. The bot never posts in your groups.`;
const ALREADY_LINKED = "You're already linked to this bot's Moat8 Data Vault. Add it to a group you are in to collect it.";
const DID_NOT_WORK =
  "This link didn't work — it may have expired or already been used. Open a new one on the bot's page in Moat8. This bot works only for its owner.";
const NOT_KEPT = "This bot only collects group chats for its owner's Moat8 Data Vault. Messages sent to it here are not kept.";

const at = (iso: string): number => Date.parse(iso) / 1000;

type Person = { readonly id: number; readonly is_bot: boolean; readonly first_name: string } & Record<string, unknown>;

describeIntegration("Telegram: link my Telegram account with a one-time link", () => {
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
      identity: { sub: `telegram-pairing-${seq}-${newUuidV7()}`, email: `telegram-pairing-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_600;
  const aBot = (): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `Northwind_Pairing_${nextBotId}_bot` });
  };

  const asBrowser = (fixture: TestAccountFixture, method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<Response> => {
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

  /** A signed-in Owner with a connected bot. */
  const aConnectedBot = async (): Promise<{ fixture: TestAccountFixture; bot: FakeBot; connectionId: string }> => {
    const fixture = await enrol();
    const bot = aBot();
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });
    expect(response.status).toBe(201);
    return { fixture, bot, connectionId: connectWithTokenResponseSchema.parse(await response.json()).connection_id };
  };

  const pairingPath = (connectionId: string): string => `/api/dashboard/connections/${connectionId}/pairing`;

  /** *Create link*, as the page presses it. Answers the code, read back out of the link. */
  const createLink = async (fixture: TestAccountFixture, connectionId: string, bot: FakeBot): Promise<string> => {
    const response = await asBrowser(fixture, "POST", pairingPath(connectionId));
    expect(response.status).toBe(201);
    const { link } = createPairingLinkResponseSchema.parse(await response.json());
    const match = new RegExp(`^https://t\\.me/${bot.username}\\?start=([A-Za-z0-9_-]{32})$`).exec(link);
    if (!match?.[1]) throw new Error(`not a start link: ${link}`);
    return match[1];
  };

  const readPairing = async (fixture: TestAccountFixture, connectionId: string) => {
    const response = await asBrowser(fixture, "GET", pairingPath(connectionId));
    expect(response.status).toBe(200);
    return pairingStateResponseSchema.parse(await response.json());
  };

  let nextMessageId = 100;
  /** What Telegram delivers when a person sends the bot a message in a private chat. */
  const privateMessage = (from: Person, text: string | undefined, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    nextMessageId += 1;
    return {
      message: {
        message_id: nextMessageId,
        date: at("2026-03-04T09:00:00Z"),
        chat: { id: from.id, type: "private", first_name: from.first_name },
        from,
        ...(text === undefined ? {} : { text }),
        ...extra,
      },
    };
  };

  /** Telegram delivers one private message; answers the one reply our webhook told it to send. */
  const send = async (bot: FakeBot, update: Record<string, unknown>): Promise<FakeTelegramCall> => {
    const before = replies().length;
    expect(telegram.post(bot.id, update)).toBeTypeOf("number");
    expect(await telegram.deliverPending(bot.id)).toEqual([200]);
    const sent = replies().slice(before);
    expect(sent).toHaveLength(1);
    return sent[0] as FakeTelegramCall;
  };

  /** Every method our webhook put in its answers — what Telegram was told to do — since the last reset. */
  const replies = (): readonly FakeTelegramCall[] => telegram.calls.filter((call) => call.via === "webhook-response");

  const sendMessageTo = (chatId: number, text: string) => ({
    method: "sendMessage",
    params: { chat_id: chatId, text, link_preview_options: { is_disabled: true } },
  });

  /** The bot row's pairing columns, as stored. */
  const pairingRow = async (connectionId: string) => {
    const { rows } = await schema.query<{
      pairing_code_sha256: string | null;
      pairing_code_expires_at: Date | null;
      paired_account_encrypted: Buffer | null;
      paired_at: Date | null;
    }>(
      `select pairing_code_sha256, pairing_code_expires_at, paired_account_encrypted, paired_at
         from telegram_bots where connection_id = $1`,
      [connectionId],
    );
    return rows[0];
  };

  /** Every Telegram store row that is not the bot's own: what a private message must never create. */
  const receivedRows = async (connectionId: string): Promise<number> =>
    Number(
      (
        await schema.query<{ n: string }>(
          `select ((select count(*) from telegram_groups where connection_id = $1)
                 + (select count(*) from telegram_chat_ids where connection_id = $1)
                 + (select count(*) from telegram_messages where connection_id = $1))::text as n`,
          [connectionId],
        )
      ).rows[0]?.n ?? "0",
    );

  const outcomes = async (): Promise<Record<string, number>> => {
    const found = samples(await api.app.get(MetricsService).render(), PUSH_DELIVERIES_METRIC);
    return Object.fromEntries(
      Object.entries(found).map(([labels, value]) => [/outcome="([^"]+)"/.exec(labels)?.[1] ?? labels, value]),
    );
  };

  describe("mint a link, press Start, and the account is linked", () => {
    it("requires linking before enabling the gate, then enables it for the linked account", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const path = pairingPath(connectionId);
      const refused = await asBrowser(fixture, "PUT", path, { gate_on: true });
      expect(refused.status).toBe(400);
      expect(errorEnvelopeSchema.parse(await refused.json()).error).toBe("validation_failed");
      expect((await readPairing(fixture, connectionId)).gate_on).toBe(false);

      const code = await createLink(fixture, connectionId, bot);
      await send(bot, privateMessage(OWNER, `/start ${code}`));
      const enabled = await asBrowser(fixture, "PUT", path, { gate_on: true });
      expect(enabled.status).toBe(200);
      expect(pairingStateResponseSchema.parse(await enabled.json())).toMatchObject({ gate_on: true, paired_account: { username: OWNER.username } });
      expect((await readPairing(fixture, connectionId)).gate_on).toBe(true);
    });

    it("links the account that pressed Start, confirms it through the webhook's answer, and the panel says so", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const before = await readPairing(fixture, connectionId);
      expect(before).toEqual({
        gate_on: false,
        paired_account: null,
        add_to_group_url: `https://t.me/${bot.username}?startgroup`,
      });
      telegram.resetCalls(); // the connect's own three calls

      const response = await asBrowser(fixture, "POST", pairingPath(connectionId));
      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const minted = createPairingLinkResponseSchema.parse(await response.json());
      const code = /\?start=([A-Za-z0-9_-]{32})$/.exec(minted.link)?.[1] ?? "";
      expect(minted.link).toBe(`https://t.me/${bot.username}?start=${code}`);
      // Fifteen minutes, from the server's clock.
      const lifetime = Date.parse(minted.expires_at) - Date.now();
      expect(lifetime).toBeGreaterThan(14 * 60_000);
      expect(lifetime).toBeLessThanOrEqual(15 * 60_000);
      // Minting called nobody: the link is built from the stored username.
      expect(telegram.calls).toEqual([]);

      const reply = await send(bot, privateMessage(OWNER, `/start ${code}`));
      expect(reply).toMatchObject({ botId: bot.id, ...sendMessageTo(OWNER.id, DONE(OWNER.first_name)) });

      const after = await readPairing(fixture, connectionId);
      expect(after.paired_account).toEqual({
        name: "Ilse Marchetti",
        username: OWNER.username,
        paired_at: expect.any(String),
      });
      expect(after.gate_on).toBe(false);
      // The code is spent: its hash and expiry are gone, and the account and its time are recorded.
      const row = await pairingRow(connectionId);
      expect(row?.pairing_code_sha256).toBeNull();
      expect(row?.pairing_code_expires_at).toBeNull();
      expect(row?.paired_account_encrypted).not.toBeNull();
      expect(row?.paired_at?.toISOString()).toBe(after.paired_account?.paired_at);
      // Nothing but the two replies' one method went to Telegram.
      expect(telegram.calls.map((call) => `${call.via} ${call.method}`)).toEqual(["webhook-response sendMessage"]);
    });

    it("accepts the start command addressed to the bot by name, in any case", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const code = await createLink(fixture, connectionId, bot);
      const reply = await send(bot, privateMessage(OWNER, `/start@${bot.username.toLowerCase()} ${code}`));
      expect(reply).toMatchObject(sendMessageTo(OWNER.id, DONE(OWNER.first_name)));
      expect((await readPairing(fixture, connectionId)).paired_account?.name).toBe("Ilse Marchetti");
    });

    it("links a different account with a new link, replacing the first", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      await send(bot, privateMessage(OWNER, `/start ${await createLink(fixture, connectionId, bot)}`));
      const first = await readPairing(fixture, connectionId);

      const reply = await send(bot, privateMessage(SECOND, `/start ${await createLink(fixture, connectionId, bot)}`));
      expect(reply).toMatchObject(sendMessageTo(SECOND.id, DONE(SECOND.first_name)));
      const second = await readPairing(fixture, connectionId);
      expect(second.paired_account).toMatchObject({ name: "Aiyana", username: null });
      expect(Date.parse(second.paired_account?.paired_at ?? "")).toBeGreaterThanOrEqual(
        Date.parse(first.paired_account?.paired_at ?? ""),
      );
      // The first account is not linked any more: its messages get the stranger's answers.
      expect(await send(bot, privateMessage(OWNER, "hello"))).toMatchObject(sendMessageTo(OWNER.id, NOT_KEPT));
    });
  });

  describe("a code that does not work", () => {
    it("answers a wrong, expired, reused or superseded code with the one sentence, and records nothing", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();

      // Wrong: a well-formed code nobody minted.
      const live = await createLink(fixture, connectionId, bot);
      const wrong = randomBytes(24).toString("base64url");
      expect(await send(bot, privateMessage(STRANGER, `/start ${wrong}`))).toMatchObject(sendMessageTo(STRANGER.id, DID_NOT_WORK));
      expect((await readPairing(fixture, connectionId)).paired_account).toBeNull();
      // The live code survived the wrong guess.
      expect((await pairingRow(connectionId))?.pairing_code_sha256).toBe(createHash("sha256").update(live).digest("hex"));

      // Superseded: a second link kills the first.
      const newer = await createLink(fixture, connectionId, bot);
      expect(await send(bot, privateMessage(OWNER, `/start ${live}`))).toMatchObject(sendMessageTo(OWNER.id, DID_NOT_WORK));
      expect((await readPairing(fixture, connectionId)).paired_account).toBeNull();

      // Expired: the clock passes the code's fifteen minutes.
      await schema.query(
        "update telegram_bots set pairing_code_expires_at = now() - interval '1 second' where connection_id = $1",
        [connectionId],
      );
      expect(await send(bot, privateMessage(OWNER, `/start ${newer}`))).toMatchObject(sendMessageTo(OWNER.id, DID_NOT_WORK));
      expect((await readPairing(fixture, connectionId)).paired_account).toBeNull();

      // Reused: a code that already linked the Owner does nothing for anyone else.
      const used = await createLink(fixture, connectionId, bot);
      await send(bot, privateMessage(OWNER, `/start ${used}`));
      const linked = await readPairing(fixture, connectionId);
      expect(await send(bot, privateMessage(STRANGER, `/start ${used}`))).toMatchObject(sendMessageTo(STRANGER.id, DID_NOT_WORK));
      expect(await readPairing(fixture, connectionId)).toEqual(linked);
    });

    it("answers Telegram retrying the linking /start with 'already linked'", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const code = await createLink(fixture, connectionId, bot);
      const updateId = telegram.post(bot.id, privateMessage(OWNER, `/start ${code}`));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const linked = await readPairing(fixture, connectionId);

      // Our first 200 never reached Telegram: it sends the same update again, byte for byte.
      telegram.redeliver(bot.id, updateId ?? -1);
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(replies().map((call) => call.params.text)).toEqual([DONE(OWNER.first_name), ALREADY_LINKED]);
      expect(await readPairing(fixture, connectionId)).toEqual(linked);
    });

    it("links exactly one of two people racing with the right code", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const code = await createLink(fixture, connectionId, bot);
      telegram.post(bot.id, privateMessage(OWNER, `/start ${code}`));
      telegram.post(bot.id, privateMessage(STRANGER, `/start ${code}`));

      expect(await telegram.deliverPendingConcurrently(bot.id)).toEqual([200, 200]);

      const texts = replies().map((call) => `${String(call.params.chat_id)} ${String(call.params.text)}`);
      expect(texts).toHaveLength(2);
      const winner = texts.some((text) => text === `${OWNER.id} ${DONE(OWNER.first_name)}`) ? OWNER : STRANGER;
      const loser = winner === OWNER ? STRANGER : OWNER;
      expect(texts.sort()).toEqual(
        [`${winner.id} ${DONE(winner.first_name)}`, `${loser.id} ${DID_NOT_WORK}`].sort(),
      );
      expect((await readPairing(fixture, connectionId)).paired_account?.username).toBe(winner.username);
    });
  });

  describe("what is not a pairing attempt", () => {
    it("never takes the code inside a longer message, forwarded, via a bot, or from a bot", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const code = await createLink(fixture, connectionId, bot);
      const hash = createHash("sha256").update(code).digest("hex");

      const shapes: readonly [string, Record<string, unknown>, string][] = [
        ["inside a longer message", privateMessage(OWNER, `my code is ${code}, thanks`), NOT_KEPT],
        ["with text after it", privateMessage(OWNER, `/start ${code} please`), DID_NOT_WORK],
        [
          "forwarded",
          privateMessage(OWNER, `/start ${code}`, {
            forward_origin: { type: "user", date: at("2026-03-04T08:59:00Z"), sender_user: STRANGER },
          }),
          DID_NOT_WORK,
        ],
        ["via a bot", privateMessage(OWNER, `/start ${code}`, { via_bot: A_BOT }), DID_NOT_WORK],
        ["from a bot", privateMessage(A_BOT, `/start ${code}`), DID_NOT_WORK],
      ];
      for (const [what, update, answer] of shapes) {
        const reply = await send(bot, update);
        const chatId = (update.message as { chat: { id: number } }).chat.id;
        expect(reply, what).toMatchObject(sendMessageTo(chatId, answer));
      }

      // The code is still live and unspent: none of those was an attempt.
      expect(await readPairing(fixture, connectionId)).toMatchObject({ paired_account: null });
      expect((await pairingRow(connectionId))?.pairing_code_sha256).toBe(hash);
      expect(await send(bot, privateMessage(OWNER, `/start ${code}`))).toMatchObject(sendMessageTo(OWNER.id, DONE(OWNER.first_name)));
    });
  });

  describe("nothing from a private chat is kept", () => {
    it("stores no private message, ignores an edited one with no reply, and counts every private delivery as ignored", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const code = await createLink(fixture, connectionId, bot);
      const counted = await outcomes();

      await send(bot, privateMessage(STRANGER, "what is this bot?"));
      await send(bot, privateMessage(STRANGER, undefined, { photo: [{ file_id: "AgAD-never-kept", width: 90, height: 90 }] }));
      await send(bot, privateMessage(OWNER, `/start ${code}`));
      await send(bot, privateMessage(OWNER, "thanks"));
      const edited = privateMessage(OWNER, "thanks, edited").message as Record<string, unknown>;
      expect(telegram.post(bot.id, { edited_message: { ...edited, edit_date: at("2026-03-04T09:05:00Z") } })).toBeTypeOf("number");
      const { result: statuses, logs } = await logsDuring(() => telegram.deliverPending(bot.id));
      expect(statuses).toEqual([200]);
      expect(logs.includes("[TelegramWebhook]")).toBe(false);

      expect(replies().map((call) => call.params.text)).toEqual([NOT_KEPT, NOT_KEPT, DONE(OWNER.first_name), ALREADY_LINKED]);
      expect(await receivedRows(connectionId)).toBe(0);
      const after = await outcomes();
      expect((after.ignored ?? 0) - (counted.ignored ?? 0)).toBe(5);
      expect((after.stored ?? 0) - (counted.stored ?? 0)).toBe(0);

      // A group message still lands, and is not answered: the bot never posts in groups.
      telegram.post(bot.id, {
        message: { message_id: 7001, date: at("2026-03-04T09:10:00Z"), chat: GROUP, from: OWNER, text: "morning" },
      });
      const before = replies().length;
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(replies()).toHaveLength(before);
      expect(await receivedRows(connectionId)).toBeGreaterThan(0);
    });
  });

  describe("the code is kept only as a hash", () => {
    it("stores the code's SHA-256 alone, never returns it from a read, and never logs it or the account's names", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();

      const { result: code, logs } = await logsDuring(async () => {
        const minted = await createLink(fixture, connectionId, bot);
        const row = await pairingRow(connectionId);
        expect(row?.pairing_code_sha256).toBe(createHash("sha256").update(minted).digest("hex"));
        const read = await asBrowser(fixture, "GET", pairingPath(connectionId));
        expect(await read.text()).not.toContain(minted);
        await send(bot, privateMessage(OWNER, `/start ${minted}`));
        await send(bot, privateMessage(STRANGER, `/start ${minted}`));
        const after = await asBrowser(fixture, "GET", pairingPath(connectionId));
        expect(await after.text()).not.toContain(minted);
        return minted;
      });

      // No stored row holds the code in any form but its hash: not the bot row, not a sealed column.
      const { rows } = await schema.query<{ dump: string }>(
        "select row_to_json(b)::text as dump from telegram_bots b where connection_id = $1",
        [connectionId],
      );
      expect(rows[0]?.dump).not.toContain(code);
      expect(rows[0]?.dump).not.toContain(Buffer.from(code).toString("hex"));
      // The paired account is sealed: neither name is readable in the row.
      for (const name of [OWNER.first_name, OWNER.last_name, OWNER.username]) {
        expect(rows[0]?.dump).not.toContain(Buffer.from(name).toString("hex"));
        expect(rows[0]?.dump).not.toContain(name);
      }
      const forbidden = [
        code,
        createHash("sha256").update(code).digest("hex"),
        OWNER.first_name,
        OWNER.last_name,
        OWNER.username,
        STRANGER.first_name,
        String(OWNER.id),
        String(STRANGER.id),
        bot.token,
      ];
      for (const needle of forbidden) expect(logs.includes(needle), `the logs carry ${needle}`).toBe(false);
    });
  });

  describe("who may pair, and which Connections have a pairing", () => {
    it("requires a fresh step-up to create a link, and not to read the panel", async () => {
      const { fixture, connectionId } = await aConnectedBot();
      await schema.query("update sessions set authenticated_at = now() - interval '2 hours' where account_id = $1", [
        fixture.accountId,
      ]);

      const refused = await asBrowser(fixture, "POST", pairingPath(connectionId));
      expect(refused.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await refused.json()).error).toBe("step_up_required");
      expect((await pairingRow(connectionId))?.pairing_code_sha256).toBeNull();

      expect((await asBrowser(fixture, "GET", pairingPath(connectionId))).status).toBe(200);
    });

    it("answers 404 for another Vault's bot, a Connection with no bot, a disconnected bot and an unknown id", async () => {
      const mine = await aConnectedBot();
      const theirs = await aConnectedBot();
      const slack = await ensureConnection(schema, mine.fixture.scope, newUuidV7(), "slack");
      const gone = await aConnectedBot();
      expect((await asBrowser(gone.fixture, "POST", `/api/dashboard/connections/${gone.connectionId}/disconnect`)).status).toBe(200);

      const cases: readonly [string, TestAccountFixture, string][] = [
        ["another Vault's bot", mine.fixture, theirs.connectionId],
        ["a Connection of another Source", mine.fixture, slack],
        ["a disconnected bot", gone.fixture, gone.connectionId],
        ["an unknown id", mine.fixture, newUuidV7()],
        ["not an id", mine.fixture, "not-a-uuid"],
      ];
      for (const [what, fixture, connectionId] of cases) {
        for (const method of ["GET", "POST"] as const) {
          const response = await asBrowser(fixture, method, pairingPath(connectionId));
          expect(response.status, `${method} ${what}`).toBe(404);
          expect(errorEnvelopeSchema.parse(await response.json()).error, `${method} ${what}`).toBe("not_found");
        }
      }
      // The other Vault's bot was not touched by the refused mint.
      expect((await pairingRow(theirs.connectionId))?.pairing_code_sha256).toBeNull();
    });
  });
});
