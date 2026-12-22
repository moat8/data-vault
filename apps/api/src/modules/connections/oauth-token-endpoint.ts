import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { type RateLimiter } from "../../platform/http/rate-limit.js";
import { type OutboundAddressGuard } from "../../platform/net/outbound-address-guard.js";
import type { TokenResponseFields } from "../ingestion/source-plugin.js";
import { FetchHttpTransport, HttpResponseError } from "../ingestion/transport.js";
import type { OauthClientPair } from "./oauth-clients.js";

/** The shared OAuth token POST: custody callers only, exact declared destination, pinned public
 * DNS, no redirects, ten-second deadline and 1 MiB decoded response. No provider error bodies or
 * unrecognized error codes are carried out: a provider can reflect credentials in any encoding. */

/** What a token endpoint answers on success: the four fields we act on, and the rest as given. */
export interface TokenResponse {
  readonly accessToken: string;
  /**
   * Present on an authorization-code exchange (Google's, only with the `access_type=offline&prompt=consent`
   * its plugins declare), and on a renewal **only when the provider rotates** — Google does not,
   * Atlassian does.
   */
  readonly refreshToken: string | undefined;
  readonly expiresAt: Date | undefined;
  /**
   * **The granted scopes, and they are authoritative**. Granular consent means the
   * request is not the grant. Space-delimited on the wire.
   *
   * **`undefined` when the response carried no `scope` field at all**. A field that is present is parsed as given — `""`
   * is `[]`, a grant of nothing, and not the same answer as silence.
   */
  readonly grantedScopes: readonly string[] | undefined;
  /**
   * **Every other field of the body, untouched**. The OAuth callback
   * hands it to the `providerAccount` slot, because a provider with no `/me` names the caller only
   * here (Fathom's `user_id`). Renewal ignores it. `{}` when the body carried only the four above.
   */
  readonly otherFields: TokenResponseFields;
}

/** The four fields read into `TokenResponse`'s own members; everything else is `otherFields`. */
const STANDARD_FIELDS: ReadonlySet<string> = new Set(["access_token", "refresh_token", "expires_in", "scope"]);

/**
 * A refusal *by the provider*, carrying its status and its own `error` code.
 *
 * `invalid_grant` is what a revoked grant, a 7-day `Testing` expiry, and the 100-refresh-token
 * eviction all arrive as. To the connect flow every refusal is a
 * `provider_error`; the renewal reads the status and the code, and only `invalid_grant` ends a
 * Connection.
 */
export class TokenEndpointRefused extends Error {
  readonly status: number;
  /** The provider's own `error` field, or `undefined` when the body was not the documented shape. */
  readonly providerError: string | undefined;
  /** Provider-authored error bodies are always discarded to prevent reflected secrets. */
  readonly body = undefined;

  constructor(status: number, providerError: string | undefined) {
    super(`the token endpoint refused the request (status ${status}${providerError ? `, ${providerError}` : ""})`);
    this.name = "TokenEndpointRefused";
    this.status = status;
    this.providerError = providerError;
  }

  /** *The user must be in a browser.*  Never a retry — see `credential-renewal.ts`. */
  get isInvalidGrant(): boolean {
    return this.providerError === "invalid_grant";
  }
}

/**
 * The provider could not be reached, or answered a 5xx.
 *
 * *"5xx, timeouts and
 * transport failures are retryable and must not touch the Connection's state. Classifying a Google
 * outage as `needs_reconnect` would ask every user to reconnect because Google had a bad ten
 * minutes."* That sentence is only enforceable if the two are different types.
 */
export class TokenEndpointUnavailable extends Error {
  constructor(reason: string) {
    super(`the token endpoint could not be reached: ${reason}`);
    this.name = "TokenEndpointUnavailable";
  }
}

// A successful response may already have spent the old refresh token before its other fields are
// refused. Keep that replacement out of error properties/logs while allowing renewal to seal it.
const retainedRefreshTokens = new WeakMap<Error, string>();
export function retainedRefreshTokenOf(error: unknown): string | undefined {
  return error instanceof Error ? retainedRefreshTokens.get(error) : undefined;
}

