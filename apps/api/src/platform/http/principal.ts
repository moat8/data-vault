import type { ClientKindWire } from "@moat8/contract";
import type { Provider, Type } from "@nestjs/common";
import type { ConnectionScope } from "../db/scope/connection-scope.js";
import type { FileFilters } from "../db/scope/file-filter.js";
import type { ResolvedPrincipal, VaultScope } from "../db/scope/vault-scope.js";
import { ApiError } from "./api-error.js";

/**
 * The seam between "a credential arrived" and "a tenant is known".
 *
 * Two kinds of caller, two ways to prove a tenant, and the *kind* is not decoration. a bearer token is presented deliberately, a cookie
 * is attached ambiently). So the guard must know which credential answered, and these two
 * interfaces are how it asks.
 *
 * **Why interfaces with tokens rather than direct imports.** `platform/` does not import
 * `modules/`. The guard needs a session lookup and a Device-token lookup, and both live in
 * `modules/identity` — the Device is Identity & Access's other principal, not
 * a sixth domain module; binding both by token keeps the arrow
 * pointing the one way it already points, and `app.module.ts` — the composition root that already
 * imports everything — is where the two are wired together. `bindSessionAuthenticator` takes a
 * `Type<SessionAuthenticator>` so that wiring is checked by the compiler rather than discovered
 * at the first request.
 */

/** What a valid session cookie resolves to. Structurally `SessionService`'s `AuthenticatedSession`. */
export interface SessionPrincipal {
  readonly sessionId: string;
  readonly accountId: string;
  readonly vaultId: string;
  /** The moment the last OIDC flow completed. */
  readonly authenticatedAt: Date;
  readonly expiresAt: Date;
  /** How it was signed in, and whether Google is a door at all. */
  readonly signInMethod: "google" | "email" | null;
  readonly googleLinked: boolean;
}

export interface SessionAuthenticator {
  /**
   * Resolves a raw `Cookie:` header to a session, or to `undefined`. **Never throws for a bad
   * credential** — an absent, unknown or expired cookie is `undefined`, and every one of those is
   * a denial at the guard.
   */
  authenticate(cookieHeader: string | undefined): Promise<SessionPrincipal | undefined>;
}

/**
 * What a Device bearer token resolves to  — `{vaultId, connections}`, **from the
 * token and nowhere else**, plus the id of the Device that presented it so a log line and
 * self-revocation have something to name.
 *
 * `connections` is the whole of Device scope: `"all"` or an explicit Source list, and empty, unknown
 * or mixed all deny [`connection-scope.ts`]. There is no second field here and adding one is an ADR.
 */
export interface BearerPrincipal {
  readonly vaultId: string;
  readonly deviceId: string;
  readonly connections: ConnectionScope;
  /** Exact version resolved atomically with the rights; absent only in stand-in test principals. */
  readonly manifestVersion?: string;
  /**
   * Per-Connection file filters narrowing `connections` [`file-filter.ts`]. Optional only for
   * stand-in principals (the guard probe, test requests); `DeviceTokenAuthenticator` always sets it.
   */
  readonly fileFilters?: FileFilters;
}

export interface BearerAuthenticator {
  /** `client` is what the request says about its sender — stored for display, never authorizes. */
  authenticate(token: string, client?: DeviceClientReport): Promise<BearerPrincipal | undefined>;
}

/**
 * What a Device's request says about the client that sent it, for the Devices list's details. Self-reported headers plus `req.ip` (proxy-aware, see `main.api.ts`'s
 * `trust proxy`). It gates optional scope edits and local-data deletion, never authentication or ordinary Sync.
 */
export interface DeviceClientReport {
  readonly clientName: string | null;
  readonly clientVersion?: string | null | undefined;
  readonly clientKind?: ClientKindWire | null | undefined;
  readonly dataDeletionSupported?: boolean;
  readonly platform: string | null;
  readonly ip: string | null;
}

function headerValue(value: string | string[] | undefined, max: number): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  const trimmed = first?.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** Reads the `x-moat8-client-*` headers and the caller's address, bounded so a header cannot bloat a row. */
export function readDeviceClientReport(request: {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly ip?: string | undefined;
}): DeviceClientReport {
  const kind = request.headers["x-moat8-client-kind"];
  const version = request.headers["x-moat8-client-version"];
  // Invalid reports clear compatibility facts; missing headers preserve the last known report.
  const rawVersion = typeof version === "string" ? version.trim() : null;
  return {
    dataDeletionSupported: request.headers["x-moat8-client-data-deletion"] === "1",
    clientKind: kind === undefined ? undefined : kind === "cli" || kind === "desktop" ? kind : null,
    clientName: headerValue(request.headers["x-moat8-client-name"], 80),
    clientVersion: version === undefined ? undefined : rawVersion && rawVersion.length <= 40 ? rawVersion : null,
    platform: headerValue(request.headers["x-moat8-client-platform"], 60),
    // Express reports an IPv4 caller on a dual-stack socket as `::ffff:1.2.3.4`.
    ip: request.ip ? request.ip.replace(/^::ffff:/, "").slice(0, 64) : null,
  };
}

