import { AccountPlanService, isAccountAvailabilityFailure } from "../billing/access.service.js";
import { isDeepStrictEqual } from "node:util";
import { SlackArchiveRepository } from "./slack-archive.repository.js";
import { Optional } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { type ConnectionRefusalReason, type ErrorEnvelope, connectionRefusalReasonSchema } from "@moat8/contract";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { sourcePermissionChoicesSchema } from "@moat8/contract";
import { permissionFamilies, operationPermission, type OperationRequirements } from "../ingestion/source-operation.js";
import { CredentialsRepository } from "./credentials.repository.js";
import { OUTBOUND_ADDRESS_GUARD, type OutboundAddressGuard } from "../../platform/net/outbound-address-guard.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import { mintVaultScopeForResolvedPrincipal, type VaultScope } from "../../platform/db/scope/vault-scope.js";
import { PushRegistrationsUnscopedRepository } from "./unscoped/push-registrations.repository.js";
import { PushRegistrationsRepository } from "./push-registrations.repository.js";
import { PushEndpointsUnscopedRepository } from "./unscoped/push-endpoints.repository.js";
import type { PushRegistrationPayload } from "./push-registration.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { ApiError } from "../../platform/http/api-error.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import type { RateLimiter } from "../../platform/http/rate-limit.js";
import {
  type ConnectPath,
  connectVia,
  needsOwnOauthClient,
  permissionsUrlOf,
  revocationEndpointOf,
  sessionLoginUrl,
  suppliesOrigin,
} from "../ingestion/auth-kind.js";
import { captureOAuthBinding, validateOAuthBinding, declaredConnectionOrigin, InvalidOAuthBinding, type OAuthBinding } from "../ingestion/oauth-binding.js";
import { bindsHttpOrigin } from "../ingestion/auth-kind.js";
import { readSecretDocument } from "../ingestion/credential-authorizer.js";
import { InvalidConnectionHttpOrigin } from "../ingestion/connection-http-origin.js";
import {
  type DirectConnDocument,
  authorizerFor,
  pastedAccess,
  pastedSecret,
  sealedClientIdOf,
  sealedOriginOf,
  sessionSecret,
  storedDirectConnDocument,
} from "../ingestion/credential-authorizer.js";
import { captureForVault } from "../identity/vault-account.js";
import { HORIZON_DAYS_KEY, horizonDaysOf } from "../ingestion/horizon.js";
import { nodeSettingsOf } from "../ingestion/node-settings.js";
import { isSkipping } from "../ingestion/source-outcome.js";
import type { HostKeyTrust, SshHostKey } from "../ingestion/tunnel-opener.js";
import {
  type BrowsePage,
  type NodeSetting,
  type PushDelivery,
  type SourcePlugin,
  isAccountNameless,
  isRepairable,
  nameEntersPathFor,
  pushDeliveryOf,
  pushEndpointUrl,
  PushRegistrationRejected,
} from "../ingestion/source-plugin.js";
import { NoSuchSource, SourceRegistry } from "../ingestion/source-registry.js";
import { SourceRuntime } from "../ingestion/source-runtime.js";
import { type CatalogEntry, SourceCatalog } from "../ingestion/source-catalog.js";
import { RefreshService } from "../refresh/refresh.service.js";
import {
  ConnectionChangedUnderneath,
  ConnectionLifecycleService,
  CredentialOwnerMismatch,
  NoSuchConnection,
  ProviderAccountAlreadyConnected,
  ProviderAccountConnectedElsewhere,
  pushRegistrationLock,
  ProviderAccountMismatch,
  type PushRegistration,
} from "./connection-lifecycle.service.js";
import { type ConnectFailure, type ConnectPurpose, captureConnect, connectFailureOf } from "./connect-funnel.js";
import { InvalidConnectionTransition } from "./connection-state.js";
import { ConnectionsRepository } from "./connections.repository.js";
import type { ConnectionRow } from "./connections.table.js";
import { type ConnectionView, type ConnectionViewContext, toConnectionView } from "./connections-view.js";
import { CredentialStore } from "./credential-store.js";
import {
  type DatabaseEditInput,
  type DatabaseLoginInput,
  directConnDocumentFrom,
  editedDirectConnDocument,
} from "./database-login.js";
import { databaseProbeRefusalOf, needsUnnarrowedDial } from "./database-probe-refusal.js";
import { VaultSshKeyService } from "./vault-ssh-key.service.js";
import { type OauthClientPair, OauthClientRegistry } from "./oauth-clients.js";
import { TokenEndpointRefused, TokenEndpointUnavailable, admitOauthTokenRequest, clientCredentialsToken } from "./oauth-token-endpoint.js";
import { OauthFlowService } from "./oauth-flow.service.js";
import { type ProbedProviderAccount, probeProviderAccount } from "./provider-account-probe.js";
import type { SourceCredential } from "./source-credential.js";
import { AbandonedFlowsRepository } from "./unscoped/abandoned-flows.repository.js";

/**
 * **The Dashboard API's half of the connect path** — everything a session may do to a Connection.
 *
 * The controller above it does HTTP; this does the deciding, and it is one class because the eight
 * operations share the same three preliminaries — resolve the plugin, resolve the Connection inside
 * the caller's scope, and refuse before writing. Splitting them would mean three copies of *"which
 * Source is this and may it be connected"*.
 *
 * ## Two ways in, and neither Source can take the other's
 *
 * `create`/`reauthorize` mint an authorize URL and hand the browser to a provider;
 * `connectWithToken`/`reconnectWithToken` take a credential the person already holds and never
 * redirect at all. Which one a Source belongs to is `connectVia`'s single answer, derived from its
 * AuthKind [`ingestion/auth-kind.ts`], and `#requireConnectPath` is what turns that from advice on
 * the catalog into a refusal on the route.
 *
 * ## Every refusal is an `ApiError` with a `reason`, and the reason is in the contract
 *
 * A `409` from here carries `details.reason` from `connectionRefusalReasonSchema`
 * [`packages/contract`], because the SPA has genuinely different things to say for each: *disconnect
 * Google Docs first*, *this Connection belongs to another mailbox*, *wait for the flow you already
 * started*. Putting them in `details` rather than in `error` keeps the envelope's `error` union what
 * it is — the transport-level vocabulary.
 *
 * ## What is deliberately not here
 *
 * But the call itself is still not written for any of them, declared or not. That is the same
 * rule `backend-core` applied to the renewal: a branch that has never executed is not readiness. What
 * *is* built is the consequence the user is owed — `providerGrantRemains` below — and a loud log line
 * where a plugin declares an endpoint this build cannot honour, which now fires for two Sources
 * rather than none.
 *
 * ## And what this file no longer knows
 *
 * `provider_permissions_url` used to be a constant here plus an `isGoogleSource(plugin)` that read
 * the OAuth client key. It is now `AuthKind.permissionsUrl`, declared beside the
 * `revocationEndpoint?` it belongs with [`ingestion/auth-kind.ts`], and read through
 * `permissionsUrlOf`. A provider describes itself; this file forwards the description.
 */

/**
 * **How long one `GET /api/dashboard/connections/:id/browse` may spend inside a provider**.
 *
 * Thirty seconds, the probe's number, for every Source: a SQL
 * browse spends up to twenty opening its connection before the listing runs, and twenty was the whole
 * budget. Still comfortably above one paginated listing of a large Drive and below any proxy's idle
 * timeout, so the answer the user gets is ours and says something useful rather than a gateway's
 * blank `504`. It bounds the *route*, not the plugin — a plugin that pages forever is a plugin bug,
 * and this is what stops that bug from being an outage.
 */
export const BROWSE_DEADLINE_MS = 30_000;

/**
 * **How long a push Source's provider write may take** — budget
 * wait, provider slot and request together. Past it the response is uncertain and sealed recovery authority is retained.
 */
export const PUSH_REGISTRATION_DEADLINE_MS = 10_000;

/**
 * **How long a push Source's disconnect may spend undoing its delivery, both calls together**. It runs after the
 * commit, so what it bounds is how long the person waits for an answer about an archive already gone.
 */
export const DISCONNECT_UNREGISTER_DEADLINE_MS = 10_000;

/**
 * **How long a database probe may take, all of it**: resolve, guard,
 * TCP, TLS, login and the plugin's one statement. The opener's own 20 s deadline sits inside it with
 * room for the statement; past it the answer is the reasonless `503`.
 */
export const DATABASE_PROBE_DEADLINE_MS = 30_000;

/**
 * **How long a pasted-token probe may take**: `probeProviderAccount` only —
 * the budget wait and the plugin's calls — not `#mintSession` before it or the push registration after.
 * Past it the session is aborted and the answer is the reasonless `503`; a create wrote no Connection
 * yet, and a repair has changed nothing.
 */
export const TOKEN_PROBE_DEADLINE_MS = 30_000;

/**
 * The limiter the database probe counts against  — the same
 * `selectRateLimiter` the interceptor's list uses, bound in `connect.module.ts` under its own token.
 */
export const DATABASE_PROBE_LIMITER = Symbol("DATABASE_PROBE_LIMITER");

export interface DisconnectView {
  readonly connection: ConnectionView;
  readonly deletedFiles: number;
  /** `bigint` at the database; a string on the wire, like every other Manifest version. */
  readonly manifestVersion: string;
  /** `true` when we called no revocation endpoint, so the grant is still live at the provider. */
  readonly providerGrantRemains: boolean;
  readonly providerPermissionsUrl: string | null;
}

@Injectable()
export class ConnectService {
  readonly #logger = new Logger(ConnectService.name);
  readonly #config: ConfigService;
  readonly #outboundGuard: OutboundAddressGuard;
  readonly #database: DatabaseService;
  readonly #registry: SourceRegistry;
  readonly #catalog: SourceCatalog;
  readonly #runtime: SourceRuntime;
  readonly #connections: ConnectionLifecycleService;
  readonly #credentials: CredentialStore;
  readonly #clients: OauthClientRegistry;
  readonly #flow: OauthFlowService;
  readonly #probeLimiter: RateLimiter;
  readonly #vaultKeys: VaultSshKeyService;
  readonly #analytics: AnalyticsService;
  readonly #refresh: RefreshService;
  /** {@link TOKEN_PROBE_DEADLINE_MS}, as a field only so a test can shorten the wait. */
  tokenProbeDeadlineMs = TOKEN_PROBE_DEADLINE_MS;

  constructor(
    config: ConfigService,
    database: DatabaseService,
    registry: SourceRegistry,
    catalog: SourceCatalog,
    runtime: SourceRuntime,
    connections: ConnectionLifecycleService,
    credentials: CredentialStore,
    clients: OauthClientRegistry,
    flow: OauthFlowService,
    @Inject(DATABASE_PROBE_LIMITER) probeLimiter: RateLimiter,
    vaultKeys: VaultSshKeyService,
    analytics: AnalyticsService,
    refresh: RefreshService,
    @Inject(OUTBOUND_ADDRESS_GUARD) outboundGuard: OutboundAddressGuard,
    @Optional() private readonly access?: AccountPlanService,
  ) {
    this.#config = config;
    this.#outboundGuard = outboundGuard;
    this.#database = database;
    this.#registry = registry;
    this.#catalog = catalog;
    this.#runtime = runtime;
    this.#connections = connections;
    this.#credentials = credentials;
    this.#clients = clients;
    this.#flow = flow;
    this.#probeLimiter = probeLimiter;
    this.#vaultKeys = vaultKeys;
    this.#analytics = analytics;
    this.#refresh = refresh;
  }

