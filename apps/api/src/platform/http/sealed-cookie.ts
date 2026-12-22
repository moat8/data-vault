import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A **sealed** cookie value: AES-256-GCM over JSON, keyed from `SESSION_SECRET`.
 *
 * Sealed, not signed. The sign-in cookie carries the PKCE `code_verifier`, which is a secret in
 * the literal sense — a signed-but-readable cookie would hand the verifier to anything that can
 * read the jar, and PKCE's whole property is that the verifier is known only to the client that
 * started the flow. GCM also authenticates, so this covers what a signature would have.
 *
 *  A cookie rather than a
 * server-side record **only because at sign-in there is no session to bind a record to**. Sources are the opposite case and get the server-side record; do not copy this file's pattern
 * there.
 *
 * The wire format is `v1.<iv>.<tag>.<ciphertext>`, all base64url. The version prefix exists so a
 * key or algorithm change is a rejected cookie (one re-run of a sign-in that had not completed
 * anyway) rather than a decrypt that half-works.
 */

const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
/** Domain-separates this key from anything else `SESSION_SECRET` is ever used for. */
const HKDF_INFO = "moat8:sealed-cookie:v1";

export class SealedCookieError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealedCookieError";
  }
}

/**
 * There is **no generated fallback secret**.
 * A development boot with no `SESSION_SECRET` succeeds and only fails here, when something
 * actually tries to seal — same shape as `DatabaseService`'s missing-`DATABASE_URL` error, and for
 * the same reason: an ephemeral per-process key would make a broken configuration look like a
 * working one.
 */
function keyFrom(secret: string | undefined): Buffer {
  if (!secret) {
    throw new SealedCookieError(
      "SESSION_SECRET is not set, and something asked to seal a cookie. There is no generated " +
        "fallback key — see platform/config.",
    );
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), HKDF_INFO, KEY_BYTES));
}

export function seal(payload: unknown, secret: string | undefined): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return [
    VERSION,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/**
 * Opens a sealed value, or throws. **Every failure mode throws the same way** — wrong version,
 * truncated, tampered tag, foreign key — because the caller's only correct response to any of them
 * is to deny and restart the sign-in, and because a caller that could distinguish them would
 * eventually report which one to a client.
 */
export function unseal<T>(token: string | undefined, secret: string | undefined): T {
  if (!token) throw new SealedCookieError("no sealed cookie was presented");
  const parts = token.split(".");
  const [version, iv, tag, ciphertext] = parts;
  if (parts.length !== 4 || version !== VERSION || !iv || !tag || !ciphertext) {
    throw new SealedCookieError("sealed cookie is not in the expected format");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyFrom(secret), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8")) as T;
  } catch (cause) {
    if (cause instanceof SealedCookieError) throw cause;
    throw new SealedCookieError("sealed cookie did not open — wrong key, or it was tampered with");
  }
}

/**
 * Constant-time comparison for the two places this ticket compares a secret it minted against one
 * a request presented: the OIDC `state`, and (in `SessionService`) a token hash. Length is allowed
 * to leak — it is fixed by construction on our side — and the byte-by-byte comparison is not.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
