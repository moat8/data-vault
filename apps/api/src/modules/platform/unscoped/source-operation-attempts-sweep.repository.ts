import { inArray, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { sourceOperationAttempts } from "../source-operation-attempts.table.js";

/** Cron has no principal; only expired metadata can be collected here. */
export class SourceOperationAttemptsSweepRepository {
  constructor(private readonly db: DbExecutor) {}
  async sweep(now: Date, limit: number): Promise<number> {
    const expired = this.db.select({id: sourceOperationAttempts.id}).from(sourceOperationAttempts)
      .where(lte(sourceOperationAttempts.dedupeExpiresAt, now)).orderBy(sourceOperationAttempts.dedupeExpiresAt).limit(limit);
    return (await this.db.delete(sourceOperationAttempts).where(inArray(sourceOperationAttempts.id, expired)).returning({id: sourceOperationAttempts.id})).length;
  }
}
