import type { ConnectVia } from "@moat8/contract";
import type { CredentialKind } from "../connections/source-credential.js";

/**
 * **`AuthKind` — which reusable strategy a Source uses, plus its parameters, and never its own
 * flow**.
 *
 * The split is the reason a new Source cannot introduce a security hole:
 *
 * - **In the plugin**: the provider's *configuration only* — its authorization and token endpoints,
 *   its scopes, its quirks, and the hosts its API lives on.
 * - **Outside the plugin**: the flow itself. Authorization Code + PKCE, the server-side single-use
 *   `state` record and one shared `/api/oauth/callback` for every Source. A Source has no callback route
 *   of its own, so it cannot forget the checks; it also cannot choose Implicit or ROPC, because
 *   there is no code path that would run one.
 *
 * **The flow is built.** `modules/connections/oauth-flow.service.ts` reads the two declarations below, mints the `state` record and the PKCE pair, and answers the
 * one shared `/api/oauth/callback`; `credential-renewal.ts` reads `tokenEndpoint` and `oauthClient`.
 * A Source still declares no flow of its own and still cannot forget a check.
 *
 * And the reason each is here rather than elsewhere.
 *
 * - **`oauthClient`**  — *which* OAuth client authenticates the exchange. The
 *   client itself is **ours** and belongs in configuration (`GOOGLE_SOURCE_CLIENT_ID` /
 *   `_SECRET`); the *name* of which client a provider needs is provider configuration and belongs
 *   in the plugin. And it
 *   is what lets the renewal POST to Atlassian without a line of code that knows Atlassian exists.
 *   `GOOGLE_SOURCE_*` is keyed by **provider**,
 *   not by Source, so all three Google plugins name `google`.
 * - **`revocationEndpoint`, optional**. and Google's three plugins declare **none**.
 *   *"revoke
 *   that grant, delete that Credential, neighbours never notice"* is false for Google, whose
 *   revocation *"removes all OAuth 2.0 scopes previously granted to a project … for all clients
 *   registered under that project"*. so revoking on disconnect of Gmail would destroy Drive and
 *   Calendar in the same call.
 *
 * ## "Renewal is impossible" is a valid declaration, not a gap
 *
 * From `apiKey` the runtime derives the right behaviour. a revoked key
 * moves the Connection to `needs_reconnect` instead of being retried forever. The same is true of
 * `oauth2-access-only` (Notion) and `directConn` (PostgreSQL). A `session` token is *structurally
 * identical* to an OAuth refresh — short-lived derived from long-lived — and the runtime does not
 * care which it is; that is why `renewable` below branches on the declaration and
 * not on a protocol.
 *
 * The five kinds cover all ten v1 Sources without extension, and the set is **open**: a sixth is an
 * addition here plus a branch in `renewable`, not a redesign.
 */

/** Hosts a Source's API lives on. The HTTP transport refuses any destination not on this list. */
export interface HttpSourceHosts {
  readonly apiHosts: readonly string[];
}

/** Whose OAuth client a Source is authorized with — see {@link OauthClientDeclaration.oauthClient}. */
export type OauthClientSource = { readonly from: "config"; readonly key: string } | { readonly from: "connection" };

/**
 * What both OAuth members carry beyond their endpoints. Declared once so the two
 * cannot drift: a `oauth2-access-only` Source is still authorized by a client we configure and is
 * still disconnected by the same code path.
 */
