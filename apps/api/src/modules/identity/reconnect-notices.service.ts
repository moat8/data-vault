import { Injectable, Logger } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { DatabaseService } from "../../platform/db/database.module.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { accounts } from "./accounts.table.js";
import { accountEmailNotices, type EmailNoticeKind } from "./email-notices.table.js";
import { LoopsService } from "./loops.service.js";
import { AccountsRepository } from "./unscoped/accounts.repository.js";
import { accountIdOfVault } from "./vault-account.js";

const KIND: EmailNoticeKind = "reconnect_needed";

/** The flapping guard: no second reconnect notice to an Account within this long of its last one. */
const FLAPPING_GUARD_MS = 24 * 60 * 60 * 1000;

/**
 * **"A source needs to be reconnected" — the email a Connection's break sends its Account**. Until it, only the dashboard showed a `needs_reconnect`, while the person's
 * AI agent kept reading the stale files.
 *
 * - **Once per break, never a reminder.** Its one caller is `ConnectionLifecycleService.markNeedsReconnect`,
 *   on the move `active → needs_reconnect` only — a Connection already broken returns before it — so a
 *   Connection that stays broken is told once.
 * - **A new break after a repair is told again — except within 24 hours of the Account's last
 *   reconnect notice** (the flapping guard). The `reconnect_needed` row in `account_email_notices`
 *   is that last send: its `sent_at` moves on every send, and a break while it is younger than 24
 *   hours sends nothing. The guard is the Account's, not the Connection's: a second Source breaking
 *   in those hours is not mailed either.
 * - **A service notice**: it goes whatever the tips-and-offers choice was (`tips_opted_out_at`).
 * - **Recorded only once Loops took it.** A refusal or an outage leaves the row as it was, so the next
 *   break is not held back by a mail that never went. The row goes in through `accounts`, so an
 *   Account deleted while Loops was answering gets none, rather than a foreign-key error.
 * - **Never rejects, and touches nothing without `LOOPS_API_KEY`.** The caller fires and forgets:
 *   a lookup, a Loops or a database that fails is a log line here, never a failed transition there.
 *
 * Two breaks of one Account at once can both find no recent row and both send; `LoopsService`'s
 * `Idempotency-Key` (kind, Account, UTC day) answers the second with a 409, so one mail goes. The
 * key never stops a send the guard allows: 24 hours on is always another UTC day.
 */
@Injectable()
export class ReconnectNotices {
  readonly #logger = new Logger(ReconnectNotices.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly loops: LoopsService,
  ) {}

  /** Tells the Account of `scope`'s Vault that a Source needs to be reconnected, unless it was in the last 24 hours. */
  async connectionNeedsReconnect(scope: VaultScope, now: Date): Promise<void> {
    if (!this.loops.isConfigured) return;
    try {
      await this.#notify(scope, now);
    } catch (error) {
      // No address here: the log is ours, the address is the person's.
      this.#logger.warn({ operation: "reconnect_notice_not_sent", ...safeErrorForLog(error) });
    }
  }

  async #notify(scope: VaultScope, now: Date): Promise<void> {
    const db = this.database.db;
    const accountId = await accountIdOfVault(db, scope);
    // Gone since the move — the Account deleted, its Vault with it: nobody to tell.
    if (accountId === undefined) return;
    const account = await new AccountsRepository(db).findById(accountId);
    if (account === undefined) return;

    const [last] = await db
      .select({ sentAt: accountEmailNotices.sentAt })
      .from(accountEmailNotices)
      .where(and(eq(accountEmailNotices.accountId, accountId), eq(accountEmailNotices.kind, KIND)));
    if (last !== undefined && last.sentAt.getTime() > now.getTime() - FLAPPING_GUARD_MS) return;

    const taken = await this.loops.notice("reconnect", { accountId, email: account.email, now });
    if (!taken) return;

    // Through `accounts`: an Account deleted while Loops was answering gets no row. The row is the
    // latest send, so a re-send moves `sent_at`, which the next break's 24 hours count from.
    await db.execute(
      sql`insert into ${accountEmailNotices} (account_id, kind, sent_at)
          select ${accounts.id}, ${KIND}::text, ${now.toISOString()}::timestamptz from ${accounts} where ${accounts.id} = ${accountId}
          on conflict (account_id, kind) do update set sent_at = excluded.sent_at`,
    );
  }
}
