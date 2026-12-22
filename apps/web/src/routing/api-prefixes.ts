import {
  ACCOUNT_ID_HEADER,
  API_BASE_PATH,
  ASSISTANT_GRANT_HEADER,
  ASSISTANT_PATH,
  AUTH_BASE_PATH,
  CLI_INSTALL_PATH,
  DOWNLOAD_MAC_API_PATH,
  DOWNLOAD_MAC_PATH,
  DOWNLOAD_WINDOWS_API_PATH,
  DOWNLOAD_WINDOWS_PATH,
} from "@moat8/contract";

/**
 * Route prefixes shared by the reverse proxy and the Vite development server.
 * Import paths from the wire contract so the clients, server and proxies agree.
 */

/**
 * Where `apps/api` is reached during development. Vite's proxy target; nothing else reads it.
 * `3000` is `config.schema.ts`'s `DEFAULT_API_PORT`, so a developer who has not set `API_PORT` gets
 * a working dev loop with no second thing to configure.
 */
export const DEV_API_TARGET = "http://127.0.0.1:3000";

export interface ApiPrefix {
  /**
   * A path prefix, always leading-slash and never trailing-slash. It matches the prefix itself and
   * everything under it — and *only* under it: `/apix` is not `/api`, which is the distinction
   * `isApiPath` and `router-config.ts`'s two-path expansion both make.
   */
  readonly path: string;
  /** Why this prefix belongs to `apps/api` rather than to the SPA. Rendered as a comment. */
  readonly why: string;
}

/**
 * Every prefix that belongs to `apps/api`, and there is **one**. Everything under `/app` is the
 * built SPA, falling back to its `index.html`; everything else belongs to neither and the router
 * answers `404` — bar the one redirect in `CLI_INSTALL_ROUTE` below.
 *
 * **One entry, where there used to be four.** `/v1`, `/auth`, `/oauth/callback` and `/dashboard`
 * were four separate top-level names because the SPA held the root and the API had to fit around
 * it. It no longer does: `packages/contract`'s `paths.ts` hangs the whole server under
 * `API_BASE_PATH`, so the surfaces are still four (`/api/device`, `/api/dashboard`, `/api/auth`,
 * `/api/oauth/callback`) but the *routing* question is one — does this path start with `/api`. The
 * edge router in front needs two rules instead of five, and neither of them has to be re-derived
 * when a fifth surface is added.
 *
 * The fallback is the dangerous half, which is why it is bounded: a request under this prefix that
 * matches no route must return *the API's* `{error, message, details}` 404, never the SPA shell. An
 * `index.html` served with a `200` in place of a missing endpoint is how a JSON client ends up
 * parsing a web page.
 */
export const API_PREFIXES: readonly ApiPrefix[] = [
  {
    path: API_BASE_PATH,
    why: "everything apps/api answers — /api/device (Bearer), /api/dashboard (cookie), /api/auth, /api/oauth/callback [packages/contract/src/paths.ts]",
  },
] as const;

/**
 * **The one path outside `/api` and `/app` this router answers: the CLI's install line**.
 *
 *  The router
 * answers with a `302` to a URL each deployment sets in `variable`, read by Caddy per request — so
 * one image serves both Flavors, and a new Release needs no deploy because the URL names
 * `/releases/latest/download/`, not a version.
 *
 * With the variable unset or empty the route does not match at all, and the request reaches the
 * catch-all `404` like any other path that is nobody's — never a redirect to nowhere.
 *
 * `apps/api` stays out of it. Only this exact path is claimed; the rest of `/cli` is a
 * `404` until a script needs it.
 */
export const CLI_INSTALL_ROUTE = {
  path: CLI_INSTALL_PATH,
  /** The environment variable, on the router's container, that holds the Installer's URL. */
  variable: "CLI_INSTALL_URL",
  why: "curl -fsSL <origin>/cli/install | sh — a 302 to the install.sh of this deployment's CLI releases repo; unset = the 404 below",
} as const;

