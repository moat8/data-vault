/**
 * Shared paths for clients, the API and the reverse proxy.
 *
 * `PUBLIC_ORIGIN` deliberately cannot carry any of this: `config.schema.ts` refuses an origin with
 * a path (`isSingleOrigin`), because it is the origin the browser typed and the thing every
 * `redirect_uri` and the CSRF check are built from. Origin and path are two facts, and conflating
 * them is how one of them ends up wrong.
 *
 * ## Why there is no version in the Device API's path
 *
 * There was one — `/v1` — and it was never bumped. The protocol already negotiates versions where
 * it matters: the client sends its `version` in every `pulse`, and the server can answer
 * `minimum_client_version`, which is the mechanism that actually reaches a fleet that updates on
 * its own schedule. A version in the path is a second copy of that mechanism, and it versions the
 * *whole surface* — one changed route would bump every other one with it.
 *
 * ⚠ If a dated version header is ever added, **absent means the semantics current at that moment**,
 * never "latest". A fleet that does not send the header is the fleet that has not updated yet, and
 * reading its silence as "give me the newest" breaks precisely the Devices the header exists to
 * protect.
 */

/** Everything `apps/api` answers hangs under this. The router needs one rule, not four. */
export const API_BASE_PATH = "/api";

/**
 * **The Device API** — Bearer, and the only surface through which Vault contents leave the server.
 * `POST /api/device/revoke` is a Device revoking *itself*; the Dashboard's own device routes live
 * under `DASHBOARD_API_BASE_PATH` and are a different principal doing a different thing.
 */
export const DEVICE_API_BASE_PATH = `${API_BASE_PATH}/device`;

/** **The Dashboard API** — session cookie, same origin as the SPA, never lists or serves files. */
export const DASHBOARD_API_BASE_PATH = `${API_BASE_PATH}/dashboard`;

/**
 * **Sign-in, session, logout and step-up.** Separate from the Dashboard API because these are
 * browser *navigations* rather than fetches, not because a different principal uses them.
 */
export const AUTH_BASE_PATH = `${API_BASE_PATH}/auth`;

/**
 * ⚠ **Where a person is re-authenticated for a sensitive operation**.
 *
 * It moved here from `apps/api`'s own step-up inventory for the Slack connect screen's up-front
 * step-up, which has since been taken out. The SPA follows the served
 * `details.step_up_path` in a refusal, which is built from this value — except when a screen offers
 * *confirm it is you* before any refusal, where there is no refusal to
 * read it from and the constant is the fallback door.
 */
export const STEP_UP_PATH = `${AUTH_BASE_PATH}/google/step-up`;

/**
 * **The Sources' single OAuth callback** — an exact path, not a subtree, and a `redirect_uri`
 * registered with the provider. Changing it means changing a Google Cloud Console entry in the
 * same commit.
 */
export const OAUTH_CALLBACK_PATH = `${API_BASE_PATH}/oauth/callback`;

/**
 * **Where Microsoft returns an administrator after the admin-consent screen** — an exact path and a
 * `redirect_uri` registered on the Moat8 Entra app. `…/start` beside it sends the administrator there.
 */
export const MICROSOFT_ADMIN_CONSENT_PATH = `${API_BASE_PATH}/oauth/microsoft/admin-consent`;
export const MICROSOFT_ADMIN_CONSENT_START_PATH = `${MICROSOFT_ADMIN_CONSENT_PATH}/start`;

/**
 * ⚠ **Where Telegram delivers a bot's updates**  — an exact path,
 * registered with Telegram by every `setWebhook` this server makes. Changing it strands every
 * connected bot until its owner pastes the token again, the same warning as the callback above.
 */
export const TELEGRAM_WEBHOOK_PATH = `${API_BASE_PATH}/telegram/webhook`;

/**
 * **Where the SPA lives.** The API builds two redirects to it — after sign-in, and after a Source
 * finishes connecting — and both used to point at `/`, which now belongs to the landing page.
 *
 * It is also Vite's `base` and the router's `basepath`, so the built asset URLs and the address bar
 * agree with what the API sends people to.
 */
export const APP_BASE_PATH = "/app";

/**
 * An exact path, not a subtree: the web router answers it with a `302` to the
 * `install.sh` of the Flavor's latest Release, and the rest of `/cli` stays free for later scripts.
 * `apps/api` never sees it. Exported so the CLI's Flavor row can build its install
 * line from its server's origin and this path rather than retype it.
 *
 * ⚠ **The one path from this repository that is not under a prefix**. Decided: the line people type has to be
 * short, and it lives on the domain, not under `/app`.
 */
export const CLI_INSTALL_PATH = "/cli/install";

/**
 * **The in-app help assistant** — `/assistant/chat` and `/assistant/history`, answered by a separate
 * service that the web router reaches only after `forward_auth`
 * against `GET /api/auth/session`. Outside `/api` because
 * `apps/api` does not answer it, and the router strips the prefix before proxying.
 */
export const ASSISTANT_PATH = "/assistant";