export interface PlatformPrincipal {
  readonly accountId: string;
  readonly vaultId: string;
  readonly applicationId: string;
  readonly authorizationId: string;
  readonly scopes: readonly string[];
}
export interface PlatformAuthenticator {
  authenticate(token: string): Promise<PlatformPrincipal | undefined>;
}
export const PLATFORM_AUTHENTICATOR = "moat8:platform-authenticator";
export const PLATFORM_SCOPE_METADATA = "moat8:platform-scope";
/**
 * A session route that acts on the Account's sessions, not on a Vault: the guard skips the tab's
 * Vault check, so a stale tab can still sign out.
 */
export const ANY_VAULT_METADATA = "moat8:any-vault";

export const SESSION_AUTHENTICATOR = "moat8:session-authenticator";
export const BEARER_AUTHENTICATOR = "moat8:bearer-authenticator";

export function bindSessionAuthenticator(implementation: Type<SessionAuthenticator>): Provider {
  // `useExisting`, not `useClass`: the session authenticator *is* the module's own
  // `SessionService` instance, and a second copy of it would be a second place sessions are read.
  return { provide: SESSION_AUTHENTICATOR, useExisting: implementation };
}

export function bindBearerAuthenticator(implementation: Type<BearerAuthenticator>): Provider {
  return { provide: BEARER_AUTHENTICATOR, useClass: implementation };
}

/**
 * What the guard leaves on the request once it has decided. Handlers read it through
 * `readAuthenticatedRequest` below; nothing reads tenant identity from a body or a query
 *.
 *
 * `session` and `device` are the two surfaces' extras, and exactly one of them is ever present —
 * the guard checks bearer *before* cookie, so a browser that happens to hold a session cookie cannot
 * turn a bearer call into a cookie call. A handler that must be reached by only one kind of caller
 * (dashboard Device revocation, Device self-revocation) branches on `principal.kind` rather than on
 * which of these two happens to be set.
 */
export interface AuthenticatedRequest {
  readonly principal: ResolvedPrincipal;
  readonly scope: VaultScope;
  /** Present only for the cookie surface — step-up reads `authenticatedAt` from it. */
  readonly session: SessionPrincipal | undefined;
  /** Present only for the bearer surface — the Device's id and its Source scope. */
  readonly device: BearerPrincipal | undefined;
  readonly platform?: PlatformPrincipal;
}

/**
 * A symbol, not a string key: an attacker-controlled JSON body cannot produce one, so no request
 * can arrive already carrying a forged `principal` property that a later read would trust.
 */
export const AUTHENTICATED_REQUEST = Symbol.for("moat8:authenticated-request");

export function attachAuthenticatedRequest(request: object, authenticated: AuthenticatedRequest): void {
  Object.defineProperty(request, AUTHENTICATED_REQUEST, {
    value: authenticated,
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

export function readAuthenticatedRequest(request: object): AuthenticatedRequest | undefined {
  return (request as Record<symbol, AuthenticatedRequest | undefined>)[AUTHENTICATED_REQUEST];
}

/**
 * What a guarded handler calls. The global guard has already run by the time a handler executes, so
 * the absent case is unreachable — and it **denies** rather than trusting that. The alternative, a non-null assertion, would turn "this route lost
 * its guard" into a `TypeError` on an unscoped code path instead of a `401`.
 */
export function requireAuthenticatedRequest(request: object): AuthenticatedRequest {
  const authenticated = readAuthenticatedRequest(request);
  if (!authenticated) throw new ApiError(401, "unauthorized", "Authentication required");
  return authenticated;
}

/** What a Dashboard API handler is handed: the scope, and the session the whole surface is about. */
export interface SessionRequest {
  readonly scope: VaultScope;
  readonly session: SessionPrincipal;
}

/**
 * **The Dashboard API's own door**.
 *
 * `/api/dashboard/*` is the session-cookie surface. A Device holding a bearer token is a different
 * principal with a different job: it syncs files through `/api/device` and has no business reading an
 * Account's email, listing its siblings or disconnecting a Connection. Letting one through would
 * widen a stolen Device token's blast radius from "this Vault's files" to "this Account's
 * dashboard".
 *
 * A `403` rather than a `401`: the caller *is* authenticated, and telling it to authenticate again
 * would send a Device round a loop it cannot leave. It is a function rather than a third
 * `APP_GUARD` because the refusal reads at the handler that owes it — the same shape the comment
 * on `AuthenticatedRequest` already endorses ("a handler that must be reached by only one kind of
 * caller branches on `principal.kind`") — and because a path-prefix guard would be a second place
 * the surface's boundary is written down, beside `step-up.operations.ts`'s route list.
 *
 * The narrowed return type is the point of it: a handler that took `AuthenticatedRequest` would
 * still have to widen `session` from `| undefined`, and "check the kind, then assert the field" is
 * two steps a later edit can half-perform.
 *
 * `refusal` is a parameter because one route can say something more useful than the default: a
 * Device that reaches for `POST /api/dashboard/devices/:deviceId/revoke` has a route of its own
 * (`POST /api/device/revoke`) and should be told so. The default covers the rest, where there is no
 * Device-side equivalent to point at.
 */
export function requireSessionRequest(
  request: object,
  refusal = "This is the dashboard's surface; a device token cannot reach it",
): SessionRequest {
  const authenticated = requireAuthenticatedRequest(request);
  if (authenticated.principal.kind !== "session" || !authenticated.session) {
    throw new ApiError(403, "forbidden", refusal);
  }
  return { scope: authenticated.scope, session: authenticated.session };
}
