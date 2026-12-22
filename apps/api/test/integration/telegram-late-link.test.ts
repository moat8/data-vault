import { admissionsResponseSchema, connectWithTokenResponseSchema, instructionsSnapshotSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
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
  migrationPair,
  pairAccount,
  switchGate,
} from "../support/telegram-gate.js";

/**
 * **A late or missing link still finds the group**.
 *
 * Two ways a conversion is found when its service messages do not settle it. **A per-group call answered
 * with a migration id** — from the webhook's check or the read's gate pass — records the link and asks once
 * more on the new id when the link names the same group; it is never taken for the group being gone. **A
 * link that comes after the new supergroup rendered** as a group of its own — a service message more than
 * ten minutes late, or a `ChatMigrated` after the service messages were lost — moves nothing: both groups
 * stay, each names the other, the Source guide shows the pair and the group list two rows. And the read asks a
 * basic group, whose chat id can still answer with the migration, before a supergroup's first verdict: a
 * missing link must never end in the bot leaving the group it continues.
 *
 * Driven from outside, as `telegram-migration.test.ts` is: the Owner's browser, Telegram (the
 * fake, whose `migrateChat` makes per-group calls on the old id answer `400` naming the new one and moves
 * the old chat's members), a Device, and what the world observes — **what Telegram was asked to do**, the
 * files, the group list — and rows where the promise is about storage (*nothing moves*).
 *
 * ⚠ **Time is arranged, never waited for**: a migration wait's ten minutes and a re-check's day cannot pass
 * here, so a test moves a deadline or an attempt back by SQL, marked where it stands — and the product's own
 * door, a read, then acts on it. Rendering is asserted as **eventual**: the horizon is cluster-wide.
 */

const TELEGRAM_UNDER_TEST = "telegram";

