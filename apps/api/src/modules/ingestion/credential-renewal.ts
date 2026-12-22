import { CredentialsRepository } from "../connections/credentials.repository.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { isSourceWorkStopped } from "../billing/source-work-policy.js";
import { createHash } from "node:crypto";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import { type RateLimiter, InMemoryRateLimiter } from "../../platform/http/rate-limit.js";
import { Logger } from "@nestjs/common";
import type { DbExecutor } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { type OutboundAddressGuard, createOutboundAddressGuard } from "../../platform/net/outbound-address-guard.js";
import { type CredentialStore, isLockTimeout } from "../connections/credential-store.js";
import type { OauthClientPair, OauthClientRegistry } from "../connections/oauth-clients.js";
import {
  admitOauthTokenRequest,
  TokenEndpointRefused,
  TokenEndpointUnavailable,
  type TokenEndpointClientAuth,
  type TokenResponse,
  clientCredentialsToken,
  refreshAccessToken,
  retainedRefreshTokenOf,
} from "../connections/oauth-token-endpoint.js";
import type { SourceCredential } from "../connections/source-credential.js";
import { validateOAuthBinding, validateOAuthTokenOrigins } from "./oauth-binding.js";
import type { AuthKind } from "./auth-kind.js";
import { readSecretDocument, sessionSecret, type SourceSecretDocument } from "./credential-authorizer.js";
import { sessionLoginUrl } from "./auth-kind.js";
import type { TokenResponseFields } from "./source-plugin.js";
import { SingleFlight } from "./single-flight.js";

/**
 * **Renewing a credential, one renewal per Connection across every process**.
 *
 * `backend-core` shipped this file as a seam with a stub in it. The Fathom effort made it safe for a provider whose
 * refresh token is **one-time-use and rotates**, and which **kills the old access token at the moment
 * of refresh** (Doorkeeper, live). Against such a provider every read in flight during a renewal gets
 * a `401` on a token nobody revoked, and a renewal that spends a refresh token another renewal already
 * spent ends the Connection. The in-heap single-flight alone missed even the sequential case: a `401`
 * arriving a second after another renewal finished spent the refresh token that renewal had used.
 *
 * ## The rules, and each one is a decision rather than an implementation detail
 *
 * 1. **One transaction under a per-Connection advisory lock**: lock → re-read → token POST → probe →
 *    seal → attach → commit [`CredentialStore.withRenewalLock`]. The probe is bounded by its own
 *    deadline and spends no budget it would have to wait for [`SourceRuntime.probeAccessToken`]. Every process queues on the lock, a dead
 *    process releases it with its session, and the wait for it is bounded (20 s); a timeout is
 *    `CredentialRenewalUnavailable`. The `connections` row lock is taken only by `attach`, after the
 *    POST, so a disconnect never waits on a provider — and that wait is not bounded, because timing
 *    out after the provider rotated would lose the pair. The in-heap `SingleFlight` stays in front,
 *    keyed by the refused token, so one process holds at most one pooled connection per renewal.
 * 2. **The re-read compares access tokens.** Under the lock the stored credential is opened under
 *    `attach`'s own predicate (in scope, attachable, same episode); none is
 *    `CredentialRenewalUnavailable`. If its access token differs from the one that was just refused,
 *    somebody already renewed: it is returned, and nothing is POSTed. Access, not refresh, because
 *    Google does not rotate and a refresh-token comparison would never see its renewals. No schema
 *    change.
 * 3. **A token refused before its `expires_at` is not renewed again**. If the stored token is still the refused one and its `expires_at` is in the future,
 *    the provider refused a token that passed a probe and has not expired: that is
 *    `CredentialRenewalUnavailable` — no POST, the read ends, the Connection stays `active`, and the
 *    next pulse tries again. Past `expires_at`, or with none stored, it is renewed — as many times
 *    per read as the token expires; the runtime's retry ladder, where every renewal takes a rung, is
 *    the loop bound.
 * 4. **POST → probe → persist**. The token just minted is
 *    handed to `request.probe` — the plugin's `providerAccount` with the new token, the account
 *    checked against the bound one — before anything is written. A probe that refuses it throws
 *    `CredentialProbeRefused` and the Connection ends; the refused access token is never stored (a
 *    blank one, already expired, is), but the refresh token that came with it is, so a rotating
 *    grant is not lost and the operator's way back can renew from it. A probe that could not
 *    tell (an outage, a plugin with nothing to ask) is logged and the token is stored anyway,
 *    because a rotated refresh token that is not stored is lost. Then the **whole** secret document
 *    is rewritten — a rotated refresh token replaces the old one, an unrotated one is carried
 *    forward — and committed before the credential is handed back.
 * 5. **Only two answers end the Connection**:
 *    the probe refusing a token we just minted (rule 4), and `invalid_grant` from the token
 *    endpoint — thrown as `TokenEndpointRefused`, which the runtime turns into `needs_reconnect`. The read fails, the
 *    Connection stays `active`, and the body is logged at error level with our own secrets masked. A
 *    `429` (by status) and every other code — §5.2's (`invalid_client`, `unauthorized_client`,
 *    `invalid_request`, `unsupported_grant_type`, `invalid_scope`) and any it does not list — are
 *    not the person's to fix either: the read fails and the Connection stays `active`, logged at
 *    error level naming the code. `5xx` and timeouts are unchanged: `CredentialRenewalUnavailable`.
 * 6. **The client is resolved through `oauthClient`, so this file knows nothing about Google.**
 *
 * ## Accepted and not built
 *
 * - **The crash window.** Between the provider's `200` and our commit the old pair is already dead. A
 *   process dying there, or our 10 s timeout firing after the provider rotated, loses the pair; the
 *   next renewal meets `invalid_grant` → `needs_reconnect`. No "renewal in progress" marker.
 * - **No proactive renewal.** The price is one wasted `401` per token lifetime.
 * - **Disconnect does not take the lock**. at the origin sealed with the Credential). Rules 1–4 hold unchanged; of rule 5, only
 *   `invalid_client` and `unauthorized_client` end the Connection (`OwnOauthClientRejected`).
 */

