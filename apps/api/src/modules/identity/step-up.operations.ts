import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  DASHBOARD_CURRENT_VAULT_PATH,
  DASHBOARD_VAULTS_PATH,
  DEVICE_API_BASE_PATH,
  DOWNLOAD_MAC_API_PATH,
  DOWNLOAD_WINDOWS_API_PATH,
  EMAIL_SIGN_IN_CONFIRM_PATH,
  EMAIL_SIGN_IN_REQUEST_PATH,
  SIGN_IN_METHODS_PATH,
  MICROSOFT_ADMIN_CONSENT_PATH,
  MICROSOFT_ADMIN_CONSENT_START_PATH,
  OAUTH_CALLBACK_PATH,
  STEP_UP_EMAIL_CONFIRM_PATH,
  STEP_UP_EMAIL_REQUEST_PATH,
  STEP_UP_PATH,
  STEP_UP_WINDOW_PATH,
  TELEGRAM_WEBHOOK_PATH,
} from "@moat8/contract";
import { routePatternMatches } from "../../platform/http/route-pattern.js";

/**
 * **The list**. One guard, one list, one place — and this file is the place.
 *
 * ## Why this is data and not a decorator
 *
 * A `@RequiresStepUp()` on a handler would let *the endpoint* decide whether it is sensitive. Here the decision
 * is a row, the guard is the only reader, and adding a future operation is one line.
 *
 * ## Both columns are written down, and the right-hand one is the point
 *
 * A defensive
 * action that stops working in the moment it is needed is not a control. They are listed here with
 * their reason so that "tightening" one later is an edit to a decision, not a tweak — and
 * `test/step-up-operations.test.ts` asserts each of them, by name, is still `never`.
 *
 * ## Operations that have no route yet
 *
 * §6's table named things this layer had not built, and they were listed anyway with `route: null`:
 * the decision existed then and the later ticket fills in one field rather than re-reading the ADR
 * and re-deciding. That has now paid off three times.
 *
 * One entry is still `route: null`: `delete-account`, which waits on the Account lifecycle decision.
 * An entry whose route is `null` gates nothing, because nothing can call it.
 *
 * ## ⚠ And once, the payoff ran the other way
 *
 * The pasted-token routes are the first operations added here whose gating could **not** be read off
 * a sibling. `connect-connection` is `never`-gated for one stated reason, and that reason simply does
 * not exist on a path with no consent screen — so a route that had been folded into the existing
 * create would have inherited an inventory line that was false about it. That is precisely why they
 * are two routes: **gating is keyed on method plus path**, so one route is one entry is one decision.
 * They were `step-up` first and are `never` now, and that is exactly one word per entry.
 */

/**
 * Where a refused gated operation is sent to become a step-up. One string: the guard
 * puts it in the refusal, and the entry below is the route it names.
 *
 * It lives in `packages/contract` and is re-exported here so this file still reads as the one
 * inventory — there is still one place the route is named.
 */
export { STEP_UP_PATH };

export type StepUpGating = "step-up" | "never";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface OperationRoute {
  readonly method: HttpMethod;
  /**
   * The path **as Nest registers it**, including `:params` — the same string the route-table test
   * reads back off the router, so a typo here is a red test rather than a silently ungated route.
   */
  readonly path: string;
}

export interface SensitiveOperation {
  readonly id: string;
  readonly gating: StepUpGating;
  /** `null` until the operation has a route. Filling it in is the one-line registration. */
  readonly route: OperationRoute | null;
  readonly why: string;
}

/**
 * The inventory. Every route this server registers must appear here with an explicit gating —
 * `test/step-up-operations.test.ts` walks the router and fails on any route that does not, so a new
 * sensitive endpoint cannot arrive ungated by being forgotten.
 */