export interface OauthClientDeclaration {
  /**
   * **Whose OAuth client authenticates against this provider**.
   *
   * - `{ from: "config", key }` — ours: `"google"` for all three Google Sources. Resolved by
   *   `modules/connections/oauth-clients.ts`, which is the only file that maps a key to a secret; a
   *   key with no configured client is a Source the catalog marks `available: false` rather than one
   *   that fails at the first *Connect*.
   * - `{ from: "connection" }` — the person's own, pasted at connect and sealed inside the
   *   Credential's document beside the tokens it was issued to. Experimental Sources only. Nothing
   *   to configure, so never `not_configured`; a reconnect pastes it again.
   */
  readonly oauthClient: OauthClientSource;
  readonly scheme?: "Bearer" | "Zoho-oauthtoken";
  readonly personSuppliedOrigin?: true;
  readonly originHostSuffix?: string;
  /** Trusted anchored hostname grammar, for hosted My Domain/sandbox tenants. */
  readonly originHostPattern?: string;
  readonly regionOrigins?: Readonly<Record<string, {
    readonly authorizationEndpoint: string;
    readonly tokenEndpoint: string;
    readonly apiOrigins: Readonly<Record<string, string>>;
    readonly callbackLocation: string;
    readonly accountsServer: string;
  }>>;
  readonly scopeSeparator?: " " | ",";
  readonly tokenResponseOriginField?: "instance_url" | "api_domain";
  /** Provider identity hints required on the first authorization, optional on refresh. */
  readonly requiredInitialTokenFields?: readonly string[];
  /**
   * Where a grant is revoked, **or absent** — and absent is a declaration, not an omission.
   * Google's plugins declare none; see the header.
   */
  readonly revocationEndpoint?: string;
  /**
   * **Where the user can remove the provider grant** when disconnect cannot revoke it. `POST /api/dashboard/connections/:id/disconnect` returns it as `provider_permissions_url`
   * beside `provider_grant_remains: true`.
   *
   * For all three Google Sources: `https://myaccount.google.com/permissions`. Not configuration —
   * it is Google's own URL, and a deployment cannot have a different one.
   *
   * **This is a declaration precisely so that adding a provider is zero edits to the runtime**. It was a constant in `connect.service.ts` plus an `isGoogleSource(plugin)` that
   * branched on the OAuth client key, which made Notion's equivalent URL an edit to the connect
   * service.
   *
   * **`null` means *"this provider has no such page"***  — Fathom
   * documents no page listing the apps a person has authorised. It reaches the wire as
   * `provider_permissions_url: null` and the confirmation says nothing it cannot back up. Left
   * **out**, the field is not that answer: it is the forgetting Drive once shipped, and
   * `test/auth-kind-declarations.test.ts` refuses an OAuth Source that declares neither this nor a
   * `revocationEndpoint`.
   */
  readonly permissionsUrl?: string | null;
  /**
   * **The provider's own authorize parameters, beyond the flow's**,
   * or absent for none. Set on the authorize URL as given, **before** the flow sets its own — so a
   * name in {@link RESERVED_AUTHORIZE_PARAMETERS} could never take effect, and
   * `test/auth-kind-declarations.test.ts` refuses a declaration that names one.
   *
   * The three Google Sources declare `access_type=offline` and `prompt=consent select_account`; Atlassian will need `audience`. They used to be hard-coded into the flow for
   * every provider, which is a Google-ism in generic code waiting for the provider that reads
   * `prompt` differently.
   */
  readonly extraAuthorizeParameters?: Readonly<Record<string, string>>;
  /**
   * **How the token endpoint wants the client authenticated**, or absent for `"body"`. Every Source shipped so far. puts `client_id` and `client_secret` in the POST body; Notion's token
   * endpoint wants them as `Authorization. Basic base64(id:secret)` instead, with **neither** form
   * field. `connections/oauth-token-endpoint.ts` reads it on both the code exchange and the renewal.
   */
  readonly tokenEndpointClientAuth?: "body" | "basic";
}

/**
 * **The authorize parameters the shared flow sets itself, and a plugin therefore may not declare**. `oauth-flow.service.ts` types its own parameters against this
 * list, so the flow cannot start setting one the list does not reserve.
 */
export const RESERVED_AUTHORIZE_PARAMETERS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
] as const;

export type ReservedAuthorizeParameter = (typeof RESERVED_AUTHORIZE_PARAMETERS)[number];