export interface CredentialRenewalRequest {
  readonly signal?: AbortSignal;
  readonly beforeExchange?: () => Promise<void>;
  /** Rechecked after lock and token-budget waits, before starting an exchange. */
  readonly admit?: () => Promise<void>;
  /**
   * ⚠ **The Vault the read that triggered this renewal had already resolved.**
   *
   * A renewal *persists*, and persistence in this codebase is scoped — every repository method takes
   * a `VaultScope` first, and there is no door that mints one for "a background component that knows
   * a connection id" [`platform/db/scope/vault-scope.ts`]. The only holder of the right scope is
   * `SourceRuntime.read`, which resolved it from a principal or from the queue before it opened the
   * credential at all, so it hands it on rather than this file inventing one. That is why the field
   * is here and not derived from `current`.
   */
  readonly scope: VaultScope;
  readonly connectionId: string;
  /**
   * ⚠⚠ **The attachment episode the read that triggered this renewal began under** —
   * `connections.connected_at` off the `ConnectionRow` `SourceRuntime.read` started from, the same
   * value `ReconciliationService.reconcile` carries.
   *
   * **Required, and deliberately not optional.** A renewal writes a live refresh token, and the case
   * it must lose to is invisible to every state check: `disconnect → beginReconnect → reconnect`
   * leaves the row `active` again, so an in-flight read's renewal would overwrite the *new* grant's
   * credential with one minted from the previous grant's refresh token. The re-read and the write
   * both carry it. `null` is refused rather than treated as *no constraint*.
   */
  readonly episode: Date | null;
  readonly authKind: AuthKind;
  /**
   * The credential the provider just refused. Its **access token** is what the re-read compares
   * with the stored one; its refresh token is never spent — the stored one is.
   */
  readonly current: SourceCredential;
  /** Asked about every token this renewal mints, before it is stored. See {@link CredentialProbe}. */
  readonly probe: CredentialProbe;
}

/**
 * ⚠ **The probe**: does the provider take this access
 * token, as the account the Connection is bound to?
 *
 * Resolves when it does. Throws {@link CredentialProbeRefused} when the provider refuses the token or
 * answers for another account — the one refusal besides `invalid_grant` that ends a Connection.
 * Anything else it throws means *could not tell*. `SourceRuntime.probeAccessToken` is the one
 * implementation; the renewal calls it on the token it just minted, with the token response's other
 * fields, and the operator's `needs_reconnect → active` calls it on the stored token.
 */
export type CredentialProbe = (accessToken: string, tokenFields?: TokenResponseFields) => Promise<void>;

/** What a renewal hands back: a credential that is stored and committed. */
export interface RenewedCredential {
  readonly credential: SourceCredential;
}

