import { admissionsResponseSchema, connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ReceivedContentStore } from "../../src/modules/connections/received-content.store.js";
import { EXPIRED_HELD_MESSAGES } from "../../src/modules/housekeeping/housekeeping.jobs.js";
import { HousekeepingService } from "../../src/modules/housekeeping/housekeeping.service.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import {
  type TelegramGroupChat,
  type TelegramPerson,
  botMembership,
  migrationNoise,
  migrationPair,
  pairAccount,
  switchGate,
} from "../support/telegram-gate.js";

/**
 * **A group that becomes a supergroup stays one group**.
 *
 * The test is the Owner's browser (connect, *Create link*, the switch, the group list),
 * Telegram (the fake delivering what a conversion sends. the bot's addition to the new supergroup, the
 * pair's two service messages, the new chat's messages. It observes what the outside world can:
 * **what Telegram was asked to do** — ⚠ never a `getChatMember` or `leaveChat` a migration caused — the
 * files, the group list; and, where the promise is about storage (*one group, both chat ids*, *nothing
 * lost*), the rows.
 *
 * ⚠ **Time is arranged, never waited for**: a migration wait's ten minutes and a held message's three days
 * cannot pass here, so a test moves a deadline or a row's age back by SQL, marked where it stands — and the
 * product's own doors (a read, the sweep) then act on it. Rendering is asserted as **eventual**: the
 * horizon is cluster-wide and other files run beside this one.
 */

const TELEGRAM_UNDER_TEST = "telegram";

