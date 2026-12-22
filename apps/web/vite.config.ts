import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { APP_BASE_PATH } from "@moat8/contract";
import { DEV_API_TARGET } from "./src/routing/api-prefixes.js";
import { devServerOptions } from "./src/routing/local-https.js";
import { devProxyConfig } from "./src/routing/router-config.js";
import { securityHeadersForPath } from "./src/routing/security-headers.js";

/**
 * Where the dev **and** preview servers send the API prefixes.
 *
 * `DEV_API_TARGET` (127.0.0.1:3000, `config.schema.ts`'s `DEFAULT_API_PORT`) is the ordinary dev
 * loop's answer and stays the default. The override exists for one caller — the browser harness,
 * `apps/api/test/support/browser-host.ts` — which boots `apps/api` on an **ephemeral** port because
 * 3000 is not a number a harness may assume is free. Rejected: a `--api-target` CLI flag, which
 * vite has no way to pass through to a config file.
 */
const apiTarget = process.env.MOAT8_PREVIEW_API_TARGET ?? DEV_API_TARGET;

/**
 * **One pipeline, shared with `vitest`**.
 *
 * `apps/desktop` bundles with a hand-written esbuild script and that is right *there* — Electron
 * loads over `file://`, needs an IIFE and has no dev-server story. None of it transfers: a dashboard
 * needs HMR, a request proxy, hashed asset names, an `index.html` the build rewrites, CSS handling
 * and route-level splitting, and writing that on raw esbuild is the definition of the thing this
 * effort was told not to produce.
 *
 * The repo-specific argument is stronger than the general one: `vitest` **is** Vite's transform
 * pipeline, and it is already the test runner here. Choosing Vite means the app and its tests
 * compile through one configuration rather than two that drift.
 */
export default defineConfig({
  plugins: [react(), {
    name: "payment-page-security-headers",
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        for (const [name, value] of Object.entries(securityHeadersForPath(request.url ?? "/"))) response.setHeader(name, value);
        next();
      });
    },
  }],
  /**
   * **The prefix, and it is the same one three other things hold** [`packages/contract/paths.ts`].
   *
   * The hashed
   * asset `src`s in `index.html`, the fonts, the source maps. has to be absolute *under* `/app`
   * rather than under `/`. A relative base would work for the entry point and break the moment a
   * deep link (`/app/devices/new`) asked the browser to resolve `assets/main.js` against it.
   *
   * The trailing slash is Vite's requirement, not ours: `base` names a directory.
   *
   * It is one of three places the same prefix appears, and the other two follow from it —
   * `router.tsx`'s `basepath`, so the address bar and the route tree agree, and `router-config.ts`'s
   * `/app/assets/*` header matcher, so the immutable cache header lands on the files this emits.
   */
  base: `${APP_BASE_PATH}/`,
  server: {
    /**
     * When `MOAT8_DEV_HTTPS_CERT` and `MOAT8_DEV_HTTPS_KEY`
     * name a certificate and its key**. plain HTTP on `localhost` otherwise. `src/routing/local-https.ts` decides; `apps/api/README.md` has the setup.
     */
    ...devServerOptions(process.env, (path) => readFileSync(path, "utf8")),
    /**
     * **The dev proxy, generated from `api-prefixes.ts`**. The browser sees one origin,
     * so cookies, `SameSite` and `apps/api`'s deny-by-default `Origin` check behave the way they do
     * in production.
     *
     * What it cannot buy is a faithful cookie. `platform/config` weakens the name and skips the
     * `__Host-`/`Secure` invariant in development, by design. Nothing here should be contorted to approximate production's cookie.
     */
    proxy: devProxyConfig(apiTarget),
  },
  /**
   * **The built bundle, behind the same generated proxy**.
   *
   * `vite preview` is what the browser suite runs against, so the Playwright walk exercises the
   * artifact that ships rather than a dev-server transform of it — the same artifact
   * `test/web-invariants.test.ts` scans for internal state strings. The proxy table is the same
   * function of the same list as the dev server's and as the production Caddy config's, so the
   * harness cannot route differently from either.
   */
  preview: {
    proxy: devProxyConfig(apiTarget),
    /**
     * **The production policy, on the server the browser suite actually loads pages from**
     * [`src/routing/security-headers.ts`].
     *
     * Caddy is not in the Playwright harness — `test/browser/global-setup.ts` boots `apps/api` and
     * `vite preview`, and nothing else — so without this the walk would exercise the shipped bundle
     * under no policy at all and the first anyone heard of a violation would be the day a modal
     * stopped opening in production. Same table, same values, rendered for a different server.
     *
     * `server` (the dev loop) is deliberately not given them, and `security-headers.ts` says why.
     */

  },
  build: {
    // Self-only fonts must remain files, including small font subsets.
    assetsInlineLimit: 0,
    // Hashed names are what make the `immutable, max-age=31536000` header in
    // `router-config.ts` safe. Combined with `base`, this is what puts the emitted URLs under
    // `/app/assets/*` — the path that header matches on.
    assetsDir: "assets",
    // Source maps in production: the bundle is served to a browser either way, and a stack trace
    // nobody can read is a bug report nobody can act on. Nothing secret is in this bundle —
    // `test/web-invariants.test.ts` is the thing that keeps it that way.
    sourcemap: true,
  },
});