/**
 * **The desktop's download button, rewritten and reverse-proxied rather than redirected**.
 *
 * Unlike `CLI_INSTALL_ROUTE`, this is not a static URL a deployment can name in one environment
 * variable: the desktop's asset name carries its version, so answering "which build is current"
 * needs a GitHub API call and a cache, which is server logic. `apps/api` already owns exactly that
 * logic (`DownloadController`, `DESKTOP_RELEASES_REPO`), so the router's whole job is to get the
 * request there — rewrite the public path to the api's own path, then `reverse_proxy` like every
 * `API_PREFIXES` entry.
 *
 * With `DESKTOP_RELEASES_REPO` unset on that deployment, `apps/api` itself answers its ordinary
 * `404` — the same "never a redirect to nowhere" rule `CLI_INSTALL_ROUTE` follows one layer up, and
 * the reason this block sets no header of its own: `apps/api` writes its own on every response it
 * answers, `404` included [`router-config.ts`'s `/api` block makes the identical argument].
 */
export const DOWNLOAD_MAC_ROUTE = {
  path: DOWNLOAD_MAC_PATH,
  /** What the public path is rewritten to before this router hands the request to `apps/api`. */
  rewriteTo: DOWNLOAD_MAC_API_PATH,
  why: "GET /download/mac — rewritten to apps/api's own route and reverse-proxied, because resolving the current build needs a GitHub call apps/api already makes",
} as const;

/** Windows follows the same resolution and proxy rules as macOS. */
export const DOWNLOAD_WINDOWS_ROUTE = {
  path: DOWNLOAD_WINDOWS_PATH,
  rewriteTo: DOWNLOAD_WINDOWS_API_PATH,
  why: "GET /download/windows — rewritten to apps/api to resolve the current Windows Installer from this deployment's desktop Release",
} as const;

/**
 * **The in-app help assistant, a third upstream behind a session check**.
 *
 * `/assistant/chat` and `/assistant/history` belong to neither application in this repository: they
 * are answered by the optional help assistant service, a separate stack on the same host that knows
 * nothing about sessions. So the router does the authentication for it, in this order:
 *
 * 1. strips any `ACCOUNT_ID_HEADER`, `grantHeader` and `secretHeader` the browser sent, so the only
 *    copies the assistant can see are the ones steps 2 and 3 write;
 * 2. `forward_auth` against `apps/api`'s `GET /api/auth/session` — the smallest consumer of a
 *    session. A `2xx` copies the Account id header and the assistant's read grant onto the request; anything else is answered to the browser as it came,
 *    so a signed-out tab gets the api's own `401` envelope;
 * 3. strips the prefix — the assistant's routes are `/chat` and `/history` — and proxies, sending the
 *    shared secret from `secretVariable` in `secretHeader`. The assistant believes the Account id
 *    header only next to that secret, so another container on `moat8-edge` cannot set it and be
 *    believed. The browser's `Cookie` header is dropped from the proxied request: the session and
 *    CSRF cookies together are everything the person can do in the app, and the assistant is
 *    owed none of it.
 *
 * Inside a `route` block so the three run in written order rather than Caddy's directive order.
 * The upstream and the secret are read per request from `variable` and `secretVariable`; either
 * unset or empty, the block does not match and the catch-all answers `404`, the same rule
 * `CLI_INSTALL_ROUTE` follows. The dev proxy does not
 * carry it: there is no `forward_auth` in `vite dev`, and an assistant reachable without a session
 * is the thing this block exists to prevent.
 */
export const ASSISTANT_ROUTE = {
  path: ASSISTANT_PATH,
  variable: "ASSISTANT_UPSTREAM",
  secretVariable: "ASSISTANT_SECRET",
  secretHeader: "x-moat8-router-secret",
  authPath: `${AUTH_BASE_PATH}/session`,
  accountHeader: ACCOUNT_ID_HEADER,
  grantHeader: ASSISTANT_GRANT_HEADER,
  why: "the in-app help assistant — a separate service, reached only after forward_auth against apps/api's session check",
} as const;

/**
 * Does this pathname belong to `apps/api`?
 *
 * ⚠ The argument is an **absolute** pathname — the one in the address bar — not a route inside the
 * SPA. The router's `basepath` makes those two different things (`router.tsx`), and the caller is
 * responsible for handing over the right one.
 *
 * The SPA uses it for one thing only: to refuse to treat an API path as a route it could resume to
 * (`step-up-resume.ts`). It is not a security control — the router in front is — it is the same
 * table read once more so the two halves cannot disagree about who owns a path.
 */
export function isApiPath(pathname: string): boolean {
  return API_PREFIXES.some((prefix) => pathname === prefix.path || pathname.startsWith(`${prefix.path}/`));
}
