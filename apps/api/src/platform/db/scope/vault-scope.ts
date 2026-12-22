import { VaultScopeValue } from "./vault-scope.internal.js";

/**
 * `VaultScope` — the scope you cannot forget.
 *
 * The invariant this type exists to carry: *"forgot to filter by tenant" must not be
 * expressible.* Not unchecked — inexpressible. In the prototype the check was a hand-written
 * `.filter()` per handler; omitting the line compiled fine and served another Connection's files
 * (`app.js:819-855`). Here the filter is a **parameter**, so omitting it is a type error at every
 * call site at once.
 *
 * **`VaultScope` is exported as a type, never as a value.** There is no `new VaultScope(...)`
 * anywhere outside this module's two doors:
 *
 * 1. `mintVaultScopeForResolvedPrincipal` — below. The request guard calls it *after* it has
 *    resolved a principal from a session cookie or a Device bearer token, and from nothing else.
 * 2. `vaultScopeForTest` in [`vault-scope.testing.ts`](./vault-scope.testing.ts) — deliberately a
 *    separate module, so "does production code mint scopes out of thin air?" is answerable by
 *    looking at who imports that path. A test enforces that the answer stays "no".
 *
 * Fail closed: every function here that cannot produce a scope **throws**. There
 * is no unscoped fallback, no `undefined` return that a caller might treat as "no filter needed",
 * and no overload taking an optional `vaultId`.
 */
export type VaultScope = VaultScopeValue;

/**
 * What a guard has after it authenticated a request, and the only input that produces a scope.
 * `kind` is not decoration: it records *which* credential proved the tenant, so a log line or a
 * future audit can say so, and it makes "we made this up" un-writable without naming a lie.
 */
export interface ResolvedPrincipal {
  /**
   * How the tenant was proved — a dashboard session, a Device bearer token, or a Setup
   * code presented to `POST /api/device/redeem`.
   *
   * **`setup-code` is a principal even though its route is `@Public()`**, and the two are not in
   * tension: "public" means *no ambient credential is read*, not *nothing was proved*. The code
   * *is* that credential, and the row it matches is what names the Vault. Calling it something other
   * than a principal would mean the redeem path minting a scope from a value that is not a
   * principal, which is the exact hole this type exists to close.
   */
  readonly kind: "session" | "device-token" | "setup-code" | "oauth-state" | "webhook-secret" | "assistant-grant" | "push-registration" | "platform-application";
  /** The vault id that credential resolved to. Never a request-supplied value. */
  readonly vaultId: string;
}

/**
 * The kinds, as data, so the check below and any future reader agree on one list.
 *
 * **`oauth-state` is the fourth, added, and it is the same argument
 * `setup-code` already makes.** `/api/oauth/callback` is `@Public()` — the third unauthenticated write
 *  — so no cookie and no bearer token is read, and a session would buy nothing
 * anyway: `SameSite=Lax` attaches one to a top-level redirect by design. What proves the tenant is
 * the single-use `oauth_states` row, burned by one conditional write, which names its Vault and its
 * Connection. Calling that something other than a principal would mean the callback minting a scope
 * from a value that is not one, which is the exact hole this type exists to close.
 *
 * **`webhook-secret` is the fifth, added, and the same argument
 * again**. `POST /api/telegram/webhook` is `@Public()` — Telegram has no session and no
 * bearer token — and what proves the tenant is the push-endpoint row matched by the SHA-256 of the
 * secret header: a 256-bit value we minted, re-minted at every registration and dead at disconnect.
 * The row names its Connection and therefore its Vault. Only that lookup is unscoped
 * (`connections/unscoped/push-endpoints.repository.ts`); every write after it runs under the scope
 * minted here.
 *
 * **`assistant-grant` is the sixth, added on 2026-09-29 for the help assistant**. `GET /api/auth/session` signs a ten-minute grant naming the session's
 * Vault (`modules/identity/assistant-grant.ts`); the web router hands it to the assistant, which
 * presents it to the internal role `main.assistant.ts` and nowhere else. That role registers one
 * read route and its guard mints from nothing but a grant that verifies, so what proves the tenant
 * is our own signature over the Vault id. `VaultScope` does not distinguish reads from writes: the
 * limit is the role's route list, which a test and the role's own start-up check hold to one.
 *
 * `push-registration` resolves one durable owned recovery row discovered by housekeeping; its
 * Vault is read from that row, never from a request body or query.
 *
 * Note what did **not** change: this is still **door 1**. No fourth file may import
 * `vault-scope.internal.js`, and `test/vault-scope.test.ts` still asserts that list is three.
 */
const PRINCIPAL_KINDS: readonly ResolvedPrincipal["kind"][] = [
  "platform-application",
  "session",
  "device-token",
  "setup-code",
  "oauth-state",
  "webhook-secret",
  "assistant-grant",
  // A durable owned registration row, discovered by housekeeping before resolving its scope.
  "push-registration",
];

/** Thrown when a scope cannot be produced or a value claiming to be one is not. Deny, never degrade. */
export class ScopeResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeResolutionError";
  }
}

/**
 * Door 1 — the guard's. Mints the scope for a principal the guard has already authenticated.
 *
 * Throws rather than returning `undefined`, because "scope could not be resolved" has exactly one
 * correct handling and it is a denial. A caller that wants a 401/403 catches
 * `ScopeResolutionError`; a caller that forgets crashes the request, which is also a denial.
 */
export function mintVaultScopeForResolvedPrincipal(principal: ResolvedPrincipal): VaultScope {
  if (!PRINCIPAL_KINDS.includes(principal.kind)) {
    throw new ScopeResolutionError(
      `cannot mint a VaultScope for an unrecognised principal kind ${JSON.stringify(principal.kind)}`,
    );
  }
  try {
    return new VaultScopeValue(principal.vaultId);
  } catch (cause) {
    throw new ScopeResolutionError(
      `cannot mint a VaultScope: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/** Narrowing predicate at a runtime boundary (JSON, `any`, a two-step cast). */
export function isVaultScope(value: unknown): value is VaultScope {
  return VaultScopeValue.holds(value);
}

/**
 * The runtime half of the invariant, for the places types cannot reach — a value crossing an
 * `any` boundary, or the deliberate `as unknown as VaultScope` a determined caller can still
 * write. Every scoped helper in `platform/db` runs its argument through this before it builds
 * SQL, so a forged scope fails closed instead of querying with `undefined` in the filter.
 */
export function requireVaultScope(value: unknown): VaultScope {
  if (!isVaultScope(value)) {
    throw new ScopeResolutionError(
      "a VaultScope was required and the value is not one — refusing to run an unscoped query",
    );
  }
  return value;
}