/**
 * **Where an `apiKey` travels: one header, or one query parameter — never both**. Every Source before IBKR sends a header (`Authorization` + `Bearer`, or a header
 * of its own); IBKR's Flex Web Service takes its token only as the `t` query parameter. The signer
 * (`tokenAuthorizer`) writes it, so the plugin never holds the key and every caller addresses the
 * tokenless URL, as `telegramPairing`'s path does.
 */
export type ApiKeyPlacement =
  | {
      readonly encoding?: { readonly kind: "basic-key"; readonly password: "X" };
      /** Which header carries it, and the scheme prefix if any (`Authorization` + `Bearer`). */
      readonly header: string;
      readonly scheme?: string;
      readonly queryParameter?: never;
    }
  | {
      /** The query parameter that carries it (`t`); the request's other parameters stay as addressed. */
      readonly queryParameter: string;
      readonly encoding?: never;
      readonly header?: never;
      readonly scheme?: never;
    };

export type AuthKind =
  | ({
      readonly kind: "oauth2-refresh";
      readonly authorizationEndpoint: string;
      readonly tokenEndpoint: string;
      readonly scopes: readonly string[];
      /**
       * The provider's token response lists only the scopes of this resource, may spell them as
       * `<scopeResource><scope>`, in any letter case, and never echoes the identity-only scopes
       * (`openid`, `email`, `profile`, `offline_access`) — Microsoft's documented shape. The refresh
       * token, which the callback already requires for this kind, is what proves `offline_access`.
       * An absolute `https:` URL ending in `/`; see {@link missingGrantedScopes}.
       */
      readonly scopeResource?: string;
    } & OauthClientDeclaration &
      HttpSourceHosts)
  | ({
      readonly kind: "oauth2-access-only";
      readonly authorizationEndpoint: string;
      /**
       * ⚠ **This field arrived with the first Source to declare this kind**. which is exactly what `oauthFlowOf` below said would happen. the member was written for
       * Notion and left unconnectable, *"adding the field is that Source's ticket, not this one's"*.
       * It is required rather than optional: an Authorization Code exchange has nowhere to POST
       * without one, and an optional endpoint would make *"forgot"* and *"this provider has none"*
       * the same diff for a kind where the second is not a thing that exists.
       */
      readonly tokenEndpoint: string;
      readonly scopes: readonly string[];
    } & OauthClientDeclaration &
      HttpSourceHosts)
  | ({
      readonly kind: "apiKey";
      readonly originHostSuffix?: string;
      readonly originHostPattern?: string;
      /**
       * **The person supplies the instance's origin**  — a
       * self-hosted Source with no fixed host. It is validated and sealed beside the key at connect,
       * and the Runtime builds the transport from the sealed origin. Such a Source declares empty
       * `apiHosts` and exactly one `$connection` budget; the registry refuses anything else.
       */
      readonly personSuppliedOrigin?: true;
    } & ApiKeyPlacement &
      HttpSourceHosts)
  | ({
      readonly kind: "session";
      /**
       * **Where a long-lived client is exchanged for a short-lived token. A path on the sealed origin when
       * `personSuppliedOrigin`, an absolute https URL otherwise.
       */
      readonly loginEndpoint: string;
      /** Which header carries the minted token, and the scheme prefix if any — as `apiKey` declares it. */
      readonly header: string;
      readonly scheme?: string;
      /** The person supplies the origin, sealed beside the client — as `apiKey`'s twenty-fifth amendment. */
      readonly personSuppliedOrigin?: true;
      /**
       * The only hosts that origin may name: one label and this suffix (`.myshopify.com`). Only with
       * `personSuppliedOrigin`; absent, any public HTTPS origin is admitted.
       */
      readonly originHostSuffix?: string;
      /**
       * Where the person removes the client at the provider, `null` for no such page — as
       * `OauthClientDeclaration.permissionsUrl`. A disconnect deletes our copy and nothing at the provider.
       */
      readonly permissionsUrl?: string | null;
    } & HttpSourceHosts)
  | {
      readonly kind: "directConn";
      /** A SQL Source reaches a database, not a URL; there is no host allowlist to declare here. */
      readonly driver: "postgres";
    }
  | ({
      readonly kind: "telegramPairing";
      /**
       * Where the person manages the bot themselves — @BotFather — **or absent**. The same answer `OauthClientDeclaration.permissionsUrl` gives for an OAuth
       * provider, and read by the same `permissionsUrlOf`: we revoke nothing at disconnect, so the
       * confirmation names where *they* can.
       */
      readonly permissionsUrl?: string;
    } & HttpSourceHosts);

