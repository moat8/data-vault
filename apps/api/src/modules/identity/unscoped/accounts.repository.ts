import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { isUuid, newUuidV7 } from "../../../platform/db/uuid.js";
import { type AccountRow, accounts } from "../accounts.table.js";

/**
 * ⚠ **`unscoped/` — the visible exception.**
 *
 * Every repository in this codebase takes a `VaultScope` as its first parameter. This directory
 * is where the ones that legitimately cannot live. The exception is spelled in the
 * **import path**, so a reviewer reading a handler sees `.../unscoped/accounts.repository.js` and
 * knows to ask why before reading a line of the body.
 *
 * `accounts` has no tenant because it *is* the tenant's root: a Vault belongs to an Account, so
 * scoping the Account table by Vault would be circular. Sessions join this directory for the
 * same reason — a session is looked up by its token hash *before* anything has been resolved.
 *
 * What that costs, and what pays it back: an unscoped repository is only safe because **nothing
 * here takes a caller-supplied identifier that selects between tenants**. `findById` takes an
 * account id the guard already resolved; there is no `list()`, and the one method that answers a
 * question about other Accounts — `analyticsObjectorsAmong`, one bit each — is fed by the analytics
 * queue alone (see its ⚠). The rule for adding a method here: if a request body or query could
 * reach the argument, it does not belong in `unscoped/`.
 *
 * ⚠ **`findByEmail` is the one that looks like it breaks that rule, and does not**. In sign-in its argument reaches it from two places, and neither is
 * request input: a JWKS-verified `id_token`'s `email` claim, and the address sealed inside a magic
 * link this server minted. `POST /api/auth/email/request` — the one route that *does* take an
 * address from a body — never calls it, and must not: it writes nothing and reads nothing, which is
 * what makes it safe to answer `200` to every address. A caller-supplied address reaching this
 * method over HTTP would turn it into the existence oracle the whole flow is shaped to avoid.
 * The trusted billing operator CLI also resolves an explicitly supplied address here.
 *
 * `apps/api/test/scope-first-parameter.test.ts` enforces the boundary from the other side — it
 * fails if a repository *outside* this directory has a scope-less method, and if a repository
 * *inside* it grows a `vaultId` parameter (a tenant smuggled past the type system).
 */

export interface CreateAccountInput {
  /**
   * Google's `sub` claim, from a JWKS-verified `id_token`. Never from a request body, and
   * **`null` when the Account is being created by an emailed link**  — that Account has never
   * met Google and has no subject id to record.
   */
  readonly googleSub: string | null;
  readonly email: string;
  /**
   * The sign-up choice to receive no tips and offers by email. `true` stamps
   * `tips_opted_out_at` with the creation time; `false` leaves it null.
   */
  readonly tipsOptedOut: boolean;
}

export class AccountsRepository {
  readonly #db: DbExecutor;

  /**
   * Takes the pooled handle *or* an open transaction [`DbExecutor`]. Sign-in constructs this over
   * a `tx`, because the Account and its Vault are written in one transaction.
   */
  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * Creates one Account. The id is minted here, so the caller — L1's callback handler, inside the transaction that also
   * creates the Vault — has it before the insert returns.
   *
   * **Nothing else in this codebase creates an Account**, and no environment seeds one. Tests reach this method the
   * same way production will.
   */
  async create(input: CreateAccountInput): Promise<AccountRow> {
    const now = new Date();
    const rows = await this.#db
      .insert(accounts)
      .values({
        id: newUuidV7(),
        googleSub: input.googleSub,
        email: input.email,
        tipsOptedOutAt: input.tipsOptedOut ? now : null,
        createdAt: now,
      })
      .returning();
    const row = rows[0];
    if (!row) {
      throw new Error("accounts.create inserted no row");
    }
    return row;
  }

  async findById(id: string): Promise<AccountRow | undefined> {
    const rows = await this.#db.select().from(accounts).where(eq(accounts.id, id)).limit(1);
    return rows[0];
  }

