# **The dashboard, and the one origin it shares with `apps/api`**.
#
#     docker build -f apps/web/Dockerfile -t moat8-web:local.    # from the repo root
#
# Two things in one image, and they are not separable: the built SPA, and the router that puts it and
# `apps/api` behind a single origin. **There is no CORS anywhere in `apps/api`, deliberately** — a
# browser on a second origin gets `403` on every write (the CSRF `Origin` check) and does not send
# the session cookie at all (`SameSite=Lax`). Serving the SPA from its own host is therefore not a
# looser deployment; it is a broken one.
#
# ## The Caddyfile is generated, not written here
#
# `apps/web/Caddyfile` is `pnpm router-config`'s output from `src/routing/api-prefixes.ts` — the one
# committed routing table — and `test/routing-table.test.ts` fails when the file and the list
# disagree.
#
# Caddy over nginx for the fallback [router-config.ts]: `handle` blocks are mutually exclusive and
# evaluated top to bottom, so "`/api` reaches the API, `/app` is the SPA, nothing else is ours" is
# readable as written. A miss under `/api` comes back as the API's `{error, message, details}` —
# never the SPA shell with a 200 — and a request for anything outside those two prefixes is a `404`,
# bar the one redirect for the CLI's install line (`/cli/install`, below).
FROM node:24-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app

# `--filter "@moat8/web..."` is `@moat8/web` and `@moat8/contract`, and nothing else in the
# workspace — the same reason the server image filters [see the root Dockerfile].
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY packages/contract/package.json packages/contract/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@moat8/web..."

COPY tsconfig.base.json tsconfig.json ./
COPY packages/contract packages/contract
COPY apps/web apps/web

# `tsc -b && vite build` — the package's own script, unchanged. Asset names are hashed, which is
# what makes the `immutable` header in the Caddyfile safe.
ARG VITE_MOAT8_CLIENT_FLAVOR
ARG VITE_SUPPORT_EMAIL
ARG VITE_EXPERT_URL
ARG VITE_WORKFLOWS_URL
RUN pnpm --filter @moat8/web build

# ── The router ────────────────────────────────────────────────────────────────────────────────
FROM caddy:2-alpine AS runtime
# Caddy uses system trust for HTTPS upstreams and ACME.
RUN apk add --no-cache --upgrade 'ca-certificates>=20261020-r0' 'ca-certificates-bundle>=20261020-r0'

# **Into `/srv/app`, not `/srv`** — the URL path and the filesystem path agree, so `/app/assets/x.js`
# is the file `/srv/app/assets/x.js` and the Caddyfile needs no `uri strip_prefix` whose effect on
# the `@hashed` and `@shell` matchers would depend on Caddy's directive order. `ASSET_ROOT` stays the
# root (`/srv`); `vite.config.ts`'s `base` is what puts `/app` into the emitted URLs.
COPY --chmod=755 --from=build /app/apps/web/dist /srv/app
COPY --chmod=755 apps/web/Caddyfile /etc/caddy/Caddyfile

# The three placeholders the generated file leaves for the environment. Caddy expands `{$VAR}` when
# it loads the config, so one committed artifact serves every stack.
#
# ⚠ `SITE_ADDRESS` is **not** `PUBLIC_ORIGIN`. `:80` means "answer on port 80, plain HTTP" and is
# right wherever something else terminates TLS in front. Set it to a domain — `vault.example.com` —
# only when this Caddy is the outermost one, in which case it obtains a certificate itself.
# `PUBLIC_ORIGIN` belongs to `apps/api` either way: it is the origin the browser typed, and both
# Google `redirect_uri`s and the CSRF check are built from it.
ENV SITE_ADDRESS=:80
ENV API_UPSTREAM=api:3000
ENV ASSET_ROOT=/srv

# The fourth is read per request (`{env.CLI_INSTALL_URL}`), not when the file loads: the URL
# `GET /cli/install` answers `302` to — the `install.sh` asset of this deployment's CLI releases repo
# [`src/routing/api-prefixes.ts`, `CLI_INSTALL_ROUTE`]. Empty by default, and empty means the route
# does not exist: `/cli/install` is the same `404` as any other path that is nobody's. Each
# deployment can set the installer URL.
ENV CLI_INSTALL_URL=""

EXPOSE 80

# `GET /health` is `apps/api`'s and is **not** in the routing table [openapi.operations.ts: it is in
# neither document]. This one is the router's own liveness — it answers the SPA shell from the file
# server, proving the config loaded *and* that the `/app` block resolves, and says nothing about
# whether the API behind it is up. `/index.html` would now be a `404`: outside `/app`, nothing here
# is served.
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=5 \
    CMD wget -q -O /dev/null http://127.0.0.1/app/index.html || exit 1
