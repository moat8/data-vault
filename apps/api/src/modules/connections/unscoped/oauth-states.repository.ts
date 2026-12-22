import { and, asc, eq, gt, isNull, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { type OAuthStateRow, oauthStates } from "../oauth-states.table.js";

/**
 * ⚠ **The two things asked of `oauth_states` where there is no principal, and the reason this file
 * is under `unscoped/`**.
 *
 * 1. **The burn**, at `/api/oauth/callback`. The route is `@Public()` — the third unauthenticated write
 *     — so there is no session, no bearer token and therefore no `VaultScope` at the
 *    moment the row is found. That is not a gap in the flow: **the row is the credential**, exactly
 *    as a Setup code is at `POST /api/device/redeem`, and the Vault it names is what the caller then mints a
 *    scope from [`platform/db/scope/vault-scope.ts`, principal kind `oauth-state`]. Finding it by a
 *    Vault we do not yet know would be circular.
 * 2. **The sweep**, on cron. It runs across every Vault at once with no caller, which is the same
 *    third meaning of "unscoped" the Delivery Buffer's retention sweep already has.
 *
 * What keeps both safe is that **neither method takes a caller-supplied vault**. `burn` selects by a
 * hash of a 32-byte random value under a unique index, and `claimExpired` selects by clock alone.
 * There is no method here a request handler could usefully call to widen its reach.
 */

export class OAuthStatesUnscopedRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * **Single use as one conditional write, never check-then-write**.
   *
   * ```sql
   * update oauth_states set used_at = now()
   *  where state_sha256 = $1 and used_at is null and expires_at > now()
   *  returning *
   * ```
   *
   * `undefined` is the refusal, and it is the **same** answer for unknown, expired and already-used
   * — deliberately, because a public route that distinguished them would answer whether a given
   * `state` exists. Two callbacks racing must not both win, and a `select` followed by an `update`
   * lets them; this is the same shape `SetupCodesRepository.spend` uses, for the same reason.
   */
  async burn(stateSha256: string, now: Date): Promise<OAuthStateRow | undefined> {
    const rows = await this.#db
      .update(oauthStates)
      .set({ usedAt: now, updatedAt: now })
      .where(
        and(
          eq(oauthStates.stateSha256, stateSha256),
          isNull(oauthStates.usedAt),
          gt(oauthStates.expiresAt, now),
        ),
      )
      .returning();
    return rows[0];
  }

  /**
   * Flows whose window has closed, oldest first, across every Vault — **used and unused alike**.
   *
   * A burned row is as collectable as an abandoned one: it has already done its work, and leaving it
   * behind would make the table grow with every successful connect. What tells the sweep whether the
   * Connection needs repairing is `used_at`, which it reads from these rows rather than from a second
   * query.
   *
   * `limit` bounds one run for the reason every other housekeeping chore is bounded: a background
   * task competing with request traffic for one pool must not become an incident. What it does not
   * collect this run it collects the next.
   */
  async claimExpired(now: Date, limit: number): Promise<OAuthStateRow[]> {
    return this.#db
      .select()
      .from(oauthStates)
      .where(lte(oauthStates.expiresAt, now))
      .orderBy(asc(oauthStates.expiresAt))
      .limit(limit);
  }

  /** Deletes one row **by the id `claimExpired` returned**, after its Connection has been repaired. */
  async deleteRow(id: string, db: DbExecutor = this.#db): Promise<boolean> {
    const rows = await db.delete(oauthStates).where(eq(oauthStates.id, id)).returning({ id: oauthStates.id });
    return rows.length > 0;
  }
}