  /** The sign-in lookup: an existing `google_sub` means an existing Account. */
  async findByGoogleSub(googleSub: string): Promise<AccountRow | undefined> {
    const rows = await this.#db.select().from(accounts).where(eq(accounts.googleSub, googleSub)).limit(1);
    return rows[0];
  }

  /**
   * The second sign-in lookup [D2]. See the ⚠ above for where `email` may come from.
   *
   * `lower(email)` on both sides, matching `accounts_email_lower_key` exactly — the same expression
   * the unique index is built on, so this is an index scan and, more importantly, so a row the index
   * considers a duplicate is a row this lookup can find. The caller normalises first; the `lower()`
   * here is what makes the two agree even when it forgets.
   */
  async findByEmail(email: string): Promise<AccountRow | undefined> {
    const rows = await this.#db
      .select()
      .from(accounts)
      .where(sql`lower(${accounts.email}) = lower(${email})`)
      .limit(1);
    return rows[0];
  }

  /**
   * Records the Google identity on an Account that was created by an emailed link [D2].
   *
   * **Only ever called when `google_sub` is null**, and the `where` says so rather than trusting the
   * caller: an Account that already carries a subject id belongs to a Google identity, and silently
   * replacing it would be this code deciding that two Google accounts sharing one verified address
   * are the same person. They may well be — Google verified the address — but that is a fact about
   * the mailbox, and the row that already exists is the one that keeps its identity.
   */
  async attachGoogleSub(id: string, googleSub: string): Promise<AccountRow | undefined> {
    const rows = await this.#db
      .update(accounts)
      .set({ googleSub, updatedAt: new Date() })
      .where(sql`${accounts.id} = ${id} and ${accounts.googleSub} is null`)
      .returning();
    return rows[0];
  }

  /**
   * Google is the source of truth for the email, so a later sign-in refreshes it.
   *
   * `updatedAt` is set here rather than by a trigger — that is the convention, and this is its
   * first call site.
   */
  async updateEmail(id: string, email: string): Promise<AccountRow | undefined> {
    const rows = await this.#db
      .update(accounts)
      .set({ email, updatedAt: new Date() })
      .where(eq(accounts.id, id))
      .returning();
    return rows[0];
  }

  /**
   * Records or withdraws the Account's objection to product analytics. `id` is the session's Account, never a request's. An objection that already stands
   * keeps the time it was first made: saying it twice is not a new objection.
   */
  async setAnalyticsObjection(id: string, objected: boolean, at: Date): Promise<AccountRow | undefined> {
    const rows = await this.#db
      .update(accounts)
      .set({
        analyticsObjectedAt: objected ? sql`coalesce(${accounts.analyticsObjectedAt}, ${at})` : null,
        updatedAt: at,
      })
      .where(eq(accounts.id, id))
      .returning();
    return rows[0];
  }

  /** Session/verified-plan Account only; a retry preserves the first completion time. */
  async completePlanChoice(id: string, at: Date): Promise<AccountRow | undefined> {
    const rows = await this.#db.update(accounts).set({
      planChoiceCompletedAt: sql`coalesce(${accounts.planChoiceCompletedAt}, ${at})`, updatedAt: at,
    }).where(eq(accounts.id, id)).returning();
    return rows[0];
  }

  /**
   * The ids among these whose Account has objected to product analytics — the sender asks before
   * every batch.
   *
   * ⚠ **This one does answer a question about other Accounts, and that is why its argument must
   * never be request input.** The ids come from the analytics queue alone: Account ids the server
   * itself resolved from a session, a Device token or a Vault row. It reveals one bit per id — "this
   * Account objected" — to code that already holds those ids. A value that is not a UUID cannot be an
   * Account and is left out of the query rather than allowed to fail it.
   */
  async analyticsObjectorsAmong(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const candidates = [...new Set(ids.filter(isUuid).map((id) => id.toLowerCase()))];
    if (candidates.length === 0) return new Set();
    const rows = await this.#db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(inArray(accounts.id, candidates), isNotNull(accounts.analyticsObjectedAt)));
    return new Set(rows.map((row) => row.id));
  }
}
