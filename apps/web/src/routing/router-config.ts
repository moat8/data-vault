import { APP_BASE_PATH } from "@moat8/contract";
import {
  API_PREFIXES,
  ASSISTANT_ROUTE,
  CLI_INSTALL_ROUTE,
  DEV_API_TARGET,
  DOWNLOAD_MAC_ROUTE,
  DOWNLOAD_WINDOWS_ROUTE,
} from "./api-prefixes.js";
import {
  NOTHING_HERE_SECURITY_HEADERS,
  REDIRECT_SECURITY_HEADERS,
  type SecurityHeader,
  SPA_SECURITY_HEADERS,
  PAYMENT_SECURITY_HEADERS,
  PAYMENT_PATHS,
} from "./security-headers.js";

/**
 * **The two consumers of `API_PREFIXES`**.
 *
 * Both are pure functions of the one list, so the drift this arrangement exists to prevent — a
 * prefix in the dev proxy and not in production, or the reverse — cannot be expressed.
 *
 * Neither of them is a deployment. What belongs *here* is the table and the thing that renders it. so a reviewer can read
 * the routing rules in the repository rather than in somebody's console.
 */

/** The directory Vite's build fills, relative to the router's own root. */
export const BUILT_ASSETS_DIR = "dist";

/**
 * Vite's `server.proxy`, generated. Consumed by `vite.config.ts` and by nothing else.
 *
 * The dev server serves the SPA under `APP_BASE_PATH` and proxies this prefix to `apps/api`, so the
 * browser sees **one origin** and cookies, `SameSite` and the server's `Origin` check behave as
 * they do in production.
 *
 * What this does **not** buy is a faithful cookie: `platform/config` deliberately resolves the name
 * to `session` rather than `__Host-session` and skips the `Secure` + `__Host-` invariant when
 * `isDevelopment` (`config.schema.ts:305`, `:319-324`). The dev loop therefore exercises a
 * different cookie from production by construction, and the compensating control is an integration
 * test under a production-shaped config, not a contorted dev server.
 */
interface DevProxyEntry {
  readonly target: string;
  readonly changeOrigin: false;
  /** Vite's own hook, `http-proxy`'s: rewrites the path before it reaches `target`. */
  readonly rewrite?: (path: string) => string;
}

export function devProxyConfig(target: string = DEV_API_TARGET): Record<string, DevProxyEntry> {
  const proxy: Record<string, DevProxyEntry> = {};
  for (const prefix of API_PREFIXES) {
    // `changeOrigin: false` on purpose: the browser's `Origin` header must reach `apps/api`
    // unrewritten. Rewriting it here would make the dev loop pass a check production runs for real.
    proxy[prefix.path] = { target, changeOrigin: false };
  }
  // Desktop downloads: the same rewrite `downloadLines` performs in production, so a developer's
  // browser and a deployed one reach the identical apps/api routes.
  for (const route of [DOWNLOAD_MAC_ROUTE, DOWNLOAD_WINDOWS_ROUTE]) {
    proxy[route.path] = { target, changeOrigin: false, rewrite: () => route.rewriteTo };
  }
  return proxy;
}

export interface ProductionRouterOptions {
  /** The origin the browser sees. The same value `apps/api` is given as `PUBLIC_ORIGIN`. */
  readonly publicOrigin: string;
  /** Where `apps/api` listens, as an upstream address (`host:port`). */
  readonly apiUpstream: string;
  /**
   * The filesystem root the file server resolves against. **URL path and filesystem path agree**,
   * so `apps/web`'s build output lives at `<assetRoot>${APP_BASE_PATH}` and `/app/assets/main.js`
   * is the file `<assetRoot>/app/assets/main.js` (`Dockerfile` copies it there).
   */
  readonly assetRoot: string;
}

