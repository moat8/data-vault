import { Injectable } from "@nestjs/common";
import { STEP_UP_EMAIL_LINK_PATH } from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { ApiError } from "../../platform/http/api-error.js";
import { constantTimeEquals } from "../../platform/http/sealed-cookie.js";
import { EmailSignInMailer } from "./email-sign-in.mailer.js";
import { EmailSignInRateLimit } from "./email-sign-in-rate-limit.js";
import type { AuthenticatedSession } from "./session.service.js";
import { SessionService } from "./session.service.js";
import {
  isStepUpBrowserNonce,
  mintStepUpBrowserNonce,
  mintStepUpEmailToken,
  openStepUpEmailToken,
  stepUpBrowserHash,
} from "./step-up-email-token.js";
import { AccountsRepository } from "./unscoped/accounts.repository.js";
import { EmailSignInTokensRepository } from "./unscoped/email-sign-in-tokens.repository.js";

/**
 * **Confirming it is you by email**  — the second door beside Google's,
 * and the only one for an Account whose mailbox is not a Google account.
 *
 * ## Why this is not a weaker door than Google's
 *
 * Because a stronger one does not exist to protect. Sign-in by email is already open to **every**
 * Account and resolves to it by address [`sign-in.service.ts`, D2]: whoever controls the mailbox can
 * mint a brand-new session, recently authenticated by definition, without any of this. A step-up
 * link proves exactly what that sign-in proves — control of the mailbox — and asks for more: it has
 * to be opened **in the browser that asked for it**. A stolen session cookie alone must not mint a durable credential) holds. the thief can ask
 * for a link, and it goes to the owner's mailbox, bound to a browser the owner is not using.
 *
 * ## Why the session alone was not enough
 *
 * The first cut bound the link to the session id and the Account, and called that "a session the
 * owner does not hold". For the one case §6 exists for, the owner **does** hold it: a thief with a
 * stolen cookie shares the session id with the owner, whose browser still carries it. The thief
 * presses *Email me a link*; the owner opens the unexpected mail in their own browser; the page
 * confirms as it opens, the session check passes, and `authenticated_at` moves on the shared row —
 * for the thief. So `request` also sets a nonce in an `HttpOnly` `__Host-` cookie
 * (`stepUpCookie`, `…_stepup`) and seals its hash into the link, and `confirm` wants both. The
 * cookie is written by the asking browser's own request, so nothing else — the owner's browser
 * included — holds it, and a cookie thief who took it too took it from a browser that is already
 * the thief's.
 *
 * A second link asked for while the cookie is still there reuses its nonce rather than minting a
 * new one, so *Send another link* does not break the one already in the mailbox; `Max-Age` restarts
 * at the link's fifteen minutes. A spent link expires it.
 *
 * ## The two halves
 *
 * - **`request`** mails the Account's own address. It takes no address as input, so it cannot be
 *   pointed at anyone else's mailbox, and it answers with that address shortened so the dialog can
 *   say where to look. It is authenticated, so there is no oracle to guard against and the limits
 *   are said out loud: the sign-in link's per-IP window, and its per-address one as a `429` rather
 *   than silence — a person waiting on a dialog for a message that was never sent is worse off than
 *   one told to wait a minute.
 * - **`confirm`** opens the token, refuses a link bound to another session or another browser
 *   **before** spending it (opened in the right browser it still works), burns `jti` in the sign-in links' table, and only
 *   then stamps `authenticated_at` forward on the session — the same one write Google's step-up makes.
 */

/** `ada@example.com` → `a…@example.com`: where to look, without printing the whole address. */
export function shortenAddress(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "your email address";
  return `${email.slice(0, 1)}…${email.slice(at)}`;
}

@Injectable()
export class StepUpEmailService {
  readonly #config: ConfigService;
  readonly #database: DatabaseService;
  readonly #mailer: EmailSignInMailer;
  readonly #limits: EmailSignInRateLimit;
  readonly #sessions: SessionService;

