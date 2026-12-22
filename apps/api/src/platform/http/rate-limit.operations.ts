import {
  AUTH_BASE_PATH,
  DEVICE_API_BASE_PATH,
  DOWNLOAD_MAC_API_PATH,
  DOWNLOAD_WINDOWS_API_PATH,
  EMAIL_SIGN_IN_CONFIRM_PATH,
  EMAIL_SIGN_IN_REQUEST_PATH,
  SIGN_IN_METHODS_PATH,
  MICROSOFT_ADMIN_CONSENT_PATH,
  MICROSOFT_ADMIN_CONSENT_START_PATH,
  OAUTH_CALLBACK_PATH,
  TELEGRAM_WEBHOOK_PATH,
} from "@moat8/contract";
import { routePatternMatches } from "./route-pattern.js";

/**
 * **The rate-limit list**. One interceptor, one list, one place —
 * and this file is the place, for the reason `step-up.operations.ts` is one: an endpoint that
 * decided for itself whether it needs a limit would be a decision nobody could inventory, and the
 * first question an assessor asks is *which endpoints are limited, and to what*.
 *
 * ## Why the list is the public routes, and only them
 *
 * A limit is a control over **how many times a stranger may try**. On a guarded route there is
 * already a bound in front of that question — a credential the caller does not have — so a limit
 * there would be a capacity control, which is the edge router's job and not this list's. On a route
 * with no credential it is the only bound there is, which is the standard rule: a secret
 * under 64 bits of entropy is acceptable *if the number of guesses is limited*.
 *
 * Each with an explicit answer.
 * `test/route-invariants.test.ts` walks the router and fails while a `@Public()` route has no entry
 * here — which is what keeps this a budget rather than a habit, exactly as the `@Public()` marker
 * itself is kept honest by being named twice.
 *
 * ## The Setup code is the whole reason this file exists
 *
 * Twelve characters over a 30-symbol alphabet is **~58.9 bits** [`setup-codes.service.ts`], under
 * the 64-bit threshold, and the compensating properties that were the answer until now —
 * single use, a 24-hour TTL, one `401` for every kind of failure — are real but are not the control
 * the criterion asks for by name. And it describes what this file declares.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * The policies, by name. The **numbers are not here** — they are configuration
 * [`platform/config/config.schema.ts`], because an operator tightening a limit during an incident
 * must not need a release, and because the evidence document quotes one source for them.
 */
export type RateLimitPolicyId = "device-redeem";

export interface OperationRoute {
  readonly method: HttpMethod;
  /**
   * The path **as Nest registers it**, including `:params` — the same string the route-table test
   * reads back off the router, so a typo here is a red test rather than a silently unlimited route.
   */
  readonly path: string;
}

export interface RateLimitedOperation {
  /** Stable name, shared with `step-up.operations.ts` where the same route appears in both. */
  readonly id: string;
  readonly route: OperationRoute;
  readonly policy: RateLimitPolicyId | "none";
  readonly why: string;
}

