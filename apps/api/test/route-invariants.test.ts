import { type Server, request as httpRequest } from "node:http";
import { TELEGRAM_WEBHOOK_PATH } from "@moat8/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap } from "../src/main.api.js";
import { pushDeliveryOf } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { RATE_LIMITED_OPERATIONS, rateLimitFor } from "../src/platform/http/rate-limit.operations.js";
import { type RegisteredRoute, boundHttpRoutes, registeredRoutes, routeKey, routeLabel } from "./support/route-table.js";

/**
 * **The route inventory, as a test rather than as a document**.
 *
 * A document listing every endpoint and its authentication is out of date the first time someone
 * adds a route. This file is the same list, held where it fails the build: every route the api
 * entrypoint registers appears below by name, with what it is — `guarded` or `public` — and the
 * suite goes red on any drift in either direction.
 *
 * Three properties, and they are separate on purpose:
 *
 * 1. **The list is complete.** Two independent walks of the route table (Nest's container and
 *    Express's own router stack) must agree with each other and with `INVENTORY`. A route added
 *    anywhere, by anyone, with or without a marker, turns this red.
 * 2. **The marker matches reality.** `@Public()` where the inventory says public, absent where it
 *    says guarded — and then *proved by request*: every guarded route answers `401` to a caller
 *    with no credential. Metadata that says "guarded" while the guard is not installed does not
 *    survive this.
 * 3. Asserted by name so that adding a
 *    third is a deliberate edit here and not a side effect somewhere else.
 *
 * ## The `@Public()` count, reconciled honestly — **and the budget deliberately raised to six**
 *
 * Device
 * redeem and the one OIDC callback. A *write* is not every unauthenticated
 * route. What exists today:
 *
 * | Route | Public? | Writes? |
 * |---|---|---|
 * | `GET /health` | yes | no — liveness, reads nothing, and the orchestrator has no credential |
 * | `GET /api/auth/google/start` | yes | no — mints a sealed cookie, touches no row |
 * | `GET /api/auth/methods` | yes | no — two booleans from configuration [on-prem package] |
 * | `GET /api/auth/google/callback` | yes | **yes** — §1.4's first unauthenticated write |
 * | `POST /api/device/redeem` | yes | **yes** — §1.4's second |
 * | `GET /api/oauth/callback` | yes | **yes** — the third, and see below |
 * | `POST /api/auth/email/request` | yes | no — mints a sealed token and sends mail, touches no row |
 * | `POST /api/auth/email/confirm` | yes | **yes** — the fourth, and see below |
 * | `POST /api/telegram/webhook` | yes | **yes** — the fifth, and the first standing credential |
 * | `POST /api/billing/paddle/webhook` | yes | **yes** — the sixth, authenticated by Paddle signature |
 * | `GET /api/download/mac` | yes | no — a download button, reading only `ConfigService` and GitHub's own API |
 *
 * ## ⚠ The third, and the justification, which is not a shrug
 *
 * **`GET /api/oauth/callback` is `@Public()`**. This file previously said the budget was "exactly spent" and
 * that a third "is a decision someone has to defend by editing `PUBLIC_WRITES` and saying which
 * single-use credential authorises it". This is that edit, and here is that defence.
 *
 * Two landed ADRs disagreed. Citing the
 * ADR that requires the opposite. **This file had already picked a side without noticing**. it read
 * §1.4's *"one OIDC callback"* as `/api/auth/google/callback`. so §1.4's own named route had no slot left,
 * and the route that took its slot was not the one it named.
 *
 * The deciding argument is not that bookkeeping. It is that **a session cookie buys nothing here**:
 * `SameSite=Lax` attaches it to a top-level GET navigation by design, which is precisely why
 * `no-state-changing-get.test.ts` exists — so requiring a session on a callback reached by a
 * top-level redirect adds no CSRF protection whatsoever. What §5 actually wanted from `userRequired`
 * (*"a guessed or stolen `state` fails on the wrong person returning"*) is a property of the
 * **record**, which names its Vault and its Connection; a session would be a second copy of a fact
 * the record already holds, and a copy that can be missing (a different browser profile, a private
 * window, ITP) is a flow that fails intermittently and looks like a flaky product.
 *
 * A server-side row we
 * burn with one conditional write, rather than a value in the user's possession.
 *
 * And a two-step GET-then-POST (it puts an authorization code in a URL the client handles. and adds
 * a third step that can be abandoned).
 *
 * ## ⚠ The fourth: `POST /api/auth/email/confirm`, and what buys it
 *
 * The paragraph above said a fourth *"is not an omission this file can absorb. Same rule, same
 * place."* This is that edit, and this is the defence.
 *
 * Not instead of it,
 * and not a password, which stays removed rather than deferred. A person who cannot reach their
 * Google account has, today, no way in at all, and every route that could give them one is by
 * definition a route they reach with no credential.
 *
 * **Its single-use credential is the strongest kind this list holds that a person can carry**: a
 * sealed AES-256-GCM payload, keyed from `SESSION_SECRET`, carrying a `purpose` label that a sealed
 * value from anywhere else in this system fails, an `exp` fifteen minutes out, and a `jti` that
 * `confirm` **burns by inserting it into a unique index** — one conditional write, so two clicks
 * cannot both win, exactly the shape `/api/oauth/callback` and `POST /api/device/redeem` use. It is
 * unguessable in the sense the Setup code is not (which is why `rate-limit.operations.ts` gives it
 * `"none"` and says so), and unlike the sign-in `state` cookie it does not survive its first use.
 *
 * **A session cookie could not have replaced any of that**, which is the same argument the third
 * entry turns on: the caller is a browser with no session, and that is the whole situation.
 *
 * **`POST /api/auth/email/request` is public and is *not* a write, and that is load-bearing rather
 * than lucky**. The token is stateless — sealed, not stored — so asking for a link inserts
 * nothing, which is what keeps this budget at four and what stops a stranger filling a table by
 * typing addresses. If a future change ever gives `request` a row to write, it becomes a fifth
 * unauthenticated write and belongs in this paragraph, not in a diff nobody reads.
 *
 * ## ⚠ The fifth: `POST /api/telegram/webhook`, and the first standing credential
 *
 *  The paragraph
 * above said a fifth *"is not an omission this file can absorb"*. This is that edit, and this is the
 * defence — and it is a different defence from the four before it, because **Telegram's protocol
 * offers only a standing secret**: a push is delivered again and again to one registered address, so
 * a credential burned on first use would refuse the second message. What stands in for single use:
 *
 * - the secret is **256 bits**, minted by us, so it cannot be guessed and a rate limit would add
 *   nothing (`rate-limit.operations.ts` says `"none"` and why);
 * - it is **stored only as its SHA-256**, so a database read leaks no usable secret;
 * - it is **re-minted at every `setWebhook`** — connect, replacement, and the same token pasted again,
 *   which is the Owner's rotation button — and **dies with its row at disconnect**;
 * - it travels in a **header**, never a URL, and is never logged;
 * - **every failure answers one `404`**, byte for byte the router's own, so a scanner learns nothing;
 * - the write it authorises is **confined to one Connection's store**, and **the answer never carries
 *   stored data back**.
 *
 * No IP allowlist: the ranges are Telegram's to change, and the header is the authentication.
 *
 * ## The sixth: `POST /api/billing/paddle/webhook`, and provider-authenticated receipt
 *
 * Paddle has no browser Session. The endpoint authenticates a timestamped HMAC over the exact raw
 * request bytes using the configured endpoint secret, before parsing or committing an event. Its
 * durable inbox deduplicates event IDs; a receipt schedules trusted reconciliation and does not
 * make the payload itself proof of access.
 * A missing or invalid signature is refused by the receiver even though the route is `@Public()`.
 *
 * A **seventh** unauthenticated *write* is not an omission this file can absorb. Same rule, same place.
 *
 * ## The public reads, named rather than waved through
 *
 * `/health` is the route an orchestrator's liveness probe calls with no credential of any kind, and
 * `/api/auth/google/start` is where sign-in begins, so requiring a credential on either is a
 * contradiction rather than a hardening. `GET /api/download/mac`
 *  joins them for the third reason a read is
 * public rather than the first two's: it is the desktop's download button, and the object it points
 * at — a public Release asset on GitHub — carries no more protection behind a session than in front
 * of one. It reads no row of ours; the only state it touches is a ten-minute in-process cache of an
 * answer GitHub already gives out for free.
 */