export interface CredentialRenewal {
  /** Returns a credential newer than `current`, already persisted, or throws. Never the stale one. */
  renew(request: CredentialRenewalRequest): Promise<RenewedCredential>;
}

export const CREDENTIAL_RENEWAL = Symbol.for("moat8:CredentialRenewal");

/**
 * Thrown for an `AuthKind` whose renewal nobody has written. The runtime reads it as "this
 * Connection needs the user", not as a fault — which for the two non-renewable
 * kinds is the correct answer rather than a merely tolerable one.
 */
export class CredentialRenewalNotBuilt extends Error {
  constructor(kind: string) {
    super(
      `renewing a ${kind} credential is not built: there is no code path that exchanges one, so the Connection is ` +
        "moved to needs_reconnect instead",
    );
    this.name = "CredentialRenewalNotBuilt";
  }
}

/**
 * ⚠ **The read fails, and the Connection stays where it is**.
 *
 * `SourceRuntime` branches on this type by name, and that is the only reason it is a type: without
 * it, "the provider returned 503" and "the provider says this grant is gone" would be one `catch` and
 * every user would be asked to reconnect during an outage. It covers everything that is not the
 * person's to fix: an outage or a timeout, a `429`, a refusal of our own client or request, a wait
 * for the renewal lock that ran out, and a Connection with no live attachment left to renew for. The
 * next pulse is the retry.
 */
export class CredentialRenewalUnavailable extends Error {
  constructor(connectionId: string, reason: string) {
    super(`the credential for connection ${connectionId} could not be renewed right now: ${reason}`);
    this.name = "CredentialRenewalUnavailable";
  }
}

/**
 * ⚠ **This kind of credential cannot be renewed without the user, and that is a declaration rather
 * than a gap**.
 *
 * Distinct from `CredentialRenewalNotBuilt` on purpose: that one means *nobody has written the
 * exchange for this kind*, and this one means *there is nothing to
 * exchange* — an `apiKey`, a Notion or Linear access-only grant. Both end the same way and for the
 * same reason, and a reader of a log should still be able to tell which happened.
 *
 * It lives here rather than beside its one thrower [`vendored/vendored-authority.ts`] because
 * renewability is not a vendored fact: `isRenewable` answers for every Source in the catalog, and a
 * second renewal caller would otherwise invent a second word for the same refusal.
 */
export class CredentialCannotBeRenewed extends Error {
  constructor(connectionId: string, kind: string) {
    super(
      `the ${kind} credential for connection ${connectionId} cannot be renewed without the user — the provider ` +
        "issues nothing to renew it with, so the Connection needs reconnecting rather than retrying",
    );
    this.name = "CredentialCannotBeRenewed";
  }
}

/**
 * **Whether a renewal's failure ends the Connection**. The
 * grant refused (`invalid_grant`), the probe refusing a token just minted, and the three structural
 * answers — nothing to exchange with, or nobody wrote the exchange. Everything else ends the read.
 */
export function renewalEndsConnection(error: unknown): boolean {
  return (
    (error instanceof TokenEndpointRefused && error.isInvalidGrant) ||
    error instanceof CredentialProbeRefused ||
    error instanceof CredentialRenewalNotBuilt ||
    error instanceof CredentialCannotBeRenewed ||
    error instanceof NoRefreshToken ||
    error instanceof OwnOauthClientRejected
  );
}

/**
 * ⚠ **The provider refused the person's own OAuth client at renewal** — `invalid_client` for a Source
 * declaring `oauthClient: { from: "connection" }`. For ours that is our
 * configuration and the Connection stays active; for theirs the app was deleted or its secret rotated,
 * and only the person can repair it — by reconnecting and pasting the client again.
 */
export class OwnOauthClientRejected extends Error {
  constructor(connectionId: string) {
    super(
      `the provider rejected the person's own OAuth client for connection ${connectionId} — their app was ` +
        "removed or its secret changed, and only a reconnect with the client pasted again repairs it",
    );
    this.name = "OwnOauthClientRejected";
  }
}

/** Thrown when a stored `oauth2-refresh` secret has no refresh token to spend. */
export class NoRefreshToken extends Error {
  constructor(connectionId: string) {
    super(
      `the credential for connection ${connectionId} carries no refresh token — the authorization that produced it ` +
        "was granted without one (for Google, without access_type=offline&prompt=consent), and only the user can repair that",
    );
    this.name = "NoRefreshToken";
  }
}

