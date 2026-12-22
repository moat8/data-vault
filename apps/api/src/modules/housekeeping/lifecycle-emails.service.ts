import { Injectable } from "@nestjs/common";
import { and, asc, count, eq, exists, gt, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { AccountPlanService } from "../billing/access.service.js";
import type { ConnectionState } from "../connections/connection-state.js";
import { connections } from "../connections/connections.table.js";
import { quotaSelections } from "../connections/quota-selection.table.js";
import { accounts } from "../identity/accounts.table.js";
import { devices } from "../identity/devices.table.js";
import { accountEmailNotices, type EmailNoticeKind } from "../identity/email-notices.table.js";
import { type LifecycleEvent, LoopsService, type TransactionalKind } from "../identity/loops.service.js";
import { vaults } from "../identity/vaults.table.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * A connected Source, by the dashboard's rule [`apps/web/src/dashboard/setup.ts`] and the plan's
 * [`billing/access.service.ts`]: a broken one counts, a flow that never finished does not.
 */
const COUNTED_STATES: readonly ConnectionState[] = ["active", "needs_reconnect"];

/**
 * The Free plan's limit, as `calculatePlan` sets it. Only the SQL that narrows the plan pass's
 * candidates uses it; whether an Account is at its limit, or over it, is the plan summary's to say.
 */
const FREE_LIMIT = 3;

/** How long after `updates_stopped` the one reminder goes, if the stop still holds. */
const STOPPED_REMINDER_AFTER_MS = 3 * DAY_MS;

/** The notices this chore sends; `reconnect_needed` is not one of them. */
type SweptKind = Exclude<EmailNoticeKind, "reconnect_needed">;

/** How each one reaches Loops: tips and offers as a workflow event, service notices as a template. */
const DELIVERY: Readonly<Record<SweptKind, { readonly event: LifecycleEvent } | { readonly notice: TransactionalKind }>> = {
  source_reminder: { event: "reminder_connect_source" },
  device_reminder: { event: "reminder_add_device" },
  free_limit: { event: "free_limit_reached" },
  updates_stopped: { notice: "updatesStopped" },
  updates_stopped_reminder: { notice: "updatesStoppedReminder" },
};

type Outcome = "sent" | "failed" | "skipped";

/** The session advisory key one sweep at a time holds, across every cron replica. */
export const LIFECYCLE_EMAILS_LOCK = "housekeeping:loops-lifecycle-emails";

const before = (now: Date, ms: number) => new Date(now.getTime() - ms);

/**
 * **Setup reminders and plan emails, through Loops — each once, from committed state only**. Loops only renders: who is owed what, and when, is decided here, and a row in
 * `account_email_notices` is what keeps each to once. Every rule reads its candidates by SQL, at
 * most `limit` a pass, sends, and inserts the row **only once Loops took it**.
 *
 * - **`source_reminder`** — an Account created 10 minutes to a day ago with no counted Source.
 * - **`device_reminder`** — an Account whose first counted connector was added an hour to a week ago
 *   (by `connections.created_at`), and that has no Device that is not revoked. Never by
 *   `connected_at`: that is when a credential was last attached, rewritten by every repair and
 *   revival, and a reconnect is not a first connector.
 * - **Plan emails, only while `BILLING_ENFORCEMENT_ENABLED`**, each decided by
 *   `AccountPlanService.summary`: **`free_limit`** exactly at a Free plan's limit, never over it (the
 *   offer says the vault has three sources); **`updates_stopped`** when a
 *   Free plan is over it with no quota selection confirmed — its updates are blocked; **its one
 *   reminder** three days later if that still holds; and when it no longer does — Pro, back within
 *   the limit, or a selection confirmed — both rows are deleted, so a later lapse is told again.
 *
 * - **Tips and offers never go to an Account that opted out** [R6]: the three reminders are Loops
 *   events, and Loops creates a contact it does not know as subscribed, so an event after a failed
 *   sign-up upsert would subscribe the very person who said no. The SQL leaves them out, and the
 *   Account is read again just before the send. The two stop notices are service notices, owed
 *   either way.
 * - **Read again just before the send.** A long run's candidates are minutes old by its end; an
 *   Account deleted since then is skipped — its Loops contact was deleted with it, and an event
 *   would make it again — and its row, if it goes in the meantime, is simply not inserted.
 * - **Owed until Loops takes it.** A refusal or an outage inserts nothing; the next run retries.
 * - **Never late, never backfilled, for the reminders**: their windows close at a day and a week,
 *   so switching Loops on does not mail last month's sign-ups. The plan emails have no window — an
 *   Account whose updates are stopped is owed that notice whenever it is found to be.
 * - **No key, no rows.** Without `LOOPS_API_KEY` the sweep returns at once and touches nothing.
 * - **One sweep at a time, across replicas.** Two cron replicas are the normal state
 *   [`housekeeping.cron.ts`] and the scheduler fires every minute whether or not the last run has
 *   finished, so two runs could otherwise read the same unstamped Accounts and send each event twice.
 *   The sweep holds a session advisory lock (`LIFECYCLE_EMAILS_LOCK`) taken with
 *   `pg_try_advisory_lock`: a run that finds it held returns `{sent: 0, failed: 0}` without reading a
 *   candidate, and the next minute's run carries on. A session lock, not a transaction one, because
 *   the run spans Loops I/O and no transaction may.
 *
 * ⚠ **The plan pass resumes where it stopped.** Its candidates are not used up by being looked at —
 * a Pro Account at the limit is one every run, and is told nothing — so a fixed first page of them
 * could keep a Free Account behind it waiting for good. Each run reads the next page in Account-id
 * order and wraps around at the end. The place is kept in memory: a restart, or a run on the other
 * cron replica, starts from the top, which costs a page and loses nothing.
 *
 * ponytail: at least once — if Loops took a send and the process died before its row went in, the
 * next run sends it again: a reminder event twice (the stop notices are deduplicated by
 * `LoopsService`'s `Idempotency-Key` for the day). Insert a claim before the send if that ever matters.
 */
@Injectable()
export class LifecycleEmailsService {
  /** The last Account the plan pass looked at; the next run starts after it. */
  #planResumeAfter: string | undefined;

  constructor(
    private readonly database: DatabaseService,
    private readonly loops: LoopsService,
    private readonly plans: AccountPlanService,
    private readonly config: ConfigService,
  ) {}

  async sweep(now: Date, options: { readonly limit: number }): Promise<{ sent: number; failed: number }> {
    if (!this.loops.isConfigured) return { sent: 0, failed: 0 };
    // Held by another run — the other replica's, still sending: this one has nothing to add.
    const ran = await this.database.withSessionTryAdvisoryLock(LIFECYCLE_EMAILS_LOCK, () => this.#sweep(now, options));
    return ran ?? { sent: 0, failed: 0 };
  }

  /** One run, under the lock. */
  async #sweep(now: Date, options: { readonly limit: number }): Promise<{ sent: number; failed: number }> {
    const tally = { sent: 0, failed: 0 };
    const record = (outcome: Outcome) => {
      if (outcome !== "skipped") tally[outcome]++;
    };

    for (const id of await this.#owedSourceReminder(now, options.limit)) record(await this.#deliver(id, "source_reminder", now));
    for (const id of await this.#owedDeviceReminder(now, options.limit)) record(await this.#deliver(id, "device_reminder", now));
    if (this.config.config.billingEnforcementEnabled) {
      for (const candidate of await this.#planCandidates(options.limit)) {
        for (const outcome of await this.#planEmails(candidate.id, candidate.optedOut, now)) record(outcome);
      }
    }
    return tally;
  }

  /** Opted in, created 10 minutes to a day ago, no counted Source, not yet reminded — oldest first. */
  async #owedSourceReminder(now: Date, limit: number): Promise<string[]> {
    const db = this.database.db;
    const countedSource = db
      .select({ id: connections.id })
      .from(connections)
      .innerJoin(vaults, eq(vaults.id, connections.vaultId))
      .where(and(eq(vaults.accountId, accounts.id), inArray(connections.state, COUNTED_STATES)));
    const rows = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(
        and(
          gt(accounts.createdAt, before(now, DAY_MS)),
          lte(accounts.createdAt, before(now, 10 * MINUTE_MS)),
          isNull(accounts.tipsOptedOutAt),
          notExists(countedSource),
          notExists(this.#notice(accounts.id, "source_reminder")),
        ),
      )
      .orderBy(asc(accounts.createdAt), asc(accounts.id))
      .limit(limit);
    return rows.map((row) => row.id);
  }

  /**
   * Opted in, its first counted connector added an hour to a week ago, no Device that is not
   * revoked, not yet reminded — the longest-waiting first. `created_at`, which nothing rewrites,
   * not `connected_at`, which every repair and revival does.
   */
  async #owedDeviceReminder(now: Date, limit: number): Promise<string[]> {
    const db = this.database.db;
    const firstAdded = sql<Date>`min(${connections.createdAt})`;
    const liveDevice = db
      .select({ id: devices.id })
      .from(devices)
      .innerJoin(vaults, eq(devices.vaultId, vaults.id))
      .where(and(eq(vaults.accountId, accounts.id), isNull(devices.revokedAt)));
    const rows = await db
      .select({ id: accounts.id })
      .from(accounts)
      .innerJoin(vaults, eq(vaults.accountId, accounts.id))
      .innerJoin(connections, and(eq(connections.vaultId, vaults.id), inArray(connections.state, COUNTED_STATES)))
      .where(
        and(isNull(accounts.tipsOptedOutAt), notExists(liveDevice), notExists(this.#notice(accounts.id, "device_reminder"))),
      )
      .groupBy(accounts.id)
      .having(and(gt(firstAdded, before(now, 7 * DAY_MS)), lte(firstAdded, before(now, HOUR_MS))))
      .orderBy(firstAdded, asc(accounts.id))
      .limit(limit);
    return rows.map((row) => row.id);
  }

  /**
   * The next page of Accounts any plan email could be owed to — exactly at the Free limit and not yet told,
   * over it with no selection and not yet told, or told that its updates stopped (for the reminder,
   * or the reset). A superset: Pro is not known here, and the summary decides.
   */
  async #planCandidates(limit: number): Promise<{ id: string; optedOut: boolean }[]> {
    const db = this.database.db;
    // The plan's own usage: counted Sources that its plan has not paused [`billing/access.service.ts`].
    const usage = db
      .select({ accountId: vaults.accountId, connections: count().as("connections") })
      .from(connections)
      .innerJoin(vaults, eq(vaults.id, connections.vaultId))
      .where(and(inArray(connections.state, COUNTED_STATES), eq(connections.tariffPaused, false)))
      .groupBy(vaults.accountId)
      .as("usage");
    const selection = db
      .select({ accountId: quotaSelections.accountId })
      .from(quotaSelections)
      .where(eq(quotaSelections.accountId, accounts.id));
    const after = this.#planResumeAfter;
    const rows = await db
      .select({ id: accounts.id, optedOutAt: accounts.tipsOptedOutAt })
      .from(accounts)
      .leftJoin(usage, eq(usage.accountId, accounts.id))
      .where(
        and(
          after === undefined ? undefined : gt(accounts.id, after),
          or(
            exists(this.#notice(accounts.id, "updates_stopped")),
            and(eq(usage.connections, FREE_LIMIT), isNull(accounts.tipsOptedOutAt), notExists(this.#notice(accounts.id, "free_limit"))),
            and(gt(usage.connections, FREE_LIMIT), notExists(this.#notice(accounts.id, "updates_stopped")), notExists(selection)),
          ),
        ),
      )
      .orderBy(asc(accounts.id))
      .limit(limit);
    // A short page is the end of the list: the next run starts again from the top.
    this.#planResumeAfter = rows.length < limit ? undefined : rows.at(-1)?.id;
    return rows.map((row) => ({ id: row.id, optedOut: row.optedOutAt !== null }));
  }

  /** Decides and sends one Account's plan emails, and re-arms the stop notices once the stop is over. */
  async #planEmails(accountId: string, optedOut: boolean, now: Date): Promise<Outcome[]> {
    const db = this.database.db;
    const plan = await this.plans.summary(accountId);
    const sent = new Map(
      (
        await db
          .select({ kind: accountEmailNotices.kind, sentAt: accountEmailNotices.sentAt })
          .from(accountEmailNotices)
          .where(eq(accountEmailNotices.accountId, accountId))
      ).map((row) => [row.kind, row.sentAt]),
    );
    const [selected] = await db
      .select({ accountId: quotaSelections.accountId })
      .from(quotaSelections)
      .where(eq(quotaSelections.accountId, accountId));

    const free = plan.plan === "free";
    const stopped = free && plan.over_limit && selected === undefined;
    const stoppedAt = sent.get("updates_stopped");
    const outcomes: Outcome[] = [];

    if (stoppedAt !== undefined && !stopped) {
      // Pro, within the limit, or a selection confirmed: the stop is over, and a later one is news.
      await db
        .delete(accountEmailNotices)
        .where(
          and(
            eq(accountEmailNotices.accountId, accountId),
            inArray(accountEmailNotices.kind, ["updates_stopped", "updates_stopped_reminder"]),
          ),
        );
    }
    // Exactly at the limit, never over it: the offer says the vault *has three* sources, which is
    // false of four, and over the limit the stop notice is what is owed.
    const atLimit = plan.connection_limit !== null && plan.connection_usage === plan.connection_limit;
    if (free && atLimit && !optedOut && !sent.has("free_limit")) outcomes.push(await this.#deliver(accountId, "free_limit", now));
    if (stopped && stoppedAt === undefined) {
      outcomes.push(await this.#deliver(accountId, "updates_stopped", now));
    } else if (
      stopped &&
      stoppedAt !== undefined &&
      stoppedAt.getTime() <= now.getTime() - STOPPED_REMINDER_AFTER_MS &&
      !sent.has("updates_stopped_reminder")
    ) {
      outcomes.push(await this.#deliver(accountId, "updates_stopped_reminder", now));
    }
    return outcomes;
  }

  /**
   * Sends `kind` to the Account as it is now, and records it once Loops took it. `skipped` when the
   * Account is gone, or opted out of an event, since its candidates were read.
   */
  async #deliver(accountId: string, kind: SweptKind, now: Date): Promise<Outcome> {
    const db = this.database.db;
    const [account] = await db
      .select({ email: accounts.email, optedOutAt: accounts.tipsOptedOutAt })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    if (account === undefined) return "skipped";
    const delivery = DELIVERY[kind];
    if ("event" in delivery && account.optedOutAt !== null) return "skipped";

    const contact = { accountId, email: account.email };
    const taken =
      "event" in delivery
        ? await this.loops.event(delivery.event, contact)
        : await this.loops.notice(delivery.notice, { ...contact, now });
    if (!taken) return "failed";

    // Through `accounts`: an Account deleted while Loops was answering gets no row, rather than a
    // foreign-key error failing the rest of the run. A row already there — another run's — stays.
    await db.execute(
      sql`insert into ${accountEmailNotices} (account_id, kind, sent_at)
          select ${accounts.id}, ${kind}::text, ${now.toISOString()}::timestamptz from ${accounts} where ${accounts.id} = ${accountId}
          on conflict do nothing`,
    );
    return "sent";
  }

  /** The Account's row for `kind`, as a correlated subquery. */
  #notice(accountId: AnyPgColumn, kind: SweptKind) {
    return this.database.db
      .select({ kind: accountEmailNotices.kind })
      .from(accountEmailNotices)
      .where(and(eq(accountEmailNotices.accountId, accountId), eq(accountEmailNotices.kind, kind)));
  }
}
