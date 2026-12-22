import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_ID_HEADER,
  API_BASE_PATH,
  APP_BASE_PATH,
  ASSISTANT_PATH,
  CLI_INSTALL_PATH,
  DOWNLOAD_MAC_API_PATH,
  DOWNLOAD_MAC_PATH,
  DOWNLOAD_WINDOWS_API_PATH,
  DOWNLOAD_WINDOWS_PATH,
} from "@moat8/contract";
import { API_PREFIXES, ASSISTANT_ROUTE, DOWNLOAD_MAC_ROUTE, DOWNLOAD_WINDOWS_ROUTE, isApiPath } from "../src/routing/api-prefixes.js";
import { devProxyConfig, productionRouterConfig } from "../src/routing/router-config.js";
import { NOTHING_HERE_SECURITY_HEADERS } from "../src/routing/security-headers.js";
import { blockOf } from "./support/caddyfile-blocks.js";

/**
 * **One source, two consumers**.
 *
 * These tests do not check that the two configs are *correct*. They check the property the arrangement exists
 * for: that both are functions of the same list, so a prefix cannot be in one and missing from the
 * other. The day somebody adds `/webhooks` to `API_PREFIXES` and forgets the dev proxy, the loop
 * closes here rather than in a bug report about cookies.
 */

const ROUTER = productionRouterConfig({
  publicOrigin: "https://vault.example.com",
  apiUpstream: "api:3000",
  assetRoot: "/srv",
});

describe("the routing table has one source", () => {
  it("puts every API prefix into Vite's dev proxy, plus the download rewrite", () => {
    const proxy = devProxyConfig();
    expect(Object.keys(proxy).sort()).toEqual(
      [...API_PREFIXES.map((prefix) => prefix.path), DOWNLOAD_MAC_ROUTE.path, DOWNLOAD_WINDOWS_ROUTE.path].sort(),
    );
  });

  it.each([DOWNLOAD_MAC_ROUTE, DOWNLOAD_WINDOWS_ROUTE])("rewrites $path to the API path in development", (route) => {
    const entry = devProxyConfig()[route.path];
    expect(entry?.rewrite?.(route.path)).toBe(route.rewriteTo);
  });

  it("puts every API prefix into the production router", () => {
    for (const prefix of API_PREFIXES) {
      // A named matcher per prefix, then a `handle` that references it. `handle` takes exactly one
      // matcher token, so the inline two-path form this generator used to emit is a config Caddy
      // refuses to load [`matcherNameFor`]. ⚠ Nothing here parses Caddy — only `caddy validate`
      // does, and the container that loads the committed file is what proves it.
      const name = `@${prefix.path.replace(/^\//, "").replace(/[^a-zA-Z0-9]+/g, "_")}`;
      expect(ROUTER).toContain(`${name} path ${prefix.path} ${prefix.path}/*`);
      expect(ROUTER).toContain(`handle ${name} {`);
    }
  });

  it("names the one prefix the domain is divided on, and no second", () => {
    // Pinned deliberately. This is a decision — `packages/contract`'s `paths.ts` hangs every surface
    // `apps/api` answers under one name, so the router asks one question — and adding to it should
    // be a diff somebody reads, not a line that slips in.
    expect(API_PREFIXES.map((prefix) => prefix.path)).toEqual([API_BASE_PATH]);
  });

  it("takes its paths from packages/contract rather than retyping them", () => {
    // Four things have to agree on these strings: `apps/api`, this router, the SPA and the CLI.
    // A literal here would be the fifth copy and the first one to go stale.
    expect(API_BASE_PATH).toBe("/api");
    expect(APP_BASE_PATH).toBe("/app");
    expect(CLI_INSTALL_PATH).toBe("/cli/install");
    expect(DOWNLOAD_MAC_PATH).toBe("/download/mac");
    expect(DOWNLOAD_MAC_API_PATH).toBe("/api/download/mac");
    expect(DOWNLOAD_WINDOWS_PATH).toBe("/download/windows");
    expect(DOWNLOAD_WINDOWS_API_PATH).toBe("/api/download/windows");
    expect(ASSISTANT_PATH).toBe("/assistant");
  });

  it("never rewrites the browser's Origin on the way through the dev proxy", () => {
    // A dev proxy that
    // rewrote it would make the dev loop pass a check production runs for real.
    for (const entry of Object.values(devProxyConfig())) {
      expect(entry.changeOrigin).toBe(false);
    }
  });
});

