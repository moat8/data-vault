import { decodeTelegramCursor } from "../../src/modules/ingestion/sources/telegram/attachment-read.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { AccountDeleting } from "../../src/modules/billing/access.service.js";
import { createHash } from "node:crypto";
import { connectWithTokenResponseSchema } from "@moat8/contract";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ReceivedContentStore } from "../../src/modules/connections/received-content.store.js";
import { resumable } from "../../src/modules/ingestion/resumable.js";
import type { AddressableExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import type { SourceSession } from "../../src/modules/ingestion/source-session.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { TelegramConfig } from "../../src/modules/ingestion/sources/telegram/config.js";
import { type TelegramRaw, defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { collectEveryGroup, migrationWaitsOver } from "../support/telegram-gate.js";

/**
 * **Big archives render in bounded passes; a cursor the store cannot have handed out is discarded; a
 * delivery still inside its transaction is never lost**.
 *
 * Driven only from outside the server, as the other Telegram end-to-end files are: the test is the
 * Owner's browser, Telegram (the fake's deliveries to the real webhook) and a Device (pulse, Manifest,
 * download). Where a promise is about storage — which rows sit below the stored cursor — it reads the
 * rows. Which days a read **rendered** is the one thing a Device cannot see (an unchanged day lands
 * byte-identical and moves nothing), so the shipped Extractor is wrapped, unchanged, to record what each
 * attempt yielded, with the mode and cursor it was handed.
 *
 * ⚠ Two rows are **written where they lie**, each standing in for an event no door can produce: the
 * stored cursor set above the horizon (what a logical restore into a new cluster leaves), and more days than one pass
 * re-stamped in one transaction (what a release of held messages or a fold does — tickets 27, 38). The
 * read stamps are aged past the floor, as every end-to-end file here does.
 *
 * ⚠⚠ **What these scenarios do not assert, and why.** The horizon is the oldest transaction running
 * anywhere in the cluster, and other test files run against the same cluster at the same time. A
 * transaction of theirs held open across a pass holds the horizon back: a pass may then render a day
 * again, and — when the cut would not move the cursor — take the whole remaining set.
 * So no scenario asserts an exact per-pass list except where the setup makes it deterministic; each
 * asserts what the spec promises whatever the cluster does: at most a pass's days **or** the whole
 * set, the cursor never past a day that has not rendered, and every day rendered in the end.
 *
 * ⚠ Until tickets 27, 29 and 30 land, every group is collected ungated.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
/**
 * The pass bound under test: production's is 500 days (`DAYS_PER_PASS`), which made the bound's scenario
 * 1 200 days and 100 s; the same shape — three passes, a tie wider than one — shows in 24.
 */
const PASS_DAYS = 10;

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly next_cursor: string | null;
  readonly manifest_version: string;
}

/** One call of the Extractor's walk: what the runtime handed it, and every object it yielded. */
interface Attempt {
  readonly mode: string;
  readonly cursor: string | undefined;
  readonly ids: string[];
  readonly acquired: string[];
}

/** Synthetic people and groups. */
const TOMAS = { id: 5_550_000_002, is_bot: false, first_name: "Tomás", last_name: "Ibarra" };
const OPS = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" } as const;
const OPS_KEY = "1001234567890";
const FIELD = { id: -1_001_234_567_891, type: "supergroup", title: "Northwind Field" } as const;
const FIELD_KEY = "1001234567891";

type Chat = typeof OPS | typeof FIELD;

/** A day's object id: the group's key — its first chat id without the minus sign — and the date. */
const dayId = (chat: Chat, date: string): string => `${-chat.id}:${date}`;
const isDay = (id: string): boolean => id.includes(":");

function groupMessage(chat: Chat, messageId: number, iso: string, text: string): Record<string, unknown> {
  return { message: { message_id: messageId, date: Date.parse(iso) / 1000, chat, from: TOMAS, text } };
}

/** `count` consecutive UTC dates from `first`, as `yyyy-mm-dd`. */
function datesFrom(first: string, count: number): string[] {
  const start = Date.parse(`${first}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => new Date(start + index * 86_400_000).toISOString().slice(0, 10));
}

describeIntegration("Telegram: big archives render in bounded passes", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  const attempts = new Map<string, Attempt[]>();
  const attemptsOf = (connectionId: string): Attempt[] => attempts.get(connectionId) ?? [];
  const recording = (
    extractor: AddressableExtractor<TelegramConfig, TelegramRaw>,
  ): AddressableExtractor<TelegramConfig, TelegramRaw> => ({
    ...extractor,
    enumerateParents: async function* (session, context) {
      const attempt: Attempt = { mode: session.mode, cursor: session.cursor, ids: [], acquired: [] };
      attempts.set(context.connectionId, [...attemptsOf(context.connectionId), attempt]);
      const observed = new Proxy(session, { get(target, key) {
        if (key === "received") return () => {
          const store = target.received();
          return { ...store, changes: async (...args: Parameters<typeof store.changes>) => {
            const page = await store.changes(...args);
            attempt.acquired.push(...page.days.map((day) => `${-day.fileKey}:${day.day}`));
            return page;
          } };
        };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } }) as SourceSession;
      for await (const parent of extractor.enumerateParents!(observed, context)) {
        attempt.ids.push(parent.parent.sourceObjectId);
        const results = parent.results;
        yield { ...parent, results: (async function* () {
          for await (const event of results) yield event.kind === "entity" ? { ...event, entity: { ...event.entity, sourceType: TELEGRAM_UNDER_TEST } } : event;
        })() };
      }
    },
  });

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const real = defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN, undefined, { daysPerPass: PASS_DAYS });
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: TELEGRAM_UNDER_TEST,
      instructions: undefined,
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

  afterEach(() => telegram.resetCalls());

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-passes-${seq}-${newUuidV7()}`, email: `telegram-passes-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_600;
  const aBot = (): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_passes_${nextBotId}_bot` });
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

  /** Telegram delivers every update, forty connections at a time, as it does a backlog; each is stored. */
  const deliver = async (bot: FakeBot, updates: readonly Record<string, unknown>[]): Promise<void> => {
    for (let at = 0; at < updates.length; at += 40) {
      for (const update of updates.slice(at, at + 40)) telegram.post(bot.id, update);
      const statuses = await telegram.deliverPendingConcurrently(bot.id);
      expect(statuses.filter((status) => status !== 200)).toEqual([]);
    }
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    // ⚠ Arranged: this file's supergroups are no converted groups — their migration waits are over.
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  /** Every line of the Vault's Manifest, following its pages. */
  const manifest = async (fixture: TestAccountFixture): Promise<{ lines: ManifestLine[]; version: string }> => {
    const lines: ManifestLine[] = [];
    let cursor: string | null = null;
    let version = "0";
    do {
      const query: string = cursor === null ? "?limit=1000" : `?limit=1000&cursor=${encodeURIComponent(cursor)}`;
      const page = (await (await fixture.client.get(`/api/device/manifest${query}`)).json()) as ManifestPage;
      lines.push(...page.items);
      version = page.manifest_version;
      cursor = page.next_cursor;
    } while (cursor !== null);
    return { lines, version };
  };

  const download = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };

  const storedCursor = async (connectionId: string): Promise<string | null> =>
    (await schema.query<{ cursor: string | null }>("select cursor from connections where id = $1", [connectionId])).rows[0]
      ?.cursor ?? null;

  const lastReadAt = async (connectionId: string): Promise<Date | null> =>
    (await schema.query<{ last_read_at: Date | null }>("select last_read_at from connections where id = $1", [connectionId]))
      .rows[0]?.last_read_at ?? null;

  /** Polls until `holds`, or fails naming `what`. */
  const waitFor = async (fixture: TestAccountFixture, what: string, holds: () => Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 45_000;
    while (!(await holds())) {
      if (Date.now() > deadline) {
        throw new Error(`${what} never happened`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  /** Until the Connection's first read has stamped `last_read_at` (a Manifest poll returns before it). */
  const settled = async (fixture: TestAccountFixture, connectionId: string): Promise<void> =>
    waitFor(
      fixture,
      "the refresh job writing its stamps",
      async () => (await lastReadAt(connectionId)) !== null,
    );

  /**
   * **Past Telegram's five-minute floor**, by moving the last attempt's stamps back rather than
   * waiting — Slack's end-to-end file's argument: the floor itself is `read-interval.test.ts`'s.
   */
  const pastTheFloor = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await settled(fixture, connectionId);
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
  };

  /** A pulse, and the refresh job it starts, to the end; `during` runs once the pulse is in. */
  const pulseAndRefresh = async (
    fixture: TestAccountFixture,
    connectionId: string,
    during: () => Promise<void> = async () => undefined,
  ): Promise<void> => {
    await pulse(fixture);
    await during();
    await readsSettled(api.queuePrefix);
    await settled(fixture, connectionId);
  };

  /** One more complete refresh job. */
  const readAgain = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await pastTheFloor(fixture, connectionId);
    await pulseAndRefresh(fixture, connectionId);
  };

  const firstRead = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
    await settled(fixture, connectionId);
  };

  /** The days (object ids) holding a row whose change marker is at or above `from` and below `below`. */
  const daysWithRows = async (connectionId: string, range: { from?: string | null; below?: string | null }): Promise<Set<string>> => {
    const { rows } = await schema.query<{ id: string }>(
      `select distinct (-g.file_key)::text || ':' || m.day::text as id
         from telegram_messages m join telegram_groups g on g.id = m.group_id
        where m.connection_id = $1
          and ($2::bigint is null or m.changed_xid >= $2::bigint)
          and ($3::bigint is null or m.changed_xid < $3::bigint)`,
      [connectionId, range.from == null ? null : decodeTelegramCursor(range.from).since ?? "0", range.below == null ? null : decodeTelegramCursor(range.below).since ?? "0"],
    );
    return new Set(rows.map((row) => row.id));
  };

  /** A row lock the test holds in a transaction of its own until `release` — `telegram-disconnect`'s shape. */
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

  /** The backend waiting on a lock `holder` holds — found by pid, never by query text. */
  const blockedBy = async (holder: number): Promise<{ pid: number; xid: string | null }> => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const { rows } = await schema.query<{ pid: number; xid: string | null }>(
        "select pid, backend_xid::text as xid from pg_stat_activity where $1 = any(pg_blocking_pids(pid)) limit 1",
        [holder],
      );
      if (rows[0]) return { pid: Number(rows[0].pid), xid: rows[0].xid };
      if (Date.now() > deadline) throw new Error(`nothing ever waited on ${holder}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  describe("the pass bound", () => {
    it(
      "renders 24 changed days over bounded passes of at most 10, never moving the cursor past a day it has not rendered",
      async () => {
        const fixture = await enrol();
        const bot = aBot();
        const connectionId = await connect(fixture, bot);
        // One message a day, each delivery its own transaction: 24 distinct first change markers, so
        // no tie widens a cut.
        const dates = datesFrom("2022-01-01", 24);
        const messages = dates.map((date, index) => groupMessage(OPS, 10_000 + index, `${date}T12:00:00Z`, `day ${index + 1}`));
        // ⚠ Arranged: the supergroup's first message makes the group, and its migration wait is over and
        // ended — through the store's own member, as a read's gate pass ends it — before the
        // rest arrive. Held until then, the rows of a waiting group are released in one transaction, which
        // would be one tie the bound must never split.
        await deliver(bot, messages.slice(0, 1));
        await migrationWaitsOver(schema, fixture.scope.vaultId);
        await api.app.get(ReceivedContentStore).open(fixture.scope, connectionId, new AbortController().signal).endMigrationWaits(new Date());
        await deliver(bot, messages.slice(1));
        const everyDay = new Set(dates.map((date) => dayId(OPS, date)));

        const rendered = new Set<string>();
        const passes: string[][] = [];
        let wholeSetTaken = false;
        for (let pass = 1; rendered.size < everyDay.size; pass += 1) {
          if (pass > 10) throw new Error(`ten passes rendered ${rendered.size} of ${everyDay.size} days`);
          const before = await storedCursor(connectionId);
          const seen = attemptsOf(connectionId).length;
          if (pass === 1) await firstRead(fixture, connectionId);
          else await readAgain(fixture, connectionId);

          // The attempt that landed is the last one this pass made.
          const landed = attemptsOf(connectionId).slice(seen).at(-1);
          if (landed === undefined) throw new Error(`pass ${pass} never walked the store`);
          expect(landed.cursor ?? null, `pass ${pass} started from the stored cursor`).toBe(before);
          const days = landed.ids.filter(isDay);
          passes.push(days);
          for (const id of days) rendered.add(id);

          // ⚠⚠ **At most a pass's days, or the whole set** — the bound's own fallback, when a transaction
          // elsewhere holds the horizon at the cursor the pass began from.
          if (days.length > PASS_DAYS) {
            wholeSetTaken = true;
            expect(new Set(days), `pass ${pass} took more than a pass's days, so it took the whole set`).toEqual(
              await daysWithRows(connectionId, { from: before }),
            );
          }
          // ⚠⚠ **The cursor never passes a day that has not rendered**: every row below it is in a day
          // some pass rendered.
          const after = await storedCursor(connectionId);
          expect(after, `pass ${pass} recorded a cursor`).not.toBeNull();
          if (before !== null) expect(BigInt(decodeTelegramCursor(after ?? undefined).since ?? "0") >= BigInt(decodeTelegramCursor(before).since ?? "0"), `pass ${pass} moved the cursor back`).toBe(true);
          const below = await daysWithRows(connectionId, { below: after });
          expect([...below].filter((id) => !rendered.has(id)), `pass ${pass}: days below the cursor, unrendered`).toEqual([]);
        }

        // The first pass is deterministic whatever the cluster does: 24 distinct markers, no stored
        // cursor to fall back to — exactly the bound.
        expect(passes[0]!.length).toBeLessThanOrEqual(PASS_DAYS);
        // Over three passes in a quiet cluster (10, 10, 4); two only if a held horizon made the
        // second take the whole set.
        expect(passes.length).toBeGreaterThanOrEqual(wholeSetTaken ? 2 : 3);
        // Nothing skipped: every day rendered, and every one is a file on the Device.
        expect(rendered).toEqual(everyDay);
        const { lines } = await manifest(fixture);
        expect(lines.filter((line) => line.kind === "telegramDay")).toHaveLength(24);

        // A 14-day transaction tie is paged by the full day keyset without advancing received
        // progress past its unvisited tail; all tied days eventually render across bounded reads.
        const tied = new Set(dates.slice(0, 14).map((date) => dayId(OPS, date)));
        await schema.query(
          `update telegram_messages set changed_xid = (pg_current_xact_id()::text)::bigint
            where connection_id = $1 and day < $2::date`,
          [connectionId, dates[14]],
        );
        const tieRendered = new Set<string>();
        for (let pass = 1; tieRendered.size < tied.size; pass += 1) {
          if (pass > 10) throw new Error(`ten passes rendered ${tieRendered.size} of the 14 tied days`);
          const seen = attemptsOf(connectionId).length;
          await readAgain(fixture, connectionId);
          const days = new Set((attemptsOf(connectionId).slice(seen).at(-1)?.ids ?? []).filter((id) => tied.has(id)));
          // Keyset paging may split a marker tie while retaining its original safe horizon.
          expect(days.size, `a keyset page must bound the 14-day tie`).toBeLessThanOrEqual(PASS_DAYS);
          for (const id of days) tieRendered.add(id);
        }
      },
      600_000,
    );
  });

  describe("the cursor-ahead guard", () => {
    const stale = [
      ["ahead of the store's horizon", "99999999999999999"],
      ["not a decimal", "not-a-transaction-id"],
      // Past the change marker's `bigint`: bound into the statement it would fail as out of range, a
      // `retry` for ever, where it is a cursor no horizon can have been.
      ["past a transaction id's range", "99999999999999999999999"],
    ] as const;

    it("discards a cursor no store can have issued and re-renders in full once, with identical bytes and no version bump", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const dates = ["2026-03-02", "2026-03-03", "2026-03-04"];
      await deliver(
        bot,
        dates.map((date, index) => groupMessage(OPS, 3_400 + index, `${date}T09:00:00Z`, `note ${index + 1}`)),
      );
      await firstRead(fixture, connectionId);
      const first = await manifest(fixture);
      expect(first.lines.filter((line) => line.kind === "telegramDay")).toHaveLength(3);

      for (const [name, stored] of stale) {
        // What a logical restore into a new cluster leaves behind.
        await schema.query("update connections set cursor = $2 where id = $1", [connectionId, stored]);
        const seen = attemptsOf(connectionId).length;
        const { logs } = await logsDuring(() => readAgain(fixture, connectionId));

        // Exactly one full re-render: the attempt handed the stored cursor rendered nothing, and the
        // one re-invocation in full mode rendered every day and the README.
        const read = attemptsOf(connectionId).slice(seen);
        expect(read.map(({ mode, cursor, ids }) => ({ mode, cursor, days: ids.filter(isDay).length })), name).toEqual([
          { mode: "incremental", cursor: stored, days: 0 },
          { mode: "full", cursor: undefined, days: 3 },
        ]);
        expect(new Set(read[1]?.ids), name).toEqual(new Set(dates.map((date) => dayId(OPS, date))));
        expect(logs, name).toMatch(new RegExp(`connection ${connectionId}: cursor discarded and the extractor re-invoked in full mode`));

        // Identical bytes: nothing moved on the Device.
        const after = await manifest(fixture);
        expect(after.version, name).toBe(first.version);
        expect(after.lines, name).toEqual(first.lines);
        for (const line of after.lines) {
          expect(createHash("sha256").update(await download(fixture, line.path)).digest("hex")).toBe(line.content_hash);
        }
        // And the Connection holds a real position again: a decimal the next read starts from.
        const cursor = await storedCursor(connectionId);
        expect(cursor, name).toMatch(/^tgc1:/);
        const next = attemptsOf(connectionId).length;
        await readAgain(fixture, connectionId);
        expect(attemptsOf(connectionId).slice(next).map(({ mode }) => mode), name).toEqual(["incremental"]);
      }
    }, 120_000);
  });

  describe("the in-flight trap", () => {
    it("⚠⚠ renders a delivery still inside its transaction while a read ran at the next read, never losing it", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(bot, [
        groupMessage(OPS, 5_101, "2026-03-04T08:00:00Z", "ops, first"),
        groupMessage(FIELD, 6_101, "2026-03-04T08:00:00Z", "field, first"),
      ]);
      await firstRead(fixture, connectionId);
      const opsDay = `telegram/${bot.username}__${bot.id}/Northwind Ops__${OPS_KEY}/days/2026/03/${OPS_KEY}_2026-03-05.md`;
      // Before A is held: aging the stamps writes the Connection row, which A's for-share lock would block.
      await pastTheFloor(fixture, connectionId);

      // A: a delivery to Ops, held open inside its store transaction by a lock the test takes on the
      // Ops group's row. It already holds a transaction id — its first statement locked the Connection
      // for share — and it will commit after B.
      const holder = await holdLock(
        sql`select 1 from telegram_groups where connection_id = ${connectionId} and file_key = ${OPS.id} for update`,
      );
      let a: Promise<{ readonly status: number }> | undefined;
      try {
        a = telegram.deliverRaw(
          bot.id,
          JSON.stringify({ update_id: 9_000_001, ...groupMessage(OPS, 5_102, "2026-03-05T08:00:00Z", "ops, in flight") }),
        );
        const waiting = await blockedBy(holder.pid);
        expect(waiting.xid, "the held delivery already has a transaction id").not.toBeNull();

        // B: a later delivery to Field, which commits while A is still open.
        const b = await telegram.deliverRaw(
          bot.id,
          JSON.stringify({ update_id: 9_000_002, ...groupMessage(FIELD, 6_102, "2026-03-06T08:00:00Z", "field, committed") }),
        );
        expect(b.status).toBe(200);

        // The bounded received page names B while A is uncommitted. Release A once that public
        // acquisition completes: streaming earlier parents can already wait on A's Connection lock.
        const seen = attemptsOf(connectionId).length;
        await pulseAndRefresh(fixture, connectionId, async () => {
          await waitFor(fixture, "the received page naming committed B while A is held", async () =>
            attemptsOf(connectionId)
              .slice(seen)
              .some((attempt) => attempt.acquired.includes(dayId(FIELD, "2026-03-06"))),
          );
          await holder.release();
          expect((await a)?.status).toBe(200);
        });

        const read = attemptsOf(connectionId).slice(seen);
        expect(read.flatMap((attempt) => attempt.ids)).not.toContain(dayId(OPS, "2026-03-05"));
        // ⚠⚠ The mechanism: the cursor that read recorded is at or below A's transaction id, so A's row —
        // stamped with it — is still ahead of the cursor. A cursor at the highest committed id would be
        // past it, and A would never render.
        expect(BigInt(decodeTelegramCursor((await storedCursor(connectionId)) ?? undefined).since ?? "0") <= BigInt(waiting.xid ?? "0")).toBe(true);
        const paths = (await manifest(fixture)).lines.map((line) => line.path);
        expect(paths).not.toContain(opsDay);
        expect(paths).toContain(
          `telegram/${bot.username}__${bot.id}/Northwind Field__${FIELD_KEY}/days/2026/03/${FIELD_KEY}_2026-03-06.md`,
        );
      } finally {
        await holder.release();
        await a;
      }

      // The next read renders A's day: nothing was lost.
      await readAgain(fixture, connectionId);
      expect((await manifest(fixture)).lines.map((line) => line.path), "A's day reached the Device").toContain(opsDay);
      expect((await download(fixture, opsDay)).toString("utf8")).toContain("ops, in flight");
    }, 120_000);
  });

  it("Account deletion retains Telegram receipt and stops rendering until deletion is cleared", async () => {
    const fixture = await enrol();
    const bot = aBot();
    const connectionId = await connect(fixture, bot);
    await deliver(bot, [groupMessage(OPS, 1, "2026-03-01T09:00:00Z", "already delivered")]);
    await firstRead(fixture, connectionId);
    const before = await manifest(fixture);
    const cursor = await storedCursor(connectionId);
    const stamp = await lastReadAt(connectionId);
    const rendered = attemptsOf(connectionId).length;
    const config = api.app.get(ConfigService).config;
    // Deletion is a billing operation: with billing switched off nothing can mark an Account deleting.
    Object.assign(config, { billingEnabled: true });
    await schema.query("insert into billing_accounts (account_id, deleting) values ($1, true)", [fixture.accountId]);
    try {
      await deliver(bot, [groupMessage(OPS, 2, "2026-03-02T09:00:00Z", "received while suspended")]);
      expect((await schema.query<{count: number}>("select count(*)::integer as count from telegram_messages where connection_id=$1", [connectionId])).rows[0]?.count).toBe(2);
      expect((await fixture.client.post("/api/device/pulse", {manifest_version: before.version})).status).toBe(409);
      await expect(api.app.get(RefreshService).readConnection(fixture.scope, connectionId, new Date(), {afterConnect: true})).rejects.toBeInstanceOf(AccountDeleting);
      expect(attemptsOf(connectionId)).toHaveLength(rendered);
      expect(await storedCursor(connectionId)).toBe(cursor);
      expect(await lastReadAt(connectionId)).toEqual(stamp);
      expect((await schema.query<{count: number}>("select count(*)::integer as count from manifest_files where connection_id=$1", [connectionId])).rows[0]?.count).toBe(before.lines.length);
    } finally {
      await schema.query("update billing_accounts set deleting=false where account_id=$1", [fixture.accountId]);
      Object.assign(config, { billingEnabled: false });
    }
    await readAgain(fixture, connectionId);
    const after = await manifest(fixture);
    const day = after.lines.find((line) => line.path.includes("2026-03-02"));
    expect(day).toBeDefined();
    expect((await download(fixture, day!.path)).toString("utf8")).toContain("received while suspended");
    expect(after.lines.map((line) => line.path)).toEqual(expect.arrayContaining(before.lines.map((line) => line.path)));
  }, 60_000);

});