/**
 * ⚠ **The probe refused a token**: the provider answered
 * `401` to it, or answered for an account other than the one the Connection is bound to. Thrown by
 * {@link CredentialProbe}; out of a renewal it ends the Connection, and the access token is not
 * stored — only the refresh token that came with it (rule 4).
 */
export class CredentialProbeRefused extends Error {
  constructor(connectionId: string, readonly reason: string, readonly credentialRevision?: string) {
    super(`the provider refused the access token for connection ${connectionId} when it was probed: ${reason}`);
    this.name = "CredentialProbeRefused";
  }
}

/**
 * **"Nothing here can be renewed", as a value** — the implementation `backend-core` bound while
 * there was no provider to exchange with.
 *
 * It is no longer the binding (see the header), and it is deliberately **kept** rather than deleted:
 * it is the one way to give a process or a test a renewal that provably reaches no network, and
 * `test/runtime-policies.test.ts` uses it to pin the runtime's handling of a renewal that cannot
 * happen — which is the same handling a non-renewable kind gets from the runtime, and which must
 * keep working whether or not any provider is reachable.
 */
export class UnimplementedCredentialRenewal implements CredentialRenewal {
  async renew(request: CredentialRenewalRequest): Promise<RenewedCredential> {
    throw new CredentialRenewalNotBuilt(request.authKind.kind);
  }
}

/** How long a renewal waits for another renewal of the same Connection. */
export const RENEWAL_LOCK_TIMEOUT_MS = 20_000;

export interface Oauth2RefreshCredentialRenewalOptions {
  readonly admit?: (scope: VaultScope) => Promise<void>;
  /** What a `session` exchange dials through. Production binds the process's guard; absent, a default one. */
  readonly guard?: OutboundAddressGuard;
  readonly limiter?: RateLimiter;
  /** Bounds the wait for the renewal lock. Production leaves it at {@link RENEWAL_LOCK_TIMEOUT_MS}. */
  readonly lockTimeoutMs?: number;
}

const standaloneTokenLimiter = new InMemoryRateLimiter();

const NO_LIVE_ATTACHMENT =
  "the Connection is disconnected, reconnected under a new authorization, or no longer in this Vault";

/**
 * **The binding** for `oauth2-refresh`.
 *
 * It reaches `CredentialStore` for the lock, the re-read and the write, and `OauthClientRegistry`
 * for the client, and both are `modules/connections`' — the direction the module graph already
 * points (`IngestionModule` imports `ConnectionsModule`).
 */
export class Oauth2RefreshCredentialRenewal implements CredentialRenewal {
  readonly #logger = new Logger("CredentialRenewal");
  readonly #credentials: CredentialStore;
  readonly #clients: OauthClientRegistry;
  readonly #lockTimeoutMs: number;
  readonly #guard: OutboundAddressGuard;
  readonly #admit: ((scope: VaultScope) => Promise<void>) | undefined;
  readonly #limiter: RateLimiter;

  constructor(
    credentials: CredentialStore,
    clients: OauthClientRegistry,
    options: Oauth2RefreshCredentialRenewalOptions = {},
  ) {
    this.#credentials = credentials;
    this.#clients = clients;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? RENEWAL_LOCK_TIMEOUT_MS;
    this.#admit = options.admit;
    this.#guard = options.guard ?? createOutboundAddressGuard();
    this.#limiter = options.limiter ?? standaloneTokenLimiter;
  }

