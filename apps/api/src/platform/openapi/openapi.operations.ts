import { sourceConnectionsResponseSchema, sourceOperationCatalogSchema, sourceOperationCommandSchema, sourceOperationCompletedResponseSchema, sourceWriteResponseSchema, sourceOperationInProgressSchema, sourcePermissionCatalogSchema, sourcePermissionUpgradeResponseSchema } from "@moat8/contract";
import { dashboardAppsResponseSchema, revokeApplicationResponseSchema, platformConnectionsResponseSchema, platformSetupCodeResponseSchema, oauthConsentDetailsSchema, oauthConsentDecisionSchema, oauthConsentDecisionResponseSchema } from "@moat8/contract";
import { platformSetupCodeSchema } from "../../modules/platform/platform.controller.js";
import { quotaSelectionResponseSchema } from "@moat8/contract";
import { quotaSelectionBodySchema } from "../../modules/dashboard/dashboard-connections.controller.js";
import { billingPricesRequestSchema, billingPricesResponseSchema, billingSummaryResponseSchema, billingCheckoutRequestSchema, billingCheckoutResponseSchema, billingCheckoutCancelRequestSchema, billingCheckoutCancelResponseSchema, billingPortalRequestSchema, billingPortalResponseSchema, billingPublicConfigResponseSchema } from "@moat8/contract";
import { rereadHistoryResponseSchema } from "@moat8/contract";
import { rereadHistorySchema } from "../../modules/dashboard/slack-history.controller.js";
import { DASHBOARD_CURRENT_VAULT_PATH, DASHBOARD_VAULTS_PATH, createVaultRequestSchema, dashboardVaultsResponseSchema, renameVaultRequestSchema, vaultEntrySchema } from "@moat8/contract";
import type { z } from "zod";
import {
  instructionsSnapshotSchema,
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  DEVICE_API_BASE_PATH,
  DOWNLOAD_MAC_API_PATH,
  DOWNLOAD_WINDOWS_API_PATH,
  EMAIL_SIGN_IN_CONFIRM_PATH,
  EMAIL_SIGN_IN_REQUEST_PATH,
  SIGN_IN_METHODS_PATH,
  STEP_UP_EMAIL_CONFIRM_PATH,
  STEP_UP_EMAIL_REQUEST_PATH,
  STEP_UP_WINDOW_PATH,
  MICROSOFT_ADMIN_CONSENT_PATH,
  MICROSOFT_ADMIN_CONSENT_START_PATH,
  OAUTH_CALLBACK_PATH,
  TELEGRAM_WEBHOOK_PATH,
  admissionsResponseSchema,
  authSessionResponseSchema,
  emailSignInConfirmResponseSchema,
  emailSignInConfirmSchema,
  emailSignInRequestResponseSchema,
  signInMethodsResponseSchema,
  stepUpEmailConfirmResponseSchema,
  stepUpEmailConfirmSchema,
  stepUpEmailRequestResponseSchema,
  browseResponseSchema,
  cancelSetupCodeResponseSchema,
  catalogResponseSchema,
  connectionSchema,
  createConnectionResponseSchema,
  createPairingLinkResponseSchema,
  disconnectResponseSchema,
  pairingStateResponseSchema,
  connectDatabaseResponseSchema,
  editDatabaseResponseSchema,
  connectWithTokenResponseSchema,
  reauthorizeResponseSchema,
  updateConnectionConfigResponseSchema,
  dashboardAccountResponseSchema,
  completePlanChoiceRequestSchema,
  completePlanChoiceResponseSchema,
  dashboardConnectionDetailResponseSchema,
  dashboardConnectionsResponseSchema,
  dashboardDevicesResponseSchema,
  ensuredVaultSshKeysResponseSchema,
  vaultSshKeysResponseSchema,
  mintSetupCodeResponseSchema,
  renameDeviceResponseSchema,
  replaceDeviceScopeResponseSchema,
  revokeDeviceResponseSchema,
  terminateAllSessionsResponseSchema,
  dashboardSessionsResponseSchema,
  revokeSessionResponseSchema,
  requestSourceRequestSchema,
  setAnalyticsObjectionRequestSchema,
  setAnalyticsObjectionResponseSchema,
} from "@moat8/contract";
import { redeemSetupCodeSchema } from "../../modules/identity/device-api.controller.js";
import { emailSignInRequestBodySchema } from "../../modules/identity/auth.controller.js";
import {
  connectDatabaseSchema,
  connectWithTokenSchema,
  createConnectionSchema,
  disconnectConnectionSchema,
  editDatabaseSchema,
  reauthorizeSchema,
  operationPermissionUpgradeSchema,
  reconnectWithTokenSchema,
  updateConnectionConfigSchema,
} from "../../modules/connections/connections.controller.js";
import { createPairingLinkSchema, setOwnerGateSchema } from "../../modules/connections/telegram-pairing.controller.js";
import { recordAnalyticsEventSchema } from "../../modules/dashboard/dashboard-analytics.controller.js";
import { switchVaultSchema } from "../../modules/dashboard/dashboard-vaults.controller.js";
import { mintSetupCodeSchema, renameDeviceSchema, replaceDeviceScopeSchema, revokeDeviceSchema } from "../../modules/dashboard/dashboard-devices.controller.js";
import { downloadQuerySchema } from "../../modules/vault/files.controller.js";
import { manifestPageQuerySchema } from "../../modules/vault/manifest.controller.js";
import { prepareRequestSchema } from "../../modules/vault/prepare.controller.js";
import { pulseRequestSchema } from "../../modules/vault/pulse.controller.js";