/** The declared kind is the credential's kind; one vocabulary, so a row and a plugin cannot disagree. */
export type AuthKindName = AuthKind["kind"];

// A compile-time assertion that the two vocabularies are the same list. If `CredentialKind` gains a
// member and `AuthKind` does not, this line stops compiling — which is cheaper than discovering it
// when a row's `kind` fails to match anything the runtime knows.
type _AuthKindsAreCredentialKinds = AuthKindName extends CredentialKind ? true : never;
type _CredentialKindsAreAuthKinds = CredentialKind extends AuthKindName ? true : never;
const _vocabulariesAgree: [_AuthKindsAreCredentialKinds, _CredentialKindsAreAuthKinds] = [true, true];
void _vocabulariesAgree;

/**
 * **Can a credential of this kind be renewed without the user?**
 *
 * The runtime's `credentialStale` reaction reads this and nothing else: `true` means renew and
 * retry; `false` means the Connection is broken now, because retrying a key that cannot be renewed
 * is a loop that ends in a rate limit rather than in a repair.
 */
export function isRenewable(authKind: AuthKind): boolean {
  return authKind.kind === "oauth2-refresh" || authKind.kind === "session";
}

/** The hosts a Source may reach, or `[]` for a Source that speaks no HTTP. */
export function apiHostsOf(authKind: AuthKind): readonly string[] {
  return authKind.kind === "directConn" ? [] : authKind.apiHosts;
}

/** Whether the person supplies this Source's origin — see `personSuppliedOrigin` on `apiKey` and `session`. */
export function suppliesOrigin(authKind: AuthKind): boolean {
  return authKind.kind !== "directConn" && authKind.kind !== "telegramPairing" && authKind.personSuppliedOrigin === true;
}

/** A sealed API origin is required for tenant and finite-region OAuth, and existing native origins. */
export function bindsHttpOrigin(authKind: AuthKind): boolean {
  return suppliesOrigin(authKind) || ((authKind.kind === "oauth2-refresh" || authKind.kind === "oauth2-access-only") && authKind.regionOrigins !== undefined);
}

/** A suffix restriction for a person-supplied session origin, when the declaration has one. */
export function originHostSuffixOf(authKind: AuthKind): string | undefined {
  return suppliesOrigin(authKind) && "originHostSuffix" in authKind ? authKind.originHostSuffix : undefined;
}

/** The client-credentials endpoint, resolved only against the origin sealed with the Credential. */
export function sessionLoginUrl(authKind: Extract<AuthKind, { readonly kind: "session" }>, origin: string | undefined): string {
  if (authKind.personSuppliedOrigin) {
    const url = origin === undefined ? undefined : new URL(authKind.loginEndpoint, origin);
    if (url === undefined || url.origin !== new URL(origin!).origin) {
      throw new Error("a session login endpoint on a person-supplied origin needs a sealed origin and a path on it");
    }
    return url.href;
  }
  return authKind.loginEndpoint;
}

/**
 * **Everything the one shared OAuth flow needs from a plugin, or `undefined` for a Source that has
 * no flow**.
 *
 * A single reader, so `POST /api/dashboard/connections` and `/api/oauth/callback` cannot disagree
 * about which Sources are connectable through a browser. Returning `undefined` rather than throwing is what lets
 * `GET /api/dashboard/catalog` describe an `apiKey` Source without the catalog learning the flow's rules.
 *
 * ⚠ **`oauth2-access-only` used to be unconnectable here, and this paragraph said whose job it was
 * to change that: *"adding the field is that Source's ticket, not this one's"*.** That Source is
 * `linear`, so the member now declares a `tokenEndpoint` and this function answers for
 * both OAuth kinds. Nothing else moved: the flow is one flow, and the one place the two kinds differ
 * is `oauth-flow.service.ts`'s refusal of a grant with no refresh token, which is guarded on
 * `oauth2-refresh` and says in its own comment why it applies to nothing else.
 *
 * ⚠ What the caller must **not** read into a returned flow: that the credential can be renewed. That
 * question is `isRenewable`'s, and it answers `false` for this kind — an access-only token that
 * stops working is a Connection that needs the user, which is the honest end of it.
 */