/**
 * The production router's config, generated from the same list.
 *
 * **Caddy**, and the reason is the bounded fallback rather than taste: Caddy's `handle` blocks are
 * mutually exclusive and evaluated in written order, so "this prefix goes to the API, this one is
 * the SPA, nothing else is ours" is three blocks that cannot overlap. Rejected: **nginx**, which is
 * equally capable and whose `location` precedence rules — prefix versus regex versus `^~` — are the
 * mechanism that produces the exact bug this table exists to prevent, in a form a reviewer cannot
 * check by reading top to bottom.
 *
 * ## Seven blocks, in this order
 *
 * 1. **`/api`** → `apps/api`, and it comes first.
 * 2–3. **`/download/mac` and `/download/windows`** → rewritten and reverse-proxied to `apps/api`.
 *    Each has its own block because the public path and the api path differ; every
 *    `API_PREFIXES` entry answers on the path it is reached on.
 * 4. **`/assistant`** → the help assistant, behind `forward_auth` against `apps/api`'s session check,
 *    and only while the deployment names its upstream and shared secret [`assistantLines`,
 *    `ASSISTANT_ROUTE`]. Before the SPA for the same reason as block 2: it ends in a `reverse_proxy`.
 * 5. **`/app`** → the built SPA, and `try_files` appears **here and nowhere else**. A request to `/api/dashboard/nope` is handled by block 1, reaches `apps/api`, and
 *    comes back as `{error, message, details}`. It never reaches the block that would answer `200`
 *    with a web page. Blocks 1–4 all come before it so every `reverse_proxy` in the file
 *    precedes the one `try_files` [`routing-table.test.ts`'s ordering invariant].
 * 6. **`/cli/install`** → a `302` to the CLI's Installer, only while the deployment names one
 *    [`cliInstallLines`].
 * 7. **everything else** → `404`, and this block is last because a bare `handle` matches
 *    everything.
 *
 * ## Why `/` is a 404 here and not a redirect to `/app/`
 *
 * `/` belongs to any site handled by the upstream router. A `redir / /app/` would
 * answer a request
 * meant for the landing page with a plausible-looking redirect into the app, turning a routing bug
 * at the edge into a landing page that is quietly unreachable. A `404` says the true thing — *this
 * container serves `/app` and `/api`, and you asked for neither* — and it keeps the same shape as
 * every other miss.
 *
 * Everything about paths below is a URL path, matched as written; nothing is stripped or rewritten
 * before a matcher sees it. That is deliberate — `uri strip_prefix` would make the `@hashed` and
 * `@shell` matchers depend on Caddy's directive order rather than on the order they are written in,
 * which is the property this generator picked Caddy for.
 */
export function productionRouterConfig(options: ProductionRouterOptions): string {
  const lines: string[] = [
    "# Generated from apps/web/src/routing/api-prefixes.ts — do not edit by hand.",
    "# The routing table is committed in this repository because a rule outside it is a rule no",
    "# test can see.",
    "",
    ...DEFAULT_LOGGER_FILTER,
    "",
    `${options.publicOrigin} {`,
    "\t# The API prefix is handled first and does not fall back to index.html.",
  ];

  for (const prefix of API_PREFIXES) {
    lines.push(
      "",
      `\t# ${prefix.why}`,
      `\t${matcherNameFor(prefix.path)} path ${subtreePaths(prefix.path).join(" ")}`,
      `\thandle ${matcherNameFor(prefix.path)} {`,
      `\t\treverse_proxy ${options.apiUpstream} {`,
      // The assistant's grant is for forward_auth's subrequest; the browser never carries one home.
      `\t\t\theader_down -${ASSISTANT_ROUTE.grantHeader}`,
      "\t\t}",
      "\t}",
    );
  }

  for (const route of [DOWNLOAD_MAC_ROUTE, DOWNLOAD_WINDOWS_ROUTE]) {
    lines.push("", ...downloadLines(options.apiUpstream, route));
  }

  lines.push("", ...assistantLines(options.apiUpstream));

  lines.push(
    "",
    `\t# The built SPA. The index fallback lives in this block alone — spec §4.1 — and the block is`,
    `\t# bounded by ${APP_BASE_PATH}, so a path under no prefix at all cannot reach it either.`,
    `\t${matcherNameFor(APP_BASE_PATH)} path ${subtreePaths(APP_BASE_PATH).join(" ")}`,
    `\thandle ${matcherNameFor(APP_BASE_PATH)} {`,
    // The URL path is the filesystem path: `/app/assets/x.js` is `<root>/app/assets/x.js`. The
    // Dockerfile copies `dist` into `<root>/app` for exactly that reason.
    `\t\troot * ${options.assetRoot}`,
    "",
    `\t\t@payment path ${PAYMENT_PATHS.join(" ")}`,
    `\t\t@ordinary not path ${PAYMENT_PATHS.join(" ")}`,
    ...SPA_SECURITY_HEADERS.flatMap((header) => headerLines([header], "\t\t", header.name === "content-security-policy" ? "@ordinary " : "")),
    ...headerLines(PAYMENT_SECURITY_HEADERS.filter((header) => header.name === "content-security-policy"), "\t\t", "@payment "),
    "",
    "\t\t# Hashed filenames: the name changes when the content does, so a year is safe. This is the",
    "\t\t# path Vite's `base` emits into index.html — verify against dist/index.html, not against",
    "\t\t# `build.assetsDir` alone.",
    `\t\t@hashed path ${APP_BASE_PATH}/assets/*`,
    '\t\theader @hashed Cache-Control "public, max-age=31536000, immutable"',
    "",
    "\t\t# The shell is never cached. An SPA that caches its own index.html ships a permanent",
    "\t\t# old version to somebody, and there is no cure once it is in a cache.",
    "\t\t# Every path but the hashed ones: a deep link like /app/account is answered with index.html",
    "\t\t# too, and without a header the browser caches it heuristically, old bundle and all.",
    `\t\t@shell not path ${APP_BASE_PATH}/assets/*`,
    '\t\theader @shell Cache-Control "no-store"',
    "",
    `\t\ttry_files {path} ${APP_BASE_PATH}/index.html`,
    "\t\tfile_server",
    "\t}",
    "",
    ...cliInstallLines(),
    "",
    "\t# Use 404 for paths outside the application and API.",
    "\thandle {",
    ...headerLines(NOTHING_HERE_SECURITY_HEADERS, "\t\t"),
    "\t\trespond 404",
    "\t}",
    "}",
    "",
  );

  return lines.join("\n");
}

