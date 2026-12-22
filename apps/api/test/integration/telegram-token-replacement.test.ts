import { createHash } from "node:crypto";
import { TELEGRAM_WEBHOOK_PATH, connectWithTokenResponseSchema, webhookTakeoverDetailsSchema } from "@moat8/contract";
import { sql } from "drizzle-orm";
import { HousekeepingService } from "../../src/modules/housekeeping/housekeeping.service.js";
import { PENDING_PUSH_REGISTRATIONS } from "../../src/modules/housekeeping/housekeeping.jobs.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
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
 * **Replacing a bot's token keeps the archive**.
 *
 * The real server on the real Postgres, Redis and MinIO with an HTTPS public origin; the Telegram plugin
 * registered against `support/fake-telegram.ts` under a test source type; the refresh consumer in
 * process. The test acts only as the Owner's browser (the Dashboard API), as Telegram (the fake — its
 * answers, its revocation, its deliveries) and as a Device (pulse, Manifest). **Read the fake's header
 * before reading a green run as evidence about Telegram.**
 *
 * The promise under test: a new token pasted on the bot's page — from *reconnect needed* or from
 * `active` — keeps the Connection, its config, paths, Manifest rows, every stored message, the data key
 * and the read cursor, and points Telegram at us again with a **fresh** secret, as the last statement
 * of the one transaction. Every refusal writes nothing and sets nothing at Telegram. `setWebhook` resets Telegram's backoff and the next retry carries the
 * **new** secret, so the old one is `404` from the commit on, with no grace.
 *
 * ⚠ Until tickets 27, 29 and 30 land, every group is collected ungated.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const OUR_WEBHOOK = `${TEST_PUBLIC_ORIGIN}${TELEGRAM_WEBHOOK_PATH}`;
const FOREIGN_WEBHOOK = "https://hooks.example.net/telegram/another-service";
const SECRET_HEADER = "x-telegram-bot-api-secret-token";
const ALLOWED_UPDATES = ["message", "edited_message", "my_chat_member", "chat_member"];

/** The spec's words for the one notice [Further Notes, *Refusals and notices*], written out here. */
const PRIVACY_NOTICE = {
  key: "privacy_mode_on",
  title: "The bot sees only commands in your groups",
  body:
    "Privacy mode is on for this bot. In @BotFather send /setprivacy, choose the bot and pick Disable, then remove the " +
    "bot from each group and add it again. Until then Moat8 receives only commands and replies to the bot.",
};

/** Synthetic people and a synthetic group. */
const PRIYA = { id: 5_550_000_001, is_bot: false, first_name: "Priya", last_name: "Raman", username: "priya_r" };
const OPS = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" } as const;
const OPS_KEY = "1001234567890";

let nextMessageId = 6_000;
/** A group message on a given day, so a test can tell which day file a message lands in. */
function aMessage(day: string, text: string): Record<string, unknown> {
  nextMessageId += 1;
  return {
    message: {
      message_id: nextMessageId,
      date: Math.floor(Date.parse(`${day}T08:15:03Z`) / 1000),
      chat: OPS,
      from: PRIYA,
      text,
    },
  };
}

const dayFile = (bot: FakeBot, day: string): string => {
  const [year, month] = day.split("-");
  return `telegram/${bot.username}__${bot.id}/Northwind Ops__${OPS_KEY}/days/${year}/${month}/${OPS_KEY}_${day}.md`;
};

interface ManifestLine {
  readonly id?: string;
  readonly path: string;
  readonly content_hash: string;
  readonly version?: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly manifest_version: string;
}

/** What a replacement must leave exactly as it found it: the archive and everything it hangs off. */
interface Archive {
  readonly connection: {
    readonly state: string;
    readonly cursor: string | null;
    readonly config: unknown;
    readonly provider_account_id: string | null;
  };
  readonly dataKey: string;
  readonly bots: number;
  readonly groups: number;
  readonly messages: number;
  readonly manifestRows: readonly string[];
}