describe("a miss under an API prefix is not the SPA shell", () => {
  /**
   * ⚠ **The invariant moved with the layout, and this is where it is written down.**
   *
   * It used to read *"`try_files` is in exactly one block, and it is the last one"*, because the
   * SPA held everything the API did not and its block was therefore last. The SPA is now bounded by
   * `/app`, so a third block — the one that answers `404` to `/`, to `/favicon.ico`, to everything
   * neither application owns — is last instead.
   *
   * What the invariant *means* is unchanged and is asserted here in full: the fallback exists in
   * exactly one place, every `reverse_proxy` comes before it, and the block that catches everything
   * else has no fallback at all. A miss under `/api` still reaches `apps/api` and comes back as
   * `{error, message, details}`; it still cannot be answered `200` with a web page.
   */
  it("puts try_files in exactly one block, after every reverse_proxy", () => {
    const occurrences = ROUTER.split("try_files").length - 1;
    expect(occurrences).toBe(1);
    expect(ROUTER.lastIndexOf("reverse_proxy")).toBeLessThan(ROUTER.indexOf("try_files"));
  });

  it("bounds the block that holds the fallback to /app", () => {
    // The fallback block is entered only for `/app` and what is under it, so a path belonging to
    // neither application cannot reach the shell either.
    expect(ROUTER).toContain(`@app path ${APP_BASE_PATH} ${APP_BASE_PATH}/*\n`);
    expect(ROUTER).toContain("handle @app {");
    expect(ROUTER).toContain(`try_files {path} ${APP_BASE_PATH}/index.html`);
  });

  it("ends with a catch-all that answers 404 and falls back to nothing", () => {
    // The application router returns 404 for paths outside its configured prefixes.
    const tail = ROUTER.slice(ROUTER.lastIndexOf("\thandle {"));
    expect(tail).toContain("respond 404");
    expect(tail).not.toContain("try_files");
    // No `redir` directive in the catch-all — the word is allowed to appear in the comment that
    // explains why there is none.
    expect(tail).not.toMatch(/^\s*redir\s/m);
  });

  it("redirects from one block only, and it is the Installer's", () => {
    // The only `redir` in the file is `/cli/install`'s. A second one would be a path this router
    // answers plausibly without the table saying so.
    const redirects = ROUTER.split("\n").filter((line) => /^\s*redir\s/.test(line));
    expect(redirects).toEqual(["\t\tredir {env.CLI_INSTALL_URL} 302"]);
    expect(blockOf(ROUTER, "handle @cli_install {")).toContain(redirects[0]);
  });
});

describe("/cli/install sends `curl | sh` to the Flavor's Installer", () => {
  /**
   * Must
   * reach the `install.sh` asset of that Flavor's latest Release. The router answers with a `302` to
   * a URL each deployment sets, so one image serves both Flavors and a new Release needs no deploy.
   *
   * ⚠ Nothing here runs Caddy, so "unset means 404" is asserted as the shape that produces it — a
   * matcher that refuses an empty variable, leaving the request to the catch-all. The behaviour
   * itself was checked against `caddy:2-alpine` with the variable set, unset and empty.
   */
  const CLI_BLOCK = blockOf(ROUTER, "handle @cli_install {");

  it("answers exactly /cli/install with a 302 to the URL in CLI_INSTALL_URL", () => {
    expect(ROUTER).toContain("\t@cli_install {\n\t\tpath /cli/install\n");
    expect(CLI_BLOCK).toContain("redir {env.CLI_INSTALL_URL} 302");
  });

  it("reads the variable per request, not when the file loads", () => {
    // `{env.…}` is Caddy's runtime placeholder. The load-time `{$…}` form would turn an unset
    // variable into `redir 302` — a redirect to the relative path "302".
    expect(ROUTER).not.toContain("{$CLI_INSTALL_URL}");
  });

  it("does not match while the variable is unset or empty, so the catch-all answers 404", () => {
    const matcher = blockOf(ROUTER, "@cli_install {");
    expect(matcher).toContain('expression `{env.CLI_INSTALL_URL} != ""`');
    // The 404 is the catch-all's, with the catch-all's headers — the Installer's block has no
    // answer of its own besides the redirect.
    expect(CLI_BLOCK).not.toContain("respond");
    expect(ROUTER.indexOf("handle @cli_install {")).toBeLessThan(ROUTER.lastIndexOf("\thandle {"));
  });

  it("claims nothing else under /cli", () => {
    // `/cli/uninstall` and friends stay free for later scripts, so the matcher is the one exact
    // path — never `/cli`, `/cli/*` or a glob.
    const cliPaths = ROUTER.split("\n")
      .filter((line) => /^\s*(@\S+\s+)?path\s/.test(line))
      .flatMap((line) => line.trim().split(/\s+/))
      .filter((token) => token.startsWith("/cli"));
    expect(cliPaths).toEqual(["/cli/install"]);
  });

  it("sits outside the SPA's block, its CSP and its fallback", () => {
    expect(CLI_BLOCK).not.toContain("try_files");
    expect(CLI_BLOCK).not.toContain("file_server");
    expect(CLI_BLOCK).not.toContain("script-src");
    const appBlock = blockOf(ROUTER, "handle @app {");
    expect(appBlock).toContain("try_files");
    expect(appBlock).not.toContain("/cli/install");
    expect(appBlock).not.toMatch(/^\s*redir\s/m);
  });

  it("is no API path either", () => {
    expect(isApiPath("/cli/install")).toBe(false);
  });
});