  /**
   * `GET /api/dashboard/catalog` — every registered Source, marked rather than hidden.
   *
   * Takes no Vault: with the corpus exclusion gone, nothing about a Source's `available` depends on
   * which Connections the caller's Vault holds — this is deployment configuration, the same for every
   * caller.
   */
  async catalog(): Promise<readonly CatalogEntry[]> {
    return this.#catalog.describe({
      hasOauthClient: (key) => this.#clients.find(key) !== undefined,
      publicOrigin: this.#publicOrigin(),
    });
  }

  /**
   * **A first connect request, as the funnel sees it**  — the three
   * create routes run through this, as `purpose: "connect"`; the repairs run through `#funnel` from
   * inside their own methods, once the Connection names its Source.
   *
   * An unknown Source is a `404` here, before any event: there is no Source to name.
   */
  async firstConnect<T>(
    scope: VaultScope,
    /** From the session. Absent only for a caller that is not a session, and then the Vault's owner. */
    accountId: string | undefined,
    sourceType: string,
    ends: "active" | "redirect",
    connect: () => Promise<T>,
  ): Promise<T> {
    return this.#funnel(accountId ?? scope, this.#requirePlugin(sourceType), "connect", ends, connect);
  }

  /**
   * **One connect request in the funnel**.
   *
   * `connect_started` is the request, sent before anything can refuse it: for a pasted key or a
   * database the row is `connecting` only inside one transaction, and their refusals come before it
   * exists. A refusal `refusal()` or `#refuseConnectFailure` raised is `connect_failed`, and so is the
   * reasonless `503` of a provider that could not be asked. A confirmation question is neither.
   * `ends` says what a return means: `"active"` — the lifecycle has committed, for a pasted key or a
   * database — or `"redirect"`, whose success and callback refusals are the callback's to send.
   */
  async #funnel<T>(
    account: string | VaultScope,
    plugin: SourcePlugin,
    purpose: ConnectPurpose,
    ends: "active" | "redirect",
    connect: () => Promise<T>,
  ): Promise<T> {
    const capture = (event: "connect_started" | "connect_failed" | "connect_succeeded", failure?: ConnectFailure) =>
      captureConnect(this.#analytics, this.#database.db, account, plugin, event, purpose, failure);

    capture("connect_started");
    let connected: T;
    try {
      connected = await connect();
    } catch (cause) {
      const failure = funnelFailureOf(cause);
      if (failure) capture("connect_failed", failure);
      throw cause;
    }
    if (ends === "active") capture("connect_succeeded");
    return connected;
  }

  // ⚠ **There is no `list` here, and that is the collapse of the two efforts rather than an
  // omission.** `GET /api/dashboard/connections` is the collection, shaped like the screen that renders
  // it; what a list of *these* views added was per-Connection sync facts, and
  // those are `one`'s, below, where the editor that needs them asks for one Connection.

  async one(scope: VaultScope, connectionId: string): Promise<ConnectionView> {
    const row = await this.#require(scope, connectionId);
    const view = {...toConnectionView(row, this.#viewContext(row.sourceType)), tariffPaused: this.#config.config.billingEnforcementEnabled && row.tariffPaused};
    const plugin = this.#registry.find(row.sourceType);
    if (!plugin || !bindsHttpOrigin(plugin.authKind)) return view;
    const credential = await this.#credentials.open(scope, connectionId);
    const binding = credential ? readSecretDocument(credential).binding : undefined;
    return binding ? { ...view, oauthDestination: { origin: binding.apiOrigin,
      ...(binding.region ? { region: binding.region, environment: binding.environment } : {}) } } : view;
  }

  /**
   * **`POST /api/dashboard/connections`** — creates the row **and** mints the authorize URL, and answers both.
   *
   * The row exists before the browser leaves, because the `state` record's whole job is to say which
   * Connection a callback belongs to  and a record pointing at a row that does not
   * exist yet could not do it. It also gives the SPA somewhere to land: `/connections/{id}` is the
   * screen the callback redirects to.
   *
   * Everything that can refuse does so **before** the row is written — the Source, its client and its
   * config — so the ordinary failure leaves nothing behind. The one
   * failure that can happen after (a database or cipher fault inside `begin`) is compensated
   * explicitly rather than left to the sweep: a Connection with no `state` record is a row no sweep
   * would ever find, because the sweep walks `oauth_states`.
   *
   * ⚠ It also answers a **`Set-Cookie`**, which the controller must put on the same response. This is the moment the flow is bound to a
   * browser, and it is the moment because it is the only one the *starting* browser is present for.
   */
  async create(
    scope: VaultScope,
    input: {
      readonly sourceType: string;
      /**
       * What the person typed, for a Source whose provider can name no account. Absent for every other Source: the account names itself at the callback, and the
       * Source's *type* is the registry's and is on the card from there.
       */
      readonly typedName?: string | undefined;
      readonly config: Record<string, unknown>;
      /** The person's own OAuth client — required exactly where the Source asks for one. */
      readonly oauthClient?: OauthClientPair | undefined;
      readonly instanceAddress?: string | undefined;
    },
    /** The raw `Cookie:` header, so flows already in the air in this browser are carried forward. */
    presentedCookies: string | undefined,
  ): Promise<{ readonly connectionId: string; readonly authorizeUrl: string; readonly setCookie: string }> {
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#requirePlugin(input.sourceType);
    this.#requireConnectable(plugin);
    this.#requireConnectPath(plugin, "oauth_redirect");
    this.#requireOwnClientWhereAsked(plugin, input.oauthClient);
    this.#requireNameAllowed(plugin, input.typedName);
    const config = this.#parseConfig(plugin, input.config);
    const origin = this.#originWhereAsked(plugin, input.instanceAddress);
    let binding: OAuthBinding | undefined;
    try {
      if (plugin.authKind.kind === "oauth2-refresh" || plugin.authKind.kind === "oauth2-access-only") {
        binding = captureOAuthBinding(plugin.authKind, { origin, config, admits: (address) => this.#outboundGuard.admits(address) });
      }
    } catch { throw new ApiError(400, "validation_failed", "This Source needs a valid tenant or region/environment selection."); }

    const connection = await this.#connections.beginConnect(scope, {
      sourceType: input.sourceType,
      typedName: input.typedName ?? null,
      config,
    });

    try {
      const { authorizeUrl, setCookie } = await this.#flow.begin(
        scope,
        connection,
        "connect",
        presentedCookies,
        input.oauthClient,
        binding,
      );
      return { connectionId: connection.id, authorizeUrl, setCookie };
    } catch (cause) {
      return compensateUnstartedConnect({
        logger: this.#logger,
        remove: () => new AbandonedFlowsRepository(this.#database.db).deleteUnstartedConnect(connection.id),
        connectionId: connection.id,
        cause,
      });
    }
  }

  /**
   * **`POST /api/dashboard/connections/:id/reauthorize`** — a second trip to the provider for a Connection that
   * already exists.
   *
   * **only a
   * `disconnected` Connection moves**, to `connecting`. An `active` one re-authorizing for a scope
   * change stays `active` with its live credential, and a `needs_reconnect` one stays where it is —
   * so a consent screen the user closes costs them nothing, and the sweep has nothing to repair.
   *
   * A Connection in `connecting` is refused: it has never held a credential and already has a flow
   * in the air. Starting a second would leave two `state` records for one row, and the loser would be
   * a callback that arrives to find its Connection already `active` — a confusing failure in place of
   * a clear refusal. The user waits ten minutes, or the sweep clears it.
   */
  async reauthorize(
    scope: VaultScope,
    connectionId: string,
    presentedCookies: string | undefined,
    /**
     * The person's own OAuth client, pasted **again** — a reconnect never carries the old one over. Required exactly where the Source asks for one.
     */
    oauthClient?: OauthClientPair,
  ): Promise<{ readonly authorizeUrl: string; readonly setCookie: string }> {
    const connection = await this.#require(scope, connectionId);
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#requirePlugin(connection.sourceType);
    // A person's repair; the callback sends how it ended. One
    // abandoned at the consent screen sends nothing more: the sweep counts first connects only.
    return this.#funnel(scope, plugin, "reauthorize", "redirect", () =>
      this.#reauthorize(scope, connection, plugin, presentedCookies, oauthClient),
    );
  }

  async operationPermissions(scope: VaultScope, connectionId: string) {
    const connection = await this.#require(scope, connectionId);
    const plugin = this.#registry.require(connection.sourceType);
    return {enabled: this.#config.config.sourceOperationsEnabled && !this.#catalog.isSwitchedOff(connection.sourceType), families: permissionFamilies(plugin.operations ?? {})};
  }

  async upgradeOperationPermissions(scope: VaultScope, connectionId: string, choices: z.infer<typeof sourcePermissionChoicesSchema>, presentedCookies: string | undefined, oauthClient?: OauthClientPair, token?: string) {
    if (!this.#config.config.sourceOperationsEnabled) throw new ApiError(503, "source_operations_unavailable", "Source permission upgrades are unavailable");
    const connection = await this.#require(scope, connectionId);
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#requirePlugin(connection.sourceType);
    this.#requireConnectable(plugin);
    this.#requireOwnClientWhereAsked(plugin, oauthClient);
    if (connection.state !== "active" && connection.state !== "needs_reconnect") throw new ApiError(409, "connection_needs_reconnect", "Connection needs reconnect");
    const families = permissionFamilies(plugin.operations ?? {});
    if (!sourcePermissionChoicesSchema.safeParse(choices).success || new Set(choices.map(choice => choice.family)).size !== choices.length) throw new ApiError(400, "validation_failed", "Choose one declared profile per family");
    const selected = choices.map(choice => {
      const family = families.find(family => family.family === choice.family);
      const profile = family?.profiles.find(profile => profile.id === choice.profile);
      if (!family || !profile) throw new ApiError(400, "validation_failed", "Choose a supported provider permission profile");
      return {family, profile};
    });
    if (selected.every(choice => choice.family.flow === "manual")) {
      if (!token || oauthClient) throw new ApiError(400, "validation_failed", "Provide the replacement token after following the Source instructions");
      return this.reconnectWithToken(scope, connectionId, {token}, selected.map(choice => choice.profile.requirements));
    }
    if (token || selected.some(choice => choice.family.flow !== "oauth")) throw new ApiError(400, "validation_failed", "Choose profiles using the same permission flow");
    let binding: OAuthBinding | undefined;
    if (bindsHttpOrigin(plugin.authKind) && (plugin.authKind.kind === "oauth2-refresh" || plugin.authKind.kind === "oauth2-access-only")) {
      const credential = await this.#credentials.open(scope, connection.id);
      if (!credential) throw new ApiError(409, "connection_needs_reconnect", "Connection needs reconnect");
      binding = validateOAuthBinding(plugin.authKind, readSecretDocument(credential).binding, address => this.#outboundGuard.admits(address));
    }
    return this.#flow.begin(scope, connection, "reauthorize", presentedCookies, oauthClient, binding, {scopes: selected.flatMap(choice => choice.profile.requested_scopes), choices, requirements: selected.map(choice => choice.profile.requirements)});
  }

  async #reauthorize(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    presentedCookies: string | undefined,
    oauthClient: OauthClientPair | undefined,
  ): Promise<{ readonly authorizeUrl: string; readonly setCookie: string }> {
    this.#requireConnectable(plugin);
    this.#requireConnectPath(plugin, "oauth_redirect");
    this.#requireOwnClientWhereAsked(plugin, oauthClient);
    this.#requireRepairable(plugin);

    if (connection.state === "connecting") {
      throw refusal(
        "This Connection is already waiting for an authorization to come back. Wait for it to finish, or start again " +
          "in a few minutes.",
        "invalid_transition",
      );
    }
    if (connection.state === "disconnected") {
      await this.#connections.beginReconnect(scope, connection.id);
    }

    let binding: OAuthBinding | undefined;
    if (bindsHttpOrigin(plugin.authKind) && (plugin.authKind.kind === "oauth2-refresh" || plugin.authKind.kind === "oauth2-access-only")) {
      const credential = await this.#credentials.open(scope, connection.id);
      if (!credential) throw refusal(ENDED_CONNECTION, "invalid_transition");
      try { binding = validateOAuthBinding(plugin.authKind, readSecretDocument(credential).binding, (address) => this.#outboundGuard.admits(address)); }
      catch { throw refusal(ENDED_CONNECTION, "invalid_transition"); }
    }
    return this.#flow.begin(scope, connection, "reauthorize", presentedCookies, oauthClient, binding);
  }

  /**
   * **`POST /api/dashboard/connections/token`** — the second creation path. A Source whose credential is a string the person already holds is
   * connected without ever leaving for a consent screen.
   *
   * It answers **`201 {connection_id}` and nothing else**: no account name, no last-four, no rendered
   * card, so the body is *provably* free of anything derived from the secret rather than merely
   * believed to be. The Connection is read back through the detail route that already exists.
   *
   * ## The order is the property, and every step of it refuses before the one after it writes
   *
   * The body's shape is validated at the edge [`connections.controller.ts`], the plugin resolved and
   * a mis-routed Source refused, and the config parsed — and then the
   * token is **probed**. Nothing has been written when the probe runs, so **a bad token writes
   * nothing at all**: there is no row to compensate, no `state` record to burn, and
   * `compensateUnstartedConnect` is never reached. The whole write is the one transaction
   * `ConnectionLifecycleService.createAndConnect` opens.
   *
   * ⚠ **The Connection id is minted here, before the probe**. The probe meters against
   * a connection-scoped budget bucket, and a bucket keyed by an id the row does not carry would be a
   * meter nobody could reconcile afterwards.
   *
   * ⚠ **The account's name is the provider's, and the person's only where the provider has none**. Two Connections of a Source whose
   * `provider_account_id` is a workspace id are told apart on the Sources screen by that name, and
   * the probe already answers it — so it is taken from there rather than typed. tl;dv's account is a
   * fingerprint of the key and names nothing, so its connect form asks the person and the body's
   * optional `typed_name` is what is stored. **A provider with no name to give gets nothing**.
   *
   * ## A push Source registers outside SQL transactions, with durable recovery
   *
   * Its probe also reads where the provider delivers now; another service's delivery is refused
   * `webhook_in_use_requires_confirmation` before anything is written, unless the request confirms
   * taking it over (`confirm_webhook_takeover`, which is stored nowhere). A fresh webhook secret is
   * minted and sealed for recovery. Short Account-first transactions stage provider ownership and
   * validate current capacity before and after registration; the provider-account session lock spans
   * the remote call. Known refusals precede registration; uncertainty retains the same candidate.
   */
  async connectWithToken(
    scope: VaultScope,
    input: {
      readonly sourceType: string;
      readonly config: Record<string, unknown>;
      /** Trimmed and shape-checked at the edge. It is read once, sealed, and never answered back. */
      readonly token: string;
      /** A session Source exchanges this id and the pasted secret for its access token. */
      readonly clientId?: string | undefined;
      /**
       * What the person typed on the connect form, for a Source whose account can name nothing. Trimmed at the edge. Absent means *the probe names it*.
       */
      readonly typedName?: string | undefined;
      /**
       * The instance address the person typed, for a Source whose person supplies its origin. Validated and sealed beside the token here.
       */
      readonly instanceAddress?: string | undefined;
      /**
       * The person saw the takeover warning and chose *Connect anyway*.
       * It releases that one question for this one request and is written nowhere.
       */
      readonly confirmWebhookTakeover?: boolean | undefined;
    },
  ): Promise<{ readonly connectionId: string }> {
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#requirePlugin(input.sourceType);
    this.#requireConnectable(plugin);
    this.#requireConnectPath(plugin, "pasted_token");
    this.#requireNameAllowed(plugin, input.typedName);
    const origin = this.#originWhereAsked(plugin, input.instanceAddress);
    const clientId = this.#clientIdWhereAsked(plugin, input.clientId);
    const config = this.#parseConfig(plugin, input.config);

    let connectionId = newUuidV7();
    const minted = plugin.authKind.kind === "session" ? await this.#mintSession(scope, plugin.authKind, origin, clientId!, input.token) : undefined;
    const identity = await this.#probe(scope, plugin, connectionId, minted?.accessToken ?? input.token, config, origin);
    const push = this.#pushRegistration(plugin, identity, {
      connectionId,
      scope,
      token: input.token,
      confirmWebhookTakeover: input.confirmWebhookTakeover,
    });

    try {
      await this.access?.assertVault(scope.vaultId);
      const admitted = await this.#connections.createAndConnect(scope, {
        connectionId,
        sourceType: input.sourceType,
        // The account's own name as the probe answers it (a Slack workspace's), then the person's
        // where the provider has none (tl;dv's), then nothing. **Never the catalog's** — the Source's
        // type is the registry's and is the card's first line from there.
        accountName: identity.accountName,
        typedName: input.typedName ?? null,
        nameEntersPath: nameEntersPathFor(plugin.display),
        config,
        providerAccountId: identity.account,
        // ⚠ **The principal, and it goes no further than the guard**. It is in no log
        // line, in no refusal and in nothing this route answers — see `connections.credential_owner_id`.
        credentialOwnerId: identity.credentialOwner,
        // ⚠ **No `expiresAt` for a pasted key, so the column is written `NULL`**. A pasted
        // credential does not expire, the AuthKind is not renewable, and a hint we invented would be a lie
        // the runtime acts on: it would renew nothing and mark the Connection broken on a schedule.
        // Seal the origin with the credential so changing it requires a new Connection.
        credential: this.#pastedCredential(plugin, input.token, origin, clientId, minted),
        grantedScopes: identity.grantedScopes,
        // Only observed probe scopes are attached; absent evidence stays unknown.
        // What the probe found worth telling the person — privacy mode, for Telegram — written with
        // the Connection.
        notices: identity.notices,
        ...(push ? { push } : {}),
      });
      connectionId = admitted.id;
    } catch (cause) {
      this.#refuseConnectFailure(cause);
    }

    // Committed: the first read goes now, not at the first pulse. Best-effort — it never throws.
    await this.#refresh.requestReadAfterConnect(scope, { id: connectionId, sourceType: input.sourceType });
    return { connectionId };
  }

  /**
   * **`POST /api/dashboard/connections/:id/token`** — the repair, and the whole renewal story.
   *
   * It mirrors `reauthorize` and diverges only where the redirect was load-bearing. `connecting` is
   * refused as an invalid transition, and the state means the same thing here that it does there: a
   * Connection that has never held a credential. On this path it is also a state nothing can leave
   * behind — `createAndConnect` writes it and moves it inside one transaction — so a row still in it
   * is one an interrupted write left, and the repair is to start again rather than to press on into
   * a row nobody can account for. `active` and `needs_reconnect` swap the
   * credential in place with **no file moves**, and there is no *"stays where it was
   * for the duration of the flow"* problem to solve because there is no duration. `disconnected`
   * takes `disconnected → connecting → active` as two legal edges inside one transaction, because
   * `disconnected → active` is not a legal edge and is not being added — but only for a row that was
   * already `disconnected` when the request read it. A Connection
   * disconnected *during* the request is refused `invalid_transition`.
   *
   * ⚠ **The probe runs first**, so repairing a Connection with a freshly rotated credential that is
   * itself wrong changes nothing at all — and `different_account` is decided right after it, before any
   * other question and before a write.
   *
   * ## ⚠⚠ A push Source's replacement follows connect's order
   *
   * The probe (re-judging the notices), the account compared, the provider's current delivery
   * classified — another service's is refused `webhook_in_use_requires_confirmation` unless this
   * request confirms it — and a fresh secret minted; registration runs outside SQL, then atomic
   * finalization swaps the Credential and endpoint hash. A live replacement keeps the archive, its data key and the read cursor; a definite rejection leaves
   * the old Credential and hash, so a working old token keeps receiving. The same token pasted again
   * takes the same path: it repairs a delivery that is not ours, and it rotates the secret. **Reviving**
   * a `disconnected` push Connection writes its endpoint row back (`connected_in_another_vault` when the
   * account is live elsewhere) and a store with a **new** data key — the old archive died with the
   * disconnect. Successful finalization retires the old secret; uncertainty accepts the candidate only
   * for the same already-admitted episode. Telegram's next retry carries the installed secret, so it is `404` from the commit on.
   *
   * **There is no renewal path this is the manual fallback for.** Renewal is impossible for this
   * AuthKind, so the runtime sends the first `credentialStale` straight to `needs_reconnect` with no
   * retry loop, and this route is what a person does about it. Nothing is built around
   * renewal, and nothing should be.
   */
  async reconnectWithToken(
    scope: VaultScope,
    connectionId: string,
    input: {
      /** Trimmed and shape-checked at the edge. It is read once, sealed, and never answered back. */
      readonly token: string;
      /** As on the create: releases the takeover question for this one request, written nowhere. */
      readonly confirmWebhookTakeover?: boolean | undefined;
    },
    requiredPermissions: readonly OperationRequirements[] = [],
  ): Promise<{ readonly connectionId: string }> {
    const connection = await this.#require(scope, connectionId);
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#requirePlugin(connection.sourceType);
    // A person's repair.
    return this.#funnel(scope, plugin, "reauthorize", "active", () =>
      this.#reconnectWithToken(scope, connection, plugin, input, requiredPermissions),
    );
  }

  async #reconnectWithToken(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    input: { readonly token: string; readonly confirmWebhookTakeover?: boolean | undefined },
    requiredPermissions: readonly OperationRequirements[],
  ): Promise<{ readonly connectionId: string }> {
    this.#requireConnectable(plugin);
    this.#requireConnectPath(plugin, "pasted_token");
    this.#requireRepairable(plugin);

    if (connection.state === "connecting") {
      throw refusal(
        "This Connection is still being set up and has never held a credential. Remove it and add the Source again.",
        "invalid_transition",
      );
    }
    // ⚠⚠ **A disconnected row that has given up its account is not revived**. `#bindProviderAccount` releases a tombstone's account when
    // the same account is connected again in this Vault, and a row with no account would take the
    // lifecycle's *not yet bound* branch and bind whatever the pasted key belongs to — another bot, a
    // name and paths that are not its own. This route replaces a key; it does not bind a new account
    // (the controller's own rule), and the account now lives on the Connection that took it. Refused
    // before the probe, so nothing is asked of the provider. Generic: a Slack tombstone is refused alike.
    if (connection.state === "disconnected" && connection.providerAccountId === null) {
      throw refusal(ENDED_CONNECTION, "invalid_transition");
    }

    // ⚠ **The key only; the origin is the stored one**. A Source
    // whose person supplied its address is re-sealed at that address, so a repair can never move the
    // key to another host. A row whose Credential is gone has no address left to repair at.
    const origin = suppliesOrigin(plugin.authKind) ? await this.#storedOrigin(scope, connection.id) : undefined;
    const attachment = requiredPermissions.length ? await new CredentialsRepository(this.#database.db).attachmentIdentity(scope, connection.id) : undefined;
    const expectedAttachment = attachment && connection.connectedAt && connection.providerAccountId ? {credentialId: attachment.id, connectedAt: connection.connectedAt.toISOString(), providerAccountId: connection.providerAccountId, credentialOwnerId: connection.credentialOwnerId, oauthClientId: attachment.oauthClientId} : undefined;
    if (requiredPermissions.length && !expectedAttachment) throw new ApiError(409, "connection_needs_reconnect", "Connection needs reconnect");
    const clientId = plugin.authKind.kind === "session" ? await this.#storedClientId(scope, connection.id) : undefined;
    const minted = plugin.authKind.kind === "session" ? await this.#mintSession(scope, plugin.authKind, origin, clientId!, input.token) : undefined;
    const identity = await this.#probe(scope, plugin, connection.id, minted?.accessToken ?? input.token, connection.config, origin, requiredPermissions.length > 0);
    const catalogScopes = new Set(permissionFamilies(plugin.operations ?? {}).flatMap(family => family.profiles.flatMap(profile => profile.requested_scopes)));
    const previous = (connection.grantedScopes ?? []).filter(scope => catalogScopes.has(scope));
    if (requiredPermissions.some(requirement => operationPermission(requirement, identity.grantedScopes ?? null) !== "ready") || previous.some(scope => !identity.grantedScopes?.includes(scope))) throw new ApiError(403, "provider_permissions_missing", "The replacement token must cover the complete selected profile and previous permissions");

    // ⚠⚠ **The account, compared before anything else is decided**. A token for another account — for Telegram, another bot, which is another set of
    // groups — is refused here, before the takeover question and with nothing written or set at the
    // provider. The lifecycle's own guard stays the authority inside the transaction; this only moves the
    // answer earlier. Generic: for a Source that is not push it changes nothing but the moment.
    if (connection.providerAccountId !== null && connection.providerAccountId !== identity.account) {
      this.#refuseConnectFailure(
        new ProviderAccountMismatch(connection.id, connection.providerAccountId, identity.account),
      );
    }

    // A push Source's registration, classified and minted exactly as at connect: the same token pasted
    // again takes this same path, which is the repair for a webhook that is not ours and the Owner's
    // secret-rotation button.
    const push = this.#pushRegistration(plugin, identity, {
      connectionId: connection.id,
      scope,
      token: input.token,
      confirmWebhookTakeover: input.confirmWebhookTakeover,
    });

    try {
      await this.access?.assertVault(scope.vaultId);
      await this.#connections.reconnect(
        scope,
        connection.id,
        {
          providerAccountId: identity.account,
          credentialOwnerId: identity.credentialOwner,
          credential: this.#pastedCredential(plugin, input.token, origin, clientId, minted),
          grantedScopes: identity.grantedScopes,
          // The probe re-judges the notices, as at connect.
          notices: identity.notices,
          // The account's own name, re-read from the same probe. `null` when the provider names nothing — leaves the stored label alone rather than
          // clearing it.
          accountName: identity.accountName,
          // A folder still `null` is written now; one already written never moves.
          nameEntersPath: nameEntersPathFor(plugin.display),
          ...(push ? { push } : {}),
        },
        // ⚠ Asked for here and **only** here. There is no flow to have parked the row
        // in `connecting` first, so this route is where `disconnected → connecting → active` has to
        // happen; the OAuth callback must never get it, because a row that is `disconnected` when a
        // redirect lands is one the person ended while the consent screen was open.
        //
        // ⚠⚠ **And only for a row that was already `disconnected` when this request read it**. A replacement asked of a live
        // Connection whose disconnect committed while the key was being checked is that same harm
        // arriving by another road — the person ended it a moment ago, in this or another tab — so it
        // takes no revival: the transaction finds `disconnected`, no legal edge, and is refused below.
        { reviveFromDisconnected: connection.state === "disconnected", expectedAttachment, beforeAttach: requiredPermissions.length ? () => {
          if (!this.#config.config.sourceOperationsEnabled || this.#catalog.isSwitchedOff(connection.sourceType)) throw new ApiError(503, "source_operations_unavailable", "Source permission upgrade is unavailable");
        } : undefined },
      );
    } catch (cause) {
      // The Connection moved between this request's read and its transaction — disconnected, or moved
      // by another request. Two revivals of one row race too: the second's move from `disconnected`
      // matches nothing once the first commits.
      if (movedUnderneath(cause)) throw refusal(ENDED_CONNECTION, "invalid_transition");
      this.#refuseConnectFailure(cause);
    }

    return { connectionId: connection.id };
  }

  /**
   * **`POST /api/dashboard/connections/database`** — the third creation path: a Source reached through a database login the person fills in.
   *
   * The token create's order, with a structured login in place of the string: the plugin resolved and
   * a mis-routed Source refused (`wrong_connect_path`), the config parsed, the login judged as a whole
   * (§5.1's pairs, the CA block by block — `400` before any socket), the probe counted against the
   * Account's window (`429`), and then the route **probed**: resolve and guard, TCP, TLS, login, and
   * the plugin's one statement, under 30 seconds. Nothing has been written when the probe runs,
   * so every refusal writes nothing. A probe failure is one reason from the probe's table
   * (`database-probe-refusal.ts`) or the reasonless `503`.
   *
   * The account is named after the route (`accountName`, `<database> @ <host>`); the body carries no
   * name field at all. The whole login — password, TLS, bastion — is the Credential document,
   * sealed; config keeps only what a read reads. The same route twice is `already_connected`
   * (one Connection per route per Vault, §7).
   *
   * **Through a bastion** (`database.ssh`, §6): the Vault's key is ensured before the dial; the first
   * attempt is refused `ssh_host_key_unconfirmed` with the key the bastion showed, before our key is
   * offered; the repeat carries `ssh.host_key`, and the set the bastion then announces is pinned in the
   * sealed document.
   */
  async connectDatabase(
    scope: VaultScope,
    input: {
      readonly sourceType: string;
      readonly config: Record<string, unknown>;
      /** Shape-checked at the edge. Read once, sealed, and never answered back. */
      readonly database: DatabaseLoginInput;
      /** Carried only so it can be refused: a database names its own account. */
      readonly typedName?: string | undefined;
    },
  ): Promise<{ readonly connectionId: string }> {
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#requirePlugin(input.sourceType);
    this.#requireConnectable(plugin);
    this.#requireConnectPath(plugin, "direct_connection");
    this.#requireNameAllowed(plugin, input.typedName);
    const config = this.#parseConfig(plugin, input.config);
    const document = directConnDocumentFrom(input.database);

    await this.#countDatabaseProbe(vaultIdFor(scope));
    // Through a bastion the Vault's key must exist before the dial [§6.3, §17 C48]: the form ensures it
    // when SSH is turned on, and a request that skipped that call still works.
    if (document.ssh !== undefined) await this.#vaultKeys.ensure(scope);

    const connectionId = newUuidV7();
    const { identity, hostKeys } = await this.#probeDatabase(scope, plugin, connectionId, document, input.database.ssh?.hostKey);
    // The confirmed repeat pins what the bastion showed (§6.5); nothing else reaches this line tunnelled.
    const sealed = pinnedDocument(document, hostKeys);

    try {
      await this.access?.assertVault(scope.vaultId);
      await this.#connections.createAndConnect(scope, {
        connectionId,
        sourceType: input.sourceType,
        // The route names the account — `<database> @ <host>` — and the form asks for nothing, so
        // there is no second candidate and no folder to freeze.
        accountName: identity.accountName,
        typedName: null,
        nameEntersPath: nameEntersPathFor(plugin.display),
        config,
        providerAccountId: identity.account,
        // The login role — the reconnect guard's second input, and nothing a person or a log sees.
        credentialOwnerId: identity.credentialOwner,
        // No `expiresAt`: a database login does not expire, and `directConn` is not renewable.
        credential: { kind: plugin.authKind.kind, secret: JSON.stringify(sealed) },
        notices: identity.notices,
      });
    } catch (cause) {
      this.#refuseConnectFailure(cause);
    }

    // As `connectWithToken`'s: the first read goes now, best-effort.
    await this.#refresh.requestReadAfterConnect(scope, { id: connectionId, sourceType: input.sourceType });
    return { connectionId };
  }

  /**
   * **`POST /api/dashboard/connections/:id/database`** — the edit and the repair of a database login, one
   * route.
   *
   * **Absent means keep, and nothing about the stored document is served back.** So the merge is the
   * server's: the stored document is decrypted, the body laid over it, and the whole merged document
   * judged as a create's is (`400` before any socket); then counted against the Account's probe window
   * (`429`), probed (§8.4's refusals, or the reasonless `503`), its account and owner compared, sealed
   * and swapped in place by the lifecycle's `reconnect` — the same Connection, config, files and read
   * position. Nothing is written until the probe passes.
   *
   * **An empty body re-probes the stored document**, and that is the diagnosis a person on *reconnect
   * needed* gets: the refusal names what is wrong, or the Connection comes back. The same form
   * on an `active` Connection lets someone whose reads keep failing ask why.
   *
   * States: `active` and `needs_reconnect` are accepted. `connecting` never held a login this path can
   * name — `createAndConnect` leaves the state inside one transaction — and **`disconnected` is refused
   * too**: disconnect deleted the document, so there is nothing to merge into, and such a database is
   * connected anew. The token route's revival does not carry over.
   *
   * The account and the owner are unchanged by construction — the body cannot name the route, and the
   * role is the stored one — and compared anyway: here, before the write, and again inside the
   * lifecycle's transaction.
   *
   * Through a bastion the pinned set decides; a key outside it is answered `ssh_host_key_unconfirmed`
   * with `changed: true`, and `ssh_host_key` — the person's confirmation — re-pins the set.
   */
  async editDatabase(
    scope: VaultScope,
    connectionId: string,
    /** Shape-checked at the edge. What it carries is sealed with the rest and never answered back. */
    edit: DatabaseEditInput,
  ): Promise<{ readonly connectionId: string }> {
    const connection = await this.#require(scope, connectionId);
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    await this.access?.assertVault(scope.vaultId);
    const plugin = this.#requirePlugin(connection.sourceType);
    // The database's repair, and an edit of a live login alike:
    // both go through the lifecycle's `reconnect`, as a re-authorization of an `active` OAuth one does.
    return this.#funnel(scope, plugin, "reauthorize", "active", () => this.#editDatabase(scope, connection, plugin, edit));
  }

  async #editDatabase(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    edit: DatabaseEditInput,
  ): Promise<{ readonly connectionId: string }> {
    this.#requireConnectable(plugin);
    this.#requireConnectPath(plugin, "direct_connection");

    if (connection.state === "connecting") {
      throw refusal(
        "This Connection is still being set up and has never held a login. Remove it and add the database again.",
        "invalid_transition",
      );
    }
    if (connection.state === "disconnected") throw refusal(ENDED_DATABASE, "invalid_transition");
    const stored = await this.#credentials.open(scope, connection.id);
    // Disconnected between the read above and this one: the document went with it.
    if (!stored) throw refusal(ENDED_DATABASE, "invalid_transition");

    const document = editedDirectConnDocument(storedDirectConnDocument(stored), edit);
    await this.#countDatabaseProbe(connection.vaultId);
    const { identity, hostKeys } = await this.#probeDatabase(scope, plugin, connection.id, document, edit.sshHostKey);
    // Only a confirmation re-pins [§6.5]: a save that met the pinned set keeps it as it was, so no edit
    // widens what the bastion is trusted to be without the person having seen it.
    const sealed = edit.sshHostKey === undefined ? document : pinnedDocument(document, hostKeys);

    if (connection.providerAccountId !== null && connection.providerAccountId !== identity.account) {
      this.#refuseConnectFailure(new ProviderAccountMismatch(connection.id, connection.providerAccountId, identity.account));
    }

    try {
      await this.access?.assertVault(scope.vaultId);
      await this.#connections.reconnect(scope, connection.id, {
        providerAccountId: identity.account,
        credentialOwnerId: identity.credentialOwner,
        credential: { kind: plugin.authKind.kind, secret: JSON.stringify(sealed) },
        notices: identity.notices,
        // The route's own name for the account — `<database> @ <host>` — re-read from this probe, so a renamed database catches up on the next edit.
        accountName: identity.accountName,
        nameEntersPath: nameEntersPathFor(plugin.display),
      });
    } catch (cause) {
      // Disconnected, or moved by another request, while the login was being checked.
      if (movedUnderneath(cause)) throw refusal(ENDED_DATABASE, "invalid_transition");
      this.#refuseConnectFailure(cause);
    }

    return { connectionId: connection.id };
  }

  /**
   * **`POST /api/dashboard/connections/:id/disconnect`**.
   *
   * The purge, the credential delete and the state write are `ConnectionLifecycleService`'s and are
   * unchanged; what this adds is the honest report of what was **not** done. Because we call no
   * revocation endpoint, the grant remains live at the provider — unusable by us, since we hold
   * nothing, but present in the user's list — and the confirmation must say so. Hiding it would be
   * the dishonest half of an honest decision.
   *
   * ⚠⚠ **A push Source adds one best-effort undo, after the commit**. Its transaction also deletes what the Source kept and the row its provider delivers
   * through, and hands back the credential it read under its lock; then {@link
   * ConnectService.#unregisterAfterDisconnect} takes our webhook back if it is still ours. Nothing it
   * meets changes the answer: the grant still remains — a bot's token is managed in @BotFather, which
   * is the plugin's `permissionsUrl` — and the bot stays in its groups.
   */
  async disconnect(scope: VaultScope, connectionId: string): Promise<DisconnectView> {
    const existing = await this.#require(scope, connectionId);
    // ⚠ **An already-`disconnected` Connection is answered as absent, not as a conflict** — the
    // dashboard's rule, kept when the two disconnects collapsed into this one.
    // A `disconnected` row has no card, so an unknown id, another Vault's id and this are one
    // answer; a `409 invalid_transition` would be the SPA receiving a refusal about an internal
    // state its copy inventory deliberately has no word for.
    //
    // It is narrow on purpose. `reauthorize` still reaches a `disconnected` row, because reconnect
    // *is* the repair path out of that state [`abandoned-flows.service.ts` returns an abandoned one
    // straight back to it], and `…/config` still reads one, because the row is what the reconnect
    // then acts on.
    if (existing.state === "disconnected") throw new ApiError(404, "not_found", "No such connection");
    const plugin = this.#registry.has(existing.sourceType) ? this.#registry.require(existing.sourceType) : undefined;
    const revocationEndpoint = plugin ? revocationEndpointOf(plugin.authKind) : undefined;

    if (revocationEndpoint !== undefined) {
      // A declaration this build cannot honour. Loud rather than silent: the plugin author asked for
      // a call that does not exist, and the credential is about to be deleted either way, so the grant will be unrevokable from our side the moment this returns.
      this.#logger.warn(
        `the ${existing.sourceType} Source declares a revocation endpoint and this build does not call one — the ` +
          "grant will remain live at the provider",
      );
    }

    // A push Source's delivery is undone after the commit, with the credential the transaction read
    // under its lock; for every other Source nothing is held and nothing is called.
    const delivery = plugin ? pushDeliveryOf(plugin.enumeration) : undefined;
    const outcome = await this.#disconnectOrRefuse(scope, connectionId, delivery !== undefined);
    // Right after the commit: a refused disconnect sent nothing, and what follows cannot unsend it.
    captureForVault(this.#analytics, this.#database.db, scope, "source_disconnected", {
      source_type: existing.sourceType,
      experimental: plugin?.experimental ?? false,
    });
    if (plugin && delivery && outcome.credential && !outcome.pendingPushRegistration) {
      await this.#unregisterAfterDisconnect(scope, plugin, delivery, existing, outcome.credential);
    }
    return {
      connection: {...toConnectionView(outcome.connection, this.#viewContext(existing.sourceType)), tariffPaused: this.#config.config.billingEnforcementEnabled && outcome.connection.tariffPaused},
      deletedFiles: outcome.deletedFiles,
      manifestVersion: outcome.manifestVersion.toString(),
      providerGrantRemains: true,
      // A declaration, not a branch: whichever provider this Source names says where its own grants
      // are managed, and a Source whose provider offers no such page answers `null` honestly.
      providerPermissionsUrl: plugin ? (permissionsUrlOf(plugin.authKind) ?? null) : null,
    };
  }

  /**
   * **`PUT /api/dashboard/connections/:id/config`**.
   *
   * Validated by the plugin's `configSchema` and by nothing else — the same object that drives the
   * catalog's generated form, so a body the form could produce is a body this accepts.
   *
   * It sets `force_full_next_read`, because **the write deletes nothing**: the next read
   * enumerates the narrowed selection and reconciliation removes what did not come back. And it
   * clears the cursor only on a **widening**. because narrowing leaves the cursor a valid
   * position in the change log for the part of the corpus that remains.
   *
   * ⚠⚠ **Except on a `pushOnly` Source**. Only a read with
   * full coverage clears the flag, and a `pushOnly` read never has it — what the provider did not
   * push is unknown — so one save would re-render the whole archive on every pulse, past the floor,
   * for ever, under a card saying *"selection changed"*. Such a Source has no selection and no
   * horizon, so a save has nothing to re-read. **Nor on an `experimental` one**: its read
   * never reaches full-connection coverage and deletes nothing, so the flag would never clear.
   *
   * ⚠⚠ **One narrowing is gated and the other is not, and the asymmetry is deliberate**. Narrowing a *selection* deletes files through
   * this same path with no confirmation; narrowing a *horizon* is refused until it is confirmed. The
   * difference is not how much is deleted but what a person can see while deciding: a selection is
   * picked from a tree that shows exactly what is being removed, and a horizon is a number whose
   * consequence — *everything older than this leaves your Vault, and Slack may not still hold it* —
   * is invisible on the control.
   */
  async updateConfig(
    scope: VaultScope,
    connectionId: string,
    config: Record<string, unknown>,
    options: { readonly confirmNarrowing?: boolean } = {},
  ): Promise<ConnectionView> {
    const connection = await this.#require(scope, connectionId);
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    const plugin = this.#requirePlugin(connection.sourceType);
    const parsed = this.#parseConfig(plugin, config);
    if ((plugin.authKind.kind === "oauth2-refresh" || plugin.authKind.kind === "oauth2-access-only") && plugin.authKind.regionOrigins) {
      const stored = await this.#credentials.open(scope, connectionId);
      const binding = stored ? validateOAuthBinding(plugin.authKind, readSecretDocument(stored).binding,
        (address) => this.#outboundGuard.admits(address)) : undefined;
      if (parsed.region !== (binding?.region ?? connection.config.region) || parsed.environment !== (binding?.environment ?? connection.config.environment)) {
        throw new ApiError(400, "validation_failed", "The connected region and environment cannot change. Add a new Connection.");
      }
    }

    // ⚠ **Before the write, and the ordering is the whole of what the gate is worth.** A refused
    // save changes nothing at all, so a person who reads the warning and stops is exactly where they
    // were — which is what lets the confirmation be a question rather than a receipt.
    const bounded = plugin.enumeration.kind === "census" && plugin.enumeration.bounded !== undefined;
    if (!bounded && horizonNarrowed(connection.config, parsed) && options.confirmNarrowing !== true) {
      throw refusal(HORIZON_NARROWING_WARNING, "horizon_narrowing_requires_confirmation", {
        narrowing_warning: HORIZON_NARROWING_WARNING,
      });
    }

    await this.access?.assertVault(scope.vaultId);
    const save = async (tx: DbExecutor) => {
      const repository = new ConnectionsRepository(tx);
      const live = await repository.lockById(scope, connectionId);
      if (live === undefined) throw new NoSuchConnection(connectionId);
      const at = new Date();
      const saved = await repository.updateConfig(scope, connectionId, parsed, {
        forceFullNextRead: !bounded && plugin.enumeration.kind !== "pushOnly" && !plugin.experimental,
        clearForceFull: bounded,
        invalidateCursor: selectionWidened(live.config, parsed) || horizonWidened(live.config, parsed),
        cursorResetReason: "the selection or the horizon was widened, and a change feed announces changes rather than newly-visible things",
        at,
      });
      if (bounded && saved !== undefined && !isDeepStrictEqual(live.config, parsed)) await new SlackArchiveRepository(tx).invalidateSnapshot(scope, connectionId, parsed, saved.connectedAt, at, true);
      return saved;
    };
    const updated = this.access ? await this.access.editConnectionSettings(scope.vaultId, connectionId, save) : await save(this.#database.db);
    if (!updated) throw new NoSuchConnection(connectionId);
    return {...toConnectionView(updated, this.#viewContext(connection.sourceType)), tariffPaused: this.#config.config.billingEnforcementEnabled && updated.tariffPaused};
  }

  /**
   * **`GET /api/dashboard/connections/:id/browse`**  — one node's children per call, lazily.
   *
   * The route is **generic**: it resolves the plugin, refuses `404` when `selection` is `null`, and
   * knows nothing about Drive. The plugin answers one question — *what is under this node* — because
   * it is handed a `SourceSession` and not the Connection's config and therefore cannot see the
   * selection; the two booleans are this route's overlay on top of that.
   *
   * ⚠ **`selectedViaAncestor` is answered one level deep. so this is included and cannot
   * be individually unpicked"*. in an ancestry cache held for one read. precisely because it is
   * Drive-specific. So this answers the half it can know for certain: every child of a node that is
   * itself selected is inherited. A SPA browsing down from the roots already carries the rest, and it
   * is the only participant that does.
   *
   * ## Two things this route owes a caller that a plugin cannot give it
   *
   * ⚠ **A deadline.** A plugin's `browse` may paginate — Drive's roots drain `drives.list` — and an
   * `AbortController` aborted in a `finally` is aborted *after* the await it was meant to bound, so
   * a pagination that never returns pins an HTTP handler and its database connection for as long as
   * the provider cares to hang. The timer below is what makes the signal mean something. It is the
   * route's to impose, not the plugin's: a per-request budget is a property of the surface answering
   * the request.
   *
   * ⚠ **`unresolvable`**: *"a selected id that no longer resolves is kept and
   * reported, never silently dropped."* A node the provider answers `itemGone` or `forbidden` for is
   * an empty page plus its own id in that list — never a `404`, because the id is still in the
   * user's selection and the screen still has to render it. Drive cannot tell deletion from
   * un-sharing apart, so this does not either. The classification is `plugin.errorClassifier`'s,
   * which is the one place provider knowledge lives; `isSkipping` is the same predicate the read
   * path uses for the same two outcomes, so *"gone or not ours"* has exactly one definition.
   */
  async browse(
    scope: VaultScope,
    connectionId: string,
    nodeId: string | null,
    pageToken: string | undefined,
    /**
     * The wall-clock bound on the plugin's call. The route passes nothing and gets
     * {@link BROWSE_DEADLINE_MS}; the parameter exists so the deadline is provable in a test that
     * does not take thirty seconds.
     */
    options: { readonly deadlineMs?: number } = {},
  ): Promise<{
    readonly nodes: readonly BrowseNodeView[];
    readonly nextPageToken: string | null;
    readonly unresolvable: readonly string[];
  }> {
    const connection = await this.#require(scope, connectionId);
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    const plugin = this.#requirePlugin(connection.sourceType);
    const selection = plugin.selection;
    if (selection === null) {
      throw new ApiError(404, "not_found", "This Source has nothing to browse");
    }
    if (connection.state !== "active") {
      throw refusal(
        "This Connection has no live credential, so its contents cannot be listed. Reconnect it first.",
        "invalid_transition",
      );
    }

    const credential = await this.#credentials.open(scope, connectionId);
    if (!credential) {
      throw refusal(
        "This Connection has no live credential, so its contents cannot be listed. Reconnect it first.",
        "invalid_transition",
      );
    }

    const controller = new AbortController();
    // ⚠ **Raced as well as aborted, and the race is the part that is unconditional.** Aborting now
    // does reach the socket — `BudgetedHttpTransport` puts the read's signal on every request and
    // `FetchHttpTransport` composes it with its own timeout through `AbortSignal.any` — so a
    // request already in flight is interrupted, not merely abandoned. What abort cannot promise is
    // that the *plugin* is listening: a `browse` implementation that ignores its signal, or one
    // wedged between two requests, would still hold this handler open. The race is what makes the
    // route's deadline a property of the route rather than of whichever Source it called. The
    // losing promise is adopted below so a later rejection is not an unhandled one.
    let onDeadline: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<never>((_, reject) => {
      onDeadline = setTimeout(() => {
        controller.abort();
        // `504` with the envelope's generic domain code: a code of its own would be an edit to
        // `platform/http/error-envelope.ts`, and nothing branches on this yet — the SPA shows the
        // message and offers *try again*, which the status already says.
        reject(
          new ApiError(
            504,
            "request_failed",
            "Listing this Source's contents took too long. Try again, or pick a narrower folder.",
          ),
        );
      }, options.deadlineMs ?? BROWSE_DEADLINE_MS);
    });

    let page: BrowsePage;
    try {
      const session = this.#runtime.openSession({
        connectionId: connection.id,
        scope,
        // The second of the two sessions opened outside a read, and the second half of the reason
        // the in-heap budget was already wrong at the shipped topology: this runs in `api` while
        // every enumeration runs in `worker`. It takes
        // the connection-scoped bucket for the same reason the callback's does — a browse can happen
        // before the account is bound, and a listing call is a handful of requests a person is
        // waiting on rather than a crawl. The read path itself keys by the stored account.
        budgetIdentity: { kind: "discovery", connectionId: connection.id },
        plugin,
        access: authorizerFor(plugin.authKind, credential),
        signal: controller.signal,
      });
      const asked = selection.browse(session, nodeId, pageToken);
      // Adopted: if the deadline wins, this settles into nothing rather than into a crash.
      asked.catch(() => undefined);
      page = await Promise.race([asked, bounded]);
    } catch (cause) {
      if (cause instanceof ApiError) throw cause;
      // ⚠  Kept and reported. The plugin's own classifier decides, because *gone* is
      // a provider fact; `itemGone` and `forbidden` are the two outcomes the read path already
      // treats as *skip this and carry on*, and here they mean *this selection is no longer
      // available*. Anything else is a genuine failure and still throws.
      if (nodeId !== null && isSkipping(plugin.errorClassifier(cause))) {
        return { nodes: [], nextPageToken: null, unresolvable: [nodeId] };
      }
      throw cause;
    } finally {
      clearTimeout(onDeadline);
      // Still aborted on the way out: the session holds a budgeted transport holding this signal,
      // and leaving it open leaks a listener.
      controller.abort();
    }

    const selected = new Set(selectionIdsOf(connection.config));
    const inherited = nodeId !== null && selected.has(nodeId);
    const declaredKeys = new Set(selection.nodeSettingKeys ?? []);
    const stored = nodeSettingsOf(connection.config);
    return {
      nodes: page.nodes.map((node) => ({
        id: node.id,
        name: node.name,
        kind: node.kind,
        hasChildren: node.hasChildren,
        selected: selected.has(node.id),
        selectedViaAncestor: inherited,
        settings: overlaySettings(node.settings ?? [], declaredKeys, stored.get(node.id)),
      })),
      nextPageToken: page.nextPageToken ?? null,
      unresolvable: [],
    };
  }

  async #disconnectOrRefuse(scope: VaultScope, connectionId: string, holdCredential: boolean) {
    try {
      return await this.#connections.disconnect(scope, connectionId, { holdCredential });
    } catch (cause) {
      // The row was disconnected by another tab between the read above and this write. Same answer
      // as the check up there, and for the same reason — the race must not be distinguishable from
      // having lost it before the request started.
      if (cause instanceof InvalidConnectionTransition) throw new ApiError(404, "not_found", "No such connection");
      throw cause;
    }
  }

  async #require(scope: VaultScope, connectionId: string): Promise<ConnectionRow> {
    const row = await this.#connections.find(scope, connectionId);
    // The scope is in the `where`, so another Vault's Connection id is a `404` by the same code path
    // an unknown id is — the answer never says which [`connection-lifecycle.service.ts`].
    if (!row) throw new ApiError(404, "not_found", "No such connection");
    return row;
  }

  #requirePlugin(sourceType: string): SourcePlugin {
    try {
      return this.#registry.require(sourceType);
    } catch (cause) {
      if (cause instanceof NoSuchSource) throw new ApiError(404, "not_found", "No such source");
      throw cause;
    }
  }

  /**
   * **The catalog's `available` check, enforced rather than merely displayed**.
   *
   * `GET /api/dashboard/catalog` is advice; this is the rule. A SPA that offered the button anyway, or a request
   * made by hand, gets a `409` naming the same reason the catalog would have shown — rather than the
   * `500` an unconfigured client would produce three calls later, inside `OauthFlowService.begin`,
   * where the honest cause would be invisible.
   */
  #requireConnectable(plugin: SourcePlugin): void {
    const entry = this.#catalog
      .describe({
        hasOauthClient: (key) => this.#clients.find(key) !== undefined,
        publicOrigin: this.#publicOrigin(),
      })
      .find((candidate) => candidate.sourceType === plugin.sourceType);
    if (entry && !entry.available) {
      throw refusal(
        "This Source cannot be connected on this deployment. See the catalog for why.",
        "source_not_available",
        { unavailable_reason: entry.unavailableReason },
      );
    }
  }

  /**
   * ⚠ **The route a Source is actually connected by, enforced rather than assumed**  — the refusal that turns a mis-routed request into a `409` instead of a `500`.
   *
   * `GET /api/dashboard/catalog` serves `connect_via` so the SPA can offer the right button; this is the rule behind that advice. Before it existed, a `pasted_token` Source at
   * `POST /api/dashboard/connections` passed every check — the catalog marks it `available`, it has
   * no OAuth client to be missing — and died three calls later inside `OauthFlowService.begin` as an
   * `OauthFlowUnavailable`, which is a framework `500` on a button the catalog had advertised.
   *
   * **`details.connect_via` names the path that *does* work**, so the SPA can send the person to the
   * screen that works rather than only saying no.
   *
   * A Source with **no** creation path never reaches here: `#requireConnectable` above refuses it
   * first with `not_connectable`, which is the catalog's own first unavailability reason and the
   * honest one — *"paste it instead"* would be advice about a screen that does not exist for it.
   */
  #requireConnectPath(plugin: SourcePlugin, expected: ConnectPath): void {
    const via = connectVia(plugin.authKind);
    if (via === undefined || via === expected) return;
    // The sentence is built before the throw rather than inside it, so that the only bare
    // `snake_case` literal in the refusal call is the reason itself —
    // `test/connection-refusal-reasons.test.ts` reads this file's source to find which members of
    // the union are actually emitted, and a `connect_via` value quoted inside the argument list
    // would read as a sixth reason nothing declares.
    const wrongWay = WRONG_WAY[via];
    throw refusal(wrongWay, "wrong_connect_path", { connect_via: via });
  }

  /**
   * **The person's own OAuth client exactly where the Source asks for one, and nowhere else**. Missing where asked, or sent where not, is the body's shape being
   * wrong for this Source — a `400`, before anything is written. The shape itself (both halves,
   * non-empty) is the edge's.
   */
  #requireOwnClientWhereAsked(plugin: SourcePlugin, oauthClient: OauthClientPair | undefined): void {
    const asked = needsOwnOauthClient(plugin.authKind);
    if (asked === (oauthClient !== undefined)) return;
    throw new ApiError(
      400,
      "validation_failed",
      asked
        ? "This Source connects with your own OAuth app. Send its client ID and client secret."
        : "This Source does not take an OAuth client. Remove it and try again.",
    );
  }

  /**
   * Require an instance address only when the Source asks for one. The address is
   * validated here, at sealing, and answered as the normalised origin; a refusal is
   * `validation_failed` with the validator's own sentence.
   */
  #originWhereAsked(plugin: SourcePlugin, instanceAddress: string | undefined): string | undefined {
    const asked = suppliesOrigin(plugin.authKind);
    if (asked !== (instanceAddress !== undefined)) {
      throw new ApiError(
        400,
        "validation_failed",
        asked
          ? "This Source needs its instance address. Send it with the key."
          : "This Source does not take an instance address. Remove it and try again.",
      );
    }
    if (instanceAddress === undefined) return undefined;
    try {
      return declaredConnectionOrigin(plugin.authKind, instanceAddress, (address) => this.#outboundGuard.admits(address));
    } catch (error) {
      if (!(error instanceof InvalidConnectionHttpOrigin)) throw error;
      throw new ApiError(400, "validation_failed", error.message);
    }
  }

  /** The origin sealed with this Connection's key, for a repair to re-seal; refused when there is none. */
  async #storedOrigin(scope: VaultScope, connectionId: string): Promise<string> {
    const stored = await this.#credentials.open(scope, connectionId);
    const origin = stored === undefined ? undefined : sealedOriginOf(stored);
    if (origin === undefined) throw refusal(ENDED_CONNECTION, "invalid_transition");
    return origin;
  }

  #clientIdWhereAsked(plugin: SourcePlugin, clientId: string | undefined): string | undefined {
    const asked = plugin.authKind.kind === "session";
    if (asked === (clientId !== undefined)) return clientId;
    throw new ApiError(
      400,
      "validation_failed",
      asked ? "This Source needs its client ID. Send it with the secret." : "This Source does not take a client ID. Remove it and try again.",
    );
  }

  async #storedClientId(scope: VaultScope, connectionId: string): Promise<string> {
    const stored = await this.#credentials.open(scope, connectionId);
    const clientId = stored === undefined ? undefined : sealedClientIdOf(stored);
    if (clientId === undefined) throw refusal(ENDED_CONNECTION, "invalid_transition");
    return clientId;
  }

  /** What a paste seals: the key and its origin — or, for a `session`, the minted token beside the pair and the origin. */
  #pastedCredential(
    plugin: SourcePlugin,
    token: string,
    origin: string | undefined,
    clientId: string | undefined,
    minted: Awaited<ReturnType<typeof clientCredentialsToken>> | undefined,
  ) {
    if (minted === undefined) return { kind: plugin.authKind.kind, secret: pastedSecret(token, origin) };
    return {
      kind: "session" as const,
      secret: sessionSecret({ accessToken: minted.accessToken, clientId: clientId!, clientSecret: token, origin }),
      ...(minted.expiresAt === undefined ? {} : { expiresAt: minted.expiresAt }),
    };
  }

  async #mintSession(
    scope: VaultScope,
    authKind: Extract<SourcePlugin["authKind"], { readonly kind: "session" }>,
    origin: string | undefined,
    clientId: string,
    clientSecret: string,
  ) {
    try {
      await this.access?.assertVault(scope.vaultId);
      await admitOauthTokenRequest({ limiter: this.#probeLimiter, owner: vaultIdFor(scope), tokenEndpoint: sessionLoginUrl(authKind, origin), phase: "token-post" });
      return await clientCredentialsToken({
        tokenEndpoint: sessionLoginUrl(authKind, origin),
        client: { clientId, clientSecret },
        guard: this.#outboundGuard,
      });
    } catch (cause) {
      if (cause instanceof TokenEndpointRefused && (cause.providerError === "invalid_client" || cause.providerError === "unauthorized_client")) {
        throw refusal("The provider did not accept that credential. Check the client ID and secret.", "token_rejected");
      }
      if (cause instanceof TokenEndpointRefused || cause instanceof TokenEndpointUnavailable) {
        throw new ApiError(503, "request_failed", "The provider could not complete the request. Try again.");
      }
      throw cause;
    }
  }

  /**
   * ⚠ **A `typed_name` exactly where the Source asked for one, and nowhere else**.
   *
   * All three create routes carry `typed_name` as an optional field on a `z.object` — the shape a
   * body sends for a property the schema does not know still parses, and Zod drops it. Refusing it
   * needs to know *which Source* the body targets, which is a fact only the resolved plugin carries,
   * so the edge itself cannot ask the question and this is where it is asked instead — after the
   * plugin is resolved and before anything is written or any provider is asked.
   *
   * The catalog's own `account_nameless` is the one declaration this compares against, read through
   * the same defaulting function the catalog row is built from: a Source that asks for a name is
   * exactly a Source whose connect screen draws the field, and nothing else may send one.
   *
   * ⚠ **And a Source that asked must get one**: its provider can
   * name nothing, so without the person's name tl;dv's folder had nothing to be called and every read
   * of it refused, for ever — tl;dv cannot be repaired. A blank name never gets here: the schemas'
   * `trim().min(1)` answers it `400` first.
   */
  #requireNameAllowed(plugin: SourcePlugin, typedName: string | undefined): void {
    const asked = isAccountNameless(plugin.display);
    if (asked === (typedName !== undefined)) return;
    if (asked) throw refusal("This source can't name its account. Give it a name and try again.", "name_required");
    throw refusal(
      "This source names its own account. Remove the name and try again.",
      "name_not_allowed",
    );
  }

  /**
   * ⚠⚠ **A Source that declares it cannot be repaired, refused before the probe**  — the display slot's `repairable`, read through the one defaulting function
   * the catalog reads.
   *
   * tl;dv has no identity of its own: no `/me`, nothing in any header or body. What is stored in
   * `connections.provider_account_id` is therefore a fingerprint of the credential, and a *repair*
   * with a fresh key hashes to another account, which this route's own account comparison refuses
   * `different_account` the moment the probe comes back — a trap for the person who has just made
   * the new key, and a wasted call to the provider on the way. The repair is removed instead: the catalog row says
   * `repairable: false`, the SPA offers no *Reconnect*, and this is what keeps the API from being the
   * way around that screen.
   *
   * **Before the probe**, so nothing is asked of a provider about a credential that could not be
   * accepted whatever it answered. The sentence is the generic one; the Source's own words are its
   * served `repair_note`, which the card still shows.
   *
   * Not on the OAuth reconnect path, and deliberately: an `apiKey` Source never reaches it
   * (`#requireConnectPath` refuses it `wrong_connect_path` first), and no OAuth Source declares
   * `false` — an OAuth account is the provider's own identity, so its repair works.
   */
  #requireRepairable(plugin: SourcePlugin): void {
    if (isRepairable(plugin.display)) return;
    throw refusal(
      "This Source cannot be reconnected with a new credential. Remove it and add it again.",
      "not_repairable",
    );
  }

  /**
   * ⚠ **The database probe's window, per Account**. Each probe
   * dials an address a person typed; the outbound address guard stops it being an oracle for our own
   * network, and this stops it being a free port scanner of the internet run from our address.
   *
   * On the Redis-backed `RateLimiter` (shared across processes), keyed by the Vault — one per Account —
   * and counted before the probe, so a refused probe costs its place in the window like any other. It
   * is a limiter inside the service rather than a `rate-limit.operations.ts` policy: that interceptor
   * counts `401`s deploy-wide or requests per IP in a fixed minute, on public routes only. A limiter
   * that cannot answer refuses (`503`) rather than letting probes through: the bound is the point.
   */
  async #countDatabaseProbe(vaultId: string): Promise<void> {
    const window = this.#config.config.databaseProbeLimit;
    let verdict: Awaited<ReturnType<RateLimiter["take"]>>;
    try {
      verdict = await this.#probeLimiter.take(`database-probe:${vaultId}`, window);
    } catch (cause) {
      throw new ApiError(503, "request_failed", "The service cannot check this right now. Try again shortly.", {
        retry_after_seconds: 5,
      }, { cause });
    }
    if (verdict.allowed) return;
    throw new ApiError(429, "rate_limited", "Too many database checks. Try again later.", {
      // `snake_case` by hand, as every other limiter writes it: the exception path skips the wire edge.
      retry_after_seconds: Math.max(1, Math.ceil(verdict.retryAfterMs / 1000)),
    });
  }

  /**
   * **The database login asked about the database before anything is written**  —
   * `probeProviderAccount` over the pasted document, under the probe's own 30 s, and a failure answered
   * from the probe's one table. Everything the table does not name is the reasonless `503`: the login
   * may well be fine. The log line carries the classifier's fixed reason (`pg:<stage>:<code>`), never
   * the host, the user or anything the server said.
   *
   * **Through a bastion it also settles the host key**. The keys the bastion showed arrive
   * through the probe's sink and are answered beside the identity — the set to pin. `confirmedHostKey`
   * is the fingerprint the person confirmed; without it the document's pinned set decides, and with
   * nothing pinned the first attempt is refused with the key to show. A key outside a pinned set
   * (`host_key_changed`) is answered only after **one un-narrowed dial**, which learns the key the box
   * must show: `ssh_host_key_unconfirmed` with `changed: true`.
   */
  async #probeDatabase(
    scope: VaultScope,
    plugin: SourcePlugin,
    connectionId: string,
    document: DirectConnDocument,
    confirmedHostKey?: string,
  ): Promise<{ readonly identity: ProbedProviderAccount; readonly hostKeys: readonly SshHostKey[] | undefined }> {
    const pinned = document.ssh?.hostKeys ?? [];
    const probe = async (probed: DirectConnDocument, trust: HostKeyTrust): Promise<ProbedProviderAccount> =>
      probeProviderAccount({
        runtime: this.#runtime,
        plugin,
        connectionId,
        scope,
        accessToken: probed,
        deadlineMs: DATABASE_PROBE_DEADLINE_MS,
        hostKeyTrust: trust,
      });
    let hostKeys: readonly SshHostKey[] | undefined;
    try {
      const identity = await probe(document, { onHostKeys: (keys) => (hostKeys = keys), confirmedHostKey });
      return { identity, hostKeys };
    } catch (thrown) {
      let cause = thrown;
      if (needsUnnarrowedDial(cause) && document.ssh !== undefined) {
        // The one un-narrowed dial: nothing pinned and nothing confirmed is first contact, which refuses
        // with the key it was shown — or fails on its own, and that is the answer instead.
        cause = await probe({ ...document, ssh: { ...document.ssh, hostKeys: [] } }, {}).then(
          () => thrown,
          (unnarrowed: unknown) => unnarrowed,
        );
      }
      const refused = databaseProbeRefusalOf(cause, { pinned });
      if (refused !== undefined) throw refusal(refused.message, refused.reason, refused.details ?? {});
      if (isAccountAvailabilityFailure(cause)) throw cause;
      throw new ApiError(503, "request_failed", "The database could not be checked. Nothing was saved — try again in a moment.", undefined, { cause });
    }
  }

  /**
   * ⚠⚠ **The token is asked about the provider before anything is written, and the judgement is the
   * plugin's**.
   *
   * The call itself is [`provider-account-probe.ts`](./provider-account-probe.ts) — the same helper
   * `/api/oauth/callback` uses, for the same reason. What is here is the *answer*: a probe that
   * failed is classified by the Source's **own** `errorClassifier`, and this method turns a closed
   * outcome into a status. **The route classifies and answers; it never branches on a provider.**
   *
   * Two of the outcomes are refusals, and the separation between them is what makes this path usable
   * at all: *this credential is wrong* and *this install is missing a permission* are different
   * mistakes with different repairs, and the second is far the likelier one for somebody who
   * installed the app themselves. Discovering a missing permission at first traversal instead would
   * be a **silent permanent coverage downgrade**.
   *
   * ⚠ **Everything else answers `503 request_failed` with no reason**, and that is the decision
   * rather than a fallthrough. The named cases are `retry` and `fatal` — the provider
   * is down, or answered something nobody has mapped — and the unnamed ones say no more than they
   * do. **The token may well be fine**, and telling the person it was rejected would be a lie; a
   * domain code for *"we do not know"* would be a code nothing could branch on. It follows `browse`'s
   * precedent of taking a status of its own.
   *
   * The classifier's free text can contain Source data; only the fixed refusal and safe cause are logged.
   */
  async #probe(
    scope: VaultScope,
    plugin: SourcePlugin,
    connectionId: string,
    token: string,
    /** The Connection's own config, already known at both call sites. */
    config: Record<string, unknown>,
    /** The validated person-supplied origin, for a Source that asks for one. */
    origin: string | undefined,
    operationUpgrade = false,
  ): Promise<ProbedProviderAccount> {
    try {
      return await probeProviderAccount({
        runtime: this.#runtime,
        plugin,
        connectionId,
        scope,
        accessToken: token,
        config,
        deadlineMs: this.tokenProbeDeadlineMs,
        ...(origin === undefined ? {} : { origin }),
      });
    } catch (cause) {
      this.#refuseProviderFailure(scope, plugin, cause, "probe", operationUpgrade);
    }
  }

  /**
   * **A provider failure on a token route, as the one answer the route gives for it** — the probe's
   * and a push Source's registration alike, so the two cannot drift.
   *
   * `credentialStale` is `token_rejected` at either stage: at registration it means the token died
   * between the probe and the write. `forbidden` is `token_missing_scopes` at the probe only — what the
   * install is short of is a probe finding. **Everything else answers `503 request_failed` with no
   * reason**, and that is the decision rather than a fallthrough: the provider is down,
   * or answered something nobody has mapped, and the token may well be fine. At registration the warning
   * is louder, because the likeliest cause is ours: a provider that will not deliver to this server's
   * public origin is telling the operator the origin is wrong.
   *
   * The classifier's free text can contain Source data; only the fixed refusal and safe cause are logged.
   */
  #refuseProviderFailure(scope: VaultScope, plugin: SourcePlugin, cause: unknown, stage: "probe" | "register", operationUpgrade = false): never {
    if (isAccountAvailabilityFailure(cause)) throw cause;
    const outcome = plugin.errorClassifier(cause);
    if (outcome.kind === "credentialStale" || (stage === "probe" && outcome.kind === "forbidden")) {
      const reason = outcome.kind === "credentialStale" ? "token_rejected" : "token_missing_scopes";
      this.#logger.warn({ operation: "provider_check_refused", source: plugin.sourceType, stage,
        vault_id: scope.vaultId, reason, ...safeErrorForLog(cause) });
    }
    if (outcome.kind === "credentialStale") {
      throw refusal(
        "The provider did not accept that credential. Check that you copied the whole of it, and that it is the " +
          "kind this Source asks for.",
        "token_rejected",
      );
    }
    if (stage === "probe" && outcome.kind === "forbidden") {
      throw refusal(
        "That credential is genuine, but it does not grant everything this Source reads.",
        "token_missing_scopes",
        // The Source's own words about *what* is missing. It cannot be a closed list here: the
        // names belong to the provider, and a route that knew them would be the runtime learning
        // what one provider is.
        { missing: operationUpgrade ? "The selected permission profile was not confirmed" : outcome.reason },
      );
    }
    throw new ApiError(
      503,
      "request_failed",
      stage === "probe"
        ? "The provider could not be reached to check that credential. Nothing was saved — try again in a moment."
        : "The provider registration could not be confirmed. Recovery will check it before another attempt.",
      undefined, { cause },
    );
  }

  /**
   * The two writes a token route can lose to, as `409`s rather than as a framework `500`.
   *
   * Both are the redirect flow's own words arriving synchronously, which is why the SPA
   * says the same thing about the same event however it got there. **Anything else still throws**:
   * mapping unknown errors to a tidy refusal would turn a genuine defect into a `409` nobody ever
   * investigates [`oauth-flow.service.ts` carries the long form of this argument].
   *
   * ⚠ `different_account` is reachable from the **reconnect** route alone. The create's Connection is
   * one row old and has bound no account, so it takes `#bindProviderAccount`'s *not yet bound* branch
   * and has nothing to mismatch against.
   */
  #refuseConnectFailure(cause: unknown): never {
    if (cause instanceof ProviderAccountConnectedElsewhere) {
      // ⚠ **No details, by construction**: the person connecting learns
      // that the account is held elsewhere and nothing about where. The sentence the SPA shows is its
      // own, keyed on the reason.
      throw refusal(
        "That account is already connected in another Vault, and its provider delivers to one place only. " +
          "Disconnect it there first.",
        "connected_in_another_vault",
      );
    }
    // ⚠ Two errors, one reason, and the second is the one that prevents a deletion:
    // the same provider account with a different principal inside it. Neither carries an identity
    // onto the wire — the SPA's sentence names the account the person themselves installed, which
    // its own screen already holds [`connectFailureReasonSchema`'s note on the same code].
    if (cause instanceof ProviderAccountMismatch || cause instanceof CredentialOwnerMismatch) {
      throw refusal(
        "That credential belongs to a different account from the one this Connection was set up with. Connect it as " +
          "a new Connection instead.",
        "different_account",
      );
    }
    if (cause instanceof ProviderAccountAlreadyConnected) {
      // Only a *live* holder reaches here: a `disconnected` one is a tombstone and
      // `#bindProviderAccount` releases it, because a disconnected row has no card and refusing
      // would leave nowhere to go. So this sentence may name a screen that provably
      // exists.
      throw refusal(
        "That account is already set up here. Open it from your sources and reconnect it, rather than adding it " +
          "again.",
        "already_connected",
      );
    }
    throw cause;
  }

  /**
   * ⚠⚠ **A push Source's registration — or `undefined` for every other Source**.
   *
   * Two things happen here, both before anything is written:
   *
   * 1. **The provider's current delivery is classified**, generically — the plugin only reported the
   *    URL. Nowhere is free. **Our own origin is ours** (whether a live Connection holds it is the
   *    database's to decide, on the push-endpoint row's index; a dead holder of ours is taken over
   *    silently). **Anything else is another service's**, and connecting would take every delivery
   *    away from it, so it is refused `webhook_in_use_requires_confirmation` with the host alone —
   *    the path may be somebody's secret — and nothing is written, **unless this request carries the
   *    person's confirmation**. Confirmed, the connect goes on exactly as an unheld one:
   *    the registration below replaces that service's delivery with ours. The confirmation releases
   *    this question and nothing else — a live holder anywhere is still the database's to refuse.
   * 2. **The webhook secret is minted**: 32 random bytes, base64url, 43 characters. It is persisted
   *    only in the authenticated encrypted recovery payload; receipt uses its SHA-256.
   *
   * `register` opens a second session over the pasted token, budgeted against the account (the bot
   * id), and makes the provider write outside SQL transactions. Definite rejection restores local
   * prior state; an uncertain response keeps sealed authority for same-candidate recovery.
   */
  #pushRegistration(
    plugin: SourcePlugin,
    identity: ProbedProviderAccount,
    input: {
      readonly connectionId: string;
      readonly scope: VaultScope;
      readonly token: string;
      readonly confirmWebhookTakeover?: boolean | undefined;
    },
  ): PushRegistration | undefined {
    const delivery = pushDeliveryOf(plugin.enumeration);
    if (delivery === undefined) return undefined;

    // `#requireConnectable` has already refused a server whose origin this provider will not deliver
    // to, so an absent origin here is a programming error rather than a refusal.
    const origin = this.#publicOrigin();
    if (origin === undefined) throw new Error("PUBLIC_ORIGIN is not set — see platform/config");

    const holder = identity.registeredEndpoint;
    const { confirmWebhookTakeover, ...target } = input;
    if (holder !== null && holderOf(holder, origin) === "foreign" && confirmWebhookTakeover !== true) {
      const host = hostOf(holder);
      const warning = takeoverWarning(host);
      throw refusal(warning, "webhook_in_use_requires_confirmation", { webhook_host: host, takeover_warning: warning });
    }

    const secret = randomBytes(32).toString("base64url");
    const endpoint = pushEndpointUrl(delivery.endpointPath, origin);
    return {
      endpoint,
      secret,
      token: input.token,
      secretSha256: createHash("sha256").update(secret).digest("hex"),
      accountName: identity.accountName,
      register: (availabilityExecutor, candidate) => this.#register(plugin, delivery, {
        ...target, account: candidate?.providerAccountId ?? identity.account,
        connectionId: candidate?.connectionId ?? target.connectionId,
        token: candidate?.token ?? target.token, secret: candidate?.secret ?? secret, availabilityExecutor,
        endpoint: candidate?.endpoint ?? endpoint,
      }),
      cleanup: (candidate, preservePendingUpdates = true) => this.#cleanupRegistration(plugin, delivery, {
        ...target, origin: candidate ? new URL(candidate.endpoint) : origin, connectionId: candidate?.connectionId ?? target.connectionId, token: candidate?.token ?? target.token,
      }, preservePendingUpdates),
    };
  }

  /** The one provider write of a push connect — see {@link ConnectService.#pushRegistration}. */
  async #register(
    plugin: SourcePlugin,
    delivery: PushDelivery,
    input: {
      readonly connectionId: string;
      readonly scope: VaultScope;
      readonly token: string;
      readonly account: string;
      readonly endpoint: string;
      readonly secret: string;
      readonly availabilityExecutor?: DbExecutor | undefined;
    },
  ): Promise<void> {
    const controller = new AbortController();
    // ⚠ **The whole write is bounded, not only its request**.
    // The delivery's own ten-second timeout covers the fetch; before it, the transport spends from the
    // bot's budget bucket and waits for a provider slot, and a paused or saturated bucket would
    // otherwise hold this transaction — and the uncommitted push-endpoint row every concurrent connect
    // of this bot is waiting on — for as long as it liked. The abort reaches both waits.
    const deadline = setTimeout(() => controller.abort(), PUSH_REGISTRATION_DEADLINE_MS);
    try {
      const session = this.#runtime.openSession({
        ...(input.availabilityExecutor ? {availabilityExecutor: input.availabilityExecutor} : {}),
        connectionId: input.connectionId,
        scope: input.scope,
        // The account is bound by now, in this same transaction, so the write spends from the bucket
        // a read of this bot will spend from.
        budgetIdentity: { kind: "identified", providerAccount: input.account, credentialOwner: null },
        plugin,
        access: pastedAccess(plugin.authKind, input.token),
        signal: controller.signal,
      });
      await delivery.register(session, {
        endpoint: input.endpoint,
        secret: input.secret,
      });
    } catch (cause) {
      if (cause instanceof PushRegistrationRejected) {
        try { this.#refuseProviderFailure(input.scope, plugin, cause.cause, "register"); }
        catch (refusal) { throw new PushRegistrationRejected(refusal); }
      }
      this.#refuseProviderFailure(input.scope, plugin, cause, "register");
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
  }

  /** Pending writes are retried with the same encrypted candidate, never a newly minted secret. */
  async recoverPushRegistrations(now: Date, limit: number): Promise<{collected: number; failed: number}> {
    const attempts = await new PushRegistrationsUnscopedRepository(this.#database.db).pending(now, limit);
    let collected = 0, failed = 0;
    for (const attempt of attempts) {
      const scope = mintVaultScopeForResolvedPrincipal({kind: "push-registration", vaultId: attempt.vaultId});
      try {
        const plugin = this.#requirePlugin(attempt.sourceType);
        const delivery = pushDeliveryOf(plugin.enumeration);
        const origin = this.#publicOrigin();
        if (!delivery || !origin) throw new Error("push registration Source is not configured");
        const target = (payload: PushRegistrationPayload) => ({connectionId: payload.connectionId, scope, token: payload.token});
        await this.#connections.recoverPushRegistration(scope, attempt.id, {
          register: (payload, availabilityExecutor) => this.#register(plugin, delivery, {...target(payload), endpoint: payload.endpoint, account: payload.providerAccountId, secret: payload.secret, availabilityExecutor}),
          cleanup: (payload, preservePendingUpdates) => this.#cleanupRegistration(plugin, delivery, {...target(payload), origin: new URL(payload.endpoint)}, preservePendingUpdates),
        });
        collected += 1;
      } catch (cause) {
        if (!await new PushRegistrationsRepository(this.#database.db).find(scope, attempt.id)) {collected += 1; continue;}
        await this.#connections.deferPushRegistration(scope, attempt.id);
        failed += 1;
        this.#logger.warn({ operation: "push_registration_unresolved", attempt_id: attempt.id, ...safeErrorForLog(cause) });
      }
    }
    return {collected, failed};
  }

  async #cleanupRegistration(plugin: SourcePlugin, delivery: PushDelivery, input: {connectionId: string; scope: VaultScope; token: string; origin: URL}, preservePendingUpdates = true): Promise<void> {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), DISCONNECT_UNREGISTER_DEADLINE_MS);
    try {
      const session = this.#runtime.openSession({defensive: true, connectionId: input.connectionId, scope: input.scope,
        budgetIdentity: {kind: "discovery", connectionId: input.connectionId}, plugin,
        access: pastedAccess(plugin.authKind, input.token), signal: controller.signal});
      const holder = holderOf(await delivery.registeredEndpoint(session), input.origin);
      if (holder === "foreign" || (holder === "free" && preservePendingUpdates)) return;
      await delivery.unregister(session, {preservePendingUpdates});
    } finally { clearTimeout(deadline); controller.abort(); }
  }

  /**
   * ⚠⚠ **A push Source's disconnect, undone at the provider — after the commit, best-effort, and never
   * someone else's registration**.
   *
   * By the time this runs the archive is gone and the endpoint row with it, so every delivery is
   * already `404`. What is left is our webhook at the provider, which would otherwise keep posting here
   * for up to a day. One session on the credential the transaction read under its lock, budgeted
   * against the Connection, with **one deadline for both calls**:
   *
   * 1. `registeredEndpoint` — where the provider delivers now;
   * 2. classified with the connect path's own {@link holderOf}: only **this deployment's origin** is
   *    ours. Nowhere, or anywhere else, is left exactly as it is — another service may have taken the
   *    bot since, and undoing that is not ours to do. With no public origin nothing can be ours, so
   *    nothing is asked at all;
   * 3. ours → `unregister`, which drops what is queued: it was on its way to the deleted archive.
   *
   * ⚠ **Every failure is one warning and nothing else** — a revoked token's `401`, a `429`, a `5xx`, a
   * dropped socket, the deadline, a credential the signer refuses. The answer never depends on this,
   * and only safe cause codes and code locations reach the operator, never provider text.
   *
   * Awaited rather than fired after the response: a deploy's `SIGTERM` would drop a detached call
   * silently, and the person waits at most {@link DISCONNECT_UNREGISTER_DEADLINE_MS} after their
   * archive is already gone.
   */
  async #unregisterAfterDisconnect(
    scope: VaultScope,
    plugin: SourcePlugin,
    delivery: PushDelivery,
    connection: ConnectionRow,
    credential: SourceCredential,
  ): Promise<void> {
    if (connection.providerAccountId === null) return;
    await this.#database.withSessionAdvisoryLock(pushRegistrationLock(connection.sourceType, connection.providerAccountId), async (db) => {
      // A later local owner must survive this earlier disconnect's delayed provider cleanup.
      if (await new PushEndpointsUnscopedRepository(db).findProvider(connection.sourceType, connection.providerAccountId!)) return;
      if (await new PushRegistrationsUnscopedRepository(db).findProvider(connection.sourceType, connection.providerAccountId!)) return;
      await this.#unregisterDisconnected(scope, plugin, delivery, connection, credential);
    });
  }

  async #unregisterDisconnected(scope: VaultScope, plugin: SourcePlugin, delivery: PushDelivery, connection: ConnectionRow, credential: SourceCredential): Promise<void> {
    const origin = this.#publicOrigin();
    if (origin === undefined) return;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), DISCONNECT_UNREGISTER_DEADLINE_MS);
    try {
      const session = this.#runtime.openSession({
        defensive: true,
        connectionId: connection.id,
        scope,
        budgetIdentity: { kind: "discovery", connectionId: connection.id },
        plugin,
        access: authorizerFor(plugin.authKind, credential),
        signal: controller.signal,
      });
      if (holderOf(await delivery.registeredEndpoint(session), origin) !== "ours") return;
      await delivery.unregister(session);
    } catch (cause) {
      if (isAccountAvailabilityFailure(cause)) throw cause;
      this.#logger.warn(
        `connection ${connection.id} is disconnected; its delivery at the provider was left as it was ` +
          JSON.stringify(safeErrorForLog(cause)),
      );
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
  }

  /** This server's public origin, parsed, or `undefined` when none is configured. */
  #publicOrigin(): URL | undefined {
    const origin = this.#config.config.publicOrigin;
    return origin === undefined ? undefined : new URL(origin);
  }

  #parseConfig(plugin: SourcePlugin, config: Record<string, unknown>): Record<string, unknown> {
    const parsed = plugin.configSchema.safeParse(config);
    if (!parsed.success) {
      throw new ApiError(400, "validation_failed", "The configuration does not match this Source's schema", {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      });
    }
    return parsed.data as Record<string, unknown>;
  }

  /**
   * The plugin facts a `connections` row cannot carry [`connections-view.ts`]. whether it has a
   * browse tree, its enumeration kind, its notices' words and. the line its
   * picker serves under itself, `plugin.selection?.note`.
   *
   * One lookup for all of them, so a caller cannot answer half the question — which is how
   * `sync_mode_reason` came to say `never_read` for a Source that has no incremental read at all:
   * the flag the view needed was reachable here and simply was not passed.
   */
  #viewContext(sourceType: string): ConnectionViewContext {
    if (!this.#registry.has(sourceType)) return { supportsBrowse: false, enumeration: undefined };
    const plugin = this.#registry.require(sourceType);
    return {
      supportsBrowse: plugin.selection !== null,
      enumeration: plugin.enumeration,
      ...(plugin.display.notices === undefined ? {} : { notices: plugin.display.notices }),
      ...(plugin.selection?.note === undefined ? {} : { selectionNote: plugin.selection.note }),
    };
  }
}

