import { decodeTelegramCursor } from "../../src/modules/ingestion/sources/telegram/attachment-read.js";
import { createHash } from "node:crypto";
import { connectWithTokenResponseSchema, prepareResponseSchema, type PrepareResponseWire } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AddressableExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { TelegramConfig } from "../../src/modules/ingestion/sources/telegram/config.js";
import { type TelegramRaw, defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeBot, type FakeTelegram, startFakeTelegram } from "../support/fake-telegram.js";
import { prepareJobsFor, readsSettled } from "../support/queue.js";
import { FORUM, aMessage, inTopic, topicCreation } from "../support/telegram-day.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { collectEveryGroup, migrationWaitsOver } from "../support/telegram-gate.js";

/**
 * **A day swept from the Delivery Buffer is rendered again from the store**.
 *
 * The prototype's worst open defect, pinned: there, a Source that pushes skipped unchanged objects
 * before the exporter, so once the 24-hour purge took a file's bytes nothing ever wrote them again, and
 * a Device got a permanent `410` for it — 176 000 of them in 21 hours on one Vault. Here the pass skips
 * unchanged days too, and **prepare** is what makes a swept one again: the Device's miss is `queued`,
 * the preparation job's addressed read renders the day from our own store with **no call to Telegram**,
 * and the Manifest finds the row already right.
 *
 * Driven only from outside the server, as the day-files file is: the test is the Owner's browser,
 * Telegram (the fake's deliveries), and a Device (pulse, Manifest, download, prepare); the Buffer's
 * retention is the real sweep. Each scenario uses a bot of its own, so no two share a queue or a key.
 *
 * ⚠ Until tickets 27, 29 and 30 land, every group is collected ungated — so *no unheld row* is still
 * *no row*.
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

/** Synthetic people. */
const TOMAS = { id: 5_550_000_002, is_bot: false, first_name: "Tomás", last_name: "Ibarra" };
const PRIYA = { id: 5_550_000_001, is_bot: false, first_name: "Priya", last_name: "Raman", username: "priya_r" };

/** A supergroup and its key: the chat id without its minus sign. */
const OPS = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" } as const;
const OPS_KEY = "1001234567890";

/** The swept day, and another. */
const DAY = "2026-03-04";
const LATER_DAY = "2026-03-06";

const groupMessage = (messageId: number, iso: string, from: Readonly<Record<string, unknown>>, text: string) => ({
  message: { message_id: messageId, date: Date.parse(iso) / 1000, chat: OPS, from, text },
});

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `done` until it holds; the failure says what never happened, as of the last poll. */
async function until(done: () => Promise<boolean>, what: () => string): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`${what()} never happened`);
    await wait(150);
  }
}