describe.each([DOWNLOAD_MAC_ROUTE, DOWNLOAD_WINDOWS_ROUTE])("$path rewrites to apps/api and reverse-proxies", (route) => {
  const matcher = `@download_${route === DOWNLOAD_MAC_ROUTE ? "mac" : "windows"}`;
  /**
   * The asset name carries its version, so this path is never a redirect the router holds by
   * itself — `apps/api` resolves the current build and this router's whole job is to rewrite the
   * public path to the api's own and hand it to the upstream, exactly like `API_PREFIXES` [decided
   * against `CLI_INSTALL_ROUTE`'s shape because there is no single URL to name].
   */
  const DOWNLOAD_BLOCK = blockOf(ROUTER, `handle ${matcher} {`);

  it("answers exactly the download path, rewritten to apps/api's own route", () => {
    expect(ROUTER).toContain(`\t${matcher} path ${route.path}\n`);
    expect(DOWNLOAD_BLOCK).toContain(`rewrite * ${route.rewriteTo}`);
    expect(DOWNLOAD_BLOCK).toContain("reverse_proxy api:3000");
  });

  it("never redirects at the router — the resolution is apps/api's, not a static URL", () => {
    expect(DOWNLOAD_BLOCK).not.toMatch(/^\s*redir\s/m);
  });

  it("sets no header of its own — apps/api writes its own on every response, its 404 included", () => {
    expect(DOWNLOAD_BLOCK).not.toContain("header ");
  });

  it("comes before the SPA's fallback, like every other reverse_proxy", () => {
    expect(ROUTER.indexOf(`handle ${matcher} {`)).toBeLessThan(ROUTER.indexOf("handle @app {"));
  });

  it("is no API prefix either — it lives on this router's own list, not apps/api's", () => {
    expect(isApiPath(route.path)).toBe(false);
  });
});

describe("the browser never holds the assistant's grant", () => {
  it("strips it from every answer the api prefix gives the browser", () => {
    // apps/api issues it on GET /api/auth/session for forward_auth, which is a subrequest of its own
    // and unaffected; the browser's own call to the same route must not carry it home.
    const api = blockOf(ROUTER, "handle @api {").split("\n").map((line) => line.trim());
    const proxy = api.findIndex((line) => line.startsWith("reverse_proxy api:3000"));
    expect(proxy).toBeGreaterThan(-1);
    expect(api.indexOf("header_down -x-moat8-assistant-grant")).toBeGreaterThan(proxy);
  });
});

