import { Injectable, Logger } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import { ConfigService } from "../../platform/config/config.service.js";
import type { VerifiedIdentity } from "./google-oidc.service.js";
import { RegistrationRateLimit } from "./registration-rate-limit.js";
import { AccountsRepository } from "./unscoped/accounts.repository.js";
import { VaultsRepository } from "./unscoped/vaults.repository.js";

/**
 * Turning a **verified identity** into an Account and its Vault — the only place either row is ever
 * created.
 *
 * There are two verified identities now: a Google
 * `id_token` whose signature we checked, and an email address sealed into a magic link this server
 * minted fifteen minutes ago. Both arrive here, both find or create exactly one Account, and both
 * pay the same registration rate limit on the creating branch. They are two doors and one room —
 * which is the whole reason `resolveByEmail` lives beside `resolve` rather than in the module that
 * handles links.
 *
 * **Registration is open**: any Google account with a verified email creates an
 * Account. No allowlist, no invite, no domain restriction. That is a decision, not an inherited
 * default. The obligation it carries — **a per-IP rate limit on the account-creating
 * branch** — is enforced here, in the one method that creates an Account, rather than in the
 * controller: a second caller of `resolve` would otherwise be a second, unlimited door
 * [`registration-rate-limit.ts`].
 *
 * **Nothing seeds an Account, in any environment**. There is no `SEED_USER_*`, no
 * dev-admin fixture and no migration that inserts a row. The integration suite creates its test
 * data by driving a real sign-in through `/api/auth/google/callback` against a local issuer, which is
 * this code path and not a parallel one.
 */

export interface SignInOutcome {
  readonly accountId: string;
  readonly vaultId: string;
  /** The address the Account was resolved by — the one a welcome mail goes to when `created`. */
  readonly email: string;
  /** True only when this call wrote the rows — the branch the rate limit sits on. */
  readonly created: boolean;
  /**
   * Whether the Account wants no tips and offers by email: the sign-up choice when
   * `created`, the stored one (`tips_opted_out_at`) otherwise — never the flag of a later sign-in.
   */
  readonly tipsOptedOut: boolean;
}

/** Everything `resolve` needs that is not the identity. `clientIp` is a counter key, never a right. */
export interface SignInContext {
  readonly clientIp: string | null;
  /**
   * Whether an Account this call creates starts opted out of tips and offers. Applied
   * only on the creating branch: an existing Account keeps the choice it has. Required, so every
   * caller says it: the sign-in screen's own choice on its two doors (`google/start`, the email
   * link), and `true` on any path that never offered that choice — a full-page step-up, a fixture.
   */
  readonly tipsOptOut: boolean;
}

/** Postgres `unique_violation`. Two first sign-ins for one `google_sub` can race; see below. */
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

@Injectable()
export class SignInService {
  readonly #logger = new Logger(SignInService.name);
  readonly #database: DatabaseService;
  readonly #registrationLimit: RegistrationRateLimit;

  constructor(database: DatabaseService, registrationLimit: RegistrationRateLimit, private readonly config: ConfigService) {
    this.#database = database;
    this.#registrationLimit = registrationLimit;
  }