/** One browse node, camelCase; `packages/contract`'s `browseNodeSchema` is this in `snake_case`. */
export interface BrowseNodeView {
  readonly id: string;
  readonly name: string;
  readonly kind: "root" | "folder" | "file";
  readonly hasChildren: boolean;
  readonly selected: boolean;
  readonly selectedViaAncestor: boolean;
  readonly settings: readonly NodeSetting[];
}

/**
 * **The browse route's overlay of stored choices onto a node's settings**, the third half of the route's overlay beside `selected` and `selectedViaAncestor`: the
 * plugin serves its defaults because it cannot see the config.
 *
 * - **Declared keys only**, both ways: a setting the plugin serves under a key it did not declare is
 *   dropped (the boot tooth only knows the declared ones, so a choice made there could be stripped
 *   by the plugin's schema), and a stored entry under an undeclared key overlays nothing.
 * - **A stored value outside `options` is served as it is stored** (§17 C38). That is how the SPA
 *   learns a sort column is gone; the read falls back on its own.
 */
function overlaySettings(
  served: readonly NodeSetting[],
  declaredKeys: ReadonlySet<string>,
  stored: ReadonlyMap<string, string> | undefined,
): readonly NodeSetting[] {
  return served
    .filter((setting) => declaredKeys.has(setting.key))
    .map((setting) => {
      const value = stored?.get(setting.key);
      return {
        key: setting.key,
        label: setting.label,
        options: setting.options.map((option) => ({ value: option.value, label: option.label })),
        value: value ?? setting.value,
      };
    });
}

