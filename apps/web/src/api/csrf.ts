/**
 * **Reading the double-submit token out of the cookie jar**.
 *
 * The server mints a second cookie beside the session — `Secure`, `SameSite=Lax` and deliberately
 * **not** `HttpOnly`, because a token the client cannot read is not a double-submit token
 * (`apps/api/src/platform/http/csrf.ts`). The SPA echoes its value in `x-moat8-csrf` on every
 * state-changing call, and `request.ts` is the only caller of this file.
 */

/** The header `apps/api` reads. Same `x-moat8-` family as `x-moat8-client-version`. */
export const CSRF_HEADER = "x-moat8-csrf";

/**
 * The cookie's name, in the order it is looked for.
 *
 * `platform/config` derives it from the session cookie's name — `__Host-session` →
 * `__Host-session_csrf`, and in development `session` → `session_csrf` (`config.schema.ts:252`,
 * `:305-308`). Production is checked first because production is the case that must not fall back.
 *
 * Two names rather than one build-time constant: a `VITE_CSRF_COOKIE_NAME` would make the
 * development bundle and the production bundle differ in a way nothing tests, and the difference
 * would surface as "writes silently fail in production". A deployment that overrides
 * `SESSION_COOKIE_NAME` away from both defaults must add its derived name here — which is a commit,
 * visible in review, rather than an environment variable nobody reads.
 */
export const CSRF_COOKIE_NAMES = ["__Host-session_csrf", "session_csrf"] as const;

/**
 * The token, or `null` when the cookie is absent.
 *
 * Absent means *no session*: the CSRF cookie is minted with the session, carries the session's own
 * expiry, and is expired with it. `request.ts` treats `null` as the session having ended rather
 * than as a header to omit — see the comment there.
 */
export function readCsrfToken(cookieJar: string = document.cookie): string | null {
  for (const name of CSRF_COOKIE_NAMES) {
    const value = readCookie(cookieJar, name);
    if (value !== null) return value;
  }
  return null;
}

/**
 * One cookie out of a `document.cookie` string. Mirrors `apps/api`'s `readCookie` deliberately,
 * including its treatment of the empty value: a cookie present but empty is a cookie the browser is
 * in the middle of expiring, and reading it as a token would be reading a value nobody set.
 */
function readCookie(jar: string, name: string): string | null {
  for (const pair of jar.split(";")) {
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    return value === "" ? null : value;
  }
  return null;
}