  /**
   * Resolves a verified identity to its Account, creating the Account **and its Vault in one
   * transaction** if this is a first sign-in.
   *
   * ## The transaction is the point, not a nicety
   *
   * An Account with no Vault is a principal that resolves to no tenant: it can sign in and reach
   * nothing, and no later code path creates the missing Vault, because this is the only place a
   * Vault is created.
   * If the second insert fails, the first must not survive — so both go through one `tx`, and the
   * integration suite proves it by breaking the *second* insert with a real database constraint
   * and asserting `accounts` is empty afterwards.
   *
   * ## A second sign-in creates neither row
   *
   * `google_sub` is unique, so the lookup below finds the existing Account and this
   * method returns it with `created: false`. The email is refreshed from Google, which is the
   * source of truth for it; nothing else about the Account changes and no Vault is created — the
   * session opens on the Account's oldest Vault. That includes the tips opt-out:
   * `context.tipsOptOut` is a sign-up choice, and this is not a sign-up.
   *
   * ## Where the rate limit sits, and where it does not
   *
   * Below the "is this a returning Account" lookup and above the transaction: a returning user is
   * never throttled, because a sign-in that writes nothing is not what registration throttling
   * is about. The counter is consumed *before* the insert, so an attempt that the database then
   * refuses still counts [`registration-rate-limit.ts`].
   */
  async resolve(identity: VerifiedIdentity, context: SignInContext): Promise<SignInOutcome> {
    const existing = await this.#findExisting(identity);
    if (existing) return existing;

    this.#registrationLimit.consume(context.clientIp);

    const tipsOptedOut = context.tipsOptOut;
    try {
      return await this.#database.db.transaction(async (tx) => {
        const account = await new AccountsRepository(tx).create({
          googleSub: identity.googleSub,
          email: identity.email,
          tipsOptedOut,
        });
        const vault = await new VaultsRepository(tx).create(account.id);
        if (!this.config.config.billingEnabled) await new AccountsRepository(tx).completePlanChoice(account.id, new Date());
        return { accountId: account.id, vaultId: vault.id, email: identity.email, created: true, tipsOptedOut };
      });
    } catch (error) {
      // Two first sign-ins for the same Google account, in flight at once: one transaction wins
      // the unique index and the other lands here. The loser re-reads rather than retrying the
      // insert — the winner's rows are committed by then, and an upsert would have hidden the
      // fact that only one of these calls created anything (which the rate limit counts).
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.#findExisting(identity);
      if (raced) return raced;
      throw error;
    }
  }

  /**
   * **Would `resolve` land on this Account?** Asked by the step-up window before anything is written: the same two lookups `#findExisting` makes, in its order, and
   * nothing more — no Account is created and no `google_sub` attached. The window only ever confirms
   * the Account that opened it; a different Google identity changes nothing there, where the
   * full-page flow would sign the browser in as that identity (and create its Account if it had none).
   */
  async resolvesTo(identity: VerifiedIdentity, accountId: string): Promise<boolean> {
    const accounts = new AccountsRepository(this.#database.db);
    const account =
      (await accounts.findByGoogleSub(identity.googleSub)) ?? (await accounts.findByEmail(identity.email));
    return account?.id === accountId;
  }

  /**
   * The same thing for an address out of a magic link [D2, D3].
   *
   * There is no `VerifiedIdentity` here and there must not be a synthetic one: the token carries an
   * address and nothing else, and inventing a `googleSub` to reuse `resolve` would put a value in
   * the column whose whole job is to say *"Google knows this person by this id"*.
   *
   * The lookup is by address only. A Google Account with the same address is found by it and
   * returned — that is D2's *"the same verified email is the same Account"*, read from the other
   * side — and no `google_sub` is touched: this call proves control of a mailbox, which is not
   * evidence about anybody's Google identity.
   *
   * The rate limit sits exactly where `resolve` puts it: below the returning-user lookup, above the
   * transaction. Signing in again by link is not throttled here; creating an Account is.
   */
  async resolveByEmail(email: string, context: SignInContext): Promise<SignInOutcome> {
    const existing = await this.#outcomeForEmail(email);
    if (existing) return existing;

    this.#registrationLimit.consume(context.clientIp);

    const tipsOptedOut = context.tipsOptOut;
    try {
      return await this.#database.db.transaction(async (tx) => {
        const account = await new AccountsRepository(tx).create({ googleSub: null, email, tipsOptedOut });
        const vault = await new VaultsRepository(tx).create(account.id);
        if (!this.config.config.billingEnabled) await new AccountsRepository(tx).completePlanChoice(account.id, new Date());
        return { accountId: account.id, vaultId: vault.id, email, created: true, tipsOptedOut };
      });
    } catch (error) {
      // Two links for one new address, confirmed at once: `accounts_email_lower_key` picks a winner
      // and the loser re-reads, exactly as the `google_sub` race below does.
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.#outcomeForEmail(email);
      if (raced) return raced;
      throw error;
    }
  }

  async #findExisting(identity: VerifiedIdentity): Promise<SignInOutcome | undefined> {
    const db = this.#database.db;
    const accountsRepository = new AccountsRepository(db);
    // [D2] Two lookups: `google_sub` first, then the address. The second finds an Account a magic
    // link created — it has no `google_sub` — which is the same person arriving through the other
    // door with the address Google verified.
    const account =
      (await accountsRepository.findByGoogleSub(identity.googleSub)) ??
      (await accountsRepository.findByEmail(identity.email));
    if (!account) return undefined;

    // `attachGoogleSub` refuses to overwrite one that is already set, so an Account that belongs to
    // a different Google identity keeps it and simply signs in by address.
    if (account.googleSub === null) {
      await this.#refresh(() => accountsRepository.attachGoogleSub(account.id, identity.googleSub));
    }
    if (account.email !== identity.email) {
      await this.#refresh(() => accountsRepository.updateEmail(account.id, identity.email));
    }

    const vault = await new VaultsRepository(db).findFirstByAccountId(account.id);
    if (!vault) {
      // Unreachable through this code path — the transaction above makes it so — and therefore
      // worth failing loudly on rather than repairing. A repair here would be the one place that
      // creates a Vault outside the transaction, which is how the invariant would rot.
      throw new Error(`account ${account.id} has no vault — the sign-in transaction's invariant is broken`);
    }

    return {
      accountId: account.id,
      vaultId: vault.id,
      email: identity.email,
      created: false,
      tipsOptedOut: account.tipsOptedOutAt !== null,
    };
  }

  /**
   * ⚠ **The two writes above are *refreshes*, and a refresh may never fail a sign-in.**
   *
   * By the time either runs, the Account is already resolved — the person is signed in, and these
   * only bring a display value or a second identity up to date. Both can now collide with a unique
   * index, which they could not before [D2 added `accounts_email_lower_key`]:
   *
   * - `updateEmail`: Google's email for `sub=G1` changed to an address another Account already
   *   holds — a magic-link Account for the same mailbox, most likely. Merging two Accounts is not
   *   this method's decision (and is nobody's, yet), so the row keeps the email it has.
   * - `attachGoogleSub`: another request inserted that `sub` between the lookup above and this
   *   write. The winner's row is the Google identity; this one keeps signing in by address.
   *
   * In both cases the *correct* outcome is the sign-in that would have happened anyway, with the
   * refresh skipped — never a `500` on the callback, which is what an unhandled `23505` was. It is
   * logged rather than swallowed silently: an operator seeing it repeatedly is seeing two Accounts
   * that want to be one, which is a decision waiting to be made, not a bug in this file.
   */
  async #refresh(write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      this.#logger.warn(
        "a sign-in refresh collided with a unique index and was skipped — the sign-in itself is unaffected",
      );
    }
  }

  /** The address lookup, and the same Vault invariant. `undefined` means "no Account yet". */
  async #outcomeForEmail(email: string): Promise<SignInOutcome | undefined> {
    const db = this.#database.db;
    const account = await new AccountsRepository(db).findByEmail(email);
    if (!account) return undefined;

    const vault = await new VaultsRepository(db).findFirstByAccountId(account.id);
    if (!vault) {
      throw new Error(`account ${account.id} has no vault — the sign-in transaction's invariant is broken`);
    }

    return { accountId: account.id, vaultId: vault.id, email, created: false, tipsOptedOut: account.tipsOptedOutAt !== null };
  }
}
