import { createHash, randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { type JWTPayload, createRemoteJWKSet, jwtVerify } from "jose";
import { AUTH_BASE_PATH } from "@moat8/contract";
import { ConfigService } from "../../platform/config/config.service.js";
import { type OidcEndpoints, resolveEndpoints } from "./google-oidc.endpoints.js";

/**
 * Google OIDC — Authorization Code + **PKCE S256**, and an `id_token` whose signature is verified
 * against Google's JWKS.
 *
 * ## Why the signature is verified, when the prototype's argument for not bothering was not silly
 *
 * The prototype decodes the payload segment and checks `iss`, `aud`, `exp` and `email_verified`
 * without verifying the signature, reasoning that TLS plus a client-authenticated code exchange
 * already establishes that the token came from Google. §6 rests a **security control**. on the `auth_time`
 * claim in this same token, and resting a control on an unverified claim to save a library call is
 * a bad trade. This class is where that decision is honoured, so no other layer has to.
 */

const SCOPE = "openid email profile";
/** PKCE verifier entropy. 32 bytes → 43 base64url characters, inside RFC 7636's 43–128. */
const CODE_VERIFIER_BYTES = 32;
const STATE_BYTES = 32;
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcError";
  }
}

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
}

/** The claims this codebase reads. Everything else Google sends is ignored, not stored. */
export interface VerifiedIdentity {
  /** Google's stable subject id — **the** identity. Never the email, which a user can change. */
  readonly googleSub: string;
  readonly email: string;
  /**
   * The moment Google authenticated the person, when Google chose to send it. Unused by this
   * ticket and verified anyway.
   */
  readonly authTimeSeconds: number | undefined;
}

