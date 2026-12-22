import { Injectable } from "@nestjs/common";
import { and, asc, eq, gt, isNotNull, isNull, ne, or } from "drizzle-orm";
import { DatabaseService } from "../../platform/db/database.module.js";
import { accounts } from "../identity/accounts.table.js";
import { LoopsService } from "../identity/loops.service.js";
import { billingTransactions } from "./billing.table.js";

/** A start is not announced late: a welcome for a subscription started last week is noise, not news. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * What counts as a subscription having started: a free trial began, or money was collected. A
 * zero-value payment-method update is `paid` too, and it starts nothing.
 */
const STARTED = or(
  eq(billingTransactions.outcome, "trial"),
  and(eq(billingTransactions.outcome, "paid"), gt(billingTransactions.collectedAmount, 0n)),
);

/**
 * **The Pro-active notice to Loops — once per Account, from committed billing state only**. Sent by
 * `LoopsService.subscriptionStarted` as a transactional template; the service, not this sweep, keys
 * it so that a retry the same day after a send Loops did take is not mailed twice.
 *
 * Not from `BillingService.recordTransaction`: that runs inside the transactions of five callers, and a
 * request to Loops from there could announce a start whose row then rolled back. This sweep reads only
 * what committed and stamps `loops_announced_at`.
 *
 * - **Once per Account.** Every trial and collected payment is stamped, but only one whose Account has
 *   no stamped start yet is announced; the charge that ends a trial, and every renewal, are stamped
 *   without a word. 0052 stamped the payments that came before, so an earlier customer is never welcomed.
 * - **Owed until Loops takes it.** A refusal or an outage leaves the stamp empty; the next run retries.
 * - **Never late, never backfilled.** A start more than a day old — by when money was collected, or for
 *   a trial by when its transaction was created — is stamped without a word, and so is everything while
 *   no key is configured: switching Loops on must not mail anybody about last month.
 * - **Failed payments are not announced**; Paddle's own mails cover them.
 */
@Injectable()
export class PaymentAnnouncementsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly loops: LoopsService,
  ) {}

  async sweep(now: Date, options: { readonly limit: number }): Promise<{ collected: number; failed: number }> {
    const db = this.database.db;
    const owed = await db
      .select({
        id: billingTransactions.id,
        accountId: billingTransactions.accountId,
        email: accounts.email,
        collectedAt: billingTransactions.collectedAt,
        createdAt: billingTransactions.createdAt,
      })
      .from(billingTransactions)
      .innerJoin(accounts, eq(accounts.id, billingTransactions.accountId))
      .where(and(STARTED, isNull(billingTransactions.loopsAnnouncedAt)))
      .orderBy(asc(billingTransactions.createdAt))
      .limit(options.limit);

    let collected = 0;
    let failed = 0;
    for (const start of owed) {
      const stale = now.getTime() - (start.collectedAt ?? start.createdAt).getTime() > STALE_AFTER_MS;
      const announce = this.loops.isConfigured && !stale && !(await this.#startedBefore(start.accountId, start.id));
      if (announce && !(await this.loops.subscriptionStarted({ accountId: start.accountId, email: start.email }))) {
        failed++;
        continue;
      }
      await db
        .update(billingTransactions)
        .set({ loopsAnnouncedAt: now })
        .where(and(eq(billingTransactions.id, start.id), isNull(billingTransactions.loopsAnnouncedAt)));
      if (announce) collected++;
    }
    return { collected, failed };
  }

  /** Whether the Account already has a stamped start other than this one. */
  async #startedBefore(accountId: string, transactionId: string): Promise<boolean> {
    const [earlier] = await this.database.db
      .select({ id: billingTransactions.id })
      .from(billingTransactions)
      .where(
        and(
          eq(billingTransactions.accountId, accountId),
          ne(billingTransactions.id, transactionId),
          STARTED,
          isNotNull(billingTransactions.loopsAnnouncedAt),
        ),
      )
      .limit(1);
    return earlier !== undefined;
  }
}