/**
 * **The document with the bastion's keys pinned**: the set the probe's sink last
 * heard — the negotiated key and every one announced after login. A direct document, or a probe that
 * heard none, is sealed as it is.
 */
function pinnedDocument(document: DirectConnDocument, hostKeys: readonly SshHostKey[] | undefined): DirectConnDocument {
  if (document.ssh === undefined || hostKeys === undefined) return document;
  return { ...document, ssh: { ...document.ssh, hostKeys: hostKeys.map((key) => ({ type: key.type, fingerprint: key.fingerprint })) } };
}

/**
 * **A connect's refusal as the funnel's failure**, or `undefined` for anything that is not one: a
 * `409`'s contract reason through the spec's mapping, the reasonless `503` as `provider_error`.
 */
function funnelFailureOf(cause: unknown): ConnectFailure | undefined {
  if (!(cause instanceof ApiError)) return undefined;
  const reason = connectionRefusalReasonSchema.safeParse((cause.getResponse() as ErrorEnvelope).details?.reason);
  if (reason.success) return connectFailureOf(reason.data);
  return cause.getStatus() === 503 ? { reason: "provider_error", detail: "none" } : undefined;
}

/**
 * `409` with the contract's `reason` in `details` — see the class header for why it is not an `error`
 * code of its own.
 *
 * ⚠ **`reason` is `ConnectionRefusalReason` and not `string`, and that is the whole fix.** The
 * union lived in `packages/contract` and was imported by nothing at all, so it documented the wire
 * rather than defining it: a reason invented here would have reached the SPA and the union would
 * have gone on claiming otherwise. It now stops compiling.
 * [`test/connection-refusal-reasons.test.ts`] closes the other direction — a member nothing emits.
 */
