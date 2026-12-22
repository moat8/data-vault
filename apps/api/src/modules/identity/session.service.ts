import { randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { ResolvedPrincipal } from "../../platform/db/scope/vault-scope.js";
import { expireCookie, readCookie, serializeCookie } from "../../platform/http/cookies.js";
import type { SessionRow, SignInMethod } from "./sessions.table.js";
import { sha256Hex } from "./credential-hash.js";
import { SessionsRepository } from "./unscoped/sessions.repository.js";

/**
 * The session: **an opaque, revocable row**. 48 random bytes go into the cookie and
 * only their SHA-256 is stored, so the database never holds anything replayable; identity comes
 * from the row, nothing is signed, and there are no claims.
 *
 * Three rules that are absences, and each is load-bearing:
 *
 * - **14 days absolute.** One number, one place — the constant below.
 * - **No sliding renewal.** `expires_at` is written once and never updated. Sliding renewal is
 *   what removes the ceiling from a stolen cookie: the cookie an attacker keeps using would be
 *   the cookie that never expires.
 * - **No idle timeout.** It would cost a write on every request to defend against what `__Host-`,
 *   `HttpOnly`, `Secure` and immediate revocability already defend against.
 *
 * Cookie attributes come from `platform/config`, where `Secure` and the `__Host-` prefix are
 * **startup invariants** — this class consumes them and never re-decides one per write. The
 * prototype's bug was exactly that: `Secure` computed from `NODE_ENV` at cookie-write time, which
 * made compliance a coincidence of deployment.
 */

/** The one number. */
export const SESSION_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

const SESSION_TOKEN_BYTES = 48;

export interface IssuedSession {
  readonly sessionId: string;
  /** The plaintext token. Held only long enough to be written into a `Set-Cookie`. */
  readonly token: string;
  readonly expiresAt: Date;
}

/** What a valid cookie resolves to. `vaultId` is what a guard turns into a `VaultScope`. */
export interface AuthenticatedSession {
  readonly sessionId: string;
  readonly accountId: string;
  readonly vaultId: string;
  readonly authenticatedAt: Date;
  readonly expiresAt: Date;
  /** How it was signed in; `null` for a row from before the column. */
  readonly signInMethod: SignInMethod | null;
  /** Whether the Account has a Google identity — which step-up doors exist. */
  readonly googleLinked: boolean;
}

@Injectable()
export class SessionService {
  readonly #database: DatabaseService;
  readonly #config: ConfigService;

  constructor(database: DatabaseService, config: ConfigService) {
    this.#database = database;
    this.#config = config;
  }

  /**
   * Mints a session for an Account that has just completed the OIDC flow.
   *
   * `authenticatedAt` is set to **now**, not to the token's `auth_time`.
   */
  async issue(input: {
    readonly accountId: string;
    /** The Vault the session opens on — the sign-in outcome's, which is the Account's oldest. */
    readonly vaultId: string;
    readonly ip: string | null;
    readonly userAgent: string | null;
    /** Which door this sign-in came through. */
    readonly method: SignInMethod;
  }): Promise<IssuedSession> {
    const token = randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_MS);

    const row = await new SessionsRepository(this.#database.db).create({
      accountId: input.accountId,
      vaultId: input.vaultId,
      tokenSha256: sha256Hex(token),
      authenticatedAt: now,
      expiresAt,
      ip: input.ip,
      userAgent: input.userAgent,
      signInMethod: input.method,
    });

    return { sessionId: row.id, token, expiresAt };
  }

  /**
   * Resolves a presented cookie to a session, or to `undefined`. **Fail closed** — every failure
   * (no cookie, unknown hash, expired row) returns `undefined`, and no branch returns a partially
   * resolved principal a caller might mistake for a valid one.
   *
   * Deleting the row denies the very next request because this is a read of the row, on every
   * request, with no cache in front of it. That is the whole reason the session is not a JWT.
   */
  async authenticate(cookieHeader: string | undefined): Promise<AuthenticatedSession | undefined> {
    const token = readCookie(cookieHeader, this.#config.config.sessionCookie.name);
    if (!token) return undefined;

    const row = await new SessionsRepository(this.#database.db).findByTokenHash(sha256Hex(token));
    if (!row) return undefined;
    if (row.expiresAt.getTime() <= Date.now()) return undefined;

    return row;
  }

  /**
   * **Logout**: deletes this session row and nothing else. Returns the number of rows
   * removed, which is 0 or 1 and never more — the caller asserts on it rather than trusting a void.
   *
   * **A Device token is not a session and is not touched here.** A Device is a separate principal,
   * enrolled by a separate deliberate act, holding its own revocable credential; a dashboard logout
   * that stopped a laptop syncing would be a defect, not a security measure. When
   * `devices` exists, do not add its revocation to this method or to `terminateAll` below — the
   * next reader's instinct will be to "fix" the omission, and this paragraph is the answer.
   */
  async logout(sessionId: string): Promise<number> {
    return await new SessionsRepository(this.#database.db).deleteById(sessionId);
  }

  /** The Account's live sessions, newest first. Expired rows wait for cron and are not shown. */
  async listForAccount(accountId: string): Promise<SessionRow[]> {
    return await new SessionsRepository(this.#database.db).listLiveForAccount(accountId, new Date());
  }

  /**
   * **Signs one session of the Account out** — the per-browser control beside terminate-all. `0` for
   * an unknown id and for another Account's alike. Device tokens are untouched, per `logout` above.
   */
  async revokeForAccount(accountId: string, sessionId: string): Promise<number> {
    return await new SessionsRepository(this.#database.db).deleteForAccount(accountId, sessionId);
  }

  /**
   * **Terminate every session of the Account**  — the separate control, including the
   * one making the request. Logout-ends-everything was considered and refused: signing out of a
   * borrowed browser should not sign you out of your own, so this is a thing a person asks for.
   *
   * Never gated behind step-up: a defensive action that stops working in the moment
   * it is needed is not a control. Device tokens are untouched, per `logout` above.
   */
  async terminateAll(accountId: string): Promise<number> {
    return await new SessionsRepository(this.#database.db).deleteAllForAccount(accountId);
  }

  /**
   * Stamps `authenticated_at` forward on an existing session — what a completed `max_age=0` flow
   * does. The session itself continues: same row, same token, same `expires_at`.
   *
   * Rotating the token here instead was considered and refused. A rotation would instead retire the row a
   * step-up was meant to confirm, and would break any state bound to it.
   */
  async markAuthenticatedNow(sessionId: string): Promise<void> {
    await new SessionsRepository(this.#database.db).markAuthenticated(sessionId, new Date());
  }

  /**
   * The bridge to `platform/db/scope`: a resolved session is a principal, and a principal is the
   * **only** input that mints a `VaultScope`. It lives here because the shape
   * of a session principal belongs to the module that issues sessions.
   */
  static principalOf(session: AuthenticatedSession): ResolvedPrincipal {
    return { kind: "session", vaultId: session.vaultId };
  }

  /** `Set-Cookie` for a freshly issued session. Attributes come from config, never from here. */
  sessionCookieHeader(session: IssuedSession): string {
    const { name, secure } = this.#config.config.sessionCookie;
    return serializeCookie({
      name,
      value: session.token,
      path: "/",
      httpOnly: true,
      secure,
      // Explicit `Lax`, so Chrome's two-minute "Lax-allowing-unsafe" window —
      // which applies only to cookies with no `SameSite` at all — never opens. `Strict` is refused
      // system-wide: the OIDC callback is a cross-site top-level navigation.
      sameSite: "Lax",
      maxAge: Math.floor(SESSION_LIFETIME_MS / 1000),
    });
  }

  /** `Set-Cookie` that removes the session cookie. Logout pairs it with the row delete. */
  expiredSessionCookieHeader(): string {
    const { name, secure } = this.#config.config.sessionCookie;
    return expireCookie({ name, path: "/", httpOnly: true, secure, sameSite: "Lax" });
  }
}