describe("/assistant reaches the help assistant only through the session check", () => {
  /**
   * The assistant is a separate service that knows nothing about sessions; this block is the whole
   * of its authentication. ⚠ Nothing here runs Caddy.
   */
  const BLOCK = blockOf(ROUTER, "handle @assistant {");
  const lines = BLOCK.split("\n").map((line) => line.trim());
  const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));

  it("claims /assistant/* only while the deployment names an upstream and a shared secret", () => {
    const matcher = blockOf(ROUTER, "@assistant {");
    expect(matcher).toContain(`path ${ASSISTANT_PATH}/*`);
    expect(matcher).toContain('expression `{env.ASSISTANT_UPSTREAM} != "" && {env.ASSISTANT_SECRET} != ""`');
    expect(BLOCK).toContain("reverse_proxy {env.ASSISTANT_UPSTREAM} {");
    expect(ROUTER).not.toContain("{$ASSISTANT_UPSTREAM}");
    expect(ROUTER).not.toContain("{$ASSISTANT_SECRET}");
  });

  it("drops the browser's copy of the router secret and sends its own to the assistant", () => {
    // The assistant believes the account header only next to this secret, so another container on
    // moat8-edge cannot impersonate the router.
    expect(ASSISTANT_ROUTE.secretHeader).toBe("x-moat8-router-secret");
    expect(at("request_header -x-moat8-router-secret")).toBeGreaterThan(-1);
    expect(at("request_header -x-moat8-router-secret")).toBeLessThan(at("forward_auth api:3000 {"));
    expect(at("header_up x-moat8-router-secret {env.ASSISTANT_SECRET}")).toBeGreaterThan(at("reverse_proxy"));
  });

  it("drops the browser's copy of the assistant grant, then copies the one apps/api issued", () => {
    // The grant is the assistant's only way into the internal role: a copy the browser forged must be gone before forward_auth adds the real one.
    expect(ASSISTANT_ROUTE.grantHeader).toBe("x-moat8-assistant-grant");
    expect(at("request_header -x-moat8-assistant-grant")).toBeGreaterThan(-1);
    expect(at("request_header -x-moat8-assistant-grant")).toBeLessThan(at("forward_auth api:3000 {"));
    expect(lines[at("copy_headers")]).toBe(`copy_headers ${ACCOUNT_ID_HEADER} x-moat8-assistant-grant`);
  });

  it("never hands the assistant the browser's cookies", () => {
    // The session and CSRF cookies together are the whole of the person's power in the app: a
    // server holding them can forge `Origin` and echo the token. forward_auth still needs them, so
    // they are dropped on the proxied request alone, not before the session check.
    expect(at("header_up -Cookie")).toBeGreaterThan(at("reverse_proxy {env.ASSISTANT_UPSTREAM} {"));
    expect(at("request_header -Cookie")).toBe(-1);
  });

  it("drops the browser's account header, asks apps/api, then proxies — in that order", () => {
    expect(BLOCK).toContain("route {");
    expect(at(`request_header -${ACCOUNT_ID_HEADER}`)).toBeGreaterThan(-1);
    expect(at(`request_header -${ACCOUNT_ID_HEADER}`)).toBeLessThan(at("forward_auth api:3000 {"));
    expect(at(`uri ${ASSISTANT_ROUTE.authPath}`)).toBeGreaterThan(at("forward_auth api:3000 {"));
    expect(at(`copy_headers ${ACCOUNT_ID_HEADER}`)).toBeGreaterThan(at("forward_auth api:3000 {"));
    expect(at(`uri strip_prefix ${ASSISTANT_PATH}`)).toBeGreaterThan(at(`copy_headers ${ACCOUNT_ID_HEADER}`));
    expect(at("reverse_proxy")).toBeGreaterThan(at(`uri strip_prefix ${ASSISTANT_PATH}`));
    expect(ASSISTANT_ROUTE.authPath).toBe("/api/auth/session");
  });

  it("answers with the same security headers as a miss, and never with the SPA's fallback", () => {
    for (const header of NOTHING_HERE_SECURITY_HEADERS) {
      expect(BLOCK).toContain(`header ${header.name} "${header.value}"`);
    }
    expect(BLOCK).not.toContain("try_files");
    expect(ROUTER.indexOf("handle @assistant {")).toBeLessThan(ROUTER.indexOf("handle @app {"));
  });

  it("is not in the dev proxy — vite dev has no forward_auth to put in front of it", () => {
    expect(Object.keys(devProxyConfig())).not.toContain(ASSISTANT_PATH);
  });

  it("is no API path", () => {
    expect(isApiPath("/assistant/chat")).toBe(false);
  });
});

describe("caching [spec §4.3]", () => {
  it("serves the shell no-store and the hashed assets immutable", () => {
    expect(ROUTER).toContain('header @shell Cache-Control "no-store"');
    expect(ROUTER).toContain('header @hashed Cache-Control "public, max-age=31536000, immutable"');
  });

  it("matches the paths the build actually emits, under /app", () => {
    // `vite.config.ts` sets `base: "/app/"`, so the hashed URLs in `dist/index.html` are
    // `/app/assets/…`. A matcher left at `/assets/*` would silently stop matching anything.
    expect(ROUTER).toContain(`@hashed path ${APP_BASE_PATH}/assets/*`);
    // Not a list of shell paths: a deep link falls back to index.html and must be no-store too.
    expect(ROUTER).toContain(`@shell not path ${APP_BASE_PATH}/assets/*`);
  });
});

