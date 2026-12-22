import { randomBytes } from "node:crypto";
import { ApiError } from "../../platform/http/api-error.js";
import { seal, unseal } from "../../platform/http/sealed-cookie.js";

/**
 * **The magic link's credential: a sealed payload, not a row**.
 *
 * Same primitive as the sign-in `state` cookie. `platform/http/sealed-cookie.ts`, AES-256-GCM over
 * JSON with the key derived from `SESSION_SECRET`. **at sign-in there is no session to bind a server-side record to**. It
 * also buys the property `request` needs most, which is that asking for a link *writes nothing*: no
 * row means no table that tells a stranger which addresses have Accounts, and none that a mail bomb
 * can fill.
 *
 * The one property a stateless token cannot have on its own — being single use — is bought
 * separately, by inserting `jti` into `email_sign_in_tokens` at `confirm`
 * [`unscoped/email-sign-in-tokens.repository.ts`].
 *
 * ## Domain separation, and why it is a field rather than a second key
 *
 * `SESSION_SECRET` seals two different things now: this token, and the sign-in cookie carrying
 * `state` + `code_verifier`. Both open with the same key, so without something else in the payload
 * a sealed *cookie* value pasted into `?token=` would decrypt cleanly — and the reader would find no
 * `email`, which is a check that depends on the shape of two unrelated payloads staying different.
 * `purpose` says it outright, is checked before anything else is read, and costs one string.
 *
 * **Rejected: a second HKDF `info` inside `sealed-cookie.ts`.** It would be the stronger separation
 * — a foreign value would not decrypt at all — but every caller of `seal`/`unseal` would have to
 * pass the label, which is a change to the primitive's public signature and therefore to the
 * sign-in path this ticket has no business touching. `purpose` is checked in the one function below
 * that opens a token, so there is no second reader to keep honest.
 */

/** [D3] Fifteen minutes: long enough for a mail hop, short enough that a link left in an inbox dies. */
export const EMAIL_SIGN_IN_TOKEN_TTL_MS = 15 * 60 * 1000;

/** The domain label. A sealed value without exactly this is not a sign-in link, whatever it opens as. */
const PURPOSE = "email-sign-in";

/** 16 bytes — the single-use key, and it only has to be unique, never unguessable on its own. */
const JTI_BYTES = 16;

interface EmailSignInTokenPayload {
  readonly purpose: typeof PURPOSE;
  /** Already normalised (trimmed, lower-cased) by the minter. The wire never sees it again. */
  readonly email: string;
  readonly jti: string;
  /** Epoch ms. Sealed *inside* the token, because the URL carrying it has no expiry of its own. */
  readonly exp: number;
  /**
   * Set only when the request asked for no tips and offers. Sealed with the address, so
   * the choice made on the sign-in screen is the one the Account is created with, whoever clicks.
   * A link minted before this field existed opens as *not opted out*.
   */
  readonly tipsOptOut?: true;
}

export interface MintedEmailSignInToken {
  readonly token: string;
  readonly jti: string;
  readonly expiresAt: Date;
}

export interface OpenedEmailSignInToken {
  readonly email: string;
  readonly jti: string;
  readonly expiresAt: Date;
  readonly tipsOptOut: boolean;
}

export function mintEmailSignInToken(
  email: string,
  secret: string | undefined,
  now: Date = new Date(),
  choices: { readonly tipsOptOut?: boolean } = {},
): MintedEmailSignInToken {
  const jti = randomBytes(JTI_BYTES).toString("base64url");
  const expiresAt = new Date(now.getTime() + EMAIL_SIGN_IN_TOKEN_TTL_MS);
  const payload: EmailSignInTokenPayload = {
    purpose: PURPOSE,
    email,
    jti,
    exp: expiresAt.getTime(),
    ...(choices.tipsOptOut ? { tipsOptOut: true as const } : {}),
  };
  return { token: seal(payload, secret), jti, expiresAt };
}

/**
 * Opens a token, or throws the refusal the SPA renders [D5].
 *
 * Two answers and they are deliberately different: **`410 link_expired`** is *this was ours and it
 * ran out* — a sentence a person can act on by asking for another link — and **`400 invalid_token`**
 * is everything else, in one shape: truncated, tampered, sealed with another key, or a sealed value
 * from somewhere else entirely. Distinguishing further would be telling whoever is holding a
 * mangled string which part of it we recognised.
 *
 * Expiry is checked **last**, after the seal and after `purpose`, so "expired" is only ever said
 * about a token this server really did mint.
 */
export function openEmailSignInToken(
  token: string,
  secret: string | undefined,
  now: Date = new Date(),
): OpenedEmailSignInToken {
  if (!secret) {
    // **Checked before the `catch` below can swallow it.** `unseal` throws `SealedCookieError` for a
    // missing `SESSION_SECRET` too [`sealed-cookie.ts`: "no generated fallback"], and reporting that
    // as `invalid_token` would tell somebody their link is bad when the server is unconfigured —
    // while `mintEmailSignInToken` answers the same cause with a `500`. Only reachable on a
    // development boot with no secret; outside development the variable is required at boot.
    throw new ApiError(500, "internal_error", "Internal server error");
  }

  let payload: unknown;
  try {
    payload = unseal<unknown>(token, secret);
  } catch {
    throw invalidToken();
  }

  // `unseal` hands back whatever `JSON.parse` produced, so `null`, a number or a string are all
  // possible shapes of a value somebody sealed with this key. Reading `.purpose` off one of them
  // would be a `TypeError` — a `500` where the answer is `400`.
  if (typeof payload !== "object" || payload === null) throw invalidToken();
  const claims = payload as Partial<EmailSignInTokenPayload>;

  const { purpose, email, jti, exp, tipsOptOut } = claims;
  if (
    purpose !== PURPOSE ||
    typeof email !== "string" ||
    email === "" ||
    typeof jti !== "string" ||
    jti === "" ||
    typeof exp !== "number"
  ) {
    throw invalidToken();
  }

  if (exp <= now.getTime()) {
    throw new ApiError(410, "link_expired", "This sign-in link has expired. Ask for a new one.");
  }

  return { email, jti, expiresAt: new Date(exp), tipsOptOut: tipsOptOut === true };
}

function invalidToken(): ApiError {
  return new ApiError(400, "invalid_token", "This sign-in link is not valid. Ask for a new one.");
}
