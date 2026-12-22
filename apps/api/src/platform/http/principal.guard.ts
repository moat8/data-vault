import { HttpException, Inject, Injectable } from "@nestjs/common";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { VAULT_HEADER } from "@moat8/contract";
import { ConfigService } from "../config/config.service.js";
import { mintVaultScopeForResolvedPrincipal } from "../db/scope/vault-scope.js";
import type { ResolvedPrincipal } from "../db/scope/vault-scope.js";
import { ApiError } from "./api-error.js";
import { readCookie } from "./cookies.js";
import {
  assertCsrfToken,
  assertRequestOrigin,
  csrfCookieHeader,
  csrfTokenBelongsTo,
  isStateChangingMethod,
  mintCsrfToken,
} from "./csrf.js";
import { PUBLIC_ROUTE_METADATA } from "./public.decorator.js";
import {
  PLATFORM_AUTHENTICATOR, PLATFORM_SCOPE_METADATA, ANY_VAULT_METADATA,
  BEARER_AUTHENTICATOR,
  SESSION_AUTHENTICATOR,
  attachAuthenticatedRequest,
  readDeviceClientReport,
} from "./principal.js";
import type {
  PlatformAuthenticator,
  BearerAuthenticator,
  BearerPrincipal,
  SessionAuthenticator,
  SessionPrincipal,
} from "./principal.js";

/**
 * **The one global guard. Default deny.**
 *
 * Registered as an `APP_GUARD` in `app.module.ts` rather than by each entrypoint, so it is a
 * property of the module graph: a fifth entrypoint, or a module someone adds tomorrow, is guarded
 * because it is in the graph and not because whoever wrote it remembered. A route leaves the guard
 * only through an explicit `@Public("why")`, and `test/route-invariants.test.ts` asserts the whole
 * public list by name.
 *
 * The order below is not cosmetic:
 *
 * 1. **Public?** Answer immediately. A public route has no principal, so it has no scope and no
 *    CSRF obligation either — CSRF defends a cookie, and nothing here reads one.
 * 2. **Bearer before cookie.** A request carrying `Authorization: Bearer …` is a Device, and a
 *    Device is exempt from CSRF *by definition*. Checking bearer first also means a
 *    browser that happens to carry a session cookie cannot turn a bearer call into a cookie call.
 * 3. **Cookie ⇒ CSRF layers 2 and 3** on state-changing methods.
 * 4. **Scope, minted from the principal and nothing else**.
 *
 * **Fail closed on exception**: every path out of `canActivate` is either "a
 * principal and a scope are attached" or a thrown denial. There is no branch that returns `true`
 * without a scope, and no `catch` that degrades to unscoped — an unexpected failure becomes a
 * `500`, which is also a denial.
 */

interface GuardRequest {
  readonly method: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly ip?: string;
}

interface GuardResponse {
  append?(name: string, value: string): unknown;
  getHeader?(name: string): unknown;
  setHeader(name: string, value: string | string[]): unknown;
}

function bearerToken(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers.authorization;
  const value = typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : undefined;
  if (!value) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() || undefined;
}

function cookieHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers.cookie;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.join("; ");
  return undefined;
}

@Injectable()
export class PrincipalGuard implements CanActivate {
  readonly #reflector: Reflector;
  readonly #config: ConfigService;
  readonly #sessions: SessionAuthenticator;
  readonly #bearer: BearerAuthenticator;

  constructor(
    reflector: Reflector,
    config: ConfigService,
    @Inject(SESSION_AUTHENTICATOR) sessions: SessionAuthenticator,
    @Inject(BEARER_AUTHENTICATOR) bearer: BearerAuthenticator,
    @Inject(PLATFORM_AUTHENTICATOR) private readonly platform: PlatformAuthenticator,
  ) {
    this.#reflector = reflector;
    this.#config = config;
    this.#sessions = sessions;
    this.#bearer = bearer;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const publicReason = this.#reflector.getAllAndOverride<string | undefined>(PUBLIC_ROUTE_METADATA, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (publicReason !== undefined) return true;

    const http = context.switchToHttp();
    const request = http.getRequest<GuardRequest>();

    try {
      const requiredScope = this.#reflector.getAllAndOverride<string | undefined>(PLATFORM_SCOPE_METADATA, [context.getHandler(), context.getClass()]);
      if (requiredScope) {
        const token = bearerToken(request.headers);
        const application = token ? await this.platform.authenticate(token) : undefined;
        if (!application) throw new ApiError(401, "unauthorized", "Authentication required");
        if (!application.scopes.includes(requiredScope)) throw new ApiError(403, "forbidden", "Application scope required");
        const principal = {kind: "platform-application" as const, vaultId: application.vaultId};
        attachAuthenticatedRequest(request, {principal, scope: mintVaultScopeForResolvedPrincipal(principal), session: undefined, device: undefined, platform: application});
        return true;
      }
      const anyVault = this.#reflector.getAllAndOverride<boolean | undefined>(ANY_VAULT_METADATA, [context.getHandler(), context.getClass()]) === true;
      const principal = await this.#resolve(request, http.getResponse<GuardResponse>(), anyVault);
      attachAuthenticatedRequest(request as unknown as object, {
        principal: { kind: principal.kind, vaultId: principal.vaultId },
        scope: mintVaultScopeForResolvedPrincipal({ kind: principal.kind, vaultId: principal.vaultId }),
        session: principal.session,
        device: principal.device,
      });
      return true;
    } catch (cause) {
      if (cause instanceof HttpException) throw cause;
      // Anything unexpected — the database is down, a scope refused to mint, an authenticator
      // threw — is a denial, never a fallthrough. The reason is logged, not returned.
      throw new ApiError(500, "internal_error", "Internal server error", undefined, { cause });
    }
  }

