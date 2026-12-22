import { connectWithTokenResponseSchema } from "@moat8/contract";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { HeldMessagesSweepService } from "../../src/modules/connections/held-messages-sweep.service.js";
import { EXPIRED_HELD_MESSAGES } from "../../src/modules/housekeeping/housekeeping.jobs.js";
import { HousekeepingService } from "../../src/modules/housekeeping/housekeeping.service.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { type TelegramPerson, botMembership, pairAccount } from "../support/telegram-gate.js";

/**
 * **Held messages expire after three days**.
 *
 * Driven as the outside world drives it: the Owner's browser (connect, *Create link*), Telegram (the
 * fake delivering what a group says), a Device (pulse, Manifest, download) — and cron, running the
 * seventh housekeeping job **with the clock it is handed**, which is how three days pass here without
 * waiting for them. What the tests observe is what the promise is about.
 *
 * ⚠ Every held group here is one **nobody has linked yet** (`awaiting_pairing`), or one the Owner added
 * before linking: neither is ever checked with Telegram, so these tests hold with the check
 * landed too.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const HOUR_MS = 60 * 60 * 1000;

interface ManifestLine {
  readonly path: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
}

/** Synthetic people: the Owner, whose account is linked in some tests, and a member. */
const OWNER: TelegramPerson = { id: 5_550_000_811, is_bot: false, first_name: "Ilse", last_name: "Marchetti", username: "imarchetti_ops" };
const MEMBER: TelegramPerson = { id: 5_550_000_813, is_bot: false, first_name: "Aiyana", username: "aiyana_k" };

const at = (iso: string): number => Date.parse(iso) / 1000;

