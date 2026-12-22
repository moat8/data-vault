# `@moat8/api`

NestJS API, admin, worker, cron and assistant services.

## HTTP request and error logs

API, admin and assistant write JSON lines through the existing redacting logger. Read a bounded
window from the local stack, or copy the response's `X-Request-ID` to find one attempt:

```sh
docker compose -f docker-compose.local.yml logs --no-log-prefix --no-color --since 10m --tail 200 api
docker compose -f docker-compose.local.yml logs --no-log-prefix --no-color --since 10m --tail 200 api 2>&1 | rg -F 'REQUEST-UUID'
```

Nest's JSON envelope carries `level`, `timestamp`, `pid`, `context`; the event is in `message`.
`http_request` records method, route template, status, duration and `completed`/`aborted` outcome.
A related `http_error` adds safe error categories, codes and code locations under the same
server-generated ID. Completed 5xx use `error`, aborts `warn`, other completions `log`; ordinary
4xx do not produce an exception diagnostic. An abort before headers has no status; an abort after
headers may retain 200 and still means the response did not finish. Successful matched health
probes are suppressed; failed/aborted health is retained. The separate metrics listener is excluded.

New events omit bodies, headers, query strings, raw paths, connector contents, provider messages
and secrets. Trusted internal Account/Vault/Connection/Device IDs may identify affected objects;
provider object IDs and customer-supplied strings are not diagnostic fields. Existing application
logs are not all covered by this contract: share selected diagnostic events, not a complete dump,
and do not forward container logs to an external collector.

Docker rotates these logs at `100m` per file, three files per container, including local server
roles. This bounds bytes, not days; rotation, container replacement or a crash can lose history.
For machine parsing, combine stdout/stderr without Compose prefixes or CLI timestamps.

## Local infrastructure

`docker-compose.dev.yml` at the repo root brings up Postgres, Redis and MinIO — one command, run
from the repo root:

```sh
docker compose -f docker-compose.dev.yml up -d --build
```

Local ports for the development services:

| Service | Container port | Host port |
|---|---|---|
| Postgres | 5432 | **5434** |
| Redis | 6379 | **6381** |
| MinIO (S3 API) | 9000 | **9002** |
| MinIO (console) | 9003 | **9003** |
| The customer's PostgreSQL | 5432 | **5435** |
| The customer's OpenSSH bastion | 22 | **2225** (loopback only) |

The last two are not ours. The customer's PostgreSQL is the database a PostgreSQL Source reads in
the integration suite. The suite's global setup turns TLS on there (it mints the certificate) and
makes one role and one database per test file; without it those suites are skipped with a banner.
Another address goes in `CUSTOMER_DATABASE_URL` (its superuser, plaintext).

The bastion (`--build` the first time; its image is `apps/api/test/fixtures/bastion/`) is what a
tunnelled PostgreSQL Source dials; it forwards to `customer-postgres:5432` and `postgres:5432` on the
compose network. The tests make their own bastion users and throwaway `sshd` instances through its
root-only admin command, so runs at once never collide; without it the bastion suite is skipped with
a banner. Another address goes in `BASTION_ADDRESS` (`host:port`).

Point `DATABASE_URL` at the mapped Postgres port to use it:

```sh
export DATABASE_URL=postgres://moat8:moat8@localhost:5434/moat8
```

Bring it down (and drop the volumes, for a clean slate) with:

```sh
docker compose -f docker-compose.dev.yml down -v
```

## The stack in Docker, in three states

`docker-compose.local.yml` `include`s the file above rather than restating it, and adds the roles
behind **profiles** — because "everything in Docker" and "nothing in Docker" are both wrong most
days:

```sh
docker compose -f docker-compose.local.yml up -d                            # infra + the bucket
docker compose -f docker-compose.local.yml --profile queue up -d --build    # + migrate, worker, cron
docker compose -f docker-compose.local.yml --profile app   up -d --build    # + api, admin, web :8080
```

- **Default** is the daily loop's half: the same three containers as `docker-compose.dev.yml`, plus
  the one thing it lacks — the Delivery Buffer's bucket. Everything else runs on the host, where
  Vite's generated dev proxy already gives one origin on `:5173` and a debugger can stop on a line.
- **`queue`** is the useful middle: nobody debugs the worker or cron, and without them there is no
  refresh loop to watch. Set `PUBLIC_ORIGIN=http://localhost:5173` in a `.env` at the repo root so
  the containers know where the browser actually is.
