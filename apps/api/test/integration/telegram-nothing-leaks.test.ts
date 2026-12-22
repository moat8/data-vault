import { createHash, randomBytes } from "node:crypto";
import {
  TELEGRAM_WEBHOOK_PATH,
  connectWithTokenResponseSchema,
  createPairingLinkResponseSchema,
  pairingStateResponseSchema,
} from "@moat8/contract";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { type Place, type Secret, describeFindings, everyRedisKey, everyRow, findLeaks } from "../support/leak-scan.js";
import { readsSettled, testRedisUrl } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import {
  type TelegramGroupChat,
  type TelegramPerson,
  botMembership,
  collectEveryGroup,
  migrationPair,
  migrationWaitsOver,
  switchGate,
} from "../support/telegram-gate.js";

/**
 * **The whole Source, end to end, and nothing leaks**.
 *
 * **One captured scenario runs every flow that handles a secret**, on the real server over the real
 * Postgres, Redis and MinIO, with Telegram the in-test fake (`support/fake-telegram.ts` — read its header
 * before reading a green run as evidence about Telegram): connect over another service's webhook; pairing,
 * with a wrong code first; groups decided by the owner gate from the webhook (a `getChatMember` that
 * collects, one that refuses and a `leaveChat`, one that fails and one whose socket drops), and from a
 * read; a store failure Telegram retries; the held-message sweep; a read throttled by Telegram and one
 * whose socket drops; a basic group's migration link; a read that finds the webhook is not ours and the replacement that takes it back; a revoked token noticed by a
 * read and replaced; a disconnect; and a revival of the disconnected Connection by its
 * token.
 *
 * Then it looks for every secret the scenario handled — both bot tokens and their secret halves, every
 * webhook secret and its SHA-256, both pairing codes (the right one and a wrong one) and their hashes,
 * every message text (private ones too), every group title, every person's names, another service's
 * webhook path — in the raw and the common encodings (`support/leak-scan.ts`), in:
 *
 * - **stdout and stderr**, captured for the whole scenario — the operator's log; chat and user ids are
 *   looked for there as well [§15: "no … id in any log line"];
 * - **every column of every row of every table in the schema** — the Connection, the Credential, the
 *   push-endpoint row, every `telegram_*` table, the Manifest, the Vault's stored refresh error — twice:
 *   before the disconnect, while the archive is full, and at the end. Sealed columns are shown as hex, so
 *   a sealed column holding the plaintext is caught by the hex encoding;
 * - **every Redis key under this file's prefix** — BullMQ's jobs with any failed job's reason and stack,
 *   the request budget's buckets, the read-progress keys.
 *
 * ⚠ **Two allowances, each a column named on its secret, each the design** (and neither in the logs, which
 * also hold no chat, user or bot id). the *current* webhook secret's SHA-256 in
 * `push_endpoints.secret_sha256` (the one column that exists to hold it. "Paths hold titles, keys and the bot's
 * username only"). The Delivery Buffer's objects in MinIO are the rendered files, which hold message text
 * and names by design, and are not scanned.
 *
 * **The scan is proven able to fail**: the fake's own log shows both tokens travelled in the path, and a
 * second test plants one leak per surface — logs, a row, a sealed column, Redis — in a different encoding
 * each, and the same scan finds every one.
 */

const TELEGRAM_UNDER_TEST = "telegram_under_test";
const OUR_WEBHOOK = `${TEST_PUBLIC_ORIGIN}${TELEGRAM_WEBHOOK_PATH}`;

/** Synthetic people. Distinctive enough that a chance match in hex or base64 is impossible. */
const OWNER: TelegramPerson = { id: 5_550_040_001, is_bot: false, first_name: "Ottoline", last_name: "Quennell", username: "oquennell_vault" };
const STRANGER: TelegramPerson = { id: 5_550_040_002, is_bot: false, first_name: "Radomir", last_name: "Szczepański", username: "rszcz_ops" };
const MEMBER: TelegramPerson = { id: 5_550_040_003, is_bot: false, first_name: "Anneliese", last_name: "Brøndum", username: "abrondum_ledger" };