function base64UrlSha256(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

@Injectable()
export class GoogleOidcService {
  readonly #config: ConfigService;
  #jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

  constructor(config: ConfigService) {
    this.#config = config;
  }

  get endpoints(): OidcEndpoints {
    const { isDevelopment, googleOidcIssuerUrl } = this.#config.config;
    return resolveEndpoints({ isDevelopment, issuerUrlOverride: googleOidcIssuerUrl });
  }

  /**
   * `redirect_uri` is built from **our own configuration**, never from request input. A `redirect_uri` a request can influence is an open redirect that
   * an authorization code travels through.
   *
   * ⚠ **This exact string is registered with Google**, so it is not ours alone to change: an edit
   * here — or to `AUTH_BASE_PATH`, or to `PUBLIC_ORIGIN` — must land in the same commit as the
   * matching Authorized redirect URI in the Google Cloud Console, or every sign-in answers
   * `redirect_uri_mismatch`.
   */
  get redirectUri(): string {
    return `${this.#requirePublicOrigin()}${AUTH_BASE_PATH}/google/callback`;
  }

  newState(): string {
    return randomBytes(STATE_BYTES).toString("base64url");
  }

  newPkcePair(): PkcePair {
    const codeVerifier = randomBytes(CODE_VERIFIER_BYTES).toString("base64url");
    return { codeVerifier, codeChallenge: base64UrlSha256(codeVerifier) };
  }

  /**
   * The URL the browser is sent to. `code_challenge_method` is **S256 and only S256** — `plain` is
   * not offered and not accepted, so there is no negotiation for a downgrade to win.
   *
   * ## `max_age=0` is the whole of step-up
   *
   * With `reauthenticate: true` this URL carries `max_age=0`, which asks Google to re-authenticate
   * the person now — a password or a passkey, and whatever second factor they have configured, not
   * an account picker. **That is the entire step-up mechanism**: we build no password
   * prompt, no MFA and no out-of-band channel, and this one parameter is the return on federating.
   *
   * `prompt=login` is *not* sent alongside it. It is the older, vaguer sibling of `max_age`, its
   * behaviour is provider-specific, and sending both invites a provider to honour the weaker one.
   */
  authorizationUrl(input: {
    readonly state: string;
    readonly codeChallenge: string;
    readonly reauthenticate?: boolean;
  }): string {
    const url = new URL(this.endpoints.authorizationEndpoint);
    url.searchParams.set("client_id", this.#requireClientId());
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SCOPE);
    url.searchParams.set("state", input.state);
    url.searchParams.set("code_challenge", input.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (input.reauthenticate === true) url.searchParams.set("max_age", "0");
    return url.toString();
  }

  /**
   * Exchanges the authorization code for an `id_token`, authenticating as the **sign-in** OAuth
   * client — its own client, with no fallback to a Source's. The prototype let
   * `GOOGLE_LOGIN_CLIENT_ID` fall back through two other variables, so the identity client could
   * silently become the data client; there is no fallback to fall through here, because
   * `platform/config` requires the pair outright.
   *
   * The response body is never logged. An `error_description` from Google can quote the request.
   */
  async exchangeCode(input: { readonly code: string; readonly codeVerifier: string }): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: input.codeVerifier,
      client_id: this.#requireClientId(),
      client_secret: this.#requireClientSecret(),
      redirect_uri: this.redirectUri,
    });

    let response: Response;
    try {
      response = await fetch(this.endpoints.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body,
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new OidcError("the token endpoint could not be reached");
    }

    if (!response.ok) {
      throw new OidcError(`the token endpoint refused the authorization code (status ${response.status})`);
    }

    const payload = (await response.json().catch(() => undefined)) as { id_token?: unknown } | undefined;
    const idToken = payload?.id_token;
    if (typeof idToken !== "string" || idToken === "") {
      throw new OidcError("the token endpoint returned no id_token");
    }
    return idToken;
  }

  /**
   * Verifies the `id_token` and returns only the claims we act on.
   *
   * `jwtVerify` checks the RS256 signature against a key from the JWKS, `iss`, `aud`, and the
   * `exp`/`nbf` clock. On top of that:
   *
   * - **`email_verified` must be true**
   *   — an unverified email is an address someone typed, and registration is open, so this is the
   *   one property standing between "an Account" and "an Account claiming to be someone".
   * - `sub` and `email` must be non-empty strings. A claim that is present-but-wrong-shaped is
   *   rejected rather than coerced.
   */
  async verifyIdToken(idToken: string): Promise<VerifiedIdentity> {
    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(idToken, this.#remoteJwks(), {
        issuer: this.endpoints.issuer,
        audience: this.#requireClientId(),
      });
      payload = verified.payload;
    } catch (cause) {
      throw new OidcError(`the id_token did not verify: ${cause instanceof Error ? cause.message : "unknown reason"}`);
    }

    const googleSub = payload.sub;
    const email = payload.email;
    const emailVerified = payload.email_verified;
    const authTime = payload.auth_time;

    if (typeof googleSub !== "string" || googleSub === "") {
      throw new OidcError("the id_token carries no sub claim");
    }
    if (typeof email !== "string" || email === "") {
      throw new OidcError("the id_token carries no email claim");
    }
    if (emailVerified !== true) {
      throw new OidcError("the id_token's email is not verified");
    }

    return {
      googleSub,
      email,
      authTimeSeconds: typeof authTime === "number" ? authTime : undefined,
    };
  }

  /**
   * **The JWKS cache, the way `jose` intends it.** `createRemoteJWKSet` returns a resolver that
   * holds the key set in memory, refetches on an unknown `kid` (behind a cooldown, so a token
   * storm cannot turn into a request storm at Google) and re-fetches past `cacheMaxAge`. Built
   * **once** and reused — building one per verification would fetch the JWKS on every sign-in and
   * turn Google's availability into ours.
   *
   * Lazy rather than constructed in the constructor, so a boot with no OIDC configuration (a
   * development `/health` check) still succeeds and only the sign-in path needs the endpoints.
   */
  #remoteJwks(): ReturnType<typeof createRemoteJWKSet> {
    this.#jwks ??= createRemoteJWKSet(new URL(this.endpoints.jwksUri));
    return this.#jwks;
  }

  #requireClientId(): string {
    const value = this.#config.config.googleOidcClientId;
    if (!value) throw new OidcError("GOOGLE_OIDC_CLIENT_ID is not set — see platform/config");
    return value;
  }

  #requireClientSecret(): string {
    const value = this.#config.config.googleOidcClientSecret;
    if (!value) throw new OidcError("GOOGLE_OIDC_CLIENT_SECRET is not set — see platform/config");
    return value;
  }

  #requirePublicOrigin(): string {
    const value = this.#config.config.publicOrigin;
    if (!value) throw new OidcError("PUBLIC_ORIGIN is not set — see platform/config");
    return value.replace(/\/$/, "");
  }
}