/**
 * **The operation table the OpenAPI documents are generated from**.
 *
 * *"OpenAPI is generated from the Zod schemas, for both surfaces, and never
 * hand-written."* What is written here is the **wiring**. which route belongs to which surface,
 * which schema describes its body, what it is called. Every `type`, every `enum` member and every
 * bound in the emitted document comes from a Zod schema; no shape is retyped.
 *
 * ## Where each schema comes from, and why the two halves differ
 *
 * - **Requests come from the schema the server actually validates with** — `apps/api`'s own
 *   `createZodDto` schemas — put through the same `camelCase → snake_case` edge the server puts the
 *   payload through. And `redeemRequestSchema` there takes `platform`/`version` where this server takes
 *   `device_name`), so publishing them would document a server that does not exist.
 * - **Responses come from `packages/contract`**, which is the wire's definition for the Dashboard
 *   API and for `/api/auth/*`, and is imported verbatim by `apps/web`. A handler is
 *   deliberately *not* typed as one of those schemas — it returns camelCase and the interceptor
 *   produces the wire — so the contract is the only Zod description of a response that exists.
 *
 * ## The responses that carry no schema, and why that is not an omission
 *
 * The Device API has **no** Zod description of what it answers. `accessToken` beside `access_token`,
 * `nextCursor` beside `next_cursor`, every field a `.transform()`. `z.toJSONSchema` refuses a
 * transform outright, and the escape hatch (`unrepresentable: "any"`) renders every one of them as
 * `{}` — a document that promises nothing while looking like it promises something. And it is a different ticket.
 *
 * Those operations carry `responseNote` instead of `response`, and the note is emitted into the
 * document as the response's description. **Rejected: inventing the missing schemas here**, which
 * would put a second description of a wire shape somewhere no client can import it, free to drift
 * from the handler with nothing to catch it — the exact failure this whole file exists to prevent.
 * `/api/auth/session` and `/api/auth/sessions/terminate-all` used to carry a note of their own for a
 * narrower reason — they predate `packages/contract`'s dashboard half — and now carry
 * `auth-session.ts`'s schemas instead, proved against a real body by
 * `test/integration/session-controls.test.ts`.
 *
 * ## What keeps this table honest
 *
 * `test/openapi.test.ts` reads the router back and fails on any disagreement in either direction: a
 * route with no entry, an entry with no route, or a `security` that contradicts the `@Public()`
 * marker. Paths are stored **as Nest registers them**, `:params` and all — the same string
 * `step-up.operations.ts` stores, and for the same reason: a typo is a red test rather than a
 * silently undocumented route.
 */

/**
 * The two published documents, one per principal. A reader of one is not handed the
 * other: a Device author has no session and cannot call anything under `/api/dashboard`, and the SPA
 * has no Device token.
 */
export type SurfaceId = "device" | "dashboard" | "platform";

/**
 * How a caller authenticates. `"none"` is the §1.4 surface, and it is spelled per
 * operation rather than as a third document because both of its members are the *first step* of a
 * surface that does authenticate — redeeming a Setup code is how a Device gets its token, and the
 * OIDC callback is how a browser gets its session.
 */
export type SecurityId = "device-token" | "session" | "platform-token" | "none";

export interface OpenApiOperation {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** The path **as Nest registers it**, including `:params`; compared verbatim against the router. */
  readonly path: string;
  /** `null` puts the operation in neither document — see `GET /health` and Telegram's webhook below. */
  readonly surface: SurfaceId | null;
  readonly operationId: string;
  readonly summary: string;
  readonly security: SecurityId;
  /** The success status this route answers with — `@HttpCode` where the handler sets one. */
  readonly status: number;
  /** The body, from the schema the server validates with; absent where the route takes none. */
  readonly requestBody?: z.ZodType;
  readonly requestBodyOptional?: boolean;
  readonly wireNative?: boolean;
  readonly inProgress?: z.ZodType;
  readonly idempotencyKey?: boolean;
  /** Query parameters. Untouched by the case edge — `SnakeCaseToCamelCasePipe` maps bodies only. */
  readonly query?: z.ZodType;
  /** The response body, from `packages/contract`. */
  readonly response?: z.ZodType;
  /** Why this operation has no `response` schema. Exactly one of the two is always present. */
  readonly responseNote?: string;
  /**
   * Documents a `429` this operation can answer **without** appearing in
   * `rate-limit.operations.ts`. That file's `429` is the
   * interceptor's — a route-wide policy, applied before the handler runs. The two sign-in-by-email
   * routes each answer `429` from a counter that lives *inside* the handler
   * (`email-sign-in-rate-limit.ts`, `registration-rate-limit.ts`) and is keyed on something the
   * interceptor never sees — an IP bucket the route itself owns, or a body field. `rateLimitFor()`
   * rightly says `"none"` for both: there is no *route policy*. This field is the second, narrower
   * fact — *this operation's handler can still answer 429* — and it exists so that fact is not
   * true only in the code and silent in the document.
   */
  readonly handlerRateLimited?: string;
  /** Completion can refuse the current plan's Connection cap without admitting or reading the Source. */
  readonly connectionLimitReached?: true;
  readonly connectionTariffPaused?: true;
  readonly connectionSelectionStale?: true;
}

const NO_BODY = "No body.";

/** The Device API's response-schema gap, stated once and pointed at from every operation with it. */
const V1_RESPONSE_GAP = "No response schema is published for this operation.";

