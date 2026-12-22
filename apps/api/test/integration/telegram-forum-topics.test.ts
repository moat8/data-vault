import { decodeTelegramCursor } from "../../src/modules/ingestion/sources/telegram/attachment-read.js";
import { connectWithTokenResponseSchema, instructionsSnapshotSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
import { FORUM, OPS, PRIYA, TOMAS, aMessage, inTopic, topicCreation } from "../support/telegram-day.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { collectEveryGroup, migrationWaitsOver } from "../support/telegram-gate.js";

/**
 * **Forum topics get their own folders**.
 *
 * Driven only from outside the server, as the day-files file is. every message inside a
 * topic carries its thread id, the topic flag and the topic's creation as the message it replies to;
 * General's carry none of the three) and a Device (pulse, Manifest, download). **Read
 * `support/fake-telegram.ts`'s header before reading a green run as evidence about Telegram.**
 *
 * What a golden file cannot show is here: which folder each conversation's day lands in once stored
 * and read, a group that turns topics on keeping its earlier days where they were, and a topic's name
 * learned from the webhook's deliveries — late, renamed, and redelivered.
 *
 * The owner gate is `telegram-gate.test.ts`'s subject, not this file's: `connect` turns the switch
 * *Collect only groups I'm in* off, so these groups are collected with nothing to wait for.
 */

const TELEGRAM_UNDER_TEST = "telegram";

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly manifest_version: string;
}

/** The supergroup's key: its chat id without the minus sign. */
const OPS_KEY = "1001234567890";

