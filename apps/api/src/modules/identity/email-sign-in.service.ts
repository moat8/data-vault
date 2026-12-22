import { Injectable, Logger } from "@nestjs/common";
import { EMAIL_SIGN_IN_LINK_PATH } from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { ApiError } from "../../platform/http/api-error.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import { EmailSignInMailer } from "./email-sign-in.mailer.js";
import { EmailSignInRateLimit } from "./email-sign-in-rate-limit.js";
import { mintEmailSignInToken, openEmailSignInToken } from "./email-sign-in-token.js";
import { type SignInOutcome, SignInService } from "./sign-in.service.js";
import { EmailSignInTokensRepository } from "./unscoped/email-sign-in-tokens.repository.js";

/**
 * **Sign-in by email, both halves**.
 *
 * The two halves are deliberately asymmetric, and the asymmetry is the design:
 *
 * - **`request` touches no row and answers `200` whatever happens.** Not for tidiness — because any
 *   observable difference between "that address has an Account" and "it does not" is the oracle a
 *   sign-in form must not be. So: no lookup, no insert, and the per-address limit refuses *silently*
 *   [`email-sign-in-rate-limit.ts`]. The only two answers that are not `200` are about this
 *   deployment (`503`, no relay) or about this caller (`429`, too many requests from one IP) — never
 *   about the address.
 * - **`confirm` is the one public write**, and it is where every refusal
 *   lives: `400 invalid_token`, `410 link_expired`, `409 link_used`. All three need a token in hand,
 *   so none of them tells a stranger anything either.
 *
 * The session it ends with is **the same session Google's callback issues** — same
 * `SessionService.issue`, same 14 days, no sliding renewal. A second kind of session
 * for a second door would be a second thing to revoke.
 */

/**
 * Trim and lower-case, in one place [D2]. The address is a key from here on, never display text.
 *
 * The trim is belt-and-braces rather than a path that carries traffic: `emailSignInRequestSchema` is
 * `z.email()`, which refuses a padded address outright, so a body with spaces around it never
 * reaches this function. D2 asks for both halves and both are here — the lower-casing is the one
 * that does the work, and it has to agree exactly with `accounts_email_lower_key`.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * `SignInOutcome` plus the one thing the caller needs to finish the compensation `confirm` cannot
 * finish on its own: the `jti` it just burned, so a failure past this point can still be undone.
 */
export interface EmailSignInConfirmOutcome extends SignInOutcome {
  readonly jti: string;
}

@Injectable()
export class EmailSignInService {
  readonly #logger = new Logger(EmailSignInService.name);
  readonly #config: ConfigService;
  readonly #database: DatabaseService;
  readonly #mailer: EmailSignInMailer;
  readonly #limits: EmailSignInRateLimit;
  readonly #signIn: SignInService;

  constructor(
    config: ConfigService,
    database: DatabaseService,
    mailer: EmailSignInMailer,
    limits: EmailSignInRateLimit,
    signIn: SignInService,
  ) {
    this.#config = config;
    this.#database = database;
    this.#mailer = mailer;
    this.#limits = limits;
    this.#signIn = signIn;
  }

  /**
   * Mints a link and mails it — or does not, and says nothing about which.
   *
   * The order is the argument: the deployment's own answer first (`503`), then this caller's
   * (`429`), then the address's, which is silent. A limit checked after the mail went out would be
   * no limit at all, and a `503` checked after the limits would spend a caller's window on a
   * deployment that could never have sent anything.
   *
   * `tipsOptOut` is sealed into the link beside the address, and read nowhere else: it
   * changes what the link carries, never whether it is sent.
   */
  async request(input: {
    readonly email: string;
    readonly tipsOptOut?: boolean;
    readonly clientIp: string | null;
  }): Promise<void> {
    if (!this.#mailer.isConfigured && !this.#config.config.isDevelopment) {
      // [D5, D6] No relay outside development. Said plainly rather than pretended away: answering
      // `200` here would tell somebody to go and wait for a message that cannot be sent.
      throw new ApiError(503, "email_sign_in_unavailable", "Sign-in by email is not available right now.");
    }

    this.#limits.consumeIp(input.clientIp);

    const email = normalizeEmail(input.email);
    if (!this.#limits.mayMail(email)) return;

    const minted = mintEmailSignInToken(email, this.#config.config.sessionSecret, new Date(), {
      tipsOptOut: input.tipsOptOut === true,
    });
    try {
      await this.#mailer.send({ to: email, url: this.#linkFor(minted.token) });
    } catch (cause) {
      // ⚠ **A relay that refuses is still a `200`** [D3: `request` answers `200 {sent: true}`, full
      // stop]. This is not tidying an error away: the contract has exactly three answers and
      // `internal_error` is not one of them, so a relay outage would otherwise reach the SPA as its
      // "unknown failure" branch — and the state it describes is one this deployment has actually
      // been in (`550 5.7.1 Invalid credentials for relay` on the dev VM, D7).
      //
      // It stays honest in three ways. It is **not** an oracle: the answer does not depend on the
      // address, because it does not depend on anything. The failure is **logged**, so an operator
      // gets a safe failure code and code location. And "no relay at all" is the louder answer above
      // — `503` — because that is a deployment saying it cannot do this, rather than one attempt
      // failing.
      this.#logger.error({ operation: "email_sign_in_delivery", ...safeErrorForLog(cause) });
    }
  }