describeIntegration("Telegram: replacing a bot's token keeps the archive", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    api.app
      .get(SourceRegistry)
      .register({ ...defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN), sourceType: TELEGRAM_UNDER_TEST, instructions: undefined });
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
      identity: { sub: `telegram-replace-${seq}-${newUuidV7()}`, email: `telegram-replace-${seq}@example.com` },
    });
  };

  /** A fresh bot for one test, so no two tests share a server-wide uniqueness key or a queue. */
  let nextBotId = 7_000_000_900;
  const aBot = (flags: { readonly canReadAllGroupMessages?: boolean } = {}): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_swap_${nextBotId}_bot`, ...flags });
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

  const connect = async (fixture: TestAccountFixture, bot: FakeBot): Promise<string> => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    // This file's subject is not the owner gate: its groups are collected with nothing to wait for.
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
    return connectionId;
  };

  /** The bot's page's *Replace the key* — the route the web client calls, with the key and nothing else. */
  const replace = (
    fixture: TestAccountFixture,
    connectionId: string,
    token: string,
    extra: Record<string, unknown> = {},
  ): Promise<Response> => asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token, ...extra });

  const reasonOf = async (response: Response): Promise<unknown> =>
    ((await response.json()) as { details?: { reason?: unknown } }).details?.reason;

  const disconnect = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    const response = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);
    expect(response.status).toBe(200);
  };

  /** The webhook secret Telegram now holds for the bot — the fake keeps it on purpose. */
  const secretOf = (bot: FakeBot): string => {
    const secret = telegram.webhook(bot.id).secretToken;
    if (secret === undefined) throw new Error(`bot ${bot.id} has no webhook secret`);
    return secret;
  };

  const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

  /** The one delivery row's stored hash for the Connection, or `undefined` when it has none. */
  const endpointHash = async (connectionId: string): Promise<string | undefined> =>
    (
      await schema.query<{ secret_sha256: string }>("select secret_sha256 from push_endpoints where connection_id = $1", [
        connectionId,
      ])
    ).rows[0]?.secret_sha256;

  /** The sealed Credential's bytes, as stored: equal bytes mean the Credential was not touched. */
  const sealedCredential = async (connectionId: string): Promise<string | undefined> =>
    (
      await schema.query<{ sealed: string }>(
        "select encode(secret_encrypted, 'hex') as sealed from credentials where connection_id = $1",
        [connectionId],
      )
    ).rows[0]?.sealed;

  /** One delivery straight to the webhook with a given secret, as Telegram would retry it. */
  const deliverWith = async (secret: string, update: Record<string, unknown>): Promise<number> => {
    const response = await fetch(`${api.baseUrl}${TELEGRAM_WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [SECRET_HEADER]: secret },
      body: JSON.stringify({ update_id: 992_000_000 + nextMessageId, ...update }),
    });
    await response.arrayBuffer();
    return response.status;
  };

  it.each(["lost", "malformed"] as const)("keeps the old credential and receipt secret after a %s response and admits only same-episode candidate receipt", async (fault) => {
    const fixture = await enrol(), bot = aBot();
    const connectionId = await connect(fixture, bot);
    const originalSecret = secretOf(bot), originalCredential = await sealedCredential(connectionId);
    if (fault === "lost") telegram.loseWebhookResponse("setWebhook");
    else telegram.malformWebhookResponse("setWebhook");
    expect((await replace(fixture, connectionId, bot.token)).status).toBe(503);
    const candidate = secretOf(bot);
    expect(candidate).not.toBe(originalSecret);
    expect(await sealedCredential(connectionId)).toBe(originalCredential);
    expect(await endpointHash(connectionId)).toBe(sha256(originalSecret));
    expect(await deliverWith(candidate, aMessage("2026-03-05", "Candidate receipt while recovery waits."))).toBe(200);
    expect(await deliverWith(originalSecret, aMessage("2026-03-05", "Old receipt while recovery waits."))).toBe(200);
    telegram.failNext({status: 401, method: "setWebhook"});
    await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001));
    expect((await schema.query("select id from push_registration_attempts")).rows).toHaveLength(1);
    expect(await deliverWith(candidate, aMessage("2026-03-05", "A rejected retry cannot disprove the earlier write."))).toBe(200);
    await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 180_001));
    expect(secretOf(bot)).toBe(candidate);
    expect(await endpointHash(connectionId)).toBe(sha256(candidate));
    expect(await deliverWith(originalSecret, aMessage("2026-03-05", "Retired old secret."))).toBe(404);
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
  });

  it("refuses a candidate secret from an older episode and never unregisters the later owner during cleanup", async () => {
    const fixture = await enrol(), bot = aBot();
    const connectionId = await connect(fixture, bot);
    telegram.loseWebhookResponse("setWebhook");
    expect((await replace(fixture, connectionId, bot.token)).status).toBe(503);
    const candidate = secretOf(bot), later = "A".repeat(43);
    await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [connectionId]);
    await schema.query("update push_endpoints set secret_sha256=$1 where connection_id=$2", [sha256(later), connectionId]);
    telegram.takeWebhook(bot.id, OUR_WEBHOOK, later);
    telegram.resetCalls();
    expect(await deliverWith(candidate, aMessage("2026-03-05", "Stale candidate must not enter the later archive."))).toBe(404);
    expect(await deliverWith(later, aMessage("2026-03-05", "Later owner still receives."))).toBe(200);
    await api.app.get(HousekeepingService).run(PENDING_PUSH_REGISTRATIONS, new Date(Date.now() + 60_001));
    expect(telegram.callsTo("setWebhook")).toEqual([]);
    expect(telegram.callsTo("deleteWebhook")).toEqual([]);
    expect(secretOf(bot)).toBe(later);
    expect((await schema.query("select id from push_registration_attempts")).rows).toEqual([]);
  });

  const storedMessages = async (connectionId: string): Promise<number> =>
    Number(
      (
        await schema.query<{ n: string }>("select count(*)::text as n from telegram_messages where connection_id = $1", [
          connectionId,
        ])
      ).rows[0]?.n ?? "0",
    );

  const connectionRow = async (connectionId: string) => {
    const { rows } = await schema.query<{
      state: string;
      cursor: string | null;
      config: unknown;
      provider_account_id: string | null;
      notices: string[];
    }>("select state, cursor, config, provider_account_id, notices from connections where id = $1", [connectionId]);
    if (!rows[0]) throw new Error(`no connection ${connectionId}`);
    return rows[0];
  };

  /** Everything a replacement keeps, read as the rows that hold it. */
  const archiveOf = async (connectionId: string): Promise<Archive> => {
    const { state, cursor, config, provider_account_id } = await connectionRow(connectionId);
    const count = async (table: string): Promise<number> =>
      Number(
        (await schema.query<{ n: string }>(`select count(*)::text as n from ${table} where connection_id = $1`, [connectionId]))
          .rows[0]?.n ?? "0",
      );
    const { rows: keys } = await schema.query<{ key: string }>(
      "select encode(data_key_encrypted, 'hex') as key from telegram_bots where connection_id = $1",
      [connectionId],
    );
    const { rows: manifest } = await schema.query<{ row: string }>(
      `select id || ' ' || path || ' ' || coalesce(content_hash, '-') || ' ' || updated_at::text as row
         from manifest_files where connection_id = $1 order by path`,
      [connectionId],
    );
    return {
      connection: { state, cursor, config, provider_account_id },
      dataKey: keys[0]?.key ?? "",
      bots: await count("telegram_bots"),
      groups: await count("telegram_groups"),
      messages: await count("telegram_messages"),
      manifestRows: manifest.map((line) => line.row),
    };
  };

  /**
   * **Every row a replacement writes, as text** — the Connection, the Credential, the push-endpoint row
   * and the bot row, each as `row_to_json`, keyed by table. A table with no row is absent.
   */
  const rowsTheReplacementWrites = async (connectionId: string): Promise<Record<string, string>> => {
    const { rows } = await schema.query<{ source: string; text: string }>(
      `select 'connections' as source, row_to_json(k)::text as text from connections k where k.id = $1
       union all select 'credentials', row_to_json(c)::text from credentials c where c.connection_id = $1
       union all select 'push_endpoints', row_to_json(p)::text from push_endpoints p where p.connection_id = $1
       union all select 'telegram_bots', row_to_json(b)::text from telegram_bots b where b.connection_id = $1`,
      [connectionId],
    );
    return Object.fromEntries(rows.map((row) => [row.source, row.text]));
  };

  /**
   * **A row lock the test holds**, in a transaction of its own, until `release` — the disconnect file's
   * helper. Answers the backend's pid, which `blockedBy` looks for.
   */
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
   * Waits for a backend, other than `known`, that is waiting on a lock one of `holders` holds — found by
   * pid through `pg_blocking_pids`, never by query text, because other files share the cluster.
   */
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

  /** What the bot's page shows as notices — the Connection view, the one wire that carries them. */
  const noticesOnThePage = async (fixture: TestAccountFixture, connectionId: string): Promise<unknown[]> => {
    const view = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`);
    expect(view.status).toBe(200);
    return ((await view.json()) as { notices: unknown[] }).notices;
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  /**
   * **One more complete refresh job, past Telegram's five-minute floor**, by moving the last attempt's
   * stamps back — `telegram-read-health.test.ts`'s argument. Waiting for the queues to settle
   * (`support/queue.ts`) is waiting for the whole job, whether this Connection's read landed or failed.
   */
  const readOnce = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
    // ⚠ Arranged: this file's supergroups are no converted groups — their migration waits are over.
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
    await readsSettled(api.queuePrefix);
  };

  /** A connected bot with one message stored and rendered, so there is an archive and a cursor to keep. */
  const connectedWithAnArchive = async (
    fixture: TestAccountFixture,
    bot: FakeBot,
  ): Promise<{ readonly connectionId: string; readonly archive: Archive }> => {
    const connectionId = await connect(fixture, bot);
    telegram.post(bot.id, aMessage("2026-03-04", "Morning, the runbook is up."));
    expect(await telegram.deliverPending(bot.id)).toEqual([200]);
    await readOnce(fixture, connectionId);
    const archive = await archiveOf(connectionId);
    expect(archive.connection.state).toBe("active");
    expect(archive.connection.cursor).toMatch(/^tgc1:/);
    expect(archive.manifestRows.some((row) => row.includes(dayFile(bot, "2026-03-04")))).toBe(true);
    return { connectionId, archive };
  };

  describe("the same bot, from active", () => {
    it("swaps the Credential and the secret, keeps every row, the data key and the cursor, and the old secret is 404 at once", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const { connectionId, archive } = await connectedWithAnArchive(fixture, bot);
      const oldSecret = secretOf(bot);
      const oldCredential = await sealedCredential(connectionId);
      telegram.resetCalls();

      // `/revoke` in @BotFather, while the Connection is still `active` (no read has noticed yet): the
      // old token is 401 everywhere and Telegram removed the webhook.
      const fresh = telegram.revoke(bot.id);
      const response = await replace(fixture, connectionId, fresh);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ connection_id: connectionId });
      // The probe's two reads, then the one write — last — on the new token, at our same URL.
      expect(telegram.calls.map((call) => [call.method, call.botId])).toEqual([
        ["getMe", bot.id],
        ["getWebhookInfo", bot.id],
        ["setWebhook", bot.id],
      ]);
      const params = telegram.callsTo("setWebhook")[0]?.params ?? {};
      expect(params.url).toBe(OUR_WEBHOOK);
      expect(params.allowed_updates).toEqual(ALLOWED_UPDATES);
      expect(params.drop_pending_updates).toBe(false);
      expect("max_connections" in params).toBe(false);
      const newSecret = String(params.secret_token);
      expect(newSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(newSecret).not.toBe(oldSecret);

      // The Credential and the hash are new; only the hash of the new secret is kept.
      expect(await sealedCredential(connectionId)).not.toBe(oldCredential);
      expect(await endpointHash(connectionId)).toBe(sha256(newSecret));
      // Everything the archive is, untouched: the Connection's config, account and cursor, the bot row
      // and its data key, every group and message, and every Manifest row's id, path, hash and stamp.
      expect(await archiveOf(connectionId)).toEqual(archive);

      // The old secret matches nothing from the commit on. Telegram's next retry
      // carries the new one). and the new one stores.
      const before = await storedMessages(connectionId);
      expect(await deliverWith(oldSecret, aMessage("2026-03-05", "A retry under the old secret."))).toBe(404);
      telegram.post(bot.id, aMessage("2026-03-05", "Delivered under the new secret."));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(await storedMessages(connectionId)).toBe(before + 1);
    });
  });

  describe("from reconnect needed, after a revoke", () => {
    it("keeps the cursor and the archive, and the first read after the swap renders what was stored meanwhile", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const { connectionId, archive } = await connectedWithAnArchive(fixture, bot);

      // Stored after the last read, on a day no file holds yet — then the token dies in @BotFather and
      // the next read finds it: reconnect needed, nothing rendered, the cursor kept.
      telegram.post(bot.id, aMessage("2026-03-05", "Posted before the revoke."));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      const oldSecret = secretOf(bot);
      const fresh = telegram.revoke(bot.id);
      await readOnce(fixture, connectionId);
      const dead = await connectionRow(connectionId);
      expect(dead.state).toBe("needs_reconnect");
      expect(dead.cursor).toBe(archive.connection.cursor);
      // And while it is dead, whatever still arrives under the secret it had is stored  — a retry Telegram had already queued, say.
      expect(await deliverWith(oldSecret, aMessage("2026-03-05", "Arrived while the token was dead."))).toBe(200);
      expect((await manifestNow(fixture)).items.map((item) => item.path)).not.toContain(dayFile(bot, "2026-03-05"));
      const stored = await archiveOf(connectionId);
      expect(stored.messages).toBe(archive.messages + 2);

      const response = await replace(fixture, connectionId, fresh);

      expect(response.status).toBe(200);
      // `active` again, with everything it had — the unrendered message included — and the cursor where
      // the last good read left it.
      expect(await archiveOf(connectionId)).toEqual({ ...stored, connection: { ...stored.connection, state: "active" } });
      expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);
      // A privacy-off bot's page carries no notice after the paste: the probe re-judged it.
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([]);

      // Telegram delivers under the new secret, and the first read renders both days' news.
      telegram.post(bot.id, aMessage("2026-03-06", "Posted after the new token."));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await readOnce(fixture, connectionId);

      // (The cursor is not compared: the horizon a pass records is cluster-wide, and another file's open
      // transaction may hold it where it was — the files are the promise.)
      expect((await connectionRow(connectionId)).state).toBe("active");
      const paths = (await manifestNow(fixture)).items.map((item) => item.path);
      expect(paths).toEqual(
        expect.arrayContaining([dayFile(bot, "2026-03-04"), dayFile(bot, "2026-03-05"), dayFile(bot, "2026-03-06")]),
      );
    }, 90_000);
  });

  describe("a token for another bot", () => {
    it("is different_account before any takeover question, with nothing written and nothing set at Telegram", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const other = aBot();
      const { connectionId, archive } = await connectedWithAnArchive(fixture, bot);
      const hash = await endpointHash(connectionId);
      const credential = await sealedCredential(connectionId);
      // The other bot's delivery points at another service: a question the replacement must never reach.
      telegram.takeWebhook(other.id, FOREIGN_WEBHOOK);
      telegram.resetCalls();

      const response = await replace(fixture, connectionId, other.token);

      expect(response.status).toBe(409);
      expect(await reasonOf(response)).toBe("different_account");
      // The probe read who the token is and where it delivers; nothing was written there.
      expect(telegram.calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo"]);
      expect(telegram.webhook(other.id).url).toBe(FOREIGN_WEBHOOK);
      expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);
      expect(await archiveOf(connectionId)).toEqual(archive);
      expect(await endpointHash(connectionId)).toBe(hash);
      expect(await sealedCredential(connectionId)).toBe(credential);
    });
  });

  describe("the same token, pasted again", () => {
    it("over an empty webhook: registers again with a fresh secret, and asks nothing", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const oldSecret = secretOf(bot);
      // A poller, or the prototype's disconnect, left delivery nowhere — the read would say reconnect needed.
      telegram.clearWebhook(bot.id);
      telegram.resetCalls();

      const response = await replace(fixture, connectionId, bot.token);

      expect(response.status).toBe(200);
      expect(telegram.calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo", "setWebhook"]);
      const newSecret = secretOf(bot);
      expect(newSecret).not.toBe(oldSecret);
      expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);
      expect(await endpointHash(connectionId)).toBe(sha256(newSecret));
    });

    it("rotates the secret over our own webhook: the old one is 404, the new one stores", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const oldSecret = secretOf(bot);
      // Queued at Telegram and not yet delivered when the Owner presses the button.
      telegram.post(bot.id, aMessage("2026-03-04", "Waiting in Telegram's queue."));

      const response = await replace(fixture, connectionId, bot.token);

      expect(response.status).toBe(200);
      expect(await endpointHash(connectionId)).toBe(sha256(secretOf(bot)));
      // Nothing queued was dropped; Telegram's next attempt carries the new secret and is stored.
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      expect(await storedMessages(connectionId)).toBe(1);
      expect(await deliverWith(oldSecret, aMessage("2026-03-04", "Retried under the old secret."))).toBe(404);
      expect(await storedMessages(connectionId)).toBe(1);
    });

    it("over another service's webhook: asks first with the host alone, then takes it once confirmed", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const hash = await endpointHash(connectionId);
      const credential = await sealedCredential(connectionId);
      telegram.takeWebhook(bot.id, FOREIGN_WEBHOOK);
      telegram.resetCalls();

      const asked = await replace(fixture, connectionId, bot.token);

      expect(asked.status).toBe(409);
      const details = webhookTakeoverDetailsSchema.parse(((await asked.json()) as { details: unknown }).details);
      expect(details.webhook_host).toBe("hooks.example.net");
      expect(details.takeover_warning).toBe(
        "Another service at hooks.example.net receives this account's messages right now. Connecting here takes all " +
          "of them away from it: from now on they come only to Moat8, and that service stops receiving anything.",
      );
      expect(JSON.stringify(details)).not.toContain("/telegram/another-service");
      // Nothing written, nothing set.
      expect(telegram.callsTo("setWebhook")).toEqual([]);
      expect(telegram.webhook(bot.id).url).toBe(FOREIGN_WEBHOOK);
      expect(await endpointHash(connectionId)).toBe(hash);
      expect(await sealedCredential(connectionId)).toBe(credential);
      // `false` is the same as absent.
      expect((await replace(fixture, connectionId, bot.token, { confirm_webhook_takeover: false })).status).toBe(409);

      const confirmed = await replace(fixture, connectionId, bot.token, { confirm_webhook_takeover: true });

      expect(confirmed.status).toBe(200);
      expect(telegram.callsTo("setWebhook")).toHaveLength(1);
      expect(telegram.calls.at(-1)?.method).toBe("setWebhook");
      expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);
      expect(await endpointHash(connectionId)).toBe(sha256(secretOf(bot)));
      // The confirmation is in no row the replacement wrote: the Connection (its config and notices
      // too), the Credential, the push-endpoint row and the bot row.
      const row = await connectionRow(connectionId);
      expect(row.config).toEqual({});
      expect(row.notices).toEqual([]);
      const written = await rowsTheReplacementWrites(connectionId);
      expect(Object.keys(written).sort()).toEqual(["connections", "credentials", "push_endpoints", "telegram_bots"]);
      for (const [table, text] of Object.entries(written)) {
        expect(text, table).not.toMatch(/confirm|takeover/i);
      }
    });
  });

  describe("a replacement whose setWebhook fails", () => {
    for (const [what, fail, status, reason] of [
      ["a 5xx", () => telegram.failNext({ status: 502, method: "setWebhook" }), 503, undefined],
      ["a 401", () => telegram.failNext({ status: 401, description: "Unauthorized", method: "setWebhook" }), 409, "token_rejected"],
    ] as const) {
      it(`answers ${status} over ${what}, leaves the old Credential and hash, and the old token keeps receiving`, async () => {
        const fixture = await enrol();
        const bot = aBot();
        const { connectionId, archive } = await connectedWithAnArchive(fixture, bot);
        const oldSecret = secretOf(bot);
        const hash = await endpointHash(connectionId);
        const credential = await sealedCredential(connectionId);
        telegram.resetCalls();
        fail();

        const { result: response, logs } = await logsDuring(() => replace(fixture, connectionId, bot.token));

        expect(response.status).toBe(status);
        if (reason !== undefined) expect(await reasonOf(response)).toBe(reason);
        expect(logs).not.toContain(bot.token);
        expect(telegram.callsTo("setWebhook")).toHaveLength(1);
        // Rolled back whole: the Credential's sealed bytes, the old hash, the archive and the state.
        expect(await sealedCredential(connectionId)).toBe(credential);
        expect(await endpointHash(connectionId)).toBe(hash);
        expect(await archiveOf(connectionId)).toEqual(archive);
        // Telegram still holds the old registration, and what it delivers there is stored.
        expect(secretOf(bot)).toBe(oldSecret);
        telegram.post(bot.id, aMessage("2026-03-05", "Still arriving under the old secret."));
        expect(await telegram.deliverPending(bot.id)).toEqual([200]);
        expect(await storedMessages(connectionId)).toBe(archive.messages + 1);
      });
    }
  });

  describe("privacy mode, re-judged by the paste", () => {
    it("raises the notice at a replacement when privacy is on, and a replacement with it off clears it", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([]);

      bot.canReadAllGroupMessages = false;
      expect((await replace(fixture, connectionId, bot.token)).status).toBe(200);
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([PRIVACY_NOTICE]);
      expect((await connectionRow(connectionId)).notices).toEqual(["privacy_mode_on"]);

      bot.canReadAllGroupMessages = true;
      expect((await replace(fixture, connectionId, bot.token)).status).toBe(200);
      expect(await noticesOnThePage(fixture, connectionId)).toEqual([]);
    });
  });

  describe("reviving a disconnected Connection", () => {
    it("writes a new push-endpoint row and a new data key, and the bot receives and renders again", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const { connectionId, archive } = await connectedWithAnArchive(fixture, bot);
      await disconnect(fixture, connectionId);
      expect(await endpointHash(connectionId)).toBeUndefined();
      telegram.resetCalls();

      const response = await replace(fixture, connectionId, bot.token);

      expect(response.status).toBe(200);
      expect(telegram.calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo", "setWebhook"]);
      const revived = await archiveOf(connectionId);
      expect(revived.connection).toMatchObject({ state: "active", cursor: null, provider_account_id: String(bot.id) });
      // A new store: one bot row, sealed under a key that is not the dead archive's, and nothing in it.
      expect(revived.bots).toBe(1);
      expect(revived.dataKey).not.toBe("");
      expect(revived.dataKey).not.toBe(archive.dataKey);
      expect(revived.messages).toBe(0);
      expect(revived.manifestRows).toEqual([]);
      expect(await endpointHash(connectionId)).toBe(sha256(secretOf(bot)));

      // The new store starts as a new Connection's does — unpaired, the switch on — so this file turns
      // it off again, as `connect` does: the owner gate is not its subject.
      await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
      telegram.post(bot.id, aMessage("2026-03-07", "The bot is back."));
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      await readOnce(fixture, connectionId);
      expect((await manifestNow(fixture)).items.map((item) => item.path)).toContain(dayFile(bot, "2026-03-07"));
    }, 60_000);

    it("meets connected_in_another_vault when the bot is live elsewhere, and writes nothing", async () => {
      const here = await enrol();
      const elsewhere = await enrol();
      const bot = aBot();
      const connectionId = await connect(here, bot);
      await disconnect(here, connectionId);
      const live = await connect(elsewhere, bot);
      const theirSecret = secretOf(bot);
      telegram.resetCalls();

      const response = await replace(here, connectionId, bot.token);

      expect(response.status).toBe(409);
      expect(await reasonOf(response)).toBe("connected_in_another_vault");
      expect(telegram.callsTo("setWebhook")).toEqual([]);
      expect(secretOf(bot)).toBe(theirSecret);
      const row = await connectionRow(connectionId);
      expect(row.state).toBe("disconnected");
      expect(await archiveOf(connectionId)).toMatchObject({ bots: 0, dataKey: "" });
      expect(await endpointHash(connectionId)).toBeUndefined();
      expect(await sealedCredential(connectionId)).toBeUndefined();
      // The other Vault's Connection is untouched.
      expect((await connectionRow(live)).state).toBe("active");
      expect(await endpointHash(live)).toBe(sha256(theirSecret));
    });

    it("refuses a row that gave up its bot — to the same bot or another — before asking Telegram anything", async () => {
      // The bot was connected again in this Vault, so the dead row's hold was released to the new
      // Connection. Reviving it would bind whatever the pasted token belongs to: another bot's groups
      // under a Connection named for the first.
      const fixture = await enrol();
      const bot = aBot();
      const other = aBot();
      const first = await connect(fixture, bot);
      await disconnect(fixture, first);
      const second = await connect(fixture, bot);
      expect((await connectionRow(first)).provider_account_id).toBeNull();
      telegram.resetCalls();

      for (const token of [other.token, bot.token]) {
        const response = await replace(fixture, first, token);

        expect(response.status).toBe(409);
        expect(await reasonOf(response)).toBe("invalid_transition");
      }
      expect(telegram.calls).toEqual([]);
      expect(await connectionRow(first)).toMatchObject({ state: "disconnected", provider_account_id: null });
      expect(await rowsTheReplacementWrites(first)).toEqual({ connections: expect.any(String) });
      expect((await connectionRow(second)).state).toBe("active");
      expect(telegram.webhook(other.id).url).toBe("");
    });

    it("two revivals of one row at once: one revives it, the other is invalid_transition, never a 500", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await disconnect(fixture, connectionId);
      telegram.resetCalls();

      // Both requests read `disconnected` and pass the probe; the test holds the Connection row, so both
      // transactions queue on it, and whichever goes second finds the row already moved.
      let first: Promise<Response> | undefined;
      let second: Promise<Response> | undefined;
      const blocker = await holdLock(sql`select id from connections where id = ${connectionId} for update`);
      try {
        first = replace(fixture, connectionId, bot.token);
        const one = await blockedBy([blocker.pid]);
        second = replace(fixture, connectionId, bot.token);
        // Queued behind the first, which holds the row's tuple lock while it waits for the test.
        await blockedBy([blocker.pid, one], [blocker.pid, one]);
      } finally {
        await blocker.release();
      }
      const answers = await Promise.all([first, second].map(async (answer) => answer && (await answer)));

      const statuses = answers.map((answer) => answer?.status).sort();
      expect(statuses).toEqual([200, 409]);
      const refused = answers.find((answer) => answer?.status === 409);
      expect(refused && (await reasonOf(refused))).toBe("invalid_transition");
      // Revived once: one registration, one store, and the hash is the one Telegram holds.
      expect(telegram.callsTo("setWebhook")).toHaveLength(1);
      expect((await connectionRow(connectionId)).state).toBe("active");
      expect((await archiveOf(connectionId)).bots).toBe(1);
      expect(await endpointHash(connectionId)).toBe(sha256(secretOf(bot)));
    }, 30_000);
  });
});
