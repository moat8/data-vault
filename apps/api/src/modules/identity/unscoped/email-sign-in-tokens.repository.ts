import { asc, eq, inArray, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { newUuidV7 } from "../../../platform/db/uuid.js";
import { emailSignInTokens } from "../email-sign-in-tokens.table.js";

/**
 * ⚠ **`unscoped/`** — the visible exception, for the reason
 * [`accounts.repository.ts`](./accounts.repository.ts) spells out at length. A magic link is spent
 * *before* an Account has been resolved and two steps before a Vault exists, so there is no tenant
 * to scope by; `sessions` is here for the same reason.
 *
 * Nothing here takes a caller-supplied identifier that selects between tenants: the only argument is
 * a `jti` this server minted and sealed into a link fifteen minutes ago.
 */

/** Postgres `unique_violation` — here it is not an error, it is the answer. */
const UNIQUE_VIOLATION = "23505";

function isUniqueViolation(error: unknown): boolean {
  // ⚠ Walks the `cause` chain, depth-bounded: Drizzle ≥ 0.44 wraps the driver error in a
  // `DrizzleQueryError`, so the pg `code` is one or more levels down, and reading only the top
  // level is how a second click on a used link answered `500` instead of `409` on the live stack
  // (03.09.2026) — the same lesson `isProviderAccountCollision` in connection-lifecycle records.
  for (let candidate = error, depth = 0; candidate !== undefined && candidate !== null && depth < 8; depth += 1) {
    if (typeof candidate !== "object") return false;
    const fields = candidate as { code?: unknown; cause?: unknown };
    if (fields.code === UNIQUE_VIOLATION) return true;
    candidate = fields.cause;
  }
  return false;
}

export class EmailSignInTokensRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * Burns one `jti`, returning `false` if it was already spent [D4].
   *
   * **The insert is the check** — there is no `select` in front of it. Two clicks on one link arrive
   * together far more often than intuition suggests (a mail client prefetching, a person
   * double-tapping), and a read-then-write lets both of them through: both read nothing, both
   * insert, and one link becomes two sessions. Here the unique index decides, once, and the loser
   * gets `409 link_used`.
   */
  async burn(input: { readonly jti: string; readonly expiresAt: Date }): Promise<boolean> {
    try {
      await this.#db
        .insert(emailSignInTokens)
        .values({ id: newUuidV7(), jti: input.jti, expiresAt: input.expiresAt });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /**
   * Un-burns a `jti` — the compensation for a `confirm` that failed **after** the insert and
   * created nothing [`email-sign-in.service.ts`].
   *
   * It is not an "unused" flag or a second column, because a burn is not a state machine: a row here
   * means *spent*, its absence means *not spent yet*, and a failed attempt spent nothing. Deleting
   * is what makes those two sentences true at the same time.
   *
   * ⚠ Only ever called on a path that resolved to no Account. Calling it after a sign-in succeeded
   * would hand a live link back to whoever holds it, which is the one thing this table exists to
   * prevent.
   */
  async release(jti: string): Promise<void> {
    await this.#db.delete(emailSignInTokens).where(eq(emailSignInTokens.jti, jti));
  }

  /**
   * Drops rows whose link can no longer be replayed — cron's fifth chore.
   *
   * A row's only job is to refuse a *still openable* link. Past the token's own `exp` the seal check
   * answers `410 link_expired` off the payload before this table is touched
   * [`email-sign-in-token.ts`], so a row past its `expires_at` refuses nothing and is dead weight.
   *
   * ⚠ It deletes across every Vault, and there is no argument that could narrow it: cron has no
   * principal and therefore no `VaultScope`. That is why `email_sign_in_tokens_expires_at_idx` is
   * deliberately not prefixed by a tenant column — the same shape `oauth_states_expires_at_idx` has.
   */
  async deleteExpired(now: Date, limit: number): Promise<number> {
    const doomed = this.#db
      .select({ id: emailSignInTokens.id })
      .from(emailSignInTokens)
      .where(lte(emailSignInTokens.expiresAt, now))
      .orderBy(asc(emailSignInTokens.expiresAt))
      .limit(limit);
    const rows = await this.#db
      .delete(emailSignInTokens)
      .where(inArray(emailSignInTokens.id, doomed))
      .returning({ id: emailSignInTokens.id });
    return rows.length;
  }
}
