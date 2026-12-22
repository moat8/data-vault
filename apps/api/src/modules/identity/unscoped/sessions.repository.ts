import { and, asc, desc, eq, gt, inArray, lte } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { newUuidV7 } from "../../../platform/db/uuid.js";
import { accounts } from "../accounts.table.js";
import { type SessionRow, type SignInMethod, sessions } from "../sessions.table.js";
import { vaults } from "../vaults.table.js";

/**
 * ⚠ **`unscoped/` — see [`accounts.repository.ts`](./accounts.repository.ts) for what this
 * directory means.** The spec names `sessions` as one of the two legitimate residents.
 *
 * A session is looked up by its token hash **before** any tenant has been resolved — it is the
 * thing that resolves one. The argument that reaches `findByTokenHash` is not a tenant selector a
 * caller chose: it is the SHA-256 of a credential this server minted, and presenting it *is* the
 * authentication. That is the exception, stated so a reviewer does not have to infer it.
 */

export interface CreateSessionInput {
  readonly accountId: string;
  /** The Vault the session opens on — the Account's oldest, for every sign-in. */
  readonly vaultId: string;
  /** SHA-256 (hex) of the 48 random bytes in the cookie. The plaintext never arrives here. */
  readonly tokenSha256: string;
  /** The moment the OIDC flow completed. */
  readonly authenticatedAt: Date;
  readonly expiresAt: Date;
  readonly ip: string | null;
  readonly userAgent: string | null;
  /** Which door. Written once, here, and never updated. */
  readonly signInMethod: SignInMethod;
}

/**
 * What one presented cookie resolves to. `vaultId` is the Vault the session shows — `sessions.vault_id`,
 * so the guard that
 * mints a `VaultScope` reads one value here, never a set.
 */
export interface AuthenticatedSessionRow {
  readonly sessionId: string;
  readonly accountId: string;
  readonly vaultId: string;
  readonly authenticatedAt: Date;
  readonly expiresAt: Date;
  /** `null` for a row from before the column. */
  readonly signInMethod: SignInMethod | null;
  /**
   * Whether the Account has a Google identity — read off the join this lookup already makes, so
   * choosing a step-up door costs no second query. A yes/no; the `sub` itself never leaves here.
   */
  readonly googleLinked: boolean;
}

export class SessionsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async create(input: CreateSessionInput): Promise<SessionRow> {
    const rows = await this.#db
      .insert(sessions)
      .values({
        id: newUuidV7(),
        accountId: input.accountId,
        vaultId: input.vaultId,
        tokenSha256: input.tokenSha256,
        authenticatedAt: input.authenticatedAt,
        expiresAt: input.expiresAt,
        ip: input.ip,
        userAgent: input.userAgent,
        signInMethod: input.signInMethod,
      })
      .returning();
    const row = rows[0];
    if (!row) {
      throw new Error("sessions.create inserted no row");
    }
    return row;
  }

  /**
   * The authentication lookup, joined through to the Vault so one query answers both "who is this"
   * and "which tenant". **Expiry is not filtered here** — the caller compares `expiresAt` against
   * the clock and says why it denied, so an expired session and an unknown one stay
   * distinguishable in the code even though both deny.
   */
  async findByTokenHash(tokenSha256: string): Promise<AuthenticatedSessionRow | undefined> {
    const rows = await this.#db
      .select({
        sessionId: sessions.id,
        accountId: sessions.accountId,
        vaultId: vaults.id,
        authenticatedAt: sessions.authenticatedAt,
        expiresAt: sessions.expiresAt,
        signInMethod: sessions.signInMethod,
        googleSub: accounts.googleSub,
      })
      .from(sessions)
      .innerJoin(accounts, eq(accounts.id, sessions.accountId))
      .innerJoin(vaults, and(eq(vaults.accountId, accounts.id), eq(vaults.id, sessions.vaultId)))
      .where(eq(sessions.tokenSha256, tokenSha256))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    const { googleSub, ...rest } = row;
    return { ...rest, googleLinked: googleSub !== null };
  }

  /**
   * Deletes one session row — logout, and nothing else.
   *
   * **Device tokens are outside all of this**, and the comment belongs in code as
   * well as in the ADR: a dashboard logout that stopped a laptop syncing would be a defect. No
   * method here touches a Device credential, and none should be added that does.
   */
  async deleteById(sessionId: string): Promise<number> {
    const rows = await this.#db.delete(sessions).where(eq(sessions.id, sessionId)).returning({ id: sessions.id });
    return rows.length;
  }

  /** The Account's live sessions, newest first — the Settings screen's list. */
  async listLiveForAccount(accountId: string, now: Date): Promise<SessionRow[]> {
    return await this.#db
      .select()
      .from(sessions)
      .where(and(eq(sessions.accountId, accountId), gt(sessions.expiresAt, now)))
      .orderBy(desc(sessions.createdAt), desc(sessions.id));
  }

  /**
   * Deletes one session **of this Account**. The `account_id` condition is what makes another
   * Account's session id the same `0` as an unknown one.
   */
  async deleteForAccount(accountId: string, sessionId: string): Promise<number> {
    const rows = await this.#db
      .delete(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.accountId, accountId)))
      .returning({ id: sessions.id });
    return rows.length;
  }

  /**
   * Deletes **every** session of one Account. signing out of a borrowed browser should not sign you out of
   * your own, so the person has to ask for this one.
   *
   * The same sentence as above applies with more force here, because this is the method whose name
   * invites it: **it does not touch Device tokens.** A Device is a separate principal with its own
   * credential and its own list, and terminating browser sessions must not stop a laptop syncing. When `devices` exists, the Device revocation control is its own method on its
   * own repository — not an extra `delete` bolted onto this one.
   */
  async deleteAllForAccount(accountId: string): Promise<number> {
    const rows = await this.#db
      .delete(sessions)
      .where(eq(sessions.accountId, accountId))
      .returning({ id: sessions.id });
    return rows.length;
  }

  /**
   * Moves the recent-authentication clock forward on an existing session. Called when
   * a completed OIDC flow — a first sign-in's is not this case, a `max_age=0` step-up's is — is
   * presented by a browser that already holds a session for the same Account.
   *
   * `expires_at` is deliberately **not** touched: 14 days absolute, no sliding renewal. Stepping up confirms who you are; it does not buy another fortnight.
   */
  /**
   * **Cron's second chore: reclaim rows whose 14 days are up**.
   *
   * It enforces nothing. `findByTokenHash` already denies an expired session on read, which is what
   * makes the ceiling on a stolen cookie real; this is storage housekeeping, and a run that never
   * happened would cost rows rather than safety. That is exactly why it is cron's and not a
   * guard's.
   *
   * `limit` bounds one run, for the reason the Buffer sweep's does: a housekeeping task competing
   * with request traffic for one pool must not be able to become an incident. What it does not
   * reclaim this run, it reclaims the next.
   */
  async deleteExpired(now: Date, limit: number): Promise<number> {
    const doomed = this.#db
      .select({ id: sessions.id })
      .from(sessions)
      .where(lte(sessions.expiresAt, now))
      .orderBy(asc(sessions.expiresAt))
      .limit(limit);
    const rows = await this.#db
      .delete(sessions)
      .where(inArray(sessions.id, doomed))
      .returning({ id: sessions.id });
    return rows.length;
  }

  async markAuthenticated(sessionId: string, at: Date): Promise<number> {
    const rows = await this.#db
      .update(sessions)
      .set({ authenticatedAt: at, updatedAt: at })
      .where(eq(sessions.id, sessionId))
      .returning({ id: sessions.id });
    return rows.length;
  }
}