export function oauthFlowOf(authKind: AuthKind):
  | {
      readonly authorizationEndpoint: string;
      readonly tokenEndpoint: string;
      readonly scopes: readonly string[];
      readonly oauthClient: OauthClientSource;
      readonly revocationEndpoint: string | undefined;
      readonly extraAuthorizeParameters: Readonly<Record<string, string>>;
      readonly tokenEndpointClientAuth: "body" | "basic";
    }
  | undefined {
  if (authKind.kind !== "oauth2-refresh" && authKind.kind !== "oauth2-access-only") return undefined;
  return {
    authorizationEndpoint: authKind.authorizationEndpoint,
    tokenEndpoint: authKind.tokenEndpoint,
    scopes: authKind.scopes,
    oauthClient: authKind.oauthClient,
    revocationEndpoint: authKind.revocationEndpoint,
    extraAuthorizeParameters: extraAuthorizeParametersOf(authKind),
    tokenEndpointClientAuth: tokenEndpointClientAuthOf(authKind),
  };
}

/**
 * **The provider's extra authorize parameters, or `{}`**  — `{}` for
 * a Source that declares none and for one with no OAuth flow at all. Read on both OAuth members,
 * because the field sits on the declaration they share.
 */
export function extraAuthorizeParametersOf(authKind: AuthKind): Readonly<Record<string, string>> {
  return authKind.kind === "oauth2-refresh" || authKind.kind === "oauth2-access-only"
    ? (authKind.extraAuthorizeParameters ?? {})
    : {};
}

/**
 * **How the token endpoint wants the client authenticated, or `"body"` for a Source that declares
 * none**. `"body"` for a Source with no OAuth flow at all too — read
 * on both OAuth members, because the field sits on the declaration they share, the same shape
 * {@link extraAuthorizeParametersOf} takes.
 */
export function tokenEndpointClientAuthOf(authKind: AuthKind): "body" | "basic" {
  return authKind.kind === "oauth2-refresh" || authKind.kind === "oauth2-access-only"
    ? (authKind.tokenEndpointClientAuth ?? "body")
    : "body";
}

/**
 * **Whether the connect request must carry the person's own OAuth client**  — `true` exactly for an OAuth Source declaring `oauthClient: { from: "connection" }`.
 */
export function needsOwnOauthClient(authKind: AuthKind): boolean {
  return oauthFlowOf(authKind)?.oauthClient.from === "connection";
}

/**
 * **How a Source is connected — the one reader that decides whether a connect button exists**.
 *
 * `oauth2-refresh` and `oauth2-access-only` → `oauth_redirect`, because those are the flows
 * `oauthFlowOf` above answers for — one flow, and the second kind joined it with `linear`. `apiKey` → `pasted_token`: the person brings a credential
 * they already hold, and no redirect happens at all. `telegramPairing` → `pasted_token` too: the person pastes their bot's token, and
 * the pairing that follows happens on the Connection's own page, after the connect — so the connect
 * **is** a paste and no third member is needed. **Everything else → `undefined`**, which means
 * *this build has written no creation path for this Source* and reaches the catalog as
 * `unavailable_reason: "not_connectable"`.
 *
 * ⚠ **The `undefined`s are a live defect this closes, not a hypothetical.** `catalogEntryOf`
 * used to decide `available` from `oauthFlowOf` plus a configured client alone, so a Source with no
 * flow *skipped the check* and was advertised `available: true` — a *Connect* button that answers
 * `500`. That was the Fixture, and it is `session` and `directConn` still. `oauth2-access-only` was
 * the third until `linear` gave it a `tokenEndpoint` and `oauthFlowOf` began answering for it; the
 * two readers are kept in step here, because a flow that exists behind a catalog row saying
 * *not connectable* is the same defect turned the other way round.
 *
 * ⚠ **It exists so that the SPA does not branch on the AuthKind name.** `auth_kind` is this file's
 * vocabulary. putting it in `apps/web` would make adding a Source an edit there. A closed three-member answer derived here keeps the vocabulary here.
 */
