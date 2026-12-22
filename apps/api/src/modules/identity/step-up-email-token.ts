import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../../platform/http/api-error.js";
import { seal, unseal } from "../../platform/http/sealed-cookie.js";

/**
 * **The step-up link's credential**  — the sign-in link's primitive
 * [`email-sign-in-token.ts`] with a different `purpose` and a different binding.
 *
 * The sign-in link is bound to an address because at sign-in there is nothing else to bind to. This
 * one is minted **for a session that already exists**, so it carries that session's id and its
 * Account's — and, because a session id is exactly what a stolen cookie shares with its owner, the
 * hash of a nonce that only **the browser that asked** holds, in its own cookie
 * [`step-up-email.service.ts`, *Why the session alone was not enough*]. `confirm` accepts it only
 * from that session in that browser: a link forwarded, or opened in any other browser — the
 * owner's own included — moves nobody's clock. Everything else is the sign-in link's, for the reasons given
 * there — AES-256-GCM under `SESSION_SECRET`, `exp` sealed inside, single use bought by burning `jti`
 * in `email_sign_in_tokens` at `confirm`.
 *
 * `purpose` keeps the two apart in both directions: a sign-in link pasted into this confirm, or this
 * link pasted into the sign-in confirm, opens cleanly and is refused as `invalid_token` because the
 * label is not the reader's own [`email-sign-in-token.ts`, *Domain separation*].
 */

/** The sign-in link's fifteen minutes, for its reason: a mail hop, and not an inbox's lifetime. */
export const STEP_UP_EMAIL_TOKEN_TTL_MS = 15 * 60 * 1000;

const PURPOSE = "email-step-up";

const JTI_BYTES = 16;

/** 32 random bytes, base64url: the browser cookie's value [`step-up-email.service.ts`]. */
const BROWSER_NONCE_BYTES = 32;
const BROWSER_NONCE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function mintStepUpBrowserNonce(): string {
  return randomBytes(BROWSER_NONCE_BYTES).toString("base64url");
}

/** Whether a presented cookie value is one this server could have minted — reused, not trusted. */
export function isStepUpBrowserNonce(value: string | undefined): value is string {
  return value !== undefined && BROWSER_NONCE_SHAPE.test(value);
}

/**
 * What the token carries: the nonce's SHA-256, not the nonce. The mail then holds nothing the
 * browser's cookie holds, sealed or not — a mailbox reader who also had `SESSION_SECRET` would still
 * not learn the cookie. One hash, and the comparison is of two hashes of equal length.
 */
export function stepUpBrowserHash(nonce: string): string {
  return createHash("sha256").update(nonce).digest("base64url");
}

interface StepUpEmailTokenPayload {
  readonly purpose: typeof PURPOSE;
  readonly sessionId: string;
  readonly accountId: string;
  /** {@link stepUpBrowserHash} of the asking browser's nonce. */
  readonly browser: string;
  readonly jti: string;
  /** Epoch ms, sealed inside for the sign-in link's reason: the URL has no expiry of its own. */
  readonly exp: number;
}

export interface MintedStepUpEmailToken {
  readonly token: string;
  readonly jti: string;
  readonly expiresAt: Date;
}

export interface OpenedStepUpEmailToken {
  readonly sessionId: string;
  readonly accountId: string;
  readonly browser: string;
  readonly jti: string;
  readonly expiresAt: Date;
}

export function mintStepUpEmailToken(
  binding: { readonly sessionId: string; readonly accountId: string; readonly browser: string },
  secret: string | undefined,
  now: Date = new Date(),
): MintedStepUpEmailToken {
  const jti = randomBytes(JTI_BYTES).toString("base64url");
  const expiresAt = new Date(now.getTime() + STEP_UP_EMAIL_TOKEN_TTL_MS);
  const payload: StepUpEmailTokenPayload = {
    purpose: PURPOSE,
    sessionId: binding.sessionId,
    accountId: binding.accountId,
    browser: binding.browser,
    jti,
    exp: expiresAt.getTime(),
  };
  return { token: seal(payload, secret), jti, expiresAt };
}

/**
 * Opens a token or throws the refusal the SPA renders — the sign-in link's two answers, in its order
 * and for its reasons: `400 invalid_token` for anything that is not a step-up link this server
 * sealed, and `410 link_expired` only for one that is, checked last.
 */
export function openStepUpEmailToken(
  token: string,
  secret: string | undefined,
  now: Date = new Date(),
): OpenedStepUpEmailToken {
  if (!secret) {
    // As the sign-in link's reader says: a missing secret is ours, never the link's.
    throw new ApiError(500, "internal_error", "Internal server error");
  }

  let payload: unknown;
  try {
    payload = unseal<unknown>(token, secret);
  } catch {
    throw invalidToken();
  }

  if (typeof payload !== "object" || payload === null) throw invalidToken();
  const { purpose, sessionId, accountId, browser, jti, exp } = payload as Partial<StepUpEmailTokenPayload>;
  if (
    purpose !== PURPOSE ||
    typeof sessionId !== "string" ||
    sessionId === "" ||
    typeof accountId !== "string" ||
    accountId === "" ||
    typeof browser !== "string" ||
    browser === "" ||
    typeof jti !== "string" ||
    jti === "" ||
    typeof exp !== "number"
  ) {
    throw invalidToken();
  }

  if (exp <= now.getTime()) {
    throw new ApiError(410, "link_expired", "This link has expired. Ask for a new one.");
  }

  return { sessionId, accountId, browser, jti, expiresAt: new Date(exp) };
}

function invalidToken(): ApiError {
  return new ApiError(400, "invalid_token", "This link is not valid. Ask for a new one.");
}