  /**
   * Spends a link and resolves the Account behind it [D3, D4]. The caller issues the session.
   *
   * The order here is the security property. The token is opened first, so an expired or forged
   * value never reaches the database; the `jti` is burned **before** the Account is resolved, so a
   * link that is going to create an Account cannot create two by being clicked twice; and only then
   * does anything look an address up — which is why the existence of an Account is not observable
   * anywhere before this point.
   */
  async confirm(input: { readonly token: string; readonly clientIp: string | null }): Promise<EmailSignInConfirmOutcome> {
    const opened = openEmailSignInToken(input.token, this.#config.config.sessionSecret);
    const tokens = new EmailSignInTokensRepository(this.#database.db);

    const burned = await tokens.burn({ jti: opened.jti, expiresAt: opened.expiresAt });
    if (!burned) {
      throw new ApiError(409, "link_used", "This sign-in link has already been used. Ask for a new one.");
    }

    try {
      const outcome = await this.#signIn.resolveByEmail(opened.email, {
        clientIp: input.clientIp,
        tipsOptOut: opened.tipsOptOut,
      });
      return { ...outcome, jti: opened.jti };
    } catch (cause) {
      // ⚠ **The compensation, and why the burn is still first.**
      //
      // Burning before resolving is what stops two simultaneous clicks creating two Accounts, so the
      // order stays. What it cost until this `catch` existed was a link destroyed by a failure that
      // created nothing: `resolveByEmail` refusing on the registration rate limit (10 new Accounts
      // per IP per hour) spent the link *and* left the person unable to obtain a working one from
      // the same network for an hour — a dead end with no message that explains it.
      //
      // `resolveByEmail` is atomic — the Account and its Vault are one transaction — so a throw here
      // means nothing was written, and the link is genuinely unspent. Releasing the row restores
      // that fact. Best effort: if the release itself fails there is nothing further to do, and the
      // caller must still see the original refusal rather than a second one about bookkeeping.
      await this.#release(opened.jti, tokens);
      throw cause;
    }
  }

  /**
   * Releases a spent `jti`, best-effort — the same compensation `confirm` applies to itself above,
   * exposed for the one caller outside this class that can still need it after a *successful*
   * `confirm`: `AuthController.confirmEmailSignIn`, if issuing the
   * session or writing its cookies throws once the Account is already resolved. By then the Account
   * exists either way — released or not, a retried link lands on the very same one — so releasing
   * only turns a `409 link_used` on the retry back into a working sign-in.
   */
  async release(jti: string): Promise<void> {
    await this.#release(jti, new EmailSignInTokensRepository(this.#database.db));
  }

  async #release(jti: string, tokens: EmailSignInTokensRepository): Promise<void> {
    try {
      await tokens.release(jti);
    } catch (cause) {
      this.#logger.error({ operation: "email_sign_in_release", ...safeErrorForLog(cause) });
    }
  }

  /**
   * `${PUBLIC_ORIGIN}${EMAIL_SIGN_IN_LINK_PATH}?token=…` — an **SPA** route, not an API one [D3].
   * The page it opens shows a button; a `GET` spends nothing, because SafeLinks and antivirus
   * scanners follow links in mail and a link that signed you in by being fetched would be spent
   * before it arrived.
   */
  #linkFor(token: string): string {
    const origin = this.#config.config.publicOrigin;
    if (!origin) {
      // Required outside development [`config.schema.ts`], so this is a development boot with no
      // `PUBLIC_ORIGIN` — a misconfiguration rather than a refusal, and the same `500` the OIDC
      // callback answers when it cannot build its own redirect.
      throw new ApiError(500, "internal_error", "Internal server error");
    }
    return `${origin.replace(/\/$/, "")}${EMAIL_SIGN_IN_LINK_PATH}?token=${encodeURIComponent(token)}`;
  }
}