function refusal(
  message: string,
  reason: ConnectionRefusalReason,
  details: Record<string, unknown> = {},
): ApiError {
  return new ApiError(409, "request_failed", message, { reason, ...details });
}

/**
 * **The compensating delete for a `POST /api/dashboard/connections` that minted a row and then failed**, and the
 * one thing it must not do is fail quietly.
 *
 * It used to be `.catch(() => false)`. A compensation whose own failure is swallowed leaves exactly
 * the row it existed to remove — a Connection in `connecting` with no `oauth_states` record — and
 * that row is invisible to the sweep **forever**, because the sweep walks `oauth_states` and there
 * is nothing there pointing at it. The user sees a permanently half-connected Source and no button
 * repairs it. So the failure is logged with the id an operator needs, and the **original** cause is
 * still what the caller sees: the compensation's failure is a second fact, not a replacement for the
 * first.
 *
 * A free function so it can be tested without a module graph — the swallow was invisible precisely
 * because there was nothing to point a test at [`test/connect-compensation.test.ts`].
 */
export async function compensateUnstartedConnect(input: {
  readonly logger: { error(message: string): void };
  readonly remove: () => Promise<boolean>;
  readonly connectionId: string;
  readonly cause: unknown;
}): Promise<never> {
  try {
    const removed = await input.remove();
    if (!removed) {
      input.logger.error(
        `connection ${input.connectionId} could not be rolled back after its flow failed to start: no row was ` +
          "removed. If it is still `connecting` it holds no state record and no sweep will ever find it",
      );
    }
  } catch (failure) {
    input.logger.error(
      `connection ${input.connectionId} could not be rolled back after its flow failed to start ` +
        `(${safeErrorForLog(failure).kind}). It is still connecting, with no state record, ` +
        "so no sweep will ever find it — remove it by hand",
    );
  }
  throw input.cause;
}