/** Synthetic people: the Owner, whose account is paired; a stranger; a member. */
const OWNER: TelegramPerson = { id: 5_550_000_381, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const STRANGER: TelegramPerson = { id: 5_550_000_382, is_bot: false, first_name: "Radu", last_name: "Constantin" };
const MEMBER: TelegramPerson = { id: 5_550_000_383, is_bot: false, first_name: "Aiyana", username: "aiyana_k" };

interface ManifestPage {
  readonly items: { readonly path: string; readonly kind: string }[];
  readonly manifest_version: string;
}

/**
 * **Telegram's next date**, in Unix seconds: now, rounded up, and always a second after the last — so a
 * signal is newer than the pairing before it, as in the world, and two signals are never of one second
 * unless a test says so (`telegram-gate-pass.test.ts`'s clock).
 */
let clock = 0;
const tick = (): number => {
  clock = Math.max(clock + 1, Math.ceil(Date.now() / 1000));
  return clock;
};
const isoOf = (seconds: number): string => new Date(seconds * 1000).toISOString();
const nowIso = (): string => isoOf(tick());

describeIntegration("Telegram: a group that becomes a supergroup stays one group", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    Object.assign(api.app.get(SourceRegistry).require("telegram"), {
      ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN),
      sourceType: TELEGRAM_UNDER_TEST,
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
      identity: { sub: `telegram-migration-${seq}-${newUuidV7()}`, email: `telegram-migration-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: "GET" | "POST", path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  let nextBotId = 7_000_000_380;
  /** A signed-in Owner with a connected bot, the switch explicitly on, and the Owner's account linked. */
  const aPairedBot = async (): Promise<{ fixture: TestAccountFixture; bot: FakeBot; connectionId: string }> => {
    const fixture = await enrol();
    nextBotId += 1;
    const bot = telegram.addBot({ id: nextBotId, username: `northwind_migration_${nextBotId}_bot` });
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    await pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: OWNER });
    expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
    telegram.resetCalls();
    return { fixture, bot, connectionId };
  };

  let nextGroupId = -4_388_000_000;
  /** A basic group, and the supergroup it becomes: `-100…` and the old id's digits, as Telegram's look. */
  const aGroupToConvert = (title = "Book club"): { old: TelegramGroupChat; supergroup: TelegramGroupChat } => {
    nextGroupId -= 1;
    return {
      old: { id: nextGroupId, type: "group", title },
      supergroup: { id: -1_000_000_000_000 + nextGroupId, type: "supergroup", title },
    };
  };

  let nextMessageId = 5_000;
  const said = (chat: TelegramGroupChat, from: TelegramPerson, text: string, date = tick()): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date, chat, from, text } };
  };
  const service = (chat: TelegramGroupChat, from: TelegramPerson, event: Record<string, unknown>): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: tick(), chat, from, ...event } };
  };
  /** A supergroup's own message numbers restart at 1: the pair's is 1, the rest from 2. */
  let nextSupergroupMessageId = 1;
  const saidInSupergroup = (chat: TelegramGroupChat, from: TelegramPerson, text: string): Record<string, unknown> => {
    nextSupergroupMessageId += 1;
    return { message: { message_id: nextSupergroupMessageId, date: tick(), chat, from, text } };
  };

  /** Telegram delivers these updates, in this order; every one is answered `200`. */
  const deliver = async (bot: FakeBot, ...updates: Record<string, unknown>[]): Promise<void> => {
    for (const update of updates) expect(telegram.post(bot.id, update), JSON.stringify(Object.keys(update))).toBeTypeOf("number");
    expect(await telegram.deliverPending(bot.id)).toEqual(updates.map(() => 200));
  };

  /** The owner gate's calls Telegram received, as `<method> <chat id>` — a migration must cause none. */
  const gateCalls = (): string[] =>
    telegram.calls
      .filter((call) => call.via === "http" && (call.method === "getChatMember" || call.method === "leaveChat"))
      .map((call) => `${call.method} ${String(call.params.chat_id)}`);

  /** Every group of the Connection, as stored — the storage half of *one group*. */
  const groupsOf = async (connectionId: string) =>
    (
      await schema.query<{
        file_key: string;
        chat_type: string;
        admission: string;
        admission_reason: string;
        bot_status: string | null;
        waiting: boolean;
      }>(
        `select file_key::text, chat_type, admission, admission_reason, bot_status, link_wait_until is not null as waiting
           from telegram_groups where connection_id = $1 order by file_key desc`,
        [connectionId],
      )
    ).rows.map((row) => ({ ...row, file_key: Number(row.file_key) }));

  /** Every chat id of the Connection: which group's key it names, and how it was linked. */
  const chatIdsOf = async (connectionId: string) =>
    (
      await schema.query<{ chat_id: string; file_key: string; linked_by: string }>(
        `select c.chat_id::text, g.file_key::text, c.linked_by
           from telegram_chat_ids c join telegram_groups g on g.id = c.group_id
          where c.connection_id = $1 order by c.chat_id desc`,
        [connectionId],
      )
    ).rows.map((row) => ({ chatId: Number(row.chat_id), fileKey: Number(row.file_key), linkedBy: row.linked_by }));

  const messagesOf = async (connectionId: string): Promise<{ all: number; held: number }> => {
    const { rows } = await schema.query<{ all: string; held: string }>(
      "select count(*)::text as all, count(*) filter (where held)::text as held from telegram_messages where connection_id = $1",
      [connectionId],
    );
    return { all: Number(rows[0]?.all ?? 0), held: Number(rows[0]?.held ?? 0) };
  };

  /** How many stored rows arrived under a chat id. */
  const rowsUnder = async (connectionId: string, chat: TelegramGroupChat): Promise<number> =>
    Number(
      (
        await schema.query<{ count: string }>(
          "select count(*)::text as count from telegram_messages where connection_id = $1 and chat_id = $2",
          [connectionId, chat.id],
        )
      ).rows[0]?.count ?? 0,
    );

  /** How the supergroup's chat id was linked — by either half of the pair, whichever landed first. */
  const linkedByOf = async (connectionId: string, supergroup: TelegramGroupChat): Promise<"migrate_to" | "migrate_from"> => {
    const linkedBy = (await chatIdsOf(connectionId)).find((row) => row.chatId === supergroup.id)?.linkedBy;
    expect(["migrate_to", "migrate_from"]).toContain(linkedBy);
    return linkedBy as "migrate_to" | "migrate_from";
  };

  /** One group for both chat ids, keyed by the old one: the promise of premise 10, in rows. */
  const expectOneGroup = async (
    connectionId: string,
    old: TelegramGroupChat,
    supergroup: TelegramGroupChat,
    linkedBy: "migrate_to" | "migrate_from" | "api_error",
  ): Promise<void> => {
    const groups = await groupsOf(connectionId);
    expect(groups.map((group) => group.file_key)).toEqual([old.id]);
    expect(groups[0]).toMatchObject({ chat_type: "supergroup", waiting: false });
    expect(await chatIdsOf(connectionId)).toEqual([
      { chatId: old.id, fileKey: old.id, linkedBy: "first_seen" },
      { chatId: supergroup.id, fileKey: old.id, linkedBy },
    ]);
  };

  // ── Reads, cron, the Device ───────────────────────────────────────────────────────────────────────

  /** One more complete refresh job, past Telegram's five-minute floor (`telegram-gate-pass.test.ts`'s argument). */
  const read = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    await readsSettled(api.queuePrefix);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const download = async (fixture: TestAccountFixture, path: string): Promise<string> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer()).toString("utf8");
  };

  /** A group's day file, under its key — a group keyed by the old id keeps its folder whatever it became. */
  const dayPath = (bot: FakeBot, group: TelegramGroupChat, date: string): string => {
    const key = String(-group.id);
    return `telegram/${bot.username}__${bot.id}/${group.title}__${key}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${key}_${date}.md`;
  };

  /** Reads until the day file holds every one of `texts`, and answers its bytes. */
  const dayHolding = async (
    fixture: TestAccountFixture,
    connectionId: string,
    path: string,
    texts: readonly string[],
  ): Promise<string> => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await read(fixture, connectionId);
      if ((await manifestNow(fixture)).items.some((item) => item.path === path)) {
        const bytes = await download(fixture, path);
        if (texts.every((text) => bytes.includes(text))) return bytes;
      }
    }
    throw new Error(`the day ${path} never held ${texts.join(", ")}`);
  };

  /** ⚠ Arranged time: the group keyed by this chat id has waited its ten minutes for a link. */
  const waitedTenMinutes = async (connectionId: string, chat: TelegramGroupChat): Promise<void> => {
    const { rows } = await schema.query(
      "update telegram_groups set link_wait_until = now() - interval '1 second' where connection_id = $1 and file_key = $2 returning id",
      [connectionId, chat.id],
    );
    expect(rows).toHaveLength(1);
  };

  /** The Owner adds the bot to the old group, and the group speaks: collected, with no call. */
  const collected = async (bot: FakeBot, old: TelegramGroupChat): Promise<void> => {
    await deliver(bot, botMembership({ chat: old, bot, by: OWNER, date: nowIso() }), said(old, MEMBER, "Before the upgrade."));
  };

  /**
   * The bot's addition to the new chat, then the pair. all
   * of one second, as the live run saw. With `noiseLater`, the membership updates are dated a second after
   * the pair, so an old status could not simply lose to the link's by date: the rules have to decide.
   */
  const conversion = (
    bot: FakeBot,
    chats: { old: TelegramGroupChat; supergroup: TelegramGroupChat },
    by: TelegramPerson,
    options: { readonly noiseLater?: boolean } = {},
  ) => {
    const date = nowIso();
    nextMessageId += 1;
    const pair = migrationPair({ ...chats, by, date, oldMessageId: nextMessageId });
    const noise = migrationNoise({ ...chats, bot, by, date: options.noiseLater === true ? nowIso() : date });
    return { ...pair, ...noise };
  };

  describe("every order of the pair", () => {
    it.each([
      ["the old chat's migrate_to first", ["migrateTo", "migrateFrom"], "migrate_to"],
      ["the new chat's migrate_from first", ["migrateFrom", "migrateTo"], "migrate_from"],
      ["the old chat's migrate_to alone", ["migrateTo"], "migrate_to"],
      ["the new chat's migrate_from alone", ["migrateFrom"], "migrate_from"],
    ] as const)("%s: one group keyed by the old id, both chat ids, one line on the day", async (_, order, linkedBy) => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const sent = conversion(bot, chats, MEMBER);
      await deliver(bot, ...order.map((half) => sent[half]));
      await expectOneGroup(connectionId, chats.old, chats.supergroup, linkedBy);

      // Later messages under the new id land in the same folder, their number said to be the supergroup's.
      const later = saidInSupergroup(chats.supergroup, MEMBER, "After the upgrade.");
      await deliver(bot, later);
      const date = isoOf(clock).slice(0, 10);
      const day = await dayHolding(fixture, connectionId, dayPath(bot, chats.old, date), ["Before the upgrade.", "After the upgrade."]);
      expect(day.match(/the group became a supergroup \(chat id -\d+ → -\d+\)/g)).toEqual([
        `the group became a supergroup (chat id ${chats.old.id} → ${chats.supergroup.id})`,
      ]);
      expect(day).toContain(`msg: ${(later.message as { message_id: number }).message_id} · chat ${chats.supergroup.id}`);
      // The day's link is its first supergroup message's.
      expect(day).toMatch(new RegExp(`moat8_source_url: "https://t\\.me/c/${-chats.supergroup.id - 1_000_000_000_000}/\\d+"`));
      expect((await manifestNow(fixture)).items.some((item) => item.path.includes(`__${-chats.supergroup.id}/`))).toBe(false);
      expect(gateCalls()).toEqual([]);
    });

    it("both at once, with forty of the new chat's messages: one group, two chat ids, no group without one, nothing lost", async () => {
      const { connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const sent = conversion(bot, chats, MEMBER);
      const messages = Array.from({ length: 40 }, (_, index) => saidInSupergroup(chats.supergroup, MEMBER, `Burst ${index + 1}.`));
      for (const update of [sent.addedToSupergroup, sent.migrateFrom, sent.migrateTo, ...messages]) {
        expect(telegram.post(bot.id, update)).toBeTypeOf("number");
      }
      const statuses = await telegram.deliverPendingConcurrently(bot.id);
      expect(statuses.filter((status) => status !== 200)).toEqual([]);

      // Whichever half won the race linked it.
      await expectOneGroup(connectionId, chats.old, chats.supergroup, await linkedByOf(connectionId, chats.supergroup));
      // Every message the group ever said: the first, the pair, and all forty — none held, none lost.
      expect(await messagesOf(connectionId)).toEqual({ all: 43, held: 0 });
      const orphans = await schema.query(
        `select g.id from telegram_groups g
          where g.connection_id = $1 and not exists (select 1 from telegram_chat_ids c where c.group_id = g.id)`,
        [connectionId],
      );
      expect(orphans.rows).toEqual([]);
      expect(gateCalls()).toEqual([]);
    });

    it("retries change nothing; a kick in the new chat, then a retried migrate_to, leaves the bot kicked", async () => {
      const { connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const sent = conversion(bot, chats, MEMBER);
      const to = telegram.post(bot.id, sent.migrateTo);
      const from = telegram.post(bot.id, sent.migrateFrom);
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      const settled = await chatIdsOf(connectionId);

      telegram.redeliver(bot.id, to ?? -1);
      telegram.redeliver(bot.id, from ?? -1);
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      expect(await chatIdsOf(connectionId)).toEqual(settled);
      expect(await messagesOf(connectionId)).toEqual({ all: 3, held: 0 });

      await deliver(bot, botMembership({ chat: chats.supergroup, bot, by: STRANGER, date: nowIso(), from: "administrator", to: "kicked" }));
      telegram.redeliver(bot.id, to ?? -1);
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(await groupsOf(connectionId)).toMatchObject([{ file_key: chats.old.id, bot_status: "kicked" }]);
    });
  });

  /**
   * ⚠⚠ **The normal race**: Telegram always announces the bot in the new
   * supergroup **before** the link, as a group of its own added by whoever converted it. It waits, holding
   * even what it collects, and the link folds it into the group it continues, whose verdict it takes — so a
   * migration never produces a first verdict, a gate call or a `leaveChat`, **whatever the old group's
   * verdict and whoever converted it**.
   */
  describe("the normal race: the new supergroup's add and messages before the link, folded", () => {
    /** An old group in each verdict a converted group can have, reached through the real doors. */
    const arranged = {
      collecting: async ({ bot }: { bot: FakeBot }, old: TelegramGroupChat) => collected(bot, old),
      gate_off: async ({ fixture, bot, connectionId }: { fixture: TestAccountFixture; bot: FakeBot; connectionId: string }, old: TelegramGroupChat) => {
        expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);
        await deliver(bot, botMembership({ chat: old, bot, by: STRANGER, date: nowIso() }), said(old, STRANGER, "Before the upgrade."));
        // On again, forward-only: the group keeps its verdict.
        expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
      },
      stopped: async ({ bot }: { bot: FakeBot }, old: TelegramGroupChat) => {
        await collected(bot, old);
        await deliver(bot, service(old, OWNER, { left_chat_member: OWNER }));
      },
      pending: async ({ bot, connectionId }: { bot: FakeBot; connectionId: string }, old: TelegramGroupChat) => {
        // A stranger's group whose first check failed — then a minute and more passes, so its next
        // ordinary update would claim a check again.
        telegram.failNext({ status: 500, method: "getChatMember" });
        await deliver(bot, botMembership({ chat: old, bot, by: STRANGER, date: nowIso() }), said(old, STRANGER, "Before the upgrade."));
        await schema.query(
          "update telegram_groups set gate_attempt_at = gate_attempt_at - interval '2 minutes' where connection_id = $1 and file_key = $2",
          [connectionId, old.id],
        );
      },
    } as const;
    const verdicts = {
      collecting: { admission: "collecting", admission_reason: "added_by_paired_account" },
      gate_off: { admission: "collecting", admission_reason: "gate_off" },
      stopped: { admission: "stopped", admission_reason: "paired_account_left" },
      pending: { admission: "pending", admission_reason: "check_failed" },
    } as const;

    it.each(
      (["collecting", "gate_off", "stopped", "pending"] as const).flatMap((state) =>
        (["migrate_from first", "migrate_to first"] as const).map((order) => [state, order] as const),
      ),
    )("a %s group, the pair %s: folded, its verdict kept, no call and no leave", async (state, order) => {
      const paired = await aPairedBot();
      const { bot, connectionId } = paired;
      const chats = aGroupToConvert();
      await arranged[state](paired, chats.old);
      telegram.setMember(chats.old.id, OWNER.id, { status: state === "stopped" ? "left" : "member" });
      telegram.migrateChat(chats.old.id, chats.supergroup.id);
      telegram.resetCalls();

      // A stranger admin converts it. The bot's addition and two messages reach us before the link.
      const sent = conversion(bot, chats, STRANGER);
      await deliver(bot, sent.addedToSupergroup, saidInSupergroup(chats.supergroup, MEMBER, "First in the supergroup."));
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, ...verdicts[state] },
        { file_key: chats.supergroup.id, waiting: true },
      ]);
      const pair = order === "migrate_from first" ? [sent.migrateFrom, sent.migrateTo] : [sent.migrateTo, sent.migrateFrom];
      await deliver(bot, saidInSupergroup(chats.supergroup, MEMBER, "Second in the supergroup."), ...pair);

      await expectOneGroup(connectionId, chats.old, chats.supergroup, order === "migrate_from first" ? "migrate_from" : "migrate_to");
      expect(await groupsOf(connectionId)).toMatchObject([{ file_key: chats.old.id, ...verdicts[state] }]);
      // ⚠⚠ The verdict is the group's: nothing asked Telegram, and the bot left nothing.
      expect(gateCalls()).toEqual([]);
      // The new chat's messages followed the surviving verdict: kept for a collected group, still held for
      // a waiting one, dropped with a stopped one — never rendered before the verdict allowed.
      const kept = await messagesOf(connectionId);
      if (state === "collecting" || state === "gate_off") expect(kept).toEqual({ all: 5, held: 0 });
      if (state === "pending") expect(kept).toEqual({ all: 5, held: 5 });
      if (state === "stopped") {
        // The old group's own two rows — its message, and the Owner's leave line — and nothing else: the new
        // chat's held messages were deleted with the verdict they joined, and the pair was dropped as a
        // stopped group's messages are.
        expect(kept).toEqual({ all: 2, held: 0 });
        expect(await rowsUnder(connectionId, chats.supergroup)).toBe(0);
      }
    });

    it("renders the folded messages in the old group's folder at the next read, and never a path under the new key", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const sent = conversion(bot, chats, STRANGER);
      await deliver(
        bot,
        sent.addedToSupergroup,
        saidInSupergroup(chats.supergroup, MEMBER, "Held while it waited."),
        sent.migrateFrom,
        sent.migrateTo,
      );
      const date = isoOf(clock).slice(0, 10);
      const day = await dayHolding(fixture, connectionId, dayPath(bot, chats.old, date), ["Before the upgrade.", "Held while it waited."]);
      expect(day).toContain(`· chat ${chats.supergroup.id}`);
      expect((await manifestNow(fixture)).items.some((item) => item.path.includes(`__${-chats.supergroup.id}/`))).toBe(false);
      expect(gateCalls()).toEqual([]);
    });

    it("the Owner converts it: the new group's own add collects it, and it still folds — its release waited for the wait's end", async () => {
      const { connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const sent = conversion(bot, chats, OWNER);
      await deliver(bot, sent.addedToSupergroup, saidInSupergroup(chats.supergroup, MEMBER, "Collected, and waiting."));
      // The paired account's add decides the new group at once — and its messages stay held: it waits.
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id },
        { file_key: chats.supergroup.id, admission: "collecting", admission_reason: "added_by_paired_account", waiting: true },
      ]);
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 1 });
      await deliver(bot, sent.migrateFrom, sent.migrateTo);
      await expectOneGroup(connectionId, chats.old, chats.supergroup, "migrate_from");
      expect(await messagesOf(connectionId)).toEqual({ all: 4, held: 0 });
      expect(gateCalls()).toEqual([]);
    });

    it("a verdict the waiting group reaches is written, and its release postponed — so the link can still fold it", async () => {
      const { connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const sent = conversion(bot, chats, STRANGER);
      await deliver(bot, sent.addedToSupergroup, saidInSupergroup(chats.supergroup, MEMBER, "Held while it waited."));
      // The Owner joins the new chat before the link: a free signal collects it, with no call…
      await deliver(bot, service(chats.supergroup, OWNER, { new_chat_members: [OWNER] }));
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id },
        { file_key: chats.supergroup.id, admission: "collecting", admission_reason: "paired_account_joined", waiting: true },
      ]);
      // …and what it holds stays held while it waits, so it has never rendered and folds.
      expect(await messagesOf(connectionId)).toEqual({ all: 3, held: 2 });
      await deliver(bot, sent.migrateTo, sent.migrateFrom);
      await expectOneGroup(connectionId, chats.old, chats.supergroup, "migrate_to");
      expect(await messagesOf(connectionId)).toEqual({ all: 5, held: 0 });
      expect(gateCalls()).toEqual([]);
    });

    it("a ChatMigrated answer that finds the waiting group folds it through the same link, and carries the bot's status from the new chat", async () => {
      const { connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      // A stranger's group whose first check failed, then a minute and more passes.
      telegram.failNext({ status: 500, method: "getChatMember" });
      await deliver(bot, botMembership({ chat: chats.old, bot, by: STRANGER, date: nowIso() }), said(chats.old, STRANGER, "Hello."));
      await schema.query(
        "update telegram_groups set gate_attempt_at = gate_attempt_at - interval '2 minutes' where connection_id = $1 and file_key = $2",
        [connectionId, chats.old.id],
      );
      telegram.setMember(chats.old.id, OWNER.id, { status: "member" });
      telegram.migrateChat(chats.old.id, chats.supergroup.id);
      // The new supergroup is announced — the converter made the bot an admin — but no service message came.
      const sent = conversion(bot, chats, STRANGER);
      await deliver(bot, sent.addedToSupergroup);
      telegram.resetCalls();

      // The old chat's next message claims the check; Telegram answers with the migration.
      await deliver(bot, said(chats.old, STRANGER, "Still here."));
      expect(gateCalls()).toEqual([`getChatMember ${chats.old.id}`, `getChatMember ${chats.supergroup.id}`]);
      await expectOneGroup(connectionId, chats.old, chats.supergroup, "api_error");
      expect(await groupsOf(connectionId)).toMatchObject([
        { admission: "collecting", admission_reason: "paired_account_is_member", bot_status: "administrator" },
      ]);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("a link later than ten minutes, with no read between, still finds the waiting group and folds it", async () => {
      const { connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const sent = conversion(bot, chats, STRANGER);
      await deliver(bot, sent.addedToSupergroup, saidInSupergroup(chats.supergroup, MEMBER, "Waiting."));
      // ⚠ Arranged: the new group's ten minutes are up. Only a link, a read or the sweep ends a wait.
      await waitedTenMinutes(connectionId, chats.supergroup);
      await deliver(bot, saidInSupergroup(chats.supergroup, MEMBER, "Still waiting."));
      expect(gateCalls()).toEqual([]);
      await deliver(bot, sent.migrateTo);
      await expectOneGroup(connectionId, chats.old, chats.supergroup, "migrate_to");
      expect(await messagesOf(connectionId)).toEqual({ all: 4, held: 0 });
      expect(gateCalls()).toEqual([]);
    });

    it("a link that never comes: after the wait, the new supergroup is judged as a group of its own, and the old one is untouched", async () => {
      const { fixture, connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      telegram.setMember(chats.old.id, OWNER.id, { status: "member" });
      telegram.migrateChat(chats.old.id, chats.supergroup.id);
      const sent = conversion(bot, chats, STRANGER);
      await deliver(bot, sent.addedToSupergroup, saidInSupergroup(chats.supergroup, MEMBER, "No link came."));
      await waitedTenMinutes(connectionId, chats.supergroup);
      telegram.resetCalls();

      await read(fixture, connectionId);
      // Asked about on its own id — the Owner moved with the group, so it is collected; nothing left.
      expect(gateCalls()).toEqual([`getChatMember ${chats.supergroup.id}`]);
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, admission: "collecting", admission_reason: "added_by_paired_account", chat_type: "group" },
        { file_key: chats.supergroup.id, admission: "collecting", admission_reason: "paired_account_is_member", waiting: false },
      ]);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });
  });

  describe("the wait", () => {
    it("never refuses early: a stranger's new supergroup is asked about only once its wait ended, then refused and left once", async () => {
      const { fixture, connectionId, bot } = await aPairedBot();
      const theirs: TelegramGroupChat = { id: -1_000_000_000_000 + (nextGroupId -= 1), type: "supergroup", title: "Strangers' club" };
      await deliver(bot, botMembership({ chat: theirs, bot, by: STRANGER, date: nowIso() }), said(theirs, STRANGER, "Hello, bot."));
      await deliver(bot, said(theirs, STRANGER, "Anyone?"));
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([]);
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "pending", waiting: true }]);

      await waitedTenMinutes(connectionId, theirs);
      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([`getChatMember ${theirs.id}`, `leaveChat ${theirs.id}`]);
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "refused", waiting: false }]);
      expect(await messagesOf(connectionId)).toEqual({ all: 0, held: 0 });
    });

    it("never loses an admitted group's messages: with no pulsing Device, the sweep ends a passed wait before it deletes anything", async () => {
      const { fixture, connectionId, bot } = await aPairedBot();
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);
      const club: TelegramGroupChat = { id: -1_000_000_000_000 + (nextGroupId -= 1), type: "supergroup", title: "Harbour Watch" };
      await deliver(bot, botMembership({ chat: club, bot, by: STRANGER, date: nowIso() }), said(club, STRANGER, "Collected, and waiting."));
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "collecting", admission_reason: "gate_off", waiting: true }]);
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 1 });

      // ⚠ Arranged: no read ever came; the wait's ten minutes and the held row's three days are both up.
      await waitedTenMinutes(connectionId, club);
      await schema.query("update telegram_messages set created_at = created_at - interval '73 hours' where connection_id = $1", [
        connectionId,
      ]);
      await api.app.get(HousekeepingService).run(EXPIRED_HELD_MESSAGES, new Date());
      // Released, not deleted: the group was admitted all along.
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 0 });
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "collecting", waiting: false }]);
      const heldDiscarded = await schema.query<{ held_discarded_at: Date | null }>(
        "select held_discarded_at from telegram_groups where connection_id = $1",
        [connectionId],
      );
      expect(heldDiscarded.rows[0]?.held_discarded_at).toBeNull();

      const date = isoOf(clock).slice(0, 10);
      await dayHolding(fixture, connectionId, dayPath(bot, club, date), ["Collected, and waiting."]);
    });
  });

  describe("the wait's end, and a verdict written beside it", () => {
    it("⚠ a pass's no-call admission that loaded the wait, written after the sweep ended it, still releases what the group held", async () => {
      const { fixture, connectionId, bot } = await aPairedBot();
      const club: TelegramGroupChat = { id: -1_000_000_000_000 + (nextGroupId -= 1), type: "supergroup", title: "Heron Quay" };
      // A stranger's new supergroup, waiting (so never asked about), two messages held.
      await deliver(bot, botMembership({ chat: club, bot, by: STRANGER, date: nowIso() }), said(club, STRANGER, "Old news."));
      await deliver(bot, said(club, STRANGER, "Young news."));
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);

      // ⚠ A latch between the read's gate pass loading the gate and writing what it decided — the one moment
      // that makes the load stale. The store's own reads and writes run unchanged; only the load waits.
      const store = api.app.get(ReceivedContentStore);
      const open = store.open.bind(store);
      let loaded = (): void => undefined;
      const passLoaded = new Promise<void>((resolve) => {
        loaded = resolve;
      });
      let release = (): void => undefined;
      const latch = new Promise<void>((resolve) => {
        release = resolve;
      });
      store.open = (scope, id, signal) => {
        const opened = open(scope, id, signal);
        if (id !== connectionId) return opened;
        return {
          ...opened,
          gatePass: async () => {
            const gate = await opened.gatePass();
            loaded();
            await latch;
            return gate;
          },
        };
      };
      try {
        const reading = read(fixture, connectionId);
        await passLoaded;
        // Meanwhile: the wait's ten minutes and the older row's three days pass, and cron's sweep ends the
        // wait — the group still pending, so nothing released — and deletes the expired row.
        await waitedTenMinutes(connectionId, club);
        await schema.query(
          `update telegram_messages set created_at = created_at - interval '73 hours'
            where connection_id = $1 and message_id = (select min(message_id) from telegram_messages where connection_id = $1)`,
          [connectionId],
        );
        await api.app.get(HousekeepingService).run(EXPIRED_HELD_MESSAGES, new Date());
        expect(await groupsOf(connectionId)).toMatchObject([{ admission: "pending", waiting: false }]);
        release();
        await reading;
      } finally {
        store.open = open;
        release();
      }

      // The pass collected it with the switch off, and — its wait over — released the younger message.
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "collecting", admission_reason: "gate_off" }]);
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 0 });
      const date = isoOf(clock).slice(0, 10);
      const day = await dayHolding(fixture, connectionId, dayPath(bot, club, date), ["Young news."]);
      expect(day).not.toContain("Old news.");
    });

    it("a group the Owner collected and then left inside its wait: the wait's end releases what it kept, the leave line with it", async () => {
      const { fixture, connectionId, bot } = await aPairedBot();
      const club: TelegramGroupChat = { id: -1_000_000_000_000 + (nextGroupId -= 1), type: "supergroup", title: "Tern Hall" };
      await deliver(
        bot,
        botMembership({ chat: club, bot, by: OWNER, date: nowIso() }),
        said(club, MEMBER, "Kept while it waited."),
        service(club, OWNER, { left_chat_member: OWNER }),
        said(club, MEMBER, "Dropped: she is gone."),
      );
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "stopped", admission_reason: "paired_account_left", waiting: true }]);
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 2 });

      // No link ever comes; the read ends the wait.
      await waitedTenMinutes(connectionId, club);
      const date = isoOf(clock).slice(0, 10);
      const day = await dayHolding(fixture, connectionId, dayPath(bot, club, date), ["Kept while it waited.", "left"]);
      expect(day).toContain("Ilse Marchetti (@imarchetti_ops, id 5550000381) left");
      expect(day).not.toContain("Dropped: she is gone.");
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 0 });
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });
  });

  describe("migration noise never reaches the gate", () => {
    it.each([
      ["both before the pair", (s: Sent) => [s.goneFromOldChat, s.addedToSupergroup, s.migrateFrom, s.migrateTo]],
      ["both after the pair", (s: Sent) => [s.migrateFrom, s.migrateTo, s.goneFromOldChat, s.addedToSupergroup]],
      ["the old chat's before, the new chat's after", (s: Sent) => [s.goneFromOldChat, s.migrateTo, s.migrateFrom, s.addedToSupergroup]],
      ["the new chat's before, the old chat's after", (s: Sent) => [s.addedToSupergroup, s.migrateFrom, s.migrateTo, s.goneFromOldChat]],
    ])("%s: still collected, the bot present, one row in the group list with its date — no call, no leave", async (_, ordered) => {
      const { fixture, connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      telegram.resetCalls();

      // The noise a second after the pair: the old chat's "left" and the stranger's addition under the new
      // id are each newer than anything the link recorded, so only the rules keep them from the gate.
      await deliver(bot, ...ordered(conversion(bot, chats, STRANGER, { noiseLater: true })));
      await expectOneGroup(connectionId, chats.old, chats.supergroup, await linkedByOf(connectionId, chats.supergroup));
      const [group] = await groupsOf(connectionId);
      expect(group).toMatchObject({ admission: "collecting", admission_reason: "added_by_paired_account" });
      expect(["left", "kicked"]).not.toContain(group?.bot_status);
      expect(gateCalls()).toEqual([]);

      const list = admissionsResponseSchema.parse(
        await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/admissions`)).json(),
      ).admissions;
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ state: "collecting", title: "Book club" });
      expect(list[0]?.migrated_at).not.toBeNull();
    });
  });

  describe("after the conversion", () => {
    it("a re-check asks on the new chat id, and a non-member's group stops — the bot stays", async () => {
      const { fixture, connectionId, bot } = await aPairedBot();
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);
      const chats = aGroupToConvert();
      await deliver(bot, botMembership({ chat: chats.old, bot, by: STRANGER, date: nowIso() }), said(chats.old, STRANGER, "Collected."));
      const sent = conversion(bot, chats, STRANGER);
      await deliver(bot, sent.migrateTo, sent.migrateFrom);
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
      telegram.setMember(chats.supergroup.id, OWNER.id, { status: "left" });
      telegram.resetCalls();

      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([`getChatMember ${chats.supergroup.id}`]);
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "stopped", admission_reason: "paired_account_not_member" }]);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("late old-chat content, an edit under either id and a reply across the boundary land on the right day", async () => {
      const { fixture, connectionId, bot } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      const early = tick();
      const before = said(chats.old, MEMBER, "Written before the upgrade.", early);
      const editedHere = said(chats.old, MEMBER, "Edit me in the old chat.", early);
      await deliver(bot, editedHere);
      const sent = conversion(bot, chats, STRANGER);
      await deliver(bot, sent.migrateFrom, sent.migrateTo);

      const date = isoOf(clock).slice(0, 10);
      // Late old-chat content: sent before the upgrade, delivered after the link.
      await deliver(bot, before);
      // An edit of a pre-migration message under the old ids updates the original row…
      const oldMessage = editedHere.message as Record<string, unknown>;
      await deliver(bot, { edited_message: { ...oldMessage, text: "Edited under the old ids.", edit_date: tick() } });
      // …and one Telegram sends under the new ids is a row of its own, on the original's day.
      nextSupergroupMessageId += 1;
      await deliver(bot, {
        edited_message: {
          message_id: nextSupergroupMessageId,
          date: early,
          chat: chats.supergroup,
          from: MEMBER,
          text: "Edited under the new ids.",
          edit_date: tick(),
        },
      });
      // A reply in the supergroup to a pre-migration message renders from the copy Telegram embedded.
      const reply = saidInSupergroup(chats.supergroup, OWNER, "Replying across the boundary.");
      (reply.message as Record<string, unknown>).reply_to_message = { message_id: 900, date: early, from: MEMBER, text: "Written before the upgrade." };
      await deliver(bot, reply);

      const day = await dayHolding(fixture, connectionId, dayPath(bot, chats.old, date), [
        "Written before the upgrade.",
        "Edited under the old ids.",
        "Edited under the new ids.",
        "Replying across the boundary.",
      ]);
      expect(day).not.toContain("Edit me in the old chat.");
      // Late old-chat content carries no chat part: the old id is the key.
      expect(day).toContain(`msg: ${(before.message as { message_id: number }).message_id}\n`);
      expect(day).toContain(`msg: ${nextSupergroupMessageId - 1} · chat ${chats.supergroup.id}`);
      expect(day).toContain('reply: msg 900 · Aiyana · "Written before the upgrade."');
      expect(await groupsOf(connectionId)).toHaveLength(1);
    });
  });
});

/** What one conversion sends. */
type Sent = ReturnType<typeof migrationPair> & ReturnType<typeof migrationNoise>;
