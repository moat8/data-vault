import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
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
import { type TelegramGroupChat, type TelegramPerson, botMembership, collectEveryGroup, pairAccount, switchGate } from "../support/telegram-gate.js";

/**
 * **A stranger's group is checked at once, and the bot leaves only on proof**.
 *
 * Driven from outside: the test is the Owner's browser (connect, *Create link*), Telegram (the fake
 * delivering the stranger's add and the group's messages, and answering `getChatMember` and `leaveChat`
 * from its scripted members and failures), and a Device (pulse, Manifest). What it observes is what the
 * outside world can: the webhook's answers, **what Telegram was asked to do**, the files — and, where the
 * promise is about storage (*held messages are deleted*, *the store transaction never wrote the
 * Connection row*), the rows.
 *
 * ⚠ Rendering is asserted as **eventual**, never as one pass's exact change set: the horizon is
 * cluster-wide and other files run beside this one.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const PUSH_DELIVERIES_METRIC = "m8r_push_deliveries_total";

/** Synthetic people: the Owner, whose account is paired, and a stranger who adds the bot. */
const OWNER: TelegramPerson = { id: 5_550_000_811, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const STRANGER: TelegramPerson = { id: 5_550_000_812, is_bot: false, first_name: "Radu", last_name: "Constantin" };

const at = (iso: string): number => Date.parse(iso) / 1000;

interface ManifestPage {
  readonly items: { readonly path: string; readonly kind: string }[];
  readonly manifest_version: string;
}

describeIntegration("Telegram: a stranger's group is checked at once, and the bot leaves only on proof", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { METRICS_PORT: "0", METRICS_HOST: "127.0.0.1" } });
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
      identity: { sub: `telegram-first-check-${seq}-${newUuidV7()}`, email: `telegram-first-check-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_900;
  // Basic groups: a stranger's is checked at once. (A supergroup first heard from now is in its migration
  // wait.
  let nextGroupId = -4_155_000_900;

  /** A signed-in Owner with a connected bot, the switch explicitly on, and the Owner's account paired. */
  const aPairedBot = async () => {
    const fixture = await enrol();
    nextBotId += 1;
    nextGroupId -= 1;
    const bot = telegram.addBot({ id: nextBotId, username: `northwind_check_${nextBotId}_bot` });
    const group: TelegramGroupChat = { id: nextGroupId, type: "group", title: "Strangers' club" };
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
      "content-type": "application/json",
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    const response = await fetch(`${api.baseUrl}/api/dashboard/connections/token`, {
      method: "POST",
      headers,
      body: JSON.stringify({ source_type: TELEGRAM_UNDER_TEST, config: {}, token: bot.token }),
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    await pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: OWNER });
    expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
    telegram.resetCalls(); // the connect's own three
    return { fixture, bot, group, key: String(-group.id), connectionId };
  };

  let nextMessageId = 100;
  const said = (chat: TelegramGroupChat, date: string, text: string, from: TelegramPerson = STRANGER): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: at(date), chat, from, text } };
  };
  const strangerAdds = (chat: TelegramGroupChat, bot: FakeBot, date: string) => botMembership({ chat, bot, by: STRANGER, date });
  const service = (chat: TelegramGroupChat, date: string, from: TelegramPerson, event: Record<string, unknown>): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: at(date), chat, from, ...event } };
  };

  /** Telegram delivers these updates, one after another; every one is answered `200`. */
  const deliver = async (bot: FakeBot, ...updates: Record<string, unknown>[]): Promise<void> => {
    for (const update of updates) expect(telegram.post(bot.id, update)).toBeTypeOf("number");
    expect(await telegram.deliverPending(bot.id)).toEqual(updates.map(() => 200));
  };

  /** Every Bot API request the server made for this bot, in order: its method and chat. */
  const callsFor = (bot: FakeBot) =>
    telegram.calls.filter((call) => call.via === "http" && call.botId === bot.id).map((call) => `${call.method} ${String(call.params.chat_id)}`);

  const counted = async (run: () => Promise<void>): Promise<Record<string, number>> => {
    const outcomes = async (): Promise<Record<string, number>> =>
      Object.fromEntries(
        Object.entries(samples(await api.app.get(MetricsService).render(), PUSH_DELIVERIES_METRIC)).map(([labels, value]) => [
          /outcome="([^"]+)"/.exec(labels)?.[1] ?? labels,
          value,
        ]),
      );
    const before = await outcomes();
    await run();
    const after = await outcomes();
    return Object.fromEntries(
      Object.entries(after)
        .map(([outcome, value]) => [outcome, value - (before[outcome] ?? 0)] as const)
        .filter(([, moved]) => moved !== 0),
    );
  };

  /** The group row, as stored — the storage half of promises the group list (28) shows. */
  const groupOf = async (connectionId: string, key: string) => {
    const { rows } = await schema.query<{
      admission: string;
      admission_reason: string;
      gate_attempt_at: Date | null;
      leave_outcome: string | null;
      leave_attempt_at: Date | null;
      bot_status: string | null;
      chat_type: string;
    }>(
      `select admission, admission_reason, gate_attempt_at, leave_outcome, leave_attempt_at, bot_status, chat_type
         from telegram_groups where connection_id = $1 and file_key = $2`,
      [connectionId, -Number(key)],
    );
    return rows[0];
  };

  const messagesOf = async (connectionId: string): Promise<{ all: number; held: number }> => {
    const { rows } = await schema.query<{ all: string; held: string }>(
      "select count(*)::text as all, count(*) filter (where held)::text as held from telegram_messages where connection_id = $1",
      [connectionId],
    );
    return { all: Number(rows[0]?.all ?? 0), held: Number(rows[0]?.held ?? 0) };
  };

  /** A minute passes for the group's last check attempt — the claim's spacing — without the test waiting it. */
  const aMinuteLater = async (connectionId: string, key: string): Promise<void> => {
    await schema.query(
      "update telegram_groups set gate_attempt_at = gate_attempt_at - interval '61 seconds' where connection_id = $1 and file_key = $2",
      [connectionId, -Number(key)],
    );
  };

  const stateOf = async (connectionId: string): Promise<string | undefined> =>
    (await schema.query<{ state: string }>("select state from connections where id = $1", [connectionId])).rows[0]?.state;

  const manifestUntil = async (
    fixture: TestAccountFixture,
    wanted: (page: ManifestPage) => boolean,
    describeWanted: string,
  ): Promise<ManifestPage> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
      const page = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
      if (wanted(page)) return page;
      if (Date.now() > deadline) throw new Error(`the Manifest never ${describeWanted}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  describe("a stranger adds the bot", () => {
    it("checks at once with exactly one getChatMember from the webhook; the Owner is a member → collected, and the group renders", async () => {
      const { fixture, bot, group, key, connectionId } = await aPairedBot();
      telegram.setMember(group.id, OWNER.id, { status: "member" });

      const moved = await counted(() =>
        deliver(bot, strangerAdds(group, bot, "2026-03-04T09:00:00Z"), said(group, "2026-03-04T09:01:00Z", "Welcome, bot.")),
      );
      expect(callsFor(bot)).toEqual([`getChatMember ${group.id}`]);
      expect(telegram.callsTo("getChatMember")[0]?.params).toEqual({ chat_id: group.id, user_id: OWNER.id });
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "collecting", admission_reason: "paired_account_is_member" });
      // The add was checked before the message arrived, so the message was never held.
      expect(moved).toEqual({ stored: 2 });
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 0 });

      await manifestUntil(fixture, (page) => page.items.some((item) => item.path.includes(`__${key}/days/2026/03/`)), "held the day");
    });

    it("refuses a group the Owner is not in: its held messages are deleted, the bot leaves exactly once, nothing renders", async () => {
      const { fixture, bot, group, key, connectionId } = await aPairedBot();
      // The first check fails, so the group's first messages are stored held; a minute later the next
      // message claims the check again, and Telegram answers that the Owner is not a member.
      telegram.failNext({ status: 500, method: "getChatMember" });
      await deliver(
        bot,
        strangerAdds(group, bot, "2026-03-04T10:00:00Z"),
        said(group, "2026-03-04T10:01:00Z", "Held while nobody knew."),
        said(group, "2026-03-04T10:02:00Z", "Held too."),
      );
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 2 });
      await aMinuteLater(connectionId, key);
      telegram.resetCalls();

      const moved = await counted(() => deliver(bot, said(group, "2026-03-04T10:03:00Z", "The one that claims the check.")));
      expect(moved).toEqual({ held: 1 });
      // ⚠ The verdict first, then one leave, for the chat that was asked about — and nothing else.
      expect(callsFor(bot)).toEqual([`getChatMember ${group.id}`, `leaveChat ${group.id}`]);
      expect(await groupOf(connectionId, key)).toMatchObject({
        admission: "refused",
        admission_reason: "paired_account_not_member",
        leave_outcome: "left",
        bot_status: "left",
      });
      expect(await messagesOf(connectionId)).toEqual({ all: 0, held: 0 });

      // Later messages are dropped; no second check, no second leave.
      expect(await counted(() => deliver(bot, said(group, "2026-03-04T10:04:00Z", "Dropped.")))).toEqual({ dropped: 1 });
      expect(telegram.callsTo("leaveChat")).toHaveLength(1);
      expect(telegram.callsTo("getChatMember")).toHaveLength(1);
    });

    it("forty parallel deliveries to a group that needs a check cause one getChatMember, and every held message is released", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      telegram.failNext({ status: 502, method: "getChatMember" });
      await deliver(bot, strangerAdds(group, bot, "2026-03-04T11:00:00Z"));
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed" });
      await aMinuteLater(connectionId, key);
      telegram.resetCalls();
      telegram.setMember(group.id, OWNER.id, { status: "administrator" });

      for (let n = 0; n < 40; n += 1) telegram.post(bot.id, said(group, `2026-03-04T11:${String(10 + (n % 50)).padStart(2, "0")}:00Z`, `m${n}`));
      expect(await telegram.deliverPendingConcurrently(bot.id)).toEqual(Array(40).fill(200));

      expect(callsFor(bot)).toEqual([`getChatMember ${group.id}`]);
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "collecting", admission_reason: "paired_account_is_member" });
      expect(await messagesOf(connectionId)).toEqual({ all: 40, held: 0 });
    });
  });

  describe("⚠ a failed check never refuses and never leaves", () => {
    /**
     * What fails the check, which calls it makes, and whether the bucket stays paused afterwards — a paused
     * bucket is held for a minute or an hour, so the scenario never races a clock, and is not asked again.
     */
    const failures: [string, (bot: FakeBot) => Promise<void> | void, readonly string[], "asked again" | "bucket held"][] = [
      ["a 500", () => telegram.failNext({ status: 500, method: "getChatMember" }), ["getChatMember"], "asked again"],
      ["a 403", () => telegram.failNext({ status: 403, method: "getChatMember", description: "Forbidden: bot was kicked" }), ["getChatMember"], "asked again"],
      ["a dropped socket", () => telegram.dropConnection("getChatMember"), ["getChatMember"], "asked again"],
      ["a 429", () => telegram.throttle({ retryAfter: 60, method: "getChatMember" }), ["getChatMember"], "bucket held"],
      ["a 200 whose ok is not true", () => telegram.okFalseOn200("getChatMember"), ["getChatMember"], "asked again"],
    ];

    it.each(failures)("%s → pending / check_failed, its messages kept, no leave, the answer 200 — and asked again a minute later", async (_, fail, called, after) => {
      const { bot, group, key, connectionId } = await aPairedBot();
      await fail(bot);

      await deliver(bot, strangerAdds(group, bot, "2026-03-04T12:00:00Z"), said(group, "2026-03-04T12:01:00Z", "Kept, held."));
      expect(callsFor(bot).map((call) => call.split(" ")[0])).toEqual(called);
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed", leave_outcome: null });
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 1 });
      expect(await stateOf(connectionId)).toBe("active");

      // Within the minute, a later message claims nothing.
      await deliver(bot, said(group, "2026-03-04T12:02:00Z", "Still within the minute."));
      expect(callsFor(bot).map((call) => call.split(" ")[0])).toEqual(called);

      // A minute later it is claimed again: Telegram answers — or, with the bucket still held, is not asked.
      await aMinuteLater(connectionId, key);
      telegram.resetCalls();
      telegram.setMember(group.id, OWNER.id, { status: "creator" });
      await deliver(bot, said(group, "2026-03-04T12:03:00Z", "Asked again."));
      if (after === "bucket held") {
        expect(callsFor(bot)).toEqual([]);
        expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed" });
        expect(await messagesOf(connectionId)).toEqual({ all: 3, held: 3 });
        return;
      }
      expect(callsFor(bot)).toEqual([`getChatMember ${group.id}`]);
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "collecting", admission_reason: "paired_account_is_member" });
      expect(await messagesOf(connectionId)).toEqual({ all: 3, held: 0 });
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("a getChatMember that answers nothing for five seconds → pending / check_failed, no leave, the answer 200", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      const held = telegram.holdNext("getChatMember");
      try {
        await deliver(bot, strangerAdds(group, bot, "2026-03-04T12:10:00Z"));
        await held.reached;
        expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed" });
        expect(telegram.callsTo("leaveChat")).toEqual([]);
      } finally {
        held.release();
      }
    }, 20_000);

    it("a 429 pauses the bot's own bucket for Telegram's retry-after: another group's check meanwhile makes no call", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      telegram.throttle({ retryAfter: 60, method: "getChatMember" });
      await deliver(bot, strangerAdds(group, bot, "2026-03-04T12:20:00Z"));
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed" });

      nextGroupId -= 1;
      const another: TelegramGroupChat = { id: nextGroupId, type: "group", title: "Another club" };
      telegram.setMember(another.id, OWNER.id, { status: "member" });
      await deliver(bot, strangerAdds(another, bot, "2026-03-04T12:21:00Z"));
      expect(callsFor(bot)).toEqual([`getChatMember ${group.id}`]);
      expect(await groupOf(connectionId, String(-another.id))).toMatchObject({ admission: "pending", admission_reason: "check_failed" });
    });

    it.each(["a 401", "a 429"] as const)(
      "%s still reaches its bot-wide reaction when the verdict's own transaction then fails",
      async (answer) => {
        const { bot, group, key, connectionId } = await aPairedBot();
        await schema.query(`
          create function refuse_check_failed() returns trigger language plpgsql as $$
          begin
            if new.admission_reason = 'check_failed' then raise exception 'the verdict cannot be written'; end if;
            return new;
          end $$`);
        await schema.query(
          "create trigger refuse_check_failed before update on telegram_groups for each row execute function refuse_check_failed()",
        );
        try {
          if (answer === "a 401") telegram.failNext({ status: 401, method: "getChatMember", description: "Unauthorized" });
          else telegram.throttle({ retryAfter: 60, method: "getChatMember" });
          await deliver(bot, strangerAdds(group, bot, "2026-03-04T12:50:00Z"));
          expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "awaiting_check" });
        } finally {
          await schema.query("drop trigger if exists refuse_check_failed on telegram_groups");
          await schema.query("drop function if exists refuse_check_failed()");
        }
        if (answer === "a 401") {
          expect(await stateOf(connectionId)).toBe("needs_reconnect");
          return;
        }
        // The bucket is held: another of this bot's groups is not asked.
        const another: TelegramGroupChat = { id: (nextGroupId -= 1), type: "group", title: "Another club" };
        await deliver(bot, strangerAdds(another, bot, "2026-03-04T12:51:00Z"));
        expect(callsFor(bot)).toEqual([`getChatMember ${group.id}`]);
      },
    );

    it("⚠ an ambiguous answer — restricted, with no word on membership — is no proof: pending, no leave", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      telegram.setMember(group.id, OWNER.id, { status: "restricted" });
      await deliver(bot, strangerAdds(group, bot, "2026-03-04T12:30:00Z"), said(group, "2026-03-04T12:31:00Z", "held"));
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed" });
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 1 });
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("counts restricted as a member only with is_member true", async () => {
      const kept = await aPairedBot();
      telegram.setMember(kept.group.id, OWNER.id, { status: "restricted", is_member: true });
      await deliver(kept.bot, strangerAdds(kept.group, kept.bot, "2026-03-04T12:40:00Z"));
      expect(await groupOf(kept.connectionId, kept.key)).toMatchObject({ admission: "collecting", admission_reason: "paired_account_is_member" });
      expect(telegram.callsTo("leaveChat")).toEqual([]);

      const refused = await aPairedBot();
      telegram.setMember(refused.group.id, OWNER.id, { status: "restricted", is_member: false });
      await deliver(refused.bot, strangerAdds(refused.group, refused.bot, "2026-03-04T12:41:00Z"));
      expect(await groupOf(refused.connectionId, refused.key)).toMatchObject({ admission: "refused", leave_outcome: "left" });
      expect(callsFor(refused.bot)).toEqual([`getChatMember ${refused.group.id}`, `leaveChat ${refused.group.id}`]);
    });

    it("a 401 → reconnect needed, through the read's marker — and the store's transaction never wrote the Connection row", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      // Every write of the Connection row, by the transaction that made it.
      await schema.query("create table connection_writes (connection_id uuid, xid bigint, state text)");
      await schema.query(`
        create function record_connection_write() returns trigger language plpgsql as $$
        begin
          insert into connection_writes values (new.id, (pg_current_xact_id()::text)::bigint, new.state);
          return new;
        end $$`);
      await schema.query(
        "create trigger record_connection_write after update on connections for each row execute function record_connection_write()",
      );
      try {
        telegram.failNext({ status: 401, method: "getChatMember", description: "Unauthorized" });
        await deliver(bot, strangerAdds(group, bot, "2026-03-04T13:00:00Z"), said(group, "2026-03-04T13:01:00Z", "Stored all the same."));

        expect(await stateOf(connectionId)).toBe("needs_reconnect");
        expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed" });
        expect(telegram.callsTo("leaveChat")).toEqual([]);
        const { rows: stored } = await schema.query<{ changed_xid: string }>(
          "select changed_xid::text from telegram_messages where connection_id = $1",
          [connectionId],
        );
        const { rows: writes } = await schema.query<{ xid: string; state: string }>(
          "select xid::text, state from connection_writes where connection_id = $1",
          [connectionId],
        );
        expect(writes.map((write) => write.state)).toEqual(["needs_reconnect"]);
        expect(stored).toHaveLength(1);
        expect(writes.map((write) => write.xid)).not.toContain(stored[0]?.changed_xid);

        // A `needs_reconnect` Connection stores, and checks nothing.
        await aMinuteLater(connectionId, key);
        telegram.resetCalls();
        await deliver(bot, said(group, "2026-03-04T13:02:00Z", "Stored, unchecked."));
        expect(callsFor(bot)).toEqual([]);
        expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 2 });
      } finally {
        await schema.query("drop trigger if exists record_connection_write on connections");
        await schema.query("drop function if exists record_connection_write()");
        await schema.query("drop table if exists connection_writes");
      }
    });
  });

  describe("the verdict's own transaction", () => {
    it("a free signal landing between the two transactions wins: the Owner joins while Telegram is asked, and a stale no never refuses", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      // Telegram will answer "not a member" — but only after the Owner has joined.
      const held = telegram.holdNext("getChatMember");
      expect(telegram.post(bot.id, strangerAdds(group, bot, "2026-03-04T14:00:00Z"))).toBeTypeOf("number");
      const addDelivered = telegram.deliverPending(bot.id);
      await held.reached;

      const joined = await telegram.deliverRaw(
        bot.id,
        JSON.stringify({
          update_id: 990_000_001,
          message: { message_id: 7_001, date: at("2026-03-04T14:01:00Z"), chat: group, from: OWNER, new_chat_members: [OWNER] },
        }),
      );
      expect(joined.status).toBe(200);
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "collecting", admission_reason: "paired_account_joined" });

      held.release();
      expect(await addDelivered).toEqual([200]);
      const after = await groupOf(connectionId, key);
      expect(after).toMatchObject({ admission: "collecting", admission_reason: "paired_account_joined", leave_outcome: null });
      // Only the attempt time was written.
      expect(after?.gate_attempt_at).toBeInstanceOf(Date);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("a re-pairing while Telegram is asked voids the answer: no refusal, no leave", async () => {
      const { fixture, bot, group, key, connectionId } = await aPairedBot();
      const held = telegram.holdNext("getChatMember");
      expect(telegram.post(bot.id, strangerAdds(group, bot, "2026-03-04T14:30:00Z"))).toBeTypeOf("number");
      const addDelivered = telegram.deliverPending(bot.id);
      await held.reached;

      // Another account links the bot while the old one's membership is being asked about.
      await pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: STRANGER });
      held.release();
      await addDelivered;

      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "awaiting_check" });
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("a failure of the verdict's own transaction → pending / check_failed, no leave, the answer still 200", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      await schema.query(`
        create function refuse_group_verdicts() returns trigger language plpgsql as $$
        begin
          if old.admission = 'pending' and new.admission <> 'pending' then raise exception 'the verdict cannot be written'; end if;
          return new;
        end $$`);
      await schema.query(
        "create trigger refuse_group_verdicts before update on telegram_groups for each row execute function refuse_group_verdicts()",
      );
      try {
        await deliver(bot, strangerAdds(group, bot, "2026-03-04T14:40:00Z"), said(group, "2026-03-04T14:41:00Z", "held"));
        expect(callsFor(bot)).toEqual([`getChatMember ${group.id}`]);
        expect(await groupOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed" });
        expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 1 });
      } finally {
        await schema.query("drop trigger if exists refuse_group_verdicts on telegram_groups");
        await schema.query("drop function if exists refuse_group_verdicts()");
      }
    });

    it("records a failed leaveChat as failed, owed again, and a 403 as left — the bot is already out", async () => {
      const failed = await aPairedBot();
      telegram.failNext({ status: 500, method: "leaveChat" });
      await deliver(failed.bot, strangerAdds(failed.group, failed.bot, "2026-03-04T15:00:00Z"));
      const failedGroup = await groupOf(failed.connectionId, failed.key);
      expect(failedGroup).toMatchObject({ admission: "refused", leave_outcome: "failed", bot_status: "member" });
      expect(failedGroup?.leave_attempt_at).toBeInstanceOf(Date);

      const gone = await aPairedBot();
      telegram.failNext({ status: 403, method: "leaveChat", description: "Forbidden: bot is not a member of the supergroup chat" });
      await deliver(gone.bot, strangerAdds(gone.group, gone.bot, "2026-03-04T15:10:00Z"));
      expect(await groupOf(gone.connectionId, gone.key)).toMatchObject({ admission: "refused", leave_outcome: "left" });
    });

    it("a 429 or a 401 on leaveChat is `failed` — and still pauses the bot's bucket, or moves the Connection to reconnect", async () => {
      const throttled = await aPairedBot();
      telegram.throttle({ retryAfter: 60, method: "leaveChat" });
      await deliver(throttled.bot, strangerAdds(throttled.group, throttled.bot, "2026-03-04T15:20:00Z"));
      expect(await groupOf(throttled.connectionId, throttled.key)).toMatchObject({ admission: "refused", leave_outcome: "failed" });
      const another: TelegramGroupChat = { id: (nextGroupId -= 1), type: "group", title: "Another club" };
      await deliver(throttled.bot, strangerAdds(another, throttled.bot, "2026-03-04T15:21:00Z"));
      expect(callsFor(throttled.bot)).toEqual([`getChatMember ${throttled.group.id}`, `leaveChat ${throttled.group.id}`]);

      const revoked = await aPairedBot();
      telegram.failNext({ status: 401, method: "leaveChat", description: "Unauthorized" });
      await deliver(revoked.bot, strangerAdds(revoked.group, revoked.bot, "2026-03-04T15:30:00Z"));
      expect(await groupOf(revoked.connectionId, revoked.key)).toMatchObject({ admission: "refused", leave_outcome: "failed" });
      expect(await stateOf(revoked.connectionId)).toBe("needs_reconnect");
    });

    it("the Owner joining between the refusal and the leave does not lose the leave: the bot is recorded gone", async () => {
      const { bot, group, key, connectionId } = await aPairedBot();
      const held = telegram.holdNext("leaveChat");
      expect(telegram.post(bot.id, strangerAdds(group, bot, "2026-03-04T15:40:00Z"))).toBeTypeOf("number");
      const addDelivered = telegram.deliverPending(bot.id);
      await held.reached;
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "refused" });

      // A join newer than the refusal's evidence — our clock's — decides the group again.
      const joined = await telegram.deliverRaw(
        bot.id,
        JSON.stringify({
          update_id: 990_000_002,
          message: { message_id: 7_002, date: Math.floor(Date.now() / 1000) + 60, chat: group, from: OWNER, new_chat_members: [OWNER] },
        }),
      );
      expect(joined.status).toBe(200);
      held.release();
      expect(await addDelivered).toEqual([200]);
      expect(await groupOf(connectionId, key)).toMatchObject({
        admission: "collecting",
        admission_reason: "paired_account_joined",
        leave_outcome: "left",
        bot_status: "left",
      });
    });
  });

  describe("a group that became a supergroup [spec §9]", () => {
    const basicGroup = (): TelegramGroupChat => {
      nextGroupId -= 1;
      return { id: nextGroupId, type: "group", title: "Strangers' club" };
    };

    it("ChatMigrated on a refusing check: asked once more on the new id, and the leave goes to the new id too", async () => {
      const stranger = await aPairedBot();
      const other = basicGroup();
      const itsSupergroup = -1_009_000_000_000 + other.id;
      telegram.migrateChat(other.id, itsSupergroup);
      await deliver(stranger.bot, strangerAdds(other, stranger.bot, "2026-03-04T16:10:00Z"));
      expect(callsFor(stranger.bot)).toEqual([`getChatMember ${other.id}`, `getChatMember ${itsSupergroup}`, `leaveChat ${itsSupergroup}`]);
      expect(await groupOf(stranger.connectionId, String(-other.id))).toMatchObject({ admission: "refused", leave_outcome: "left" });
    });

    it("a ChatMigrated on leaveChat is followed once: the link recorded, the leave repeated on the new id — or, when the new id is another group's, recorded left", async () => {
      // The chat is converted between the refusal and the leave: getChatMember answers on the old id,
      // leaveChat meets the conversion.
      const same = await aPairedBot();
      const old = basicGroup();
      const supergroup = -1_009_000_000_000 + old.id;
      const held = telegram.holdNext("leaveChat");
      expect(telegram.post(same.bot.id, strangerAdds(old, same.bot, "2026-03-04T16:20:00Z"))).toBeTypeOf("number");
      const delivered = telegram.deliverPending(same.bot.id);
      await held.reached;
      telegram.migrateChat(old.id, supergroup);
      held.release();
      expect(await delivered).toEqual([200]);
      expect(callsFor(same.bot)).toEqual([`getChatMember ${old.id}`, `leaveChat ${old.id}`, `leaveChat ${supergroup}`]);
      expect(await groupOf(same.connectionId, String(-old.id))).toMatchObject({ admission: "refused", leave_outcome: "left" });
      const { rows: aliases } = await schema.query<{ chat_id: string }>(
        "select chat_id::text from telegram_chat_ids where connection_id = $1 order by chat_id",
        [same.connectionId],
      );
      expect(aliases.map((alias) => Number(alias.chat_id))).toEqual([supergroup, old.id]);

      // The new supergroup already wrote to the bot, as a group of its own, still in its migration wait: it
      // never rendered, so the link folds it into the refused group — its held message deleted
      // with the refusal it now shares — and the leave is repeated on the chat that is the same group.
      const folded = await aPairedBot();
      const older = basicGroup();
      const itsSupergroup: TelegramGroupChat = { id: -1_009_000_000_000 + older.id, type: "supergroup", title: older.title };
      await deliver(folded.bot, said(itsSupergroup, "2026-03-04T16:29:00Z", "Already upgraded."));
      const holding = telegram.holdNext("leaveChat");
      expect(telegram.post(folded.bot.id, strangerAdds(older, folded.bot, "2026-03-04T16:30:00Z"))).toBeTypeOf("number");
      const deliveredToo = telegram.deliverPending(folded.bot.id);
      await holding.reached;
      telegram.migrateChat(older.id, itsSupergroup.id);
      holding.release();
      expect(await deliveredToo).toEqual([200]);
      expect(callsFor(folded.bot)).toEqual([`getChatMember ${older.id}`, `leaveChat ${older.id}`, `leaveChat ${itsSupergroup.id}`]);
      expect(await groupOf(folded.connectionId, String(-older.id))).toMatchObject({ admission: "refused", leave_outcome: "left" });
      expect(await groupOf(folded.connectionId, String(-itsSupergroup.id))).toBeUndefined();
      expect(await messagesOf(folded.connectionId)).toEqual({ all: 0, held: 0 });
    });

    /**
     * ⚠⚠ **The migration wait**: Telegram announces the bot in the
     * new supergroup **before** the link, as a group of its own added by whoever converted it. Checked at
     * once, a group the Owner collects could be refused and left — so a group first heard from under a
     * supergroup id is not checked while it waits, and the link then folds it into the old group, whose
     * verdict it takes.
     */
    const convertedByAnAdmin = async (bot: FakeBot, old: TelegramGroupChat, at: string): Promise<TelegramGroupChat> => {
      const supergroup: TelegramGroupChat = { id: -1_009_000_000_000 + old.id, type: "supergroup", title: old.title };
      telegram.migrateChat(old.id, supergroup.id);
      telegram.setMember(supergroup.id, OWNER.id, { status: "left" });
      await deliver(
        bot,
        botMembership({ chat: supergroup, bot, by: STRANGER, date: at }),
        said(supergroup, at, "After the upgrade."),
        service(supergroup, at, STRANGER, { migrate_from_chat_id: old.id }),
        service(old, at, STRANGER, { migrate_to_chat_id: supergroup.id }),
      );
      return supergroup;
    };

    it("⚠ an admin converts a group collected with the switch off: no getChatMember, no leaveChat, nothing refused", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
      const old = basicGroup();
      await deliver(bot, strangerAdds(old, bot, "2026-03-04T17:10:00Z"), said(old, "2026-03-04T17:11:00Z", "Collected."));
      expect(await groupOf(connectionId, String(-old.id))).toMatchObject({ admission: "collecting", admission_reason: "gate_off" });
      // The switch on again, forward-only: the group keeps its verdict.
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);

      const supergroup = await convertedByAnAdmin(bot, old, "2026-03-04T17:20:00Z");
      expect(callsFor(bot)).toEqual([]);
      expect(await groupOf(connectionId, String(-old.id))).toMatchObject({
        admission: "collecting",
        admission_reason: "gate_off",
        chat_type: "supergroup",
      });
      // Folded: one group for both chat ids.
      expect(await groupOf(connectionId, String(-supergroup.id))).toBeUndefined();
    });

    it("⚠ an admin converts a group the Owner left: no getChatMember, no leaveChat, the old group stays stopped", async () => {
      const { bot, connectionId } = await aPairedBot();
      const old = basicGroup();
      await deliver(
        bot,
        botMembership({ chat: old, bot, by: OWNER, date: "2026-03-04T17:30:00Z" }),
        service(old, "2026-03-04T17:31:00Z", OWNER, { left_chat_member: OWNER }),
      );
      expect(await groupOf(connectionId, String(-old.id))).toMatchObject({ admission: "stopped", admission_reason: "paired_account_left" });

      const supergroup = await convertedByAnAdmin(bot, old, "2026-03-04T17:40:00Z");
      expect(callsFor(bot)).toEqual([]);
      expect(await groupOf(connectionId, String(-old.id))).toMatchObject({ admission: "stopped", admission_reason: "paired_account_left" });
      expect(await groupOf(connectionId, String(-supergroup.id))).toBeUndefined();
    });

    it("a supergroup's wait never ends at a delivery, even once its ten minutes have passed: only a link, the read or the sweep ends it", async () => {
      const { bot, connectionId } = await aPairedBot();
      const supergroup: TelegramGroupChat = { id: -1_009_000_000_000 + basicGroup().id, type: "supergroup", title: "Strangers' club" };
      telegram.setMember(supergroup.id, OWNER.id, { status: "member" });
      await deliver(bot, strangerAdds(supergroup, bot, "2026-03-04T17:50:00Z"), said(supergroup, "2026-03-04T17:51:00Z", "Held."));
      expect(callsFor(bot)).toEqual([]);

      // ⚠ Arranged: the ten minutes are up. A late link must still fold the group, so a delivery does not
      // end the wait — the read's gate pass does, and asks then (`telegram-gate-pass.test.ts`).
      await schema.query("update telegram_groups set link_wait_until = now() - interval '1 second' where connection_id = $1", [
        connectionId,
      ]);
      await deliver(bot, said(supergroup, "2026-03-04T18:01:00Z", "Still held."));
      expect(callsFor(bot)).toEqual([]);
      expect(await groupOf(connectionId, String(-supergroup.id))).toMatchObject({ admission: "pending", admission_reason: "awaiting_check" });
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 2 });
    });
  });

  it("logs no chat id, user id, name or Telegram's words about a check", async () => {
    const { bot, group } = await aPairedBot();
    telegram.failNext({ status: 400, method: "getChatMember", description: "Bad Request: PARTICIPANT_ID_INVALID Radu" });
    const { logs } = await logsDuring(() => deliver(bot, strangerAdds(group, bot, "2026-03-04T17:00:00Z")));
    expect(logs).toContain("a group's first check failed (forbidden)");
    for (const secret of [String(group.id), String(-group.id), String(OWNER.id), String(STRANGER.id), "Radu", "PARTICIPANT_ID_INVALID", "Strangers"]) {
      expect(logs, secret).not.toContain(secret);
    }
  });
});
