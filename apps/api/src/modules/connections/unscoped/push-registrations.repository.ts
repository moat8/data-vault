import { and, asc, eq, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { vaults } from "../../identity/vaults.table.js";
import { pushRegistrations } from "../push-registrations.table.js";

/** Provider ownership and bounded housekeeping discovery precede resolution of an owned scope. */
export class PushRegistrationsUnscopedRepository {
  constructor(private readonly db: DbExecutor) {}

  async findProvider(sourceType: string, providerAccountId: string) {
    const [row] = await this.db.select().from(pushRegistrations).where(and(eq(pushRegistrations.sourceType, sourceType), eq(pushRegistrations.providerAccountId, providerAccountId)));
    return row;
  }

  async pending(now: Date, limit: number) {
    return this.db.select().from(pushRegistrations).where(lte(pushRegistrations.retryAt, now)).orderBy(asc(pushRegistrations.retryAt), asc(pushRegistrations.id)).limit(limit);
  }

  async hasUnsettled(accountId: string): Promise<boolean> {
    const rows = await this.db.select({id: pushRegistrations.id}).from(pushRegistrations)
      .innerJoin(vaults, eq(pushRegistrations.vaultId, vaults.id))
      .where(eq(vaults.accountId, accountId)).limit(1);
    return rows.length > 0;
  }
}
