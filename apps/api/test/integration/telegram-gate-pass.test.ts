import { connectWithTokenResponseSchema, errorEnvelopeSchema, pairingStateResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { ensureConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { type TelegramGroupChat, type TelegramPerson, botMembership, pairAccount, switchGate } from "../support/telegram-gate.js";

/**
 * **The read's gate pass, and the switch**.
 *
 * Driven from outside: the test is the Owner's browser (connect, *Create link*, the switch), Telegram (the
 * fake delivering adds and messages, and answering `getChatMember` and `leaveChat` from its scripted
 * members and failures), and a Device (pulse, Manifest). What it observes is what the outside world can:
 * **what Telegram was asked to do**, and when; the files; the route's answers — and, where the promise is
 * about the gate's own verdict, the group's row.
 *
 * ⚠ **Time is arranged, never waited for**: ten minutes, an hour and a day cannot pass here, so a test
 * moves a group's recorded times back by SQL (`aged`), marked where it stands — the rows the next read then
 * judges, never a verdict written for it.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";

/** Synthetic people: the Owner, whose account is paired, and a stranger who adds the bot. */
const OWNER: TelegramPerson = { id: 5_550_000_301, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const STRANGER: TelegramPerson = { id: 5_550_000_302, is_bot: false, first_name: "Radu", last_name: "Constantin" };

interface ManifestPage {
  readonly items: { readonly path: string; readonly kind: string }[];
  readonly manifest_version: string;
}

/**
 * **Telegram's next date**, in Unix seconds: now, rounded up — so a free signal delivered after pairing is
 * newer than it, as it would be in the world (a fixed date in March would read as "checked before the
 * current pairing" to every read) — and always a second after the last one, so two signals are never of
 * one second, which the gate would weigh as no newer.
 */
let clock = 0;
const tick = (): number => {
  clock = Math.max(clock + 1, Math.ceil(Date.now() / 1000));
  return clock;
};
const nowIso = (): string => new Date(tick() * 1000).toISOString();

describeIntegration("Telegram: the read's gate pass, and the switch", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    api.app.get(SourceRegistry).register({
      ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN),
      sourceType: TELEGRAM_UNDER_TEST,
      instructions: undefined,
    } as SourcePlugin);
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
      identity: { sub: `telegram-gate-pass-${seq}-${newUuidV7()}`, email: `telegram-gate-pass-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  let nextBotId = 7_000_000_300;
  let nextGroupId = -4_555_000_300;

  /** A signed-in Owner with a connected bot, the switch explicitly on, the Owner's account linked. */
  const aPairedBot = async (): Promise<{ fixture: TestAccountFixture; bot: FakeBot; connectionId: string }> => {
    const fixture = await enrol();
    nextBotId += 1;
    const bot = telegram.addBot({ id: nextBotId, username: `northwind_pass_${nextBotId}_bot` });
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    await pair(fixture, connectionId, bot);
    expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
    return { fixture, bot, connectionId };
  };

  const pair = (fixture: TestAccountFixture, connectionId: string, bot: FakeBot) =>
    pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: OWNER });

  const aGroup = (title: string): TelegramGroupChat => {
    nextGroupId -= 1;
    return { id: nextGroupId, type: "group", title };
  };

  let nextMessageId = 100;
  const said = (chat: TelegramGroupChat, from: TelegramPerson, text: string): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: tick(), chat, from, text } };
  };
  const service = (chat: TelegramGroupChat, from: TelegramPerson, event: Record<string, unknown>): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: tick(), chat, from, ...event } };
  };

  /** Telegram delivers these updates, in this order; every one is answered `200`. */
  const deliver = async (bot: FakeBot, ...updates: Record<string, unknown>[]): Promise<void> => {
    for (const update of updates) expect(telegram.post(bot.id, update), JSON.stringify(Object.keys(update))).toBeTypeOf("number");
    expect(await telegram.deliverPending(bot.id)).toEqual(updates.map(() => 200));
  };

  /** A group someone added the bot to, with its first message. */
  const added = (bot: FakeBot, chat: TelegramGroupChat, by: TelegramPerson) =>
    deliver(bot, botMembership({ chat, bot, by, date: nowIso() }), said(chat, by, `Hello, ${chat.title}.`));

  /** The owner gate's calls Telegram received, as `<method> <chat id>`, in order. */
  const gateCalls = (): string[] =>
    telegram.calls
      .filter((call) => call.via === "http" && (call.method === "getChatMember" || call.method === "leaveChat"))
      .map((call) => `${call.method} ${String(call.params.chat_id)}`);
  const asked = (chat: TelegramGroupChat): string => `getChatMember ${chat.id}`;
  const left = (chat: TelegramGroupChat): string => `leaveChat ${chat.id}`;

  /** The group's gate columns, as stored — the gate's own promise about a group. */
  const gateOf = async (connectionId: string, chat: TelegramGroupChat) => {
    const { rows } = await schema.query<{
      admission: string;
      admission_reason: string;
      leave_outcome: string | null;
      held: string;
      all: string;
    }>(
      `select g.admission, g.admission_reason, g.leave_outcome,
              (select count(*) from telegram_messages m where m.group_id = g.id and m.held)::text as held,
              (select count(*) from telegram_messages m where m.group_id = g.id)::text as all
         from telegram_groups g where g.connection_id = $1 and g.file_key = $2`,
      [connectionId, chat.id],
    );
    const row = rows[0];
    if (row === undefined) throw new Error(`no group ${chat.title}`);
    return { admission: row.admission, reason: row.admission_reason, leave: row.leave_outcome, held: Number(row.held), all: Number(row.all) };
  };

  /**
   * ⚠ **Arranged time**: moves one group's recorded times back — `columns` each by `interval` — so the next
   * read judges a group whose last attempt, check or leave is that old.
   */
  const aged = async (
    connectionId: string,
    chat: TelegramGroupChat,
    interval: string,
    columns: readonly ("gate_attempt_at" | "gate_checked_at" | "leave_attempt_at" | "admission_at")[],
  ): Promise<void> => {
    const set = columns.map((column) => `${column} = ${column} - interval '${interval}'`);
    const { rows } = await schema.query(
      `update telegram_groups set ${set.join(", ")} where connection_id = $1 and file_key = $2 returning id`,
      [connectionId, chat.id],
    );
    expect(rows).toHaveLength(1);
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const connectionRow = async (connectionId: string) =>
    (
      await schema.query<{ state: string; last_read_outcome: string | null }>(
        "select state, last_read_outcome from connections where id = $1",
        [connectionId],
      )
    ).rows[0];

  /**
   * **One more complete refresh job, past Telegram's five-minute floor**, by moving the last attempt's
   * stamps back — `telegram-read-health.test.ts`'s argument. Waiting for the queues to settle (`support/queue.ts`) is
   * waiting for the whole job, whether this Connection's read landed or failed.
   */
  const read = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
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

  const dayPathOf = (bot: FakeBot, chat: TelegramGroupChat): string => {
    const key = String(-chat.id);
    const date = new Date().toISOString().slice(0, 10);
    return `telegram/${bot.username}__${bot.id}/${chat.title}__${key}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${key}_${date}.md`;
  };

  describe("the switch, through the pairing PUT", () => {
    it("requires a fresh step-up in both directions, answers the pairing read, and takes nothing but the switch", async () => {
      const { fixture, connectionId } = await aPairedBot();
      const path = `/api/dashboard/connections/${connectionId}/pairing`;

      const off = await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false });
      expect(off.status).toBe(200);
      expect(pairingStateResponseSchema.parse(await off.json())).toMatchObject({ gate_on: false, paired_account: { name: "Ilse Marchetti" } });
      expect(pairingStateResponseSchema.parse(await (await asBrowser(fixture, "GET", path)).json()).gate_on).toBe(false);

      // No confirmation flag rides along: the warning is the web client's, and the write destroys nothing.
      expect((await asBrowser(fixture, "PUT", path, { gate_on: true, confirm: true })).status).toBe(400);
      expect((await asBrowser(fixture, "PUT", path, {})).status).toBe(400);

      await schema.query("update sessions set authenticated_at = now() - interval '2 hours' where account_id = $1", [
        fixture.accountId,
      ]);
      for (const on of [true, false]) {
        const refused = await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on });
        expect(refused.status, `turning it ${on ? "on" : "off"}`).toBe(403);
        expect(errorEnvelopeSchema.parse(await refused.json()).error).toBe("step_up_required");
      }
      // Still off: neither refused write landed.
      expect(pairingStateResponseSchema.parse(await (await asBrowser(fixture, "GET", path)).json()).gate_on).toBe(false);
    });

    it("answers 404 for another Vault's bot, a Connection with no bot and an unknown id", async () => {
      const mine = await aPairedBot();
      const theirs = await aPairedBot();
      const slack = await ensureConnection(schema, mine.fixture.scope, newUuidV7(), "slack");
      for (const [what, connectionId] of [
        ["another Vault's bot", theirs.connectionId],
        ["a Connection of another Source", slack],
        ["an unknown id", newUuidV7()],
      ] as const) {
        const response = await switchGate({ baseUrl: api.baseUrl, fixture: mine.fixture, connectionId, on: false });
        expect(response.status, what).toBe(404);
      }
      expect(pairingStateResponseSchema.parse(await (await asBrowser(theirs.fixture, "GET", `/api/dashboard/connections/${theirs.connectionId}/pairing`)).json()).gate_on).toBe(true);
    });

    it("turned off, collects every waiting group and renders its held messages in the same read, with no call; refused and stopped groups stay", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const waiting = aGroup("Harbour Watch");
      const refused = aGroup("Gannet Rock");
      const stopped = aGroup("Tern Hall");
      // A stranger's group whose check keeps failing: pending, its messages held.
      telegram.failNext({ status: 500, method: "getChatMember" });
      await added(bot, waiting, STRANGER);
      expect(await gateOf(connectionId, waiting)).toMatchObject({ admission: "pending", reason: "check_failed", held: 1 });
      // A stranger's group the Owner is not in: refused, and the bot left.
      await added(bot, refused, STRANGER);
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", leave: "left" });
      // The Owner's group she then left: stopped.
      await added(bot, stopped, OWNER);
      await deliver(bot, service(stopped, OWNER, { left_chat_member: OWNER }));
      expect(await gateOf(connectionId, stopped)).toMatchObject({ admission: "stopped", reason: "paired_account_left" });

      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);
      // The switch writes the switch alone: nothing moves until the next update or read.
      expect(await gateOf(connectionId, waiting)).toMatchObject({ admission: "pending", held: 1 });
      telegram.resetCalls();

      await read(fixture, connectionId);
      expect(await gateOf(connectionId, waiting)).toMatchObject({ admission: "collecting", reason: "gate_off", held: 0 });
      // Released and rendered in this very read: the pass runs before the change set.
      expect((await manifestNow(fixture)).items.map((item) => item.path)).toContain(dayPathOf(bot, waiting));
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", reason: "paired_account_not_member" });
      expect(await gateOf(connectionId, stopped)).toMatchObject({ admission: "stopped", reason: "paired_account_left" });
      // Off is no check and no leave.
      expect(gateCalls()).toEqual([]);
    });

    it("turned on, checks the groups collected while it was off at the next read: a non-member's group stops, and the bot stays", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);
      const hers = aGroup("Northwind Ops");
      const theirs = aGroup("Quay Logistics");
      telegram.setMember(hers.id, OWNER.id, { status: "member" });
      await added(bot, hers, STRANGER);
      await added(bot, theirs, STRANGER);
      expect(await gateOf(connectionId, theirs)).toMatchObject({ admission: "collecting", reason: "gate_off" });
      expect(gateCalls()).toEqual([]);

      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
      expect(gateCalls()).toEqual([]);
      await read(fixture, connectionId);

      expect(gateCalls().sort()).toEqual([asked(hers), asked(theirs)].sort());
      expect(await gateOf(connectionId, hers)).toMatchObject({ admission: "collecting", reason: "paired_account_is_member" });
      // Forward-only: never refused, never left.
      expect(await gateOf(connectionId, theirs)).toMatchObject({ admission: "stopped", reason: "paired_account_not_member" });
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });
  });

  describe("the read's first verdict", () => {
    it("gives a waiting group its first verdict at the read: not a member → refused, its held messages deleted, and the bot leaves once", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const strangers = aGroup("Gull Point");
      telegram.failNext({ status: 500, method: "getChatMember" });
      await added(bot, strangers, STRANGER);
      await deliver(bot, said(strangers, STRANGER, "Still no word?"));
      expect(await gateOf(connectionId, strangers)).toMatchObject({ admission: "pending", reason: "check_failed", held: 2 });

      // ⚠ Arranged: the failed check is eleven minutes old, and the group spoke since.
      await aged(connectionId, strangers, "11 minutes", ["gate_attempt_at"]);
      telegram.resetCalls();
      await read(fixture, connectionId);
      // Leave only on proof: Telegram answered that the Owner is not in it.
      expect(gateCalls()).toEqual([asked(strangers), left(strangers)]);
      expect(await gateOf(connectionId, strangers)).toMatchObject({
        admission: "refused",
        reason: "paired_account_not_member",
        leave: "left",
        all: 0,
      });
      expect((await manifestNow(fixture)).items.map((item) => item.path)).not.toContain(dayPathOf(bot, strangers));

      telegram.resetCalls();
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([]);
    });

  });

  describe("owed leaves", () => {
    it("retries a failed leave at most hourly while the bot is there, and a 403 counts as left", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const refused = aGroup("Osprey Point");
      telegram.failNext({ status: 500, method: "leaveChat" });
      await added(bot, refused, STRANGER);
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", leave: "failed" });
      telegram.resetCalls();

      // Within the hour: not again.
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([]);

      // ⚠ Arranged: the failed leave is an hour and a minute old. It fails again, and is owed again.
      await aged(connectionId, refused, "61 minutes", ["leave_attempt_at"]);
      telegram.failNext({ status: 500, method: "leaveChat" });
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([left(refused)]);
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", leave: "failed" });

      // ⚠ Arranged: another hour. Telegram answers 403 — the bot is already out.
      await aged(connectionId, refused, "61 minutes", ["leave_attempt_at"]);
      telegram.resetCalls();
      telegram.failNext({ status: 403, method: "leaveChat", description: "Forbidden: bot is not a member of the supergroup chat" });
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([left(refused)]);
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", leave: "left" });

      // Left for good: never again.
      await aged(connectionId, refused, "2 hours", ["leave_attempt_at"]);
      telegram.resetCalls();
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([]);
    });
  });

  describe("errors in the pass", () => {
    /**
     * An owed leave and two groups collected while the switch was off, then the switch on — the pass's
     * three calls, in the order the arranged attempts give them: the leave, then the two checks.
     */
    const aLeaveAndTwoChecks = async () => {
      const paired = await aPairedBot();
      const { fixture, bot, connectionId } = paired;
      const refused = aGroup("Osprey Point");
      telegram.failNext({ status: 500, method: "leaveChat" });
      await added(bot, refused, STRANGER);
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);
      const first = aGroup("First Light");
      const second = aGroup("Second Watch");
      for (const chat of [first, second]) {
        await added(bot, chat, STRANGER);
        telegram.setMember(chat.id, OWNER.id, { status: "member" });
      }
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
      // ⚠ Arranged: the failed leave two hours old, the checks' last attempts thirty and fifteen minutes.
      await aged(connectionId, refused, "2 hours", ["leave_attempt_at"]);
      await schema.query(
        `update telegram_groups set gate_attempt_at = now() - (case file_key when $2 then 30 else 15 end) * interval '1 minute'
          where connection_id = $1 and file_key in ($2, $3)`,
        [connectionId, first.id, second.id],
      );
      telegram.resetCalls();
      return { ...paired, refused, first, second };
    };

    it("keeps one group's error to that group: the rest are decided, and the read lands", async () => {
      const { fixture, connectionId, refused, first, second } = await aLeaveAndTwoChecks();
      telegram.failNext({ status: 500, method: "getChatMember" });
      const { logs } = await logsDuring(() => read(fixture, connectionId));
      expect(gateCalls()).toEqual([left(refused), asked(first), asked(second)]);
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", leave: "left" });
      // Asked, not answered: it stays as it was, and is asked again in ten minutes.
      expect(await gateOf(connectionId, first)).toMatchObject({ admission: "collecting", reason: "gate_off" });
      expect(await gateOf(connectionId, second)).toMatchObject({ admission: "collecting", reason: "paired_account_is_member" });
      expect(await connectionRow(connectionId)).toMatchObject({ state: "active", last_read_outcome: null });
      expect(logs).toContain(`connection ${connectionId}: the gate pass met 1 error(s) of one group each (retry)`);
      // Nothing Telegram said, and no id, reaches a log line.
      for (const needle of [String(refused.id), String(first.id), String(second.id), String(OWNER.id), "scripted 500"]) {
        expect(logs.includes(needle), `the logs carry ${needle}`).toBe(false);
      }
    });

    it("ends the pass at a throttle, keeping what it did: the retry asks only what is left", async () => {
      const { fixture, connectionId, refused, first, second } = await aLeaveAndTwoChecks();
      telegram.throttle({ retryAfter: 1, method: "getChatMember" });
      const { logs } = await logsDuring(() => read(fixture, connectionId));
      expect(logs).toContain(`connection ${connectionId} (${TELEGRAM_UNDER_TEST}): attempt 1 ended throttled`);
      // Attempt one: the leave, then the throttled check — the second never asked. Attempt two: the leave
      // is not owed again, and the throttled check wrote nothing, so it is asked again, then the second.
      expect(gateCalls()).toEqual([left(refused), asked(first), asked(first), asked(second)]);
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", leave: "left" });
      expect(await gateOf(connectionId, first)).toMatchObject({ admission: "collecting", reason: "paired_account_is_member" });
      expect(await gateOf(connectionId, second)).toMatchObject({ admission: "collecting", reason: "paired_account_is_member" });
      expect((await connectionRow(connectionId))?.state).toBe("active");
    });

    it("ends the pass at a dead token, keeping what it did: the Connection needs a new token", async () => {
      const { fixture, connectionId, refused, first, second } = await aLeaveAndTwoChecks();
      telegram.failNext({ status: 401, method: "getChatMember", description: "Unauthorized" });
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([left(refused), asked(first)]);
      expect((await connectionRow(connectionId))?.state).toBe("needs_reconnect");
      expect(await gateOf(connectionId, refused)).toMatchObject({ admission: "refused", leave: "left" });
      expect(await gateOf(connectionId, first)).toMatchObject({ admission: "collecting", reason: "gate_off" });
      expect(await gateOf(connectionId, second)).toMatchObject({ admission: "collecting", reason: "gate_off" });
    });
  });
});