  async #resolve(
    request: GuardRequest,
    response: GuardResponse,
    anyVault: boolean,
  ): Promise<
    ResolvedPrincipal & { session: SessionPrincipal | undefined; device: BearerPrincipal | undefined }
  > {
    const token = bearerToken(request.headers);
    const rawAuthorization = request.headers.authorization;
    const authorization = Array.isArray(rawAuthorization) ? rawAuthorization[0] : rawAuthorization;
    if (token === undefined && /^Bearer(?:\s|$)/i.test(authorization?.trim() ?? "")) throw new ApiError(401, "unauthorized", "Authentication required");
    if (token !== undefined) {
      const device = await this.#bearer.authenticate(token, readDeviceClientReport(request));
      if (!device) throw new ApiError(401, "unauthorized", "Authentication required");
      // No CSRF check, and no `Origin` requirement.  The CLI and desktop send no
      // `Origin` at all; a bearer token is presented deliberately and a third-party page cannot
      // present one. Exempt by definition, not by leniency.
      //
      // `device` travels on the request whole.
      return { kind: "device-token", vaultId: device.vaultId, session: undefined, device };
    }

    const session = await this.#sessions.authenticate(cookieHeader(request.headers));
    // The message and code are the ones `GET /api/auth/session` answered with before the guard
    // existed — a client cannot tell the guard from the handler, and should not be able to.
    if (!session) throw new ApiError(401, "unauthorized", "Authentication required");

    if (isStateChangingMethod(request.method)) {
      assertRequestOrigin(request.headers, this.#config.config.publicOrigin);
      const presented = readCookie(cookieHeader(request.headers), this.#config.config.csrfCookie.name);
      assertCsrfToken(request.headers, presented, session.sessionId, this.#config.config.sessionSecret);
    } else {
      this.#refreshCsrfCookie(request, response, session);
    }

    // After Origin/CSRF: a forged cross-site write is still refused with 403 first.
    const vaultHeader = request.headers[VAULT_HEADER];
    const switched = vaultHeader === undefined
      ? isStateChangingMethod(request.method)
      : vaultHeader !== session.vaultId;
    if (switched && !anyVault) throw new ApiError(409, "vault_switched", "Vault changed in another tab");

    return { kind: "session", vaultId: session.vaultId, session, device: undefined };
  }

  /**
   * Reissues the double-submit cookie on a **safe** request whose token is absent or bound to
   * another session.
   *
   * The token is minted at sign-in (`AuthController.callback`). This exists because a cookie that can only be minted once has a failure mode with no
   * recovery short of signing in again — the cookie is dropped, cleared or outlived, and every
   * write fails forever. Refreshing on a *safe* request only is deliberate: a state-changing
   * request must arrive already holding a valid token, so no request can mint the very token it
   * is about to be checked against.
   */
  #refreshCsrfCookie(request: GuardRequest, response: GuardResponse, session: SessionPrincipal): void {
    const { name, secure } = this.#config.config.csrfCookie;
    const presented = readCookie(cookieHeader(request.headers), name);
    const secret = this.#config.config.sessionSecret;
    if (presented !== undefined && csrfTokenBelongsTo(presented, session.sessionId, secret)) return;

    const header = csrfCookieHeader({
      name,
      secure,
      token: mintCsrfToken(session.sessionId, secret),
      maxAgeSeconds: Math.max(0, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000)),
    });
    // `append`, never `setHeader`: a handler further down (the OIDC callback) writes its own
    // `Set-Cookie`, and a guard that overwrote it would delete a session cookie in flight.
    if (typeof response.append === "function") response.append("Set-Cookie", header);
    else response.setHeader("Set-Cookie", header);
  }
}