export const SENSITIVE_OPERATIONS: readonly SensitiveOperation[] = [
  {
    id: "edit-device-scope",
    gating: "step-up",
    route: { method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/devices/:deviceId/scope` },
    why: "Owner replacement of durable Device access requires recent authentication.",
  },
  {id: "revoke-application", route: {method: "POST", path: `${DASHBOARD_API_BASE_PATH}/apps/:clientId/revoke`}, gating: "never", why: "Defensive owner disconnect requires Session and CSRF without recent authentication."},
  {id: "oauth-authorize", route: {method: "GET", path: "/api/oauth/authorize"}, gating: "never", why: "Starts pending consent; grants no application access."},
  {id: "oauth-resume", route: {method: "GET", path: "/api/oauth/authorize/:uid"}, gating: "never", why: "Completes only a bound owner-approved provider interaction."},
  {id: "oauth-token", route: {method: "POST", path: "/api/oauth/token"}, gating: "never", why: "Confidential client, single-use code and S256 authenticate exchange."},
  {id: "oauth-revoke", route: {method: "POST", path: "/api/oauth/revoke"}, gating: "never", why: "Defensive authorization revoke authenticates the confidential client and token ownership."},
  {id: "oauth-jwks", route: {method: "GET", path: "/api/oauth/jwks"}, gating: "never", why: "Public verification keys."},
  {id: "oauth-discovery", route: {method: "GET", path: "/api/oauth/.well-known/openid-configuration"}, gating: "never", why: "Public capability metadata."},
  {id: "oauth-interaction", route: {method: "GET", path: "/api/oauth/interactions/:uid"}, gating: "never", why: "Interaction-cookie bound fixed consent landing, available before owner sign-in."},
  {id: "oauth-details", route: {method: "GET", path: "/api/oauth/interactions/:uid/details"}, gating: "never", why: "Read pending consent and bind its first authenticated owner; creates no access."},
  {id: "oauth-decision", route: {method: "POST", path: "/api/oauth/interactions/:uid/decision"}, gating: "step-up", why: "Creates durable whole-Vault application access; explicit Session, CSRF and recent authentication required."},
  {id: "source-connections", route: {method: "GET", path: "/api/platform/source-connections"}, gating: "never", why: "Live application bearer with sources:execute; local metadata only."},
  {id: "source-operation-catalog", route: {method: "GET", path: "/api/platform/source-connections/:connectionId/operations"}, gating: "never", why: "Live application bearer with sources:execute; local metadata only."},
  {id: "source-read", route: {method: "POST", path: "/api/platform/source-connections/:connectionId/operations/:operationId"}, gating: "never", why: "Explicit owner consent grants sources:execute; immutable attachment and live authority rechecked before every dispatch."},
  {id: "source-attempt", route: {method: "GET", path: "/api/platform/source-connections/:connectionId/operations/:operationId/attempts/:attemptId"}, gating: "never", why: "Live application bearer only; metadata recovery never admits provider work."},
  {id: "source-permission-profiles", route: {method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/operation-permissions`}, gating: "never", why: "Owner Session reads its own declared permission profiles; metadata grants no access."},
  {id: "upgrade-source-permissions", route: {method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/operation-permissions`}, gating: "never", why: "Owner Session/CSRF and the provider consent screen verify this explicit choice, as for reconnect."},
  {id: "platform-connections", route: {method: "GET", path: "/api/platform/connections"}, gating: "never", why: "Application bearer with connections:read; denies deleting Accounts."},
  {id: "platform-setup-code", route: {method: "POST", path: "/api/platform/setup-codes"}, gating: "never", why: "Explicit owner consent already grants devices:create; live application bearer and authorization required."},

  // ── Gated  ────────────────────────────────────────────────────
  {
    id: "mint-setup-code",
    gating: "step-up",
    // L2 built the handler as `DevicesController.mint` on `/setup-codes`.  The gating did not move with it, which is
    // the whole point of the list being data — a route can change its path without anybody
    // re-deciding whether it is sensitive.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/setup-codes` },
    why: "From a stolen session it yields a durable credential that outlives the victim's logout.",
  },
  {
    id: "disconnect-connection",
    gating: "step-up",
    // **The
    // gating did not move, and its justification got stronger rather than weaker**. so from a stolen session this now removes a person's files from
    // every Device they own, with no undo and no second confirmation anywhere in the stack.
    //
    // There were briefly two of these, one per effort. The path below is the survivor, and the fact
    // that the gating outlived the collapse untouched is the point of the list being data: a route
    // can change its path, or absorb another, without anybody re-deciding whether it is sensitive.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/disconnect` },
    why:
      "Destructive and irreversible: it hard-deletes the Connection's Manifest rows and bumps the version, so " +
      "every Device deletes those files from disk.",
  },
  {
    id: "create-pairing-link",
    gating: "step-up",
    // With the token routes
    // ungated, this is what keeps a bot connected from a stolen session from collecting anything: no
    // group is collected while the gate is on and no account is paired. The step-up is taken when
    // *Create link* is pressed, before the link is minted, and the person returns to the bot's page.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/pairing` },
    why:
      "From a stolen session it binds the attacker's Telegram account as the one whose groups the Vault " +
      "collects.",
  },
  {
    id: "switch-owner-gate",
    gating: "step-up",
    // *Collect only
    // groups I'm in*, in **both** directions: gating is per route, and turning the gate on is not an
    // emergency action a window could delay at the wrong moment. Turning it off is what a stolen session
    // would want — the web client shows the plugin's warning before either gate is reached.
    route: { method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/pairing` },
    why:
      "Turning it off lets anyone who can add the bot put a group into the Vault.",
  },
  {
    id: "delete-account",
    gating: "step-up",
    // The gating for it is not open, and is recorded here now.
    route: null,
    why: "Deleting the Account is irreversible and requires recent authentication.",
  },

  // ── Never gated  — a decision, not an oversight ───────────────
  {
    id: "log-out",
    gating: "never",
    route: { method: "POST", path: `${AUTH_BASE_PATH}/logout` },
    why: "Defensive. Never gate the action a person takes when they want to be signed out.",
  },
  {
    id: "terminate-all-sessions",
    gating: "never",
    route: { method: "POST", path: `${AUTH_BASE_PATH}/sessions/terminate-all` },
    why: "Defensive: the control someone reaches for when a session may be stolen.",
  },
  {
    id: "revoke-device-token",
    gating: "never",
    // L2 filled this in; the dashboard moved the path under `/api/dashboard/*`  and changed
    // nothing else. And it must not be.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/devices/:deviceId/revoke` },
    why: "Defensive. Never gate the action a person takes when their laptop has just been stolen.",
  },
  {
    id: "cancel-setup-code",
    gating: "never",
    // The sibling of the entry above, and gated the same way for the same reason. Cancelling is what a person does the moment a code has gone somewhere it should not
    // have; sending them round a Google round trip first would be the control failing exactly when
    // it is reached for. It is also strictly *reducing* what exists — the opposite direction from
    // `mint-setup-code` above, which is why the two sit in opposite columns despite touching one row.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/setup-codes/:setupCodeId/cancel` },
    why: "Defensive: it destroys a credential rather than creating one.",
  },
  {
    id: "rename-device",
    gating: "never",
    // A write to a Device row that reaches nothing the Device can read: `devices.name` is display
    // only, never an authorization input and never sent to the Device. The scope and the token — the
    // columns that are the credential — are not in its `set`.
    route: { method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/devices/:deviceId/name` },
    why: "Ordinary use, not an account modification: the name is display only and grants nothing.",
  },
  {
    id: "revoke-own-device-token",
    gating: "never",
    // The same decision on the other surface: a Device revokes *itself* with its own token. It is a second entry rather than a second path on the one above because the
    // two are different operations — one needs a session, the other needs precisely not to.
    route: { method: "POST", path: `${DEVICE_API_BASE_PATH}/revoke` },
    why: "Defensive, and the bounded answer to 'Google is down and the laptop was stolen'.",
  },
  {
    id: "redeem-setup-code",
    gating: "never",
    route: { method: "POST", path: `${DEVICE_API_BASE_PATH}/redeem` },
    why: "Unauthenticated by design: there is no session here whose age could be compared to anything.",
  },
  {
    id: "connect-connection",
    gating: "never",
    // Filled in. §6's reasoning is exact here: the request creates
    // a `connecting` row and mints a URL, and **nothing is granted until the person has been through
    // Google's own screen** — which re-authenticates them far more thoroughly than a one-hour window
    // would. Gating it would put a second prompt in front of a prompt.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections` },
    why: "The provider's own consent screen is the verification.",
  },
  {
    id: "reauthorize-connection",
    gating: "never",
    // The same operation from the other end, and a separate entry rather than a second path on the
    // one above because they are different acts: this one may not bind a new provider account, and
    // it is what a `needs_reconnect` Connection needs to become usable again. Gating it would mean a
    // person whose token expired overnight cannot repair it without a fresh Google round trip
    // *before* the fresh Google round trip.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/reauthorize` },
    why: "The provider's own consent screen is the verification, and this is the repair path.",
  },
  {
    id: "connect-connection-with-token",
    gating: "never",
    // ⚠ **Gated once, and the gate was taken out**. There is no
    // consent screen on this path, so `connect-connection`'s reason does not carry — the answer was
    // given fresh, and it was `step-up`. In use it was a Google round trip in front of a paste, on
    // the one screen where a person is already three minutes into a console this product does not
    // own. The owner took it out; the harm it bought down — attacker-chosen content syncing from a
    // stolen session — is accepted, not overlooked. Putting it back is flipping this word and
    // restoring the SPA's before-field card.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/token` },
    why: "Pasted credentials rely on the provider's credential check.",
  },
  {
    id: "connect-database",
    gating: "never",
    // The third connect path follows the paste's gating: no consent
    // screen, and the owner took the gate off the paste.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/database` },
    why: "The database login's create, gated no harder than the paste it sits beside.",
  },
  {
    id: "edit-database",
    gating: "never",
    // The database login's edit and repair follow its create, as the
    // token repair follows the paste: gating the repair while the create is open would protect nothing.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/database` },
    why: "The repair path out of needs_reconnect for a database login, gated like the create beside it.",
  },
  {
    id: "reconnect-connection-with-token",
    gating: "never",
    // The repair path out of `needs_reconnect`, and it follows the create above: gating the repair
    // while the create is open would protect nothing.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/token` },
    why: "The repair path, and gated no harder than the create it repairs.",
  },
  {
    id: "read-own-catalog",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/catalog` },
    why: "Ordinary use: which Sources this deployment offers, which is public knowledge.",
  },
  {
    id: "read-own-connection-config",
    gating: "never",
    // Two entries stood here — a list and a detail, both at the root — until the connect surface
    // moved under `/api/dashboard/*`. The list is now the dashboard's own, already listed above; this
    // one kept its gating and took the name of what it reads.
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/config` },
    why: "Ordinary use, not an account modification, and it returns no credential.",
  },
  {
    id: "read-own-pairing",
    gating: "never",
    // Polled every three seconds while a link is live, so a
    // gated read would blank the panel mid-pairing. It carries no code — only a hash is kept.
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/pairing` },
    why: "Ordinary use: whose account is linked to a bot, and no credential in the answer.",
  },
  {
    id: "read-own-group-list",
    gating: "never",
    // The groups a bot has heard from, each with its title and
    // sentences, and no id but its own row id.
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/admissions` },
    why:
      "Ordinary use, not an account modification: which groups a bot collects and why, and no credential in the " +
      "answer.",
  },
  {
    id: "leave-own-group",
    gating: "never",
    // The Owner's *Leave*: the bot leaves one group. Nothing is deleted, and adding the bot
    // again undoes it.
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/admissions/:group/leave` },
    why:
      "Ordinary use, not an account modification: it only narrows what is collected, deletes nothing, and adding " +
      "the bot again undoes it.",
  },
  // The Vault's SSH key, four routes and one reason: **nothing leaves** —
  // every answer is a public key — and the one write that can break something, retiring the old key, is
  // repaired by installing the current line on the bastion. A connect form calls ensure the moment SSH is
  // turned on, so a gate there would put a Google round trip in the middle of filling in a form.
  {
    id: "read-own-vault-ssh-key",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key` },
    why:
      "Ordinary use: the Vault's public SSH key and its fingerprint, and no secret in the answer " +
      "[postgres-connector spec §6.3].",
  },
  {
    id: "ensure-vault-ssh-key",
    gating: "never",
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key` },
    why: "Idempotent, and nothing leaves: it answers a public key, made once per Vault [postgres-connector spec §6.3].",
  },
  {
    id: "regenerate-vault-ssh-key",
    gating: "never",
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key/regenerate` },
    why:
      "Nothing leaves and nothing breaks: the old key keeps working as `previous` until retired " +
      "[postgres-connector spec §6.3].",
  },
  {
    id: "retire-vault-ssh-key",
    gating: "never",
    route: { method: "DELETE", path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key/previous` },
    why:
      "Nothing leaves, and a bastion left on the old key is repaired by installing the current line " +
      "[postgres-connector spec §6.3].",
  },
  {
    id: "browse-in-source-tree",
    gating: "never",
    // The read half of `change-in-source-selections`, and gated the same way it is — which is not at
    // all. A person picking folders reads far more of the tree than they select, and a window that
    // expired mid-browse would refuse the next page of a list they were part-way through.
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/browse` },
    why: "Ordinary use: listing what is inside a Source the person has already connected.",
  },
  {
    id: "complete-connect",
    gating: "never",
    // ⚠ It could not be gated even if we wanted it: this route is `@Public()`, so
    // there is no session whose age could be compared to anything — exactly as `redeem-setup-code`
    // has none. What authorises it is the single-use `oauth_states` row, which is a *stronger*
    // credential than a recent session: a server-side record we can burn.
    route: { method: "GET", path: OAUTH_CALLBACK_PATH },
    why: "Unauthenticated by design: its credential is a single-use server-side record.",
  },
  {
    id: "start-microsoft-admin-consent",
    gating: "never",
    route: { method: "GET", path: MICROSOFT_ADMIN_CONSENT_START_PATH },
    why: "Unauthenticated: an administrator's copied link. It only redirects to Microsoft and modifies no Account.",
  },
  {
    id: "complete-microsoft-admin-consent",
    gating: "never",
    route: { method: "GET", path: MICROSOFT_ADMIN_CONSENT_PATH },
    why: "Unauthenticated: it renders a fixed page and modifies no Account.",
  },
  {
    id: "read-own-files",
    gating: "never",
    // As three entries, because "one line per route
    // when those routes exist" turned out to mean three routes. This one keeps the §6 name.
    route: { method: "GET", path: `${DEVICE_API_BASE_PATH}/files/download` },
    why: "Ordinary use, not an account modification.",
  },
  {
    id: "read-own-manifest",
    gating: "never",
    route: { method: "GET", path: `${DEVICE_API_BASE_PATH}/manifest` },
    why: "Ordinary use — the listing a Device syncs against, on a surface with no session at all.",
  },
  {
    id: "read-own-instructions",
    gating: "never",
    route: { method: "GET", path: `${DEVICE_API_BASE_PATH}/instructions` },
    why: "Ordinary use: a Device reads its Vault instructions with its bearer token, on a surface with no session.",
  },
  {
    id: "prepare-own-files",
    gating: "never",
    // A write, and still never gated: step-up compares the age of a *session*, and this surface has
    // none — a Device's bearer token is presented deliberately on every request.
    // Gating it would mean a laptop's sync stopping until somebody visited a browser.
    route: { method: "POST", path: `${DEVICE_API_BASE_PATH}/prepare` },
    why: "Ordinary use: the Device reporting what it could not read, on a surface with no session.",
  },
  {
    id: "change-in-source-selections",
    gating: "never",
    // Filled in — and the gating survives a fair challenge,
    // because **the write deletes nothing**. Narrowing a selection sets `force_full_next_read`. the
    // next read enumerates the narrowed set and reconciliation removes what did not come back. The destructive act is `disconnect`, which is gated.
    route: { method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/config` },
    why: "Ordinary use, not an account modification, and the write itself deletes nothing.",
  },
  {
    id: "pulse-own-vault",
    gating: "never",
    // The most frequent call in the system — every running Device, every ~45s — on a surface with
    // no session for step-up to measure the age of. Gating it would freeze a fleet's freshness
    // behind a browser visit, and it is the *only* trigger for reading a Source, so
    // gating it would silently stop ingestion rather than prompt anybody.
    route: { method: "POST", path: `${DEVICE_API_BASE_PATH}/pulse` },
    why: "Ordinary use: the demand signal a running Device sends, on a surface with no session.",
  },

  // ── The rest of today's surface ──────────────────────────────────────────────────────────────
  // Not in §6's table, because §6 tables *account* operations. They are listed so the inventory is
  // complete and every registered route carries an explicit decision rather than a default.
  {
    id: "health",
    gating: "never",
    route: { method: "GET", path: "/health" },
    why: "Liveness. Reads nothing about an Account.",
  },
  {
    id: "sign-in-methods",
    gating: "never",
    route: { method: "GET", path: SIGN_IN_METHODS_PATH },
    why: "Asked before sign-in. There is no session yet whose age could be compared to anything.",
  },
  {
    id: "start-sign-in",
    gating: "never",
    route: { method: "GET", path: `${AUTH_BASE_PATH}/google/start` },
    why: "Sign-in itself. There is no session yet whose age could be compared to anything.",
  },
  {
    id: "start-step-up",
    gating: "never",
    route: { method: "GET", path: STEP_UP_PATH },
    why: "This route *is* the step-up. Gating it would be a loop with no exit.",
  },
  // ── The other two doors  ───────────────────────────────────────
  // Each *is* the step-up, as `start-step-up` is, so each is `never` for its reason. They are three
  // entries rather than one because they are three routes, and gating is keyed on method plus path.
  {
    id: "start-step-up-window",
    gating: "never",
    route: { method: "GET", path: STEP_UP_WINDOW_PATH },
    why: "The step-up, in a window of its own so the refused screen keeps what was typed. Gating it would be a loop.",
  },
  {
    id: "request-step-up-email",
    gating: "never",
    route: { method: "POST", path: STEP_UP_EMAIL_REQUEST_PATH },
    why: "The step-up by email: it mails the Account's own address and writes nothing. Gating it would be a loop.",
  },
  {
    id: "confirm-step-up-email",
    gating: "never",
    // The half that moves the clock, from the session the link was minted for and no other.
    route: { method: "POST", path: STEP_UP_EMAIL_CONFIRM_PATH },
    why: "The step-up by email: spending the link is what makes the session recent again. Gating it would be a loop.",
  },
  {
    id: "complete-sign-in",
    gating: "never",
    route: { method: "GET", path: `${AUTH_BASE_PATH}/google/callback` },
    why: "Sign-in itself: the flow that sets the clock the window is measured against.",
  },
  {
    id: "read-own-session",
    gating: "never",
    route: { method: "GET", path: `${AUTH_BASE_PATH}/session` },
    why: "Ordinary use, not an account modification.",
  },
  {
    id: "request-email-sign-in",
    gating: "never",
    // ⚠ Could not be gated even if we wanted it: both of these are `@Public()`, so there is no session whose age could be compared to
    // anything — exactly as `redeem-setup-code` and `complete-connect` have none.
    route: { method: "POST", path: EMAIL_SIGN_IN_REQUEST_PATH },
    why: "Sign-in itself, unauthenticated by design: there is no session yet whose age could be measured [D3].",
  },
  {
    id: "confirm-email-sign-in",
    gating: "never",
    // The other half, and a separate entry rather than a second path because they are different
    // acts: one asks for a credential and writes nothing, the other spends one and issues a session
    // — which is the flow that *sets* the clock every step-up window is measured against.
    route: { method: "POST", path: EMAIL_SIGN_IN_CONFIRM_PATH },
    why: "Sign-in itself: the flow that sets the clock the window is measured against [D3, D4].",
  },
  {
    id: "receive-telegram-update",
    gating: "never",
    // `@Public()`: Telegram delivers with the secret header and nothing
    // else, so there is no session whose age could be measured — and no person at the other end.
    route: { method: "POST", path: TELEGRAM_WEBHOOK_PATH },
    why: "Telegram has no session to step up: its credential is the webhook secret header [telegram-connector spec §5].",
  },
  {
    id: "download-mac",
    gating: "never",
    // `@Public()`: a download button has no session to
    // present, and the object it points at — a public Release asset — needs no recent
    // authentication to look at.
    route: { method: "GET", path: DOWNLOAD_MAC_API_PATH },
    why: "Ordinary use, not an account modification, and there is no session here to measure the age of.",
  },
  {
    id: "download-windows",
    gating: "never",
    // `@Public()`: a download button has no session to
    // present, and the object it points at — a public Release asset — needs no recent
    // authentication to look at.
    route: { method: "GET", path: DOWNLOAD_WINDOWS_API_PATH },
    why: "Ordinary use, not an account modification, and there is no session here to measure the age of.",
  },

  // ── The Dashboard API's reads  ──────────────────────────────────────────
  // Four entries rather than one wildcard, because this file is an inventory and a wildcard is the
  // thing an inventory cannot have: a future `/api/dashboard/*` read would inherit a decision nobody
  // made for it. They are all `never` for one reason — gating a *read* would mean a person's screen
  // going blank until they had been back to Google, and none of them modifies anything at all. That reads-write-nothing claim is
  // not taken on trust. an open dashboard is not a demand signal.
  {
    id: "read-connections",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections` },
    why: "Ordinary use: the Sources screen, and it writes nothing.",
  },
  {
    id: "read-quota-selection", gating: "never",
    route: {method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/quota-selection`},
    why: "Read current quota facts; no mutation or provider call.",
  },
  {
    id: "confirm-quota-selection", gating: "never",
    route: {method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/quota-selection`},
    why: "Ordinary source use: a non-destructive one-time tariff choice, authenticated and CSRF protected.",
  },
  {
    id: "read-connection",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/connections/:id` },
    why: "Ordinary use: one Source's own screen, and it writes nothing.",
  },
  {
    id: "read-devices",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/devices` },
    why: "Ordinary use: the list a person checks before revoking, which must not need a round trip first.",
  },
  {
    id: "read-applications",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/apps` },
    why: "Owner review of existing application access requires no recent authentication.",
  },
  {
    id: "read-account",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/account` },
    why: "Ordinary use: the Settings screen's email and sign-up date.",
  },
  {
    id: "complete-plan-choice",
    route: {method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/account/plan-choice`},
    gating: "never",
    why: "Records an owned plan-step choice; changes no subscription or Connection.",
  },
  {
    id: "set-analytics-objection",
    gating: "never",
    // A person's objection to product analytics must be as easy to make as it is to state: a round
    // trip to Google before it would be the control failing exactly when it is reached for. Turning
    // it back on is the same switch, and neither direction touches the Vault or any credential.
    route: { method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/account/analytics` },
    why:
      "Ordinary use and a privacy control: it changes only what our own analytics records about the " +
      "Account, nothing in the Vault.",
  },
  {
    id: "read-vaults",
    gating: "never",
    route: { method: "GET", path: DASHBOARD_VAULTS_PATH },
    why: "Ordinary use: the Account's own Vault names, and no credential in the answer.",
  },
  {
    id: "create-vault",
    gating: "never",
    route: { method: "POST", path: DASHBOARD_VAULTS_PATH },
    why: "Ordinary use: an empty Vault with a name; nothing in it, no Connection and no credential.",
  },
  {
    id: "rename-vault",
    gating: "never",
    route: { method: "PATCH", path: `${DASHBOARD_VAULTS_PATH}/:vaultId` },
    why: "Ordinary use: the name is display only and grants nothing.",
  },
  {
    id: "switch-vault",
    gating: "never",
    route: { method: "PUT", path: DASHBOARD_CURRENT_VAULT_PATH },
    why: "Ordinary use: points this Session at another Vault of the same Account, which it could already reach.",
  },
  {
    id: "delete-vault",
    gating: "step-up",
    route: { method: "DELETE", path: `${DASHBOARD_VAULTS_PATH}/:vaultId` },
    why:
      "Destructive and irreversible: it disconnects every Source of the Vault, so every Device deletes those files, " +
      "and deletes what the Vault holds — `disconnect-connection` once per Source, with no undo.",
  },
  {
    id: "read-sessions",
    gating: "never",
    route: { method: "GET", path: `${DASHBOARD_API_BASE_PATH}/sessions` },
    why: "Ordinary use: the Account's own signed-in browsers, and no credential in the answer.",
  },
  {
    id: "revoke-session",
    gating: "never",
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/sessions/:sessionId/revoke` },
    why: "Defensive: the control someone reaches for when they see a session they do not recognise.",
  },
  {
    id: "record-analytics-event",
    gating: "never",
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/analytics/events` },
    why:
      "Ordinary use: a catalog click counted in product analytics; it changes nothing in the Vault " +
      "[posthog-analytics spec § Transport].",
  },
  {
    id: "request-source",
    gating: "never",
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/analytics/source-requests` },
    why:
      "Ordinary use: a missing Source counted in product analytics; it changes nothing in the Vault " +
      "[request-source spec § Transport].",
  },
  { id: "read-billing", gating: "never", route: {method:"GET",path:"/api/dashboard/billing"}, why:"Own billing recovery remains available without Platform access." },
  { id: "billing-prices", gating: "never", route: {method:"POST",path:"/api/dashboard/billing/prices"}, why:"Owner pricing preview; Session and CSRF apply." },
  { id: "billing-checkout", gating: "never", route: {method:"POST",path:"/api/dashboard/billing/checkout"}, why:"Owner purchase; Session and CSRF apply." },
  { id: "billing-cancel-checkout", gating: "never", route: {method:"POST",path:"/api/dashboard/billing/checkout/cancel"}, why:"Defensive checkout cancellation." },
  { id: "billing-portal", gating: "step-up", route: {method:"POST",path:"/api/dashboard/billing/portal"}, why:"Authenticated billing capability requires recent authentication." },
  { id: "billing-portal-redirect", gating: "step-up", route: {method:"GET",path:"/api/dashboard/billing/portal"}, why:"Browser navigation mints the same bound-customer capability and retains recent authentication." },
  { id: "billing-invoice", gating: "never", route: {method:"GET",path:"/api/dashboard/billing/transactions/:id/invoice"}, why:"Read-only invoice for an owned transaction; Session ownership remains required." },
  { id: "billing-public-config", gating: "never", route: {method:"GET",path:"/api/billing/paddle/config"}, why:"Publishable Paddle.js bootstrap only." },
  { id: "billing-webhook", gating: "never", route: {method:"POST",path:"/api/billing/paddle/webhook"}, why:"Exact-byte Paddle signature replaces browser authentication for this route only." },

  {
    id: "reread-history", gating: "never",
    route: { method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/:id/reread-history` },
    why: "Reconciliation already authorized for ordinary reads; no credential or configured scope changes.",
  },
];

/**
 * The gating of one request, or `undefined` when no entry claims it.
 *
 * `undefined` means *not gated*, and that is deliberate: the never-gated column is the larger half
 * of the world, and a default of "gate everything" would gate reading one's own files. The
 * protection against an omission is not this function — it is the route-table test that refuses to
 * pass while a registered route has no entry.
 */
export function gatingFor(method: string, pathname: string): StepUpGating | undefined {
  for (const operation of SENSITIVE_OPERATIONS) {
    const route = operation.route;
    if (!route) continue;
    if (route.method !== method.toUpperCase()) continue;
    if (!routePatternMatches(route.path, pathname)) continue;
    return operation.gating;
  }
  return undefined;
}