export function connectVia(authKind: AuthKind): ConnectPath | undefined {
  if (authKind.kind === "oauth2-refresh" || authKind.kind === "oauth2-access-only") return "oauth_redirect";
  if (authKind.kind === "apiKey" || authKind.kind === "session" || authKind.kind === "telegramPairing") return "pasted_token";
  // The third path: the person fills in a database login and
  // the server reaches the database itself. `directConn` leaves the `not_connectable` list here.
  if (authKind.kind === "directConn") return "direct_connection";
  return undefined;
}

/** The creation paths this build has written — the contract's `connect_via`, one vocabulary. */
export type ConnectPath = ConnectVia;

/**
 * **Where a grant is revoked, or `undefined` — and `undefined` means we call nothing**.
 *
 * Read by disconnect, which deletes the Credential either way. A Source that answers
 * `undefined` leaves its grant live at the provider, and the disconnect response says so
 * (`provider_grant_remains`).
 */
export function revocationEndpointOf(authKind: AuthKind): string | undefined {
  return authKind.kind === "oauth2-refresh" || authKind.kind === "oauth2-access-only"
    ? authKind.revocationEndpoint
    : undefined;
}

/**
 * **Where the user removes this grant themselves, `null` for *"this provider has no such page"*, or
 * `undefined` for *"nothing was declared"***.
 *
 * The companion of `revocationEndpointOf`, read by disconnect and returned as
 * `provider_permissions_url` — where `null` and `undefined` both answer `null`. They stay apart here
 * because the declarations test needs to tell an answer from a forgotten field. The two OAuth
 * members can carry one, and so can `telegramPairing` — a bot is managed in @BotFather. An `apiKey` or `directConn` Source has no grant at a provider to
 * manage, and a page that said otherwise would be a lie the confirmation screen repeated.
 */
export function permissionsUrlOf(authKind: AuthKind): string | null | undefined {
  return authKind.kind === "oauth2-refresh" ||
    authKind.kind === "oauth2-access-only" ||
    authKind.kind === "telegramPairing" ||
    authKind.kind === "session"
    ? authKind.permissionsUrl
    : undefined;
}

/**
 * The scopes this strategy declares, or `[]` for a strategy that declares none.
 *
 * Only the two OAuth kinds carry a `scopes` list; an API key, a `session` login, a DSN and a
 * Telegram pairing have no scope vocabulary at all — what they grant is whatever the secret happens
 * to be allowed to do, which is a fact about somebody else's console and not something this plugin
 * declared. `[]` is therefore *"nothing is declared"*, and `isReadOnlyGrant` reads it that way.
 */
export function declaredScopesOf(authKind: AuthKind): readonly string[] {
  return authKind.kind === "oauth2-refresh" || authKind.kind === "oauth2-access-only" ? authKind.scopes : [];
}

