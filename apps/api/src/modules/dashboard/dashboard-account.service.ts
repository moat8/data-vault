import { AccountPlanService } from "../billing/access.service.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { acquireBillingAccountLock } from "../billing/unscoped/billing.repository.js";
import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import { ApiError } from "../../platform/http/api-error.js";
import { AccountsRepository } from "../identity/unscoped/accounts.repository.js";

/**
 * **The Settings screen's account line** — `GET /api/dashboard/account`  — and its one
 * switch, *Usage analytics*.
 */

export interface DashboardAccountScreen {
  readonly email: string;
  readonly connectedSince: string;
  readonly analyticsObjectedAt: string | null;
  readonly planChoiceCompletedAt: string | null;
}

@Injectable()
export class DashboardAccountService {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService, private readonly plans: AccountPlanService, private readonly config: ConfigService) {
    this.#database = database;
  }

  /** `accountId` comes from the resolved session and never from the request. */
  async screen(accountId: string): Promise<DashboardAccountScreen> {
    const account = await new AccountsRepository(this.#database.db).findById(accountId);
    if (!account) {
      // A session that resolved to an Account row that is not there. Not a 404: the caller did
      // nothing wrong and there is nothing for it to fix.
      throw new ApiError(500, "internal_error", "Internal server error");
    }

    return {
      // Google's `email` claim — a display value Google lets a person change. The identity is
      // `google_sub`, which is on no wire.
      email: account.email,
      connectedSince: account.createdAt.toISOString(),
      analyticsObjectedAt: account.analyticsObjectedAt?.toISOString() ?? null,
      planChoiceCompletedAt: account.planChoiceCompletedAt?.toISOString() ?? null,
    };
  }

  async completePlanChoice(accountId: string) {
    if (!this.config.config.billingEnabled) throw new ApiError(404, "not_found", "Not found");
    return this.#database.db.transaction(async tx => {
      await acquireBillingAccountLock(tx, accountId);
      await this.plans.assertAccount(accountId, tx);
      const plan = await this.plans.summary(accountId, tx);
      const account = await new AccountsRepository(tx).completePlanChoice(accountId, new Date());
      if (!account) throw new ApiError(500, "internal_error", "Internal server error");
      return {planChoiceCompletedAt: account.planChoiceCompletedAt!.toISOString(), plan};
    });
  }

  /**
   * Objects to product analytics, or withdraws the objection. From
   * the next batch on, the sender drops this Account's events — those already queued included.
   * Deleting what PostHog already holds is a separate request (`Account and data` in Help).
   */
  async setAnalyticsObjection(
    accountId: string,
    objected: boolean,
    now: Date,
  ): Promise<{ readonly analyticsObjectedAt: string | null }> {
    const account = await new AccountsRepository(this.#database.db).setAnalyticsObjection(accountId, objected, now);
    if (!account) {
      // The same impossible row as `screen` above, and the same answer.
      throw new ApiError(500, "internal_error", "Internal server error");
    }
    return { analyticsObjectedAt: account.analyticsObjectedAt?.toISOString() ?? null };
  }
}
