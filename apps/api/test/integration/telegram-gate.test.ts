import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { MetricsService } from "../../src/platform/metrics/metrics.service.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { samples } from "../support/exposition.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { type TelegramPerson, botMembership, memberUpdate, pairAccount } from "../support/telegram-gate.js";

/**
 * **Groups wait for a verdict, and the free signals decide them**.
 *
 * Driven from outside, as the spec's load-bearing seam asks: the test is the Owner's browser (connect,
 * *Create link*), Telegram (the fake delivering what happens in a group: messages, the bot added or
 * removed, members joining and leaving), and a Device (pulse, Manifest, download). What it observes is
 * what the outside world can: the files a Device receives, the webhook's answers and outcome counter,
 * what Telegram was asked to do — and, where the promise is about storage (*held messages are stored*,
 * *a member update about anyone else writes nothing*), the rows.
 *
 * ⚠ Rendering is asserted as **eventual** — "at the next read" — never as one pass's exact change set:
 * the horizon is cluster-wide and other files run beside this one.
 *
 * A stranger's group is checked with Telegram at once
 * (`integration/telegram-first-check.test.ts`) — so a group whose stranger must keep it waiting is a
 * supergroup first heard from during the test: it is in its migration wait, nothing checks it,
 * and it keeps waiting, as those scenarios need. A group the Owner collects is a **basic group**: a
 * supergroup's wait would hold even what it collects until a read ended the wait, which is not
 * what these scenarios are about. The read's gate pass is `telegram-gate-pass.test.ts`'s.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const PUSH_DELIVERIES_METRIC = "m8r_push_deliveries_total";

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly manifest_version: string;
}

/** Synthetic people: the Owner, whose account is paired, and two others. */
const OWNER: TelegramPerson = { id: 5_550_000_711, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const STRANGER: TelegramPerson = { id: 5_550_000_712, is_bot: false, first_name: "Radu", last_name: "Constantin" };
const MEMBER: TelegramPerson = { id: 5_550_000_713, is_bot: false, first_name: "Aiyana", username: "aiyana_k" };

const at = (iso: string): number => Date.parse(iso) / 1000;

describeIntegration("Telegram: groups wait for a verdict, and the free signals decide them", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    // The outcome counter exists only with a metrics port [`metrics.service.ts`].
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

  afterEach(() => {telegram.resetCalls(); Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});});

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-gate-${seq}-${newUuidV7()}`, email: `telegram-gate-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_700;
  let nextGroupId = -1_001_555_000_700;
  let nextBasicGroupId = -4_555_000_700;
  /**
   * A fresh bot and a fresh group for one test, so no two tests share a key, a queue or a verdict: a
   * supergroup, in its migration wait all test long, or a basic group, which never waits.
   */
  const aBotAndGroup = (kind: "supergroup" | "group") => {
    nextBotId += 1;
    nextGroupId -= 1;
    nextBasicGroupId -= 1;
    const bot = telegram.addBot({ id: nextBotId, username: `northwind_gate_${nextBotId}_bot` });
    const id = kind === "supergroup" ? nextGroupId : nextBasicGroupId;
    const group = { id, type: kind, title: "Northwind Ops" };
    return { bot, group, key: String(-id) };
  };

  /** A signed-in Owner with a connected bot, a legacy gate-on state, and a group of the kind asked for. */
  const aConnectedBot = async (kind: "supergroup" | "group" = "supergroup") => {
    const fixture = await enrol();
    const { bot, group, key } = aBotAndGroup(kind);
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
    // Preserve a legacy bot's gate-on, unpaired state; new bots cannot enable it before linking.
    await schema.query("update telegram_bots b set gate_on = true from connections c where c.id = b.connection_id and c.id = $1 and c.vault_id = $2", [connectionId, fixture.scope.vaultId]);
    return { fixture, bot, group, key, connectionId };
  };

  const pair = (fixture: TestAccountFixture, connectionId: string, bot: FakeBot, account: TelegramPerson = OWNER) =>
    pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account });

  let nextMessageId = 100;
  const said = (
    chat: { readonly id: number; readonly type: string; readonly title: string },
    date: string,
    from: TelegramPerson,
    text: string,
  ): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: at(date), chat, from, text } };
  };
  const service = (
    chat: { readonly id: number; readonly type: string; readonly title: string },
    date: string,
    from: TelegramPerson,
    event: Record<string, unknown>,
  ): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: at(date), chat, from, ...event } };
  };

  /** Telegram delivers these updates, in this order; every one is answered `200`. */
  const deliver = async (bot: FakeBot, ...updates: Record<string, unknown>[]): Promise<void> => {
    for (const update of updates) expect(telegram.post(bot.id, update), JSON.stringify(Object.keys(update))).toBeTypeOf("number");
    const statuses = await telegram.deliverPending(bot.id);
    expect(statuses).toEqual(updates.map(() => 200));
  };

  /** Every Bot API request the server made — never a response-body reply, which is not a call we make. */
  const apiCalls = () => telegram.calls.filter((call) => call.via === "http").map((call) => call.method);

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

  /** What the store holds for one Connection's messages: how many, and how many of them held. */
  const messagesOf = async (connectionId: string): Promise<{ all: number; held: number }> => {
    const { rows } = await schema.query<{ all: string; held: string }>(
      "select count(*)::text as all, count(*) filter (where held)::text as held from telegram_messages where connection_id = $1",
      [connectionId],
    );
    return { all: Number(rows[0]?.all ?? 0), held: Number(rows[0]?.held ?? 0) };
  };

  /** The group row's admission, as stored — the storage half of a promise the group list (28) will show. */
  const admissionOf = async (connectionId: string, key: string) => {
    const { rows } = await schema.query<{ admission: string; admission_reason: string; bot_status: string | null }>(
      "select admission, admission_reason, bot_status from telegram_groups where connection_id = $1 and file_key = $2",
      [connectionId, -Number(key)],
    );
    return rows[0];
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const lastReadAt = async (connectionId: string): Promise<Date | null> =>
    (await schema.query<{ last_read_at: Date | null }>("select last_read_at from connections where id = $1", [connectionId])).rows[0]
      ?.last_read_at ?? null;

  /**
   * **One more complete refresh job, past Telegram's five-minute floor** — by moving the last attempt's
   * stamps back, as `telegram-day-files.test.ts` does, after the previous job finished writing them.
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
    // A read that failed would leave this `null`; every read here is meant to land.
    expect(await lastReadAt(connectionId)).not.toBeNull();
  };

  /** Reads until the Manifest holds `wanted`, or fails naming what it holds. */
  const readUntil = async (
    fixture: TestAccountFixture,
    connectionId: string,
    wanted: (page: ManifestPage) => boolean,
    describeWanted: string,
  ): Promise<ManifestPage> => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await read(fixture, connectionId);
      const page = await manifestNow(fixture);
      if (wanted(page)) return page;
    }
    const page = await manifestNow(fixture);
    throw new Error(`the Manifest never ${describeWanted}; it holds ${page.items.map((item) => item.path).join(", ") || "nothing"}`);
  };

  const dayPath = (bot: FakeBot, key: string, date: string): string =>
    `telegram/${bot.username}__${bot.id}/Northwind Ops__${key}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${key}_${date}.md`;

  const download = async (fixture: TestAccountFixture, path: string): Promise<string> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer()).toString("utf8");
  };

  const hasDay = (bot: FakeBot, key: string, date: string) => (page: ManifestPage) =>
    page.items.some((item) => item.path === dayPath(bot, key, date));

  describe("with no paired account", () => {
    it("stores a group's messages held and writes no file; after the paired account adds the bot, they render at the next read", async () => {
      const { fixture, bot, group, key, connectionId } = await aConnectedBot("group");

      const moved = await counted(() =>
        deliver(
          bot,
          said(group, "2026-03-04T09:00:00Z", MEMBER, "Morning, the runbook is up."),
          said(group, "2026-03-04T09:01:00Z", MEMBER, "Thanks, on it."),
        ),
      );
      expect(moved).toEqual({ held: 2 });
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 2 });
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "awaiting_pairing" });

      // A read: no day, no README — a group whose every message is held is not in the Vault at all.
      await read(fixture, connectionId);
      expect(await manifestNow(fixture)).toMatchObject({ manifest_version: "0", items: [] });

      await pair(fixture, connectionId, bot);
      telegram.resetCalls();
      await deliver(bot, botMembership({ chat: group, bot, by: OWNER, date: "2026-03-04T09:05:00Z", from: "kicked" }));
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "collecting", admission_reason: "added_by_paired_account" });
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 0 });
      expect(apiCalls()).toEqual([]);

      const page = await readUntil(fixture, connectionId, hasDay(bot, key, "2026-03-04"), "held the released day");
      const day = await download(fixture, dayPath(bot, key, "2026-03-04"));
      expect(day).toContain("Morning, the runbook is up.");
      expect(day).toContain("Thanks, on it.");
      expect(page.items.map((item) => item.kind).sort()).toEqual(["telegramDay"]);
    });
  });

  describe("the bot added by the paired account", () => {
    it("collects the group at once, with zero Telegram calls: nothing is held", async () => {
      const { fixture, bot, group, key, connectionId } = await aConnectedBot("group");
      await pair(fixture, connectionId, bot);
      telegram.resetCalls();

      const moved = await counted(() =>
        deliver(
          bot,
          botMembership({ chat: group, bot, by: OWNER, date: "2026-03-04T10:00:00Z" }),
          said(group, "2026-03-04T10:01:00Z", OWNER, "Welcome, bot."),
        ),
      );
      expect(moved).toEqual({ stored: 2 });
      expect(apiCalls()).toEqual([]);
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 0 });
      await readUntil(fixture, connectionId, hasDay(bot, key, "2026-03-04"), "held the day");
    });

    it("admits a group the Owner added before linking, with no call, at its next update — and not before", async () => {
      const { fixture, bot, group, key, connectionId } = await aConnectedBot("group");
      // The Owner adds the bot minutes before linking: the add is judged when it arrives, with no
      // paired account to compare, so the group waits and its first message is held.
      await deliver(
        bot,
        botMembership({ chat: group, bot, by: OWNER, date: "2026-03-04T11:00:00Z" }),
        said(group, "2026-03-04T11:01:00Z", OWNER, "Before linking."),
      );
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "awaiting_pairing" });

      // Linking moves every group waiting for it to wait for a check, in the burn's own transaction.
      await pair(fixture, connectionId, bot);
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "awaiting_check" });
      expect(await messagesOf(connectionId)).toEqual({ all: 1, held: 1 });
      telegram.resetCalls();

      // The group's next update decides it: the recorded adder is the paired account.
      const moved = await counted(() => deliver(bot, said(group, "2026-03-04T11:10:00Z", MEMBER, "After linking.")));
      expect(moved).toEqual({ stored: 1 });
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "collecting", admission_reason: "added_by_paired_account" });
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 0 });
      expect(apiCalls()).toEqual([]);

      await readUntil(fixture, connectionId, hasDay(bot, key, "2026-03-04"), "held the day");
      const day = await download(fixture, dayPath(bot, key, "2026-03-04"));
      expect(day).toContain("Before linking.");
      expect(day).toContain("After linking.");
    });
  });

  describe("the paired account leaving and coming back", () => {
    it("stops the group when the paired account leaves, drops its later messages, never leaves; joining again collects it", async () => {
      const { fixture, bot, group, key, connectionId } = await aConnectedBot("group");
      await pair(fixture, connectionId, bot);
      await deliver(bot, botMembership({ chat: group, bot, by: OWNER, date: "2026-03-04T12:00:00Z" }));
      telegram.resetCalls();

      const moved = await counted(() =>
        deliver(
          bot,
          said(group, "2026-03-04T12:01:00Z", MEMBER, "Before she left."),
          service(group, "2026-03-04T12:02:00Z", OWNER, { left_chat_member: OWNER }),
          said(group, "2026-03-04T12:03:00Z", MEMBER, "While she was away."),
        ),
      );
      // The leave line is kept — the admission before it was collecting — and the next message dropped.
      expect(moved).toEqual({ stored: 2, dropped: 1 });
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "stopped", admission_reason: "paired_account_left" });

      await deliver(
        bot,
        service(group, "2026-03-04T12:04:00Z", OWNER, { new_chat_members: [OWNER] }),
        said(group, "2026-03-04T12:05:00Z", MEMBER, "Welcome back."),
      );
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "collecting", admission_reason: "paired_account_joined" });
      // The bot never left: no `leaveChat`, and no call at all.
      expect(apiCalls()).toEqual([]);

      await readUntil(fixture, connectionId, (page) => page.items.some((item) => item.path === dayPath(bot, key, "2026-03-04")), "held the day");
      const expectedEntries = async (): Promise<boolean> => {
        const day = await download(fixture, dayPath(bot, key, "2026-03-04"));
        return day.includes("Welcome back.");
      };
      for (let attempt = 0; attempt < 5 && !(await expectedEntries()); attempt += 1) await read(fixture, connectionId);
      const day = await download(fixture, dayPath(bot, key, "2026-03-04"));
      expect(day).toContain("Before she left.");
      expect(day).toContain("Ilse Marchetti (@imarchetti_ops, id 5550000711) left");
      expect(day).toContain("Ilse Marchetti (@imarchetti_ops, id 5550000711) joined");
      expect(day).toContain("Welcome back.");
      expect(day).not.toContain("While she was away.");
      expect(await messagesOf(connectionId)).toEqual({ all: 4, held: 0 });
    });
  });

  describe("a stranger's add, and members who are not the paired account", () => {
    it("a re-add by a stranger resets a collected group to pending, and its messages are held", async () => {
      const { fixture, bot, group, key, connectionId } = await aConnectedBot("group");
      await pair(fixture, connectionId, bot);
      const collected = said(group, "2026-03-04T14:01:00Z", MEMBER, "Collected.");
      await deliver(
        bot,
        botMembership({ chat: group, bot, by: OWNER, date: "2026-03-04T14:00:00Z" }),
        collected,
        // Removed, then added again by someone else: a new fact.
        botMembership({ chat: group, bot, by: STRANGER, date: "2026-03-04T14:02:00Z", from: "member", to: "kicked" }),
      );
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "collecting", bot_status: "kicked" });
      telegram.resetCalls(); // the connect's own three
      // A basic group is checked at once (29): Telegram fails to answer, so the group keeps waiting.
      telegram.failNext({ status: 500, method: "getChatMember" });

      const moved = await counted(() =>
        deliver(
          bot,
          botMembership({ chat: group, bot, by: STRANGER, date: "2026-03-04T14:03:00Z" }),
          said(group, "2026-03-04T14:04:00Z", STRANGER, "Held until a verdict."),
        ),
      );
      expect(moved).toEqual({ stored: 1, held: 1 });
      expect(await admissionOf(connectionId, key)).toMatchObject({ admission: "pending", admission_reason: "check_failed", bot_status: "member" });
      // Asked once, failed, and never left: a failed check is no proof (29).
      expect(apiCalls()).toEqual(["getChatMember"]);

      // ⚠ An edit of the collected message arriving while the group waits is held back like any message
      // — and never lands on the rendered row: it would change the Vault before a verdict.
      const original = collected.message as Record<string, unknown>;
      const edit = { edited_message: { ...original, text: "Edited while pending.", edit_date: at("2026-03-04T14:05:00Z") } };
      expect(await counted(() => deliver(bot, edit))).toEqual({ held: 1 });
      expect(await messagesOf(connectionId)).toEqual({ all: 2, held: 1 });

      const page = await readUntil(fixture, connectionId, hasDay(bot, key, "2026-03-04"), "held the collected day");
      expect(page.items.some((item) => item.path.includes(key))).toBe(true);
      const day = await download(fixture, dayPath(bot, key, "2026-03-04"));
      expect(day).toContain("Collected.");
      expect(day).not.toContain("Held until a verdict.");
      expect(day).not.toContain("Edited while pending.");
    });

    it("a member update about anyone else writes nothing, in a known group or an unknown one", async () => {
      const { fixture, bot, group, connectionId } = await aConnectedBot();
      await pair(fixture, connectionId, bot);
      await deliver(bot, botMembership({ chat: group, bot, by: OWNER, date: "2026-03-04T16:00:00Z", to: "administrator" }));
      const snapshot = async () =>
        (
          await schema.query<{ dump: string }>(
            `select coalesce(json_agg(g order by g.id), '[]')::text
                 || (select count(*) from telegram_chat_ids where connection_id = $1)::text
                 || (select count(*) from telegram_messages where connection_id = $1)::text as dump
               from telegram_groups g where connection_id = $1`,
            [connectionId],
          )
        ).rows[0]?.dump;
      const before = await snapshot();
      const unknown = { id: -1_001_555_999_001, type: "supergroup", title: "Someone else's club" } as const;

      const moved = await counted(() =>
        deliver(
          bot,
          memberUpdate({ chat: group, member: MEMBER, by: MEMBER, date: "2026-03-04T16:01:00Z", from: "left", to: "member" }),
          memberUpdate({ chat: group, member: STRANGER, by: MEMBER, date: "2026-03-04T16:02:00Z", from: "member", to: "kicked" }),
          memberUpdate({ chat: unknown, member: MEMBER, by: MEMBER, date: "2026-03-04T16:03:00Z", from: "left", to: "member" }),
        ),
      );
      expect(moved).toEqual({ ignored: 3 });
      expect(await snapshot()).toBe(before);
    });
  });
});