const TOKEN_REQUEST_TIMEOUT_MS = 10_000;
export const OAUTH_TOKEN_LIMITER = Symbol("OAUTH_TOKEN_LIMITER");

/** Independent of API read quotas and Connection IDs; Redis-backed in production. */
export async function admitOauthTokenRequest(input: {
  readonly limiter: RateLimiter;
  readonly owner: string;
  readonly tokenEndpoint: string;
  readonly phase: "flow-start" | "token-post";
}): Promise<void> {
  let origin: string;
  try { origin = new URL(input.tokenEndpoint).origin; }
  catch { throw new TokenEndpointUnavailable("invalid destination"); }
  const owner = createHash("sha256").update(input.owner).digest("hex");
  const destination = createHash("sha256").update(origin).digest("hex");
  try {
    for (const [key, limit] of [[`oauth:${input.phase}:owner:${owner}`, 60],
      [`oauth:${input.phase}:origin:${owner}:${destination}`, 20]] as const) {
      const verdict = await input.limiter.take(key, { limit, windowMs: 60_000 });
      if (!verdict.allowed) throw new TokenEndpointUnavailable("admission refused");
    }
  } catch { throw new TokenEndpointUnavailable("admission refused"); }
}

/**
 * **How the token endpoint wants the client authenticated**, or absent
 * for `"body"`. `"basic"` sends `Authorization: Basic base64(id:secret)` and neither form field.
 */
export type TokenEndpointClientAuth = "body" | "basic";

/** Exchanges an authorization code, presenting the PKCE verifier. */
export async function exchangeAuthorizationCode(input: {
  readonly tokenEndpoint: string;
  readonly client: OauthClientPair;
  readonly guard: OutboundAddressGuard;
  readonly code: string;
  readonly codeVerifier: string;
  /** Built from `PUBLIC_ORIGIN` and **never from request input**, at both ends of the flow [§3.2.2]. */
  readonly redirectUri: string;
  readonly clientAuth?: TokenEndpointClientAuth;
}): Promise<TokenResponse> {
  return post(
    input.tokenEndpoint,
    input.guard,
    input.client,
    input.clientAuth,
    {
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
    },
  );
}

/** Renews an access token from a stored refresh token. */
export async function refreshAccessToken(input: {
  readonly tokenEndpoint: string;
  readonly signal?: AbortSignal;
  readonly admit?: () => Promise<void>;
  readonly client: OauthClientPair;
  readonly guard: OutboundAddressGuard;
  readonly refreshToken: string;
  readonly clientAuth?: TokenEndpointClientAuth;
}): Promise<TokenResponse> {
  return post(
    input.tokenEndpoint,
    input.guard,
    input.client,
    input.clientAuth,
    {
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
    },
    input.signal,
    input.admit,
  );
}

/** The only ones a `session` exchange reads out of a response. */
const RFC_6749_ERRORS: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
]);

/**
 * Exchanges a client id and secret for a short-lived access token, for a `session`
 * Source — **through the guarded transport**, never a bare `fetch`: it reaches the
 * endpoint's own origin and nowhere else, the name is resolved and pinned by the outbound guard, and
 * a redirect is a refusal, so the secret in the body cannot be carried to another host.
 */
export async function clientCredentialsToken(input: {
  readonly tokenEndpoint: string;
  readonly client: OauthClientPair;
  readonly guard: OutboundAddressGuard;
}): Promise<TokenResponse> {
  return post(input.tokenEndpoint, input.guard, input.client, undefined, { grant_type: "client_credentials" });
}

/**
 * The shared POST. `form` never carries the client — `"basic"` presents it as an `Authorization`
 * header, and the default appends it to `form` last, so the default's byte-for-byte wire shape is
 * unchanged from before this function took `client` and `clientAuth` apart from the form fields.
 */
