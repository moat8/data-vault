import { admissionsResponseSchema, connectWithTokenResponseSchema, errorEnvelopeSchema } from "@moat8/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HELD_MESSAGES_EXPIRE_AFTER_MS } from "../../src/modules/connections/telegram-store.table.js";
import { EXPIRED_HELD_MESSAGES } from "../../src/modules/housekeeping/housekeeping.jobs.js";
import { HousekeepingService } from "../../src/modules/housekeeping/housekeeping.service.js";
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
import {
  type TelegramGroupChat,
  type TelegramPerson,
  botMembership,
  collectEveryGroup,
  pairAccount,
} from "../support/telegram-gate.js";

/**
 * **The group list on the bot's page**.
 *
 * Driven from outside: the test is the Owner's browser (connect, *Create link*, the list's read) and
 * Telegram (the fake delivering adds, messages, members joining and leaving, the bot removed). What it
 * observes is the list's answer — its sentences, its order, and that it carries no id but each group's
 * row id — the refusals, and the log lines. Every sentence is asserted against the spec's *Copy*,
 * verbatim. And the Owner's *Leave*: what Telegram is asked, what is recorded, and what
 * a failure leaves as it was.
 *
 * The verdicts a first check writes — a refusal, a failed leave, a failed check, a member found — are the
 * webhook's real check (29), on the fake's scripted `getChatMember` and `leaveChat` answers; the re-check
 * that stops a group is a real read's gate pass (30), run by a Device's pulse; the switch is turned off
 * through its route (30). The discarded stamp is the real sweep's (31), run by cron's door. What is
 * written by hand is arranged, and says so: a message aged past the sweep's three days, a check's last
 * attempt aged past its ten minutes, a group document broken.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";

/** Synthetic people: the Owner, whose account is paired, and a stranger. */
const OWNER: TelegramPerson = { id: 5_550_000_281, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const STRANGER: TelegramPerson = { id: 5_550_000_282, is_bot: false, first_name: "Radu", last_name: "Constantin" };

/** Further Notes' *Group list*, verbatim. */
const SENTENCE = {
  awaitingPairing: "Waiting for you to link your Telegram account. Its messages are kept, unread, for up to 3 days.",
  awaitingCheck:
    "Waiting to check that you're in this group. That happens when the group next has a message, or the next time one of your computers syncs.",
  checkFailed:
    "Telegram didn't say whether you're in this group; Moat8 will ask again. If this lasts, remove the bot and add it again from your own account.",
  addedByPairedAccount: "You added the bot.",
  pairedAccountIsMember: "You're a member of this group.",
  pairedAccountJoined: "You joined this group.",
  gateOff: "Collected because 'Collect only groups I'm in' is off.",
  refused: "Someone else added the bot, and you're not in this group, so the bot left.",
  leaveFailed: "The bot could not leave. Remove it in Telegram.",
  pairedAccountLeft:
    "You left this group, so Moat8 stopped collecting it. The bot is still there and resumes if you come back.",
  stoppedNotMember: "Telegram says you're no longer in this group, so Moat8 stopped collecting it. It checks again daily.",
  removed: "The bot is no longer in this group.",
} as const;

const at = (iso: string): number => Date.parse(iso) / 1000;

describeIntegration("Telegram: the group list on the bot's page", () => {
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

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-admissions-${seq}-${newUuidV7()}`, email: `telegram-admissions-${seq}@example.com` },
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
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  let nextBotId = 7_000_000_280;
  let nextGroupId = -1_001_555_000_280;

  /** A signed-in Owner with a connected bot, a legacy gate-on state. */
  const aConnectedBot = async (): Promise<{ fixture: TestAccountFixture; bot: FakeBot; connectionId: string }> => {
    const fixture = await enrol();
    nextBotId += 1;
    const bot = telegram.addBot({ id: nextBotId, username: `northwind_list_${nextBotId}_bot` });
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    // Preserve a legacy bot's gate-on, unpaired state; new bots cannot enable it before linking.
    await schema.query("update telegram_bots b set gate_on = true from connections c where c.id = b.connection_id and c.id = $1 and c.vault_id = $2", [connectionId, fixture.scope.vaultId]);
    return { fixture, bot, connectionId };
  };

  const aGroup = (title: string): TelegramGroupChat => {
    nextGroupId -= 1;
    return { id: nextGroupId, type: "supergroup", title };
  };

  /**
   * A basic group: checked with Telegram at once when a stranger adds the bot (29) — a supergroup first
   * heard from now would be in its migration wait, and nothing would ask.
   */
  let nextBasicGroupId = -4_155_000_280;
  const aBasicGroup = (title: string): TelegramGroupChat => {
    nextBasicGroupId -= 1;
    return { id: nextBasicGroupId, type: "group", title };
  };

  let nextMessageId = 100;
  const said = (chat: TelegramGroupChat, date: string, from: TelegramPerson, text: string): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: at(date), chat, from, text } };
  };
  const service = (chat: TelegramGroupChat, date: string, from: TelegramPerson, event: Record<string, unknown>) => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: at(date), chat, from, ...event } };
  };

  /** Telegram delivers these updates, in this order; every one is answered `200`. */
  const deliver = async (bot: FakeBot, ...updates: Record<string, unknown>[]): Promise<void> => {
    for (const update of updates) expect(telegram.post(bot.id, update)).toBeTypeOf("number");
    expect(await telegram.deliverPending(bot.id)).toEqual(updates.map(() => 200));
  };

  const pair = (fixture: TestAccountFixture, connectionId: string, bot: FakeBot) =>
    pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: OWNER });

  /**
   * **One complete refresh job**, as a Device's pulse starts one — `telegram-read-health.test.ts`'s
   * argument. Waiting for the queues to settle (`support/queue.ts`) is waiting for the job.
   */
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

  const admissionsPath = (connectionId: string): string => `/api/dashboard/connections/${connectionId}/admissions`;

  const readList = async (fixture: TestAccountFixture, connectionId: string) => {
    const response = await asBrowser(fixture, "GET", admissionsPath(connectionId));
    expect(response.status).toBe(200);
    const text = await response.text();
    return { text, list: admissionsResponseSchema.parse(JSON.parse(text)).admissions };
  };

  /**
   * ⚠ **An arrangement, never a verdict** — a group row's time moved back, or its document broken, on a
   * group that arrived through the webhook. Keyed by the group's chat id, as the store keys it.
   */
  const arranged = async (connectionId: string, chat: TelegramGroupChat, set: string, values: readonly unknown[] = []) => {
    const { rows } = await schema.query(
      `update telegram_groups set ${set} where connection_id = $1 and file_key = $2 returning id`,
      [connectionId, chat.id, ...values],
    );
    expect(rows).toHaveLength(1);
  };

  describe("what the list says, in what order, and that it names a group by its row id alone", () => {
    it("shows every group the bot heard from with the spec's sentence, what needs the Owner first, and no chat id", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      const waiting = aGroup("Harbour Watch");
      const added = aGroup("Northwind Ops");
      const joined = aGroup("Quay Logistics");
      const left = aGroup("Tern Hall");
      const removed = aGroup("Kestrel Yard");

      // Before the Owner links an account: a group first heard from by a message — its add never seen —
      // waits for the link, with no evidence behind its admission.
      await deliver(bot, said(waiting, "2026-03-04T09:01:00Z", STRANGER, "Is this thing on?"));
      const beforePairing = await readList(fixture, connectionId);
      expect(beforePairing.list).toMatchObject([{ title: "Harbour Watch", state: "pending", reason: SENTENCE.awaitingPairing }]);

      await pair(fixture, connectionId, bot);
      // The stranger's add below is not checked: a supergroup first heard from now is in its migration
      // wait, so the group is still waiting when the Owner's join decides it.
      await deliver(
        bot,
        // The Owner adds the bot: collected at once.
        botMembership({ chat: added, bot, by: OWNER, date: "2026-03-04T10:00:00Z" }),
        said(added, "2026-03-04T10:05:00Z", OWNER, "Welcome, bot."),
        // A stranger adds it and the Owner joins: collected when she joined.
        botMembership({ chat: joined, bot, by: STRANGER, date: "2026-03-04T10:10:00Z" }),
        service(joined, "2026-03-04T10:12:00Z", STRANGER, { new_chat_members: [OWNER] }),
        said(joined, "2026-03-04T10:20:00Z", STRANGER, "Glad you're here."),
        // The Owner adds it and later leaves: stopped, and the bot stays.
        botMembership({ chat: left, bot, by: OWNER, date: "2026-03-04T11:00:00Z" }),
        said(left, "2026-03-04T11:01:00Z", OWNER, "Short visit."),
        service(left, "2026-03-04T11:02:00Z", OWNER, { left_chat_member: OWNER }),
        // The Owner adds it and a stranger removes it: shown as removed, since it was removed.
        botMembership({ chat: removed, bot, by: OWNER, date: "2026-03-04T12:00:00Z" }),
        said(removed, "2026-03-04T12:01:00Z", OWNER, "Hello, yard."),
        botMembership({ chat: removed, bot, by: STRANGER, date: "2026-03-04T12:30:00Z", from: "member", to: "kicked" }),
      );

      const { result, logs } = await logsDuring(() => readList(fixture, connectionId));
      const { list, text } = result;
      expect(list).toEqual([
        {
          id: expect.any(String),
          title: "Harbour Watch",
          state: "pending",
          // Linking moved it from waiting for the link to waiting for a check.
          reason: SENTENCE.awaitingCheck,
          action: null,
          since: expect.any(String),
          last_message_at: "2026-03-04T09:01:00.000Z",
          discarded_before: null,
          migrated_at: null,
          can_leave: true,
        },
        {
          id: expect.any(String),
          title: "Quay Logistics",
          state: "collecting",
          reason: SENTENCE.pairedAccountJoined,
          action: null,
          since: "2026-03-04T10:12:00.000Z",
          last_message_at: "2026-03-04T10:20:00.000Z",
          discarded_before: null,
          migrated_at: null,
          can_leave: true,
        },
        {
          id: expect.any(String),
          title: "Northwind Ops",
          state: "collecting",
          reason: SENTENCE.addedByPairedAccount,
          action: null,
          since: "2026-03-04T10:00:00.000Z",
          last_message_at: "2026-03-04T10:05:00.000Z",
          discarded_before: null,
          migrated_at: null,
          can_leave: true,
        },
        {
          id: expect.any(String),
          title: "Tern Hall",
          state: "stopped",
          reason: SENTENCE.pairedAccountLeft,
          action: null,
          since: "2026-03-04T11:02:00.000Z",
          // The leave's own line is stored: the admission before it was collecting.
          last_message_at: "2026-03-04T11:02:00.000Z",
          discarded_before: null,
          migrated_at: null,
          can_leave: true,
        },
        {
          id: expect.any(String),
          title: "Kestrel Yard",
          state: "removed",
          reason: SENTENCE.removed,
          action: null,
          since: "2026-03-04T12:30:00.000Z",
          last_message_at: "2026-03-04T12:01:00.000Z",
          discarded_before: null,
          migrated_at: null,
          can_leave: false,
        },
      ]);
      // An initial admission no evidence decided is shown since the group was first heard from: in this run.
      const first = list[0];
      expect(Date.now() - Date.parse(first?.since ?? "")).toBeLessThan(10 * 60_000);

      // One id per group, its row id; no chat id, signed or not; no person's id; not the bot's.
      const { rows } = await schema.query<{ id: string }>("select id from telegram_groups where connection_id = $1", [connectionId]);
      expect(list.map((entry) => entry.id).sort()).toEqual(rows.map((row) => row.id).sort());
      const ids = [
        ...[waiting, added, joined, left, removed].flatMap((chat) => [String(chat.id), String(-chat.id)]),
        String(OWNER.id),
        String(STRANGER.id),
        String(bot.id),
      ];
      for (const id of ids) expect(text.includes(id), `the list carries ${id}`).toBe(false);
      for (const entry of JSON.parse(text).admissions as Record<string, unknown>[]) {
        expect(Object.keys(entry).sort()).toEqual([
          "action",
          "can_leave",
          "discarded_before",
          "id",
          "last_message_at",
          "migrated_at",
          "reason",
          "since",
          "state",
          "title",
        ]);
      }
      // Titles are content: they reach the Owner's page and no log line.
      for (const title of ["Harbour Watch", "Northwind Ops", "Quay Logistics", "Tern Hall", "Kestrel Yard"]) {
        expect(logs.includes(title), `the logs carry ${title}`).toBe(false);
      }
    });

    it("serves the verdicts a check and the sweep write, the action a failed leave needs, and (untitled) for a title that will not open", async () => {
      const { fixture, bot, connectionId } = await aConnectedBot();
      await pair(fixture, connectionId, bot);
      const leaveFailed = aBasicGroup("Osprey Point");
      const refused = aBasicGroup("Gannet Rock");
      const checkFailed = aBasicGroup("Dunlin Flats");
      const member = aBasicGroup("Plover Bank");
      const stopped = aBasicGroup("Curlew Marsh");
      const unreadable = aBasicGroup("Sanderling Cove");
      // Each is a stranger's group, checked with Telegram at once (29) on the fake's scripted answers: the
      // Owner is not in Osprey Point (refused, and its leave fails) nor in Gannet Rock (refused, the bot
      // left); Dunlin Flats' check fails; the Owner is in the other three.
      const scripted = new Map<TelegramGroupChat, () => void>([
        [leaveFailed, () => telegram.failNext({ status: 500, method: "leaveChat" })],
        [refused, () => undefined],
        [checkFailed, () => telegram.failNext({ status: 500, method: "getChatMember" })],
        [member, () => telegram.setMember(member.id, OWNER.id, { status: "member" })],
        [stopped, () => telegram.setMember(stopped.id, OWNER.id, { status: "member" })],
        [unreadable, () => telegram.setMember(unreadable.id, OWNER.id, { status: "member" })],
      ]);
      for (const [index, [chat, script]] of [...scripted].entries()) {
        script();
        await deliver(
          bot,
          botMembership({ chat, bot, by: STRANGER, date: `2026-03-05T0${index}:00:00Z` }),
          said(chat, `2026-03-05T0${index}:30:00Z`, STRANGER, "Anyone here?"),
        );
      }
      expect(telegram.callsTo("leaveChat").map((call) => call.params.chat_id)).toEqual([leaveFailed.id, refused.id]);

      // The sweep, for real (31): Dunlin Flats' first message has waited past its three days — moved back
      // 73 hours, an arrangement, since three days cannot pass here — and a second, later one has not.
      await deliver(bot, said(checkFailed, "2026-03-05T02:45:00Z", STRANGER, "Still here?"));
      const { rows: movedBack } = await schema.query(
        `update telegram_messages m set created_at = m.created_at - interval '73 hours'
           from telegram_groups g
          where g.id = m.group_id and m.connection_id = $1 and g.file_key = $2 and m.sent_at = $3
          returning m.id`,
        [connectionId, checkFailed.id, new Date("2026-03-05T02:30:00Z")],
      );
      expect(movedBack).toHaveLength(1);
      const swept = new Date();
      expect((await api.app.get(HousekeepingService).run(EXPIRED_HELD_MESSAGES, swept)).collected).toBe(1);

      // The Owner leaves Curlew Marsh without a word the bot sees, and links her account again: the next
      // read's gate pass asks about every collected group checked before that (30) — ten minutes after
      // their first checks, which is arranged — and Telegram now says she is not in Curlew Marsh.
      telegram.setMember(stopped.id, OWNER.id, { status: "left" });
      await pair(fixture, connectionId, bot);
      for (const chat of [member, stopped, unreadable]) {
        await arranged(connectionId, chat, "gate_attempt_at = gate_attempt_at - interval '11 minutes'");
      }
      await read(fixture, connectionId);
      expect(telegram.callsTo("getChatMember").slice(-3).map((call) => call.params.chat_id).sort()).toEqual(
        [member.id, stopped.id, unreadable.id].sort(),
      );
      // An arrangement, not a verdict: a group document that will not open.
      await arranged(connectionId, unreadable, "document_encrypted = '\\x00'");

      // And a group added while the switch is off: collected with no question.
      await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
      const open = aGroup("Avocet Reach");
      await deliver(
        bot,
        botMembership({ chat: open, bot, by: STRANGER, date: "2026-03-05T09:00:00Z" }),
        said(open, "2026-03-05T09:30:00Z", STRANGER, "Open door."),
      );

      const { list } = await readList(fixture, connectionId);
      expect(list.map(({ title, state, reason, action }) => ({ title, state, reason, action }))).toEqual([
        // What needs the Owner, the newest message first: a failed check, and a leave to finish by hand.
        { title: "Dunlin Flats", state: "pending", reason: SENTENCE.checkFailed, action: null },
        { title: "Osprey Point", state: "refused", reason: SENTENCE.refused, action: SENTENCE.leaveFailed },
        // Collected, the newest message first.
        { title: "Avocet Reach", state: "collecting", reason: SENTENCE.gateOff, action: null },
        { title: "(untitled)", state: "collecting", reason: SENTENCE.pairedAccountIsMember, action: null },
        { title: "Plover Bank", state: "collecting", reason: SENTENCE.pairedAccountIsMember, action: null },
        { title: "Curlew Marsh", state: "stopped", reason: SENTENCE.stoppedNotMember, action: null },
        { title: "Gannet Rock", state: "refused", reason: SENTENCE.refused, action: null },
      ]);
      // The sweep deleted everything held from 72 hours before it ran.
      expect(list.find((entry) => entry.title === "Dunlin Flats")?.discarded_before).toBe(
        new Date(swept.getTime() - HELD_MESSAGES_EXPIRE_AFTER_MS).toISOString(),
      );
      expect(list.filter((entry) => entry.discarded_before !== null)).toHaveLength(1);
    });

    it("answers an empty list for a bot that has heard from no group", async () => {
      const { fixture, connectionId } = await aConnectedBot();
      expect((await readList(fixture, connectionId)).list).toEqual([]);
    });
  });

  describe("the Owner's Leave", () => {
    const leavePath = (connectionId: string, groupId: string): string => `${admissionsPath(connectionId)}/${groupId}/leave`;

    /** A connected bot, and one group the Owner added it to, collected with one message stored. */
    const aCollectedGroup = async (title: string) => {
      const connected = await aConnectedBot();
      await pair(connected.fixture, connected.connectionId, connected.bot);
      const chat = aGroup(title);
      await deliver(
        connected.bot,
        botMembership({ chat, bot: connected.bot, by: OWNER, date: "2026-03-06T10:00:00Z" }),
        said(chat, "2026-03-06T10:05:00Z", OWNER, "Hello."),
      );
      const [group] = (await readList(connected.fixture, connected.connectionId)).list;
      expect(group).toMatchObject({ title, state: "collecting", can_leave: true });
      return { ...connected, chat, groupId: group?.id ?? "" };
    };

    const storedMessages = async (connectionId: string): Promise<number> =>
      (await schema.query("select 1 from telegram_messages where connection_id = $1", [connectionId])).rows.length;

    it("makes the bot leave, with a session alone, and the list shows the group removed at once, its messages kept", async () => {
      const { fixture, connectionId, chat, groupId } = await aCollectedGroup("Northwind Ops");
      // Never step-up gated: a session two hours old will do.
      await schema.query("update sessions set authenticated_at = now() - interval '2 hours' where account_id = $1", [
        fixture.accountId,
      ]);
      const before = await storedMessages(connectionId);
      const leaves = telegram.callsTo("leaveChat").length;

      const response = await asBrowser(fixture, "POST", leavePath(connectionId, groupId));
      expect(response.status).toBe(204);
      expect(telegram.callsTo("leaveChat").slice(leaves).map((call) => call.params.chat_id)).toEqual([chat.id]);

      const { list } = await readList(fixture, connectionId);
      expect(list).toMatchObject([{ id: groupId, state: "removed", reason: SENTENCE.removed, can_leave: false }]);
      expect(await storedMessages(connectionId)).toBe(before);
    });

    it("counts a 403 as left: the bot is already out", async () => {
      const { fixture, connectionId, groupId } = await aCollectedGroup("Quay Logistics");
      telegram.failNext({ status: 403, method: "leaveChat", description: "Forbidden: bot is not a member of the supergroup chat" });

      expect((await asBrowser(fixture, "POST", leavePath(connectionId, groupId))).status).toBe(204);
      expect((await readList(fixture, connectionId)).list).toMatchObject([{ id: groupId, state: "removed", can_leave: false }]);
    });

    it("records nothing when Telegram does not confirm, and answers the error; a 401 too, without touching the Connection", async () => {
      const { fixture, connectionId, groupId } = await aCollectedGroup("Tern Hall");
      const unchanged = (await readList(fixture, connectionId)).list;

      telegram.failNext({ status: 500, method: "leaveChat" });
      const failed = await asBrowser(fixture, "POST", leavePath(connectionId, groupId));
      expect(failed.status).toBe(503);
      expect(errorEnvelopeSchema.parse(await failed.json()).error).toBe("request_failed");
      expect((await readList(fixture, connectionId)).list).toEqual(unchanged);

      telegram.failNext({ status: 401, method: "leaveChat", description: "Unauthorized" });
      expect((await asBrowser(fixture, "POST", leavePath(connectionId, groupId))).status).toBe(503);
      expect((await readList(fixture, connectionId)).list).toEqual(unchanged);
      const { rows } = await schema.query<{ state: string }>("select state from connections where id = $1", [connectionId]);
      expect(rows[0]?.state).toBe("active");
    });

    it("answers 404, and asks Telegram nothing, for an unknown group, another bot's group and another Vault's", async () => {
      const mine = await aCollectedGroup("Plover Bank");
      const theirs = await aCollectedGroup("Someone Else's");
      const slack = await ensureConnection(schema, mine.fixture.scope, newUuidV7(), "slack");
      const leaves = telegram.callsTo("leaveChat").length;

      const cases: readonly [string, TestAccountFixture, string, string][] = [
        ["an unknown group", mine.fixture, mine.connectionId, newUuidV7()],
        ["not an id", mine.fixture, mine.connectionId, "not-a-uuid"],
        ["another Vault's group, under my bot", mine.fixture, mine.connectionId, theirs.groupId],
        ["another Vault's bot", mine.fixture, theirs.connectionId, theirs.groupId],
        ["a Connection of another Source", mine.fixture, slack, mine.groupId],
      ];
      for (const [what, fixture, connectionId, groupId] of cases) {
        const response = await asBrowser(fixture, "POST", leavePath(connectionId, groupId));
        expect(response.status, what).toBe(404);
        expect(errorEnvelopeSchema.parse(await response.json()).error, what).toBe("not_found");
      }
      expect(telegram.callsTo("leaveChat")).toHaveLength(leaves);
    });
  });

  describe("who may read the list, and which Connections have one", () => {
    it("is read with a session alone — never a fresh step-up — and not without one", async () => {
      const { fixture, connectionId } = await aConnectedBot();
      await schema.query("update sessions set authenticated_at = now() - interval '2 hours' where account_id = $1", [
        fixture.accountId,
      ]);
      expect((await asBrowser(fixture, "GET", admissionsPath(connectionId))).status).toBe(200);

      const anonymous = await fetch(`${api.baseUrl}${admissionsPath(connectionId)}`, { headers: { origin: TEST_PUBLIC_ORIGIN } });
      expect(anonymous.status).toBe(401);
    });

    it("answers 404 for another Vault's bot, a Connection with no bot, a disconnected bot and an unknown id", async () => {
      const mine = await aConnectedBot();
      const theirs = await aConnectedBot();
      await deliver(
        theirs.bot,
        botMembership({ chat: aGroup("Someone Else's"), bot: theirs.bot, by: STRANGER, date: "2026-03-05T09:00:00Z" }),
      );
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
        const response = await asBrowser(fixture, "GET", admissionsPath(connectionId));
        expect(response.status, what).toBe(404);
        expect(errorEnvelopeSchema.parse(await response.json()).error, what).toBe("not_found");
      }
    });
  });
});
