import { AccountPlanService, isAccountAvailabilityFailure } from "../billing/access.service.js";
import { Optional } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { type ConnectFailureReason, OAUTH_CALLBACK_PATH } from "@moat8/contract";
import { ApiError } from "../../platform/http/api-error.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import { type RateLimiter } from "../../platform/http/rate-limit.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import { OUTBOUND_ADDRESS_GUARD, type OutboundAddressGuard } from "../../platform/net/outbound-address-guard.js";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { connectFlowCookieNameFor } from "../../platform/config/config.schema.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { mintVaultScopeForResolvedPrincipal } from "../../platform/db/scope/vault-scope.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { sha256Hex } from "../identity/credential-hash.js";
import { bindsHttpOrigin, missingGrantedScopes, type ReservedAuthorizeParameter, oauthFlowOf } from "../ingestion/auth-kind.js";
import {
  type ProviderAccount,
  type SourcePlugin,
  type TokenResponseFields,
  nameEntersPathFor,
} from "../ingestion/source-plugin.js";
import { captureOAuthBinding, validateOAuthBinding, validateOAuthCallback, validateOAuthTokenOrigins,
  parseOAuthClientEnvelope, InvalidOAuthBinding, type OAuthBinding } from "../ingestion/oauth-binding.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { SourceCatalog } from "../ingestion/source-catalog.js";
import { permissionFamilies, operationPermission, type OperationRequirements } from "../ingestion/source-operation.js";
import { CredentialsRepository } from "./credentials.repository.js";
import type { OAuthAttachmentSnapshot } from "./oauth-states.table.js";
import { SourceRuntime } from "../ingestion/source-runtime.js";
import { RefreshService } from "../refresh/refresh.service.js";
import {
  ConnectionChangedUnderneath,
  ConnectionLifecycleService,
  ConnectionLimitReached,
  ConnectionTariffPaused,
  CredentialOwnerMismatch,
  NoSuchConnection,
  ProviderAccountAlreadyConnected,
  ProviderAccountMismatch,
} from "./connection-lifecycle.service.js";
import { connectFlowCookieHeader, holdsConnectFlow } from "./connect-flow-cookie.js";
import { captureConnect, connectFailureOf, funnelSourceOf } from "./connect-funnel.js";
import { InvalidConnectionTransition } from "./connection-state.js";
import type { ConnectionRow } from "./connections.table.js";
import { CREDENTIAL_CIPHER, type CredentialCipher, CredentialDecryptionError } from "./credential-cipher.js";
import { type OauthClientPair, OauthClientRegistry } from "./oauth-clients.js";
import { type OAuthStatePurpose, type OAuthStateRow } from "./oauth-states.table.js";
import { OAuthStatesRepository } from "./oauth-states.repository.js";
import { OAuthStatesUnscopedRepository } from "./unscoped/oauth-states.repository.js";
import {
  OAUTH_TOKEN_LIMITER,
  admitOauthTokenRequest,
  TokenEndpointRefused,
  TokenEndpointUnavailable,
  exchangeAuthorizationCode,
} from "./oauth-token-endpoint.js";
import { probeProviderAccount } from "./provider-account-probe.js";

/**
 * **The one OAuth flow every Source shares**  — start it here, finish it
 * here, and there is nowhere else either half can happen.
 *
 * That is the property, not a description of the file layout. A Source declares provider
 * *configuration* and never a flow [`auth-kind.ts`], has no callback route of its own, and therefore
 * cannot forget a check; it also cannot choose Implicit or ROPC, because there is no code path that
 * would run one. `AuthKind` has no member that can
 * express either. and there is no branch to audit.
 *
 * ## §3.2.2's evidence, which is the `state` record and the redirect URI
 *
 * - `state` is 32 random bytes, stored only as a SHA-256, found unexpired-and-unused and **burned in
 *   one conditional write** [`unscoped/oauth-states.repository.ts`]. Unknown, expired and already
 *   used are one refusal with one message, because a public route that distinguished them would
 *   answer whether a given `state` exists.
 * - `redirect_uri` is `${PUBLIC_ORIGIN}/api/oauth/callback`, built from configuration and **never from
 *   request input**, at both ends of the flow. There is no `return_to` anywhere in this file.
 *
 * ## ⚠ The second piece of evidence: the flow is bound to the browser that started it
 *
 * The record says *which flow*; a per-flow sealed cookie minted by `begin` says *which browser*, and
 * `complete` refuses when they disagree — **before** the record is looked up, so nothing is spent and
 * no code is exchanged. This closes a **planted** `state`: registration is open, so an attacker can
 * mint an authorize URL carrying their own `state` and their own `code_challenge`, send it to a
 * victim, and have the victim's grant land on the attacker's Connection with PKCE and `redirect_uri`
 * both satisfied by construction. `state` alone cannot see that; a cookie an attacker cannot set on
 * this origin can.
 *
 * ## The verifier is sealed, not signed, and it is a *different* secret from the credential
 *
 * A PKCE verifier must be given **back** to the provider, so a hash cannot be spent — hence
 * `CredentialCipher` rather than `sha256Hex`. Without it the two are
 * interchangeable ciphertexts and a row swap between `oauth_states` and `credentials` would decrypt
 * cleanly. ⚠ And when a verifier will **not** decrypt, that fails the *flow* and never the
 * Connection. the user starts again, and nothing about their live
 * credential moves.
 *
 * ## A provider's quirks are its declaration, not this file's defaults
 *
 * This file used to send `access_type=offline&prompt=consent` to every provider. Those are Google's,
 * and each Google plugin now declares them as `extraAuthorizeParameters`, with the reason they are
 * not decoration beside them. The flow sets a declaration's extras
 * first and its own parameters after, so no declaration can replace one of them.
 *
 * *"OPTIONAL, if
 * identical to the scope requested by the client"*), for every provider. One that carries `scope`, even `""`, is checked against the request exactly as before.
 *
 * ## What this file does not do, deliberately
 *
 * It **never revokes**. Google's revocation is project-wide, so revoking a
 * superseded token on reconnect would destroy the user's other two Google Credentials — the
 * 100-refresh-token ceiling is therefore *accepted*, and eviction arrives as `invalid_grant` →
 * `needs_reconnect`, which `credential-renewal.ts` already handles. There is no detection to build,
 * and pretending otherwise would be a branch that never runs.
 */