type Access = "public" | "guarded";

interface InventoryEntry {
  readonly label: string;
  readonly key: string;
  readonly access: Access;
  /** `true` only where the route may change server state — see `no-state-changing-get.test.ts`. */
  readonly writes: boolean;
}

const INVENTORY: readonly InventoryEntry[] = [
  {label: "GET /api/oauth/authorize", key: "OauthController.authorize", access: "public", writes: true},
  {label: "GET /api/oauth/authorize/:uid", key: "OauthController.resume", access: "guarded", writes: true},
  {label: "POST /api/oauth/token", key: "OauthController.token", access: "public", writes: true},
  {label: "POST /api/oauth/revoke", key: "OauthController.revoke", access: "public", writes: true},
  {label: "GET /api/oauth/jwks", key: "OauthController.jwks", access: "public", writes: false},
  {label: "GET /api/oauth/.well-known/openid-configuration", key: "OauthController.discovery", access: "public", writes: false},
  {label: "GET /api/oauth/interactions/:uid", key: "OauthController.landing", access: "public", writes: false},
  {label: "GET /api/oauth/interactions/:uid/details", key: "OauthController.details", access: "guarded", writes: true},
  {label: "POST /api/oauth/interactions/:uid/decision", key: "OauthController.decision", access: "guarded", writes: true},
  {label: "GET /api/platform/source-connections/:connectionId/operations/:operationId/attempts/:attemptId", key: "SourceOperationsController.status", access: "guarded", writes: true},
  {label: "GET /api/dashboard/connections/:id/operation-permissions", key: "ConnectionsController.operationPermissions", access: "guarded", writes: false},
  {label: "POST /api/dashboard/connections/:id/operation-permissions", key: "ConnectionsController.upgradeOperationPermissions", access: "guarded", writes: true},
  {label: "GET /api/platform/source-connections", key: "SourceOperationsController.connections", access: "guarded", writes: false},
  {label: "GET /api/platform/source-connections/:connectionId/operations", key: "SourceOperationsController.catalog", access: "guarded", writes: false},
  {label: "POST /api/platform/source-connections/:connectionId/operations/:operationId", key: "SourceOperationsController.invoke", access: "guarded", writes: true},
  {label: "GET /api/platform/connections", key: "PlatformController.connections", access: "guarded", writes: false},
  {label: "POST /api/platform/setup-codes", key: "PlatformController.setupCode", access: "guarded", writes: true},
  {label:"GET /api/billing/paddle/config",key:"BillingPublicController.config",access:"public",writes:false},
  {label:"GET /api/dashboard/billing",key:"BillingController.summary",access:"guarded",writes:false},
  {label:"GET /api/dashboard/billing/portal",key:"BillingController.portalRedirect",access:"guarded",writes:false},
  {label:"GET /api/dashboard/billing/transactions/:id/invoice",key:"BillingController.invoiceRedirect",access:"guarded",writes:false},
  {label:"POST /api/dashboard/billing/prices",key:"BillingController.prices",access:"guarded",writes:true},
  {label:"POST /api/dashboard/billing/checkout",key:"BillingController.checkout",access:"guarded",writes:true},
  {label:"POST /api/dashboard/billing/checkout/cancel",key:"BillingController.cancel",access:"guarded",writes:true},
  {label:"POST /api/dashboard/billing/portal",key:"BillingController.portal",access:"guarded",writes:true},
  {label:"POST /api/billing/paddle/webhook",key:"PaddleWebhookController.receive",access:"public",writes:true},
  // Retire the Vault's old SSH key — the surface's first `DELETE`, and so
  // the first line of this sorted table. Guarded like the three other key routes; none is step-up gated.
  {
    label: "DELETE /api/dashboard/vault/ssh-key/previous",
    key: "VaultSshKeyController.retire",
    access: "guarded",
    writes: true,
  },
  { label: "GET /api/auth/google/callback", key: "AuthController.callback", access: "public", writes: true },
  { label: "GET /api/auth/google/start", key: "AuthController.start", access: "public", writes: false },
  { label: "GET /api/auth/google/step-up", key: "AuthController.stepUp", access: "guarded", writes: false },
  // The same step-up in a window of its own. Guarded like its sibling:
  // it confirms the session that opened it and nothing else.
  {
    label: "GET /api/auth/google/step-up/window",
    key: "AuthController.stepUpWindow",
    access: "guarded",
    writes: false,
  },
  { label: "GET /api/auth/methods", key: "AuthController.methods", access: "public", writes: false },
  { label: "GET /api/auth/session", key: "AuthController.session", access: "guarded", writes: false },
  // The Dashboard surface's reads, in path order, from two efforts that now share one prefix.
  //
  // False` an invariant with a name. an open dashboard tab is
  // not a demand signal, and must never keep a Vault warm.  `catalog`, `browse` and `config` are the connect path's, under the same
  // prefix since the two surfaces were collapsed.
  //
  // Every one is `writes: false`, and — unlike a label somebody types — that is *proved* by
  // `no-state-changing-get.test.ts` walking their call graphs. It matters most for `browse`, which
  // reaches a provider through the Source Runtime and must still not touch a row.
  {label: "GET /api/dashboard/apps", key: "DashboardAppsController.list", access: "guarded", writes: false},
  {label: "POST /api/dashboard/apps/:clientId/revoke", key: "DashboardAppsController.revoke", access: "guarded", writes: true},
  { label: "GET /api/dashboard/account", key: "DashboardAccountController.read", access: "guarded", writes: false },
  { label: "GET /api/dashboard/catalog", key: "ConnectionsController.catalog", access: "guarded", writes: false },
  {
    label: "GET /api/dashboard/connections",
    key: "DashboardConnectionsController.list",
    access: "guarded",
    writes: false,
  },
  {
    label: "GET /api/dashboard/connections/:id",
    key: "DashboardConnectionsController.read",
    access: "guarded",
    writes: false,
  },
  // The group list: no id in the answer but each group's row id.
  {
    label: "GET /api/dashboard/connections/:id/admissions",
    key: "TelegramAdmissionsController.read",
    access: "guarded",
    writes: false,
  },
  {
    label: "GET /api/dashboard/connections/:id/browse",
    key: "ConnectionsController.browse",
    access: "guarded",
    writes: false,
  },
  {
    label: "GET /api/dashboard/connections/:id/config",
    key: "ConnectionsController.one",
    access: "guarded",
    writes: false,
  },
  // The pairing panel's read; polled while a link is live, and it
  // carries no code.
  {
    label: "GET /api/dashboard/connections/:id/pairing",
    key: "TelegramPairingController.read",
    access: "guarded",
    writes: false,
  },
  {label: "GET /api/dashboard/connections/quota-selection", key: "DashboardConnectionsController.quotaSelection", access: "guarded", writes: false},
  { label: "GET /api/dashboard/devices", key: "DashboardDevicesController.list", access: "guarded", writes: false },
  { label: "GET /api/dashboard/sessions", key: "DashboardAccountController.sessions", access: "guarded", writes: false },
  { label: "GET /api/dashboard/vaults", key: "DashboardVaultsController.list", access: "guarded", writes: false },
  { label: "POST /api/dashboard/vaults", key: "DashboardVaultsController.create", access: "guarded", writes: true },
  { label: "PATCH /api/dashboard/vaults/:vaultId", key: "DashboardVaultsController.rename", access: "guarded", writes: true },
  { label: "DELETE /api/dashboard/vaults/:vaultId", key: "DashboardVaultsController.remove", access: "guarded", writes: true },
  { label: "PUT /api/dashboard/vaults/current", key: "DashboardVaultsController.switchTo", access: "guarded", writes: true },
  // The Vault key panel's read: public halves only, and it makes no key —
  // ensure is the `POST` beside it.
  { label: "GET /api/dashboard/vault/ssh-key", key: "VaultSshKeyController.read", access: "guarded", writes: false },
  // The Device's two reads. Both are `writes: false` and both are *proved* so by
  // `no-state-changing-get.test.ts`, which walks their call graphs — download in particular, whose
  // whole design point is that a miss is reported through `POST /api/device/prepare` rather than
  // repaired by the GET that noticed it.
  { label: "GET /api/device/files/download", key: "FilesController.download", access: "guarded", writes: false },
  { label: "GET /api/device/instructions", key: "InstructionsController.snapshot", access: "guarded", writes: false },
  { label: "GET /api/device/manifest", key: "ManifestController.page", access: "guarded", writes: false },
  // The desktop's download button. Public and
  // `writes: false` — it reads `ConfigService` and asks GitHub which Release is current, and touches
  // no row of ours either way.
  { label: "GET /api/download/mac", key: "DownloadController.mac", access: "public", writes: false },
  { label: "GET /api/download/windows", key: "DownloadController.windows", access: "public", writes: false },
  // ⚠ The third unauthenticated write. And the ruling that authorised it.
  { label: "GET /api/oauth/callback", key: "OauthCallbackController.callback", access: "public", writes: true },
  { label: "GET /api/oauth/microsoft/admin-consent/start", key: "MicrosoftAdminConsentController.start", access: "public", writes: false },
  { label: "GET /api/oauth/microsoft/admin-consent", key: "MicrosoftAdminConsentController.landing", access: "public", writes: false },
  // Last, because it is the one route outside `/api`: liveness for the orchestrator, which reaches
  // the container directly rather than through the domain's router [`platform/health.controller.ts`].
  { label: "GET /health", key: "HealthController.check", access: "public", writes: false },
  // The second door. `confirm` is the fourth
  // unauthenticated write — see the ⚠ paragraph in the header — and `request` is `writes: false`
  // because the token is stateless: asking for a link touches no row at all.
  {
    label: "POST /api/auth/email/confirm",
    key: "AuthController.confirmEmailSignIn",
    access: "public",
    writes: true,
  },
  {
    label: "POST /api/auth/email/request",
    key: "AuthController.requestEmailSignIn",
    access: "public",
    writes: false,
  },
  { label: "POST /api/auth/logout", key: "AuthController.logout", access: "guarded", writes: true },
  {
    label: "POST /api/auth/sessions/terminate-all",
    key: "AuthController.terminateAllSessions",
    access: "guarded",
    writes: true,
  },
  // The step-up by email. Guarded, unlike the sign-in link.
  // `request` writes nothing — the token is stateless, as the sign-in link's is; `confirm` burns its
  // `jti` and moves `authenticated_at`.
  {
    label: "POST /api/auth/step-up/email/confirm",
    key: "AuthController.confirmStepUpEmail",
    access: "guarded",
    writes: true,
  },
  {
    label: "POST /api/auth/step-up/email/request",
    key: "AuthController.requestStepUpEmail",
    access: "guarded",
    writes: false,
  },
  // The catalog click, sent on to PostHog as the session's Account.
  {
    label: "POST /api/dashboard/analytics/events",
    key: "DashboardAnalyticsController.record",
    access: "guarded",
    writes: true,
  },
  // A Source the catalog lacks, sent on to PostHog the same way.
  {
    label: "POST /api/dashboard/analytics/source-requests",
    key: "DashboardAnalyticsController.requestSource",
    access: "guarded",
    writes: true,
  },
  // `create` and `reauthorize` both answer `{authorize_url}` and neither redirects:
  // the caller is an XHR, and a 302 followed by `fetch` would hand the SPA Google's consent HTML as
  // a response body. The server mints the URL, the browser travels.
  { label: "POST /api/dashboard/connections", key: "ConnectionsController.create", access: "guarded", writes: true },
  // The Owner's *Leave*: the bot leaves one group; `never` step-up gated.
  {
    label: "POST /api/dashboard/connections/:id/admissions/:group/leave",
    key: "TelegramAdmissionsController.leave",
    access: "guarded",
    writes: true,
  },
  // The third connect path's edit and repair — the create's sibling below:
  // guarded, a write, `never` step-up gated, its probe counted against the same per-Account window.
  {
    label: "POST /api/dashboard/connections/:id/database",
    key: "ConnectionsController.editDatabase",
    access: "guarded",
    writes: true,
  },
  // Step-up gated  — it hard-deletes the Connection's Manifest
  // rows and bumps the version, so from a stolen session it removes files from every Device. **One
  // disconnect**: both efforts built one, and this is the survivor.
  {
    label: "POST /api/dashboard/connections/:id/reread-history",
    key: "SlackHistoryController.reread", access: "guarded", writes: true,
  },
  {
    label: "POST /api/dashboard/connections/:id/disconnect",
    key: "ConnectionsController.disconnect",
    access: "guarded",
    writes: true,
  },
  // *Create link*: step-up gated, and the one answer that carries a
  // pairing code — inside the link, stored only as its hash.
  {
    label: "POST /api/dashboard/connections/:id/pairing",
    key: "TelegramPairingController.createLink",
    access: "guarded",
    writes: true,
  },
  {
    label: "POST /api/dashboard/connections/:id/reauthorize",
    key: "ConnectionsController.reauthorize",
    access: "guarded",
    writes: true,
  },
  // The second creation path, as **two** routes rather than
  // an optional field on the create above: step-up gating is keyed on method plus path, so one route
  // is one entry in `step-up.operations.ts` and one decision — and these two are the first pair whose
  // gating could not be inherited from a sibling. Both are `never`, both guarded, and neither
  // redirects: the credential arrives in a body and nothing third-party is ever contacted by the
  // browser.
  {
    label: "POST /api/dashboard/connections/:id/token",
    key: "ConnectionsController.reconnectWithToken",
    access: "guarded",
    writes: true,
  },
  // The third connect path's create: a database login in a body, the
  // token create's sibling — guarded, a write, `never` step-up gated. Its probe is limited per Account
  // inside the service, not by the interceptor's list.
  {
    label: "POST /api/dashboard/connections/database",
    key: "ConnectionsController.connectDatabase",
    access: "guarded",
    writes: true,
  },
  {label: "POST /api/dashboard/connections/quota-selection", key: "DashboardConnectionsController.confirmQuotaSelection", access: "guarded", writes: true},
  {
    label: "POST /api/dashboard/connections/token",
    key: "ConnectionsController.connectWithToken",
    access: "guarded",
    writes: true,
  },
  // The Dashboard API's own writes. They moved here from `/setup-codes`
  // and `/devices/:deviceId/revoke` when the JSON surface took its `/api/dashboard/*` prefix. Their entries in `step-up.operations.ts` moved with them and their gating did not
  // change.
  {
    label: "POST /api/dashboard/devices/:deviceId/revoke",
    key: "DashboardDevicesController.revoke",
    access: "guarded",
    writes: true,
  },
  {
    label: "POST /api/dashboard/sessions/:sessionId/revoke",
    key: "DashboardAccountController.revokeSession",
    access: "guarded",
    writes: true,
  },
  { label: "POST /api/dashboard/setup-codes", key: "DashboardDevicesController.mint", access: "guarded", writes: true },
  {
    label: "POST /api/dashboard/setup-codes/:setupCodeId/cancel",
    key: "DashboardDevicesController.cancelSetupCode",
    access: "guarded",
    writes: true,
  },
  // Ensure (idempotent: the Vault's one key, made if absent) and
  // regenerate (the old key moves to `previous`). Both write, both guarded, neither step-up gated.
  { label: "POST /api/dashboard/vault/ssh-key", key: "VaultSshKeyController.ensure", access: "guarded", writes: true },
  {
    label: "POST /api/dashboard/vault/ssh-key/regenerate",
    key: "VaultSshKeyController.regenerate",
    access: "guarded",
    writes: true,
  },
  // The Device's one data-plane write: it enqueues preparation and re-confirms the
  // Buffer window for content that turned out to be present — both of which are writes, on the verb
  // where a write is allowed. That is precisely why the download beside it does neither.
  { label: "POST /api/device/prepare", key: "PrepareController.prepare", access: "guarded", writes: true },
  // The demand signal. True` and it must be. a pulse stamps
  // `last_pulse_at` and enqueues a refresh, which is exactly why it is a POST.
  { label: "POST /api/device/pulse", key: "PulseController.pulse", access: "guarded", writes: true },
  { label: "POST /api/device/redeem", key: "DeviceApiController.redeem", access: "public", writes: true },
  // A Device revoking *itself*, with its own token, and one segment rather than `device/revoke`:
  // the base already names the surface. The Dashboard's revoke is a different principal doing a
  // different thing, and it is under `/api/dashboard` [`packages/contract/src/paths.ts`].
  { label: "POST /api/device/revoke", key: "DeviceApiController.revokeSelf", access: "guarded", writes: true },
  // ⚠ The fifth unauthenticated write, and the first with a standing credential — see the header. Telegram delivers here with the secret header and nothing else.
  { label: "POST /api/telegram/webhook", key: "TelegramWebhookController.receive", access: "public", writes: true },
  // The Usage analytics switch writes the one column of the Account
  // that the person sets — guarded, a write, never gated.
  {
    label: "PUT /api/dashboard/account/analytics",
    key: "DashboardAccountController.setAnalytics",
    access: "guarded",
    writes: true,
  },
  { label: "PUT /api/dashboard/account/plan-choice", key: "DashboardAccountController.completePlanChoice", access: "guarded", writes: true },
  // `PUT` and not `PATCH`: a partial merge into a `jsonb` bag whose shape the
  // server does not know is ambiguity nobody can resolve later. **It deletes nothing** — it sets
  // `force_full_next_read`, and reconciliation removes what did not come back.
  {
    label: "PUT /api/dashboard/connections/:id/config",
    key: "ConnectionsController.updateConfig",
    access: "guarded",
    writes: true,
  },
  // The owner gate's switch, *Collect only groups I'm in*: step-up gated in
  // both directions, and it writes the switch alone.
  {
    label: "PUT /api/dashboard/connections/:id/pairing",
    key: "TelegramPairingController.setSwitch",
    access: "guarded",
    writes: true,
  },
  {
    label: "PUT /api/dashboard/devices/:deviceId/scope",
    key: "DashboardDevicesController.replaceScope",
    access: "guarded",
    writes: true,
  },
  // Renaming writes the one display-only column of a Device row — guarded, a write, never gated.
  {
    label: "PUT /api/dashboard/devices/:deviceId/name",
    key: "DashboardDevicesController.rename",
    access: "guarded",
    writes: true,
  },
];