export const RATE_LIMITED_OPERATIONS: readonly RateLimitedOperation[] = [
  {id: "platform-setup-code", route: {method: "POST", path: "/api/platform/setup-codes"}, policy: "none", why: "Authenticated high-entropy application bearer with devices:create; enrollment redemption retains the existing guessing limits."},
  ...["authorize", "token", "revoke", "jwks", ".well-known/openid-configuration"].map((path): RateLimitedOperation => ({id: `oauth-${path}`, route: {method: path === "token" || path === "revoke" ? "POST" : "GET", path: `/api/oauth/${path}`}, policy: "none", why: "OAuth boundary applies 120 requests per caller per minute with protocol-native errors."})),
  {id: "oauth-interaction", route: {method: "GET", path: "/api/oauth/interactions/:uid"}, policy: "none", why: "Requires a signed, high-entropy ten-minute interaction cookie; redirects only to fixed SPA consent and grants no access."},
  {
    id: "paddle-public-config",
    route: { method: "GET", path: "/api/billing/paddle/config" },
    policy: "none",
    why: "Publishable environment and token only; no credential is guessed and no provider call occurs.",
  },
  {
    id: "paddle-webhook",
    route: { method: "POST", path: "/api/billing/paddle/webhook" },
    policy: "none",
    why: "Paddle authenticates exact raw bytes with a high entropy HMAC secret; durable receipt must accept legitimate retry bursts.",
  },
  {
    id: "redeem-setup-code",
    route: { method: "POST", path: `${DEVICE_API_BASE_PATH}/redeem` },
    policy: "device-redeem",
    why:
      "The Setup code is the credential and it carries ~58.9 bits, under the 64-bit line — " +
      "so the number of guesses is the control.",
  },

  // ── Declared unlimited, with the reason ──────────────────────────────────────────────────────
  {
    id: "complete-sign-in",
    route: { method: "GET", path: `${AUTH_BASE_PATH}/google/callback` },
    // ⚠ **`"none"` here does not mean unlimited.** Registration throttling — account creation — is
    // limited, by `modules/identity/registration-rate-limit.ts`, and it is not in this list because
    // it does not limit *a route*: it limits the **account-creating branch** inside one, and a
    // returning user's sign-in is deliberately not throttled at all because it writes no row. A route-keyed entry would either throttle every sign-in on earth or claim a
    // limit this file could not actually apply. The two controls answer with the same `rate_limited`
    // code, which is the part that must not drift.
    policy: "none",
    why: "Account creation is limited inside the handler, per IP, because it is a branch and not a route.",
  },
  {
    id: "sign-in-methods",
    route: { method: "GET", path: SIGN_IN_METHODS_PATH },
    policy: "none",
    why: "Two booleans read from configuration [on-prem package]. Nothing is guessed at it and nothing is written.",
  },
  {
    id: "start-sign-in",
    route: { method: "GET", path: `${AUTH_BASE_PATH}/google/start` },
    policy: "none",
    why: "It mints a cookie and redirects to Google. Nothing is guessed at it and nothing is written.",
  },
  {
    id: "complete-connect",
    route: { method: "GET", path: OAUTH_CALLBACK_PATH },
    // The strongest of the three unauthenticated writes: its credential
    // is a server-side `oauth_states` row burned by one conditional write, so a guess is not merely
    // improbable, it races a row that is destroyed by the first use.
    policy: "none",
    why: "Its credential is a single-use server-side record, not a value short enough to guess.",
  },
  {
    id: "start-microsoft-admin-consent",
    route: { method: "GET", path: MICROSOFT_ADMIN_CONSENT_START_PATH },
    policy: "none",
    why: "It redirects to Microsoft with a fresh random state. Nothing is guessed at it and nothing is written.",
  },
  {
    id: "complete-microsoft-admin-consent",
    route: { method: "GET", path: MICROSOFT_ADMIN_CONSENT_PATH },
    policy: "none",
    why: "It renders one of two fixed pages and reads no credential; nothing is guessed at it and nothing is written.",
  },
  {
    id: "request-email-sign-in",
    route: { method: "POST", path: EMAIL_SIGN_IN_REQUEST_PATH },
    // ⚠ **`"none"` here does not mean unlimited**, exactly as it does not for `complete-sign-in`
    // above. This route carries two limits  and neither
    // is expressible as a route policy: 10 a minute per IP, which *does* refuse with the same
    // `rate_limited` code the interceptor would send, and 5 a minute per **address**, which
    // deliberately does not refuse at all — it answers `200` and sends nothing, because a visible
    // refusal would say something about somebody else's mailbox. Both live in
    // `modules/identity/email-sign-in-rate-limit.ts`, which is where a limit keyed on the body's
    // contents has to live.
    policy: "none",
    why: "Limited per IP and per address inside the handler [D3]; the per-address half must not refuse out loud.",
  },
  {
    id: "confirm-email-sign-in",
    route: { method: "POST", path: EMAIL_SIGN_IN_CONFIRM_PATH },
    // The credential is a 256-bit-sealed payload with a 15-minute life that one use destroys — the
    // same class of secret as the sign-in `state` cookie, and nothing like the Setup code's 58.9
    // bits. A guess does not race a keyspace, it races an expiry.
    policy: "none",
    why: "Its credential is a sealed single-use token with a 15-minute TTL, not a value short enough to guess [D4].",
  },
  {
    id: "receive-telegram-update",
    route: { method: "POST", path: TELEGRAM_WEBHOOK_PATH },
    // The fifth unauthenticated write. Its credential is standing, not
    // single-use, and still nothing like the Setup code: 256 bits we minted, matched by hash. And a
    // shared ceiling here would be spent by Telegram's own volume — forty parallel deliveries of a busy
    // group's backlog — which would refuse the messages the route exists to keep.
    policy: "none",
    why:
      "Its credential is a 256-bit secret matched by hash; a guess races a keyspace, not a counter, and " +
      "Telegram's own volume must never spend a shared ceiling [telegram-connector spec §5].",
  },
  {
    id: "download-mac",
    route: { method: "GET", path: DOWNLOAD_MAC_API_PATH },
    // Nothing here is guessed: the answer is a public Release
    // asset, cached for ten minutes, and a burst of clicks costs this server one GitHub call rather
    // than one per visitor.
    policy: "none",
    why: "The target is a public Release asset with nothing to guess, and the resolution is already cached.",
  },
  {
    id: "download-windows",
    route: { method: "GET", path: DOWNLOAD_WINDOWS_API_PATH },
    // Nothing here is guessed: the answer is a public Release
    // asset, cached for ten minutes, and a burst of clicks costs this server one GitHub call rather
    // than one per visitor.
    policy: "none",
    why: "The target is a public Release asset with nothing to guess, and the resolution is already cached.",
  },
  {
    id: "health",
    route: { method: "GET", path: "/health" },
    // Deliberately: it is the orchestrator's liveness probe, reached on the container's own port. Rate limiting it could make a healthy container look unavailable.
    policy: "none",
    why: "Liveness for the orchestrator. It reads nothing, writes nothing, and refusing it restarts the container.",
  },
];

/**
 * The policy for one request, or `undefined` when no entry claims it.
 *
 * `undefined` and `"none"` both mean *not limited*, and they are different facts: `"none"` is a
 * decision somebody wrote down, `undefined` is a route nobody has considered. Only the first is
 * allowed on a public route, and `test/route-invariants.test.ts` is what makes that true.
 */
export function rateLimitFor(
  method: string,
  pathname: string,
): RateLimitPolicyId | "none" | undefined {
  for (const operation of RATE_LIMITED_OPERATIONS) {
    if (operation.route.method !== method.toUpperCase()) continue;
    if (!routePatternMatches(operation.route.path, pathname)) continue;
    return operation.policy;
  }
  return undefined;
}
