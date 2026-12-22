# **One image for every server role** — api, admin, worker, cron, migrate.
#
# The role is the container's command, never a second image: all four entrypoints boot the same
# `AppModule`, and an image per role would be four things to keep in step for no isolation bought.
#
#     docker build -t moat8-api:local .            # from the repo root — the context is the workspace
#     docker run … moat8-api:local node apps/api/dist/main.migrate.js
#
# ## Why the context is the repo root
#
# `apps/api` is a pnpm workspace member: it resolves `@moat8/contract` through the root
# `pnpm-lock.yaml` and `pnpm-workspace.yaml`, so no context under `apps/` can install it. `.dockerignore`
# is what keeps that context from being the whole checkout.
#
# ## Why the install is filtered
#
# `--filter "@moat8/api..."` installs `@moat8/api` and the workspace packages it depends on, and
# nothing else. Without it pnpm resolves the entire workspace — `apps/desktop` included, and with it
# ~120 MB of Electron that has no business on a server.

FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
# The version is `packageManager` in the root package.json; corepack reads it rather than being told
# it twice.
RUN corepack enable
WORKDIR /app

# ── Dependencies ──────────────────────────────────────────────────────────────────────────────
#
# Manifests and the lockfile alone, so this layer is rebuilt when a dependency changes and not when
# a source file does.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/contract/package.json packages/contract/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@moat8/api..."

# ── Build ─────────────────────────────────────────────────────────────────────────────────────
#
# `tsc -b` over the project reference graph: `packages/contract` first, then `apps/api`. It is the
# repo's own build [root tsconfig.json], not a bundler this image invented.
#
# ⚠ `.dockerignore` excludes `dist/` and `*.tsbuildinfo`. That is not tidiness: a `tsbuildinfo` from
# the host would tell `tsc -b` its output is up to date, and the image would ship whatever `dist/`
# came in with — or nothing at all.
FROM deps AS build
COPY tsconfig.base.json tsconfig.json ./
COPY packages/contract packages/contract
COPY apps/api apps/api
RUN pnpm exec tsc -b apps/api

# ── Runtime ───────────────────────────────────────────────────────────────────────────────────
#
# A fresh install rather than a copy of the build stage's `node_modules`: `--prod` drops
# TypeScript, drizzle-kit, tsx and `@moat8/client-core` (a *dev* dependency of `apps/api` on
# purpose — the server must never import the client's engine, and its own package.json says why).
FROM base AS runtime
ENV NODE_ENV=production

# `--chmod` on every copy from the checkout: the process runs as `node`, and a checkout made under
# a strict umask (077) holds files only their owner can read.
COPY --chmod=755 package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chmod=755 apps/api/package.json apps/api/
COPY --chmod=755 packages/contract/package.json packages/contract/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@moat8/api..."

# ── The Vendored Extractor's worker ───────────────────────────────────────────────────────────
#
# Keep these layers ahead of `COPY dist` so TypeScript changes can reuse them.
#
# ⚠ **Python 3.13, from the official image rather than from `apt`.** `bookworm`'s `python3` is 3.11
# and the fork pins `>=3.13,<3.14`; copying `/usr/local` out of `python:3.13-slim-bookworm` merges a
# second toolchain into this image beside node's, which shares the base and therefore the libc.
# Nothing overlaps: node owns `bin/node`, `bin/npm` and `lib/node_modules`, python owns `bin/python*`
# and `lib/python3.13`. The whole prefix rather than three cherry-picked paths, because the
# interpreter, its shared library and its standard library have to arrive together and a `COPY`
# naming a file a future tag renames is a build that breaks for a reason nobody enjoys finding.
COPY --from=python:3.13-slim-bookworm /usr/local /usr/local

# `libssl3` is what `python:3.13-slim-bookworm`'s own `_ssl` module links against and
# `node:24-bookworm-slim` does not ship — checked with `ldd` on the copied `/usr/local/bin/python3.13`
# in the built image, not guessed. Nothing else was missing at the same check.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libssl3 \
    && rm -rf /var/lib/apt/lists/*

# The fork's four dependencies, in one virtual environment of the image's own, pinned to what
# `vendor/airweave/backend`'s own venv runs at the commit this image carries. Un-pinned
# versions would drift the moment upstream — or our fork — cuts a new release; `AIRWEAVE_WORKER_PYTHON`
# names this venv, so a fork checked out elsewhere does not have to carry one built on somebody's laptop
# for a different architecture.
RUN ldconfig \
    && pip_bootstrap='https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl#sha256=fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70' \
    && /usr/local/bin/python3.13 -m pip install --no-cache-dir --disable-pip-version-check --no-index --no-deps "$pip_bootstrap" \
    && /usr/local/bin/python3.13 -m venv /opt/airweave-venv \
    && /opt/airweave-venv/bin/pip install --no-cache-dir --disable-pip-version-check --no-index --no-deps "$pip_bootstrap" \
    && /opt/airweave-venv/bin/pip install --no-cache-dir --disable-pip-version-check \
       'certifi>=2026.10.19' httpx==0.28.1 tenacity==9.1.4 pydantic==2.13.5 pydantic-settings==2.15.0

# **Our own Python** — the process a vendored Source runs in. It has no dependencies of its own and
# no build step: `worker-channel.ts` resolves it four levels above `dist/modules/ingestion/vendored/`,
# which is this path, exactly as the migrator resolves `drizzle/`.
COPY --chmod=755 apps/api/python apps/api/python

# Airweave is vendored in the repository. See `vendor/airweave/README.md` for provenance.
COPY --chmod=755 vendor/airweave/LICENSE /opt/airweave/LICENSE
COPY --chmod=755 vendor/airweave/backend/airweave /opt/airweave/backend/airweave
ENV AIRWEAVE_BACKEND_DIR=/opt/airweave/backend
ENV AIRWEAVE_WORKER_PYTHON=/opt/airweave-venv/bin/python

COPY --from=build /app/packages/contract/dist packages/contract/dist
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --chmod=755 apps/api/bin/admin /usr/local/bin/admin

# The migrations, at the path the migrator resolves. `platform/db/migrate.ts` reads them as
# `../../../drizzle` relative to its own module — `dist/platform/db/` → `apps/api/drizzle` — so that
# it is one folder whether the caller is this image, `tsx`, or vitest. Without this line
# `main.migrate.js` starts and finds nothing to apply.
COPY --chmod=755 apps/api/drizzle apps/api/drizzle

# VendoredWorkerCheck verifies the worker and its dependencies at startup.

# Nothing here writes to the filesystem: the Delivery Buffer is an object store and
# the logs go to stdout.
USER node

# 3000 is the api, 3001 the admin surface [config.schema.ts]. ⚠ `EXPOSE` documents; it publishes
# nothing. **Admin must stay out of every public ingress** — keep it on an internal network.
EXPOSE 3000 3001

# The default role. The other four are the same image with another command:
#
#     node apps/api/dist/main.admin.js
#     node apps/api/dist/main.worker.js
#     node apps/api/dist/main.cron.js
#     node apps/api/dist/main.migrate.js
#
# Not a role, but the same image and the same one-shot shape as `migrate`: the operator's way back
# for a Connection stuck `needs_reconnect`, run by hand rather
# than by anything that schedules it —
#
#     docker exec <api container> node apps/api/dist/main.revive.js <connectionId>
#
# Exec form on purpose: `node` is PID 1 and receives SIGTERM itself, which is what
# `platform/shutdown.ts` is waiting for. Behind a shell it would never arrive.
CMD ["node", "apps/api/dist/main.api.js"]
