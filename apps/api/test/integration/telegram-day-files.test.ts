import { decodeTelegramCursor } from "../../src/modules/ingestion/sources/telegram/attachment-read.js";
import { createHash } from "node:crypto";
import { connectWithTokenResponseSchema, connectionSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ReceivedContentStore } from "../../src/modules/connections/received-content.store.js";
import { resumable } from "../../src/modules/ingestion/resumable.js";
import type { AddressableExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { TelegramConfig } from "../../src/modules/ingestion/sources/telegram/config.js";
import { type TelegramRaw, defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { readsSettled, refreshJobsFor } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { botMembership, collectEveryGroup, migrationWaitsOver, pairAccount, switchGate } from "../support/telegram-gate.js";

/**
 * **A message in a group becomes a day file on a Device**.
 *
 * The first end-to-end path, driven only from outside the server: the test is the Owner's browser (the
 * Dashboard API), Telegram (the fake's deliveries to the real webhook), and a Device (pulse, Manifest,
 * download). The real server runs on the real Postgres, Redis and MinIO with an HTTPS public origin, and
 * the worker's refresh consumer runs in process. **Read `support/fake-telegram.ts`'s header before
 * reading a green run as evidence about Telegram.**
 *
 * The Telegram plugin is registered against the fake's endpoints under a test source type, as every
 * other end-to-end file does: the shipped plugin is already registered under `telegram`. Its files still
 * say `telegram` — the corpus segment and the front matter's source type are constants of their own,
 * not the catalog key.
 *
 * The owner gate is `telegram-gate.test.ts`'s subject, not this file's: `connect` turns the switch
 * *Collect only groups I'm in* off, so these groups are collected with nothing to wait for — except in the
 * scenario about a group no file may name, which leaves it on as the Owner does.
 */

const TELEGRAM_UNDER_TEST = "telegram";

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly size_bytes: number;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly manifest_version: string;
}

/** Synthetic people. */
const TOMAS = { id: 5_550_000_002, is_bot: false, first_name: "Tomás", last_name: "Ibarra" };
const PRIYA = { id: 5_550_000_001, is_bot: false, first_name: "Priya", last_name: "Raman", username: "priya_r" };

/** A supergroup and its key: the chat id without its minus sign. */
const OPS = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" } as const;
const OPS_KEY = "1001234567890";

/** Telegram's `date`: Unix seconds. */
const at = (iso: string): number => Date.parse(iso) / 1000;

function groupMessage(input: {
  readonly chat: { readonly id: number; readonly type: string; readonly title: string };
  readonly messageId: number;
  readonly date: string;
  readonly from: Readonly<Record<string, unknown>>;
  readonly text: string;
}): Record<string, unknown> {
  return {
    message: {
      message_id: input.messageId,
      date: at(input.date),
      chat: input.chat,
      from: input.from,
      text: input.text,
    },
  };
}

describeIntegration("Telegram: a message in a group becomes a day file on a Device", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  /**
   * **Which objects each read yielded**, by Connection — the one observation a Device cannot make
   * (a re-rendered unchanged day lands byte-identical and moves nothing), recorded by wrapping the
   * shipped Extractor's walk rather than by reaching into the runtime. The walk itself is unchanged:
   * the wrapper passes every Entity through, in order.
   */
  const yielded = new Map<string, string[][]>();
  /** The mode each attempt was handed, per Connection, in order — full or incremental. */
  const modes = new Map<string, string[]>();
  const recording = (
    extractor: AddressableExtractor<TelegramConfig, TelegramRaw>,
  ): AddressableExtractor<TelegramConfig, TelegramRaw> => ({
    ...extractor,
    enumerateParents: async function* (session, context) {
      const reads = yielded.get(context.connectionId) ?? [];
      yielded.set(context.connectionId, reads);
      modes.set(context.connectionId, [...(modes.get(context.connectionId) ?? []), context.mode]);
      const read: string[] = [];
      reads.push(read);
      for await (const parent of extractor.enumerateParents!(session, context)) {
        read.push(parent.parent.sourceObjectId);
        yield parent;
      }
    },
  });

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const real = defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN);
    Object.assign(api.app.get(SourceRegistry).require("telegram"), {
      ...real,
      sourceType: TELEGRAM_UNDER_TEST,
      // Narrowed here because `SourcePlugin`'s extractor is the union of every shape, and the arm is
      // picked by the declaration at the literal in `telegram.ts` — which a spread cannot carry.
      extractor: recording(real.extractor as AddressableExtractor<TelegramConfig, TelegramRaw>),
    } as SourcePlugin);
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await telegram?.close();
    await google?.close();
  });

  afterEach(async () => {
    telegram.resetCalls();
    // A read still writing when the schema's truncate runs deadlocks with it; this hook runs first.
    await readsSettled(api.queuePrefix);
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-days-${seq}-${newUuidV7()}`, email: `telegram-days-${seq}@example.com` },
    });
  };

  /** A fresh bot for one test, so no two tests share a server-wide uniqueness key or a queue. */
  let nextBotId = 7_000_000_300;
  const aBot = (): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_archive_${nextBotId}_bot` });
  };

  /**
   * Connects the bot. This file's subject is not the owner gate, so its groups are collected with nothing
   * to wait for — unless a scenario links an account and explicitly enables the gate.
   */
  const connect = async (fixture: TestAccountFixture, bot: FakeBot, gate: "on" | "off" = "off"): Promise<string> => {
    const connectionId = await pasteToken(fixture, bot);
    if (gate === "off") await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
    return connectionId;
  };

  const pasteToken = async (fixture: TestAccountFixture, bot: FakeBot): Promise<string> => {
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
    return connectWithTokenResponseSchema.parse(await response.json()).connection_id;
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    // ⚠ Arranged: this file's supergroups are no converted groups — their migration waits are over.
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  /** Polls the Manifest until `wanted` holds; the failure names the Vault's last refresh error. */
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
          `the Manifest never ${describeWanted}; it holds ${page.items.length} file(s): ` +
            `${page.items.map((item) => item.path).join(", ")}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  /** The day files a Manifest holds — all ordinary Telegram provider files. */
  const daysIn = (page: ManifestPage): ManifestLine[] => page.items.filter((item) => item.kind === "telegramDay");

  /** The bytes a Device receives for one path — the Delivery Buffer's own answer. */
  const download = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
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

  const connectionRow = async (connectionId: string): Promise<{ cursor: string | null; last_read_at: Date | null }> => {
    const { rows } = await schema.query<{ cursor: string | null; last_read_at: Date | null }>(
      "select cursor, last_read_at from connections where id = $1",
      [connectionId],
    );
    if (!rows[0]) throw new Error(`no connection ${connectionId}`);
    return rows[0];
  };

  /**
   * ⚠ **Waits until the last refresh job has finished writing its stamps.** A Manifest poll returns at
   * the reconcile's commit, but the job writes `connections.last_read_at` after it
   * (`refresh.service.ts`). Aging a `last_read_at` that is still `NULL` ages nothing — the late write
   * then puts the next read inside the floor.
   */
  const settled = async (connectionId: string): Promise<void> => {
    await readsSettled(api.queuePrefix);
    const deadline = Date.now() + 40_000;
    while ((await connectionRow(connectionId)).last_read_at === null) {
      if (Date.now() > deadline) throw new Error("the refresh job never finished writing its stamps");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  /**
   * **One more complete refresh job, past Telegram's five-minute floor** — by moving the last attempt's
   * stamps back rather than waiting, which is Slack's end-to-end file's argument: the floor itself is
   * `read-interval.test.ts`'s, and what these scenarios assert is what a *later* read does.
   */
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

  /** The first refresh a Vault ever runs, waited for by the queues rather than by a file. */
  const firstRead = async (fixture: TestAccountFixture): Promise<void> => {
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
  };

  /** A day's path in the ops group's folder under a title — the one it had when the day last rendered. */
  const dayPath = (bot: FakeBot, date: string, title: string = OPS.title): string =>
    `telegram/${bot.username}__${bot.id}/${title}__${OPS_KEY}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${OPS_KEY}_${date}.md`;

  const guide = async (fixture: TestAccountFixture): Promise<string> => {
    // The catalog behind the guide lands with the refresh job, after the Manifest's commit.
    await readsSettled(api.queuePrefix);
    const response = await fixture.client.get("/api/device/instructions");
    expect(response.status).toBe(200);
    const snapshot = await response.json() as { files: { path: string; content: string }[] };
    return snapshot.files.find((file) => file.path === "telegram/AGENTS.md")!.content;
  };

  describe("the first end-to-end path", () => {
    it("delivers a group message, and after a pulse the Device downloads its day file at the spec's path", async () => {
      const fixture = await enrol();
      const bot = aBot();
      await connect(fixture, bot);

      // Delivered newest first: a day's order is the messages' own, never the order they arrived in.
      telegram.post(
        bot.id,
        groupMessage({ chat: OPS, messageId: 4105, date: "2026-03-04T08:17:45Z", from: PRIYA, text: "Thanks, on it." }),
      );
      telegram.post(
        bot.id,
        groupMessage({
          chat: OPS,
          messageId: 4104,
          date: "2026-03-04T08:15:03Z",
          from: TOMAS,
          text: "Morning, the runbook is up.",
        }),
      );
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      expect(telegram.pending(bot.id)).toEqual([]);

      await pulse(fixture);
      const page = await manifestUntil(fixture, (candidate) => daysIn(candidate).length === 1, "held one day file");

      const [day] = daysIn(page);
      expect(day?.path).toBe(
        `telegram/${bot.username}__${bot.id}/Northwind Ops__${OPS_KEY}/days/2026/03/${OPS_KEY}_2026-03-04.md`,
      );
      expect(day?.kind).toBe("telegramDay");

      const bytes = await download(fixture, day?.path ?? "");
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(day?.content_hash);
      // The front matter's five keys, the heading, then one entry per message.
      expect(bytes.toString("utf8")).toBe(
        [
          "---",
          "moat8_kind: telegramDay",
          "moat8_source_type: telegram",
          `moat8_source_object_id: "${OPS_KEY}:2026-03-04"`,
          `moat8_bot_id: "${bot.id}"`,
          'moat8_source_url: "https://t.me/c/1234567890/4104"',
          "---",
          "",
          `# 2026-03-04 · ${OPS_KEY}`,
          "",
          "## 08:15:03Z  Tomás Ibarra (id 5550000002)",
          "msg: 4104",
          "",
          "Morning, the runbook is up.",
          "",
          "---",
          "",
          "## 08:17:45Z  Priya Raman (@priya_r, id 5550000001)",
          "msg: 4105",
          "",
          "Thanks, on it.",
          "",
        ].join("\n"),
      );
    });
  });

  describe("store, then acknowledge", () => {
    it("answers 500 when the store fails, writes nothing, and the retry after the fault stores it once", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(
        bot.id,
        groupMessage({ chat: OPS, messageId: 501, date: "2026-03-04T09:00:00Z", from: TOMAS, text: "a message" }),
      );

      // The database refuses the message row — after the group and its alias were written in the same
      // transaction, so a partial commit would show.
      await schema.query(`
        create function refuse_telegram_messages() returns trigger language plpgsql as $$
        begin raise exception 'the store is down'; end $$`);
      await schema.query(
        "create trigger refuse_telegram_messages before insert on telegram_messages for each row execute function refuse_telegram_messages()",
      );
      try {
        expect(await telegram.deliverPending(bot.id)).toEqual([500]);
        expect(await storedFor(connectionId)).toEqual({ groups: 0, chatIds: 0, messages: 0 });
        // Telegram keeps what was not acknowledged, and asks again.
        expect(telegram.pending(bot.id)).toHaveLength(1);
        expect(await telegram.deliverPending(bot.id)).toEqual([500]);
      } finally {
        await schema.query("drop trigger if exists refuse_telegram_messages on telegram_messages");
        await schema.query("drop function if exists refuse_telegram_messages()");
      }

      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(telegram.pending(bot.id)).toEqual([]);
      expect(await storedFor(connectionId)).toEqual({ groups: 1, chatIds: 1, messages: 1 });
    });

    it("stores an update delivered twice once — by the message's identity, never the update's", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const message = groupMessage({ chat: OPS, messageId: 502, date: "2026-03-04T09:00:00Z", from: TOMAS, text: "once" });

      const updateId = telegram.post(bot.id, message);
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      // Our first `200` never reached Telegram: the same update, byte for byte.
      telegram.redeliver(bot.id, updateId ?? 0);
      // And the same message under a new `update_id`, which is no order and no identity.
      telegram.post(bot.id, message);
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);

      expect(await storedFor(connectionId)).toEqual({ groups: 1, chatIds: 1, messages: 1 });
    });

    it("stores what the bot received before its token was pasted, once the webhook is ours", async () => {
      const fixture = await enrol();
      const bot = aBot();
      // Added to a group and spoken to before anyone connected it: Telegram keeps these for about a day.
      telegram.post(
        bot.id,
        groupMessage({ chat: OPS, messageId: 503, date: "2026-03-03T18:00:00Z", from: PRIYA, text: "before the paste" }),
      );
      expect(telegram.pending(bot.id)).toHaveLength(1);

      const connectionId = await connect(fixture, bot);
      // `drop_pending_updates: false` at connect, so Telegram delivers the backlog to the new webhook.
      expect(telegram.pending(bot.id)).toHaveLength(1);
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(await storedFor(connectionId)).toEqual({ groups: 1, chatIds: 1, messages: 1 });

      await pulse(fixture);
      await manifestUntil(fixture, (page) => page.items.some((item) => item.path === dayPath(bot, "2026-03-03")), "held the day");
      expect((await download(fixture, dayPath(bot, "2026-03-03"))).toString("utf8")).toContain("before the paste");
    });
  });

  describe("from the store to files", () => {
    it("keeps receiving with no pulsing Device and writes no file; the first pulse renders every day and stores a cursor", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 601, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "day one" }));
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 602, date: "2026-03-05T10:00:00Z", from: PRIYA, text: "day two" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);

      // Receiving is not reading: the store fills, and nothing is rendered or enqueued for it.
      expect((await storedFor(connectionId)).messages).toBe(2);
      const { rows: files } = await schema.query("select 1 from manifest_files where connection_id = $1", [connectionId]);
      expect(files).toEqual([]);
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toEqual([]);
      expect((await connectionRow(connectionId)).last_read_at).toBeNull();
      expect((await connectionRow(connectionId)).cursor).toBeNull();

      await pulse(fixture);
      const page = await manifestUntil(fixture, (candidate) => daysIn(candidate).length === 2, "held both days");
      expect(daysIn(page).map((item) => item.path).sort()).toEqual([dayPath(bot, "2026-03-04"), dayPath(bot, "2026-03-05")]);
      await settled(connectionId);
      expect((await connectionRow(connectionId)).cursor).toMatch(/^tgc1:/);
      // A first read is full: every day the store holds, each once.
      expect(yielded.get(connectionId)?.map((read) => [...read].sort())).toEqual([
        [`${OPS_KEY}:2026-03-04`, `${OPS_KEY}:2026-03-05`],
      ]);
    });

    it("re-renders the day a new message landed on and moves no other, and a read with nothing new still records a cursor", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 701, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "day one" }));
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 702, date: "2026-03-05T10:00:00Z", from: PRIYA, text: "day two" }));
      await telegram.deliverPending(bot.id);
      await pulse(fixture);
      const before = await manifestUntil(fixture, (page) => daysIn(page).length === 2, "held both days");
      await settled(connectionId);
      const firstCursor = (await connectionRow(connectionId)).cursor;

      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 703, date: "2026-03-05T11:00:00Z", from: TOMAS, text: "later" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await readAgain(fixture, connectionId);

      // ⚠ The new message's day is among what the read rendered — and *only among*, not the whole of
      // it: the horizon is the oldest transaction running anywhere in the cluster, so another test
      // file's open transaction can hold the recorded cursor below this Connection's last write, and a
      // row at or above the horizon that was already visible renders again next time. What a Device sees is the promise: the other day's bytes did not move.
      expect(yielded.get(connectionId)?.[1]).toContain(`${OPS_KEY}:2026-03-05`);
      const after = await manifestNow(fixture);
      const hashOf = (page: ManifestPage, path: string): string | undefined =>
        page.items.find((item) => item.path === path)?.content_hash;
      expect(hashOf(after, dayPath(bot, "2026-03-04"))).toBe(hashOf(before, dayPath(bot, "2026-03-04")));
      expect(hashOf(after, dayPath(bot, "2026-03-05"))).not.toBe(hashOf(before, dayPath(bot, "2026-03-05")));
      expect((await download(fixture, dayPath(bot, "2026-03-05"))).toString("utf8")).toContain("later");
      const secondCursor = (await connectionRow(connectionId)).cursor;
      expect(BigInt(decodeTelegramCursor(secondCursor ?? undefined).since ?? "0")).toBeGreaterThanOrEqual(BigInt(decodeTelegramCursor(firstCursor ?? undefined).since ?? "0"));

      // Nothing new: whatever the read re-renders is byte-identical, so no Manifest version moves, and
      // it still records where it got to.
      const lastReadBefore = (await connectionRow(connectionId)).last_read_at;
      await readAgain(fixture, connectionId);
      expect(yielded.get(connectionId)).toHaveLength(3);
      const quietPage = await manifestNow(fixture);
      expect(quietPage.manifest_version).toBe(after.manifest_version);
      expect(quietPage.items.map((item) => [item.path, item.content_hash]).sort()).toEqual(
        after.items.map((item) => [item.path, item.content_hash]).sort(),
      );
      const quiet = await connectionRow(connectionId);
      expect(quiet.cursor).toMatch(/^tgc1:/);
      expect(BigInt(decodeTelegramCursor(quiet.cursor ?? undefined).since ?? "0")).toBeGreaterThanOrEqual(BigInt(decodeTelegramCursor(secondCursor ?? undefined).since ?? "0"));
      expect(quiet.last_read_at?.getTime()).toBeGreaterThan(lastReadBefore?.getTime() ?? 0);
    });

    /**
     * ⚠ **A config save on Telegram**: `pushOnly`, so the save sets no forced-full flag — only a full
     * read clears one, and a push Source never reads in full again, so one save would re-render the whole
     * archive on every pulse for ever. The other half of the spec's line — a Drive save still sets it — is
     * `google-drive.test.ts`'s narrowing scenario, which asserts the flag right after its save.
     */
    it("leaves the forced-full flag unset on a config save, says nothing changed, and the next read is incremental", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 751, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "day one" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await firstRead(fixture);
      await settled(connectionId);
      expect(modes.get(connectionId)).toEqual(["full"]);

      const headers: Record<string, string> = {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
        "content-type": "application/json",
      };
      if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
      if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
      const saved = await fetch(`${api.baseUrl}/api/dashboard/connections/${connectionId}/config`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ config: {} }),
      });

      expect(saved.status).toBe(200);
      const card = connectionSchema.parse(((await saved.json()) as { connection: unknown }).connection);
      expect(card.sync_mode).toBe("incremental");
      expect(card.sync_mode_reason).toBeNull();
      const flag = async (): Promise<{ force_full_next_read: boolean; cursor: string | null } | undefined> =>
        (
          await schema.query<{ force_full_next_read: boolean; cursor: string | null }>(
            "select force_full_next_read, cursor from connections where id = $1",
            [connectionId],
          )
        ).rows[0];
      expect((await flag())?.force_full_next_read).toBe(false);

      // The next read continues from the cursor, and leaves the flag as the save did.
      await readAgain(fixture, connectionId);
      expect(modes.get(connectionId)).toEqual(["full", "incremental"]);
      expect(await flag()).toMatchObject({ force_full_next_read: false, cursor: expect.stringMatching(/^tgc1:/) });
    });

    it("records a cursor for a Connection that has received nothing at all", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, aBot());

      await firstRead(fixture);

      expect(yielded.get(connectionId)).toEqual([[]]);
      expect((await connectionRow(connectionId)).cursor).toMatch(/^tgc1:/);
    });
  });

  /**
   * **Edits**: only the latest
   * text is kept, an edit that changes nothing kept writes nothing, and an edit may arrive before its
   * message. What a Device sees is the day file; what the store promises is its row.
   */
  describe("edits", () => {
    const edited = (message: Record<string, unknown>, text: string, iso: string): Record<string, unknown> => ({
      edited_message: { ...(message.message as Record<string, unknown>), text, edit_date: at(iso) },
    });

    /** What the store holds for one message: what a write would change. */
    const rowOf = async (connectionId: string, messageId: number) =>
      (
        await schema.query<{ changed_xid: string; edited_at: Date | null; document: Buffer; updated_at: Date }>(
          `select changed_xid::text, edited_at, document_encrypted as document, updated_at
             from telegram_messages where connection_id = $1 and message_id = $2`,
          [connectionId, messageId],
        )
      ).rows[0];

    it("re-renders the edited message's day with the latest text and the edit time, and moves no other day", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const original = groupMessage({ chat: OPS, messageId: 1301, date: "2026-03-05T10:00:00Z", from: TOMAS, text: "deploy at 5" });
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 1300, date: "2026-03-04T10:00:00Z", from: PRIYA, text: "day one" }));
      telegram.post(bot.id, original);
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      await pulse(fixture);
      const before = await manifestUntil(fixture, (page) => daysIn(page).length === 2, "held both days");

      // Edited the next morning: the message stays on its own day.
      telegram.post(bot.id, edited(original, "deploy at 6", "2026-03-06T07:30:00Z"));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await readAgain(fixture, connectionId);

      expect(yielded.get(connectionId)?.[1]).toContain(`${OPS_KEY}:2026-03-05`);
      const after = await manifestNow(fixture);
      const hashOf = (page: ManifestPage, path: string): string | undefined =>
        page.items.find((item) => item.path === path)?.content_hash;
      expect(hashOf(after, dayPath(bot, "2026-03-04"))).toBe(hashOf(before, dayPath(bot, "2026-03-04")));
      expect(hashOf(after, dayPath(bot, "2026-03-05"))).not.toBe(hashOf(before, dayPath(bot, "2026-03-05")));
      expect(daysIn(after).map((item) => item.path).sort()).toEqual([dayPath(bot, "2026-03-04"), dayPath(bot, "2026-03-05")]);
      const day = (await download(fixture, dayPath(bot, "2026-03-05"))).toString("utf8");
      expect(day).toContain(
        ["## 10:00:00Z  Tomás Ibarra (id 5550000002)", "msg: 1301", "edited: 2026-03-06T07:30:00Z", "", "deploy at 6", ""].join("\n"),
      );
      expect(day).not.toContain("deploy at 5");
    });

    it("writes nothing for an edit that changed nothing the store keeps, and the day shows no edit", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const original = groupMessage({ chat: OPS, messageId: 1401, date: "2026-03-05T10:00:00Z", from: TOMAS, text: "see https://a.example" });
      telegram.post(bot.id, original);
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const stored = await rowOf(connectionId, 1401);

      // Telegram sends an edit when only the link preview changed: the same text, a new edit date.
      const noop = edited(original, "see https://a.example", "2026-03-05T10:05:00Z");
      (noop.edited_message as Record<string, unknown>).link_preview_options = { is_disabled: true };
      telegram.post(bot.id, noop);
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);

      const after = await rowOf(connectionId, 1401);
      expect(after?.changed_xid).toBe(stored?.changed_xid);
      expect(after?.edited_at).toBeNull();
      expect(after?.updated_at.getTime()).toBe(stored?.updated_at.getTime());
      expect(after?.document.equals(stored?.document ?? Buffer.alloc(0))).toBe(true);

      await pulse(fixture);
      await manifestUntil(fixture, (page) => daysIn(page).length === 1, "held the day");
      const day = (await download(fixture, dayPath(bot, "2026-03-05"))).toString("utf8");
      expect(day).toContain("msg: 1401\n\nsee https://a.example\n");
      expect(day).not.toContain("edited:");
    });

    it("keeps an edit that arrived before its message, and an older edit after it changes nothing", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const original = groupMessage({ chat: OPS, messageId: 1501, date: "2026-03-05T10:00:00Z", from: TOMAS, text: "first draft" });

      // Telegram delivers a backlog out of order: the latest edit, then the message, then an older edit.
      telegram.post(bot.id, edited(original, "final text", "2026-03-05T10:10:00Z"));
      telegram.post(bot.id, original);
      telegram.post(bot.id, edited(original, "second draft", "2026-03-05T10:05:00Z"));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200, 200]);
      expect((await storedFor(connectionId)).messages).toBe(1);

      await pulse(fixture);
      await manifestUntil(fixture, (page) => daysIn(page).length === 1, "held the day");
      const day = (await download(fixture, dayPath(bot, "2026-03-05"))).toString("utf8");
      expect(day).toContain(["msg: 1501", "edited: 2026-03-05T10:10:00Z", "", "final text", ""].join("\n"));
      expect(day).not.toContain("draft");
    });
  });

  describe("what is stored, and who can read it", () => {
    it("keeps no message text and no title in any row in the clear", async () => {
      const fixture = await enrol();
      const bot = aBot();
      await connect(fixture, bot);
      const secretText = "the quarterly numbers are 4471 and falling";
      const secretTitle = "Northwind Board — confidential";
      telegram.post(
        bot.id,
        groupMessage({
          chat: { id: -1_009_999_999_901, type: "supergroup", title: secretTitle },
          messageId: 801,
          date: "2026-03-04T12:00:00Z",
          from: { id: 5_550_000_009, is_bot: false, first_name: "Marta", last_name: "Jansen", username: "mjansen" },
          text: secretText,
        }),
      );
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);

      // Every column as text — but `row_to_json` writes a `bytea` as hex, so the sealed columns are
      // searched a second way below, byte for byte.
      const { rows } = await schema.query<{ text: string }>(
        `select row_to_json(g)::text as text from telegram_groups g join connections k on k.id = g.connection_id where k.vault_id = $1
         union all select row_to_json(c)::text from telegram_chat_ids c join connections k on k.id = c.connection_id where k.vault_id = $1
         union all select row_to_json(m)::text from telegram_messages m join connections k on k.id = m.connection_id where k.vault_id = $1`,
        [fixture.scope.vaultId],
      );
      expect(rows).toHaveLength(3);
      const stored = rows.map((row) => row.text).join("\n");
      const plaintexts = [secretText, "quarterly", secretTitle, "confidential", "Marta", "Jansen", "mjansen"];
      for (const plaintext of plaintexts) {
        expect(stored).not.toContain(plaintext);
        const { rows: sealedHits } = await schema.query<{ n: string }>(
          `select count(*)::text as n from (
             select g.document_encrypted as sealed from telegram_groups g join connections k on k.id = g.connection_id where k.vault_id = $1
             union all
             select m.document_encrypted from telegram_messages m join connections k on k.id = m.connection_id where k.vault_id = $1
           ) s where position(convert_to($2, 'UTF8') in s.sealed) > 0`,
          [fixture.scope.vaultId, plaintext],
        );
        expect(sealedHits[0]?.n, `${plaintext} in a sealed column's bytes`).toBe("0");
      }
      // …and the same search is not blind: it finds the envelope's own version byte where it sits.
      const { rows: control } = await schema.query<{ n: string }>(
        `select count(*)::text as n from telegram_messages m join connections k on k.id = m.connection_id
          where k.vault_id = $1 and position(decode('01', 'hex') in m.document_encrypted) = 1`,
        [fixture.scope.vaultId],
      );
      expect(control[0]?.n).toBe("1");
    });

    it("gives one Connection's adapter none of another's rows, in the same Vault or another", async () => {
      const owner = await enrol();
      const stranger = await enrol();
      const [first, second, elsewhere] = [aBot(), aBot(), aBot()];
      const firstId = await connect(owner, first);
      const secondId = await connect(owner, second);
      const elsewhereId = await connect(stranger, elsewhere);
      const book = { id: -4_012_345_678, type: "group", title: "Book club" };
      telegram.post(first.id, groupMessage({ chat: OPS, messageId: 901, date: "2026-03-04T12:00:00Z", from: TOMAS, text: "a" }));
      telegram.post(second.id, groupMessage({ chat: book, messageId: 902, date: "2026-03-06T12:00:00Z", from: PRIYA, text: "b" }));
      telegram.post(elsewhere.id, groupMessage({ chat: book, messageId: 903, date: "2026-03-07T12:00:00Z", from: PRIYA, text: "c" }));
      for (const bot of [first, second, elsewhere]) expect(await telegram.deliverPending(bot.id)).toEqual([200]);

      const store = api.app.get(ReceivedContentStore);
      const signal = new AbortController().signal;
      // ⚠ Arranged: the supergroup is no converted group — its migration wait is over, and the adapter's
      // own member ends it, as a read's gate pass does.
      await migrationWaitsOver(schema, owner.scope.vaultId);
      await store.open(owner.scope, firstId, signal).endMigrationWaits(new Date());
      const daysOf = async (scope: TestAccountFixture["scope"], connectionId: string) =>
        (await store.open(scope, connectionId, signal).changes(undefined)).days.map((day) => `${day.fileKey}:${day.day}`);

      expect(await daysOf(owner.scope, firstId)).toEqual([`${OPS.id}:2026-03-04`]);
      expect(await daysOf(owner.scope, secondId)).toEqual([`${book.id}:2026-03-06`]);
      // In the same Vault, every member stays on its own Connection: the second bot's adapter cannot
      // open the first bot's day, and names its own bot.
      expect(await store.open(owner.scope, secondId, signal).day({ fileKey: OPS.id, topicId: null, day: "2026-03-04" })).toBeNull();
      expect((await store.open(owner.scope, firstId, signal).day({ fileKey: OPS.id, topicId: null, day: "2026-03-04" }))?.messages).toHaveLength(1);
      expect(await store.open(owner.scope, secondId, signal).botProfile()).toEqual({
        botId: second.id,
        botUsername: second.username,
      });
      // Another Vault's Connection, asked for under this Vault's scope: nothing, not its rows.
      expect(await daysOf(owner.scope, elsewhereId)).toEqual([]);
      expect(await store.open(owner.scope, elsewhereId, signal).day({ fileKey: book.id, topicId: null, day: "2026-03-07" })).toBeNull();
      await expect(store.open(owner.scope, elsewhereId, signal).botProfile()).rejects.toThrow();
      expect((await store.open(owner.scope, elsewhereId, signal).roster()).groups).toEqual([]);
      expect((await store.open(owner.scope, secondId, signal).roster()).groups.map((group) => group.fileKey)).toEqual([
        book.id,
      ]);
    });
  });

  /**
   * **The Source instructions that map the bot's groups**.
   * These checks preserve group visibility and quiet-read behavior through the Device instructions API.
   */
  describe("the shared Source reference", () => {
    it("maps visible groups outside the Manifest and stays unchanged on a quiet read", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const book = { id: -4_012_345_678, type: "group", title: "Book club" };
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 1001, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "a" }));
      telegram.post(bot.id, groupMessage({ chat: book, messageId: 11, date: "2026-03-04T11:00:00Z", from: PRIYA, text: "b" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);

      await pulse(fixture);
      const first = await manifestUntil(fixture, (page) => daysIn(page).length === 2, "held both days");
      expect(first.items.every((item) => item.kind === "telegramDay")).toBe(true);
      const reference = await guide(fixture);
      expect(reference).toContain("Book club | 4012345678");
      expect(reference).toContain(`Northwind Ops | ${OPS_KEY}`);
      expect(yielded.get(connectionId)?.[0]).not.toContain(String(bot.id));
      await readAgain(fixture, connectionId);
      expect(await guide(fixture)).toBe(reference);
      expect(yielded.get(connectionId)?.[1]).not.toContain(String(bot.id));
      const quiet = await manifestNow(fixture);
      expect(quiet.manifest_version).toBe(first.manifest_version);
      expect(quiet.items.map((item) => [item.path, item.content_hash]).sort()).toEqual(
        first.items.map((item) => [item.path, item.content_hash]).sort(),
      );
    });

    it("never names a group that has no message a day file renders, and a bot with only such groups writes no file", async () => {
      const fixture = await enrol();
      const bot = aBot();
      // Explicitly enable the switch after linking: a group waits for a verdict, and its messages are held.
      const connectionId = await connect(fixture, bot, "on");
      await pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: PRIYA });
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
      // A stranger adds the bot to their own supergroup and speaks in it. The group is `pending` and its
      // messages are stored held: first heard from under a supergroup id, it is in its migration wait, so
      // nothing checks it yet. The refused twin is the next test.
      const stranger = "Strangers' private club";
      const club = { id: -1_009_999_999_902, type: "supergroup", title: stranger } as const;
      telegram.post(bot.id, botMembership({ chat: club, bot, by: TOMAS, date: "2026-03-04T08:59:00Z" }));
      telegram.post(bot.id, groupMessage({ chat: club, messageId: 1100, date: "2026-03-04T09:00:00Z", from: TOMAS, text: stranger }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      expect(await storedFor(connectionId)).toMatchObject({ groups: 1, messages: 1 });

      await firstRead(fixture);
      // No visible data: no Source guide, and the Vault stays at version 0 until a day renders [spec, *Facts
      // that will look like bugs*].
      expect(yielded.get(connectionId)).toEqual([[]]);
      expect((await manifestNow(fixture)).manifest_version).toBe("0");

      // The Owner's own group: the paired account adds the bot, so it is collected at once.
      telegram.post(bot.id, botMembership({ chat: OPS, bot, by: PRIYA, date: "2026-03-04T09:59:00Z" }));
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 1101, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "a" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      await readAgain(fixture, connectionId);
      const page = await manifestUntil(
        fixture,
        (candidate) => daysIn(candidate).length === 1,
        "held the admitted day",
      );
      const reference = await guide(fixture);
      expect(reference).toContain(`Northwind Ops | ${OPS_KEY}`);
      expect(reference).not.toContain(stranger);
      // Nowhere in the Vault: no path, no file's bytes.
      for (const item of page.items) {
        expect(item.path).not.toContain("Strangers");
        expect(item.path).not.toContain("1009999999902");
        const bytes = (await download(fixture, item.path)).toString("utf8");
        expect(bytes, item.path).not.toContain("Strangers");
        expect(bytes, item.path).not.toContain("1009999999902");
      }
    });

    it("never names a group the bot was refused from: its held messages are gone, and it is nowhere in the Vault (29's twin)", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot, "on");
      await pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: PRIYA });
      expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
      // A stranger's basic group, checked at once: the first check fails, so its first message is held; a
      // minute later its next message claims the check again, Telegram answers that the paired account is
      // not a member, and the group is refused — its held messages deleted, the bot gone.
      const stranger = "Strangers' private club";
      const club = { id: -4_099_999_903, type: "group", title: stranger } as const;
      telegram.failNext({ status: 500, method: "getChatMember" });
      telegram.post(bot.id, botMembership({ chat: club, bot, by: TOMAS, date: "2026-03-04T08:59:00Z" }));
      telegram.post(bot.id, groupMessage({ chat: club, messageId: 1150, date: "2026-03-04T09:00:00Z", from: TOMAS, text: stranger }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      await schema.query("update telegram_groups set gate_attempt_at = gate_attempt_at - interval '61 seconds' where connection_id = $1", [
        connectionId,
      ]);
      telegram.post(bot.id, groupMessage({ chat: club, messageId: 1151, date: "2026-03-04T09:01:00Z", from: TOMAS, text: stranger }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(telegram.callsTo("leaveChat")).toHaveLength(1);
      expect(await storedFor(connectionId)).toMatchObject({ groups: 1, messages: 0 });

      await firstRead(fixture);
      expect(yielded.get(connectionId)).toEqual([[]]);
      expect((await manifestNow(fixture)).manifest_version).toBe("0");

      telegram.post(bot.id, botMembership({ chat: OPS, bot, by: PRIYA, date: "2026-03-04T09:59:00Z" }));
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 1152, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "a" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      await readAgain(fixture, connectionId);
      const page = await manifestUntil(
        fixture,
        (candidate) => daysIn(candidate).length === 1,
        "held the admitted day",
      );
      const reference = await guide(fixture);
      expect(reference).toContain(`Northwind Ops | ${OPS_KEY}`);
      expect(reference).not.toContain(stranger);
      for (const item of page.items) {
        expect(item.path).not.toContain("Strangers");
        expect(item.path).not.toContain("4099999903");
        const bytes = (await download(fixture, item.path)).toString("utf8");
        expect(bytes, item.path).not.toContain("Strangers");
        expect(bytes, item.path).not.toContain("4099999903");
      }
    });

    it("moves to the bot's new folder at the next read after its username changes, and no day's bytes change", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 1201, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "a" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await pulse(fixture);
      const before = await manifestUntil(
        fixture,
        (page) => daysIn(page).length === 1,
        "held the day",
      );
      const oldUsername = bot.username;

      // The bot is renamed in @BotFather. Nothing tells the server: the next read's health pair asks
      // `getMe`, records the new username, and every path it builds after that carries it.
      const newUsername = `${oldUsername}_renamed`;
      telegram.bot(bot.id).username = newUsername;
      await readAgain(fixture, connectionId);
      const { rows: stored } = await schema.query<{ bot_username: string }>(
        "select bot_username from telegram_bots where connection_id = $1",
        [connectionId],
      );
      expect(stored).toEqual([{ bot_username: newUsername }]);

      const after = await manifestNow(fixture);
      expect(await guide(fixture)).toContain(`bot ${bot.id} (@${newUsername.replaceAll("_", "&#95;")})`);
      // A username marks no day, and is in no day's bytes. ⚠ Whether this read rendered the day again is
      // not asserted: a row at or above the cluster-wide horizon renders again, and a day
      // rendered again moves to the new folder. Either way its bytes are the same.
      const dayLeaf = `/Northwind Ops__${OPS_KEY}/days/2026/03/${OPS_KEY}_2026-03-04.md`;
      expect(daysIn(before).map((item) => item.path)).toEqual([`telegram/${oldUsername}__${bot.id}${dayLeaf}`]);
      const [dayAfter, ...more] = daysIn(after);
      expect(more).toEqual([]);
      expect([`telegram/${oldUsername}__${bot.id}${dayLeaf}`, `telegram/${newUsername}__${bot.id}${dayLeaf}`]).toContain(
        dayAfter?.path,
      );
      expect(dayAfter?.content_hash).toBe(daysIn(before)[0]?.content_hash);
    });
  });

  /**
   * **A renamed group**. A title change
   * delivered to the webhook revises the group's document once; a rename marks no day, so only a day
   * that renders again moves to the new folder — its one Manifest row, never a copy — and the Source guide
   * names the older visible folder.
   */
  describe("renames", () => {
    const OPERATIONS = { ...OPS, title: "Northwind Operations" } as const;
    /** Priya renames the group, as Telegram delivers it: the chat already carries its new title. */
    const renameTo = (chat: typeof OPERATIONS, messageId: number, date: string): Record<string, unknown> => ({
      message: { message_id: messageId, date: at(date), chat, from: PRIYA, new_chat_title: chat.title },
    });

    /** The group row as the store holds it: what a revision of its document would change. */
    const groupRowOf = async (connectionId: string) => {
      const { rows } = await schema.query<{ document: Buffer; changed_xid: string; updated_at: Date }>(
        "select document_encrypted as document, changed_xid::text, updated_at from telegram_groups where connection_id = $1",
        [connectionId],
      );
      expect(rows).toHaveLength(1);
      return rows[0] as { document: Buffer; changed_xid: string; updated_at: Date };
    };

    /**
     * ⚠ **Reads again until the recorded cursor is above every stored row**, so a day that did not change
     * is not in the next read's change set. The horizon is the oldest transaction running anywhere in the
     * cluster, and a row at or above it renders again  — which for a renamed group would move
     * an old day to the new folder by a re-render the spec allows, not by the rename.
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

    it("revises the group's document once for a title change delivered twice", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, groupMessage({ chat: OPS, messageId: 1601, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "a" }));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const created = await groupRowOf(connectionId);

      const updateId = telegram.post(bot.id, renameTo(OPERATIONS, 1602, "2026-03-04T11:00:00Z"));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const revised = await groupRowOf(connectionId);
      expect(revised.document.equals(created.document)).toBe(false);

      // Our `200` never reached Telegram: the same update again — and the same message under a new
      // `update_id`, which is no identity. The change's row is already stored, so nothing is revised.
      telegram.redeliver(bot.id, updateId ?? 0);
      telegram.post(bot.id, renameTo(OPERATIONS, 1602, "2026-03-04T11:00:00Z"));
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      const again = await groupRowOf(connectionId);
      expect(again.document.equals(revised.document)).toBe(true);
      expect(again.changed_xid).toBe(revised.changed_xid);
      expect(again.updated_at.getTime()).toBe(revised.updated_at.getTime());
      expect((await storedFor(connectionId)).messages).toBe(2);

      // What the one revision holds: the new title current, the old one former, once.
      await pulse(fixture);
      await manifestUntil(fixture, (page) => daysIn(page).length === 1, "held the renamed day");
      expect(await guide(fixture)).toContain(`Northwind Operations | ${OPS_KEY}`);
    });

    it("puts a new message's day under the new title, leaves the older day where it was, and moves it only when it renders again", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const first = groupMessage({ chat: OPS, messageId: 1701, date: "2026-03-04T10:00:00Z", from: TOMAS, text: "before the rename" });
      telegram.post(bot.id, first);
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await pulse(fixture);
      const before = await manifestUntil(fixture, (page) => daysIn(page).length === 1, "held the first day");
      const oldDay = dayPath(bot, "2026-03-04");
      expect(daysIn(before).map((item) => item.path)).toEqual([oldDay]);
      await readPastEveryRow(fixture, connectionId);

      // Renamed the next morning, and a message after it.
      telegram.post(bot.id, renameTo(OPERATIONS, 1702, "2026-03-05T09:00:00Z"));
      telegram.post(
        bot.id,
        groupMessage({ chat: OPERATIONS, messageId: 1703, date: "2026-03-05T10:00:00Z", from: PRIYA, text: "after the rename" }),
      );
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200]);
      await readAgain(fixture, connectionId);

      const newDay = dayPath(bot, "2026-03-05", OPERATIONS.title);
      const after = await manifestNow(fixture);
      const hashOf = (page: ManifestPage, path: string): string | undefined =>
        page.items.find((item) => item.path === path)?.content_hash;
      // One object per day, each once: the new day under the new title, the old day where it was.
      expect(daysIn(after).map((item) => item.path).sort()).toEqual([oldDay, newDay].sort());
      expect(hashOf(after, oldDay)).toBe(hashOf(before, oldDay));
      const renamedDay = (await download(fixture, newDay)).toString("utf8");
      expect(renamedDay).toContain('09:00:00Z  Priya Raman (@priya_r, id 5550000001) renamed the group to "Northwind Operations"');
      expect(renamedDay).toContain("after the rename");
      // The Source guide maps the group under its new title and names the folder its older day is in.
      const reference = await guide(fixture);
      expect(reference).toContain(`Northwind Operations | ${OPS_KEY}`);
      expect(reference).toContain(`Northwind%20Ops__${OPS_KEY}`);

      // The older day is edited: it renders again, and moves — its one Manifest row, not a copy.
      const { message } = first as { message: Record<string, unknown> };
      telegram.post(bot.id, {
        edited_message: { ...message, chat: OPERATIONS, text: "before the rename, edited", edit_date: at("2026-03-05T11:00:00Z") },
      });
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await readAgain(fixture, connectionId);
      const moved = dayPath(bot, "2026-03-04", OPERATIONS.title);
      const last = await manifestUntil(
        fixture,
        (page) => page.items.some((item) => item.path === moved),
        "moved the older day",
      );
      expect(daysIn(last).map((item) => item.path).sort()).toEqual([moved, newDay].sort());
      expect((await download(fixture, moved)).toString("utf8")).toContain("before the rename, edited");
    });
  });
});
