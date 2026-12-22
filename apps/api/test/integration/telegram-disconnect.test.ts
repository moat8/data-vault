import { connectWithTokenResponseSchema } from "@moat8/contract";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectService } from "../../src/modules/connections/connect.service.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { PASTED_TOKEN_SOURCE_TYPE, aPastedTokenSourcePlugin } from "../support/pasted-token-source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { collectEveryGroup, migrationWaitsOver } from "../support/telegram-gate.js";

/**
 * **Disconnecting deletes the archive and our webhook, after saying so**.
 *
 * The real server on the real Postgres, Redis and MinIO with an HTTPS public origin; the Telegram plugin
 * registered against `support/fake-telegram.ts` under a test source type; the worker's refresh consumer
 * in process. The test acts as the Owner's browser (the Dashboard API), as Telegram (the fake's
 * deliveries and answers) and as a Device (pulse, Manifest). **Read the fake's header before reading a
 * green run as evidence about Telegram.**
 *
 * The promise under test, in the spec's order: **one transaction** deletes every stored Telegram row,
 * the push-endpoint row, the Manifest and Buffer entries and the Credential; **after it commits**, and
 * only then, `getWebhookInfo` and — only when the webhook is still ours — `deleteWebhook`, on the
 * credential read under the Connection's lock; and nothing Telegram does can make the disconnect fail.
 *
 * ⚠ Where these tests hold a transaction open, they do it with a row lock taken by the test itself and
 * find the waiting backend through `pg_blocking_pids` — by pid, never by query text, because other test
 * files run against the same cluster at the same time.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const WEBHOOK_PATH = "/api/telegram/webhook";
const OUR_WEBHOOK = `${TEST_PUBLIC_ORIGIN}${WEBHOOK_PATH}`;
const FOREIGN_WEBHOOK = "https://hooks.example.net/telegram/another-service";
const SECRET_HEADER = "x-telegram-bot-api-secret-token";
const BOTFATHER = "https://t.me/BotFather";

/** Synthetic people and groups. */
const PRIYA = { id: 5_550_000_001, is_bot: false, first_name: "Priya", last_name: "Raman", username: "priya_r" };
const OPS = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" } as const;
const FIELD = { id: -1_001_234_567_891, type: "supergroup", title: "Northwind Field" } as const;

let nextMessageId = 4_000;
function aMessage(chat: { readonly id: number; readonly type: string; readonly title: string }, text: string) {
  nextMessageId += 1;
  return {
    message: {
      message_id: nextMessageId,
      date: Math.floor(Date.parse("2026-03-04T08:15:03Z") / 1000) + nextMessageId,
      chat,
      from: PRIYA,
      text,
    },
  };
}

/** The tables a Telegram Connection owns rows in, each keyed by `connection_id`. */
const OWNED_BY_A_CONNECTION = [
  "telegram_bots",
  "telegram_groups",
  "telegram_chat_ids",
  "telegram_messages",
  "push_endpoints",
  "credentials",
  "manifest_files",
] as const;

type OwnedRows = Record<(typeof OWNED_BY_A_CONNECTION)[number], number>;

const NONE: OwnedRows = {
  telegram_bots: 0,
  telegram_groups: 0,
  telegram_chat_ids: 0,
  telegram_messages: 0,
  push_endpoints: 0,
  credentials: 0,
  manifest_files: 0,
};

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
}