/**
 * **a list
 * of provider ids under `config.selection`, where empty means the whole corpus**.
 *
 * Anything else — a config with no `selection`, or one whose value is not an array of strings — reads
 * as "no selection", which is the same as "everything".
 *
 * ⚠ **That is safe on one side of `selectionWidened` and unsafe on the other, and the claim that
 * stood here described only the safe side**. The two halves, because they fail in opposite directions:
 *
 * - **A malformed `after` over-detects.** It reads as *everything*, so a Connection that in fact
 *   still holds a narrow selection is treated as widened: the cursor is invalidated and one extra
 *   full crawl is paid for. Wasteful and correct.
 * - **A malformed `before` under-detects, and that one is a real miss.** It reads as *everything*
 *   too, so `selectionWidened` returns `false` on its first line and a genuine widening is not
 *   seen — the cursor survives as a position in a change feed that announces *changes* and never
 *   newly-visible things, and `cursorResetReason` is never written, so `sync_mode_reason` cannot
 *   say why. The forced full read `updateConfig` sets (on any Source but a `pushOnly` one. which
 *   has no selection) covers the corpus this once. because a plugin that types `selection` wrongly has **both** sides
 *   malformed on every write and this function answers `false` forever.
 *
 * The hole is closed at the boundary rather than here: `SourceRegistry`'s
 * `#assertSelectionHasSomewhereToLive` refuses at boot a `configSchema` whose `selection` is not an
 * array of strings, so a malformed value cannot be parsed into a Connection's config in the first
 * place. A per-Source answer
 * would mean this layer learning what a Drive folder is.
 */