export const OPENAPI_OPERATIONS: readonly OpenApiOperation[] = [
  {method: "GET", path: "/api/dashboard/apps", surface: "dashboard", operationId: "dashboardApps", summary: "List the owner's active applications and granted rights", security: "session", status: 200, response: dashboardAppsResponseSchema},
  {method: "POST", path: "/api/dashboard/apps/:clientId/revoke", surface: "dashboard", operationId: "revokeApplication", summary: "Disconnect the owner's application with CSRF and no step-up; await the full cascade", security: "session", status: 200, response: revokeApplicationResponseSchema},
  {method: "GET", path: "/api/platform/source-connections", surface: "platform", operationId: "sourceConnections", summary: "Discover Connections with direct operations (sources:execute)", security: "platform-token", status: 200, response: sourceConnectionsResponseSchema, handlerRateLimited: "60 requests/minute per authorization"},
  {method: "GET", path: "/api/platform/source-connections/:connectionId/operations", surface: "platform", operationId: "sourceOperationCatalog", summary: "Discover local operation availability (sources:execute)", security: "platform-token", status: 200, response: sourceOperationCatalogSchema, handlerRateLimited: "60 requests/minute per authorization"},
  {method: "POST", path: "/api/platform/source-connections/:connectionId/operations/:operationId", surface: "platform", operationId: "sourceInvoke", summary: "Execute one Source operation; writes require Idempotency-Key and never resend", security: "platform-token", status: 200, requestBody: sourceOperationCommandSchema, response: sourceOperationCompletedResponseSchema, inProgress: sourceOperationInProgressSchema, idempotencyKey: true, wireNative: true, handlerRateLimited: "60 requests/minute; 4 per authorization, 2 per Connection and 4 per replica"},
  {method: "GET", path: "/api/platform/source-connections/:connectionId/operations/:operationId/attempts/:attemptId", surface: "platform", operationId: "sourceAttempt", summary: "Read attempt metadata; result is not retained and 404 does not prove no effect", security: "platform-token", status: 200, response: sourceWriteResponseSchema, inProgress: sourceOperationInProgressSchema, wireNative: true, handlerRateLimited: "60 requests/minute per authorization"},
  {method: "GET", path: "/api/platform/connections", surface: "platform", operationId: "platformConnections", summary: "List the authorized Vault's visible Connections (connections:read)", security: "platform-token", status: 200, response: platformConnectionsResponseSchema},
  {method: "POST", path: "/api/platform/setup-codes", surface: "platform", operationId: "platformSetupCode", summary: "Create an Application Device Setup code (devices:create)", security: "platform-token", status: 201, requestBody: platformSetupCodeSchema, response: platformSetupCodeResponseSchema},
  {method: "GET", path: "/api/oauth/authorize", surface: null, operationId: "oauthAuthorize", summary: "Start confidential code/S256 consent before or after sign-in", security: "none", status: 303, responseNote: "OAuth protocol redirects or errors."},
  {method: "GET", path: "/api/oauth/authorize/:uid", surface: null, operationId: "oauthResume", summary: "Resume a bound approved interaction", security: "session", status: 303, responseNote: "OAuth protocol redirects or errors."},
  {method: "POST", path: "/api/oauth/token", surface: null, operationId: "oauthToken", summary: "Exchange a code/S256 or rotate a refresh token with client_secret_basic", security: "none", status: 200, responseNote: "Original form encoding and OAuth responses.", handlerRateLimited: "120 requests per caller per minute"},
  {method: "POST", path: "/api/oauth/revoke", surface: null, operationId: "oauthRevoke", summary: "Revoke the token's whole Application authorization with client_secret_basic", security: "none", status: 200, responseNote: "Original form encoding; non-enumerating OAuth revocation.", handlerRateLimited: "120 requests per caller per minute"},
  {method: "GET", path: "/api/oauth/jwks", surface: null, operationId: "oauthJwks", summary: "Public issuer verification keys", security: "none", status: 200, responseNote: "Provider public JWKS."},
  {method: "GET", path: "/api/oauth/.well-known/openid-configuration", surface: null, operationId: "oauthDiscovery", summary: "Enabled OAuth capabilities", security: "none", status: 200, responseNote: "Provider metadata restricted to implemented capabilities."},
  {method: "GET", path: "/api/oauth/interactions/:uid", surface: null, operationId: "oauthInteraction", summary: "Validate the interaction cookie and open consent before or after sign-in", security: "none", status: 303, responseNote: "Fixed /app/authorize/:uid redirect; details and approval require owner Session."},
  {method: "GET", path: "/api/oauth/interactions/:uid/details", surface: "dashboard", operationId: "oauthDetails", summary: "Read real pending application and scopes", security: "session", status: 200, response: oauthConsentDetailsSchema},
  {method: "POST", path: "/api/oauth/interactions/:uid/decision", surface: "dashboard", operationId: "oauthDecision", summary: "Explicit owner consent with recent authentication", security: "session", status: 200, requestBody: oauthConsentDecisionSchema, response: oauthConsentDecisionResponseSchema},

  // ── The Device API  ───────────────────────────────────────────────────────
  {
    method: "POST",
    path: `${DEVICE_API_BASE_PATH}/redeem`,
    surface: "device",
    operationId: "redeemSetupCode",
    summary: "Exchange a Setup code for this Device's token, once",
    // One of the two unauthenticated writes: the Setup code *is* the credential,
    // and using it destroys it.
    security: "none",
    status: 200,
    requestBody: redeemSetupCodeSchema,
    responseNote: V1_RESPONSE_GAP,
  },
  {
    method: "POST",
    path: `${DEVICE_API_BASE_PATH}/revoke`,
    surface: "device",
    operationId: "revokeOwnDevice",
    summary: "Revoke this Device's own token",
    security: "device-token",
    status: 200,
    responseNote: V1_RESPONSE_GAP,
  },
  {
    method: "GET",
    path: `${DEVICE_API_BASE_PATH}/instructions`,
    surface: "device",
    operationId: "readInstructions",
    summary: "Complete Device-visible Local Vault instructions",
    security: "device-token",
    status: 200,
    response: instructionsSnapshotSchema,
  },
  {
    method: "GET",
    path: `${DEVICE_API_BASE_PATH}/manifest`,
    surface: "device",
    operationId: "readManifestPage",
    summary: "One page of this Vault's Manifest, and the version it was true at",
    security: "device-token",
    status: 200,
    query: manifestPageQuerySchema,
    responseNote: V1_RESPONSE_GAP,
  },
  {
    method: "POST",
    path: `${DEVICE_API_BASE_PATH}/prepare`,
    surface: "device",
    operationId: "prepareFiles",
    summary: "Report the paths this Device could not download, and have them prepared",
    security: "device-token",
    status: 200,
    requestBody: prepareRequestSchema,
    responseNote: V1_RESPONSE_GAP,
  },
  {
    method: "POST",
    path: `${DEVICE_API_BASE_PATH}/pulse`,
    surface: "device",
    operationId: "pulse",
    summary: "The demand signal: am I behind, and how fast should I ask again",
    security: "device-token",
    status: 200,
    requestBody: pulseRequestSchema,
    responseNote: `${V1_RESPONSE_GAP} A nonzero manifest_version also wakes Devices when processing resumes or valid landing restores referenced contents, even with unchanged hashes. up_to_date does not confirm full delivery.`,
  },
  {
    method: "GET",
    path: `${DEVICE_API_BASE_PATH}/files/download`,
    surface: "device",
    operationId: "downloadFile",
    summary: "Stream one file's bytes out of the Delivery Buffer",
    security: "device-token",
    status: 200,
    query: downloadQuerySchema,
    responseNote: "A byte stream, not JSON.",
  },

  // ── The Dashboard API  ─────────────────────────────────────
  // `/api/auth/*` is here rather than in a document of its own: it is the same principal — a person in
  // a browser — and a reader of this document cannot obtain a session any other way.
  {
    method: "GET",
    path: `${AUTH_BASE_PATH}/google/start`,
    surface: "dashboard",
    operationId: "startSignIn",
    // Summary rather than `query`: a `query` schema would also document a `400` this route never
    // answers — any value but `off` is ignored, not refused.
    summary:
      "Begin sign-in: seal `state` + PKCE into a cookie and redirect to Google. `?tips=off`, optional, opts a new Account out of tips and offers",
    security: "none",
    status: 302,
    responseNote: NO_BODY,
  },
  {
    method: "GET",
    path: `${AUTH_BASE_PATH}/google/step-up`,
    surface: "dashboard",
    operationId: "startStepUp",
    summary:
      "Begin a step-up: the same flow with `max_age=0`. An Account it creates starts opted out of tips and offers",
    security: "session",
    status: 302,
    responseNote: NO_BODY,
  },
  {
    method: "GET",
    path: STEP_UP_WINDOW_PATH,
    surface: "dashboard",
    operationId: "startStepUpWindow",
    summary:
      "Begin a step-up in a window of its own; the callback lands on the SPA's confirmation page and " +
      "confirms only this Account",
    security: "session",
    status: 302,
    responseNote: NO_BODY,
  },
  // ── Step-up by email  ──────────────────────────────────────────
  // Authenticated, unlike the sign-in link: the session asking is the session confirmed, and only from
  // the browser that asked — `request` sets an HttpOnly cookie that `confirm` wants back. The confirm
  // body is the contract's schema for the sign-in pair's reason — one word, nothing to diverge about.
  {
    method: "POST",
    path: STEP_UP_EMAIL_REQUEST_PATH,
    surface: "dashboard",
    operationId: "requestStepUpEmail",
    summary: "Mail a step-up link to this Account's own address; answers the address, shortened",
    security: "session",
    status: 200,
    response: stepUpEmailRequestResponseSchema,
    handlerRateLimited:
      "`rate_limited`: too many links asked for from this network or for this address in the last " +
      "minute. `Retry-After` carries the wait in seconds and `details.retry_after_seconds` repeats it.",
  },
  {
    method: "POST",
    path: STEP_UP_EMAIL_CONFIRM_PATH,
    surface: "dashboard",
    operationId: "confirmStepUpEmail",
    summary: "Spend a step-up link from the session and browser it was minted for, and make that session recent again",
    security: "session",
    status: 200,
    requestBody: stepUpEmailConfirmSchema,
    response: stepUpEmailConfirmResponseSchema,
  },
  {
    method: "GET",
    path: `${AUTH_BASE_PATH}/google/callback`,
    surface: "dashboard",
    operationId: "completeSignIn",
    summary: "Complete sign-in and issue the session and CSRF cookies",
    // The other unauthenticated write; the credential is the single-use sealed
    // `state` + PKCE pair.
    security: "none",
    status: 302,
    responseNote: NO_BODY,
  },
  {
    method: "GET",
    path: SIGN_IN_METHODS_PATH,
    surface: "dashboard",
    operationId: "readSignInMethods",
    summary: "Which ways in this server offers — Google, email, or both [on-prem package]",
    security: "none",
    status: 200,
    response: signInMethodsResponseSchema,
  },
  // ── Sign-in by email  ────────────────────────
  //
  // `confirm`'s **request** schema comes from `packages/contract` rather than from a controller DTO,
  // which is the exception to the rule in this file's header. The reason that rule exists — the
  // contract's Device request schemas describe the prototype server — does not apply: it was written
  // for this server, `auth.controller.ts` validates with exactly it, and its one field is a single
  // word, so the case edge is the identity function. `request`'s body stopped qualifying with
  // `tips_opt_out`, two words, and follows the header's rule: the DTO schema
  // `auth.controller.ts` validates with, renamed by the edge.
  {
    method: "POST",
    path: EMAIL_SIGN_IN_REQUEST_PATH,
    surface: "dashboard",
    operationId: "requestEmailSignIn",
    summary: "Ask for a sign-in link by email. Always answers 200, whatever the address is",
    // Public, and deliberately **not** an unauthenticated write: the token is stateless, so this
    // touches no row at all [D4].
    security: "none",
    status: 200,
    requestBody: emailSignInRequestBodySchema,
    response: emailSignInRequestResponseSchema,
    handlerRateLimited:
      "`rate_limited`: too many sign-in links requested from this network in the last minute. " +
      "`Retry-After` carries the wait in seconds and `details.retry_after_seconds` repeats it [D3].",
  },
  {
    method: "POST",
    path: EMAIL_SIGN_IN_CONFIRM_PATH,
    surface: "dashboard",
    operationId: "confirmEmailSignIn",
    summary: "Spend a sign-in link and issue the session and CSRF cookies",
    // The fourth unauthenticated write; the
    // credential is the single-use sealed token from the message.
    security: "none",
    status: 200,
    requestBody: emailSignInConfirmSchema,
    response: emailSignInConfirmResponseSchema,
    handlerRateLimited:
      "`rate_limited`: possible when the token names a new address and the per-IP account-creation " +
      "limit refuses to create it. Not the link's fault — it is released rather than " +
      "spent, and works again once `details.retry_after_seconds` has passed.",
  },
  {
    method: "GET",
    path: `${AUTH_BASE_PATH}/session`,
    surface: "dashboard",
    operationId: "readSession",
    summary: "Who this session belongs to, and when it expires",
    security: "session",
    status: 200,
    response: authSessionResponseSchema,
  },
  {
    method: "POST",
    path: `${AUTH_BASE_PATH}/logout`,
    surface: "dashboard",
    operationId: "logout",
    summary: "Delete this session row and expire its cookie",
    security: "session",
    status: 204,
    responseNote: NO_BODY,
  },
  {
    method: "POST",
    path: `${AUTH_BASE_PATH}/sessions/terminate-all`,
    surface: "dashboard",
    operationId: "terminateAllSessions",
    summary: "Terminate every session of this Account, including this one",
    security: "session",
    status: 200,
    response: terminateAllSessionsResponseSchema,
  },
  // ── The connect path  ─────────────────────────────────────────
  //
  // Under `/api/dashboard/*` like the rest of this surface. The dashboard
  // effort decided what that is spelled as. and the one routing table for the
  // domain the landing page. the SPA and this api share routes `/api` and nothing else to the
  // server. so at the root they were unreachable through it.
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/catalog`,
    surface: "dashboard",
    operationId: "readCatalog",
    summary: "Every registered Source, including the ones this deploy cannot connect",
    security: "session",
    status: 200,
    response: catalogResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections`,
    surface: "dashboard",
    operationId: "createConnection",
    summary: "Create a Connection in `connecting` and mint the provider's authorize URL",
    security: "session",
    status: 201,
    requestBody: createConnectionSchema,
    response: createConnectionResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/token`,
    surface: "dashboard",
    operationId: "connectWithToken",
    connectionLimitReached: true,
    summary: "Connect a Source by pasting a credential you already hold. No redirect",
    security: "session",
    status: 201,
    requestBody: connectWithTokenSchema,
    response: connectWithTokenResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/database`,
    surface: "dashboard",
    operationId: "connectDatabase",
    connectionLimitReached: true,
    summary:
      "Connect a database with a login you fill in: host, port, name, user, password, TLS. The route is probed " +
      "before anything is written; `409` names the mistake, `429 rate_limited` past the Account's probe window. " +
      "No redirect [postgres-connector spec §8.2]",
    security: "session",
    status: 201,
    requestBody: connectDatabaseSchema,
    response: connectDatabaseResponseSchema,
    handlerRateLimited:
      "`rate_limited`: this Account has run its database checks for the window (30 per 10 minutes by " +
      "default, with the edit route). `details.retry_after_seconds` says when the window ends " +
      "[postgres-connector spec §8.4].",
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/database`,
    surface: "dashboard",
    operationId: "editDatabase",
    connectionTariffPaused: true,
    summary:
      "Edit or repair a database login in place: a new password, a new TLS block, or nothing — an empty body " +
      "checks the stored login again. Absent means keep; nothing about the stored login is served back. The " +
      "merged login is probed before anything is written; `409` names the mistake, `invalid_transition` for a " +
      "Connection being set up or disconnected, `429 rate_limited` past the Account's probe window " +
      "[postgres-connector spec §8.5]",
    security: "session",
    status: 200,
    requestBody: editDatabaseSchema,
    response: editDatabaseResponseSchema,
    handlerRateLimited:
      "`rate_limited`: this Account has run its database checks for the window (30 per 10 minutes by " +
      "default, with the create route). `details.retry_after_seconds` says when the window ends " +
      "[postgres-connector spec §8.4].",
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/token`,
    surface: "dashboard",
    operationId: "reconnectWithToken",
    connectionTariffPaused: true,
    connectionLimitReached: true,
    summary: "Replace a Connection's pasted credential. Binds no new account",
    security: "session",
    status: 200,
    requestBody: reconnectWithTokenSchema,
    response: connectWithTokenResponseSchema,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/config`,
    surface: "dashboard",
    operationId: "readConnectionConfig",
    summary: "One Connection's configuration, granted scopes and sync facts — the editor's read",
    security: "session",
    status: 200,
    response: connectionSchema,
  },
  {
    method: "PUT",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/config`,
    surface: "dashboard",
    operationId: "updateConnectionConfig",
    connectionTariffPaused: true,
    summary:
      "Change a Connection's in-Source selection and per-node settings (the reserved `node_settings`, a list of " +
      "`{ node, key, value }`). The write deletes nothing",
    security: "session",
    status: 200,
    requestBody: updateConnectionConfigSchema,
    response: updateConnectionConfigResponseSchema,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/browse`,
    surface: "dashboard",
    operationId: "browseConnection",
    connectionTariffPaused: true,
    summary: "One page of the tree inside a Source. `?node=<id>&page_token=<t>`, both optional",
    security: "session",
    status: 200,
    response: browseResponseSchema,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/pairing`,
    surface: "dashboard",
    operationId: "readPairing",
    summary: "The owner gate's switch, the paired account and the add-to-group link. Never a code",
    security: "session",
    status: 200,
    response: pairingStateResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/pairing`,
    surface: "dashboard",
    operationId: "createPairingLink",
    connectionTariffPaused: true,
    summary: "Mint a one-time, fifteen-minute pairing link. Step-up gated; `Cache-Control: no-store`",
    security: "session",
    status: 201,
    requestBody: createPairingLinkSchema,
    response: createPairingLinkResponseSchema,
  },
  {
    method: "PUT",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/pairing`,
    surface: "dashboard",
    operationId: "setOwnerGate",
    connectionTariffPaused: true,
    summary: "Turn the owner gate's switch on or off. Step-up gated in both directions; answers the pairing read",
    security: "session",
    status: 200,
    requestBody: setOwnerGateSchema,
    response: pairingStateResponseSchema,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/admissions`,
    surface: "dashboard",
    operationId: "readAdmissions",
    summary: "The group list: every group a bot has heard from, with its state and the Source's sentences. No chat ids",
    security: "session",
    status: 200,
    response: admissionsResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/admissions/:group/leave`,
    surface: "dashboard",
    operationId: "leaveGroup",
    summary: "The bot leaves one group from the list. Nothing is deleted; adding the bot again resumes it",
    security: "session",
    status: 204,
    responseNote: NO_BODY,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key`,
    surface: "dashboard",
    operationId: "readVaultSshKey",
    summary: "The Vault's SSH keys: `current`, and `previous` during a rotation. Public halves only; makes no key",
    security: "session",
    status: 200,
    response: vaultSshKeysResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key`,
    surface: "dashboard",
    operationId: "ensureVaultSshKey",
    summary: "Make the Vault's one SSH key if it has none, and answer the keys either way. Idempotent",
    security: "session",
    status: 200,
    response: ensuredVaultSshKeysResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key/regenerate`,
    surface: "dashboard",
    operationId: "regenerateVaultSshKey",
    summary:
      "Make a new `current` key and keep the old one as `previous`. `409 previous_key_exists` while `previous` " +
      "exists; with no key at all, the same as ensure",
    security: "session",
    status: 200,
    response: ensuredVaultSshKeysResponseSchema,
  },
  {
    method: "DELETE",
    path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key/previous`,
    surface: "dashboard",
    operationId: "retireVaultSshKey",
    summary: "Retire the Vault's old SSH key. Bastions that still have only its line stop letting us in",
    security: "session",
    status: 204,
    responseNote: NO_BODY,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/reauthorize`,
    surface: "dashboard",
    operationId: "reauthorizeConnection",
    connectionTariffPaused: true,
    summary: "Mint an authorize URL for a Connection that already exists. Binds no new account",
    security: "session",
    status: 200,
    requestBody: reauthorizeSchema,
    response: reauthorizeResponseSchema,
  },
  {method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/operation-permissions`, surface: "dashboard", operationId: "sourcePermissionProfiles", summary: "List Source-declared owner permission profiles", security: "session", status: 200, response: sourcePermissionCatalogSchema},
  {method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/operation-permissions`, surface: "dashboard", operationId: "upgradeSourcePermissions", summary: "Explicit owner profile choice starts the existing provider OAuth flow; provider rollback is not promised", security: "session", status: 200, requestBody: operationPermissionUpgradeSchema, response: sourcePermissionUpgradeResponseSchema},
  {
    method: "GET",
    path: OAUTH_CALLBACK_PATH,
    surface: "dashboard",
    operationId: "completeConnect",
    summary: "Where the provider returns. Redirects to the SPA and carries the outcome in the query",
    security: "none",
    status: 302,
    responseNote: "No body: a `302` to `PUBLIC_ORIGIN` carrying the outcome as query parameters.",
  },
  {
    method: "GET",
    path: MICROSOFT_ADMIN_CONSENT_START_PATH,
    surface: null,
    operationId: "startMicrosoftAdminConsent",
    summary: "Sends a Microsoft tenant administrator to the admin-consent screen",
    security: "none",
    status: 302,
    responseNote: "No body: a `302` to Microsoft. `404` when the Microsoft OAuth client is not configured.",
  },
  {
    method: "GET",
    path: MICROSOFT_ADMIN_CONSENT_PATH,
    surface: null,
    operationId: "completeMicrosoftAdminConsent",
    summary: "Where Microsoft returns the administrator. A fixed HTML page, nothing from the query is shown",
    security: "none",
    status: 200,
    responseNote: "A fixed HTML page, `Cache-Control: no-store`.",
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/connections`,
    surface: "dashboard",
    operationId: "readConnections",
    summary: "The whole Sources screen in one call: the Vault line and every Connection",
    security: "session",
    status: 200,
    response: dashboardConnectionsResponseSchema,
  },
  {method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/quota-selection`, surface: "dashboard", operationId: "readQuotaSelection",
    summary: "Current owned quota choices and material fingerprint; Cache-Control: no-store", security: "session", status: 200, response: quotaSelectionResponseSchema},
  {method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/quota-selection`, surface: "dashboard", operationId: "confirmQuotaSelection",
    summary: "Confirm the exact-cap choice once, or return authoritative current state; Cache-Control: no-store", security: "session", status: 200,
    requestBody: quotaSelectionBodySchema, response: quotaSelectionResponseSchema, connectionSelectionStale: true},
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id`,
    surface: "dashboard",
    operationId: "readConnection",
    summary: "One Connection",
    security: "session",
    status: 200,
    response: dashboardConnectionDetailResponseSchema,
  },
  {
    method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/reread-history`,
    surface: "dashboard", operationId: "rereadHistory", security: "session", status: 202,
    summary: "Durably reread the selected Slack archive on Device demand; no provider preflight",
    requestBody: rereadHistorySchema, response: rereadHistoryResponseSchema,
    handlerRateLimited: "History reread accepts one manual launch per 24 elapsed hours; Retry-After and details.next_manual_at name the next permitted launch.",
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/connections/:id/disconnect`,
    surface: "dashboard",
    operationId: "disconnectConnection",
    summary: "Disconnect a Source, delete the files it exported, and say what became of the grant",
    security: "session",
    status: 200,
    requestBody: disconnectConnectionSchema,
    response: disconnectResponseSchema,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/devices`,
    surface: "dashboard",
    operationId: "readDevices",
    summary: "The Devices screen: this Vault's Devices with last-known client_kind and server-owned scope_edit_supported, then pending Setup codes",
    security: "session",
    status: 200,
    response: dashboardDevicesResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/setup-codes`,
    surface: "dashboard",
    operationId: "mintSetupCode",
    summary: "Mint a Setup code. The plaintext is in this response and in no other",
    security: "session",
    status: 200,
    requestBody: mintSetupCodeSchema,
    response: mintSetupCodeResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/setup-codes/:setupCodeId/cancel`,
    surface: "dashboard",
    operationId: "cancelSetupCode",
    summary: "Cancel a pending Setup code",
    security: "session",
    status: 200,
    response: cancelSetupCodeResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/devices/:deviceId/revoke`,
    surface: "dashboard",
    operationId: "revokeDevice",
    summary: "Revoke one Device's token",
    security: "session",
    status: 200,
    requestBody: revokeDeviceSchema,
    requestBodyOptional: true,
    response: revokeDeviceResponseSchema,
  },
  {method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/devices/:deviceId/scope`, surface: "dashboard", operationId: "replaceDeviceScope", summary: "Replace an eligible Standard Device scope; applied through subsequent Sync", security: "session", status: 200, requestBody: replaceDeviceScopeSchema, response: replaceDeviceScopeResponseSchema},
  {
    method: "PUT",
    path: `${DASHBOARD_API_BASE_PATH}/devices/:deviceId/name`,
    surface: "dashboard",
    operationId: "renameDevice",
    summary: "Rename one Device. The name is display only; the answer is the name as stored",
    security: "session",
    status: 200,
    requestBody: renameDeviceSchema,
    response: renameDeviceResponseSchema,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/account`,
    surface: "dashboard",
    operationId: "readAccount",
    summary:
      "The Settings screen's account line: the email, when the Account was created, analytics objection, and remembered onboarding plan choice",
    security: "session",
    status: 200,
    response: dashboardAccountResponseSchema,
  },
  {
    method: "PUT",
    path: `${DASHBOARD_API_BASE_PATH}/account/plan-choice`,
    surface: "dashboard",
    operationId: "completePlanChoice",
    summary: "Remember an owned Free choice idempotently; verifies current plan without changing subscriptions",
    security: "session",
    status: 200,
    requestBody: completePlanChoiceRequestSchema,
    response: completePlanChoiceResponseSchema,
  },
  {
    method: "PUT",
    path: `${DASHBOARD_API_BASE_PATH}/account/analytics`,
    surface: "dashboard",
    operationId: "setAnalyticsObjection",
    summary: "Object to product analytics for this Account, or withdraw the objection; the answer is the stored time",
    security: "session",
    status: 200,
    requestBody: setAnalyticsObjectionRequestSchema,
    response: setAnalyticsObjectionResponseSchema,
  },
  {
    method: "GET",
    path: DASHBOARD_VAULTS_PATH,
    surface: "dashboard",
    operationId: "listVaults",
    summary: "The Account's Vaults, oldest first, and the one this Session shows",
    security: "session",
    status: 200,
    response: dashboardVaultsResponseSchema,
  },
  {
    method: "POST",
    path: DASHBOARD_VAULTS_PATH,
    surface: "dashboard",
    operationId: "createVault",
    summary: "Create a Vault in this Account. The Session stays on the Vault it shows",
    security: "session",
    status: 201,
    requestBody: createVaultRequestSchema,
    response: vaultEntrySchema,
  },
  {
    method: "PATCH",
    path: `${DASHBOARD_VAULTS_PATH}/:vaultId`,
    surface: "dashboard",
    operationId: "renameVault",
    summary: "Rename one Vault of this Account. The Session stays on the Vault it shows",
    security: "session",
    status: 200,
    requestBody: renameVaultRequestSchema,
    response: vaultEntrySchema,
  },
  {
    method: "DELETE",
    path: `${DASHBOARD_VAULTS_PATH}/:vaultId`,
    surface: "dashboard",
    operationId: "deleteVault",
    summary: "Delete the Vault this Session shows, never Main, with its Sources, Devices and data; every Session on it moves to Main",
    security: "session",
    status: 204,
    responseNote: NO_BODY,
  },
  {
    method: "PUT",
    path: DASHBOARD_CURRENT_VAULT_PATH,
    surface: "dashboard",
    operationId: "switchVault",
    summary: "Move this Session onto another Vault of the Account",
    security: "session",
    status: 204,
    requestBody: switchVaultSchema,
    responseNote: NO_BODY,
  },
  {
    method: "GET",
    path: `${DASHBOARD_API_BASE_PATH}/sessions`,
    surface: "dashboard",
    operationId: "listSessions",
    summary: "The Account's signed-in browsers, newest first, the caller's own marked current",
    security: "session",
    status: 200,
    response: dashboardSessionsResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/sessions/:sessionId/revoke`,
    surface: "dashboard",
    operationId: "revokeSession",
    summary: "Sign one browser session of this Account out. Revoking the caller's own clears its cookie",
    security: "session",
    status: 200,
    response: revokeSessionResponseSchema,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/analytics/events`,
    surface: "dashboard",
    operationId: "recordAnalyticsEvent",
    summary: "Report a catalog click to product analytics, sent as this session's Account. The event set is closed",
    security: "session",
    status: 204,
    requestBody: recordAnalyticsEventSchema,
    responseNote: NO_BODY,
  },
  {
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/analytics/source-requests`,
    surface: "dashboard",
    operationId: "requestSource",
    summary: "Report a Source missing from the catalog to product analytics, sent as this session's Account",
    security: "session",
    status: 204,
    requestBody: requestSourceRequestSchema,
    responseNote: NO_BODY,
  },

  // ── In neither document ──────────────────────────────────────────────────────────────────────
  // Liveness, called by an orchestrator with no credential of any kind. It is not part of either
  // principal's surface, and a third document holding one probe would be a document nobody opens.
  // It is listed here anyway, because the test below requires *every* registered route to have an
  // entry — an operation left out of both documents is a decision, and this is where it is written.
  {
    method: "GET",
    path: "/health",
    surface: null,
    operationId: "health",
    summary: "Liveness. Touches no infrastructure",
    security: "none",
    status: 200,
    responseNote: "In neither published document.",
  },
  // Where Telegram delivers. Telegram's dialect, not our wire: its body is
  // a Bot API `Update` read as bytes, and the answer is an empty `200` or the house envelope. Neither
  // principal calls it, so neither document holds it — listed so that is a decision written down.
  {
    method: "POST",
    path: TELEGRAM_WEBHOOK_PATH,
    surface: null,
    operationId: "receiveTelegramUpdate",
    summary: "Telegram delivers one update for one bot, authenticated by its webhook secret header",
    security: "none",
    status: 200,
    responseNote: "In neither published document: Telegram's dialect, not our wire.",
  },
  // The desktop's download button. Neither
  // principal calls it — it is reached by a browser with no session and no Device token, clicking a
  // link — so it is listed here for the same reason `/health` is: every registered route needs an
  // entry, and an operation left out of both documents is a decision written down rather than a gap.
  {
    method: "GET",
    path: DOWNLOAD_MAC_API_PATH,
    surface: null,
    operationId: "downloadMac",
    summary: "Redirect to the current Release's macOS .dmg, resolved from GitHub and cached for ten minutes",
    security: "none",
    status: 302,
    responseNote: "No body: a 302 to a GitHub asset URL, or to the Releases page on failure. In neither published document.",
  },
  {method:"GET",path:"/api/dashboard/billing",surface:"dashboard",operationId:"readBilling",summary:"Own billing and Platform access facts",security:"session",status:200,response:billingSummaryResponseSchema},
  {method:"POST",path:"/api/dashboard/billing/prices",surface:"dashboard",operationId:"previewBillingPrices",summary:"Preview configured localized recurring prices excluding tax",security:"session",status:200,requestBody:billingPricesRequestSchema,response:billingPricesResponseSchema},
  {method:"POST",path:"/api/dashboard/billing/checkout",surface:"dashboard",operationId:"createBillingCheckout",summary:"Reserve one server-selected recurring purchase",security:"session",status:200,requestBody:billingCheckoutRequestSchema,response:billingCheckoutResponseSchema},
  {method:"POST",path:"/api/dashboard/billing/checkout/cancel",surface:"dashboard",operationId:"cancelBillingCheckout",summary:"Verify cancellation of the owned checkout",security:"session",status:200,requestBody:billingCheckoutCancelRequestSchema,response:billingCheckoutCancelResponseSchema},
  {method:"POST",path:"/api/dashboard/billing/portal",surface:"dashboard",operationId:"createBillingPortal",summary:"Generate a bound-customer portal after step-up",security:"session",status:200,requestBody:billingPortalRequestSchema,response:billingPortalResponseSchema},
  {method:"GET",path:"/api/dashboard/billing/portal",surface:"dashboard",operationId:"redirectBillingPortal",summary:"Redirect to a fresh bound-customer portal after step-up",security:"session",status:302,responseNote:"No-store redirect; stale authentication redirects to the fixed billing confirmation page."},
  {method:"GET",path:"/api/dashboard/billing/transactions/:id/invoice",surface:"dashboard",operationId:"redirectBillingInvoice",summary:"Open a fresh inline PDF for an owned completed nonzero transaction",security:"session",status:302,responseNote:"No-store redirect; invoice PDF links are never persisted."},
  {method:"GET",path:"/api/billing/paddle/config",surface:null,operationId:"readPublicPaddleConfig",summary:"Publishable payment-page configuration without Account data",security:"none",status:200,response:billingPublicConfigResponseSchema},
  {method:"POST",path:"/api/billing/paddle/webhook",surface:null,operationId:"receivePaddleWebhook",summary:"Durable exact-byte authenticated provider ingress",security:"none",status:200,responseNote:"Provider signature required; no browser principal or CSRF."},

  {
    method: "GET",
    path: DOWNLOAD_WINDOWS_API_PATH,
    surface: null,
    operationId: "downloadWindows",
    summary: "Redirect to the current Release's Windows .exe, resolved from GitHub and cached for ten minutes",
    security: "none",
    status: 302,
    responseNote: "No body: a 302 to a GitHub asset URL, or to the Releases page on failure. In neither published document.",
  },
];