/**
 * Resolved per request to
 * the current Release's `.dmg` because every asset name carries its version
 * (`Moat8-Data-Vault-0.1.3-universal.dmg`).
 *
 * **Two constants, not one**, because two different processes answer on two different addresses for
 * the domain's own reason: `DOWNLOAD_MAC_PATH` is what the browser and this repo's own
 * download button ask for, and `DOWNLOAD_MAC_API_PATH` is the route `apps/api` actually registers —
 * the web router rewrites the first into the second before it reverse-proxies
 * (`apps/web/src/routing/api-prefixes.ts`'s `DOWNLOAD_MAC_ROUTE`), exactly as `CLI_INSTALL_PATH`
 * needed no api-side twin only because nothing there ever answered it.
 *
 * ⚠ **Brought back into `apps/api`. That premise did not survive contact with what a download button is for: a page is
 * one more click, and the asset name's version is exactly what stands between "the button" and "a
 * fixed link" — so resolving it needs a GitHub API call and a ten-minute cache, which is server
 * logic `apps/api` now owns rather than a redirect the router can hold as one string the way
 * `CLI_INSTALL_URL` is.
 */
export const DOWNLOAD_MAC_PATH = "/download/mac";
/** `apps/api`'s own route for the same button [see `DOWNLOAD_MAC_PATH` above]. */
export const DOWNLOAD_MAC_API_PATH = `${API_BASE_PATH}/download/mac`;
/** Windows Installer, resolved from the same Flavor-specific desktop Release as macOS. */
export const DOWNLOAD_WINDOWS_PATH = "/download/windows";
export const DOWNLOAD_WINDOWS_API_PATH = `${API_BASE_PATH}/download/windows`;

/**
 * **Which doors this server has** [on-prem package]: public, so the sign-in screen can leave out Google's
 * button on a customer's server that signs in by email only.
 */
export const SIGN_IN_METHODS_PATH = `${AUTH_BASE_PATH}/methods`;

/**
 * **Sign-in by email (magic link)**. Two POSTs on the
 * auth surface, and the SPA screen the emailed link opens. The token is opaque to everyone but
 * `apps/api`: the SPA carries it from the address bar to `confirm` and reads nothing out of it.
 */
export const EMAIL_SIGN_IN_REQUEST_PATH = `${AUTH_BASE_PATH}/email/request`;
export const EMAIL_SIGN_IN_CONFIRM_PATH = `${AUTH_BASE_PATH}/email/confirm`;
/** The emailed link is `${PUBLIC_ORIGIN}${EMAIL_SIGN_IN_LINK_PATH}?token=…` — an SPA route, not an API one. */
export const EMAIL_SIGN_IN_LINK_PATH = `${APP_BASE_PATH}/sign-in/email`;
/**
 * The SPA's sign-in screen. The API sends a browser here when a Google sign-in comes back refused,
 * with a `reason` from `signInReasonSchema` — never a word of Google's own [`auth.controller.ts`].
 */
export const SIGN_IN_PAGE_PATH = `${APP_BASE_PATH}/sign-in`;

/**
 * **Confirming it is you without leaving the page**. A gated
 * operation's refusal names these beside `STEP_UP_PATH`, and the SPA's dialog offers two doors while
 * the screen that was refused stays where it is, form and all:
 *
 * - **Google, in a window of its own** — the same OIDC flow as `STEP_UP_PATH` with `max_age=0`, which
 *   lands on `STEP_UP_DONE_PATH` instead of the app, so the window can say so and close.
 * - **A link by email** — sent to the Account's own address, bound to the session **and the browser**
 *   that asked (a cookie `request` sets), and opened at `STEP_UP_EMAIL_LINK_PATH`: an SPA route that
 *   makes the `confirm` call as it opens — no button. A scanner that fetches the link spends nothing,
 *   holding neither the session nor the cookie; any other browser, the owner's own included, gets
 *   `403 step_up_other_session` and leaves the link unspent.
 */
export const STEP_UP_WINDOW_PATH = `${AUTH_BASE_PATH}/google/step-up/window`;
export const STEP_UP_EMAIL_REQUEST_PATH = `${AUTH_BASE_PATH}/step-up/email/request`;
export const STEP_UP_EMAIL_CONFIRM_PATH = `${AUTH_BASE_PATH}/step-up/email/confirm`;
/** The emailed link is `${PUBLIC_ORIGIN}${STEP_UP_EMAIL_LINK_PATH}?token=…`. */
export const STEP_UP_EMAIL_LINK_PATH = `${APP_BASE_PATH}/confirm/email`;
/** Where the Google window lands: `?reason=` from `stepUpWindowReasonSchema` when nothing changed. */
export const STEP_UP_DONE_PATH = `${APP_BASE_PATH}/confirm/done`;
/** The Google window's name — one window, reused if the person presses the button twice. */
export const STEP_UP_WINDOW_NAME = "moat8-step-up";

/** Confidential application OAuth and the separately authenticated Platform resources. */
export const PLATFORM_API_BASE_PATH = `${API_BASE_PATH}/platform`;
export const OAUTH_BASE_PATH = `${API_BASE_PATH}/oauth`;
export const OAUTH_CONSENT_PATH = `${APP_BASE_PATH}/authorize`;

/**
 * **The Vault a dashboard tab shows**, sent by the SPA on every request once it knows it. It reconciles the tab with its Session and never selects a scope: the
 * guard answers `409 vault_switched` when it names another Vault than the Session's, and the scope
 * still comes from the principal. Device and Platform tokens ignore it.
 */
export const VAULT_HEADER = "x-moat8-vault";
