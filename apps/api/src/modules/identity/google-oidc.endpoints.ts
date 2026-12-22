/**
 * Where sign-in talks to Google. **Hard-coded, not configured** — "which issuer signs the tokens
 * that create Accounts on this server" is not a question an environment variable gets to answer,
 * and an issuer that can be repointed is an authentication bypass with a deploy script attached.
 *
 * No OIDC discovery round trip either: discovery would put the same answer behind an HTTP request
 * to a document that could itself be redirected, and Google's endpoints have been stable for the
 * lifetime of the protocol. The JWKS *is* fetched — that is where key rotation lives — and `jose`
 * caches and refreshes it.
 */

export interface OidcEndpoints {
  /** The `iss` claim an `id_token` must carry, verified by `jose`. */
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
}

export const GOOGLE_ENDPOINTS: OidcEndpoints = {
  issuer: "https://accounts.google.com",
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  jwksUri: "https://www.googleapis.com/oauth2/v3/certs",
};

/**
 * The development-only override, for the reason stated plainly: **a real Google sign-in cannot be
 * performed offline**, so the integration suite stands up a local issuer with a locally generated
 * key pair and points this at it. The verification path is then exercised for real — real JWKS
 * fetch, real RS256 signature check, real rejection of a wrong signature — against a fake issuer.
 *
 * `parseConfig` refuses to boot outside development if `GOOGLE_OIDC_ISSUER_URL` is set, so this
 * branch cannot be reached in a deployment. The endpoint layout below is a convention the fake
 * issuer implements; it is deliberately *not* Google's layout, because nothing should be able to
 * read this as "the same endpoints, elsewhere".
 */
export function resolveEndpoints(options: {
  readonly isDevelopment: boolean;
  readonly issuerUrlOverride: string | undefined;
}): OidcEndpoints {
  if (!options.isDevelopment || options.issuerUrlOverride === undefined) return GOOGLE_ENDPOINTS;
  const base = options.issuerUrlOverride.replace(/\/$/, "");
  return {
    issuer: base,
    authorizationEndpoint: `${base}/authorize`,
    tokenEndpoint: `${base}/token`,
    jwksUri: `${base}/jwks`,
  };
}
