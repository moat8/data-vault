import { Injectable } from "@nestjs/common";
import type { AnalyticsObjections } from "../../platform/analytics/analytics.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { AccountsRepository } from "./unscoped/accounts.repository.js";

/**
 * **The analytics sender's objection check, answered from `accounts`**. Bound in `app.module.ts` through `AnalyticsModule.forRoot`, because `platform/` may not
 * read a table that `modules/identity` owns. One query per batch, never cached: the person who
 * objects a second before a flush is not in that flush.
 */
@Injectable()
export class AccountAnalyticsObjections implements AnalyticsObjections {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService) {
    this.#database = database;
  }

  objectedAmong(accountIds: readonly string[]): Promise<ReadonlySet<string>> {
    return new AccountsRepository(this.#database.db).analyticsObjectorsAmong(accountIds);
  }
}