function selectionIdsOf(config: Record<string, unknown>): readonly string[] {
  const value = config.selection;
  if (!Array.isArray(value)) return [];
  return value.filter((one): one is string => typeof one === "string");
}

/**
 * **Did this config write widen what the Connection may see?**
 *
 * Empty means *all of the corpus*, so emptying a selection is the widest possible widening and
 * filling an empty one is a narrowing — which is why the two empties are handled explicitly rather
 * than falling out of a subset test. Otherwise: a widening is an id that was not there before.
 *
 * Deliberately generic. A per-Source answer would mean this layer learning what a Drive folder is.
 */
function selectionWidened(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  const previous = selectionIdsOf(before);
  const next = selectionIdsOf(after);
  if (previous.length === 0) return false;
  if (next.length === 0) return true;
  return next.some((id) => !previous.includes(id));
}

/**
 * **Did this config write widen how far back the Connection reaches?**
 *
 * Generic, and it knows nothing about Slack — the same requirement `selectionWidened` carries and
 * for the same reason: this layer may not learn what a Drive folder or a Slack channel is.
 *
 * ⚠ **The reserved key is a convention this layer reads and does not own**, exactly as `selection`
 * is: it is declared in a plugin's own `configSchema` and never as a port slot, and it is spelled
 * once, in `ingestion/horizon.ts`, for every generic reader — the registry's boot tooth, this law,
 * and the dashboard's coverage sentence — so the three cannot drift apart.
 *
 * - **Absent on both sides is *not* widened.** Every Source that has no horizon at all takes this
 *   arm on every config write, so it is the common case rather than an edge.
 * - **Readable on both sides is *after is greater*.** More days is more corpus.
 * - ⚠⚠ **Anything else — malformed, or absent on exactly one side — answers *widened*, and that is
 *   the opposite asymmetry to `selectionIdsOf`'s, deliberately.** There a malformed *before*
 *   under-detects and the law is silently lost; here the two failure directions are priced against
 *   each other and they are not close: **over-detecting costs one discarded cursor** and a full
 *   crawl nobody asked for, while **under-detecting loses the corpus** — the cursor survives as a
 *   position in a change feed that announces changes and never newly-visible things, so the days
 *   the person just paid for are never enumerated and nothing anywhere says so.
 * - ⚠ **A stored bag still spelling the retired `horizonMonths` meets a new one spelling
 *   `horizonDays` on this *anything else* arm**, and answers widened — one discarded cursor, the
 *   cheap direction. Only a local development row can hold the old key.
 *
 * A single write that narrows the selection and widens the horizon is a **widening**: the two
 * clauses are OR-ed at the call site, because either one on its own is enough to make the stored
 * position a lie about what this Connection may now see.
 *
 * ⚠⚠ **And the trap this law exists for is unreachable on the Source that added the clause.** Slack
 * records no cursor at all — its census re-lists the whole corpus on every pass, so every pass is a
 * full pass by construction and there is nothing for an invalidation to discard. **The clause is
 * wired for the next Source**, one that keeps a change feed *and* offers a horizon, and it is built
 * now because the write that would silently lose a corpus is the config write, not the read.
 */