  async renew(request: CredentialRenewalRequest): Promise<RenewedCredential> {
    const { authKind, connectionId, episode, scope } = request;
    if (authKind.kind !== "oauth2-refresh" && authKind.kind !== "session") throw new CredentialRenewalNotBuilt(authKind.kind);
    // Ours is configuration; a person's own lives in the document, read under the lock below.
    const configured = authKind.kind === "oauth2-refresh" && authKind.oauthClient.from === "config" ? this.#clients.require(authKind.oauthClient.key) : undefined;
    const refused = readSecretDocument(request.current).accessToken;

    // Another renewal's credential; the probe's refusal, committed without its token; or `undefined`
    // when this renewal minted and committed a new one.
    let locked: SourceCredential | CredentialProbeRefused | undefined;
    try {
      locked = await this.#credentials.withRenewalLock(connectionId, this.#lockTimeoutMs, async (tx) => {
        // Rule 2: the re-read, under the lock and under `attach`'s own predicate.
        const attachment = await new CredentialsRepository(tx).findAttachable(scope, connectionId, episode);
        if (configured && attachment?.oauthClientId && attachment.oauthClientId !== configured.clientId) throw new CredentialRenewalUnavailable(connectionId, "OAuth client binding changed");
        const stored = await this.#credentials.openAttachable(scope, connectionId, episode, tx);
        if (!stored) throw new CredentialRenewalUnavailable(connectionId, NO_LIVE_ATTACHMENT);
        const document = readSecretDocument(stored);
        if (document.accessToken !== refused) return stored;
        // Rule 3: nobody renewed since, and the refused token has not expired — renewing would not help.
        if (stored.expiresAt !== undefined && stored.expiresAt.getTime() > Date.now()) {
          throw new CredentialRenewalUnavailable(
            connectionId,
            `the provider refused an access token that does not expire until ${stored.expiresAt.toISOString()}`,
          );
        }

        await this.#admit?.(scope);
        await request.admit?.();
        if (authKind.kind === "session") return this.#renewSession(request, authKind, document, tx);

        const refreshToken = document.refreshToken;
        if (!refreshToken) throw new NoRefreshToken(connectionId);
        const client = configured ?? ownClientOf(document);
        if (!client) throw new CredentialCannotBeRenewed(connectionId, authKind.kind);
        const binding = validateOAuthBinding(authKind, document.binding, (address) => this.#guard.admits(address));
        const renewed = await this.#post(
          connectionId,
          binding?.tokenEndpoint ?? authKind.tokenEndpoint,
          client,
          refreshToken,
          binding?.tokenEndpointClientAuth ?? authKind.tokenEndpointClientAuth,
          configured === undefined,
          vaultIdFor(scope),
          request.admit,
          request,
        );

        // Rule 4: probed before it is stored. A probe that could not tell does not stop the write.
        let probeRefusal: CredentialProbeRefused | undefined;
        try {
          if (!renewed.accessToken) throw new CredentialProbeRefused(connectionId, "the renewed token response was malformed");
          try { validateOAuthTokenOrigins(authKind, binding, renewed.otherFields, false, (address) => this.#guard.admits(address)); }
          catch { throw new CredentialProbeRefused(connectionId, "the renewed token changed its sealed destination"); }
          await request.admit?.();
          await request.probe(renewed.accessToken, renewed.otherFields);
        } catch (error) {
          if (error instanceof CredentialProbeRefused) {
            probeRefusal = error;
          } else this.#logger.warn(
            `connection ${connectionId}: the probe could not tell whether the renewed token is good ` +
              `(${error instanceof Error ? error.name : "unknown"}); it is stored anyway, because a rotated ` +
              "refresh token that is not stored is lost",
          );
        }

        // The **whole** document is rewritten, and it is committed before anything uses it. ⚠ A
        // refused token is not stored — its access token is blank and already expired, so nothing
        // can sign with it — but the refresh token is: a rotating provider has already spent the old
        // one, and dropping the new one would lose the grant the operator's way back renews from.
        const next: SourceSecretDocument = {
          accessToken: probeRefusal ? "" : renewed.accessToken,
          refreshToken: renewed.refreshToken ?? refreshToken,
          // A person's own client goes back unchanged, beside the tokens it was issued to.
          ...(configured ? {} : { clientId: client.clientId, clientSecret: client.clientSecret }),
          ...(binding ? { binding, origin: binding.apiOrigin } : {}),
        };
        const expiresAt = probeRefusal ? new Date(0) : renewed.expiresAt;
        // ⚠ `episode` travels with the write: `attach` re-checks the predicate under
        // the Connection's row lock, so a reconnect that landed during the POST refuses it here.
        const attached = await this.#credentials.attach(
          scope,
          connectionId,
          {
            kind: authKind.kind,
            oauthClientId: attachment?.oauthClientId,
            secret: JSON.stringify(next),
            episode,
            ...(expiresAt === undefined ? {} : { expiresAt }),
          },
          tx,
        );
        if (!attached) throw new CredentialRenewalUnavailable(connectionId, NO_LIVE_ATTACHMENT);
        await new ConnectionsRepository(tx).clearOperationCapabilities(scope, connectionId);
        if (renewed.grantedScopes !== undefined) await new ConnectionsRepository(tx).recordAuthorization(scope, connectionId, {grantedScopes: renewed.grantedScopes, invalidateCursor: false, at: new Date()});
        // Returned, not thrown: a throw would roll the refresh token back out with it.
        if (probeRefusal) {
          const identity = await new CredentialsRepository(tx).attachmentIdentity(scope, connectionId);
          return new CredentialProbeRefused(connectionId, probeRefusal.reason, identity?.revision);
        }
        return undefined;
      });
    } catch (error) {
      if (isLockTimeout(error)) {
        throw new CredentialRenewalUnavailable(
          connectionId,
          `another renewal of this Connection held its lock for more than ${this.#lockTimeoutMs} ms`,
        );
      }
      throw error;
    }

    if (locked instanceof CredentialProbeRefused) throw locked;
    if (locked) return { credential: locked };

    // Read back through the store rather than minting here: `CredentialStore` is the one place a
    // stored secret becomes a `SourceCredential`. Opened after the commit, so a key-custody round
    // trip never runs under the Connection's row lock, and under the episode, so a reconnect that
    // landed in between is not handed to this read. Another renewal may have landed in between too,
    // and its credential is as good as ours.
    const opened = await this.#credentials.openAttachable(scope, connectionId, episode);
    if (!opened) throw new CredentialRenewalUnavailable(connectionId, NO_LIVE_ATTACHMENT);
    return { credential: opened };
  }

  /**
   * A `session` renewal under the lock [rules 2 and 3 already held]: the connect-time exchange again,
   * from the sealed pair at the sealed origin, probed there before it is stored [rule 4, D14].
   */
  async #renewSession(
    request: CredentialRenewalRequest,
    authKind: Extract<AuthKind, { readonly kind: "session" }>,
    document: SourceSecretDocument,
    tx: DbExecutor,
  ): Promise<CredentialProbeRefused | undefined> {
    const { connectionId, episode, scope } = request;
    const { clientId, clientSecret, origin } = document;
    if (!clientId || !clientSecret) throw new CredentialCannotBeRenewed(connectionId, authKind.kind);
    let minted: TokenResponse;
    try {
      await admitOauthTokenRequest({ limiter: this.#limiter, owner: vaultIdFor(scope), tokenEndpoint: sessionLoginUrl(authKind, origin), phase: "token-post" });
      await request.admit?.();
      minted = await clientCredentialsToken({
        tokenEndpoint: sessionLoginUrl(authKind, origin),
        client: { clientId, clientSecret },
        guard: this.#guard,
      });
    } catch (cause) {
      if (isSourceWorkStopped(cause)) throw cause;
      if (cause instanceof TokenEndpointRefused && (cause.providerError === "invalid_client" || cause.providerError === "unauthorized_client")) {
        throw new OwnOauthClientRejected(connectionId);
      }
      // 429, 5xx, an outage, and a refusal we cannot read all end the read and leave the Connection
      // `active` [D15]. An unreadable body was masked before it existed and is not logged.
      const reason = cause instanceof TokenEndpointRefused ? `the token endpoint refused the exchange (status ${cause.status}${cause.providerError ? `, ${cause.providerError}` : ""})` : cause instanceof Error ? cause.message : "unknown";
      throw new CredentialRenewalUnavailable(connectionId, reason);
    }

    try {
      await request.admit?.();
      await request.probe(minted.accessToken, minted.otherFields);
    } catch (error) {
      // Nothing to keep of a refused token: the pair is sealed already, and the Connection ends.
      if (error instanceof CredentialProbeRefused) return error;
      this.#logger.warn(
        `connection ${connectionId}: the probe could not tell whether the minted token is good ` +
          `(${error instanceof Error ? error.name : "unknown"}); it is stored anyway`,
      );
    }

    const attached = await this.#credentials.attach(
      scope,
      connectionId,
      {
        kind: authKind.kind,
        secret: sessionSecret({ accessToken: minted.accessToken, clientId, clientSecret, origin }),
        episode,
        ...(minted.expiresAt === undefined ? {} : { expiresAt: minted.expiresAt }),
      },
      tx,
    );
    if (!attached) throw new CredentialRenewalUnavailable(connectionId, NO_LIVE_ATTACHMENT);
    await new ConnectionsRepository(tx).clearOperationCapabilities(scope, connectionId);
    return undefined;
  }

  /** The token POST, with rule 5's reading of every refusal. */
  async #post(
    connectionId: string,
    tokenEndpoint: string,
    client: OauthClientPair,
    refreshToken: string,
    clientAuth: TokenEndpointClientAuth | undefined,
    /** Whether `client` is the person's own  rather than ours. */
    own: boolean,
    owner: string,
    admit: (() => Promise<void>) | undefined,
    execution?: Pick<CredentialRenewalRequest, "signal" | "beforeExchange">,
  ): Promise<TokenResponse> {
    try {
      await admitOauthTokenRequest({ limiter: this.#limiter, owner, tokenEndpoint, phase: "token-post" });
      await admit?.();
      await execution?.beforeExchange?.();
      return await refreshAccessToken({ tokenEndpoint, client, refreshToken, clientAuth, guard: this.#guard, ...(admit ? {admit} : {}), ...(execution?.signal ? {signal: execution.signal} : {}) });
    } catch (cause) {
      if (cause instanceof TokenEndpointUnavailable) {
        const replacement = retainedRefreshTokenOf(cause);
        if (replacement) return { accessToken: "", refreshToken: replacement, expiresAt: new Date(0), grantedScopes: undefined, otherFields: {} };
        throw new CredentialRenewalUnavailable(connectionId, cause.message);
      }
      if (cause instanceof TokenEndpointRefused) {
        if (cause.status === 429) {
          throw new CredentialRenewalUnavailable(connectionId, "the token endpoint answered 429");
        }
        if (cause.providerError === undefined) {
          // Unknown provider bodies are discarded by the shared token seam: they may reflect any
          // request secret in an encoding the logger cannot mask.
          this.#logger.error(
            `connection ${connectionId}: the token endpoint refused the renewal with status ${cause.status} ` +
              "and an unrecognized error; the Connection stays active",
          );
          throw new CredentialRenewalUnavailable(connectionId, `the token endpoint refused the renewal (status ${cause.status}) with a body we cannot read`);
        }
        if (own && cause.providerError === "invalid_client") throw new OwnOauthClientRejected(connectionId);
        if (cause.providerError !== "invalid_grant") {
          // Every code but `invalid_grant` — `invalid_client` and the rest of §5.2's list, and codes
          // it does not list — is not the person's grant refused.
          this.#logger.error(
            `connection ${connectionId}: the token endpoint refused the renewal with ${cause.providerError} ` +
              `(status ${cause.status}) — not invalid_grant, so most likely a fault in our OAuth client ` +
              "configuration or code; the Connection stays active and every read will fail until it is fixed",
          );
          throw new CredentialRenewalUnavailable(connectionId, `the token endpoint refused the renewal (${cause.providerError})`);
        }
      }
      // `invalid_grant`: the grant is gone, and only the person can repair it.
      throw cause;
    }
  }
}

/** A person's own client out of a stored document, or `undefined` when it carries none. */
function ownClientOf(document: SourceSecretDocument): OauthClientPair | undefined {
  const { clientId, clientSecret } = document;
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/**
 * The wrapper that keeps one renewal per refused token **per process** in front of the lock, so the
 * callers in one heap that meet the same dead token share one renewal and one pooled connection
 * instead of queueing N of them on the advisory lock. Composes over **any** implementation.
 *
 * ⚠ **Keyed by the Connection and the refused access token, not by the Connection alone.** A caller
 * whose refused token differs from the flight's would be handed an answer computed for somebody
 * else's `current` — possibly the very token it was just refused, which it would retry into the
 * same `401`. Different refused tokens run separately and meet on the advisory lock instead.
 */
export class SingleFlightCredentialRenewal implements CredentialRenewal {
  readonly #inner: CredentialRenewal;
  readonly #flights = new SingleFlight<RenewedCredential>();

  constructor(inner: CredentialRenewal) {
    this.#inner = inner;
  }

  async renew(request: CredentialRenewalRequest): Promise<RenewedCredential> {
    return this.#flights.run(flightKey(request), () => this.#inner.renew(request));
  }
}

/** The Connection and a digest of the refused access token — the token itself never becomes a key. */
function flightKey(request: CredentialRenewalRequest): string {
  let refused: string;
  try {
    refused = readSecretDocument(request.current).accessToken ?? "";
  } catch {
    // An unreadable secret fails inside the renewal, for every caller alike; the key does not care.
    return request.connectionId;
  }
  return `${request.connectionId}:${createHash("sha256").update(refused).digest("base64url")}`;
}