describeIntegration("Telegram: held messages expire after three days", () => {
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

  afterEach(() => {Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: false});});

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-held-${seq}-${newUuidV7()}`, email: `telegram-held-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_900;
  let nextGroupId = -1_001_555_000_900;

  /** A signed-in Owner with a connected bot and a fresh group, a legacy gate-on state and nobody linked. */
  const aConnectedBot = async () => {
    const fixture = await enrol();
    nextBotId += 1;
    nextGroupId -= 1;
    const bot = telegram.addBot({ id: nextBotId, username: `northwind_held_${nextBotId}_bot` });
    const group = { id: nextGroupId, type: "supergroup", title: "Northwind Ops" } as const;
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
    return { fixture, bot, group, key: String(-group.id), connectionId };
  };

  const pair = (fixture: TestAccountFixture, connectionId: string, bot: FakeBot) =>
    pairAccount({ baseUrl: api.baseUrl, fixture, connectionId, telegram, bot, account: OWNER });

  let nextMessageId = 100;
  /** A text message, and the message id it carries. */
  const said = (
    chat: { readonly id: number; readonly type: string; readonly title: string },
    date: string,
    text: string,
  ): { readonly update: Record<string, unknown>; readonly messageId: number } => {
    nextMessageId += 1;
    return { update: { message: { message_id: nextMessageId, date: at(date), chat, from: MEMBER, text } }, messageId: nextMessageId };
  };

  /** Telegram delivers these updates, in this order; every one is answered `200`. */
  const deliver = async (bot: FakeBot, ...updates: Record<string, unknown>[]): Promise<void> => {
    for (const update of updates) expect(telegram.post(bot.id, update)).toBeTypeOf("number");
    expect(await telegram.deliverPending(bot.id)).toEqual(updates.map(() => 200));
  };

  /** **The Owner added the bot before linking**: the group waits, held, and its adder is on record. */
  const addedByOwnerBeforeLinking = (bot: FakeBot, group: { readonly id: number; readonly type: string; readonly title: string }) =>
    botMembership({ chat: group, bot, by: OWNER, date: "2026-03-04T09:00:00Z" });

  // ── Cron ────────────────────────────────────────────────────────────────────────────────────────

  /** The seventh housekeeping job, run by cron's own door at the moment `now`. */
  const sweep = async (now: Date): Promise<number> =>
    (await api.app.get(HousekeepingService).run(EXPIRED_HELD_MESSAGES, now)).collected;

  /** A hundred days ahead: every held row in the store is long past its three days. */
  const longPastExpiry = (): Date => new Date(Date.now() + 100 * 24 * HOUR_MS);

  // ── The store, where the promise is about storage ───────────────────────────────────────────────

  /** One Connection's messages, by message id: whether each is held. */
  const messagesOf = async (connectionId: string): Promise<{ readonly messageId: number; readonly held: boolean }[]> =>
    (
      await schema.query<{ message_id: number; held: boolean }>(
        "select message_id, held from telegram_messages where connection_id = $1 order by message_id",
        [connectionId],
      )
    ).rows.map((row) => ({ messageId: Number(row.message_id), held: row.held }));

  /** When a message was stored, on the database's clock — what its three days count from. */
  const storedAt = async (connectionId: string, messageId: number): Promise<Date> => {
    const { rows } = await schema.query<{ created_at: Date }>(
      "select created_at from telegram_messages where connection_id = $1 and message_id = $2",
      [connectionId, messageId],
    );
    const found = rows[0]?.created_at;
    if (!found) throw new Error(`message ${messageId} is not in the store`);
    return found;
  };

  /**
   * ⚠ **An arrangement, not an assertion**: the message is made to have been stored `hours` earlier. Two
   * ages in one run cannot be had any other way without waiting, and the sweep reads nothing else.
   */
  const storedEarlier = async (connectionId: string, messageId: number, hours: number): Promise<void> => {
    await schema.query(
      "update telegram_messages set created_at = created_at - make_interval(hours => $3) where connection_id = $1 and message_id = $2",
      [connectionId, messageId, hours],
    );
  };

  /** The group row: its admission, the discarded stamp, and its change marker (the README keys on it). */
  const groupOf = async (connectionId: string, key: string) => {
    const { rows } = await schema.query<{ admission: string; held_discarded_at: Date | null; changed_xid: string }>(
      "select admission, held_discarded_at, changed_xid::text as changed_xid from telegram_groups where connection_id = $1 and file_key = $2",
      [connectionId, -Number(key)],
    );
    const found = rows[0];
    if (!found) throw new Error(`no group ${key} in the store`);
    return found;
  };

  // ── A Device ────────────────────────────────────────────────────────────────────────────────────

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const lastReadAt = async (connectionId: string): Promise<Date | null> =>
    (await schema.query<{ last_read_at: Date | null }>("select last_read_at from connections where id = $1", [connectionId])).rows[0]
      ?.last_read_at ?? null;

  /** One more complete refresh job, past Telegram's five-minute floor — `telegram-gate.test.ts`'s shape. */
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

  const dayPath = (bot: FakeBot, key: string, date: string): string =>
    `telegram/${bot.username}__${bot.id}/Northwind Ops__${key}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${key}_${date}.md`;

  const download = async (fixture: TestAccountFixture, path: string): Promise<string> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer()).toString("utf8");
  };

  /** Reads until the day holds `wanted`, and answers the day — rendering is eventual, never one pass's. */
  const dayHolding = async (
    fixture: TestAccountFixture,
    connectionId: string,
    path: string,
    wanted: string,
  ): Promise<string> => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await read(fixture, connectionId);
      if ((await manifestNow(fixture)).items.some((item) => item.path === path)) {
        const day = await download(fixture, path);
        if (day.includes(wanted)) return day;
      }
    }
    throw new Error(`the day ${path} never held "${wanted}"`);
  };

  // ── Races, observed through the database's own lock table ───────────────────────────────────────

  /** A row lock the test holds in a transaction of its own until `release` — `telegram-read-passes`'s shape. */
  const holdLock = async (statement: ReturnType<typeof sql>): Promise<{ readonly pid: number; release(): Promise<void> }> => {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (_pid: number): void => undefined;
    const pid = new Promise<number>((resolve) => {
      locked = resolve;
    });
    const finished = schema.db.transaction(async (tx) => {
      const self = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await tx.execute(statement);
      locked(Number(self.rows[0]?.pid));
      await released;
    });
    return {
      pid: await Promise.race([pid, finished.then(() => Number.NaN)]),
      release: async () => {
        release();
        await finished;
      },
    };
  };

  /**
   * The backend, other than `except`, that waits on a lock one of `holders` holds — found by pid, never
   * by query text. A second waiter on a row waits on the first one (which holds the row's tuple lock),
   * not on the row's holder, so both are asked about.
   */
  const blockedBy = async (holders: readonly number[], except?: number): Promise<number> => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const { rows } = await schema.query<{ pid: number }>(
        "select pid from pg_stat_activity where pg_blocking_pids(pid) && $1::int[] and pid <> $2 limit 1",
        [holders, except ?? 0],
      );
      if (rows[0]) return Number(rows[0].pid);
      if (Date.now() > deadline) throw new Error(`nothing ever waited on ${holders.join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /**
   * **Two writers queued on a group's row in the order given**: the test holds the row, starts `first`
   * and waits until it waits, then `second` likewise, then lets go — so they take the row one after the
   * other, first first. Answers both results.
   */
  const inOrder = async <A, B>(
    group: { readonly connectionId: string; readonly key: string },
    first: () => Promise<A>,
    second: () => Promise<B>,
  ): Promise<[A, B]> => {
    const holder = await holdLock(
      sql`select id from telegram_groups where connection_id = ${group.connectionId} and file_key = ${-Number(group.key)} for update`,
    );
    let one: Promise<A> | undefined;
    let two: Promise<B> | undefined;
    try {
      one = first();
      const waiting = await blockedBy([holder.pid]);
      two = second();
      await blockedBy([holder.pid, waiting], waiting);
    } finally {
      await holder.release();
    }
    return [await one, await two];
  };

  // ── The scenarios ───────────────────────────────────────────────────────────────────────────────

  describe("72 hours", () => {
    it(
      "deletes a held message 72 hours old and keeps a younger one; the group records when, and what renders is never touched",
      async () => {
        const { fixture, bot, group, key, connectionId } = await aConnectedBot();
        const old = said(group, "2026-03-04T09:01:00Z", "Old news, never judged.");
        const fresh = said(group, "2026-03-04T09:02:00Z", "Fresh news, still waiting.");
        await deliver(bot, addedByOwnerBeforeLinking(bot, group), old.update, fresh.update);
        expect(await messagesOf(connectionId)).toEqual([
          { messageId: old.messageId, held: true },
          { messageId: fresh.messageId, held: true },
        ]);
        await storedEarlier(connectionId, old.messageId, 2);
        const freshAt = await storedAt(connectionId, fresh.messageId);
        const before = await groupOf(connectionId, key);

        // An hour on, nothing is three days old: nothing is deleted, and nothing is stamped.
        expect(await sweep(new Date(freshAt.getTime() + HOUR_MS))).toBe(0);
        expect(await messagesOf(connectionId)).toHaveLength(2);
        expect((await groupOf(connectionId, key)).held_discarded_at).toBeNull();

        // 71 hours after the fresh one: the old one, stored two hours earlier, is 73 hours old.
        const now = new Date(freshAt.getTime() + 71 * HOUR_MS);
        expect(await sweep(now)).toBe(1);
        expect(await messagesOf(connectionId)).toEqual([{ messageId: fresh.messageId, held: true }]);
        const after = await groupOf(connectionId, key);
        expect(after).toMatchObject({ admission: "pending", held_discarded_at: now });
        // The stamp is the group list's to show, never a file's: the README does not re-render for it.
        expect(after.changed_xid).toBe(before.changed_xid);

        // The Owner links, the group's next message admits it: what survived renders, what expired never does.
        await pair(fixture, connectionId, bot);
        const later = said(group, "2026-03-04T09:10:00Z", "After linking.");
        await deliver(bot, later.update);
        expect(await groupOf(connectionId, key)).toMatchObject({ admission: "collecting" });
        const day = await dayHolding(fixture, connectionId, dayPath(bot, key, "2026-03-04"), "After linking.");
        expect(day).toContain("Fresh news, still waiting.");
        expect(day).not.toContain("Old news, never judged.");

        // However old they are, rows that render are not the sweep's.
        expect(await sweep(longPastExpiry())).toBe(0);
        expect(await messagesOf(connectionId)).toEqual([
          { messageId: fresh.messageId, held: false },
          { messageId: later.messageId, held: false },
        ]);
        expect((await groupOf(connectionId, key)).held_discarded_at).toEqual(now);
      },
      90_000,
    );
  });

  describe("the batch limit", () => {
    it("deletes at most the limit in one run, oldest first; the rest go at the next run", async () => {
      const { bot, group, connectionId } = await aConnectedBot();
      const messages = [
        said(group, "2026-03-04T10:01:00Z", "first"),
        said(group, "2026-03-04T10:02:00Z", "second"),
        said(group, "2026-03-04T10:03:00Z", "third"),
      ];
      // One delivery at a time, so each is stored by a transaction of its own, in this order.
      for (const message of messages) await deliver(bot, message.update);
      const held = await messagesOf(connectionId);
      expect(held.every((message) => message.held)).toBe(true);

      const sweeper = api.app.get(HeldMessagesSweepService);
      expect(await sweeper.sweep(longPastExpiry(), { limit: 2 })).toBe(2);
      expect(await messagesOf(connectionId)).toEqual([{ messageId: messages[2]?.messageId, held: true }]);
      expect(await sweeper.sweep(longPastExpiry(), { limit: 2 })).toBe(1);
      expect(await sweeper.sweep(longPastExpiry(), { limit: 2 })).toBe(0);
      expect(await messagesOf(connectionId)).toEqual([]);
    });
  });

  describe("which Connections", () => {
    it("sweeps a Connection that needs reconnecting — its held messages wait for their expiry like any", async () => {
      const { fixture, bot, group, key, connectionId } = await aConnectedBot();
      await deliver(bot, said(group, "2026-03-04T11:01:00Z", "held").update);
      await api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, connectionId, "invalid_token", false);

      expect(await sweep(longPastExpiry())).toBe(1);
      expect(await messagesOf(connectionId)).toEqual([]);
      expect((await groupOf(connectionId, key)).held_discarded_at).not.toBeNull();
    });

    it("skips a Connection that is neither active nor needs reconnecting", async () => {
      const { bot, group, key, connectionId } = await aConnectedBot();
      await deliver(bot, said(group, "2026-03-04T11:05:00Z", "held").update);
      // ⚠ A stand-in: the one moment a Connection with rows is outside those two states is a
      // disconnect's own transaction, which deletes them anyway — so the state is written directly.
      await schema.query("update connections set state = 'disconnected' where id = $1", [connectionId]);

      expect(await sweep(longPastExpiry())).toBe(0);
      expect(await messagesOf(connectionId)).toHaveLength(1);
      expect((await groupOf(connectionId, key)).held_discarded_at).toBeNull();

      await schema.query("update connections set state = 'active' where id = $1", [connectionId]);
      expect(await sweep(longPastExpiry())).toBe(1);
    });
  });

  describe("a release racing the sweep", () => {
    /**
     * A group waiting with two held messages, its Owner linked — so its next message admits it with no
     * call (the Owner added the bot before linking) — and the test holding the group's row, so the sweep
     * and that delivery both queue on it in the order the test chooses.
     */
    const aRace = async () => {
      const connected = await aConnectedBot();
      const { fixture, bot, group, connectionId } = connected;
      const held = [said(group, "2026-03-04T12:01:00Z", "Held one."), said(group, "2026-03-04T12:02:00Z", "Held two.")];
      await deliver(bot, addedByOwnerBeforeLinking(bot, group), ...held.map((message) => message.update));
      await pair(fixture, connectionId, bot);
      const admitting = said(group, "2026-03-04T12:05:00Z", "Admitting message.");
      expect(telegram.post(bot.id, admitting.update)).toBeTypeOf("number");
      return { ...connected, held, admitting };
    };

    it("the sweep first: the held rows are deleted, and the release that follows finds none to release", async () => {
      const { fixture, bot, key, connectionId, admitting } = await aRace();
      const now = longPastExpiry();
      const [swept, delivered] = await inOrder(
        { connectionId, key },
        () => sweep(now),
        () => telegram.deliverPending(bot.id),
      );

      expect(swept).toBe(2);
      expect(delivered).toEqual([200]);
      expect(await messagesOf(connectionId)).toEqual([{ messageId: admitting.messageId, held: false }]);
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "collecting", held_discarded_at: now });

      const day = await dayHolding(fixture, connectionId, dayPath(bot, key, "2026-03-04"), "Admitting message.");
      expect(day).not.toContain("Held one.");
      expect(day).not.toContain("Held two.");
    }, 90_000);

    it("the release first: the held rows are released, and the sweep that follows deletes none of them", async () => {
      const { fixture, bot, key, connectionId, held, admitting } = await aRace();
      // The sweep picks the two held rows before it queues — it could not wait on this group's row
      // otherwise — and takes the row only after the release committed.
      const [delivered, swept] = await inOrder(
        { connectionId, key },
        () => telegram.deliverPending(bot.id),
        () => sweep(longPastExpiry()),
      );

      expect(delivered).toEqual([200]);
      expect(swept).toBe(0);
      expect(await messagesOf(connectionId)).toEqual(
        [...held, admitting].map((message) => ({ messageId: message.messageId, held: false })),
      );
      expect(await groupOf(connectionId, key)).toMatchObject({ admission: "collecting", held_discarded_at: null });

      const day = await dayHolding(fixture, connectionId, dayPath(bot, key, "2026-03-04"), "Admitting message.");
      expect(day).toContain("Held one.");
      expect(day).toContain("Held two.");
    }, 90_000);
  });
  it("Free keeps held receipt and its original expiry while admitting Device delivery", async () => {
    const {fixture, bot, group, key, connectionId} = await aConnectedBot();
    Object.assign(api.app.get(ConfigService).config, {billingEnforcementEnabled: true});
    await deliver(bot, said(group, "2026-03-04T11:01:00Z", "held under Free").update);
    expect(await messagesOf(connectionId)).toHaveLength(1);
    expect((await fixture.client.post("/api/device/pulse", {manifest_version: null})).status).toBe(200);
    expect(await sweep(longPastExpiry())).toBe(1);
    expect(await messagesOf(connectionId)).toEqual([]);
    expect((await groupOf(connectionId, key)).held_discarded_at).not.toBeNull();
  });

});