/**
 * **"We can only read your data", derived from the declaration that makes it true**.
 *
 * Because a string somebody typed keeps saying what it says
 * after the fact underneath it changes. The consent step and the Account screen both claim
 * read-only, so both derive the claim here from the scopes in use. A separate boolean
 * could contradict those scopes and mark a write grant read-only.
 *
 * ## It fails closed, and the closed answer is the honest one
 *
 * A Source is read-only only when it **declares** scopes and **every** one of them is recognisable
 * as read-only under the closed vocabulary below. Two consequences follow, and both are correct
 * rather than tolerated:
 *
 * - a Source that declares no scopes (`apiKey`, `session`, `directConn`, `telegramPairing`) is
 *   **not** read-only here, whatever its key can actually do — we hold no declaration, so we may not
 *   make the promise. "a Source whose scopes are not read-only
 *   gets the honest sentence instead";
 * - a scope string the vocabulary does not recognise makes the whole Source not read-only.
 *
 * ## The vocabulary, and why it is matched on the last path segment
 *
 * Providers spell a scope either as a bare token (`read:jira-work`) or as a URL whose last segment
 * is the token (`https://www.googleapis.com/auth/gmail.readonly`). Comparing whole strings would
 * need one entry per provider per scope — a list that decays the moment somebody adds a Source —
 * so the segment is what is matched, and the shapes below are the conventions rather than the
 * instances. A provider that invents a sixth spelling adds a rule here, in one place, with a test.
 */
const IDENTITY_ONLY_SCOPES: ReadonlySet<string> = new Set([
  // OIDC's own three. They read who the person is and reach no content of any kind, so a Source
  // that asks for them plus a `.readonly` is still read-only [OpenID Connect Core §5.4].
  "openid",
  "email",
  "profile",
  // Google spells the last two this way when they arrive as full URLs.
  "userinfo.email",
  "userinfo.profile",
  // OIDC's request for a refresh token, which Atlassian requires for one. It
  // extends how long the grant lasts, not what it reaches.
  "offline_access",
]);

const OIDC_IDENTITY_SCOPES: ReadonlySet<string> = new Set(["openid", "email", "profile", "offline_access"]);

/**
 * The requested scopes the grant does not cover. Without `scopeResource` the rule is exact; with it,
 * a scope is covered when it is one of the four OIDC names, or when a granted scope equals it after
 * both are lower-cased and a leading `scopeResource` is dropped. No last-segment matching: another
 * resource's `Mail.Read` covers nothing.
 */
export function missingGrantedScopes(
  authKind: AuthKind,
  requested: readonly string[],
  granted: readonly string[],
): readonly string[] {
  const resource = authKind.kind === "oauth2-refresh" ? authKind.scopeResource : undefined;
  if (resource === undefined) return requested.filter((one) => !granted.includes(one));
  const prefix = resource.toLowerCase();
  const bare = (scope: string): string => {
    const lower = scope.toLowerCase();
    return lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
  };
  const grantedBare = new Set(granted.map(bare));
  return requested.filter((one) => !OIDC_IDENTITY_SCOPES.has(one.toLowerCase()) && !grantedBare.has(bare(one)));
}

/** `https://www.googleapis.com/auth/gmail.readonly` → `gmail.readonly`; `read:jira-work` → itself. */
function scopeToken(scope: string): string {
  const trimmed = scope.trim();
  const lastSlash = trimmed.lastIndexOf("/");
  return (lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1)).toLowerCase();
}

function isReadOnlyScope(scope: string): boolean {
  const token = scopeToken(scope);
  if (token === "") return false;
  if (IDENTITY_ONLY_SCOPES.has(token)) return true;
  // Google and Microsoft: `drive.readonly`, `Files.Read`, `ChannelMessage.Read.All`, `Team.ReadBasic.All`.
  // Atlassian and Notion: `read:jira-work`,
  // `jira-work:read`. GitHub's bare `read`. GitLab's two exact read scopes, never a `read_` prefix.
  return (
    token.endsWith(".readonly") ||
    token.endsWith(".read") ||
    token.endsWith(".read.all") ||
    token.endsWith(".readbasic.all") ||
    token.endsWith(":read") ||
    token.startsWith("read:") ||
    token === "read" ||
    token === "read_api" ||
    token === "read_user"
  );
}

export function isReadOnlyGrant(authKind: AuthKind): boolean {
  const scopes = declaredScopesOf(authKind);
  // `[].every(...)` is `true`, which would render the promise for a Source that declared nothing.
  return scopes.length > 0 && scopes.every(isReadOnlyScope);
}
