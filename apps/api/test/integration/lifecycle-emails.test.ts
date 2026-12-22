import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AccountPlanService } from "../../src/modules/billing/access.service.js";
import { LIFECYCLE_EMAILS_LOCK, LifecycleEmailsService } from "../../src/modules/housekeeping/lifecycle-emails.service.js";
import type { LoopsService } from "../../src/modules/identity/loops.service.js";
import type { ConfigService } from "../../src/platform/config/config.service.js";
import { trySessionAdvisoryLock } from "../../src/platform/db/database.js";
import type { DatabaseService } from "../../src/platform/db/database.module.js";
import { addVault } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * **The lifecycle chore decides who is owed a setup reminder or a plan email, sends it through Loops
 * once, and records it in `account_email_notices`**. Loops is stood in for; the rows — and
 * the plan `AccountPlanService` reads from them — are real.
 */
describeIntegration("lifecycle emails", () => {
  const schema = useIntegrationSchema();
  const NOW = new Date("2026-10-21T12:00:00Z");
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  const later = (ms: number) => new Date(NOW.getTime() + ms);
  const LIMIT = { limit: 500 };

  /** One answer per call, events and notices alike, in order; the last one repeats. */
  function loops(configured = true, answers: boolean[] = [true], onCall?: (call: number) => Promise<void>) {
    let call = 0;
    const answer = async () => {
      const index = call++;
      await onCall?.(index);
      return answers[Math.min(index, answers.length - 1)]!;
    };
    const event = vi.fn(answer);
    const notice = vi.fn(answer);
    return { service: { isConfigured: configured, event, notice } as unknown as LoopsService, event, notice };
  }

  /**
   * Read when a test runs, not when the suite is collected: the schema exists from `beforeAll` on.
   * The try-lock is the real one, on this file's pool — the lock itself is Postgres's, not a stand-in.
   */
  const database = () =>
    ({
      db: schema.db,
      withSessionTryAdvisoryLock: <T>(key: string, work: () => Promise<T>) => trySessionAdvisoryLock(schema.pool, key, work),
    }) as unknown as DatabaseService;

  /** Billing on, so the plan is read from the rows; enforcement as the test says. */
  function config(enforced: boolean): ConfigService {
    return {
      config: { billingEnabled: true, billingEnforcementEnabled: enforced, billing: { environment: "sandbox" } },
    } as unknown as ConfigService;
  }

  const sweeper = (fake: LoopsService, enforced = false) =>
    new LifecycleEmailsService(database(), fake, new AccountPlanService(database(), config(enforced)), config(enforced));

  interface Account {
    readonly id: string;
    readonly email: string;
    readonly vaultId: string;
  }

  /** An Account with its Vault — a month old and opted in unless the test says otherwise. */
  async function account(fields: { createdAt?: Date; optedOut?: boolean; id?: string } = {}): Promise<Account> {
    const id = fields.id ?? randomUUID();
    const email = `${id}@example.test`;
    const vaultId = randomUUID();
    await schema.query("insert into accounts (id, email, created_at, tips_opted_out_at) values ($1, $2, $3, $4)", [
      id,
      email,
      fields.createdAt ?? ago(30 * DAY),
      fields.optedOut ? ago(30 * DAY) : null,
    ]);
    await schema.query("insert into vaults (id, account_id) values ($1, $2)", [vaultId, id]);
    return { id, email, vaultId };
  }

  /**
   * A connector added (`created_at`) a month ago unless the test says otherwise, and connected then
   * too — unless `connectedAt` says it was re-attached since, as a repair or a revival does.
   */
  async function connector(
    owner: Account,
    fields: { state?: string; createdAt?: Date; connectedAt?: Date | null; paused?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    const state = fields.state ?? "active";
    const createdAt = fields.createdAt ?? ago(30 * DAY);
    await schema.query(
      "insert into connections (id, vault_id, source_type, config, state, created_at, connected_at, tariff_paused) values ($1, $2, 'fixture', '{}', $3, $4, $5, $6)",
      [id, owner.vaultId, state, createdAt, fields.connectedAt === undefined ? createdAt : fields.connectedAt, fields.paused ?? false],
    );
    return id;
  }

  async function connectors(owner: Account, count: number): Promise<void> {
    for (let i = 0; i < count; i++) await connector(owner);
  }

  async function device(owner: Account, fields: { revokedAt?: Date | null } = {}): Promise<void> {
    await schema.query(
      "insert into devices (id, vault_id, name, token_sha256, sources, revoked_at) values ($1, $2, 'laptop', $3, '\"all\"', $4)",
      [randomUUID(), owner.vaultId, randomBytes(32).toString("hex"), fields.revokedAt ?? null],
    );
  }

  /** A manual, indefinite Pro grant — the plan is `pro` from 2020 on, whatever the clock says. */
  async function pro(owner: Account): Promise<string> {
    const id = randomUUID();
    await schema.query(
      "insert into account_subscriptions (id, account_id, starts_at, indefinite, operation_id) values ($1, $2, '2020-01-01T00:00:00Z', true, $3)",
      [id, owner.id, randomUUID()],
    );
    return id;
  }

  async function selection(owner: Account): Promise<void> {
    await schema.query(
      "insert into connection_quota_selections (account_id, fingerprint, applied_fingerprint, selected_ids) values ($1, 'f', 'f', '[]')",
      [owner.id],
    );
  }

  const notices = async (owner: Account) =>
    (
      await schema.query<{ kind: string; sent_at: Date }>(
        "select kind, sent_at from account_email_notices where account_id = $1 order by kind",
        [owner.id],
      )
    ).rows;

  const clear = () => schema.query("delete from accounts");

  const to = (owner: Account) => ({ accountId: owner.id, email: owner.email });

  // ── Setup reminders ───────────────────────────────────────────────────────────────────────────

  it("reminds about a source 10 minutes after signup, once", async () => {
    await clear();
    const due = await account({ createdAt: ago(10 * MINUTE) });
    const early = await account({ createdAt: ago(9 * MINUTE) });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });
    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 0 });

    expect(fake.event.mock.calls).toEqual([["reminder_connect_source", to(due)]]);
    expect(fake.notice).not.toHaveBeenCalled();
    expect(await notices(due)).toEqual([{ kind: "source_reminder", sent_at: NOW }]);
    expect(await notices(early)).toEqual([]);
  });

  it("does not remind an account created 2 days ago", async () => {
    await clear();
    const old = await account({ createdAt: ago(2 * DAY) });
    // The window is (now − 24 h, now − 10 min]: a day to the millisecond is already outside it.
    const dayOld = await account({ createdAt: ago(DAY) });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 0 });

    expect(fake.event).not.toHaveBeenCalled();
    expect(await notices(old)).toEqual([]);
    expect(await notices(dayOld)).toEqual([]);
  });

  it("does not remind when a needs_reconnect connector exists", async () => {
    await clear();
    const broken = await account({ createdAt: ago(HOUR) });
    await connector(broken, { state: "needs_reconnect", createdAt: ago(30 * MINUTE) });
    // A flow that never finished is not a Source, so its Account is still reminded.
    const unfinished = await account({ createdAt: ago(HOUR) });
    await connector(unfinished, { state: "connecting", createdAt: ago(30 * MINUTE), connectedAt: null });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });

    expect(fake.event.mock.calls).toEqual([["reminder_connect_source", to(unfinished)]]);
    expect(await notices(broken)).toEqual([]);
  });

  it("reminds about a device 1 hour after the first connector, once", async () => {
    await clear();
    const due = await account({ createdAt: ago(2 * DAY) });
    await connector(due, { createdAt: ago(HOUR) });
    await connector(due, { createdAt: ago(10 * MINUTE) });
    const early = await account({ createdAt: ago(2 * DAY) });
    await connector(early, { createdAt: ago(59 * MINUTE) });
    // The first counted connector added decides: a week and more since then is too late to remind.
    const stale = await account({ createdAt: ago(30 * DAY) });
    await connector(stale, { createdAt: ago(8 * DAY) });
    await connector(stale, { createdAt: ago(2 * HOUR) });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });
    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 0 });

    expect(fake.event.mock.calls).toEqual([["reminder_add_device", to(due)]]);
    expect(await notices(due)).toEqual([{ kind: "device_reminder", sent_at: NOW }]);
    expect(await notices(early)).toEqual([]);
    expect(await notices(stale)).toEqual([]);
  });

  it("revoked device does not count", async () => {
    await clear();
    const revoked = await account();
    await connector(revoked, { createdAt: ago(2 * HOUR) });
    await device(revoked, { revokedAt: ago(HOUR) });
    const linked = await account();
    await connector(linked, { createdAt: ago(2 * HOUR) });
    await device(linked);
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });

    expect(fake.event.mock.calls).toEqual([["reminder_add_device", to(revoked)]]);
    expect(await notices(linked)).toEqual([]);
  });

  it("a device in one vault silences the device reminder for connections in another", async () => {
    await clear();
    const owner = await account();
    const other = await addVault(schema, owner.id, "Other");
    await device(owner);
    await connector({ ...owner, vaultId: other }, { createdAt: ago(2 * HOUR) });
    const fake = loops();
    await sweeper(fake.service).sweep(NOW, LIMIT);
    expect(fake.event).not.toHaveBeenCalled();
  });

  it("an account without a device in any vault is reminded from its first connection in any vault", async () => {
    await clear();
    const owner = await account();
    const other = await addVault(schema, owner.id, "Other");
    await connector(owner, { createdAt: ago(30 * MINUTE) });
    await connector({ ...owner, vaultId: other }, { createdAt: ago(2 * HOUR) });
    const stale = await account();
    const staleOther = await addVault(schema, stale.id, "Other");
    await connector(stale, { createdAt: ago(2 * HOUR) });
    await connector({ ...stale, vaultId: staleOther }, { createdAt: ago(8 * DAY) });
    const fake = loops();
    await sweeper(fake.service).sweep(NOW, LIMIT);
    expect(fake.event.mock.calls).toEqual([["reminder_add_device", to(owner)]]);
  });

  it("a reconnect does not re-arm the device reminder for an old account", async () => {
    await clear();
    // Added a month ago, re-attached two hours ago: a repair or a revival moves `connected_at`, and
    // that is not a first connector.
    const repaired = await account();
    await connector(repaired, { createdAt: ago(30 * DAY), connectedAt: ago(2 * HOUR) });
    const revived = await account();
    await connector(revived, { state: "needs_reconnect", createdAt: ago(20 * DAY), connectedAt: ago(3 * DAY) });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 0 });

    expect(fake.event).not.toHaveBeenCalled();
    expect(await notices(repaired)).toEqual([]);
    expect(await notices(revived)).toEqual([]);
  });

  it("closes the device reminder's window at exactly seven days after the first connector", async () => {
    await clear();
    // (now − 7 d, now − 1 h]: a week to the millisecond is already outside it, a minute less is not.
    const week = await account();
    await connector(week, { createdAt: ago(7 * DAY) });
    const justInside = await account();
    await connector(justInside, { createdAt: ago(7 * DAY - MINUTE) });
    const fake = loops();

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });

    expect(fake.event.mock.calls).toEqual([["reminder_add_device", to(justInside)]]);
    expect(await notices(week)).toEqual([]);
  });

  // ── Plan emails ───────────────────────────────────────────────────────────────────────────────

  it("enforcement off: no free_limit, no updates_stopped", async () => {
    await clear();
    const over = await account();
    await connectors(over, 4);
    await device(over);
    const fake = loops();

    expect(await sweeper(fake.service, false).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 0 });

    expect(fake.event).not.toHaveBeenCalled();
    expect(fake.notice).not.toHaveBeenCalled();
    expect(await notices(over)).toEqual([]);
  });

  it("enforcement on: free_limit at 3 connectors, once", async () => {
    await clear();
    const full = await account();
    await connectors(full, 3);
    const two = await account();
    await connectors(two, 2);
    // A Connection paused by the plan is not usage, the same as the plan's own count.
    const paused = await account();
    await connectors(paused, 2);
    await connector(paused, { paused: true });
    const paying = await account();
    await connectors(paying, 3);
    await pro(paying);
    for (const owner of [full, two, paused, paying]) await device(owner);
    const fake = loops();

    expect(await sweeper(fake.service, true).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });
    expect(await sweeper(fake.service, true).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 0 });

    expect(fake.event.mock.calls).toEqual([["free_limit_reached", to(full)]]);
    expect(fake.notice).not.toHaveBeenCalled();
    expect(await notices(full)).toEqual([{ kind: "free_limit", sent_at: NOW }]);
    for (const owner of [two, paused, paying]) expect(await notices(owner)).toEqual([]);
  });

  it("updates_stopped when over limit without a selection, reminder after 3 days, reset after Pro returns", async () => {
    await clear();
    const stopped = await account();
    await connectors(stopped, 4);
    await device(stopped);
    // Chose which three to keep: its updates run, so nothing is stopped and nothing is said.
    const chosen = await account();
    await connectors(chosen, 4);
    await device(chosen);
    await selection(chosen);
    // Exactly at the limit: the one Account here the Pro offer is true of.
    const exactly = await account();
    await connectors(exactly, 3);
    await device(exactly);
    const fake = loops();
    const sweep = (at: Date) => sweeper(fake.service, true).sweep(at, LIMIT);

    // The offer says the vault *has three* sources, so it goes at exactly three and never over them:
    // the two Accounts with four get no event, and the one without a choice gets only the stop notice.
    expect(await sweep(NOW)).toEqual({ sent: 2, failed: 0 });
    expect(fake.event.mock.calls).toEqual([["free_limit_reached", to(exactly)]]);
    expect(fake.notice.mock.calls).toEqual([["updatesStopped", { ...to(stopped), now: NOW }]]);
    expect(await notices(exactly)).toEqual([{ kind: "free_limit", sent_at: NOW }]);

    expect(await sweep(later(3 * DAY - MINUTE))).toEqual({ sent: 0, failed: 0 });
    expect(await sweep(later(3 * DAY))).toEqual({ sent: 1, failed: 0 });
    expect(await sweep(later(4 * DAY))).toEqual({ sent: 0, failed: 0 });
    expect(fake.notice.mock.calls.slice(1)).toEqual([["updatesStoppedReminder", { ...to(stopped), now: later(3 * DAY) }]]);
    expect(await notices(stopped)).toEqual([
      { kind: "updates_stopped", sent_at: NOW },
      { kind: "updates_stopped_reminder", sent_at: later(3 * DAY) },
    ]);
    expect(await notices(chosen)).toEqual([]);

    // Pro again: the stop is over, and its record with it.
    const grant = await pro(stopped);
    expect(await sweep(later(5 * DAY))).toEqual({ sent: 0, failed: 0 });
    expect(await notices(stopped)).toEqual([]);

    // And a later lapse notifies again — with the stop notice only, never the offer, over the limit.
    await schema.query("delete from account_subscriptions where id = $1", [grant]);
    expect(await sweep(later(6 * DAY))).toEqual({ sent: 1, failed: 0 });
    expect(fake.notice.mock.calls.at(-1)).toEqual(["updatesStopped", { ...to(stopped), now: later(6 * DAY) }]);
    expect(fake.event).toHaveBeenCalledTimes(1);
  });

  it("opted-out account gets no reminder events but does get updates_stopped", async () => {
    await clear();
    const fresh = await account({ createdAt: ago(10 * MINUTE), optedOut: true });
    const noDevice = await account({ optedOut: true });
    await connector(noDevice, { createdAt: ago(2 * HOUR) });
    const over = await account({ optedOut: true });
    await connectors(over, 4);
    const fake = loops();

    expect(await sweeper(fake.service, true).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });

    // Tips and offers are events, and none goes to an Account that opted out [R6]; the stop is a
    // service notice, owed either way.
    expect(fake.event).not.toHaveBeenCalled();
    expect(fake.notice.mock.calls).toEqual([["updatesStopped", { ...to(over), now: NOW }]]);
    expect(await notices(fresh)).toEqual([]);
    expect(await notices(noDevice)).toEqual([]);
    expect(await notices(over)).toEqual([{ kind: "updates_stopped", sent_at: NOW }]);
  });

  it("does not let a page of Pro accounts at the limit keep a free one waiting", async () => {
    await clear();
    // Ids chosen so that, read in id order a page of one at a time, the free Account comes last.
    const first = await account({ id: "00000000-0000-4000-8000-000000000001" });
    const second = await account({ id: "00000000-0000-4000-8000-000000000002" });
    const free = await account({ id: "ffffffff-ffff-4fff-bfff-ffffffffffff" });
    for (const owner of [first, second, free]) {
      await connectors(owner, 3);
      await device(owner);
    }
    await pro(first);
    await pro(second);
    const fake = loops();
    const chore = sweeper(fake.service, true);

    expect(await chore.sweep(NOW, { limit: 1 })).toEqual({ sent: 0, failed: 0 });
    expect(await chore.sweep(NOW, { limit: 1 })).toEqual({ sent: 0, failed: 0 });
    expect(await chore.sweep(NOW, { limit: 1 })).toEqual({ sent: 1, failed: 0 });

    expect(fake.event.mock.calls).toEqual([["free_limit_reached", to(free)]]);
  });

  // ── Failure, deletion, and no key ─────────────────────────────────────────────────────────────

  it("Loops failure stamps nothing and is retried next run", async () => {
    await clear();
    const fresh = await account({ createdAt: ago(10 * MINUTE) });
    const over = await account({ optedOut: true });
    await connectors(over, 4);

    const refusing = loops(true, [false]);
    expect(await sweeper(refusing.service, true).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 2 });
    expect(await notices(fresh)).toEqual([]);
    expect(await notices(over)).toEqual([]);

    const taking = loops();
    expect(await sweeper(taking.service, true).sweep(NOW, LIMIT)).toEqual({ sent: 2, failed: 0 });
    expect(taking.event.mock.calls).toEqual([["reminder_connect_source", to(fresh)]]);
    expect(taking.notice.mock.calls).toEqual([["updatesStopped", { ...to(over), now: NOW }]]);
    expect(await notices(fresh)).toEqual([{ kind: "source_reminder", sent_at: NOW }]);
    expect(await notices(over)).toEqual([{ kind: "updates_stopped", sent_at: NOW }]);
  });

  it("mails nobody who was deleted, or opted out, after the run read its candidates", async () => {
    await clear();
    const first = await account({ id: "00000000-0000-4000-8000-000000000001", createdAt: ago(20 * MINUTE) });
    const deleted = await account({ id: "00000000-0000-4000-8000-000000000002", createdAt: ago(15 * MINUTE) });
    const optedOut = await account({ id: "00000000-0000-4000-8000-000000000003", createdAt: ago(12 * MINUTE) });
    // While the first reminder is in flight, one Account is deleted and another opts out.
    const fake = loops(true, [true], async (call) => {
      if (call !== 0) return;
      await schema.query("delete from accounts where id = $1", [deleted.id]);
      await schema.query("update accounts set tips_opted_out_at = $2 where id = $1", [optedOut.id, NOW]);
    });

    expect(await sweeper(fake.service).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });

    // A deleted Account's contact is gone from Loops, and an event would make it again, subscribed.
    expect(fake.event.mock.calls).toEqual([["reminder_connect_source", to(first)]]);
    expect(await notices(optedOut)).toEqual([]);
  });

  it("a run while another holds the lock sends nothing", async () => {
    await clear();
    const fresh = await account({ createdAt: ago(10 * MINUTE) });
    // The other cron replica's run, started while this one waits on Loops. Its database answers
    // nothing at all, so a run that read even one candidate would fail here rather than pass.
    const untouchable = {
      get db(): never {
        throw new Error("a run that did not get the lock read the database");
      },
      withSessionTryAdvisoryLock: <T>(key: string, work: () => Promise<T>) => trySessionAdvisoryLock(schema.pool, key, work),
    } as unknown as DatabaseService;
    const second = loops();
    let overlapping: { sent: number; failed: number } | undefined;
    const first = loops(true, [true], async () => {
      overlapping = await new LifecycleEmailsService(
        untouchable,
        second.service,
        new AccountPlanService(untouchable, config(true)),
        config(true),
      ).sweep(NOW, LIMIT);
    });

    expect(await sweeper(first.service).sweep(NOW, LIMIT)).toEqual({ sent: 1, failed: 0 });

    expect(overlapping).toEqual({ sent: 0, failed: 0 });
    expect(second.event).not.toHaveBeenCalled();
    expect(second.notice).not.toHaveBeenCalled();
    expect(first.event.mock.calls).toEqual([["reminder_connect_source", to(fresh)]]);

    // And the lock was let go when the run ended: another session takes it at once.
    const probe = await schema.pool.connect();
    try {
      const taken = await probe.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as locked", [
        LIFECYCLE_EMAILS_LOCK,
      ]);
      expect(taken.rows[0]?.locked).toBe(true);
      await probe.query("select pg_advisory_unlock(hashtextextended($1, 0))", [LIFECYCLE_EMAILS_LOCK]);
    } finally {
      probe.release();
    }
  });

  it("no key: nothing sent, nothing stamped", async () => {
    await clear();
    const fresh = await account({ createdAt: ago(10 * MINUTE) });
    const over = await account();
    await connectors(over, 4);
    const fake = loops(false);

    expect(await sweeper(fake.service, true).sweep(NOW, LIMIT)).toEqual({ sent: 0, failed: 0 });

    expect(fake.event).not.toHaveBeenCalled();
    expect(fake.notice).not.toHaveBeenCalled();
    expect(await notices(fresh)).toEqual([]);
    expect(await notices(over)).toEqual([]);
  });
});