  constructor(
    config: ConfigService,
    database: DatabaseService,
    mailer: EmailSignInMailer,
    limits: EmailSignInRateLimit,
    sessions: SessionService,
  ) {
    this.#config = config;
    this.#database = database;
    this.#mailer = mailer;
    this.#limits = limits;
    this.#sessions = sessions;
  }

  /**
   * Mails a step-up link to the Account's own address. Answers that address, shortened, and the
   * browser nonce the caller sets as a cookie — the one presented, when it is still there.
   */
  async request(
    session: AuthenticatedSession,
    clientIp: string | null,
    presentedNonce: string | undefined,
  ): Promise<{ readonly to: string; readonly nonce: string }> {
    if (!this.#mailer.isConfigured && !this.#config.config.isDevelopment) {
      throw new ApiError(503, "email_sign_in_unavailable", "Email is not available on this server right now.");
    }

    this.#limits.consumeIp(clientIp);

    const account = await new AccountsRepository(this.#database.db).findById(session.accountId);
    if (!account) {
      // A session row outlives nothing it belongs to — the Account delete cascades — so this is a
      // row deleted between the guard and here. The honest answer is the one the guard would give.
      throw new ApiError(401, "unauthorized", "Authentication required");
    }

    if (!this.#limits.mayMail(account.email)) {
      throw new ApiError(429, "rate_limited", "Too many links asked for just now. Wait a minute.", {
        retry_after_seconds: 60,
      });
    }

    const nonce = isStepUpBrowserNonce(presentedNonce) ? presentedNonce : mintStepUpBrowserNonce();
    const minted = mintStepUpEmailToken(
      { sessionId: session.sessionId, accountId: session.accountId, browser: stepUpBrowserHash(nonce) },
      this.#config.config.sessionSecret,
    );
    try {
      await this.#mailer.send({ to: account.email, url: this.#linkFor(minted.token), kind: "step-up" });
    } catch (cause) {
      // Unlike the sign-in link, a refusing relay is said: the person is signed in, waiting on a
      // dialog for this message, and there is no oracle here for silence to protect.
      throw new ApiError(503, "email_sign_in_unavailable", "Email is not available on this server right now.", undefined, { cause });
    }
    return { to: shortenAddress(account.email), nonce };
  }

  /** Spends a link opened by the session and browser it was minted for, and moves that session's clock. */
  async confirm(session: AuthenticatedSession, token: string, presentedNonce: string | undefined): Promise<void> {
    const opened = openStepUpEmailToken(token, this.#config.config.sessionSecret);

    const sameBrowser =
      isStepUpBrowserNonce(presentedNonce) && constantTimeEquals(stepUpBrowserHash(presentedNonce), opened.browser);
    if (opened.sessionId !== session.sessionId || opened.accountId !== session.accountId || !sameBrowser) {
      // Before the burn, deliberately: this is the right link in the wrong browser — the owner's own,
      // under a stolen session, among them — and opened where it was asked for it must still work.
      throw new ApiError(
        403,
        "step_up_other_session",
        "This link was asked for in another browser. Open it there.",
      );
    }

    const burned = await new EmailSignInTokensRepository(this.#database.db).burn({
      jti: opened.jti,
      expiresAt: opened.expiresAt,
    });
    if (!burned) {
      throw new ApiError(409, "link_used", "This link has already been used.");
    }

    await this.#sessions.markAuthenticatedNow(session.sessionId);
  }

  /** `${PUBLIC_ORIGIN}${STEP_UP_EMAIL_LINK_PATH}?token=…` — an SPA route, for the sign-in link's reason. */
  #linkFor(token: string): string {
    const origin = this.#config.config.publicOrigin;
    if (!origin) {
      throw new ApiError(500, "internal_error", "Internal server error");
    }
    return `${origin.replace(/\/$/, "")}${STEP_UP_EMAIL_LINK_PATH}?token=${encodeURIComponent(token)}`;
  }
}
