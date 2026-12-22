import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { ApiError } from "./api-error.js";
import { serializeCookie } from "./cookies.js";

/**
 * CSRF layers 2 and 3.
 *
 * Layer 1 is not here and cannot be: it is `SameSite=Lax`, written on the cookie itself by
 * `SessionService` and asserted at boot by `platform/config`.
 *
 * **Layer 2 — `Origin`, checked on the server, deny by default.** A state-changing request
 * authenticated by *cookie* must carry an `Origin` exactly equal to ours. A **missing** `Origin`
 * is a rejection, which is the inversion of the prototype's hole: `{ origin: true, credentials:
 * true }` trusted a request with no `Origin` at all (`server/app.js:159-166`). `Sec-Fetch-Site`
 * reinforces where the browser sent it and never replaces the `Origin` check — a header we cannot
 * make required is not a control.
 *
 * **Bearer-authenticated requests never reach this file, and that is by definition rather than by
 * leniency.** CSRF exists because a browser attaches a credential *ambiently*; a bearer token is
 * presented deliberately and a third-party page cannot present one. The CLI and desktop send no
 * `Origin` at all, so demanding one would break shipped clients to defend against a threat they
 * do not have.
 *
 * **Layer 3 — a signed double-submit token.** A second `__Host-` cookie, `Secure`, `SameSite=Lax`
 * and deliberately **not** `HttpOnly` so the SPA can read it, whose value is an HMAC binding it to
 * the session; the SPA echoes it in `x-moat8-csrf` and the server compares both halves. It is
 * here because security scanners grade CSRF by verdict (Burp's `2098944 Cross-site request
 * forgery`), not by argument. Do not simplify it away as redundant.
 */

/** Where the SPA echoes the token. Same `x-moat8-` family as `x-moat8-client-version`. */
export const CSRF_HEADER = "x-moat8-csrf";

/** Domain-separates the token key from `SESSION_SECRET`'s other uses (see `sealed-cookie.ts`). */
const HKDF_INFO = "moat8:csrf-token:v1";
const KEY_BYTES = 32;
const NONCE_BYTES = 16;

/** GET, HEAD and OPTIONS change no business state; capability navigation may spend its request budget. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isStateChangingMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

function keyFrom(secret: string | undefined): Buffer {
  if (!secret) {
    // Same posture as `sealed-cookie.ts`: no generated fallback. A per-process key would make a
    // broken configuration look like a working one, and here it would make CSRF tokens that stop
    // verifying on the next deploy.
    throw new ApiError(500, "internal_error", "Internal server error");
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), HKDF_INFO, KEY_BYTES));
}

function mac(sessionId: string, nonce: string, secret: string | undefined): string {
  return createHmac("sha256", keyFrom(secret)).update(`${sessionId}.${nonce}`).digest("base64url");
}

/**
 * Mints a token for one session. The nonce makes the value unpredictable per issue; the HMAC binds
 * it to the session, so a value lifted from one session is not a value that verifies in another —
 * which is the half of double-submit that a plain "same value in both places" scheme lacks.
 *
 * Nothing is stored: verification recomputes the MAC from the presented nonce, so there is no
 * per-session CSRF row to expire, revoke or forget to delete.
 */
export function mintCsrfToken(sessionId: string, secret: string | undefined): string {
  const nonce = randomBytes(NONCE_BYTES).toString("base64url");
  return `${nonce}.${mac(sessionId, nonce, secret)}`;
}

/** Does this token verify against *this* session? The guard asks before deciding to reissue one. */
export function csrfTokenBelongsTo(token: string, sessionId: string, secret: string | undefined): boolean {
  const parts = token.split(".");
  const [nonce, presented] = parts;
  if (parts.length !== 2 || !nonce || !presented) return false;
  return constantTimeEquals(presented, mac(sessionId, nonce, secret));
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * `Set-Cookie` for the double-submit token.
 *
 * **`httpOnly: false` is the one deliberate exception in this codebase**: the SPA has
 * to read this value to echo it back, and a token the client cannot read is not a double-submit
 * token. It carries no authority on its own — it authenticates nothing, and without the session
 * cookie beside it a request is anonymous — so its readability costs nothing that `HttpOnly`
 * was buying on the session cookie.
 */
export function csrfCookieHeader(cookie: {
  readonly name: string;
  readonly secure: boolean;
  readonly token: string;
  readonly maxAgeSeconds: number;
}): string {
  return serializeCookie({
    name: cookie.name,
    value: cookie.token,
    path: "/",
    httpOnly: false,
    secure: cookie.secure,
    sameSite: "Lax",
    maxAge: cookie.maxAgeSeconds,
  });
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const raw = headers[name];
  if (typeof raw === "string") return raw === "" ? undefined : raw;
  if (Array.isArray(raw)) return raw[0] === "" ? undefined : raw[0];
  return undefined;
}

/** Trailing slashes only; anything else is a difference that must not be normalised away. */
function normalizeOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

/**
 * Layer 2. Throws `403` on anything but an exact match, including — especially — an absent header.
 *
 * `publicOrigin` being unset is also a rejection: a server that does not know its own origin
 * cannot check one, and "cannot check" resolves to deny.
 */
export function assertRequestOrigin(
  headers: Record<string, string | string[] | undefined>,
  publicOrigin: string | undefined,
): void {
  if (!publicOrigin) {
    throw new ApiError(403, "forbidden", "The request origin could not be verified");
  }
  const origin = headerValue(headers, "origin");
  if (!origin || normalizeOrigin(origin) !== normalizeOrigin(publicOrigin)) {
    throw new ApiError(403, "forbidden", "The request origin was not accepted");
  }

  // Reinforcement only. A
  // subdomain takeover is same-site and walks past layer 1 untouched, so the one value this
  // check accepts is the one that means the request came from us.
  const fetchSite = headerValue(headers, "sec-fetch-site");
  if (fetchSite !== undefined && fetchSite !== "same-origin") {
    throw new ApiError(403, "forbidden", "The request origin was not accepted");
  }
}

/**
 * Layer 3. Both halves are required and both are checked: the header must equal the cookie
 * (double submit), and the value must verify against *this* session (the HMAC binding).
 */
export function assertCsrfToken(
  headers: Record<string, string | string[] | undefined>,
  cookieToken: string | undefined,
  sessionId: string,
  secret: string | undefined,
): void {
  const presented = headerValue(headers, CSRF_HEADER);
  if (!presented || !cookieToken || !constantTimeEquals(presented, cookieToken)) {
    throw new ApiError(403, "forbidden", "The CSRF token was missing or did not match");
  }
  if (!csrfTokenBelongsTo(presented, sessionId, secret)) {
    throw new ApiError(403, "forbidden", "The CSRF token was missing or did not match");
  }
}