/** Synthetic groups: basic groups (a stranger's is checked at once), and the supergroup one becomes. */
const OWNED: TelegramGroupChat = { id: -4_004_040_001, type: "group", title: "Kestrel Ledger Room" };
const OWNED_SUPERGROUP: TelegramGroupChat = { id: -1_004_004_040_001, type: "supergroup", title: "Kestrel Ledger Room" };
const CHECKED: TelegramGroupChat = { id: -4_004_040_002, type: "group", title: "Plover Audit Desk" };
const REFUSED: TelegramGroupChat = { id: -4_004_040_003, type: "group", title: "Gannet Side Channel" };
const RETRIED: TelegramGroupChat = { id: -4_004_040_004, type: "group", title: "Dunlin Retry Bench" };
const EXPIRED: TelegramGroupChat = { id: -4_004_040_005, type: "group", title: "Curlew Holding Pen" };
const GROUPS = [OWNED, OWNED_SUPERGROUP, CHECKED, REFUSED, RETRIED, EXPIRED];

/** Every text a person sends in the scenario — each distinct, so a finding names which. */
const TEXT = {
  owned: "reconcile the 8812 variance before the Friday close",
  ownedEdited: "reconcile the 8812 variance before the Thursday close",
  checked: "the auditors want the vendor ledger by noon",
  refused: "nobody here asked for a bot, did they",
  retried: "held until Telegram answers about the owner",
  expired: "held for three days and then deleted unread",
  retriedByStore: "stored only after the database came back",
  migrated: "first words after the upgrade to a supergroup",
  afterReplacement: "arrived under the second token's webhook",
  afterRevival: "the bot is back after the disconnect",
  privateChatter: "is anybody actually reading this, bot?",
} as const;

/** Another service's webhook: its path and query are its own secrets, and a reason may name the host alone. */
const FOREIGN_PATH_SECRET = "hooks/relay-own-secret-7Qm2Vx";
const FOREIGN_QUERY_SECRET = "relay-key-Zp4Lw9Hc";
const FOREIGN_WEBHOOK = `https://relay.example.net:8443/${FOREIGN_PATH_SECRET}?key=${FOREIGN_QUERY_SECRET}`;

/**
 * Telegram's `date`, now and strictly increasing: the gate reads a group's activity from messages stored
 * around the day they carry, so a scenario about the gate cannot date its messages in the past.
 */
let clock = 0;
const tick = (): number => {
  clock = Math.max(clock + 1, Math.ceil(Date.now() / 1000));
  return clock;
};
const nowIso = (): string => new Date(tick() * 1000).toISOString();
const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();

interface ManifestPage {
  readonly items: readonly { readonly path: string; readonly content_hash: string }[];
}

