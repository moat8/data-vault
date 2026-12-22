import { and, gt, lt, or, sql } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { ApiError } from "../../../platform/http/api-error.js";
import { sourceOperationAttempts as attempts } from "../source-operation-attempts.table.js";

/** One journal key across Vaults; called inside the reservation's READ COMMITTED transaction. */
export async function lockSourceOperationJournalKey(tx: DbExecutor, keyId: string): Promise<void> {
  await tx.execute(sql`set local lock_timeout = '5s'`);
  await tx.execute(sql`set local statement_timeout = '5s'`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('source-operation-journal-reservation', 0))`);
  // This fresh statement snapshot includes the first replica's insert after waiting for its lock.
  const mismatched = await tx.select({id: attempts.id}).from(attempts).where(and(gt(attempts.dedupeExpiresAt, sql`clock_timestamp()`), or(lt(attempts.hmacKeyId, keyId), gt(attempts.hmacKeyId, keyId)))).limit(1);
  if (mismatched.length) throw new ApiError(503, "source_operations_unavailable", "Source operation journal is unavailable");
}