function horizonWidened(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  const declared = HORIZON_DAYS_KEY in before || HORIZON_DAYS_KEY in after;
  if (!declared) return false;
  const previous = horizonDaysOf(before);
  const next = horizonDaysOf(after);
  if (previous === undefined || next === undefined) return true;
  return next > previous;
}

/**
 * **Did this config write narrow it?** — and it is not `!horizonWidened`.
 *
 * A narrowing is only ever *both sides readable and after is smaller*. Every unreadable pair answers
 * `false` here **and** `true` above, which is the same conservatism pointed at both consequences:
 * the unreadable case discards a cursor (cheap, and the corpus survives) and does **not** refuse a
 * person's save (a refusal we could not justify, on a comparison we could not make, over files we
 * cannot prove would be deleted).
 */
function horizonNarrowed(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  const previous = horizonDaysOf(before);
  const next = horizonDaysOf(after);
  return previous !== undefined && next !== undefined && next < previous;
}

/**
 * ⚠⚠ **The server authors this sentence, and it is the only one the SPA renders verbatim**.
 *
 * One author, and it is the route, **because the route is what enforces it**: a client that wrote
 * its own wording could soften it, and the confirmation is worth keeping precisely for the wording.
 * It reaches the SPA through `horizonNarrowingDetailsSchema`'s declared key rather than through the
 * envelope's `message`.
 *
 * ⚠ **Permanence is stated unconditionally and the cause is attributed conditionally.** The
 * prototype asserted *"Slack has already erased its own copy"* — a fact about the person's own
 * workspace that we cannot check, because the plan is unreadable to us (`team.info` answers
 * `missing_scope` under the install this product ships). A conditional warning that fails to fire is
 * worse than a general one, so the deletion is stated flatly and the provider's own retention is
 * named as a *may*.
 *
 * Confirm a history-window reduction before writing it. The confirmation is cleared by one flag.
 */
const HORIZON_NARROWING_WARNING =
  "Narrowing the horizon removes everything older than it from your Vault, and that cannot be undone. " +
  "Widening it again will bring back only what the source still holds — and a source may delete its own " +
  "older messages for good. Send confirm_narrowing to proceed.";

/**
 * The replace route's sentence for a Connection that has ended — disconnected before the request, or
 * while its key was being checked. The SPA shows its own `invalid_transition` sentence; this one is the
 * envelope's `message`, for the console.
 */
const ENDED_CONNECTION =
  "This Connection has been disconnected, so there is nothing to put the key on. Add the Source again instead.";

/**
 * **A repair's transaction found the Connection moved since the request read it** — the token repair's
 * and the database edit's one test, so both answer the race alike. The transaction found it
 * `disconnected` (no edge to `active`), gone from the live states under the credential's lock, or
 * already moved by another request. Nothing was written; the route answers its own
 * `invalid_transition`, no new reason.
 */
function movedUnderneath(cause: unknown): boolean {
  return (
    cause instanceof InvalidConnectionTransition ||
    cause instanceof NoSuchConnection ||
    cause instanceof ConnectionChangedUnderneath
  );
}

/**
 * The database edit's sentence for a Connection that has ended  — its
 * login went with the disconnect, so there is nothing to merge an edit into. For the console; the SPA
 * shows its own `invalid_transition` sentence.
 */
const ENDED_DATABASE =
  "This Connection has been disconnected, and its login went with it. Connect the database again instead.";

/**
 * ⚠ **The route authors the takeover warning, and the SPA renders it verbatim**  — the horizon warning's precedent:
 * one author, and it is the route, because the route is what enforces the confirmation. It names the
 * other service's host alone, and says so without one when the address could not be parsed.
 */
function takeoverWarning(host: string | null): string {
  const service = host === null ? "Another service" : `Another service at ${host}`;
  return (
    `${service} receives this account's messages right now. Connecting here takes all of them away from it: from ` +
    "now on they come only to Moat8, and that service stops receiving anything."
  );
}

/**
 * ⚠ **Who holds a push Source's delivery, as this deployment sees it**  — the one classification the connect, and the disconnect's
 * after-commit call, both make. Nowhere is `free`; **this server's public origin is `ours`**, whichever
 * Connection's path it names (a live holder is the database's to refuse); anything else — including an
 * address that does not parse — is `foreign`.
 */
function holderOf(url: string | null, origin: URL): "free" | "ours" | "foreign" {
  if (url === null) return "free";
  return originOf(url) === origin.origin ? "ours" : "foreign";
}

/** A URL's origin, or `null` when it does not parse. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** A URL's host — never its path, which may be somebody's secret — or `null` when it does not parse. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/**
 * `wrong_connect_path`'s console sentence, per path that *does* work. The SPA shows its own, keyed on
 * the reason; `details.connect_via` names the path.
 */
const WRONG_WAY: Readonly<Record<ConnectPath, string>> = {
  oauth_redirect: "This Source is connected through its provider's own consent screen, not by pasting a credential.",
  pasted_token: "This Source is connected by pasting a credential you already hold, not through a provider's consent screen.",
  direct_connection: "This Source is connected with a database login, not with a pasted credential or a consent screen.",
};

/** Exported for the controller's Zod DTOs, which describe the same bag. */
export const configBagSchema = z.record(z.string(), z.unknown());