/** The whole public list, by name. Adding a ninth means editing this line on purpose. */
const PUBLIC_ROUTES = [
  "GET /api/oauth/authorize",
  "GET /api/oauth/interactions/:uid",
  "POST /api/oauth/token",
  "POST /api/oauth/revoke",
  "GET /api/oauth/jwks",
  "GET /api/oauth/.well-known/openid-configuration",
  "GET /api/billing/paddle/config",
  "POST /api/billing/paddle/webhook",
  "GET /api/auth/google/callback",
  "GET /api/auth/google/start",
  "GET /api/auth/methods",
  "GET /api/download/mac",
  "GET /api/download/windows",
  "GET /api/oauth/callback",
  "GET /api/oauth/microsoft/admin-consent/start",
  "GET /api/oauth/microsoft/admin-consent",
  "GET /health",
  "POST /api/auth/email/confirm",
  "POST /api/auth/email/request",
  "POST /api/device/redeem",
  "POST /api/telegram/webhook",
];

/**
 * Unauthenticated *writes*, raised from two to three.a and
 * the user's ruling of 2026-08-05, and **from three to four by the magic link**. Each of the four carries its own single-use credential — a
 * `state` + PKCE pair sealed into a browser cookie, a Setup code that is destroyed by being used, an
 * `oauth_states` row burned by one conditional write, and a sealed 15-minute token whose `jti` is
 * burned by an insert into a unique index — **and from four to five by Telegram's webhook**, whose credential is the first *standing* one: a 256-bit secret matched
 * by hash, re-minted at every registration and dead at disconnect.
 *
 * Paddle receipt is the sixth, authenticated by a timestamped signature over its exact raw bytes.
 * The header carries the justification, because the count alone is not one.
 */