/** **10 minutes** — sign-in's own `SIGN_IN_COOKIE_TTL_MS`, because it is the same question: *how long
 * may an OAuth round trip take?* One constant for both flows, so a window that proves short moves for
 * both rather than drifting apart. A longer one for a consent screen was rejected until an expiry is
 * actually observed. */
export const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;

/** 32 bytes, exactly as sign-in's `state` is. Only its SHA-256 is stored. */
const STATE_BYTES = 32;

/** 64 bytes → 86 base64url characters, well inside RFC 7636's 43–128. */
const CODE_VERIFIER_BYTES = 64;

/** What a browser came back with. Every field is attacker-supplied and none of them names a Vault. */
export interface OauthCallbackQuery {
  readonly code: string | undefined;
  readonly state: string | undefined;
  /** Google's own refusal (`access_denied`, `consent_required`, …). Never echoed back to the user. */
  readonly error: string | undefined;
  readonly location?: string;
  readonly accountsServer?: string;
}

export type ConnectOutcome =
  | { readonly outcome: "connected"; readonly connectionId: string; readonly vaultId: string }
  | {
      readonly outcome: "failed";
      /**
       * `undefined` when there is no Connection for the browser to land on — then the SPA lands on
       * the list. Two ways to get there: no usable `state` named one, and **a refusal that ended the
       * Connection the flow had created**  — a first connect is removed and a reconnect that
       * started from `disconnected` goes back there, and neither has a card, so
       * naming it would send the browser to a detail screen that answers `404`.
       */
      readonly connectionId: string | undefined;
      /** The burned record's Vault; set exactly when `connectionId` is, so the landing can name it. */
      readonly vaultId?: string;
      readonly reason: ConnectFailureReason;
    };

export class OauthFlowUnavailable extends Error {
  constructor(sourceType: string, reason: string) {
    super(`the ${sourceType} Source cannot be connected through a browser: ${reason}`);
    this.name = "OauthFlowUnavailable";
  }
}

@Injectable()
export class OauthFlowService {
  readonly #logger = new Logger(OauthFlowService.name);
  readonly #config: ConfigService;
  readonly #database: DatabaseService;
  readonly #registry: SourceRegistry;
  readonly #runtime: SourceRuntime;
  readonly #connections: ConnectionLifecycleService;
  readonly #clients: OauthClientRegistry;
  readonly #cipher: CredentialCipher;
  readonly #analytics: AnalyticsService;
  readonly #refresh: RefreshService;
  readonly #guard: OutboundAddressGuard;
  readonly #limiter: RateLimiter;

  constructor(
    config: ConfigService,
    database: DatabaseService,
    registry: SourceRegistry,
    runtime: SourceRuntime,
    connections: ConnectionLifecycleService,
    clients: OauthClientRegistry,
    @Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher,
    analytics: AnalyticsService,
    refresh: RefreshService,
    @Inject(OUTBOUND_ADDRESS_GUARD) guard: OutboundAddressGuard,
    @Inject(OAUTH_TOKEN_LIMITER) limiter: RateLimiter,
    @Optional() private readonly access?: AccountPlanService,
    @Optional() private readonly catalog?: SourceCatalog,
  ) {
    this.#config = config;
    this.#database = database;
    this.#registry = registry;
    this.#runtime = runtime;
    this.#connections = connections;
    this.#clients = clients;
    this.#cipher = cipher;
    this.#analytics = analytics;
    this.#refresh = refresh;
    this.#guard = guard;
    this.#limiter = limiter;
  }

  /**
   * `${PUBLIC_ORIGIN}${OAUTH_CALLBACK_PATH}` — one callback for every Source.
   *
   * ⚠ **This exact string is registered with the provider**, and with every provider a future
   * Source adds: changing it — here, in `OAUTH_CALLBACK_PATH`, or in `PUBLIC_ORIGIN` — means
   * changing the Authorized redirect URI in the Google Cloud Console in the same commit, or every
   * connect answers `redirect_uri_mismatch`. That is the console checklist, and it is the reason
   * the path is a constant in `packages/contract` rather than a string in this getter.
   */
  get redirectUri(): string {
    return `${this.#requirePublicOrigin()}${OAUTH_CALLBACK_PATH}`;
  }