/** Synthetic people: the Owner, whose account is paired; a stranger; a member. */
const OWNER: TelegramPerson = { id: 5_550_000_391, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const STRANGER: TelegramPerson = { id: 5_550_000_392, is_bot: false, first_name: "Radu", last_name: "Constantin" };
const MEMBER: TelegramPerson = { id: 5_550_000_393, is_bot: false, first_name: "Aiyana", username: "aiyana_k" };

interface ManifestPage {
  readonly items: { readonly path: string; readonly kind: string }[];
  readonly manifest_version: string;
}

/** Telegram's next date, in Unix seconds: now, rounded up, and always a second after the last. */
let clock = 0;
const tick = (): number => {
  clock = Math.max(clock + 1, Math.ceil(Date.now() / 1000));
  return clock;
};
const isoOf = (seconds: number): string => new Date(seconds * 1000).toISOString();
const nowIso = (): string => isoOf(tick());

describeIntegration("Telegram: a late or missing link still finds the group", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    Object.assign(api.app.get(SourceRegistry).require("telegram"), defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN));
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
      identity: { sub: `telegram-late-link-${seq}-${newUuidV7()}`, email: `telegram-late-link-${seq}@example.com` },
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

  let nextBotId = 7_000_000_390;
  /** A signed-in Owner with a connected bot, the switch explicitly on, and the Owner's account linked. */
  const aPairedBot = async (): Promise<{ fixture: TestAccountFixture; bot: FakeBot; connectionId: string }> => {
    const fixture = await enrol();
    nextBotId += 1;
    const bot = telegram.addBot({ id: nextBotId, username: `northwind_late_link_${nextBotId}_bot` });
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

  let nextGroupId = -4_398_000_000;
  /** A basic group, and the supergroup it becomes: `-100…` and the old id's digits, one title for both. */
  const aGroupToConvert = (title = "Book club"): { old: TelegramGroupChat; supergroup: TelegramGroupChat } => {
    nextGroupId -= 1;
    return {
      old: { id: nextGroupId, type: "group", title },
      supergroup: { id: -1_000_000_000_000 + nextGroupId, type: "supergroup", title },
    };
  };

  let nextMessageId = 6_000;
  const said = (chat: TelegramGroupChat, from: TelegramPerson, text: string): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: tick(), chat, from, text } };
  };
  const service = (chat: TelegramGroupChat, from: TelegramPerson, event: Record<string, unknown>): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: tick(), chat, from, ...event } };
  };
  /** A supergroup's own message numbers restart: the pair's is 1, the rest from 2. */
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

  /** What a conversion's service messages say, both of one date — delivered late, or never. */
  const thePair = (chats: { old: TelegramGroupChat; supergroup: TelegramGroupChat }) => {
    nextMessageId += 1;
    return migrationPair({ ...chats, by: STRANGER, date: nowIso(), oldMessageId: nextMessageId });
  };

  /** The owner gate's calls Telegram received, as `<method> <chat id>`. */
  const gateCalls = (): string[] =>
    telegram.calls
      .filter((call) => call.via === "http" && (call.method === "getChatMember" || call.method === "leaveChat"))
      .map((call) => `${call.method} ${String(call.params.chat_id)}`);

  /** Every group of the Connection, as stored. */
  const groupsOf = async (connectionId: string) =>
    (
      await schema.query<{
        file_key: string;
        chat_type: string;
        admission: string;
        admission_reason: string;
        bot_status: string | null;
        leave_outcome: string | null;
        waiting: boolean;
      }>(
        `select file_key::text, chat_type, admission, admission_reason, bot_status, leave_outcome,
                link_wait_until is not null as waiting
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

  /** Every message of the Connection, by the key of the group it belongs to and the chat it came under. */
  const messagesOf = async (connectionId: string) =>
    (
      await schema.query<{ file_key: string; chat_id: string; held: boolean }>(
        `select g.file_key::text, m.chat_id::text, m.held
           from telegram_messages m join telegram_groups g on g.id = m.group_id
          where m.connection_id = $1 order by m.chat_id desc, m.message_id`,
        [connectionId],
      )
    ).rows.map((row) => ({ fileKey: Number(row.file_key), chatId: Number(row.chat_id), held: row.held }));

  const counted = async (table: "telegram_groups" | "telegram_chat_ids" | "telegram_messages", connectionId: string): Promise<number> =>
    Number(
      (await schema.query<{ n: string }>(`select count(*)::text as n from ${table} where connection_id = $1`, [connectionId])).rows[0]?.n,
    );

  // ── Reads, the Device, the group list ─────────────────────────────────────────────────────────────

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

  const guide = async (fixture: TestAccountFixture): Promise<string> => {
    await readsSettled(api.queuePrefix);
    const response = await fixture.client.get("/api/device/instructions");
    expect(response.status).toBe(200);
    const file = instructionsSnapshotSchema.parse(await response.json()).files.find((item) => item.path === "telegram/AGENTS.md");
    if (!file) throw new Error("the Device instructions omitted the Telegram guide");
    return file.content;
  };

  /** A group's day file, under its key. */
  const dayPath = (bot: FakeBot, group: TelegramGroupChat, date: string): string => {
    const key = String(-group.id);
    return `telegram/${bot.username}__${bot.id}/${group.title}__${key}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${key}_${date}.md`;
  };

  /** Reads until the file at `path` holds every one of `texts`, and answers its bytes. */
  const fileHolding = async (fixture: TestAccountFixture, connectionId: string, path: string, texts: readonly string[]): Promise<string> => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await read(fixture, connectionId);
      if ((await manifestNow(fixture)).items.some((item) => item.path === path)) {
        const bytes = await download(fixture, path);
        if (texts.every((text) => bytes.includes(text))) return bytes;
      }
    }
    throw new Error(`the file ${path} never held ${texts.join(", ")}`);
  };

  const groupList = async (fixture: TestAccountFixture, connectionId: string) =>
    admissionsResponseSchema.parse(await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/admissions`)).json())
      .admissions;

  // ── Arranged time ─────────────────────────────────────────────────────────────────────────────────

  /** ⚠ Arranged time: the group keyed by this chat id has waited its ten minutes for a link. */
  const waitedTenMinutes = async (connectionId: string, chat: TelegramGroupChat): Promise<void> => {
    const { rows } = await schema.query(
      "update telegram_groups set link_wait_until = now() - interval '1 second' where connection_id = $1 and file_key = $2 returning id",
      [connectionId, chat.id],
    );
    expect(rows).toHaveLength(1);
  };

  /** ⚠ Arranged time: the group keyed by this chat id was last asked about, and last heard of, a day ago and more. */
  const askedADayAgo = async (connectionId: string, chat: TelegramGroupChat): Promise<void> => {
    const { rows } = await schema.query(
      `update telegram_groups
          set gate_attempt_at = now() - interval '25 hours', gate_checked_at = now() - interval '25 hours'
        where connection_id = $1 and file_key = $2 returning id`,
      [connectionId, chat.id],
    );
    expect(rows).toHaveLength(1);
  };

  /** ⚠ Arranged time: the group keyed by this chat id was last asked about two minutes ago, so its next update claims a check. */
  const aMinuteSinceItsCheck = async (connectionId: string, chat: TelegramGroupChat): Promise<void> => {
    const { rows } = await schema.query(
      "update telegram_groups set gate_attempt_at = gate_attempt_at - interval '2 minutes' where connection_id = $1 and file_key = $2 returning id",
      [connectionId, chat.id],
    );
    expect(rows).toHaveLength(1);
  };

  /** The Owner adds the bot to the old group, and the group speaks: collected, with no call. */
  const collected = async (bot: FakeBot, old: TelegramGroupChat): Promise<void> => {
    telegram.setMember(old.id, OWNER.id, { status: "member" });
    await deliver(bot, botMembership({ chat: old, bot, by: OWNER, date: nowIso() }), said(old, MEMBER, "Before the upgrade."));
  };

  /**
   * The group is converted and **no service message reaches us** — an outage longer than Telegram keeps
   * them, or lost: per-group calls on the old id answer with the migration from now on, and the new chat
   * announces the bot, added by the stranger who converted it, then speaks. It waits for its link.
   */
  const convertedWithNoLink = async (bot: FakeBot, chats: { old: TelegramGroupChat; supergroup: TelegramGroupChat }): Promise<void> => {
    telegram.migrateChat(chats.old.id, chats.supergroup.id);
    await deliver(
      bot,
      botMembership({ chat: chats.supergroup, bot, by: STRANGER, date: nowIso(), to: "administrator" }),
      saidInSupergroup(chats.supergroup, MEMBER, "First in the supergroup."),
    );
  };

  /**
   * A collected group converted by a stranger; the new chat's add and message arrive, the link does not;
   * its wait ends, and a read asks about it — the Owner moved with the group — and renders it.
   */
  const renderedOnItsOwn = async (
    paired: { fixture: TestAccountFixture; bot: FakeBot; connectionId: string },
    chats: { old: TelegramGroupChat; supergroup: TelegramGroupChat },
  ): Promise<void> => {
    const { fixture, bot, connectionId } = paired;
    await collected(bot, chats.old);
    await deliver(
      bot,
      botMembership({ chat: chats.supergroup, bot, by: STRANGER, date: nowIso(), to: "administrator" }),
      saidInSupergroup(chats.supergroup, MEMBER, "Rendered on its own."),
    );
    telegram.setMember(chats.supergroup.id, OWNER.id, { status: "member" });
    await waitedTenMinutes(connectionId, chats.supergroup);
    const date = isoOf(clock).slice(0, 10);
    await fileHolding(fixture, connectionId, dayPath(bot, chats.supergroup, date), ["Rendered on its own."]);
    expect(await groupsOf(connectionId)).toMatchObject([
      { file_key: chats.old.id, admission: "collecting" },
      { file_key: chats.supergroup.id, admission: "collecting", admission_reason: "paired_account_is_member", waiting: false },
    ]);
  };

  describe("a call answered with a migration id records the link and asks once more on the new id", () => {
    it("from the webhook's check: the link recorded, one repeat on the new id, the group collected as one", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const chats = aGroupToConvert();
      // A stranger's group whose first check failed, then a minute and more passes.
      telegram.failNext({ status: 500, method: "getChatMember" });
      await deliver(bot, botMembership({ chat: chats.old, bot, by: STRANGER, date: nowIso() }), said(chats.old, STRANGER, "Hello."));
      await aMinuteSinceItsCheck(connectionId, chats.old);
      // The Owner is a member; the group was converted, and neither service message came.
      telegram.setMember(chats.old.id, OWNER.id, { status: "member" });
      telegram.migrateChat(chats.old.id, chats.supergroup.id);
      telegram.resetCalls();

      await deliver(bot, said(chats.old, STRANGER, "Still here."));
      expect(gateCalls()).toEqual([`getChatMember ${chats.old.id}`, `getChatMember ${chats.supergroup.id}`]);
      expect(await chatIdsOf(connectionId)).toEqual([
        { chatId: chats.old.id, fileKey: chats.old.id, linkedBy: "first_seen" },
        { chatId: chats.supergroup.id, fileKey: chats.old.id, linkedBy: "api_error" },
      ]);
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, chat_type: "supergroup", admission: "collecting", admission_reason: "paired_account_is_member" },
      ]);
      // Never read as the group being gone: the Owner sees one row, which says it became a supergroup.
      const list = await groupList(fixture, connectionId);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ state: "collecting", title: "Book club" });
      expect(list[0]?.migrated_at).not.toBeNull();
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("from the read's re-check: the link recorded, one repeat on the new id, whose answer is the group's", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      await askedADayAgo(connectionId, chats.old);
      await deliver(bot, said(chats.old, MEMBER, "Active since."));
      // Converted with no service message; the Owner has since left the supergroup.
      telegram.migrateChat(chats.old.id, chats.supergroup.id);
      telegram.setMember(chats.supergroup.id, OWNER.id, { status: "left" });
      telegram.resetCalls();

      await read(fixture, connectionId);
      expect(gateCalls()).toEqual([`getChatMember ${chats.old.id}`, `getChatMember ${chats.supergroup.id}`]);
      expect(await chatIdsOf(connectionId)).toEqual([
        { chatId: chats.old.id, fileKey: chats.old.id, linkedBy: "first_seen" },
        { chatId: chats.supergroup.id, fileKey: chats.old.id, linkedBy: "api_error" },
      ]);
      // The re-check's verdict, on the new id — stopped, and the bot stays.
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, chat_type: "supergroup", admission: "stopped", admission_reason: "paired_account_not_member" },
      ]);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });
  });

  /**
   * ⚠⚠ **The read's order** (38's carry-forward): the link never came, the old group is stopped — its Owner
   * left — and the new supergroup's wait is over, so the read may give it a first verdict. Asked first, the
   * new group would be refused and left: a migration ending in a leave. The old group's chat id can still
   * answer with the migration, so it is asked first, and its link folds the new group before anything else.
   */
  describe("a link that never comes", () => {
    it("⚠ the old group is asked before the new supergroup's first verdict: the link folds it — no first verdict, no leave", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const chats = aGroupToConvert();
      await collected(bot, chats.old);
      await deliver(bot, service(chats.old, OWNER, { left_chat_member: OWNER }));
      telegram.setMember(chats.old.id, OWNER.id, { status: "left" });
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "stopped", admission_reason: "paired_account_left" }]);
      await askedADayAgo(connectionId, chats.old);

      await convertedWithNoLink(bot, chats);
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, admission: "stopped" },
        { file_key: chats.supergroup.id, admission: "pending", admission_reason: "awaiting_check", waiting: true },
      ]);
      await waitedTenMinutes(connectionId, chats.supergroup);
      telegram.resetCalls();

      await read(fixture, connectionId);
      // The old id first; its answer names the supergroup, whose group the link folds — the call repeated
      // on it is the stopped group's re-check. Nothing asked the new group a first verdict; nothing left.
      expect(gateCalls()).toEqual([`getChatMember ${chats.old.id}`, `getChatMember ${chats.supergroup.id}`]);
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, chat_type: "supergroup", admission: "stopped", admission_reason: "paired_account_left" },
      ]);
      expect(await chatIdsOf(connectionId)).toEqual([
        { chatId: chats.old.id, fileKey: chats.old.id, linkedBy: "first_seen" },
        { chatId: chats.supergroup.id, fileKey: chats.old.id, linkedBy: "api_error" },
      ]);
      // The new chat's messages followed the surviving verdict: dropped with a stopped group, never rendered.
      expect((await messagesOf(connectionId)).filter((message) => message.chatId === chats.supergroup.id)).toEqual([]);
      expect((await manifestNow(fixture)).items.some((item) => item.path.includes(`__${-chats.supergroup.id}/`))).toBe(false);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });
  });

  /**
   * **A split**: the new supergroup already rendered as a group of its own before the link came.
   * Its files are on Devices under its own key, and a `pushOnly` Source never retires them — so nothing
   * moves, and each half names the other.
   */
  describe("a link after the new supergroup rendered records a split", () => {
    it("a service message more than ten minutes late: no row moves, each group names the other, the Source guide shows the pair, the list two rows", async () => {
      const paired = await aPairedBot();
      const { fixture, bot, connectionId } = paired;
      const chats = aGroupToConvert();
      await renderedOnItsOwn(paired, chats);
      const before = await messagesOf(connectionId);
      telegram.resetCalls();

      // The pair, late, in both orders' worth: the new chat's half, then the old chat's, then both again.
      const late = thePair(chats);
      await deliver(bot, late.migrateFrom, late.migrateTo);
      const date = isoOf(clock).slice(0, 10);

      // Nothing moved: two groups, each with its own chat id and rows; each of the pair's rows under its chat's group.
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, chat_type: "supergroup", admission: "collecting", admission_reason: "added_by_paired_account" },
        { file_key: chats.supergroup.id, chat_type: "supergroup", admission: "collecting", admission_reason: "paired_account_is_member" },
      ]);
      expect(await chatIdsOf(connectionId)).toEqual([
        { chatId: chats.old.id, fileKey: chats.old.id, linkedBy: "first_seen" },
        { chatId: chats.supergroup.id, fileKey: chats.supergroup.id, linkedBy: "first_seen" },
      ]);
      expect(await messagesOf(connectionId)).toEqual(
        [...before, { fileKey: chats.old.id, chatId: chats.old.id, held: false }, { fileKey: chats.supergroup.id, chatId: chats.supergroup.id, held: false }].sort(
          (a, b) => b.chatId - a.chatId,
        ),
      );
      // A retry of both changes nothing.
      const settled = { groups: await groupsOf(connectionId), chatIds: await chatIdsOf(connectionId) };
      await deliver(bot, late.migrateTo, late.migrateFrom);
      expect({ groups: await groupsOf(connectionId), chatIds: await chatIdsOf(connectionId) }).toEqual(settled);

      // The Source guide shows the pair, each row naming the other's key and actual directory.
      await read(fixture, connectionId);
      const instructions = await guide(fixture);
      expect(instructions).toContain(`| Book club | ${-chats.old.id} | ${chats.old.id}; later messages under key ${-chats.supergroup.id} |`);
      expect(instructions).toContain(`| Book club | ${-chats.supergroup.id} | ${chats.supergroup.id}; continues key ${-chats.old.id} |`);
      expect(instructions).toContain(`Book%20club__${-chats.old.id}/`);
      expect(instructions).toContain(`Book%20club__${-chats.supergroup.id}/`);
      // Each folder's day shows the line, and the new group's day is still there.
      const line = `the group became a supergroup (chat id ${chats.old.id} → ${chats.supergroup.id})`;
      expect(await fileHolding(fixture, connectionId, dayPath(bot, chats.old, date), [line])).toContain("Before the upgrade.");
      expect(await fileHolding(fixture, connectionId, dayPath(bot, chats.supergroup, date), [line])).toContain("Rendered on its own.");

      // The group list: two rows, each saying it became a supergroup. Never merged by title.
      const list = await groupList(fixture, connectionId);
      expect(list.map((row) => [row.title, row.state])).toEqual([
        ["Book club", "collecting"],
        ["Book club", "collecting"],
      ]);
      expect(list.every((row) => row.migrated_at !== null)).toBe(true);
      expect(gateCalls()).toEqual([]);
    });

    it("a ChatMigrated from the read finds the new group rendered: the split recorded, nothing repeated — the re-check fails, and the answer is not the old group's", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: false })).status).toBe(200);
      const chats = aGroupToConvert();
      await deliver(bot, botMembership({ chat: chats.old, bot, by: STRANGER, date: nowIso() }), said(chats.old, STRANGER, "Collected, switch off."));
      // Converted, no service message; with the switch off the new group is collected, and its wait's end
      // at the next read releases what it held — it renders as a group of its own.
      await convertedWithNoLink(bot, chats);
      await waitedTenMinutes(connectionId, chats.supergroup);
      const date = isoOf(clock).slice(0, 10);
      await fileHolding(fixture, connectionId, dayPath(bot, chats.supergroup, date), ["First in the supergroup."]);
      // The switch on again, forward-only: both `gate_off` groups are asked at the next read. The Owner is in the supergroup.
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
      telegram.setMember(chats.supergroup.id, OWNER.id, { status: "member" });
      telegram.resetCalls();

      await read(fixture, connectionId);
      // The old id answers with the migration; its link names another group, so nothing is repeated for the
      // old group. The new group is asked about on its own.
      expect(gateCalls()).toEqual([`getChatMember ${chats.old.id}`, `getChatMember ${chats.supergroup.id}`]);
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, chat_type: "supergroup", admission: "collecting", admission_reason: "gate_off" },
        { file_key: chats.supergroup.id, admission: "collecting", admission_reason: "paired_account_is_member" },
      ]);
      expect(await chatIdsOf(connectionId)).toEqual([
        { chatId: chats.old.id, fileKey: chats.old.id, linkedBy: "first_seen" },
        { chatId: chats.supergroup.id, fileKey: chats.supergroup.id, linkedBy: "first_seen" },
      ]);
      const instructions = await guide(fixture);
      expect(instructions).toContain(`| Book club | ${-chats.old.id} | ${chats.old.id}; later messages under key ${-chats.supergroup.id} |`);
      expect(instructions).toContain(`| Book club | ${-chats.supergroup.id} | ${chats.supergroup.id}; continues key ${-chats.old.id} |`);
      expect(instructions).toContain(`Book%20club__${-chats.old.id}/`);
      expect(instructions).toContain(`Book%20club__${-chats.supergroup.id}/`);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("a ChatMigrated on the webhook's check finds the new group rendered: no repeat, the check failed, nothing refused", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const chats = aGroupToConvert();
      // A stranger's basic group whose first check failed.
      telegram.failNext({ status: 500, method: "getChatMember" });
      await deliver(bot, botMembership({ chat: chats.old, bot, by: STRANGER, date: nowIso() }), said(chats.old, STRANGER, "Hello."));
      // Converted, no service message; the Owner joins the new chat, so it is collected, and renders once its wait ends.
      await convertedWithNoLink(bot, chats);
      await deliver(bot, service(chats.supergroup, OWNER, { new_chat_members: [OWNER] }));
      await waitedTenMinutes(connectionId, chats.supergroup);
      const date = isoOf(clock).slice(0, 10);
      await fileHolding(fixture, connectionId, dayPath(bot, chats.supergroup, date), ["First in the supergroup."]);
      await aMinuteSinceItsCheck(connectionId, chats.old);
      telegram.resetCalls();

      // A late message in the old chat claims its check; the answer names the supergroup, another group's.
      await deliver(bot, said(chats.old, STRANGER, "Late, from the old chat."));
      expect(gateCalls()).toEqual([`getChatMember ${chats.old.id}`]);
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, chat_type: "supergroup", admission: "pending", admission_reason: "check_failed" },
        { file_key: chats.supergroup.id, admission: "collecting", admission_reason: "paired_account_joined" },
      ]);
      expect(await chatIdsOf(connectionId)).toEqual([
        { chatId: chats.old.id, fileKey: chats.old.id, linkedBy: "first_seen" },
        { chatId: chats.supergroup.id, fileKey: chats.supergroup.id, linkedBy: "first_seen" },
      ]);
      expect(telegram.callsTo("leaveChat")).toEqual([]);
    });

    it("a ChatMigrated on an owed leave finds the new group rendered: recorded left, with no repeat — the bot stays in the new group", async () => {
      const { fixture, bot, connectionId } = await aPairedBot();
      const chats = aGroupToConvert();
      // A stranger's basic group, the Owner not in it: refused, and the leave failed.
      telegram.failNext({ status: 500, method: "leaveChat" });
      await deliver(bot, botMembership({ chat: chats.old, bot, by: STRANGER, date: nowIso() }), said(chats.old, STRANGER, "Hello."));
      expect(await groupsOf(connectionId)).toMatchObject([{ admission: "refused", leave_outcome: "failed" }]);
      // Converted, no service message; the Owner joins the new chat, which is collected and renders on its own.
      await convertedWithNoLink(bot, chats);
      await deliver(bot, service(chats.supergroup, OWNER, { new_chat_members: [OWNER] }));
      await waitedTenMinutes(connectionId, chats.supergroup);
      const date = isoOf(clock).slice(0, 10);
      await fileHolding(fixture, connectionId, dayPath(bot, chats.supergroup, date), ["First in the supergroup."]);
      // ⚠ Arranged time: the failed leave is an hour old and owed again.
      await schema.query(
        "update telegram_groups set leave_attempt_at = now() - interval '2 hours' where connection_id = $1 and file_key = $2",
        [connectionId, chats.old.id],
      );
      telegram.resetCalls();

      await read(fixture, connectionId);
      // The old chat is gone and the supergroup is another group's: left, never repeated on the new id.
      expect(gateCalls()).toEqual([`leaveChat ${chats.old.id}`]);
      expect(await groupsOf(connectionId)).toMatchObject([
        { file_key: chats.old.id, chat_type: "supergroup", admission: "refused", leave_outcome: "left" },
        { file_key: chats.supergroup.id, admission: "collecting", bot_status: "administrator", leave_outcome: null },
      ]);
      expect(await chatIdsOf(connectionId)).toEqual([
        { chatId: chats.old.id, fileKey: chats.old.id, linkedBy: "first_seen" },
        { chatId: chats.supergroup.id, fileKey: chats.supergroup.id, linkedBy: "first_seen" },
      ]);
    });
  });

  describe("disconnect after a migration", () => {
    it("deletes every group, chat id and message of the Connection — a folded pair's and a split pair's alike", async () => {
      const paired = await aPairedBot();
      const { fixture, bot, connectionId } = paired;
      // A split pair…
      const split = aGroupToConvert("Book club");
      await renderedOnItsOwn(paired, split);
      const late = thePair(split);
      await deliver(bot, late.migrateTo);
      // …and a folded one.
      const folded = aGroupToConvert("Chess club");
      await collected(bot, folded.old);
      const pair = thePair(folded);
      await deliver(bot, pair.migrateFrom);
      expect(await counted("telegram_groups", connectionId)).toBe(3);
      expect(await counted("telegram_chat_ids", connectionId)).toBe(4);

      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`)).status).toBe(200);
      expect(await counted("telegram_groups", connectionId)).toBe(0);
      expect(await counted("telegram_chat_ids", connectionId)).toBe(0);
      expect(await counted("telegram_messages", connectionId)).toBe(0);
    });
  });
});