/**
 * **`/download/mac` and `/download/windows` → `apps/api`'s own route, rewritten and reverse-proxied**.
 *
 * Unlike the Installer below, this path is never a redirect the router holds by itself: the asset
 * name carries its version, so answering it needs a GitHub API call and a cache — server logic
 * `apps/api` already owns. This block's whole job is getting the request there, which is why it
 * looks like an `API_PREFIXES` entry with one extra line (`rewrite`) rather than like the
 * Installer's: it sets no header of its own, for the identical reason the `/api` block above does
 * not — `apps/api` writes its own on every response it answers, `404` included.
 */
function downloadLines(
  apiUpstream: string,
  route: typeof DOWNLOAD_MAC_ROUTE | typeof DOWNLOAD_WINDOWS_ROUTE,
): readonly string[] {
  const name = matcherNameFor(route.path);
  return [
    `\t# ${route.why}`,
    `\t${name} path ${route.path}`,
    `\thandle ${name} {`,
    `\t\trewrite * ${route.rewriteTo}`,
    `\t\treverse_proxy ${apiUpstream}`,
    "\t}",
  ];
}

/**
 * **`/assistant/*` → the help assistant, behind `forward_auth`** [`ASSISTANT_ROUTE`]. The order of the
 * steps is the security argument, so they sit in a `route` block, which runs as written.
 */
function assistantLines(apiUpstream: string): readonly string[] {
  const route = ASSISTANT_ROUTE;
  const name = matcherNameFor(route.path);
  const upstream = `{env.${route.variable}}`;
  const secret = `{env.${route.secretVariable}}`;
  return [
    `\t# ${route.why}`,
    `\t${name} {`,
    `\t\tpath ${route.path}/*`,
    `\t\texpression \`${upstream} != "" && ${secret} != ""\``,
    "\t}",
    `\thandle ${name} {`,
    ...headerLines(NOTHING_HERE_SECURITY_HEADERS, "\t\t"),
    "\t\troute {",
    `\t\t\trequest_header -${route.secretHeader}`,
    `\t\t\trequest_header -${route.accountHeader}`,
    `\t\t\trequest_header -${route.grantHeader}`,
    `\t\t\tforward_auth ${apiUpstream} {`,
    `\t\t\t\turi ${route.authPath}`,
    `\t\t\t\tcopy_headers ${route.accountHeader} ${route.grantHeader}`,
    "\t\t\t}",
    `\t\t\turi strip_prefix ${route.path}`,
    `\t\t\treverse_proxy ${upstream} {`,
    `\t\t\t\theader_up ${route.secretHeader} ${secret}`,
    // After forward_auth, which needs them: the assistant never holds the person's session.
    "\t\t\t\theader_up -Cookie",
    "\t\t\t}",
    "\t\t}",
    "\t}",
  ];
}

/**
 * **`/cli/install` → `302` to the Installer, when the deployment has one** [`CLI_INSTALL_ROUTE`].
 *
 * Two conditions in one named matcher — the exact path, and a non-empty variable — so a deployment
 * without the variable never enters the block and the request falls through to the catch-all's
 * `404`. Both read the variable as `{env.…}`, Caddy's **per-request** placeholder, and that is a
 * correctness requirement rather than a style: the load-time `{$…}` form is substituted into the
 * text before parsing, so an unset variable would leave `redir 302` — a valid config that
 * redirects to the relative path `302`.
 *
 * Its own block, outside `/app`: the SPA's policy and fallback have nothing to say about a redirect.
 */