  /**
   * Starts a flow for a Connection that already exists, and answers the URL the **browser** travels
   * to **plus the `Set-Cookie` that binds the flow to this browser**.
   *
   * The Connection is created before this is called — by `POST /api/dashboard/connections`, or long ago for a
   * re-authorization — because the `state` record's whole job is to say which Connection a callback
   * belongs to, and a record pointing at a row that does not exist yet could not do it.
   *
   * ⚠ The caller must set the cookie on the same response that carries the URL. It is returned
   * rather than written here for the reason every other cookie in this codebase is: the service
   * decides *what* the header says and a controller owns the response
   * [`identity/auth.controller.ts`, `platform/http/cookies.ts`].
   */
  async begin(
    scope: VaultScope,
    connection: ConnectionRow,
    purpose: OAuthStatePurpose,
    /** The raw `Cookie:` header of the request starting the flow — other flows already in the air. */
    presentedCookies: string | undefined,
    /**
     * The person's own OAuth client, for a Source declaring `oauthClient: { from: "connection" }`; absent for every other. `ConnectService` refuses a mismatch first.
     */
    ownClient?: OauthClientPair,
    capturedBinding?: OAuthBinding,
    upgrade?: {readonly scopes: readonly string[]; readonly choices: {family: string; profile: string}[]; readonly requirements: OperationRequirements[]},
  ): Promise<{ readonly authorizeUrl: string; readonly setCookie: string }> {
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#registry.require(connection.sourceType);
    const flow = oauthFlowOf(plugin.authKind);
    if (!flow) {
      throw new OauthFlowUnavailable(connection.sourceType, `its ${plugin.authKind.kind} AuthKind declares no OAuth flow`);
    }
    const authKind = plugin.authKind;
    if (authKind.kind !== "oauth2-refresh" && authKind.kind !== "oauth2-access-only") throw new InvalidOAuthBinding();
    const binding = bindsHttpOrigin(authKind)
      ? validateOAuthBinding(authKind, capturedBinding ?? captureOAuthBinding(authKind, { config: connection.config }), (address) => this.#guard.admits(address))
      : undefined;
    const tokenEndpoint = binding?.tokenEndpoint ?? flow.tokenEndpoint;
    const personsOwn = flow.oauthClient.from === "connection";
    const client = flow.oauthClient.from === "connection" ? ownClient : this.#clients.find(flow.oauthClient.key);
    if (!client) {
      throw new OauthFlowUnavailable(
        connection.sourceType,
        personsOwn
          ? "the person's own OAuth client was not given"
          : `no OAuth client is configured under ${JSON.stringify(flow.oauthClient.key)} — see platform/config`,
      );
    }

    const knownScopes = new Set([...flow.scopes, ...permissionFamilies(plugin.operations ?? {}).flatMap(family => family.profiles.flatMap(profile => profile.requested_scopes))]);
    const requestedScopes = [...new Set([...flow.scopes, ...(purpose === "reauthorize" ? (connection.grantedScopes ?? []).filter(scope => knownScopes.has(scope)) : []), ...(upgrade?.scopes ?? [])])];
    let attachmentSnapshot: OAuthAttachmentSnapshot | undefined;
    if (upgrade && purpose === "reauthorize" && connection.connectedAt && connection.providerAccountId) {
      const attached = await new CredentialsRepository(this.#database.db).attachmentIdentity(scope, connection.id);
      if (attached?.oauthClientId) {
        if (attached.oauthClientId !== client.clientId) throw new ApiError(409, "connection_needs_reconnect", "OAuth client no longer matches this attachment");
        attachmentSnapshot = {credentialId: attached.id, oauthClientId: attached.oauthClientId, connectedAt: connection.connectedAt.toISOString(), providerAccountId: connection.providerAccountId, credentialOwnerId: connection.credentialOwnerId};
      }
    }
    if (upgrade && (!attachmentSnapshot || !this.#config.config.sourceOperationsEnabled)) throw new ApiError(503, "source_operations_unavailable", "Source permission upgrades are unavailable");

    try {
      await admitOauthTokenRequest({ limiter: this.#limiter, owner: vaultIdFor(scope), tokenEndpoint, phase: "flow-start" });
    } catch (cause) {
      if (cause instanceof TokenEndpointUnavailable) {
        throw new ApiError(503, "request_failed", "The service cannot start this connection right now. Try again shortly.");
      }
      throw cause;
    }
    const state = randomBytes(STATE_BYTES).toString("base64url");
    const codeVerifier = randomBytes(CODE_VERIFIER_BYTES).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + OAUTH_FLOW_TTL_MS);

    await new OAuthStatesRepository(this.#database.db).create(scope, {
      connectionId: connection.id,
      stateSha256: sha256Hex(state),
      codeVerifierEncrypted: await this.#cipher.encrypt(codeVerifier, {
        connectionId: connection.id,
        purpose: "pkce-verifier",
      }),
      // Captured **now**, and never re-read from the plugin at callback time: a deploy between start
      // and callback would change the answer, and the granted-scope check would then be against a
      // question nobody asked.
      // The person's own client rides here, sealed, until the callback folds it into the Credential. Never ours: that one is configuration, re-read at callback.
      ...(personsOwn
        ? {
            clientEncrypted: await this.#cipher.encrypt(
              JSON.stringify({ clientId: client.clientId, clientSecret: client.clientSecret, ...(binding ? { binding } : {}) }),
              { connectionId: connection.id, purpose: "oauth-client" },
            ),
          }
        : {}),
      requestedScopes,
      attachmentSnapshot,
      operationUpgrade: upgrade ? {choices: upgrade.choices, requirements: upgrade.requirements} : undefined,
      purpose,
      expiresAt,
    });

    // Typed against the reserved list, so the flow cannot set a parameter a plugin is still allowed
    // to declare [`auth-kind.ts`, `RESERVED_AUTHORIZE_PARAMETERS`].
    const own: Record<ReservedAuthorizeParameter, string> = {
      client_id: client.clientId,
      redirect_uri: this.redirectUri,
      response_type: "code",
      scope: requestedScopes.join(binding?.scopeSeparator ?? authKind.scopeSeparator ?? " "),
      state,
      code_challenge: codeChallenge,
      // S256 and only S256. `plain` is neither offered nor accepted, so there is no negotiation for a
      // downgrade to win [`google-oidc.service.ts` says the same for sign-in].
      code_challenge_method: "S256",
    };
    const url = new URL(binding?.authorizationEndpoint ?? flow.authorizationEndpoint);
    // The provider's quirks first, the flow's own parameters after: a declaration naming a reserved
    // one is refused by `test/auth-kind-declarations.test.ts`, and would be overwritten here anyway.
    for (const [name, value] of Object.entries(flow.extraAuthorizeParameters)) url.searchParams.set(name, value);
    for (const [name, value] of Object.entries(own)) url.searchParams.set(name, value);

    return {
      authorizeUrl: url.toString(),
      // ⚠ The second piece of evidence. Its window is the flow's own, so
      // the cookie can never outlive the record it speaks for.
      setCookie: connectFlowCookieHeader({
        ...this.#flowCookie,
        presented: presentedCookies,
        state,
        expiresAt,
        now,
      }),
    };
  }

  /**
   * **The callback's whole decision**, from an attacker-supplied query string to an outcome.
   *
   * Order is load-bearing throughout, and each step says why. The one rule above all of them: **a
   * failure never moves a Connection the flow did not create.** A refused flow leaves an `active`
   * Connection `active` with its live credential and a `needs_reconnect` one exactly where it was.
   *
   * ⚠ **What the second half of that sentence used to say, and why it was wrong**. It read
   * *"…and a first connect `connecting` for the sweep to collect"*, and the sweep cannot collect it:
   * `AbandonedFlowsService` repairs a Connection only when its `oauth_states` row is **unused**, and
   * every path below has already burned it. So a refused connect left a row in `connecting` for
   * ever — a permanent *Connecting…* card with no button, since the SPA offers *Reconnect* on
   * `needs_reconnect` alone — and the sweep then deleted the only row that pointed at it. Every
   * refusal past the burn therefore goes through {@link #refuse}, which ends the flow the way the
   * sweep would have ended it at expiry.
   */
  async complete(
    query: OauthCallbackQuery,
    /** The raw `Cookie:` header. Carries the per-flow binding and nothing this route authenticates. */
    presentedCookies: string | undefined,
  ): Promise<ConnectOutcome> {
    if (!query.state) return failed(undefined, "link_expired");

    // ⚠ **Before the record, and therefore before anything is spent**.
    // The record proves *which flow*; this proves *which browser*, and a planted `state` fails here
    // — with the attacker's own record unburned and the victim's authorization code never
    // exchanged, so no live refresh token is ever issued for a grant we are about to refuse.
    //
    // Missing, unsealable, expired and simply-not-listed are **one** refusal, and because it is
    // decided from the cookie alone it answers nothing about whether this `state` exists — which is
    // what lets `wrong_browser` be a code of its own without becoming an existence oracle.
    const cookie = this.#flowCookie;
    const startedHere = holdsConnectFlow({
      presented: presentedCookies,
      name: cookie.name,
      secret: cookie.secret,
      state: query.state,
      now: new Date(),
    });
    if (!startedHere) {
      this.#logger.warn("a callback arrived in a browser that did not start the flow it names");
      return failed(undefined, "wrong_browser");
    }

    // **Burned first, before anything is judged** — the same ordering `AuthController.callback` uses
    // for the sign-in cookie. A `state` that survived a failure would be a `state` an attacker could
    // retry against, and every exit below therefore spends it exactly once.
    const record = await new OAuthStatesUnscopedRepository(this.#database.db).burn(sha256Hex(query.state), new Date());
    if (!record) return failed(undefined, "link_expired");

    // **The scope comes from the burned record and from nowhere else**. The query string carries a code and a state; it does not carry, and cannot influence,
    // the Vault or the Connection.
    const scope = mintVaultScopeForResolvedPrincipal({ kind: "oauth-state", vaultId: record.vaultId });

    const connection = await this.#connections.find(scope, record.connectionId);
    // The Connection was disconnected, or swept, while the user was at the consent screen. There is
    // nothing to complete and nothing to repair.
    //
    // ⚠ **Resolved before the query is judged, which it was not** [F7]. The two refusals below —
    // a user who pressed *Cancel*, and a provider that came back with neither a code nor an error —
    // are the *most common* endings this route has, and they were answered straight from the record
    // with the Connection never read and therefore never ended. Reading it here costs one `select`
    // on a path that is about to spend an authorization code, and it is what lets every refusal past
    // this point be a refusal of a Connection rather than of an id.
    if (!connection) return failed(undefined, "link_expired");

    /** Every refusal from here on, with the flow's Connection ended the way the sweep would end it. */
    const refuse = (reason: ConnectFailureReason): Promise<ConnectOutcome> =>
      this.#refuse(scope, connection, record.purpose, reason);

    if (record.operationUpgrade && (!this.#config.config.sourceOperationsEnabled || this.catalog?.isSwitchedOff(connection.sourceType))) return refuse("provider_error");
    if (record.attachmentSnapshot) {
      const snapshot = record.attachmentSnapshot;
      const current = await new CredentialsRepository(this.#database.db).attachmentIdentity(scope, connection.id);
      if (connection.connectedAt?.toISOString() !== snapshot.connectedAt || connection.providerAccountId !== snapshot.providerAccountId || connection.credentialOwnerId !== snapshot.credentialOwnerId || current?.id !== snapshot.credentialId || current.oauthClientId !== snapshot.oauthClientId) return refuse("link_expired");
    }

    if (query.error !== undefined) {
      // Not echoed back: it is attacker-influenceable text on an unauthenticated response.
      return refuse(query.error === "access_denied" ? "denied" : "provider_error");
    }
    if (!query.code) return refuse("provider_error");
    if (this.#config.config.billingEnforcementEnabled && connection.tariffPaused) return refuse("connection_tariff_paused");

    const plugin = this.#registry.require(connection.sourceType);
    const flow = oauthFlowOf(plugin.authKind);
    if (!flow) return refuse("provider_error");

    let codeVerifier: string;
    try {
      codeVerifier = await this.#cipher.decrypt(record.codeVerifierEncrypted, {
        connectionId: record.connectionId,
        purpose: "pkce-verifier",
      });
    } catch (cause) {
      // ⚠  **This fails the flow, never the Connection.** A verifier is
      // ten minutes old and re-obtainable by starting again, so the honest user-facing sentence is
      // the same one an expired link gets; an unreadable *credential* is a different matter entirely
      // and must never be self-repaired by a user one Connection at a time.
      if (cause instanceof CredentialDecryptionError) {
        this.#logger.error(`the PKCE verifier for connection ${record.connectionId} could not be opened`);
        return refuse("link_expired");
      }
      throw cause;
    }

    // Ours from configuration, or the person's own off the burned record.
    const own = flow.oauthClient.from === "connection";
    let client: OauthClientPair;
    let binding: OAuthBinding | undefined;
    if (flow.oauthClient.from === "config") {
      client = this.#clients.require(flow.oauthClient.key);
    } else {
      const own = await this.#ownClientOf(record);
      if (!own) return refuse("link_expired");
      client = own.client;
      binding = own.binding;
    }

    const authKind = plugin.authKind;
    if (authKind.kind !== "oauth2-refresh" && authKind.kind !== "oauth2-access-only") return refuse("provider_error");
    if (record.attachmentSnapshot && record.attachmentSnapshot.oauthClientId !== client.clientId) return refuse("provider_error");
    try {
      binding = validateOAuthBinding(authKind, binding, (address) => this.#guard.admits(address));
      validateOAuthCallback(authKind, binding, query);
    } catch { return refuse("provider_error"); }
    const tokenEndpoint = binding?.tokenEndpoint ?? flow.tokenEndpoint;
    let token: Awaited<ReturnType<typeof exchangeAuthorizationCode>>;
    try {
      await admitOauthTokenRequest({ limiter: this.#limiter, owner: vaultIdFor(scope), tokenEndpoint, phase: "token-post" });
      await this.access?.assertConnectionSettings(scope.vaultId, connection.id);
      token = await exchangeAuthorizationCode({
        tokenEndpoint,
        guard: this.#guard,
        client,
        code: query.code,
        codeVerifier,
        redirectUri: this.redirectUri,
        clientAuth: binding?.tokenEndpointClientAuth ?? flow.tokenEndpointClientAuth,
      });
    } catch (cause) {
      if (cause instanceof ConnectionTariffPaused) return refuse("connection_tariff_paused");
      if (cause instanceof TokenEndpointRefused || cause instanceof TokenEndpointUnavailable) {
        this.#logger.warn({ operation: "oauth_token_exchange_failed", connection_id: connection.id, ...safeErrorForLog(cause) });
        // ⚠ Only the person's own client earns its own reason: `invalid_client` for ours is our
        // configuration, and *check them and connect again* would be advice nobody can follow.
        if (own && cause instanceof TokenEndpointRefused && cause.providerError === "invalid_client") {
          return refuse("oauth_client_rejected");
        }
        return refuse("provider_error");
      }
      throw cause;
    }

    try { validateOAuthTokenOrigins(authKind, binding, token.otherFields, true, (address) => this.#guard.admits(address)); }
    catch { return refuse("provider_error"); }

    // ⚠ **Granular consent, checked before the credential is attached**. The order is
    // the load-bearing part: a partially-scoped token attached and then judged would have already
    // replaced a good one. The token we obtained and refused is **dropped, not revoked** — see the
    // header — and expires on the provider's own schedule.
    //
    // A response that carried **no** `scope` was granted as requested, and "requested" means the scopes recorded when this flow began — never the
    // plugin's current ones, for the reason `begin` records them. A `scope` that is present, even
    // `""`, is the grant and is checked.
    const grantedScopes = token.grantedScopes ?? record.requestedScopes;
    const missing = missingGrantedScopes(authKind, record.requestedScopes, grantedScopes);
    if (missing.length > 0 || record.operationUpgrade?.requirements.some(requirement => operationPermission(requirement, grantedScopes) === "missing")) {
      this.#logger.warn(`connection ${connection.id} was not connected: the provider permission package was not confirmed`);
      return refuse("insufficient_scopes");
    }

    // ⚠ **A grant with no refresh token is refused, not stored**. `JSON.stringify`
    // drops an `undefined` field, so an omitted `refresh_token` used to produce an `active`
    // Connection whose secret document simply had no `refreshToken` — a Connection the user was told
    // had worked and which dies silently at the first access-token expiry, an hour later, as
    // `credentialStale` on a credential that cannot be renewed.
    //
    // Only `oauth2-refresh` can say this, and it is the declaration that says it: the kind's whole
    // meaning is *renewable without the user* [`auth-kind.ts`, `isRenewable`], and a renewable
    // credential with nothing to renew from is a contradiction rather than a degraded state. The
    // token is dropped, not revoked, exactly as a partially-scoped one is — see the header.
    if (plugin.authKind.kind === "oauth2-refresh" && token.refreshToken === undefined) {
      this.#logger.warn(
        `connection ${connection.id} was not connected: the grant carried no refresh token, and an ` +
          "oauth2-refresh credential without one dies at its first expiry",
      );
      return refuse("provider_error");
    }

    let identity: ProviderAccount;
    try {
      await this.access?.assertConnectionSettings(scope.vaultId, connection.id);
      // The token response's other fields go to the slot from here and from nowhere else: a provider
      // with no `/me` names the caller only in them (Fathom's `user_id`).
      identity = await this.#providerAccount(scope, connection, plugin, token.accessToken, token.otherFields, binding);
    } catch (cause) {
      // Keep the classifier's finite verdict, never its provider-owned reason text.
      if (cause instanceof ConnectionTariffPaused) return refuse("connection_tariff_paused");
      if (isAccountAvailabilityFailure(cause)) throw cause;
      const outcome = plugin.errorClassifier(cause);
      const kind = ["retry", "throttled", "credentialStale", "needsReconnect", "cursorInvalid", "itemGone", "forbidden", "unretrievable", "fatal"].includes(outcome.kind) ? outcome.kind : "unknown";
      this.#logger.warn({ operation: "oauth_provider_identity_failed", connection_id: connection.id, outcome: kind, ...safeErrorForLog(cause) });
      return refuse("provider_error");
    }

    const input = {
      providerAccountId: identity.account,
      // ⚠ **The principal, and it goes no further than the guard**. It is not in the log line above, not in the refusal below, and not in
      // anything this route renders — see `connections.credential_owner_id`.
      credentialOwnerId: identity.credentialOwner,
      credential: {
        kind: plugin.authKind.kind,
        oauthClientId: client.clientId,
        // A person's own client is sealed beside the tokens it was issued to, and erased with them.
        secret: JSON.stringify({
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
          ...(own ? { clientId: client.clientId, clientSecret: client.clientSecret } : {}),
          ...(binding ? { binding, origin: binding.apiOrigin } : {}),
        }),
        ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
      },
      grantedScopes,
    } as const;

    try {
      await this.access?.assertVault(scope.vaultId);
      // `connect` is the only purpose that may bind a *new* account; `reauthorize` goes through the
      // method that refuses a different one. The two are one line apart and are not
      // interchangeable — which is exactly why `purpose` is a column rather than something inferred
      // from the Connection's state at callback time.
      if (record.purpose === "connect") {
        // ⚠ **The account's name is written here, and this is the only moment it could be**. A redirect create has no account to ask about,
        // so `identity.accountName` — a Notion workspace's `workspace_name`, a Jira account's
        // `me.name` — used to be computed above and dropped on the floor. It now reaches the row: the
        // card's second line, and for the four Sources that declare it, the readable half of the
        // account folder, frozen from here on.
        await this.#connections.completeConnect(scope, connection.id, {
          ...input,
          accountName: identity.accountName,
          nameEntersPath: nameEntersPathFor(plugin.display),
        });
        // The first time this Connection is `active`. Sent here, by
        // `completeConnect`'s one caller, because the lifecycle cannot see the Source's mark.
        captureConnect(this.#analytics, this.#database.db, scope, plugin, "connect_succeeded", "connect");
      } else {
        // ⚠ **The label catches up on a reauthorize too**. The
        // callback already asked the provider who this is; a renamed workspace should not have to wait
        // for a different route to say so. The folder is written only where it is still `null`.
        await this.#connections.reconnect(scope, connection.id, {
          ...input,
          accountName: identity.accountName,
          nameEntersPath: nameEntersPathFor(plugin.display),
        }, {expectedAttachment: record.attachmentSnapshot ?? undefined, beforeAttach: record.operationUpgrade ? () => {
          if (!this.#config.config.sourceOperationsEnabled || this.catalog?.isSwitchedOff(connection.sourceType) || (flow.oauthClient.from === "config" && this.#clients.find(flow.oauthClient.key)?.clientId !== client.clientId)) throw new ApiError(503, "source_operations_unavailable", "Source permission upgrade is unavailable");
        } : undefined});
        // A person's repair landed.
        captureConnect(this.#analytics, this.#database.db, scope, plugin, "connect_succeeded", "reauthorize");
      }
    } catch (cause) {
      if (cause instanceof ConnectionTariffPaused) return refuse("connection_tariff_paused");
      if (isAccountAvailabilityFailure(cause)) throw cause;
      if (cause instanceof ConnectionLimitReached) return refuse("connection_limit_reached");
      // ⚠ Two errors, one reason, as `connect.service.ts`'s pasted-token path already maps them: the same account with another principal inside it — a Notion workspace
      // reconnected by a colleague — would swap the visible corpus under the archive.
      if (cause instanceof ProviderAccountMismatch || cause instanceof CredentialOwnerMismatch) {
        return refuse("different_account");
      }
      // ⚠ **The account is already held by a Connection this person can see**. Only a
      // *live* holder reaches here: a `disconnected` one is a tombstone and `#bindProviderAccount`
      // releases it, because a disconnected row has no card and refusing would leave nowhere to go.
      // So `already_connected`'s sentence may say *open it from your sources and reconnect it* — the
      // screen it names provably exists.
      //
      // The token exchanged a few lines above is **dropped, not stored and not revoked**, exactly as
      // the partially-scoped and refresh-token-less grants are. Revoking is not an option we are
      // withholding out of caution: Google's revocation is project-wide, so
      // revoking this grant would destroy the same Google Account's other four Connections. It
      // expires on the provider's own schedule and costs one of the hundred refresh grants. Stated here because it is exactly the kind of thing a later reader "fixes".
      if (cause instanceof ProviderAccountAlreadyConnected) {
        // ⚠ `heldBy` is `undefined` on the `23505` arm and the line says so, rather than naming a
        // Connection: the winner's id is genuinely unknowable inside an aborted transaction, and this
        // line used to be handed the **loser's** own id, so an operator read *connection X already
        // holds the account* about the connection that had just failed to get it.
        this.#logger.warn(
          `connection ${connection.id} was not connected: ` +
            `${cause.heldBy === undefined ? "another connection" : `connection ${cause.heldBy}`} in the same vault ` +
            "already holds that provider account for this Source",
        );
        return refuse("already_connected");
      }
      // ⚠ **Every other failure of the state machine is a redirect too, and that is a decision.**
      // It used to be a 500: the `state` was already burned, the provider had already issued a live
      // refresh token, and the user was shown a framework error page on a URL carrying an
      // authorization code — with no landing, no reason and no way back into the flow. These four
      // are the lifecycle's *own* vocabulary [`connection-lifecycle.service.ts`], every one of them
      // reachable from a Connection that moved while the person was at the consent screen, and none
      // of them is a bug in this file. `provider_error` is the honest code: from where the user
      // stands the connection did not complete and trying again is the right advice.
      //
      // Anything else still throws. Mapping *unknown* errors to a redirect would turn a genuine
      // defect into a tidy 302 nobody ever investigates, and the loud failure is worth more than the
      // tidy one.
      //
      // ⚠ **Why the four did not cover the fifth, written down so the next lifecycle error is not
      // discovered the same way**. The list above is a *list*. a description of a cause, not a rule about coverage.
      // The `23505` fails that description in every particular. Nothing moved: the colliding row had
      // been sitting there since a disconnect weeks earlier, and the flow was refused by an
      // invariant of the *schema* rather than by the state machine, so it arrived as a driver error
      // with no class of ours anywhere in it and fell straight through `throw cause`. The general
      // shape, which is what a later writer needs: **a rule that enumerates the failures it knows
      // cannot answer for the failures it does not**, and here the cost of the gap was the exact
      // outcome the paragraph above says was fixed — a framework 500 on a URL carrying an
      // authorization code. The remedy is not a wider catch. It is that every write this block calls
      // raises a *named* error for every refusal it can produce, so a bare driver error remains what
      // it should be: a defect, loud, and never a user-facing sentence.
      if (
        cause instanceof ConnectionChangedUnderneath ||
        cause instanceof NoSuchConnection ||
        cause instanceof InvalidConnectionTransition
      ) {
        this.#logger.warn({ operation: "oauth_connection_changed", connection_id: connection.id, ...safeErrorForLog(cause) });
        return refuse("provider_error");
      }
      throw cause;
    }

    // A first connect's first read goes now, not at the first pulse — after the commit, and never for
    // a reauthorize. Best-effort: it
    // never throws.
    if (record.purpose === "connect") await this.#refresh.requestReadAfterConnect(scope, connection);
    return { outcome: "connected", connectionId: connection.id, vaultId: scope.vaultId };
  }

  /**
   * ⚠⚠ **One refusal, one ending**  — every failure past the burn, and the reason there is one
   * method rather than a repair beside each `return`.
   *
   * The `state` record is burned **first**, before anything is judged, so that no failure leaves a
   * value an attacker could retry against. The price is that
   * `AbandonedFlowsService.sweep` — which repairs a Connection only while its record is *unused* —
   * can no longer see this flow at all, and then deletes the burned row, taking with it the only
   * pointer any later sweep could have followed. So a refused connect sat in `connecting` for ever:
   * a *Connecting…* card with no button on it, because the SPA offers *Reconnect* on
   * `needs_reconnect` and nothing else. That is not a rare arm.
   *
   * **The ending is not invented here.** `ConnectionLifecycleService.abandonRefusedFlow` applies the
   * sweep's own table — delete a first connect, return a reconnect to `disconnected`, leave an
   * `active` or `needs_reconnect` Connection exactly where it is — because a refused callback *is* an
   * abandoned flow, one whose ending we learned about now rather than in ten minutes.
   *
   * ⚠ **The repair's own failure never replaces the refusal**, which is `compensateUnstartedConnect`'s
   * rule in the sibling path [`connect.service.ts`]: the user still gets their landing and their
   * reason, an operator gets a line naming the row (the sweep collects it as an orphan), and a
   * database fault here does not turn a tidy refusal into a `500` on a URL carrying an authorization
   * code.
   */
  async #refuse(
    scope: VaultScope,
    connection: ConnectionRow,
    purpose: OAuthStatePurpose,
    reason: ConnectFailureReason,
  ): Promise<ConnectOutcome> {
    // A refused repair too, as `reauthorize`.
    const source = funnelSourceOf(this.#registry, connection.sourceType);
    captureConnect(this.#analytics, this.#database.db, scope, source, "connect_failed", purpose, connectFailureOf(reason));
    try {
      const ending = await this.#connections.abandonRefusedFlow(scope, connection.id, purpose);
      // A Connection with no card must not be the landing: `/app/sources/:id` would answer `404` for it, so the browser goes to the list carrying the same reason.
      return failed(ending === "left-where-it-was" ? connection.id : undefined, reason, scope.vaultId);
    } catch (failure) {
      this.#logger.error({ operation: "oauth_refused_flow_cleanup_failed", connection_id: connection.id, ...safeErrorForLog(failure) });
      // A `connecting` Connection has no screen either, so the list.
      return failed(connection.state === "connecting" ? undefined : connection.id, reason, scope.vaultId);
    }
  }

  /**
   * **The person's own client, off the burned record** — or `undefined` when it is missing or will not
   * open, which fails the flow like an unreadable verifier does and never the Connection.
   */
  async #ownClientOf(record: OAuthStateRow): Promise<{ readonly client: OauthClientPair; readonly binding?: OAuthBinding } | undefined> {
    if (!record.clientEncrypted) {
      this.#logger.error(`the flow for connection ${record.connectionId} carries no OAuth client`);
      return undefined;
    }
    try {
      return parseOAuthClientEnvelope(await this.#cipher.decrypt(record.clientEncrypted,
        { connectionId: record.connectionId, purpose: "oauth-client" }));
    } catch (cause) {
      if (!(cause instanceof CredentialDecryptionError) && !(cause instanceof InvalidOAuthBinding)) throw cause;
    }
    this.#logger.error(`the OAuth client for connection ${record.connectionId} could not be opened`);
    return undefined;
  }

  /** Name, `Secure` and key for the per-flow cookie, resolved per call as every config read is. */
  get #flowCookie(): { readonly name: string; readonly secure: boolean; readonly secret: string | undefined } {
    const { sessionCookie, sessionSecret } = this.#config.config;
    return {
      // `Secure` and the
      // `__Host-` prefix outside development. covers this cookie without a fourth variable.
      name: connectFlowCookieNameFor(sessionCookie.name),
      secure: sessionCookie.secure,
      secret: sessionSecret,
    };
  }

  /**
   * **Which account at the provider this grant belongs to**.
   *
   * The body of this was lifted to a free function, because the pasted-token routes
   * make the same call for a Connection that does not exist yet — see
   * [`provider-account-probe.ts`](./provider-account-probe.ts), which carries the whole argument.
   * What is left here is the unpacking of a `ConnectionRow` into the two facts the probe needs, and
   * nothing about this flow moved to accommodate the second caller.
   */
  async #providerAccount(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    accessToken: string,
    tokenFields: TokenResponseFields,
    binding?: OAuthBinding,
  ): Promise<ProviderAccount> {
    return probeProviderAccount({
      runtime: this.#runtime,
      plugin,
      connectionId: connection.id,
      scope,
      accessToken,
      tokenFields,
      // The row's own config, written at `beginConnect` before this callback ever runs
      //  — the same reason the pasted-token routes pass theirs.
      config: binding?.region ? { ...connection.config, region: binding.region, environment: binding.environment } : connection.config,
      ...(binding ? { origin: binding.apiOrigin } : {}),
    });
  }

  #requirePublicOrigin(): string {
    const origin = this.#config.config.publicOrigin;
    if (!origin) throw new Error("PUBLIC_ORIGIN is not set — see platform/config");
    return origin.replace(/\/$/, "");
  }
}

function failed(connectionId: string | undefined, reason: ConnectFailureReason, vaultId?: string): ConnectOutcome {
  return { outcome: "failed", connectionId, vaultId: connectionId === undefined ? undefined : vaultId, reason };
}

/** Re-exported so the sweep and the tests name one type rather than two [`oauth-states.table.ts`]. */
export type { OAuthStatePurpose, OAuthStateRow };