const PUBLIC_WRITES = [
  "GET /api/oauth/authorize",
  "POST /api/oauth/token",
  "POST /api/oauth/revoke",
  "POST /api/billing/paddle/webhook",
  "GET /api/auth/google/callback",
  "GET /api/oauth/callback",
  "POST /api/auth/email/confirm",
  "POST /api/device/redeem",
  "POST /api/telegram/webhook",
];

const ENV_KEYS = [
  "NODE_ENV",
  "API_PORT",
  "API_HOST",
  "METRICS_PORT",
  "METRICS_HOST",
  "DATABASE_URL",
  "SESSION_SECRET",
  "CREDENTIAL_ENCRYPTION_KEY",
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  "GOOGLE_OIDC_ISSUER_URL",
  "PUBLIC_ORIGIN",
  // The outbound address guard's two variables, validated at boot.
  "OUTBOUND_GUARD_ALLOW",
  "OUTBOUND_DNS_SERVERS",
] as const;

const saved: Record<string, string | undefined> = {};
let app: Awaited<ReturnType<typeof bootstrap>>;
let baseUrl: string;
let routes: RegisteredRoute[];

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.API_PORT = "0";
  // Loopback, because port 0 alone is not isolation: a socket is *(address, port)*, so an
  // unspecified bind and a `127.0.0.1` bind on one number both succeed and the more specific one
  // takes the traffic [`test/support/ephemeral-server.ts`; `harness-ports.test.ts`].
  process.env.API_HOST = "127.0.0.1";
  process.env.SESSION_SECRET = "route-invariants-secret-that-is-long-enough";
  process.env.PUBLIC_ORIGIN = "https://vault.test";
  // So the public sign-in start answers its ordinary 302 rather than a configuration error — the
  // assertion is about the guard letting it through, and a 500 would pass it for the wrong reason.
  process.env.GOOGLE_OIDC_CLIENT_ID = "route-invariants-client";
  process.env.GOOGLE_OIDC_CLIENT_SECRET = "route-invariants-secret";

  // No `DATABASE_URL`: every assertion below is answered by the guard, before any handler and
  // before any query. A denial that needed a database would be a denial that fails open when the
  // database is unreachable.
  app = await bootstrap();
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") throw new Error("the api entrypoint did not bind a TCP port");
  baseUrl = `http://127.0.0.1:${address.port}`;
  routes = registeredRoutes(app);
});