async function post(
  endpoint: string,
  guard: OutboundAddressGuard,
  client: OauthClientPair,
  clientAuth: TokenEndpointClientAuth | undefined,
  form: Record<string, string>,
  parentSignal?: AbortSignal,
  admit?: () => Promise<void>,
): Promise<TokenResponse> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  const requestForm = { ...form };
  if (clientAuth === "basic") {
    headers.authorization = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`;
  } else {
    requestForm.client_id = client.clientId;
    requestForm.client_secret = client.clientSecret;
  }

  let status: number;
  let text: string;
  try {
    const url = new URL(endpoint);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    // HTTP is only available to explicit operator-admitted fake endpoints, never customer input.
    if (url.username || url.password || url.hash ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && guard.admits(hostname)))) {
      throw new Error("invalid token endpoint");
    }
    if (isIP(hostname) && guard.judge(hostname) === "refused") throw new Error("invalid token destination");
    const lifetime = new AbortController();
    const signal = parentSignal ? AbortSignal.any([parentSignal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    const transport = new FetchHttpTransport({
      ...(admit ? {admit} : {}),
      allowedHosts: [url.host],
      allowedOrigin: url.origin,
      validateLiteralAddress: true,
      admitsAddress: (address) => guard.admits(address),
      resolveImpl: async (name) => {
        const checked = await guard.resolve(name, signal);
        return [{ address: checked.address, family: checked.family }];
      },
      authorize: (request) => request,
      defaultTimeoutMs: TOKEN_REQUEST_TIMEOUT_MS,
      maxResponseBytes: 1024 * 1024,
    });
    // The same deadline also cancels the public resolver. Ending this one-shot session releases
    // the transport's pooled sockets on success/refusal as well as on timeout.
    const timer = setTimeout(() => lifetime.abort(), TOKEN_REQUEST_TIMEOUT_MS);
    try {
      const response = await transport.send({ method: "POST", url: endpoint, headers,
        body: new URLSearchParams(requestForm).toString(), signal });
      status = response.status;
      text = response.text();
    } catch (cause) {
      if (!(cause instanceof HttpResponseError)) throw cause;
      status = cause.response.status;
      text = cause.response.text();
    } finally {
      clearTimeout(timer);
      lifetime.abort();
    }
  } catch (cause) {
    throw new TokenEndpointUnavailable("transport failed");
  }
  if (status === 429) throw new TokenEndpointRefused(status, undefined);

  let body: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : undefined;
  } catch {
    body = undefined;
  }

  const ok = status >= 200 && status < 300;
  if (!ok) {
    const providerError = typeof body?.error === "string" && RFC_6749_ERRORS.has(body.error) ? body.error : undefined;
    if (status >= 500) throw new TokenEndpointUnavailable(`status ${status}`);
    throw new TokenEndpointRefused(status, providerError);
  }

  const refreshToken = typeof body?.refresh_token === "string" && body.refresh_token !== "" ? body.refresh_token : undefined;
  const invalidResponse = (reason: string): TokenEndpointUnavailable => {
    const error = new TokenEndpointUnavailable(reason);
    if (refreshToken) retainedRefreshTokens.set(error, refreshToken);
    return error;
  };
  const accessToken = body?.access_token;
  if (typeof accessToken !== "string" || accessToken === "") {
    // A 200 with no token is not a refusal we can classify — it is a provider we do not understand.
    throw invalidResponse("the response carried no access_token");
  }

  const expiresIn = body?.expires_in;
  if (expiresIn !== undefined && (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0 ||
      !Number.isFinite(new Date(Date.now() + expiresIn * 1000).getTime()))) {
    throw invalidResponse("invalid expires_in");
  }
  if (body && "scope" in body && typeof body.scope !== "string") {
    throw invalidResponse("invalid scope");
  }
  // Absent means granted as requested; a present empty scope grants nothing.
  const scope = body === undefined || !("scope" in body) ? undefined : typeof body.scope === "string" ? body.scope : "";

  return {
    accessToken,
    refreshToken,
    expiresAt: expiresIn === undefined ? undefined : new Date(Date.now() + expiresIn * 1000),
    // Split on any run of whitespace: RFC 6749 says space-delimited, and a provider that sends two
    // is not a provider we should refuse a grant over.
    grantedScopes: scope === undefined ? undefined : scope.split(/\s+/).filter((one) => one !== ""),
    // `body` is an object here: `access_token` was read off it above. `fromEntries` defines own
    // properties, so a `__proto__` key in the provider's JSON stays a key and sets no prototype.
    otherFields: Object.fromEntries(Object.entries(body ?? {}).filter(([key]) => !STANDARD_FIELDS.has(key))),
  };
}