function cliInstallLines(): readonly string[] {
  const route = CLI_INSTALL_ROUTE;
  const name = matcherNameFor(route.path);
  const url = `{env.${route.variable}}`;
  return [
    `\t# ${route.why}`,
    `\t${name} {`,
    `\t\tpath ${route.path}`,
    `\t\texpression \`${url} != ""\``,
    "\t}",
    `\thandle ${name} {`,
    ...headerLines(REDIRECT_SECURITY_HEADERS, "\t\t"),
    `\t\tredir ${url} 302`,
    "\t}",
  ];
}

/**
 * **The global options block: Caddy's default logger, filtered**.
 *
 * This router writes no access log, but Caddy's default logger still receives an `http.log.error`
 * entry whenever the upstream fails — a `502` while `apps/api` restarts in a deploy — and that entry
 * carries the request's **headers and full URI**. Caddy hides only `Cookie`, `Set-Cookie`,
 * `Authorization` and `Proxy-Authorization` by itself, so without this every Telegram bot's standing
 * webhook secret (`X-Telegram-Bot-Api-Secret-Token`) and every OAuth callback's `?code=` would land in
 * `docker logs`. A site's `log` directive configures only its access log; the default logger is the
 * global `log` option's, so the filter lives here, in the block Caddy requires to come first.
 *
 * The fields are the edge's (`deploy/dev/edge/Caddyfile`), for the same reasons: every request and
 * response header, the client's address in all its spellings (the older `remote_addr` included, so a
 * rolled-back image cannot bring it back silently), TLS details, and the query.
 *
 * The same block carries `trusted_proxies`: without it this Caddy replaces the edge's
 * `X-Forwarded-For` with the edge's own address, and every session row records `172.x`.
 */
const DEFAULT_LOGGER_FILTER: readonly string[] = [
  "{",
  "\t# Caddy's default logger, which gets an http.log.error entry — the request's headers and full",
  "\t# URI — whenever the api upstream fails. Filtered so no secret header (Telegram's webhook",
  "\t# secret among them), client address or query reaches a log [telegram-connector spec §5].",
  "\tlog {",
  "\t\toutput stderr",
  "\t\tformat filter {",
  "\t\t\twrap json",
  "\t\t\tfields {",
  "\t\t\t\trequest>headers delete",
  "\t\t\t\tresp_headers delete",
  "\t\t\t\trequest>remote_ip delete",
  "\t\t\t\trequest>client_ip delete",
  "\t\t\t\trequest>remote_port delete",
  "\t\t\t\trequest>remote_addr delete",
  "\t\t\t\trequest>tls delete",
  "\t\t\t\tuser_id delete",
  "\t\t\t\trequest>uri regexp `\\?.*$` \"\"",
  "\t\t\t}",
  "\t\t}",
  "\t}",
  "\t# The edge Caddy reaches this one over a private Docker network. Trusting that hop keeps the",
  "\t# X-Forwarded-For the edge wrote, so apps/api sees the caller and not the edge.",
  "\tservers {",
  "\t\ttrusted_proxies static private_ranges",
  "\t}",
  "}",
];

/**
 * **The security headers, as `header` directives with their reasons above them.**
 *
 * `header` inside a `handle` block applies to every response that block writes, which is what makes
 * one copy per block enough: the shell, the hashed assets and the `try_files` fallback are all
 * answered by the `/app` block. The API prefixes get no headers here — `apps/api` sets its own on
 * every response it writes, including the ones no handler reaches, and a second copy applied by the
 * router would be the one that goes stale [`apps/api/src/platform/http/security-headers.ts`].
 */
function headerLines(headers: readonly SecurityHeader[], indent: string, matcher = ""): readonly string[] {
  return headers.flatMap((header) => [`${indent}# ${header.why}`, `${indent}header ${matcher}${header.name} "${header.value}"`]);
}

/**
 * The two paths a subtree prefix expands to, and it is **two** rather than `/api*`: a single glob
 * would also match `/apix`, which is nobody's — the same distinction `isApiPath` makes.
 */
function subtreePaths(path: string): readonly string[] {
  return [path, `${path}/*`];
}

/**
 * **Every prefix is a named matcher, and that is a syntax requirement rather than a style.**
 * `handle` accepts *one* matcher token, so the inline form this generator used to emit —
 * `handle /api /api/*` — is not a two-path block: it is a config Caddy refuses to load
 * (`wrong argument count or unexpected line ending`). A named matcher is how a directive matches
 * more than one path.
 *
 * The name is the path with its punctuation flattened — `/api` → `@api` — which is unique because
 * the paths are.
 */
function matcherNameFor(path: string): string {
  return `@${path.replace(/^\//, "").replace(/[^a-zA-Z0-9]+/g, "_")}`;
}