describeIntegration("Telegram: the whole Source end to end, and nothing leaks", () => {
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

  afterEach(() => telegram.resetCalls());

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `telegram-leaks-${seq}-${newUuidV7()}`, email: `telegram-leaks-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  const reasonOf = async (response: Response): Promise<unknown> =>
    ((await response.json()) as { details?: { reason?: unknown } }).details?.reason;

  let nextMessageId = 40_100;
  const said = (chat: TelegramGroupChat, from: TelegramPerson, text: string): Record<string, unknown> => {
    nextMessageId += 1;
    return { message: { message_id: nextMessageId, date: tick(), chat, from, text } };
  };
  const privately = (from: TelegramPerson, text: string): Record<string, unknown> => {
    nextMessageId += 1;
    return {
      message: {
        message_id: nextMessageId,
        date: tick(),
        chat: { id: from.id, type: "private", first_name: from.first_name },
        from,
        text,
      },
    };
  };

  /** Telegram delivers these updates, in this order; every one is answered as expected (`200` unless told). */
  const deliver = async (bot: FakeBot, ...updates: Record<string, unknown>[]): Promise<void> => {
    for (const update of updates) expect(telegram.post(bot.id, update), JSON.stringify(Object.keys(update))).toBeTypeOf("number");
    expect(await telegram.deliverPending(bot.id)).toEqual(updates.map(() => 200));
  };

  const stateOf = async (connectionId: string) =>
    (
      await schema.query<{ state: string; last_read_outcome: string | null }>(
        "select state, last_read_outcome from connections where id = $1",
        [connectionId],
      )
    ).rows[0];

  const groupOf = async (connectionId: string, chat: TelegramGroupChat) => {
    const { rows } = await schema.query<{
      admission: string;
      admission_reason: string;
      leave_outcome: string | null;
      held_discarded_at: Date | null;
      held: string;
      all: string;
    }>(
      `select g.admission, g.admission_reason, g.leave_outcome, g.held_discarded_at,
              (select count(*) from telegram_messages m where m.group_id = g.id and m.held)::text as held,
              (select count(*) from telegram_messages m where m.group_id = g.id)::text as all
         from telegram_groups g where g.connection_id = $1 and g.file_key = $2`,
      [connectionId, chat.id],
    );
    const row = rows[0];
    if (row === undefined) throw new Error(`no group ${chat.id} in the store`);
    return { ...row, held: Number(row.held), all: Number(row.all) };
  };

  /** The owner gate's calls Telegram received since the last look, as `<method> <chat id>`. */
  let gateCallsSeen = 0;
  const newGateCalls = (): string[] => {
    const gate = telegram.calls.filter((call) => call.via === "http" && (call.method === "getChatMember" || call.method === "leaveChat"));
    const fresh = gate.slice(gateCallsSeen).map((call) => `${call.method} ${String(call.params.chat_id)}`);
    gateCallsSeen = gate.length;
    return fresh;
  };

  /**
   * **One more complete refresh job, past Telegram's five-minute floor**, by moving the last attempt's
   * stamps back — `telegram-read-health.test.ts`'s argument. Waiting for the queues to settle (`support/queue.ts`) is
   * waiting for the whole job, whether this Connection's read landed or failed.
   */
  const readOnce = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
    // ⚠ Arranged: the one supergroup here is a converted group, linked before it spoke; nothing waits.
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    await readsSettled(api.queuePrefix);
  };

  const manifestPaths = async (fixture: TestAccountFixture): Promise<string[]> =>
    ((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items.map((item) => item.path);

  /**
   * **What a Device holds of one group's days**: its day files' paths and hashes on the Manifest, as one
   * string — `undefined` when it has none. (Dated now, the scenario's messages share a day, except across a
   * UTC midnight, which this still compares correctly.)
   */
  const dayHash = async (fixture: TestAccountFixture, chat: TelegramGroupChat): Promise<string | undefined> => {
    const page = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
    const days = page.items
      .filter((item) => item.path.includes(`${chat.title}__${-chat.id}/days/`))
      .map((item) => `${item.path} ${item.content_hash}`)
      .sort();
    return days.length === 0 ? undefined : days.join("\n");
  };

  /** The one webhook-secret hash the Connection's push-endpoint row holds now, or `undefined` with no row. */
  const endpointHash = async (connectionId: string): Promise<string | undefined> =>
    (await schema.query<{ secret_sha256: string }>("select secret_sha256 from push_endpoints where connection_id = $1", [connectionId]))
      .rows[0]?.secret_sha256;

  it(
    "connect, pairing, the gate from the webhook and the read, a throttle, a dropped socket, WebhookNotOurs, a revoke, replacements, the sweep, a migration link, a disconnect and a revival: no secret in the logs, a row or Redis",
    async () => {
      const fixture = await enrol();
      const bot = telegram.addBot({ id: 7_000_040_001, username: "northwind_leakcheck_bot", firstName: "Northwind Leak Check" });
      const firstToken = bot.token;
      let secondToken = "";
      let connectionId = "";
      let pairingCode = "";
      const wrongCode = randomBytes(24).toString("base64url");
      /** Every place checked before the disconnect deletes the archive, so the full store is scanned too. */
      let rowsWhileFull: Place[] = [];
      let hashWhileFull: string | undefined;

      const { logs } = await logsDuring(async () => {
        // ── Connect, over another service's delivery: asked first, then taken ─────────────────────────
        telegram.takeWebhook(bot.id, FOREIGN_WEBHOOK);
        const asked = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
          source_type: TELEGRAM_UNDER_TEST,
          config: {},
          token: firstToken,
        });
        expect(asked.status).toBe(409);
        expect(await reasonOf(asked)).toBe("webhook_in_use_requires_confirmation");
        const connected = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
          source_type: TELEGRAM_UNDER_TEST,
          config: {},
          token: firstToken,
          confirm_webhook_takeover: true,
        });
        expect(connected.status).toBe(201);
        connectionId = connectWithTokenResponseSchema.parse(await connected.json()).connection_id;
        expect(telegram.webhook(bot.id).url).toBe(OUR_WEBHOOK);

        // ── Pairing: a stranger's wrong code and chatter, then the Owner's own link ───────────────────
        const minted = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/pairing`);
        expect(minted.status).toBe(201);
        const code = /\?start=([A-Za-z0-9_-]{32})$/.exec(createPairingLinkResponseSchema.parse(await minted.json()).link)?.[1];
        if (code === undefined) throw new Error("Create link answered no start link");
        pairingCode = code;
        await deliver(bot, privately(STRANGER, `/start ${wrongCode}`), privately(STRANGER, TEXT.privateChatter), privately(OWNER, `/start ${code}`));
        const panel = pairingStateResponseSchema.parse(
          await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/pairing`)).json(),
        );
        expect(panel.paired_account?.username).toBe(OWNER.username);
        expect((await switchGate({ baseUrl: api.baseUrl, fixture, connectionId, on: true })).status).toBe(200);
        // Each private message was answered in the webhook's own response body — Telegram's to execute.
        expect(telegram.calls.filter((call) => call.via === "webhook-response" && call.method === "sendMessage")).toHaveLength(3);
        expect(newGateCalls()).toEqual([]);

        // ── The owner gate from the webhook ─────────────────────────────────────────────────────────
        // The Owner adds the bot: collected with no call.
        await deliver(
          bot,
          botMembership({ chat: OWNED, bot, by: OWNER, date: nowIso() }),
          said(OWNED, MEMBER, TEXT.owned),
        );
        expect(newGateCalls()).toEqual([]);
        // …and a member edits what they said.
        const ownedMessageId = nextMessageId;
        const ownedSentAt = clock;
        await deliver(bot, {
          edited_message: {
            message_id: ownedMessageId,
            date: ownedSentAt,
            edit_date: tick(),
            chat: OWNED,
            from: MEMBER,
            text: TEXT.ownedEdited,
          },
        });
        // A stranger's group the Owner is in: one getChatMember, collected.
        telegram.setMember(CHECKED.id, OWNER.id, { status: "member" });
        await deliver(
          bot,
          botMembership({ chat: CHECKED, bot, by: STRANGER, date: nowIso() }),
          said(CHECKED, STRANGER, TEXT.checked),
        );
        expect(newGateCalls()).toEqual([`getChatMember ${CHECKED.id}`]);
        expect(await groupOf(connectionId, CHECKED)).toMatchObject({ admission: "collecting", all: 1, held: 0 });
        // A stranger's group the Owner is not in: refused, and the bot leaves once; what follows is dropped.
        await deliver(
          bot,
          botMembership({ chat: REFUSED, bot, by: STRANGER, date: nowIso() }),
          said(REFUSED, STRANGER, TEXT.refused),
        );
        expect(newGateCalls()).toEqual([`getChatMember ${REFUSED.id}`, `leaveChat ${REFUSED.id}`]);
        expect(await groupOf(connectionId, REFUSED)).toMatchObject({ admission: "refused", leave_outcome: "left", all: 0 });
        // A check Telegram answers 500: pending, its message held — the read will ask again.
        telegram.failNext({ status: 500, method: "getChatMember" });
        await deliver(
          bot,
          botMembership({ chat: RETRIED, bot, by: STRANGER, date: nowIso() }),
          said(RETRIED, STRANGER, TEXT.retried),
        );
        expect(newGateCalls()).toEqual([`getChatMember ${RETRIED.id}`]);
        expect(await groupOf(connectionId, RETRIED)).toMatchObject({ admission: "pending", admission_reason: "check_failed", held: 1 });
        // A check whose socket drops: pending too, its message held.
        telegram.dropConnection("getChatMember");
        await deliver(
          bot,
          botMembership({ chat: EXPIRED, bot, by: STRANGER, date: nowIso() }),
          said(EXPIRED, STRANGER, TEXT.expired),
        );
        expect(newGateCalls()).toEqual([`getChatMember ${EXPIRED.id}`]);
        expect(await groupOf(connectionId, EXPIRED)).toMatchObject({ admission: "pending", held: 1 });

        // ── The held-message sweep: three days pass for one group's held message ─────────────────────
        // ⚠ Arranged time: that group's held rows were stored 73 hours ago; cron runs the job now.
        await schema.query(
          `update telegram_messages m set created_at = m.created_at - interval '73 hours'
             from telegram_groups g where g.id = m.group_id and g.connection_id = $1 and g.file_key = $2`,
          [connectionId, EXPIRED.id],
        );
        await api.app.get(HousekeepingService).run(EXPIRED_HELD_MESSAGES, new Date());
        expect(await groupOf(connectionId, EXPIRED)).toMatchObject({ all: 0 });
        expect((await groupOf(connectionId, EXPIRED)).held_discarded_at).not.toBeNull();
        expect(await groupOf(connectionId, RETRIED)).toMatchObject({ held: 1 });

        // ── A store failure Telegram retries ─────────────────────────────────────────────────────────
        await schema.query(`
          create function refuse_telegram_messages() returns trigger language plpgsql as $$
          begin raise exception 'the store is down'; end $$`);
        await schema.query(
          "create trigger refuse_telegram_messages before insert on telegram_messages for each row execute function refuse_telegram_messages()",
        );
        try {
          expect(telegram.post(bot.id, said(CHECKED, MEMBER, TEXT.retriedByStore))).toBeTypeOf("number");
          expect(await telegram.deliverPending(bot.id)).toEqual([500]);
        } finally {
          await schema.query("drop trigger if exists refuse_telegram_messages on telegram_messages");
          await schema.query("drop function if exists refuse_telegram_messages()");
        }
        expect(await telegram.deliverPending(bot.id)).toEqual([200]);

        // ── A read, throttled by Telegram once, whose gate pass asks about the pending group ───────────
        // ⚠ Arranged time: the failed check is eleven minutes old, and the group spoke since.
        await schema.query(
          "update telegram_groups set gate_attempt_at = gate_attempt_at - interval '11 minutes' where connection_id = $1 and file_key = $2",
          [connectionId, RETRIED.id],
        );
        telegram.setMember(RETRIED.id, OWNER.id, { status: "member" });
        telegram.throttle({ retryAfter: 1, method: "getWebhookInfo" });
        await readOnce(fixture, connectionId);
        expect(await stateOf(connectionId)).toMatchObject({ state: "active", last_read_outcome: null });
        expect(newGateCalls()).toEqual([`getChatMember ${RETRIED.id}`]);
        expect(await groupOf(connectionId, RETRIED)).toMatchObject({ admission: "collecting", held: 0 });
        const firstPaths = await manifestPaths(fixture);
        expect(firstPaths.some((path) => path.includes(`${RETRIED.title}__`))).toBe(true);
        expect(firstPaths.some((path) => path.includes(`${OWNED.title}__`))).toBe(true);

        const ownedBefore = await dayHash(fixture, OWNED);
        expect(ownedBefore).toBeDefined();

        // ── The basic group becomes a supergroup: the link, then its first words there ────────────────
        const { migrateTo, migrateFrom } = migrationPair({
          old: OWNED,
          supergroup: OWNED_SUPERGROUP,
          by: OWNER,
          date: nowIso(),
          oldMessageId: nextMessageId + 1,
        });
        nextMessageId += 1;
        await deliver(bot, migrateTo, migrateFrom, said(OWNED_SUPERGROUP, MEMBER, TEXT.migrated));
        expect(newGateCalls()).toEqual([]);
        const { rows: chatIds } = await schema.query<{ chat_id: string }>(
          `select c.chat_id::text as chat_id from telegram_chat_ids c join telegram_groups g on g.id = c.group_id
            where g.connection_id = $1 and g.file_key = $2 order by c.chat_id`,
          [connectionId, OWNED.id],
        );
        expect(chatIds.map((row) => Number(row.chat_id))).toEqual([OWNED_SUPERGROUP.id, OWNED.id]);

        // ── A read whose socket drops, then one that lands ─────────────────────────────────────────────
        telegram.dropConnection("getMe");
        await readOnce(fixture, connectionId);
        expect(await stateOf(connectionId)).toMatchObject({ state: "active", last_read_outcome: "fatal" });
        await readOnce(fixture, connectionId);
        expect(await stateOf(connectionId)).toMatchObject({ state: "active", last_read_outcome: null });
        // The supergroup's words landed in the group's own day file, under the old group's folder.
        expect(await dayHash(fixture, OWNED)).not.toBe(ownedBefore);

        // ── Another service takes the delivery: the read finds it is not ours ──────────────────────────
        telegram.takeWebhook(bot.id, FOREIGN_WEBHOOK);
        await readOnce(fixture, connectionId);
        expect(await stateOf(connectionId)).toMatchObject({ state: "needs_reconnect", last_read_outcome: "needsReconnect" });
        // The Owner pastes the same token: asked first, then taken back.
        const replaceAsked = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: firstToken });
        expect(replaceAsked.status).toBe(409);
        const replaced = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, {
          token: firstToken,
          confirm_webhook_takeover: true,
        });
        expect(replaced.status).toBe(200);
        expect((await stateOf(connectionId))?.state).toBe("active");

        // ── /revoke in @BotFather: the read notices, and the new token is pasted ────────────────────────
        secondToken = telegram.revoke(bot.id);
        await readOnce(fixture, connectionId);
        expect(await stateOf(connectionId)).toMatchObject({ state: "needs_reconnect", last_read_outcome: "credentialStale" });
        const checkedBefore = await dayHash(fixture, CHECKED);
        const repaired = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: secondToken });
        expect(repaired.status).toBe(200);
        await deliver(bot, said(CHECKED, MEMBER, TEXT.afterReplacement));
        await readOnce(fixture, connectionId);
        expect(await stateOf(connectionId)).toMatchObject({ state: "active", last_read_outcome: null });
        expect(await dayHash(fixture, CHECKED)).not.toBe(checkedBefore);

        // Every row while the archive is full, before the disconnect deletes it.
        await readsSettled(api.queuePrefix);
        rowsWhileFull = await everyRow(schema);
        hashWhileFull = await endpointHash(connectionId);

        // ── Disconnect: the archive and our delivery go ──────────────────────────────────────────────────
        const disconnected = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/disconnect`);
        expect(disconnected.status).toBe(200);
        expect(await manifestPaths(fixture)).toEqual([]);
        expect(telegram.calls.slice(-2).map((call) => call.method)).toEqual(["getWebhookInfo", "deleteWebhook"]);
        expect((await stateOf(connectionId))?.state).toBe("disconnected");

        // ── Revival: the token pasted on the disconnected Connection's page ──────────────────────────────
        const revived = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: secondToken });
        expect(revived.status).toBe(200);
        expect((await stateOf(connectionId))?.state).toBe("active");
        // A revived store starts unpaired with the switch on; the Owner turns it off to collect every group.
        await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
        await deliver(bot, said(CHECKED, MEMBER, TEXT.afterRevival));
        await readOnce(fixture, connectionId);
        expect(await stateOf(connectionId)).toMatchObject({ state: "active", last_read_outcome: null });
        expect(await dayHash(fixture, CHECKED)).toBeDefined();

        await readsSettled(api.queuePrefix);
      });

      // ── What the scenario did at Telegram: every method on the closed list, and the tokens in the path ──
      const methods = new Set(telegram.calls.map((call) => `${call.via} ${call.method}`));
      for (const method of ["getMe", "getWebhookInfo", "setWebhook", "deleteWebhook", "getChatMember", "leaveChat"]) {
        expect(methods, method).toContain(`http ${method}`);
      }
      expect(methods).toContain("webhook-response sendMessage");
      // ⚠ Not blind: the tokens did travel — in the path, which is the one place they may.
      expect(telegram.sawTokenInPath(firstToken)).toBe(true);
      expect(telegram.sawTokenInPath(secondToken)).toBe(true);

      // ── The capture saw the server's own lines, so its silence below is not blindness ──────────────────
      expect(logs).toContain(`connection ${connectionId} needs reconnect:`);
      expect(logs).toContain("relay.example.net:8443");
      expect(logs).toContain("ended throttled");
      expect(logs).toContain("a group's first check failed");
      expect(logs).toContain("a delivery was not stored and is answered 500 for Telegram to retry");

      // ── The secrets ──────────────────────────────────────────────────────────────────────────────────
      const webhookSecrets = telegram.callsTo("setWebhook").map((call) => String(call.params.secret_token));
      expect(webhookSecrets).toHaveLength(4); // connect, the takeover replacement, the revoke's, the revival's
      const hashNow = await endpointHash(connectionId);
      expect(hashWhileFull).toBe(sha256(webhookSecrets[2] ?? "").toString("hex"));
      expect(hashNow).toBe(sha256(webhookSecrets[3] ?? "").toString("hex"));
      /**
       * Every secret the scenario handled. Two are the design's to keep, each in the one column named. any older
       * one's hash is nowhere), and a group's title in a Manifest path.
       */
      const secretsWhile = (currentSecretHash: string | undefined): Secret[] => [
        ...[firstToken, secondToken].flatMap((token, index) => [
          { label: `bot token ${index + 1}`, value: token },
          { label: `bot token ${index + 1}'s secret half`, value: token.slice(token.indexOf(":") + 1) },
        ]),
        ...webhookSecrets.flatMap((secret, index) => {
          const hash = sha256(secret);
          return [
            { label: `webhook secret ${index + 1}`, value: secret },
            {
              label: `webhook secret ${index + 1}'s sha256`,
              value: hash.toString("hex"),
              bytes: hash,
              ...(hash.toString("hex") === currentSecretHash ? { allowedIn: ["push_endpoints.secret_sha256"] } : {}),
            },
          ];
        }),
        ...[
          ["the pairing code", pairingCode],
          ["a wrong pairing code", wrongCode],
        ].flatMap(([label = "", code = ""]) => [
          { label, value: code },
          { label: `${label}'s sha256`, value: sha256(code).toString("hex"), bytes: sha256(code) },
        ]),
        ...Object.entries(TEXT).map(([name, value]) => ({ label: `message text ${name}`, value })),
        ...[...new Set(GROUPS.map((group) => group.title))].map((title) => ({
          label: `group title ${title}`,
          value: title,
          allowedIn: ["manifest_files.path"],
        })),
        ...[OWNER, STRANGER, MEMBER].flatMap((person) =>
          [person.first_name, person.last_name, person.username].flatMap((name) => (name === undefined ? [] : [{ label: `name ${name}`, value: name }])),
        ),
        { label: "another service's webhook path", value: FOREIGN_PATH_SECRET },
        { label: "another service's webhook key", value: FOREIGN_QUERY_SECRET },
      ];
      /** Ids are looked for in the logs only: rows hold them by design (chat ids, the bot's id). */
      const ids: Secret[] = [
        ...GROUPS.flatMap((group) => [
          { label: `chat id ${group.id}`, value: String(group.id) },
          { label: `file key ${-group.id}`, value: String(-group.id) },
        ]),
        ...[OWNER, STRANGER, MEMBER].map((person) => ({ label: `user id ${person.id}`, value: String(person.id) })),
        { label: "the bot's id", value: String(bot.id) },
      ];

      // ── stdout and stderr: no secret and no id, and neither of the design's two allowances ──────────────
      const inLogs = findLeaks([{ where: "stdout/stderr", text: logs }], [...secretsWhile(undefined), ...ids]);
      expect(inLogs, describeFindings(inLogs)).toEqual([]);

      // ── Every row, while full and at the end; every Redis key ────────────────────────────────────────
      const whileFull = findLeaks(rowsWhileFull, secretsWhile(hashWhileFull));
      expect(whileFull, describeFindings(whileFull)).toEqual([]);
      const atTheEnd = findLeaks([...(await everyRow(schema)), ...(await everyRedisKey(api.queuePrefix))], secretsWhile(hashNow));
      expect(atTheEnd, describeFindings(atTheEnd)).toEqual([]);
      // The scan read the tables it is about: each held rows when it looked.
      const tablesWhileFull = new Set(rowsWhileFull.map((place) => place.where.split(".")[0]));
      for (const table of ["connections", "credentials", "push_endpoints", "telegram_bots", "telegram_groups", "telegram_chat_ids", "telegram_messages", "manifest_files", "vaults"]) {
        expect(tablesWhileFull, table).toContain(table);
      }
    },
    240_000,
  );

  it("the scan is not blind: one leak planted per surface, each in another encoding, is found where it was planted", async () => {
    const fixture = await enrol();
    const bot = telegram.addBot({ id: 7_000_040_002, username: "northwind_planted_bot" });
    const connected = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TELEGRAM_UNDER_TEST,
      config: {},
      token: bot.token,
    });
    expect(connected.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await connected.json()).connection_id;
    const secretHalf = bot.token.slice(bot.token.indexOf(":") + 1);
    const name = "Szczepański";
    const text = "planted: reconcile the 8812 variance";
    const secrets: Secret[] = [
      { label: "the token", value: bot.token },
      { label: "the secret half", value: secretHalf },
      { label: "a name", value: name },
      { label: "a text", value: text },
    ];

    // The throwaway run: a line that logs the token; a column that keeps it base64'd one byte into a longer
    // blob; a sealed column that holds the secret half as its bytes; a jsonb value with a name; and Redis keys
    // with a URL-encoded text and a text base64url'd two bytes into a blob.
    const { logs } = await logsDuring(async () => {
      process.stdout.write(`a careless line: ${bot.token}\n`);
    });
    await schema.query("update connections set account_label = $2 where id = $1", [connectionId, `bot ${Buffer.concat([Buffer.from([0xa7]), Buffer.from(bot.token), Buffer.from([0x5c])]).toString("base64")}`]);
    await schema.query("update telegram_bots set data_key_encrypted = $2 where connection_id = $1", [connectionId, Buffer.from(`\x01${secretHalf}`)]);
    await schema.query("update connections set config = $2 where id = $1", [connectionId, JSON.stringify({ note: name })]);
    const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
    try {
      await redis.set(`${api.queuePrefix}:planted`, `said=${encodeURIComponent(text)}`, "EX", 60);
      await redis.set(
        `${api.queuePrefix}:planted-blob`,
        Buffer.concat([Buffer.from([0x01, 0x02]), Buffer.from(name), Buffer.from([0x7f])]).toString("base64url"),
        "EX",
        60,
      );
      const found = findLeaks([{ where: "stdout/stderr", text: logs }, ...(await everyRow(schema)), ...(await everyRedisKey(api.queuePrefix))], secrets);
      const summary = found.map((finding) => `${finding.secret} | ${finding.encoding} | ${finding.where}`);
      expect(summary).toEqual(
        expect.arrayContaining([
          "the token | raw | stdout/stderr",
          "the secret half | raw | stdout/stderr",
          "the token | base64 of its utf-8 (offset 1) | connections.account_label",
          "the secret half | hex | telegram_bots.data_key_encrypted",
          "a name | raw | connections.config",
          `a text | URL-encoded | redis ${api.queuePrefix}:planted`,
          // (This name's base64 has no `+` or `/`, so its base64url is the same text, reported once.)
          `a name | base64 of its utf-8 (offset 2) | redis ${api.queuePrefix}:planted-blob`,
        ]),
      );
      // An allowance is a place, not a pass: the same name allowed in the config column is still found
      // everywhere else it was planted.
      const allowedThere = findLeaks([...(await everyRow(schema)), ...(await everyRedisKey(api.queuePrefix))], [
        { label: "a name", value: name, allowedIn: ["connections.config"] },
      ]);
      expect([...new Set(allowedThere.map((finding) => finding.where))]).toEqual([`redis ${api.queuePrefix}:planted-blob`]);
    } finally {
      await redis.del(`${api.queuePrefix}:planted`, `${api.queuePrefix}:planted-blob`);
      redis.disconnect();
    }
  });
});
