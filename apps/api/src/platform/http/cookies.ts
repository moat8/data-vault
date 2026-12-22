/**
 * Cookie parsing and serialisation, by hand and on purpose.
 *
 * `apps/api` depends on `@nestjs/platform-express`, not on `express` or `cookie-parser`. Adding a
 * parser package to read two cookies would be a dependency whose whole job is 30 lines, and
 * `cookie-parser`'s signed-cookie mode is a footgun we specifically do not want reachable: the
 * sign-in cookie is **sealed** (authenticated encryption — see `sealed-cookie.ts`), not signed, and
 * the session cookie is opaque random bytes that carry no meaning to sign.
 *
 * The attributes are **not** decided here. `serializeCookie` takes them, and every caller in this
 * codebase takes them from `platform/config`, where `Secure` and the `__Host-` prefix are startup
 * invariants. A writer
 * that re-decided `Secure` from `NODE_ENV` is the prototype's bug, reproduced.
 */

export type SameSite = "Lax" | "Strict" | "None";

export interface CookieAttributes {
  readonly name: string;
  readonly value: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  /**
   * **`Lax`, explicitly, everywhere here**. Explicit, so Chrome's two-minute
   * "Lax-allowing-unsafe" window — which applies only to cookies with *no* `SameSite` at all —
   * never opens. `Strict` is refused for the sign-in cookie by name: the OIDC callback is a
   * cross-site top-level navigation and a `Strict` cookie would not arrive.
   */
  readonly sameSite: SameSite;
  readonly path: string;
  /** Seconds. Omitted for a session cookie; the sign-in cookie sets a short one. */
  readonly maxAge?: number;
}

/**
 * One `Set-Cookie` header value.
 *
 * No `Domain` attribute is ever emitted: the `__Host-` prefix forbids one, and that is half of
 * what the prefix buys — no subdomain can widen or overwrite the cookie.
 */
export function serializeCookie(cookie: CookieAttributes): string {
  const parts = [`${cookie.name}=${cookie.value}`, `Path=${cookie.path}`, `SameSite=${cookie.sameSite}`];
  if (cookie.maxAge !== undefined) parts.push(`Max-Age=${cookie.maxAge}`);
  if (cookie.httpOnly) parts.push("HttpOnly");
  if (cookie.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * The `Set-Cookie` that removes a cookie. Same name, same `Path`, same `Secure` — a browser
 * matches on those, so an expiry written with different attributes silently leaves the cookie in
 * place.
 */
export function expireCookie(cookie: Omit<CookieAttributes, "value" | "maxAge">): string {
  return `${serializeCookie({ ...cookie, value: "", maxAge: 0 })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/**
 * Reads one cookie out of a raw `Cookie:` header. Returns `undefined` for absent *and* for empty,
 * because a cookie present with an empty value is a cookie a browser is in the middle of expiring
 * — treating it as a credential would be reading a value nobody set.
 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    return value === "" ? undefined : value;
  }
  return undefined;
}