- **`app`** is not a development loop and should not become one — it answers *does the thing that
  ships build and boot*. Api and admin are published on **3100**/**3101** for curl, the CLI and the
  desktop app, but a browser must use `8080`: that is what `PUBLIC_ORIGIN` names, and the CSRF check
  compares every write against it.

All of it runs at `NODE_ENV=development`: outside development the boot demands a `Secure`,
`__Host-`-prefixed cookie, which means HTTPS, which means a domain — so a production-shaped local
stack would have to defeat the check that is worth keeping. ⚠ This stack and
`docker-compose.dev.yml` cannot both be up; they bind the same host ports.

The root `Dockerfile` builds the API services. `apps/web/Dockerfile` builds the app and its router.

## Docker with source mounts and reload

`docker-compose.watch.yml` overlays the local stack with Node 24, Vite HMR, `tsc --watch` and
`node --watch`. The checkout is mounted at `/app`; Linux dependencies and API/contract build output
live in named volumes, separate from the host's `node_modules` and `dist`. Source edits need no image
rebuild. This lightweight image does not carry Python/Airweave; vendored Sources remain unavailable.

Run from the repository root. The overlay reuses the local infrastructure services.

```sh
d() {
  docker compose -p moat8-vault-local \
    -f docker-compose.local.yml -f docker-compose.watch.yml --profile app "$@"
}

# Start infrastructure only if it is not already running.
docker compose -p moat8-vault-local -f docker-compose.dev.yml up -d

# Once, using Node 24: keep this ignored private signing key across restarts.
node --input-type=module <<'JS'
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync('.env.docker-watch')) {
  const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  writeFileSync('.env.docker-watch', 'OAUTH_JWKS=' + JSON.stringify({ keys: [
    { ...key, kid: 'local-docker-watch', alg: 'EdDSA', use: 'sig' }
  ] }) + '\n', { mode: 0o600 });
}
JS

d build dev-build
docker compose -p moat8-vault-local -f docker-compose.local.yml --profile app build converter
d up -d --no-deps --no-build dev-build mailpit minio-init converter
d wait dev-build                         # initial TypeScript build must exit 0
d up -d --no-deps --no-build migrate
d wait migrate                           # migrations must exit 0
d up -d --no-deps --no-build compiler api admin worker cron web
```

Open **http://localhost:5173/app/**. Enter any test email address, then open its sign-in link in
**http://localhost:8025** (Mailpit) and press **Sign in**. Mail stays local; Google credentials are
optional. Use `localhost` consistently because cookies and CSRF checks depend on the origin.
The API is also available at **http://localhost:3100**, with liveness at `/health` and OAuth metadata
at `http://localhost:5173/api/oauth/.well-known/openid-configuration`.

```sh
d logs -f --tail 50 api web compiler worker cron
d restart api web worker cron            # restart app processes
d stop web api admin worker cron compiler converter mailpit   # keep infrastructure and all data
```

To resume, repeat the `up`/`wait` commands above. After changing dependencies, update the Linux
volumes with `d exec compiler pnpm install --frozen-lockfile --filter @moat8/api... --filter @moat8/web...`
and restart the app processes. Rebuild the dev image when changing `Dockerfile.dev` or Node.
`tsc` writes ignored incremental metadata into the checkout; avoid running a host compiler against
the same API/contract projects while Docker watch is running.

## Admin commands inside Docker

Both the runtime and dev images install `admin` in `PATH`. Rebuild the image and recreate the
container once to get it; the dev loop still needs its initial TypeScript build above.

```sh
docker exec moat8-vault-local-api-1 admin apps list
docker exec moat8-vault-local-api-1 admin apps --help
docker exec moat8-vault-local-api-1 admin --help
# With the d() helper above:
d exec api admin apps list
```

`admin COMMAND [ARGS...]` runs the existing `node /app/apps/api/dist/main.COMMAND.js`, preserving
arguments, environment, working directory, output and exit status. Supported commands: `apps`,
`billing-ops`, `revive`, `seed`, `migrate`, `assistant-db-role`, `slack-archive-adopt`, `ibkr-check`,
`openapi`. Their existing prerequisites and operator procedures still apply.

## Local HTTPS on `local.moat8.test`

Fathom refuses a `localhost` redirect URI and demands HTTPS, so connecting Fathom locally needs the
dev loop on `https://local.moat8.test:5173`. Only scheme and host change; the port is Vite's.
Nothing else needs it — without the steps below everything stays on `http://localhost:5173`.

1. **The hosts-file line**, in `/etc/hosts`:

   ```
   127.0.0.1 local.moat8.test
   ```

   This keeps the OAuth callback on your machine.

2. **A certificate the browser trusts**, from [mkcert](https://github.com/FiloSottile/mkcert). Keep
   it outside the checkout:

   ```sh
   brew install mkcert       # nss too, for Firefox
   mkcert -install           # once per machine: mkcert's local CA into the trust store
   mkdir -p ~/.config/moat8/local-https
   mkcert -cert-file ~/.config/moat8/local-https/cert.pem \
          -key-file  ~/.config/moat8/local-https/key.pem  local.moat8.test
   ```

3. **The dev server**, with both variables set — HTTPS needs both, one alone refuses to start:

   ```sh
   MOAT8_DEV_HTTPS_CERT="$HOME/.config/moat8/local-https/cert.pem" \
   MOAT8_DEV_HTTPS_KEY="$HOME/.config/moat8/local-https/key.pem" \
   pnpm web
   ```

   It listens on `127.0.0.1:5173` and does not slide to another port when `5173` is taken — the
   redirect URI names that one. `apps/web/src/routing/local-https.ts` says why.

4. **The API**, in `apps/api/.env`:

   ```sh
   PUBLIC_ORIGIN=https://local.moat8.test:5173
   ```

   Then open `https://local.moat8.test:5173/app/`, not `localhost`: the CSRF check compares every
   write's `Origin` against this value.

- **Fathom.** Register `https://local.moat8.test:5173/api/oauth/callback` with Fathom. Set
  `FATHOM_SOURCE_CLIENT_ID` and `FATHOM_SOURCE_CLIENT_SECRET` in `apps/api/.env`.
- **Google sign-in** on this origin needs `https://local.moat8.test:5173/api/auth/google/callback`
  added to the local sign-in client, and `…/api/oauth/callback` to the Source client for the Google
  Sources. Or sign in by email: without `SMTP_HOST` the link is printed to `apps/api`'s stdout.
- **Back to plain HTTP**: unset the two variables and put `PUBLIC_ORIGIN` back to
  `http://localhost:5173`.

## Database

Drizzle over `pg`. The TypeScript schema is the source of truth; SQL migrations are
generated from it, reviewed by hand, and applied by a **command of their own**.

```sh
pnpm --filter @moat8/api db:generate    # diff the schema → apps/api/drizzle/NNNN_*.sql, then read it
pnpm --filter @moat8/api migrate        # apply — needs DATABASE_URL; `node dist/main.migrate.js` in the image
```

- **Migrations never run on api boot**. Four entrypoints racing a
  migration on rollout is a failure mode we can simply not have, so `migrate` is a fifth
  entrypoint from the same image that applies and exits (`0` applied, `1` refused or failed).
- **No down-migrations.** Rollback is a restore plus a forward fix.
- **`apps/api/drizzle/meta/` is committed** — the journal is what the migrator applies from and the
  snapshots are what the next `generate` diffs against. The root `.gitignore` ignores `*.json`
  wholesale, so there is an explicit exception for it.
- Tables live beside the module that owns them, in a `*.table.ts` file — that suffix is the glob
  `drizzle.config.ts` collects. A table in a file named anything else gets no migration.
- Conventions every table obeys (`src/platform/db/columns.ts`): `snake_case` plural names, uuid
  primary keys minted in application code as **UUIDv7** (`newUuidV7()`, one helper, never inline),
  `created_at`/`updated_at` as `timestamptz` maintained by the application rather than a trigger,
  **no soft delete**, and state machines as `text` + a Zod union rather than a pg enum.

### `VaultScope` — the scope you cannot forget

`src/platform/db/scope/` carries the core's highest-value invariant: *"forgot to
filter by tenant" must not be expressible.*

- `VaultScope` is exported as a **type only**, so there is no `new VaultScope(...)` anywhere. Two
  doors mint one: `mintVaultScopeForResolvedPrincipal` (what L1's guard calls, off an
  authenticated principal and never off a body or a query) and `vaultScopeForTest` in
  `vault-scope.testing.ts` (tests). A test asserts nothing under `src/` imports the second.
- **Every repository method over a tenant-owned table takes it as its first parameter**, never as
  an optional `vaultId`. `test/scope-first-parameter.test.ts` parses every `*.repository.ts` and
  fails the build otherwise.
- Repositories with no tenant — `accounts` now, `sessions` at L1 — live under **`unscoped/`**, so
  the exception is visible in the import path.
- Raw SQL goes through `ScopedDatabase.execute`, which refuses to run a
  statement that never referenced the scope. Not `db.execute`.
- Fail closed: every helper re-checks the scope at runtime, and nothing degrades to unscoped.

## Tests

Two vitest projects, both driven from the **root** `vitest.config.ts` — there is no
`apps/api`-local vitest config:

- **`unit`** — no infrastructure. Runs as part of the repo-wide sweep (`pnpm test` from the root).
- **`integration`** — needs the stack above. Lives under `apps/api/test/integration/`.

Run just one project from the repo root:

```sh
pnpm exec vitest run --project=unit
pnpm exec vitest run --project=integration
```

### Without the stack

The `integration` project **skips loudly** when `DATABASE_URL` is unset: a banner from its
`globalSetup` (`apps/api/test/support/global-setup.ts`), and every integration test file reports
as **skipped** in the run summary rather than silently not existing. With `CI=true` set, the same
condition is a hard failure (non-zero exit) instead of a skip — a CI job that lost its compose
stack should fail loudly, not report a suspiciously fast green run.

### Isolation

[`spec.md` § *L0b — Test harness*]: migrate once into a template schema, then **each test file**
clones its own Postgres schema from it (`apps/api/test/support/database.ts`,
`useIntegrationSchema()`), and every table in that schema is truncated after each test. The
template is built by the real `runMigrations` — the same code path `pnpm migrate` runs — so no
test-only DDL describes the schema anywhere.

⚠ The template's name is **per run** (`template_<uuid>`, `apps/api/test/support/template-schema.ts`)
and the run drops it on the way out. It was a fixed `template` until a `vitest run` in one worktree
was caught rebuilding the schema a run in the *other* worktree was still cloning from — the two
share one compose Postgres, because compose names its project after the directory they both sit
under. Read the file for the three shapes that produced; the short version is that a shared,
destructively-recreated name is not something two runs can hold at once.

⚠ The clone is `CREATE TABLE … (LIKE … INCLUDING ALL)`, which **never copies foreign keys**, and
renames copied indexes by Postgres's default rules. The foreign keys are replayed separately, from
`pg_constraint`, by `cloneSchema` — without that, `vaults.account_id` and `sessions.account_id`
would be absent from every clone and the suite would pass writes the real database rejects. Assert
on `indexdef`, never on an index *name*: the clone's names differ from the template's.

### `test/support`

`apps/api/test/support/account-fixture.ts` exports `createTestAccount` — the one factory that
creates an Account + Vault + Device and hands back an authenticated client, reused unchanged by
L4's Fixture Source. **L2 filled in its body**, and it does so through the product's own doors:
a real sign-in, a real `POST /api/dashboard/setup-codes`, a real `POST /api/device/redeem`. There is no insert in
it. It
hands back a `VaultScope` minted the way production mints one (`mintVaultScopeForResolvedPrincipal`
off the principal its Device token resolves to), never through the test door.

path, and a test asserts no migration contains an `INSERT`. Test data is created through the same
repository methods production uses — as of L1, by driving a **real sign-in**:
`test/support/sign-in.ts` boots the real `main.api` entrypoint against a per-file schema and walks
`/api/auth/google/start` → `/api/auth/google/callback`.

`test/support/fake-google.ts` is the local issuer that flow talks to, and **its header says what is
faked and what therefore stays unproven** — read it before treating a green integration run as
evidence that Google sign-in works.

## Google OAuth clients

Configure the sign-in client and Source client in the Google Cloud console. Separate Cloud projects
allow independent verification and grant revocation. Register `${PUBLIC_ORIGIN}/api/auth/google/callback`
for sign-in and `${PUBLIC_ORIGIN}/api/oauth/callback` for Sources. Use the corresponding
`GOOGLE_OIDC_CLIENT_*` and `GOOGLE_SOURCE_CLIENT_*` variables.

## The outbound address guard

A host a customer types — a database, an SSH bastion — is dialled only after
`src/platform/net/outbound-address-guard.ts` has judged it, and the dial goes to the **address it
judged**, never the name, so there is no second lookup to rebind. It refuses every address that is not
globally reachable (the IANA special-purpose IPv4 blocks; IPv6 outside global unicast), a name if any
one of its addresses is refused, and — before any lookup — single-label names (`postgres`, `redis`)
and anything under `.localhost`, `.local`, `.internal` or `.home.arpa`. Names resolve on public
resolvers only, never through `/etc/hosts` or Docker's DNS, so our own service names are simply not
found. No port is refused. **There is no off switch.**

| Variable | What it is | Where |
|---|---|---|
| `OUTBOUND_DNS_SERVERS` | The resolvers, comma-separated IP addresses. Default `1.1.1.1,8.8.8.8`. Each must pass the guard itself: a private resolver such as `127.0.0.11` is refused at boot | every environment |
| `OUTBOUND_GUARD_ALLOW` | CIDRs admitted **in addition to** the rule, e.g. `127.0.0.0/8,::1/128,172.16.0.0/12` | development only — refused at boot by presence otherwise, like `FIXTURE_SOURCE_ENABLED` |
| `DATABASE_PROBES_PER_WINDOW`, `DATABASE_PROBE_WINDOW_SECONDS` | How many database probes one Account may run per window on the two database routes, `429 rate_limited` past it. Default 30 per 600 s — the guard keeps a probe off our network, this keeps it from being a port scanner of the internet | every environment |

In development, unset means nothing is
exempt: to reach a database on your machine or in `docker-compose.local.yml`, set the allowlist **and
type the address** — `127.0.0.1`, never `localhost`; the container's address, never its name. The
name rule has no exemption and names resolve on public DNS, so a name will not reach it. Tests follow
the same rule: `test/support/sign-in.ts` unsets both variables, and a test whose app dials a local
database passes the allowlist through `bootApi`'s `env` and dials an IP literal.

⚠ A machine whose resolver answers public names with fake `198.18.x` addresses (a proxy's fake-IP
mode, which can intercept even queries sent to `1.1.1.1`) sees every name refused — `198.18.0.0/15` is
a refused block. That is the guard working, not a bug; use IP literals on such a machine.

## Telegram, for operators

Telegram is the one Source that keeps what it receives: a bot's group messages are pushed to
`POST /api/telegram/webhook`, stored sealed in the `telegram_*` tables, and rendered into day files by
the ordinary pulse-driven read. Telegram cannot send anything again, so these five steps are the ones
where an operator's routine move can cost files or messages.

- **A change to Telegram's Normalizer ships a cursor reset** — any change to what a day file or the
  README says — in the migration that carries it. Every Telegram file on a Device was rendered by the old
  code, and a read renders only days that changed since its cursor. The statement (the golden-file
  harness prints it when a Telegram golden fails, `test/support/golden.ts`):

  ```sql
  update connections set cursor = null,
    cursor_reset = jsonb_build_object('at', now(), 'reason', '<what changed in the renderer>')
    where source_type = 'telegram' and cursor is not null;
  ```

  The re-render lands over bounded changed-day pages, with independent pending-attachment and orphan
  pages (`sources/telegram/attachment-read.ts`). The versioned cursor pins a finite visibility ceiling
  separately from its safe transaction advancement horizon, so a late commit is revisited without
  hiding newer committed messages.
  Never `force_full_next_read` for this — the config write is that column's one writer.
- **A logical restore into a new cluster** (`pg_dump`/`pg_restore`, not a physical restore of the same
  cluster) resets the change markers and the cursors. A Telegram row is stamped with the transaction id
  that wrote it (`changed_xid`), and a new cluster counts transaction ids from the start again, so the
  restored markers sit above its horizon and those days would render again on every read until the
  new cluster's ids catch up. In the same maintenance window, before the workers start:

  ```sql
  update telegram_messages set changed_xid = 0;
  update telegram_groups set changed_xid = 0;
  update connections set cursor = null,
    cursor_reset = jsonb_build_object('at', now(), 'reason', 'restored into a new cluster')
    where source_type = 'telegram' and cursor is not null;
  ```

  The first read after it renders every restored day in one pass: the zeroed markers tie, and the pass
  restore; the cutover import, by contrast, runs as many transactions precisely to keep the bound). A
  cursor you forget is caught anyway: the read discards a cursor above the horizon and re-renders once
  (`cursorInvalid`).
- **Changing `PUBLIC_ORIGIN` puts every Telegram Connection in *reconnect needed*.** A read compares the
  webhook Telegram holds with `${PUBLIC_ORIGIN}/api/telegram/webhook` byte for byte and never
  re-registers one itself, so after the change each Owner pastes the bot's token again on the bot's page
  (*Replace the key*). Plan it and tell the Owners. Keep the old origin routing `/api/telegram/webhook` to
  the api until they have: deliveries to it are still stored (the webhook finds the Connection by its
  secret, and a Connection that needs reconnecting still stores). If the old origin stops answering,
  Telegram keeps what it could not deliver for about a day and then discards it for good.
- **Changing the subscribed update list needs a re-registration step in the release.** The list is
  `TELEGRAM_ALLOWED_UPDATES` (`sources/telegram/delivery.ts`); Telegram keeps the list from the last
  `setWebhook`, and no read calls `setWebhook`. Nothing re-registers today, so the release that changes
  the list ships one of: every Owner pastes the token again (the replacement registers the current
  list); or a one-off job that, per Telegram Connection, does what the replacement does after its probe —
  a new secret, `setWebhook` with the same URL and the new list, and the new secret's hash on
  `push_endpoints` in the same transaction. A type dropped from the list degrades delivery; a type added
  arrives only after re-registration.
- **Set an idle-in-transaction timeout.** The read finds changed days by transaction id below the
  cluster's horizon — the oldest transaction still open anywhere that holds a transaction id
  (`pg_snapshot_xmin`), that is, one that has written. A session left idle in such a transaction holds
  the horizon back, and every Telegram read re-renders every day changed since, with identical bytes: a
  cost, never lost data. The fix is `idle_in_transaction_session_timeout` on the database
  (`alter database moat8 set idle_in_transaction_session_timeout = '5min'`, say); the deploy does not
  set one today. The symptom: `connections.last_pass_ms` growing for Telegram Connections, and a row in
  `pg_stat_activity` with `state = 'idle in transaction' and backend_xid is not null`.

New direct document attachments keep download handles inside the sealed message only. They are
processed by permitted ordinary Runtime reads; the webhook never downloads. PDF/DOCX/PPTX/ODT/ODP
produce Markdown, XLSX/XLS/ODS produce the Converter's actual CSV sheets, and TXT/MD retain original
bytes. Hosted download admission is 20 MiB inclusive; the transport's separate 32 MiB hard cap is unchanged.
Old messages without handles receive no backfill. Day repair uses sealed messages and durable exact
Manifest leaves/explanations with no Telegram/Converter call; cold child repair depends on Telegram
and restores only an existing addressed artifact. Confirmed Telegram family results are reused within one Connection,
while each occurrence retains its own filename. This is not an original-file archive. Architecture

**What looks like a bug and is not** (spec *Further Notes*): a Vault whose only Connection is Telegram
stays at Manifest version 0 until its first day renders; a new supergroup's first messages render at
least ten minutes after it was first seen (the migration wait); a group the bot joined with privacy mode
on and never heard from is not in the group list; a message deleted in Telegram stays in the files; a
repaired old day moves to the group's current title folder; the webhook answers `200` to updates it
cannot parse or deliberately ignores; messages from other bots appear only when the bot can see them.

## Sign-in

Sign-in uses a validated Google ID token or a single-use email link. The server issues its own
session cookie after authentication. Sensitive account operations require recent authentication.

## Devices

Enrollment crosses a gap no session can: the laptop being set up has no browser session, and the
person does have one.

| Route | Principal | Notes |
|---|---|---|
| `POST /api/dashboard/setup-codes` | session | **Gated by step-up** — from a stolen session it yields a durable credential that outlives the victim's logout |
| `POST /api/device/redeem` | Setup code | Exchanges a single-use Setup code for a Device access token. |
| `POST /api/dashboard/setup-codes/:setupCodeId/cancel` | session | Never gated. The pending row's only action — a lost code is replaced, never re-revealed |
| `POST /api/dashboard/devices/:deviceId/revoke` | session | Never gated. Session principals only |
| `POST /api/device/revoke` | Device token | Never gated: a Device revokes **itself**, the bounded answer to "Google is down and the laptop was stolen" |

- **12 characters, 24-hour TTL, single use, hash only at rest.** Single use is a conditional
  `update … where redeemed_at is null` inside the redeem transaction, not a check-then-write.
- **Shown as `M8-4F2K-9QX7-K4TP`, hashed as the bare twelve.** The prefix and the groups of four are
  display only — a code's whole life is being read off one screen and typed into another. `redeem`
  normalises what it is given (`normaliseSetupCode`), so the displayed form, the bare code, either
  case and any separators are one and the same credential. `M8` comes off only when the input is
  fourteen characters: `M` and `8` are alphabet members, so a bare code may legitimately start `M8`.
- **Every refusal to redeem says the same words** — unknown, expired, already spent, unparseable
  scope. An unauthenticated endpoint that distinguished them would say whether a code exists.
- **Scope is the Source list, full stop** (`platform/db/scope/connection-scope.ts`): `"all"` or an
  explicit list of Connection ids. Empty, unknown or mixed scopes deny access.
- **The bearer guard resolves `{vaultId, connections}` from the token and nowhere else** — never a
  body, never a query, and `{vaultId}` is in no Device path. `revoked_at` is read on
  every request: revoking denies the *next* one, with no cache and no grace.
- **`x-moat8-client-version` below `DEVICE_MIN_CLIENT_VERSION` answers `426` + `client_too_old`**
  on `/api/device` only. Unset means no floor; an absent or unreadable header is ignored, because
  an agent is a Device too and third-party ones never send it.
- **There is no version in the Device API's path**. The header above, answered by
  `minimum_client_version` in a pulse, is the negotiation that actually reaches a fleet updating on
  its own schedule; a path version would be a second copy of it, and one that moves every route at
  once.

## The Dashboard API

Session-cookie, same origin with `apps/web`, and **it never lists or serves files**.
Fourteen routes under one prefix, from **two** modules — `src/modules/dashboard/` holds the reads
shaped like **screens** (spec §5.2), which is why it is a *surface* and not a sixth domain module:
they cut across three domains at once. `src/modules/connections/` holds the connect path's own
routes, which arrived from a parallel effort at the root and were collapsed under this prefix once
it was clear the root was not routed to this server at all.

The API is mounted under **`/api`**, and the application under **`/app`**. The prefix
is on each `@Controller`, taken from `@moat8/contract`'s path constants rather than typed —
`GET /health` is the one exception, and it is deliberate (see below).

| Route | Gating | Answers |
|---|---|---|
| `GET /api/dashboard/connections` | never | the whole `/` screen: the ranked Vault line, the cards, the poll interval |
| `GET /api/dashboard/connections/:id` | never | one Connection (its config schema is pass 2's and is *absent*, not `null`) |
| `GET /api/dashboard/devices` | never | `{devices, setup_codes}` |
| `GET /api/dashboard/account` | never | email, connected-since, and the **inputs** the privacy promises are rendered from |
| `GET /api/dashboard/catalog` | never | every registered Source with **generated** JSON Schema, and `available: false` + a reason rather than a hidden row |
| `GET /api/dashboard/connections/:id/config` | never | the editor's half: the config bag, the granted scopes, the sync facts. The `PUT`'s read half — **not** the card above |
| `GET /api/dashboard/connections/:id/browse` | never | one level of the Source's own tree; reaches a provider and still writes nothing |
| `POST /api/dashboard/connections` | never | `{authorize_url}` — it never redirects, because the caller is an XHR |
| `POST /api/dashboard/connections/:id/reauthorize` | never | the same, for a Connection that already exists; reaches a `disconnected` row on purpose |
| `POST /api/dashboard/connections/:id/disconnect` | **step-up** | takes an empty body, strictly, and always deletes the exported files. ⚠ `404` on an already-`disconnected` row, not `409` |
| `PUT /api/dashboard/connections/:id/config` | never | `PUT`, not `PATCH`; deletes nothing — it sets `force_full_next_read` |
| `POST /api/dashboard/setup-codes` | **step-up** | see *Devices* above |
| `POST /api/dashboard/setup-codes/:setupCodeId/cancel` | never | |
| `POST /api/dashboard/devices/:deviceId/revoke` | never | |

⚠ **Six of these have no caller yet.** `apps/web` shipped its reading pass; the catalog, the config
editor, browse, create and reauthorize are exercised by tests and by nothing else until the SPA's
second pass.

- **The prefix is `/api/dashboard/*`**, and it is forced by the SPA rather than by principal separation:
  spec §2.1 gives the browser the path space, so the screen `/devices` collided with the built
  revoke route. `/api/auth/*` deliberately does **not** move — those are browser navigations, and
  `/api/auth/google/callback` is a redirect URI registered with Google. `/api/*` is refused by name
  (`CONTEXT.md`: the prototype's old prefix, not carried over).
- **Gating is not decided in any controller.** `step-up.operations.ts` is the only list and every
  route above has a line in it; `test/step-up-operations.test.ts` fails while a registered route
  does not.
- **The reads write nothing** — above all not `vaults.last_pulse_at`. An open dashboard tab is not a
  demand signal and must never keep a Vault warm. Proved by
  `test/no-state-changing-get.test.ts` walking the call graphs, and again over real HTTP in
  `test/integration/dashboard-reads.test.ts`.
- **The Vault line's precedence lives on the server, in one place** (`dashboard/vault-line.ts`):
  `needs_reconnect` → cold → a failed read → the quiet line. Cold outranks failure because with
  nothing running a stale read is evidence of nothing.
- **A promise is rendered from the fact that makes it true, never typed**. `read_only`
  is derived from the AuthKind's declared `scopes` (`ingestion/auth-kind.ts#isReadOnlyGrant`) and
  fails closed: no declaration, no promise. The retention window is served in seconds from
  `DELIVERY_BUFFER_RETENTION_MS`, because a number typed into a `.ts` file is a sentence an env var
  can falsify.
- **What may never be on this wire**: provider error text, an HTTP status inside a payload, a
  SQLSTATE, the Source Runtime's eight-outcome vocabulary, or an infrastructure failure — an
  operator's fact, kept in the worker's log line and the `refreshAttempt` metric and read by no
  Dashboard API route, not even filtered. (Its old column,
- **`@moat8/contract`'s `dashboard-*` schemas are the specification of these responses.** Handlers
  return camelCase and `CamelCaseToSnakeCaseInterceptor` produces the wire, so a handler is never
  *typed* as a wire schema; the agreement is asserted by parsing real HTTP bodies in
  `test/integration/dashboard-reads.test.ts`.

## Atomic Connection admission

With `BILLING_ENFORCEMENT_ENABLED=true`, successful OAuth, pasted-token, database and push
completion checks the current shared Account plan under the billing Account advisory lock,
before Connection/Vault row locks. Free admits three Connection instances of any Source types;
Pro has no cap. Connecting/disconnected/tariff-paused rows count zero; active and
needs-reconnect rows retain their places. There are no quota reservations. Disconnect releases
capacity through the same Account-first commit boundary. Reauthorization retains an admitted
place; disconnected revival needs a place, and credential repair never lifts a tariff pause.

A full plan returns typed `409 connection_limit_reached`, with plan/limit/usage and fixed
`/app/` and `/app/billing` recovery paths. OAuth uses the existing connect-return refusal banner
and ordinary attempt cleanup. Refusal creates no admitted Connection or first-read job. Probes
and provider calls run outside SQL transactions and the billing lock; ordinary browser binding,
expiry, provider-account/credential-owner checks and disconnect fences still apply.

Push registration uses a provider-account session advisory lock and migration 0042's sealed
`push_registration_attempts` recovery rows. Short Account-first commits validate known refusals,
save a zero-count pending attempt, and recheck current capacity/episode before admission. Definite
explicit negative provider rejection preserves an unchanged admitted credential/hash/archive;
concurrent explicit disconnect completes its destructive cleanup first. A malformed, lost or
ambiguous response retains the same encrypted candidate for the bounded five-minute housekeeping recovery chore;
a verified same-owner retry can supply a replacement token without minting another candidate
secret or Connection. Only an unchanged already-admitted episode accepts both old and candidate
receipt secrets during recovery. New pending Connections reject receipt; disconnect invalidates
candidate receipt immediately. Cleanup cannot unregister a later admitted episode and preserves
provider-queued updates. Pending cleanup authority survives orphan sweeps and blocks Account
deletion until it settles. Terminal admission/cleanup deletes the temporary ciphertext. Push-only
Sources retain their existing first-pulse rendering rule; registration dispatches no empty read.
Failed recovery advances its retry time, ordered with the operation UUID as a tie-breaker, so
unresolved cleanups cannot permanently occupy every bounded batch. Cleanup rechecks concurrent
explicit disconnect before removing authority and completes its destructive intent first.

Repeating the same complete Telegram webhook configuration is recovery from a desired-state
write; Telegram provides no operation idempotency key or secret readback. Local fake-provider
response-loss tests prove our protocol, not real-provider acceptance. Purchases/enforcement
remain default-off; no rollout or real provider mutation is performed by these checks.

## One-time Connection selection

`GET/POST /api/dashboard/connections/quota-selection` are Session-owned, no-store endpoints;
POST additionally requires ordinary CSRF authority. The dedicated `/app/sources/select` screen
uses the existing Connection cards with native checkboxes and requires the current exact cap.
The API accepts only a material fingerprint and unique selected IDs, never browser plan/Account
facts. Read snapshots use a read-only repeatable-read transaction; confirmation takes the shared
billing Account advisory lock before Connection locks and atomically pauses only the remainder.
Connecting attempts reserve nothing. Authorization failures remain independent and selectable.

Migration 0044 adds an Account-owned last-choice receipt, containing input/applied fingerprints
and sorted selected IDs. Clocks/read progress are excluded from the material fingerprint. A lost
response is resolved by authoritative refetch; the same unchanged applied choice is a no-op,
while a changed choice or incompatible later state returns typed `connection_selection_stale`.
If excess disappears or Pro returns before confirmation, the current no-longer-needed state is
returned without a smaller/empty confirmation. Disconnecting a chosen instance later never
substitutes a paused one. There is no person-controlled Pause/Resume or replacement action.

List/config views expose `tariff_paused` independently of authorization state. Paused settings,
credential repair, pairing controls and provider-backed browse return typed
`connection_tariff_paused`; views, explicit disconnect and defensive receipt/consent work remain
available. Configuration/pairing commits share the Account-first fence with confirmation. Saved
identity, credentials, config and Manifest membership are retained under ordinary retention;
available contents still download and listed missing local files are kept while Prepare waits.

Verified manual/Paddle plan SQL commits, selector confirmation and disconnect pass through
`AccountPlanService.settlePlanTransition(accountId, tx, mutation)`. It requires an open transaction,
takes the Account advisory lock before local SQL mutation and clears all tariff pauses and the
receipt only when authoritative Pro is effective. No provider I/O belongs inside this boundary.
Independent `needs_reconnect` survives restoration; a later return to Free uses actual usage.
Nonzero Manifest wakeups use the existing notification mechanism
here. Purchases/enforcement remain deliberate default-off; disabled enforcement cannot confirm
a selector choice or show the initial processing-stop notice.

## Free/Pro Source processing

Quota enforcement remains off unless `BILLING_ENFORCEMENT_ENABLED=true`. When enabled,
`SourceWorkPolicy` stops Vault updates and Source-backed Prepare while authoritative admitted
Connection usage exceeds the current plan limit; it also respects a Connection's tariff pause.
The policy is separate from Account deletion/availability admission. Ordinary connect probes,
Telegram receipt and its defensive owner/consent/membership work retain their existing guards.

Runtime work rechecks admission at dispatch, after provider budget/semaphore and credential
renewal waits, before HTTP/SQL/lazy COPY, worker-channel requests and rendering/conversion.
A stop lands only fully materialized portions, without an incomplete pass authorizing deletion,
cursor advancement or successful completion. The worker settles quota stops as `skipped-blocked`
(`skipped_blocked` in attempt metrics), while actual availability failures retain error handling.
An already admitted rotating-token exchange still
persists its replacement refresh token if the block arrives while the provider answers.

Pulse, scoped/filtered Manifest, instructions and available Buffer downloads remain callable.
A listed Buffer miss remains `503 content_unavailable`. Prepare resolves membership, permanent
outcomes and availability first; blocked misses return ordinary `queued` with the bounded retry
interval, without adding a job. Queued means contents are pending, not a promise that work is
running. Eligible paths in mixed requests retain their ordinary handling; execution rechecks.

Clients download available contents, preserve listed missing local copies and retry within the
existing bounds. A complete authoritative Manifest still permits ordinary safe cleanup elsewhere;
an interrupted/refused listing permits none. Manifest-version equality is a polling fact, not proof
that all listed contents arrived. Desktop/CLI show pending contents as waiting for the server.

## OpenAPI

Generate the checked-in API descriptions with `pnpm --filter @moat8/api openapi`.
The documents in `apps/api/openapi/` describe the Device, Dashboard and Platform API surfaces.

## Build

```sh
pnpm --filter @moat8/api build     # tsc -b
```

For development, run `tsx watch src/main.api.ts` from `apps/api`.

### Platform applications

After building, the local operator entrypoint is `pnpm --filter @moat8/api apps --help`: create/list/show/rename and callbacks
add/list/remove. It exposes no public admin route. Inspection never includes secrets or hashes.
Output is human-readable by default, with the original JSON available through `--json`.
Removing callbacks blocks pending approval/code exchange without revoking established access.
`OAUTH_JWKS` supplies the stable private issuer JWKS; absent, the rest of the API still boots and
OAuth refuses on first use. Creation displays a secret once and stores only its SHA-256 digest.
The Platform resource's generated contract is `openapi/platform-api.json`; OAuth protocol responses
use their native forms and errors.
Code exchanges issue access/rotating refresh tokens with fifteen-minute/thirty-day lifetimes;
`POST /api/oauth/revoke` ends the associated authorization episode. Dashboard logout leaves
backend authorization active.