describeIntegration("Telegram: forum topics get their own folders", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    // Keep the registered Source's instruction layout; only its external endpoints change.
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
      identity: { sub: `telegram-topics-${seq}-${newUuidV7()}`, email: `telegram-topics-${seq}@example.com` },
    });
  };

  /** A fresh bot for one test, so no two tests share a server-wide uniqueness key or a queue. */
  let nextBotId = 7_000_000_700;
  const aBot = (): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_archive_${nextBotId}_bot` });
  };

  const connect = async (fixture: TestAccountFixture, bot: FakeBot): Promise<string> => {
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
    // This file's subject is not the owner gate: its groups are collected with nothing to wait for.
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
    return connectionId;
  };

  /** Telegram delivers these messages to the webhook, one after another, and each is stored. */
  const deliver = async (bot: FakeBot, ...messages: Record<string, unknown>[]): Promise<void> => {
    for (const message of messages) telegram.post(bot.id, { message });
    expect(await telegram.deliverPending(bot.id)).toEqual(messages.map(() => 200));
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    // ⚠ Arranged: this file's supergroups are no converted groups — their migration waits are over.
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  /** Polls the Manifest until `wanted` holds; the failure names what it held and the last refresh error. */
  const manifestUntil = async (
    fixture: TestAccountFixture,
    wanted: (page: ManifestPage) => boolean,
    describeWanted: string,
  ): Promise<ManifestPage> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const page = await manifestNow(fixture);
      if (page.manifest_version !== "0" && wanted(page)) return page;
      if (Date.now() > deadline) {
        throw new Error(
          `the Manifest never ${describeWanted}; it holds ${page.items.map((item) => item.path).join(", ")}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  const holding = (...paths: string[]) => (page: ManifestPage) => paths.every((path) => page.items.some((item) => item.path === path));

  const daysIn = (page: ManifestPage): string[] =>
    page.items
      .filter((item) => item.kind === "telegramDay")
      .map((item) => item.path)
      .sort();

  const hashOf = (page: ManifestPage, path: string): string | undefined => page.items.find((item) => item.path === path)?.content_hash;

  /** The bytes a Device receives for one path. */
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

  const connectionRow = async (connectionId: string): Promise<{ cursor: string | null; last_read_at: Date | null }> => {
    const { rows } = await schema.query<{ cursor: string | null; last_read_at: Date | null }>(
      "select cursor, last_read_at from connections where id = $1",
      [connectionId],
    );
    if (!rows[0]) throw new Error(`no connection ${connectionId}`);
    return rows[0];
  };

  /** Waits until the last refresh job has written its stamps (the day-files file's reason). */
  const settled = async (connectionId: string): Promise<void> => {
    await readsSettled(api.queuePrefix);
    const deadline = Date.now() + 40_000;
    while ((await connectionRow(connectionId)).last_read_at === null) {
      if (Date.now() > deadline) throw new Error("the refresh job never finished writing its stamps");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  /** One more complete refresh job, past the five-minute floor, by moving the last attempt's stamps back. */
  const readAgain = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await settled(connectionId);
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

  /**
   * ⚠ **Reads again until the recorded cursor is above every stored row**, so a day that did not change
   * is not in the next read's change set — the horizon is cluster-wide, and a row at or above it renders
   * again, which would move an older day to a new name's folder by a re-render the spec
   * allows, not by the rename (the day-files file's reason).
   */
  const readPastEveryRow = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await settled(connectionId);
    const { rows } = await schema.query<{ last: string }>(
      "select max(changed_xid)::text as last from telegram_messages where connection_id = $1",
      [connectionId],
    );
    const last = BigInt(rows[0]?.last ?? "0");
    for (let attempt = 0; BigInt(decodeTelegramCursor((await connectionRow(connectionId)).cursor ?? undefined).since ?? "0") <= last; attempt += 1) {
      if (attempt === 10) throw new Error("the cursor never passed the stored rows: a long transaction holds the horizon");
      await readAgain(fixture, connectionId);
    }
  };

  const groupFolder = (bot: FakeBot): string => `telegram/${bot.username}__${bot.id}/Northwind Ops__${OPS_KEY}`;
  const plainDay = (bot: FakeBot, date: string): string =>
    `${groupFolder(bot)}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${OPS_KEY}_${date}.md`;
  const topicDay = (bot: FakeBot, topic: string, topicId: number, date: string): string =>
    `${groupFolder(bot)}/topics/${topic}__${topicId}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${OPS_KEY}_${topicId}_${date}.md`;

  describe("which folder a conversation's day lands in", () => {
    it("puts each topic's days in a folder of its own — General too — and keeps the days from before topics where they were", async () => {
      const fixture = await enrol();
      const bot = aBot();
      await connect(fixture, bot);
      const date = "2026-03-04";
      const incidents = topicCreation(4020, `${date}T10:05:00Z`, PRIYA, "Incidents");
      const paging = inTopic(4021, `${date}T10:06:00Z`, 4020, incidents, { from: TOMAS, text: "eu-west is paging." });
      await deliver(
        bot,
        // Before the group turned topics on: its plain days.
        aMessage(4001, `${date}T08:00:00Z`, { from: TOMAS, text: "Before topics were on." }, OPS),
        // After: a message with no topic is General's.
        aMessage(4010, `${date}T10:00:00Z`, { from: PRIYA, text: "General, after topics." }, FORUM),
        incidents,
        paging,
        inTopic(4022, `${date}T10:07:00Z`, 4020, incidents, { from: PRIYA, text: "On it.", reply_to_message: paging }),
      );
      await pulse(fixture);

      const plain = plainDay(bot, date);
      const general = topicDay(bot, "General", 1, date);
      const topic = topicDay(bot, "Incidents", 4020, date);
      const page = await manifestUntil(fixture, holding(plain, general, topic), "held the three days");
      // One day per conversation: the day that straddles the switch is two objects, not one.
      expect(daysIn(page)).toEqual([plain, general, topic].sort());

      const plainBytes = await download(fixture, plain);
      expect(plainBytes).toContain(`moat8_source_object_id: "${OPS_KEY}:${date}"`);
      expect(plainBytes).toContain("Before topics were on.");
      expect(plainBytes).not.toContain("General, after topics.");

      const generalBytes = await download(fixture, general);
      expect(generalBytes).toContain(`moat8_source_object_id: "${OPS_KEY}:1:${date}"`);
      expect(generalBytes).toContain(`moat8_source_url: "https://t.me/c/1234567890/4010"`);
      expect(generalBytes).toContain(`# ${date} · ${OPS_KEY} · topic 1\n`);
      expect(generalBytes).toContain("General, after topics.");
      expect(generalBytes).not.toContain("eu-west");

      const topicBytes = await download(fixture, topic);
      expect(topicBytes).toContain(`moat8_source_object_id: "${OPS_KEY}:4020:${date}"`);
      expect(topicBytes).toContain(`moat8_source_url: "https://t.me/c/1234567890/4020/4020"`);
      expect(topicBytes).toContain('10:05:00Z  Priya Raman (@priya_r, id 5550000001) created topic "Incidents"');
      // The reply every topic message carries to the topic's root draws no line; a reply to another
      // message in the topic does.
      expect(topicBytes).toContain("## 10:06:00Z  Tomás Ibarra (id 5550000002)\nmsg: 4021\n\neu-west is paging.\n");
      expect(topicBytes).toContain(
        '## 10:07:00Z  Priya Raman (@priya_r, id 5550000001)\nmsg: 4022\nreply: msg 4021 · Tomás Ibarra · "eu-west is paging."\n\nOn it.\n',
      );

      const instructions = await guide(fixture);
      expect(instructions).toContain(`| ${OPS_KEY} | General | 1 |`);
      expect(instructions).toContain(`| ${OPS_KEY} | Incidents | 4020 |`);
      expect(instructions).toContain("topics/General__1/)");
      expect(instructions).toContain("topics/Incidents__4020/)");
    });
  });

  describe("parallel deliveries", () => {
    /**
     * ⚠ Telegram delivers a backlog in parallel. The first messages of a topic the group's
     * document has not seen each lock the group for update, the rest for share; none may deadlock or
     * upgrade a lock, so every one is stored and the topic is named.
     */
    it("stores every one of a new topic's first messages delivered at once, and names the topic", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const date = "2026-03-06";
      const root = topicCreation(50, "2026-02-01T09:00:00Z", PRIYA, "On-call");
      for (let n = 0; n < 30; n += 1) {
        const at = `${date}T09:${String(n).padStart(2, "0")}:00Z`;
        telegram.post(bot.id, { message: inTopic(5000 + n, at, 50, root, { from: TOMAS, text: `page ${n}` }) });
        // General's first messages too, in the same burst.
        telegram.post(bot.id, { message: aMessage(6000 + n, at, { from: PRIYA, text: `general ${n}` }, FORUM) });
      }
      const statuses = await telegram.deliverPendingConcurrently(bot.id);
      expect(statuses.filter((status) => status !== 200)).toEqual([]);
      const { rows } = await schema.query<{ n: string }>(
        "select count(*)::text as n from telegram_messages where connection_id = $1",
        [connectionId],
      );
      expect(rows[0]?.n).toBe("60");

      await pulse(fixture);
      const onCall = topicDay(bot, "On-call", 50, date);
      const general = topicDay(bot, "General", 1, date);
      await manifestUntil(fixture, holding(onCall, general), "held both topics' days");
      const instructions = await guide(fixture);
      expect(instructions).toContain(`| ${OPS_KEY} | General | 1 |`);
      expect(instructions).toContain(`| ${OPS_KEY} | On-call | 50 |`);
      expect(instructions).toContain("topics/On-call__50/)");
    });
  });

  describe("a topic's name", () => {
    /** The group row as the store holds it: what a revision of its document would change. */
    const groupRowOf = async (connectionId: string) => {
      const { rows } = await schema.query<{ document: Buffer; changed_xid: string; updated_at: Date }>(
        "select document_encrypted as document, changed_xid::text, updated_at from telegram_groups where connection_id = $1",
        [connectionId],
      );
      expect(rows).toHaveLength(1);
      return rows[0] as { document: Buffer; changed_xid: string; updated_at: Date };
    };

    it("is learned from the creation a topic message carries, or else is unknown until a rename names it — and the Source guide lists the older folder", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const first = "2026-03-04";
      const next = "2026-03-05";
      // Topic 27 was made before the bot joined; its messages still carry its creation, name and all.
      const releases = topicCreation(27, "2026-02-10T09:00:00Z", PRIYA, "Releases");
      // Topic 31's messages arrive with a root that carries no creation: its name is not known yet.
      const nameless = aMessage(31, "2026-01-20T10:00:00Z", { from: PRIYA }, FORUM);
      await deliver(
        bot,
        inTopic(4101, `${first}T09:00:00Z`, 31, nameless, { from: TOMAS, text: "Nobody saw this topic made." }),
        inTopic(4102, `${first}T09:05:00Z`, 27, releases, { from: PRIYA, text: "Cutting at noon." }),
      );
      await pulse(fixture);
      const unknownDay = topicDay(bot, "(name unknown)", 31, first);
      const releasesDay = topicDay(bot, "Releases", 27, first);
      const before = await manifestUntil(fixture, holding(unknownDay, releasesDay), "held both topics' days");
      expect(daysIn(before)).toEqual([unknownDay, releasesDay].sort());
      await readPastEveryRow(fixture, connectionId);

      // The next day, topic 31 is named, and a message follows; the rename is delivered again, as when
      // our `200` never reached Telegram, and under a new `update_id` — neither revises anything twice.
      const rename = inTopic(4103, `${next}T08:00:00Z`, 31, nameless, { from: PRIYA, forum_topic_edited: { name: "Postmortems" } });
      const updateId = telegram.post(bot.id, { message: rename });
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const renamed = await groupRowOf(connectionId);
      telegram.redeliver(bot.id, updateId ?? 0);
      telegram.post(bot.id, { message: rename });
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      const again = await groupRowOf(connectionId);
      expect(again.document.equals(renamed.document)).toBe(true);
      expect(again.changed_xid).toBe(renamed.changed_xid);
      expect(again.updated_at.getTime()).toBe(renamed.updated_at.getTime());
      await deliver(bot, inTopic(4104, `${next}T08:10:00Z`, 31, nameless, { from: TOMAS, text: "First one: the failover." }));
      await readAgain(fixture, connectionId);

      const namedDay = topicDay(bot, "Postmortems", 31, next);
      const after = await manifestUntil(fixture, holding(namedDay), "held the named topic's new day");
      // The new day under the new name, the older one where it was, byte for byte, and nothing twice.
      expect(daysIn(after)).toEqual([unknownDay, releasesDay, namedDay].sort());
      expect(hashOf(after, unknownDay)).toBe(hashOf(before, unknownDay));
      const namedBytes = await download(fixture, namedDay);
      expect(namedBytes).toContain('08:00:00Z  Priya Raman (@priya_r, id 5550000001) renamed the topic to "Postmortems"');
      expect(namedBytes).toContain("First one: the failover.");

      const instructions = await guide(fixture);
      expect(instructions).toContain(`| ${OPS_KEY} | Releases | 27 |`);
      expect(instructions).toContain(`| ${OPS_KEY} | Postmortems | 31 | &#40;name unknown&#41; |`);
      expect(instructions).toContain("topics/%28name%20unknown%29__31/)");
      expect(instructions).toContain("topics/Postmortems__31/)");
    });
  });
});