describe("the router logs no request header, client address or query [telegram-connector spec §5]", () => {
  /**
   * This router writes no access log, but Caddy's **default** logger still gets an `http.log.error`
   * entry for every request the upstream fails — carrying the request's headers and full URI. With
   * the api down for a deploy, that is every Telegram bot's standing webhook secret
   * (`X-Telegram-Bot-Api-Secret-Token`) and every OAuth callback's `?code=` in `docker logs`. Caddy
   * hides only `Cookie` and `Authorization` on its own, so the default logger is filtered here, as
   * the edge's is (`deploy/dev/edge/Caddyfile`). Seen against `caddy:2-alpine` before and after.
   */
  it("opens with a global block that filters the default logger", () => {
    const global = ROUTER.slice(ROUTER.indexOf("\n{\n"), ROUTER.indexOf("\n}\n") + 3);
    expect(ROUTER.indexOf("\n{\n")).toBeLessThan(ROUTER.indexOf("vault.example.com {"));
    expect(global).toMatch(/\n\tlog \{\n/);
    expect(global).toContain("format filter {");
    for (const field of [
      "request>headers delete",
      "resp_headers delete",
      "request>remote_ip delete",
      "request>client_ip delete",
      "request>remote_port delete",
      "request>uri regexp `\\?.*$` \"\"",
    ]) {
      expect(global, field).toContain(field);
    }
  });
});

describe("the committed Caddyfile is the generator's output [dashboard spec §4.1]", () => {
  /**
   * The third consumer, and the one that ships. `apps/web/Caddyfile` is what the container serving
   * the SPA loads, so an artifact that has drifted from `API_PREFIXES` is a *deployed* routing table
   * nothing in this repository describes — exactly what committing the list was meant to prevent.
   * Regenerate with `pnpm router-config` from the repo root; do not edit the file.
   *
   * The three values are Caddy `{$VAR}` placeholders rather than one environment's real ones, so
   * one committed artifact serves the local stack and a real contour alike
   * (`src/routing/main.router-config.ts` argues it).
   */
  it("matches, byte for byte, what `pnpm router-config` prints", () => {
    const committed = readFileSync(fileURLToPath(new URL("../Caddyfile", import.meta.url)), "utf8");
    const generated = `${productionRouterConfig({
      publicOrigin: "{$SITE_ADDRESS}",
      apiUpstream: "{$API_UPSTREAM}",
      assetRoot: "{$ASSET_ROOT}",
    })}\n`;
    expect(committed).toBe(generated);
  });
});

describe("isApiPath", () => {
  /**
   * ⚠ The argument is an **absolute** pathname, not a route inside the SPA: `router.tsx` sets a
   * `basepath`, so `/devices` in the address bar is `/app/devices` and the two spellings are
   * different things [`session/step-up-resume.ts`].
   */
  it("claims the prefix and everything under it", () => {
    expect(isApiPath("/api")).toBe(true);
    expect(isApiPath("/api/dashboard/connections")).toBe(true);
    expect(isApiPath("/api/auth/google/start")).toBe(true);
    expect(isApiPath("/api/device/pulse")).toBe(true);
    expect(isApiPath("/api/oauth/callback")).toBe(true);
  });

  it("does not claim a path that merely starts with the same letters", () => {
    // `/apix` is nobody's, and it is certainly not the API's.
    expect(isApiPath("/apix")).toBe(false);
    expect(isApiPath("/apiary/nope")).toBe(false);
  });

  it("no longer claims the four top-level names the API used to answer on", () => {
    // They moved under `/api` wholesale, so as absolute paths these belong to nobody — and as SPA
    // routes they are `/app/…` anyway. Claiming them would be this table describing a layout that
    // has not existed since the landing page took the root.
    for (const path of ["/v1/pulse", "/auth/google/start", "/oauth/callback", "/dashboard/connections"]) {
      expect(isApiPath(path)).toBe(false);
    }
  });

  it("does not claim the SPA's own screens, in either spelling", () => {
    for (const path of ["/", "/sources/abc", "/devices", "/devices/new", "/account", "/vaults", "/sign-in"]) {
      expect(isApiPath(path)).toBe(false);
      expect(isApiPath(`${APP_BASE_PATH}${path}`)).toBe(false);
    }
  });
});