describeIntegration("Telegram: a day swept from the Buffer is rendered again from the store", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let telegram: FakeTelegram;
  let api: TestApi;

  /**
   * **A latch between prepare's read of the store and its landing** — the one interleaving no door can
   * time. The next `fetchObject` renders from the store as it is, then waits for `release()` before
   * handing the Entity back; `reached` settles once it has read. Everything else passes through.
   */
  let fetchLatch: { readonly arrived: () => void; readonly released: Promise<void> } | undefined;
  const holdNextFetch = (): { readonly reached: Promise<void>; release(): void } => {
    let arrived = (): void => undefined;
    let release = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchLatch = { arrived, released };
    return { reached, release };
  };
  const latched = (
    extractor: AddressableExtractor<TelegramConfig, TelegramRaw>,
  ): AddressableExtractor<TelegramConfig, TelegramRaw> => ({
    ...extractor,
    fetchObject: async (session, context, ref) => {
      const entity = await extractor.fetchObject(session, context, ref);
      const latch = fetchLatch;
      fetchLatch = undefined;
      if (latch !== undefined) {
        latch.arrived();
        await latch.released;
      }
      return entity;
    },
  });

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    // With this server's public origin, so a read's health pair knows the webhook the connect set.
    const real = defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN);
    Object.assign(api.app.get(SourceRegistry).require(TELEGRAM_UNDER_TEST), {
      ...real,
      sourceType: TELEGRAM_UNDER_TEST,
      // Narrowed as the day-files file narrows it: `SourcePlugin`'s extractor is the union of every shape.
      extractor: latched(real.extractor as AddressableExtractor<TelegramConfig, TelegramRaw>),
    } as SourcePlugin);
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    // The worker's consumer, in process: it runs both the pulse's refresh job and the preparation job.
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
      identity: { sub: `telegram-swept-${seq}-${newUuidV7()}`, email: `telegram-swept-${seq}@example.com` },
    });
  };

  let nextBotId = 7_000_000_600;
  const aBot = (): FakeBot => {
    nextBotId += 1;
    return telegram.addBot({ id: nextBotId, username: `northwind_archive_${nextBotId}_bot` });
  };

  const browserHeaders = (fixture: TestAccountFixture): Record<string, string> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
      "content-type": "application/json",
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    return headers;
  };

  const connect = async (fixture: TestAccountFixture, bot: FakeBot): Promise<string> => {
    const response = await fetch(`${api.baseUrl}/api/dashboard/connections/token`, {
      method: "POST",
      headers: browserHeaders(fixture),
      body: JSON.stringify({ source_type: TELEGRAM_UNDER_TEST, config: {}, token: bot.token }),
    });
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    // This file's subject is not the owner gate: its groups are collected with nothing to wait for.
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture, connectionId });
    return connectionId;
  };

  /** Telegram delivers these messages to the webhook, and each is stored. */
  const deliver = async (bot: FakeBot, ...updates: ReturnType<typeof groupMessage>[]): Promise<void> => {
    for (const update of updates) telegram.post(bot.id, update);
    expect(await telegram.deliverPending(bot.id)).toEqual(updates.map(() => 200));
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    // ⚠ Arranged: this file's supergroups are no converted groups — their migration waits are over.
    await migrationWaitsOver(schema, fixture.scope.vaultId);
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const lineOf = (page: ManifestPage, path: string): ManifestLine | undefined =>
    page.items.find((item) => item.path === path);

  const dayPath = (bot: FakeBot, date: string): string =>
    `telegram/${bot.username}__${bot.id}/Northwind Ops__${OPS_KEY}/days/${date.slice(0, 4)}/${date.slice(5, 7)}/${OPS_KEY}_${date}.md`;

  const readmePath = (bot: FakeBot): string => `telegram/${bot.username}__${bot.id}/README__${bot.id}.md`;

  /** What a Device's download of one path answers: the status, and the bytes on a `200`. */
  const download = async (fixture: TestAccountFixture, path: string): Promise<{ status: number; bytes: Buffer }> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  };

  /** `POST /api/device/prepare` — the Device reporting what its downloads missed. */
  const prepare = async (fixture: TestAccountFixture, ...paths: string[]): Promise<PrepareResponseWire> => {
    const response = await fixture.client.post("/api/device/prepare", { paths });
    expect(response.status).toBe(200);
    return prepareResponseSchema.parse(await response.json());
  };

  /**
   * **Waits until the Vault's preparation jobs have finished** — a completed job leaves the queue. A job
   * that threw (rather than landing a failed read, which `prepareUnit` catches) fails the test at once,
   * with its own reason, instead of waiting out the deadline.
   */
  const preparationsDone = (fixture: TestAccountFixture): Promise<void> =>
    until(
      async () => {
        const jobs = (await prepareJobsFor(api.queuePrefix, fixture.scope.vaultId)).filter(
          (job) => job.data?.kind === "preparation",
        );
        const thrown = jobs.find((job) => job.failedReason);
        if (thrown) throw new Error(`the preparation job threw: ${thrown.failedReason}`);
        return jobs.length === 0;
      },
      () => "the preparation job finishing",
    );

  /**
   * **The Device, retrying its download until the bytes are back** — then until the job has finished.
   * The job stores the bytes *before* its reconcile, so a `200` can come before the Manifest and the
   * read stamps are final; without the second wait, a bump or a stamp at the job's end would slip past
   * the caller's checks.
   */
  const downloadOncePrepared = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    let last = await download(fixture, path);
    await until(
      async () => {
        last = await download(fixture, path);
        return last.status === 200;
      },
      () => `a 200 for ${path} (last status ${last.status})`,
    );
    await preparationsDone(fixture);
    return last.bytes;
  };

  const buffered = (fixture: TestAccountFixture, contentHash: string): Promise<boolean> =>
    api.app.get(DeliveryBufferService).available(fixture.scope, contentHash);

  /**
   * **The Buffer's retention takes one object**, through the real sweep: its window closed in the past,
   * then the sweep deletes the bytes and the row. The count is not asserted — the sweep is server-wide
   * and another file's expired objects may go in the same run — only that this object is gone.
   */
  const sweep = async (fixture: TestAccountFixture, contentHash: string): Promise<void> => {
    await schema.query(
      "update buffer_objects set expires_at = now() - interval '1 day' where vault_id = $1 and content_hash = $2",
      [fixture.scope.vaultId, contentHash],
    );
    await api.app.get(DeliveryBufferService).sweep(new Date());
    expect(await buffered(fixture, contentHash)).toBe(false);
  };

  interface ConnectionStamps {
    readonly cursor: string | null;
    readonly last_read_at: Date | null;
    readonly last_read_failed_at: Date | null;
    readonly state: string;
  }

  const connectionRow = async (connectionId: string): Promise<ConnectionStamps> => {
    const { rows } = await schema.query<ConnectionStamps>(
      "select cursor, last_read_at, last_read_failed_at, state from connections where id = $1",
      [connectionId],
    );
    if (!rows[0]) throw new Error(`no connection ${connectionId}`);
    return rows[0];
  };

  /**
   * Waits until the last refresh job has written its stamps: a Manifest poll returns at the reconcile's
   * commit, before the job writes `last_read_at` (the day-files file's `settled`, for the same reason).
   */
  const settled = async (connectionId: string): Promise<void> => {
    await readsSettled(api.queuePrefix);
    await until(async () => (await connectionRow(connectionId)).last_read_at !== null, () => "the refresh job writing its stamps");
  };

  /** One more complete pass, past the five-minute floor — by moving the last attempt's stamps back. */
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
    await settled(connectionId);
  };

  /**
   * **The first pass: every day renders, and the Vault is warm for prepare.** Answers the Manifest
   * once it holds `path`.
   */
  const firstPass = async (fixture: TestAccountFixture, connectionId: string, path: string): Promise<ManifestPage> => {
    await pulse(fixture);
    await until(async () => lineOf(await manifestNow(fixture), path) !== undefined, () => `the Manifest holding ${path}`);
    await settled(connectionId);
    return manifestNow(fixture);
  };

  /**
   * ⚠ **Until the stored cursor has passed every row of the day**, reading again. The horizon a pass
   * records is the oldest transaction running anywhere in the cluster, so while another test file holds
   * one open the cursor can sit below this day's rows — and a later pass renders the day again, which
   * would put its bytes back in the Buffer. A quiet cluster needs no
   * extra pass. A busy one — the whole suite, or another checkout's suite on the same Postgres — can
   * hold the horizon for a minute and more, which is no fault of the product, so this answers whether
   * the cursor got there within twenty seconds rather than failing.
   */
  const passedByTheCursor = async (fixture: TestAccountFixture, connectionId: string, date: string): Promise<boolean> => {
    const behind = async (): Promise<boolean> => {
      const { rows } = await schema.query<{ behind: boolean }>(
        `select coalesce(max(m.changed_xid), 0) < coalesce($3::bigint, 0) as behind
           from connections c left join telegram_messages m on m.connection_id = c.id and m.day = $2::date
          where c.id = $1 group by c.cursor`,
        [connectionId, date, decodeTelegramCursor((await connectionRow(connectionId)).cursor ?? undefined).since ?? "0"],
      );
      return rows[0]?.behind === true;
    };
    const deadline = Date.now() + 20_000;
    while (!(await behind())) {
      if (Date.now() > deadline) return false;
      await wait(250);
      await readAgain(fixture, connectionId);
    }
    return true;
  };

  describe("a swept day", () => {
    it("⚠⚠ comes back from prepare byte for byte, with no Telegram call, one availability wake and no read stamp", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(
        bot,
        groupMessage(3301, `${DAY}T08:15:03Z`, TOMAS, "Morning, the runbook is up."),
        groupMessage(3302, `${DAY}T08:17:45Z`, PRIYA, "Thanks, on it."),
      );
      const path = dayPath(bot, DAY);
      await firstPass(fixture, connectionId, path);
      const dayIsBehindTheCursor = await passedByTheCursor(fixture, connectionId, DAY);

      const rendered = await manifestNow(fixture);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the day was never rendered");
      const { status, bytes: original } = await download(fixture, path);
      expect(status).toBe(200);
      expect(sha256(original)).toBe(line.content_hash);

      await sweep(fixture, line.content_hash);
      // The Device's download misses: a retry-later, never a permanent refusal.
      expect((await download(fixture, path)).status).toBe(503);

      // ⚠⚠ **The mechanism of the prototype's P0: a pass does not bring it back.** The day did not
      // change, so the pass has nothing to render for it, and the Buffer stays empty.
      await readAgain(fixture, connectionId);
      if (dayIsBehindTheCursor) {
        expect(await buffered(fixture, line.content_hash)).toBe(false);
      } else {
        // ⚠ Another transaction held the cluster-wide horizon below the day's rows, so this pass was
        // entitled to render the day again  — byte-identical, so nothing moved — and may have
        // put its bytes back. Out once more, so that what repairs it below is prepare and nothing else.
        await sweep(fixture, line.content_hash);
      }
      const afterPass = await manifestNow(fixture);
      expect(lineOf(afterPass, path)).toEqual(line);

      // Telegram is down for good from here: a repair that made any call would fail.
      telegram.failEveryCall(500);
      const callsBefore = telegram.calls.length;
      const stampsBefore = await connectionRow(connectionId);

      const report = await prepare(fixture, path);
      expect(report.results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);

      const repaired = await downloadOncePrepared(fixture, path);
      // Byte for byte what the pass rendered, so the same hash the Manifest already holds…
      expect(repaired.equals(original)).toBe(true);
      // Membership/hash stay intact; restored availability records one bounded Device wake.
      const afterPrepare = await manifestNow(fixture);
      expect(BigInt(afterPrepare.manifest_version)).toBe(BigInt(afterPass.manifest_version) + 1n);
      expect(lineOf(afterPrepare, path)).toEqual(line);
      expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "available" })]);
      expect((await manifestNow(fixture)).manifest_version).toBe(afterPrepare.manifest_version);

      // No call to Telegram — the store is the whole corpus — and no read stamp: a repair is not a pass.
      expect(telegram.calls.slice(callsBefore)).toEqual([]);
      const stampsAfter = await connectionRow(connectionId);
      expect(stampsAfter.last_read_at).toEqual(stampsBefore.last_read_at);
      expect(stampsAfter.last_read_failed_at).toEqual(stampsBefore.last_read_failed_at);
      expect(stampsAfter.cursor).toBe(stampsBefore.cursor);
    }, 120_000);

    /**
     * ⚠⚠ **A prepare never replaces a newer pass's render**. A preparation job and a pulse's refresh job for one Vault
     * run side by side. Prepare reads the swept day; an edit lands and a pass renders it and records a
     * cursor past it; then prepare lands. Had it written its older bytes, the edit would be gone from
     * every Device until the day changed again — the next pass's change set no longer lists it.
     */
    it("⚠⚠ never lets a prepare's older render replace the newer one a pass landed meanwhile", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const original = groupMessage(3451, `${DAY}T09:30:00Z`, TOMAS, "deploy at 5");
      await deliver(bot, original);
      const path = dayPath(bot, DAY);
      const rendered = await firstPass(fixture, connectionId, path);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the day was never rendered");
      await sweep(fixture, line.content_hash);

      // Prepare reads the day as it is now, and is held before it lands.
      const held = holdNextFetch();
      expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);
      await held.reached;

      // Meanwhile the message is edited, and a pass renders the edit.
      telegram.post(bot.id, {
        edited_message: { ...original.message, text: "deploy at 6", edit_date: Date.parse(`${DAY}T09:45:00Z`) / 1000 },
      });
      expect(await telegram.deliverPending(bot.id)).toEqual([200]);
      // Waited for by what the Device will see — the day's line with the edit's hash — rather than by
      // one pass: whatever the cluster's horizon does, the edit is in the next change set, and this
      // holds only once a pass has landed it.
      await readAgain(fixture, connectionId);
      await until(
        async () => lineOf(await manifestNow(fixture), path)?.content_hash !== line.content_hash,
        () => "a pass landing the edited day",
      );
      const afterPass = await manifestNow(fixture);
      const newer = lineOf(afterPass, path);

      held.release();
      await preparationsDone(fixture);

      // The pass's render stands: the same line, no bump, and the Device downloads the edit.
      const afterPrepare = await manifestNow(fixture);
      expect(lineOf(afterPrepare, path)).toEqual(newer);
      expect(afterPrepare.manifest_version).toBe(afterPass.manifest_version);
      const { status, bytes } = await download(fixture, path);
      expect(status).toBe(200);
      expect(bytes.toString("utf8")).toContain("deploy at 6");
    }, 120_000);

    it("renders as it is now when the day gained a message since: the hash moves and the version bumps once", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(bot, groupMessage(3401, `${DAY}T09:00:00Z`, TOMAS, "the first word"));
      const path = dayPath(bot, DAY);
      const rendered = await firstPass(fixture, connectionId, path);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the day was never rendered");

      // A new message on the same day, not yet rendered: the floor holds the next pass.
      await deliver(bot, groupMessage(3402, `${DAY}T21:00:00Z`, PRIYA, "a word after the pass"));
      await sweep(fixture, line.content_hash);
      telegram.failEveryCall(500);
      const callsBefore = telegram.calls.length;

      expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);
      const repaired = (await downloadOncePrepared(fixture, path)).toString("utf8");
      expect(repaired).toContain("the first word");
      expect(repaired).toContain("a word after the pass");

      const afterPrepare = await manifestNow(fixture);
      expect(lineOf(afterPrepare, path)?.content_hash).toBe(sha256(Buffer.from(repaired, "utf8")));
      expect(lineOf(afterPrepare, path)?.content_hash).not.toBe(line.content_hash);
      expect(BigInt(afterPrepare.manifest_version)).toBe(BigInt(rendered.manifest_version) + 1n);
      expect(telegram.calls.slice(callsBefore)).toEqual([]);

      // The next pass renders the same bytes, and bumps nothing.
      telegram.resetCalls();
      await readAgain(fixture, connectionId);
      const afterPass = await manifestNow(fixture);
      expect(afterPass.manifest_version).toBe(afterPrepare.manifest_version);
      expect(lineOf(afterPass, path)).toEqual(lineOf(afterPrepare, path));
    }, 120_000);

    it("renders a row that will not open as a marked entry, with one warning — never gone", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(
        bot,
        groupMessage(3501, `${DAY}T10:00:00Z`, TOMAS, "this one opens"),
        groupMessage(3502, `${DAY}T10:05:00Z`, PRIYA, "this one is damaged at rest"),
      );
      const path = dayPath(bot, DAY);
      const rendered = await firstPass(fixture, connectionId, path);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the day was never rendered");

      // One sealed row damaged where it lies: its last byte is the authentication tag's.
      await schema.query(
        `update telegram_messages
            set document_encrypted = set_byte(document_encrypted, length(document_encrypted) - 1,
                                              (get_byte(document_encrypted, length(document_encrypted) - 1) + 1) % 256)
          where connection_id = $1 and message_id = 3502`,
        [connectionId],
      );
      await sweep(fixture, line.content_hash);

      const { result: repaired, logs } = await logsDuring(async () => {
        expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);
        return (await downloadOncePrepared(fixture, path)).toString("utf8");
      });

      expect(repaired).toContain("msg: 3501\n\nthis one opens\n");
      expect(repaired).toContain(
        ["## 10:05:00Z  (sender not rendered)", "msg: 3502", "", "[not rendered: could not be opened]", ""].join("\n"),
      );
      expect(repaired).not.toContain("damaged at rest");
      // One warning for the repair, with the count — not one per unopened row, and not a second one.
      expect(logs).toContain(`connection ${connectionId}: 1 stored message(s) could not be opened or rendered`);
      expect(logs.split("could not be opened or rendered")).toHaveLength(2);
      const afterPrepare = await manifestNow(fixture);
      expect(lineOf(afterPrepare, path)?.content_hash).toBe(sha256(Buffer.from(repaired, "utf8")));
      expect(BigInt(afterPrepare.manifest_version)).toBe(BigInt(rendered.manifest_version) + 1n);
    }, 120_000);

    it("answers queued, never gone, while the token is dead, and prepare repairs the day once the token is pasted", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(bot, groupMessage(3601, `${DAY}T11:00:00Z`, TOMAS, "before the token died"));
      const path = dayPath(bot, DAY);
      const rendered = await firstPass(fixture, connectionId, path);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the day was never rendered");
      const { bytes: original } = await download(fixture, path);
      const secret = telegram.webhook(bot.id).secretToken;

      // Revoked in @BotFather: the old token answers 401 everywhere, and Telegram removes the webhook.
      // The next read's health pair meets the 401 and puts the Connection in reconnect needed.
      telegram.revoke(bot.id);
      await readAgain(fixture, connectionId);
      await until(
        async () => (await connectionRow(connectionId)).state === "needs_reconnect",
        () => "the read putting the Connection in reconnect needed",
      );

      // Whatever Telegram still delivers under the secret it had is stored meanwhile.
      const late = await fetch(`${api.baseUrl}/api/telegram/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret ?? "" },
        body: JSON.stringify({
          update_id: 1,
          ...groupMessage(3602, `${LATER_DAY}T09:00:00Z`, PRIYA, "while the token was dead"),
        }),
      });
      expect(late.status).toBe(200);
      const { rows: stored } = await schema.query(
        "select 1 from telegram_messages where connection_id = $1 and message_id = 3602",
        [connectionId],
      );
      expect(stored).toHaveLength(1);
      await sweep(fixture, line.content_hash);

      // Every miss is `queued`, never `gone` — `gone` would have the Device delete its copy — and the job
      // renders nothing, however often the Device asks.
      for (let miss = 0; miss < 2; miss += 1) {
        expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);
        await preparationsDone(fixture);
        expect(await buffered(fixture, line.content_hash)).toBe(false);
      }
      const whileDead = await manifestNow(fixture);
      expect(lineOf(whileDead, path)).toEqual(line);
      expect(whileDead.manifest_version).toBe(rendered.manifest_version);

      // The Owner pastes the new token on the bot's page, and the next miss is repaired from the store.
      const pasted = await fetch(`${api.baseUrl}/api/dashboard/connections/${connectionId}/token`, {
        method: "POST",
        headers: browserHeaders(fixture),
        body: JSON.stringify({ token: bot.token }),
      });
      expect(pasted.status).toBe(200);
      expect((await connectionRow(connectionId)).state).toBe("active");

      expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);
      expect((await downloadOncePrepared(fixture, path)).equals(original)).toBe(true);

      // And the first pass after the paste catches up: the replacement registered our webhook again on
      // the new token, so the health pair finds it ours, and the day stored while the token
      // was dead — message 3602 — renders.
      expect(telegram.webhook(bot.id).url).toBe(`${TEST_PUBLIC_ORIGIN}/api/telegram/webhook`);
      await readAgain(fixture, connectionId);
      expect((await connectionRow(connectionId)).state).toBe("active");
      const laterPath = dayPath(bot, LATER_DAY);
      await until(async () => lineOf(await manifestNow(fixture), laterPath) !== undefined, () => `the Manifest holding ${laterPath}`);
      const later = await download(fixture, laterPath);
      expect(later.status).toBe(200);
      expect(later.bytes.toString("utf8")).toContain("msg: 3602\n\nwhile the token was dead\n");
    }, 120_000);

    /**
     * **A forum's days, swept** (map carry-forward 37 ← 33) — General's day is a forum's messages with
     * no topic *and* those marked topic 1, so prepare's read of `<key>:1:<date>` must select both; a topic's day is its own rows.
     */
    it("repairs a swept General day — its messages with no topic included — and a topic's day, byte for byte, with no Telegram call", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      const created = topicCreation(3360, `${DAY}T10:00:00Z`, PRIYA, "Incidents");
      for (const message of [
        aMessage(3350, `${DAY}T09:00:00Z`, { from: TOMAS, text: "General, with no topic." }, FORUM),
        aMessage(3351, `${DAY}T09:05:00Z`, { from: PRIYA, message_thread_id: 1, is_topic_message: true, text: "General, as topic 1." }, FORUM),
        created,
        inTopic(3361, `${DAY}T10:01:00Z`, 3360, created, { from: TOMAS, text: "eu-west is paging." }),
      ]) {
        telegram.post(bot.id, { message });
      }
      expect(await telegram.deliverPending(bot.id)).toEqual([200, 200, 200, 200]);

      const folder = `telegram/${bot.username}__${bot.id}/Northwind Ops__${OPS_KEY}/topics`;
      const general = `${folder}/General__1/days/2026/03/${OPS_KEY}_1_${DAY}.md`;
      const incidents = `${folder}/Incidents__3360/days/2026/03/${OPS_KEY}_3360_${DAY}.md`;
      await firstPass(fixture, connectionId, general);
      await until(async () => lineOf(await manifestNow(fixture), incidents) !== undefined, () => `the Manifest holding ${incidents}`);
      const rendered = await manifestNow(fixture);
      const originals = new Map<string, Buffer>();
      for (const path of [general, incidents]) {
        const line = lineOf(rendered, path);
        if (!line) throw new Error(`${path} was never rendered`);
        const { status, bytes } = await download(fixture, path);
        expect(status).toBe(200);
        originals.set(path, bytes);
        // No pass in between: only prepare can be what repairs it here.
        await sweep(fixture, line.content_hash);
      }
      const generalText = originals.get(general)?.toString("utf8") ?? "";
      expect(generalText).toContain("msg: 3350\n\nGeneral, with no topic.\n");
      expect(generalText).toContain("msg: 3351\n\nGeneral, as topic 1.\n");
      telegram.failEveryCall(500);
      const callsBefore = telegram.calls.length;

      const report = await prepare(fixture, general, incidents);
      expect(report.results.map((result) => result.outcome)).toEqual(["queued", "queued"]);
      for (const path of [general, incidents]) {
        expect((await downloadOncePrepared(fixture, path)).equals(originals.get(path) ?? Buffer.alloc(0)), path).toBe(true);
      }
      const afterPrepare = await manifestNow(fixture);
      expect(BigInt(afterPrepare.manifest_version)).toBe(BigInt(rendered.manifest_version) + 2n);
      for (const path of [general, incidents]) expect(lineOf(afterPrepare, path)).toEqual(lineOf(rendered, path));
      expect(telegram.calls.slice(callsBefore)).toEqual([]);
    }, 120_000);

    it("serves the replacement guide from the durable catalog with no Telegram call", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(bot, groupMessage(3701, `${DAY}T12:00:00Z`, TOMAS, "a group to map"));
      const rendered = await firstPass(fixture, connectionId, dayPath(bot, DAY));
      expect(rendered.items.some((line) => line.kind === "telegramBot")).toBe(false);
      const before = await fixture.client.get("/api/device/instructions");
      expect(before.status).toBe(200);
      const original = await before.json() as { files: { path: string; content: string }[] };
      expect(original.files.find((file) => file.path === "telegram/AGENTS.md")?.content).toContain("Northwind Ops");
      telegram.failEveryCall(500);
      const callsBefore = telegram.calls.length;
      const after = await fixture.client.get("/api/device/instructions");
      expect(after.status).toBe(200);
      expect(await after.json()).toEqual(original);
      expect(telegram.calls.slice(callsBefore)).toEqual([]);
    }, 120_000);
  });

  describe("an address the store cannot answer", () => {
    it("is DayNotInStore, logged by prepare on every miss, and the Device keeps its copy", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(bot, groupMessage(3801, `${DAY}T13:00:00Z`, TOMAS, "rendered, then lost"));
      const path = dayPath(bot, DAY);
      const rendered = await firstPass(fixture, connectionId, path);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the day was never rendered");

      // ⚠ **An invariant broken on purpose**: *no rendered row is deleted except by disconnect*, and the
      // disconnect also takes the Manifest rows. Nothing in the product can do this; the test does it
      // where it lies, to prove the break is loud rather than silent.
      await schema.query("delete from telegram_messages where connection_id = $1 and day = $2::date", [connectionId, DAY]);
      await sweep(fixture, line.content_hash);

      for (let miss = 0; miss < 2; miss += 1) {
        const { logs } = await logsDuring(async () => {
          expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);
          await preparationsDone(fixture);
        });
        expect(logs).toContain(`the Telegram store has no message for telegramDay ${OPS_KEY}:${DAY} [fatal]`);
      }
      // `fatal`, not a skip and not `gone`: the row stays in the Manifest, so the Device keeps its copy.
      const after = await manifestNow(fixture);
      expect(lineOf(after, path)).toEqual(line);
      expect(after.manifest_version).toBe(rendered.manifest_version);
    }, 120_000);

    it("is fatal too for an address that is no Telegram object — another bot's README, a shapeless day id", async () => {
      const fixture = await enrol();
      const bot = aBot();
      const connectionId = await connect(fixture, bot);
      await deliver(bot, groupMessage(3901, `${DAY}T14:00:00Z`, TOMAS, "a day and a README"));
      const path = dayPath(bot, DAY);
      await firstPass(fixture, connectionId, path);
      const rendered = await manifestNow(fixture);

      // ⚠ **Addresses only a bug of ours could write**: every Telegram Manifest row comes from our own
      // renders. The test rewrites two rows' ids where they lie, to prove `fetchObject` refuses what is
      // neither of its two shapes rather than rendering something else in its place.
      const foreign = [
        { path, id: `${OPS_KEY}-${DAY}`, kind: "telegramDay" },
      ];
      for (const { path: foreignPath, id } of foreign) {
        const line = lineOf(rendered, foreignPath);
        if (!line) throw new Error(`${foreignPath} was never rendered`);
        await schema.query("update manifest_files set source_object_id = $1 where connection_id = $2 and path = $3", [
          id,
          connectionId,
          foreignPath,
        ]);
        await sweep(fixture, line.content_hash);
      }

      const { logs } = await logsDuring(async () => {
        const report = await prepare(fixture, ...foreign.map((one) => one.path));
        expect(report.results.map((result) => result.outcome)).toEqual(["queued"]);
        await preparationsDone(fixture);
      });
      for (const { id, kind } of foreign) {
        expect(logs).toContain(`${kind} ${id} is not the address of a Telegram day or README [fatal]`);
      }
      expect((await manifestNow(fixture)).manifest_version).toBe(rendered.manifest_version);
    }, 120_000);
  });
});
