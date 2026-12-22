import { AccountPlanService } from "../billing/access.service.js";
import { accounts } from "../identity/accounts.table.js";
import { vaults } from "../identity/vaults.table.js";
import { RATE_LIMITER, type RateLimiter } from "../../platform/http/rate-limit.js";
import { Inject, Injectable } from "@nestjs/common";
import { hkdfSync, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import Provider, { errors, interactionPolicy, type Configuration } from "oidc-provider";
import { and, eq, isNull, ne } from "drizzle-orm";
import { OAUTH_BASE_PATH, PLATFORM_API_BASE_PATH, platformScopeSchema } from "@moat8/contract";
import { DatabaseService } from "../../platform/db/database.module.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { isUuid, newUuidV7 } from "../../platform/db/uuid.js";
import { ApiError } from "../../platform/http/api-error.js";
import { reportHttpError } from "../../platform/http/http-request-log.js";
import { requireSessionRequest, readAuthenticatedRequest } from "../../platform/http/principal.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "../connections/credential-cipher.js";
import { applicationAuthorizations, platformApplications, oauthProviderState } from "./platform.table.js";
import { ProviderStore, providerTransaction } from "./unscoped/provider-store.js";
import { digest } from "./unscoped/applications.repository.js";
import { SessionService } from "../identity/session.service.js";
import { interactionParamsSchema, validateAuthorizationQuery } from "./oauth-input.js";

@Injectable()
export class OauthService {
  private instance: Provider | undefined;
  readonly store: ProviderStore;
  constructor(private readonly database: DatabaseService, private readonly config: ConfigService,
    @Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    private readonly access: AccountPlanService, private readonly sessions: SessionService) { this.store = new ProviderStore(() => database.db, cipher); }
  get audience(): string { return `${this.config.config.publicOrigin}${PLATFORM_API_BASE_PATH}`; }
  get provider(): Provider {
    if (this.instance) return this.instance;
    const config = this.config.config;
    if (!config.publicOrigin || !config.sessionSecret || !config.oauthJwks) throw new ApiError(503, "request_failed", "Application authorization is not configured");
    const policy = interactionPolicy.base();
    policy.get("consent")!.checks.add(new interactionPolicy.Check("owner_approval", "Explicit owner approval required", (ctx) => !ctx.oidc.result?.consent));
    const provider = new Provider(`${config.publicOrigin}${OAUTH_BASE_PATH}`, {
      adapter: (model) => this.store.adapter(model), clients: [],
      jwks: JSON.parse(config.oauthJwks) as Configuration["jwks"],
      cookies: {keys: [Buffer.from(hkdfSync("sha256", config.sessionSecret, "", "moat8:oauth-cookies:v1", 32)).toString("base64url")],
        names: {session: "moat8_oauth_session", interaction: "moat8_oauth_interaction", resume: "moat8_oauth_resume"},
        long: {secure: !config.isDevelopment, httpOnly: true, sameSite: "lax", signed: true},
        short: {secure: !config.isDevelopment, httpOnly: true, sameSite: "lax", signed: true}},
      routes: {authorization: "/authorize", token: "/token", revocation: "/revoke", jwks: "/jwks"},
      responseTypes: ["code"], scopes: [], claims: {},
      clientAuthMethods: ["client_secret_basic"], allowOmittingSingleRegisteredRedirectUri: false,
      pkce: {required: () => true}, expiresWithSession: () => false,
      issueRefreshToken: () => true, rotateRefreshToken: true,
      revokeGrantPolicy: () => true,
      ttl: {AuthorizationCode: 300, AccessToken: 900, RefreshToken: 30 * 86400, Grant: 30 * 86400, Interaction: 600, Session: 3600},
      features: {
        requestObjects: {enabled: false}, pushedAuthorizationRequests: {enabled: false},
        claimsParameter: {enabled: false}, dPoP: {enabled: false}, encryption: {enabled: false},
        devInteractions: {enabled: false}, userinfo: {enabled: false},
        revocation: {enabled: true, allowedPolicy: (_ctx, client, token) => token.clientId === client.clientId},
        introspection: {enabled: false}, registration: {enabled: false}, registrationManagement: {enabled: false},
        clientCredentials: {enabled: false}, deviceFlow: {enabled: false}, rpInitiatedLogout: {enabled: false},
        resourceIndicators: {enabled: true, defaultResource: () => this.audience,
          useGrantedResource: () => true,
          getResourceServerInfo: (_ctx, resource) => {
            if (resource !== this.audience) throw new errors.InvalidTarget();
            return {scope: platformScopeSchema.options.join(" "), audience: this.audience, accessTokenTTL: 900, accessTokenFormat: "opaque"};
          }},
      },
      interactions: {policy, url: (_ctx, interaction) => `${OAUTH_BASE_PATH}/interactions/${interaction.uid}`},
      findAccount: async (_ctx, id) => {
        const [account] = await this.store.db.select({id: accounts.id}).from(accounts).where(eq(accounts.id, id));
        return account ? {accountId: account.id, claims: async () => ({sub: account.id})} : undefined;
      },
      renderError: (ctx, out) => {ctx.type = "application/json"; ctx.body = out;},
      enabledJWA: {clientAuthSigningAlgValues: [], idTokenSigningAlgValues: ["EdDSA"], userinfoSigningAlgValues: [], requestObjectSigningAlgValues: []},
    });
    provider.proxy = true;
    provider.on("server_error", (ctx, error) => reportHttpError(ctx.req, error, ctx.status >= 500 ? ctx.status : 500));
    // Public customization: the registry's digest is never a recoverable client secret.
    provider.Client.prototype.compareClientSecret = function (presented: string) {
      const expected = Buffer.from(this.clientSecret ?? "", "hex");
      const actual = Buffer.from(digest(presented), "hex");
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    };
    // Koa flushes only after this middleware resolves; commit and finally-writes are awaited here.
    provider.use(async (ctx, next) => {
      const rejectedIssuance = Symbol();
      try {
        const session = readAuthenticatedRequest(ctx.req)?.session ?? (ctx.path === "/authorize" ? await this.sessions.authenticate(ctx.req.headers.cookie) : undefined);
        await this.database.db.transaction(async db => {
          await providerTransaction.run({db, ...(session ? {accountId: session.accountId} : {})}, async () => {
            if (ctx.path === "/authorize") {
              if (ctx.req.headers.authorization) throw new errors.InvalidRequest("Use owner browser sign-in for consent");
              const q = new URLSearchParams(ctx.querystring);
              validateAuthorizationQuery(q);
              if (!config.sourceOperationsEnabled && q.get("scope")?.split(" ").includes("sources:execute")) throw new errors.InvalidScope("Source operations are unavailable", "scope");
              // Lock the application before the provider reads Session, matching interaction routes.
              const clientId = q.get("client_id");
              if (isUuid(clientId)) await db.select({id: platformApplications.id}).from(platformApplications).where(eq(platformApplications.id, clientId)).for("update");
            }
            // Resume cannot switch from a residual provider identity to the current owner.
            if (ctx.path.startsWith("/authorize/")) {
              const interaction = await provider.Interaction.find(ctx.path.split("/").at(-1)!);
              if (!session || !interaction || (interaction.result?.login && interaction.result.login.accountId !== session.accountId) || (interaction.session?.accountId && interaction.session.accountId !== session.accountId)) throw new errors.InvalidRequest("Owner session changed");
            }
            await next();
            if (ctx.path === "/token" && ctx.status === 200) {
              const {Grant: grant, RefreshToken: refresh} = ctx.oidc.entities;
              if (grant && refresh) {
                grant.exp = Math.max(grant.exp ?? 0, Math.floor(Date.now() / 1000) + refresh.remainingTTL);
                await grant.save();
              }
            }
            if (ctx.path === "/.well-known/openid-configuration" && ctx.status === 200) {
              const metadata = ctx.body as Record<string, unknown>;
              metadata.response_modes_supported = ["query"];
              metadata.scopes_supported = platformScopeSchema.options;
              metadata.revocation_endpoint_auth_methods_supported = ["client_secret_basic"];
              delete metadata.id_token_signing_alg_values_supported;
              delete metadata.claims_supported;
              delete metadata.subject_types_supported;
            }
            if (providerTransaction.getStore()?.failed) throw new Error("Provider persistence failed");
            // Failed issuance must not spend credentials; intentional replay revocation still commits.
            if (ctx.path === "/token" && ctx.status !== 200 && !providerTransaction.getStore()?.revoked) throw rejectedIssuance;
          });
        });
      } catch (error) {
        if (error === rejectedIssuance) return;
        // Protocol failures raised before next() still use OAuth bodies and cannot redirect unsafely.
        const protocol = error instanceof errors.OIDCProviderError;
        ctx.status = protocol ? error.statusCode : 500;
        if (ctx.status >= 500) reportHttpError(ctx.req, error, ctx.status);
        ctx.type = "application/json";
        ctx.body = protocol ? {error: error.error, error_description: error.error_description} : {error: "server_error", error_description: "Authorization service could not persist the request"};
        ctx.remove("Location"); ctx.remove("Set-Cookie"); ctx.set("Cache-Control", "no-store");
      }
    });
    this.instance = provider;
    return provider;
  }
  async protocol(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = (req as IncomingMessage & {ip?: string}).ip ?? req.socket.remoteAddress ?? "unknown";
    try {
      const verdict = await this.limiter.take(`oauth:caller:${ip}`, {limit: 120, windowMs: 60_000});
      if (!verdict.allowed) {
        res.statusCode = 429; res.setHeader("Retry-After", String(Math.max(1, Math.ceil(verdict.retryAfterMs/1000))));
        res.setHeader("Content-Type", "application/json"); res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify({error: "temporarily_unavailable", error_description: "Too many requests"})); return;
      }
    } catch (error) {reportHttpError(req, error, 503); res.statusCode = 503; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({error: "temporarily_unavailable"})); return;}
    const original = req.url;
    // Express already validated the ingress hop; Koa sees only that derived TLS verdict.
    const forwardedProto = req.headers["x-forwarded-proto"];
    const forwardedHost = req.headers["x-forwarded-host"];
    req.headers["x-forwarded-proto"] = (req as IncomingMessage & {secure?: boolean}).secure ? "https" : "http";
    req.headers["x-forwarded-host"] = new URL(this.config.config.publicOrigin!).host;
    req.url = req.url!.slice(OAUTH_BASE_PATH.length) || "/";
    try { await this.provider.callback()(req, res); }
    finally {
      req.url = original;
      if (forwardedProto === undefined) delete req.headers["x-forwarded-proto"]; else req.headers["x-forwarded-proto"] = forwardedProto;
      if (forwardedHost === undefined) delete req.headers["x-forwarded-host"]; else req.headers["x-forwarded-host"] = forwardedHost;
    }
  }
  private async pending(req: IncomingMessage, res: ServerResponse, landing = false) {
    const session = landing ? undefined : requireSessionRequest(req).session;
    let details;
    try { details = await this.provider.interactionDetails(req, res); }
    catch { throw new ApiError(400, "validation_failed", "Authorization interaction is missing or expired"); }
    if (details.uid !== (req as IncomingMessage & {params?: {uid?: string}}).params?.uid) throw new ApiError(400, "validation_failed", "Authorization interaction does not match this browser");
    const [state] = await this.store.db.select({accountId: oauthProviderState.accountId, vaultId: oauthProviderState.vaultId}).from(oauthProviderState).where(and(eq(oauthProviderState.model, "Interaction"), eq(oauthProviderState.idHash, digest(details.uid))));
    // Ownership is indexed by the adapter and also bound to the provider's browser cookie.
    if (!state || (session && ((state.accountId && state.accountId !== session.accountId) || (details.session?.accountId && details.session.accountId !== session.accountId)))) throw new ApiError(403, "forbidden", "Owner session changed; restart authorization");
    // A consent belongs to the Vault it was first read in; a tab on another Vault restarts it (not vault_switched).
    if (session && state.vaultId && state.vaultId !== session.vaultId) throw new ApiError(403, "forbidden", "Vault changed; restart authorization");
    const params = interactionParamsSchema.safeParse(details.params);
    if (!params.success) throw new ApiError(400, "validation_failed", "Invalid interaction");
    const [app] = await this.store.db.select().from(platformApplications).where(eq(platformApplications.id, params.data.client_id)).for("update");
    if (!app || app.disabledAt || !app.callbacks.includes(params.data.redirect_uri)) throw new ApiError(400, "validation_failed", "Application callback is no longer registered");
    return {details, app, session, scopes: params.data.scope};
  }
  async landing(req: IncomingMessage, res: ServerResponse) {
    await this.database.db.transaction(db => providerTransaction.run({db}, async () => { await this.pending(req, res, true); }));
  }
  async details(req: IncomingMessage, res: ServerResponse) {
    const {session} = requireSessionRequest(req);
    return this.database.db.transaction(db => providerTransaction.run({db, accountId: session.accountId}, async () => {
      const {app, scopes, details} = await this.pending(req, res);
      // Pin anonymous requests at their first owner read; another sign-in must restart consent.
      await db.update(oauthProviderState).set({accountId: session.accountId}).where(and(eq(oauthProviderState.model, "Interaction"), eq(oauthProviderState.idHash, digest(details.uid)), isNull(oauthProviderState.accountId)));
      await db.update(oauthProviderState).set({vaultId: session.vaultId}).where(and(eq(oauthProviderState.model, "Interaction"), eq(oauthProviderState.idHash, digest(details.uid)), isNull(oauthProviderState.vaultId)));
      const [vault] = await db.select({id: vaults.id, name: vaults.name}).from(vaults).where(eq(vaults.id, session.vaultId));
      const [elsewhere] = await db.select({vaultName: vaults.name}).from(applicationAuthorizations).innerJoin(vaults, eq(vaults.id, applicationAuthorizations.vaultId))
        .where(and(eq(applicationAuthorizations.accountId, session.accountId), eq(applicationAuthorizations.applicationId, app.id), isNull(applicationAuthorizations.revokedAt), ne(applicationAuthorizations.vaultId, session.vaultId)));
      return {application: {clientId: app.id, name: app.name}, scopes, vault: vault!, connectedElsewhere: elsewhere ?? null};
    }));
  }
  async decision(req: IncomingMessage, res: ServerResponse, approve: boolean) {
    const {session} = requireSessionRequest(req);
    return this.database.db.transaction(db => providerTransaction.run({db, accountId: session.accountId}, async () => {
      const {details, app, scopes} = await this.pending(req, res);
      await this.access.assertNotDeleting(session.accountId, db);
      let redirectTo: string;
      if (!approve) redirectTo = await this.provider.interactionResult(req, res, {error: "access_denied", error_description: "The owner denied access"}, {mergeWithLastSubmission: false});
      else {
        if (scopes.includes("sources:execute") && !this.config.config.sourceOperationsEnabled) throw new ApiError(503, "source_operations_unavailable", "Source operations are unavailable");
        let [episode] = await db.select().from(applicationAuthorizations).where(and(eq(applicationAuthorizations.accountId, session.accountId), eq(applicationAuthorizations.applicationId, app.id), isNull(applicationAuthorizations.revokedAt))).for("update");
        if (episode && episode.vaultId !== session.vaultId) throw new ApiError(409, "application_connected_elsewhere", "The application is already connected to another Vault");
        if (!episode) [episode] = await db.insert(applicationAuthorizations).values({id: newUuidV7(), accountId: session.accountId, vaultId: session.vaultId, applicationId: app.id, scopes}).returning();
        else await db.update(applicationAuthorizations).set({scopes: [...new Set([...episode.scopes, ...scopes])], updatedAt: new Date()}).where(eq(applicationAuthorizations.id, episode.id));
        providerTransaction.getStore()!.authorizationId = episode!.id;
        const grant = new this.provider.Grant({accountId: session.accountId, clientId: app.id});
        grant.addResourceScope(this.audience, scopes.join(" "));
        const grantId = await grant.save();
        redirectTo = await this.provider.interactionResult(req, res, {login: {accountId: session.accountId, ts: Math.floor(session.authenticatedAt.getTime()/1000)}, consent: {grantId}}, {mergeWithLastSubmission: false});
      }
      return {redirectTo};
    }));
  }
}
