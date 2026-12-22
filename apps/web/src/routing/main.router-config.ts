import { productionRouterConfig } from "./router-config.js";

/**
 * **Writes the router's config out of `api-prefixes.ts`, the way `apps/api`'s `main.openapi.ts`
 * writes the OpenAPI documents**.
 *
 * `router-config.ts` had a generator and no caller: the production half was a function nothing ran,
 * so the file that exists to keep one routing table also had a copy of it living in somebody's
 * `Caddyfile`. This is the caller. `pnpm router-config` (repo root) pipes it into
 * `apps/web/Caddyfile`, which is **committed and generated** — `test/routing-table.test.ts` fails
 * when the two disagree, so the container's routing cannot drift from the list.
 *
 * ## Why the three values are Caddy placeholders rather than real ones
 *
 * `{$VAR}` is expanded by Caddy when it loads the file, so one generated artifact serves every
 * environment: the local stack sets `SITE_ADDRESS=:80`, and a real contour sets it to the domain
 * it answers on. The alternative — generating a file per environment — would mean the committed
 * one is nobody's, and the drift test would have nothing to hold.
 *
 * ⚠ **`SITE_ADDRESS` is a Caddy site address, not `PUBLIC_ORIGIN`.** They carry the same value only
 * where this Caddy is the outermost one and terminates TLS itself. Behind another proxy it is
 * `:80`, and `PUBLIC_ORIGIN` stays the `https://…` origin the browser typed — `apps/api` builds
 * both Google `redirect_uri`s and the CSRF `Origin` check out of that one, and neither has anything
 * to do with which interface this container listens on.
 *
 * It prints to stdout and writes nothing: `apps/web`'s project is `types: []` on purpose — nothing
 * under `src/` may name `node:fs` — so the redirect is the shell's.
 */
console.log(
  productionRouterConfig({
    publicOrigin: "{$SITE_ADDRESS}",
    apiUpstream: "{$API_UPSTREAM}",
    assetRoot: "{$ASSET_ROOT}",
  }),
);