describeIntegration("Telegram: disconnecting deletes the archive and our webhook", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let provider: FakeSourceProvider;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    provider = await startFakeSourceProvider({ clientId: "pasted-client", clientSecret: "pasted-secret" });
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const registry = api.app.get(SourceRegistry);
    registry.register({ ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined });
    registry.register(aPastedTokenSourcePlugin(provider));
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await provider?.close();
    await telegram?.close();
    await google?.close();
  });

  afterEach(() => {
    telegram.resetCalls();
    vi.restoreAllMocks();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-off-${seq}-${newUuidV7()}`, email: `telegram-off-${seq}@example.com` },
    });
  };

  /** A fresh bot for one test, so no two tests share a server-wide uniqueness key or a queue. */
  let nextBotId = 7_000_000_500;
  const aBot = (): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_archive_${nextBotId}_bot` });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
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

  const pasteToken = (fixture: TestAccountFixture, token: string, sourceType = TELEGRAM_UNDER_TEST) =>
    asBrowser(fixture, "POST", "/api/dashboard/connections/token", { source_type: sourceType, config: {}, token });

  const connect = async (fixture: TestAccountFixture, bot: FakeBot): Promise<string> => {
    const response = await pasteToken(fixture, bot.token);
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    // This file's subject is not the owner gate: its groups are collected with nothing to wait for.
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
    return connectionId;
  };

  const disconnect = (fixture: TestAccountFixture, connectionId: string): Promise<Response> =>
    asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);

  /** Disconnects, and holds the answer to the documented shape: the grant remains, at @BotFather. */
  const disconnectAnswered = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    const response = await disconnect(fixture, connectionId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      provider_grant_remains: boolean;
      provider_permissions_url: string | null;
      connection: { state: string };
    };
    expect(body.provider_grant_remains).toBe(true);
    expect(body.provider_permissions_url).toBe(BOTFATHER);
    expect(body.connection.state).toBe("disconnected");
  };

  /** The webhook secret our last `setWebhook` for this bot carried — the fake keeps it on purpose. */
  const secretOf = (bot: FakeBot): string => {
    const secret = telegram.webhook(bot.id).secretToken;
    if (secret === undefined) throw new Error(`bot ${bot.id} has no webhook secret`);
    return secret;
  };

  /** One delivery straight to the webhook, as Telegram would retry it, whatever the fake now holds. */
  const deliverWith = async (secret: string, update: Record<string, unknown>): Promise<number> => {
    const response = await fetch(`${api.baseUrl}${WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [SECRET_HEADER]: secret },
      body: JSON.stringify({ update_id: 991_000_000 + nextMessageId, ...update }),
    });
    await response.arrayBuffer();
    return response.status;
  };

  const ownedBy = async (connectionId: string): Promise<OwnedRows> => {
    const counts = { ...NONE };
    for (const table of OWNED_BY_A_CONNECTION) {
      const { rows } = await schema.query<{ n: string }>(
        `select count(*)::text as n from ${table} where connection_id = $1`,
        [connectionId],
      );
      counts[table] = Number(rows[0]?.n ?? "0");
    }
    return counts;
  };

  const connectionRow = async (connectionId: string) => {
    const { rows } = await schema.query<{ state: string; connected_at: Date | null; cursor: string | null }>(
      "select state, connected_at, cursor from connections where id = $1",
      [connectionId],
    );
    return rows[0];
  };

  /** Everything the server writes to stdout and stderr while `run` is in flight — the logs. */
  const logsDuring = async <T>(run: () => Promise<T>): Promise<{ result: T; logs: string }> => {
    const written: string[] = [];
    const capture = (chunk: unknown): boolean => {
      written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return true;
    };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture);
    try {
      return { result: await run(), logs: written.join("") };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  };

  /** The warning a failed after-commit call writes. One per disconnect, naming the Connection. */
  const LEFT_AS_IT_WAS = /its delivery at the provider was left as it was/;
  const warningsAbout = (logs: string, connectionId: string): string[] =>
    logs.split("\n").filter((line) => LEFT_AS_IT_WAS.test(line) && line.includes(connectionId));

  /**
   * **A row lock the test holds**, in a transaction of its own, until `release`. Answers the backend's
   * pid, which is what `blockedBy` looks for.
   */
  const holdLock = async (
    statement: ReturnType<typeof sql>,
  ): Promise<{ readonly pid: number; release(): Promise<void> }> => {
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
      // Idempotent, so a test can release in its flow and again in a `finally` that must not leave a
      // lock behind for the next test's truncate to wait on.
      release: async () => {
        release();
        await finished;
      },
    };
  };

  /** Runs `race` with the lock held, and always lets go of it. */
  const withLock = async (
    statement: ReturnType<typeof sql>,
    race: (blocker: { readonly pid: number; release(): Promise<void> }) => Promise<void>,
  ): Promise<void> => {
    const blocker = await holdLock(statement);
    try {
      await race(blocker);
    } finally {
      await blocker.release();
    }
  };

  /** Waits for a backend, other than `known`, that is waiting on a lock one of `holders` holds. */
  const blockedBy = async (holders: readonly number[], known: readonly number[] = holders): Promise<number> => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const { rows } = await schema.query<{ pid: number }>(
        "select pid from pg_stat_activity where pid <> all($2::int[]) and pg_blocking_pids(pid) && $1::int[] limit 1",
        [holders, known],
      );
      if (rows[0]) return Number(rows[0].pid);
      if (Date.now() > deadline) throw new Error(`nothing ever waited on ${holders.join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /** Polls the Manifest until it holds `count` files. */
  const manifestWith = async (fixture: TestAccountFixture, count: number): Promise<ManifestLine[]> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const page = (await (await fixture.client.get("/api/device/manifest")).json()) as {
        items: ManifestLine[];
        manifest_version: string;
      };
      if (page.manifest_version !== "0" && page.items.length === count) return page.items;
      if (Date.now() > deadline) throw new Error(`the Manifest never held ${count} files; it holds ${page.items.length}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  describe("the one transaction", () => {
    it("deletes every Telegram row, the push-endpoint row, the Manifest and Buffer entries and the Credential — and nothing of another Connection's", async () => {
      const fixture = await enrol();
      const leaving = aBot();
      const staying = aBot();
      const leavingId = await connect(fixture, leaving);
      const stayingId = await connect(fixture, staying);

      telegram.post(leaving.id, aMessage(OPS, "The runbook is up."));
      telegram.post(leaving.id, aMessage(FIELD, "Crew is on site."));
      telegram.post(staying.id, aMessage(OPS, "Staying put."));
      expect(await telegram.deliverPending(leaving.id)).toEqual([200, 200]);
      expect(await telegram.deliverPending(staying.id)).toEqual([200]);

      // A bot with a group that has a
      // message gets one), so there is a Manifest and a Buffer for the purge to remove.
      // ⚠ Arranged. these supergroups are no converted groups. their migration waits are over.
      await migrationWaitsOver(schema, fixture.scope.vaultId);
      expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
      const files = await manifestWith(fixture, 3);
      const leavingFiles = files.filter((file) => file.path.includes(`__${leaving.id}/`));
      const stayingFiles = files.filter((file) => file.path.includes(`__${staying.id}/`));
      expect(leavingFiles).toHaveLength(2);
      expect(stayingFiles).toHaveLength(1);
      const readmeOf = (bot: FakeBot) => (file: ManifestLine) => file.path.endsWith(`/README__${bot.id}.md`);
      expect(leavingFiles.filter(readmeOf(leaving))).toHaveLength(0);
      expect(stayingFiles.filter(readmeOf(staying))).toHaveLength(0);
      const leavingHashes = leavingFiles.map((file) => file.content_hash);

      const stayingBefore = await ownedBy(stayingId);
      expect(await ownedBy(leavingId)).toEqual({
        telegram_bots: 1,
        telegram_groups: 2,
        telegram_chat_ids: 2,
        telegram_messages: 2,
        push_endpoints: 1,
        credentials: 1,
        manifest_files: 2,
      });

      await disconnectAnswered(fixture, leavingId);

      expect(await ownedBy(leavingId)).toEqual(NONE);
      expect(await connectionRow(leavingId)).toMatchObject({ state: "disconnected", connected_at: null, cursor: null });
      // The Buffer keeps an object only while a Manifest row names it: the leaving bot's — its days and
      // its README — are expired.
      const { rows: buffered } = await schema.query<{ live: boolean }>(
        "select expires_at > now() as live from buffer_objects where vault_id = $1 and content_hash = any($2::text[])",
        [fixture.scope.vaultId, leavingHashes],
      );
      expect(buffered.length).toBeGreaterThan(0);
      expect(buffered.every((row) => !row.live)).toBe(true);

      // The other bot, in the same Vault, is untouched — its rows, its state, its day and its README —
      // and nothing of the leaving bot's is left in the Manifest, its README included.
      expect(await ownedBy(stayingId)).toEqual(stayingBefore);
      expect((await connectionRow(stayingId))?.state).toBe("active");
      const remaining = await manifestWith(fixture, 1);
      expect(remaining.map((file) => file.path).sort()).toEqual(stayingFiles.map((file) => file.path).sort());
      expect(remaining.some(readmeOf(leaving))).toBe(false);
    }, 90_000);

    it("rolls every write back when one fails after the store's deletes, and asks Telegram nothing", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, aMessage(OPS, "Kept."));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const before = await ownedBy(connectionId);
      telegram.resetCalls();

      // The push-endpoint row is deleted after the received content, so a failure there comes after the
      // store's deletes have run inside the same transaction.
      await schema.query(`
        create function refuse_push_endpoint_delete() returns trigger language plpgsql as $$
        begin raise exception 'refused by the test'; end $$`);
      await schema.query(
        "create trigger refuse_push_endpoint_delete before delete on push_endpoints for each row execute function refuse_push_endpoint_delete()",
      );
      try {
        const response = await disconnect(fixture, connectionId);
        expect(response.status).toBe(500);
      } finally {
        await schema.query("drop trigger refuse_push_endpoint_delete on push_endpoints");
        await schema.query("drop function refuse_push_endpoint_delete()");
      }

      expect(await ownedBy(connectionId)).toEqual(before);
      expect((await connectionRow(connectionId))?.state).toBe("active");
      expect(telegram.calls).toEqual([]);
      expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);
    });
  });

  describe("after commit, our webhook and only ours", () => {
    it("asks getWebhookInfo, then deleteWebhook dropping what is queued — and only once the disconnect has committed", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      // Queued for the bot and not yet delivered: on its way to an archive that is about to be deleted.
      telegram.post(bot.id, aMessage(OPS, "Still in flight."));
      expect(telegram.pending(bot.id)).toHaveLength(1);
      telegram.resetCalls();

      // The fake holds `deleteWebhook` when it arrives, so the database can be read at that moment.
      const held = telegram.holdNext("deleteWebhook");
      const disconnecting = disconnect(fixture, connectionId);
      await held.reached;
      expect((await connectionRow(connectionId))?.state).toBe("disconnected");
      expect(await ownedBy(connectionId)).toEqual(NONE);
      held.release();
      const response = await disconnecting;

      expect(response.status).toBe(200);
      expect(telegram.calls.map((call) => [call.method, call.botId])).toEqual([
        ["getWebhookInfo", bot.id],
        ["deleteWebhook", bot.id],
      ]);
      expect(telegram.callsTo("deleteWebhook")[0]?.params).toEqual({ drop_pending_updates: true });
      expect(telegram.webhook(bot.id).url).toBe("");
      expect(telegram.pending(bot.id)).toEqual([]);
    });

    it("leaves another service's webhook alone, and an empty one", async () => {
      for (const elsewhere of [
        (bot: FakeBot) => telegram.takeWebhook(bot.id, FOREIGN_WEBHOOK),
        (bot: FakeBot) => telegram.clearWebhook(bot.id),
      ]) {
        const fixture = await enrol();
        const bot = aBot();
        const connectionId = await connect(fixture, bot);
        elsewhere(bot);
        const url = telegram.webhook(bot.id).url;
        telegram.resetCalls();

        await disconnectAnswered(fixture, connectionId);

        expect(telegram.calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
        expect(telegram.webhook(bot.id).url).toBe(url);
        expect(await ownedBy(connectionId)).toEqual(NONE);
      }
    });
  });

  describe("Telegram cannot make a disconnect fail", () => {
    /** Each way the after-commit calls can go wrong, set up on a connected bot. */
    const failures: readonly (readonly [string, (bot: FakeBot) => void])[] = [
      ["a revoked token (401)", (bot) => void telegram.revoke(bot.id)],
      ["a 5xx on getWebhookInfo", () => telegram.htmlError(502, "getWebhookInfo")],
      ["a 5xx on deleteWebhook", () => telegram.failNext({ status: 500, method: "deleteWebhook" })],
      ["a dropped socket", () => telegram.dropConnection("deleteWebhook")],
    ];

    for (const [what, fail] of failures) {
      it(`answers the documented disconnect over ${what}, with one warning and every row gone`, async () => {
        const fixture = await enrol();
        const bot = aBot();
        const connectionId = await connect(fixture, bot);
        const token = bot.token;
        fail(bot);

        const { logs } = await logsDuring(() => disconnectAnswered(fixture, connectionId));

        expect(warningsAbout(logs, connectionId)).toHaveLength(1);
        expect(logs).not.toContain(token);
        expect(await ownedBy(connectionId)).toEqual(NONE);
      });
    }

    it("gives up on a stalled getWebhookInfo at the ten-second deadline for both calls, and still answers", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const held = telegram.holdNext("getWebhookInfo");
      try {
        const started = Date.now();
        const { logs } = await logsDuring(() => disconnectAnswered(fixture, connectionId));
        expect(Date.now() - started).toBeLessThan(20_000);
        expect(warningsAbout(logs, connectionId)).toHaveLength(1);
        expect(logs).not.toContain(bot.token);
      } finally {
        held.release();
      }
      expect(telegram.callsTo("deleteWebhook")).toEqual([]);
    }, 40_000);

    it("answers 404 to the old secret once the Connection is gone, even while Telegram still delivers to us", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const oldSecret = secretOf(bot);
      // Our deleteWebhook fails, so Telegram keeps delivering here with the old secret.
      telegram.failNext({ status: 500, method: "deleteWebhook" });
      await logsDuring(() => disconnectAnswered(fixture, connectionId));
      expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);

      telegram.post(bot.id, aMessage(OPS, "Nobody is listening."));
      expect(await telegram.deliverPending(bot.id)).toEqual([404]);
      expect(telegram.pending(bot.id)).toHaveLength(1);
      expect(await deliverWith(oldSecret, aMessage(OPS, "Retried by hand."))).toBe(404);
      expect(await ownedBy(connectionId)).toEqual(NONE);
    });
  });

  describe("racing the disconnect", () => {
    it("a delivery that took the Connection first commits, and the purge then deletes what it stored", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, aMessage(OPS, "First."));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);

      // The next delivery takes the Connection for share, then waits on the group the test holds.
      await withLock(sql`select id from telegram_groups where connection_id = ${connectionId} for update`, async (blocker) => {
        telegram.post(bot.id, aMessage(OPS, "Second, in flight."));
        const delivering = telegram.deliverPending(bot.id);
        const delivery = await blockedBy([blocker.pid]);
        // The disconnect's for-update lock on the Connection waits behind the delivery's for-share one.
        const disconnecting = disconnect(fixture, connectionId);
        await blockedBy([delivery], [blocker.pid, delivery]);

        await blocker.release();

        expect(await delivering).toEqual([200]);
        expect((await disconnecting).status).toBe(200);
      });
      expect(await ownedBy(connectionId)).toEqual(NONE);
    }, 30_000);

    it("a delivery that arrives while the disconnect holds the Connection never commits after the purge", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);

      // The disconnect takes the Connection for update, then waits on the bot row the test holds.
      await withLock(sql`select id from telegram_bots where connection_id = ${connectionId} for update`, async (blocker) => {
        const disconnecting = disconnect(fixture, connectionId);
        const disconnectPid = await blockedBy([blocker.pid]);
        telegram.post(bot.id, aMessage(OPS, "Too late."));
        const delivering = telegram.deliverPending(bot.id);
        await blockedBy([disconnectPid], [blocker.pid, disconnectPid]);

        await blocker.release();

        expect((await disconnecting).status).toBe(200);
        expect(await delivering).toEqual([404]);
      });
      expect(await ownedBy(connectionId)).toEqual(NONE);
    }, 30_000);

    it("a disconnect during provider registration wins and guarded cleanup uses the candidate credential", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      // The old token dies in @BotFather, and with it the webhook; the replacement registers it again on
      // the new token as its last statement, while the disconnect waits for its lock.
      const fresh = telegram.revoke(bot.id);

      telegram.resetCalls();
      const held = telegram.holdNext("setWebhook");
      const replacing = asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: fresh });
      await held.reached;
      const disconnecting = disconnect(fixture, connectionId);
      try {
        await vi.waitFor(async () => expect((await schema.query<{state: string}>("select state from connections where id=$1", [connectionId])).rows[0]?.state).toBe("disconnected"), {timeout: 10_000});
      } finally { held.release(); }
      expect((await replacing).status).toBe(409);
      expect((await disconnecting).status).toBe(200);

      // Registration cleanup uses the candidate token; the revoked old token cannot undo it.
      expect(telegram.calls.filter((call) => call.method !== "getMe").map((call) => [call.method, call.botId])).toEqual([
        ["getWebhookInfo", bot.id],
        ["setWebhook", bot.id],
        ["getWebhookInfo", bot.id],
        ["deleteWebhook", bot.id],
      ]);
      expect(telegram.webhook(bot.id).url).toBe("");
      expect(telegram.callsTo("deleteWebhook").at(-1)?.params.drop_pending_updates).toBe(true);
      expect(await ownedBy(connectionId)).toEqual(NONE);
    }, 30_000);

    it("a definite rejected replacement still cleans an explicit concurrent disconnect before releasing authority", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      telegram.post(bot.id, aMessage(OPS, "Prior owner data must not reach the next owner."));
      telegram.resetCalls();
      const held = telegram.holdNext("setWebhook");
      telegram.failNext({status: 400, description: "Bad Request", method: "setWebhook"});
      const replacing = asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, {token: bot.token});
      await held.reached;
      try {
        expect((await disconnect(fixture, connectionId)).status).toBe(200);
      } finally {held.release();}
      expect((await replacing).status).toBe(503);
      expect(telegram.webhook(bot.id).url).toBe("");
      expect(telegram.pending(bot.id)).toEqual([]);
      expect(telegram.callsTo("deleteWebhook").at(-1)?.params.drop_pending_updates).toBe(true);
      expect((await schema.query("select id from push_registration_attempts where connection_id=$1", [connectionId])).rows).toEqual([]);
      expect(await ownedBy(connectionId)).toEqual(NONE);
      const laterOwner = await enrol();
      await connect(laterOwner, bot);
      const secret = telegram.webhook(bot.id).secretToken;
      telegram.resetCalls();
      await api.app.get(ConnectService).recoverPushRegistrations(new Date(Date.now() + 180_001), 20);
      expect(telegram.callsTo("deleteWebhook")).toEqual([]);
      expect(telegram.webhook(bot.id).secretToken).toBe(secret);
      expect(telegram.pending(bot.id)).toEqual([]);
    }, 30_000);

    it("a token replacement whose disconnect committed while its key was being checked is refused, and revives nothing", async () => {
      // The page offers *Replace the key* and *Remove* side
      // by side; the probe is held at Telegram, and the disconnect lands in between.
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const probe = telegram.holdNext("getWebhookInfo");
      const replacing = asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: bot.token });
      try {
        await probe.reached;
        await disconnectAnswered(fixture, connectionId);
      } finally {
        probe.release();
      }
      telegram.resetCalls();

      const response = await replacing;

      expect(response.status).toBe(409);
      expect(((await response.json()) as { details?: { reason?: string } }).details?.reason).toBe("invalid_transition");
      // Still ended: no state moved, no credential put back, no endpoint row, no store, no provider write.
      expect((await connectionRow(connectionId))?.state).toBe("disconnected");
      expect(await ownedBy(connectionId)).toEqual(NONE);
      expect(telegram.callsTo("setWebhook")).toEqual([]);
      // And the bot is still free, where the half-revived row would have held it.
      const again = await connect(fixture, bot);
      expect((await connectionRow(again))?.state).toBe("active");
    }, 30_000);
  });

  describe("a server with no public origin", () => {
    it("asks Telegram nothing after the commit, because nothing there can be ours", async () => {
      // The route cannot reach this: a server that does not know its origin refuses every Dashboard
      // write at the origin check [`platform/http/csrf.ts`]. So a second boot on the same schema, with
      // no PUBLIC_ORIGIN, drives the same service the route calls, as the Owner's own scope.
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const originless = await bootApi({ schema: schema.name, googleUrl: google.url, env: { PUBLIC_ORIGIN: undefined } });
      try {
        originless.app.get(SourceRegistry).register({ ...defineTelegramSource(telegram.endpoints), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined });
        telegram.resetCalls();

        const answer = await originless.app.get(ConnectService).disconnect(fixture.scope, connectionId);

        expect(answer.providerGrantRemains).toBe(true);
        expect(answer.providerPermissionsUrl).toBe(BOTFATHER);
        expect(telegram.calls).toEqual([]);
        expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);
        expect(await ownedBy(connectionId)).toEqual(NONE);
      } finally {
        await originless.close();
      }
    }, 60_000);
  });

  describe("everything else about a disconnect is unchanged", () => {
    it("makes no provider call for a Source that is not push, and opens no session", async () => {
      const fixture = await enrol();
      provider.pastedTokens.set("paste-not-push-1", { status: 200, account: "acct-not-push", owner: "u-1", name: "Acme" });
      const connected = await pasteToken(fixture, "paste-not-push-1", PASTED_TOKEN_SOURCE_TYPE);
      expect(connected.status).toBe(201);
      const connectionId = connectWithTokenResponseSchema.parse(await connected.json()).connection_id;
      const sessions = vi.spyOn(api.app.get(SourceRuntime), "openSession");
      telegram.resetCalls();

      const response = await disconnect(fixture, connectionId);

      expect(response.status).toBe(200);
      expect(((await response.json()) as { provider_permissions_url: string | null }).provider_permissions_url).toBeNull();
      expect(sessions).not.toHaveBeenCalled();
      expect(telegram.calls).toEqual([]);
      expect((await connectionRow(connectionId))?.state).toBe("disconnected");
    });

    it("frees the bot at once: it connects again in this Vault, and then in another", async () => {
      const first = await enrol();
      const second = await enrol();
      const bot = aBot();

      const once = await connect(first, bot);
      await disconnectAnswered(first, once);

      const again = await connect(first, bot);
      expect(again).not.toBe(once);
      expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);
      await disconnectAnswered(first, again);

      const elsewhere = await connect(second, bot);
      expect((await connectionRow(elsewhere))?.state).toBe("active");
      expect(await ownedBy(elsewhere)).toMatchObject({ telegram_bots: 1, push_endpoints: 1, credentials: 1 });
    });

    it("deletes the pairing with the bot row: the paired account and a live link go, and the bot connects again unpaired", async () => {
      // The code's hash and the sealed paired account are columns of the bot
      // row (spec contradiction C9), so the purge that deletes the row deletes both — no list to extend.
      const fixture = await enrol();
      const bot = aBot();
      const once = await connect(fixture, bot);
      const pairing = (connectionId: string) => `/api/dashboard/connections/${connectionId}/pairing`;
      const linkCode = async (connectionId: string): Promise<string> => {
        const response = await asBrowser(fixture, "POST", pairing(connectionId));
        expect(response.status).toBe(201);
        return /\?start=([A-Za-z0-9_-]{32})$/.exec(((await response.json()) as { link: string }).link)?.[1] ?? "";
      };
      const privateStart = (code: string, messageId: number): Record<string, unknown> => ({
        message: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: PRIYA.id, type: "private", first_name: PRIYA.first_name },
          from: PRIYA,
          text: `/start ${code}`,
        },
      });

      // Paired, and a second link minted and left live.
      telegram.post(bot.id, privateStart(await linkCode(once), 9001));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const live = await linkCode(once);
      const { rows: before } = await schema.query<{ paired: boolean; live: boolean }>(
        `select paired_account_encrypted is not null as paired, pairing_code_sha256 is not null as live
           from telegram_bots where connection_id = $1`,
        [once],
      );
      expect(before).toEqual([{ paired: true, live: true }]);

      await disconnectAnswered(fixture, once);
      expect(await ownedBy(once)).toEqual(NONE);
      expect((await asBrowser(fixture, "GET", pairing(once))).status).toBe(404);

      // Connected again: nobody is linked, and the link that was live at the disconnect works for nothing.
      const again = await connect(fixture, bot);
      const read = await asBrowser(fixture, "GET", pairing(again));
      expect(((await read.json()) as { paired_account: unknown }).paired_account).toBeNull();
      telegram.resetCalls();
      telegram.post(bot.id, privateStart(live, 9002));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(telegram.calls.map((call) => [call.via, call.params.text])).toEqual([
        [
          "webhook-response",
          "This link didn't work — it may have expired or already been used. Open a new one on the bot's page in Moat8. This bot works only for its owner.",
        ],
      ]);
      const reread = await asBrowser(fixture, "GET", pairing(again));
      expect(((await reread.json()) as { paired_account: unknown }).paired_account).toBeNull();
    });
  });
});