afterAll(async () => {
  await app.close();
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function entryFor(route: RegisteredRoute): InventoryEntry | undefined {
  return INVENTORY.find((candidate) => candidate.label === routeLabel(route));
}

describe("every registered route is guarded or @Public()", () => {
  it("registers exactly the routes the inventory names, and nothing else", () => {
    // Both directions in one assertion: a new route is a member of the left side and not the
    // right; a deleted route is the reverse. Either way the diff names the route.
    expect(routes.map(routeLabel)).toEqual(INVENTORY.map((entry) => entry.label).sort());
    expect(routes.map(routeKey)).toEqual([...INVENTORY].sort((a,b)=>a.label.localeCompare(b.label)).map((entry) => entry.key));
  });

  it("binds in Express exactly what the module container claims — no route arrives by another door", () => {
    expect(boundHttpRoutes(app)).toEqual(routes.map(routeLabel));
  });

  it("marks each route the way the inventory says, and every public one carries a reason", () => {
    for (const route of routes) {
      const entry = entryFor(route);
      expect(entry, `${routeLabel(route)} is not in the inventory`).toBeDefined();
      const access: Access = route.publicReason === null ? "guarded" : "public";
      expect(access, `${routeLabel(route)} is marked ${access}`).toBe(entry?.access);
      if (route.publicReason !== null) expect(route.publicReason.trim().length).toBeGreaterThan(20);
    }
  });

  it("denies every guarded route to a caller with no credential — the guard, not the handler", async () => {
    const guarded = routes.filter((route) => route.publicReason === null);
    expect(guarded.length).toBeGreaterThan(0);

    for (const route of guarded) {
      const response = await fetch(`${baseUrl}${route.path}`, { method: route.method, redirect: "manual", ...(route.method === "POST" ? {headers: {"content-type": "application/json"}, body: "{}"} : {}) });
      if (["BillingController.portalRedirect", "BillingController.invoiceRedirect"].includes(routeKey(route))) {
        expect(response.status, `${routeLabel(route)} should send an anonymous browser to sign-in`).toBe(302);
        expect(response.headers.get("location")).toBe("/app/sign-in");
        continue;
      }
      expect(response.status, `${routeLabel(route)} should deny an anonymous caller`).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized", message: "Authentication required" });
    }
  });

  it("answers every public route without a credential", async () => {
    for (const route of routes.filter((candidate) => candidate.publicReason !== null)) {
      const response = await fetch(`${baseUrl}${route.path}`, { method: route.method, redirect: "manual", ...(route.method === "POST" ? {headers: {"content-type": "application/json"}, body: "{}"} : {}) });
      // Not "200": `/api/auth/google/callback` with no `code` is a `400`, which is the *handler*
      // answering — which is the property. What may not happen is the guard turning it away.
      if(route.path==="/api/billing/paddle/webhook")expect(response.status).toBe(401);
      else expect([401, 403], `${routeLabel(route)} should be reachable anonymously`).not.toContain(response.status);
    }
  });
});

describe("the @Public() list", () => {
  it("has exactly these members, by name", () => {
    const publicRoutes = routes.filter((route) => route.publicReason !== null).map(routeLabel);
    expect(publicRoutes).toEqual([...PUBLIC_ROUTES].sort());
  });

  it("contains exactly the unauthenticated writes, including OAuth token/revoke and pending consent", () => {
    const publicWrites = INVENTORY.filter((entry) => entry.access === "public" && entry.writes).map(
      (entry) => entry.label,
    ).sort();
    expect(publicWrites).toEqual([...PUBLIC_WRITES].sort());
  });
});

/** A route that skips the tab's Vault check  is a decision, so it is named. */
describe("the routes exempt from the tab's Vault check", () => {
  it("are exactly sign-out and terminate-all", () => {
    expect(routes.filter((route) => route.anyVault).map(routeKey).sort()).toEqual([
      "AuthController.logout",
      "AuthController.terminateAllSessions",
    ]);
  });
});

/**
 * **The rate-limit list, held to the same standard as the `@Public()` one**.
 *
 * A limit on an unauthenticated route is not a nicety there: it is the whole of what stands between
 * a stranger and unlimited attempts at a credential. So the property asserted here is not *redeem is
 * limited* — that would pass while a fourth public route arrived with nothing at all — but **every
 * public route has an explicit answer**, whether that answer is a policy or a written-down `"none"`.
 *
 * The second assertion is the one that survives a refactor: an entry whose route no longer exists is
 * a limit that stopped applying the day somebody moved a path, which is the failure mode
 * `step-up.operations.ts` has its own version of and the reason both lists key on the string Nest
 * registers.
 */
describe("the rate-limit list", () => {
  it("gives every public route an explicit answer — a policy, or a reason it needs none", () => {
    for (const route of routes.filter((candidate) => candidate.publicReason !== null)) {
      const policy = rateLimitFor(route.method, route.path);
      expect(policy, `${routeLabel(route)} is public and appears in no rate-limit entry`).toBeDefined();
    }
  });

  it("limits the one route whose credential is short enough to guess, and says so", () => {
    const limited = RATE_LIMITED_OPERATIONS.filter((operation) => operation.policy !== "none");
    expect(limited.map((operation) => `${operation.route.method} ${operation.route.path}`)).toEqual([
      "POST /api/device/redeem",
    ]);
    for (const operation of RATE_LIMITED_OPERATIONS) {
      expect(operation.why.trim().length, `${operation.id} has no reason`).toBeGreaterThan(20);
    }
  });

  it("names no route this server does not register", () => {
    const registered = new Set(routes.map(routeLabel));
    for (const operation of RATE_LIMITED_OPERATIONS) {
      const label = `${operation.route.method} ${operation.route.path}`;
      expect(registered.has(label), `${operation.id} names ${label}, which is not a route`).toBe(true);
    }
  });
});

/**
 * **A push Source's delivery lands on a route this server serves**. The registry cannot see the router, so this is the tooth as a test: every registered
 * `pushOnly` plugin's endpoint path is a public `POST` route here. A plugin declaring a path nobody
 * mounted would register a webhook that answers every delivery `404`, and Telegram would retry a
 * day and then drop them all.
 */
describe("a push Source's endpoint path", () => {
  it("is a registered public POST route for every pushOnly plugin", () => {
    const publicPosts = new Set(
      routes.filter((route) => route.publicReason !== null && route.method === "POST").map((route) => route.path),
    );
    const push = app
      .get(SourceRegistry)
      .list()
      .flatMap((plugin) => {
        const delivery = pushDeliveryOf(plugin.enumeration);
        return delivery ? [{ sourceType: plugin.sourceType, path: delivery.endpointPath }] : [];
      });

    expect(push.map((entry) => entry.sourceType)).toContain("telegram");
    for (const entry of push) {
      expect(publicPosts.has(entry.path), `${entry.sourceType} delivers to ${entry.path}, which no public POST serves`).toBe(
        true,
      );
    }
  });
});

/**
 * **Telegram's webhook refuses a secret header that cannot be ours before it asks any database**. This suite boots with no
 * `DATABASE_URL`, so the database handle throws on first use: a well-formed secret here answers `500`,
 * because looking it up needs the database — which is what makes every `404` below proof that its
 * branch touched none. And each `404` is byte for byte the router's own answer for a path that does
 * not exist, so a stranger cannot tell a bad secret from a missing route.
 */
describe("Telegram's webhook, before any database", () => {
  const WELL_FORMED = "A".repeat(43);

  /** A POST with each header as its own line — `fetch` would fold a repeated header into one. */
  const post = (path: string, headers: Record<string, string | string[]>): Promise<{ status: number; body: string; type: string | undefined }> =>
    new Promise((resolve, reject) => {
      const outgoing = httpRequest(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), type: incoming.headers["content-type"] }),
        );
        incoming.on("error", reject);
      });
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify({ update_id: 1, message: { message_id: 1 } }));
    });

  it("answers a missing, malformed or repeated secret with the unknown route's own 404, touching no database", async () => {
    const unknownRoute = await post("/api/telegram/nope", {});
    expect(unknownRoute.status).toBe(404);
    expect(JSON.parse(unknownRoute.body)).toEqual({ error: "not_found", message: "Not found" });

    const header = "x-telegram-bot-api-secret-token";
    const cases: readonly [string, Record<string, string | string[]>][] = [
      ["no header", {}],
      ["an empty header", { [header]: "" }],
      ["42 characters", { [header]: "A".repeat(42) }],
      ["44 characters", { [header]: "A".repeat(44) }],
      ["a character outside base64url", { [header]: `${"A".repeat(42)}=` }],
      ["the header twice, each well-formed", { [header]: [WELL_FORMED, WELL_FORMED] }],
    ];
    for (const [what, headers] of cases) {
      const answer = await post(TELEGRAM_WEBHOOK_PATH, headers);
      expect(answer, what).toEqual(unknownRoute);
    }
  });

  it("reads raw on the webhook's own path only — a path below it is parsed like any other route", async () => {
    // Malformed JSON: the global parser refuses it before routing, so a path that no raw reader took
    // answers the parser's `400`, exactly as an unknown Dashboard path does.
    const send = (path: string): Promise<Response> =>
      fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    const dashboard = await send("/api/dashboard/nope");
    const below = await send(`${TELEGRAM_WEBHOOK_PATH}/below`);

    expect(dashboard.status).toBe(400);
    expect([below.status, await below.text()]).toEqual([dashboard.status, await dashboard.text()]);
  });

  it("needs the database for a well-formed secret — so the 404s above never reached it", async () => {
    const answer = await post(TELEGRAM_WEBHOOK_PATH, { "x-telegram-bot-api-secret-token": WELL_FORMED });
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.body)).toEqual({ error: "internal_error", message: "Internal server error" });
  });
});
